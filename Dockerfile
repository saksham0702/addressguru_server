FROM node:22-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production

COPY package.json package-lock.json ./
# Remove husky git-hook prepare script so production install without devDeps succeeds
# Use `npm install --omit=dev` because backend/package-lock.json has drifted entries
RUN npm pkg delete scripts.prepare && npm install --omit=dev --no-audit --no-fund

COPY . .
RUN mkdir -p /app/uploads

EXPOSE 5001

CMD ["node", "./bin/www"]
