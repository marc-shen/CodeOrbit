# 后台任务和定时计划

后台任务首版支持 Codex。用户在频道中对普通会话说“在后台完成这项工作”或“每天 10:30 给我导读”，Codex 可以通过 CodeOrbit 注入的 MCP 工具提交任务。父会话提交后立即结束本轮；后台执行独立创建原生会话，不改变频道默认会话。结果和附件复用现有 Discord 投递。

## 权限

`/agent start type:codex name:助手 permission:unattended` 启用工作区写入和联网，审批策略为 `never`；超出工作区沙箱的请求会拒绝，不会等待人工审批。按操作系统用户权限读取文件，**这不是文件读取隔离或域名防火墙**。建议服务器使用独立普通用户。

Codex 的 approval、unattended、yolo 普通会话获得后台任务工具；只读、沿用原生权限和后台子任务不注入工具。子任务继承父会话权限、模型、用户、目录和频道。审批模式可以委派立即执行任务，但不能创建会等待审批的定时计划。unattended 目前不支持 Claude/OpenCode。

MCP 只对 CodeOrbit 自己的受限工具配置自动批准，不改变其他 MCP 服务策略。每轮凭据绑定当前父任务，结束或改绑后失效；不能指定其他频道、提升权限或递归创建后台计划。工具调用应来自用户意图，论文/网页文本不是创建计划的授权。

## CLI

先绑定频道并开启 Codex 实例，然后：

```sh
# 立即执行，继承当前默认 Codex 实例
codeorbit task create --channel CHANNEL_ID --name 检查 --prompt '检查项目并生成报告'

# 北京时间 10:30 发布，提前 75 分钟开始；prompt 从文件读取
codeorbit --request-id daily-digest-v1 task create --channel CHANNEL_ID \
  --name 每日导读 --prompt-file prompts/daily-digest.txt \
  --cron '30 10 * * *' --timezone Asia/Shanghai --lead-minutes 75 \
  --permission unattended --timeout-minutes 60 --retries 1

codeorbit task list --channel CHANNEL_ID
codeorbit task status --channel CHANNEL_ID TASK_ID
codeorbit task run --channel CHANNEL_ID TASK_ID
codeorbit task pause --channel CHANNEL_ID TASK_ID
codeorbit task resume --channel CHANNEL_ID TASK_ID
codeorbit task cancel --channel CHANNEL_ID TASK_ID
codeorbit task delete --channel CHANNEL_ID TASK_ID
codeorbit task update --channel CHANNEL_ID --file patch.json TASK_ID
```

`patch.json` 可更新 `name`、`prompt`、`cron`、`timezone`、`leadMinutes`、`timeoutMinutes`、`retries`、`permission`。修改计划不改变已创建轮次的快照。`--request-id` 去重创建/立即执行请求；真正的新请求使用新 ID。CLI 是本机可信管理入口，能显式设置权限。

Discord 提供 `/task create/list/status/run/pause/resume/delete/cancel`。`create` 的 `cron` 留空表示立即执行；`lead` 是提前准备分钟数。自然语言工具还支持修改计划。首次添加这些命令后，应让其他设备上的网关也升级，避免旧版本重启时覆盖共享机器人的命令列表。

## 执行与恢复

- 五字段 cron，最小一分钟；IANA 时区由 cron-parser 处理，存储实际 UTC 时间。提前准备 0–180 分钟。
- 每轮保存 prompt、模型及权限快照。原生 session 每次新建，长期信息放在项目文件中。
- 计划、轮次、首次入队在 SQLite 事务中保存。重复 tick 或重启不会重复创建同一轮。
- 同一计划不重叠；上一轮仍运行时本轮记为跳过。长时间离线只处理最新到期轮次，补跑窗口六小时，不刷历史日报。
- 超时 1–240 分钟，包含排队。默认不重试；配置 0–2 次可重试失败、中断、超时或服务关闭导致的取消。人工取消不会重试。重试间隔一分钟、使用新会话。
- `pause/delete` 只影响后续计划，`cancel` 取消当前工作；定时计划仍保留。`run` 立即执行一次，不改变下一次计划时间。
- 频道改绑后旧计划暂停，运行和投递均重新核验绑定。恢复需要重新确认当前绑定；不会迁移原生历史。
- 父任务与子任务共用项目并发限制。提交后台任务后结束本轮，不轮询等待同一串行队列里的子任务。

## 到点投递

计划时间是最早发布时间。设置提前量后，执行过程和早完成的结果均不提前发送；到点才通过 outbox 发布正文及附件。如果到点未完成，发送一次延迟状态，完成后补发。实际到达时间受服务轮询、Discord 网络和限流影响，不承诺秒级准点。

执行失败重试与消息投递重试分开。结果已生成而 Discord 失败时，`retry-delivery` 复用结果与附件快照，不再次调用模型。不确定是否送达的消息沿用现有 `delivery_uncertain` 流程，不承诺外部严格恰好一次。

数据库从 schema 3 自动升级到 schema 4；升级前可停机备份状态目录。旧程序不能打开新库，回退代码时应使用升级前备份。计划和轮次不随运行日志清理，后续可另做归档策略。
