# B 站工具、作息和活动档案

管理员可用 `node --env-file-if-exists=.env tools/bili.mjs` 检查视频详情、评论树、创作者资料、检索和动态流。子命令包括 `video <BV>`、`comments <aid> [页]`、`thread <aid> <根楼层> [页]`、`space <mid>`、`search <词> [页]` 和 `dynamics <mid>`。工具返回有界投影，评论内容保持来源文本。需要抽帧时用 `frames <本地 MP4> <新的私有目录> <逗号分隔的秒数>`，依赖本机 ffmpeg。程序不自动下载或发布这些帧。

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

任务类型为 `bili.browse`、`bili.rate`、`bili.favorite`、`bili.share`、`bili.revisit` 和 `bili.dynamic-draft`。评分、待分享清单和动态草稿写本地。私有收藏须同时设置 B 站写入、收藏开关、固定私有收藏夹和逐视频 BV 允许列表。公开评论经批准后投递，公开动态仍由管理员提交正文。任务经过静默时段、日限额、稳定运行键和暂停控制。

## 旧行为证据

候选格式包括 `watch-history-jsonl`、`scored-jsonl`、`scores-json`、`favorites-json`、`shares-json`、`comments-jsonl`。按文件运行下列命令，先保留预演结果。字段偏离实际时，用私有 `--field-map` 指定 `bvid` 或 `occurredAt` 路径，数组包在对象里时使用 `--array-key`。

```sh
node tools/migrate-bili.mjs --source "$ARCHIVE_FILE" --format watch-history-jsonl
# 停服务并备份后再重复，添加 --db data/bili-discovery.sqlite --apply
node --env-file-if-exists=.env tools/bili.mjs activity-counts
```

迁移保留私有原始行、类型、可识别时间和 BV。旧观看、评分、收藏、分享会被主动流程用于避免重做。已发评论只留证据。缺少 BV 的记录仍可归档，不作为精确视频去重依据。迁移不调用平台接口、不复播旧活动。保留旧档案及导入前的数据库快照，先在影子运行目录演练。
