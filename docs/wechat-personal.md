# 个人微信桌面适配

这一通道面向已有登录态、启用 AT-SPI 的 Linux 微信桌面会话。微信公众号保留独立入口。通过桌面读取名单内的私聊和群聊，可在明确开启的会话中回文字。

在微信所在用户的 Linux 图形会话里安装 Python 3 和发行版的 `python3-pyatspi`。在 helper 运行环境设置与主服务相同的 `DS_WECHAT_PERSONAL_TOKEN`，并将 `DS_WECHAT_PERSONAL_CHATS` 指向权限为 `0600` 的私有 JSON 文件。运行 `python3 deploy/wechat-personal.py`。旧格式 `{"demo-owner":"实际微信会话标题"}` 可直接使用。控件改名时，用下列格式配置本机名称或可访问性 ID。省略的选择器使用内置中英文候选。

```json
{
  "chats": { "demo-owner": "实际微信会话标题" },
  "selectors": {
    "apps": ["微信"],
    "chats": ["实际会话列表名称或 ID"],
    "messages": ["实际消息区名称或 ID"],
    "send": ["实际发送按钮名称或 ID"]
  }
}
```

主服务的 `wechatPersonal.chats` 使用同一个别名和 `kind`（`private` 或 `group`）。群聊的 `wakeWords` 由核心匹配，普通群消息按观察入库。群成员身份缺少可靠标识时按会话记录。主服务的 `wechatPersonal.allowWrites` 和 helper 的 `DS_WECHAT_PERSONAL_ALLOW_WRITE=1` 同时启用后才可发送文字。

helper 只绑定 `127.0.0.1`，只接受名单内别名。读取前核对唯一选中的会话、匹配的消息区和同名可编辑输入框。发送前核对输入框正文，发送后回读同一窗口确认。客户端升级后按该版本实际暴露的控件设置选择器。 [GNOME AT-SPI 可访问对象文档](https://gnome.pages.gitlab.gnome.org/at-spi2-core/libatspi/class.Accessible.html)

## 接收图片、表情、语音和文件

`wechatPersonal.captureMedia` 允许主服务取回附件，默认开启。每次轮询每个会话最多取两项新入站附件。原件和截图分别记录为 `original` 和 `screen-crop`。指纹重复或无法确认对应消息时记录 `MEDIA_ROW_UNVERIFIED`，路径或截图无法取得时保留附件类型和缺失原因。

| 能力 | 启用条件 |
| --- | --- |
| 原件 | 在 helper 设置 `DS_WECHAT_PERSONAL_MEDIA_DIR`，使用权限为 `0700` 的私有根目录。会话 `demo-owner` 的文件必须位于该根下的 `demo-owner/`。helper 可读取客户端暴露的同会话本机路径，或读取该目录中准备的 `<消息指纹>.<扩展名>`。接受唯一的普通文件，上限 4 MiB，拒绝符号链接、硬链接及跨会话路径。 |
| 图片或表情气泡截图 | 在桌面环境安装 Pillow 并设置 `DS_WECHAT_PERSONAL_CAPTURE=1`。原件无法取得时，helper 可裁取当前已核对的活动微信窗口中的同一气泡。截图上限 3 MiB，实际可用性取决于图形环境和客户端。 |
| 语音转写 | 在 `wechatPersonal.mediaTextScopes` 中登记该会话别名。另为 helper 设置 `DS_WECHAT_PERSONAL_ASR`，指向本机可执行程序的绝对路径。程序接收已读取语音的私有临时文件路径，向标准输出写 UTF-8，处理时限 12 秒，输出上限 8,000 字节。失败时保留可用的语音原件。 |
| 文本文件摘录 | 在 `wechatPersonal.mediaTextScopes` 中登记该会话别名。helper 可读取 `.txt`、`.md` 和 `.csv` 的 UTF-8 开头，摘录上限 1,200 个字符。其他文件按二进制引用保留。 |

附件按服务的保留期限和会话额度存放。给模型看图片需开启 `model.vision`、确认 `model.visionConsent.confirmed` 并把该平台和别名加入 `scopes`。核心按会话权限选择附件文本与原话，分别记录来源。 [媒体保留与额度](operations.md#媒体保留与淘汰)

首次连接只建可见窗口的基线。以后必须找到可验证的连续重叠，才会处理新项目。发生缺口时先查客户端真实对话，停主服务并运行 `node --env-file-if-exists=.env tools/admin.mjs wechat-cursor-reset <alias>`，然后重新建立基线。与旧桥切换时让同一会话只保留一个发送方。真机验收应包含重名会话、群聊切换、窗口失焦、中文换行和发送回读。

附件真机验收可用各一条新图片、表情、语音和文件。核对客户端暴露的路径、语音格式、截图标记、会话授权和模型所见的内容。接入后再开启发送权限。
