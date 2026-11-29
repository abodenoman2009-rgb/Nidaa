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

export function setAuthToken(token: string | null): void {
  inMemoryToken = token;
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

  const res = await fetch(path, {
    ...init,
    credentials: 'include',
    headers,
  });

  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new ApiError(res.status, String(data.error || 'REQUEST_FAILED'), data);
  }
  return data as T;
}

export const api = {
  health: () => request<{ ok: boolean; capabilities: ServerCapabilities }>('/api/health'),

  register: (body: {
    fullName: string;
    username: string;
    email: string;
    password: string;
    confirmPassword: string;
  }) =>
    request<{
      requiresVerification: boolean;
      email: string;
      smtpConfigured: boolean;
      previewVerificationCode?: string;
    }>('/api/auth/register', { method: 'POST', body: JSON.stringify(body) }),

  resendVerification: (email: string) =>
    request<{ ok: boolean; smtpConfigured: boolean; previewVerificationCode?: string }>(
      '/api/auth/resend-verification',
      { method: 'POST', body: JSON.stringify({ email }) }
    ),

  verifyEmail: (body: { email: string; code: string }) =>
    request<{ token: string; user: UserAccount }>('/api/auth/verify-email', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  login: (body: { email: string; password: string }) =>
    request<{ token: string; user: UserAccount }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  loginWithFirebase: (idToken: string) =>
    request<{ token: string; user: UserAccount }>('/api/auth/firebase', {
      method: 'POST',
      body: JSON.stringify({ idToken }),
    }),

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

  getSession: () =>
    request<
      | { authenticated: false }
      | {
          authenticated: true;
          user: UserAccount;
          sessions: SessionSummary[];
          devices: DeviceRecord[];
        }
    >('/api/auth/session'),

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
  }) =>
    request<{ user: UserAccount }>('/api/profile', {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  checkUsername: (username: string) =>
    request<{ valid: boolean; available: boolean; normalized?: string }>(
      `/api/users/check-username?username=${encodeURIComponent(username)}`
    ),

  searchUsers: (username: string) =>
    request<{ results: UserPublicProfile[] }>(
      `/api/users/search?username=${encodeURIComponent(username)}`
    ),

  getFriends: () =>
    request<{ friendships: FriendshipRecord[]; blocked: BlockedUserRecord[] }>('/api/friends'),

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
    request<{ ok: boolean }>(`/api/friends/${encodeURIComponent(friendUid)}`, {
      method: 'DELETE',
    }),

  blockUser: (targetUid: string) =>
    request<{ ok: boolean }>('/api/blocks', {
      method: 'POST',
      body: JSON.stringify({ targetUid }),
    }),

  unblockUser: (targetUid: string) =>
    request<{ ok: boolean }>(`/api/blocks/${encodeURIComponent(targetUid)}`, {
      method: 'DELETE',
    }),

  getConversations: () => request<{ conversations: ConversationRecord[] }>('/api/conversations'),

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

  getCalls: () => request<{ calls: CallRecord[] }>('/api/calls'),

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
    }>('/api/livekit/token', {
      method: 'POST',
      body: JSON.stringify({ callId }),
    }),

  getVapidKey: () => request<{ publicKey: string }>('/api/push/vapid-key'),

  subscribePush: (sub: PushSubscriptionJSON) =>
    request<{ ok: boolean }>('/api/push/subscribe', {
      method: 'POST',
      body: JSON.stringify(sub),
    }),

  unsubscribePush: (endpoint?: string) =>
    request<{ ok: boolean }>('/api/push/subscribe', {
      method: 'DELETE',
      body: JSON.stringify({ endpoint }),
    }),
};
