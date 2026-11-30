import React, { useState } from 'react';
import {
  Ban,
  Check,
  Copy,
  MessageSquare,
  Phone,
  Search,
  UserMinus,
  UserPlus,
  Video,
  X,
} from 'lucide-react';
import { ApiError, api } from '../lib/api';
import { getCopy } from '../shared/i18n';
import { isValidUsername, normalizeUsername } from '../shared/validation';
import type {
  BlockedUserRecord,
  CallType,
  FriendshipRecord,
  Language,
  UserAccount,
  UserPublicProfile,
} from '../shared/types';
import {
  PresenceAvatarDot,
  getPresenceLabel,
  getPresenceTextClass,
} from './PresenceIndicator';

interface FriendsViewProps {
  lang: Language;
  currentUser: UserAccount;
  friendships: FriendshipRecord[];
  blocked: BlockedUserRecord[];
  onRefresh: () => void;
  onOpenChat: (peer: UserPublicProfile) => void;
  onStartCall: (peer: UserPublicProfile, callType: CallType) => void;
}

export const FriendsView: React.FC<FriendsViewProps> = ({
  lang,
  currentUser,
  friendships,
  blocked,
  onRefresh,
  onOpenChat,
  onStartCall,
}) => {
  const t = getCopy(lang);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<UserPublicProfile[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [copied, setCopied] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const incomingRequests = friendships.filter(
    (f) => f.status === 'pending' && f.recipientUid === currentUser.uid
  );
  const outgoingRequests = friendships.filter(
    (f) => f.status === 'pending' && f.requesterUid === currentUser.uid
  );
  const acceptedFriends = friendships.filter((f) => f.status === 'accepted');

  const handleCopyUsername = async () => {
    try {
      await navigator.clipboard.writeText(currentUser.username);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard fallback
    }
  };

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = searchQuery.trim();
    if (!trimmed) return;
    const normalized = normalizeUsername(trimmed);
    if (normalized === currentUser.username.toLowerCase()) {
      setSearchResults([]);
      setStatusMessage(t.friends.cannotAddSelf);
      return;
    }
    if (!isValidUsername(normalized)) {
      setSearchResults([]);
      setStatusMessage(t.friends.invalidUsernameSearch);
      return;
    }

    setSearching(true);
    setStatusMessage(null);
    try {
      const { results } = await api.searchUsers(normalized);
      setSearchResults(results);
    } catch {
      setStatusMessage(t.common.errorGeneric);
    } finally {
      setSearching(false);
    }
  };

  const handleSendRequest = async (peer: UserPublicProfile) => {
    if (peer.uid === currentUser.uid) {
      setStatusMessage(t.friends.cannotAddSelf);
      return;
    }
    try {
      await api.sendFriendRequest({ targetUid: peer.uid });
      setStatusMessage(`${t.friends.requestSent} · ${peer.displayName}`);
      setSearchResults(null);
      setSearchQuery('');
      onRefresh();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'CANNOT_ADD_SELF') {
        setStatusMessage(t.friends.cannotAddSelf);
      } else {
        setStatusMessage(t.common.errorGeneric);
      }
    }
  };

  const handleRespond = async (friendshipId: string, action: 'accept' | 'decline') => {
    await api.respondFriendRequest(friendshipId, action);
    onRefresh();
  };

  const handleRemoveFriend = async (peerUid: string) => {
    await api.removeFriend(peerUid);
    onRefresh();
  };

  const handleBlock = async (peerUid: string) => {
    await api.blockUser(peerUid);
    onRefresh();
  };

  const handleUnblock = async (targetUid: string) => {
    await api.unblockUser(targetUid);
    onRefresh();
  };

  return (
    <div className="p-4 sm:p-6 max-w-4xl mx-auto space-y-6">
      {/* Own Username Share Card */}
      <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="space-y-1">
          <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
            {t.friends.yourUsername}
          </p>
          <p
            data-testid="user-username"
            dir="ltr"
            className="font-mono text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100"
          >
            @{currentUser.username}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void handleCopyUsername()}
          className="min-h-[44px] px-4 py-2 rounded-xl bg-teal-600 hover:bg-teal-700 text-white text-sm font-medium flex items-center justify-center gap-2 whitespace-nowrap shrink-0 transition-colors"
        >
          {copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
          <span>{copied ? t.friends.copied : t.friends.copyUsername}</span>
        </button>
      </section>

      {/* Search by Username */}
      <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
        <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
          {t.friends.title}
        </h2>
        <form onSubmit={handleSearch} className="flex flex-col sm:flex-row gap-2.5">
          <label htmlFor="username-search-input" className="sr-only">
            {t.friends.title}
          </label>
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-slate-400 absolute top-3.5 start-3.5 pointer-events-none" />
            <input
              id="username-search-input"
              type="text"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t.friends.searchPlaceholder}
              className="w-full min-h-[44px] ps-10 pe-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-teal-600"
            />
          </div>
          <button
            type="submit"
            disabled={searching}
            className="min-h-[44px] px-5 rounded-xl bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 text-sm font-medium whitespace-nowrap shrink-0"
          >
            {searching ? t.common.loading : t.friends.searchBtn}
          </button>
        </form>

        {statusMessage && (
          <p role="status" className="text-xs font-medium text-teal-700 dark:text-teal-400">
            {statusMessage}
          </p>
        )}

        {searchResults && (
          <div className="divide-y divide-slate-100 dark:divide-slate-800 pt-2">
            {searchResults.length === 0 ? (
              !statusMessage && (
                <p className="text-sm text-slate-500 dark:text-slate-400 py-2">
                  {t.friends.notFound}
                </p>
              )
            ) : (
              searchResults.map((peer) => {
                const existing = friendships.find((f) => f.userIds.includes(peer.uid));
                const isSelf = peer.uid === currentUser.uid;
                return (
                  <div
                    key={peer.uid}
                    className="py-3 flex items-center justify-between gap-3"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="relative shrink-0">
                        <img
                          src={peer.avatarUrl}
                          alt={peer.displayName}
                          referrerPolicy="no-referrer"
                          className="w-11 h-11 rounded-full object-cover bg-slate-200 dark:bg-slate-800"
                        />
                        {existing?.status === 'accepted' && (
                          <PresenceAvatarDot status={peer.presence} lang={lang} />
                        )}
                      </div>
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                          {peer.displayName}
                        </p>
                        <p className="text-xs text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                          {existing?.status === 'accepted' && (
                            <>
                              <span className={getPresenceTextClass(peer.presence)}>
                                {getPresenceLabel(peer.presence, lang)}
                              </span>
                              <span aria-hidden="true">·</span>
                            </>
                          )}
                          <span dir="ltr" className="font-mono">@{peer.username}</span>
                        </p>
                      </div>
                    </div>

                    {isSelf ? null : !existing ? (
                      <button
                        type="button"
                        onClick={() => void handleSendRequest(peer)}
                        className="min-h-[40px] px-3.5 rounded-xl bg-teal-600 hover:bg-teal-700 text-white text-xs font-medium flex items-center gap-1.5 whitespace-nowrap shrink-0"
                      >
                        <UserPlus className="w-4 h-4" />
                        <span>{t.friends.addFriend}</span>
                      </button>
                    ) : existing.status === 'accepted' ? (
                      <button
                        type="button"
                        onClick={() => onOpenChat(peer)}
                        className="min-h-[40px] px-3.5 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 whitespace-nowrap shrink-0"
                      >
                        {t.friends.message}
                      </button>
                    ) : (
                      <span className="text-xs text-slate-500 dark:text-slate-400 whitespace-nowrap">
                        {t.friends.requestSent}
                      </span>
                    )}
                  </div>
                );
              })
            )}
          </div>
        )}
      </section>

      {/* Incoming Friend Requests */}
      {incomingRequests.length > 0 && (
        <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3">
          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            {t.friends.pendingIncoming} ({incomingRequests.length})
          </h3>
          <div className="divide-y divide-slate-100 dark:divide-slate-800">
            {incomingRequests.map((req) => (
              <div key={req.id} className="py-3 flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <img
                    src={req.peer?.avatarUrl || '/src/assets/images/avatar_portrait_one_1795988447085.jpg'}
                    alt={req.peer?.displayName || ''}
                    referrerPolicy="no-referrer"
                    className="w-10 h-10 rounded-full object-cover shrink-0"
                  />
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                      {req.peer?.displayName}
                    </p>
                    <p dir="ltr" className="text-xs font-mono text-slate-500 dark:text-slate-400">
                      @{req.peer?.username}
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    aria-label={`${t.friends.accept} ${req.peer?.displayName}`}
                    onClick={() => void handleRespond(req.id, 'accept')}
                    className="min-h-[40px] px-3.5 rounded-xl bg-teal-600 hover:bg-teal-700 text-white text-xs font-medium flex items-center gap-1.5"
                  >
                    <Check className="w-4 h-4" />
                    <span>{t.friends.accept}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={`${t.friends.decline} ${req.peer?.displayName}`}
                    onClick={() => void handleRespond(req.id, 'decline')}
                    className="min-h-[40px] min-w-[40px] rounded-xl border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 flex items-center justify-center"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Outgoing Pending */}
      {outgoingRequests.length > 0 && (
        <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-2">
          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            {t.friends.pendingOutgoing}
          </h3>
          {outgoingRequests.map((req) => (
            <div key={req.id} className="py-2 flex items-center justify-between text-sm">
              <span className="text-slate-800 dark:text-slate-200">
                {req.peer?.displayName} · <span dir="ltr" className="font-mono text-xs">@{req.peer?.username}</span>
              </span>
              <span className="text-xs text-slate-500 dark:text-slate-400">
                {t.friends.requestSent}
              </span>
            </div>
          ))}
        </section>
      )}

      {/* Accepted Friends List */}
      <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3">
        <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
          {t.friends.myFriends} ({acceptedFriends.length})
        </h3>
        {acceptedFriends.length === 0 ? (
          <p className="text-sm text-slate-500 dark:text-slate-400 py-4">
            {t.friends.emptyFriends}
          </p>
        ) : (
          <div className="divide-y divide-slate-100 dark:divide-slate-800">
            {acceptedFriends.map((item) => {
              const peer = item.peer;
              if (!peer) return null;
              return (
                <div
                  key={item.id}
                  className="py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                >
                  <div className="flex items-center gap-3 min-w-0" data-testid={`friend-row-${peer.uid}`}>
                    <div className="relative shrink-0">
                      <img
                        src={peer.avatarUrl}
                        alt={peer.displayName}
                        referrerPolicy="no-referrer"
                        className="w-11 h-11 rounded-full object-cover bg-slate-200 dark:bg-slate-800"
                      />
                      <PresenceAvatarDot status={peer.presence} lang={lang} />
                    </div>
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                        {peer.displayName}
                      </p>
                      <p className="text-xs text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                        <span className={getPresenceTextClass(peer.presence)}>
                          {getPresenceLabel(peer.presence, lang)}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span dir="ltr" className="font-mono">@{peer.username}</span>
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center justify-start sm:justify-end gap-1.5 shrink-0">
                    <button
                      type="button"
                      aria-label={`${t.friends.message} ${peer.displayName}`}
                      onClick={() => onOpenChat(peer)}
                      className="min-h-[44px] min-w-[44px] rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 flex items-center justify-center transition-colors"
                    >
                      <MessageSquare className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      aria-label={`${t.friends.voiceCall} ${peer.displayName}`}
                      onClick={() => onStartCall(peer, 'audio')}
                      className="min-h-[44px] min-w-[44px] rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-teal-700 dark:text-teal-400 flex items-center justify-center transition-colors"
                    >
                      <Phone className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      aria-label={`${t.friends.videoCall} ${peer.displayName}`}
                      onClick={() => onStartCall(peer, 'video')}
                      className="min-h-[44px] min-w-[44px] rounded-xl bg-teal-600 hover:bg-teal-700 text-white flex items-center justify-center transition-colors"
                    >
                      <Video className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      aria-label={`${t.friends.remove} ${peer.displayName}`}
                      onClick={() => void handleRemoveFriend(peer.uid)}
                      className="min-h-[44px] min-w-[44px] rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 dark:text-slate-400 flex items-center justify-center transition-colors"
                    >
                      <UserMinus className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      aria-label={`${t.friends.block} ${peer.displayName}`}
                      onClick={() => void handleBlock(peer.uid)}
                      className="min-h-[44px] min-w-[44px] rounded-xl hover:bg-red-50 dark:hover:bg-red-950/40 text-red-600 dark:text-red-400 flex items-center justify-center transition-colors"
                    >
                      <Ban className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Blocked Users */}
      {blocked.length > 0 && (
        <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3">
          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            {t.friends.blockedList}
          </h3>
          <div className="divide-y divide-slate-100 dark:divide-slate-800">
            {blocked.map((b) => (
              <div key={b.blockedUid} className="py-2.5 flex items-center justify-between gap-3">
                <span className="text-sm text-slate-700 dark:text-slate-300">
                  {b.peer?.displayName || b.blockedUid}
                </span>
                <button
                  type="button"
                  onClick={() => void handleUnblock(b.blockedUid)}
                  className="min-h-[40px] px-3 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200"
                >
                  {t.friends.unblock}
                </button>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
};
