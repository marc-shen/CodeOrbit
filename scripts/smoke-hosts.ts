import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config/index.js';
import { Store } from '../src/store/store.js';
import { Service } from '../src/core/service.js';
import { finishedStates, type Run } from '../src/core/types.js';
import { id, sleep } from '../src/core/util.js';
import { shellQuote } from '../src/hosts/ssh.js';

const [ssh, directory, node = 'node'] = process.argv.slice(2).filter(arg => !arg.startsWith('--'));
if (!ssh || !directory || !process.argv.includes('--allow-remote')) throw new Error('Usage: npm run smoke:hosts -- SSH_ALIAS REMOTE_INSTALLATION [NODE] --allow-remote [--allow-model]');
const execute = promisify(execFile);
const nonce = id();
const remoteRoot = `${directory}/.smoke-${nonce}`;
const state = `${remoteRoot}/state`, work = `${remoteRoot}/work`;
const remote = (command: string) => execute('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', ssh, command], {timeout: 90000, maxBuffer: 4 * 1024 * 1024});
const cli = `${shellQuote(node)} ${shellQuote(directory + '/dist/cli/index.js')} --data-dir ${shellQuote(state)}`;
const root = realpathSync(mkdtempSync(join(tmpdir(), 'codeorbit-hosts-')));
const config = loadConfig(); config.dataDir = root; config.discord.enabled = false;
const store = new Store(join(root, 'state.sqlite')); let service = new Service(config, store);
const waitUntil = async (check: () => boolean, timeout = 20000) => { const end = Date.now() + timeout; while (!check()) { if (Date.now() > end) throw new Error('Host smoke timed out'); await sleep(100); } };
async function wait(run: Run, timeout = 180000) {
  await waitUntil(() => finishedStates.has(service.getRun(run.id).state) && !service.getRun(run.id).holdsSlot, timeout);
  return service.getRun(run.id);
}
let started = false;
try {
  await remote(`mkdir -p ${shellQuote(work)} && cd ${shellQuote(directory)} && ${cli} start --worker --daemon`); started = true;
  await service.hosts.add({id: 'studio', ssh, directory, node, dataDir: state});
  const healthy = await service.hosts.check('studio'); assert.equal(healthy[0]!.online, true); console.log('PASS SSH worker identity and tool health');
  await service.start(); await service.bind('remote-smoke', 'local', work, 'studio');
  let run = await wait(await service.shell({channelId: 'remote-smoke', sourceId: id(), userId: 'local', command: 'pwd; printf "REMOTE_OK\\n"'}));
  assert.equal(run.state, 'succeeded', run.error); assert.match(run.output, /REMOTE_OK/); assert(run.output.includes(work)); console.log('PASS real remote shell in remote cwd');
  const long = await service.shell({channelId: 'remote-smoke', sourceId: id(), userId: 'local', command: 'printf "once\\n" >> count.txt; printf "started\\n"; sleep 5; printf "finished\\n"'});
  await waitUntil(() => service.getRun(long.id).output.includes('started'));
  // Closing the gateway detaches its SSH control channel; the remote worker lives on.
  await service.close(); await sleep(1500); service = new Service(config, store); await service.start();
  run = await wait(long); assert.equal(run.state, 'succeeded', run.error); assert.match(run.output, /finished/);
  const count = await wait(await service.shell({channelId: 'remote-smoke', sourceId: id(), userId: 'local', command: 'wc -l < count.txt'}));
  assert.equal(count.output.trim(), '1'); console.log('PASS SSH disconnect, gateway restart and exactly one shell execution');
  const cancelled = await service.shell({channelId: 'remote-smoke', sourceId: id(), userId: 'local', command: 'printf "cancel-ready\\n"; sleep 30; printf "must-not-complete\\n"'});
  await waitUntil(() => service.getRun(cancelled.id).output.includes('cancel-ready'));
  service.cancel({runId: cancelled.id}); run = await wait(cancelled); assert.equal(run.state, 'cancelled'); assert(!run.output.includes('must-not-complete')); console.log('PASS remote process cancellation');
  for (const backend of ['codex', 'opencode', 'claude'] as const) {
    const models = await service.adapter(backend, 'studio').models!(work);
    assert(models.models.length); console.log(JSON.stringify({backend, remoteModels: models.models.length}));
  }
  if (process.argv.includes('--allow-model')) {
    await service.startAgent('remote-smoke', 'codex', 'remote');
    const {catalog} = await service.modelInfo('remote-smoke');
    const model = catalog.models.find(m => m.id === catalog.defaults.model) ?? catalog.models[0]!;
    await service.setModel('remote-smoke', undefined, {model: model.id, effort: model.efforts.includes('low') ? 'low' : model.defaultEffort});
    const first = await wait(service.send({channelId: 'remote-smoke', sourceId: id(), userId: 'local', text: 'Do not use tools. Remember the marker CODEORBIT_STUDIO. Reply only with that marker.'}));
    assert.equal(first.state, 'succeeded', first.error); assert.match(first.output, /CODEORBIT_STUDIO/);
    await service.close(); service = new Service(config, store); await service.start();
    const second = await wait(service.send({channelId: 'remote-smoke', sourceId: id(), userId: 'local', text: 'Do not use tools. Reply only with the exact marker from the previous message.'}));
    assert.equal(second.state, 'succeeded', second.error); assert.equal(first.nativeSessionId, second.nativeSessionId); assert.match(second.output, /CODEORBIT_STUDIO/);
    assert((await service.usage('remote-smoke')).recordedTotals?.inputTokens);
    const renamed = await wait(await service.nativeCommand({channelId: 'remote-smoke', sourceId: id(), userId: 'local', name: 'rename', arguments: 'CodeOrbit studio smoke'}));
    assert.equal(renamed.state, 'succeeded', renamed.error);
    assert((await service.sessions('codex', work, undefined, 'studio')).sessions.some(s => s.id === first.nativeSessionId && s.title === 'CodeOrbit studio smoke'));
    console.log('PASS remote Codex model selection, native history, continuity, usage and native rename');
  }
  console.log(JSON.stringify({passed: true, ssh, checks: ['worker identity', 'remote shell', 'gateway restart', 'no replay', 'cancel', 'all backend model catalogs', ...(process.argv.includes('--allow-model') ? ['Codex two turns and native command'] : [])]}));
} finally {
  for (const run of store.all('runs').filter(r => r.holdsSlot || r.state === 'queued')) service.cancel({runId: run.id});
  await service.close(); store.close(); rmSync(root, {recursive: true, force: true});
  if (started) await remote(`${cli} stop`).catch(() => {});
  // Remove only the unique test directory, after its worker has released its lock.
  for (let attempt = 0; attempt < 50; attempt++) {
    const {stdout} = await remote(`if test -f ${shellQuote(state + '/service.lock')}; then echo running; else echo stopped; fi`);
    if (stdout.trim() === 'stopped') { await remote(`rm -rf ${shellQuote(remoteRoot)}`); break; }
    await sleep(200);
  }
}
