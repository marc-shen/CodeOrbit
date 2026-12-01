import test from 'node:test';
import assert from 'node:assert/strict';
import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, until } from './helpers.js';
import { deferred } from '../src/core/util.js';
import { SessionBusyError } from '../src/core/errors.js';

test('routing uses prefix, reply, default; each run snapshots its binding and native session', async t => {
  const f = fixture(); t.after(() => f.close());
  const binding = await f.service.bind('c', 'g', f.path);
  const a = await f.service.startAgent('c', 'codex', '实现');
  const b = await f.service.startAgent('c', 'codex', '测试');
  const send = (sourceId: string, text: string, replyMessageId?: string) => f.service.send({sourceId, text, replyMessageId, userId: 'owner', channelId: 'c'});
  assert.equal(send('1', '普通文本').agentId, b.id);
  const first = send('2', 'codex-实现> 修改'); assert.equal(first.agentId, a.id); assert.equal(first.input, '修改');
  assert.equal(f.service.binding('c').defaultAgentId, b.id);
  f.store.put('messages', {id: 'old', runId: first.id, agentId: a.id, channelId: 'c', bindingId: binding.id, text: '旧的回答'});
  const reply = send('3', '接着做', 'old'); assert.equal(reply.agentId, a.id); assert.match(reply.input, /旧的回答/);
  assert.equal(send('4', 'codex-测试> 优先点名', 'old').agentId, b.id);
  f.service.switch('c', a.id); assert.equal(send('5', '默认').agentId, a.id);
  await f.service.bind('c', 'g', f.other);
  assert.equal(f.service.getRun(first.id).cwd, f.path);
  assert.equal(f.service.getRun(first.id).bindingId, binding.id);
  assert.equal(f.service.getRun(first.id).nativeSessionId, a.nativeSessionId);
  assert.equal(send('2', '重复消息').id, first.id);
  assert.throws(() => send('6', '回复旧项目', 'old'), /其他项目/);
  assert.throws(() => send('7', 'codex-未知> x'), /找不到/);
});

test('canonical directories share scheduling identity and stale selectors cannot cross rebinds', async t => {
  const f = fixture(); t.after(() => f.close());
  const alias = join(f.root, 'alias'); symlinkSync(f.path, alias);
  const first = await f.service.bind('a', 'g', f.path); const second = await f.service.bind('b', 'g', alias);
  assert.equal(first.projectId, second.projectId);
  await f.service.startAgent('a', 'codex', '实现');
  const selector = await f.service.selection('a', 'switch');
  await f.service.bind('a', 'g', f.other);
  await assert.rejects(f.service.choose('a', selector.id, 0, 'choose'), /绑定已经变化/);
});

test('native session ownership is reserved before async restore and management deduplicates', async t => {
  const f = fixture(); t.after(() => f.close());
  await f.service.bind('a', 'g', f.path); await f.service.bind('b', 'g', f.path);
  const session = await f.adapter.create(f.path);
  const outcomes = await Promise.allSettled([f.service.startAgent('a', 'codex', 'a', session, 'one'), f.service.startAgent('b', 'codex', 'b', session, 'two')]);
  assert.equal(outcomes.filter(o => o.status === 'fulfilled').length, 1);
  assert.equal((await f.service.startAgent('a', 'codex', 'a', session, 'one')).nativeSessionId, session);
  const gate = deferred<void>(); f.adapter.createGate = gate.promise;
  const pending = f.service.startAgent('a', 'claude', '等待', undefined, 'pending');
  await assert.rejects(f.service.startAgent('a', 'claude', '等待', undefined, 'pending'), /尚未完成/);
  gate.resolve(); await pending;
});

test('serial projects serialize agents and shell; different directories execute concurrently', async t => {
  const f = fixture(); t.after(() => f.close()); await f.service.bind('c', 'g', f.path);
  await f.service.startAgent('c', 'codex', 'a');
  const a = f.service.send({sourceId: 'a', userId: 'u', channelId: 'c', text: 'a'});
  const b = await f.service.shell({sourceId: 'b', userId: 'u', channelId: 'c', command: 'b'});
  const c = await f.service.shell({sourceId: 'c', userId: 'u', path: f.other, command: 'c'});
  await f.service.start(); await until(() => f.executor.jobs.size === 2);
  assert(f.executor.jobs.has(a.id)); assert(f.executor.jobs.has(c.id)); assert(!f.executor.jobs.has(b.id));
  f.executor.jobs.get(a.id)!.finish(); await until(() => f.executor.jobs.has(b.id));
  assert.equal(f.service.getRun(a.id).holdsSlot, false);
});

test('parallel project allows two instances but preserves FIFO within each native session', async t => {
  const f = fixture(); t.after(() => f.close()); await f.service.bind('c', 'g', f.path);
  await f.service.startAgent('c', 'codex', 'a'); await f.service.startAgent('c', 'codex', 'b');
  f.service.concurrency('c', 'parallel');
  const send = (id: string, name: string) => f.service.send({sourceId: id, userId: 'u', channelId: 'c', text: name + '> work'});
  const a1 = send('1', 'codex-a'), a2 = send('2', 'codex-a'), b = send('3', 'codex-b');
  await f.service.start(); await until(() => f.executor.jobs.size === 2);
  assert(f.executor.jobs.has(a1.id)); assert(f.executor.jobs.has(b.id)); assert(!f.executor.jobs.has(a2.id));
  f.service.cancel({runId: a1.id}); await until(() => f.executor.jobs.has(a2.id));
  assert.equal(f.executor.jobs.get(b.id)!.cancelled, false); assert.equal(f.executor.jobs.get(a2.id)!.cancelled, false);
  f.executor.jobs.get(a1.id)!.emit({type: 'done', status: 'failed'});
  assert.equal(f.service.getRun(a2.id).state, 'running');
});

test('cancellation and shutdown during worker preparation cannot launch uncancelled work', async t => {
  const f = fixture(); t.after(() => f.close());
  const gate = deferred<void>(); f.executor.gate = gate.promise;
  const run = await f.service.shell({sourceId: 'a', userId: 'u', path: f.path, command: 'work'});
  await f.service.start(); await until(() => f.service.getRun(run.id).state === 'starting');
  f.service.cancel({runId: run.id}); const closing = f.service.close(); gate.resolve(); await closing;
  assert.equal(f.executor.jobs.get(run.id)!.cancelled, true);
  assert.equal(f.service.getRun(run.id).state, 'cancelled'); assert.equal(f.service.getRun(run.id).holdsSlot, false);
});

test('permissions remain pending independently and stale answers cannot control the next run', async t => {
  const f = fixture(); t.after(() => f.close()); await f.service.bind('c', 'g', f.path); await f.service.startAgent('c', 'codex', 'a');
  const run = f.service.send({sourceId: 'a', userId: 'u', channelId: 'c', text: 'work'});
  await f.service.start(); await until(() => f.executor.jobs.has(run.id)); const job = f.executor.jobs.get(run.id)!;
  for (const id of ['p1', 'p2']) job.emit({type: 'permission', id, description: id, choices: [{id: 'allow', label: 'Allow'}, {id: 'deny', label: 'Deny'}]});
  const [p1, p2] = f.store.all('permissions'); f.service.answer(p1!.id, 'allow', 'c');
  assert.equal(f.service.getRun(run.id).state, 'waiting_permission');
  await f.service.bind('c', 'g', f.other); f.service.answer(p2!.id, 'deny', 'c');
  assert.equal(f.service.getRun(run.id).state, 'running');
  f.service.cancel({runId: run.id}); await until(() => !f.service.getRun(run.id).holdsSlot);
  assert.throws(() => f.service.answer(p1!.id, 'allow'), /已经/);
});

test('crashed agent pauses its queue until explicit native history restoration', async t => {
  const f = fixture(); t.after(() => f.close()); await f.service.bind('c', 'g', f.path); const agent = await f.service.startAgent('c', 'codex', 'a');
  const a = f.service.send({sourceId: 'a', userId: 'u', channelId: 'c', text: 'a'});
  const b = f.service.send({sourceId: 'b', userId: 'u', channelId: 'c', text: 'b'});
  await f.service.start(); await until(() => f.executor.jobs.has(a.id)); f.executor.jobs.get(a.id)!.crash();
  await until(() => f.service.getRun(a.id).state === 'interrupted');
  assert.equal(f.store.get('agents', agent.id)!.state, 'reconciling'); assert(!f.executor.jobs.has(b.id));
  await f.service.startAgent('c', 'codex', undefined, agent.nativeSessionId); await until(() => f.executor.jobs.has(b.id));
});

test('runtime recovery preserves queued inputs and never kills mismatched process identities', async t => {
  const f = fixture(); t.after(() => f.close());
  const run = await f.service.shell({sourceId: 'a', userId: 'u', path: f.path, command: 'work'});
  f.store.put('runtimes', {id: 'runtime', runId: run.id, pid: process.pid, identity: 'not this process', directory: f.root, state: 'active'});
  f.service.saveRun({...run, holdsSlot: true, state: 'running', runtimeId: 'runtime'});
  await f.service.recover(run.id);
  assert.equal(f.service.getRun(run.id).state, 'interrupted'); assert.equal(f.service.getRun(run.id).holdsSlot, true);
});

test('busy history restore reserves one instance, retries the same ID and preserves the previous default', async t => {
  const f = fixture(); t.after(() => f.close()); await f.service.bind('c', 'g', f.path);
  const original = await f.service.startAgent('c', 'codex', 'original');
  const sessionId = await f.adapter.create(f.path); const nativeResume = f.adapter.resume.bind(f.adapter); let busy = true;
  f.adapter.resume = async (cwd, sid) => { if (busy) throw new SessionBusyError('codex', sid); await nativeResume(cwd, sid); };
  await assert.rejects(f.service.startAgent('c', 'codex', undefined, sessionId), SessionBusyError);
  const blocked = f.service.agents('c').find(a => a.nativeSessionId === sessionId)!;
  assert.equal(blocked.state, 'blocked'); assert.equal(f.service.binding('c').defaultAgentId, original.id);
  await assert.rejects(f.service.startAgent('c', 'codex', undefined, sessionId), SessionBusyError);
  assert.equal(f.service.agents('c').length, 2);
  busy = false; const restored = await f.service.startAgent('c', 'codex', undefined, sessionId);
  assert.equal(restored.id, blocked.id); assert.equal(restored.nativeSessionId, sessionId); assert.equal(restored.state, 'ready');
  assert.equal(restored.errorCode, undefined); assert.equal(f.service.binding('c').defaultAgentId, restored.id);
});

test('legacy writer failures become retryable and unsubmitted messages explain the blocker', async t => {
  const f = fixture(); t.after(() => f.close()); await f.service.bind('c', 'g', f.path); const agent = await f.service.startAgent('c', 'codex', 'a');
  f.store.put('agents', {...agent, state: 'failed', error: `thread ${agent.nativeSessionId} already has an active writer`});
  f.store.put('bindings', {...f.service.binding('c'), defaultAgentId: undefined}); await f.service.start();
  assert.equal(f.service.agents('c')[0]!.state, 'blocked');
  assert.throws(() => f.service.send({sourceId: 'not-submitted', userId: 'u', channelId: 'c', text: 'work'}), /这条消息尚未提交/);
  assert.equal(f.store.all('runs').length, 0);
});
