FROM node:22-alpine AS build

WORKDIR /app
COPY package.json ./
RUN npm install
COPY . .
RUN npm run build

FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3030
ENV DATA_DIR=/var/data/global-xi-friends

COPY --from=build /app/package.json ./package.json
COPY --from=build /app/server.js ./server.js
COPY --from=build /app/dist ./dist
COPY --from=build /app/public ./public
COPY --from=build /app/data-import ./data-import
COPY --from=build /app/tests ./tests
COPY --from=build /app/.env.example ./.env.example

RUN mkdir -p /var/data/global-xi-friends
EXPOSE 3030
CMD ["node", "server.js"]
