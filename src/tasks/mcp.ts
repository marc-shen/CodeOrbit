// Narrow stdio MCP bridge. No credentials are returned in tool results.
import { createInterface } from 'node:readline';
import { call } from '../api.js';
import { errorMessage } from '../core/util.js';
import { createHash } from 'node:crypto';

const properties = {
  name: {type: 'string', description: '任务名称'}, prompt: {type: 'string', description: '完整执行说明、交付物和需要的项目内文件路径'},
  cron: {type: 'string', description: '五字段 cron，表示结果发布时间，例如 30 10 * * *'},
  timezone: {type: 'string', description: 'IANA 时区，默认 Asia/Shanghai'},
  leadMinutes: {type: 'integer', minimum: 0, maximum: 180, description: '提前准备分钟数；0 表示到点开始'},
  timeoutMinutes: {type: 'integer', minimum: 1, maximum: 240}, retries: {type: 'integer', minimum: 0, maximum: 2},
  presentation: {type: 'string', enum: ['report'], description: '完整报告排版；成功时不附加运行状态或耗时'},
  forum: {type: ['object', 'null'], description: '用户明确要求时投递到同服务器、同项目已绑定的论坛；null 恢复原频道',
    properties: {channelId: {type: 'string'}, titleTemplate: {type: 'string', description: '标题，可使用 {date} 和 {name}'},
      archiveAfterDays: {type: 'integer', minimum: 1, maximum: 365}}, required: ['channelId'], additionalProperties: false},
};
const tool = (name: string, description: string, props: object, required: string[] = []) => ({name, description, inputSchema: {type: 'object', properties: props, required, additionalProperties: false}});
const {cron, ...immediate} = properties;
const tools = [
  tool('task_submit', '提交独立后台 Codex 任务并立即返回。不要等待：父任务退出后子任务才可能获得串行队列名额。结果自动返回本频道。', immediate, ['name', 'prompt']),
  tool('schedule_create', '仅在用户明确请求重复/定时工作时创建持久化计划。父会话关闭后继续有效。每次运行新建会话，结果由系统投递。', properties, ['name', 'prompt', 'cron']),
  tool('task_list', '列出当前频道的后台任务和计划。', {}),
  tool('task_status', '查询任务状态和最近执行/投递记录。', {taskId: {type: 'string'}}, ['taskId']),
  tool('schedule_update', '按用户要求更新计划，正在执行的轮次保留原配置。', {taskId: {type: 'string'}, ...properties}, ['taskId']),
  ...['task_cancel', 'schedule_pause', 'schedule_resume', 'schedule_delete'].map(name => tool(name,
    name === 'task_cancel' ? '取消当前执行，保留后续定时计划。' : name === 'schedule_delete' ? '删除后续计划，当前执行保留；取消当前执行请另用 task_cancel。' : '按用户要求暂停或恢复后续计划。', {taskId: {type: 'string'}}, ['taskId'])),
];
const output = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n');
const lines = createInterface({input: process.stdin, crlfDelay: Infinity});
for await (const line of lines) {
  let message: {id?: string | number; method: string; params?: any};
  try { message = JSON.parse(line); } catch { output({jsonrpc: '2.0', id: null, error: {code: -32700, message: 'Invalid JSON'}}); continue; }
  if (message.id === undefined) continue;
  try {
    let result: unknown;
    if (message.method === 'initialize') result = {protocolVersion: '2024-11-05', capabilities: {tools: {}}, serverInfo: {name: 'codeorbit-tasks', version: '0.1.0'}};
    else if (message.method === 'ping') result = {};
    else if (message.method === 'tools/list') result = {tools};
    else if (message.method === 'tools/call') {
      if (!tools.some(t => t.name === message.params?.name)) throw new Error('Unknown tool');
      try {
        const value = await call(process.env.CODEORBIT_TASK_DATA!, 'task.tool', {runId: process.env.CODEORBIT_TASK_RUN, token: process.env.CODEORBIT_TASK_TOKEN,
          tool: message.params.name, arguments: message.params.arguments ?? {}},
          createHash('sha256').update(JSON.stringify([process.env.CODEORBIT_TASK_RUN, message.id, message.params])).digest('hex'));
        result = {content: [{type: 'text', text: JSON.stringify(value)}]};
      } catch (e) { result = {isError: true, content: [{type: 'text', text: errorMessage(e)}]}; }
    } else { output({jsonrpc: '2.0', id: message.id, error: {code: -32601, message: 'Unknown method'}}); continue; }
    output({jsonrpc: '2.0', id: message.id, result});
  } catch (e) { output({jsonrpc: '2.0', id: message.id, error: {code: -32602, message: errorMessage(e)}}); }
}
