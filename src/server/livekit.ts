import { AccessToken } from 'livekit-server-sdk';
import type { RtcIceServer } from '../shared/types.ts';

export function isLiveKitConfigured(): boolean {
  return Boolean(
    process.env.LIVEKIT_URL?.trim() &&
      process.env.LIVEKIT_API_KEY?.trim() &&
      process.env.LIVEKIT_API_SECRET?.trim()
  );
}

export function isTurnConfigured(): boolean {
  return Boolean(
    process.env.TURN_URL?.trim() &&
      process.env.TURN_USERNAME?.trim() &&
      process.env.TURN_CREDENTIAL?.trim()
  );
}

export function getIceServers(): RtcIceServer[] {
  const servers: RtcIceServer[] = [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  ];
  const turnUrl = process.env.TURN_URL?.trim();
  const turnUser = process.env.TURN_USERNAME?.trim();
  const turnCred = process.env.TURN_CREDENTIAL?.trim();
  if (turnUrl && turnUser && turnCred) {
    const urls = turnUrl
      .split(',')
      .map((u) => u.trim())
      .filter(Boolean);
    if (urls.length > 0) {
      servers.push({
        urls,
        username: turnUser,
        credential: turnCred,
      });
    }
  }
  return servers;
}

export async function createLiveKitRoomToken(params: {
  roomName: string;
  participantIdentity: string;
  participantName: string;
}): Promise<{ url: string; token: string } | null> {
  const url = process.env.LIVEKIT_URL?.trim();
  const apiKey = process.env.LIVEKIT_API_KEY?.trim();
  const apiSecret = process.env.LIVEKIT_API_SECRET?.trim();
  if (!url || !apiKey || !apiSecret) {
    return null;
  }

  const at = new AccessToken(apiKey, apiSecret, {
    identity: params.participantIdentity,
    name: params.participantName,
    ttl: '2h',
  });

  at.addGrant({
    roomJoin: true,
    room: params.roomName,
    canPublish: true,
    canSubscribe: true,
    canPublishData: true,
  });

  const token = await at.toJwt();
  return { url, token };
}
