import { createInterface } from 'node:readline/promises';
import { approveTurn, claudeText, initializePilot, initializeNativeSubscriptions, reviewTurns } from './pilot.ts';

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

try {
  if (command === 'init-native' && path && argument && device) {
    await initializeNativeSubscriptions(path, argument, device, model);
    console.log('已绑定本机三家订阅和指定设备。');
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
    console.error('init-native FILE HOME DEVICE [REPO] | init FILE HOME DEVICE MODEL | approve FILE | list FILE | resolve FILE TURN_ID');
    process.exitCode = 2;
  }
} catch {
  console.error('操作未完成。请检查本机配置和调用记录，结果不明时先核对账单。');
  process.exitCode = 1;
}
