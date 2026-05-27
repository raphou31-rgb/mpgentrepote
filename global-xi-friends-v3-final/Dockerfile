FROM node:20-alpine

WORKDIR /app
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3030
ENV DATA_DIR=/var/data/global-xi-friends

COPY package.json ./
COPY server.js ./
COPY public ./public
COPY tests ./tests
COPY .env.example ./

RUN mkdir -p /var/data/global-xi-friends
EXPOSE 3030
CMD ["node", "server.js"]
