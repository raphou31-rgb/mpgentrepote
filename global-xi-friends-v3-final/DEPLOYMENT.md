# Déployer Global XI Friends pour des amis dans plusieurs pays

Objectif : une URL publique HTTPS unique que chaque joueur ouvre depuis son iPhone, même depuis un autre Wi‑Fi ou un autre pays.

## Décision recommandée pour cette V2

Utilise un hébergement Node avec **stockage persistant**. Cette V2 garde une base JSON locale (`db.json`) pour rester simple. Donc le serveur doit avoir un disque persistant.

Schéma :

```text
Joueurs iPhone → URL HTTPS publique → serveur Node → disque persistant db.json
```

## Option A — Render avec disque persistant

Cette version contient :

- `Dockerfile`
- `render.yaml`
- `healthCheckPath: /api/health`
- `DATA_DIR=/var/data/global-xi-friends`
- un disque monté sur `/var/data`

Étapes :

1. Crée un repo GitHub avec ces fichiers.
2. Envoie le projet sur GitHub.
3. Sur Render, crée un nouveau Blueprint depuis le repo.
4. Vérifie que le service a bien un disque persistant monté sur `/var/data`.
5. Déploie.
6. Quand Render te donne l’URL publique HTTPS, configure :

```bash
PUBLIC_URL=https://ton-app.onrender.com
ALLOWED_ORIGINS=https://ton-app.onrender.com
NODE_ENV=production
DATA_DIR=/var/data/global-xi-friends
```

7. Redéploie.
8. Ouvre `/api/health` pour vérifier que `ok: true` et que `dataDir` pointe vers `/var/data/global-xi-friends`.

Important : seuls les fichiers sous le chemin monté du disque sont conservés entre redémarrages. C’est pour ça que `DATA_DIR` doit pointer vers `/var/data/global-xi-friends`.

## Option B — VPS simple

Sur un petit serveur Linux :

```bash
git clone <ton-repo>
cd global-xi-friends
cp .env.example .env
nano .env
npm start
```

Dans `.env` :

```bash
NODE_ENV=production
HOST=0.0.0.0
PORT=3030
DATA_DIR=/var/lib/global-xi-friends
PUBLIC_URL=https://ton-domaine.com
ALLOWED_ORIGINS=https://ton-domaine.com
```

Ensuite mets Nginx/Caddy devant pour HTTPS et reverse proxy vers `localhost:3030`.

## Option C — Tunnel temporaire

Pour un test très rapide entre pays, tu peux exposer ton ordinateur avec un tunnel HTTPS. C’est utile pour une démo, mais pas recommandé pour un vrai tournoi : si ton ordinateur s’éteint, l’app disparaît.

## Ajouter l’app sur iPhone

Chaque joueur :

1. ouvre l’URL HTTPS publique dans Safari ;
2. se connecte ou crée son pseudo + PIN ;
3. appuie sur Partager ;
4. choisit “Ajouter à l’écran d’accueil”.

## Inviter des amis

Dans la ligue, clique sur **Partager la ligue**. L’app copie un lien du type :

```text
https://ton-app.com/?invite=AB12CD34
```

L’ami ouvre le lien, se connecte, puis le code d’invitation est prérempli.


## Réglages recommandés pour le plan gratuit API-Football

Ajoute ces variables d'environnement sur l'hébergeur. Elles empêchent l'app de consommer les requêtes en live :

```bash
API_DAILY_LIMIT=100
API_SAFE_LIMIT=90
RESULTS_DAY_TIMEZONE=UTC
RESULTS_SYNC_HOUR=23
RESULTS_MATCH_GRACE_MINUTES=180
RESULTS_MAX_FIXTURES_PER_DAY=12
AUTO_DAILY_RESULTS_SYNC=true
```

La synchronisation automatique essaie une fois par journée après l'heure configurée. L'admin peut aussi relancer manuellement depuis l'onglet **Data**.

## Limite assumée de cette V2

Cette V2 est correcte pour une ligue privée entre amis. Pour une vraie production robuste, la prochaine étape sera Supabase/PostgreSQL au lieu du fichier JSON.
