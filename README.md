# CodeOrbit

[![CI](https://github.com/marc-shen/CodeOrbit/actions/workflows/ci.yml/badge.svg)](https://github.com/marc-shen/CodeOrbit/actions/workflows/ci.yml)

在 Discord 的项目频道中操作指定电脑上的 Codex、OpenCode、Claude Code，以及真实 shell 命令。每台设备独立连接 Discord，一个频道绑定一台设备上的一个目录，一个目录可以开启多个独立 agent 会话。本机 CLI 使用同一套队列和状态。

采用各工具的原生接口，Codex App Server、OpenCode v2 HTTP/SSE、Claude Agent SDK。设计约定见 [docs/design.md](docs/design.md)。

## 安装和启动

支持 macOS 和 Linux，需要 Node.js **24.17+**（CI 验证 24.17.0 和 26.13.0）、`ps`（Linux 的 procps 包），以及已安装、完成各自登录的 `codex`、`opencode`、`claude`。Windows 原生进程管理尚未适配，可以使用 WSL。

```sh
git clone https://github.com/marc-shen/CodeOrbit.git
cd CodeOrbit
npm ci
npm run build
npm link
cp .env.example .env
```

填写 `.env`，已有文件时直接编辑，不要覆盖。

```dotenv
CODEORBIT_DEVICE_NAME=mac
DISCORD_BOT_TOKEN=你的机器人Token
DISCORD_APPLICATION_ID=应用ID
DISCORD_GUILD_IDS=服务器ID
DISCORD_ALLOWED_USER_IDS=你的用户ID
```

多个服务器或用户 ID 用英文逗号分隔。程序只接受允许的服务器中、允许的用户发来的操作。

在 Discord Developer Portal 打开应用的 **机器人（Bot）** 页面，开启 **消息内容意图（Message Content Intent）**。邀请链接需要 `bot` 和 `applications.commands` 两个 scope，并授予查看频道、发送消息、读取消息历史、附加文件和**管理频道**权限。`doctor --discord` 会检查配置并提供邀请链接。私密频道需要单独给机器人放行。

```sh
codeorbit doctor --discord
codeorbit start --daemon
codeorbit status
```

前台运行用 `codeorbit start`，停止用 `codeorbit stop`。修改 `.env` 或配置后停止并重新启动。启动目录中的 `.env` 会被加载；在其他目录启动时，可通过环境变量提供配置。无需全局安装时，将 `codeorbit` 替换成 `node /你的路径/CodeOrbit/dist/cli/index.js`。

只使用本机 CLI 可以运行 `codeorbit start --local --daemon`，无需 Discord 配置。

## 作为系统服务运行

可选的用户级服务由 macOS **launchd** 或 Linux **systemd --user** 管理。安装后登录自启，异常退出自动重启。服务使用当前用户的 agent 登录状态，无需以 root 运行 CodeOrbit。

```sh
# 从已经构建的 CodeOrbit 目录执行；省略 --data-dir 则使用 ~/.codeorbit
codeorbit --data-dir ~/.codeorbit service install --start
codeorbit --data-dir ~/.codeorbit service status
codeorbit --data-dir ~/.codeorbit service stop
codeorbit --data-dir ~/.codeorbit service start
codeorbit --data-dir ~/.codeorbit service restart
codeorbit --data-dir ~/.codeorbit service uninstall
```

`install` 不加 `--start` 只安装；`--local` 安装不连接 Discord 的本机服务。启动服务时，如果同一状态目录存在手动后台进程，只有在其任务和消息投递全部结束后才会接管。`stop` 和 `restart` 会结束本机正在执行的任务；`uninstall` 删除服务注册，保留配置、数据库、会话和日志。停止后的服务可在下一次登录/启动时再次自动运行；不再需要自启时使用 `uninstall`。

服务保存安装时 Node 可执行文件的绝对路径、PATH、工作目录和配置路径。升级 Node、更换安装目录或 PATH 后，先 `service stop`，再重新 `service install --start`。仅修改 Token 或配置时，用 `service restart`。后台管理器不读取交互式 shell 的启动脚本。

Token 不写入 plist 或 systemd unit。把连接配置留在本机 `.env` / `config.json`，或指定私有环境文件：

```sh
chmod 600 ~/.config/codeorbit.env
codeorbit --env-file ~/.config/codeorbit.env --data-dir ~/.codeorbit service install --start
```

显式环境文件也可保存代理设置、API Key 和 `CODEX_HOME` 等路径；它由 CodeOrbit 在启动时加载。服务不会复制终端中的所有环境变量。仅存在于终端中的 Discord Token 不会被悄悄丢弃，安装会要求先保存到私有配置文件。

macOS 使用 `~/Library/LaunchAgents/dev.codeorbit.<目录摘要>.plist`，通常在用户登录后启动，不代表登录前的系统级守护进程。日志在状态目录的 `service.log`。Linux 使用 `~/.config/systemd/user/dev.codeorbit.<目录摘要>.service`，支持 `XDG_CONFIG_HOME`；日志位置由 `service status` 返回，可用 `journalctl --user -u 服务名` 查看。没有 systemd 用户管理器的容器可使用 `start --foreground` 交给容器管理器。

Linux 服务器若需退出登录后继续运行、开机自动启动用户服务，由管理员执行一次：

```sh
sudo loginctl enable-linger 用户名
```

正常使用 `service start/stop/restart` 管理已安装的服务。尚未安装服务时，`start --daemon` 是手动后台方式；安装后，同一命令会转交系统服务启动，`stop` 正常退出也不会触发异常重启。两种方式共用同一状态目录锁，不会同时运行两个实例。[Apple launchd 文档](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingLaunchdJobs.html) · [systemd 服务文档](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html)

## 后台任务和定时计划

Codex 会话可以用自然语言委派独立后台工作或创建定时计划。CodeOrbit 保存计划、创建新会话、处理重试，并在指定时间投递结果。新增 `permission:unattended` 提供工作区写入、联网和无交互审批；首版仅支持 Codex。

使用 `/task` 或 `codeorbit task` 管理计划，完整参数、父子会话关系和恢复语义见 [后台任务文档](docs/tasks.md)。

## 在 Discord 使用

按 `/` 选择命令，再填写 Discord 显示的参数输入框。

```text
/project bind host:mac path:/Users/me/code/my-app
/agent start type:codex name:实现 permission:approval
/agent start type:codex name:测试 permission:read-only
```

第二个实例成功开启后，普通聊天默认发送给 `codex-测试`。可以临时点名另一个实例。

```text
codex-实现> 给登录页增加邮箱校验
codex-测试> 为邮箱校验补充测试
```

点名只影响这一条消息。回复某条 agent 结果也只影响这一条输入，路由到产生那条结果的会话，并接着该会话的最新进度继续。引用旧消息不会回退会话。优先级为 **完整名字点名 → 回复关联 → 默认会话**。

使用 `/switch` 打开选择器，更改后续普通消息的默认目标。最近一次成功开启或恢复的实例也会成为默认目标。

| 命令 | 功能 |
| --- | --- |
| `/project bind host:studio path:...` | 绑定设备上的目录，host 必填，路径支持绝对路径和 `~/` |
| `/host` | 查看当前频道所属设备的名字与设备 ID |
| `/project show` / `/project unbind` | 查看或解除绑定 |
| `/project concurrency mode:serial` 或 `parallel` | 设置目录执行方式 |
| `/agent start type:... name:... permission:...` | 开启独立实例，可选 YOLO / 审批 / 只读（默认） |
| `/agent list` | 查看实例与默认目标 |
| `/switch` | 选择默认会话 |
| `/session list type:...` | 按当前目录查询原生历史，选择继续 |
| `/model [agent:...]` | 查看设置并打开模型选择器 |
| `/model name:... effort:... [agent:...]` | 设置指定实例后续任务的模型和思考强度/变体 |
| `/model reset:true [agent:...]` | 使用当前后端默认模型和强度 |
| `/usage [agent:...] [run:...]` | 查看任务、会话、上下文及账号配额 |
| `/agent commands [agent:...]` | 列出该实例可执行的原生命令 |
| `/agent command name:... [arguments:...] [agent:...]` | 将原生命令提交到该实例的队列 |
| `/file path:...` | 将绑定主机上的文件作为附件发送到当前频道 |
| `/sh command:...` | 在项目目录执行真实命令 |
| `/cancel` | 取消默认实例的当前任务 |
| `/cancel agent:codex-实现 scope:all` | 取消该实例当前和已排队的任务 |
| `/cancel run:12` | 取消当前频道的指定任务 |
| `/status` / `/help` | 查看任务、恢复入口或使用说明 |

任务消息提供取消、权限选择、撤回回复等按钮。取消会停止执行，已经写入的文件和原生会话历史会保留。撤回回复只删除 Discord 展示。

每段任务回复都会显示醒目的状态和耗时：排队、启动、运行、等待选择、收尾或最终结果。执行进程退出后，Bot 另发一条完成、失败或取消通知，便于在频道底部确认本轮已经结束；回复该通知也能继续对应实例。通知与正文一起保存、去重和撤回。

输出保留 Discord 支持的 Markdown，例如标题、粗体、列表、链接和代码块。Discord 不提供 GitHub 风格的表格排版，CodeOrbit 会把正文中的表格转换为分项列表；代码块里的表格示例不转换。长回复按段展示，超长内容附原始 `.md` 文件；shell 输出使用等宽代码块，附件为 `.txt`。这些调整只影响 Discord 展示，不改写模型输出或原生上下文。[Discord Markdown 说明](https://support.discord.com/hc/en-us/articles/210298617-Markdown-Text-101-Chat-Formatting-Bold-Italic-Underline)

历史列表同时包含在本机终端中产生的会话。Codex 新建的空实例在第一条实际输入时创建并保存原生会话；没有输入过的空实例不会出现在原生历史中。每个原生会话在此服务内只有一个所有者，重复恢复会切换到现有实例。

Codex 的同一原生会话只能由一个入口持有写入权。历史列表能显示仍在原客户端打开的会话，但恢复时可能提示“被其他入口占用”。此时关闭原会话或退出原 Codex 客户端以释放占用，再在 `/agent list` 点击“重试恢复”。仅等待一轮回复结束不一定会释放占用。一次恢复最多检查 4 次，间隔 500 毫秒，以容纳原入口退出时的短暂延迟。重试沿用同一个实例和原生会话 ID，不复制上下文，也不会重复创建实例；恢复成功前发送的普通消息不会自动重放。

正常命令回复为频道消息。选择会话、翻页和重试恢复会更新点击的原卡片，成功后移除旧的占用提示和重试按钮。实例列表带查询时间；其他旧列表只是当时的快照，可重新运行 `/agent list` 查询最新状态。未授权请求、未绑定频道的普通消息和操作命令均保持静默。旧版本已经发出的“只有您才能看到”消息无法通过编辑改成公开消息，升级后重新运行命令即可获得新的频道消息。[Discord 交互响应说明](https://docs.discord.com/developers/interactions/receiving-and-responding)

### 接收上传文件

在已绑定项目、已开启或选定 agent 的频道中，直接拖入文件或用 Discord 的上传按钮发送即可：

- 附件加正文：例如“请分析这个日志”，交给默认会话。
- 附件加点名：例如 `codex-实现> 根据附件修改代码`，只把这一条交给指定实例。
- 回复某个 agent 的消息并附上文件：继续该实例的最新进度。
- 只发送附件：agent 会查看文件、简要说明内容，必要时询问需求。

每条消息最多 **5 个文件**，每个最多 **10 MiB**。附件由频道所属设备直接从 Discord 下载，保存为项目内 `.codeorbit-uploads/message-随机编号/序号-文件名`，文件名中的路径和控制字符会被清理。同名文件不会互相覆盖，也不会覆盖项目文件。任务卡片会显示已接收的文件名。

正文和本地文件路径一起交给 Codex、OpenCode 或 Claude。只读实例也能读取上传内容；下载由 CodeOrbit 完成，不改变 agent 权限。图片、PDF 等文件按原始字节保存，能否识别内容取决于所选模型和工具；桥接器不自动解压、不执行附件，也不把普通 URL 当作下载命令。

未授权用户、未绑定频道和非所属设备不会下载附件。没有就绪 agent 时先提示选择实例。下载失败、超限或不完整时整条消息不会交给 agent，请重新上传；下载期间频道改绑也不会把旧输入交给新项目。重复事件按 Discord 消息 ID 去重，本地记录只保存文件名、路径、类型、大小、SHA-256 和目标会话，不保存带签名的 CDN 下载地址。

上传目录创建为 `0700`，文件为 `0600`，目录内自带 `.gitignore` 忽略上传内容，不修改项目根目录的忽略配置。附件会留在项目中，便于后续继续会话，**不随 14 天任务日志清理**；不再需要时可自行删除相应 `message-*` 目录。取消任务、撤回机器人回复或删除 Discord 原消息都不会删除本地上传文件。备份项目时应单独考虑这些文件。

### 发送文件

直接发送一个已有文件：

```text
/file path:reports/result.pdf
/file path:报告 文件.md
/file path:~/Downloads/result.zip
```

相对路径按当前频道绑定的项目目录解析；绝对路径和 `~/` 也使用该频道绑定的电脑。频道绑定 studio 时，取的是 studio 上的文件。路径直接交给文件读取接口处理，空格和中文可正常使用。

也可以直接告诉 agent：“生成一份报告，并把文件发到这个频道”，或者“把 reports/result.pdf 作为附件发给我”。Codex、OpenCode 和 Claude 的普通对话都支持文件回传；CodeOrbit 为每轮输入提供统一的附件交付说明，agent 在成功回复中明确指定文件后，由桥接器读取并上传。只读实例可以发送已有文件，生成新文件需要写权限。

当前单文件上限 **10 MiB**，AI 每轮最多 **5 个文件**，支持图片、PDF、文档、压缩包和其他普通文件。目录需要先打包。AI 自动附件限制在项目目录内，排除 `.env`、私钥和内部状态目录；用户显式使用 `/file` 时可以选择主机上其他有权读取的文件。文件不存在、过大或被限制时，任务消息会显示原因。

附件以独立消息发布，标题和正文保留原文件名；Discord 可能将下载文件名中的特殊字符转换为其他名称。回复 AI 的附件消息可继续对应会话，撤回任务回复会一起删除附件消息。成功读取时保存文件快照，后续重试使用同一份内容，原文件修改或删除不会改变已准备的附件。附件由所属设备直接上传，上传前校验 SHA-256。网络或上传错误可在 `/status` 附件的 `deliveryErrors` 中查看，并用 CLI `retry-delivery RUN_ID` 重试。

快照保存在执行主机的 `dataDir/runs/<runId>/files/`，元数据随任务保存在 SQLite；随任务日志保留策略清理（默认 14 天，服务启动时清理）。本机尚未完成投递的附件会保留到投递完成。Discord 上已发布的附件消息按 Discord 的消息存储规则保留。

### 实例权限

创建时通过 `permission` 选择 `yolo`、`approval`（审批）或 `read-only`（只读）。新建会话省略此选项时默认只读。实例列表、创建回复和每轮任务消息均显示权限；任务入队时保存权限快照，排队、重启和 Discord 断线不会改变权限。

```text
/agent start type:codex name:实现 permission:yolo
/agent start type:codex name:审批 permission:approval
/agent start type:codex name:分析 permission:read-only
```

| 模式 | Codex | Claude Code | OpenCode v2 |
| --- | --- | --- | --- |
| YOLO | `never` + `danger-full-access`，等效原生 YOLO 的审批与沙箱设置 | `bypassPermissions`，允许跳过权限检查 | 会话规则全部 allow |
| 审批 | `on-request` + `workspace-write`；工作区内常规操作自动执行，需要越权时申请 | `default`，按原生权限规则申请 | 读取、搜索自动允许，其余 ask；原生已保存的项目授权仍适用 |
| 只读 | `never` + `read-only`，网络关闭，拒绝提权请求 | 仅提供 Read / Glob / Grep，禁用项目配置、MCP、用户钩子和技能 | 默认 deny，只允许 read / glob / grep，阻止 shell、修改和子 agent |

审批请求通过 Discord 按钮或 CLI `permissions` / `approve` 回答。“审批”不代表每次操作都弹窗。OpenCode 新实例不再提供会把授权保存到整个项目的“持续允许”按钮，避免同目录的其他实例意外继承新的授权；已有原生项目授权不自动删除。规则格式参见 [OpenCode 权限文档](https://opencode.ai/docs/permissions)。

只读限制 agent 的项目操作，原生会话历史、CodeOrbit 任务日志仍会写入。Claude 和 OpenCode 的只读是工具权限限制，不是操作系统沙箱；机器管理员策略和受信任的原生插件仍由各后端管理。只读实例的内部命令仅开放 compact；Codex 还支持 rename 和 review。YOLO 仍受操作系统账号及管理员策略约束。

升级前已有实例不自动改权限，显示“沿用原生配置”。通过历史菜单恢复已有实例时保留其原权限；首次导入外部历史也沿用原生配置，CLI 首次导入时可以显式指定 `--permission`。不能通过重复恢复改变已注册实例的权限，需要不同权限时创建独立会话。`/sh` 是用户直接提交的真实终端命令，不受默认 agent 的权限模式约束。

每台独立网关均支持此选项；各自使用本机 agent 的权限与账号状态。

### 模型、用量和原生命令

省略 `agent` 时操作当前默认实例，显式指定实例不会切换默认目标。模型列表来自对应后端，支持分页和自动补全；Codex、Claude 展示思考强度，OpenCode 展示模型变体，具体可选值随模型变化。

```text
/model agent:codex-实现
/model agent:codex-实现 effort:high
/usage agent:codex-实现
/agent commands agent:codex-实现
/agent command agent:codex-实现 name:compact
/agent command agent:codex-实现 name:review arguments:检查并发和取消逻辑
/agent command agent:codex-实现 name:rename arguments:登录接口改造
```

模型设置保存在实例上，每个新提交任务保存当时的设置。正在执行和已经排队的任务保持原设置；切换模型后仍继续同一个原生会话。模型选择器始终作用于打开时指定的实例，频道改绑后旧选择器失效。`reset:true` 使用查询时的后端默认值；`effort:default` 使用所选模型的默认强度/变体。

`/usage` 分开展示指定或最新任务的 Token、原生会话累计、CodeOrbit 已采集累计、上下文占用，以及后端提供的配额窗口和重置时间。旧任务没有采集过的用量显示为缺失，原生累计和本地累计不能相加。缓存、思考 Token 采用各后端口径，可能已包含在输入或输出中；费用仅为后端估算，不是订阅账单。完成通知也会显示本轮可获得的 Token 和费用。

| 后端 | 模型与强度 | 原生命令 | 配额来源 |
| --- | --- | --- | --- |
| Codex | App Server 模型列表及 reasoning effort | `compact`、`review`、`rename` | 原生账号限额窗口 |
| OpenCode | 原生模型列表及 variant | `compact` 和原生注册的可执行命令 | OpenCode Console/Go；不代表第三方提供商余额 |
| Claude Code | SDK 模型列表及 effort | SDK 返回的可执行命令和技能 | SDK 账号额度接口；登录方式或版本可能不提供 |

使用 `/agent commands` 查看当前实例实际支持的命令。原生命令与普通输入共用 FIFO、取消、权限、结果持久化和消息投递流程；需要压缩时应先完成至少一轮对话。模型、会话切换、登录和仅适用于终端界面的命令不通过该入口转发。`rename` 更改原生历史标题，Discord 点名仍使用原实例名。普通消息不会被 CodeOrbit 解析为原生命令，明确执行时使用 `/agent command`。

## 本机 CLI

```sh
# 频道绑定和会话操作
codeorbit bind --channel CHANNEL_ID --guild GUILD_ID --host mac ~/code/my-app
codeorbit agent start --channel CHANNEL_ID --type codex --name 实现 --permission approval
codeorbit send --channel CHANNEL_ID --agent codex-实现 --wait '解释这个项目的入口'
codeorbit switch --channel CHANNEL_ID codex-实现
codeorbit agents --channel CHANNEL_ID

# 查询和恢复原生历史
codeorbit sessions --path ~/code/my-app --type codex
codeorbit agent start --channel CHANNEL_ID --type codex --resume NATIVE_SESSION_ID

# 模型、强度、用量与原生命令
codeorbit model --channel CHANNEL_ID --agent codex-实现 --list
codeorbit model --channel CHANNEL_ID --agent codex-实现 --set MODEL_ID --effort high
codeorbit model --channel CHANNEL_ID --agent codex-实现 --reset
codeorbit usage --channel CHANNEL_ID --agent codex-实现
codeorbit usage --channel CHANNEL_ID --run RUN_ID
codeorbit agent commands --channel CHANNEL_ID --agent codex-实现
codeorbit agent command --channel CHANNEL_ID --agent codex-实现 --wait compact
codeorbit agent command --channel CHANNEL_ID --agent codex-实现 --args '检查并发与取消逻辑' --wait review

# 将绑定主机上的文件发送到 Discord
codeorbit file --channel CHANNEL_ID --wait 'reports/报告 文件.md'

# 真实 shell，支持管道、重定向；加 --detach 可以只提交任务
codeorbit sh --path ~/code/my-app 'pwd && git status --short'
codeorbit sh --channel CHANNEL_ID 'printf "hello\n" | cat'
codeorbit run RUN_ID --wait
codeorbit cancel --run RUN_ID

# 权限、恢复和投递
codeorbit permissions
codeorbit approve PERMISSION_ID allow
codeorbit recover --run RUN_ID
codeorbit retry-delivery RUN_ID
codeorbit withdraw RUN_ID
```

权限选项以 `permissions` 返回的 `choices` 为准。OpenCode 使用 `once`、`always`、`reject`；Codex、Claude 使用 `allow`、`deny`。原生工具在其自身策略下自动放行的操作不会产生额外按钮。

全局 `--json` 输出机器可读结果，`--request-id ID` 用于提交去重。例如网络重试时，用相同 ID 重复提交 `sh` 不会再次执行命令。CLI 使用完整任务 ID，Discord 可以使用频道内短编号。

`/sh` 和 CLI shell 是单次非交互执行。`cd` 和 `export` 只影响该条命令；后续命令从绑定目录和服务环境重新开始。当前没有 PTY、终端按键转发或交互式密码输入。工作目录用于定位项目，执行权限仍是运行服务的本机账号权限。

## 配置和持久化

### 多台电脑共用一个机器人

每台电脑都运行独立网关，使用同一个 Bot Token，直接与 Discord 建立连接。任务、agent、文件和会话都在所属电脑执行与保存，不再经过 SSH、Tailscale 或另一台电脑转发。设备间不需要互相连通。

每台电脑设置不同的 `CODEORBIT_DEVICE_NAME`（例如 `mac`、`studio`），或在 `config.json` 设置 `deviceName`。名字使用 1–40 个英文字母、数字、下划线或连字符，不能叫 `local`。未设置时使用持久化设备 ID 派生的名字，运行 `codeorbit host list` 查看。不要把一台机器的状态数据库复制给另一台新机器，以免复制设备 ID。

在每台电脑分别安装、登录 agent，配置相同的 Discord Bot Token、服务器和用户白名单，然后运行：

```sh
npm ci
npm run build
codeorbit start --daemon
codeorbit host list
```

绑定必须显式声明设备：

```text
/project bind host:mac path:/Users/me/code/my-app
/project bind host:studio path:~/projects/CodeOrbit
```

只有被点名的在线设备处理绑定。之后只有该设备响应频道的普通消息、slash 命令、自动补全和按钮。未绑定的频道仅接受带设备名的绑定命令，其余输入忽略；其他设备不会接管离线设备的频道。设备名输错或设备离线时，没有实例确认命令，Discord 会显示应用未响应。

频道主题保留原说明，并增加 `[codeorbit:v1 ...]` 标记，记录设备 ID 和绑定 ID。机器人需要“管理频道”权限来保存或删除标记。不要手动修改这行；用 `/project bind` 和 `/project unbind` 操作。目前绑定支持普通文字频道，不支持线程。每次处理指令和投递结果都会通过 Discord 重新核对，无法确认归属时暂停；离线再上线不会用旧数据库抢回频道。可用完整设备 ID 代替 `host` 名字。

同一频道同时绑定时，以 Discord 保存的最后一条标记为准。每条 slash 交互先确认后执行，未取得确认的实例不执行。不要配置重复设备名；标记中的设备 ID 进一步限定当前所属实例。Discord 主题写入和消息发送之间没有跨请求事务，因此已在途的消息可能在刚完成改绑时到达；已接受的工作不会迁移到新设备。

改绑或解绑后，原绑定中尚未开始的任务暂停，已运行的任务在原设备完成，结果保留本机，后续频道投递暂停。可在原设备用 CLI 查看或取消旧任务。会话和项目文件不会跨设备自动复制；本机关机不影响其他设备的频道。`--daemon` 仍为后台进程，本身不注册开机自启。

CLI 连接当前电脑的服务；绑定 Discord 频道也需要显式设备名和服务器 ID，并写入同一份频道归属：

```sh
codeorbit bind --channel CHANNEL_ID --guild GUILD_ID --host studio ~/projects/CodeOrbit
codeorbit sh --channel CHANNEL_ID 'pwd'
codeorbit sessions --path ~/projects/CodeOrbit --type codex
```

仅使用 `start --local` 时，CLI 绑定仍需填写本设备名，且不写 Discord。旧 SSH worker/RPC 代码保留用于兼容验证与迁移，Discord 网关拒绝添加或调度 SSH 主机。旧部署迁移需要先停止两端服务并备份，把原网关中目标主机的绑定、实例和消息记录导入原 worker，再保存频道主题并启动该设备网关；不要直接复制整个网关数据库。迁移工具见 `scripts/migrate-direct-gateways.mjs`（export / import / claim / retire），导入校验原 worker ID，保留原生会话、任务编号与附件快照。

### 本机配置

默认状态目录为 `~/.codeorbit`。可通过 `CODEORBIT_HOME` 或 `--data-dir` 改变。`codeorbit init` 创建配置模板；也可以复制 [config.example.json](config.example.json)，再通过 `--config` 或 `CODEORBIT_CONFIG` 指定。Discord 环境变量覆盖配置文件中的相应值。

| 配置 | 默认值 | 含义 |
| --- | --- | --- |
| `deviceName` | `device-设备ID前8位` | 本机网关名字，可用 `CODEORBIT_DEVICE_NAME` 覆盖 |
| `maxConcurrentRuns` | 4 | 服务的总并发上限 |
| `parallelLimit` | 2 | 新项目在 parallel 模式下的额度 |
| `shell` | `$SHELL` 或 `/bin/sh` | shell 可执行文件 |
| `cancelGraceMs` | 5000 | 自有工作进程取消的宽限时间 |
| `maxOutputChars` | 200000 | 每个任务在数据库中保留的输出预览长度 |
| `maxLogBytes` | 16777216 | 任务日志轮转阈值，保留当前和上一段 |
| `logRetentionDays` | 14 | 已结束任务日志的保留期，启动时清理 |

`codex.command`、`opencode.command`、`claude.command` 可指定工具路径。Codex 的 `config` 会交给原生 App Server；Claude 可设置 `model` 和 `permissionMode`，并读取用户、项目和本地设置。

OpenCode 默认由 CodeOrbit 启动仅监听 `127.0.0.1` 的 v2 服务，并生成临时认证密码。连接既有服务时设置 `opencode.url` 和 `opencode.password`；也可使用 `OPENCODE_PASSWORD`。OpenCode 模型和提供商配置沿用本机原生配置。三个工具都使用其本机登录状态，Discord Token 不会传给任务子进程。

同一真实目录默认串行调度，agent 和 shell 共用目录额度；不同目录可以并行。同一 agent 的输入始终 FIFO，切换默认目标或改绑频道不会移动已经排队的输入。开启 parallel 后，多个实例共享同一工作树，应给它们分配互不冲突的修改任务。

状态目录包含 SQLite、Unix 控制 socket、服务日志和 `runs/RUN_ID/` 下的任务日志。服务目录权限为 `0700`，控制 socket 为 `0600`。状态路径超过 Unix socket 的平台长度限制时，socket 位于 `/tmp/codeorbit-UID/` 下按目录派生的短路径，该目录要求归属当前用户且权限为 `0700`。只运行一个拥有该状态目录的服务。备份数据库前先停止服务。

消息分为以下几层保存：

| 位置 | 保存内容 |
| --- | --- |
| Discord 频道 | 用户消息、正常命令回复、任务进度和结果；这些是频道消息，除非被删除或撤回 |
| `state.sqlite` 的 `runs`、`messages`、`outbox` | 已接受的任务输入、目录与会话 ID、输出预览、执行状态、消息关联及投递进度；每个任务的输出预览默认最多 200000 字符 |
| `state.sqlite` 的 `agents`、`runs` | 实例模型设置、每个任务提交时的设置、原生命令参数、后端报告的实际模型和用量快照；重复事件替换快照，不重复累加 |
| `state.sqlite` 的 `interactions` | 获准用户的聊天输入、slash 参数、按钮和菜单操作、处理结果、错误及消息 ID；包括因未绑定或会话占用而拒绝的输入，拒绝的输入不会自动执行 |
| `runs/RUN_ID/` | 执行事件和输出日志，默认每段 16 MiB，保留当前及上一段；已结束任务日志默认保留 14 天 |
| 项目内 `.codeorbit-uploads/` | 用户上传的原始附件；文件元数据及目标会话保存在 `interactions` 和 `runs`，本地附件需手动清理 |
| 各 agent 的原生存储 | 原生完整会话及上下文，继续会话时仍由对应 agent 读取；CodeOrbit 用原生会话 ID 关联 |

`interactions` 的成功状态表示该次操作已处理或输入已提交，模型任务是否成功需查看对应 `runs`。SQLite 中的任务和交互记录目前不自动清理；14 天保留期仅适用于已结束任务日志。交互记录从升级后开始保存，旧版本没有完整归档的临时提示无法补回。已有任务输入、结果和原生会话不受这次升级影响。

服务异常退出后，会核对记录的进程身份、清理自有遗留执行、补读任务日志并恢复队列。结果不确定的 agent 会暂停，使用核对按钮或 `recover` 后，再从原生历史恢复。已经发送过的模型输入不会自动重放。外部 OpenCode 执行尚未确认结束时继续占用额度。

Discord 消息采用持久化待发送队列。首次发送的响应丢失时，会按稳定标记查找近期 Bot 消息；无法确认送达时，`/status` 提供重发入口。授权错误、限流、原生工具不可用都会保留可查询的任务状态。

## 开发与验证

```sh
npm run check
# 显式调用真实工具，会使用本机账号进行少量模型请求
npm run smoke:native
npm run smoke:native -- codex
# 验证原客户端释放写入权后，桥接能继续同一个 Codex 会话
npm run smoke:codex-resume
# 在隔离的 Codex 会话中验证模型切换、用量、重命名、压缩和续聊
npm run smoke:controls -- --allow-model
npm run smoke:permissions -- --allow-model
npm run smoke:files -- TEST_CHANNEL_ID --allow-send --allow-model
# 仅对获准用于测试的频道运行，会发送、编辑、撤回消息
npm run smoke:discord -- CHANNEL_ID --allow-send
# 仅验证展示：使用隔离的样例数据，发送、编辑并撤回测试消息，不调用模型
npm run smoke:display -- CHANNEL_ID --allow-send
# 隔离样例数据和模拟入站交互，验证真实 Discord 模型菜单、用量和原生命令消息
npm run smoke:discord-controls -- CHANNEL_ID --allow-send
# 验证当前设备的独立网关：shell、文件附件及可选真实 Codex 回复
node scripts/smoke-direct-gateway.mjs --data-dir ~/.codeorbit --channel CHANNEL_ID --allow-send --allow-model
# 隔离的真实 launchd/systemd 生命周期：不连接 Discord，不调用模型
npm run smoke:service
# 检查将提交的文件，拒绝私有配置、运行数据和凭据
npm run check:publication
```

自动化测试不使用真实 Discord Token 或模型 API，覆盖路由、真实 shell、并发、取消竞态、权限、崩溃恢复、消息投递，以及三个原生适配器协议。实际联调结果和已知边界见 [docs/validation.md](docs/validation.md)。

`src/core` 管理绑定、实例和队列，`src/adapters` 接原生工具，`src/execution` 管理独立工作进程，`src/bot` 处理 Discord，`src/api.ts` 和 `src/cli` 提供本机控制。
