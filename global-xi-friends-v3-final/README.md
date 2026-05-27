# Global XI Friends — V2 Internet / iPhone PWA

App fantasy privée entre amis pour tournoi international : ligues, invitations, enchères secrètes, effectifs, XI titulaire, capitaine, chat, import données football, scoring et classement.

Cette version est pensée pour fonctionner **sur iPhone et entre joueurs dans plusieurs pays** via une URL publique HTTPS.

## Lancer en local

```bash
cp .env.example .env
npm start
```

Ouvre ensuite :

```text
http://localhost:3030
```

## Utiliser sur iPhone en local

Le mode même Wi‑Fi reste possible pour tester rapidement : lance `npm start`, puis ouvre l’URL `iPhone:` affichée dans le terminal.

## Utiliser entre pays / Wi‑Fi différents

Il faut déployer l’app sur une URL publique HTTPS. Lis :

```text
DEPLOYMENT.md
```

Résumé : utilise un hébergeur Node avec disque persistant, configure `PUBLIC_URL`, `ALLOWED_ORIGINS` et `DATA_DIR`, puis partage l’URL HTTPS avec tes amis.

## Installer comme app sur iPhone

1. Ouvre l’URL HTTPS dans Safari.
2. Appuie sur Partager.
3. Appuie sur “Ajouter à l’écran d’accueil”.

## Inviter des amis

Dans une ligue, clique sur **Partager la ligue**. Le lien copié contient le code d’invitation et fonctionne depuis n’importe quel pays :

```text
https://ton-app.com/?invite=AB12CD34
```

## Tester

```bash
npm run check
npm test
```

Le test e2e injecte uniquement des joueurs de test dans une base temporaire. L’app livrée ne contient aucune fausse donnée sportive.

## Données réelles

Sans clé API, l’app démarre mais le marché des joueurs reste vide. Ajoute ta clé API-Football dans `.env` ou dans les variables d’environnement de ton hébergeur.

```bash
API_FOOTBALL_KEY=ta_clef
API_FOOTBALL_LEAGUE_ID=1
API_FOOTBALL_SEASON=2026
```


## Politique API plan gratuit

Cette version ne fait **aucun live polling**. Pour préserver le plan gratuit API-Football, l'app récupère les résultats et les stats uniquement avec le mode **fin de journée**.

Variables utiles dans `.env` :

```bash
API_DAILY_LIMIT=100
API_SAFE_LIMIT=90
RESULTS_DAY_TIMEZONE=UTC
RESULTS_SYNC_HOUR=23
RESULTS_MATCH_GRACE_MINUTES=180
RESULTS_MAX_FIXTURES_PER_DAY=12
AUTO_DAILY_RESULTS_SYNC=true
```

Dans l'onglet **Data**, l'admin voit le compteur de requêtes du jour et peut lancer **Synchroniser résultats de fin de journée**. L'ancien bouton de synchronisation match par match est désactivé pour éviter de brûler les requêtes.

## Décisions de cette version

- Web app PWA au lieu d’app native pour partager vite entre amis.
- HTTPS public requis pour les joueurs sur différents Wi‑Fi.
- Stockage persistant requis, car la base actuelle est un fichier JSON serveur.
- Lien d’invitation partageable.
- `robots noindex` pour éviter l’indexation d’une app privée.
- `Dockerfile` + `render.yaml` pour déploiement plus simple.

## Prochaine vraie étape technique

Pour viser une app solide à grande échelle : Supabase/PostgreSQL, vraie auth email, backups automatiques, monitoring et migration de données.

## v3 final data layer

This version seeds the World Cup 2026 calendar locally on first run: 48 teams and 104 fixtures are available without using API quota.

The app intentionally does not invent squad lists. Use the Data tab to import squads from API-Football once, or paste a CSV using the format in `data-import/players-template.csv`.

For the free API plan, use this workflow:

1. Keep calendar local.
2. Link API-Football fixture IDs once with “Lier calendrier à API-Football”.
3. Import squads once.
4. During the tournament, sync only at end of day.

