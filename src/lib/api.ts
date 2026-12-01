import type {
  BlockedUserRecord,
  CallRecord,
  CallType,
  ConversationRecord,
  DeviceRecord,
  FriendshipRecord,
  MessageRecord,
  MessageType,
  RtcIceServer,
  ServerCapabilities,
  SessionSummary,
  UserAccount,
  UserPublicProfile,
} from '../shared/types';

let inMemoryToken: string | null = null;
let lastAuthenticatedSession: {
  authenticated: true;
  user: UserAccount;
  sessions: SessionSummary[];
  devices: DeviceRecord[];
} | null = null;

export function setAuthToken(token: string | null): void {
  inMemoryToken = token;
  if (!token) lastAuthenticatedSession = null;
}

export function getAuthToken(): string | null {
  return inMemoryToken;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    public readonly payload?: Record<string, unknown>
  ) {
    super(code);
    this.name = 'ApiError';
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('X-Requested-With', 'XMLHttpRequest');
  if (inMemoryToken && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${inMemoryToken}`);
  }
  if (init.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  let res: Response;
  try {
    res = await fetch(path, {
      ...init,
      credentials: 'include',
      headers,
    });
  } catch {
    throw new ApiError(0, 'API_UNAVAILABLE');
  }

  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const code = String(data.error || (res.status >= 500 ? 'INTERNAL_SERVER_ERROR' : 'REQUEST_FAILED'));
    throw new ApiError(res.status, code, data);
  }
  return data as T;
}

async function optionalWorkspaceRequest<T>(path: string, fallback: T): Promise<T> {
  try {
    return await request<T>(path);
  } catch (error) {
    // A revoked/expired credential is an auth failure, not an optional data failure.
    if (error instanceof ApiError && error.status === 401) throw error;
    return fallback;
  }
}

async function authenticate(path: '/api/auth/login' | '/api/auth/register', body: unknown) {
  const result = await request<{ token: string; user: UserAccount }>(path, {
    method: 'POST',
    body: JSON.stringify(body),
  });
  setAuthToken(result.token);
  lastAuthenticatedSession = {
    authenticated: true,
    user: result.user,
    sessions: [],
    devices: [],
  };
  return result;
}

export const api = {
  health: () => request<{ ok: boolean; capabilities: ServerCapabilities }>('/api/health'),

  register: (body: { fullName: string; email: string; password: string }) =>
    authenticate('/api/auth/register', body),

  login: (body: { email: string; password: string }) => authenticate('/api/auth/login', body),

  forgotPassword: (email: string) =>
    request<{ ok: boolean; smtpConfigured: boolean; previewResetCode?: string }>(
      '/api/auth/forgot-password',
      { method: 'POST', body: JSON.stringify({ email }) }
    ),

  resetPassword: (body: { email: string; code: string; newPassword: string }) =>
    request<{ ok: boolean }>('/api/auth/reset-password', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  logout: () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  logoutAll: () => request<{ ok: boolean }>('/api/auth/logout-all', { method: 'POST' }),

  getSession: async () => {
    try {
      const session = await request<
        | { authenticated: false }
        | {
            authenticated: true;
            user: UserAccount;
            sessions: SessionSummary[];
            devices: DeviceRecord[];
          }
      >('/api/auth/session');
      if (session.authenticated) {
        lastAuthenticatedSession = session;
      } else {
        setAuthToken(null);
      }
      return session;
    } catch (error) {
      // Login/register already returned a valid account and token. Keep it during a transient
      // session refresh outage; an explicit unauthenticated response still clears the token.
      if (inMemoryToken && lastAuthenticatedSession) return lastAuthenticatedSession;
      throw error;
    }
  },

  me: () =>
    request<{
      user: UserAccount;
      sessions: SessionSummary[];
      devices: DeviceRecord[];
    }>('/api/auth/me'),

  revokeSession: (sessionId: string) =>
    request<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
    }),

  updateProfile: (body: {
    displayName?: string;
    username?: string;
    avatarUrl?: string;
    allowCallsFrom?: 'everyone' | 'friends';
    showOnlineStatus?: boolean;
  }) => request<{ user: UserAccount }>('/api/profile', { method: 'PATCH', body: JSON.stringify(body) }),

  checkUsername: (username: string) =>
    request<{ valid: boolean; available: boolean; normalized?: string }>(
      `/api/users/check-username?username=${encodeURIComponent(username)}`
    ),

  searchUsers: (username: string) =>
    request<{ results: UserPublicProfile[] }>(
      `/api/users/search?username=${encodeURIComponent(username)}`
    ),

  getFriends: () =>
    optionalWorkspaceRequest<{ friendships: FriendshipRecord[]; blocked: BlockedUserRecord[] }>(
      '/api/friends',
      { friendships: [], blocked: [] }
    ),

  sendFriendRequest: (payload: { username?: string; targetUid?: string }) =>
    request<{ friendship: FriendshipRecord }>('/api/friends/request', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  respondFriendRequest: (friendshipId: string, action: 'accept' | 'decline') =>
    request<{ ok: boolean }>('/api/friends/respond', {
      method: 'POST',
      body: JSON.stringify({ friendshipId, action }),
    }),

  removeFriend: (friendUid: string) =>
    request<{ ok: boolean }>(`/api/friends/${encodeURIComponent(friendUid)}`, { method: 'DELETE' }),

  blockUser: (targetUid: string) =>
    request<{ ok: boolean }>('/api/blocks', { method: 'POST', body: JSON.stringify({ targetUid }) }),

  unblockUser: (targetUid: string) =>
    request<{ ok: boolean }>(`/api/blocks/${encodeURIComponent(targetUid)}`, { method: 'DELETE' }),

  getConversations: () =>
    optionalWorkspaceRequest<{ conversations: ConversationRecord[] }>('/api/conversations', {
      conversations: [],
    }),

  openDirectConversation: (peerUid: string) =>
    request<{ conversation: ConversationRecord }>('/api/conversations/direct', {
      method: 'POST',
      body: JSON.stringify({ peerUid }),
    }),

  getMessages: (conversationId: string) =>
    request<{ messages: MessageRecord[] }>(
      `/api/conversations/${encodeURIComponent(conversationId)}/messages`
    ),

  sendMessage: (
    conversationId: string,
    body: {
      type: MessageType;
      text?: string;
      attachmentUrl?: string;
      attachmentName?: string;
      attachmentMime?: string;
    }
  ) =>
    request<{ message: MessageRecord }>(
      `/api/conversations/${encodeURIComponent(conversationId)}/messages`,
      { method: 'POST', body: JSON.stringify(body) }
    ),

  uploadFile: (file: File, options: { conversationId?: string; isAvatar?: boolean }) => {
    const formData = new FormData();
    formData.append('file', file);
    if (options.conversationId) formData.append('conversationId', options.conversationId);
    if (options.isAvatar) formData.append('isAvatar', 'true');
    return request<{ id: string; url: string; name: string; mimeType: string; sizeBytes: number }>(
      '/api/uploads',
      { method: 'POST', body: formData }
    );
  },

  getCalls: () =>
    optionalWorkspaceRequest<{ calls: CallRecord[] }>('/api/calls', { calls: [] }),

  initiateCall: (calleeUid: string, callType: CallType) =>
    request<{ call: CallRecord }>('/api/calls/initiate', {
      method: 'POST',
      body: JSON.stringify({ calleeUid, callType }),
    }),

  respondCall: (callId: string, action: 'accept' | 'reject') =>
    request<{ call: CallRecord }>(`/api/calls/${encodeURIComponent(callId)}/respond`, {
      method: 'POST',
      body: JSON.stringify({ action }),
    }),

  endCall: (callId: string, reason: 'ended' | 'missed' = 'ended') =>
    request<{ call: CallRecord }>(`/api/calls/${encodeURIComponent(callId)}/end`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),

  getLiveKitToken: (callId: string) =>
    request<{
      mode: 'livekit' | 'webrtc-p2p';
      livekitUrl: string | null;
      token: string | null;
      roomName: string;
      iceServers: RtcIceServer[];
    }>('/api/livekit/token', { method: 'POST', body: JSON.stringify({ callId }) }),

  getVapidKey: () => request<{ publicKey: string }>('/api/push/vapid-key'),

  subscribePush: (sub: PushSubscriptionJSON) =>
    request<{ ok: boolean }>('/api/push/subscribe', { method: 'POST', body: JSON.stringify(sub) }),

  unsubscribePush: (endpoint?: string) =>
    request<{ ok: boolean }>('/api/push/subscribe', {
      method: 'DELETE',
      body: JSON.stringify({ endpoint }),
    }),
};
