import { snapshotFile } from '../src/core/files.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fixture } from './helpers.js';
import { appendLog } from '../src/execution/log.js';

test('crash recovery replays journal entries that never reached the main process', async t => {
  const f = fixture(); t.after(() => f.close()); await f.service.bind('c', 'g', f.path); const agent = await f.service.startAgent('c', 'codex', 'a');
  const run = f.service.send({sourceId: 'one', channelId: 'c', userId: 'owner', text: 'hello'});
  const directory = join(f.root, 'runs', run.id); mkdirSync(directory, {recursive: true});
  f.store.put('runtimes', {id: 'rt', runId: run.id, pid: 99999999, identity: 'gone', directory, state: 'active'});
  f.service.saveRun({...run, runtimeId: 'rt', state: 'running', holdsSlot: true, output: 'stale'});
  writeFileSync(join(f.path, 'recovered.txt'), 'RECOVERED_FILE'); const file = await snapshotFile(directory, f.path, 'recovered.txt', true);
  const usage = {turn: {inputTokens: 100, outputTokens: 20}, observedAt: 123};
  const events = [{type: 'session', id: agent.nativeSessionId}, {type: 'started', id: 'native-turn'}, {type: 'text', text: 'stream'}, {type: 'text', text: 'complete output', replace: true}, {type: 'settings', settings: {model: 'native-model'}}, {type: 'usage', usage}, {type: 'usage', usage}, {type: 'files', files: [file], errors: []}, {type: 'done', status: 'succeeded'}];
  writeFileSync(join(directory, 'events.jsonl'), events.map(e => JSON.stringify(e)).join('\n') + '\n{"partial":');
  await f.service.recover(run.id); const recovered = f.service.getRun(run.id);
  assert.equal((await f.service.fileData(run.id, file.id)).toString(), 'RECOVERED_FILE');
  assert.equal(recovered.output, 'complete output'); assert.equal(recovered.nativeRunId, 'native-turn'); assert.equal(recovered.state, 'succeeded'); assert.equal(recovered.holdsSlot, false);
  assert.equal(recovered.usage?.turn?.inputTokens, 100); assert.equal(f.store.get('agents', agent.id)!.observedSettings?.model, 'native-model');
});

test('task logs rotate on record boundaries and expired completed logs are pruned', async t => {
  const f = fixture(); t.after(() => f.close()); const log = join(f.root, 'log');
  appendLog(log, 'first\n', 10); appendLog(log, 'second\n', 10); appendLog(log, 'third\n', 10);
  assert.equal(readFileSync(log + '.1', 'utf8'), 'second\n'); assert.equal(readFileSync(log, 'utf8'), 'third\n');
  const run = await f.service.shell({sourceId: 'old', userId: 'owner', path: f.path, command: 'done'});
  f.service.saveRun({...run, state: 'succeeded', finishedAt: Date.now() - 20 * 86400000});
  const directory = join(f.root, 'runs', run.id); mkdirSync(directory, {recursive: true}); writeFileSync(join(directory, 'stdout.log'), 'old');
  await f.service.start(); assert.equal(existsSync(directory), false); assert.equal(f.service.getRun(run.id).state, 'succeeded');
});
