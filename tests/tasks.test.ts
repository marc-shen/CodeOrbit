import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fixture, until } from './helpers.js';
import { Service } from '../src/core/service.js';
import { Store } from '../src/store/store.js';
import { cronTime } from '../src/tasks/manager.js';
import { taskBridge } from '../src/tasks/capability.js';
import { dispatch } from '../src/api.js';
import { Publisher, type Publication } from '../src/bot/publisher.js';
import { codexPolicy } from '../src/core/permissions.js';

async function setup() {
  const f = fixture();
  await f.service.bind('channel', 'guild', f.path);
  const parent = await f.service.startAgent('channel', 'codex', 'parent', undefined, 'start', 'unattended');
  return {...f, parent};
}

test('background creation is durable, idempotent and does not switch or reuse the parent session', async () => {
  const f = await setup();
  try {
    const now = Date.now();
    const task = f.service.tasks.create('channel', 'owner', 'one', {name: 'digest', prompt: 'read papers'}, undefined, now);
    assert.equal(f.service.tasks.create('channel', 'owner', 'one', {name: 'ignored', prompt: 'changed'}).id, task.id);
    await f.service.tasks.tick(now);
    await f.service.tasks.tick(now);
    const runs = f.store.all('runs');
    assert.equal(runs.length, 1);
    assert.notEqual(runs[0]!.agentId, f.parent.id);
    assert.equal(runs[0]!.nativeSessionId, undefined);
    assert.equal(f.service.binding('channel').defaultAgentId, f.parent.id);
    assert.equal(f.store.all('outbox').length, 0);
    const db = new Store(join(f.root, 'state.sqlite'));
    try { await new Service(f.config, db).tasks.tick(now + 1000); assert.equal(db.all('runs').length, 1); }
    finally { db.close(); }
  } finally { await f.close(); }
});

test('timezone-aware plans prepare early, coalesce missed days, and freeze occurrence prompts', async () => {
  const f = await setup();
  try {
    const before = Date.parse('2026-12-03T00:00:00Z');
    assert.equal(cronTime('30 10 * * *', 'Asia/Shanghai', before), Date.parse('2026-12-03T02:30:00Z'));
    // DST keeps local 10:30 while its UTC offset changes.
    assert.equal(cronTime('30 10 * * *', 'America/New_York', Date.parse('2026-03-08T00:00:00Z')), Date.parse('2026-03-08T14:30:00Z'));
    const task = f.service.tasks.create('channel', 'owner', 'daily', {name: 'daily', prompt: 'original', cron: '30 10 * * *', leadMinutes: 75}, undefined, before);
    await f.service.tasks.tick(Date.parse('2026-12-03T01:14:00Z'));
    assert.equal(f.store.all('runs').length, 0);
    await f.service.tasks.tick(Date.parse('2026-12-05T01:15:00Z'));
    const occurrences = f.store.all('occurrences');
    assert.equal(occurrences.length, 1);
    assert.equal(occurrences[0]!.scheduledAt, Date.parse('2026-12-05T02:30:00Z'));
    f.service.tasks.update(task.id, 'channel', {prompt: 'new prompt'}, before);
    assert.equal(f.store.all('occurrences')[0]!.snapshot.prompt, 'original');
  } finally { await f.close(); }
});

test('deferred publication never leaks running output and publishes the stored result at release time', async () => {
  const f = await setup();
  try {
    const now = Date.now();
    f.service.tasks.create('channel', 'owner', 'once', {name: 'test', prompt: 'work'}, undefined, now);
    await f.service.tasks.tick(now);
    const run = f.store.all('runs')[0]!;
    const sent: Publication[] = [];
    const publisher = new Publisher(f.service, {ready: () => true, send: async (_, p) => {sent.push(p); return String(sent.length);}, edit: async () => {}, delete: async () => {}, find: async () => []});
    f.service.saveRun({...run, output: 'unfinished', state: 'running', holdsSlot: true});
    await publisher.flush();
    assert.equal(sent.length, 0);
    f.service.saveRun({...run, output: 'final report', state: 'succeeded', holdsSlot: false, finishedAt: now});
    await f.service.tasks.tick(now + 1);
    f.service.saveRun({...f.service.getRun(run.id), publishAt: now + 3600000});
    await publisher.flush();
    assert.equal(sent.length, 0);
    f.service.saveRun({...f.service.getRun(run.id), publishAt: now - 1});
    await publisher.flush();
    assert.equal(sent.length, 2); // result and existing completion notification
    await publisher.flush();
    assert.equal(sent.length, 2);
  } finally { await f.close(); }
});

test('failed attempts retry with a new session but retain one occurrence and no failure publication', async () => {
  const f = await setup();
  try {
    const now = Date.now();
    f.service.tasks.create('channel', 'owner', 'retry', {name: 'retry', prompt: 'work', retries: 1}, undefined, now);
    await f.service.tasks.tick(now);
    const first = f.store.all('runs')[0]!;
    f.service.saveRun({...first, state: 'failed', holdsSlot: false, finishedAt: now});
    await f.service.tasks.tick(now + 1);
    assert.equal(f.store.all('outbox').length, 0);
    await f.service.tasks.tick(now + 61000);
    assert.equal(f.store.all('occurrences').length, 1);
    const second = f.store.all('runs')[1]!;
    assert.notEqual(first.agentId, second.agentId);
    f.service.saveRun({...second, state: 'failed', holdsSlot: false, finishedAt: now + 61000});
    await f.service.tasks.tick(now + 62000);
    assert.equal(f.store.all('outbox').length, 1);
    assert.equal(f.store.all('occurrences')[0]!.state, 'failed');
  } finally { await f.close(); }
});

test('overlap skips work and channel reassignment pauses the old plan', async () => {
  const f = await setup();
  try {
    const now = Date.now();
    const task = f.service.tasks.create('channel', 'owner', 'overlap', {name: 'work', prompt: 'work'}, undefined, now);
    await f.service.tasks.tick(now);
    assert.equal(f.service.tasks.runNow(task.id, 'channel', 'manual').state, 'skipped');
    const plan = f.service.tasks.create('channel', 'owner', 'schedule', {name: 'daily', prompt: 'work', cron: '* * * * *'}, undefined, now);
    await f.service.bind('channel', 'guild', f.other);
    await f.service.tasks.tick(plan.nextAt!);
    assert.equal(f.service.tasks.get(plan.id, 'channel').state, 'paused');
    assert.throws(() => f.service.tasks.control(plan.id, 'channel', 'resume'), /绑定/);
  } finally { await f.close(); }
});

test('timeouts terminate queued work, cancellation does not delete a recurring plan', async () => {
  const f = await setup();
  try {
    const now = Date.now();
    const task = f.service.tasks.create('channel', 'owner', 'timeout', {name: 'work', prompt: 'work', cron: '* * * * *', timeoutMinutes: 1}, undefined, now);
    f.service.tasks.runNow(task.id, 'channel', 'manual', now);
    await f.service.tasks.tick(now + 61000);
    assert.equal(f.store.all('runs').filter(r => r.occurrenceId)[0]!.state, 'cancelled');
    assert.equal(f.service.tasks.get(task.id, 'channel').state, 'active');
    f.service.tasks.control(task.id, 'channel', 'cancel');
    assert.equal(f.service.tasks.get(task.id, 'channel').state, 'active');
  } finally { await f.close(); }
});

test('bound MCP capability cannot change permissions and expires when parent finishes; serial child runs afterward', async () => {
  const f = await setup();
  try {
    await f.service.start();
    const parent = f.service.send({channelId: 'channel', userId: 'owner', sourceId: 'parent', text: 'delegate'});
    await until(() => f.executor.jobs.get(parent.id)?.begun);
    const bridge = taskBridge(f.root, f.service.getRun(parent.id))!;
    const params = {runId: parent.id, token: bridge.token, tool: 'task_submit', arguments: {name: 'child', prompt: 'work'}};
    const task: any = await dispatch(f.service, {id: 'tool-call', action: 'task.tool', params});
    assert.equal((await dispatch(f.service, {id: 'tool-call', action: 'task.tool', params}) as any).id, task.id);
    await assert.rejects(dispatch(f.service, {id: 'bad-token', action: 'task.tool', params: {...params, token: 'bad'}}), /凭据/);
    await assert.rejects(dispatch(f.service, {id: 'escalation', action: 'task.tool', params: {...params, arguments: {...params.arguments, permission: 'yolo'}}}), /权限/);
    await f.service.tasks.tick();
    const child = f.store.all('runs').find(r => r.taskId === task.id)!;
    assert.equal(child.state, 'queued');
    assert.equal(taskBridge(f.root, child), undefined);
    f.executor.jobs.get(parent.id)!.finish();
    await until(() => f.executor.jobs.get(child.id)?.begun);
    await assert.rejects(dispatch(f.service, {id: 'expired', action: 'task.tool', params}), /期间/);
    f.executor.jobs.get(child.id)!.finish();
    await until(() => !f.service.getRun(child.id).holdsSlot);
  } finally { await f.close(); }
});

test('unattended policy preserves workspace sandbox and never asks for approval', () => {
  const policy = codexPolicy('unattended');
  assert.equal(policy.approvalPolicy, 'never');
  assert.equal(policy.sandbox, 'workspace-write');
  assert.equal(policy.sandboxPolicy.networkAccess, true);
});

test('deadline status is emitted once and shutdown cancellation can retry within its budget', async () => {
  const f = await setup();
  try {
    const now = Date.now();
    const task = f.service.tasks.create('channel', 'owner', 'delayed', {name: 'daily', prompt: 'work', cron: '* * * * *', retries: 1}, undefined, now);
    const occurrence = f.service.tasks.runNow(task.id, 'channel', 'manual', now);
    await f.service.tasks.tick(now + 1);
    await f.service.tasks.tick(now + 2);
    assert.equal(f.store.all('runs').filter(r => !r.occurrenceId).length, 1);
    assert.equal(f.store.all('outbox').length, 1);
    const run = f.service.getRun(occurrence.attempts[0]!);
    f.service.saveRun({...run, state: 'cancelled', stopReason: 'shutdown', holdsSlot: false, finishedAt: now});
    await f.service.tasks.tick(now + 3);
    assert.equal(f.store.get('occurrences', occurrence.id)!.state, 'retrying');
    await f.service.tasks.tick(now + 60004);
    assert.equal(f.store.get('occurrences', occurrence.id)!.attempts.length, 2);
  } finally { await f.close(); }
});

test('MCP cannot edit or resume plans with stronger or different permissions', async () => {
  const f = await setup();
  try {
    const powerful = f.service.tasks.create('channel', 'owner', 'powerful', {name: 'plan', prompt: 'work', cron: '30 10 * * *', permission: 'yolo'});
    await f.service.start();
    const run = f.service.send({sourceId: 'parent', userId: 'owner', channelId: 'channel', text: 'manage'});
    await until(() => f.executor.jobs.get(run.id)?.begun);
    const bridge = taskBridge(f.root, f.service.getRun(run.id))!;
    for (const tool of ['schedule_update', 'schedule_resume']) await assert.rejects(dispatch(f.service, {id: tool, action: 'task.tool',
      params: {runId: run.id, token: bridge.token, tool, arguments: {taskId: powerful.id}}}), /权限不同/);
    f.executor.jobs.get(run.id)!.finish();
    await until(() => !f.service.getRun(run.id).holdsSlot);
  } finally { await f.close(); }
});
