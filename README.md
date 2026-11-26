# DS-system

QQ、B 站、个人微信和微信公众号接入同一个小肥鱼。人格、队列、会话、记忆与回复判断都在核心。平台适配器负责鉴权、收发、字段映射、附件取回和回执，聊天正文原样入库和发送。每个会话按自己的授权检索，管理员可以显式共享指定的角色事实。

当前版本 1.2.0，更新记录含美东时间戳。 [版本记录](CHANGELOG.md)

## 快速运行

需要 Node.js **24.15.0** 或更新的受支持版本。服务使用内置 SQLite，无需安装 npm 依赖、向量服务或 GPU。无需 `--experimental-sqlite`。

```sh
node --test
node tools/check.mjs
node tools/demo.mjs
```

演示在临时目录使用模拟平台和模型，不连接账号。实际接入时将配置示例复制为 `config.local.json`，同时将 `.env.example` 复制为 `.env`。部署在 Linux 时，限制这两个文件和运行目录的访问权限。

```sh
cp config.example.json config.local.json
cp .env.example .env
chmod 600 config.local.json .env
# 按下方平台说明填写私有配置，选择一个测试会话
node --env-file=.env server.mjs
```

默认监听 `127.0.0.1:7800`，平台配置全部停用。启用需回复的平台时，填写 `DS_MODEL_KEY`。默认模型为 DeepSeek 的 Chat Completions 路由，自托管兼容服务可改 `model.endpoint`。新服务直接管理提示词与会话窗口，原 Harness 插件应在对应平台切换时停用。模型只收到该会话经过预算筛选的对话资料和显式共享事实。

| 平台 | 已实现的接入 | 上线前检查 |
| --- | --- | --- |
| QQ | 本机 SnowLuma OneBot 11，默认 HTTP 3000、WebSocket 3001，支持获准群旁听与原始消息段 | 确认数组上报、WS 令牌、受控媒体来源和 Base64 图片，核对客户端收到的格式 |
| QQ 官方 | 已注册的机器人直接使用腾讯 HTTPS 回调和 OpenAPI，群 @ 与授权私聊，保留正文 | 用开放平台沙箱验证，OpenID 与个人 QQ 数字号是独立的标识空间 |
| B 站 | 评论和私信、动态回评、视频和直播弹幕、手动发布动态、定时分享到获准的 QQ 群 | 先只读核对账号、楼层、分 P 和房间。公开回复及弹幕需逐条批准 |
| 微信公众号 | 获准 OpenID 的公众号安全模式回调，文字、图片与客服消息 | 核对服务号权限、加密回调和交互窗口 |
| 个人微信 | Linux AT-SPI 接入名单内的私聊和群聊，按权限接收附件与发送文字 | 核对真实客户端的控件、会话标题、消息方向和附件来源 |

附件默认留在本机。开启 `model.vision` 还要确认 `model.visionConsent.confirmed` 并逐项授权会话。获准的图片会随请求发送到配置的模型端点。个人微信的本地语音转写和文本文件摘录由 `wechatPersonal.mediaTextScopes` 按会话启用。 [平台接入与媒体说明](docs/platforms.md)

## 运行与恢复

```sh
node --env-file=.env tools/admin.mjs status
node --env-file=.env tools/admin.mjs issues
node --env-file=.env tools/admin.mjs resolve <本地事件编号> sent
node --env-file=.env tools/admin.mjs backup <新的私有备份目录>
```

发送超时或服务在发送中退出时，先去平台客户端核对。确认已送达用 `sent`，查实尚未送达才用 `retry`，需要放弃用 `skip`。备份时停服务。备份含聊天原文和图片，按生产数据保管。常规日志及状态导出只含类型、错误码和计数，待处理列表显示内部事件编号。

默认每日共用 300 次模型请求、600 万估算 token、200 次发送、24 次任务。私聊、群聊和任务分别用 16,000、8,000 和 12,000 的上下文预算。派生记忆等该会话空闲 30 分钟再执行。可以设置时区与静默时段，例如 `{"start":23,"end":8}`。正在使用的私有配置和管理员额度覆盖值依然有效。 [预算和升级说明](docs/operations.md)

- [架构、SQLite schema 与会话轮转](docs/architecture.md)
- [平台接入与 QQ 路线对比](docs/platforms.md)
- [旧数据迁移与逐平台回滚](docs/migration.md)
- [风险分析与处理](docs/risk.md)
- [日常运维、媒体限额与主动任务](docs/operations.md)
- [Windows SSH 控制台](panel/README.md)
- [插座接口、窗口轮转与参考资料](docs/socket-model.md)
- [个人微信部署与能力边界](docs/wechat-personal.md)
- [B 站浏览、任务和行为档案](docs/bili-automation.md)
- [Linux systemd 服务示例](deploy/ds-system.service)

使用 systemd 示例时，先创建专用的 `ds-system` 系统用户，把源码装在 `/opt/ds-system`，并核对单元中的 Node 路径。由 root 保管权限为 `0600` 的 `/etc/ds-system/service.env`，其中 `DS_CONFIG` 指向服务用户可读的私有 JSON。将 JSON 的 `runtimeDirectory` 设为 `/var/lib/ds-system`，`personaFile` 设为 `/opt/ds-system/core/persona.md` 或服务可读的绝对路径。

平台接口以离线契约测试验证。真实平台权限、媒体表现及账号限制需用部署账号联调。 [DeepSeek Chat Completions](https://api-docs.deepseek.com/api/create-chat-completion) · [OneBot 11](https://github.com/botuniverse/onebot-11)
