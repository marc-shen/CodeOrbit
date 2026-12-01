import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig } from '../src/config/index.js';
import { CodexAdapter } from '../src/adapters/codex.js';
import { RpcClient } from '../src/adapters/rpc.js';
import { SessionBusyError } from '../src/core/errors.js';
import { Service } from '../src/core/service.js';
import { Store } from '../src/store/store.js';
import { finishedStates, type AgentEvent } from '../src/core/types.js';
import { id, sleep } from '../src/core/util.js';

// Two small live model requests in a disposable project. The intervening idle
// app-server deliberately owns the session to reproduce a desktop handoff.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'co-handoff-')));
const cwd = join(root, 'project'); mkdirSync(cwd);
const config = loadConfig(undefined, root); config.discord.enabled = false;
const store = new Store(join(root, 'state.sqlite')); const service = new Service(config, store);
const original = new CodexAdapter(config.codex);
const owner = new RpcClient(config.codex.command, [...config.codex.args, 'app-server']);
const events: AgentEvent[] = []; const abort = new AbortController();
let timer: NodeJS.Timeout | undefined;
try {
  const marker = 'HANDOFF_' + id().slice(0, 8);
  timer = setTimeout(() => abort.abort(), 120000);
  await original.run({cwd, requestId: id(), input: `Do not use tools. Remember ${marker}. Reply only with this marker.`, signal: abort.signal, emit: e => events.push(e), permission: async () => 'deny'});
  clearTimeout(timer);
  assert.equal((events.at(-1) as {status: string}).status, 'succeeded');
  const nativeId = (events.find(e => e.type === 'session') as {id: string}).id;
  await original.close();
  await owner.request('initialize', {clientInfo: {name: 'codeorbit-handoff-test', version: '0.1.0'}, capabilities: {}});
  owner.send({method: 'initialized', params: {}});
  await owner.request('thread/resume', {threadId: nativeId, cwd, excludeTurns: true});
  await service.bind('local-handoff', 'local', cwd); await service.start();
  await assert.rejects(service.startAgent('local-handoff', 'codex', 'handoff', nativeId), SessionBusyError);
  const blocked = service.agents('local-handoff')[0]!;
  assert.equal(blocked.state, 'blocked'); console.log('PASS idle original client retains writer lock');
  await owner.close();
  const ready = await service.startAgent('local-handoff', 'codex', undefined, nativeId);
  assert.equal(ready.id, blocked.id); assert.equal(ready.nativeSessionId, nativeId); console.log('PASS release and retry reuse the same instance/session');
  const run = service.send({sourceId: id(), userId: 'local', channelId: 'local-handoff', text: 'Do not use tools. Reply only with the marker from my previous message.'});
  const deadline = Date.now() + 120000;
  for (;;) {
    const current = service.getRun(run.id);
    if (finishedStates.has(current.state) && !current.holdsSlot) {
      assert.equal(current.state, 'succeeded', current.error); assert.equal(current.nativeSessionId, nativeId); assert(current.output.includes(marker)); break;
    }
    if (Date.now() > deadline) { service.cancel({runId: run.id}); throw new Error('Resume smoke timed out'); }
    await sleep(100);
  }
  console.log('PASS a separate worker resumes the original history after validation');
} finally {
  clearTimeout(timer); await original.close(); await owner.close(); await service.close(); store.close(); rmSync(root, {recursive: true, force: true});
}
