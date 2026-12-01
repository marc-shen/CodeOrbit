import test from 'node:test';
import assert from 'node:assert/strict';
import { ClaudeAdapter } from '../src/adapters/claude.js';
import type { AgentEvent } from '../src/core/types.js';
import { deferred, id } from '../src/core/util.js';
import { until } from './helpers.js';

test('Claude resumes native IDs, passes cwd and permission choice, and interrupts streaming input', async () => {
  const interrupted = deferred<void>(); const received: any[] = []; let closed = false; let running = false;
  const sdk: any = {
    getSessionInfo: async () => ({sessionId: 'saved', cwd: '/project'}),
    listSessions: async (options: any) => { assert.equal(options.includeWorktrees, false); return [{sessionId: 'saved', cwd: '/project', summary: 'history', lastModified: 1}]; },
    query: (options: any) => {
      received.push(options.options);
      const generator = (async function* () {
        const input = await options.prompt.next(); assert.equal(input.value.message.content, 'hello');
        const permission = await options.options.canUseTool('Bash', {command: 'pwd'}, {toolUseID: 'p'}); assert.equal(permission.behavior, 'allow');
        running = true; yield {type: 'stream_event', event: {type: 'content_block_delta', delta: {type: 'text_delta', text: 'working'}}};
        await interrupted.promise; yield {type: 'result', subtype: 'error_during_execution', errors: ['interrupted']};
      })();
      return Object.assign(generator, {interrupt: async () => interrupted.resolve(), close: () => { closed = true; }});
    },
  };
  const adapter = new ClaudeAdapter({command: 'claude', permissionMode: 'default'}, sdk);
  const events: AgentEvent[] = []; const abort = new AbortController();
  await adapter.resume('/project', 'saved'); assert.equal((await adapter.list('/project')).sessions[0]!.id, 'saved');
  const run = adapter.run({cwd: '/project', sessionId: 'saved', requestId: id(), input: 'hello', signal: abort.signal, emit: e => events.push(e), permission: async () => 'allow'});
  await until(() => running); abort.abort(); await run;
  assert.equal(received[0].resume, 'saved'); assert.equal(received[0].cwd, '/project'); assert.deepEqual(received[0].settingSources, ['user', 'project', 'local']);
  assert.equal(events.at(-1)?.type, 'done'); assert.equal((events.at(-1) as any).status, 'cancelled'); assert.equal(closed, true);
});

test('Claude API error inside a success envelope is a failed task', async () => {
  const sdk: any = {getSessionInfo: async () => undefined, listSessions: async () => [], query: () => Object.assign((async function* () { yield {type: 'result', subtype: 'success', is_error: true, result: 'account_on_hold'}; })(), {close() {}, interrupt: async () => {}})};
  const adapter = new ClaudeAdapter({command: 'claude', permissionMode: 'default'}, sdk); const events: AgentEvent[] = [];
  await adapter.run({cwd: '/project', requestId: id(), input: 'hello', signal: new AbortController().signal, emit: e => events.push(e), permission: async () => 'deny'});
  assert.deepEqual(events.at(-1), {type: 'done', status: 'failed', error: 'account_on_hold'});
});

test('Claude exposes metadata, validates native commands and records SDK usage, context and rate limits', async () => {
  let closes = 0; let actual: any;
  const sdk: any = {getSessionInfo: async () => ({sessionId: 'saved', cwd: '/project'}), listSessions: async () => [], query: (input: any) => {
    const probe = input.options.persistSession === false;
    const messages = (async function* () {
      if (probe) return;
      actual = {options: input.options, input: (await input.prompt.next()).value.message.content};
      yield {type: 'system', subtype: 'init', model: 'resolved', effort: 'high'};
      yield {type: 'system', subtype: 'local_command_output', content: 'compact completed'};
      yield {type: 'assistant', message: {model: 'resolved', content: []}, context_usage: {total_tokens: 100, raw_max_tokens: 1000}};
      yield {type: 'rate_limit_event', rate_limit_info: {status: 'allowed', utilization: 0.25, resetsAt: 2000000000, rateLimitType: 'five_hour'}};
      yield {type: 'result', subtype: 'success', is_error: false, result: '', usage: {input_tokens: 20, output_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 1}, total_cost_usd: 0.02, modelUsage: {resolved: {contextWindow: 1000}}};
    })();
    return Object.assign(messages, {close() { closes++; }, interrupt: async () => {}, supportedModels: async () => [{value: 'alias', displayName: 'Model', supportedEffortLevels: ['high']}], supportedCommands: async () => [{name: 'compact', description: 'Compact'}, {name: 'clear', description: 'Clear'}], usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({rate_limits_available: true, rate_limits: {five_hour: {utilization: 25, resets_at: '2033-05-18T03:33:20Z'}}})});
  }};
  const adapter = new ClaudeAdapter({command: 'claude', permissionMode: 'default'}, sdk);
  assert.equal((await adapter.models('/project')).models[0]!.id, 'alias'); assert.equal((await adapter.commands('/project')).length, 1);
  assert.equal((await adapter.inspect('/project')).quota?.windows[0]?.usedPercent, 25);
  const events: AgentEvent[] = [];
  await adapter.run({cwd: '/project', sessionId: 'saved', requestId: id(), input: 'ignored', settings: {model: 'alias', effort: 'high'}, nativeCommand: {name: 'compact', arguments: 'preserve tests'}, signal: new AbortController().signal, emit: e => events.push(e), permission: async () => 'deny'});
  assert.equal(actual.input, '/compact preserve tests'); assert.equal(actual.options.model, 'alias'); assert.equal(actual.options.effort, 'high'); assert.equal(actual.options.resume, 'saved');
  assert.equal((events.findLast(e => e.type === 'usage') as any).usage.turn.inputTokens, 20); assert(events.some(e => e.type === 'usage' && e.usage.contextTokens === 100)); assert(events.some(e => e.type === 'usage' && e.usage.quota?.windows[0]?.usedPercent === 25)); assert(closes >= 5);
});
