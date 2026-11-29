# Nidaa (نداء) — Global Video & Voice Calling PWA

Nidaa is a full-stack Progressive Web App (PWA) for 1-on-1 global video and voice calling, private messaging, and username-based friend discovery, designed with full Arabic (RTL) and English (LTR) support plus Light/Dark themes.

## Architecture Overview
- **Frontend**: React 19 + TypeScript + Tailwind CSS v4 + `vite-plugin-pwa` (Workbox + Web Push service worker).
- **Backend**: Express + WebSocket (`/ws`) server on Node.js (`server.ts`).
- **Media Transport**: Server-minted `livekit-server-sdk` room JWTs + `livekit-client` (adaptive streaming, dynacast, network quality, automatic reconnection) with peer-to-peer WebRTC + STUN/TURN fallback.
- **Authentication & Security**:
  - Argon2id password hashing (`argon2`), email verification tokens, password recovery, rate limiting, and session/device management (`logout` & `logout-all`).
  - Google Sign-In via Firebase Authentication verified server-side with `firebase-admin` (`verifyIdToken`).
  - Firestore rules (`firestore.rules`) & blueprint (`firebase-blueprint.json`).
- **Database**: PostgreSQL (`pg` + `prisma/schema.prisma`) when `DATABASE_URL` is configured (Railway), with atomic local disk persistence (`.data/nidaa-db.json`) in preview environments.

## Local Development
1. Install dependencies:
   ```bash
   npm install
   ```
2. Configure environment variables (copy `.env.example` to `.env` and fill in optional credentials):
   - `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`
   - `TURN_URL`, `TURN_USERNAME`, `TURN_CREDENTIAL`
   - `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`
   - `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`
   - `DATABASE_URL` (PostgreSQL connection string)
3. Start the full-stack server on port `3000`:
   ```bash
   npm run dev
   ```
4. Run unit tests & typecheck:
   ```bash
   npx --yes tsx --test src/shared/validation.test.ts src/server/security.test.ts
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
