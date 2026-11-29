import React, { useState } from 'react';
import { Phone, PhoneIncoming, PhoneMissed, PhoneOutgoing, Video } from 'lucide-react';
import { getCopy } from '../shared/i18n';
import { formatCallDuration } from '../shared/validation';
import type { CallRecord, CallType, Language, UserAccount, UserPublicProfile } from '../shared/types';

interface CallsHistoryViewProps {
  lang: Language;
  currentUser: UserAccount;
  calls: CallRecord[];
  onStartCall: (peer: UserPublicProfile, callType: CallType) => void;
}

type CallFilter = 'all' | 'incoming' | 'outgoing' | 'missed';

export const CallsHistoryView: React.FC<CallsHistoryViewProps> = ({
  lang,
  currentUser,
  calls,
  onStartCall,
}) => {
  const t = getCopy(lang);
  const [filter, setFilter] = useState<CallFilter>('all');

  const filtered = calls.filter((c) => {
    const isIncoming = c.calleeUid === currentUser.uid;
    if (filter === 'incoming') return isIncoming && c.status !== 'missed' && c.status !== 'rejected';
    if (filter === 'outgoing') return !isIncoming;
    if (filter === 'missed') return c.status === 'missed' || c.status === 'rejected';
    return true;
  });

  const formatDateTime = (iso: string) => {
    return new Date(iso).toLocaleString(lang === 'ar' ? 'ar-SA' : 'en-US', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  };

  return (
    <div className="p-4 sm:p-6 max-w-4xl mx-auto space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
          {t.calls.title}
        </h2>

        <div className="flex items-center gap-1 p-1 rounded-xl bg-slate-200/70 dark:bg-slate-800/80 overflow-x-auto">
          {(
            [
              ['all', t.calls.filterAll],
              ['incoming', t.calls.filterIncoming],
              ['outgoing', t.calls.filterOutgoing],
              ['missed', t.calls.filterMissed],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setFilter(key)}
              className={`min-h-[36px] px-3 rounded-lg text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
                filter === key
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-sm'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 divide-y divide-slate-100 dark:divide-slate-800">
        {filtered.length === 0 ? (
          <p className="p-6 text-sm text-slate-500 dark:text-slate-400">{t.calls.empty}</p>
        ) : (
          filtered.map((call) => {
            const isIncoming = call.calleeUid === currentUser.uid;
            const isMissed = call.status === 'missed' || call.status === 'rejected';
            const peer = call.peer;
            const label = isMissed
              ? call.status === 'rejected'
                ? t.calls.rejected
                : t.calls.missed
              : isIncoming
                ? t.calls.incoming
                : t.calls.outgoing;

            return (
              <div
                key={call.id}
                className="p-4 flex items-center justify-between gap-3"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <img
                    src={peer?.avatarUrl || '/src/assets/images/avatar_portrait_one_1795988447085.jpg'}
                    alt={peer?.displayName || ''}
                    referrerPolicy="no-referrer"
                    className="w-11 h-11 rounded-full object-cover shrink-0 bg-slate-200 dark:bg-slate-800"
                  />
                  <div className="min-w-0">
                    <p
                      className={`text-sm font-semibold truncate ${
                        isMissed
                          ? 'text-red-600 dark:text-red-400'
                          : 'text-slate-900 dark:text-slate-100'
                      }`}
                    >
                      {peer?.displayName || call.roomName}
                    </p>
                    <p className="text-xs text-slate-500 dark:text-slate-400 flex items-center gap-1.5 flex-wrap">
                      {isMissed ? (
                        <PhoneMissed className="w-3.5 h-3.5 text-red-500 shrink-0" />
                      ) : isIncoming ? (
                        <PhoneIncoming className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                      ) : (
                        <PhoneOutgoing className="w-3.5 h-3.5 text-teal-600 shrink-0" />
                      )}
                      <span>{label}</span>
                      <span aria-hidden="true">·</span>
                      <span>{call.callType === 'video' ? t.calls.videoCall : t.calls.audioCall}</span>
                      {call.durationSeconds > 0 && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono tabular-nums">
                            {formatCallDuration(call.durationSeconds)}
                          </span>
                        </>
                      )}
                      <span aria-hidden="true">·</span>
                      <span className="tabular-nums">{formatDateTime(call.createdAt)}</span>
                    </p>
                  </div>
                </div>

                {peer && (
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      aria-label={`${t.friends.voiceCall} ${peer.displayName}`}
                      onClick={() => onStartCall(peer, 'audio')}
                      className="min-h-[44px] min-w-[44px] rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-teal-700 dark:text-teal-400 flex items-center justify-center"
                    >
                      <Phone className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      aria-label={`${t.friends.videoCall} ${peer.displayName}`}
                      onClick={() => onStartCall(peer, 'video')}
                      className="min-h-[44px] min-w-[44px] rounded-xl bg-teal-600 hover:bg-teal-700 text-white flex items-center justify-center"
                    >
                      <Video className="w-4 h-4" />
                    </button>
                  </div>
                )}
              </div>
            );
          })
        )}
      </section>
    </div>
  );
};
