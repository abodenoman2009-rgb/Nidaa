# Nidaa (نداء) — Global Video & Voice Calling PWA

Nidaa is a full-stack Progressive Web App (PWA) for 1-on-1 global video and voice calling, private messaging, and username-based friend discovery, designed with full Arabic (RTL) and English (LTR) support plus Light/Dark themes.

## Architecture Overview
- **Frontend**: React 19 + TypeScript + Tailwind CSS v4 + `vite-plugin-pwa` (Workbox + Web Push service worker).
- **Backend**: Express + WebSocket (`/ws`) server on Node.js (`server.ts`).
- **Media Transport**: Server-minted `livekit-server-sdk` room JWTs + `livekit-client` (adaptive streaming, dynacast, network quality, automatic reconnection) with peer-to-peer WebRTC + STUN/TURN fallback.
- **Authentication & Security**:
  - Argon2id password hashing (`argon2`), email verification tokens, password recovery, rate limiting, and session/device management (`logout` & `logout-all`).
  - Optional Google Sign-In via Firebase Authentication verified server-side with `firebase-admin` (`verifyIdToken`), storing all user accounts and profiles in PostgreSQL.
- **Database (PostgreSQL)**:
  - Normalized 14-table relational PostgreSQL schema (`prisma/schema.prisma` & `src/db/postgres-schema.ts`) using `pg` connection pooling (`src/db/pool.ts`) and ACID transactions (`withPgTransaction`).
  - Tables: `users`, `user_profiles`, `verification_tokens`, `friendships`, `blocked_users`, `conversations`, `messages`, `uploaded_files`, `calls`, `call_participants`, `devices`, `push_subscriptions`, `sessions`, `notifications`.
  - When `DATABASE_URL` is unset in local preview sandboxes, the repository automatically falls back to `.data/nidaa-db.json` and auto-imports it into PostgreSQL once `DATABASE_URL` is configured.

## Local Development
1. Install dependencies:
   ```bash
   npm install
   ```
2. Configure environment variables (copy `.env.example` to `.env` and fill in your credentials):
   - `DATABASE_URL` (PostgreSQL connection string, e.g. `postgresql://user:pass@host:5432/nidaa`)
   - `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`
   - `TURN_URL`, `TURN_USERNAME`, `TURN_CREDENTIAL`
   - `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`
   - `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`
3. Start the full-stack server on port `3000`:
   ```bash
   npm run dev
   ```
4. Run data migration from legacy snapshots or Cloud Firestore to PostgreSQL:
   ```bash
   npm run db:migrate
   # Or include legacy Cloud Firestore users/publicProfiles collections:
   npx tsx scripts/migrate-firestore-to-pg.ts --from-firestore
   ```
5. Run unit tests & typecheck:
   ```bash
   npx --yes tsx --test src/shared/validation.test.ts src/server/security.test.ts src/db/postgres-schema.test.ts
   npm run lint
   ```

## Deploying to Railway + GitHub + LiveKit Cloud
1. Push this repository to GitHub.
2. Create a new Railway project and attach a **PostgreSQL** service (Railway automatically injects `DATABASE_URL`).
3. Optionally push the Prisma schema for external inspection tools:
   ```bash
   npx prisma db push
   ```
4. Add `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, `TURN_URL`, `TURN_USERNAME`, `TURN_CREDENTIAL`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and `SMTP_*` to Railway Variables.
5. Set Railway Build Command to `npm run build` and Start Command to `npm start`.

## iOS Safari & Web Push Notes
- On iPhone and iPad, Web Push notifications require installing the PWA via **Safari -> Share -> Add to Home Screen** (iOS 16.4+).
- Web platforms cannot guarantee call wake-up if an app has been completely force-closed by the OS.
