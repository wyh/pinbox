FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && mkdir /data && chown node:node /data
COPY server.mjs ./
COPY public ./public
USER node
EXPOSE 8080
VOLUME ["/data"]
CMD ["node", "server.mjs"]
