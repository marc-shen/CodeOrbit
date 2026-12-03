import { permissionLabel } from '../core/permissions.js';
import { extractFileRequests } from '../core/files.js';
import type { Agent, Permission, Run } from '../core/types.js';
import { finishedStates } from '../core/types.js';
import { discordMarkdown } from './markdown.js';
import { tokenSummary } from './management-format.js';

export const stateLabels: Record<Run['state'], string> = {
  queued: '排队中', starting: '正在启动', running: '正在运行', waiting_permission: '等待你的选择', cancelling: '正在取消', succeeded: '已完成', failed: '执行失败', cancelled: '已取消', interrupted: '执行中断，请核对',
};
const stateIcons: Record<Run['state'], string> = {queued: '🕓', starting: '⏳', running: '⏳', waiting_permission: '🙋', cancelling: '⏹️', succeeded: '✅', failed: '❌', cancelled: '⏹️', interrupted: '⚠️'};

function elapsed(run: Run): string {
  const seconds = Math.max(0, Math.floor(((run.finishedAt ?? Date.now()) - (run.startedAt ?? run.createdAt)) / 1000));
  return seconds < 60 ? `${seconds} 秒` : seconds < 3600 ? `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒` : `${Math.floor(seconds / 3600)} 小时 ${Math.floor(seconds % 3600 / 60)} 分`;
}

function statusLine(run: Run): string {
  const finishing = finishedStates.has(run.state) && run.holdsSlot;
  const label = finishing ? '正在收尾' : stateLabels[run.state];
  const timing = finishedStates.has(run.state) && !finishing ? '耗时' : run.state === 'queued' ? '已等待' : '已用';
  return `### ${finishing ? '⏳' : stateIcons[run.state]} ${label} · ${timing} ${elapsed(run)}`;
}

const singleLine = (text: string, limit: number): string => text.replace(/[\r\n]+/g, ' ').slice(0, limit);
const inline = (text: string, limit: number): string => '`' + singleLine(text, limit).replaceAll('`', 'ˋ') + '`';

export function splitText(text: string, limit = 1750): string[] {
  const parts: string[] = [];
  let remaining = text;
  let fence: string | undefined;
  while (remaining.length) {
    const prefix = fence !== undefined ? `\`\`\`${fence}\n` : '';
    const budget = limit - prefix.length - 5;
    let end = Math.min(budget, remaining.length);
    if (end < remaining.length) {
      const newline = remaining.lastIndexOf('\n', end);
      if (newline > end / 2) end = newline + 1;
      if (/[\uD800-\uDBFF]/.test(remaining[end - 1] ?? '')) end--;
    }
    const chunk = remaining.slice(0, end);
    for (const match of chunk.matchAll(/^```([^\n]*)/gm)) fence = fence === undefined ? (match[1] ?? '').slice(0, 80) : undefined;
    parts.push(prefix + chunk + (fence !== undefined ? '\n```' : ''));
    remaining = remaining.slice(end);
  }
  return parts.length ? parts : [''];
}

export function messagePrefix(run: Run, agent: Agent | undefined, part: number): string {
  if (run.presentation === 'report') return `-# ${singleLine(run.forum?.title ?? '报告', 100)} · 第 ${part + 1} 页`;
  const name = (agent?.name ?? (run.kind === 'file' ? 'file' : 'shell')).replaceAll('`', '');
  return `[${name} · #${run.number}${run.hostId && run.hostId !== 'local' ? ' · ' + run.hostId : ''}${part ? ` · 片段 ${part + 1}` : ''}]`;
}

export function completionPrefix(run: Run, agent?: Agent): string { return messagePrefix(run, agent, 0).slice(0, -1) + ' · 状态]'; }

export function formatCompletion(run: Run, agent?: Agent): string {
  const summary = run.state === 'succeeded' ? '本轮运行已结束，结果见上方。' : run.state === 'cancelled' ? '本轮已停止，已产生的输出和文件更改会保留。' : run.state === 'failed' ? '本轮运行失败，错误详情见上方。' : '本轮执行已中断，请核对状态后继续。';
  const measured = run.usage?.turn && Object.values(run.usage.turn).some(v => typeof v === 'number');
  return `${completionPrefix(run, agent)}\n${statusLine(run)}\n${summary}${measured ? '\n-# ' + tokenSummary(run.usage!.turn) : ''}${run.exitCode !== undefined ? `\n-# 退出码：${run.exitCode}` : ''}`;
}

export function formatRun(run: Run, agent?: Agent, permissions: Permission[] = []): {parts: string[]; attachment?: Buffer} {
  let body = run.deliverFiles && run.kind === 'agent' ? extractFileRequests(run.output).text : run.output;
  if (run.outputTruncated) body = '输出超过预览上限，仅保留末尾内容。原始日志保存在本机任务目录。\n\n' + body;
  if (run.fileErrors?.length) body += '\n\n**部分附件未发送**\n' + run.fileErrors.map(error => '- ' + error).join('\n');
  if (run.error) body += `\n\n${run.error}`;
  const permissionsText = permissions.filter(p => p.state === 'pending').map(p => p.description.slice(0, 5000)).join('\n\n');
  if (permissionsText) body += `\n\n${permissionsText}`;
  const original = body;
  body = run.kind === 'shell' ? '```text\n' + body.replaceAll('```', '``\u200b`') + '\n```' : discordMarkdown(body);
  let attachment: Buffer | undefined;
  if (body.length > 12000 && run.presentation !== 'report') {
    attachment = Buffer.from(original);
    // Keep the beginning so an arbitrary cut cannot begin inside an old fence.
    body = splitText(body, 2500)[0]! + '\n\n完整文本见附件。';
  }
  if (!original.trim()) body = finishedStates.has(run.state) ? (run.files?.length ? '文件已准备，附件见下方。' : '本轮没有文本输出。') : run.state === 'queued' ? '已收到，等待执行。' : run.state === 'waiting_permission' ? '请使用下方按钮确认后继续。' : '已开始处理，结果会持续更新在这里。';
  if (run.presentation === 'report') {
    // Start each paper on a new message; keep whole paragraphs together where
    // possible, while retaining all text and Discord's 2,000-character limit.
    const parts: string[] = [];
    let page = '';
    for (const block of body.split(/\n\n+/)) {
      if (page && (page.length + block.length + 2 > 1750 || /^#{2,3} /.test(block) && !/^## [^\n]+$/.test(page))) { parts.push(...splitText(page, 1750)); page = ''; }
      page += (page ? '\n\n' : '') + block;
    }
    if (page) parts.push(...splitText(page, 1750));
    return {parts: parts.map((p, i) => `${messagePrefix(run, agent, i)}\n${p}`)};
  }
  const detail = [
    `-# 目录：${inline(run.cwd, 240)}`,
    run.kind === 'agent' ? `-# 模型：${inline(run.observedSettings?.model ?? run.settings?.model ?? '后端默认', 100)}${run.observedSettings?.effort ?? run.settings?.effort ? ' · ' + inline(run.observedSettings?.effort ?? run.settings?.effort ?? '', 40) : ''}` : undefined,
    run.kind === 'agent' ? `-# 权限：${permissionLabel(run.permissionMode)}` : undefined,
    run.inputFiles?.length ? `-# 已接收 ${run.inputFiles.length} 个文件：${run.inputFiles.map(file => inline(file.name, 80)).join('、')}` : undefined,
    run.nativeCommand ? `> 原生命令：${inline('/' + run.nativeCommand.name + ' ' + run.nativeCommand.arguments, 500)}` : undefined,
    run.kind === 'shell' ? `> 命令：${inline(run.input, 500)}` : undefined,
    run.activity && !finishedStates.has(run.state) ? `> 最近操作：${inline(run.activity, 240)}` : undefined,
    run.exitCode !== undefined ? `-# 退出码：${run.exitCode}` : undefined,
  ].filter(Boolean).join('\n');
  const text = `${detail}\n\n${body}`;
  return {parts: splitText(text, 1650).map((p, i) => `${messagePrefix(run, agent, i)}\n${statusLine(run)}\n\n${p}`), attachment};
}
