import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, until } from './helpers.js';
import { Service } from '../src/core/service.js';
import { nodeDispatch } from '../src/hosts/node-api.js';
import { machineId } from '../src/hosts/registry.js';
import { RemoteError, shellQuote } from '../src/hosts/ssh.js';
import { SubmissionRejectedError } from '../src/hosts/protocol.js';
import { id } from '../src/core/util.js';

async function connect(gateway: Service, worker: Service, hostId = 'studio') {
  worker.config.role = 'worker';
  const hello = await nodeDispatch(worker, 'node.hello', {}) as any;
  await nodeDispatch(worker, 'node.claim', {workerId: hello.workerId, owner: gateway.hosts.owner});
  if (!gateway.store.get('hosts', hostId)) gateway.store.put('hosts', {id: hostId, ssh: hostId, directory: '/installation', node: 'node', dataDir: '/state', ...hello});
  gateway.hosts.call = async <T>(_host: string, action: string, params: Record<string, unknown> = {}): Promise<T> => {
    try { return await nodeDispatch(worker, action, {...params, workerId: hello.workerId, owner: gateway.hosts.owner}) as T; }
    catch (error) { if (error instanceof SubmissionRejectedError) throw new RemoteError(error.message, true); throw error; }
  };
}

test('worker ownership and identity are pinned; remote paths, metadata and old bindings stay isolated', async t => {
  const g = fixture(true), w = fixture(); t.after(async () => { await g.close(); await w.close(); });
  await assert.rejects(nodeDispatch(g.service, 'node.hello', {}), /不是执行节点/);
  await connect(g.service, w.service);
  await assert.rejects(nodeDispatch(w.service, 'node.claim', {workerId: machineId(w.store), owner: id()}), /另一个网关/);
  await assert.rejects(nodeDispatch(w.service, 'node.path', {workerId: id(), owner: g.service.hosts.owner, path: w.path}), /身份已变化/);
  const local = await g.service.ensureProject(w.path);
  const remote = await g.service.ensureProject(w.path, 'studio');
  assert.notEqual(local.id, remote.id); assert.equal(local.path, remote.path);
  await g.service.bind('c', 'guild', w.path, 'studio');
  const agent = await g.service.startAgent('c', 'codex', 'remote');
  assert(w.adapter.sessions.has(agent.nativeSessionId!)); assert.equal(g.adapter.sessions.size, 0);
  assert.equal((await g.service.modelInfo('c')).catalog.models.length, 2);
  assert.equal((await g.service.sessions('codex', w.path, undefined, 'studio')).sessions.length, 1);
  const menu = await g.service.modelSelection('c');
  const queued = g.service.send({sourceId: 'input', userId: 'u', channelId: 'c', text: 'hello'});
  await g.service.bind('c', 'guild', w.path, 'local');
  assert.equal(queued.hostId, 'studio'); assert.equal(queued.projectId, remote.id);
  await assert.rejects(g.service.chooseModel('c', menu.id, 0), /绑定/);
  assert.equal(shellQuote("/a b/'$(`x`)"), "'/a b/'\\''$(`x`)'", 'SSH paths are shell-quoted as literal data');
});

test('remote acceptance survives a lost acknowledgement without duplicate execution or output', async t => {
  const g = fixture(true), w = fixture(); t.after(async () => { await g.close(); await w.close(); });
  await connect(g.service, w.service); await w.service.start();
  const original = g.service.hosts.call.bind(g.service.hosts); let dropped = false;
  g.service.hosts.call = async <T>(host: string, action: string, params: Record<string, unknown> = {}) => {
    const result = await original<T>(host, action, params);
    if (action === 'node.sync' && !dropped) { dropped = true; throw new Error('lost response after durable accept'); }
    return result;
  };
  const run = await g.service.shell({path: w.path, hostId: 'studio', sourceId: 'one', userId: 'u', command: 'fixture'});
  await g.service.start(); await until(() => w.executor.jobs.get(run.id)?.begun);
  w.executor.jobs.get(run.id)!.emit({type: 'text', text: 'only once'}); w.executor.jobs.get(run.id)!.finish();
  await until(() => !g.service.getRun(run.id).holdsSlot, 8000);
  assert.equal(g.service.getRun(run.id).output, 'only once'); assert.equal(g.service.getRun(run.id).state, 'succeeded');
  assert.equal(w.store.all('runs').length, 1); assert.equal(w.executor.jobs.size, 1);
});

test('gateway restart reattaches remote work and does not stop it; queued work remains FIFO', async t => {
  const g = fixture(true), w = fixture(); let resumed: Service | undefined;
  t.after(async () => { await resumed?.close(); await g.close(); await w.close(); });
  await connect(g.service, w.service); await w.service.start(); await g.service.start();
  const first = await g.service.shell({path: w.path, hostId: 'studio', sourceId: 'first', userId: 'u', command: 'first'});
  const second = await g.service.shell({path: w.path, hostId: 'studio', sourceId: 'second', userId: 'u', command: 'second'});
  await until(() => w.executor.jobs.get(first.id)?.begun);
  await g.service.close(); assert.equal(w.executor.jobs.get(first.id)!.cancelled, false); assert.equal(w.executor.jobs.has(second.id), false);
  w.executor.jobs.get(first.id)!.emit({type: 'text', text: 'completed while disconnected'}); w.executor.jobs.get(first.id)!.finish();
  await until(() => !w.service.getRun(first.id).holdsSlot);
  resumed = new Service(g.config, g.store); await connect(resumed, w.service); await resumed.start();
  await until(() => w.executor.jobs.get(second.id)?.begun);
  assert.equal(resumed.getRun(first.id).output, 'completed while disconnected'); assert.equal(resumed.getRun(first.id).state, 'succeeded');
  w.executor.jobs.get(second.id)!.finish(); await until(() => !resumed!.getRun(second.id).holdsSlot);
  assert.equal(w.executor.jobs.size, 2);
});

test('remote permissions, usage and cancellation synchronize durably across a connection loss', async t => {
  const g = fixture(true), w = fixture(); t.after(async () => { await g.close(); await w.close(); });
  await connect(g.service, w.service); await w.service.start(); await g.service.start();
  await g.service.bind('c', 'guild', w.path, 'studio'); await g.service.startAgent('c', 'codex', 'a');
  await g.service.setModel('c', undefined, {model: 'model-a', effort: 'high'});
  const run = g.service.send({channelId: 'c', sourceId: 'prompt', userId: 'u', text: 'hello'});
  await until(() => w.executor.jobs.get(run.id)?.begun);
  assert.equal(w.service.getRun(run.id).settings?.effort, 'high');
  const job = w.executor.jobs.get(run.id)!;
  job.emit({type: 'permission', id: 'permission', description: 'write?', choices: [{id: 'allow', label: 'Yes'}, {id: 'deny', label: 'No'}]});
  await until(() => g.store.all('permissions').length === 1);
  g.service.answer(g.store.all('permissions')[0]!.id, 'allow');
  await until(() => job.answers.includes('permission:allow'));
  job.emit({type: 'usage', usage: {turn: {inputTokens: 123}, observedAt: Date.now()}});
  await until(() => g.service.getRun(run.id).usage?.turn?.inputTokens === 123);
  const original = g.service.hosts.call.bind(g.service.hosts); let disconnected = true;
  g.service.hosts.call = async <T>(host: string, action: string, params?: Record<string, unknown>) => { if (disconnected) throw new Error('offline'); return original<T>(host, action, params); };
  await until(() => g.service.getRun(run.id).activity?.includes('offline'));
  disconnected = false;
  await until(() => !g.service.getRun(run.id).activity?.includes('offline'));
  disconnected = true;
  g.service.cancel({runId: run.id}); assert.equal(g.service.getRun(run.id).holdsSlot, true);
  disconnected = false; await until(() => g.service.getRun(run.id).state === 'cancelled' && !g.service.getRun(run.id).holdsSlot);
  assert.equal(job.cancelled, true); assert.equal((await g.service.usage('c')).recordedTotals?.inputTokens, 123);
});

test('cancellation before remote acceptance never starts a command, and invalid worker identity never frees uncertain work', async t => {
  const g = fixture(true), w = fixture(); t.after(async () => { await g.close(); await w.close(); });
  await connect(g.service, w.service); await w.service.start(); await g.service.start();
  const original = g.service.hosts.call.bind(g.service.hosts); let blocked = true;
  g.service.hosts.call = async <T>(host: string, action: string, params?: Record<string, unknown>) => {
    if (action === 'node.sync' && blocked) throw new RemoteError('worker identity changed');
    return original<T>(host, action, params);
  };
  const run = await g.service.shell({path: w.path, hostId: 'studio', sourceId: 'cancel-before-accept', userId: 'u', command: 'must not run'});
  await until(() => g.service.getRun(run.id).activity?.includes('identity changed'));
  assert.equal(g.service.getRun(run.id).holdsSlot, true); assert.equal(w.store.all('runs').length, 0);
  g.service.cancel({runId: run.id}); blocked = false;
  await until(() => !g.service.getRun(run.id).holdsSlot);
  assert.equal(g.service.getRun(run.id).state, 'cancelled'); assert.equal(w.executor.jobs.size, 0);
});

test('remote instance permissions survive dispatch and reject incompatible workers or mismatched snapshots', async t => {
  const g = fixture(true), w = fixture(); t.after(async () => { await g.close(); await w.close(); });
  await connect(g.service, w.service); await g.service.bind('c', 'guild', w.path, 'studio');
  const agent = await g.service.startAgent('c', 'codex', 'readonly', undefined, id(), 'read-only');
  const run = g.service.send({channelId: 'c', userId: 'u', sourceId: id(), text: 'inspect'});
  await w.service.start(); await g.service.start(); await until(() => w.executor.jobs.get(run.id)?.begun);
  assert.equal(w.service.getRun(run.id).permissionMode, 'read-only'); assert.equal(w.store.get('agents', agent.id)?.permissionMode, 'read-only');
  w.executor.jobs.get(run.id)!.finish(); await until(() => !g.service.getRun(run.id).holdsSlot);
  const invalidId = id();
  await assert.rejects(g.service.hosts.call('studio', 'node.sync', {runId: invalidId, run: {...run, id: invalidId, permissionMode: 'yolo'}, agent, concurrency: 'serial', limit: 1}), /权限与实例不一致/);
  assert.equal(w.store.get('runs', invalidId), undefined);
  const call = g.service.hosts.call.bind(g.service.hosts);
  g.service.hosts.call = async <T>(host: string, action: string, params: Record<string, unknown> = {}) => {
    const result = await call<any>(host, action, params);
    if (action === 'node.hello') delete result.permissionModes;
    return result as T;
  };
  await assert.rejects(g.service.startAgent('c', 'codex', 'unsupported', undefined, id(), 'yolo'), /升级并重启/);
  const rejected = g.service.send({channelId: 'c', userId: 'u', sourceId: id(), text: 'later worker downgrade'});
  await until(() => !g.service.getRun(rejected.id).holdsSlot && g.service.getRun(rejected.id).state === 'failed');
  assert.equal(w.store.get('runs', rejected.id), undefined);
});

test('remote file jobs transfer verified snapshots in bounded chunks and enforce owner and file identity', async t => {
  const g = fixture(true), w = fixture(true); t.after(async () => { await g.close(); await w.close(); });
  const {writeFileSync, rmSync} = await import('node:fs'); const {join} = await import('node:path');
  await connect(g.service, w.service); await g.service.bind('c', 'guild', w.path, 'studio');
  const data = Buffer.alloc(700000, 123), source = join(w.path, '远端 文件.bin'); writeFileSync(source, data);
  const run = g.service.sendFile({channelId: 'c', userId: 'u', sourceId: id(), path: '远端 文件.bin'});
  await w.service.start(); await g.service.start(); await until(() => g.service.getRun(run.id).state === 'succeeded' && !g.service.getRun(run.id).holdsSlot);
  rmSync(source); const file = g.service.getRun(run.id).files![0]!;
  assert.deepEqual(await g.service.fileData(run.id, file.id), data);
  await assert.rejects(g.service.hosts.call('studio', 'node.file', {runId: run.id, fileId: id(), offset: 0}), /找不到任务附件/);
  await assert.rejects(nodeDispatch(w.service, 'node.file', {owner: id(), workerId: machineId(w.store), runId: run.id, fileId: file.id, offset: 0}), /网关身份不匹配/);
  const original = g.service.hosts.call.bind(g.service.hosts);
  g.service.hosts.call = async <T>(host: string, action: string, params: Record<string, unknown> = {}) => { const result = await original<any>(host, action, params); if (action === 'node.hello') delete result.fileTransfer; return result as T; };
  const rejected = g.service.sendFile({channelId: 'c', userId: 'u', sourceId: id(), path: 'ignored'});
  await until(() => g.service.getRun(rejected.id).state === 'failed' && !g.service.getRun(rejected.id).holdsSlot);
  assert.equal(w.store.get('runs', rejected.id), undefined); assert.match(g.service.getRun(rejected.id).error!, /文件回传/);
});
