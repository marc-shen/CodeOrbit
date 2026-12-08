import { writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createAdapter } from '../adapters/index.js';
import { childEnvironment, type WorkerConfig } from '../config/index.js';
import type { AgentEvent, Backend, Run, RunContext } from '../core/types.js';
import { deferred, errorMessage } from '../core/util.js';
import { signalGroup } from './process.js';
import { appendLog } from './log.js';
import { SessionBusyError } from '../core/errors.js';
import { extractFileRequests, fileInstructions, snapshotFile } from '../core/files.js';

interface Start {type: 'start'; run: Run; backend?: Backend; config: WorkerConfig; taskBridge?: RunContext['taskBridge']}
const directory = process.argv[3]!;
const controller = new AbortController();
const answers = new Map<string, ReturnType<typeof deferred<string>>>();
let started = false;
let terminal: Extract<AgentEvent, {type: 'done'}> | undefined;
let grace = 5000;
let logLimit = 16 * 1024 * 1024;

function emit(event: AgentEvent): void {
  appendLog(join(directory, 'events.jsonl'), JSON.stringify(event) + '\n', logLimit);
  if (event.type === 'done') terminal = event;
  if (process.connected) process.send?.({type: 'event', event}, () => {});
}

function abort(): void {
  if (!controller.signal.aborted) controller.abort();
  for (const answer of answers.values()) answer.resolve('deny');
  answers.clear();
}

async function shell(context: RunContext, command: string): Promise<void> {
  if (context.signal.aborted) { emit({type: 'done', status: 'cancelled'}); return; }
  const child = spawn(command, ['-c', context.input], {cwd: context.cwd, env: childEnvironment(), stdio: ['ignore', 'pipe', 'pipe']});
  const result = deferred<{code: number | null; signal: NodeJS.Signals | null}>();
  const consume = (name: string, chunk: string): void => {
    appendLog(join(directory, name), chunk, logLimit);
    emit({type: 'text', text: chunk});
  };
  child.stdout.setEncoding('utf8').on('data', chunk => consume('stdout.log', chunk));
  child.stderr.setEncoding('utf8').on('data', chunk => consume('stderr.log', chunk));
  child.once('error', result.reject);
  child.once('close', (code, signal) => result.resolve({code, signal}));
  const cancel = (): void => signalGroup(process.pid, 'SIGTERM');
  context.signal.addEventListener('abort', cancel);
  emit({type: 'started', id: String(child.pid)});
  if (context.signal.aborted) cancel();
  try {
    const ended = await result.promise;
    emit({type: 'done', status: ended.signal ? 'cancelled' : ended.code === 0 ? 'succeeded' : 'failed', exitCode: ended.code ?? undefined});
  } finally { context.signal.removeEventListener('abort', cancel); }
}

async function execute(message: Start): Promise<void> {
  if (started) return;
  started = true;
  grace = message.config.cancelGraceMs;
  logLimit = message.config.maxLogBytes;
  let output = '';
  let outputTruncated = false;
  let agentResult: Extract<AgentEvent, {type: 'done'}> | undefined;
  const context: RunContext = {
    finalOnly: message.run.presentation === 'report',
    taskBridge: message.taskBridge,
    instructions: message.run.deliverFiles ? fileInstructions : undefined,
    cwd: message.run.cwd, sessionId: message.run.nativeSessionId, input: message.run.input, requestId: message.run.id, settings: message.run.settings, permissionMode: message.run.permissionMode, nativeCommand: message.run.nativeCommand, signal: controller.signal,
    emit: event => {
      if (event.type === 'done') { agentResult = event; return; }
      if (event.type === 'text') {
        const next = event.replace ? event.text : output + event.text;
        outputTruncated = next.length > 1024 * 1024 || (!event.replace && outputTruncated);
        output = next.slice(-1024 * 1024);
      }
      emit(event);
    },
    permission: async (nativeId, description, choices) => {
      if (controller.signal.aborted) return 'deny';
      const answer = deferred<string>();
      answers.set(nativeId, answer);
      emit({type: 'permission', id: nativeId, description, choices});
      try { return await answer.promise; } finally { answers.delete(nativeId); }
    },
  };
  const adapter = message.backend ? createAdapter(message.backend, message.config) : undefined;
  try {
    if (message.run.kind === 'file') {
      if (controller.signal.aborted) { emit({type: 'done', status: 'cancelled'}); return; }
      emit({type: 'started', id: message.run.id});
      const file = await snapshotFile(directory, context.cwd, context.input, false);
      if (controller.signal.aborted) { emit({type: 'done', status: 'cancelled'}); return; }
      emit({type: 'files', files: [file], errors: []});
      emit({type: 'text', text: `文件已准备：${file.name}（${file.size} 字节）。`});
      emit({type: 'done', status: 'succeeded'});
    } else if (adapter) {
      await adapter.run(context);
      if (message.run.deliverFiles && !context.nativeCommand && agentResult?.status === 'succeeded' && !controller.signal.aborted) {
        const parsed = outputTruncated ? {paths: [], text: output, errors: ['回复过长，未自动提取附件；请用 /file 指定文件路径。']} : extractFileRequests(output);
        const files = [], errors = [...parsed.errors];
        for (const path of parsed.paths) {
          if (controller.signal.aborted) break;
          try { files.push(await snapshotFile(directory, context.cwd, path, true)); }
          catch (error) { errors.push(`${path.slice(0, 240)}：${errorMessage(error).slice(0, 400)}`); }
        }
        if (!controller.signal.aborted && (files.length || errors.length)) {
          emit({type: 'text', text: parsed.text, replace: true});
          emit({type: 'files', files, errors});
        }
      }
      emit(agentResult ?? {type: 'done', status: 'failed', error: '执行结束时缺少最终状态。'});
    } else await shell(context, message.config.shell);
  } catch (error) {
    emit({type: 'done', status: controller.signal.aborted ? 'cancelled' : 'failed', error: errorMessage(error), errorCode: error instanceof SessionBusyError ? 'session_busy' : undefined});
  } finally {
    for (const answer of answers.values()) answer.resolve('deny');
    await adapter?.close().catch(() => {});
    terminal ??= {type: 'done', status: 'failed', error: '执行结束时缺少最终状态。'};
    writeFileSync(join(directory, 'result.tmp'), JSON.stringify(terminal), {mode: 0o600});
    renameSync(join(directory, 'result.tmp'), join(directory, 'result.json'));
    if (process.connected) process.send?.({type: 'settled'}, () => process.disconnect?.());
    setTimeout(() => process.exit(0), 50);
  }
}

process.on('message', (message: Start | {type: 'cancel'} | {type: 'permission'; nativeId: string; choice: string}) => {
  if (message.type === 'start') void execute(message);
  if (message.type === 'cancel') abort();
  if (message.type === 'permission') answers.get(message.nativeId)?.resolve(message.choice);
});
process.on('SIGTERM', abort);
process.on('disconnect', () => {
  abort();
  if (!started) process.exit(0);
  setTimeout(() => signalGroup(process.pid, 'SIGKILL'), grace).unref();
});
process.send?.({type: 'ready'});
