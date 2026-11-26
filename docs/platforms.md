# 平台接入与上线验证

适配器把入站内容转换为 `platform`、`id`、`conversationId`、`actorId`、`occurredAt`、`text` 和 `media`。引用或平台发送坐标可放在 `replyTo`、`target` 或 `segments`。媒体引用为 `{id, mime, size}`，`id` 是本地内容摘要。适配器根据已保存的入站事件决定回复对象，正文通过 `send(event, {text, media})` 发送。

发送返回平台能提供的回执。明确拒绝的消息停止发送，可安全重试的错误按统一调度执行，可能已经送达的错误由管理员核对。出现后者时，先在真实会话中确认是否已经送达，再使用 `node --env-file-if-exists=.env tools/admin.mjs issues` 和 `resolve <numeric-episode-id> sent|retry|skip` 处置。

## QQ 与直连选择

| 路线 | 可行性和内容保真 | 风险与维护 |
| --- | --- | --- |
| A．本机 OneBot 11 协议端 | 本项目已接通 HTTP 上报及发送 API，替换或绕过 SnowLuma 的业务改写层。传入和发出使用 JSON 消息段，保留空白、换行、标点及受支持的媒体段。 | OneBot 规范定义应用层接口。实际登录机制、账号限制、图片能力与版本兼容取决于选用的协议端。维护成本集中在协议端版本、凭据和实测回归。 |
| B．直接接 QQ 私有协议库 | 自行维护账号登录、重连、消息收发及媒体协议，才可完全去掉 OneBot 进程。 | 账号处置风险与平台规则和接入方法有关。协议变动、登录安全及媒体重试都需要持续维护。每次变更应重新评估账号规则和许可。 |
| C．保留 SnowLuma 并关掉改写 | 当现网版本能透传原始消息段时，可临时降低切换成本。应先对比网关输入、输出及 QQ 客户端收到的结果。 | 快速回滚，可继续使用已部署链路。格式和图片缓存行为仍受现网版本限制，压测和回归仍需分别做。原始 ZIP 缺少旧桥接宿主，无法依据 ZIP 验证该选项。 |
| 腾讯 QQ 开放平台 | 如可接受机器人应用身份和平台授予的群聊、单聊、媒体及模板能力，可选官方 API。 | 使用官方授权与沙箱。应用与发布权限、消息发送窗口和模板权限由腾讯下发。当前仓库的 `QQAdapter` 实现的是 OneBot 11，迁移到开放平台需要另接官方适配。 |

现有个人 QQ 会话兼容优先时，采用 A。把现网 C 作为单向切换期间的回滚选项，切换时确保同一会话只有一个实际发送进程。若机器人身份能满足业务，优先评估腾讯官方应用，先确认真实账号可获得的能力。OneBot 兼容属于应用层约定，账号限制与平台规则仍适用。 [OneBot 11 消息段](https://github.com/botuniverse/onebot-11/blob/master/message/segment.md) · [OneBot 11 HTTP API](https://github.com/botuniverse/onebot-11/blob/master/communication/http.md) · [腾讯 QQ 机器人官方接入说明](https://github.com/tencent-connect/bot-docs/blob/main/docs/README.md) · [腾讯发送消息能力](https://github.com/tencent-connect/bot-docs/blob/main/docs/develop/api-v2/server-inter/message/send-receive/send.md)

1. 在本机启动经运营方审核的 OneBot 11 端，API 绑定回环地址。配置 `qq.endpoint`、`qq.selfId` 和允许的会话 `qq.conversations`，在本地环境提供 `DS_QQ_ACCESS_TOKEN`。
2. 让 OneBot 将事件上报到 `/events/qq`，选择数组消息段格式，并将上报密钥与 `DS_QQ_WEBHOOK_SECRET` 保持一致。服务校验 `X-Signature` 及账号绑定。敏感消息、群号与访问令牌放在私有配置里。 [OneBot 11 HTTP POST 事件上报](https://github.com/botuniverse/onebot-11/blob/master/communication/http-post.md)
3. 给图片配置精确的媒体来源。下载只访问 `qq.mediaOrigins` 中许可的源，走 HTTPS 或显式配置的本地回环来源。图片按内容摘要落盘，发送使用 OneBot 图片消息段。用实际协议端核实能否接受 `base64://`，并确认上报图片有允许来源里的可读 URL。
4. 在测试会话分别发空行、多行、有空格的文本、图片、引用、QQ 表情，以及重复上报。对照平台实际接收结果。QQ 客户端的富文本渲染依然取决于消息类型和平台能力，测试应同时检查文本内容及表现。

## B站

B站路径基于附件的浏览器接口，使用 `DS_BILI_COOKIE`，只读取所需 Cookie 字段。`bili.selfId` 固定唯一登录账号，每次轮询和发送前校验登录身份。源地址固定在 Bilibili API 域名，不跟随重定向。默认关闭适配器和发送功能。当前开放平台文档可以用于评估后续的授权应用接入，浏览器接口的可用性及返回格式可能调整。 [哔哩哔哩开放平台文档](https://open.bilibili.com/doc)

- 设置本地 `bili.ownerId` 可收取管理员会话最新的文字私信。发送前需开启 `allowWrites`，检验原作者、会话、收件人及双方互关。私信通道支持文字，受平台会话可见性约束。轮询间隔中若连续到达多条，列表接口可能只提供最后一条。避免把它当作完整的私信历史同步。
- 设置 `bili.enableComments` 可读取回复通知。每次检查通知首页的最多八条候选，同一条通知最多回读两页楼层。只有找出匹配回复 ID 和作者的原文才会入库，避免把通知标题、其他楼层或邻近回复误作原文。视频及解析到的动态楼层可用统一评论回复。发送仍受 `allowWrites` 保护。账号冻结或接口变更时，应关闭发送并用最小范围复验。繁忙账号、删除的楼层和长时间离线会造成通知覆盖不足。
- 文本动态由运营者提供本地 UTF-8 文件，设置 `allowWrites` 和 `allowDynamicPublish`，停服务后运行 `node --env-file-if-exists=.env tools/admin.mjs bili-publish <private-utf8-file>`，再启动服务。管理员应先核对公开内容。此命令使用同一额度，发送可能已经生效时须在动态页核对。动态发布支持纯文本，私信和评论适配的自动发送也限纯文本。
- 先以只读模式验证自己的账号及目标会话。在测试会话确认文本原样和发送回执，再开启写入。遇到过期、风控、限流或异常响应，检查授权与站点状态。平台接口的普通错误码、网络超时、回执缺少 ID 等可能体现不同发送状态，依据 `issues` 和平台实况处置。

## 微信公众号

当前微信适配面向有开发接口权限的公众号服务号。使用安全模式的消息回调，可接收获准 OpenID 的公众号文本和图片消息。回复通过客服消息接口进行，权限、交互窗口和条数均以账号在平台获批的能力为准。个人微信号、个人微信群和朋友圈属于旧客户端桥接的场景。附件里的微信插件只包含宿主，引用的 UI 自动化进程、AT-SPI 控制脚本均缺失，无法从 ZIP 恢复该链路。 [腾讯云公众号消息推送说明](https://docs.cloudbase.net/workflow/nodes/triggers/wx) · [微信公众号接入](https://developers.weixin.qq.com/doc/offiaccount/Basic_Information/Access_Overview.html) · [微信公众号客服消息](https://developers.weixin.qq.com/doc/offiaccount/Message_Management/Service_Center_messages.html)

1. 将公网 HTTPS 反代只用于微信 `/events/wechat` 回调，服务与管控路径保持回环访问。公众号后台选择安全模式，配置 AppID、Token、EncodingAESKey。令牌和加密密钥用 `DS_WECHAT_TOKEN`、`DS_WECHAT_ENCODING_AES_KEY` 私下设置。
2. 把获准测试的 OpenID 写入本地 `wechat.conversations`。先验证 GET 挑战回显、有效签名的加密 POST 和错误签名拒绝，再发送测试文字。时钟同步须正常，签名时间窗口为五分钟。
3. 需要客服消息或媒体下载时提供 `DS_WECHAT_APP_SECRET`。在账户具备客服消息权限、体验账号在开放会话窗口内时开启 `wechat.allowWrites`。回复接受一条纯文本或一张适配器可上传的图片，图片无法获取时只保留事件和媒体缺失状态。

## 测试边界

仓库回归测试使用构造的 OneBot、B站和微信公众号请求与响应。真实平台上线前验证当时的账号权限、连接方式、媒体接收、重连和对端显示。切换后仅在你控制的少量测试会话开启发送，保留切换前的私有备份，使用 `/healthz` 和管理员状态检查服务。发现错误收件人、未知回执或重复发送，应暂停受影响平台并在真实客户端核对。
