import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ConnectionQuality,
  ConnectionState,
  Room,
  RoomEvent,
  Track,
  createLocalAudioTrack,
  createLocalVideoTrack,
  type LocalAudioTrack,
  type LocalVideoTrack,
} from 'livekit-client';
import { api } from '../lib/api';
import type { CallRecord, CallType, UserPublicProfile } from '../shared/types';

export type CallPhase =
  | 'idle'
  | 'outgoing_ringing'
  | 'incoming_ringing'
  | 'connecting'
  | 'connected'
  | 'reconnecting';

export interface ActiveCallSession {
  call: CallRecord;
  phase: CallPhase;
  micMuted: boolean;
  cameraEnabled: boolean;
  facingMode: 'user' | 'environment';
  volume: number;
  elapsedSeconds: number;
  quality: 'excellent' | 'good' | 'poor';
  mediaError: string | null;
}

interface UseCallSessionProps {
  currentUid: string | null;
  sendWsSignal: (msg: Record<string, unknown>) => void;
  onCallHistoryUpdated: () => void;
}

export function useCallSession({
  currentUid,
  sendWsSignal,
  onCallHistoryUpdated,
}: UseCallSessionProps) {
  const [session, setSession] = useState<ActiveCallSession | null>(null);
  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);

  const roomRef = useRef<Room | null>(null);
  const peerConnRef = useRef<RTCPeerConnection | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const remoteStreamRef = useRef<MediaStream | null>(null);
  const lkAudioTrackRef = useRef<LocalAudioTrack | null>(null);
  const lkVideoTrackRef = useRef<LocalVideoTrack | null>(null);
  const pendingIceRef = useRef<RTCIceCandidateInit[]>([]);
  const activeCallRef = useRef<CallRecord | null>(null);

  const cleanupMedia = useCallback(() => {
    if (roomRef.current) {
      roomRef.current.disconnect();
      roomRef.current = null;
    }
    if (lkAudioTrackRef.current) {
      lkAudioTrackRef.current.stop();
      lkAudioTrackRef.current = null;
    }
    if (lkVideoTrackRef.current) {
      lkVideoTrackRef.current.stop();
      lkVideoTrackRef.current = null;
    }
    if (peerConnRef.current) {
      peerConnRef.current.close();
      peerConnRef.current = null;
    }
    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach((t) => t.stop());
      localStreamRef.current = null;
    }
    if (remoteStreamRef.current) {
      remoteStreamRef.current.getTracks().forEach((t) => t.stop());
      remoteStreamRef.current = null;
    }
    pendingIceRef.current = [];
    if (localVideoRef.current) localVideoRef.current.srcObject = null;
    if (remoteVideoRef.current) remoteVideoRef.current.srcObject = null;
    if (remoteAudioRef.current) remoteAudioRef.current.srcObject = null;
  }, []);

  useEffect(() => {
    if (!session || session.phase !== 'connected') return;
    const timer = window.setInterval(() => {
      setSession((prev) =>
        prev && prev.phase === 'connected'
          ? { ...prev, elapsedSeconds: prev.elapsedSeconds + 1 }
          : prev
      );
    }, 1000);
    return () => window.clearInterval(timer);
  }, [session?.phase]);

  const attachLocalPreview = useCallback((stream: MediaStream | null) => {
    if (localVideoRef.current) {
      localVideoRef.current.srcObject = stream;
    }
  }, []);

  const connectMediaTransport = useCallback(
    async (call: CallRecord, isInitiator: boolean) => {
      cleanupMedia();
      activeCallRef.current = call;

      let mediaStream: MediaStream | null = null;
      try {
        if (navigator.mediaDevices?.getUserMedia) {
          mediaStream = await navigator.mediaDevices.getUserMedia({
            audio: true,
            video: call.callType === 'video' ? { facingMode: 'user' } : false,
          });
        }
      } catch {
        setSession((prev) =>
          prev ? { ...prev, mediaError: 'MEDIA_PERMISSION_DENIED' } : prev
        );
      }

      if (mediaStream) {
        localStreamRef.current = mediaStream;
        attachLocalPreview(mediaStream);
      }

      const tokenRes = await api.getLiveKitToken(call.id);

      if (tokenRes.mode === 'livekit' && tokenRes.livekitUrl && tokenRes.token) {
        const room = new Room({
          adaptiveStream: true,
          dynacast: true,
          reconnectPolicy: {
            nextRetryDelayInMs: (ctx) => Math.min(4000, 500 * (ctx.retryCount + 1)),
          },
        });
        roomRef.current = room;

        room.on(RoomEvent.ConnectionStateChanged, (state) => {
          setSession((prev) => {
            if (!prev) return prev;
            if (state === ConnectionState.Reconnecting) return { ...prev, phase: 'reconnecting' };
            if (state === ConnectionState.Connected) return { ...prev, phase: 'connected' };
            return prev;
          });
        });

        room.on(RoomEvent.ConnectionQualityChanged, (quality) => {
          const mapped =
            quality === ConnectionQuality.Excellent
              ? 'excellent'
              : quality === ConnectionQuality.Good
                ? 'good'
                : 'poor';
          setSession((prev) => (prev ? { ...prev, quality: mapped } : prev));
        });

        room.on(RoomEvent.TrackSubscribed, (track) => {
          if (track.kind === Track.Kind.Video && remoteVideoRef.current) {
            track.attach(remoteVideoRef.current);
          } else if (track.kind === Track.Kind.Audio && remoteAudioRef.current) {
            track.attach(remoteAudioRef.current);
          }
        });

        await room.connect(tokenRes.livekitUrl, tokenRes.token);

        if (mediaStream) {
          const audioTrack = mediaStream.getAudioTracks()[0];
          if (audioTrack) {
            const lkAudio = await createLocalAudioTrack();
            lkAudioTrackRef.current = lkAudio;
            await room.localParticipant.publishTrack(lkAudio);
          }
          if (call.callType === 'video') {
            const lkVideo = await createLocalVideoTrack({ facingMode: 'user' });
            lkVideoTrackRef.current = lkVideo;
            await room.localParticipant.publishTrack(lkVideo);
            if (localVideoRef.current) {
              lkVideo.attach(localVideoRef.current);
            }
          }
        }
        setSession((prev) => (prev ? { ...prev, phase: 'connected' } : prev));
        return;
      }

      // Direct WebRTC P2P Transport with STUN/TURN & automatic ICE restart
      const pc = new RTCPeerConnection({ iceServers: tokenRes.iceServers });
      peerConnRef.current = pc;

      const remoteStream = new MediaStream();
      remoteStreamRef.current = remoteStream;

      if (mediaStream) {
        mediaStream.getTracks().forEach((track) => {
          pc.addTrack(track, mediaStream!);
        });
      }

      pc.ontrack = (event) => {
        event.streams[0]?.getTracks().forEach((track) => {
          remoteStream.addTrack(track);
        });
        if (remoteVideoRef.current && call.callType === 'video') {
          remoteVideoRef.current.srcObject = remoteStream;
        }
        if (remoteAudioRef.current) {
          remoteAudioRef.current.srcObject = remoteStream;
        }
      };

      const peerUid = call.callerUid === currentUid ? call.calleeUid : call.callerUid;

      pc.onicecandidate = (event) => {
        if (event.candidate) {
          sendWsSignal({
            type: 'rtc:signal',
            callId: call.id,
            targetUid: peerUid,
            signal: { kind: 'ice', candidate: event.candidate.toJSON() },
          });
        }
      };

      pc.oniceconnectionstatechange = () => {
        if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
          setSession((prev) => (prev ? { ...prev, phase: 'connected' } : prev));
        } else if (pc.iceConnectionState === 'disconnected') {
          setSession((prev) => (prev ? { ...prev, phase: 'reconnecting' } : prev));
          if (isInitiator && typeof pc.restartIce === 'function') {
            pc.restartIce();
          }
        }
      };

      if (isInitiator) {
        const offer = await pc.createOffer({
          offerToReceiveAudio: true,
          offerToReceiveVideo: call.callType === 'video',
        });
        await pc.setLocalDescription(offer);
        sendWsSignal({
          type: 'rtc:signal',
          callId: call.id,
          targetUid: peerUid,
          signal: { kind: 'offer', sdp: offer },
        });
      }
      setSession((prev) => (prev ? { ...prev, phase: 'connected' } : prev));
    },
    [attachLocalPreview, cleanupMedia, currentUid, sendWsSignal]
  );

  const startCall = useCallback(async (peer: UserPublicProfile, callType: CallType) => {
    const { call } = await api.initiateCall(peer.uid, callType);
    activeCallRef.current = call;
    setSession({
      call,
      phase: 'outgoing_ringing',
      micMuted: false,
      cameraEnabled: callType === 'video',
      facingMode: 'user',
      volume: 1,
      elapsedSeconds: 0,
      quality: 'excellent',
      mediaError: null,
    });
  }, []);

  const receiveIncomingCall = useCallback((call: CallRecord) => {
    if (activeCallRef.current) return;
    activeCallRef.current = call;
    setSession({
      call,
      phase: 'incoming_ringing',
      micMuted: false,
      cameraEnabled: call.callType === 'video',
      facingMode: 'user',
      volume: 1,
      elapsedSeconds: 0,
      quality: 'excellent',
      mediaError: null,
    });
  }, []);

  const acceptIncomingCall = useCallback(async () => {
    const current = activeCallRef.current;
    if (!current) return;
    setSession((prev) => (prev ? { ...prev, phase: 'connecting' } : prev));
    const { call } = await api.respondCall(current.id, 'accept');
    await connectMediaTransport(call, false);
    onCallHistoryUpdated();
  }, [connectMediaTransport, onCallHistoryUpdated]);

  const rejectIncomingCall = useCallback(async () => {
    const current = activeCallRef.current;
    if (!current) return;
    await api.respondCall(current.id, 'reject').catch(() => undefined);
    cleanupMedia();
    activeCallRef.current = null;
    setSession(null);
    onCallHistoryUpdated();
  }, [cleanupMedia, onCallHistoryUpdated]);

  const endActiveCall = useCallback(async () => {
    const current = activeCallRef.current;
    if (!current) {
      cleanupMedia();
      setSession(null);
      return;
    }
    const reason =
      session?.phase === 'outgoing_ringing' && current.callerUid === currentUid
        ? 'missed'
        : 'ended';
    await api.endCall(current.id, reason).catch(() => undefined);
    cleanupMedia();
    activeCallRef.current = null;
    setSession(null);
    onCallHistoryUpdated();
  }, [cleanupMedia, currentUid, onCallHistoryUpdated, session?.phase]);

  const handleWsCallEvent = useCallback(
    async (payload: Record<string, unknown>) => {
      const type = String(payload.type || '');
      if (type === 'call:incoming' && payload.call) {
        receiveIncomingCall(payload.call as CallRecord);
        return;
      }
      if (type === 'call:accepted' && payload.call) {
        const call = payload.call as CallRecord;
        if (activeCallRef.current?.id === call.id && call.callerUid === currentUid) {
          setSession((prev) => (prev ? { ...prev, call, phase: 'connecting' } : prev));
          await connectMediaTransport(call, true);
          onCallHistoryUpdated();
        }
        return;
      }
      if ((type === 'call:rejected' || type === 'call:ended') && payload.call) {
        const call = payload.call as CallRecord;
        if (activeCallRef.current?.id === call.id) {
          cleanupMedia();
          activeCallRef.current = null;
          setSession(null);
        }
        onCallHistoryUpdated();
        return;
      }
      if (type === 'rtc:signal' && payload.callId === activeCallRef.current?.id) {
        const pc = peerConnRef.current;
        const signal = payload.signal as {
          kind: 'offer' | 'answer' | 'ice';
          sdp?: RTCSessionDescriptionInit;
          candidate?: RTCIceCandidateInit;
        };
        if (!pc || !signal) return;
        if (signal.kind === 'offer' && signal.sdp) {
          await pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));
          for (const cand of pendingIceRef.current) {
            await pc.addIceCandidate(new RTCIceCandidate(cand)).catch(() => undefined);
          }
          pendingIceRef.current = [];
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          sendWsSignal({
            type: 'rtc:signal',
            callId: String(payload.callId),
            targetUid: String(payload.fromUid),
            signal: { kind: 'answer', sdp: answer },
          });
        } else if (signal.kind === 'answer' && signal.sdp) {
          await pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));
          for (const cand of pendingIceRef.current) {
            await pc.addIceCandidate(new RTCIceCandidate(cand)).catch(() => undefined);
          }
          pendingIceRef.current = [];
        } else if (signal.kind === 'ice' && signal.candidate) {
          if (pc.remoteDescription) {
            await pc.addIceCandidate(new RTCIceCandidate(signal.candidate)).catch(() => undefined);
          } else {
            pendingIceRef.current.push(signal.candidate);
          }
        }
      }
    },
    [
      cleanupMedia,
      connectMediaTransport,
      currentUid,
      onCallHistoryUpdated,
      receiveIncomingCall,
      sendWsSignal,
    ]
  );

  const toggleMic = useCallback(() => {
    setSession((prev) => {
      if (!prev) return prev;
      const nextMuted = !prev.micMuted;
      localStreamRef.current?.getAudioTracks().forEach((t) => {
        t.enabled = !nextMuted;
      });
      if (lkAudioTrackRef.current) {
        if (nextMuted) void lkAudioTrackRef.current.mute();
        else void lkAudioTrackRef.current.unmute();
      }
      return { ...prev, micMuted: nextMuted };
    });
  }, []);

  const toggleCamera = useCallback(() => {
    setSession((prev) => {
      if (!prev || prev.call.callType !== 'video') return prev;
      const nextEnabled = !prev.cameraEnabled;
      localStreamRef.current?.getVideoTracks().forEach((t) => {
        t.enabled = nextEnabled;
      });
      if (lkVideoTrackRef.current) {
        if (nextEnabled) void lkVideoTrackRef.current.unmute();
        else void lkVideoTrackRef.current.mute();
      }
      return { ...prev, cameraEnabled: nextEnabled };
    });
  }, []);

  const switchCamera = useCallback(async () => {
    if (!session || session.call.callType !== 'video') return;
    const nextFacing = session.facingMode === 'user' ? 'environment' : 'user';
    try {
      const nextStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: nextFacing } },
      });
      const newTrack = nextStream.getVideoTracks()[0];
      if (!newTrack) return;

      const oldTrack = localStreamRef.current?.getVideoTracks()[0];
      if (oldTrack && localStreamRef.current) {
        localStreamRef.current.removeTrack(oldTrack);
        oldTrack.stop();
        localStreamRef.current.addTrack(newTrack);
      }

      if (peerConnRef.current) {
        const sender = peerConnRef.current
          .getSenders()
          .find((s) => s.track && s.track.kind === 'video');
        if (sender) {
          await sender.replaceTrack(newTrack);
        }
      }

      if (lkVideoTrackRef.current) {
        await lkVideoTrackRef.current.restartTrack({ facingMode: nextFacing });
      }

      attachLocalPreview(localStreamRef.current);
      setSession((prev) => (prev ? { ...prev, facingMode: nextFacing } : prev));
    } catch {
      // Device has single camera or permission denied
    }
  }, [attachLocalPreview, session]);

  const setVolume = useCallback((vol: number) => {
    const clamped = Math.max(0, Math.min(1, vol));
    if (remoteAudioRef.current) {
      remoteAudioRef.current.volume = clamped;
    }
    setSession((prev) => (prev ? { ...prev, volume: clamped } : prev));
  }, []);

  return {
    session,
    localVideoRef,
    remoteVideoRef,
    remoteAudioRef,
    startCall,
    acceptIncomingCall,
    rejectIncomingCall,
    endActiveCall,
    handleWsCallEvent,
    toggleMic,
    toggleCamera,
    switchCamera,
    setVolume,
  };
}
