import type { Service } from '../core/service.js';
import type { TokenUsage } from '../core/types.js';

const count = (value: number | undefined): string => value === undefined ? '未提供' : value.toLocaleString('zh-CN', {maximumFractionDigits: 0});
export function tokenSummary(value?: TokenUsage): string {
  if (!value || !Object.values(value).some(n => typeof n === 'number')) return '暂无采集数据';
  return [`输入 ${count(value.inputTokens)}`, `输出 ${count(value.outputTokens)}`, `缓存读取 ${count(value.cachedInputTokens)}`, `缓存写入 ${count(value.cacheWriteTokens)}`, value.reasoningTokens !== undefined ? `思考 ${count(value.reasoningTokens)}` : undefined, value.costUsd !== undefined ? `费用估算 $${value.costUsd.toFixed(6)}` : '费用未提供'].filter(Boolean).join(' · ');
}
export function formatModel(info: Awaited<ReturnType<Service['modelInfo']>>, list = false): string {
  const {agent, catalog} = info;
  const settings = agent.settings ?? {};
  const model = catalog.models.find(m => m.id === (settings.model ?? agent.observedSettings?.model ?? catalog.defaults.model));
  return [`**${agent.name} · 模型设置**`, `后续新任务：${settings.model ?? '沿用原生会话/后端默认'} · ${settings.effort ?? '默认强度/变体'}`,
    `最近实际使用：${agent.observedSettings?.model ?? '尚未取得'}${agent.observedSettings?.effort ? ' · ' + agent.observedSettings.effort : ''}`,
    `后端默认：${catalog.defaults.model ?? '未提供'}`, `可选强度/变体：${model?.efforts.join('、') || '无'}`,
    '设置只用于之后提交的新任务，正在执行和已排队任务保留原设置。',
    list ? '\n' + catalog.models.map(m => `- \`${m.id}\`：${m.name}${m.efforts.length ? ' · ' + m.efforts.join('/') : ''}`).join('\n') : '',
  ].filter(Boolean).join('\n');
}
export function formatUsage(report: Awaited<ReturnType<Service['usage']>>): string {
  const {agent, latest, session, quota} = report;
  const lines = [`**${agent.name} · 用量**`, `模型：${latest?.settings?.model ?? session?.model ?? agent.observedSettings?.model ?? '尚未取得'}`,
    `\n**${latest ? '任务 #' + latest.number : '本轮'}**`, tokenSummary(latest?.usage?.turn),
    '\n**原生会话累计**', tokenSummary(session?.session),
    `\n**CodeOrbit 已采集 ${report.recordedRuns}/${report.totalRuns} 轮**`, tokenSummary(report.recordedTotals),
    '未采集的历史不按零计算；原生累计与本地累计不要相加。',
    '\n**上下文**', session?.contextTokens === undefined ? '当前占用未提供' : `${count(session.contextTokens)} Token${session.contextWindow ? ` / ${count(session.contextWindow)}（${(session.contextTokens / session.contextWindow * 100).toFixed(1)}%）` : ''}`,
    '\n**账号配额**'];
  if (!quota?.windows.length) lines.push(quota?.note ?? '当前后端未提供可查询的配额。');
  else {
    for (const window of quota.windows) lines.push(`- ${window.name}：${window.usedPercent === undefined ? '' : `已用 ${window.usedPercent.toFixed(1)}%`}${window.limitUsd === undefined ? '' : ` 已用 $${window.usedUsd ?? 0} / $${window.limitUsd}`}${window.status ? ' · ' + window.status : ''}${window.resetsAt ? ' · 重置 ' + new Date(window.resetsAt).toLocaleString('zh-CN') : ''}`);
    if (quota.note) lines.push(quota.note);
  }
  if (quota) lines.push(`额度查询时间：${new Date(quota.observedAt).toLocaleString('zh-CN')}`);
  if (session) lines.push(`用量采样时间：${new Date(session.observedAt).toLocaleString('zh-CN')}`);
  if (report.inspectionError) lines.push(`原生查询失败，以上保留已保存数据：${report.inspectionError}`);
  lines.push('\nToken 采用各后端口径；缓存与思考项可能已包含在输入/输出中。费用为后端估算，不是订阅账单。');
  return lines.join('\n');
}
