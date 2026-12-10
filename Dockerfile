# Use official Node LTS image
FROM node:24-alpine
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY server.js kplc-connector.js kplc-scraper.js index.html app.js styles.css alerts.css ./
RUN mkdir /app/data && chown node:node /app/data
USER node

CMD ["node","server.js"]
