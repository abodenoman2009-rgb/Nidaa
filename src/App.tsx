import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Globe,
  MessageSquare,
  Moon,
  PhoneCall,
  Settings,
  Sun,
  Users,
  Video,
} from 'lucide-react';
import { AuthView } from './components/AuthView';
import { CallOverlay } from './components/CallOverlay';
import { CallsHistoryView } from './components/CallsHistoryView';
import { ChatsView } from './components/ChatsView';
import { ErrorBoundary } from './components/ErrorBoundary';
import { FriendsView } from './components/FriendsView';
import { OfflineIndicator, PWAInstallButton } from './components/PWAInstallButton';
import { SettingsView } from './components/SettingsView';
import { useCallSession } from './hooks/useCallSession';
import { api, getAuthToken, setAuthToken } from './lib/api';
import { getCopy } from './shared/i18n';
import type {
  BlockedUserRecord,
  CallRecord,
  CallType,
  ConversationRecord,
  DeviceRecord,
  FriendshipRecord,
  Language,
  MessageRecord,
  PresenceStatus,
  SessionSummary,
  ThemeMode,
  UserAccount,
  UserPublicProfile,
} from './shared/types';

type ActiveTab = 'chats' | 'friends' | 'calls' | 'settings';

function getInitialLang(): Language {
  try {
    const saved = window.localStorage.getItem('nidaa_lang');
    return saved === 'en' ? 'en' : 'ar';
  } catch {
    return 'ar';
  }
}

function getInitialTheme(): ThemeMode {
  try {
    const saved = window.localStorage.getItem('nidaa_theme');
    if (saved === 'dark' || saved === 'light') return saved;
  } catch {
    // ignore
  }
  return 'light';
}

export default function App() {
  const [lang, setLang] = useState<Language>(getInitialLang);
  const [theme, setTheme] = useState<ThemeMode>(getInitialTheme);
  const [booting, setBooting] = useState(true);
  const [currentUser, setCurrentUser] = useState<UserAccount | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [devices, setDevices] = useState<DeviceRecord[]>([]);

  const [activeTab, setActiveTab] = useState<ActiveTab>('friends');
  const [friendships, setFriendships] = useState<FriendshipRecord[]>([]);
  const [blocked, setBlocked] = useState<BlockedUserRecord[]>([]);
  const [conversations, setConversations] = useState<ConversationRecord[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);
  const [messagesByConv, setMessagesByConv] = useState<Record<string, MessageRecord[]>>({});
  const [typingPeerUids, setTypingPeerUids] = useState<Record<string, boolean>>({});
  const [presenceByUid, setPresenceByUid] = useState<Record<string, PresenceStatus>>({});
  const [calls, setCalls] = useState<CallRecord[]>([]);
  const [actionError, setActionError] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const t = getCopy(lang);

  useEffect(() => {
    const root = document.documentElement;
    root.lang = lang;
    root.dir = lang === 'ar' ? 'rtl' : 'ltr';
    try {
      window.localStorage.setItem('nidaa_lang', lang);
    } catch {
      // ignore
    }
  }, [lang]);

  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle('dark', theme === 'dark');
    try {
      window.localStorage.setItem('nidaa_theme', theme);
    } catch {
      // ignore
    }
  }, [theme]);

  const loadWorkspaceData = useCallback(async () => {
    const [friendsRes, convsRes, callsRes] = await Promise.all([
      api.getFriends(),
      api.getConversations(),
      api.getCalls(),
    ]);
    setFriendships(friendsRes.friendships);
    setBlocked(friendsRes.blocked);
    setConversations(convsRes.conversations);
    setCalls(callsRes.calls);
  }, []);

  const refreshAccount = useCallback(async () => {
    try {
      const sessionRes = await api.getSession();
      if (!sessionRes.authenticated) {
        setAuthToken(null);
        setCurrentUser(null);
        return;
      }
      setCurrentUser(sessionRes.user);
      setSessions(sessionRes.sessions);
      setDevices(sessionRes.devices);
      await loadWorkspaceData();
    } catch {
      setAuthToken(null);
      setCurrentUser(null);
    } finally {
      setBooting(false);
    }
  }, [loadWorkspaceData]);

  useEffect(() => {
    void refreshAccount();
  }, [refreshAccount]);

  useEffect(() => {
    if (!activeConversationId || !currentUser) return;
    void api.getMessages(activeConversationId).then((res) => {
      setMessagesByConv((prev) => ({
        ...prev,
        [activeConversationId]: res.messages,
      }));
    });
  }, [activeConversationId, currentUser]);

  const sendWsSignal = useCallback((msg: Record<string, unknown>) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(msg));
    }
  }, []);

  const callSession = useCallSession({
    currentUid: currentUser?.uid || null,
    sendWsSignal,
    onCallHistoryUpdated: () => {
      void api.getCalls().then((r) => setCalls(r.calls)).catch(() => undefined);
    },
  });

  const handleWsCallEventRef = useRef(callSession.handleWsCallEvent);
  handleWsCallEventRef.current = callSession.handleWsCallEvent;

  useEffect(() => {
    if (!currentUser) {
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
      return;
    }

    let cancelled = false;
    let reconnectTimer: number | null = null;
    let attempt = 0;

    const connectWs = () => {
      if (cancelled) return;
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const token = getAuthToken();
      const qs = token ? `?token=${encodeURIComponent(token)}` : '';
      const ws = new WebSocket(`${protocol}//${window.location.host}/ws${qs}`);
      wsRef.current = ws;

      ws.onopen = () => {
        attempt = 0;
      };

      ws.onmessage = (event) => {
        try {
          const payload = JSON.parse(String(event.data)) as Record<string, unknown>;
          const type = String(payload.type || '');

          if (type === 'session:revoked') {
            setAuthToken(null);
            setCurrentUser(null);
            setActiveTab('friends');
            setActiveConversationId(null);
            setMessagesByConv({});
            setFriendships([]);
            setBlocked([]);
            setConversations([]);
            setCalls([]);
            return;
          }
          if (type === 'friends:updated') {
            void api.getFriends().then((r) => {
              setFriendships(r.friendships);
              setBlocked(r.blocked);
            });
            void api.getConversations().then((r) => setConversations(r.conversations));
            return;
          }
          if (type === 'presence:update' && typeof payload.uid === 'string') {
            const targetUid = payload.uid;
            const raw = String(payload.presence || '');
            const presence: PresenceStatus =
              raw === 'online' || raw === 'in_call' || raw === 'busy' ? raw : 'offline';
            setPresenceByUid((prev) => ({ ...prev, [targetUid]: presence }));
            setFriendships((prev) =>
              prev.map((f) =>
                f.peer?.uid === targetUid ? { ...f, peer: { ...f.peer, presence } } : f
              )
            );
            setConversations((prev) =>
              prev.map((c) =>
                c.peer?.uid === targetUid ? { ...c, peer: { ...c.peer, presence } } : c
              )
            );
            setCalls((prev) =>
              prev.map((c) =>
                c.peer?.uid === targetUid ? { ...c, peer: { ...c.peer, presence } } : c
              )
            );
            return;
          }
          if (type === 'chat:message' && payload.message) {
            const msg = payload.message as MessageRecord;
            setMessagesByConv((prev) => {
              const existing = prev[msg.conversationId] || [];
              if (existing.some((m) => m.id === msg.id)) return prev;
              return { ...prev, [msg.conversationId]: [...existing, msg] };
            });
            void api.getConversations().then((r) => setConversations(r.conversations));
            return;
          }
          if (type === 'chat:typing' && typeof payload.fromUid === 'string') {
            setTypingPeerUids((prev) => ({
              ...prev,
              [String(payload.fromUid)]: Boolean(payload.typing),
            }));
            return;
          }
          if (type.startsWith('call:') || type === 'rtc:signal') {
            void handleWsCallEventRef.current(payload);
          }
        } catch {
          // Ignore malformed message
        }
      };

      ws.onclose = () => {
        if (cancelled) return;
        const delay = Math.min(8000, 1000 * 2 ** attempt);
        attempt += 1;
        reconnectTimer = window.setTimeout(connectWs, delay);
      };
    };

    connectWs();

    return () => {
      cancelled = true;
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [currentUser?.uid]);

  const handleAuthenticated = (user: UserAccount) => {
    setCurrentUser(user);
    void refreshAccount();
  };

  const handleOpenChatWithPeer = async (peer: UserPublicProfile) => {
    setActionError(null);
    const { conversation } = await api.openDirectConversation(peer.uid);
    setConversations((prev) => {
      if (prev.some((c) => c.id === conversation.id)) return prev;
      return [conversation, ...prev];
    });
    setActiveConversationId(conversation.id);
    setActiveTab('chats');
  };

  const handleStartCall = async (peer: UserPublicProfile, callType: CallType) => {
    setActionError(null);
    try {
      await callSession.startCall(peer, callType);
    } catch {
      setActionError(
        lang === 'ar'
          ? 'تعذر بدء المكالمة. تحقق من أذونات الخصوصية أو حالة الحظر.'
          : 'Unable to start call. Check privacy or block status.'
      );
    }
  };

  const handleMessageSent = (msg: MessageRecord) => {
    setMessagesByConv((prev) => {
      const existing = prev[msg.conversationId] || [];
      if (existing.some((m) => m.id === msg.id)) return prev;
      return { ...prev, [msg.conversationId]: [...existing, msg] };
    });
    void api.getConversations().then((r) => setConversations(r.conversations));
  };

  const resetClientWorkspace = () => {
    setAuthToken(null);
    setCurrentUser(null);
    setActiveTab('friends');
    setActiveConversationId(null);
    setMessagesByConv({});
    setTypingPeerUids({});
    setPresenceByUid({});
    setFriendships([]);
    setBlocked([]);
    setConversations([]);
    setCalls([]);
  };

  const handleLogout = async () => {
    await api.logout().catch(() => undefined);
    resetClientWorkspace();
  };

  const handleLogoutAll = async () => {
    await api.logoutAll().catch(() => undefined);
    resetClientWorkspace();
  };

  const toggleLang = () => setLang((prev) => (prev === 'ar' ? 'en' : 'ar'));
  const toggleTheme = () => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));

  const pendingIncomingCount = friendships.filter(
    (f) => f.status === 'pending' && f.recipientUid === currentUser?.uid
  ).length;

  const liveFriendships = friendships.map((f) =>
    f.peer && presenceByUid[f.peer.uid]
      ? { ...f, peer: { ...f.peer, presence: presenceByUid[f.peer.uid]! } }
      : f
  );

  const liveConversations = conversations.map((c) =>
    c.peer && presenceByUid[c.peer.uid]
      ? { ...c, peer: { ...c.peer, presence: presenceByUid[c.peer.uid]! } }
      : c
  );

  return (
    <ErrorBoundary>
      {booting ? (
        <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-slate-950">
          <div className="text-sm text-slate-500 dark:text-slate-400">{t.common.loading}</div>
        </div>
      ) : !currentUser ? (
        <AuthView
          lang={lang}
          theme={theme}
          onToggleLang={toggleLang}
          onToggleTheme={toggleTheme}
          onAuthenticated={handleAuthenticated}
        />
      ) : (
        <div className="h-screen flex flex-col md:flex-row bg-slate-50 dark:bg-slate-950 overflow-hidden">
          {/* Desktop Sidebar Navigation */}
          <aside className="hidden md:flex w-64 border-e border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex-col justify-between p-4 shrink-0">
            <div className="space-y-6">
              <div className="flex items-center justify-between gap-2 px-2">
                <div className="flex items-center gap-2.5">
                  <div className="w-9 h-9 rounded-xl bg-teal-600 text-white flex items-center justify-center shrink-0">
                    <Video className="w-5 h-5" />
                  </div>
                  <span className="text-lg font-bold text-slate-900 dark:text-slate-100 whitespace-nowrap">
                    {t.appName}
                  </span>
                </div>
              </div>

              <nav aria-label="Main navigation" className="space-y-1">
                {(
                  [
                    ['chats', t.nav.chats, MessageSquare, 0],
                    ['friends', t.nav.friends, Users, pendingIncomingCount],
                    ['calls', t.nav.calls, PhoneCall, 0],
                    ['settings', t.nav.settings, Settings, 0],
                  ] as const
                ).map(([tabId, label, Icon, badgeCount]) => {
                  const active = activeTab === tabId;
                  return (
                    <button
                      key={tabId}
                      type="button"
                      onClick={() => setActiveTab(tabId)}
                      className={`w-full min-h-[44px] px-3.5 rounded-xl flex items-center justify-between gap-3 text-sm font-medium transition-colors whitespace-nowrap ${
                        active
                          ? 'bg-teal-600 text-white'
                          : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                      }`}
                    >
                      <span className="flex items-center gap-3">
                        <Icon className="w-4 h-4 shrink-0" />
                        <span>{label}</span>
                      </span>
                      {badgeCount > 0 && (
                        <span className="text-xs font-mono tabular-nums px-1.5 py-0.5 rounded bg-white/20">
                          {badgeCount}
                        </span>
                      )}
                    </button>
                  );
                })}
              </nav>
            </div>

            {/* Bottom Controls + Current User Summary */}
            <div className="space-y-3 pt-4 border-t border-slate-200 dark:border-slate-800">
              <PWAInstallButton lang={lang} variant="full" />
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={toggleLang}
                  aria-label={lang === 'ar' ? 'Switch to English' : 'التبديل إلى العربية'}
                  className="flex-1 min-h-[40px] rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 flex items-center justify-center gap-1.5"
                >
                  <Globe className="w-4 h-4" />
                  <span>{lang === 'ar' ? 'EN' : 'عربي'}</span>
                </button>
                <button
                  type="button"
                  onClick={toggleTheme}
                  aria-label={theme === 'dark' ? t.settings.lightMode : t.settings.darkMode}
                  className="min-h-[40px] min-w-[40px] rounded-xl border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 flex items-center justify-center"
                >
                  {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
                </button>
              </div>

              <div className="flex items-center gap-2.5 px-1 pt-1">
                <img
                  src={currentUser.avatarUrl}
                  alt={currentUser.displayName}
                  referrerPolicy="no-referrer"
                  className="w-9 h-9 rounded-full object-cover shrink-0 bg-slate-200 dark:bg-slate-800"
                />
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                    {currentUser.displayName}
                  </p>
                  <p dir="ltr" className="text-[11px] font-mono text-slate-500 dark:text-slate-400 truncate">
                    @{currentUser.username}
                  </p>
                </div>
              </div>
            </div>
          </aside>

          {/* Mobile Compact Top Header (<= 52px) */}
          <header className="md:hidden h-[52px] px-4 border-b border-slate-200 dark:border-slate-800 bg-white/95 dark:bg-slate-900/95 backdrop-blur-md flex items-center justify-between gap-3 shrink-0">
            <div className="flex items-center gap-2">
              <div className="w-7 h-7 rounded-lg bg-teal-600 text-white flex items-center justify-center">
                <Video className="w-4 h-4" />
              </div>
              <span className="text-base font-bold text-slate-900 dark:text-slate-100">
                {t.appName}
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={toggleLang}
                aria-label={lang === 'ar' ? 'Switch to English' : 'التبديل إلى العربية'}
                className="min-h-[36px] px-2.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200"
              >
                {lang === 'ar' ? 'EN' : 'عربي'}
              </button>
              <button
                type="button"
                onClick={toggleTheme}
                aria-label={theme === 'dark' ? t.settings.lightMode : t.settings.darkMode}
                className="min-h-[36px] min-w-[36px] rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 flex items-center justify-center"
              >
                {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
              </button>
            </div>
          </header>

          {/* Main Content Viewport */}
          <main className="flex-1 min-w-0 overflow-y-auto pb-20 md:pb-0">
            {actionError && (
              <div
                role="alert"
                className="mx-4 mt-4 rounded-xl border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/50 px-4 py-3 text-xs text-red-700 dark:text-red-300 flex items-center justify-between"
              >
                <span>{actionError}</span>
                <button
                  type="button"
                  onClick={() => setActionError(null)}
                  className="underline font-medium"
                >
                  {t.common.close}
                </button>
              </div>
            )}

            {activeTab === 'friends' && (
              <FriendsView
                lang={lang}
                currentUser={currentUser}
                friendships={liveFriendships}
                blocked={blocked}
                onRefresh={() => void loadWorkspaceData()}
                onOpenChat={(peer) => void handleOpenChatWithPeer(peer)}
                onStartCall={(peer, type) => void handleStartCall(peer, type)}
              />
            )}

            {activeTab === 'chats' && (
              <ChatsView
                lang={lang}
                currentUser={currentUser}
                conversations={liveConversations}
                activeConversationId={activeConversationId}
                messages={activeConversationId ? messagesByConv[activeConversationId] || [] : []}
                typingPeerUids={typingPeerUids}
                onSelectConversation={setActiveConversationId}
                onMessageSent={handleMessageSent}
                onStartCall={(peer, type) => void handleStartCall(peer, type)}
                onTyping={(peerUid, conversationId, typing) =>
                  sendWsSignal({ type: 'chat:typing', peerUid, conversationId, typing })
                }
              />
            )}

            {activeTab === 'calls' && (
              <CallsHistoryView
                lang={lang}
                currentUser={currentUser}
                calls={calls}
                onStartCall={(peer, type) => void handleStartCall(peer, type)}
              />
            )}

            {activeTab === 'settings' && (
              <SettingsView
                lang={lang}
                theme={theme}
                currentUser={currentUser}
                sessions={sessions}
                devices={devices}
                onToggleLang={toggleLang}
                onToggleTheme={toggleTheme}
                onUserUpdated={setCurrentUser}
                onRefreshAccount={() => void refreshAccount()}
                onLogout={() => void handleLogout()}
                onLogoutAll={() => void handleLogoutAll()}
              />
            )}
          </main>

          {/* Mobile Bottom Tab Bar (<= 64px) */}
          <nav
            aria-label="Mobile navigation"
            className="md:hidden fixed bottom-0 inset-x-0 z-30 h-16 pb-safe border-t border-slate-200 dark:border-slate-800 bg-white/95 dark:bg-slate-900/95 backdrop-blur-md grid grid-cols-4 items-center"
          >
            {(
              [
                ['chats', t.nav.chats, MessageSquare, 0],
                ['friends', t.nav.friends, Users, pendingIncomingCount],
                ['calls', t.nav.calls, PhoneCall, 0],
                ['settings', t.nav.settings, Settings, 0],
              ] as const
            ).map(([tabId, label, Icon, badgeCount]) => {
              const active = activeTab === tabId;
              return (
                <button
                  key={tabId}
                  type="button"
                  onClick={() => setActiveTab(tabId)}
                  className={`relative h-full flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium ${
                    active
                      ? 'text-teal-700 dark:text-teal-400'
                      : 'text-slate-500 dark:text-slate-400'
                  }`}
                >
                  <div className="relative">
                    <Icon className="w-5 h-5" />
                    {badgeCount > 0 && (
                      <span className="absolute -top-1.5 -end-2 min-w-[16px] h-4 px-1 rounded-full bg-teal-600 text-white text-[10px] font-mono tabular-nums flex items-center justify-center">
                        {badgeCount}
                      </span>
                    )}
                  </div>
                  <span className="truncate max-w-[72px]">{label}</span>
                </button>
              );
            })}
          </nav>

          {/* Active / Incoming Video & Audio Call Overlay */}
          {callSession.session && (
            <CallOverlay
              lang={lang}
              session={callSession.session}
              localVideoRef={callSession.localVideoRef}
              remoteVideoRef={callSession.remoteVideoRef}
              remoteAudioRef={callSession.remoteAudioRef}
              onAccept={() => void callSession.acceptIncomingCall()}
              onReject={() => void callSession.rejectIncomingCall()}
              onEnd={() => void callSession.endActiveCall()}
              onToggleMic={callSession.toggleMic}
              onToggleCamera={callSession.toggleCamera}
              onSwitchCamera={() => void callSession.switchCamera()}
              onVolumeChange={callSession.setVolume}
            />
          )}
        </div>
      )}

      <OfflineIndicator lang={lang} />
    </ErrorBoundary>
  );
}
