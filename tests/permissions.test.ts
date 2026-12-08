import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { fixture, fakeCodex } from './helpers.js';
import { dispatch } from '../src/api.js';
import { id } from '../src/core/util.js';
import { permissionModes, openCodePolicy, codexPolicy } from '../src/core/permissions.js';
import { CodexAdapter } from '../src/adapters/codex.js';
import { OpenCodeAdapter } from '../src/adapters/opencode.js';
import { ClaudeAdapter } from '../src/adapters/claude.js';
import type { AgentEvent, RunContext } from '../src/core/types.js';

test('instance permissions persist, snapshot both message and command jobs, and preserve imported history', async t => {
  const f = fixture(); t.after(() => f.close()); await f.service.bind('c', 'g', f.path);
  const readonly = await f.service.startAgent('c', 'codex', 'read'); assert.equal(readonly.permissionMode, 'read-only');
  for (const permission of permissionModes) {
    const agent = await dispatch(f.service, {id: id(), action: 'agent.start', params: {channel: 'c', backend: 'codex', name: permission, permission}}) as any;
    assert.equal(f.store.get('agents', agent.id)?.permissionMode, permission);
    assert.equal(f.service.send({channelId: 'c', userId: 'u', sourceId: id(), text: 'hello'}).permissionMode, permission);
    assert.equal((await f.service.nativeCommand({channelId: 'c', userId: 'u', sourceId: id(), name: 'compact'})).permissionMode, permission);
    assert.equal((await f.service.startAgent('c', 'codex', undefined, agent.nativeSessionId)).id, agent.id);
    await assert.rejects(f.service.startAgent('c', 'codex', undefined, agent.nativeSessionId, id(), permission === 'yolo' ? 'read-only' : 'yolo'), /不能通过恢复修改/);
  }
  const count = f.service.agents('c').length;
  await assert.rejects(dispatch(f.service, {id: id(), action: 'agent.start', params: {channel: 'c', backend: 'codex', permission: 'typo'}}));
  assert.equal(f.service.agents('c').length, count);
  const session = await f.adapter.create(f.path);
  const imported = await f.service.startAgent('c', 'codex', 'history', session);
  assert.equal(imported.permissionMode, undefined);
  assert.equal(f.service.send({channelId: 'c', userId: 'u', sourceId: id(), text: 'continue'}).permissionMode, undefined);
  const shell = await f.service.shell({channelId: 'c', sourceId: id(), userId: 'u', command: 'pwd'});
  assert.equal(shell.permissionMode, undefined);
});

test('readonly instances hide custom native commands and reject direct submissions', async t => {
  const f = fixture(); t.after(() => f.close()); await f.service.bind('c', 'g', f.path);
  f.adapter.commands = async () => [{name: 'compact', description: ''}, {name: 'init', description: ''}];
  await f.service.startAgent('c', 'claude');
  assert.deepEqual((await f.service.nativeCommands('c')).commands.map(c => c.name), ['compact']);
  await assert.rejects(f.service.nativeCommand({channelId: 'c', userId: 'u', sourceId: id(), name: 'init'}), /不受支持/);
});

test('Codex applies permission policy on start, resume and each turn, and cannot elevate readonly via approval', async t => {
  const f = fixture(); t.after(() => f.close());
  for (const permissionMode of permissionModes) {
    const file = join(f.root, `${permissionMode}.json`);
    const adapter = new CodexAdapter({command: process.execPath, args: [fakeCodex, file], config: {default_permissions: 'custom', sandbox_mode: 'danger-full-access', approval_policy: 'never'}});
    t.after(() => adapter.close());
    const events: AgentEvent[] = []; let asked = 0;
    const context: RunContext = {cwd: f.path, requestId: id(), input: 'permission', permissionMode, signal: new AbortController().signal, emit: e => events.push(e), permission: async () => { asked++; return 'allow'; }};
    await adapter.run(context);
    const sessionId = (events.find(e => e.type === 'session') as any).id;
    await adapter.close(); await adapter.run({...context, sessionId, requestId: id()}); await adapter.close();
    assert.equal(asked, permissionMode === 'approval' ? 2 : 0);
    assert(events.some(e => e.type === 'text' && e.text === (permissionMode === 'read-only' || permissionMode === 'unattended' ? 'decline' : 'accept')));
    const requests = readFileSync(file + '.requests.jsonl', 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const policy = codexPolicy(permissionMode);
    for (const req of requests.filter(r => ['thread/start', 'thread/resume', 'turn/start'].includes(r.method))) {
      assert.equal(req.params.approvalPolicy, policy.approvalPolicy);
      if (req.method === 'turn/start') assert.deepEqual(req.params.sandboxPolicy, policy.sandboxPolicy);
      else { assert.equal(req.params.sandbox, policy.sandbox); assert.equal(req.params.config.default_permissions, undefined); }
    }
  }
});

test('Codex refuses to submit a prompt if the native server ignores selected permissions', async t => {
  const f = fixture(); t.after(() => f.close()); const file = join(f.root, 'unsupported.json');
  const adapter = new CodexAdapter({command: process.execPath, args: [fakeCodex, file], config: {test_ignore_permissions: true}}); t.after(() => adapter.close());
  await assert.rejects(adapter.run({cwd: f.path, requestId: id(), input: 'hello', permissionMode: 'read-only', signal: new AbortController().signal, emit: () => {}, permission: async () => 'allow'}), /未应用所选权限/);
  assert(!readFileSync(file + '.requests.jsonl', 'utf8').includes('turn/start'));
});

test('Claude overrides global permissions, limits readonly tools and denies unexpected tools without asking', async () => {
  for (const permissionMode of permissionModes.filter(m => m !== 'unattended')) {
    let captured: any, result: any, asked = 0;
    const sdk: any = {getSessionInfo: async () => undefined, query: ({options}: any) => {
      captured = options;
      return Object.assign((async function* () {
        result = await options.canUseTool('Bash', {command: 'touch file'}, {toolUseID: 'p'});
        if (permissionMode === 'read-only') assert.equal((await options.canUseTool('Read', {file_path: '/project/file'}, {toolUseID: 'r'})).behavior, 'allow');
        yield {type: 'result', subtype: 'success', result: 'done'};
      })(), {close() {}, interrupt: async () => {}});
    }};
    const adapter = new ClaudeAdapter({command: 'unused', permissionMode: 'acceptEdits'}, sdk);
    const context: RunContext = {cwd: '/project', requestId: id(), input: 'hello', permissionMode, signal: new AbortController().signal, emit: () => {}, permission: async () => { asked++; return 'deny'; }};
    await adapter.run(context);
    assert.equal(captured.permissionMode, permissionMode === 'yolo' ? 'bypassPermissions' : permissionMode === 'approval' ? 'default' : 'dontAsk');
    assert.equal(captured.allowDangerouslySkipPermissions, permissionMode === 'yolo');
    assert.equal(result.behavior, permissionMode === 'yolo' ? 'allow' : 'deny');
    assert.equal(asked, permissionMode === 'approval' ? 1 : 0);
    if (permissionMode === 'read-only') {
      assert.deepEqual(captured.tools, ['Read', 'Glob', 'Grep']); assert.deepEqual(captured.settingSources, []); assert.equal(captured.strictMcpConfig, true); assert.equal(captured.settings.disableAllHooks, true);
      await assert.rejects(adapter.run({...context, input: '/init'}), /只读模式/);
      await assert.rejects(adapter.run({...context, nativeCommand: {name: 'init', arguments: ''}}), /只读模式/);
    }
  }
});

test('OpenCode installs session policy before a prompt and handles unexpected approvals according to the selected mode', async t => {
  const f = fixture(); t.after(() => f.close());
  for (const permissionMode of permissionModes.filter(m => m !== 'unattended')) {
    let rules: unknown, prompted = false, pending = true, asked = 0, decision: string | undefined, waiter: ServerResponse | undefined;
    const session = {id: 's', location: {directory: f.path}, time: {updated: 1}, outcome: 'succeeded'};
    const server = createServer(async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : undefined, path = req.url!;
      const json = (data: unknown) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({data})); };
      if (path === '/api/event') { res.writeHead(200, {'content-type': 'text/event-stream'}); res.write(': ready\n\n'); return; }
      if (req.method === 'PATCH') { rules = body.permissions; return json({...session, permissions: rules}); }
      if (path.endsWith('/prompt')) { assert.deepEqual(rules, openCodePolicy(permissionMode)); prompted = true; res.writeHead(204).end(); return; }
      if (path.endsWith('/wait')) { waiter = res; return; }
      if (path.endsWith('/permission')) return json(pending ? [{id: 'p', action: 'edit', resources: ['file']}] : []);
      if (path.endsWith('/reply')) { decision = body.decision; pending = false; waiter?.writeHead(204).end(); res.writeHead(204).end(); return; }
      if (path.includes('/message?')) return json([]);
      json({...session, permissions: rules});
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const adapter = new OpenCodeAdapter({command: 'unused', args: [], url: `http://127.0.0.1:${(server.address() as any).port}`});
    await adapter.run({cwd: f.path, sessionId: 's', requestId: id(), input: 'hello', permissionMode, signal: new AbortController().signal, emit: () => {}, permission: async (_id, _text, choices) => { asked++; assert(!choices.some(c => c.id === 'always')); return 'once'; }});
    assert(prompted); assert.equal(decision, permissionMode === 'read-only' ? 'reject' : 'once'); assert.equal(asked, permissionMode === 'approval' ? 1 : 0);
    server.closeAllConnections(); server.close();
  }
});

test('unsupported backends reject unattended mode before starting a native session', async () => {
  const f = fixture();
  try {
    await f.service.bind('c', 'g', f.path);
    for (const backend of ['claude', 'opencode'] as const) await assert.rejects(f.service.startAgent('c', backend, undefined, undefined, id(), 'unattended'), /仅支持 Codex/);
    const context: RunContext = {cwd: f.path, requestId: id(), input: 'test', permissionMode: 'unattended', signal: new AbortController().signal, emit: () => {}, permission: async () => 'allow'};
    await assert.rejects(new ClaudeAdapter({command: 'unused', permissionMode: 'default'}, {} as any).run(context), /仅支持 Codex/);
    await assert.rejects(new OpenCodeAdapter({command: 'unused', args: []}).run(context), /仅支持 Codex/);
  } finally { await f.close(); }
});
