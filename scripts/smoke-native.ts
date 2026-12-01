import { mkdtempSync, realpathSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config/index.js';
import { Store } from '../src/store/store.js';
import { Service } from '../src/core/service.js';
import { backends, finishedStates, type Backend, type Run } from '../src/core/types.js';
import { id, sleep, errorMessage } from '../src/core/util.js';

// Explicitly invoked integration check. Uses the installed CLIs and their existing
// authentication; two small model requests per backend, in a temporary project.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'codeorbit-smoke-')));
const cwd = join(root, 'project'); mkdirSync(cwd);
const config = loadConfig(undefined, root); config.discord.enabled = false; config.cancelGraceMs = 3000;
const store = new Store(join(root, 'state.sqlite')); const service = new Service(config, store);
const selected = process.argv.slice(2) as Backend[];
if (selected.some(b => !backends.includes(b))) throw new Error('Expected codex, opencode or claude');
async function wait(run: Run): Promise<Run> {
  const deadline = Date.now() + 90000;
  for (;;) {
    const current = service.getRun(run.id);
    for (const p of store.all('permissions').filter(p => p.runId === run.id && p.state === 'pending')) service.answer(p.id, p.choices.some(c => c.id === 'deny') ? 'deny' : 'reject');
    if (finishedStates.has(current.state) && !current.holdsSlot) return current;
    if (Date.now() > deadline) { service.cancel({runId: run.id}); throw new Error('Native turn exceeded 90 seconds'); }
    await sleep(100);
  }
}
try {
  await service.bind('local-smoke', 'local', cwd); await service.start();
  for (const backend of selected.length ? selected : backends) {
    try {
      const agent = await service.startAgent('local-smoke', backend, 'smoke');
      const marker = 'CODEORBIT_' + id().slice(0, 8);
      console.log(JSON.stringify({backend,phase: 'first-turn'}));
      const first = await wait(service.send({sourceId: id(), userId: 'local', channelId: 'local-smoke', text: `Do not use tools or modify files. Remember the exact marker ${marker} for our next message. Reply with only this marker.`}));
      if (first.state !== 'succeeded' || !first.output.includes(marker)) throw new Error(`${first.state}: ${first.error ?? first.output.slice(-1000)}`);
      const sessionId = store.get('agents', agent.id)!.nativeSessionId!;
      const history = await service.sessions(backend, cwd);
      if (!history.sessions.some(s => s.id === sessionId)) throw new Error('Saved session absent from native history');
      await service.startAgent('local-smoke', backend, undefined, sessionId);
      console.log(JSON.stringify({backend,phase: 'resume-turn'}));
      const second = await wait(service.send({sourceId: id(), userId: 'local', channelId: 'local-smoke', text: 'Do not use tools. Reply with only the exact marker from my previous message.'}));
      if (second.state !== 'succeeded' || !second.output.includes(marker) || second.nativeSessionId !== sessionId) throw new Error(`${second.state}: ${second.error ?? second.output.slice(-1000)}`);
      console.log(JSON.stringify({backend,passed: true,history: true,resume: true}));
    } catch (error) { process.exitCode = 1; console.log(JSON.stringify({backend,passed: false,error: errorMessage(error)})); }
  }
} finally { await service.close(); store.close(); rmSync(root, {recursive: true, force: true}); }
