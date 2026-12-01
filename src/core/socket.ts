import {createHash} from 'node:crypto';
import {existsSync, realpathSync, lstatSync, mkdirSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';

// sockaddr_un has a small byte limit on both platforms. Keep long state paths
// usable without putting a publicly accessible control socket in /tmp.
export function socketPath(dataDir: string): string {
  const directory = existsSync(dataDir) ? realpathSync(dataDir) : resolve(dataDir);
  const direct = join(directory, 'control.sock');
  if (Buffer.byteLength(direct) <= 100) return direct;
  const hash = createHash('sha256').update(directory).digest('hex').slice(0, 24);
  return join('/tmp', `codeorbit-${process.getuid!()}`, hash + '.sock');
}
export function prepareSocketDirectory(dataDir: string): void {
  const directory = dirname(socketPath(dataDir));
  const data = realpathSync(dataDir);
  if (directory === data) return;
  try { mkdirSync(directory, {mode: 0o700}); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid!() || (stat.mode & 0o777) !== 0o700) throw new Error('临时 socket 目录必须属于当前用户且权限为 0700。');
}
