FROM node:24-alpine
WORKDIR /opt/frontend
ENV NODE_ENV=production FRONTEND_HOST=0.0.0.0 FRONTEND_PORT=5173
COPY --chown=node:node server.mjs index.html style.css app.js api.js transcript.js ./
USER node
EXPOSE 5173
CMD ["node", "server.mjs"]
