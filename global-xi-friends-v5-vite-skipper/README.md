# Global XI Friends — V5 Vite / Skipper Ready

App fantasy privée entre amis pour tournoi international : ligues, invitations, mercato aux enchères, cotes indicatives, shortlists, duels, XI titulaire, capitaine, chat, calendrier 2026 local, scoring et synchronisation API uniquement en fin de journée.

Cette version est pensée pour être reconnue comme **projet Vite** par Skipper : elle contient `vite.config.mjs`, `src/main.js`, `index.html`, `npm run dev` et `npm run build`.

## Développement local Vite

```bash
cp .env.example .env
npm install
npm run dev
```

Ouvre ensuite l'URL Vite :

```text
http://localhost:5173
```

Le script `npm run dev` lance deux processus :

- frontend Vite sur `5173` ;
- API Node sur `3030` ;
- proxy Vite `/api` → serveur Node.

## Production / Render / HTTPS

```bash
npm install
npm run build
npm start
```

`npm run build` génère `dist/`. Ensuite `npm start` lance `server.js`, qui sert le build Vite depuis `dist/` et expose l'API sur le même domaine.

## Skipper

Pour Skipper, importe le projet complet puis lance :

```bash
npm install
npm run build
```

Si Skipper lance le mode dev, utilise :

```bash
npm run dev
```

## iPhone / PWA

Pour l'installation iPhone propre, utilise une URL publique HTTPS :

1. Ouvre l'URL dans Safari.
2. Appuie sur Partager.
3. Appuie sur “Ajouter à l’écran d’accueil”.

## Données réelles

Le calendrier Coupe du Monde 2026 est intégré localement. Les effectifs restent importables via API-Football ou CSV.

Format CSV minimum :

```csv
team,country_code,player_name,position
France,FRA,Kylian Mbappé,FWD
```

Format recommandé :

```csv
team,country_code,player_name,position,shirt_number,club,status,fantasy_rating,price_min,price_max,risk,tags,api_football_player_id
France,FRA,Kylian Mbappé,FWD,10,Real Madrid,provisional,96,90,130,low,star|buteur|premium,
```

## Politique API plan gratuit

Cette version ne fait **aucun live polling**. Pour préserver le plan gratuit API-Football, l'app récupère les résultats et les stats uniquement avec le mode **fin de journée**.

Variables utiles dans `.env` :

```bash
API_FOOTBALL_KEY=ta_clef
API_FOOTBALL_LEAGUE_ID=1
API_FOOTBALL_SEASON=2026
API_DAILY_LIMIT=100
API_SAFE_LIMIT=90
RESULTS_DAY_TIMEZONE=UTC
RESULTS_SYNC_HOUR=23
```

## Tester

```bash
npm run check
npm test
```

Le test e2e injecte uniquement des joueurs de test dans une base temporaire. L'app livrée ne contient aucune fausse donnée joueur.
