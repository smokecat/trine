import { expect, test, mock } from 'bun:test';
import type { TrineClient } from '@/lib/client.ts';
import type { MachineState } from '@/lib/reducer.ts';
import '@/lib/dom-test-env.ts';

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { runtimeState, store } = await import('@/app/runtime.ts');
const { PromptSnippets } = await import('./SettingsView.tsx');
const { SnippetPicker } = await import('@/components/composer/SnippetPicker.tsx');

test('本机片段只在共享保存成功后移除，输入面板汇总去重', async () => {
  const prev = store.getState();
  const oldClient = runtimeState.getState().client;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const local = ['alpha', 'beta'];
  const machine = {
    name: 'Test', machineId: 'm', online: true,
    info: { promptLibrary: { revision: 'rev', items: ['alpha', 'gamma'] } },
  } as MachineState;
  let failed = true;
  const replacePrompts = mock(async () => { if (failed) throw new Error('offline'); });
  const updatePrefs = mock(() => {});
  try {
    store.setState({ machines: { m: machine }, prefs: { ...prev.prefs, promptSnippets: local } });
    runtimeState.setState({ client: { replacePrompts, updatePrefs } as unknown as TrineClient });
    act(() => root.render(<><PromptSnippets /><SnippetPicker snippets={local} onInsert={() => {}} /></>));
    expect(host.querySelectorAll('[data-testid="snippet-item"]').length).toBe(3);
    expect(replacePrompts).not.toHaveBeenCalled();
    const migrate = host.querySelector<HTMLButtonElement>('[data-testid="snippet-migrate"]')!;
    await act(async () => migrate.click());
    expect(replacePrompts).toHaveBeenCalledWith('m', 'rev', ['alpha', 'gamma', 'beta']);
    expect(updatePrefs).not.toHaveBeenCalled();
    failed = false;
    await act(async () => migrate.click());
    expect(updatePrefs).toHaveBeenCalledWith({ promptSnippets: [] });
  } finally {
    act(() => root.unmount());
    host.remove();
    store.setState(prev);
    runtimeState.setState({ client: oldClient });
  }
});
