import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, until } from './helpers.js';
import { dispatch } from '../src/api.js';

test('model changes are per instance, validate effort and snapshot only newly submitted work', async t => {
  const f = fixture(); t.after(() => f.close()); await f.service.bind('c', 'g', f.path);
  const a = await f.service.startAgent('c', 'codex', 'a'), b = await f.service.startAgent('c', 'codex', 'b');
  const send = (sourceId: string) => f.service.send({sourceId, channelId: 'c', agentName: a.name, userId: 'u', text: 'hello'});
  await f.service.setModel('c', a.name, {model: 'model-a', effort: 'high'}); const old = send('old');
  await f.service.start(); await until(() => f.executor.jobs.get(old.id)?.begun);
  const queued = send('queued'); await f.service.setModel('c', a.name, {model: 'model-b', effort: 'medium'}); const next = send('new');
  assert.deepEqual(f.service.getRun(old.id).settings, {model: 'model-a', effort: 'high'}); assert.deepEqual(queued.settings, old.settings); assert.equal(next.settings?.model, 'model-b');
  assert.equal(f.service.binding('c').defaultAgentId, b.id);
  await assert.rejects(f.service.setModel('c', a.name, {effort: 'ultra'}), /支持的/);
  await assert.rejects(f.service.setModel('c', a.name, {model: 'missing'}), /可用列表/);
  assert.equal(f.service.targetAgent('c', a.name).settings?.model, 'model-b');
  const menu = await f.service.modelSelection('c', a.name); await f.service.bind('c', 'g', f.other);
  await assert.rejects(f.service.chooseModel('c', menu.id, 0), /绑定/);
});

test('native commands share FIFO, cancellation and request deduplication without changing the default', async t => {
  const f = fixture(); t.after(() => f.close()); await f.service.bind('c', 'g', f.path);
  const a = await f.service.startAgent('c', 'codex', 'a'); const b = await f.service.startAgent('c', 'codex', 'b');
  const first = f.service.send({channelId: 'c', agentName: a.name, sourceId: 'first', userId: 'u', text: 'hello'});
  const request = {channelId: 'c', agentName: a.name, name: '/compact', sourceId: 'compact', userId: 'u'};
  const command = await f.service.nativeCommand(request);
  assert.equal((await f.service.nativeCommand(request)).id, command.id); assert.equal(command.nativeCommand?.name, 'compact');
  await assert.rejects(f.service.nativeCommand({...request, sourceId: 'invalid', name: 'logout'}), /不受支持/);
  await assert.rejects(f.service.nativeCommand({...request, sourceId: 'args', arguments: 'unsupported'}), /不接受参数/);
  await f.service.start(); await until(() => f.executor.jobs.get(first.id)?.begun); assert.equal(f.executor.jobs.has(command.id), false);
  f.executor.jobs.get(first.id)!.finish(); await until(() => f.executor.jobs.get(command.id)?.begun);
  f.service.cancel({runId: command.id}); await until(() => f.service.getRun(command.id).state === 'cancelled');
  assert.equal(f.service.binding('c').defaultAgentId, b.id);
});

test('usage snapshots replace duplicate events and separate native totals, measured work and missing history', async t => {
  const f = fixture(); t.after(() => f.close()); await f.service.bind('c', 'g', f.path); const agent = await f.service.startAgent('c', 'codex', 'a');
  const run = f.service.send({channelId: 'c', sourceId: 'one', userId: 'u', text: 'hello'});
  await f.service.start(); await until(() => f.executor.jobs.get(run.id)?.begun);
  const usage = {turn: {inputTokens: 100, outputTokens: 10}, session: {inputTokens: 1100, outputTokens: 110}, contextTokens: 300, contextWindow: 1000, observedAt: 123};
  const job = f.executor.jobs.get(run.id)!; job.emit({type: 'usage', usage}); job.emit({type: 'usage', usage});
  job.emit({type: 'settings', settings: {model: 'resolved-model', effort: 'high'}}); job.finish(); await until(() => !f.service.getRun(run.id).holdsSlot);
  const report = await f.service.usage('c'); assert.equal(report.recordedTotals?.inputTokens, 100); assert.equal(report.session?.session?.inputTokens, 1100); assert.equal(report.recordedRuns, 1); assert.equal(report.latest?.settings?.model, 'resolved-model'); assert.match(report.quota!.note!, /unavailable/);
  assert.equal(f.store.get('agents', agent.id)!.usage?.contextTokens, 300);
  f.service.send({channelId: 'c', sourceId: 'unknown', userId: 'u', text: 'next'});
  assert.equal((await f.service.usage('c')).recordedRuns, 1);
  await f.service.bind('c', 'g', f.other);
  const historical = await f.service.usage('c', undefined, run.id);
  assert.equal(historical.latest?.usage?.turn?.inputTokens, 100);
  assert.equal(historical.agent.id, agent.id);
  await assert.rejects(f.service.usage('another-channel', undefined, run.id), /找不到该任务/);
});

test('read commands stay fresh when a mutation request ID is reused and model defaults can be restored', async t => {
  const f = fixture(); t.after(() => f.close()); await f.service.bind('c', 'g', f.path); await f.service.startAgent('c', 'codex', 'a');
  await dispatch(f.service, {id: 'same', action: 'model.set', params: {channel: 'c', model: 'model-b', effort: 'medium'}});
  const info = await dispatch(f.service, {id: 'same', action: 'model', params: {channel: 'c'}}) as any;
  assert.equal(info.agent.settings.model, 'model-b'); assert(info.catalog.models.length);
  await f.service.setModel('c', undefined, {}, true); assert.deepEqual(f.service.targetAgent('c').settings, {model: 'model-a', effort: 'low'});
});
