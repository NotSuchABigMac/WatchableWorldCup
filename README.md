# WC2026 Watchability

Scores every 2026 World Cup match on how watchable it was.

## Data source

**API-Football v3** (`https://v3.football.api-sports.io`)  
World Cup identifier: `league=1`, `season=2026`

Free tier: 100 requests/day — more than enough with the caching strategy below.

### API call budget

| Action | Calls | Cache TTL |
|--------|-------|-----------|
| All 104 fixtures (schedule + scores) | 1 | 5 min |
| Completed + live fixtures with events | ceil(N/20) | 60s (live) / 5 min (done) |
| Standings | 1 | 10 min |

On a typical day with ~4 matches: ~4 calls/hour peak = well within 100/day.

## Watchability formula

```
Score = (LCM 40%) + (Lead changes 25%) + (Closeness duration 25%) + (Goals 10%)
```

- **Last close moment** — last minute the margin was ≤1 goal, normalised to match length
- **Lead changes** — times the lead changed hands (capped at 4)  
- **Closeness duration** — weighted close minutes, later minutes worth exponentially more
- **Goals** — total goals (capped at 7)

Minutes normalised as `(minute / matchLength)²` so 91' of 95 > 91' of 120.

## Setup

```bash
npm install

# Set your API-Football key (get one free at dashboard.api-football.com)
export API_FOOTBALL_KEY=your_key_here

npm run dev   # development with auto-reload
npm start     # production
```

## Deploy to Render (free)

1. Push this repo to GitHub
2. Go to render.com → New → Web Service → connect repo
3. Render auto-detects `render.yaml`
4. In the Environment section, add secret: `API_FOOTBALL_KEY = your_key`
5. Click Deploy → get a free `*.onrender.com` URL

## Deploy to Railway

```bash
npm install -g @railway/cli
railway login && railway init && railway up
railway variables set API_FOOTBALL_KEY=your_key
```

## API endpoints

| Endpoint | Description |
|----------|-------------|
| `GET /api/matches` | All 104 matches with watchability scores |
| `GET /api/matches/live` | Live matches only |
| `GET /api/matches/completed` | Results sorted by watchability |
| `GET /api/matches/upcoming` | Upcoming fixtures |
| `GET /api/standings` | All 12 group standings |
| `GET /api/health` | Health + cache status |
