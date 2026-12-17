import { NativeModel } from '@trine/core';
import type { NativeEngine } from './native-engine.ts';
import { NativeToolError } from './native-tool.ts';

export type ProjectLabel = {id:string; title:string; aliases?:string[]};
const normalize = (s:string) => s.normalize('NFKC').toLowerCase().replace(/\s+/gu,' ').trim();

// ASCII names must stand alone, but can be adjacent to CJK characters.
// Ambiguous references never load either project's context.
export function matchProject(text:string, projects:ProjectLabel[], last?:string) {
  const query = normalize(text);
  const matches = projects.filter(p => [p.title,...(p.aliases ?? [])].some(label => {
    const name = normalize(label);
    if (!name) return false;
    let start = 0;
    for (;;) {
      const at = query.indexOf(name,start);
      if (at < 0) return false;
      const joined = (a:string,b:string) => /[a-z0-9_]/.test(a) && /[a-z0-9_]/.test(b);
      if (!joined(query[at-1] ?? '',name[0]!) && !joined(name.at(-1)!,query[at+name.length] ?? '')) return true;
      start = at+1;
    }
  }));
  if (matches.length > 1) throw new NativeToolError('匹配到多个项目，请明确选择本条请求的项目');
  if (matches.length) return matches[0]!.id;
  if (/^(?:那|再|还有|继续|刚才|之前|上次|上述|前面|它|这个|该项目|同样|按原|环比|同比|接着|what about\b|and\b|continue\b)/iu.test(query))
    return last;
}

type Tier = 'fast'|'standard'|'deep';
export type Routes = Partial<Record<Tier,NativeModel>>;

export function selectModel(text:string, engines:NativeModel[], engine:NativeEngine, routes?:Routes) {
  // Only the submitted text influences routing. No history, tool output,
  // login material or model call is needed to choose the recipient.
  const level:Tier = text.length > 1200 || /深入|架构|重构|并行|审计|综合|排查|多步|详细分析|验收|debug|design|implement|refactor|audit/iu.test(text)
    ? 'deep' : text.length > 160 || /比较|分析|实现|编码|修复|代码|撰写|review|compare|fix/iu.test(text) ? 'standard' : 'fast';
  // A leading directive is scoped to this message. Names in quoted
  // evidence and mentions later in the request never switch providers.
  const explicit = /^\s*(?:请)?(?:用|使用|主控[：:]|use\s+)\s*(codex|claude(?: code)?|gemini)(?![a-z0-9_])/iu.exec(text);
  const pinned = explicit?.[1]?.toLowerCase().split(' ')[0];
  const preferred = routes?.[level];
  const order = level === 'deep' ? ['codex','claude','gemini'] :
    level === 'fast' ? ['gemini','claude','codex'] : ['claude','codex','gemini'];
  const allowed = (m:NativeModel) => engines.some(x => x.engine === m.engine) &&
    !['unavailable','exhausted'].includes(engine.quota(m.engine));
  const chosen = preferred && (!pinned || preferred.engine === pinned) && allowed(preferred) ? preferred :
    [...engines].sort((a,b) => order.indexOf(a.engine)-order.indexOf(b.engine))
      .find(m => (!pinned || m.engine === pinned) && allowed(m));
  if (pinned && !chosen) throw new NativeToolError('指定的主控未获授权或不可用');
  if (!chosen) throw new NativeToolError('没有可用的授权引擎，请检查额度或安装');
  const route = pinned ? '按本条要求指定引擎' : {fast:'简短请求',standard:'常规工作',deep:'复杂任务'}[level] +
    (preferred && preferred !== chosen ? '，预设不可用，按可用额度改选' : '');
  if (chosen === preferred) return {controller:chosen,route};
  const {engine:id,model,effort} = chosen;
  return {controller:NativeModel.parse({
    engine:id,model:id === 'claude' && model === 'default' ? (level === 'deep' ? 'opus' : 'sonnet') : model,
    effort:effort ?? (id === 'gemini' ? undefined : {fast:'low',standard:'medium',deep:'high'}[level]),
  }),route};
}
