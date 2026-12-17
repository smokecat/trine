import { useEffect, useState } from 'react';
import { CircleStop, SlidersHorizontal } from 'lucide-react';
import { NativeModel, type NativeOperation, type NativeView } from '@trine/core';
import { Composer } from '@/components/composer/Composer.tsx';
import { SESSION_COMMANDS } from '@/components/composer/slash-model.ts';
import type { SendKey } from '@/components/composer/composer-keys.ts';
import { EngineIcon } from '@/components/shell/EngineIcon.tsx';
import { Button } from '@/components/ui/button.tsx';
import type { ReadingState } from './SuperNavigation.tsx';
import { engineNames as names, structured } from './NativeTimeline.tsx';

type Send = Extract<NativeOperation,{type:'send'}>;
type Mode = Send['access'] | 'full';
type Draft = NonNullable<ReadingState['nativeDrafts']>[string];
const quotas = {unknown:'额度未知',available:'可用',unavailable:'不可用',exhausted:'额度已用尽'};
const statuses = {running:'执行中',waiting:'等待答复',answered:'已回复',blocked:'需要核对',cancelled:'已取消'};
const rules: Record<string,string> = {read:'读取',write:'写入',remote:'远程读取',delegate:'委派'};
const available = (m: NativeView['engines'][number]) => m.quota === 'available' || m.quota === 'unknown';

export interface InputSettings {
  sendKey?: SendKey;
  snippets?: readonly string[];
}

export function draftKey(topicId: string,chat: boolean,projectId?: string) {
  return JSON.stringify([topicId,chat ? 'chat' : projectId]);
}

function initialMode({chat,run}: NativeView,autonomous: boolean,restored: boolean): Mode {
  if (restored || run?.grantChanged) return 'read';
  if (chat && run) return run.engineAccess === 'full' && chat.engineAccess === 'full' ? 'full' : run.access;
  if (!autonomous) return 'read';
  return chat?.engineAccess === 'full' ? 'full' : 'auto';
}

export function NativeComposer({view,page,busy,post,autonomous,target,sendKey,snippets}: InputSettings & {
  autonomous: boolean;
  view: NativeView;
  page: ReadingState;
  target: string;
  busy: boolean;
  post(op: NativeOperation): Promise<NativeView | undefined>;
}) {
  const {run,topicId,projectId,revision,engines,chat} = view;
  const key = draftKey(topicId,!!chat,projectId);
  const [form,setForm] = useState<Draft>(() => page.nativeDrafts?.[key] ?? {
    text:'',controller:run?.controller ?? engines[0]!,resume:'',baseRun:run?.id,
    autoController:!!chat && (!run || !!run.autoController),
    workers:chat && view.parallel && !run?.grantChanged ? run?.workers ?? engines.filter(available).map(m => m.engine) : [],
  });
  const {text:draft,controller:selected,resume:continueId,workers:allowed = [],autoController} = form;
  const [reply,setReply] = useState('');
  const [mode,setMode] = useState(() => initialMode(view,autonomous,!!page.nativeDrafts?.[key]));
  const [ack,acknowledge] = useState('');
  const pending = run?.pending;
  useEffect(() => { setReply(''); },[pending?.ticket]);
  const active = run?.status === 'running' || run?.status === 'waiting';
  const change = () => ({topicId,projectId,revision,commandId:crypto.randomUUID(),expires:Date.now()+30000,
    ...(chat && {chat:true as const})});
  const {engine,model,effort} = selected;
  const primary = {engine,model,...(effort && {effort})};
  const quota = engines.find(e => e.engine === engine)?.quota ?? 'unavailable';
  const valid = autoController ? engines.some(available) :
    NativeModel.safeParse(primary).success && !['exhausted','unavailable'].includes(quota);
  const full = mode === 'full' && chat?.engineAccess === 'full';
  const access = mode === 'full' ? full ? 'auto' : 'read' : mode;
  const workers = access === 'read' ? [] : allowed.filter(e => view.parallel && engines.some(m => m.engine === e));
  const switching = run && (run.grantChanged || (!chat && (run.controller.engine !== engine || run.controller.model !== model ||
    run.controller.effort !== effort || JSON.stringify(workers) !== JSON.stringify(run.workers))));
  const token = JSON.stringify([run?.id,revision,engine,model,effort,mode,workers,continueId,autoController,target]);
  const staleRecovery = !!continueId && continueId !== run?.id;
  const changed = !!draft && form.baseRun !== run?.id;
  const delivery = form.checking && view.delivery?.commandId === form.checking.commandId ? view.delivery : undefined;
  const destination = !chat || continueId ? projectId : target === 'auto' ? undefined : target || undefined;
  const validProject = !destination || view.projects.some(p => p.id === destination);
  const enabled = !form.checking && !busy && !active && !staleRecovery && !changed && draft.trim() && draft.length <= 32768 &&
    validProject && valid && (!switching || ack === token);
  function edit(patch: Partial<Draft>) {
    const next = {...form,target,...(!draft && !continueId && {baseRun:run?.id}),...patch};
    if (next.text || next.resume || next.checking) (page.nativeDrafts ??= {})[key] = next;
    else if (page.nativeDrafts) delete page.nativeDrafts[key];
    setForm(next);
  }

  async function send() {
    if (!enabled) return;
    const command = change();
    // Pin the receipt before any network call. A reconnect can retrieve the
    // original outcome without replaying the request or changing its scope.
    const checking = {commandId:command.commandId,expires:command.expires};
    edit({checking});
    const next = await post({...command,type:'send',controller:primary,access,workers,text:draft,
      ...(chat && {projectId:destination,engineAccess:full ? 'full' : 'restricted',
        ...(autoController && {autoController:true}),...(target === 'auto' && !continueId && {autoProject:true})}),
      ...(switching && {switchFrom:run.id}),...(continueId && {resume:continueId})});
    const latest = page.nativeDrafts?.[key];
    if (next && latest?.checking === checking) {
      edit({...latest,checking:undefined,resume:'',baseRun:next.run?.id,text:latest.text === draft ? '' : latest.text});
    }
  }
  function answer(value: boolean|string) {
    if (run && pending) void post({...change(),type:'answer',runId:run.id,ticket:pending.ticket,answer:value});
  }
  const pendingLabel = pending?.kind === 'approval' ? '请求授权' : '主控提问';
  const disclosure = autoController ? engines.filter(available).map(m => names[m.engine]).join('、') : names[engine];
  return <>
    <div className="nc-bottom">
      {run && <div className="nc-state">
        <details>
          <summary>
            <strong>{statuses[run.status]}</strong> · {names[run.controller.engine]} · {run.controller.model} {run.controller.effort}
            {chat && ' · ' + (run.engineAccess === 'full' ? '完全访问' : '受限')}
          </summary>
          {run.route && <p>{run.route}</p>}
          <p>{run.calls}/{view.callLimit} 次 · {run.tokens.toLocaleString()} Token
            {!!run.unmetered && '（部分未知）'} · {run.calls === run.unpriced ? '费用未知' : '$' + run.costUsd.toFixed(4) + (run.unpriced ? '（部分）' : '')}</p>
        </details>
        {active && <Button variant="outline" disabled={busy} onClick={() => void post({...change(),type:'cancel',runId:run.id})}>
          <CircleStop/>停止主控</Button>}
      </div>}
      {pending && <section className="nc-question" aria-label={pendingLabel}>
        <strong>{pendingLabel} · {new Date(pending.expires).toLocaleTimeString()} 前有效</strong>
        <pre>{pending.kind === 'approval' ? structured(pending.question) : pending.question}</pre>
        {pending.kind === 'question' ? <>
          <textarea aria-label="答复主控" rows={2} maxLength={8192} value={reply} onChange={e => setReply(e.target.value)}/>
          <Button disabled={busy || !reply.trim()} onClick={() => answer(reply)}>提交答复</Button>
        </> : <div className="flex flex-wrap gap-3">
          <Button variant="outline" disabled={busy} onClick={() => answer(false)}>拒绝</Button>
          <Button disabled={busy} onClick={() => answer(true)}>批准本次操作</Button>
        </div>}
      </section>}
      {!active && <>
        <div className="nc-controls">
          <details className="nc-options">
            <summary><SlidersHorizontal size={16}/>{autoController ? 'Auto · 自动选主控' : <>
              <EngineIcon engineId={engine}/>{names[engine]} · {model} {effort} · {quotas[quota]}</>}</summary>
            <div className="nc-fields">
              <label>主控引擎<select aria-label="主控引擎" value={autoController ? 'auto' : engine} onChange={e => {
                if (e.target.value === 'auto') return edit({autoController:true,controller:engines[0]!});
                const next = engines.find(m => m.engine === e.target.value)!;
                edit({autoController:false,controller:{engine:next.engine,model:next.model,effort:next.effort}});
              }}>
                {chat && <option value="auto">Auto · 按复杂度和额度选择</option>}
                {!engines.some(m => m.engine === engine) && <option disabled value={engine}>{names[engine]} · 不可用</option>}
                {engines.map(m => <option key={m.engine} value={m.engine}>{names[m.engine]} · {quotas[m.quota]}</option>)}
              </select></label>
              {!autoController && <>
                <label>模型<input aria-label="模型" maxLength={160} value={model}
                  onChange={e => edit({controller:{engine,effort,model:e.target.value}})}/></label>
                <label>推理强度<input aria-label="推理强度" maxLength={64} list="nc-efforts" value={effort ?? ''} placeholder="跟随引擎"
                  onChange={e => edit({controller:{engine,model,effort:e.target.value || undefined}})}/></label>
                <datalist id="nc-efforts">{['low','medium','high','xhigh','max'].map(e => <option key={e}>{e}</option>)}</datalist>
              </>}
            </div>
            {autoController && <p>每条消息可切换主控、模型和推理强度。指定引擎后可手动填写模型和强度。</p>}
            {view.parallel && <fieldset disabled={access === 'read'}><legend>允许主控按需委派</legend>
              {engines.map(m => <label key={m.engine}>
                <input type="checkbox" checked={workers.includes(m.engine)}
                  onChange={e => edit({workers:e.target.checked ? [...allowed,m.engine] : allowed.filter(v => v !== m.engine)})}/>
                {names[m.engine]} · {m.model} · {quotas[m.quota]}
              </label>)}
              <p>执行者可收到任务及相关材料，结果将返回主控。每次派工单独消耗额度。</p>
            </fieldset>}
            <p>Trine 工具可访问本地目录 {view.roots.join('、') || '无'} · SSH {view.ssh.join('、') || '无'}</p>
            <p>机器要求确认 {view.rules.map(r => rules[r] ?? r).join('、') || '无'}。人工验收始终需要确认。</p>
            <p>每次请求上限 {view.callLimit} 次模型调用，已知用量达到 {view.tokenBudget.toLocaleString()} Token 后停止追加调用。实际费用可能更高。</p>
          </details>
          <select aria-label="本次权限" value={full ? 'full' : access} onChange={e => setMode(e.target.value as Mode)}>
            {chat?.engineAccess === 'full' && <option value="full">完全访问</option>}
            <option value="auto">受限 · Trine 自主执行</option>
            <option value="confirm">受限 · 操作前确认</option>
            <option value="read">只读</option>
          </select>
        </div>
        {!valid && <p role="alert">请检查引擎额度、模型标识和推理强度。</p>}
        {!validProject && <p role="alert">所选项目不可用，请重新选择。</p>}
        {switching && <label className="nc-choice">
          <input type="checkbox" checked={ack === token} onChange={e => acknowledge(e.target.checked ? token : '')}/>
          已核对上次动作、委派与披露范围。同意切换至 {disclosure}，
          {chat ? '按本次授权交接历史并查询项目资料。' : '新会话只继承动作名称和状态，仍能按本次授权查询项目资料。'}
        </label>}
        {!busy && form.checking && <div role="alert">
          <p>{delivery?.runId
            ? '机器已受理，请勿重复提交。请核对运行 ' + delivery.runId.slice(0,8) + ' · ' +
              (view.projects.find(p => p.id === delivery.projectId)?.title ?? '未绑定项目')
            : delivery && delivery.checkedAt >= form.checking.expires
              ? '原请求已过期，机器未查到受理记录。请核对操作后再发送。'
              : '正在核对发送结果，请勿重复提交。重新连接后可刷新。'}</p>
          {delivery && (delivery.runId || delivery.checkedAt >= form.checking.expires) && <Button variant="outline"
            onClick={() => {
              edit({checking:undefined});
              setMode('read');
              acknowledge('');
            }}>已核对受理记录，保留草稿</Button>}
        </div>}
        {!form.checking && (changed || staleRecovery) && <div role="alert">
          <p>{staleRecovery ? '接续目标已被后续请求取代。请检查回执和已执行的操作，新请求不会沿用原接续记录。'
            : '起草后话题有新请求，请核对最新记录及发送范围。'}</p>
          <Button variant="outline" onClick={() => {
            edit({baseRun:run?.id,resume:''});
            setMode('read');
            acknowledge('');
          }}>{staleRecovery ? '改为新请求并重置为只读' : '已核对最新记录，重置为只读'}</Button>
        </div>}
        {!form.checking && !changed && !staleRecovery && run && ['cancelled','blocked'].includes(run.status) && <label className="nc-choice">
          <input type="checkbox" checked={continueId === run.id} onChange={e => edit({resume:e.target.checked ? run.id : ''})}/>
          从这次中断接续，复用已提交操作的记录{chat && ' · ' + (view.projects.find(p => p.id === projectId)?.title ?? '未绑定项目')}
        </label>}
        <small>
          {full ? '主控和执行者可直接操作本机，项目上下文和 Trine 授权不限制系统访问。'
            : access === 'read' ? '只读，可查询已授权资料，禁止写入和委派。'
            : access === 'confirm' ? 'Trine 写入、SSH 与委派前需确认。' : 'Trine 工具在机器授权范围内自主执行。'}
          {disclosure && (chat ? '请求、同项目上下文及回执可发至 ' : '请求和回执会发送至 ') + disclosure + '，可能收费。'}
          {!!workers.length && '允许委派给 ' + workers.map(e => names[e]).join('、') + '。'}
          {view.delegation && access !== 'read' && '长时任务可另行调用普通 Codex 账号，关闭页面后仍可运行。'}
        </small>
      </>}
      {!draft && !!page.drafts[topicId] && <Button variant="outline" disabled={busy || page.drafts[topicId]!.length > 32768}
        onClick={() => edit({text:page.drafts[topicId]!})}>复制原工作台草稿</Button>}
      {draft.length > 32768 && <p role="alert">消息超过 32768 字符，缩短后才能发送。</p>}
    </div>
    <Composer value={draft} onChange={text => edit({text})} onSend={() => void send()} onStop={() => {}}
      running={false} sendDisabled={!enabled} submitLabel={continueId && continueId === run?.id ? '接续' : '发送'}
      input={{label:'原生主控请求',maxLength:32768,placeholder:active ? '可先写下下一条请求…' : '向主控描述目标和约束…'}}
      sendKey={sendKey ?? 'enter'} snippets={snippets ?? []} offlineHint={null}
      sources={{slashCommands:[],unavailable:SESSION_COMMANDS}} onSlashPick={() => {}}/>
  </>;
}
