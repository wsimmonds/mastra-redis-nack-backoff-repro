FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY reproduce.mjs ./
CMD ["npm", "run", "repro"]
