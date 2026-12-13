import { useEffect, useState } from 'react';
import { controls, pushSupported } from '../app/notifications.ts';
import { useClient, useTrine } from '../app/runtime.ts';
import type { PushState } from '../lib/push.ts';

export function PushSetting({ scope }: { scope?: [string, string] }) {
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

  if (scope && !state?.version) return null;
  const muted = scope && state?.muted.some(([m,s]) => m === scope[0] && s === scope[1]);
  const label = scope ? (muted ? '取消本设备静音' : '在本设备静音此会话')
    : (state?.version ? '关闭系统通知' : '开启系统通知');
  async function toggle() {
    if (!client || !control || !state) return;
    setBusy(true);
    setError('');
    try {
      setState(scope ? await client.push.request({ op: 'mute', scope, muted: !muted }, state.version)
        : await control.change(state, !state.version));
    } catch (err) {
      setError(err instanceof Error ? err.message : '通知设置失败');
    } finally { setBusy(false); }
  }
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
