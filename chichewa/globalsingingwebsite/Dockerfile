FROM node:24-slim

WORKDIR /app
ENV NODE_ENV=production
ENV DATA_DIR=/data

COPY package*.json ./
RUN npm ci --omit=dev
COPY server.js database.js ./
COPY public ./public
RUN mkdir -p /data

EXPOSE 3000
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
