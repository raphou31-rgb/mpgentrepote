# V4 — Mercato renforcé + duels

Cette version renforce le cœur de jeu pour se rapprocher d’une expérience fantasy entre amis à la MPG, sans copier la marque ni les bonus propriétaires.

## Nouveautés principales

- Cote fantasy indicative pour chaque joueur importé.
- Fourchette de prix conseillé selon budget de ligue.
- Badge de risque : faible / moyen / élevé.
- Tags de profil : star, premium, pari, buteur, défense, création, gardien.
- Shortlist personnelle par ligue.
- Assistant budget avec max bid sécurisé, crédits engagés, réserve minimale et besoins par poste.
- Résumé fun après chaque round d’enchères : achat du round, bon coup.
- Auto-complétion admin des effectifs incomplets pour éviter qu’un joueur reste bloqué.
- Classement duel type championnat : victoire 3 pts, nul 1, défaite 0.
- Calendrier de duels généré automatiquement à partir des membres et des journées/tours.
- Quota de transferts limité par ligue, par défaut 6 par joueur.
- API toujours en mode économie : résultats uniquement fin de journée.

## Important

Les cotes ne sont pas des valeurs officielles. Elles servent uniquement à guider les enchères. Si un CSV contient `fantasy_rating`, `price_min`, `price_max`, `risk` ou `tags`, l’app utilise ces valeurs. Sinon elle calcule une cote indicative prudente à partir du poste, de l’équipe et d’un facteur stable.

## Tests

Valider avec :

```bash
npm run check
npm test
```
