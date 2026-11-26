# 平台接入与上线验证

适配器把入站内容转换为 `platform`、`id`、`conversationId`、`actorId`、`occurredAt`、`text` 和 `media`。引用或平台发送坐标可放在 `replyTo`、`target` 或 `segments`。媒体引用为 `{id, mime, size}`，`id` 是本地内容摘要。适配器根据已保存的入站事件决定回复对象，正文通过 `send(event, {text, media})` 发送。

发送返回平台能提供的回执。明确拒绝的消息停止发送，可安全重试的错误按统一调度执行，可能已经送达的错误由管理员核对。出现后者时，先在真实会话中确认是否已经送达，再使用 `node --env-file-if-exists=.env tools/admin.mjs issues` 和 `resolve <numeric-episode-id> sent|retry|skip` 处置。

## QQ 与直连选择

### 首选个人 QQ 的 OneBot 路径

个人 QQ 默认按 OneBot 11 配置。[`PersonalQQPlugin`](../adapters/qq-plugin.mjs) 由 DS-system 直接启动，连接本机协议端。登录和协议收发仍由协议端负责。每个私聊或群聊在大脑中只有一个活动窗口，封窗后在同一会话继续轮转。插件只负责 HTTP 或 WebSocket 接入、字段保真和投递。现有协议端可作为回滚入口，也可改用已通过样本验证的兼容实现。

| 路线 | 可行性和内容保真 | 风险与维护 |
| --- | --- | --- |
| A．本机 OneBot 11 协议端 | 本项目已接通 HTTP 上报及发送 API，替换或绕过 SnowLuma 的业务改写层。传入和发出使用 JSON 消息段，保留空白、换行、标点及受支持的媒体段。 | OneBot 规范定义应用层接口。实际登录机制、账号限制、图片能力与版本兼容取决于选用的协议端。维护成本集中在协议端版本、凭据和实测回归。 |
| B．直接接 QQ 私有协议库 | 自行维护账号登录、重连、消息收发及媒体协议，才可完全去掉 OneBot 进程。 | 账号处置风险与平台规则和接入方法有关。协议变动、登录安全及媒体重试都需要持续维护。每次变更应重新评估账号规则和许可。 |
| C．保留 SnowLuma 并关掉改写 | 当现网版本能透传原始消息段时，可临时降低切换成本。补充的旧桥代码确认 Markdown 渲染和文本剥离曾在旧链执行。 | 适合作为回滚。格式和图片缓存行为仍取决于实际运行版本，需要对照客户端回归。 |
| 腾讯 QQ 开放平台 | 仓库提供独立的官方机器人适配，以机器人身份走腾讯 HTTPS 和 OpenAPI。 | 使用官方授权与沙箱。应用或发布权限、消息发送窗口和模板权限由腾讯下发。 |

现有个人 QQ 会话兼容优先时，采用 A。把现网 C 作为单向切换期间的回滚选项，切换时确保同一会话只有一个实际发送进程。若机器人身份能满足业务，优先评估腾讯官方应用，先确认真实账号可获得的能力。OneBot 兼容属于应用层约定，账号限制与平台规则仍适用。 [OneBot 11 消息段](https://github.com/botuniverse/onebot-11/blob/master/message/segment.md) · [OneBot 11 HTTP API](https://github.com/botuniverse/onebot-11/blob/master/communication/http.md) · [腾讯 QQ 机器人官方接入说明](https://github.com/tencent-connect/bot-docs/blob/main/docs/README.md) · [腾讯发送消息能力](https://github.com/tencent-connect/bot-docs/blob/main/docs/develop/api-v2/server-inter/message/send-receive/send.md)

1. 在本机启动经运营方审核的 OneBot 11 端，API 绑定回环地址。配置 `qq.endpoint`、`qq.selfId` 和允许的会话 `qq.conversations`，在本地环境提供 `DS_QQ_ACCESS_TOKEN`。
2. 选择数组消息段格式。HTTP 上报指向 `/events/qq`，设置 `DS_QQ_WEBHOOK_SECRET` 并核对 `X-Signature`。若现有协议端使用正向 WebSocket，将 `qq.eventWebSocket` 指向其本机地址并提供 `DS_QQ_WS_TOKEN`（可复用 HTTP API 访问令牌）。配置 WebSocket 时关闭旧 HTTP 上报，以免重复取图。连接中断后会重连，协议端能否回放断线事件需要分别验证。 [OneBot 11 HTTP POST](https://github.com/botuniverse/onebot-11/blob/master/communication/http-post.md) · [OneBot 11 WebSocket](https://github.com/botuniverse/onebot-11/blob/master/communication/ws.md)
3. 给图片配置精确的媒体来源。下载只访问 `qq.mediaOrigins` 中许可的源，走 HTTPS 或显式配置的本地回环来源。图片按内容摘要落盘，发送使用 OneBot 图片消息段。用实际协议端核实能否接受 `base64://`，并确认上报图片有允许来源里的可读 URL。
4. 在测试会话分别发空行、多行、有空格的文本、图片、引用、QQ 表情，以及重复上报。对照平台实际接收结果。QQ 客户端的富文本渲染依然取决于消息类型和平台能力，测试应同时检查文本内容及表现。
5. `qq.listenGroups` 只接受 `qq.conversations` 中已允许的群。未 @ 的消息可旁听落库，列为观察记录。被 @ 时核心检索同群最近原文。应先取得保留群消息所需的授权。

OneBot 能发送文字、受支持图片和原生表情段。`qq.quoteReplies`、`qq.mentionSender` 可为回复添加引用或 @ 当前消息发送者。适配 API 也支持由受信调用方传入指定的单人 @ 段，拒绝 @ 全体。撤回仅适用于本服务已确认发送、且 `get_msg` 能复核账号与会话坐标的单条消息。开启 `qq.allowRecall` 后停服务，用 `tools/admin.mjs qq-retract <内部事件编号> confirm`。协议端未返回足够字段或已超过平台允许时间时会失败。拍一拍和回拍未支持。自研个人 QQ 协议需要承担登录、会话、加密、客户端版本和维护成本，接入官方机器人可避开该独立进程。 [OneBot API](https://github.com/botuniverse/onebot-11/blob/master/api/public.md)

### 默认关闭的官方机器人备选

`qqOfficial` 可从腾讯官方 HTTPS 回调直接入站，再用 OpenAPI 发被动回复。它使用独立机器人的开放平台身份，不继承个人 QQ 私聊和历史。沙箱可验证私聊、群 @、文字回复和获准图片入站。群旁听、任意私聊、客户端拍一拍、富 Markdown、官方图片发送及撤回在该备选路径未实现。 [腾讯回调验签](https://github.com/tencent-connect/bot-docs/blob/main/docs/develop/api-v2/dev-prepare/interface-framework/sign.md) · [腾讯发送能力](https://github.com/tencent-connect/bot-docs/blob/main/docs/develop/api-v2/server-inter/message/send-receive/send.md)

## B站

B站路径基于附件的浏览器接口，使用 `DS_BILI_COOKIE`，只读取所需 Cookie 字段。`bili.selfId` 固定唯一登录账号，每次轮询和发送前校验登录身份。源地址固定在 Bilibili API 域名，不跟随重定向。默认关闭适配器和发送功能。当前开放平台文档可以用于评估后续的授权应用接入，浏览器接口的可用性及返回格式可能调整。 [哔哩哔哩开放平台文档](https://open.bilibili.com/doc)

- 设置本地 `bili.ownerId` 可收取管理员会话最新的文字私信。发送前需开启 `allowWrites`，检验原作者、会话、收件人及双方互关。私信通道支持文字，受平台会话可见性约束。轮询间隔中若连续到达多条，列表接口可能只提供最后一条。避免把它当作完整的私信历史同步。
- 设置 `bili.enableComments` 可读取回复通知。每次检查通知首页的最多八条候选，同一条通知最多回读两页楼层。只有找出匹配回复 ID 和作者的原文才会入库。生成的 B 站公开评论默认进入待审核，管理员通过本机命令查看对应草稿后批准。账号冻结、接口变更、繁忙账号以及长时间离线会影响覆盖范围。
- 文本动态由运营者提供本地 UTF-8 文件，设置 `allowWrites` 和 `allowDynamicPublish`，停服务后运行 `node --env-file-if-exists=.env tools/admin.mjs bili-publish <private-utf8-file>`，再启动服务。管理员应先核对公开内容。此命令使用同一额度，发送可能已经生效时须在动态页核对。动态发布支持纯文本，私信和评论适配的自动发送也限纯文本。
- 先以只读模式验证自己的账号及目标会话。在测试会话确认文本原样和发送回执，再开启写入。遇到过期、风控、限流或异常响应，检查授权与站点状态。平台接口的普通错误码、网络超时、回执缺少 ID 等可能体现不同发送状态，依据 `issues` 和平台实况处置。

## 微信公众号

公众号通道通过安全模式接收获准 OpenID 的文本与图片，发送客服消息受账号权限和交互窗口约束。后续补充的桌面桥接源码提供了 AT-SPI 参考，个人微信路径独立部署，覆盖获准桌面私聊、群聊与受控文字回复。 [个人微信部署](wechat-personal.md) · [微信公众号接入](https://developers.weixin.qq.com/doc/offiaccount/Basic_Information/Access_Overview.html) · [微信公众号客服消息](https://developers.weixin.qq.com/doc/offiaccount/Message_Management/Service_Center_messages.html)

1. 将公网 HTTPS 反代只用于微信 `/events/wechat` 回调，服务与管控路径保持回环访问。公众号后台选择安全模式，配置 AppID、Token、EncodingAESKey。令牌和加密密钥用 `DS_WECHAT_TOKEN`、`DS_WECHAT_ENCODING_AES_KEY` 私下设置。
2. 把获准测试的 OpenID 写入本地 `wechat.conversations`。先验证 GET 挑战回显、有效签名的加密 POST 和错误签名拒绝，再发送测试文字。时钟同步须正常，签名时间窗口为五分钟。
3. 需要客服消息或媒体下载时提供 `DS_WECHAT_APP_SECRET`。在账户具备客服消息权限、体验账号在开放会话窗口内时开启 `wechat.allowWrites`。回复接受一条纯文本或一张适配器可上传的图片，图片无法获取时只保留事件和媒体缺失状态。

## 测试边界

仓库回归测试使用构造的 OneBot、B站和微信公众号请求与响应。真实平台上线前验证当时的账号权限、连接方式、媒体接收、重连和对端显示。切换后仅在你控制的少量测试会话开启发送，保留切换前的私有备份，使用 `/healthz` 和管理员状态检查服务。发现错误收件人、未知回执或重复发送，应暂停受影响平台并在真实客户端核对。

## 图片送入模型

本地媒体默认保存最多 30 天，并受会话和总字节额度限制。模型图像输入默认关闭。开启时逐一确认会话授权，设置 `visionConsent.confirmed` 和 `scopes`。每次请求最多内联两张 4 MiB 以内的当前图像，目的地是实际配置的模型端点。资料未获准、已淘汰或下载不成功时，模型只收到相应类型与缺失信息。模型服务方的处理和保存期限取决于其政策或合同，本地淘汰不会删除已交给端点的副本。 [DeepSeek 图像输入](https://api-docs.deepseek.com/guides/vision/) · [DeepSeek 隐私政策](https://cdn.deepseek.com/policies/en-US/deepseek-privacy-policy.html)
