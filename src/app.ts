import { openSync, writeFileSync, readFileSync, unlinkSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from './store/store.js';
import { Service } from './core/service.js';
import { DiscordBot } from './bot/discord.js';
import { prepareDirectory, type Config } from './config/index.js';
import { processIdentity } from './execution/process.js';
import { listen } from './api.js';
import { errorMessage, deferred, sleep } from './core/util.js';

async function lock(config: Config): Promise<() => void> {
  const path = join(config.dataDir, 'service.lock');
  const identity = await processIdentity(process.pid);
  if (!identity) throw new Error('无法确认服务进程身份。');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, 'wx', 0o600);
      writeFileSync(fd, JSON.stringify({pid: process.pid, identity}));
      closeSync(fd);
      return () => { try { unlinkSync(path); } catch { /* Already released. */ } };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      await sleep(100);
      let existing: {pid: number; identity: string};
      try { existing = JSON.parse(readFileSync(path, 'utf8')) as typeof existing; }
      catch { throw new Error('服务锁内容不完整，请确认没有服务运行后清理 service.lock。'); }
      if (existing.identity && await processIdentity(existing.pid) === existing.identity) throw new Error(`CodeOrbit 服务已经运行，PID ${existing.pid}。`);
      unlinkSync(path);
    }
  }
  throw new Error('无法取得服务锁。');
}

export async function startApp(config: Config): Promise<void> {
  if (config.role === 'worker') config.discord.enabled = false;
  prepareDirectory(config);
  const release = await lock(config);
  let store: Store;
  try { store = new Store(join(config.dataDir, 'state.sqlite')); } catch (error) { release(); throw error; }
  const service = new Service(config, store);
  const completion = deferred<void>();
  let closing = false;
  let bot: DiscordBot | undefined;
  let server: Awaited<ReturnType<typeof listen>> | undefined;
  service.on('fault', error => process.stderr.write(JSON.stringify({level: 'error', message: errorMessage(error), time: new Date().toISOString()}) + '\n'));
  const close = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    bot?.stopReceiving();
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    try { await service.close(); await bot?.close(); }
    finally { store.close(); release(); completion.resolve(); }
  };
  process.once('SIGINT', () => void close());
  process.once('SIGTERM', () => void close());
  try {
    if (config.discord.enabled) bot = new DiscordBot(service);
    await service.start();
    if (bot) await bot.start();
    server = await listen(service, () => void close());
    process.stdout.write(JSON.stringify({event: 'ready', pid: process.pid, dataDir: config.dataDir, discord: config.discord.enabled}) + '\n');
    await completion.promise;
  } catch (error) { await close(); throw error; }
}
