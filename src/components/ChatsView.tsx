import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  FileText,
  Paperclip,
  Phone,
  Send,
  Video,
} from 'lucide-react';
import { api } from '../lib/api';
import { getCopy } from '../shared/i18n';
import { isSafeMediaUrl } from '../shared/validation';
import type {
  CallType,
  ConversationRecord,
  Language,
  MessageRecord,
  UserAccount,
  UserPublicProfile,
} from '../shared/types';
import {
  PresenceAvatarDot,
  getPresenceLabel,
  getPresenceTextClass,
} from './PresenceIndicator';

interface ChatsViewProps {
  lang: Language;
  currentUser: UserAccount;
  conversations: ConversationRecord[];
  activeConversationId: string | null;
  messages: MessageRecord[];
  typingPeerUids: Record<string, boolean>;
  onSelectConversation: (conversationId: string | null) => void;
  onMessageSent: (msg: MessageRecord) => void;
  onStartCall: (peer: UserPublicProfile, callType: CallType) => void;
  onTyping: (peerUid: string, conversationId: string, typing: boolean) => void;
}

export const ChatsView: React.FC<ChatsViewProps> = ({
  lang,
  currentUser,
  conversations,
  activeConversationId,
  messages,
  typingPeerUids,
  onSelectConversation,
  onMessageSent,
  onStartCall,
  onTyping,
}) => {
  const t = getCopy(lang);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const activeConv = conversations.find((c) => c.id === activeConversationId) || null;
  const activePeer = activeConv?.peer || null;

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length, activeConversationId]);

  const handleSendText = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeConv || !text.trim() || sending) return;
    setSending(true);
    setError(null);
    try {
      const { message } = await api.sendMessage(activeConv.id, {
        type: 'text',
        text: text.trim(),
      });
      setText('');
      if (activePeer) onTyping(activePeer.uid, activeConv.id, false);
      onMessageSent(message);
    } catch {
      setError(t.chats.blockedBanner);
    } finally {
      setSending(false);
    }
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !activeConv) return;
    setUploading(true);
    setError(null);
    try {
      const uploaded = await api.uploadFile(file, { conversationId: activeConv.id });
      const msgType = uploaded.mimeType.startsWith('image/') ? 'image' : 'file';
      const { message } = await api.sendMessage(activeConv.id, {
        type: msgType,
        text: '',
        attachmentUrl: uploaded.url,
        attachmentName: uploaded.name,
        attachmentMime: uploaded.mimeType,
      });
      onMessageSent(message);
    } catch {
      setError(t.common.errorGeneric);
    } finally {
      setUploading(false);
    }
  };

  const formatTime = (iso: string | null) => {
    if (!iso) return '';
    return new Date(iso).toLocaleTimeString(lang === 'ar' ? 'ar-SA' : 'en-US', {
      hour: '2-digit',
      minute: '2-digit',
    });
  };

  return (
    <div className="h-full flex bg-slate-50 dark:bg-slate-950 overflow-hidden">
      {/* Conversation List */}
      <aside
        className={`w-full md:w-80 lg:w-96 border-e border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex flex-col shrink-0 ${
          activeConv ? 'hidden md:flex' : 'flex'
        }`}
      >
        <div className="p-4 border-b border-slate-200 dark:border-slate-800">
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
            {t.chats.title}
          </h2>
        </div>

        <div className="flex-1 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
          {conversations.length === 0 ? (
            <p className="p-6 text-sm text-slate-500 dark:text-slate-400">
              {t.chats.emptyConversations}
            </p>
          ) : (
            conversations.map((conv) => {
              const peer = conv.peer;
              const selected = conv.id === activeConversationId;
              return (
                <button
                  key={conv.id}
                  type="button"
                  data-testid={`chat-row-${peer?.uid || conv.id}`}
                  onClick={() => onSelectConversation(conv.id)}
                  className={`w-full min-h-[68px] px-4 py-3 flex items-center gap-3 text-start transition-colors ${
                    selected
                      ? 'bg-teal-50/70 dark:bg-teal-950/30'
                      : 'hover:bg-slate-50 dark:hover:bg-slate-800/50'
                  }`}
                >
                  <div className="relative shrink-0">
                    <img
                      src={peer?.avatarUrl || '/src/assets/images/avatar_portrait_one_1795988447085.jpg'}
                      alt={peer?.displayName || ''}
                      referrerPolicy="no-referrer"
                      className="w-11 h-11 rounded-full object-cover bg-slate-200 dark:bg-slate-800"
                    />
                    {peer && <PresenceAvatarDot status={peer.presence} lang={lang} />}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                        {peer?.displayName || conv.id}
                      </span>
                      <span className="text-[11px] text-slate-400 tabular-nums shrink-0">
                        {formatTime(conv.lastMessageAt)}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 text-xs mt-0.5 min-w-0">
                      {peer && (
                        <>
                          <span className={`shrink-0 ${getPresenceTextClass(peer.presence)}`}>
                            {getPresenceLabel(peer.presence, lang)}
                          </span>
                          <span aria-hidden="true" className="text-slate-300 dark:text-slate-600 shrink-0">
                            ·
                          </span>
                        </>
                      )}
                      <span className="text-slate-500 dark:text-slate-400 truncate">
                        {peer && typingPeerUids[peer.uid]
                          ? '...'
                          : conv.lastMessageText || (peer ? `@${peer.username}` : '')}
                      </span>
                    </div>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      {/* Active Chat Thread */}
      <section
        className={`flex-1 flex flex-col min-w-0 ${activeConv ? 'flex' : 'hidden md:flex'}`}
      >
        {!activeConv || !activePeer ? (
          <div className="flex-1 flex items-center justify-center p-6 text-center">
            <p className="text-sm text-slate-500 dark:text-slate-400 max-w-xs">
              {t.chats.selectHint}
            </p>
          </div>
        ) : (
          <>
            {/* Thread Header */}
            <header className="h-16 px-4 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex items-center justify-between gap-3 shrink-0">
              <div className="flex items-center gap-3 min-w-0">
                <button
                  type="button"
                  aria-label={t.common.close}
                  onClick={() => onSelectConversation(null)}
                  className="md:hidden min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl text-slate-600 dark:text-slate-300"
                >
                  {lang === 'ar' ? (
                    <ArrowRight className="w-5 h-5" />
                  ) : (
                    <ArrowLeft className="w-5 h-5" />
                  )}
                </button>
                <div className="relative shrink-0">
                  <img
                    src={activePeer.avatarUrl}
                    alt={activePeer.displayName}
                    referrerPolicy="no-referrer"
                    className="w-10 h-10 rounded-full object-cover"
                  />
                  <PresenceAvatarDot status={activePeer.presence} lang={lang} />
                </div>
                <div className="min-w-0">
                  <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                    {activePeer.displayName}
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400 truncate flex items-center gap-1.5">
                    {typingPeerUids[activePeer.uid] ? (
                      <span>...</span>
                    ) : (
                      <>
                        <span className={getPresenceTextClass(activePeer.presence)}>
                          {getPresenceLabel(activePeer.presence, lang)}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span dir="ltr" className="font-mono">@{activePeer.username}</span>
                      </>
                    )}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  aria-label={`${t.friends.voiceCall} ${activePeer.displayName}`}
                  onClick={() => onStartCall(activePeer, 'audio')}
                  className="min-h-[44px] min-w-[44px] rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-teal-700 dark:text-teal-400 flex items-center justify-center transition-colors"
                >
                  <Phone className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  aria-label={`${t.friends.videoCall} ${activePeer.displayName}`}
                  onClick={() => onStartCall(activePeer, 'video')}
                  className="min-h-[44px] min-w-[44px] rounded-xl bg-teal-600 hover:bg-teal-700 text-white flex items-center justify-center transition-colors"
                >
                  <Video className="w-4 h-4" />
                </button>
              </div>
            </header>

            {/* Messages */}
            <div className="flex-1 overflow-y-auto p-4 space-y-3">
              {messages.length === 0 ? (
                <p className="text-center text-xs text-slate-500 dark:text-slate-400 py-8">
                  {t.chats.noMessages}
                </p>
              ) : (
                messages.map((msg) => {
                  const mine = msg.senderUid === currentUser.uid;
                  const safeUrl = isSafeMediaUrl(msg.attachmentUrl) ? msg.attachmentUrl : undefined;
                  return (
                    <div
                      key={msg.id}
                      className={`flex flex-col ${mine ? 'items-end' : 'items-start'}`}
                    >
                      <div
                        className={`max-w-[78%] sm:max-w-md rounded-2xl px-4 py-2.5 text-sm space-y-2 ${
                          mine
                            ? 'bg-teal-600 text-white'
                            : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100'
                        }`}
                      >
                        {msg.type === 'image' && safeUrl && (
                          <img
                            src={safeUrl}
                            alt={msg.attachmentName || 'Attachment'}
                            referrerPolicy="no-referrer"
                            className="rounded-xl max-h-64 w-auto object-cover"
                          />
                        )}
                        {msg.type === 'file' && safeUrl && (
                          <a
                            href={safeUrl}
                            download={msg.attachmentName || 'file'}
                            className={`flex items-center gap-2 underline text-xs ${
                              mine ? 'text-teal-50' : 'text-teal-700 dark:text-teal-400'
                            }`}
                          >
                            <FileText className="w-4 h-4 shrink-0" />
                            <span className="truncate">{msg.attachmentName || t.chats.downloadFile}</span>
                          </a>
                        )}
                        {msg.text && <p className="whitespace-pre-wrap break-words">{msg.text}</p>}
                      </div>
                      <span className="text-[10px] text-slate-400 mt-1 px-1 tabular-nums">
                        {formatTime(msg.createdAt)}
                      </span>
                    </div>
                  );
                })
              )}
              <div ref={endRef} />
            </div>

            {error && (
              <div className="px-4 py-2 bg-red-50 dark:bg-red-950/50 text-xs text-red-700 dark:text-red-300">
                {error}
              </div>
            )}

            {/* Composer */}
            <form
              onSubmit={handleSendText}
              className="p-3 border-t border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex items-center gap-2 shrink-0"
            >
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*,.pdf,.txt,.zip"
                onChange={(e) => void handleFileChange(e)}
                className="hidden"
              />
              <button
                type="button"
                aria-label={t.chats.attach}
                disabled={uploading}
                onClick={() => fileInputRef.current?.click()}
                className="min-h-[44px] min-w-[44px] rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 flex items-center justify-center shrink-0"
              >
                <Paperclip className="w-4 h-4" />
              </button>
              <label htmlFor="chat-message-input" className="sr-only">
                {t.chats.typeMessage}
              </label>
              <input
                id="chat-message-input"
                type="text"
                value={text}
                onChange={(e) => {
                  setText(e.target.value);
                  onTyping(activePeer.uid, activeConv.id, e.target.value.length > 0);
                }}
                placeholder={uploading ? t.chats.uploading : t.chats.typeMessage}
                className="flex-1 min-h-[44px] px-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 text-sm focus:outline-none focus:ring-2 focus:ring-teal-600"
              />
              <button
                type="submit"
                aria-label={t.chats.send}
                disabled={sending || !text.trim()}
                className="min-h-[44px] px-4 rounded-xl bg-teal-600 hover:bg-teal-700 disabled:opacity-50 text-white text-sm font-medium flex items-center justify-center gap-1.5 shrink-0"
              >
                <Send className="w-4 h-4" />
                <span className="hidden sm:inline">{t.chats.send}</span>
              </button>
            </form>
          </>
        )}
      </section>
    </div>
  );
};
