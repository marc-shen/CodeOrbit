import { appendFileSync, existsSync, renameSync, statSync } from 'node:fs';

// Retain the newest two segments of each task log. Record boundaries are kept
// intact so events can be replayed after IPC disconnects.
export function appendLog(path: string, data: string | Buffer, limit: number): void {
  const bytes = Buffer.byteLength(data);
  const size = existsSync(path) ? statSync(path).size : 0;
  if (size && size + bytes > limit) renameSync(path, path + '.1');
  appendFileSync(path, data, {mode: 0o600});
}
