# 个人微信桌面适配

这一通道面向已有登录态、启用 AT-SPI 的 Linux 微信桌面会话。微信公众号保留独立入口。通过桌面读取名单内的私聊和群聊，可在明确开启的会话中回文字。

在微信桌面所在用户的图形会话里安装发行版提供的 Python 3 与 `python3-pyatspi`，运行 `deploy/wechat-personal.py`。运行环境需要传入与主服务一致的 `DS_WECHAT_PERSONAL_TOKEN`，以及 `DS_WECHAT_PERSONAL_CHATS` 指向权限为 0600 的私人映射 JSON，格式为 `{"demo-owner":"实际微信会话标题"}`。在 DS-system 的 `wechatPersonal.chats` 中配置同一个本地别名及 `kind`。群聊可设置 `wakeWords`，前缀命中才回复，其余按观察入库。主服务和 helper 的默认写入均关闭。两边分别启用 `allowWrites` 与 `DS_WECHAT_PERSONAL_ALLOW_WRITE=1` 才会发送。

helper 只绑定 `127.0.0.1`，只接受名单内别名。先核对唯一选中行与同名输入框，再读取一次稳定的消息区。发送只调用匹配的可见发送按钮。切换后目标、空白编辑框或回读正文无法确认时，应按错误或待核对处理。此实现依赖客户端暴露的无障碍控件，界面版本变化会影响兼容性。群成员身份没有可靠标识时按会话记录。图片、语音、表情、文件只记录缺失类型，此通道未实现原件提取或发送。

首次连接只建可见窗口的基线。以后必须找到可验证的连续重叠，才会处理新项目。发生缺口时先查客户端真实对话，停主服务并运行 `node --env-file-if-exists=.env tools/admin.mjs wechat-cursor-reset <alias>`，然后重新建立基线。与旧桥切换时让同一会话只保留一个发送方。真机验收应包含重名会话、群聊切换、窗口失焦、中文换行和发送回读。
