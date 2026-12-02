import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync, chmodSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve, delimiter } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { request } from 'node:http';
import dotenv from 'dotenv';
import { z } from 'zod';
import { call, socketPath } from '../api.js';
import { configFilePath, expandPath, prepareDirectory, type Config } from '../config/index.js';
import { processIdentity } from '../execution/process.js';
import { sleep } from '../core/util.js';

const absolute = z.string().refine(value => isAbsolute(value) && !/[\x00-\x1f\x7f]/.test(value), '需要不含控制字符的绝对路径');
const specSchema = z.object({
  version: z.literal(1), platform: z.enum(['darwin', 'linux']), id: z.string().regex(/^dev\.codeorbit\.[a-f0-9]{12}$/),
  dataDir: absolute, file: absolute, node: absolute, cli: absolute, cwd: absolute, config: absolute, envFile: absolute.optional(),
  searchPath: z.string().refine(v => !/[\x00-\x1f\x7f]/.test(v)), local: z.boolean(), domain: z.string().regex(/^(gui|user)\/\d+$/).optional(),
});
export type ServiceSpec = z.infer<typeof specSchema>;
type Execute = (command: string, args: string[]) => Promise<{stdout: string; stderr: string}>;
const execute: Execute = (command, args) => promisify(execFile)(command, args, {timeout: 65000, maxBuffer: 1024 * 1024});
const xml = (value: string): string => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
const unit = (value: string, command = false): string => '"' + value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%').replaceAll('$', command ? '$$' : '$') + '"';
const logLocation = (s: ServiceSpec): string => s.platform === 'darwin' ? join(s.dataDir, 'service.log') : `journalctl --user -u ${s.id}.service`;
export const serviceRecordPath = (dataDir: string): string => join(dataDir, 'service.json');
export const serviceId = (dataDir: string): string => 'dev.codeorbit.' + createHash('sha256').update(dataDir).digest('hex').slice(0, 12);
const args = (s: ServiceSpec): string[] => [s.cli, '--data-dir', s.dataDir, '--config', s.config, ...(s.envFile ? ['--env-file', s.envFile] : []), 'start', '--foreground', ...(s.local ? ['--local'] : [])];

export function renderService(raw: ServiceSpec): string {
  const s = specSchema.parse(raw);
  if (s.platform === 'darwin') return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${s.id}</string>
<key>ProgramArguments</key><array>${[s.node, ...args(s)].map(a => `<string>${xml(a)}</string>`).join('')}</array>
<key>WorkingDirectory</key><string>${xml(s.cwd)}</string>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(s.searchPath)}</string><key>CODEORBIT_MANAGED_SERVICE</key><string>${s.id}</string></dict>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ThrottleInterval</key><integer>5</integer>
<key>ExitTimeOut</key><integer>60</integer>
<key>Umask</key><integer>63</integer>
<key>StandardOutPath</key><string>${xml(join(s.dataDir, 'service.log'))}</string>
<key>StandardErrorPath</key><string>${xml(join(s.dataDir, 'service.log'))}</string>
</dict></plist>
`;
  return `# Managed by CodeOrbit: ${s.id}
[Unit]
Description=CodeOrbit Discord agent gateway
StartLimitIntervalSec=0

[Service]
Type=exec
WorkingDirectory=${s.cwd.replaceAll('%', '%%')}
ExecStart=${[s.node, ...args(s)].map(a => unit(a, true)).join(' ')}
Environment=${unit('PATH=' + s.searchPath)}
Environment=${unit('CODEORBIT_MANAGED_SERVICE=' + s.id)}
Restart=on-failure
RestartSec=5
TimeoutStopSec=60
KillMode=mixed
UMask=0077
StandardOutput=journal
StandardError=inherit

[Install]
WantedBy=default.target
`;
}

export function readService(dataDir: string): ServiceSpec | undefined {
  const path = serviceRecordPath(dataDir);
  if (!existsSync(path)) return;
  const spec = specSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  if (spec.dataDir !== realpathSync(dataDir) || spec.id !== serviceId(spec.dataDir) || spec.platform !== process.platform) throw new Error('服务安装记录不属于当前设备或目录，请在原设备卸载。');
  return spec;
}

export function makeService(config: Config, options: {configFile?: string; envFile?: string; local?: boolean; platform?: 'darwin' | 'linux'; home?: string} = {}): ServiceSpec {
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin' && platform !== 'linux') throw new Error('服务模式支持 macOS launchd 和 Linux systemd。');
  prepareDirectory(config);
  const dataDir = realpathSync(config.dataDir), id = serviceId(dataDir), home = options.home ?? homedir();
  const cli = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? '../../dist/cli/index.js' : '../cli/index.js', import.meta.url));
  const envFile = options.envFile ?? process.env.CODEORBIT_ENV_FILE ?? (existsSync(resolve('.env')) ? resolve('.env') : undefined);
  const searchPath = [...new Set([dirname(process.execPath), ...(process.env.PATH ?? '').split(delimiter)].filter(p => isAbsolute(p)))].join(delimiter);
  const configPath = configFilePath(options.configFile, config.dataDir);
  const saved = existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) : {};
  const environment = envFile && existsSync(expandPath(envFile)) ? dotenv.parse(readFileSync(expandPath(envFile))) : {};
  if (!options.local && config.discord.enabled && !saved.discord?.token && !environment.DISCORD_BOT_TOKEN && !environment.DISCORD_TOKEN) throw new Error('服务不能继承终端里的临时 Token，请先把 Discord 配置保存到私有环境文件或 config.json。');
  return specSchema.parse({version: 1, platform, id, dataDir, file: platform === 'darwin' ? join(home, 'Library/LaunchAgents', id + '.plist') : join(process.env.XDG_CONFIG_HOME && !options.home ? process.env.XDG_CONFIG_HOME : join(home, '.config'), 'systemd/user', id + '.service'),
    node: process.execPath, cli, cwd: process.cwd(), config: configPath, envFile: envFile ? expandPath(envFile) : undefined, searchPath, local: options.local ?? false});
}

function writePrivate(path: string, content: string): void {
  mkdirSync(dirname(path), {recursive: true}); const temp = path + '.tmp-' + process.pid;
  writeFileSync(temp, content, {mode: 0o600}); chmodSync(temp, 0o600); renameSync(temp, path);
}
const unitName = (s: ServiceSpec): string => s.id + '.service';
const target = (s: ServiceSpec): string => `${s.domain}/${s.id}`;
export function serviceHealth(dataDir: string): Promise<{pid: number; managedService?: string} | undefined> {
  return new Promise(resolve => {
    const req = request({socketPath: socketPath(dataDir), path: '/health', timeout: 1500}, res => {
      let text = ''; res.setEncoding('utf8'); res.on('data', chunk => { text += chunk; });
      res.on('end', () => { try { const value = JSON.parse(text); resolve(value.ok ? value : undefined); } catch { resolve(undefined); } });
    });
    req.on('timeout', () => req.destroy()); req.on('error', () => resolve(undefined)); req.end();
  });
}

export class ServiceManager {
  constructor(private run: Execute = execute) {}
  private async available(s: ServiceSpec): Promise<void> {
    if (s.platform === 'linux') {
      try { await this.run('systemctl', ['--user', 'show-environment']); }
      catch { throw new Error('无法连接 systemd 用户服务。请以登录用户运行；无登录常驻可由管理员执行 loginctl enable-linger 用户名。'); }
    } else {
      const uid = process.getuid!();
      for (const domain of [`gui/${uid}`, `user/${uid}`]) {
        try { await this.run('launchctl', ['print', domain]); s.domain = domain; return; } catch { /* Try the user domain for SSH-only sessions. */ }
      }
      throw new Error('无法连接当前用户的 launchd，请在该用户的登录会话中安装。');
    }
  }
  private async loaded(s: ServiceSpec): Promise<boolean> {
    try {
      if (s.platform === 'darwin') await this.run('launchctl', ['print', target(s)]);
      else { const result = await this.run('systemctl', ['--user', 'is-active', unitName(s)]); return result.stdout.trim() === 'active'; }
      return true;
    } catch { return false; }
  }
  async install(s: ServiceSpec): Promise<void> {
    accessSync(s.node, constants.X_OK); accessSync(s.cli, constants.R_OK);
    if (s.envFile) accessSync(s.envFile, constants.R_OK);
    await this.available(s);
    const old = readService(s.dataDir);
    if (old && await this.loaded(old)) throw new Error('请先运行 service stop，再重新安装或更新服务。');
    if (existsSync(s.file) && !old) throw new Error('目标服务文件已存在但没有本机安装记录，拒绝覆盖。');
    const previousFile = existsSync(s.file) ? readFileSync(s.file, 'utf8') : undefined;
    writePrivate(s.file, renderService(s));
    try {
      if (s.platform === 'darwin') await this.run('plutil', ['-lint', s.file]);
      else {
        await this.run('systemd-analyze', ['--user', 'verify', s.file]);
        await this.run('systemctl', ['--user', 'daemon-reload']);
        await this.run('systemctl', ['--user', 'enable', unitName(s)]);
      }
      writePrivate(serviceRecordPath(s.dataDir), JSON.stringify(s, null, 2) + '\n');
    } catch (error) {
      if (previousFile !== undefined) writePrivate(s.file, previousFile); else unlinkSync(s.file);
      if (s.platform === 'linux') await this.run('systemctl', ['--user', 'daemon-reload']).catch(() => {});
      throw error;
    }
  }
  private async releaseDaemon(s: ServiceSpec): Promise<void> {
    const lock = join(s.dataDir, 'service.lock');
    if (!existsSync(lock)) return;
    const record = JSON.parse(readFileSync(lock, 'utf8')) as {pid: number; identity: string};
    if (!record.identity || await processIdentity(record.pid) !== record.identity) return;
    const db = new DatabaseSync(join(s.dataDir, 'state.sqlite'), {readOnly: true});
    try {
      const rows = (table: string) => db.prepare(`SELECT data FROM ${table}`).all().map(r => JSON.parse(r.data as string));
      if (rows('runs').some(r => r.holdsSlot || r.state === 'queued') || rows('agents').some(a => ['preparing', 'resuming'].includes(a.state)) || rows('outbox').some(o => o.state !== 'sent' || o.revision !== o.sentRevision)) throw new Error('当前服务仍有任务或待投递消息，请空闲后再切换服务模式。');
    } finally { db.close(); }
    await call(s.dataDir, 'shutdown');
    await this.waitStopped(s);
  }
  private async waitStopped(s: ServiceSpec): Promise<void> {
    const deadline = Date.now() + 65000;
    while (existsSync(join(s.dataDir, 'service.lock'))) {
      const record = JSON.parse(readFileSync(join(s.dataDir, 'service.lock'), 'utf8')) as {pid: number; identity: string};
      if (await processIdentity(record.pid) !== record.identity) return;
      if (Date.now() >= deadline) throw new Error('旧服务尚未停止，未启动第二个实例。');
      await sleep(100);
    }
  }
  async start(s: ServiceSpec): Promise<void> {
    await this.available(s);
    const loaded = await this.loaded(s);
    const health = await serviceHealth(s.dataDir);
    if (health && health.managedService !== s.id || !loaded) await this.releaseDaemon(s);
    if (s.platform === 'darwin') {
      await this.run('launchctl', ['enable', target(s)]);
      if (!loaded) await this.run('launchctl', ['bootstrap', s.domain!, s.file]);
      await this.run('launchctl', ['kickstart', target(s)]);
    } else await this.run('systemctl', ['--user', 'start', unitName(s)]);
    writePrivate(serviceRecordPath(s.dataDir), JSON.stringify(s, null, 2) + '\n');
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline) {
      if ((await serviceHealth(s.dataDir))?.managedService === s.id) return;
      await sleep(250);
    }
    throw new Error(`系统服务已启动，但应用尚未就绪，请检查 ${logLocation(s)}。`);
  }
  async stop(s: ServiceSpec): Promise<void> {
    await this.available(s);
    const health = await serviceHealth(s.dataDir);
    if (health && health.managedService !== s.id) throw new Error('当前运行的是手动后台进程，请用 codeorbit stop 关闭，或用 service start 在空闲时接管。');
    if (s.platform === 'darwin') {
      if (await this.loaded(s)) await this.run('launchctl', ['bootout', target(s)]);
      // bootout can return before launchd removes the job. Its old registration
      // may still answer print/kickstart even after the app releases its lock.
      // Wait for removal so a subsequent start performs a fresh bootstrap.
      const deadline = Date.now() + 65000;
      while (await this.loaded(s)) {
        if (Date.now() >= deadline) throw new Error('launchd 尚未卸载旧服务，请稍后重试。');
        await sleep(100);
      }
    }
    else {
      const load = await this.run('systemctl', ['--user', 'show', '--property=LoadState', '--value', unitName(s)]);
      if (load.stdout.trim() !== 'not-found') await this.run('systemctl', ['--user', 'stop', unitName(s)]);
    }
    await this.waitStopped(s);
  }
  async uninstall(s: ServiceSpec): Promise<void> {
    await this.stop(s);
    if (s.platform === 'linux') await this.run('systemctl', ['--user', 'disable', unitName(s)]);
    if (existsSync(s.file)) unlinkSync(s.file);
    if (s.platform === 'linux') await this.run('systemctl', ['--user', 'daemon-reload']);
    unlinkSync(serviceRecordPath(s.dataDir));
  }
  async status(s: ServiceSpec): Promise<unknown> {
    let managerAvailable = true; try { await this.available(s); } catch { managerAvailable = false; }
    const health = await serviceHealth(s.dataDir);
    return {installed: true, platform: s.platform, id: s.id, file: s.file, dataDir: s.dataDir, log: logLocation(s), managerAvailable, loaded: managerAvailable && await this.loaded(s), running: Boolean(health), managed: health?.managedService === s.id, pid: health?.pid};
  }
}
