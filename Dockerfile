# SchoolManSys - application image (audit Ch.5 §5.6, Table 3 "Dockerfile").
# Multi-stage build producing the Next.js standalone server. The compose file
# (docker-compose.yml) wires MySQL + Redis; this image is the app service.
#
#   docker build -t schoolmansys-app .
#   docker compose --profile app up -d

FROM node:22-alpine AS deps
# openssl: Prisma's engine detection on Alpine needs the openssl binary.
RUN apk add --no-cache openssl
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev || npm install --omit=dev

FROM node:22-alpine AS builder
RUN apk add --no-cache openssl
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci || npm install
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
# DATABASE_URL is only needed at runtime; the build has no DB access.
RUN npx prisma generate && npx next build

FROM node:22-alpine AS runner
RUN apk add --no-cache openssl
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
RUN addgroup -S nodejs && adduser -S nextjs -G nodejs
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/public ./public
COPY --from=builder /app/prisma ./prisma
# Real generated client comes from the builder stage: the deps stage has no
# prisma/ schema at install time, so its postinstall only writes the
# "did not initialize yet" stub.
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=builder /app/node_modules/@prisma ./node_modules/@prisma
COPY --from=builder /app/node_modules/prisma ./node_modules/prisma
USER nextjs
EXPOSE 3000
# Migrations run as a deploy step (npx prisma migrate deploy) against the
# composed MySQL; the image itself never migrates on boot.
CMD ["node", "server.js"]
