# 从旧插件迁移

每次迁移只处理一份私有备份和一个会话。建议先导入全量记忆卡，再用收件箱补齐记忆卡最后一次归档之后的时段。导入是历史写入，旧记录可检索，旧消息不会触发模型请求、回复或扣减新额度。

补充的现网样例确认原部署使用 JSON、JSONL 和 Markdown。下面的 SQLite 文件是新版的目标。

## 可读取的旧档案

| 文件 | `--format` | 识别条件 |
| --- | --- | --- |
| `memory-card-full.jsonl` | `full-jsonl` | 每行一条记录，读取 `createdAt`、`platform`、`conversationKey`、`text`、`speaker` 或 `senderId`，保留存在的 `botReply`。 |
| `memory-card-full.json` | `full-json` | 支持记录数组或 `records` 数组对象。字段同 JSONL，文件上限 16 MiB。 |
| `memory-inbox.jsonl` | `inbox-jsonl` | 每行一条记录，读取 `at`、`senderId`、`text` 和可核对的来源会话。QQ 旧收件箱若缺少 `platform` 字段，核实来源后可显式传入 `--assume-inbox-qq`。 |
| `qq-public-feed.jsonl` | `qq-public-jsonl` | 显式选择一个 QQ 群，读取 `at`、`groupId`、`senderId`、`text`，排除标记为私信的行。仅在持有该群消息的合适授权时选择导入。 |
| `social-v2.json` | `qq-social-state` | 只取目标 `conversations` 下的 `recentMessages`、`unread`。`plain` 优先，其次 `text`；`userId` → 当事人、`time` → 时间、`messageId` → 唯一键，`isSelf` → 方向。过期媒体保留缺失类型。 |
| 两本 Markdown 日记 | `diary-md` | 由日期小标题和段落分条，分别归入 `bili/journal:public` 与 `bili/journal:private`，按本地敏感历史保留。 |
| B 站活动文件 | `tools/migrate-bili.mjs` | 观看、评分、收藏、分享和已发评论独立入档，使用历史 BV 参与主动任务去重。 |

QQ 会话使用 `private:<ID>` 或 `group:<ID>`。QQ 旧行缺少 `conversationKey` 时，群号能确定群聊，明确标为私聊的行可用发送者 ID 确定会话。其他平台要求旧行的 `conversationKey` 与目标相同。B站私信使用 `dm:<ID>`，评论楼层使用 `comment:<类型>:<内容ID>:<根评论ID>`。微信使用获授权公众号的 OpenID。个人微信 UI 的窗口昵称不能对应公众号 OpenID 时，继续私下保留旧档案。

未能确认平台或会话、隐私标记有冲突、标为敏感、单独标为角色已发，或时间和原文字段无法验证的记录会被跳过。原始 ZIP 只包含旧归档调用方及部分测试，现网归档可能有其他结构。先核对预演统计，确定预期行数后再写入。

本工具按字节流读取 JSONL，跳过超过 2 MiB 的单行，正文和反应还受数据库字段大小限制。`sessions.json`、`agentToken`、媒体 URL、旧缓存、会话压缩摘要、触发器、游标、额度、排程及发送状态留在旧备份。实际差异由预演计数确认。需要保留的稳定事实可在本地手动筛选，使用 `node --env-file-if-exists=.env tools/admin.mjs fact-add <platform> <conversation> <private-json-file>` 导入。适合跨平台的个人事实通过 `actor-link` 与 `person-fact` 的明确会话授权配置。

```sh
node tools/migrate.mjs --source "$SOCIAL_STATE" --format qq-social-state --platform qq --conversation "$QQ_SCOPE"
node tools/migrate.mjs --source "$PRIVATE_DIARY" --format diary-md --platform bili --conversation journal:private --diary-kind private --journal-offset +08:00
node tools/migrate-bili.mjs --source "$BILI_HISTORY" --format watch-history-jsonl
```

Markdown 优先按实际日期标题切分。对只摘录的一段、且标题缺少日期的文件，额外提供 `--journal-date`。带 `<DATE>` 或 `<OWNER_ID>` 的脱敏说明仅代表字段形状。迁移依赖部署者私下选择真实作用域和日期，输入中的聊天原文不需要交回此仓库。

## 预演和写入

1. 停止旧记忆维护器或使用它的稳定离线快照。将原始备份保存在本地私有目录，给档案和运行文件限制文件权限。保留旧运行目录、启动配置及每个平台的回调设置，以便切回。
2. 在新项目目录准备私有配置和运行目录。先启用本地回归测试和单平台测试，保持现有平台投递链路。对已运行的新系统，应用导入前停止新进程并备份其数据库和媒体。`node --env-file-if-exists=.env tools/admin.mjs backup <new-private-directory>` 可生成受检快照，备份结束后核对目录里的 `COMPLETE` 文件。
3. 从本地变量传入现网档案路径和会话标识。下列命令只输出计数，先查看 `eligible`、`outsideScope`、`invalid`、`tooLarge` 和 `outsideDates` 是否符合预期。

   ```sh
   node tools/migrate.mjs --source "$LEGACY_ARCHIVE" --format full-jsonl \
     --platform qq --conversation "$MIGRATION_CONVERSATION"
   ```

4. 确认目标以后重复同一命令，加 `--db data/brain.sqlite --apply`。自定义了运行目录时，指向实际 `brain.sqlite`。写入会尝试获取同一运行目录的工作进程锁。Linux 下目标目录需为私有目录，数据库和锁文件需为私有普通文件。默认预演不会打开或创建数据库。
5. 其余档案依次重复。`--since` 含起点，`--before` 不含终点，两者接受带时区的 ISO 时间。保持同一目标会话下来源优先级一致，先导入能保留反应的全量记忆卡，再处理只含原文的档案。原文、发生时间、当事人与会话一致时命中同一 ID。旧卡若只有说话人显示名，使用会话内的稳定摘要，无法与其他来源的账号 ID 确认同一人。对可能重叠的时间段先分段，避免将不同来源的同一件事计作两条。相同来源和参数可重跑，已提交的行会计入 `duplicate`，其他行继续处理。

预演中的 `eligible` 是通过格式和范围筛选的行数。写入时其中一部分可能已存在。导入只输出计数和固定错误码，结果不含消息原文、账号、路径或令牌。输出 `WORKER_ALREADY_RUNNING` 时先正常停止新系统，核对没有进行中的发送，再重新执行。

## 分平台切换与回滚

| 阶段 | 切换动作 | 回滚动作 |
| --- | --- | --- |
| 新服务单机预演 | 保留旧服务运行。用本地回放或测试会话核对文本、会话分隔、同一事件重复上报和会话轮转。 | 关闭新服务，旧平台继续收发。 |
| QQ 小范围切换 | 停止旧 QQ 桥在测试会话中的发送，待最后一次发送回执明确后，把新协议端的事件上报指向新服务。用少量许可会话核对消息段及实际 QQ 客户端显示，逐步扩大允许列表。 | 暂停新 QQ 入口，核对发送待确认队列，恢复旧入口和发送进程。 |
| B站切换 | 先停旧定时器与守候进程，保存最后一次已知处理时间。新适配先只读观察管理员私信及回复通知，确认目标账号和原文，再开启写入。 | 关新适配的读写，核对对端回执与切换间隔中遗漏的通知，再恢复旧定时器。 |
| 微信切换 | 若使用公众号，先验安全模式的签名、加密回调和测试 OpenID，再开启客服消息发送。原个人微信客户端是不同的接入身份，如现网另有可运行的旧桥，可独立维持它。 | 停新公众号发送，确认回调和消息状态，恢复公众号原回调配置。个人微信继续按其原服务配置回滚。 |
| 数据回滚演练 | 停新服务，检查备份的 `COMPLETE`，在新的私有运行目录恢复 `brain.sqlite`、存在时的 `usage.sqlite` 和 `media/`，用仍受控的入口检查健康和队列。 | 保留切换后的运行目录，配置指回已验证的备份目录。核对切换后产生的消息，并在真实客户端核对可能已发送的记录，再决定是否重发。 |

切换时同一个会话只保留一个发送方。回滚会话库无法撤销已经送达的消息。遇到可能送达的记录，可运行 `node --env-file-if-exists=.env tools/admin.mjs issues`，在实际平台核对后用 `node --env-file-if-exists=.env tools/admin.mjs resolve <episode-id> sent|retry|skip` 处理。旧插件的记忆镜像、计时器和自动压缩应在该平台完成切换后停用。
