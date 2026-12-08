import { createInterface } from 'node:readline';
import { readFileSync, writeFileSync, appendFileSync, existsSync, openSync, closeSync, unlinkSync } from 'node:fs';
const file = process.argv[2];
let sessions = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
const policy = p => p.config?.test_ignore_permissions ? {} : {approvalPolicy: p.approvalPolicy ?? 'on-request', sandbox: {type: p.sandbox === 'danger-full-access' ? 'dangerFullAccess' : p.sandbox === 'workspace-write' ? 'workspaceWrite' : 'readOnly', networkAccess: false}};
const out = value => process.stdout.write(JSON.stringify(value) + '\n');
const reply = (id, result) => out({id, result});
const fail = (id, message) => out({id, error: {code: -32000, message}});
const notice = (method, params) => out({method, params});
const finish = (threadId, turnId, status = 'completed') => notice('turn/completed', {threadId, turn: {id: turnId, status}});
function accountUsage(threadId, turnId) {
  const thread = sessions[threadId]; thread.calls = (thread.calls ?? 0) + 1;
  const total = {inputTokens: thread.calls * 100, cachedInputTokens: thread.calls * 20, cacheWriteInputTokens: 0, outputTokens: thread.calls * 10, reasoningOutputTokens: thread.calls * 2, totalTokens: thread.calls * 110};
  const tokenUsage = {total, last: {inputTokens: 100, outputTokens: 10, totalTokens: 110}, modelContextWindow: 1000};
  appendFileSync(thread.path, JSON.stringify({type: 'event_msg', timestamp: new Date().toISOString(), payload: {type: 'token_count', info: tokenUsage}}) + '\n');
  writeFileSync(file, JSON.stringify(sessions));
  notice('thread/tokenUsage/updated', {threadId, turnId, tokenUsage}); notice('thread/tokenUsage/updated', {threadId, turnId, tokenUsage});
}
let waiting;
const owned = new Map();
function acquire(threadId) {
  if (owned.has(threadId)) return true;
  const path = file + '.lock-' + threadId;
  try { const fd = openSync(path, 'wx'); writeFileSync(fd, String(process.pid)); owned.set(threadId, {fd, path}); return true; }
  catch (error) { if (error.code === 'EEXIST') return false; throw error; }
}
process.on('exit', () => { for (const {fd, path} of owned.values()) { closeSync(fd); try { unlinkSync(path); } catch {} } });
const lines = createInterface({input: process.stdin});
lines.on('close', () => process.exit(0));
lines.on('line', line => {
  const m = JSON.parse(line), p = m.params ?? {};
  appendFileSync(file + '.requests.jsonl', JSON.stringify(m) + '\n');
  sessions = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  if (!m.method) {
    if (m.id === 'permission' && waiting) { const {threadId, turnId} = waiting; notice('item/agentMessage/delta', {threadId, turnId, itemId: 'a', delta: m.result?.decision}); finish(threadId, turnId); waiting = undefined; }
    return;
  }
  if (m.method === 'initialize') reply(m.id, {});
  if (m.method === 'model/list') reply(m.id, {data: [{model: 'model-a', displayName: 'Model A', supportedReasoningEfforts: [{reasoningEffort: 'low'}, {reasoningEffort: 'high'}], defaultReasoningEffort: 'low', isDefault: true}, {model: 'model-b', displayName: 'Model B', supportedReasoningEfforts: [{reasoningEffort: 'medium'}]}], nextCursor: null});
  if (m.method === 'config/read') reply(m.id, {config: {model: 'model-a', model_reasoning_effort: 'low'}});
  if (m.method === 'account/rateLimits/read') reply(m.id, {rateLimits: {limitName: 'weekly', primary: {usedPercent: 25, resetsAt: 2000000000, windowDurationMins: 10080}}});
  if (m.method === 'thread/start') { const id = 'thread-' + Object.keys(sessions).length; acquire(id); sessions[id] = {id, cwd: p.cwd, preview: 'fixture history', updatedAt: 123, path: file + '.' + id + '.jsonl', model: p.config?.model ?? 'model-a', reasoningEffort: p.config?.model_reasoning_effort ?? 'low'}; writeFileSync(sessions[id].path, ''); writeFileSync(file, JSON.stringify(sessions)); reply(m.id, {...policy(p), thread: sessions[id], model: sessions[id].model, reasoningEffort: sessions[id].reasoningEffort}); }
  if (m.method === 'thread/read') reply(m.id, {thread: sessions[p.threadId]});
  if (m.method === 'thread/resume') { if (!acquire(p.threadId)) fail(m.id, `thread ${p.threadId} already has an active writer`); else { const thread = sessions[p.threadId]; thread.model = p.config?.model ?? thread.model; thread.reasoningEffort = p.config?.model_reasoning_effort ?? thread.reasoningEffort; writeFileSync(file, JSON.stringify(sessions)); reply(m.id, {...policy(p), thread, model: thread.model, reasoningEffort: thread.reasoningEffort}); } }
  if (m.method === 'thread/name/set') { sessions[p.threadId].name = p.name; writeFileSync(file, JSON.stringify(sessions)); reply(m.id, {}); }
  if (m.method === 'thread/compact/start' || m.method === 'review/start') { const turnId = 'native-' + m.id; notice('turn/started', {threadId: p.threadId, turn: {id: turnId, status: 'inProgress'}}); accountUsage(p.threadId, turnId); finish(p.threadId, turnId); reply(m.id, {turn: {id: turnId}}); }
  if (m.method === 'thread/list') reply(m.id, {data: Object.values(sessions).filter(s => s.cwd === p.cwd), nextCursor: null});
  if (m.method === 'turn/start') {
    const threadId = p.threadId, turnId = 'turn-' + p.clientUserMessageId, input = p.input[0].text;
    notice('turn/started', {threadId, turn: {id: turnId, status: 'inProgress'}});
    if (input === 'permission') { waiting = {threadId, turnId}; out({id: 'permission', method: 'item/commandExecution/requestApproval', params: {threadId, turnId, command: 'pwd'}}); }
    else if (input === 'report-phases' || input === 'report-legacy' || input === 'report-commentary-only') {
      const messages = [['progress', 'I will prepare the report.', 'commentary'], ...(input === 'report-commentary-only' ? [] : [['final', '# Report\n\nComplete body\n```codeorbit-file\n{"path":"report.md"}\n```', 'final_answer']])];
      for (const [itemId, text, phase] of messages) {
        notice('item/agentMessage/delta', {threadId, turnId, itemId, delta: text});
        notice('item/completed', {threadId, turnId, item: {type: 'agentMessage', id: itemId, text, ...(input === 'report-legacy' ? {} : {phase})}});
      }
      finish(threadId, turnId);
    }
    else if (input !== 'wait') {
      accountUsage(threadId, turnId);
      notice('item/agentMessage/delta', {threadId, turnId, itemId: 'a', delta: input.startsWith('file:') ? 'Ready\n```codeorbit-file\n' + JSON.stringify({path: input.slice(5)}) + '\n```' : 'fixture reply'});
      notice('item/completed', {threadId, turnId, item: {type: 'agentMessage', id: 'a', text: 'fixture reply'}});
      finish(threadId, turnId); // Deliberately precedes the start response.
    }
    reply(m.id, {turn: {id: turnId, status: 'inProgress'}});
  }
  if (m.method === 'turn/interrupt') { reply(m.id, {}); finish(p.threadId, p.turnId, 'interrupted'); }
});
