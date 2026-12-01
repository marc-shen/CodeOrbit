import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';
import { childEnvironment } from '../config/index.js';
import { errorMessage } from '../core/util.js';

export interface RpcMessage {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string };
}

export class RpcClient extends EventEmitter {
  readonly child: ChildProcessWithoutNullStreams;
  private sequence = 0;
  private pending = new Map<number, {resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout}>();
  private stderr = '';
  private stopped = false;

  constructor(command: string, args: string[]) {
    super();
    this.child = spawn(command, args, { stdio: 'pipe', env: childEnvironment() });
    this.child.stderr.on('data', chunk => { this.stderr = (this.stderr + String(chunk)).slice(-8000); });
    this.child.stdin.on('error', error => this.fail(error));
    this.child.on('error', error => this.fail(error));
    this.child.on('exit', (code, signal) => this.fail(new Error(`原生进程退出 (${code ?? signal}) ${this.stderr.slice(-2000)}`)));
    createInterface({ input: this.child.stdout }).on('line', line => {
      try { this.receive(JSON.parse(line) as RpcMessage); }
      catch (error) { this.fail(new Error(`原生协议解析失败 ${errorMessage(error)}`)); }
    });
  }

  private receive(message: RpcMessage): void {
    if (message.method) { this.emit('message', message); return; }
    if (typeof message.id !== 'number') return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(message.id);
    if (message.error) pending.reject(new Error(message.error.message));
    else pending.resolve(message.result);
  }

  private fail(error: Error): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear();
    this.emit('failure', error);
  }

  request<T>(method: string, params: unknown = {}, timeout = 60000): Promise<T> {
    if (this.stopped) return Promise.reject(new Error('原生连接已经关闭。'));
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`原生请求超时 ${method}，请核对后端状态。`));
      }, timeout);
      this.pending.set(id, {resolve: value => resolve(value as T), reject, timer});
      this.child.stdin.write(JSON.stringify({id, method, params}) + '\n', error => { if (error) this.fail(error); });
    });
  }

  send(message: RpcMessage): void { if (!this.stopped) this.child.stdin.write(JSON.stringify(message) + '\n'); }

  async close(): Promise<void> {
    if (!this.child.pid || this.child.exitCode !== null || this.child.signalCode) return;
    this.child.stdin.end();
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => this.child.kill('SIGKILL'), 2000);
      this.child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  }
}
