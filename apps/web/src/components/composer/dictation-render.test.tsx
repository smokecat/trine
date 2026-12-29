import { afterEach, describe, expect, mock, test } from 'bun:test';
import type { Root } from 'react-dom/client';
import '@/lib/dom-test-env.ts';
import type { ComposerDictation } from './use-dictation.ts';
import { insertDictation } from './dictation-model.ts';

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { Composer } = await import('./Composer.tsx');

let root: Root | null = null;
let host: HTMLDivElement | null = null;

type Viewport = { setViewport: (v: { width: number; height: number }) => void };
const setWidth = (width: number) =>
  (window as unknown as { happyDOM: Viewport }).happyDOM.setViewport({ width, height: 800 });

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  setWidth(1024);
});

const $ = (id: string) => document.querySelector(`[data-testid="${id}"]`);
const click = (id: string) => act(() => ($ (id) as HTMLElement).click());

function makeDictation(overrides: Partial<ComposerDictation> = {}): ComposerDictation {
  return {
    phase: 'idle',
    elapsedSec: 0,
    maxDurationSec: 60,
    blockSend: false,
    onStart: mock(() => {}),
    onFinish: mock(() => {}),
    onCancel: mock(() => {}),
    onRetry: mock(() => {}),
    onDiscard: mock(() => {}),
    onInsertPending: mock(() => {}),
    ...overrides,
  };
}

function renderComposer({
  initial = '',
  running = false,
  dictation,
  dictationApply,
}: {
  initial?: string;
  running?: boolean;
  dictation?: ComposerDictation | undefined;
  dictationApply?: {
    id: number;
    apply: (current: string, selection: { start: number; end: number } | null) => { text: string; caret: number };
  };
} = {}) {
  let value = initial;
  let currentDictation = dictation;
  let currentApply = dictationApply;
  const onSend = mock(() => {});
  const onStop = mock(() => {});
  const onChange = mock((text: string) => {
    value = text;
    rerender();
  });
  const node = () => (
    <Composer
      value={value}
      onChange={onChange}
      onSend={onSend}
      onStop={onStop}
      onSlashPick={() => {}}
      running={running}
      offlineHint={null}
      sources={{ slashCommands: [] }}
      snippets={[]}
      sendKey="enter"
      dictation={currentDictation}
      dictationApply={currentApply}
    />
  );
  const rerender = () => act(() => root!.render(node()));
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  rerender();
  return {
    onSend,
    onStop,
    onChange,
    value: () => value,
    update(next: {
      dictation?: ComposerDictation | undefined;
      dictationApply?: {
        id: number;
        apply: (current: string, selection: { start: number; end: number } | null) => { text: string; caret: number };
      };
    }) {
      if ('dictation' in next) currentDictation = next.dictation;
      if ('dictationApply' in next) currentApply = next.dictationApply;
      rerender();
    },
  };
}

describe('Composer dictation UI', () => {
  test('hides microphone when machine does not advertise speech capability', () => {
    renderComposer({ dictation: undefined });
    expect($('dictate-start')).toBeNull();
  });

  test('desktop recording preserves textarea and stop button, supports Esc/Enter shortcuts and ignores IME Esc', () => {
    const d = makeDictation({ phase: 'recording', elapsedSec: 12 });
    const r = renderComposer({ initial: '已有草稿', running: true, dictation: d });

    expect(($('composer') as HTMLTextAreaElement).value).toBe('已有草稿');
    expect($('stop')).not.toBeNull();
    expect($('dictation-bar')).not.toBeNull();
    expect($('dictation-bar')?.textContent).toContain('0:12 / 1:00');

    // IME Escape must not cancel dictation.
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true }));
    });
    expect(d.onCancel).not.toHaveBeenCalled();

    // Plain Enter finishes recording on desktop.
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(d.onFinish).toHaveBeenCalledTimes(1);
    expect(r.onSend).not.toHaveBeenCalled();

    // Plain Escape cancels recording.
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(d.onCancel).toHaveBeenCalledTimes(1);
  });

  test('mobile uses primary mic slot when draft is empty, keeps stop button and textarea during recording', () => {
    setWidth(390);
    const dIdle = makeDictation({ phase: 'idle' });
    const r = renderComposer({ initial: '', running: true, dictation: dIdle });

    // Empty draft: mic occupies primary send slot; stop remains visible.
    expect($('dictate-start')).not.toBeNull();
    expect($('send')).toBeNull();
    expect($('stop')).not.toBeNull();

    // Recording: textarea stays mounted, stop button stays visible, dictation bar appears above.
    const textareaBefore = $('composer');
    const dRec = makeDictation({ phase: 'recording', elapsedSec: 52 });
    r.update({ dictation: dRec });
    expect($('composer')).toBe(textareaBefore);
    expect($('stop')).not.toBeNull();
    expect($('dictation-bar')?.textContent).toContain('即将到达上限');
    expect(($('send') as HTMLButtonElement).disabled).toBe(true);

    click('dictate-finish');
    expect(dRec.onFinish).toHaveBeenCalledTimes(1);
  });

  test('mobile with non-empty draft shows send button and exposes voice in + tray', () => {
    setWidth(390);
    const dIdle = makeDictation({ phase: 'idle' });
    renderComposer({ initial: '已写了一半', dictation: dIdle });

    expect($('send')).not.toBeNull();
    expect($('dictate-start')).toBeNull();
    click('composer-more');
    expect($('dictate-tray-start')).not.toBeNull();
    click('dictate-tray-start');
    expect(dIdle.onStart).toHaveBeenCalledTimes(1);
  });

  test('renders failed retry banner and pending_insert safeguard banner, applies transcript at caret', () => {
    const dFail = makeDictation({
      phase: 'failed',
      errorMessage: '网络已断开',
      canRetry: true,
    });
    const r = renderComposer({ initial: 'hello', dictation: dFail });
    expect($('dictation-error')?.textContent).toContain('网络已断开');
    click('dictate-retry');
    expect(dFail.onRetry).toHaveBeenCalledTimes(1);

    const dPending = makeDictation({
      phase: 'pending_insert',
      pendingText: '补充说明',
    });
    r.update({ dictation: dPending });
    expect($('dictation-pending')?.textContent).toContain('补充说明');
    click('dictate-insert-pending');
    expect(dPending.onInsertPending).toHaveBeenCalledTimes(1);

    r.update({
      dictation: makeDictation({ phase: 'idle' }),
      dictationApply: {
        id: 1,
        apply: (current, sel) => insertDictation(current, sel, 'world'),
      },
    });
    expect(r.value()).toBe('hello world');

    // Subsequent dictations after clearing the prior apply must continue to insert.
    r.update({ dictationApply: undefined });
    r.update({
      dictation: makeDictation({ phase: 'idle', canUndoPolish: true }),
      dictationApply: {
        id: 2,
        apply: (current, sel) => insertDictation(current, sel, 'again'),
      },
    });
    expect(r.value()).toBe('hello world again');
    expect($('dictation-polished')).not.toBeNull();
    expect($('dictate-undo-polish')).not.toBeNull();
  });
});
