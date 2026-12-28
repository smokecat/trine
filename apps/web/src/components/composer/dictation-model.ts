import type { SpeechMime } from '@trine/core/protocol';

const RECORDER_CANDIDATES: ReadonlyArray<{ mimeType: string; speechMime: SpeechMime }> = [
  { mimeType: 'audio/webm;codecs=opus', speechMime: 'audio/webm' },
  { mimeType: 'audio/webm', speechMime: 'audio/webm' },
  { mimeType: 'audio/mp4;codecs=mp4a.40.2', speechMime: 'audio/mp4' },
  { mimeType: 'audio/mp4', speechMime: 'audio/mp4' },
  { mimeType: 'audio/ogg;codecs=opus', speechMime: 'audio/ogg' },
];

export function normalizeSpeechMime(raw: string | undefined): SpeechMime | null {
  const base = (raw ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (base === 'audio/webm' || base === 'video/webm') return 'audio/webm';
  if (base === 'audio/mp4' || base === 'audio/x-m4a' || base === 'audio/m4a' || base === 'audio/aac') {
    return 'audio/mp4';
  }
  if (base === 'audio/ogg') return 'audio/ogg';
  if (base === 'audio/wav' || base === 'audio/wave' || base === 'audio/x-wav') return 'audio/wav';
  if (base === 'audio/amr-wb') return 'audio/amr-wb';
  return null;
}

export function pickRecorderMime(
  isTypeSupported?: (type: string) => boolean,
): { mimeType: string; speechMime: SpeechMime } | null {
  if (!isTypeSupported) return null;
  for (const item of RECORDER_CANDIDATES) {
    try {
      if (isTypeSupported(item.mimeType)) return item;
    } catch {
      /* ignore browser quirks */
    }
  }
  return null;
}

export type DictationSupport = { ok: true } | { ok: false; reason: string };

export function checkDictationSupport(): DictationSupport {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return { ok: false, reason: '当前环境不支持语音输入。' };
  }
  if (window.isSecureContext === false) {
    return { ok: false, reason: '语音输入需要在 HTTPS 或 localhost 安全上下文中使用。' };
  }
  if (typeof navigator.mediaDevices?.getUserMedia !== 'function') {
    return { ok: false, reason: '当前浏览器不支持麦克风采集（缺少 getUserMedia）。' };
  }
  if (typeof MediaRecorder === 'undefined') {
    return { ok: false, reason: '当前浏览器不支持录音编码（缺少 MediaRecorder）。' };
  }
  return { ok: true };
}

export function classifyMicError(err: unknown): string {
  const name = err instanceof Error ? err.name : '';
  switch (name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
      return '未获得麦克风权限，请在浏览器地址栏或系统设置中允许访问麦克风。';
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return '未找到可用的麦克风设备。';
    case 'NotReadableError':
    case 'TrackStartError':
      return '麦克风正被其他应用占用或无法启动，请稍后重试。';
    case 'SecurityError':
      return '浏览器安全策略阻止了麦克风访问。';
    case 'AbortError':
      return '麦克风启动被中断，请重试。';
    default:
      return '无法开启麦克风，请检查设备与权限设置。';
  }
}

/**
 * Dictation insertion rule (distinct from prompt snippets):
 * - Never overwrites an accidental selection: inserts at the selection end.
 * - Never injects a forced newline at end-of-draft, so multi-utterance dictation
 *   flows naturally into one prompt.
 * - Inserts a single ASCII space only when joining ASCII alphanumeric/punctuation
 *   with ASCII alphanumeric text; Chinese joins directly.
 */
export function insertDictation(
  value: string,
  selection: { start: number; end: number } | null,
  transcript: string,
): { text: string; caret: number } {
  const clean = transcript.trim();
  if (!clean) return { text: value, caret: selection?.end ?? value.length };

  const pos = Math.max(0, Math.min(selection?.end ?? value.length, value.length));
  const before = value.slice(0, pos);
  const after = value.slice(pos);

  const needLeadingSpace =
    before.length > 0 &&
    /[A-Za-z0-9.,!?;:)\]]$/.test(before) &&
    /^[A-Za-z0-9]/.test(clean);
  const needTrailingSpace =
    after.length > 0 &&
    /[A-Za-z0-9]$/.test(clean) &&
    /^[A-Za-z0-9]/.test(after);

  const prefix = needLeadingSpace ? ' ' : '';
  const suffix = needTrailingSpace ? ' ' : '';
  const text = `${before}${prefix}${clean}${suffix}${after}`;
  const caret = before.length + prefix.length + clean.length;
  return { text, caret };
}

export function formatDictationTime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

export async function blobToBase64(blob: Blob): Promise<string> {
  const buf = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < buf.length; i += chunk) {
    binary += String.fromCharCode(...buf.subarray(i, i + chunk));
  }
  return btoa(binary);
}
