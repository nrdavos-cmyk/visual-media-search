FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY widgets ./widgets
ENV PORT=7860 NODE_ENV=production
EXPOSE 7860
USER node
CMD ["node", "src/server.mjs"]
