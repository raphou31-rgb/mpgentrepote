# V5 — Vite / Skipper Ready

Objectif : corriger l'erreur “Please make sure your project is built with Vite and try again.”

## Changements

- Ajout de `vite.config.mjs`.
- Ajout d'une vraie entrée Vite : `index.html` à la racine + `src/main.js`.
- Migration du CSS vers `src/styles.css`.
- Conservation du backend Node `server.js`.
- En dev : `npm run dev` lance API Node + Vite avec proxy `/api`.
- En production : `npm run build` génère `dist/`, puis `npm start` sert `dist/` + API.
- Dockerfile mis à jour avec build Vite.
- `package.json` contient maintenant `vite` en `devDependencies`.

## Commandes

```bash
npm install
npm run dev
npm run build
npm start
npm run check
npm test
```

## Important

Skipper doit importer le dossier complet, pas seulement `public/`. Les fichiers nécessaires à la détection Vite sont à la racine : `package.json`, `vite.config.mjs`, `index.html`, `src/main.js`.
