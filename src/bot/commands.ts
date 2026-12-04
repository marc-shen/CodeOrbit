import { SlashCommandBuilder } from 'discord.js';

const types = [{name: 'Codex', value: 'codex'}, {name: 'OpenCode', value: 'opencode'}, {name: 'Claude Code', value: 'claude'}];
export const commands = [
  new SlashCommandBuilder().setName('project').setDescription('项目目录与执行设置')
    .addSubcommand(c => c.setName('bind').setDescription('绑定当前频道的设备和目录').addStringOption(o => o.setName('host').setDescription('必填设备名，例如 mac、studio；或完整设备 ID').setRequired(true)).addStringOption(o => o.setName('path').setDescription('该设备上的绝对路径或 ~/ 路径').setRequired(true)))
    .addSubcommand(c => c.setName('show').setDescription('查看当前项目'))
    .addSubcommand(c => c.setName('unbind').setDescription('解除当前频道绑定'))
    .addSubcommand(c => c.setName('concurrency').setDescription('设置当前目录的任务并发').addStringOption(o => o.setName('mode').setDescription('执行方式').setRequired(true).addChoices({name: '串行', value: 'serial'}, {name: '并行', value: 'parallel'}))),
  new SlashCommandBuilder().setName('host').setDescription('查看当前频道绑定的设备'),
  new SlashCommandBuilder().setName('task').setDescription('后台任务与定时计划（Codex）')
    .addSubcommand(c => c.setName('create').setDescription('新建后台任务或定时计划')
      .addStringOption(o => o.setName('name').setDescription('名称').setRequired(true))
      .addStringOption(o => o.setName('prompt').setDescription('执行说明').setRequired(true))
      .addStringOption(o => o.setName('cron').setDescription('五字段 cron，结果发布时间；留空立即执行'))
      .addStringOption(o => o.setName('timezone').setDescription('IANA 时区，默认 Asia/Shanghai'))
      .addIntegerOption(o => o.setName('lead').setDescription('提前准备分钟数').setMinValue(0).setMaxValue(180)))
    .addSubcommand(c => c.setName('list').setDescription('列出当前频道计划'))
    .addSubcommand(c => c.setName('status').setDescription('查看执行与投递记录').addStringOption(o => o.setName('id').setDescription('任务 ID').setRequired(true)))
    .addSubcommand(c => c.setName('run').setDescription('立即执行一次').addStringOption(o => o.setName('id').setDescription('任务 ID').setRequired(true)))
    .addSubcommand(c => c.setName('pause').setDescription('暂停后续计划').addStringOption(o => o.setName('id').setDescription('任务 ID').setRequired(true)))
    .addSubcommand(c => c.setName('resume').setDescription('恢复后续计划').addStringOption(o => o.setName('id').setDescription('任务 ID').setRequired(true)))
    .addSubcommand(c => c.setName('delete').setDescription('删除后续计划，当前轮次保留').addStringOption(o => o.setName('id').setDescription('任务 ID').setRequired(true)))
    .addSubcommand(c => c.setName('cancel').setDescription('取消当前执行，保留定时计划').addStringOption(o => o.setName('id').setDescription('任务 ID').setRequired(true))),
  new SlashCommandBuilder().setName('agent').setDescription('管理 agent 实例')
    .addSubcommand(c => c.setName('start').setDescription('开启独立会话').addStringOption(o => o.setName('type').setDescription('工具类型').setRequired(true).addChoices(...types)).addStringOption(o => o.setName('name').setDescription('实例名字，例如 实现').setMaxLength(70)).addStringOption(o => o.setName('permission').setDescription('实例权限，默认只读').addChoices({name: 'YOLO · 全部权限', value: 'yolo'}, {name: '审批 · 按需授权', value: 'approval'}, {name: '只读 · 不允许修改', value: 'read-only'}, {name: '自动 · 工作区写入和联网（Codex）', value: 'unattended'})))
    .addSubcommand(c => c.setName('list').setDescription('查看当前项目中的实例'))
    .addSubcommand(c => c.setName('commands').setDescription('列出可执行的原生命令').addStringOption(o => o.setName('agent').setDescription('实例，留空为默认').setAutocomplete(true)))
    .addSubcommand(c => c.setName('command').setDescription('在指定实例中执行原生命令').addStringOption(o => o.setName('name').setDescription('命令名，例如 compact；用 commands 查看完整列表').setRequired(true).setAutocomplete(true)).addStringOption(o => o.setName('arguments').setDescription('原生命令参数')).addStringOption(o => o.setName('agent').setDescription('实例，留空为默认').setAutocomplete(true))),
  new SlashCommandBuilder().setName('model').setDescription('查看或设置实例的模型与思考强度')
    .addStringOption(o => o.setName('agent').setDescription('实例，留空为默认').setAutocomplete(true))
    .addStringOption(o => o.setName('name').setDescription('模型 ID，留空打开模型选择器').setAutocomplete(true))
    .addStringOption(o => o.setName('effort').setDescription('思考强度或模型变体，default 为默认').setAutocomplete(true))
    .addBooleanOption(o => o.setName('reset').setDescription('重置为当前后端默认模型')),
  new SlashCommandBuilder().setName('usage').setDescription('查看任务用量、上下文和账号配额')
    .addStringOption(o => o.setName('agent').setDescription('实例，留空为默认').setAutocomplete(true))
    .addStringOption(o => o.setName('run').setDescription('任务编号，留空查看最新一轮')),
  new SlashCommandBuilder().setName('switch').setDescription('选择后续普通消息的默认会话'),
  new SlashCommandBuilder().setName('session').setDescription('本机原生会话历史')
    .addSubcommand(c => c.setName('list').setDescription('列出当前目录的历史会话').addStringOption(o => o.setName('type').setDescription('工具类型').setRequired(true).addChoices(...types))),
  new SlashCommandBuilder().setName('cancel').setDescription('取消指定任务或实例的当前工作')
    .addStringOption(o => o.setName('agent').setDescription('完整实例名').setAutocomplete(true))
    .addStringOption(o => o.setName('run').setDescription('任务编号或完整 ID'))
    .addStringOption(o => o.setName('scope').setDescription('取消范围').addChoices({name: '当前任务', value: 'current'}, {name: '当前及排队任务', value: 'all'})),
  new SlashCommandBuilder().setName('file').setDescription('将当前项目主机上的文件发送到频道').addStringOption(o => o.setName('path').setDescription('文件路径：相对项目目录、绝对路径或 ~/，单文件上限 10 MiB').setRequired(true)),
  new SlashCommandBuilder().setName('sh').setDescription('在项目目录执行真实 shell 命令').addStringOption(o => o.setName('command').setDescription('完整命令').setRequired(true)),
  new SlashCommandBuilder().setName('status').setDescription('查看项目、默认会话和任务状态'),
  new SlashCommandBuilder().setName('help').setDescription('查看使用方式'),
].map(command => command.toJSON());

export const helpText = [
  '`/task create/list/status/run/pause/resume/delete/cancel` 管理后台任务；Codex 自动模式也支持自然语言委派。',
  '`/project bind host:studio path:...` 绑定指定设备上的项目，host 必填。',
  '所有设备直接连接 Discord；未绑定频道和非所属设备保持静默。',
  '`/host` 查看当前频道所属设备。',
  '`/agent start` 开启 Codex、OpenCode 或 Claude 会话；permission 可选 YOLO / 审批 / 只读（默认）。',
  '`/switch` 选择普通消息的默认会话。',
  '`codex-实现> 内容` 或回复该实例的消息，临时指定这一条输入。',
  '`/session list` 查找本机原生历史，并选择继续。',
  '`/sh` 执行命令，`/cancel` 停止工作。',
  '`/file path:...` 将项目主机上的文件发送到频道；也可在对话中让 AI 回传文件。',
  '直接上传附件给 agent：每条最多 5 个、每个 10 MiB；支持正文点名、回复和纯附件消息。',
  '`/status` 查看任务与恢复入口。',
  '`/model` 选择模型；`effort` 设置思考强度/变体，新提交任务生效。',
  '`/usage` 查看用量、上下文和后端提供的账号额度。',
  '`/agent commands` 列出原生命令，`/agent command` 排队执行。',
].join('\n');
