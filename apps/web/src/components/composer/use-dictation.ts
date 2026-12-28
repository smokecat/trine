import { useCallback, useEffect, useRef, useState } from 'react';
import {
  SPEECH_MAX_AUDIO_BYTES,
  SPEECH_MAX_DURATION_SEC,
  type SpeechMime,
} from '@trine/core/protocol';
import { toast } from 'sonner';
import type { TrineClient } from '@/lib/client.ts';
import { SpeechClientError } from '@/lib/speech.ts';
import {
  blobToBase64,
  checkDictationSupport,
  classifyMicError,
  insertDictation,
  normalizeSpeechMime,
  pickRecorderMime,
} from './dictation-model.ts';

export interface SpeechCapability {
  maxAudioBytes: number;
  maxDurationSec: number;
}

export interface ComposerDictation {
  phase: 'idle' | 'requesting' | 'recording' | 'transcribing' | 'failed' | 'pending_insert';
  /** Disabled reason when idle (e.g. machine offline); undefined when ready to record */
  disabledReason?: string | undefined;
  elapsedSec: number;
  maxDurationSec: number;
  errorMessage?: string | undefined;
  canRetry?: boolean | undefined;
  pendingText?: string | undefined;
  /** True during recording/transcribing or briefly right after insertion to block accidental send */
  blockSend: boolean;
  onStart: () => void;
  onFinish: () => void;
  onCancel: () => void;
  onRetry: () => void;
  onDiscard: () => void;
  onInsertPending: () => void;
}

interface RetainedAudio {
  blob: Blob;
  mime: SpeechMime;
}

const TARGET_BITRATE = 24_000;
const AUTO_STOP_BYTE_RATIO = 0.92;
const SEND_COOLDOWN_MS = 450;

export function useDictation({
  sessionKey,
  machineId,
  client,
  capability,
  online,
  draft,
  onApplyDraft,
}: {
  sessionKey: string;
  machineId: string;
  client: TrineClient | null;
  capability: SpeechCapability | undefined;
  online: boolean;
  draft: string;
  /** Apply dictation text into the composer (returns selection snapshot used if needed) */
  onApplyDraft: (updater: (current: string, selection: { start: number; end: number } | null) => { text: string; caret: number }) => void;
}): ComposerDictation | undefined {
  const [phase, setPhase] = useState<ComposerDictation['phase']>('idle');
  const [elapsedSec, setElapsedSec] = useState(0);
  const [errorMessage, setErrorMessage] = useState<string | undefined>(undefined);
  const [canRetry, setCanRetry] = useState(false);
  const [pendingText, setPendingText] = useState<string | undefined>(undefined);
  const [sendCooldown, setSendCooldown] = useState(false);

  const maxAudioBytes = Math.min(capability?.maxAudioBytes ?? SPEECH_MAX_AUDIO_BYTES, SPEECH_MAX_AUDIO_BYTES);
  const maxDurationSec = Math.min(capability?.maxDurationSec ?? SPEECH_MAX_DURATION_SEC, SPEECH_MAX_DURATION_SEC);

  const draftRef = useRef(draft);
  const draftVersionRef = useRef(0);
  if (draftRef.current !== draft) {
    draftRef.current = draft;
    draftVersionRef.current++;
  }

  const sessionKeyRef = useRef(sessionKey);
  sessionKeyRef.current = sessionKey;

  const attemptRef = useRef(0);
  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const chunkBytesRef = useRef(0);
  const chosenMimeRef = useRef<SpeechMime>('audio/webm');
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const startedAtRef = useRef(0);
  const autoStoppedRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const retainedRef = useRef<RetainedAudio | null>(null);
  const draftVersionAtStartRef = useRef(0);
  const cooldownTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const stopTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const releaseTracks = useCallback(() => {
    const stream = streamRef.current;
    streamRef.current = null;
    if (stream) {
      for (const track of stream.getTracks()) {
        track.onended = null;
        try { track.stop(); } catch { /* ignore */ }
      }
    }
  }, []);

  const clearAll = useCallback(() => {
    attemptRef.current++;
    stopTimer();
    if (cooldownTimerRef.current !== null) {
      clearTimeout(cooldownTimerRef.current);
      cooldownTimerRef.current = null;
    }
    setSendCooldown(false);
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    const rec = recorderRef.current;
    recorderRef.current = null;
    if (rec && rec.state !== 'inactive') {
      rec.ondataavailable = null;
      rec.onstop = null;
      rec.onerror = null;
      try { rec.stop(); } catch { /* ignore */ }
    }
    releaseTracks();
    chunksRef.current = [];
    chunkBytesRef.current = 0;
    retainedRef.current = null;
    autoStoppedRef.current = false;
    setPhase('idle');
    setElapsedSec(0);
    setErrorMessage(undefined);
    setCanRetry(false);
    setPendingText(undefined);
  }, [releaseTracks, stopTimer]);

  // Reset cleanly whenever switching sessions or unmounting.
  useEffect(() => {
    clearAll();
    return () => {
      clearAll();
    };
  }, [sessionKey, clearAll]);

  const armCooldown = useCallback(() => {
    setSendCooldown(true);
    if (cooldownTimerRef.current !== null) clearTimeout(cooldownTimerRef.current);
    cooldownTimerRef.current = setTimeout(() => {
      cooldownTimerRef.current = null;
      setSendCooldown(false);
    }, SEND_COOLDOWN_MS);
  }, []);

  const runTranscribe = useCallback(
    async (audio: RetainedAudio, attempt: number, originKey: string) => {
      if (!client) {
        setPhase('failed');
        setErrorMessage('尚未连接到机器。');
        setCanRetry(true);
        return;
      }
      setPhase('transcribing');
      setErrorMessage(undefined);
      setCanRetry(false);
      retainedRef.current = audio;

      const ac = new AbortController();
      abortRef.current = ac;
      try {
        const b64 = await blobToBase64(audio.blob);
        if (attempt !== attemptRef.current || originKey !== sessionKeyRef.current) return;
        const text = await client.speech.transcribe(machineId, audio.mime, b64, ac.signal);
        if (attempt !== attemptRef.current || originKey !== sessionKeyRef.current) return;

        retainedRef.current = null;
        abortRef.current = null;
        setElapsedSec(0);

        // If user edited the draft at any point while recording/waiting, hold transcript for explicit insertion.
        if (draftVersionRef.current !== draftVersionAtStartRef.current) {
          setPendingText(text);
          setPhase('pending_insert');
          return;
        }

        setPhase('idle');
        armCooldown();
        onApplyDraft((current, sel) => insertDictation(current, sel, text));
      } catch (err) {
        if (attempt !== attemptRef.current || originKey !== sessionKeyRef.current) return;
        abortRef.current = null;
        if (err instanceof SpeechClientError && err.code === 'cancelled') {
          retainedRef.current = null;
          setPhase('idle');
          return;
        }
        const retryable = !(
          err instanceof SpeechClientError &&
          (err.code === 'too_large' || err.code === 'too_long' || err.code === 'unsupported' || err.code === 'no_speech')
        );
        const msg = err instanceof Error && err.message ? err.message : '语音转写失败，请重试。';
        setPhase('failed');
        setErrorMessage(msg);
        setCanRetry(retryable);
        if (!retryable) retainedRef.current = null;
      }
    },
    [armCooldown, client, machineId, onApplyDraft],
  );

  const finalizeRecording = useCallback(
    (reason?: string) => {
      const rec = recorderRef.current;
      if (!rec || rec.state === 'inactive') return;
      stopTimer();
      if (reason) toast.info(reason);
      try {
        rec.stop();
      } catch {
        releaseTracks();
        setPhase('failed');
        setErrorMessage('结束录音失败，请重试。');
        setCanRetry(false);
      }
    },
    [releaseTracks, stopTimer],
  );

  // If page goes background on mobile while recording, finalize gracefully to keep captured speech.
  useEffect(() => {
    if (phase !== 'recording') return;
    const onVis = () => {
      if (document.visibilityState === 'hidden') {
        finalizeRecording();
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [phase, finalizeRecording]);

  const onStart = useCallback(() => {
    if (!capability || !online || !client) return;
    const support = checkDictationSupport();
    if (!support.ok) {
      toast.error(support.reason);
      return;
    }

    const attempt = ++attemptRef.current;
    const originKey = sessionKeyRef.current;
    draftVersionAtStartRef.current = draftVersionRef.current;
    retainedRef.current = null;
    chunksRef.current = [];
    chunkBytesRef.current = 0;
    autoStoppedRef.current = false;
    setErrorMessage(undefined);
    setCanRetry(false);
    setPendingText(undefined);
    setElapsedSec(0);
    setPhase('requesting');

    let acquiredStream: MediaStream | null = null;
    // Call getUserMedia synchronously inside the user gesture handler for iOS Safari compatibility.
    navigator.mediaDevices
      .getUserMedia({ audio: true })
      .then((stream) => {
        acquiredStream = stream;
        // User cancelled or switched sessions while the permission prompt was open.
        if (attempt !== attemptRef.current || originKey !== sessionKeyRef.current) {
          for (const t of stream.getTracks()) {
            try { t.stop(); } catch { /* ignore */ }
          }
          return;
        }
        streamRef.current = stream;

        const picked = pickRecorderMime(
          typeof MediaRecorder.isTypeSupported === 'function'
            ? (t) => MediaRecorder.isTypeSupported(t)
            : undefined,
        );
        let rec: MediaRecorder;
        try {
          rec = picked
            ? new MediaRecorder(stream, { mimeType: picked.mimeType, audioBitsPerSecond: TARGET_BITRATE })
            : new MediaRecorder(stream, { audioBitsPerSecond: TARGET_BITRATE });
        } catch {
          try {
            rec = picked ? new MediaRecorder(stream, { mimeType: picked.mimeType }) : new MediaRecorder(stream);
          } catch {
            rec = new MediaRecorder(stream);
          }
        }
        recorderRef.current = rec;
        chosenMimeRef.current = normalizeSpeechMime(rec.mimeType) ?? picked?.speechMime ?? 'audio/webm';

        rec.ondataavailable = (ev) => {
          if (attempt !== attemptRef.current || originKey !== sessionKeyRef.current) return;
          if (!ev.data || ev.data.size === 0) return;
          chunksRef.current.push(ev.data);
          chunkBytesRef.current += ev.data.size;
          if (!autoStoppedRef.current && chunkBytesRef.current >= Math.floor(maxAudioBytes * AUTO_STOP_BYTE_RATIO)) {
            autoStoppedRef.current = true;
            finalizeRecording('已达单次语音体积上限，正在转写…');
          }
        };

        rec.onerror = () => {
          if (attempt !== attemptRef.current || originKey !== sessionKeyRef.current) return;
          stopTimer();
          releaseTracks();
          recorderRef.current = null;
          setPhase('failed');
          setErrorMessage('录音中断，请重试。');
          setCanRetry(false);
        };

        rec.onstop = () => {
          // Guard before mutating shared refs so a late onstop from a cancelled attempt never kills a new recording.
          if (attempt !== attemptRef.current || originKey !== sessionKeyRef.current) return;
          stopTimer();
          releaseTracks();
          recorderRef.current = null;
          const mime = normalizeSpeechMime(rec.mimeType) ?? chosenMimeRef.current;
          const blob = new Blob(chunksRef.current, { type: rec.mimeType || mime });
          chunksRef.current = [];
          chunkBytesRef.current = 0;
          if (blob.size === 0) {
            setPhase('failed');
            setErrorMessage('未录制到音频，请重试。');
            setCanRetry(false);
            return;
          }
          if (blob.size > maxAudioBytes) {
            setPhase('failed');
            setErrorMessage('录音体积超出单次上限，请缩短后重试。');
            setCanRetry(false);
            return;
          }
          void runTranscribe({ blob, mime }, attempt, originKey);
        };

        for (const track of stream.getAudioTracks()) {
          track.onended = () => {
            if (attempt !== attemptRef.current || originKey !== sessionKeyRef.current) return;
            finalizeRecording();
          };
        }

        startedAtRef.current = Date.now();
        setPhase('recording');
        try {
          rec.start(1000);
        } catch {
          rec.start();
        }
        timerRef.current = setInterval(() => {
          if (attempt !== attemptRef.current || originKey !== sessionKeyRef.current) return;
          const sec = Math.floor((Date.now() - startedAtRef.current) / 1000);
          setElapsedSec(sec);
          if (sec >= maxDurationSec && !autoStoppedRef.current) {
            autoStoppedRef.current = true;
            finalizeRecording(`已达 ${maxDurationSec} 秒上限，正在转写…`);
          }
        }, 250);
      })
      .catch((err) => {
        if (acquiredStream) {
          for (const t of acquiredStream.getTracks()) {
            try { t.stop(); } catch { /* ignore */ }
          }
        }
        if (attempt !== attemptRef.current || originKey !== sessionKeyRef.current) return;
        stopTimer();
        releaseTracks();
        recorderRef.current = null;
        setPhase('idle');
        toast.error(classifyMicError(err));
      });
  }, [capability, client, finalizeRecording, maxAudioBytes, maxDurationSec, online, releaseTracks, runTranscribe, stopTimer]);

  const onFinish = useCallback(() => {
    if (phase !== 'recording') return;
    finalizeRecording();
  }, [finalizeRecording, phase]);

  const onCancel = useCallback(() => {
    clearAll();
  }, [clearAll]);

  const onRetry = useCallback(() => {
    const retained = retainedRef.current;
    if (!retained || !online) return;
    const attempt = ++attemptRef.current;
    const originKey = sessionKeyRef.current;
    draftVersionAtStartRef.current = draftVersionRef.current;
    void runTranscribe(retained, attempt, originKey);
  }, [online, runTranscribe]);

  const onDiscard = useCallback(() => {
    clearAll();
  }, [clearAll]);

  const onInsertPending = useCallback(() => {
    if (!pendingText) return;
    const text = pendingText;
    setPendingText(undefined);
    setPhase('idle');
    armCooldown();
    onApplyDraft((current, sel) => insertDictation(current, sel, text));
  }, [armCooldown, onApplyDraft, pendingText]);

  if (!capability) return undefined;

  return {
    phase,
    disabledReason: online ? undefined : '语音输入需要机器在线连接',
    elapsedSec,
    maxDurationSec,
    errorMessage,
    canRetry,
    pendingText,
    blockSend: phase === 'requesting' || phase === 'recording' || phase === 'transcribing' || sendCooldown,
    onStart,
    onFinish,
    onCancel,
    onRetry,
    onDiscard,
    onInsertPending,
  };
}
