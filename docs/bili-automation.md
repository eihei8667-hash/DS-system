# B 站工具、作息和活动档案

管理员可用 `node --env-file-if-exists=.env tools/bili.mjs` 检查视频详情、评论树、创作者资料、检索和动态流。子命令包括 `video <BV>`、`comments <aid> [页]`、`thread <aid> <根楼层> [页]`、`space <mid>`、`search <词> [页]` 和 `dynamics <mid>`。工具返回有界投影，评论内容保持来源文本。需要抽帧时用 `frames <本地 MP4> <新的私有目录> <逗号分隔的秒数>`，依赖本机 ffmpeg。程序不自动下载或发布这些帧。

## 弹幕和动态回复

只读命令可在设置 `bili.enabled`、`bili.selfId` 及私有环境中的 `DS_BILI_COOKIE` 后使用。

| 子命令 | 行为 |
| --- | --- |
| `dynamic <动态 ID>` | 读取可验证的动态和正文。 |
| `danmaku <BV> [页]` | 解析对应分 P 的 CID，读取该分 P 的有界弹幕和播放位置。页码从 1 开始。 |
| `live-danmaku <房间号>` | 读取直播间返回的最近一批弹幕和实际房间号。 |

公开动作先由小肥鱼生成草稿。`draft-dynamic <动态 ID>` 要求 `bili.allowWrites` 和 `bili.allowDynamicReplies`。`draft-danmaku <BV> <页> <秒>` 与 `draft-live-danmaku <房间号>` 要求 `bili.allowWrites` 和 `bili.allowDanmaku`。视频弹幕可指定到毫秒，限制 60 个字符，直播弹幕限制 20 个字符，两者均为单行。动态回评、视频弹幕和直播弹幕发送前会再次核对各自的目标坐标。

运行中的主服务会处理队列并建立待批准记录。用管理员 CLI 取出事件编号和草稿。`SCOPE_FILE` 指向用户私有的 JSON 文件，`NEW_PRIVATE_DRAFT_FILE` 指向尚未存在的私有输出文件。按动作选择 `conversationId`，动态为 `action:dynamic:<动态 ID>`，视频为 `action:video:<CID>`，直播为 `action:live:<实际房间号>`。作用域文件的 `platform` 为 `bili`。

```sh
node --env-file-if-exists=.env tools/admin.mjs reviews
node --env-file-if-exists=.env tools/admin.mjs draft "$EPISODE_ID" "$SCOPE_FILE" "$NEW_PRIVATE_DRAFT_FILE"
node --env-file-if-exists=.env tools/admin.mjs review "$EPISODE_ID" approve
```

核对草稿与真实目标后再批准。放弃时使用 `reject`。视频弹幕和回复会核对平台返回的记录编号。直播间接口可能只确认请求成功，可在直播间核对显示结果。接口来自现有账号的网页接入，真实部署以当时账号权限和接口响应为准。 [哔哩哔哩开放平台文档](https://open.bilibili.com/doc)

## 主动任务与群分享

主动任务写在私有配置的 `tasks` 数组里，每个任务有 `id`、`type`、`intervalMinutes`、`dailyLimit` 和 `enabled`。可用 `localHour` 限制在配置时区内的某一小时执行。下例在 19 点时段按允许的主题浏览，最多两次，实际次数还受间隔限制。

```json
{
  "id": "evening-browse",
  "type": "bili.browse",
  "intervalMinutes": 30,
  "localHour": 19,
  "dailyLimit": 2,
  "enabled": true
}
```

任务类型为 `bili.browse`、`bili.rate`、`bili.favorite`、`bili.share`、`bili.share-delivery`、`bili.revisit` 和 `bili.dynamic-draft`。评分、待分享清单和动态草稿写入本机。私有收藏须同时设置 B 站写入、收藏开关、固定私有收藏夹和逐视频 BV 允许列表。发布一条公开动态由管理员提交正文。

`bili.share` 将达到评分阈值的视频加入本地清单。启用 `bili.share-delivery` 后，核心从清单选出一条为该群保留的视频，以标题和链接发一条 OneBot QQ 消息。B 站和个人 QQ 均须启用，`payload.group` 必须是 `qq.conversations` 中获准的 `group:<数字 ID>`。为每个群和分享时段设置独立任务 ID，示例群号应替换为私有配置中的获准目标。

```json
{
  "id": "evening-group-share",
  "type": "bili.share-delivery",
  "intervalMinutes": 60,
  "localHour": 19,
  "dailyLimit": 1,
  "enabled": true,
  "payload": { "group": "group:123456" }
}
```

这项任务在 `automation.timezone` 的 19:00 至 20:00 之间尝试，每天最多一次。全局日额度、静默时段和 B 站或 QQ 暂停也会约束执行。投递按视频和群去重，同一运行时段的重试沿用原键。结果不明时，该任务停在 `ambiguous`，管理员核对实际 QQ 群后用 `tools/admin.mjs tasks` 与 `task-resolve` 处置。该条视频与群的投递记录继续用于去重。

## 旧行为证据

候选格式包括 `watch-history-jsonl`、`scored-jsonl`、`scores-json`、`favorites-json`、`shares-json`、`comments-jsonl`。按文件运行下列命令，先保留预演结果。字段偏离实际时，用私有 `--field-map` 指定 `bvid` 或 `occurredAt` 路径，数组包在对象里时使用 `--array-key`。

```sh
node tools/migrate-bili.mjs --source "$ARCHIVE_FILE" --format watch-history-jsonl
# 停服务并备份后再重复，添加 --db data/bili-discovery.sqlite --apply
node --env-file-if-exists=.env tools/bili.mjs activity-counts
```

迁移保留私有原始行、类型、可识别时间和 BV。旧观看、评分、收藏、分享会被主动流程用于避免重做。已发评论只留证据。缺少 BV 的记录仍可归档，不作为精确视频去重依据。迁移不调用平台接口、不复播旧活动。保留旧档案及导入前的数据库快照，先在影子运行目录演练。
