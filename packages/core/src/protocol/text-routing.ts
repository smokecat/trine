// Shared by the draft preview and the dispatcher. No history or remote classifier.
export function textRoute(goal: string): 'direct' | 'requested' | 'complex' | 'long' {
  const text = goal.trim();
  if (/^(?:什么是|解释一下|what is )/i.test(text) && text.length < 60 && !/[，,。；]/.test(text))
    return 'direct';
  if (/交叉验证|交叉复核|独立(?:回答|复核)|(?:并行|多方|多角度|多引擎|多模型)(?:回答|作答|分析|验证|复核|评审|协作)(?!是|会|有|的)|(?:多个|两个|三个)(?:引擎|模型|agent).{0,8}(?:回答|分析|验证|评审)|\b(?:cross[- ]check|independent reviews?|second opinion|parallel answers?)\b/i.test(text))
    return 'requested';
  if (/^\[trine:develop\]|```|(?:设计|规划|评估|比较|对比|分析).{0,24}(?:架构|方案|利弊|取舍|风险)|(?:架构|方案).{0,16}(?:设计|对比|比较|评审)|深入分析|制定.{0,12}计划|排查|重构|代码审查|(?:先|首先).{1,150}[，,。\s](?:再|然后|最后)|\b(?:trade-?offs?|debug|refactor|code review|design a system)\b/is.test(text))
    return 'complex';
  return text.length > 900 ? 'long' : 'direct';
}

// A leading label is part of the user's goal. Never infer a matter from
// attachments, quoted text in the body or model output.
export function matterLabel(goal: string): string {
  return /^【事项：[^【】\r\n]{1,48}】/u.exec(goal.trimStart())?.[0] ?? '';
}
