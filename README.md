# DS-system

「小肥鱼」在 QQ、B 站和微信公众号共用同一份人格、记忆服务、回复逻辑与每日额度。各适配器只负责平台收发。私聊、群和 B 站楼层的记忆按平台和会话检索，管理员可以手动设置适合跨平台使用的角色事实。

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
| QQ | 本机 OneBot 11，认证上报，允许的私聊与 @ 机器人的群消息，段数组收发，图片落盘和适配器发送 | 支持所用协议端的数组上报、HMAC 和 Base64 图片，核对客户端收到的格式 |
| QQ 官方 | 已注册的机器人直接使用腾讯 HTTPS 回调和 OpenAPI，群 @ 与授权私聊，保留正文 | 用开放平台沙箱验证，OpenID 与个人 QQ 数字号是独立的标识空间 |
| B 站 | 评论通知、需批准的楼层回复、管理员文字私信、手动动态、浏览与主动任务 | 先只读，核对账号和楼层。写入、私有收藏和发动态各有开关 |
| 微信 | 获准 OpenID 的公众号安全模式回调，文字、图片与客服消息 | 核对服务号权限、加密回调和交互窗口。个人微信和群聊需要原桥接环境或其他获授权的接入 |
| 个人微信 | 独立 Linux AT-SPI 适配，名单内的私聊和群聊，持久化游标与受控文字发送 | 先只读跑真实客户端，复核会话标题、消息方向和中文发送按钮 |

图片默认仅留在本机。开启 `model.vision` 还要确认 `model.visionConsent.confirmed` 并逐项授权会话。获准的当前图片会随请求以 Base64 发送到配置的模型端点。详情见平台文档。上游提供的昵称、账号、运行数据及原始 ZIP 均未收录。

## 运行与恢复

```sh
node --env-file=.env tools/admin.mjs status
node --env-file=.env tools/admin.mjs issues
node --env-file=.env tools/admin.mjs resolve <本地事件编号> sent
node --env-file=.env tools/admin.mjs backup <新的私有备份目录>
```

发送超时或服务在发送中退出时，先去平台客户端核对。确认已送达用 `sent`，查实尚未送达才用 `retry`，需要放弃用 `skip`。备份时停服务。备份含聊天原文和图片，按生产数据保管。常规日志及状态导出只含类型、错误码和计数，待处理列表显示内部事件编号。

每天的模型请求、估计 token 和发送次数由 `automation` 限额控制。可设置时区与静默时段，例如 `{"start":23,"end":8}`。待处理任务超过 24 小时会停止自动回复。免费额度、平台限额和实际模型账单以相应系统为准。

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
