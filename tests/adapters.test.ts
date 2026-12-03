import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { CodexAdapter } from '../src/adapters/codex.js';
import { OpenCodeAdapter } from '../src/adapters/opencode.js';
import { RpcClient } from '../src/adapters/rpc.js';
import type { AgentEvent, RunContext } from '../src/core/types.js';
import { fixture, fakeCodex, until } from './helpers.js';
import { id } from '../src/core/util.js';
import { SessionBusyError } from '../src/core/errors.js';

test('Codex preserves native history, handles completion-before-response and no duplicate final text', async t => {
  const f = fixture(); t.after(() => f.close()); const adapter = new CodexAdapter({command: process.execPath, args: [fakeCodex, join(f.root, 'sessions.json')], config: {}}); t.after(() => adapter.close());
  assert.equal(await adapter.create(f.path), undefined);
  const events: AgentEvent[] = [];
  await adapter.run({cwd: f.path, requestId: id(), input: 'hello', signal: new AbortController().signal, emit: e => events.push(e), permission: async () => 'deny'});
  const sessionId = (events.find(e => e.type === 'session') as {id: string}).id;
  await adapter.close();
  await adapter.resume(f.path, sessionId);
  assert.equal((await adapter.list(f.path)).sessions[0]!.id, sessionId);
  await assert.rejects(adapter.resume(f.other, sessionId), /会话目录/);
  assert.equal(events.filter(e => e.type === 'text').map(e => e.text).join(''), 'fixture reply'); assert.equal(events.at(-1)!.type, 'done');
  assert.equal((events.at(-1) as {status: string}).status, 'succeeded');
});

test('Codex reports an idle external writer and releases validation locks before a separate worker resumes', async t => {
  const f = fixture(); t.after(() => f.close());
  const config = {command: process.execPath, args: [fakeCodex, join(f.root, 'sessions.json')], config: {}};
  const owner = new RpcClient(config.command, config.args); t.after(() => owner.close());
  await owner.request('initialize'); const {thread} = await owner.request<{thread: {id: string}}>('thread/start', {cwd: f.path});
  const validator = new CodexAdapter(config); t.after(() => validator.close());
  assert.equal((await validator.list(f.path)).sessions[0]!.id, thread.id);
  await assert.rejects(validator.resume(f.path, thread.id), error => error instanceof SessionBusyError && error.sessionId === thread.id);
  await owner.close();
  await validator.resume(f.path, thread.id);
  const worker = new CodexAdapter(config); t.after(() => worker.close()); const events: AgentEvent[] = [];
  await worker.run({cwd: f.path, sessionId: thread.id, requestId: id(), input: 'continue', signal: new AbortController().signal, emit: e => events.push(e), permission: async () => 'deny'});
  assert.equal((events.find(e => e.type === 'session') as {id: string}).id, thread.id);
  assert.equal((events.at(-1) as {status: string}).status, 'succeeded');
});

test('Codex permission response and interrupt address only the selected turn', async t => {
  const f = fixture(); t.after(() => f.close()); const adapter = new CodexAdapter({command: process.execPath, args: [fakeCodex, join(f.root, 'sessions.json')], config: {}}); t.after(() => adapter.close());
  const sessionId = await adapter.create(f.path); const events: AgentEvent[] = []; let permissions = 0;
  const context: RunContext = {cwd: f.path, sessionId, requestId: id(), input: 'permission', signal: new AbortController().signal, emit: e => events.push(e), permission: async () => { permissions++; return 'allow'; }};
  await adapter.run(context); assert.equal(permissions, 1); assert(events.some(e => e.type === 'text' && e.text === 'accept'));
  const abort = new AbortController(); events.length = 0;
  const run = adapter.run({...context, input: 'wait', signal: abort.signal});
  await until(() => events.some(e => e.type === 'started')); abort.abort(); await run;
  assert.equal((events.at(-1) as {status: string}).status, 'cancelled');
});

test('one restore request waits for a briefly held writer lock to be released', async t => {
  const f = fixture(); t.after(() => f.close());
  const config = {command: process.execPath, args: [fakeCodex, join(f.root, 'brief-lock.json')], config: {}};
  const owner = new RpcClient(config.command, config.args); t.after(() => owner.close());
  await owner.request('initialize'); const {thread} = await owner.request<{thread: {id: string}}>('thread/start', {cwd: f.path});
  const adapter = new CodexAdapter(config); t.after(() => adapter.close());
  const release = new Promise<void>(resolve => setTimeout(() => { void owner.close().then(resolve); }, 250));
  await adapter.resume(f.path, thread.id); await release;
  assert.equal((await adapter.list(f.path)).sessions[0]!.id, thread.id);
});

test('missing RPC executable fails promptly and closes cleanly', async () => {
  const rpc = new RpcClient('/no/such/codeorbit-test-tool', []);
  await assert.rejects(rpc.request('initialize'), /ENOENT/); await rpc.close();
});

test('Codex model/effort, compaction and usage use native protocol and preserve historical totals', async t => {
  const f = fixture(); t.after(() => f.close()); const file = join(f.root, 'controls.json');
  const adapter = new CodexAdapter({command: process.execPath, args: [fakeCodex, file], config: {}}); t.after(() => adapter.close());
  const catalog = await adapter.models(f.path); assert.equal(catalog.defaults.model, 'model-a'); assert.deepEqual(catalog.models[1]!.efforts, ['medium']);
  const events: AgentEvent[] = [];
  const context: RunContext = {cwd: f.path, requestId: id(), input: 'hello', settings: {model: 'model-b', effort: 'medium'}, signal: new AbortController().signal, emit: e => events.push(e), permission: async () => 'deny'};
  await adapter.run(context); const sessionId = (events.find(e => e.type === 'session') as any).id;
  assert.equal((events.find(e => e.type === 'settings') as any).settings.model, 'model-b');
  assert.equal((events.findLast(e => e.type === 'usage') as any).usage.turn.inputTokens, 100);
  await adapter.close(); events.length = 0;
  await adapter.run({...context, sessionId, requestId: id(), nativeCommand: {name: 'compact', arguments: ''}});
  const measured = (events.findLast(e => e.type === 'usage') as any).usage;
  assert.equal(measured.turn.inputTokens, 100); assert.equal(measured.session.inputTokens, 200);
  assert(events.some(e => e.type === 'text' && /压缩已完成/.test(e.text)));
  await adapter.close(); const inspection = await adapter.inspect(f.path, sessionId);
  assert.equal(inspection.usage?.session?.inputTokens, 200); assert.equal(inspection.quota?.windows[0]?.usedPercent, 25);
  const requests = readFileSync(file + '.requests.jsonl', 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const start = requests.find(r => r.method === 'turn/start'); assert.equal(start.params.model, 'model-b'); assert.equal(start.params.effort, 'medium');
  assert.equal(requests.filter(r => r.method === 'turn/start').length, 1); assert(requests.some(r => r.method === 'thread/compact/start'));
});

test('OpenCode discovers models and quota, applies variants and executes a native command without prompting its name', async t => {
  const f = fixture(); t.after(() => f.close()); const calls: {path: string; body: any}[] = []; let stream: ServerResponse | undefined; let finished = false;
  const model = {id: 'm', providerID: 'provider', name: 'Model', enabled: true, variants: [{id: 'high'}], limit: {context: 2000}};
  const token = (n: number) => ({input: n, output: 10, reasoning: 2, cache: {read: 3, write: 0}});
  const server = createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    const path = req.url!, body = text ? JSON.parse(text) : undefined; calls.push({path, body});
    const json = (value: any) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(value)); };
    if (path === '/api/event') { stream = res; res.writeHead(200, {'content-type': 'text/event-stream'}); res.write(': connected\n\n'); return; }
    if (path.startsWith('/api/model/default')) return json({data: model});
    if (path.startsWith('/api/model?')) return json({data: [model]});
    if (path.startsWith('/api/command?')) return json({data: [{name: 'review', description: 'Review'}]});
    if (path.startsWith('/api/experimental/usage/limits')) return json({data: {go: {rolling: {percent: 12, resetsAt: 2000000000000}}, budgets: [{id: 'monthly', limit: 20, spent: 2, resetsAt: 2000000000000}]}});
    if (path.endsWith('/model') || path.endsWith('/compact') || path.endsWith('/command')) { res.writeHead(204).end(); return; }
    if (path.endsWith('/wait')) { finished = true; res.writeHead(204).end(); return; }
    if (path.endsWith('/permission')) return json({data: []});
    if (path.includes('/message?')) return json({data: finished ? [{id: 'reply', type: 'assistant', time: {created: 2}, tokens: token(120), content: [{type: 'text', text: 'review complete'}]}] : []});
    return json({data: {id: 's', location: {directory: f.path}, time: {updated: 1}, model: {id: 'm', providerID: 'provider'}, tokens: token(finished ? 120 : 100), cost: finished ? 0.12 : 0.10, outcome: 'succeeded'}});
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r)); t.after(() => { stream?.end(); server.closeAllConnections(); server.close(); });
  const adapter = new OpenCodeAdapter({command: 'unused', args: [], url: `http://127.0.0.1:${(server.address() as any).port}`});
  assert.equal((await adapter.models(f.path)).models[0]!.id, 'provider/m'); assert.equal((await adapter.inspect(f.path, 's')).quota?.windows[0]?.usedPercent, 12);
  const events: AgentEvent[] = [];
  await adapter.run({cwd: f.path, sessionId: 's', requestId: id(), input: 'unused', settings: {model: 'provider/m', effort: 'high'}, nativeCommand: {name: 'review', arguments: 'changes'}, signal: new AbortController().signal, emit: e => events.push(e), permission: async () => 'deny'});
  assert.deepEqual(calls.find(c => c.path.endsWith('/model'))!.body, {model: {providerID: 'provider', id: 'm', variant: 'high'}});
  assert.deepEqual(calls.find(c => c.path.endsWith('/command'))!.body, {name: 'review', text: 'changes'}); assert(!calls.some(c => c.path.endsWith('/prompt')));
  const usage = (events.findLast(e => e.type === 'usage') as any).usage; assert.equal(usage.turn.inputTokens, 20); assert.equal(usage.session.inputTokens, 120); assert.equal(usage.contextWindow, 2000);
});

test('OpenCode waits beyond prompt acceptance, handles approvals and reconciles external execution', async t => {
  const f = fixture(); t.after(() => f.close());
  let stream: ServerResponse | undefined; let waiter: ServerResponse | undefined; let prompt: any; let pending = true; let interrupted = 0;
  let session = {id: 'ses_test', title: 'History', location: {directory: f.path}, time: {updated: 1, busy: 0, idle: 0}, outcome: 'succeeded'};
  const server = createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    const path = req.url!; const json = (value: unknown) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(value)); };
    if (path === '/api/event') { stream = res; res.writeHead(200, {'Content-Type': 'text/event-stream'}); res.write(': connected\n\n'); return; }
    if (path === '/api/session' && req.method === 'POST') { json({data: session}); return; }
    if (path.startsWith('/api/session?')) { json({data: [session], cursor: {next: null}}); return; }
    if (path.endsWith('/prompt')) { prompt = JSON.parse(body); session.time.busy = 2; session.time.idle = 0; json({data: prompt}); return; }
    if (path.endsWith('/wait')) { waiter = res; return; }
    if (path.endsWith('/permission')) { json({data: pending ? [{id: 'permit', sessionID: session.id, action: 'read', resources: ['file']}] : []}); return; }
    if (path.endsWith('/reply')) {
      assert.equal(JSON.parse(body).decision, 'once'); pending = false; session.time.idle = 3;
      stream?.write('data: ' + JSON.stringify({type: 'session.text.delta', data: {sessionID: session.id, delta: 'final reply'}}) + '\n\n');
      waiter?.writeHead(204).end(); res.writeHead(204).end(); return;
    }
    if (path.includes('/message?')) {
      json({data: prompt ? [{id: prompt.id, type: 'user', time: {created: 2}}, {id: 'assistant', type: 'assistant', time: {created: 3}, content: [{type: 'text', text: 'final reply'}]}] : [{id: 'old', type: 'assistant', time: {created: 1}, content: [{type: 'text', text: 'old reply'}]}]}); return;
    }
    if (path.endsWith('/interrupt')) { interrupted++; session.time.idle = 10; json({data: {interrupted: true}}); return; }
    json({data: session});
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { stream?.end(); server.closeAllConnections(); server.close(); });
  const port = (server.address() as {port: number}).port;
  const adapter = new OpenCodeAdapter({command: 'unused', args: [], url: `http://127.0.0.1:${port}`});
  assert.equal(await adapter.create(f.path), session.id); assert.equal((await adapter.list(f.path)).sessions.length, 1);
  const requestId = id(); const events: AgentEvent[] = []; let done = false;
  const run = adapter.run({cwd: f.path, sessionId: session.id, requestId, input: 'hi', signal: new AbortController().signal, emit: e => events.push(e), permission: async () => { assert.equal(done, false); return 'once'; }}).then(() => { done = true; });
  await run; assert.equal(events.filter(e => e.type === 'text' && e.replace).at(-1)?.text, 'final reply');
  assert.equal((events.at(-1) as {status: string}).status, 'succeeded'); assert.equal(prompt.id, 'msg_' + requestId.replaceAll('-', ''));
  session.time.busy = 5; session.time.idle = 0;
  assert.equal(await adapter.reconcile(f.path, session.id, 'unrelated'), false); assert.equal(interrupted, 0);
  assert.equal(await adapter.reconcile(f.path, session.id, requestId), true); assert.equal(interrupted, 1);
});

test('Codex report output selects final text and attachments without commentary, including legacy phase-less items', async t => {
  const f = fixture(); t.after(() => f.close());
  for (const input of ['report-phases', 'report-legacy']) {
    const adapter = new CodexAdapter({command: process.execPath, args: [fakeCodex, join(f.root, input + '.json')], config: {}});
    const events: AgentEvent[] = [];
    try {
      await adapter.run({cwd: f.path, requestId: id(), input, finalOnly: true, signal: new AbortController().signal, emit: e => events.push(e), permission: async () => 'deny'});
      const text = events.filter(e => e.type === 'text');
      assert.equal(text.length, 1); assert.equal(text[0]!.replace, true);
      assert(text[0]!.text.startsWith('# Report\n')); assert(text[0]!.text.includes('codeorbit-file'));
      assert(!text[0]!.text.includes('I will')); assert.equal((events.at(-1) as any).status, 'succeeded');
    } finally { await adapter.close(); }
  }
  const adapter = new CodexAdapter({command: process.execPath, args: [fakeCodex, join(f.root, 'no-final.json')], config: {}});
  try {
    await assert.rejects(adapter.run({cwd: f.path, requestId: id(), input: 'report-commentary-only', finalOnly: true,
      signal: new AbortController().signal, emit: () => {}, permission: async () => 'deny'}), /最终正文/);
  } finally { await adapter.close(); }
});
