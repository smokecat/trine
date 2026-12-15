import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('isolated provider adapters send image blocks or generated paths with no external processes', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'synthetic-input-'));
  try {
    const script = String.raw`
import io, json, runpy, sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

invoke = runpy.run_path(sys.argv[1])['invoke']
photo = '/9j/2Q=='
body = '{"prompt":"synthetic"}'
def cli(args, **kwargs):
    if args[0].endswith('codex'):
        assert Path(args[args.index('--image')+1]).read_bytes() == bytes([255,216,255,217])
        assert kwargs['input'] == body
        rows = [dict(type='item.completed', item=dict(type='agent_message',text='ok')),dict(type='turn.completed')]
    else:
        blocks = json.loads(kwargs['input'])['message']['content']
        assert blocks[0]['text'] == body and blocks[1]['source']['data'] == photo
        rows = [dict(type='result',subtype='success',is_error=False,num_turns=1,result='ok')]
    return SimpleNamespace(returncode=0,stdout='\n'.join(map(json.dumps,rows)))

with patch('subprocess.run',cli):
    for name in ['codex','claude']:
        assert invoke(name,body,'model',[photo]) == 'ok'

Path('.gemini/antigravity-cli').mkdir(parents=True)
events = [
    dict(id=1,result=dict(agentCapabilities=dict(promptCapabilities=dict(image=True)))),
    dict(id=2,result={}),dict(id=3,result=dict(sessionId='s',models=dict(currentModelId='model'))),
    dict(method='session/update',params=dict(sessionId='s',update=dict(sessionUpdate='agent_message_chunk',content=dict(type='text',text='ok')))),
    dict(id=5,result=dict(stopReason='end_turn'))]
class Writer(io.StringIO):
    def close(self): pass
proc = SimpleNamespace(stdin=Writer(),stdout=io.StringIO('\n'.join(map(json.dumps,events))),wait=lambda t:None)
with patch('subprocess.Popen',return_value=proc):
    assert invoke('gemini',body,'model',[photo]) == 'ok'
    blocks = json.loads(proc.stdin.getvalue().splitlines()[-1])['params']['prompt']
    assert blocks[0]['text'] == body and blocks[1] == dict(type='image',mimeType='image/jpeg',data=photo)
`;
    const result = Bun.spawnSync(['python3', '-I', '-c', script, join(import.meta.dir, 'subscription-turn.py')],
      { cwd, env: { PATH: '/usr/bin:/bin', HOME: cwd } });
    expect(result.stderr.toString()).toBe('');
    expect(result.exitCode).toBe(0);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
