import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { Root } from 'react-dom/client';
import '@/lib/dom-test-env.ts';
import type { TrineClient } from '@/lib/client.ts';
import { SpeechClientError } from '@/lib/speech.ts';
import type { ComposerDictation } from './use-dictation.ts';

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { useDictation } = await import('./use-dictation.ts');

interface FakeTrack {
  stopped: boolean;
  onended: (() => void) | null;
  stop: () => void;
}

class FakeMediaRecorder {
  static shouldThrowStart = false;
  static instances: FakeMediaRecorder[] = [];
  static isTypeSupported = (t: string) => t === 'audio/webm;codecs=opus';

  state: 'inactive' | 'recording' = 'inactive';
  mimeType: string;
  ondataavailable: ((ev: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(readonly stream: MediaStream, opts?: { mimeType?: string }) {
    this.mimeType = opts?.mimeType ?? 'audio/webm';
    FakeMediaRecorder.instances.push(this);
  }

  start() {
    if (FakeMediaRecorder.shouldThrowStart) throw new Error('recorder start boom');
    this.state = 'recording';
  }

  stop() {
    if (this.state === 'inactive') return;
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob([new Uint8Array([1, 2, 3, 4])], { type: this.mimeType }) });
    this.onstop?.();
  }
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let tracks: FakeTrack[] = [];
const origMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
const origMediaRecorder = (globalThis as Record<string, unknown>).MediaRecorder;

function makeStream(): MediaStream {
  const track: FakeTrack = {
    stopped: false,
    onended: null,
    stop() {
      this.stopped = true;
    },
  };
  tracks.push(track);
  return {
    getTracks: () => [track],
    getAudioTracks: () => [track],
  } as unknown as MediaStream;
}

beforeEach(() => {
  tracks = [];
  FakeMediaRecorder.shouldThrowStart = false;
  FakeMediaRecorder.instances = [];
  Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
  Object.defineProperty(navigator, 'mediaDevices', {
    value: { getUserMedia: async () => makeStream() },
    configurable: true,
  });
  (globalThis as Record<string, unknown>).MediaRecorder = FakeMediaRecorder;
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  if (origMediaDevices) Object.defineProperty(navigator, 'mediaDevices', origMediaDevices);
  (globalThis as Record<string, unknown>).MediaRecorder = origMediaRecorder;
});

function mountHook(initial: {
  sessionKey: string;
  draft: string;
  transcribe: (machineId: string, mime: string, b64: string, signal: AbortSignal) => Promise<{ text: string; rawText?: string }>;
}) {
  let state = { ...initial };
  let latest: ComposerDictation | undefined;
  const applied: string[] = [];
  const fakeClient = {
    speech: { transcribe: state.transcribe },
  } as unknown as TrineClient;

  function Harness({ sessionKey, draft }: { sessionKey: string; draft: string }) {
    latest = useDictation({
      sessionKey,
      machineId: 'm1',
      client: fakeClient,
      capability: { maxAudioBytes: 280 * 1024, maxDurationSec: 60 },
      online: true,
      draft,
      onApplyDraft: (updater) => {
        const next = updater(state.draft, null);
        state.draft = next.text;
        applied.push(next.text);
      },
    });
    return null;
  }

  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const rerender = () => act(() => root!.render(<Harness sessionKey={state.sessionKey} draft={state.draft} />));
  rerender();
  return {
    get: () => latest!,
    applied,
    setProps(patch: Partial<{ sessionKey: string; draft: string }>) {
      state = { ...state, ...patch };
      rerender();
    },
  };
}

describe('useDictation state machine regressions', () => {
  test('stops microphone tracks if MediaRecorder start fails', async () => {
    FakeMediaRecorder.shouldThrowStart = true;
    const h = mountHook({
      sessionKey: 'm1:s1',
      draft: '',
      transcribe: async () => ({ text: 'ok' }),
    });

    await act(async () => {
      h.get().onStart();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(tracks).toHaveLength(1);
    expect(tracks[0]!.stopped).toBe(true);
    expect(h.get().phase).toBe('idle');
  });

  test('retains audio on failure for retry and resets cooldown across session switch', async () => {
    let calls = 0;
    const h = mountHook({
      sessionKey: 'm1:s1',
      draft: 'prefix',
      transcribe: async () => {
        calls++;
        if (calls === 1) throw new SpeechClientError('disconnected', '已断开');
        return { text: 'added', rawText: 'raw-added' };
      },
    });

    await act(async () => {
      h.get().onStart();
      await Promise.resolve();
    });
    expect(h.get().phase).toBe('recording');

    await act(async () => {
      h.get().onFinish();
      await Bun.sleep(10);
    });
    expect(h.get().phase).toBe('failed');
    expect(h.get().canRetry).toBe(true);

    await act(async () => {
      h.get().onRetry();
      await Bun.sleep(10);
    });
    expect(h.get().phase).toBe('idle');
    expect(h.applied).toEqual(['prefix added']);
    expect(h.get().canUndoPolish).toBe(true);
    expect(h.get().blockSend).toBe(true); // brief post-insert cooldown

    // One-tap undo polish reverts inserted text back to local raw text.
    act(() => h.get().onUndoPolish?.());
    expect(h.applied).toEqual(['prefix added', 'prefix raw-added']);
    expect(h.get().canUndoPolish).toBe(false);

    // Switching sessions during cooldown must not leave blockSend stuck true.
    h.setProps({ sessionKey: 'm1:s2', draft: '' });
    expect(h.get().blockSend).toBe(false);
  });

  test('holds transcript in pending_insert if draft was edited even if reverted to same string', async () => {
    let resolveAsr!: (res: { text: string; rawText?: string }) => void;
    const h = mountHook({
      sessionKey: 'm1:s1',
      draft: 'abc',
      transcribe: () => new Promise<{ text: string; rawText?: string }>((r) => { resolveAsr = r; }),
    });

    await act(async () => {
      h.get().onStart();
      await Promise.resolve();
    });
    await act(async () => {
      h.get().onFinish();
      await Bun.sleep(10);
    });
    expect(h.get().phase).toBe('transcribing');

    // User edits draft and reverts it back to "abc" while transcribing.
    h.setProps({ draft: 'abcd' });
    h.setProps({ draft: 'abc' });

    await act(async () => {
      resolveAsr({ text: 'spoken' });
      await Bun.sleep(10);
    });
    expect(h.get().phase).toBe('pending_insert');
    expect(h.get().pendingText).toBe('spoken');
    expect(h.applied).toHaveLength(0);
  });

  test('drops in-flight transcription when switching sessions', async () => {
    let resolveAsr!: (res: { text: string; rawText?: string }) => void;
    const h = mountHook({
      sessionKey: 'm1:s1',
      draft: '',
      transcribe: () => new Promise<{ text: string; rawText?: string }>((r) => { resolveAsr = r; }),
    });

    await act(async () => {
      h.get().onStart();
      await Promise.resolve();
    });
    await act(async () => {
      h.get().onFinish();
      await Bun.sleep(10);
    });
    expect(h.get().phase).toBe('transcribing');

    h.setProps({ sessionKey: 'm1:s2', draft: 'other' });
    await act(async () => {
      resolveAsr({ text: 'stale' });
      await Bun.sleep(10);
    });
    expect(h.get().phase).toBe('idle');
    expect(h.applied).toHaveLength(0);
  });
});
