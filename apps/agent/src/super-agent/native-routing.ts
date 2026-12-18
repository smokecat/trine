import { NativeModel } from '@trine/core';
import type { NativeEngine } from './native-engine.ts';
import { NativeToolError } from './native-tool.ts';

export type ProjectLabel = {id:string; title:string; aliases?:string[]};
const normalize = (s:string) => s.normalize('NFKC').toLowerCase().replace(/\s+/gu,' ').trim();

const engineDirective = /^\s*(?:请)?(?:用|使用|主控[：:]|use\s+)\s*(codex|claude(?: code)?|gemini)(?![a-z0-9_])/iu;

// Strip request framing only for reference detection. A read-only qualifier
// alone neither selects a project nor changes the effective access mode.
function requestOf(query:string) {
  return query.replace(/^[\s,:、]*(?:请问|请|麻烦)?(?:帮我)?(?:先)?(?:只读(?:模式)?|read[ -]only\b)?[\s,:、]*/u,'');
}

function subjectOf(request:string) {
  return request
    .replace(/^(?:帮我)?(?:告诉我|核对|确认|查查|查询|查看|查|看一看|看看|看|检查|分析|解释|总结|对比)(?:一下)?/u,'')
    .trimStart()
    .replace(/^(?:基于|根据|关于|按照|我|你)(?=刚才|刚刚|上轮|上一轮|上一条)/u,'')
    .replace(/[?!.。]+$/u,'').trimEnd();
}

// Match complete questions, not prefixes of unrelated compound nouns.
const projectQuestion = /^的?(?:(?:目前|现在|最近|最新|今天|本周|本月|上周|上月)的?)?(?:(?:进展|进度|状态|风险|口径|报表|用户数据|待办|商机|情况)(?:呢|如何了?|怎么样了?|是什么|是多少|有哪些)?|还?有(?:哪些|什么)(?:进展|风险|问题|待办|商机)|怎么样了?)$/u;

// A short label can introduce a report or a feed query. Never skip arbitrary
// prose between it and a business noun at the end of the request.
const reportQuery = /^(?:(?:合成|新增|销售|活跃|本周|本月)?(?:商机|报表|用户数据|待办)|(?:[a-z][a-z0-9_-]*\s*)?待办单(?:[\p{Script=Han}]{1,8}(?:组|部门|团队))?有哪些商机)$/u;

function followsPrevious(query:string) {
  const request = requestOf(query);
  const short = subjectOf(request).replace(/^那(?=这个项目|那个项目|该项目)/u,'');
  if (/^(?:this|that|the previous) project(?:'s (?:progress|status|risks|data))?$/u.test(short)) return true;
  // A noun prefix is not a reference: 数据库, 任务管理器 and 项目经理
  // start with valid nouns. Require a complete reference or a clear predicate.
  const reference = /^(?:(?:这个|那个|该|上一个)项目|(?:刚才|刚刚|之前|上次|上轮|上一轮|上一条|上面|上述|前面)(?:说的|提到的|查到的|的)?(?:是哪个|那个|这个)?(?:项目|口径|数据|记录|结果|报表|指标|答复|回答|问题|请求|任务))/u.exec(short);
  if (reference) {
    const tail = short.slice(reference[0].length).trimStart();
    return projectQuestion.test(tail) ||
      /^(?:呢|吗|吧|的(?:来源|依据|计算方式|结果|数据)(?:呢|是什么|可靠吗|准确吗|来自哪里)?|(?:目前|现在)?(?:是什么|是多少|有哪些|如何|可靠吗|准确吗|完成了吗|有变化吗|是?怎么计?算的|从哪里来|来自哪里))?$/u.test(tail);
  }
  // Explaining a term is not a continuation. An explicit reference above
  // still works, e.g. 请解释一下刚才的数据是怎么计算的.
  if (/^(?:帮我)?解释/u.test(request)) return false;
  return /^(?:继续|接着|上一轮|上轮|continue|(?:那|再看|还有|它的)?(?:环比|同比))(?:呢|吧|吗)?$/u.test(short) ||
    /^(?:那|再看|还有)?(?:上个?月|上周|上季度|去年)呢$/u.test(short);
}

const clauseBreak = /[,:、。!?;]/u;
const projectMarker = /^(?:这个|那个)?项目\s*/u;
const joinedPrefix = /(?!\p{Script=Han})[\p{L}\p{M}\p{N}_\p{Pd}]$/u;

// A Han label (or a Latin label touching Han text) needs a complete
// reference. Check the framing of this occurrence, not the first substring.
function namesProject(before:string, after:string, multiple:boolean, paired:boolean) {
  const tail = after.trimStart();
  const marker = projectMarker.exec(tail);
  // Two coordinated names carrying 项目 require a choice even with an
  // unfamiliar predicate. A suffix inside a token like foo-mi is ineligible.
  if (paired && marker && !joinedPrefix.test(before)) return true;
  const rest = marker ? tail.slice(marker[0].length) : tail;
  const comparison = multiple && /^的?(?:进度|进展|状态|风险)?(?:各自|分别|哪个|谁|对比|有何|有什么|区别)/u.test(rest);
  if (!marker && !comparison && tail && !/^[,:、;]/u.test(tail) && !projectQuestion.test(tail)) return false;
  const clause = before.replace(/项目\s*:\s*$/u,'项目').split(clauseBreak).at(-1)!;
  const prefix = requestOf(clause.trimStart().replace(/^也请/u,'请')).trim();
  const directed = /^(?:回到|切换到|切到|返回|项目|关于|(?:帮我|我想|再)?(?:查查|查询|查看|查|看一看|看看|看|检查|核对|对比|比较)(?:一下|下)?)$/u.test(prefix);
  if (prefix && !directed && !(marker && /(?:[和与及跟或]|(?:怎么|如何)(?:查|查看|查询))$/u.test(prefix)) &&
      !(multiple && /^(?:那|刚才的|上次的)$/u.test(prefix)) &&
      !/^(?:我想了解|我想知道|了解|再?介绍|告诉我|总结|分析|解释|确认)(?:一下)?$/u.test(prefix)) return false;
  if (!tail) return directed || !before;
  if (/^[,:、;]/u.test(tail)) return directed || projectQuestion.test(tail.slice(1).trim());
  if (!marker || comparison) return true;
  return !rest || clauseBreak.test(rest[0]!) || /^(?:[的和与及跟或]|以及)/u.test(rest) || /^(?:呢|相比呢)$/u.test(rest) ||
    projectQuestion.test(rest.split(clauseBreak,1)[0]!.trim().replace(/^并(?:检查|查看|核对|分析|总结)/u,''));
}

// 找到 xiami 的工作空间: a registered name between an explicit look-up verb
// and a workspace noun that ends the request. Nothing else may surround it,
// so a path segment, a longer noun or a second name does not qualify.
const locateVerb = /^(?:请问|请|麻烦)?你?(?:能不能|能否|可以|可否|能)?(?:帮我)?(?:连接(?:到)?[^,。;]*?上?[,\s]*(?:帮我)?)?(?:找到|找一下|定位|查看|看看|检查|打开|进入)\s*$/u;
const workspaceNoun = /^\s*的?(?:工作空间|工作区|代码仓|仓库|源码|项目目录)(?:么|吗|呢|吧)?$/u;
function locatesWorkspace(before:string, after:string) {
  return workspaceNoun.test(after) && locateVerb.test(before);
}

type Mention = {start:number; end:number; ids:Set<string>};
const conjunction = /^\s*(?:(?:这个|那个)?项目)?(?:\s*(?:和|与|及|以及|跟|或|还是|、|\/|,|对比)\s*|\s+(?:and|vs)\s+)$/u;

export function matchProject(text:string, projects:ProjectLabel[], last?:string) {
  // Exclude only the leading engine instruction from project matching.
  // A later occurrence of the same word may explicitly name a project.
  const query = normalize(text.replace(engineDirective,'')).replace(/^[,:、]\s*/u,'').replace(/[?!.。]+$/u,'').trimEnd();
  // Prefer the full label at each position. Equal labels on different
  // projects remain ambiguous, and a later independent mention still counts.
  const spans = new Map<number,Mention>();
  for (const {id,title,aliases} of projects) for (const label of [title,...(aliases ?? [])]) {
    const name = normalize(label);
    if (!name) continue;
    for (let at = query.indexOf(name); at >= 0; at = query.indexOf(name,at+1)) {
      const end = at+name.length;
      const prior = spans.get(at);
      if (!prior || end > prior.end) spans.set(at,{start:at,end,ids:new Set([id])});
      else if (end === prior.end) prior.ids.add(id);
    }
  }

  const candidates = new Set<string>();
  const resolvedMarkerEnds = new Set<number>();
  const chinese = /\p{Script=Han}/u.test(query);
  function consider({start,end,ids}:Mention, paired = false) {
    const before = query.slice(0,start), after = query.slice(end), label = query.slice(start,end);
    const standalone = !/\p{Script=Han}/u.test(label) &&
      !/[\p{L}\p{M}\p{N}_\p{Pd}]$/u.test(before) && !/^[\p{L}\p{M}\p{N}_\p{Pd}]/u.test(after);
    // Abbreviations and hyphenated model names can be ordinary product prose.
    const needsReference = chinese && (/^[a-z0-9]{1,2}$/u.test(label) || /\p{Pd}/u.test(label));
    const topic = standalone && (!needsReference || (!before && reportQuery.test(after.trimStart())));
    const marker = /^\s*(?:这个|那个)?项目/u.exec(after);
    if (marker && !joinedPrefix.test(before)) resolvedMarkerEnds.add(end+marker[0].length);
    if (!topic && !namesProject(before,after,ids.size > 1,paired) && !locatesWorkspace(before,after)) return;
    for (const id of ids) candidates.add(id);
  }
  // Check individual references and coordinated subjects. In 小米和青松的进度
  // the two names share a predicate. In 小米粥和青松茶 neither is a reference.
  const ordered = [...spans.values()].sort((a,b) => a.start-b.start);
  for (let i=0; i<ordered.length;) {
    const first = ordered[i++]!;
    consider(first);
    let end = first.end;
    while (i < ordered.length) {
      const next = ordered[i]!;
      if (next.start >= end) {
        if (!conjunction.test(query.slice(end,next.start))) break;
        consider(next);
        for (const id of next.ids) first.ids.add(id);
        end = next.end;
      }
      i++;
    }
    if (end !== first.end) consider({...first,end},first.ids.size > 1 && projectMarker.test(query.slice(first.end).trimStart()));
  }
  if (candidates.size > 1) throw new NativeToolError('匹配到多个项目，请明确选择本条请求的项目');
  // A comparison can contain an unregistered name. Both 项目 markers must
  // resolve before using one project's context, even for two aliases of it.
  if (candidates.size) {
    for (const pair of query.matchAll(/项目\s*(?:和|与|以及|及|跟|或|还是|、|\/|,|对比|and|vs)\s*[\p{L}\p{N}_\p{Pd}]+?\s*项目/gu)) {
      if (!resolvedMarkerEnds.has(pair.index+2) || !resolvedMarkerEnds.has(pair.index+pair[0].length))
        throw new NativeToolError('请求涉及多个项目，请明确选择本条请求的项目');
    }
    return candidates.values().next().value;
  }
  if (last && followsPrevious(query)) return last;
}

type Tier = 'fast'|'standard'|'deep';
export type Routes = Partial<Record<Tier,NativeModel>>;

export function selectModel(text:string, engines:NativeModel[], engine:NativeEngine, routes?:Routes) {
  // Only the submitted text influences routing. No history, tool output,
  // login material or model call is needed to choose the recipient.
  const level:Tier = text.length > 1200 || /深入|架构|重构|并行|审计|综合|排查|多步|详细分析|验收|debug|design|implement|refactor|audit/iu.test(text)
    // Work on another machine or environment takes several tool steps.
    ? 'deep' : text.length > 160 || /比较|分析|实现|编码|修复|代码|撰写|review|compare|fix|\bssh\b|远程|工作空间|工作区|服务器|部署|日志|数据库/iu.test(text) ? 'standard' : 'fast';
  // A leading directive is scoped to this message. Names in quoted
  // evidence and mentions later in the request never switch providers.
  const explicit = engineDirective.exec(text);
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
