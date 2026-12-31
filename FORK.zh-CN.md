# CalDAV Worker 兼容性分支

基础版本：[scottlinse/caldav-worker e75e57a0](https://github.com/scottlinse/caldav-worker/tree/e75e57a0e955525a7df00201d362226636cdb3fa)。保留 AGPL-3.0。修改版向其他人提供网络服务时请遵守许可证第 13 条。

## 数据语义

- 工作日历和生活日历可在服务端预建，路径使用 `work`、`life` 等英文标识，显示名称可用中文。原生客户端通过 CalDAV 账户添加。无需 Apple 账户凭据，不自动读取 iCloud、公司日历或值班表。
- VEVENT 时间范围先扩大查询候选范围，再根据实际发生的实例筛选。优先采用日程中嵌入的 VTIMEZONE；缺少定义时使用 IANA 时区。全天与浮动时间默认上海时区，可通过 `DEFAULT_TIMEZONE` 调整。支持 `calendar-query` 中的 `C:timezone`。事件原文保留，提醒字段仍由终端处理。
- 支持常用 RRULE、EXDATE、RDATE 日期和单次改期。查询响应保留完整系列，客户端应按本地视图展开。极长或超高频系列有每资源 10,000 次迭代上限，超限返回 507；无法解析的日历或时区返回错误。错误不得被视作空闲。尚未覆盖 `RDATE;VALUE=PERIOD`、全部复杂递归组合或完整 VTODO 时间匹配。
- 写入前比较 ETag，数据库在修改时核对前一版序号。旧版本请求返回 412，客户端应先刷新、展示差异并再次询问。禁止直接覆盖用户的新修改。日历内有效 UID 唯一，删除标记只在增量同步中返回，未知、外部或超前同步令牌要求重新全量同步。恢复旧数据库后建议客户端重新建立同步状态。
- `workerd` 的 HTTP 解析器在进入应用前就可能对 `MKCALENDAR` 返回 501。已从 `Allow` 中移除这一宣告，支持管理 API 和 RFC 5689 扩展 `MKCOL`。普通事件仍用 `PUT`。不支持跨日历 `MOVE`、发送邀请邮件、系统级即时推送。用真实设备复核后台抓取与提醒延迟。

## 可选：独立的助理登录身份

默认关闭。分别建立个人与专用助理账号。通过管理 API 预建目标日历，在相应 D1 中核实 `users.id`、`calendars.id` 和 `calendars.user_id`。只查看账号名、ID 和日历标识即可。不要将账户口令、管理令牌或真实环境的配置文件提交到仓库。

在私有部署配置的 `[vars]` 中设置对象，例如以下均为虚构数字：

```toml
ASSISTANT_BINDING = { loginId = 2, ownerId = 1, calendarIds = [3, 4] }
```

`loginId` 是专用登录 ID，`ownerId` 是个人账号 ID。仅在这一绑定启用时，助理登录会解析到所有者的 DAV principal，使用所有者的标准路径，仅列出、读取和编辑授权日历中的事件。其他日历不可见；不允许管理整个日历。新建事件需 `If-None-Match: *`，修改和删除需指定单个强 ETag。各 ID 只在对应的数据库中有效。换库前逐项核对，撤销绑定后专用账号恢复自己的独立空间。

该机制限制操作范围；人工确认仍由 OpenClaw 插件执行。助理凭据本身具有所选日历内的读写能力。授权日历内可能包含完整工作详情；按公司政策处理并在传给模型之前脱敏。现有 iCloud 专用插件还要调整 URL、凭据格式和界面文案，不能直接用于线上服务。

## 安装与迁移

1. 新数据库使用 `schema.sql`。旧数据库先导出完整 D1 备份并在测试库恢复。备份包含私密日程及账号数据，应在仓库外加密保存。ICS 导出只能用于事件迁移。
2. 为现有数据库检查重复有效 UID：

   ```sql
   SELECT calendar_id, uid, count(*) AS copies FROM objects
   WHERE deleted = 0 AND uid IS NOT NULL GROUP BY calendar_id, uid HAVING count(*) > 1;
   ```

3. 人工处理重复数据后，对旧库应用 `migrations/0001_calendar_interop.sql`。脚本添加部分唯一索引并放宽旧版例外事件的候选边界，不修改 ICS 或版本标识。切换期间暂停旧客户端写入。若创建索引失败先查明重复来源，保留原数据。
4. 使用 Node 24、Bash、curl，执行 `npm ci`、`npm run check`、`npm test`。Windows 需要当前版 VC++ x64 运行库和 Git Bash，可指定 `BASH_EXE`。本地测试使用随机回环端口与临时 D1，结束后自动销毁，不访问真实账号。
5. 在独立测试域名上验证发现、普通事件读写、改单次、全天、夏令时、离线改期、锁屏提醒、助理审批、同步令牌失效与备份恢复。检查线上 CPU 和 D1 用量，通过后再迁移正式数据。
