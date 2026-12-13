/**
 * 用量数据的解析（usage-display）：SDK 的三种来源 → 协议的 ContextUsage / RateLimits。
 * 纯函数，形状不认识一律返回 undefined（调用方不展示），不抛。
 *
 * ## 来源（SDK 0.3.251 / Claude Code 2.1.304 实测）
 *
 * - `Query.getContextUsage()`：`{ totalTokens, maxTokens, percentage, ... }`，不消耗
 *   模型 token，要求会话的 query 活着。
 * - `rate_limit_event`：CLI 每次 API 请求后发一帧。`rate_limit_info` 顶层只说明「当前
 *   最紧的那个窗口」（`rateLimitType` + 可选 `utilization`），但实测还带一个类型定义里
 *   没有的 `unifiedWindows: { five_hour: { utilization, resetsAt }, seven_day: {...} }`，
 *   两个窗口一次给齐。`utilization` 是 0–1 的小数，`resetsAt` 是 epoch **秒**。未公开
 *   字段随时可能变，所以顶层字段作退路，两者都没有就不更新。
 * - `Query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET()`（/usage 的数据）：
 *   `rate_limits.five_hour / seven_day: { utilization: 0–100, resets_at: ISO }`，
 *   `rate_limits_available: false` 表示账号没有订阅限额。API 名就写明了不稳定。
 *
 * ## 按模型计的周限额（Claude Code 2.1.322 实测）
 *
 * - usage 接口的 `rate_limits.model_scoped: [{ display_name: 'Fable', utilization: 0–100,
 *   resets_at }]`，服务端有这类限额时才带，名字由服务端给。
 * - `rate_limit_event` 的 `unifiedWindows.seven_day_overage_included`：同一个按模型的周窗口，
 *   但不带模型名。名字取 usage 接口上次给的（只有一个桶时）；还没查过 usage 时记作
 *   `MODEL_BUCKET_FALLBACK`（目前唯一的按模型桶就是 Fable）。
 */
import type { ContextUsage, ModelRateLimitWindow, RateLimitWindow } from '@trine/core';

/** 事件里的按模型窗口不带名字时的默认名 */
export const MODEL_BUCKET_FALLBACK = 'Fable';

/** 限额的部分更新：只带这次知道的窗口 */
export interface RateLimitPatch {
  fiveHour?: RateLimitWindow;
  sevenDay?: RateLimitWindow;
  /** usage 接口给的完整列表（带名字），整体替换 */
  models?: ModelRateLimitWindow[];
  /** 事件里不带名字的按模型周窗口，合并进已知的那个桶 */
  modelWindow?: RateLimitWindow;
}

/** usage 接口的解析结果 */
export type PlanUsageResult = { available: false } | { available: true; limits: RateLimitPatch };

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** 百分比保留一位小数，负数按 0 */
function roundPercent(percent: number): number {
  return Math.max(0, Math.round(percent * 10) / 10);
}

/** epoch 秒 → 毫秒（非正数 / 非数字 → undefined） */
function fromEpochSeconds(value: unknown): number | undefined {
  const seconds = finite(value);
  return seconds === undefined || seconds <= 0 ? undefined : Math.round(seconds * 1000);
}

/** 0–1 的小数 + epoch 秒 → 窗口 */
function windowFromFraction(utilization: unknown, resetsAt: unknown): RateLimitWindow | undefined {
  const fraction = finite(utilization);
  if (fraction === undefined) return undefined;
  const resets = fromEpochSeconds(resetsAt);
  return { percent: roundPercent(fraction * 100), ...(resets === undefined ? {} : { resetsAt: resets }) };
}

/** `getContextUsage()` 的应答 → ContextUsage */
export function contextUsageFrom(response: unknown, now: number, currentModel?: string): ContextUsage | undefined {
  const r = record(response);
  const used = finite(r?.['totalTokens']);
  const window = finite(r?.['maxTokens']);
  const raw = finite(r?.['rawMaxTokens']);
  const name = r?.['model'];
  const model = typeof name === 'string' && name.trim() ? name : currentModel;
  const capacity = raw !== undefined && Number.isSafeInteger(raw) && raw > 0 ? raw : window;
  const max = /\[1m\]/i.test(model ?? '') ? Math.max(capacity ?? 0, 1_000_000) : capacity;
  if (used === undefined || used < 0 || max === undefined || !Number.isSafeInteger(max) || max <= 0) return undefined;
  const percent = (max === window ? finite(r?.['percentage']) : undefined) ?? (used / max) * 100;
  return {
    usedTokens: Math.round(used), maxTokens: max, percent: roundPercent(percent), at: now,
    ...(window !== undefined && Number.isSafeInteger(window) && window > 0 && window < max
      ? { compactWindowTokens: window } : {}),
  };
}

/** `rate_limit_event` 的 rate_limit_info → 限额更新；认不出任何窗口返回 undefined */
export function rateLimitPatchFromEvent(info: unknown): RateLimitPatch | undefined {
  const r = record(info);
  if (r === undefined) return undefined;
  const patch: RateLimitPatch = {};
  const unified = record(r['unifiedWindows']);
  if (unified !== undefined) {
    const five = record(unified['five_hour']);
    const seven = record(unified['seven_day']);
    const fiveHour = five === undefined ? undefined : windowFromFraction(five['utilization'], five['resetsAt']);
    const sevenDay = seven === undefined ? undefined : windowFromFraction(seven['utilization'], seven['resetsAt']);
    if (fiveHour !== undefined) patch.fiveHour = fiveHour;
    if (sevenDay !== undefined) patch.sevenDay = sevenDay;
    const model = record(unified['seven_day_overage_included']);
    const modelWindow = model === undefined ? undefined : windowFromFraction(model['utilization'], model['resetsAt']);
    if (modelWindow !== undefined) patch.modelWindow = modelWindow;
  }
  if (patch.fiveHour === undefined && patch.sevenDay === undefined) {
    // 退路：顶层只描述一个窗口
    const window = windowFromFraction(r['utilization'], r['resetsAt']);
    if (window !== undefined && r['rateLimitType'] === 'five_hour') patch.fiveHour = window;
    if (window !== undefined && r['rateLimitType'] === 'seven_day') patch.sevenDay = window;
  }
  return patch.fiveHour === undefined && patch.sevenDay === undefined && patch.modelWindow === undefined ? undefined : patch;
}

/** usage 接口的单个窗口：utilization 0–100，resets_at ISO */
function windowFromUsage(value: unknown): RateLimitWindow | undefined {
  const r = record(value);
  const percent = finite(r?.['utilization']);
  if (percent === undefined) return undefined;
  const resetsRaw = r?.['resets_at'];
  const resets = typeof resetsRaw === 'string' ? Date.parse(resetsRaw) : Number.NaN;
  return { percent: roundPercent(percent), ...(Number.isFinite(resets) && resets > 0 ? { resetsAt: resets } : {}) };
}

/** usage 接口的应答 → 解析结果；形状不认识返回 undefined */
export function planUsageFrom(response: unknown): PlanUsageResult | undefined {
  const r = record(response);
  if (r === undefined) return undefined;
  if (r['rate_limits_available'] === false) return { available: false };
  const limits = record(r['rate_limits']);
  if (limits === undefined) return undefined;
  const fiveHour = windowFromUsage(limits['five_hour']);
  const sevenDay = windowFromUsage(limits['seven_day']);
  const models = modelWindowsFromUsage(limits['model_scoped']);
  if (fiveHour === undefined && sevenDay === undefined && (models === undefined || models.length === 0)) return undefined;
  return {
    available: true,
    limits: {
      ...(fiveHour === undefined ? {} : { fiveHour }),
      ...(sevenDay === undefined ? {} : { sevenDay }),
      ...(models === undefined ? {} : { models }),
    },
  };
}

/**
 * usage 接口的 `model_scoped` → 按模型的窗口。字段缺失 → undefined（不动已知值）；
 * 空数组 → []（账号没有这类限额，清掉已知值）。没有用量数字的桶跳过。
 */
function modelWindowsFromUsage(value: unknown): ModelRateLimitWindow[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: ModelRateLimitWindow[] = [];
  for (const entry of value) {
    const r = record(entry);
    const name = typeof r?.['display_name'] === 'string' ? r['display_name'].trim().slice(0, 40) : '';
    const window = windowFromUsage(entry);
    if (name === '' || window === undefined || out.some((m) => m.name === name)) continue;
    out.push({ name, ...window });
    if (out.length >= 8) break;
  }
  return out;
}
