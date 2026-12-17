import { NativeProvider } from '@trine/core';
import { cliAccountPin, loginPaths } from './native-login.ts';
import { NativeToolError } from './native-tool.ts';

// Local, offline grant generation. Do not start a CLI, contact a provider,
// print account names, or overwrite an active registration.
if (import.meta.main) {
  try {
    const engines = NativeProvider.array().min(1).max(3).parse(process.argv.slice(2));
    if (new Set(engines).size !== engines.length) throw Error();
    const paths = loginPaths();
    const cliAccounts = Object.fromEntries(engines.map(engine => [engine,cliAccountPin(engine,paths[engine])]));
    console.log(JSON.stringify({version:2,pairedAccess:true,engineAccess:'full',autonomous:true,parallel:true,cliAccounts,
      engines:engines.map(engine => ({engine,model:'default'}))}, null, 2));
  } catch (error) {
    console.error(error instanceof NativeToolError ? error.message : '请指定要授权的引擎（codex、claude、gemini），每种只写一次');
    process.exitCode = 1;
  }
}
