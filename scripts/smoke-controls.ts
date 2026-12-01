import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config/index.js';
import { Store } from '../src/store/store.js';
import { Service } from '../src/core/service.js';
import { finishedStates, type Run } from '../src/core/types.js';
import { id, sleep } from '../src/core/util.js';

if (!process.argv.includes('--allow-model')) throw new Error('Usage: npm run smoke:controls -- --allow-model (uses Codex account for short turns and compaction)');
const root = realpathSync(mkdtempSync(join(tmpdir(), 'codeorbit-controls-')));
const config = loadConfig(); config.dataDir = root; config.discord.enabled = false;
const store = new Store(join(root, 'state.sqlite'));
const service = new Service(config, store);
async function wait(run: Run): Promise<Run> {
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    const current = service.getRun(run.id);
    if (finishedStates.has(current.state) && !current.holdsSlot) { assert.equal(current.state, 'succeeded', current.error); return current; }
    await sleep(100);
  }
  service.cancel({runId: run.id}); throw new Error('Native smoke task timed out');
}
try {
  await service.start(); await service.bind('controls-test', 'local', root);
  const agent = await service.startAgent('controls-test', 'codex', '原生验证');
  const {catalog} = await service.modelInfo('controls-test');
  const selected = catalog.models.find(m => m.id === catalog.defaults.model) ?? catalog.models[0]!;
  const effort = selected.efforts.includes('low') ? 'low' : selected.efforts[0];
  await service.setModel('controls-test', undefined, {model: selected.id, effort});
  const run = await wait(service.send({channelId: 'controls-test', userId: 'local', sourceId: id(), text: 'Do not use tools. Remember the exact marker CODEORBIT_CONTROLS. Reply only with the marker.'}));
  assert.match(run.output, /CODEORBIT_CONTROLS/); assert.equal(run.observedSettings?.model, selected.id);
  assert((run.usage?.turn?.inputTokens ?? 0) > 0); console.log('PASS native model selection, actual model reporting, turn tokens');
  const report = await service.usage('controls-test'); assert(report.session?.session?.inputTokens); assert(report.quota);
  console.log('PASS native session usage, context snapshot and account limits');
  await wait(await service.nativeCommand({channelId: 'controls-test', name: 'rename', arguments: 'CodeOrbit controls smoke', sourceId: id(), userId: 'local'}));
  const history = await service.sessions('codex', root); assert.equal(history.sessions.find(s => s.id === run.nativeSessionId)?.title, 'CodeOrbit controls smoke');
  console.log('PASS native rename');
  await wait(await service.nativeCommand({channelId: 'controls-test', name: 'compact', sourceId: id(), userId: 'local'}));
  console.log('PASS native compaction completion');
  const nextModel = catalog.models.find(m => m.id !== selected.id && m.efforts.includes('low')) ?? selected;
  await service.setModel('controls-test', undefined, {model: nextModel.id, effort: nextModel.efforts.includes('low') ? 'low' : nextModel.efforts[0]});
  const next = await wait(service.send({channelId: 'controls-test', userId: 'local', sourceId: id(), text: 'Do not use tools. Reply only with the exact marker from our first message.'}));
  assert.equal(next.nativeSessionId, run.nativeSessionId); assert.equal(next.observedSettings?.model, nextModel.id); assert.match(next.output, /CODEORBIT_CONTROLS/);
  assert.equal(service.binding('controls-test').defaultAgentId, agent.id);
  console.log(JSON.stringify({passed: true, models: [selected.id, nextModel.id], checks: ['per-instance model/effort', 'usage', 'account limits', 'native rename', 'native compact', 'same-session continuation after model switch']}));
} finally { await service.close(); store.close(); rmSync(root, {recursive: true, force: true}); }
