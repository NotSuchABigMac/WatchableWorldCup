const express = require('express');
const fetch = require('node-fetch');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const API_KEY = process.env.API_FOOTBALL_KEY || '';
const BASE_URL = 'https://v3.football.api-sports.io';
const LEAGUE = 1;
const SEASON = 2026;

// ─── In-memory cache ──────────────────────────────────────────────────────────
// Free tier = 100 calls/day so we cache aggressively.
// TTLs:  live fixtures 60s | all fixtures 5min | standings 10min
const cache = new Map();

async function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.ts < ttlMs) return hit.data;
  const data = await fn();
  cache.set(key, { data, ts: Date.now() });
  return data;
}

// ─── API-Football fetch helper ────────────────────────────────────────────────
async function apiFetch(endpoint, params = {}) {
  // Read directly from process.env at runtime
  const apiKey = process.env.API_FOOTBALL_KEY;
  
  if (!apiKey) throw new Error('API_FOOTBALL_KEY environment variable is not set');

  const url = new URL(`${BASE_URL}/${endpoint}`);
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));

  const res = await fetch(url.toString(), {
    headers: {
      'x-apisports-key': apiKey,
      'Accept': 'application/json',
    },
    timeout: 10000,
  });

  if (!res.ok) throw new Error(`API-Football ${endpoint} -> HTTP ${res.status}`);
  const json = await res.json();

  if (json.errors && Object.keys(json.errors).length > 0) {
    const msg = Object.values(json.errors).join(', ');
    throw new Error(`API-Football error: ${msg}`);
  }

  return json.response;
} // <--- The function should close cleanly right here

// ─── Normalise API-Football fixture to internal format ────────────────────────
// The fixtures endpoint with embedded events returns:
// fixture.{ id, date, status.{ short, elapsed, extra }, venue.{ name, city } }
// league.{ round }
// teams.{ home.{ name, logo }, away.{ name, logo } }
// goals.{ home, away }
// score.{ halftime.{ home, away }, fulltime, extratime, penalty }
// events: [{ time.{ elapsed, extra }, team.{ name }, player.{ name },
//            type ('Goal'|'Card'|'subst'|'Var'), detail }]

function normalise(f) {
  const status = f.fixture.status.short; // NS, 1H, HT, 2H, ET, BT, P, SUSP, INT, FT, AET, PEN, PST, CANC, ABD, AWD, WO, LIVE
  const elapsed = f.fixture.status.elapsed;
  const extra   = f.fixture.status.extra;

  const normStatus =
    ['FT','AET','PEN'].includes(status)  ? 'completed' :
    status === 'NS'                       ? 'upcoming'  :
                                            'live';

  // Pull goal events for minute-by-minute timeline
  const goals = (f.events || [])
    .filter(e => e.type === 'Goal' && e.detail !== 'Missed Penalty')
    .map(e => {
      const isHome = e.team.name === f.teams.home.name;
      return {
        team:     isHome ? 'home' : 'away',
        scorer:   e.player.name,
        minute:   e.time.elapsed,
        offset:   e.time.extra || 0,
        penalty:  e.detail === 'Penalty',
        own_goal: e.detail === 'Own Goal',
      };
    })
    .sort((a, b) => (a.minute + a.offset / 100) - (b.minute + b.offset / 100));

  // Determine match length: AET/PEN = 120, otherwise 95
  const hasET = ['AET','PEN'].includes(status) || goals.some(g => g.minute > 90);
  const matchLength = hasET ? 120 : 95;

  const score = normStatus !== 'upcoming' ? {
    home:     f.goals?.home ?? 0,
    away:     f.goals?.away ?? 0,
    ht_home:  f.score?.halftime?.home,
    ht_away:  f.score?.halftime?.away,
  } : null;

  return {
    id:          f.fixture.id,
    team1:       f.teams.home.name,
    team2:       f.teams.away.name,
    team1_logo:  f.teams.home.logo,
    team2_logo:  f.teams.away.logo,
    group:       f.league.round?.startsWith('Group') ? f.league.round : null,
    round:       f.league.round,
    venue:       f.fixture.venue?.name && f.fixture.venue?.city
                   ? `${f.fixture.venue.name}, ${f.fixture.venue.city}`
                   : f.fixture.venue?.name || null,
    date:        f.fixture.date,
    status:      normStatus,
    statusCode:  status,
    elapsed:     elapsed,
    score,
    goals,
    matchLength,
  };
}

// ─── Watchability formula ─────────────────────────────────────────────────────
// Weights: LCM 40% | Lead changes 25% | Closeness duration 25% | Goals 10%
// Minutes normalised as (minute / matchLength)^2

function calcWatchability(match) {
  const { goals, score, matchLength: ML } = match;
  if (!score || goals.length === 0) return null;

  // Build per-minute margin timeline
  const sortedGoals = [...goals].sort((a, b) =>
    (a.minute + a.offset / 100) - (b.minute + b.offset / 100)
  );
  let h = 0, a = 0, gi = 0;
  const timeline = new Array(ML + 1).fill(0);
  for (let m = 1; m <= ML; m++) {
    while (gi < sortedGoals.length) {
      const g = sortedGoals[gi];
      if (Math.min(g.minute + (g.offset || 0), ML) <= m) {
        if (g.team === 'home') h++; else a++;
        gi++;
      } else break;
    }
    timeline[m] = h - a;
  }

  // Closeness duration + last close moment
  let cdsRaw = 0, cdsMax = 0, lcmMinute = 0;
  for (let m = 1; m <= ML; m++) {
    const w = Math.pow(m / ML, 2);
    cdsMax += w;
    if (Math.abs(timeline[m]) <= 1) { cdsRaw += w; lcmMinute = m; }
  }
  const cdsNorm = cdsMax > 0 ? cdsRaw / cdsMax : 0;
  const lcmNorm = lcmMinute / ML;

  // Lead changes
  let leadChanges = 0, prevLead = 0;
  for (let m = 1; m <= ML; m++) {
    const lead = Math.sign(timeline[m]);
    if (lead !== 0 && lead !== prevLead && prevLead !== 0) leadChanges++;
    if (lead !== 0) prevLead = lead;
  }
  const leadBonus = Math.min(leadChanges / 4, 1);

  // Goal bonus
  const goalBonus = Math.min(goals.length / 7, 1);

  const score100 =
    (0.40 * lcmNorm + 0.25 * leadBonus + 0.25 * cdsNorm + 0.10 * goalBonus) * 100;

  const verdict =
    score100 >= 82 ? 'Classic' :
    score100 >= 65 ? 'Gripping' :
    score100 >= 48 ? 'Decent watch' :
    score100 >= 32 ? 'Forgettable' : 'Skip it';

  return {
    score:        Math.round(score100 * 10) / 10,
    verdict,
    lcmMinute,
    leadChanges,
    breakdown: {
      lcm:       Math.round(0.40 * lcmNorm  * 100 * 10) / 10,
      leads:     Math.round(0.25 * leadBonus * 100 * 10) / 10,
      closeness: Math.round(0.25 * cdsNorm  * 100 * 10) / 10,
      goals:     Math.round(0.10 * goalBonus * 100 * 10) / 10,
    },
  };
}

// ─── Fetch all WC2026 fixtures with events embedded ───────────────────────────
// Strategy to stay within 100 calls/day:
//   - Cache all fixtures for 5 min
//   - Cache live fixtures for 60s
//   - Fixtures endpoint already embeds events when you pass a single id or ids
//   - For the full schedule we use fixtures?league=1&season=2026 (no events)
//   - For completed/live games we fetch with ids= to get events
//   - We batch up to 20 ids per call (as per docs)

async function fetchAllFixtures() {
  // One call gets all 104 fixtures (no events yet - just scores/status)
  const raw = await apiFetch('fixtures', { league: LEAGUE, season: SEASON });
  return raw;
}

async function fetchFixturesWithEvents(fixtureIds) {
  // Batch into groups of 20 (API limit)
  const results = [];
  for (let i = 0; i < fixtureIds.length; i += 20) {
    const batch = fixtureIds.slice(i, i + 20);
    const raw = await apiFetch('fixtures', { ids: batch.join('-') });
    results.push(...raw);
  }
  return results;
}

async function getAllMatches() {
  // Step 1: get all fixtures (1 API call)
  const allRaw = await cached('all-fixtures', 5 * 60 * 1000, fetchAllFixtures);

  // Step 2: identify completed + live matches that need events
  const needEvents = allRaw.filter(f => {
    const s = f.fixture.status.short;
    return !['NS','PST','CANC'].includes(s);
  });

  if (needEvents.length === 0) {
    return allRaw.map(normalise);
  }

  // Step 3: fetch with events (cached per batch for 60s for live, 5min for done)
  const hasLive = needEvents.some(f => !['FT','AET','PEN'].includes(f.fixture.status.short));
  const eventsTTL = hasLive ? 60 * 1000 : 5 * 60 * 1000;
  const ids = needEvents.map(f => f.fixture.id);
  const key = `events-${ids.slice(0,5).join('-')}`;

  const withEvents = await cached(key, eventsTTL, () => fetchFixturesWithEvents(ids));

  // Merge: use events-enriched version for completed/live, plain for upcoming
  const enrichedMap = new Map(withEvents.map(f => [f.fixture.id, f]));
  return allRaw.map(f => normalise(enrichedMap.get(f.fixture.id) || f));
}

// ─── API routes ───────────────────────────────────────────────────────────────
app.use(express.static(path.join(__dirname, '../public')));

app.get('/api/matches', async (req, res) => {
  try {
    const matches = await getAllMatches();
    const withScores = matches.map(m => ({
      ...m,
      watchability: m.status === 'completed' ? calcWatchability(m) : null,
    }));
    res.json({ ok: true, count: withScores.length, source: 'api-football', matches: withScores });
  } catch (err) {
    console.error(err.message);
    res.status(502).json({ ok: false, error: err.message });
  }
});

app.get('/api/matches/live', async (req, res) => {
  try {
    const all = await getAllMatches();
    const live = all
      .filter(m => m.status === 'live')
      .map(m => ({ ...m, watchability: calcWatchability(m) }));
    res.json({ ok: true, count: live.length, matches: live });
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

app.get('/api/matches/completed', async (req, res) => {
  try {
    const all = await getAllMatches();
    const done = all
      .filter(m => m.status === 'completed')
      .map(m => ({ ...m, watchability: calcWatchability(m) }))
      .sort((a, b) => (b.watchability?.score || 0) - (a.watchability?.score || 0));
    res.json({ ok: true, count: done.length, matches: done });
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

app.get('/api/matches/upcoming', async (req, res) => {
  try {
    const all = await getAllMatches();
    const upcoming = all.filter(m => m.status === 'upcoming');
    res.json({ ok: true, count: upcoming.length, matches: upcoming });
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

app.get('/api/standings', async (req, res) => {
  try {
    const data = await cached('standings', 10 * 60 * 1000, () =>
      apiFetch('standings', { league: LEAGUE, season: SEASON })
    );
    res.json({ ok: true, data });
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

app.get('/api/health', (_, res) => res.json({
  ok: true,
  ts: new Date().toISOString(),
  hasKey: !!process.env.API_FOOTBALL_KEY, // Dynamic check
  cacheKeys: Array.from(cache.keys()),
}));

app.get('*', (_, res) =>
  res.sendFile(path.join(__dirname, '../public/index.html'))
);

app.listen(PORT, () =>
  console.log(`WC2026 Watchability on :${PORT} — API key ${API_KEY ? 'SET' : 'MISSING'}`)
);
