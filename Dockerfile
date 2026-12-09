# The image is pinned to the same runtime `.nvmrc`/`engines` name (Node 24).
# `24-alpine` floated across Node minors, so a patch that changed a runtime
# default could reach a release build that no test in this repo had run.
# `24.22.3` is the version this tree is tested on; the multi-arch index at
# that tag is sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
# (verified against Docker Hub when the pin was written). Move the tag and
# .nvmrc together, and re-run `npm test` before the release build.
# Build stage
FROM node:24.22.3-alpine AS builder

WORKDIR /app

# Copy package files and install all dependencies
COPY package*.json ./
RUN npm ci

# Copy source code
COPY . .

# Build Vite frontend and bundled Node server (dist/server.cjs)
RUN npm run build

# Production runtime stage
FROM node:24.22.3-alpine AS runner

WORKDIR /app

# Production refuses to start without a usable AUTH_TOKEN_SECRET (32+ chars,
# not the .env.example placeholder) — supply it at run time, e.g.
# `docker run --env-file .env` with a real value in that file.
# A production boot refuses to start without Redis; pass REDIS_URL (or
# REDIS_TLS_URL) at run time, e.g. -e REDIS_URL=redis://redis:6379.
ENV NODE_ENV=production
ENV PORT=3000

# Copy package files and install only production dependencies
COPY package*.json ./
RUN npm ci --only=production

# Copy built dist directory and database scripts
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/scripts ./scripts

EXPOSE 3000

CMD ["node", "dist/server.cjs"]
