FROM node:22-alpine

# Default true so render.yaml deployments with DATABASE_URL have PostgreSQL support out of the box.
# Pass --build-arg INSTALL_PG=false for zero-dependency in-memory dev images.
ARG INSTALL_PG=true

WORKDIR /app

COPY package.json ./
RUN if [ "$INSTALL_PG" = "true" ]; then npm install --omit=dev --no-audit --no-fund --ignore-scripts pg; fi

COPY src ./src

ENV NODE_ENV=production
ENV PORT=8080

USER node

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/index.js"]
