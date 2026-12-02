# 验证说明

`npm run check` 执行类型检查、构建和自动化测试。测试使用临时目录、独立数据库和模拟 agent，默认不访问真实 Discord 或模型服务。

## 自动化覆盖

- 多设备频道归属、必须声明设备的绑定、普通消息和回复路由、未绑定频道静默。
- 会话恢复、同一原生会话的所有权、模型、用量、内部命令和三种权限模式。
- 持久队列、目录并发、取消、进程恢复、提交去重和不确定投递处理。
- Markdown 展示、任务状态、完成通知、附件快照、文件边界和撤回。
- 入站附件的默认/点名/回复路由、纯附件消息、重复事件、下载中改绑、目标会话持久化、大小和来源限制、符号链接防护及部分失败清理。
- 旧 SSH worker 的兼容性、迁移时保留会话、任务和消息关联。

## 可选在线验证

以下脚本会使用真实 Discord、agent 账号或目标机器。只在自己获准的测试频道中运行；不要提交产生的凭据、数据库、日志和测试附件。

```sh
npm run smoke:native -- --allow-model
npm run smoke:permissions -- --allow-model
npm run smoke:files -- CHANNEL_ID --allow-send --allow-model
node scripts/smoke-direct-gateway.mjs --data-dir ~/.codeorbit --channel CHANNEL_ID --allow-send --allow-model
```

直接网关脚本验证本机 shell、真实 Discord 附件回传、从 Discord CDN 接收文件，以及可选的只读 Codex 读取附件后回复；结束后撤回测试消息、清理临时文件并恢复默认会话。入站测试文件由脚本以机器人身份上传，再通过生产下载器接收；用户 MessageCreate 事件的授权、路由和持久化由自动化测试覆盖。

项目曾在两台 macOS 设备上使用同一个 Bot Token 验证直接事件接收，并在其中一台网关停止时，由另一台独立完成 shell、文件回传和真实 Codex 对话。两个设备均拒绝另一设备频道的任务。真实 slash 点击需要 Discord 用户客户端；入站筛选由自动化事件测试覆盖，不将模拟交互宣称为用户真实点击。

Claude 和 OpenCode 的协议适配、权限与文件处理有自动化覆盖；上述真实 Codex 测试不代表两个后端已逐项完成同等的在线模型验证。

## 跨平台与服务验证

[附件接收版本的 GitHub Actions 验证结果](https://github.com/marc-shen/CodeOrbit/actions/runs/46804354710)：Ubuntu 与 macOS，分别使用 Node.js 24.17.0、26.13.0，四个组合全部通过。每组执行构建、类型检查、91 项测试、发布内容扫描和真实服务生命周期 smoke。

真实服务验证覆盖 launchd / systemd 用户服务安装、本机 shell、异常退出后自动重启、正常 stop 后保持停止、兼容 start --daemon 转交系统服务、显式 restart、卸载以及数据保留。测试使用隔离状态目录和空环境文件，不连接 Discord，也不调用模型。包含空格、百分号、美元符号和长状态路径的场景已覆盖。

另在已有 macOS 网关上完成空闲手动进程到 launchd 的切换，并使用真实 Discord 测试频道验证 shell、中文文件附件和独立只读 Codex 回复。测试结束后撤回消息、删除临时文件并恢复原默认会话。此在线验证不作为 CI 的凭据或数据来源。

附件接收版本已在已有 launchd 网关上验证真实 Discord CDN 下载、原始文件保存及独立只读 Codex 读取文件后回传正确内容。部署脚本对已安装服务使用管理器的 restart，并等待 launchd 完全移除旧注册后重新启动；回归测试覆盖应用锁已释放、旧注册仍短暂可见的竞态，服务 smoke 也覆盖空闲重启。

发布检查扫描 git 索引中的文件内容，拒绝私有配置、运行状态、已知凭据格式及当前本机配置中的真实值。仓库只包含配置模板；环境文件、数据库、日志、登录凭据、实际设备路径和频道标识不作为发布内容。
