#!/usr/bin/env node
import { Command } from 'commander';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { openSync, closeSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, prepareDirectory, configFilePath } from '../config/index.js';
import { call } from '../api.js';
import { startApp } from '../app.js';
import { errorMessage, sleep } from '../core/util.js';
import { finishedStates, type Run, type Permission } from '../core/types.js';
import { inspectDiscord } from '../bot/diagnostics.js';
import { formatModel, formatUsage } from '../bot/management-format.js';
import type { Service } from '../core/service.js';
import { createInterface } from 'node:readline';
import { SessionBusyError } from '../core/errors.js';
import { SubmissionRejectedError } from '../hosts/protocol.js';
import { ServiceManager, makeService, readService } from '../service/manager.js';

const program = new Command().name('codeorbit').description('通过 Discord 和本机 CLI 操作 coding agents').version('0.1.0')
  .option('--config <path>', '配置文件路径').option('--env-file <path>', '显式加载的环境文件').option('--data-dir <path>', '状态目录').option('--json', 'JSON 输出').option('--request-id <id>', '用于提交去重的请求 ID');

function config() { const options = program.opts(); return loadConfig(options.config, options.dataDir, options.envFile); }
function print(value: unknown): void { process.stdout.write((typeof value === 'string' && !program.opts().json ? value : JSON.stringify(value, null, 2)) + '\n'); }
function rpc<T = unknown>(action: string, params: Record<string, unknown> = {}): Promise<T> { return call<T>(config().dataDir, action, params, program.opts().requestId); }

async function watch(run: Run): Promise<void> {
  let previous = '';
  const shown = new Set<string>();
  for (;;) {
    const current = await rpc<Run>('run', {run: run.id});
    if (!program.opts().json && current.output !== previous) {
      process.stdout.write(current.output.startsWith(previous) ? current.output.slice(previous.length) : '\n' + current.output);
      previous = current.output;
    }
    if (current.state === 'waiting_permission') {
      const permissions = await rpc<Permission[]>('permissions');
      for (const permission of permissions.filter(p => p.runId === run.id && !shown.has(p.id))) {
        shown.add(permission.id);
        process.stderr.write(`\n${permission.description}\ncodeorbit approve ${permission.id} <${permission.choices.map(c => c.id).join('|')}>\n`);
      }
    }
    if (finishedStates.has(current.state) && !current.holdsSlot) {
      if (program.opts().json) print(current);
      else { process.stdout.write(`\n任务 ${current.id} ${current.state}\n`); if (current.error) process.stderr.write(current.error + '\n'); }
      if (current.state !== 'succeeded') process.exitCode = current.exitCode && current.exitCode > 0 ? current.exitCode : 1;
      return;
    }
    await sleep(500);
  }
}

program.command('start').description('启动服务').option('--local', '仅启动本机服务').option('--worker', '仅作为执行节点，不连接 Discord').option('--daemon', '后台运行').option('--foreground', '前台运行')
  .action(async options => {
    const cfg = config();
    if (options.worker) { cfg.role = 'worker'; cfg.discord.enabled = false; }
    if (options.local) cfg.discord.enabled = false;
    if (!options.daemon) { await startApp(cfg); return; }
    const installed = readService(cfg.dataDir);
    if (installed) {
      if (options.worker || options.local && !installed.local) throw new Error('已安装的服务使用保存的运行模式，请重新安装服务来更改模式。');
      const manager = new ServiceManager(); await manager.start(installed); print(await manager.status(installed)); return;
    }
    let active = false;
    try { await call(cfg.dataDir, 'status'); active = true; } catch { /* Start only when there is no service. */ }
    if (active) throw new Error('该状态目录的 CodeOrbit 服务已经运行。');
    prepareDirectory(cfg);
    const log = openSync(join(cfg.dataDir, 'service.log'), 'a', 0o600);
    const args = [...process.execArgv, fileURLToPath(import.meta.url), '--data-dir', cfg.dataDir];
    if (program.opts().config) args.push('--config', program.opts().config);
    if (program.opts().envFile) args.push('--env-file', program.opts().envFile);
    args.push('start', '--foreground');
    if (options.local) args.push('--local');
    if (options.worker) args.push('--worker');
    const child = spawn(process.execPath, args, {detached: true, stdio: ['ignore', log, log]});
    closeSync(log);
    child.unref();
    for (let attempt = 0; attempt < 200; attempt++) {
      await sleep(300);
      if (child.exitCode !== null || child.signalCode) throw new Error(`服务启动失败，请查看 ${join(cfg.dataDir, 'service.log')}`);
      try { await call(cfg.dataDir, 'status'); print({started: true, pid: child.pid, log: join(cfg.dataDir, 'service.log')}); return; } catch { /* Wait for the control socket. */ }
    }
    throw new Error(`服务启动尚未确认，请查看 ${join(cfg.dataDir, 'service.log')}`);
  });
program.command('stop').description('结束服务并取消活动任务').action(async () => print(await rpc('shutdown')));
program.command('status').option('--channel <id>').action(async options => print(await rpc('status', {channel: options.channel})));
const serviceProgram = program.command('service').description('管理 macOS launchd / Linux systemd 用户服务');
serviceProgram.command('install').description('安装登录自启与异常退出重启').option('--start', '安装后启动；空闲时接管已有后台进程').option('--local', '不连接 Discord').action(async options => {
  const cfg = config(), global = program.opts(), manager = new ServiceManager();
  const spec = makeService(cfg, {configFile: configFilePath(global.config, global.dataDir), envFile: global.envFile, local: options.local});
  await manager.install(spec); if (options.start) await manager.start(spec);
  print(await manager.status(spec));
});
for (const action of ['start', 'stop', 'restart', 'status', 'uninstall'] as const) serviceProgram.command(action).action(async () => {
  const cfg = config(), spec = readService(cfg.dataDir), manager = new ServiceManager();
  if (!spec) { if (action === 'status') { print({installed: false}); return; } throw new Error('尚未安装服务，请先运行 service install。'); }
  if (action === 'status') { print(await manager.status(spec)); return; }
  if (action === 'restart') { await manager.stop(spec); await manager.start(spec); }
  else await manager[action](spec);
  print(action === 'uninstall' ? {installed: false, dataPreserved: true} : await manager.status(spec));
});
program.command('bind').requiredOption('--channel <id>').option('--guild <id>').requiredOption('--host <name>', '当前设备的名称或完整 ID，必须显式指定').argument('<path>').action(async (path, options) => print(await rpc('bind', {...options, path})));
const hostProgram = program.command('host').description('查看当前设备的名称、身份与状态');
hostProgram.command('list').action(async () => print(await rpc('host.list')));
hostProgram.command('check').argument('[host]').action(async host => print(await rpc('host.check', {host})));
hostProgram.command('add', {hidden: true}).argument('<id>').requiredOption('--ssh <alias>', '旧版 SSH 别名或 user@host').requiredOption('--directory <path>', '远端 CodeOrbit 安装目录').requiredOption('--worker-data-dir <path>', '远端 worker 状态目录').option('--node <path>', '远端 node 可执行文件', 'node').action(async (id, options) => print(await rpc('host.add', {...options, id, dataDir: options.workerDataDir})));
program.command('unbind').requiredOption('--channel <id>').action(async options => print(await rpc('unbind', options)));
program.command('agents').requiredOption('--channel <id>').action(async options => print(await rpc('agents', options)));
const agentProgram = program.command('agent');
agentProgram.command('start').requiredOption('--channel <id>').requiredOption('--type <backend>').option('--name <name>').option('--resume <id>').option('--permission <mode>', 'yolo | approval | read-only | unattended（Codex 自动模式）').action(async options => print(await rpc('agent.start', {...options, backend: options.type})));
const taskProgram = program.command('task').description('持久化后台任务及定时计划（Codex）');
taskProgram.command('create').requiredOption('--channel <id>').requiredOption('--name <name>').option('--prompt <text>').option('--prompt-file <path>')
  .option('--cron <expression>', '五字段 cron：结果发布时间').option('--timezone <zone>', 'IANA 时区', 'Asia/Shanghai')
  .option('--lead-minutes <minutes>', '提前准备时间', '0').option('--timeout-minutes <minutes>', '含排队的最长执行时间', '60')
  .option('--retries <count>', '失败重试次数，默认不自动重复执行', '0').option('--permission <mode>')
  .option('--report', '完整报告，不附加成功状态和耗时').option('--forum <id>', '已绑定同项目的论坛频道')
  .option('--forum-title <template>', '论坛标题，支持 {date}、{name}', '{date} · 每日导读').option('--archive-days <days>', '发帖后归档天数', '7')
  .action(async o => {
    if (Boolean(o.prompt) === Boolean(o.promptFile)) throw new Error('请选择 --prompt 或 --prompt-file。');
    print(await rpc('task.create', {channel: o.channel, task: {name: o.name, prompt: o.promptFile ? readFileSync(o.promptFile, 'utf8') : o.prompt,
      cron: o.cron, timezone: o.timezone, leadMinutes: Number(o.leadMinutes), timeoutMinutes: Number(o.timeoutMinutes), retries: Number(o.retries), permission: o.permission,
      presentation: o.report ? 'report' : undefined, forum: o.forum ? {channelId: o.forum, titleTemplate: o.forumTitle, archiveAfterDays: Number(o.archiveDays)} : undefined}}));
  });
taskProgram.command('list').requiredOption('--channel <id>').action(async o => print(await rpc('task.list', o)));
taskProgram.command('status').requiredOption('--channel <id>').argument('<task>').action(async (task, o) => print(await rpc('task.status', {...o, task})));
taskProgram.command('update').requiredOption('--channel <id>').requiredOption('--file <path>', 'JSON 配置补丁').argument('<task>').action(async (task, o) => print(await rpc('task.update', {channel: o.channel, task, patch: JSON.parse(readFileSync(o.file, 'utf8'))})));
taskProgram.command('run').requiredOption('--channel <id>').argument('<task>').action(async (task, o) => print(await rpc('task.run', {...o, task})));
for (const control of ['pause', 'resume', 'delete', 'cancel']) taskProgram.command(control).requiredOption('--channel <id>').argument('<task>').action(async (task, o) => print(await rpc('task.control', {...o, task, control})));
agentProgram.command('commands').requiredOption('--channel <id>').option('--agent <name>').action(async options => print(await rpc('agent.commands', options)));
agentProgram.command('command').requiredOption('--channel <id>').option('--agent <name>').option('--args <text>', '原生命令参数').option('--wait').argument('<name>').action(async (name, options) => {
  const run = await rpc<Run>('agent.command', {...options, name, arguments: options.args}); if (options.wait) await watch(run); else print(run);
});
program.command('model').requiredOption('--channel <id>').option('--agent <name>').option('--set <model>').option('--effort <level>').option('--reset').option('--list').option('--refresh').action(async options => {
  if (options.set || options.effort || options.reset) await rpc('model.set', {...options, model: options.set});
  const info = await rpc<Awaited<ReturnType<Service['modelInfo']>>>('model', options); print(program.opts().json ? info : formatModel(info, options.list));
});
program.command('usage').requiredOption('--channel <id>').option('--agent <name>').option('--run <id>').action(async options => {
  const info = await rpc<Awaited<ReturnType<Service['usage']>>>('usage', options); print(program.opts().json ? info : formatUsage(info));
});
program.command('switch').requiredOption('--channel <id>').argument('<agent>').action(async (agent, options) => print(await rpc('switch', {...options, agent})));
program.command('concurrency').requiredOption('--channel <id>').argument('<mode>').action(async (mode, options) => print(await rpc('concurrency', {...options, mode})));
program.command('sessions').requiredOption('--path <path>').requiredOption('--type <backend>').option('--host <name>').option('--cursor <cursor>').action(async options => print(await rpc('sessions', {...options, backend: options.type})));
program.command('send').requiredOption('--channel <id>').option('--agent <name>').option('--wait').argument('<text>').action(async (text, options) => {
  const run = await rpc<Run>('send', {...options, text});
  if (options.wait) await watch(run); else print(run);
});
program.command('file').description('将绑定主机上的文件作为 Discord 附件发送').requiredOption('--channel <id>').option('--wait').argument('<path>').action(async (path, options) => {
  const run = await rpc<Run>('file', {...options, path}); if (options.wait) await watch(run); else print(run);
});
program.command('sh').option('--path <path>').option('--channel <id>').option('--host <name>').option('--detach').argument('<command>').action(async (command, options) => {
  const run = await rpc<Run>('sh', {...options, command});
  if (options.detach) print(run); else await watch(run);
});
program.command('run').argument('<run>').option('--wait').action(async (run, options) => { const value = await rpc<Run>('run', {run}); if (options.wait) await watch(value); else print(value); });
program.command('cancel').option('--run <id>').option('--channel <id>').option('--agent <name>').option('--all').action(async options => print(await rpc('cancel', options)));
program.command('permissions').action(async () => print(await rpc('permissions')));
program.command('approve').argument('<permission>').argument('<choice>').action(async (permission, choice) => print(await rpc('approve', {permission, choice})));
program.command('recover').option('--run <id>').action(async options => print(await rpc('recover', options)));
program.command('withdraw').argument('<run>').action(async run => print(await rpc('withdraw', {run})));
program.command('retry-delivery').argument('<run>').action(async run => print(await rpc('retry-delivery', {run})));
program.command('doctor').option('--discord', '在线验证 Discord 配置与邀请状态').action(async options => {
  const cfg = config();
  const execute = promisify(execFile);
  const results = await Promise.all(['codex', 'opencode', 'claude'].map(async name => {
    const command = cfg[name as 'codex' | 'opencode' | 'claude'].command;
    try { const {stdout} = await execute(command, ['--version'], {timeout: 15000}); return {backend: name, available: true, version: stdout.trim()}; }
    catch (error) { return {backend: name, available: false, error: errorMessage(error)}; }
  }));
  print({node: process.version, dataDir: cfg.dataDir, discord: {enabled: cfg.discord.enabled, tokenPresent: Boolean(cfg.discord.token), guilds: cfg.discord.guildIds.length, allowedUsers: cfg.discord.allowedUserIds.length, ...(options.discord ? await inspectDiscord(cfg.discord) : {})}, backends: results});
});
program.command('init').description('生成本机配置模板').action(() => {
  const cfg = config(); prepareDirectory(cfg);
  const path = join(cfg.dataDir, 'config.json');
  if (existsSync(path)) throw new Error(`配置已经存在 ${path}`);
  writeFileSync(path, JSON.stringify({deviceName: cfg.deviceName ?? 'my-computer', maxConcurrentRuns: 4, parallelLimit: 2, shell: cfg.shell}, null, 2) + '\n', {mode: 0o600});
  print(`已生成 ${path}。Discord Token 使用 DISCORD_BOT_TOKEN 环境变量配置。`);
});

program.command('node-rpc', {hidden: true}).action(async () => {
  const dataDir = config().dataDir;
  const pending = new Set<Promise<void>>();
  for await (const line of createInterface({input: process.stdin})) {
    let input: {sequence: number; action: string; params?: Record<string, unknown>};
    try { input = JSON.parse(line); if (!input.action.startsWith('node.')) throw new Error('仅允许 worker RPC。'); }
    catch { process.stdout.write(JSON.stringify({ok: false, error: '无效的 worker RPC。'}) + '\n'); continue; }
    const work = (async () => {
      try { const result = await call(dataDir, input.action, input.params); process.stdout.write(JSON.stringify({sequence: input.sequence, ok: true, result}) + '\n'); }
      catch (error) { process.stdout.write(JSON.stringify({sequence: input.sequence, ok: false, error: errorMessage(error), notSubmitted: error instanceof SubmissionRejectedError, ...(error instanceof SessionBusyError ? {errorCode: 'session_busy', sessionId: error.sessionId} : {})}) + '\n'); }
    })();
    pending.add(work); void work.finally(() => pending.delete(work));
  }
  await Promise.allSettled(pending);
});
program.parseAsync().catch(error => { process.stderr.write(errorMessage(error) + '\n'); process.exitCode = 1; });
