import { ResourceNameSchema } from '@trine/core/protocol';

// Only match a leading imperative. Never turn a mention in prose into a write.
const create = /^(?:请\s*)?(?:帮我\s*)?(?:创建|新建)\s*(?:一个\s*)?(?:super\s*agent\s*)?项目(?:\s*(?:[：:]|叫做?|名为)\s*|\s+)/iu;
const name = /^[「“`"]?([^\s。，,；;！!」”`"]+)[」”`"]?(?=[\s。，,；;！!]|$)/u;

export function projectRequest(text: string) {
  const input = text.trim();
  const prefix = create.exec(input);
  if (!prefix) return;
  const tail = input.slice(prefix[0].length);
  const match = name.exec(tail);
  if (!match || !ResourceNameSchema.safeParse(match[1]).success) return;
  return { space: match[1]!, rest: tail.slice(match[0].length).replace(/^[\s。，,；;！!]+/u, '') };
}
