export type Language = 'ar' | 'en';
export type ThemeMode = 'light' | 'dark';
export type PresenceStatus = 'online' | 'offline' | 'in_call' | 'busy';
export type CallAllowPolicy = 'everyone' | 'friends';
export type CallType = 'audio' | 'video';
export type CallStatus = 'ringing' | 'active' | 'ended' | 'rejected' | 'missed';
export type MessageType = 'text' | 'image' | 'file';

export interface UserPublicProfile {
  uid: string;
  username: string;
  displayName: string;
  avatarUrl: string;
  presence: PresenceStatus;
  allowCallsFrom: CallAllowPolicy;
  showOnlineStatus: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UserAccount extends UserPublicProfile {
  email: string;
  emailVerified: boolean;
  authProvider: 'password' | 'google';
}

export interface FriendshipRecord {
  id: string;
  userIds: [string, string];
  requesterUid: string;
  recipientUid: string;
  status: 'pending' | 'accepted';
  createdAt: string;
  updatedAt: string;
  peer?: UserPublicProfile;
}

export interface BlockedUserRecord {
  ownerUid: string;
  blockedUid: string;
  createdAt: string;
  peer?: UserPublicProfile;
}

export interface ConversationRecord {
  id: string;
  participantIds: [string, string];
  lastMessageText: string;
  lastMessageAt: string | null;
  createdAt: string;
  updatedAt: string;
  peer?: UserPublicProfile;
}

export interface MessageRecord {
  id: string;
  conversationId: string;
  senderUid: string;
  type: MessageType;
  text: string;
  attachmentUrl?: string;
  attachmentName?: string;
  attachmentMime?: string;
  createdAt: string;
}

export interface CallRecord {
  id: string;
  roomName: string;
  callerUid: string;
  calleeUid: string;
  participantIds: [string, string];
  callType: CallType;
  status: CallStatus;
  startedAt: string | null;
  endedAt: string | null;
  durationSeconds: number;
  createdAt: string;
  updatedAt: string;
  peer?: UserPublicProfile;
}

export interface DeviceRecord {
  id: string;
  ownerUid: string;
  platform: string;
  label: string;
  lastActiveAt: string;
  createdAt: string;
}

export interface SessionSummary {
  id: string;
  userAgent: string;
  ipAddress: string;
  current: boolean;
  createdAt: string;
  lastActiveAt: string;
}

export interface RtcIceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface ServerCapabilities {
  livekitConfigured: boolean;
  turnConfigured: boolean;
  smtpConfigured: boolean;
  webPushConfigured: boolean;
  databaseMode: 'postgres' | 'local';
}
