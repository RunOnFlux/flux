FROM node:20-slim

WORKDIR /app

COPY package.json ./
RUN npm install --production

COPY index.js chain-id.json ./

EXPOSE 16123 16124 16125 16224 18232

CMD ["node", "index.js"]
