import { FileCheck2, Plus, X } from 'lucide-react';
import type { LongTaskCheck } from '@trine/core';
import { Button } from '@/components/ui/button.tsx';
import { Input } from '@/components/ui/input.tsx';
import { Textarea } from '@/components/ui/textarea.tsx';

export function TaskChecks({ checks, update }: { checks: LongTaskCheck[]; update(checks: LongTaskCheck[]): void }) {
  function replace(index: number, value: LongTaskCheck) {
    update(checks.map((check, i) => i === index ? value : check));
  }
  return (
    <section aria-label="独立验收" className="min-w-0 space-y-2">
      <div className="flex items-center gap-2">
        <h3 className="font-medium">独立验收</h3>
        <span className="text-text-3 text-xs">{checks.length} / 6</span>
      </div>
      <p className="text-text-2 text-xs leading-relaxed">
        {checks.length
          ? '按顺序检查，全部通过才算完成。失败时会截取检查输出发回 Codex 继续修复。只添加可重复运行的检查，避免写入密钥。'
          : '添加测试命令或产物检查，让 Agent 验收并反馈失败原因。留空时，任务完成后等你手动验收。'}
      </p>
      {checks.map((check, i) => (
        <div key={i} className="bg-surface-2 space-y-2 rounded-xl p-3">
          <div className="flex items-center justify-between">
            <span className="text-text-2 text-xs font-medium">
              {i + 1} · {check.type === 'file' ? '产物检查' : '验收命令'}
            </span>
            <Button variant="ghost" size="icon-sm" aria-label={`删除第 ${i + 1} 项验收`}
              onClick={() => update(checks.filter((_, index) => index !== i))}>
              <X />
            </Button>
          </div>
          {check.type === 'command' ? (
            <Textarea value={check.command} spellCheck={false} placeholder="bun test"
              className="bg-surface max-h-40 min-h-12 font-mono" aria-label={`第 ${i + 1} 项验收命令`}
              onChange={e => replace(i, { ...check, command: e.target.value })} />
          ) : (
            <>
              <label className="text-text-2 block text-xs">相对工作目录的普通文件路径（不支持符号链接）
                <Input value={check.path} spellCheck={false} placeholder="dist/index.html"
                  className="bg-surface mt-1 font-mono" onChange={e => replace(i, { ...check, path: e.target.value })} />
              </label>
              <label className="text-text-2 block text-xs">预期 SHA-256（可选）
                <Input value={check.sha256 ?? ''} spellCheck={false} placeholder="留空仅检查产物"
                  className="bg-surface mt-1 font-mono" onChange={e => replace(i, { ...check, sha256: e.target.value.trim() || undefined })} />
              </label>
            </>
          )}
        </div>
      ))}
      {checks.length < 6 && (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" onClick={() => update([...checks, { type: 'command', command: '' }])}>
            <Plus />添加命令
          </Button>
          <Button size="sm" variant="outline" onClick={() => update([...checks, { type: 'file', path: '' }])}>
            <FileCheck2 />添加文件检查
          </Button>
        </div>
      )}
    </section>
  );
}
