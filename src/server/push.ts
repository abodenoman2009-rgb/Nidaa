import fs from 'node:fs';
import path from 'node:path';
import * as webpush from 'web-push';

interface VapidPair {
  publicKey: string;
  privateKey: string;
  subject: string;
}

let cachedVapid: VapidPair | null = null;

function ensureVapidKeys(): VapidPair {
  if (cachedVapid) {
    return cachedVapid;
  }

  const envPub = process.env.VAPID_PUBLIC_KEY?.trim();
  const envPriv = process.env.VAPID_PRIVATE_KEY?.trim();
  const envSubj = process.env.VAPID_SUBJECT?.trim() || 'mailto:support@nidaa.app';

  if (envPub && envPriv) {
    cachedVapid = { publicKey: envPub, privateKey: envPriv, subject: envSubj };
  } else {
    const dataDir = path.resolve(process.cwd(), '.data');
    const vapidFile = path.join(dataDir, 'vapid.json');
    if (fs.existsSync(vapidFile)) {
      const parsed = JSON.parse(fs.readFileSync(vapidFile, 'utf8')) as VapidPair;
      cachedVapid = parsed;
    } else {
      fs.mkdirSync(dataDir, { recursive: true });
      const generated = webpush.generateVAPIDKeys();
      cachedVapid = {
        publicKey: generated.publicKey,
        privateKey: generated.privateKey,
        subject: envSubj,
      };
      fs.writeFileSync(vapidFile, JSON.stringify(cachedVapid, null, 2), { mode: 0o600 });
    }
  }

  webpush.setVapidDetails(cachedVapid.subject, cachedVapid.publicKey, cachedVapid.privateKey);
  return cachedVapid;
}

export function getVapidPublicKey(): string {
  return ensureVapidKeys().publicKey;
}

export async function sendWebPushNotification(
  subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
  payload: Record<string, unknown>
): Promise<{ ok: boolean; expired: boolean }> {
  ensureVapidKeys();
  try {
    await webpush.sendNotification(subscription, JSON.stringify(payload), {
      TTL: 60,
      urgency: 'high',
    });
    return { ok: true, expired: false };
  } catch (error: unknown) {
    const statusCode =
      typeof error === 'object' && error !== null && 'statusCode' in error
        ? Number((error as { statusCode?: number }).statusCode)
        : 0;
    if (statusCode === 404 || statusCode === 410) {
      return { ok: false, expired: true };
    }
    return { ok: false, expired: false };
  }
}
