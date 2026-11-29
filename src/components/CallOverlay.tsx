import React from 'react';
import {
  Mic,
  MicOff,
  Phone,
  PhoneOff,
  RefreshCw,
  Signal,
  Video,
  VideoOff,
  Volume2,
} from 'lucide-react';
import type { ActiveCallSession } from '../hooks/useCallSession';
import { getCopy } from '../shared/i18n';
import { formatCallDuration } from '../shared/validation';
import type { Language } from '../shared/types';

interface CallOverlayProps {
  lang: Language;
  session: ActiveCallSession;
  localVideoRef: React.RefObject<HTMLVideoElement | null>;
  remoteVideoRef: React.RefObject<HTMLVideoElement | null>;
  remoteAudioRef: React.RefObject<HTMLAudioElement | null>;
  onAccept: () => void;
  onReject: () => void;
  onEnd: () => void;
  onToggleMic: () => void;
  onToggleCamera: () => void;
  onSwitchCamera: () => void;
  onVolumeChange: (val: number) => void;
}

export const CallOverlay: React.FC<CallOverlayProps> = ({
  lang,
  session,
  localVideoRef,
  remoteVideoRef,
  remoteAudioRef,
  onAccept,
  onReject,
  onEnd,
  onToggleMic,
  onToggleCamera,
  onSwitchCamera,
  onVolumeChange,
}) => {
  const t = getCopy(lang);
  const peer = session.call.peer;
  const isVideo = session.call.callType === 'video';

  if (session.phase === 'incoming_ringing') {
    return (
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t.calls.incomingTitle}
        className="fixed inset-0 z-50 bg-slate-950/90 backdrop-blur-md flex items-center justify-center p-6"
      >
        <div className="w-full max-w-sm rounded-3xl bg-slate-900 border border-slate-800 p-8 text-center space-y-6 text-white">
          <div className="space-y-1">
            <p className="text-xs font-medium text-teal-400">
              {isVideo ? t.calls.videoCall : t.calls.audioCall} · {t.calls.incomingTitle}
            </p>
          </div>
          <img
            src={peer?.avatarUrl || '/src/assets/images/avatar_portrait_one_1795988447085.jpg'}
            alt={peer?.displayName || ''}
            referrerPolicy="no-referrer"
            className="w-24 h-24 rounded-full object-cover mx-auto ring-4 ring-teal-500/30"
          />
          <div>
            <h2 className="text-xl font-bold">{peer?.displayName || session.call.callerUid}</h2>
            <p dir="ltr" className="text-xs font-mono text-slate-400 mt-1">
              {peer ? `@${peer.username}` : ''}
            </p>
          </div>

          <div className="flex items-center justify-center gap-6 pt-2">
            <button
              type="button"
              onClick={onReject}
              aria-label={t.calls.rejectCall}
              className="w-16 h-16 rounded-full bg-red-600 hover:bg-red-700 text-white flex items-center justify-center transition-colors"
            >
              <PhoneOff className="w-6 h-6" />
            </button>
            <button
              type="button"
              onClick={onAccept}
              aria-label={t.calls.acceptCall}
              className="w-16 h-16 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white flex items-center justify-center transition-colors"
            >
              {isVideo ? <Video className="w-6 h-6" /> : <Phone className="w-6 h-6" />}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={isVideo ? t.calls.videoCall : t.calls.audioCall}
      className="fixed inset-0 z-50 bg-slate-950 text-white flex flex-col justify-between overflow-hidden"
    >
      <audio ref={remoteAudioRef} autoPlay playsInline className="hidden" />

      {/* Remote Video Stage */}
      {isVideo ? (
        <video
          ref={remoteVideoRef}
          autoPlay
          playsInline
          className="absolute inset-0 w-full h-full object-cover bg-slate-950"
        />
      ) : (
        <div className="absolute inset-0 bg-gradient-to-b from-slate-900 via-slate-950 to-slate-950" />
      )}

      {/* Top Scrim & Status */}
      <header className="relative z-10 p-5 sm:p-6 bg-gradient-to-b from-black/75 via-black/35 to-transparent flex items-start justify-between gap-4">
        <div className="space-y-1">
          <h2 className="text-lg sm:text-xl font-bold">{peer?.displayName || session.call.calleeUid}</h2>
          <p className="text-xs text-slate-200 flex items-center gap-2 font-mono tabular-nums">
            <span>
              {session.phase === 'outgoing_ringing' && t.calls.callingTitle}
              {session.phase === 'connecting' && t.calls.connecting}
              {session.phase === 'reconnecting' && t.calls.reconnecting}
              {session.phase === 'connected' && formatCallDuration(session.elapsedSeconds)}
            </span>
            <span aria-hidden="true">·</span>
            <span className="inline-flex items-center gap-1">
              <Signal className="w-3.5 h-3.5 text-teal-400" />
              {session.quality}
            </span>
          </p>
          {session.mediaError && (
            <p className="text-xs text-amber-300 mt-1">{t.calls.mediaPermissionError}</p>
          )}
        </div>

        {/* Local PiP Preview */}
        {isVideo && (
          <div className="w-28 sm:w-36 aspect-[3/4] rounded-2xl overflow-hidden border border-white/20 bg-slate-900 shadow-xl shrink-0">
            <video
              ref={localVideoRef}
              autoPlay
              muted
              playsInline
              className={`w-full h-full object-cover ${session.cameraEnabled ? '' : 'hidden'}`}
            />
            {!session.cameraEnabled && (
              <div className="w-full h-full flex items-center justify-center text-slate-400">
                <VideoOff className="w-6 h-6" />
              </div>
            )}
          </div>
        )}
      </header>

      {/* Center Avatar for Voice Call or Ringing */}
      {(!isVideo || session.phase === 'outgoing_ringing' || session.phase === 'connecting') && (
        <div className="relative z-10 flex flex-col items-center justify-center gap-4 px-4">
          <img
            src={peer?.avatarUrl || '/src/assets/images/avatar_portrait_one_1795988447085.jpg'}
            alt={peer?.displayName || ''}
            referrerPolicy="no-referrer"
            className="w-28 h-28 sm:w-32 sm:h-32 rounded-full object-cover ring-4 ring-white/15"
          />
          <p className="text-sm text-slate-300">
            {session.phase === 'outgoing_ringing' && t.calls.callingTitle}
            {session.phase === 'connecting' && t.calls.connecting}
            {session.phase === 'reconnecting' && t.calls.reconnecting}
          </p>
        </div>
      )}

      {/* Bottom Controls Bar */}
      <footer className="relative z-10 p-5 sm:p-8 bg-gradient-to-t from-black/85 via-black/45 to-transparent flex flex-col items-center gap-4 pb-safe">
        {/* Volume Control */}
        <div className="flex items-center gap-2.5 w-full max-w-xs px-4 py-2 rounded-2xl bg-white/10 backdrop-blur-md">
          <Volume2 className="w-4 h-4 text-slate-200 shrink-0" />
          <label htmlFor="call-volume" className="sr-only">
            {t.calls.speakerVolume}
          </label>
          <input
            id="call-volume"
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={session.volume}
            onChange={(e) => onVolumeChange(Number(e.target.value))}
            className="w-full accent-teal-400"
          />
        </div>

        {/* Action Buttons */}
        <div className="flex items-center justify-center gap-3 sm:gap-5">
          <button
            type="button"
            onClick={onToggleMic}
            aria-label={session.micMuted ? t.calls.unmuteMic : t.calls.muteMic}
            className={`w-14 h-14 rounded-full flex items-center justify-center transition-colors ${
              session.micMuted
                ? 'bg-white text-slate-950'
                : 'bg-white/15 hover:bg-white/25 text-white'
            }`}
          >
            {session.micMuted ? <MicOff className="w-5 h-5" /> : <Mic className="w-5 h-5" />}
          </button>

          {isVideo && (
            <>
              <button
                type="button"
                onClick={onToggleCamera}
                aria-label={session.cameraEnabled ? t.calls.cameraOff : t.calls.cameraOn}
                className={`w-14 h-14 rounded-full flex items-center justify-center transition-colors ${
                  !session.cameraEnabled
                    ? 'bg-white text-slate-950'
                    : 'bg-white/15 hover:bg-white/25 text-white'
                }`}
              >
                {session.cameraEnabled ? (
                  <Video className="w-5 h-5" />
                ) : (
                  <VideoOff className="w-5 h-5" />
                )}
              </button>
              <button
                type="button"
                onClick={onSwitchCamera}
                aria-label={t.calls.switchCamera}
                className="w-14 h-14 rounded-full bg-white/15 hover:bg-white/25 text-white flex items-center justify-center transition-colors"
              >
                <RefreshCw className="w-5 h-5" />
              </button>
            </>
          )}

          <button
            type="button"
            onClick={onEnd}
            aria-label={t.calls.endCall}
            className="w-16 h-14 rounded-full bg-red-600 hover:bg-red-700 text-white flex items-center justify-center transition-colors"
          >
            <PhoneOff className="w-6 h-6" />
          </button>
        </div>
      </footer>
    </div>
  );
};
