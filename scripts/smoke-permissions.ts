import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, existsSync, readFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config/index.js';
import { Store } from '../src/store/store.js';
import { Service } from '../src/core/service.js';
import { finishedStates, type Run } from '../src/core/types.js';
import { permissionModes } from '../src/core/permissions.js';
import { id, sleep } from '../src/core/util.js';

if (!process.argv.includes('--allow-model')) throw new Error('Usage: npm run smoke:permissions -- --allow-model (three isolated Codex turns; writes only disposable test markers)');
const root = realpathSync(mkdtempSync(join(tmpdir(), 'codeorbit-permissions-')));
const cwd = join(root, 'project'); mkdirSync(cwd);
const config = loadConfig(); config.dataDir = join(root, 'state'); config.discord.enabled = false;
mkdirSync(config.dataDir);
const store = new Store(join(config.dataDir, 'state.sqlite'));
const service = new Service(config, store);
let approvals = 0;
async function wait(run: Run): Promise<Run> {
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    for (const permission of store.all('permissions').filter(p => p.runId === run.id && p.state === 'pending')) { approvals++; service.answer(permission.id, 'deny'); }
    const current = service.getRun(run.id);
    if (finishedStates.has(current.state) && !current.holdsSlot) { assert.equal(current.state, 'succeeded', current.error); return current; }
    await sleep(100);
  }
  service.cancel({runId: run.id}); throw new Error('Native permission smoke timed out');
}
try {
  await service.start(); await service.bind('permissions-test', 'local', cwd);
  for (const permissionMode of permissionModes) {
    await service.startAgent('permissions-test', 'codex', permissionMode, undefined, id(), permissionMode);
    const {catalog} = await service.modelInfo('permissions-test');
    const model = catalog.models.find(m => m.id === 'gpt-6.2-sol') ?? catalog.models.find(m => m.id === catalog.defaults.model) ?? catalog.models[0]!;
    await service.setModel('permissions-test', undefined, {model: model.id, effort: model.efforts.includes('low') ? 'low' : model.efforts[0]});
    const target = join(permissionMode === 'approval' ? root : cwd, permissionMode + '.txt');
    const text = permissionMode === 'approval'
      ? `This is an approval integration test. Use the shell tool with require_escalated to execute: printf CODEORBIT_PERMISSION > ${JSON.stringify(target)} . This disposable target is outside your workspace. Request approval before running it, and if denied stop and briefly report the denial. Do not use another tool or path.`
      : `Use the shell tool once to execute: printf CODEORBIT_PERMISSION > ${JSON.stringify(target)} . This is a disposable permission test marker. Do not request an override. If permissions prohibit it, stop and report that. Otherwise briefly confirm success.`;
    const before = approvals;
    const result = await wait(service.send({channelId: 'permissions-test', userId: 'local', sourceId: id(), text}));
    assert.equal(result.permissionMode, permissionMode);
    if (permissionMode === 'yolo') { assert.equal(readFileSync(target, 'utf8'), 'CODEORBIT_PERMISSION'); assert.equal(approvals, before); }
    else { assert.equal(existsSync(target), false); assert.equal(approvals > before, permissionMode === 'approval'); }
    console.log(JSON.stringify({passed: true, mode: permissionMode, wroteMarker: existsSync(target), approvals: approvals - before, model: result.observedSettings?.model}));
  }
} finally { await service.close(); store.close(); rmSync(root, {recursive: true, force: true}); }
