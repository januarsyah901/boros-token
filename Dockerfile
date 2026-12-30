FROM node:22-alpine

WORKDIR /usr/src/app

# Zero external npm dependencies (uses built-in node:sqlite).
COPY . .

ENV BOROS_HOST=0.0.0.0
EXPOSE 4000

CMD ["node", "dashboard_server.js"]
