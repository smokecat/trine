/**
 * SessionSettingsSheet：权限模式排在工作目录之后，仍可在会话设置里手动切换
 * （危险档位保留两击确认），权限说明收进权限模式分区，仅在长时任务锁定时置顶显示。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import type { Root } from 'react-dom/client';
import type { EngineSummary, PermissionMode, SessionMeta } from '@trine/core';
import '@/lib/dom-test-env.ts';

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { SessionSettingsSheet } = await import('./SessionSettingsSheet.tsx');

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

const baseMeta: SessionMeta = {
  sessionId: 's1',
  title: 'Demo',
  state: 'idle',
  lastActivityAt: 1,
  cwd: '/repo',
  model: 'opus[1m]',
  permissionMode: 'bypassPermissions',
  costUsd: 0,
};

function renderSheet(props: {
  meta?: SessionMeta;
  engine?: EngineSummary;
  section?: 'model' | 'cwd' | 'permission' | null;
  taskLocked?: boolean;
}) {
  const modeCalls: { mode: PermissionMode; engineMode?: string }[] = [];
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(
      <SessionSettingsSheet
        open
        onOpenChange={() => {}}
        section={props.section ?? null}
        meta={props.meta ?? baseMeta}
        knownModels={['opus[1m]', 'sonnet']}
        engine={props.engine}
        cwd={{ favorites: ['/repo'], defaultCwd: '/repo' }}
        taskLocked={props.taskLocked}
        actions={{
          setModel: () => {},
          setPermissionMode: (mode, engineMode) => modeCalls.push({ mode, engineMode }),
          setEffort: () => {},
          setCwd: () => {},
          addCwd: () => {},
          removeCwd: () => {},
          setDefaultCwd: () => {},
          requestStatus: () => {},
          resetScopeCursor: () => {},
          resetOutSeq: () => {},
        }}
      />,
    );
  });
  return { modeCalls };
}

const $ = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const $$ = (id: string) => Array.from(document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`));

describe('SessionSettingsSheet · 权限模式分区与手动调整', () => {
  test('权限模式位于工作目录之后，权限说明收在权限模式分区内', () => {
    renderSheet({});
    const cwdSection = $('settings-工作目录')!;
    const permSection = $('settings-权限模式')!;
    const note = $('session-permission')!;
    expect(cwdSection.compareDocumentPosition(permSection) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(permSection.contains(note)).toBe(true);
  });

  test('Claude 会话可在会话设置里手动切换权限模式，切回 bypass 需两击确认', () => {
    const { modeCalls } = renderSheet({ meta: { ...baseMeta, permissionMode: 'default' } });
    const chip = (mode: string) => $$('mode-chip').find((el) => el.dataset.mode === mode)!;

    act(() => chip('plan').click());
    expect(modeCalls).toEqual([{ mode: 'plan', engineMode: undefined }]);

    act(() => chip('bypassPermissions').click());
    expect(modeCalls).toHaveLength(1);
    expect($('bypass-warning')).not.toBeNull();

    act(() => chip('bypassPermissions').click());
    expect(modeCalls).toEqual([
      { mode: 'plan', engineMode: undefined },
      { mode: 'bypassPermissions', engineMode: undefined },
    ]);
  });

  test('非 Claude 引擎可在会话设置里手动切换引擎权限模式，危险档位需两击确认', () => {
    const codex: EngineSummary = {
      id: 'codex',
      displayName: 'Codex',
      available: true,
      capabilities: { interactive: true },
      modes: [
        { id: 'workspace', label: '工作区' },
        { id: 'full', label: '完全访问', description: '不再询问', dangerous: true, default: true },
      ],
    };
    const { modeCalls } = renderSheet({
      meta: { ...baseMeta, engine: 'codex', engineMode: 'workspace', permissionMode: 'default' },
      engine: codex,
    });
    const chip = (mode: string) => $$('mode-chip').find((el) => el.dataset.mode === mode)!;

    act(() => chip('full').click());
    expect(modeCalls).toHaveLength(0);
    expect($('bypass-warning')).not.toBeNull();

    act(() => chip('full').click());
    expect(modeCalls).toEqual([{ mode: 'default', engineMode: 'full' }]);
  });

  test('长时任务锁定时仍显示权限状态说明', () => {
    renderSheet({ taskLocked: true });
    expect($('settings-权限模式')).toBeNull();
    expect($('session-permission')!.textContent).toContain('长时任务管理');
  });
});
