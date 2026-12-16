import { useEffect, useState } from 'react';
import { controls, pushSupported } from '../app/notifications.ts';
import { useClient, useTrine } from '../app/runtime.ts';
import type { PushState } from '../lib/push.ts';

export function PushSetting({ scope, task = false }: { scope?: [string, string]; task?: boolean }) {
  const client = useClient();
  const status = useTrine(s => s.connection.status);
  const control = client && controls.get(client);
  const [state, setState] = useState<PushState>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    setState(undefined);
    setError('');
    if (!client || !control || status !== 'open') return;
    let active = true;
    void client.push.request({ op: 'config' }).then(
      value => { if (active) setState(value); },
      () => { if (active) setError('无法连接通知服务，请检查服务端版本'); },
    );
    return () => { active = false; };
  }, [client, control, status, refresh]);

  if (!task && scope && !state?.version) return null;
  const muted = scope && state?.muted.some(([m,s]) => m === scope[0] && s === scope[1]);
  const label = scope ? (muted ? '取消本设备静音' : '在本设备静音此会话')
    : (state?.version ? '关闭系统通知' : '开启系统通知');
  async function toggle() {
    if (!client || !control || !state) return;
    setBusy(true);
    setError('');
    try {
      setState(scope && state.version ? await client.push.request({ op: 'mute', scope, muted: !muted }, state.version)
        : await control.change(state, !state.version));
    } catch (err) {
      setError(err instanceof Error ? err.message : '通知设置失败');
    } finally { setBusy(false); }
  }
  // Offer opt-in without closing the form or dropping a draft. This view
  // never disables a subscription or mutes other tasks on the device.
  if (task) return (
    <section className="bg-surface-2 text-text-2 space-y-1 rounded-xl px-3 py-2 text-xs leading-relaxed"
      data-testid="task-notifications" aria-label="本设备通知">
      {status !== 'open' ? <p>连接后可检查本设备的通知状态。</p>
        : !control ? <p>当前浏览器无法接收系统通知。iPhone 请从主屏幕打开 Trine。</p>
        : state?.version && !muted ? <p role="status">本设备已开启系统通知，可在后台接收任务结果和待处理提醒。</p>
        : state ? <>
            <p>{muted ? '本设备已静音此会话，锁屏后将收不到提醒。'
              : '要在关页或锁屏后收到提醒，请开启本设备的系统通知。锁屏可能显示会话标题或首条输入，中转服务将保存推送订阅和静音列表。'}</p>
            <button type="button" className="text-brand min-h-9 font-medium pointer-coarse:min-h-11"
              disabled={busy} onClick={() => void toggle()}>
              {busy ? '正在更新…' : muted ? '取消本设备静音' : '开启系统通知'}
            </button>
          </>
        : !error && <p role="status">正在检查本设备的通知状态…</p>}
      {error && <p role="alert">{error} <button type="button" onClick={() => setRefresh(n => n + 1)}>刷新通知状态</button></p>}
    </section>
  );
  return <section className="flex flex-col gap-2">
    {!scope && <>
      <h2 className="font-medium">系统通知</h2>
      <p className="text-text-3 text-xs">在后台接收任务结果与待处理提醒。锁屏可能显示本机缓存的会话标题和首条输入。开启后中转服务保存订阅地址、密钥和静音列表。关闭将清除静音列表。</p>
    </>}
    {!pushSupported() ? <p>此浏览器不支持推送。在 iPhone 上请从主屏幕打开。</p>
      : status !== 'open' ? <p>连接后可设置通知</p>
      : state ? <button type="button" className="text-brand w-fit text-sm" disabled={busy} onClick={() => void toggle()}>{busy ? '正在更新…' : label}</button> : null}
    {error && <p role="alert">{error} <button type="button" onClick={() => setRefresh(n => n + 1)}>刷新</button></p>}
  </section>;
}
