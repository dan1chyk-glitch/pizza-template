FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json menu.json server.js ./
COPY public ./public
RUN mkdir -p /app/data
ENV DATA_DIR=/app/data
EXPOSE 3000
CMD ["node", "server.js"]
