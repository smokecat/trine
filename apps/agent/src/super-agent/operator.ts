import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { workspaceAccess, approveTurn, claudeText, initializePilot, initializeNativeSubscriptions, reviewTurns } from './pilot.ts';

const [command, path, argument, device, model] = process.argv.slice(2);
async function confirm(message: string, word: string) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw Error('TTY required');
  const tty = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await tty.question(message + '\n请输入 ' + word + ' 确认，其他输入取消 > ')) === word;
  } finally {
    tty.close();
  }
}

function briefingArgs(offset: number) {
  const [repo, flag, ...extra] = process.argv.slice(offset);
  if (extra.length || (flag !== undefined && flag !== '--snapshot' && flag !== '--google'))
    throw Error('Invalid briefing options');
  const source = flag === '--google' ? 'google' : flag === '--snapshot' ? 'snapshot' : 'github';
  return { repo, source } as const;
}

try {
  if (command === 'resources' && path) {
    // Print suggestions for review only. Never enroll directories on discovery.
    const defaults = ['.agents/AGENTS.md', '.claude/CLAUDE.md', '.codex/AGENTS.md', '.gemini/GEMINI.md',
      '.agents/skills', '.claude/skills', '.codex/skills', '.gemini/skills']
      .map(name => join(homedir(), name)).filter(file => existsSync(file));
    const roots = [...new Set([...defaults, ...process.argv.slice(4)].map(file => realpathSync.native(file)))];
    console.log(JSON.stringify({ registration: path, roots }, null, 2));
  } else if ((command === 'grant' || command === 'ungrant') && path && argument && !device) {
    await workspaceAccess(path, argument, command === 'grant', pin => confirm(
      '配对摘要 ' + pin + '\n该配对已可查看历史、管理开关和使用订阅。继续将允许访问项目空间、已授权路径下的 Markdown 和接续记录、管理晨报和自动化、提交已登记源码，可能产生费用。', 'SHARE'));
    console.log(command === 'grant' ? '已授权该配对。' : '已移除额外授权。该设备仍可共享历史、管理开关和使用订阅。撤销配对可移除这些权限。');
  } else if (command === 'init-project' && path && argument && device && model) {
    const { repo, source } = briefingArgs(7);
    await initializeNativeSubscriptions(path, argument, device, repo, model, undefined, source);
    console.log('已登记源码范围、独立验证程序、三家订阅和管理设备。自动模式下所有配对设备共享历史、开关和订阅额度。');
  } else if (command === 'projects' && path) {
    const { openPilotFile } = await import('./pilot.ts');
    const { db } = openPilotFile(path);
    try { console.table(db.query('SELECT id,phase,candidate FROM project_runs ORDER BY rowid DESC LIMIT 20').all()); }
    finally { db.close(); }
  } else if (command === 'init-native' && path && argument && device) {
    const { repo, source } = briefingArgs(6);
    await initializeNativeSubscriptions(path, argument, device, repo, undefined, undefined, source);
    console.log('已绑定本机三家订阅和管理设备。自动模式下所有配对设备共享历史、开关和订阅额度。');
  } else if (command === 'init' && path && argument && device && model) {
    initializePilot(path, argument, device, model);
    console.log('已登记本机试点。');
  } else if (command === 'approve' && path) {
    const sent = await approveTurn(
      path,
      (preview) => confirm(preview + '\n以上内容将发送到 Anthropic，按量付费，无美元硬上限。', 'SEND'),
      claudeText(process.env.TRINE_PILOT_API_KEY ?? ''),
    );
    console.log(sent ? '已取得回答。' : '已拒绝。');
  } else if (command === 'list' && path) {
    console.table(reviewTurns(path));
  } else if (command === 'resolve' && path && argument) {
    if (await confirm('请确认旧进程已退出，且已核对服务商账单和调用结果。', 'REVIEWED'))
      console.table(reviewTurns(path, argument));
  } else {
    console.error('resources FILE [PATH...] | grant FILE DEVICE | ungrant FILE DEVICE | init-project FILE HOME DEVICE MANIFEST [REPO [--google|--snapshot]] | projects FILE | init-native FILE HOME DEVICE [REPO [--google|--snapshot]] | init FILE HOME DEVICE MODEL | approve FILE | list FILE | resolve FILE TURN_ID');
    process.exitCode = 2;
  }
} catch {
  console.error('操作未完成。请检查本机配置和调用记录，结果不明时先核对账单。');
  process.exitCode = 1;
}
