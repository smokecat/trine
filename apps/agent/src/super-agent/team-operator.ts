import { sodiumReady } from '@trine/core/crypto';
import { registerTeam } from './local-team.ts';

try {
  const [command, home, path, manifest, pin, ...extra] = process.argv.slice(2);
  if (
    !home ||
    !path ||
    !manifest ||
    extra.length ||
    !((command === 'inspect' && pin === undefined) || (command === 'init' && pin))
  )
    throw Error('Invalid arguments');
  await sodiumReady();
  const digest = registerTeam(home, path, manifest, pin);
  console.log(command === 'inspect' ? digest : '已登记本机离线协作，默认关闭。');
} catch {
  console.error(
    '登记失败，请核对文件、权限、项目及摘要。用法为 inspect HOME FILE MANIFEST 或 init HOME FILE MANIFEST DIGEST',
  );
  process.exitCode = 1;
}
