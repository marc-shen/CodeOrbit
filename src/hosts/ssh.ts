import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { ExecutionHost } from '../core/types.js';
import { SessionBusyError } from '../core/errors.js';

export const shellQuote = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'";
export class RemoteError extends Error { constructor(message: string, readonly notSubmitted = false) { super(message); } }
export class SshClient {
  private child?: ChildProcessWithoutNullStreams;
  private sequence = 0;
  private pending = new Map<number, {resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout}>();
  constructor(private host: Pick<ExecutionHost, 'id' | 'ssh' | 'directory' | 'node' | 'dataDir'>) {}
  private connect(): ChildProcessWithoutNullStreams {
    if (this.child) return this.child;
    const command = `cd ${shellQuote(this.host.directory)} && exec ${shellQuote(this.host.node)} dist/cli/index.js --data-dir ${shellQuote(this.host.dataDir)} node-rpc`;
    const child = spawn('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2', this.host.ssh, command], {stdio: 'pipe'});
    this.child = child;
    let stderr = '';
    child.stderr.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-1000); });
    child.stdin.on('error', () => { /* exit/error closes all requests */ });
    const fail = (error: Error): void => {
      if (this.child !== child) return;
      this.child = undefined;
      for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(error); }
      this.pending.clear(); child.kill();
    };
    createInterface({input: child.stdout}).on('line', line => {
      let response: any;
      try { response = JSON.parse(line); } catch { fail(new Error(`主机 ${this.host.id} 返回了无效的 RPC 数据。`)); return; }
      const request = this.pending.get(response.sequence);
      if (!request) return;
      this.pending.delete(response.sequence); clearTimeout(request.timer);
      if (response.ok) request.resolve(response.result);
      else request.reject(response.errorCode === 'session_busy' ? new SessionBusyError('codex', response.sessionId ?? '') : new RemoteError(response.error ?? '远端请求失败。', response.notSubmitted === true));
    });
    child.once('error', fail);
    child.once('exit', () => fail(new Error(`主机 ${this.host.id} 连接中断。${stderr.trim()}`)));
    return child;
  }
  async call<T>(action: string, params: Record<string, unknown> = {}, timeout = 35000): Promise<T> {
    const child = this.connect(); const sequence = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(sequence); reject(new Error(`主机 ${this.host.id} 请求超时；执行结果需重新查询。`)); this.close(); }, timeout);
      this.pending.set(sequence, {resolve, reject, timer});
      child.stdin.write(JSON.stringify({sequence, action, params}) + '\n');
    });
  }
  close(): void {
    const child = this.child; this.child = undefined;
    for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(new Error(`主机 ${this.host.id} 连接已关闭。`)); }
    this.pending.clear(); child?.kill();
  }
}
