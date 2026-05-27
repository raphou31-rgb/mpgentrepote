# Global XI Friends v3 — Final private app

## What is already integrated

- 48 World Cup 2026 teams seeded locally.
- 104-match World Cup 2026 calendar seeded locally.
- iPhone/PWA UI.
- Private leagues, invitation links, auction rounds, budgets, rosters, XI, captain, chat, standings.
- API-Football request guard.
- End-of-day-only results sync.
- CSV player import for squads.
- API-Football squad import for a one-time roster load.

## Important decision

The app does not invent player squads. Final official squads are only considered official once confirmed by FIFA. Until then, imported players are treated as `provisional` unless your CSV says otherwise.

## Recommended data workflow

1. Run the app.
2. Create the admin account and the league.
3. Go to `Data`.
4. The 104-match calendar is already present on first run. You can click “Initialiser calendrier 2026 local” again if needed.
5. Add `API_FOOTBALL_KEY` in `.env`.
6. Click “Lier calendrier à API-Football” once. This attaches API fixture IDs so end-of-day result sync can work.
7. Import squads either by:
   - clicking “Importer effectifs via API-Football”; or
   - pasting a CSV in the import box.
8. Run auctions.
9. At the end of each football day, click “Synchroniser résultats de fin de journée”.

## CSV squad format

Minimum:

```csv
team,country_code,player_name,position
France,FRA,Kylian Mbappé,FWD
```

Recommended:

```csv
team,country_code,player_name,position,shirt_number,club,status,api_football_player_id
France,FRA,Kylian Mbappé,FWD,10,Real Madrid,provisional,
```

Positions accepted: `GK`, `DEF`, `MID`, `FWD`.
