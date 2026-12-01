import { realpath, stat, access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { expandPath } from '../config/index.js';

export const id = (): string => randomUUID();
export const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);
export const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

export async function projectPath(input: string): Promise<string> {
  if (!input.startsWith('/') && !input.startsWith('~/') && input !== '~') throw new Error('项目路径需要绝对路径或 ~/ 路径。');
  const path = await realpath(expandPath(input));
  if (!(await stat(path)).isDirectory()) throw new Error('项目路径需要指向目录。');
  await access(path, constants.R_OK | constants.X_OK);
  return path;
}

export function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return {promise, resolve, reject};
}

export class SerialQueue {
  private chains = new Map<string, Promise<unknown>>();
  run<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(key) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(operation);
    this.chains.set(key, next);
    void next.finally(() => { if (this.chains.get(key) === next) this.chains.delete(key); }).catch(() => {});
    return next;
  }
  async drain(): Promise<void> {
    while (this.chains.size) await Promise.allSettled([...this.chains.values()]);
  }
}
