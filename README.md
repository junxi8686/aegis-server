# Aegis Server（自托管聊天服务器）

> 零第三方依赖的 Node.js 聊天服务器：单进程、JSON 落盘、REST + WebSocket。
> 客户端（Kotlin / Compose）仓库：[`aegis-clients`](https://github.com/junxi8686/aegis-clients)（私有）

作者：**Vxcore** ｜ QQ **490711920** ｜ © 2026 Vxcore · 版权所有 ｜ 以 AGPL-3.0 授权

## 许可证

本项目以 **GNU Affero General Public License v3.0（AGPL-3.0）** 发布，完整文本见 [LICENSE](LICENSE)。

要点：可以自由使用、修改、自建与分发；**但如果修改后对外提供服务（SaaS / 给别人用的服务器），必须公开修改后的完整源码**；不允许做成闭源商业服务。

## 一分钟了解

- **零依赖**：只用 Node 内置模块，`node src/server.mjs` 就能跑，内存占用 < 200MB
- **能力**：账号/多设备、私聊群聊频道、附件、动态、群管理（管理员/禁言/转让/投票/群文件/精华）、全服公告、服务器状态与管理、关停与迁移、低带宽模式
- **两种加密模式**：普通房间由服务器保管密钥（换设备无缝）；私密聊天为 1:1 e2ee（当前客户端已隐藏入口）
- **自带测试**：`node test/smoke.mjs`，2800+ 条断言覆盖全部接口

快速启动：

```bash
node src/server.mjs --host 0.0.0.0 --port 8080 --data ./data
# HTTPS：--https-port 8444 --tls-cert cert.pem --tls-key key.pem
```

---


**Aegis Server** 是零第三方依赖的 Node.js 聊天服务器，单进程、JSON 文件持久化，提供 REST + WebSocket 接口。
在 M1 明文 MVP 的基础上补齐了客户端最终版所需的后端能力：

- **设备管理**：设备列表、撤销单个设备、撤销其它设备（撤销后 token 立即失效）
- **0.1.13 收口批次（加法字段，老客户端零影响）**：`GET /rooms/:id/messages` 支持 **`beforeSeq`** 反向翻页（配 `firstSeq`/`hasMore`，客户端「加载更多历史」不再跳页）；`highlight_added` 帧带 `excerpt`/`senderName`/`seq`（客户端零请求插行）；`poll_*` 三帧**按收件人逐个生成**（`viewerId` + 自己的 `myVotes`/`canClose`）；新增 `file_added` 帧（群文件新增）；`GET /admin/stats?light=1` 轻量版（在线/成员/消息数）
- **附件**：图片/文件上传下载（单文件 ≤10MB），消息带 `kind` / `attachmentId`
- **动态 / 帖子**：发帖、全服务器时间线、编辑、归档、删除（服务器同样不解析内容）
- **服务器设置**：owner 读写 
ame` / `memberCap` / `registration` / `inviteCode` / `retentionDays`
- **加密双模式（0.1.2 Telegram 模型）**：普通聊天/群/频道/DM = **服务器保管密钥**（明文 `text`，TLS 传输，多设备/换机天然无缝）；私密聊天（Secret Chat）= **只允许 1:1 DM 的 e2ee**（包裹密钥按 epoch 分发、设备绑定、禁止转发/加人/转普通）。两种模式互斥，房间创建后模式不可更改
- **已读回执**：`POST/GET /rooms/:id/read(s)`，WS `read` 事件
- **在线状态**：WS `presence` 上线/下线广播、`GET /presence`、`GET /rooms/:id/presence`、`admin/stats.onlineUsers/onlineList`
- **好友验证**：好友申请（申请/列表/接受/拒绝）、好友列表、好友备注、解除好友；只有好友才能建私聊
- **拉黑**：拉黑/取消拉黑/拉黑列表；被拉黑者发消息 403 `BLOCKED`、好友申请 400 `BLOCKED`
- **昵称修改**：`PATCH /users/me`
- **用户资料**：`PATCH /users/me` 支持 `bio`（≤200 字符）/ `avatarId`（image/* 附件）；`GET /users/:nickname`、好友列表、房间成员列表统一返回 `bio/avatarId/avatarUrl/online/lastSeenAt`
- **房间成员管理**：频道/群拉人（需为好友）、退出房间、房主移除成员、WS `members` 广播
- **群/频道角色与权限**：`creator` / `admin` / `member` + 6 个权限位（sendMessages/pinMessages/inviteUsers/kickUsers/changeInfo/deleteMessages）；频道默认**仅管理员发言**
- **邀请链接与加入审批**：生成/重置邀请码、`GET /join/:code` 预览、`POST /rooms/join`、加入申请列表 + approve/reject；搜索后可用 `POST /rooms/:id/join` 按 roomId 直接加入/申请，pending 申请推 WS `join_request` 给管理员
- **通话信令中继**：WS `call:offer/answer/ice/hangup/busy/reject` 单播转发（服务器不懂媒体，仅中继）
- **HTTPS**：可选 HTTPS 监听（默认 8443，自签证书 + 客户端证书锁定），HTTP 8080 保留做过渡/兼容
- **房间名唯一**：创建频道/群与改名时同名（大小写不敏感）→ 409 `ROOM_NAME_TAKEN`；DM 不计
- **转让服主**：`POST /admin/transfer-owner`（仅 owner），WS `server_owner_changed`
- **好友申请实时推送**：WS `friend_request` / `friend_update`
- **房间搜索**：`GET /rooms/search?q=` 供“加入群聊/频道”
- **语音消息**：`kind="voice"` + `durationMs`（0~300000 毫秒，服务器只存不解析）
- **注销账号**：`DELETE /users/me`（密码二次确认；服主必须先转让）；软删除、群主墓碑、历史保留、`404 USER_DELETED`
- **流式上传与限流**：`POST /uploads` 支持 `application/octet-stream` 流式写盘（默认兼容旧 base64 JSON）；每用户 2 / 全局 8 并发，超出 429 `Retry-After`
- **Range 下载**：`GET /uploads/:id` 支持 `Range: bytes=`（206/416），下载流式发送
- **服务器头像**：`PUT /admin/settings {avatarId}`（owner，image/*）→ settings 与 `/server/info` 返回 `avatarId/avatarUrl`
- **版本能力协商**：`/server/info` 增加 `apiVersion` / `minClientVersion` / `features[]`
- **管理员日志**：`GET /admin/logs?lines=200`（owner，环形 1000 条，自动脱敏 token/密码/消息内容）
- **0.1.1 全服公告频道**：服务器级单例 `room_announcement`（`kind:"announcement"`），所有人隐式可读、不写 `memberIds`；只有服主（以及开关打开时服主指定的发布人）能发布，其他人 403 `READ_ONLY`；`GET /rooms` 固定置顶 `pinned:true`
- **0.1.1 群公告板**：`GET/PUT /rooms/:id/notice` + `POST /rooms/:id/notice/read`，返回 `{text, updatedAt, updatedBy, updatedByName, readByCount, memberCount}`；更新广播 WS `notice_updated`
- **0.1.1 禁言**：`PATCH /rooms/:id {muteAll, muteAllUntil}`（全员禁言）+ `POST /rooms/:id/members/:userId/mute`（单人、定时、0 解除）；发言时 403 `MUTED`（带 `retryAfterSeconds`），到期读时自动解除
- **0.1.1 撤回时限**：普通成员只能撤回自己 2 分钟内的消息（超时 403 `TOO_LATE`）；有 `deleteMessages` 权限的不限时
- **0.1.1 @所有人**：消息带 `mentionsAll`，仅 creator/admin/有 `pinMessages` 权限者可用，每人每小时 3 次（超出 429 `TOO_MANY_MENTIONS`）
- **0.1.1 群主转让**：`POST /rooms/:id/transfer-owner {userId}`（仅当前 creator），原群主变 admin，广播 WS `room_owner_changed`
- **0.1.2 房间加密模式**：房间对象新增 `encryption: "server" | "e2ee"`（默认 `server`）；`server` 房间只收明文 `text`（带 `enc`/`att` → 400 `ENC_NOT_ALLOWED`），`GET /rooms/:id/keys` 等密钥接口 → 409 `NOT_E2EE`；`e2ee` 房间只收加密信封 `enc`（明文 → 403 `E2EE_REQUIRED`），消息 `text` 恒为空
- **0.1.2 私密聊天（Secret Chat）**：`POST /secret-chats/:nickname`（或 `POST /rooms/dm {encryption:"e2ee"}`）建 1:1 e2ee 会话，**双方必须是好友**，重复创建返回已有房间；与普通私聊是两条线程
- **0.1.2 设备绑定**：私密聊天的包裹密钥只发给**创建/首次参与的那台设备**，同账号第三台设备 `GET /keys` 返回空（`deviceBound:false`）、发布密钥/发消息 403 `E2EE_DEVICE_UNAUTHORIZED`（0.1.11 起席位**可以转移**：`POST /rooms/:id/keys/rebind` 显式认领，或原设备离线时 `GET /keys` 自动转移，见下文「私密聊天的密钥 + 设备席位」）
- **0.1.2 私密聊天不可变**：不能加人、改名、退出、删除、转成普通房间（400 `E2EE_IMMUTABLE`），也不支持转发（进出双向 403 `FORWARD_FORBIDDEN`）
- **0.1.2 旧数据迁移**：启动时自动给旧房间补 `encryption`——私聊有 `roomKeys` 或历史消息带 `enc` → `e2ee`，其余（含频道/群/全服公告）→ `server`
- **0.1.3 服务器生命周期（跑路/关停）**：`settings.lifecycle = {state: running|pending|closed, shutdownAt, immediate, note, migrate{name,url,fingerprint}, updatedAt, updatedBy}`；`GET/PUT /admin/lifecycle` + `POST /admin/lifecycle/cancel`（仅 owner）。**`closed` 后服务器只读**：已有账号仍可登录读历史，注册与所有写操作返回 `403 SERVER_CLOSED`；判定放在**启动时 + 每个请求/WS 帧**（不依赖定时任务），`pending` 到期自动转 `closed`
- **0.1.3 关停公告联动**：设置/修改/取消关停计划时，服务器**自动往全服公告频道发一条 `system:true` 的系统消息**（服主署名），文案按 spec 模板，迁移信息带 `migrateUrl` / `migrateName` 字段供客户端渲染跳转卡片；`system` 消息**不受 `retentionDays` 清理**
- **0.1.3 紧急公告**：`POST/GET/DELETE /admin/urgent-notice`（仅 owner，`text` ≤500 字符、`ttlHours?`、带 `id/createdAt/expiresAt`），WS 广播 `urgent_notice` / `urgent_notice_removed`；`/server/info` 与登录/注册响应带 `urgentNotice`（有效期内），供客户端未进主界面前弹窗
- **0.1.4 顺序数字 ID（uid）**：每个用户多一个 `uid`——**正整数、全服唯一、注册时按顺序分配（第一个注册的是 1，第二个 2）、永不变更、不接受客户端指定**；计数器是 `data/meta.json` 的 `nextUid`，注册时 `uid = nextUid++`。`uid` 与内部主键 `id`（`u_xxx` 随机串）并存，**`id` 语义不变，旧客户端不受影响**；`uid` 默认不展示（像微信号），昵称才是展示名
- **0.1.4 公开数据带 uid**：注册 / 登录 / `GET /users/me` 返回 `uid`；`GET /users/:nickname`、好友项、房间成员项都带 `uid`（客户端用来核对身份，列表类接口不额外暴露）
- **0.1.4 按 ID 找人**：`GET /users/by-uid/:uid`（鉴权，结构与 `GET /users/:nickname` 一致）；号码不存在 → 404 `USER_NOT_FOUND`，号码属于已注销账号 → 404 `USER_DELETED`；加好友可用 `POST /friend-requests/by-uid/:uid` 或在 body 里传 `uid`（旧昵称路径照旧可用）
- **0.1.4 uid 不可改**：`PATCH /users/me` 里出现 `uid` 整单 400 `IMMUTABLE_FIELD`（不静默改号，也不顺带写入同请求里的 bio/头像）；改昵称不影响 `uid`
- **0.1.4 老数据迁移**：启动时给没有 `uid` 的老用户按 `createdAt` 升序（相同则按 `id` 字典序）补 1..N，`nextUid = N+1`，写回 `users.json` + `meta.json`；**幂等**（重启多少次都不重排），**已注销墓碑也占号、号码不回收**——中途删号后号码空着，新用户继续往后排
- **0.1.5 多设备同时在线**：会话模型本来就是「**每台设备一个 token**」（`data/sessions.json` 里一条会话带 `userId + deviceId + deviceName`），同账号在手机/平板/电脑分别登录**互不踢人**，每台设备的 token 长期有效；WS 连接按 `deviceId` 区分（`wss.connections` 里同一账号可以有多条），**同账号的每条连接都会收到房间消息、`read`、`presence` 等广播**，推送不会只发给“最后一台”
- **0.1.5 已读按设备上报、服务端折叠取最大**：`POST /rooms/:id/read {lastSeq, deviceId?}` 把明细写进房间的 `deviceReads[userId][deviceId] = {lastReadSeq, updatedAt}`，`deviceId` 不传时取当前 token 的设备；服务端对同账号取**最大** `lastReadSeq` 折叠成**用户级**已读（写回原来的 `reads[userId]`），**对端看到的仍是用户级 `readBy`**，语义与旧版本完全一致。明细只增不减（同一设备重复报更小的值不回退）。`read` 事件新增 `deviceId` / `deviceSeq` 字段，同账号其他设备据此更新本地已读位置
- **0.1.5 设备列表与单独撤销**：`GET /devices` 每台设备一条 `{id,name,lastSeen,current,online,sessions}`（`online` = 这台设备当前是否有活跃 WS，多设备同时在线时会有多台 `true`）；`DELETE /devices/:id` **只撤销那一台**（失效它的 token 并断开它的 WS，`close code 4001 device revoked`），其他设备连接与 token 完全不受影响；撤销不存在的设备 / 别人的设备 404 `DEVICE_NOT_FOUND`
- **0.1.5 草稿同步**：`PUT /rooms/:id/draft {text}`（≤4000 字符，空串或纯空白 = 清除）→ `{ok,roomId,userId,draft}`；`GET /rooms/:id/draft` 取回；`GET /rooms` 里每个会话带 `draft: {text,updatedAt} | null`。草稿按**账号**存（不跟设备走），同账号跨设备共用一份，**按 `updatedAt` 后者覆盖**（服务器收到即打时间戳，写入后另一台设备会收到 WS `draft` 事件）；草稿是每用户一份，对方读到自己那份（别人的草稿读不到）
- **0.1.5 兼容**：`reads` / `readBy` / `GET /rooms/:id/reads` 的 `lastSeq` 仍是用户级折叠值（旧客户端无需改动）；新增的 `deviceReads` / `drafts` / `read` 帧的 `deviceId`·`deviceSeq` / `GET /devices` 的 `online`·`sessions` / `GET /rooms/:id/reads` 每项的 `devices` 明细全部是**只增字段**；旧 `rooms.json` 启动自动补 `deviceReads: {}`、`drafts: {}`，旧 `reads` 里的整数照旧参与取最大
- **0.1.6 换手机迁移（信令 + 可选中转）**：`POST /devices/migrate/start`（旧设备）→ 8 位一次性码 `{code, expiresIn:300, serverTime}`，绑定「发起账号 + 发起设备」，5 分钟过期、同一台旧设备重新生成会让旧码立即作废；`POST /devices/migrate/accept {code}`（新设备，同账号）→ 登记「已接管」，给旧设备推 WS `migrate_request{code,newDeviceId,newDeviceName}` 并返回旧设备信息；`POST /devices/migrate/complete {code}` → 标记完成、旧设备收 `migrate_done`、码立即失效
- **0.1.6 中转包（可选）**：`PUT /devices/migrate/:code/blob?offset=`（旧设备，≤200MB，`Content-Type: application/octet-stream`，不传 `offset` 即断点续传）、`HEAD` 返已收字节（`X-Migrate-Received-Bytes`）、`GET` 仅新设备可下（支持 `Range`）；服务器**只存不透明字节**，不解析、不解密、不落明文，`complete` 立即清理，24 小时没人取也清理
- **0.1.6 迁移安全**：码一次性（第二台设备抢接管 409 `MIGRATE_CODE_USED`）、5 分钟过期（`MIGRATE_CODE_EXPIRED`）、错误/已用完的码 400 `MIGRATE_CODE_INVALID`、别人的码 403 `MIGRATE_NOT_OWNER`、发起设备自己 accept 400 `MIGRATE_SAME_DEVICE`、**旧设备被撤销（`DELETE /devices/:id`）后码立即作废**；旧设备不在线时 `accept` 仍成功，状态以服务端记录为准（`GET /devices/migrate/:code` 补状态）
- **0.1.6 分工**：客户端 `.aegisbak` 加密包负责搬内容（identity / 房间密钥 / 本地消息库），**服务端不承担密钥或消息搬运**，只做接管信令与（可选）不透明字节中转
- **0.1.7 数字 ID 登录**：`POST /auth/login` 新增 `{identifier, password}`——`identifier` 是**纯数字（≤18 位）就按 `uid` 查用户**，否则按昵称（trim、不区分大小写），一个输入框既能填昵称也能填 `12` 这种号；**老的 `{nickname, password}` 请求体继续可用且语义一字未变**（只按昵称查，纯数字昵称的老用户走这条路仍能登录）
- **0.1.7 失败统一 401**：账号不存在 / 号码不存在 / 密码错 / 账号已注销一律 `401 AUTH_FAILED`「账号或密码错误」，响应体**逐字节相同**，不泄露“号存在但密码错”；服务器关停后仍可用数字 ID 登录（只读）
- **0.1.7 登录页查号**：`POST /auth/check {identifier}` → `{exists, uid?, nickname?}`（**只回这三个字段，没有任何密码相关字段**，已注销账号 `exists:false`），供登录页输入时实时提示“这个 ID 存在”；关停后也放行（只读、不写数据）
- **0.1.8 私密聊天密钥补发申请（WS `key_request`）**：客户端在某台设备缺当前 epoch 的包裹密钥时，通过 WS 发 `{t:"key_request", roomId, epoch}`；服务端校验**房间存在 + 是成员 + `encryption:"e2ee"`** 后，只向该房间**其他成员**的连接转发 `{t:"key_request", roomId, epoch, fromUserId, fromNickname}`。**不落库、不回执**，申请人自己（含同账号其它设备）不会收到自己发出的申请；房间不存在 404 `ROOM_NOT_FOUND`、非成员 403 `NOT_MEMBER`、普通房间 409 `NOT_E2EE`、`epoch` 非 0..1000000 的整数 400 `INVALID_PARAMETER`
- **0.1.8 私密聊天禁止截屏（房间字段 `screenProtected`）**：`encryption:"e2ee"` 的房间默认 `true`，随 `GET /rooms`、`GET /rooms/:id`、`POST /secret-chats/:nickname`、WS `room_updated` 等所有房间对象返回；普通房间恒 `false`。`PATCH /rooms/:id/screen-protection {screenProtected:boolean}`（也接受 `{enabled:boolean}`，客户端两种写法都兼容）双方成员均可改 → 写 `rooms.json`，广播 WS `screen_protected{roomId, enabled, screenProtected, updatedBy}` 与 `room_updated`（带完整房间），响应回显房间对象；普通房间 409 `NOT_E2EE`、非成员 403 `NOT_MEMBER`、值不是布尔 400 `INVALID_PARAMETER`
- **0.1.8 截屏提示（WS `screen_captured`）**：只有保护**关闭**（`screenProtected === false`）时才接受 `{t:"screen_captured", roomId, at?}`，向该房间**其他成员**转发 `{t:"screen_captured", roomId, fromUserId, at}`（`at` 缺省由服务器填当前时间，最长 64 字符）；**不落库、不回执**，截屏者自己收不到。保护开启时拒绝 403 `SCREEN_PROTECTED`；非成员 403 `NOT_MEMBER`、房间不存在 404 `ROOM_NOT_FOUND`。服务端只转发提示，不参与检测（检测由客户端在 Android 14+ 完成），也挡不住用另一台手机拍屏幕

- **0.1.9 HTTP gzip 压缩**：JSON 响应 **>1KB** 且 `Accept-Encoding` 含 `gzip` → `zlib.gzipSync` 压缩，回 `Content-Encoding: gzip` + 正确的 `Content-Length` + `Vary: Accept-Encoding`；**<1KB 不压**（压完可能更大）、**HEAD 不压**（没有 body）、**附件上传/下载一律不压**（二进制已经压过，重复压只费 CPU）
- **0.1.9 ETag / 304**：`GET /rooms`、`GET /rooms/:id/messages`、`GET /server/info`、`GET /users/me` 回内容哈希弱 ETag（`W/"<sha1-base64url>"`）；请求带 `If-None-Match` 且命中 → **304 + 空 body**（仍带 `ETag` 与 `Vary`），客户端不必重传/重解析整页 JSON。哈希**不含 `lastSeenAt`** 这种每次请求都被刷新的字段（否则永远命不中），`online` 参与哈希（上下线是真实变化）
- **0.1.9 分页收敛**：`GET /rooms/:id/messages` 默认 `limit=50`、上限 **200**（`?limit=999` 也只给 200）；`GET /rooms` 默认**仍内嵌 `members`**（老客户端依赖，见下），加 `?compact=1`（等价 `?withMembers=0`）才返回精简列表：**不带 `members`**、只给 `memberCount`，会话列表响应体可小一个数量级
- **0.1.9 推送合并（按连接协商）**：WS 连接带 `?coalesce=1` 时，同一房间 **200ms** 内的多条消息合并成一帧 `{t:"messages", items:[message,...]}`、`presence` **1s** 内合并成 `{t:"presence", items:[{userId,online},...]}`、`read` **500ms** 内合并成 `{t:"read", items:[{roomId,userId,deviceId,lastSeq,...}]}`；**窗口里只有 1 条时仍发原来的单条帧**（`{t:"message"}` / `{t:"presence"}` / `{t:"read"}`），**没带 `?coalesce=1` 的连接永远收单条帧**（老客户端零影响）。服务端可 `--coalesce` 强制全开、`--no-coalesce` 全关
- **0.1.9 带宽统计**：`GET /admin/stats` 新增 `bandwidth{bytesOut, bytesIn, wsFrames, since, bytesOutToday, bytesInToday, requests, notModified, gzipSavedBytes, coalescedFrames, uptimeSeconds}`（**只存内存，重启清零**，`since` 是本次启动时间），服主能看出压缩省了多少、304 命中几次、合并掉多少帧
- **0.1.9 版本字段与提示**：`/server/info` 与登录/注册响应新增 `serverVersion`（= `version`）、`minClientVersion`、`minClientApiVersion`、`recommendedClientVersion`、`features[]`；登录/注册接受可选 `{clientVersion, clientApiVersion}` 并记进会话（`sessions.json` 的 `clientVersion` / `clientApiVersion`），响应回 `warnings[]`：`CLIENT_TOO_OLD`（客户端太旧）/ `SERVER_TOO_OLD_FOR_CLIENT`（服务端太旧）/ `CLIENT_API_TOO_OLD`（协议低于下限，写操作会被 426）
- **0.1.9 协议过旧只挡写**：`clientApiVersion < 1.3` 的会话 **读接口照旧 200**、**写接口 426 `CLIENT_UPGRADE_REQUIRED`**（响应体与响应头都带 `minClientVersion`）；WS 侧同样只挡 `send/edit/delete/pin/forward/draft` 这些写帧，`read`/通话信令照旧放行；**不带 `clientApiVersion` 的老客户端不受任何限制**
- **0.1.11 私密聊天席位可转移**：`POST /rooms/:id/keys/rebind`（鉴权 + 成员，**仅私密聊天**）把该房间的设备席位**强制**绑到调用方当前 `deviceId`，并返回完整密钥视图（结构同 `GET /keys` 绑定成功时）+ `moved` / `previousDeviceId`；当前设备已是席位 → 直接回密钥、`moved:false`（幂等）；从同账号另一台设备抢过来 → `moved:true`、`previousDeviceId` = 旧设备，并给**旧设备**推 WS `secret_seat_moved{roomId,userId,fromDeviceId,toDeviceId,at}`
- **0.1.11 自动转移**：`GET /rooms/:id/keys` 在「当前设备没有席位」且「原席位设备**不在线**（没有活跃 WS 连接）」时自动把席位转给当前设备，响应带 `autoRebound:true`（其余字段不变），换新手机登录后私密聊天的历史消息立刻能解开；原设备**在线**时保持 0.1.2 老行为（空视图 + `deviceBound:false`，客户端据此提示“在旧设备上确认”）
- **0.1.11 兼容**：只**新增** `autoRebound` / `moved` / `previousDeviceId` 三个字段；`deviceBound` / `deviceId` / `encryption` 与 `PUT /keys`、`GET /keys/missing` 的语义一字未改；席位仍存在 `room.e2eeDevices`（`rooms.json` 落盘，重启保留）；`features` 新增 `e2ee_seat_rebind`
- **0.1.11 隐私**：服务端能在**同一账号的多台设备之间**转移密钥包裹的读取权（否则换设备就永远读不到历史），但**仍然不持有明文**——包裹密钥是每台设备公钥加密后的 blob，服务器只存、只转发、只记录席位归属，不解析、不解密、不落明文；旧设备保留的已下发 blob 无法收回（换机后请用 `DELETE /devices/:id` 撤销旧设备并清本地数据）

- **0.1.12 实时广播补齐**：① **WS `members` 快照与 `GET /rooms/:id/members` 完全同构**（以前只发 `{id,nickname}`，
  客户端整份覆盖 → 进出群/升降管理员/改名时全群 `role` 变回 `member`、`cardName` 清空、`online` 全灭）；
  ② `PATCH /users/me` 改昵称/头像/签名后推 WS `user_updated`（好友 ∪ 共同房间成员 ∪ 自己）；
  ③ 好友备注 / 删好友 / 拉黑与解除推单播帧 `friend_updated` / `friend_removed` / `block_updated`（发给双方）。
  四个新帧都是**只增字段**、不落库不重放，客户端按「旁路 hub」接即可（详见「资料 / 好友 / 拉黑的实时同步」）。

- 运行时：Node.js **v24**（只使用内置模块，`package.json` 都不需要）
- 服务版本：**0.1.11**（未发布阶段统一 0.1.x；正式发布时打 1.0.0。下文的 1.7/1.9.0 是**功能批次编号**，不是产品版本号）（公网由 Lead 统一部署升级，新增字段向后兼容，旧数据启动自动迁移：缺 `bio`/`avatarId`/`lastSeenAt` 时补默认值，缺 `encryption` 时按「有 keys/`enc` 的私聊 → e2ee，其余 → server」判定；缺 `uid` 时按 `createdAt` 升序补号并写回 `users.json` + `meta.json`（`nextUid`，只增不减）；房间缺 `deviceReads`/`drafts` 时补空对象、旧 `reads` 整数照旧参与折叠取最大；缺 `screenProtected` 时按加密模式补默认值——e2ee → `true`、server → `false`，显式 `false` 不会被覆盖；`settings.json` 里的 `lifecycle`/`urgentNotice` 重启保留，`pending` 到期在启动时自动转 `closed`；
房间缺 `cards`/`highlights`/`polls` 时补空对象/空数组（0.1.10），`room.cards` 里非成员或超 32 字的脏值启动时清掉/截断，
`room.highlights` 超过 200 条、`room.polls` 超过 50 个时丢最旧的；`settings.json` 缺 `lowBandwidth` 时按 `false`（普通模式））
- 默认监听：`127.0.0.1:8080`（HTTP）；配置 `tlsCert`/`tlsKey` 后额外监听 `8443`（HTTPS）
- 数据目录：`server/data/`（可用 `--data` 指定）
- 测试：
`node server/test/smoke.mjs`（自带最小 WS 客户端，**2807 项断言**）、
`node server/test/https-smoke.mjs`（HTTPS/WSS 冒烟，10 项断言）

## 目录结构

```
server/
├── config.json          启动默认配置（name/host/port/httpsPort/tlsCert/tlsKey/retentionDays/registration/memberCap/inviteCode/avatarId）
├── README.md            本文件
├── src/
│   ├── server.mjs       入口：HTTP 路由、认证、社交/成员/群管理/在线/已读、流式上传、消息逻辑、服务器生命周期/紧急公告、设备迁移（换手机）、WS 事件与通话中继
│   ├── store.mjs        JSON 持久化（原子写）+ 用户/会话/房间/消息/附件/动态/好友/拉黑/密钥/设置/加入申请/设备迁移
│   ├── logger.mjs       环形内存日志（GET /admin/logs，自动脱敏）
│   └── ws.mjs           手写 RFC 6455 WebSocket 服务端（握手 + 帧 + ping/pong）
├── test/
│   ├── smoke.mjs        端到端 smoke 测试（零依赖）
│   └── https-smoke.mjs  HTTPS + WSS 冒烟测试（需要证书，见 HTTPS 章节）
└── data/                运行时数据（首次启动自动创建）
    ├── meta.json        owner、数据版本、`nextUid`（0.1.4 顺序数字 ID 的下一个可用号码，只增不减）
    ├── users.json       用户（`uid` 顺序数字 ID + 密码只存 scrypt 哈希；publicKey / blocked / deletedAt 软删除墓碑；bio / avatarId / lastSeenAt 资料字段）
    ├── sessions.json    会话/设备（只存 token 的 sha256 哈希、deviceId/deviceName、lastSeen、撤销标记）
    ├── rooms.json       频道 / 群 / 私聊 + 角色权限 + 邀请码 + 加密模式(encryption) + e2ee 设备席位 + 包裹密钥
    │                    + 已读回执（reads 用户级折叠值 + deviceReads 设备明细）+ 草稿（drafts，每用户一份）
    │                    + 截屏保护（screenProtected，私密聊天默认 true，普通房间 false）
    ├── settings.json    管理端保存的运行时设置（覆盖 config.json 默认值）
    ├── uploads.json     附件元数据（上传者、文件名、mime、随机存储名）
    ├── uploads/
    │   └── <随机名>.bin 附件原始字节（服务器不解析内容）
    ├── posts.json       动态 / 帖子（作者快照、text、attachmentId、archived）
    ├── friends.json     好友关系（对称；createdAt / per-user 备注）
    ├── friend-requests.json 好友申请（pending / accepted / rejected）
    ├── join-requests.json   房间加入申请（pending / approved / rejected）
    ├── room-invites.json    群邀请回执（别人把我直接拉进群；pending / accepted / rejected / stale）
    ├── migrations.json      设备迁移（0.1.6）：8 位一次性迁移码、发起/接管设备、状态与过期时间
    │                        （只放假信令与字节数；不存任何密钥或消息内容）
    ├── migrations/
    │   └── <随机名>.blob    迁移中转包原始字节（客户端已加密的不透明数据，服务器不解析；complete 即删）
    └── messages/
        └── <roomId>.json  房间消息 { roomId, lastSeq, messages: [] }
```

## 启动

```powershell
# 默认：读取 server/config.json，监听 127.0.0.1:8080，数据写到 server/data
node server/src/server.mjs
```

常用参数（覆盖 config.json 中的同名配置）：

```powershell
node server/src/server.mjs --port 9000
node server/src/server.mjs --host 0.0.0.0 --port 8080
node server/src/server.mjs --data ./runtime-data
node server/src/server.mjs --retention-days 7      # 0 = 永久保留
node server/src/server.mjs --registration invite   # open | invite | closed
node server/src/server.mjs --migrate-ttl 60       # 设备迁移码有效期（秒，默认 300，自测过期用）
node server/src/server.mjs --coalesce              # 所有 WS 连接都合并推送（默认只合并带 ?coalesce=1 的连接）
node server/src/server.mjs --no-coalesce           # 关闭推送合并（全部单条帧，排障/测试用）
node server/src/server.mjs --help

# 同时开 HTTPS（HTTP 8080 保留）；证书路径相对 server/ 或写绝对路径
node server/src/server.mjs --host 0.0.0.0 --port 8080 --https-port 8443 `
  --tls-cert ../tools/tls/server.crt --tls-key ../tools/tls/server.key
```

启动成功会打印（`--port 0` / `--https-port 0` 用于测试时随机端口）：

```
Aegis Server "Aegis Official" 已启动
listening on http://127.0.0.1:8080
listening on https://127.0.0.1:8443
[aegis:tls] HTTPS 已启用，证书: ...\server\..\tools\tls\server.crt
data dir: ...\server\data
retentionDays: 30 (0 = 永久), registration: open, memberCap: 不限
```

按 `Ctrl+C`（SIGINT/SIGTERM）优雅关闭。

> 日志前缀统一为 Aegis：`[aegis]` / `[aegis:ws]` / `[aegis:http]` / `[aegis:tls]` / `[aegis:retention]` / `[aegis:settings]` / `[aegis:config]`。

## 配置

`server/config.json`（启动默认值）：

```json
{
  "name": "Aegis Official",
  "host": "127.0.0.1",
  "port": 8080,
  "httpsPort": 8443,
  "tlsCert": "",
  "tlsKey": "",
  "retentionDays": 30,
  "registration": "open",
  "memberCap": 0,
  "inviteCode": "",
  "avatarId": null
}
```

| 字段 | 说明 |
|---|---|
| 
ame` | 服务器名称，`GET /server/info` 与 `GET /admin/settings` 返回 |
| `host` / `port` | HTTP 监听地址，默认只监听本机；公网部署改成 `0.0.0.0` |
| `httpsPort` | HTTPS 监听端口（默认 8443；只有配置了证书才会启用） |
| `tlsCert` / `tlsKey` | 服务器证书/私钥 PEM 路径；相对路径基于 `server/`，绝对路径原样使用；两者必须同时配置（环境变量 `CHATUI_TLS_CERT` / `CHATUI_TLS_KEY` 可覆盖） |
| `retentionDays` | 消息保留天数，`0` = 永久；超期消息在启动时、每 60 秒，以及**修改设置后立即**清理 |
| `registration` | `open` 允许注册；`invite` 必须带正确邀请码；`closed` 关闭注册 |
| `memberCap` | 服务器成员（注册用户）上限，`0` = 不限；达到上限后注册返回 403 `MEMBER_LIMIT_REACHED` |
| `inviteCode` | `registration=invite` 时使用的邀请码；为空时切到 invite 会自动生成一个 |
| `avatarId` | 服务器头像对应的附件 id（必须是已上传的 image/*）；
ull` = 未设置；启动时若附件不存在自动忽略 |

### 配置优先级

`命令行参数` > `data/settings.json`（`PUT /admin/settings` 保存的运行时设置）> `config.json`。

- `PUT /api/v1/admin/settings` 会**持久化到数据目录的 `settings.json`**，重启后仍然生效；
  不再需要为了改名字/注册方式去手改 `config.json` 并重启。
- 0.1.3 的 `lifecycle`（关停计划）与 `urgentNotice`（紧急公告）同样存在 `data/settings.json`，
  但只能通过 `/admin/lifecycle`、`/admin/urgent-notice` 修改（`PUT /admin/settings` 不会覆盖它们）；重启保留，
  `pending` 的 `shutdownAt` 若已过期，启动时直接判定为 `closed`。
- 命令行显式传入的 `--retention-days` / `--registration` 优先级最高，方便运维临时覆盖。
- 注册的第一个账号自动成为服务器 **owner**，只有 owner 可以读写 `/admin/settings` 和读取 `/admin/stats`。

## HTTPS（自签证书 + 客户端证书锁定）

公网服务器使用**自签证书 + App 内置证书锁定（pinning）**，不依赖域名/公共 CA：

- 证书含 SAN：`IP:8.163.40.39`、`IP:127.0.0.1`、`DNS:localhost`，有效期 5 年（2026-10-25 → 2031-10-25）。
- 私钥**只放服务器** `/opt/chatserver/tls/server.key`（权限 `600`，目录 `700`）；本地开发副本在 `tools/tls/`，不要发到公网。
- 客户端把服务器证书 PEM 打包在 `ChatUI/app/src/main/res/raw/tls_official_cert.pem`；官方地址
  `https://8.163.40.39:8443` 使用自定义 `TrustManager`（只信任该证书）+ OkHttp 默认 hostname 校验（IP SAN）。
- 手动添加的其它服务器仍走系统 CA；`http://` 明文服务器仍可用（客户端会显示明文警告）。
- **换证书 = 必须发新版 App**：内置证书不匹配时客户端会报“服务器证书校验失败（CERT_PIN_MISMATCH）”。

生成（本机已有私钥时跳过；仓库 `tools/tls/` 保存本地副本）：

```powershell
# JDK keytool 生成自签证书（SAN 含公网 IP 与本机回环），再用 Java/openssl 导出 PEM
keytool -genkeypair -alias chatserver -keyalg RSA -keysize 2048 -validity 1825 `
  -dname "CN=Aegis Server, OU=Aegis, O=Aegis, L=Guangzhou, ST=Guangdong, C=CN" `
  -ext "SAN=IP:8.163.40.39,IP:127.0.0.1,DNS:localhost" `
  -keystore server.p12 -storetype PKCS12 -storepass <密码> -keypass <密码>
```

部署：

```bash
mkdir -p /opt/chatserver/tls && chmod 700 /opt/chatserver/tls
# 上传 server.crt / server.key 到 /opt/chatserver/tls/
chmod 600 /opt/chatserver/tls/server.key
# config.json 增加（或 systemd ExecStart 加 CLI 参数）：
#   "httpsPort": 8443,
#   "tlsCert": "/opt/chatserver/tls/server.crt",
#   "tlsKey": "/opt/chatserver/tls/server.key"
systemctl restart chatserver
```

systemd 方式也可以直接加启动参数：

```ini
ExecStart=/usr/bin/node /opt/chatserver/src/server.mjs \
  --https-port 8443 --tls-cert /opt/chatserver/tls/server.crt --tls-key /opt/chatserver/tls/server.key
```

验证：

```bash
curl --cacert /opt/chatserver/tls/server.crt https://8.163.40.39:8443/api/v1/server/info
# 本机（证书含 127.0.0.1 SAN）：
curl --cacert /opt/chatserver/tls/server.crt https://127.0.0.1:8443/api/v1/server/info
# WebSocket：客户端连 wss://8.163.40.39:8443/ws?token=...
```

安全组需要放行 TCP 8443（保留 8080 用于 HTTP 过渡）。HTTPS 与 HTTP 共用同一套路由和 WS 广播：
同一条连接注册表同时服务两个监听端口，协议逻辑没有分叉。

## 认证

- 注册 / 登录成功返回 `token`，之后所有需要认证的接口带请求头：`Authorization: Bearer <token>`。
- 注册 / 登录可选传 `deviceId` / `deviceName`（缺省时分别自动生成 `d_<uuid>` 与 `未命名设备`），用于设备管理。
- 登录标识符 `identifier` 可以填**昵称**，也可以填**数字 ID（uid）**：纯数字（≤18 位）按 `uid` 查，其余按昵称查（trim、不区分大小写）；老字段 `{nickname, password}` 继续可用，只按昵称查。详见「[用数字 ID 登录（0.1.7）](#用数字-id-登录017)」。
- 昵称唯一且**不区分大小写**（`Alice` 与 `alice` 是同一个昵称）。
- 密码最短 6 位，服务端用 `scrypt`（N=16384, r=8, p=1）+ 随机盐哈希后存储。
- 令牌 32 字节随机串，服务器只保存其 SHA-256 哈希。
- **设备被撤销后，该设备对应的 token 立即失效**，后续请求返回 401 `UNAUTHORIZED`
  （如果该设备还有在线 WebSocket，会被服务端以 close code `4001` 断开）。
- 令牌本身不过期；退出登录 = 撤销当前设备（`DELETE /api/v1/devices/:id`）。

## REST API

Base URL：`http://<host>:<port>/api/v1`，请求/响应均为 UTF-8 JSON（附件下载返回原始字节）。

| 方法 | 路径 | 认证 | 说明 |
|---|---|---|---|
| GET | `/server/info` | 否 | 旧字段 `{name, version, retentionDays, registration}` + 新字段 `{apiVersion, minClientVersion, features[], avatarId, avatarUrl, lifecycle, urgentNotice}`（0.1.3：`lifecycle` 关停状态、`urgentNotice` 有效期内紧急公告，未进主界面前弹窗用）；**0.1.9** 再加 `serverVersion`（= `version`）、`minClientApiVersion`、`recommendedClientVersion`，并带 **ETag**（`If-None-Match` 命中 → 304 空体）、支持 **gzip** |
| POST | `/auth/register` | 否 | `{nickname, password, inviteCode?, publicKey?, deviceId?, deviceName?, clientVersion?, clientApiVersion?}` → `{token, user, device, lifecycle, urgentNotice, serverVersion, apiVersion, minClientVersion, recommendedClientVersion, features, clientVersion, clientApiVersion, warnings[]}`（0.1.9 版本字段）（`user.uid` 为 0.1.4 顺序数字 ID，**不接受客户端指定**）；服务器 `closed` 后注册关闭（403 `SERVER_CLOSED`） |
| POST | `/auth/login` | 否 | `{identifier, password, deviceId?, deviceName?, clientVersion?, clientApiVersion?}` → `{token, user, device, lifecycle, urgentNotice, serverVersion, apiVersion, minClientVersion, recommendedClientVersion, features, clientVersion, clientApiVersion, warnings[]}`（0.1.9：`warnings[]` 见「版本不一致提示」；`clientVersion` 记进 `sessions.json`）；0.1.7：`identifier` 可以是**数字 ID（纯数字 ≤18 位，按 `uid` 查）或昵称**，老请求体 `{nickname, password}` 继续可用（只按昵称查）；失败统一 401 `AUTH_FAILED`「账号或密码错误」；0.1.3：服务器 `closed` 后**仍然可以登录**（只读） |
| POST | `/auth/check` | 否 | 0.1.7 登录页查号：`{identifier}` → `{exists, uid?, nickname?}`（**只这三个字段**，不含任何密码信息）；已注销账号 `exists:false`；`identifier` 非字符串/空白 400 `INVALID_PARAMETER`；关停后仍可用 |
| GET | `/devices` | 是 | 当前用户设备列表 `[{id,name,lastSeen,current,online,sessions}]`（0.1.5：`online` = 该设备当前是否有活跃 WS，多设备同时在线时会有多台 `true`；`sessions` = 该设备下的会话数） |
| DELETE | `/devices/:id` | 是 | 撤销指定设备（该设备全部会话立即失效、**只断开这台设备的 WS**，`close 4001 device revoked`；也允许撤销当前设备）→ `{ok,revoked,current}`；设备不存在/不是自己的 → 404 `DEVICE_NOT_FOUND` |
| DELETE | `/devices?scope=others` | 是 | 撤销除当前会话外的所有设备 → `{ok,revoked}` |
| POST | `/devices/migrate/start` | 是 | 0.1.6 **换手机·旧设备**：生成 8 位一次性迁移码 → `{code, expiresIn:300, serverTime, expiresAt, device:{id,name}, blob:{maxBytes,receivedBytes}, cancelledPrevious, hint}`；码绑定「发起账号 + 发起设备」，5 分钟过期（`--migrate-ttl` 可改，仅自测），同一台旧设备重新 start 会让上一个还没被接管的码立即作废 |
| POST | `/devices/migrate/accept` | 是 | 0.1.6 **换手机·新设备**：`{code}` → `{code,status:"accepted",reused,acceptedAt,sessionExpiresAt,expiresIn,oldDevice:{id,name,online,notified},newDevice,blob}`；接管成功给旧设备推 WS `migrate_request`；同一台新设备重复 accept 幂等（`reused:true`），另一台抢 → 409 `MIGRATE_CODE_USED`，发起设备自己 accept → 400 `MIGRATE_SAME_DEVICE`；旧设备不在线也能 accept（`oldDevice.online:false`、`notified:false`） |
| POST | `/devices/migrate/complete` | 是 | 0.1.6 `{code}` → `{ok,status:"completed",completedAt,blobBytes,blobPurged,notified}`；给**另一台**设备推 WS `migrate_done`，码立即失效、中转包立即删除；参与双方都能调，未接管 409 `MIGRATE_NOT_ACCEPTED` |
| GET | `/devices/migrate/:code` | 是 | 0.1.6 迁移状态（只有参与的两台设备）：`{code,status,role,expiresIn,acceptedAt,sessionExpiresAt,completedAt,oldDevice,newDevice,blob:{maxBytes,receivedBytes,uploaded,downloadable},serverTime}`；旧设备错过 WS 时靠它补状态（终态也能查，终态记录 24h 后彻底删除） |
| DELETE | `/devices/migrate/:code` | 是 | 0.1.6 取消迁移（参与双方）→ `{ok,status:"cancelled",blobBytes,blobPurged}`，给另一台推 WS `migrate_cancelled`；已完成 409 `MIGRATE_ALREADY_COMPLETED` |
| PUT | `/devices/migrate/:code/blob?offset=N` | 是（**旧设备**） | 0.1.6 中转包分块上传：`Content-Type: application/octet-stream` + `Content-Length`；不传 `offset` = 从已收字节续传、`offset=0` = 丢弃重传、其它值必须等于已收字节（否则 409 `MIGRATE_BLOB_OFFSET_MISMATCH`）→ `{ok,offset,receivedBytes,maxBytes,uploaded}`；累计 >200MB → 413 `MIGRATE_BLOB_TOO_LARGE`（先回 413 再断开，不读进内存）；非 octet-stream 415、缺 `Content-Length` 411 |
| HEAD | `/devices/migrate/:code/blob` | 是（参与双方） | 0.1.6 已收字节：无 body，读 `X-Migrate-Received-Bytes`（`Content-Length` 同值）/`X-Migrate-Max-Bytes`/`X-Migrate-Status`，客户端据此续传 |
| GET | `/devices/migrate/:code/blob` | 是（**仅新设备**） | 0.1.6 中转包下载：原始字节 + `Accept-Ranges: bytes`（206/416），服务器不解密不解析；还没上传 404 `MIGRATE_BLOB_NOT_FOUND`；旧设备来下 403 `MIGRATE_NOT_OWNER`；完成后码失效 → 400 |
| POST | `/uploads` | 是 | **流式上传（推荐）**：`Content-Type: application/octet-stream` + `Content-Length`，元数据用 `?filename=&mime=` 或 `X-File-Name`/`X-File-Mime` 头；单文件 ≤10MB → `{id,url,filename,mime,size,createdAt}`。**兼容旧版** `{filename, mime, data(base64)}` JSON；并发每用户 2 / 全局 8，超出 429 `TOO_MANY_UPLOADS` |
| GET | `/uploads/:id` | 是 | 原始字节 + `Content-Type` / `Content-Disposition`（任意登录用户可读）；支持 `Range: bytes=`（206/416）流式下载 |
| GET | `/rooms` | 是 | 我加入的房间（含全服公告，固定在第一条）：`[{id,name,kind,encryption,description,creatorId,role,defaultPermissions,joinApproval,pinned,muteAll,muteAllUntil,members:[{id,uid,nickname,role,muteUntil,bio,avatarId,avatarUrl,online,lastSeenAt}],createdAt,memberCount}]`；**0.1.9**：默认**仍内嵌 `members`**（老客户端兼容），`?compact=1`（= `?withMembers=0`）改为**精简模式**——不带 `members`、只给 `memberCount`，`?withMembers=1` 显式要成员；带 **ETag**（命中 → 304）、支持 **gzip**；`encryption` 为 `server`/`e2ee`；0.1.5 每个会话额外带 `draft: {text,updatedAt}|null`（只本人可见）；全服公告额外带 `canPost/publicRead/publicWrite/announcementPosters` |
| GET | `/rooms/search?q=名称` | 是 | 按名称搜索 channel/group（大小写不敏感、含子串）；`[{id,name,kind,memberCount,joinApproval}]`，最多 20 条 |
| POST | `/rooms` | 是 | `{name, kind:"channel"\|"group", description?, defaultPermissions?, joinApproval?, encryption?}` → room；名称唯一（同名 409 `ROOM_NAME_TAKEN`）；**频道/群固定 server**：传 `encryption:"e2ee"` → 400 `E2EE_ONLY_DM` |
| PATCH | `/rooms/:id` | 是（creator/admin） | `{name?, description?, defaultPermissions?, joinApproval?, muteAll?, muteAllUntil?, encryption?}` → room；改名同样要求名称唯一；DM 不支持（400）；**`encryption` 创建后不可更改**（传不同值 400 `E2EE_IMMUTABLE`，同值幂等放行）；WS 广播 `room_updated`，带 `muteAll`/`muteAllUntil` 时再广播 `room_mute_updated`（禁言实时同步）。全服公告频道只允许服主改 `name`（其它字段 400） |
| PATCH | `/rooms/:id/screen-protection` | 是（**私密聊天双方成员**） | 0.1.8 `{screenProtected:boolean}`（也接受 `{enabled:boolean}`）→ 回显房间对象（`screenProtected` 已更新）；只对 `encryption:"e2ee"` 有效（普通房间 409 `NOT_E2EE`、非成员 403 `NOT_MEMBER`、值不是布尔 400 `INVALID_PARAMETER`）；写 `rooms.json` 并广播 WS `screen_protected{roomId,enabled,screenProtected,updatedBy}` + `room_updated`（带完整房间） |
| DELETE | `/rooms/:id` | 是（creator） | 删除群/频道（含消息文件、加入申请）→ `{ok:true}`；WS 广播 `room_deleted` |
| POST | `/rooms/dm` | 是 | `{nickname, encryption?}` → 与对方的 2 人私聊（**双方必须是好友**，否则 403 `NOT_FRIENDS`；普通私聊已有房间不受影响）。`encryption:"e2ee"` 等价于 `POST /secret-chats/:nickname`（建私密聊天） |
| POST | `/secret-chats/:nickname` | 是 | 创建（或取回已有的）**私密聊天**：`{nickname}` 也可放 body 走 `POST /secret-chats` → room（`kind:"dm"`, `encryption:"e2ee"`）；双方必须是好友（403 `NOT_FRIENDS`）、不能是自己（400）、被拉黑 403 `BLOCKED`；重复创建返回同一条；与普通私聊互不复用 |
| GET | `/rooms/:id/messages?afterSeq=0&limit=50` | 是 | `{messages:[...], lastSeq}`；**0.1.9**：默认 `limit=50`、上限 **200**（超出按 200 截断），带 **ETag**（`If-None-Match` 命中 → 304 空体）与 **gzip** |
| POST | `/rooms/:id/messages` | 是 | `{text?, enc?, att?, clientMsgId, replyToId?, kind?, attachmentId?, durationMs?, mentionsAll?, cardUserId?}` → message（需 `sendMessages` 权限；`kind` 支持 image/file/voice/card，**`kind:"card"` 必须带 `cardUserId`**（目标必须是本服务器的活跃用户，否则 400 `CARD_USER_NOT_FOUND`），见「名片消息」；`mentionsAll` 受限频与权限，见「@所有人」；被禁言 403 `MUTED`、公告频道非发布者 403 `READ_ONLY`）。**模式互斥**：`server` 房间必须明文 `text`，带 `enc`/`att` → 400 `ENC_NOT_ALLOWED`；`e2ee` 房间必须 `enc`（否则 400 `ENC_REQUIRED`）、`text` 必须为空（明文 403 `E2EE_REQUIRED`）、带 `forwardedFrom` 403 `FORWARD_FORBIDDEN`、非绑定设备 403 `E2EE_DEVICE_UNAUTHORIZED` |
| GET | `/rooms/:id/pinned` | 是 | `[message]` |
| POST | `/rooms/:id/read` | 是（成员） | `{lastSeq, deviceId?}` 上报已读（只增不减；0.1.5 按设备上报）→ `{ok,roomId,userId,deviceId,lastSeq,deviceLastSeq,updatedAt}`（`lastSeq` = 用户级折叠最大值，`deviceLastSeq` = 本设备位置），并 WS 广播 `read`（带 `deviceId`/`deviceSeq`）；`deviceId` 默认取当前 token 的设备，传别人的设备 400 `INVALID_DEVICE` |
| GET | `/rooms/:id/notice` | 是（成员） | 群公告板 `{text,updatedAt,updatedBy,updatedByName,readByCount,memberCount}`；DM 400 |
| PUT | `/rooms/:id/notice` | 是（creator/admin） | `{text}`（空字符串 = 清除）更新公告板并重置已读 → notice；WS 广播 `notice_updated` |
| POST | `/rooms/:id/notice/read` | 是（成员） | 上报已读 → `{ok,roomId,userId,readAt,readByCount,memberCount}`；WS 广播 `notice_read` |
| GET | `/rooms/:id/reads` | 是（成员） | `[{userId,lastSeq,devices:[{deviceId,lastReadSeq,updatedAt}]}]`，覆盖房间全部成员（没上报过为 0）；`lastSeq` 是同账号各设备取最大后的**用户级**值（0.1.5），`devices` 是明细（最多 20 台） |
| GET | `/rooms/:id/draft` | 是（成员） | 0.1.5 取自己的草稿 `{roomId,userId,draft:{text,updatedAt}\|null}` |
| PUT | `/rooms/:id/draft` | 是（成员） | 0.1.5 写草稿 `{text}`（≤4000 字符，空串/纯空白 = 清除，非字符串 400 `INVALID_PARAMETER`）→ `{ok,roomId,userId,draft}`；同账号跨设备共用一份、后者覆盖，WS 给同账号**其它设备**推 `draft` |
| DELETE | `/rooms/:id/draft` | 是（成员） | 0.1.5 清除草稿（等价于 `PUT {text:\"\"}`）→ `{ok,roomId,userId,draft:null}` |
| GET | `/rooms/:id/presence` | 是（成员） | `[{userId,online}]` 房间成员在线状态 |
| GET | `/rooms/:id/members` | 是（成员） | `[{id,uid,nickname,role,cardName,online,deleted,muteUntil,bio,avatarId,avatarUrl,lastSeenAt}]` 房间成员列表（`cardName` 群名片、`muteUntil` 个人禁言到期时间，未设置为 null；已注销成员 deleted=true、昵称显示“已注销用户”）。**WS `members` 快照与此结构完全一致**（0.1.12） |
| POST | `/rooms/:id/members` | 是（有 `inviteUsers` 权限，且被邀请者是好友） | `{nickname}` **审核制邀请**（0.1.14）→ `{status:"pending",inviteId,roomId,roomName,inviterId,inviterName,targetId,targetName,invite}`，**对方还不是成员**，等他在通讯录「群审核」里同意；`{nickname,force:true}`（仅 creator/admin）则直接加入 → 房间对象 + `status:"added"`，普通成员带 `force` 403 `FORBIDDEN`。DM 不允许（400）；重复 409 `ALREADY_MEMBER`；满员 403 `ROOM_FULL`；非好友 400 `NOT_FRIENDS`；无权限 403 `FORBIDDEN` |
| POST | `/rooms/:id/members/:nickname/promote` | 是（creator） | 提升为管理员 → room；已是管理员 409 `ALREADY_ADMIN`；WS 广播 `member_updated` |
| POST | `/rooms/:id/members/:nickname/demote` | 是（creator） | 取消管理员 → room；不是管理员 409 `NOT_ADMIN` |
| DELETE | `/rooms/:id/members/me` | 是（成员） | 退出房间（房主退出也允许，房间保留）→ `{ok:true}`；私密聊天不可退出（400 `E2EE_IMMUTABLE`） |
| POST | `/rooms/:id/leave` | 是（成员） | 退出房间（等价别名）→ `{ok:true,roomId,role}`；私密聊天不可退出（400 `E2EE_IMMUTABLE`） |
| POST | `/rooms/:id/transfer-owner` | 是（creator） | `{userId}` 房间级群主转让 → `{ok,roomId,creatorId,creatorName,previousOwnerId,room}`；原群主变 admin；WS 广播 `room_owner_changed`；DM/公告频道 400/403 |
| POST | `/rooms/:id/members/:userId/mute` | 是（有 `kickUsers` 权限） | `{durationMinutes}`（0 = 解除，1~525600）单人禁言 → `{ok,roomId,userId,nickname,muted,muteUntil}`；WS 广播 `member_muted` 与 `room_mute_updated`（整间房禁言快照，解除也广播）；不能禁言房主/自己，非 creator 不能禁言管理员 |
| DELETE | `/rooms/:id/members/:nickname` | 是（有 `kickUsers` 权限） | 移除成员 → `{ok:true,roomId,userId}`；不能移除房主；非 creator 不能移除管理员 |
| POST | `/rooms/:id/invite-link` | 是（有 `inviteUsers` 权限） | `{reset?:true}` 生成/重置邀请码 → `{roomId,code,url,joinApproval}` |
| GET | `/join/:code` | 是 | 邀请链接预览 `{roomId,name,kind,description,memberCount,joinApproval,alreadyMember}`；无效 404 `INVITE_LINK_INVALID` |
| POST | `/rooms/join` | 是 | `{code}` 或 `{roomId}` → `{status:"joined",room}`；需要审批时返回 `{status:"pending",request,room}`；重复加入 409 `ALREADY_MEMBER`；DM 400 |
| POST | `/rooms/:id/join` | 是 | 按 roomId 加入/申请（搜索后“加入群聊/频道”用）：`joinApproval=false` → `{status:"joined",room}`；`true` → `{status:"pending",request,room}`；DM 400；重复 409 `ALREADY_MEMBER`；pending 409 `REQUEST_PENDING`；满员 403 `ROOM_FULL` |
| POST | `/rooms/join-request` | 是 | `{code \| roomId, message?}`（二选一）显式提交加入申请 → `{status:"pending",request}`；同时给在线管理员推 WS `join_request` |
| GET | `/rooms/:id/join-requests?status=pending` | 是（creator/admin） | 加入申请列表 `[{id,roomId,userId,nickname,roomName,message,status,...}]` |
| POST | `/rooms/:id/join-requests/:requestId/approve` | 是（creator/admin） | 通过申请并加为成员 → `{ok:true,request}` |
| POST | `/rooms/:id/join-requests/:requestId/reject` | 是（creator/admin） | 拒绝申请 → `{ok:true,request}` |
| GET | `/rooms/invites` | 是 | **0.1.14 通讯录「群审核」**：`{items:[{id,type:"invite"\|"join_request",roomId,roomName,inviterId,inviterName,targetId,targetName,createdAt,status,(join_request: requestId,userId,userName,message)}],count}`。`invite` = 别人邀请我进群（pending 时我**还没进群**；`force` 拉的则我已在群里、这条是回执）；`join_request` = 待我审批的入群申请；房间被删 → 该条标记 stale 并消失 |
| POST | `/rooms/invites/:inviteId/accept` | 是（被邀请人本人） | **同意才真的进群**（pending → 写成员 + 广播 `member_joined`）→ `{ok:true,invite,room}`；`force` 拉入的回执只标记 accepted；别人的邀请 403 `FORBIDDEN`；已处理 409 `INVITE_NOT_PENDING`；不存在 404 `INVITE_NOT_FOUND` |
| POST | `/rooms/invites/:inviteId/reject` | 是（被邀请人本人） | 拒绝群邀请 → `{ok:true,invite}`（pending 邀请直接作废、我本来没进群；`force` 拉入的回执则退出该群并广播 `member_left`）；同上 403/409/404 |
| GET | `/rooms/:id/files?type=file\|image\|voice&cursor=&limit=50` | 是（成员） | **0.1.10 群文件**：从附件消息聚合 `{roomId,items:[{id,messageId,name,size,mime,uploaderId,uploaderName,uploaderCardName,createdAt,url,type,seq,durationMs}],nextCursor,type,limit}`；`limit` 默认 50、上限 200，`cursor` = 上一页最后一条 `seq`；只含当前用户可见消息 |
| GET | `/rooms/:id/files/stats` | 是（成员） | **0.1.10** `{roomId,count,bytes,byType:{file,image,voice},bytesByType:{file,image,voice},uploaders:[{uploaderId,uploaderName,count,bytes}],latestAt}` |
| DELETE | `/rooms/:id/files/:messageId` | 是（`deleteMessages`） | **0.1.10** 删一个群文件条目：**真删消息**（软删 `deletedAt` + 广播 `deleted`，附件字节不 GC）→ `{ok,roomId,messageId,attachmentId,removed,mode:"message_soft_deleted"}` + WS `file_removed`；非附件消息 400、跨房间 404 |
| GET | `/rooms/:id/highlights` | 是（成员） | **0.1.10 精华消息**：`{roomId,items:[{messageId,createdAt,byId,byName,missing,message}],count,max:200,canManage}`（原消息已删 → `missing:true`,`message:null`） |
| POST | `/rooms/:id/highlights` | 是（creator/admin） | **0.1.10** `{messageId}` → `{ok,created,roomId,messageId,highlight,count,max}`；**幂等**（重复设置 `created:false`，不刷新时间）；已删除消息 400、不在本房间 404；新增时广播 `highlight_added` |
| DELETE | `/rooms/:id/highlights/:messageId` | 是（creator/admin） | **0.1.10** 取消精华 → `{ok,removed,roomId,messageId,count}`；没设过也 200（`removed:false`）；删掉时广播 `highlight_removed` |
| PUT | `/rooms/:id/members/me/card` | 是（本人，成员） | **0.1.10 群名片**：`{cardName}`（≤32 字符，空串 = 清除）→ `{ok,roomId,userId,cardName,nickname,member}`；非成员 403 `NOT_MEMBER`、DM 400、全服公告频道 403 `READ_ONLY`；WS `member_card_updated` + `members` |
| POST | `/rooms/:id/polls` | 是（成员） | **0.1.10 群投票**：`{question≤200, options[2..10]≤80, multiple?, anonymous?, durationHours?≤720}` → 投票对象；存 `room.polls`（≤50 丢最旧）；WS `poll_created` |
| GET | `/rooms/:id/polls?status=all\|open\|closed&limit=50` | 是（成员） | **0.1.10** `{roomId,items,count,total,openCount,closedCount,max:50,canCreate,canManage}`（创建时间倒序，到期读时判定为已结束） |
| POST | `/rooms/:id/polls/:pollId/vote` | 是（成员） | **0.1.10** `{optionIds[]}`（重复投票 = 改票）→ `{ok,changed,roomId,pollId,optionIds,previousOptionIds,poll}`；单选给多个 400、选项不存在 400、已结束 409 `POLL_CLOSED`、不存在 404 `POLL_NOT_FOUND`；WS `poll_updated` |
| POST | `/rooms/:id/polls/:pollId/close` | 是（creator/admin） | **0.1.10** 提前结束 → `{ok,alreadyClosed,roomId,pollId,poll}`（幂等）；WS `poll_closed` |
| GET | `/presence?ids=u1,u2` | 是 | `[{userId,online}]`；不带 `ids` 时返回当前所有在线用户 |
| PUT | `/rooms/:id/keys` | 是（成员，**仅私密聊天**） | 单 epoch：`{epoch, wrapped:{userId:base64}}`；多 epoch 补发：`{epochs:{"1":{userId:base64},"2":{…}}}`（`keys` 为别名，最多 64 个 epoch）。同 epoch 按 userId 合并、幂等，不会清空已有 epoch → `{ok,epoch,epochs}`。`server` 房间 → 409 `NOT_E2EE`；非绑定设备 → 403 `E2EE_DEVICE_UNAUTHORIZED` |
| GET | `/rooms/:id/keys` | 是（成员，**仅私密聊天**） | `{epoch, keys:{userId:base64}, keysByEpoch:{"1":{userId:base64},"2":{…}}, keyEpochs:[1,2], deviceBound, deviceId, encryption, autoRebound}`：`keys` 仍是**当前 epoch 自己那份**（老客户端兼容），`keysByEpoch` 是**该用户所有历史 epoch** 的包裹密钥，永远不含其他成员的 blob。`server` 房间 → 409 `NOT_E2EE`；**席位在别的设备** → 200，原设备在线时 `keys/keysByEpoch` 为空、`deviceBound:false`（0.1.2 老行为），**原设备不在线**时 0.1.11 自动把席位转给当前设备并回完整密钥 + `autoRebound:true` |
| POST | `/rooms/:id/keys/rebind` | 是（成员，**仅私密聊天**） | **0.1.11 席位转移**：把该房间席位强制绑到调用方当前 `deviceId` → 完整密钥视图（同 `GET /keys` 绑定成功时，含 `autoRebound:false`）+ `moved` / `previousDeviceId`；当前设备已是席位 → `moved:false`（幂等）；从别的设备抢 → `moved:true` + `previousDeviceId`，并给旧设备推 WS `secret_seat_moved`。非成员 403 `NOT_MEMBER`，`server` 房间 409 `NOT_E2EE`，会话没有 `deviceId` 400 `INVALID_PARAMETER` |
| GET | `/rooms/:id/keys/missing?epoch=N` | 是（creator/admin，**仅私密聊天**） | 当前（或指定）epoch 还缺包裹密钥的成员 → `{epoch, missing:[userId], missingMembers:[{id,nickname}]}`；非成员/普通成员 403，非法 epoch 400，`server` 房间 409 `NOT_E2EE` |
| PATCH | `/messages/:id` | 是 | `{text?, enc?, att?}` → message（仅作者，成功后有 `editedAt`）；`server` 房间不接受 `enc`/`att`（400 `ENC_NOT_ALLOWED`），`e2ee` 房间只接受 `enc`/`att`（明文 403 `E2EE_REQUIRED`、都不传 400 `ENC_REQUIRED`） |
| DELETE | `/messages/:id?scope=me` | 是 | 仅为自己隐藏（写入 `deletedFor`），返回 `{ok:true}` |
| DELETE | `/messages/:id?scope=all` | 是 | 作者可为所有人删除（写入 `deletedAt`），返回 `{ok:true}`；普通成员只能撤回自己 2 分钟内的消息，超时 403 `TOO_LATE`，有 `deleteMessages` 权限不限时 |
| POST | `/messages/:id/forward` | 是 | `{roomId}` → 目标房间的新 message，`forwardedFrom` = 原发送者昵称；**私密聊天双向禁止转发**（目标或来源是 e2ee 都 403 `FORWARD_FORBIDDEN`） |
| POST | `/messages/:id/pin` | 是 | 置顶，返回 `{ok:true}` |
| DELETE | `/messages/:id/pin` | 是 | 取消置顶，返回 `{ok:true}` |
| POST | `/posts` | 是 | `{text, attachmentId?}` → post（带附件时 `text` 可为空） |
| GET | `/posts?limit=50` | 是 | 全服务器动态列表，按发布时间倒序 `[post]` |
| PATCH | `/posts/:id` | 是（作者） | `{text?, archived?}` → post |
| DELETE | `/posts/:id` | 是（作者） | 物理删除，返回 `{ok:true}` |
| POST | `/friend-requests` | 是 | `{nickname, message?}` 或 `{uid, message?}`（0.1.4，`uid` 优先）→ 好友申请（自己/已是好友/重复/拉黑 → 400；uid 不存在 404 `USER_NOT_FOUND`、已注销 404 `USER_DELETED`） |
| POST | `/friend-requests/by-uid/:uid` | 是 | 0.1.4 按数字 ID 加好友（等价于 body 传 `uid`）→ 好友申请；旧昵称路径不受影响 |
| GET | `/friend-requests?direction=in\|out` | 是 | 好友申请列表（含 from/to 昵称、status、createdAt），默认 `in` |
| POST | `/friend-requests/:id/accept` | 是（被申请方） | 接受申请，双方成为好友 → request（status=accepted） |
| POST | `/friend-requests/:id/reject` | 是（被申请方） | 拒绝申请 → request（status=rejected） |
| GET | `/friends` | 是 | `[{id,uid,nickname,remark,createdAt,bio,avatarId,avatarUrl,online,lastSeenAt}]`（remark 是**查看者自己**设置的备注；`uid` 供客户端核对身份） |
| PATCH | `/friends/:nickname` | 是（仅好友） | `{remark}` 设置备注（空字符串 = 清除）→ 更新后的 friend；**0.1.12** 改完推 WS `friend_updated` 给双方（备注按人隔离，对方只看到自己那份） |
| DELETE | `/friends/:nickname` | 是（仅好友） | 双方解除好友关系 → `{ok:true}`（历史私聊房间保留）；**0.1.12** 推 WS `friend_removed` 给双方（以前一帧都不发，被删的一方好友列表永远留着对方） |
| POST | `/blocks` | 是 | `{nickname}` 拉黑 → `{ok:true,user:{id,nickname}}`；**0.1.12** 推 WS `block_updated{blocked:true}` 给双方 |
| GET | `/blocks` | 是 | `[{id,nickname}]` 我的拉黑列表 |
| DELETE | `/blocks/:nickname` | 是 | 取消拉黑 → `{ok:true}`；**0.1.12** 推 WS `block_updated{blocked:false}` 给双方 |
| PATCH | `/users/me` | 是 | `{nickname?, bio?, avatarId?}` 改自己的昵称与资料（**0.1.4：带 `uid` 整单 400 `IMMUTABLE_FIELD`**）：昵称唯一且 ≤32 字符（已注销用户的昵称可被占用，重名 409 `NICKNAME_TAKEN`）；`bio` 必须是字符串且 ≤200 字符，否则 400 `INVALID_PARAMETER`；`avatarId` 必须是已存在的 image/* 附件，`null`/`""` 清除，否则 400 `INVALID_AVATAR`；三者都不传仍按旧行为 400 `INVALID_NICKNAME` → user；**0.1.12** 改完推 WS `user_updated` 给「好友 + 共同房间成员 + 自己」 |
| DELETE | `/users/me` | 是 | `{password}` 二次确认后注销账号 → `{ok,userId,deletedAt}`；owner 需先转让（409 `OWNER_MUST_TRANSFER`）、密码错误 403；注销后旧 token 立即 401 |
| GET | `/users/me` | 是 | 0.1.4 当前登录用户的公开资料 `{id,uid,nickname,createdAt,bio,avatarId,avatarUrl,online,lastSeenAt}`（注册/登录响应里的 `user` 同结构）；**0.1.9** 带 ETag（命中 → 304）、支持 gzip（<1KB 不压） |
| GET | `/users/me/export` | 是 | 0.1.8 导出**本人**的元数据摘要 `{account{id,uid,nickname,createdAt,bio,avatarUrl}, friends[{id,uid,nickname,remark,createdAt}], rooms[{id,name,kind,encryption,role,createdAt}], posts[{id,text,createdAt}], exportedAt}`；只有本人那份（不含他人消息/密钥/成员列表），`posts` 只含本人动态、按时间倒序最多 500 条；已注销账号与未认证一样 401 `UNAUTHORIZED` |
| GET | `/users/by-uid/:uid` | 是 | 0.1.4 按顺序数字 ID 找人，与 `GET /users/:nickname` **完全同结构**；号码不存在 404 `USER_NOT_FOUND`、已注销 404 `USER_DELETED`、非正整数 400 `INVALID_PARAMETER` |
| GET | `/users/search?q=` | 是 | **按昵称或数字 ID 找人 → 候选列表** `{query, users:[{id,nickname,uid,avatarId,avatarUrl,bio}]}`（最多 20 条）。昵称**可以重复**，所以这里回全部命中让人选：uid 精确命中 → 昵称完全相同 → 前缀 → 包含；已注销账号不出现；`q` 为空 → 空列表（200，不是 400）。必须排在 `/users/:nickname` 之前注册，否则 `search` 会被当成昵称 |
| GET | `/users/:nickname` | 是 | `{id,uid,nickname,deleted:false,createdAt,bio,avatarId,avatarUrl,online,lastSeenAt}`；已注销用户返回 404 `USER_DELETED` |
| GET | `/users/:nickname/publicKey` | 是 | `{nickname, publicKey}`（用户没上传公钥时为 
ull`；已注销 404 `USER_DELETED`） |
| GET | `/admin/settings` | 是（owner） | `{name, memberCap, registration, inviteCode, retentionDays, avatarId, avatarUrl, ownerId, ownerNickname, lowBandwidth}`（`lowBandwidth` 为 **0.1.10** 服务器级低带宽模式，默认 `false`） |
| PUT | `/admin/settings` | 是（owner） | 部分更新上述运行字段并持久化 → 更新后的 settings（**0.1.10** 新增 `lowBandwidth:boolean`：服务器级低带宽模式，非布尔 400 `INVALID_PARAMETER`，变更后 WS 广播 `server_settings`，重启保留）；`avatarId` 必须是已上传的 image/* 附件（
ull`/`""` 清除，否则 400 `INVALID_AVATAR`） |
| POST | `/admin/transfer-owner` | 是（owner） | `{nickname}` 转让服主 → `{ok,ownerId,ownerNickname}`；WS 广播 `server_owner_changed`；旧 owner 立即失去管理权限（403） |
| PUT | `/admin/announcement/settings` | 是（owner） | `{adminPost?, posters?}` 全服公告发布设置 → `{ok,roomId,adminPost,posters}`；`posters` 是服主指定的额外发布人 userId 数组（自动包含服主）；WS 广播 `announcement_settings`；持久化到 `settings.json` |
| GET | `/admin/lifecycle` | 是（owner） | 关停状态 `{state, effectiveState, closed, shutdownAt, immediate, note, migrate{name,url,fingerprint}, daysLeft, updatedAt, updatedBy, closedAt, announcementRoomId}` |
| PUT | `/admin/lifecycle` | 是（owner） | `{state?: running\|pending\|closed, shutdownAt?, immediate?, note?, migrate?{name,url,fingerprint}}`（`state`/`shutdownAt`/`immediate` 至少一个；`immediate:true` 忽略 `shutdownAt`；`pending` 必须带 `shutdownAt`，排到过去 = 立即关停）→ 更新后的 lifecycle；**每次变更自动往全服公告频道发一条 `system:true` 系统消息**（服主署名，pending/immediate 模板 + `migrateUrl`），WS 广播 `server_lifecycle` |
| POST | `/admin/lifecycle/cancel` | 是（owner） | 取消关停 → 回到 `running`（清 `shutdownAt`/`immediate`/`migrate`，历史公告保留并补一条“关停已取消”）→ `{...lifecycle, cancelled}`；关停（`closed`）期间**仍可调用**，否则无法恢复 |
| POST | `/admin/urgent-notice` | 是（owner） | `{text, ttlHours?}`（`text` ≤500 字符；`ttlHours` 默认 24，`0`/`null` = 不自动失效，可用小数）→ `{ok, urgentNotice:{id,text,createdAt,createdBy,createdByName,ttlHours,expiresAt}}`；WS 广播 `urgent_notice`；关停期间仍可发布 |
| GET | `/admin/urgent-notice` | 是（owner） | `{urgentNotice, expired}`（`urgentNotice` 只在有效期内非 null） |
| DELETE | `/admin/urgent-notice` | 是（owner） | 撤回紧急公告 → `{ok, deleted, id}`；WS 广播 `urgent_notice_removed` |
| GET | `/admin/logs?lines=200` | 是（owner） | 内存最近日志 `{capacity, logs:[{time,level,event,detail}]}`（容量 1000；lines 1~1000，默认 200；自动脱敏） |
| GET | `/admin/stats` | 是（owner） | 服务器统计，见下 |

### 消息对象

```json
{
  "id": "m_...",
  "roomId": "r_...",
  "seq": 12,
  "senderId": "u_...",
  "senderName": "Alice",
  "text": "hello",
  "kind": null,
  "attachmentId": null,
  "enc": null,
  "att": null,
  "durationMs": null,
  "replyToId": "m_...",
  "forwardedFrom": "Bob",
  "pinned": false,
  "editedAt": null,
  "deletedAt": null,
  "deletedFor": [],
  "createdAt": "2026-10-25T12:00:00.000Z",
  "clientMsgId": "uuid",
  "system": false,
  "systemEvent": null,
  "lifecycleState": null,
  "migrateUrl": null,
  "migrateName": null
}
```

要点：

- `seq` 在**每个房间内**自增，从 1 开始。客户端只按 `seq` 排序、按 `afterSeq` / `beforeSeq` 补洞。

**分页（两个方向，语义对称；`0` 在两边都表示「不限」）**

- `GET /rooms/:id/messages?afterSeq=N&limit=L`：seq **大于** `N` 的那一页，升序返回（追新消息）。
- `GET /rooms/:id/messages?beforeSeq=N&limit=L`：seq **小于** `N` 的那一页，仍按 seq 升序返回（**往旧翻**，客户端「加载更多历史」用）。
  `beforeSeq=0` = 上界不限 → 返回**最新**的一页；两个游标同时给就是开区间窗口 `afterSeq < seq < beforeSeq`。
  非负整数，`abc` / 负数 → 400 `INVALID_PARAMETER`。
- 两种分页的响应都多两个**加法字段**（老客户端忽略）：`firstSeq`（本页第一条的 `seq`，空页 `null`，反向翻页时当下一个
  `beforeSeq` 游标）与 `hasMore`（同方向继续翻还有没有内容）。`lastSeq` 仍是房间当前最大 `seq`。
- 有了 `beforeSeq`，客户端首次进房间可以直接拿「最新一页」再一页页往旧翻，**不需要**再靠「先拉最老一页再跳一段」
  逼近尾部（那种做法会让新会话首开只显示最近约 150 条，中间一段永远读不到）。
- `clientMsgId` 幂等：同一发送者在同一房间用相同 `clientMsgId` 重发，返回原消息、不新增、不重复广播。
- 消息列表会自动过滤：`deletedAt` 非空的消息，以及 `deletedFor` 包含当前用户的消息。
- 普通文本消息 `text` 必须非空，上限 8000 字符；**带附件/语音（`kind`/`attachmentId`）的消息允许空 `text`**（纯图片/文件/语音）。
- `kind` 接受 `"image"` / `"file"` / `"voice"`；`attachmentId` 必须是已成功上传的附件 id，否则 400 `INVALID_ATTACHMENT`。
- 语音消息（`kind="voice"`）必须带 `durationMs`（整数，`0~300000` 毫秒）；服务器只校验范围并原样存取/返回，不解析音频。
  `durationMs` 非整数/超范围返回 400；转发语音会把 `durationMs` 一起复制。
- `enc` / `att` 是**不透明**的加密信封（服务器不解释、不修改，原样存取/广播）：
  - `server` 房间（默认）：**不写** `enc`/`att`（`enc:null`、`att:null`），内容只走明文 `text`（TLS 传输）；
    客户端带 `enc`/`att` → 400 `ENC_NOT_ALLOWED`。
  - `e2ee` 房间（私密聊天）：`enc` 必填（缺 400 `ENC_REQUIRED`），`att` 可选（加密附件描述）；
    `text` **恒为空字符串**（明文 403 `E2EE_REQUIRED`，服务端不落任何明文）；`enc`/`att` JSON 上限 32KB
    （可装下 8000 字符明文 base64 后的密文），`server` 房间的旧 `enc` 元数据上限仍是 1KB。
  - 转发不会复制 `enc`/`att`：密文与房间/epoch 绑定；且私密聊天本身不支持转发（403 `FORWARD_FORBIDDEN`）。
- `system` / `systemEvent` / `lifecycleState` / `migrateUrl` / `migrateName` 是 **0.1.3 服务器系统消息**字段：
  普通客户端发的消息恒为 `system:false`、其余 `null`；只有服务器在**设置/修改/取消关停计划**（以及 `pending` 到期自动关停）时，
  才会以服主身份往全服公告频道发一条 `system:true, systemEvent:"server_lifecycle"` 的消息，
  `lifecycleState` 说明这条公告对应哪个状态（`pending`/`closed`/`running`），
  `migrateUrl`/`migrateName` 供客户端渲染「前往新服务器」跳转卡片。客户端不能伪造这些字段（只由服务器生成）。
- `member` 才能读写房间；频道/群的创建者会自动成为成员。私聊双方均为成员。

### 设备管理

- 会话模型：**一台设备一个 token**（`sessions.json` 每条会话带 `userId + deviceId + deviceName`）。同账号在手机/平板/电脑分别登录
  **互不踢人**：新设备的登录不会失效旧设备的 token，也不会断开旧设备的 WS；服务器对同一账号允许多条 WS 连接同时存在。
- `GET /devices` 按 `deviceId` 聚合，返回 `[{id,name,lastSeen,current,online,sessions}]`：
  `current=true` 表示这就是当前请求所用 token 对应的设备；`online`（0.1.5）表示这台设备此刻是否有活跃 WS 连接
  （多设备同时在线时会有多台 `online:true`）；`sessions` 是该设备下的会话数。同一 `deviceId` 多次登录只算一台设备，`lastSeen` 取最近活跃时间。
- `DELETE /devices/:id` 撤销该设备下的**全部会话**（包括历史登录）；对不存在的设备、或**别人的设备**返回 404 `DEVICE_NOT_FOUND`。
  0.1.5：撤销时**只断开这台设备的 WS 连接**（`close code 4001, reason "device revoked"`），同账号其它设备的连接与 token 完全不受影响。
  允许撤销当前设备，此时响应仍为 200，但该 token 的下一次请求即返回 401。
- `DELETE /devices?scope=others` 撤销当前用户除当前会话外的所有会话（其它设备）。scope 只接受 `others`。
- 撤销后 `sessions.json` 中保留带 `revokedAt` 的记录（审计用），但不再能通过认证。
- 已读与草稿都挂在**账号**上（不跟设备走）：撤销一台设备不会丢掉账号的已读位置或草稿。

### 设备迁移（换手机，0.1.6）

- **分工**：客户端的 `.aegisbak` 加密包（`data/AegisBackup.kt`，用户口令加密）负责**内容搬运**；
  服务端只做**接管信令**（8 位一次性码 + WS 事件）和**可选中转**（不透明字节）。服务器不保存、不解析任何密钥或消息明文。
- **时序**：旧设备 `POST /devices/migrate/start` 拿 `code`（8 位、5 分钟、绑定账号 + 发起设备）并画二维码 →
  新设备登录同一账号后 `POST /devices/migrate/accept {code}` → 旧设备收 WS `migrate_request` →
  （可选）旧设备 `PUT …/blob` 分块上传 → 新设备 `HEAD`/`GET …/blob` 拉取 → 任一方 `POST …/complete` →
  旧设备收 WS `migrate_done`，码立即失效、中转包立即删除。
- **状态机**：`pending`（等接管）→ `accepted`（已接管，另给 2 小时窗口传包）→ `completed`；
  旁路终态 `expired`（码 5 分钟没用 / 接管后超 2 小时）、`cancelled`（任一方取消 / 旧设备被撤销 / 旧设备重新生成）。
- **一次性**：只有第一台新设备能吃下这个码；同一台重复 accept 返回 `reused:true` 幂等（扫码/网络重试）。
- **过期**：码 5 分钟（`--migrate-ttl` 可改，1~3600 秒，只用于自测）；接管后传包窗口 2 小时；超时 → 400 `MIGRATE_CODE_EXPIRED`。
- **越权**：别人的码 → 403 `MIGRATE_NOT_OWNER`；非参与设备查状态/取消/看包同样 403；只有旧设备能上传、只有新设备能下载。
- **旧设备被撤销**（`DELETE /devices/<旧设备>`）→ 迁移码立即作废（400 `MIGRATE_CODE_INVALID`），已收中转包一起清掉。
- **旧设备不在线**：`accept` 照样成功（`oldDevice.online:false`、`notified:false`），因为迁移状态存在 `data/migrations.json`；
  旧设备下次连上后 `GET /devices/migrate/:code` 就能补到「已被接管」，客户端据此开始打包上传。
  WS 事件只是「戳一下」，不落库、不重放——**所有判断以服务端记录为准**。但中转包必须由旧设备上传，
  所以旧设备彻底不可用时迁不动内容，只能走 task-23 的 `.aegisbak` 离线恢复。
- **中转包**：≤200MB、`PUT ?offset=` 分块 + `HEAD` 断点续传、`Range` 下载；服务器只当不透明字节存在 `data/migrations/`，
  `complete` 立即删（另有 24 小时没人取即清理）。`data/migrations.json` 只记信令与字节数，不记内容。
- **收尾**：迁移完成后服务器**不会自动撤销旧设备**（`GET /devices` 里还在），要不要踢由用户自己决定（`DELETE /devices/:id`）。

### 附件（流式上传 + Range 下载）

**流式二进制上传（1.7.x 推荐，不把 10MB 整包读进内存）：**

```http
POST /api/v1/uploads?filename=photo.jpg&mime=image%2Fjpeg
Authorization: Bearer <token>
Content-Type: application/octet-stream
Content-Length: 1234567

<原始二进制字节>
```

- 元数据用 query（`filename`/`mime`）或请求头（`X-File-Name`/`X-File-Mime`）传；缺省 filename=`upload.bin`、mime=`application/octet-stream`。
- 必须带 `Content-Length`（缺失 411 `LENGTH_REQUIRED`）；单文件最大 **10MB**，声明超限立即 413 `FILE_TOO_LARGE` 并断开，不接收大 body。
- 服务端用 `stream.pipeline` 边收边写临时文件（`data/uploads/.upload-*.part`），完成后 rename 成随机文件名并登记 `uploads.json`；
  客户端中断/超时/失败会清理半文件。
- 并发限制：**每用户 2 个、全局 8 个**同时上传，超出返回 429 `TOO_MANY_UPLOADS` + `Retry-After: 1`。
- 上传期间不阻塞其它 HTTP/WS：服务端设置 requestTimeout=120s、headersTimeout=30s、keepAliveTimeout=65s，
  并给上传连接单独 120s socket 超时。
- 响应：`{id, url, filename, mime, size, createdAt}`；`url` 为 `/api/v1/uploads/<id>`。
- **旧版兼容**：`Content-Type: application/json` + `{filename, mime, data(base64)}` 仍然可用（1.3/1.4 客户端），
  但 base64 路径会把请求体读进内存；新客户端建议用流式。

**下载（支持 Range 流式发送）：**

- `GET /uploads/:id` 返回原始字节，带 `Content-Type`、`Content-Disposition`、`Accept-Ranges: bytes`。
- `Range: bytes=0-1023` / `bytes=1024-` / `bytes=-512` → 206 + `Content-Range`；越界/非法 → 416（`bytes */size`）。
  不支持多段 Range（multipart/byteranges）。
- 非图片使用 `attachment`，图片使用 `inline`。
- **MVP 简化**：任意已登录用户都可以读取任意附件（没有“上传者/房间成员”访问控制），仅适合小规模自托管。
- 消息里通过 `kind` + `attachmentId` 引用附件；附件本身的字节不会进消息 JSON。

### 版本与能力协商

`GET /server/info` 在旧字段基础上新增（只增不删，旧客户端忽略即可）：

```json
{
  "name": "Aegis Official",
  "version": "0.1.9",
  "serverVersion": "0.1.9",
  "retentionDays": 30,
  "registration": "open",
  "apiVersion": "1.9",
  "minClientVersion": "0.1.0",
  "minClientApiVersion": "1.3",
  "recommendedClientVersion": "0.1.9",
  "features": [
    "voice", "friend_ws", "transfer_owner", "room_search", "server_avatar",
    "upload_stream", "join_by_room_id", "read_receipts", "presence",
    "group_management", "call_signaling", "account_deletion", "https",
    "user_profile", "announcement_channel", "room_notice", "room_mute", "room_mute_realtime",
    "recall_window", "mentions_all", "room_owner_transfer",
    "server_side_keys", "secret_chat", "e2ee_device_binding", "encryption_immutable",
    "server_lifecycle", "urgent_notice", "lifecycle_announcement",
    "user_uid", "user_lookup_by_uid",
    "multi_device", "device_scoped_ws", "read_fold_max", "draft_sync",
    "device_migration", "migrate_blob", "migrate_resumable",
    "login_by_uid", "key_request_relay", "screen_protected", "screen_capture_notice",
    "http_gzip", "etag_304", "compact_room_list", "ws_coalesce", "bandwidth_stats",
    "version_fields", "client_version_warnings", "client_upgrade_426",
    "e2ee_seat_rebind"
  ],
  "avatarId": null,
  "avatarUrl": null
}
```

- `apiVersion`：服务端协议版本（出现不兼容变更才升级；0.1.2 为 `1.8`，**0.1.9 起为 `1.9`**，这一版只做加法）。
- `minClientVersion`：**客户端 App 版本下限**。0.1.9 起改为按真实 App 线写 `0.1.0`——之前的 `1.3` 是老编号遗留，
  会让每个 `versionName=0.1` 的客户端都被判成「太旧」并弹阻断式升级框（假阳性），所以按 App 线修正。
- `minClientApiVersion`：**协议下限** `1.3`。低于它的客户端**读接口照旧 200、写接口 426 `CLIENT_UPGRADE_REQUIRED`**。
- `serverVersion`：与 `version` 同值（客户端按语义读更清楚）；`recommendedClientVersion`：推荐版本（只提示、不阻断）。
- 0.1.2 能力标记：`server_side_keys`（服务器保管密钥，客户端不再需要自己分发普通房间的密钥）、
  `secret_chat`（`POST /secret-chats/:nickname`）、`e2ee_device_binding`（私密聊天按设备绑定密钥）、
  `encryption_immutable`（房间加密模式创建后不可改）。
- 0.1.4 能力标记：`user_uid`（用户对象带顺序数字 ID `uid`）、`user_lookup_by_uid`
  （`GET /users/by-uid/:uid` 与按 uid 加好友）。客户端拿不到 `uid` 字段时（旧服务端）隐藏相关界面即可。
- 0.1.5 能力标记：`multi_device`（同账号多设备同时在线、不互踢）、`device_scoped_ws`（WS 按 `deviceId` 区分、
  撤销设备只断那一台）、`read_fold_max`（已读按设备上报、服务端取最大折叠成用户级）、`draft_sync`
  （`PUT/GET/DELETE /rooms/:id/draft` + `GET /rooms` 带 `draft`）。旧服务端没有这些标记时，
  客户端不做草稿同步、`read` 上报不带 `deviceId` 即可继续工作。
- 0.1.6 能力标记：`device_migration`（`POST /devices/migrate/start|accept|complete` + WS `migrate_request`/`migrate_done`）、
  `migrate_blob`（可选加密中转包 `PUT/HEAD/GET /devices/migrate/:code/blob`）、`migrate_resumable`
  （`?offset=` 分块 + `HEAD` 读已收字节续传）。旧客户端不认识这些标记就不显示「迁移到新手机」入口，其它功能完全不受影响。
- 0.1.7 能力标记：`login_by_uid`（`POST /auth/login {identifier}` 可用数字 ID 或昵称登录、`POST /auth/check {identifier}` 登录页查号）。
  旧服务端没有这个标记时，客户端把登录框当「只填昵称」用即可，`{nickname, password}` 一直是合法请求体。
- 0.1.8 能力标记：`key_request_relay`（WS `key_request` 转发，私密聊天申请补发密钥）、`screen_protected`
  （房间字段 `screenProtected` + `PATCH /rooms/:id/screen-protection` + WS `screen_protected`）、
  `screen_capture_notice`（WS `screen_captured` 截屏提示）。旧服务端没有这些标记时，客户端不显示「申请补发密钥」
  与截屏提示入口、把 `screenProtected` 缺失当作 `true`（私密聊天默认禁止截屏）即可。
- 0.1.9 能力标记：`http_gzip`（JSON >1KB 且客户端要 gzip 时压缩）、`etag_304`（`GET /rooms`、
  `GET /rooms/:id/messages`、`GET /server/info`、`GET /users/me` 支持 ETag + `If-None-Match` → 304）、
  `compact_room_list`（`GET /rooms?compact=1` 不带 `members`、只给 `memberCount`）、`ws_coalesce`
  （WS `?coalesce=1` 的合并帧 `{t:"messages"|"presence"|"read", items:[...]}`）、`bandwidth_stats`
  （`GET /admin/stats.bandwidth`）、`version_fields`（服务端版本字段）、`client_version_warnings`
  （登录/注册 `warnings[]`）、`client_upgrade_426`（协议过旧时写接口 426）。旧客户端不认识就照旧用单条帧、单页契约。
- 0.1.10 能力标记：`room_files`（`GET /rooms/:id/files` + `/files/stats` + `DELETE /rooms/:id/files/:messageId`）、
  `room_file_stats`、`room_highlights`（精华消息三件套）、`room_member_card`（群名片 + 消息 `senderCardName`）、
  `room_polls`（群投票 4 个接口）、`low_bandwidth_mode`（`PUT /admin/settings {lowBandwidth}` + `/server/info.lowBandwidth`）。
  旧服务端没有这些标记时，客户端隐藏群文件 / 精华 / 名片 / 投票入口即可；`lowBandwidth` 缺失一律当 `false`（普通模式）。
- 0.1.11 能力标记：`e2ee_seat_rebind`（`POST /rooms/:id/keys/rebind` 显式转移席位 +
  `GET /rooms/:id/keys` 的 `autoRebound` 自动转移 + WS `secret_seat_moved`）。旧服务端没有这个标记时，
  客户端不要在换设备后自动认领席位（会一直 404），继续显示“此设备无法解密 / 在旧设备上确认”。
- 名片能力标记：`card_message`（消息 `kind:"card"` + `cardUserId` + 消息对象的 `cardUser`）、
  `user_search`（`GET /users/search?q=` 昵称候选列表）。旧服务端没有这两个标记时，客户端就别发名片、
  也别调 `/users/search`（退回本地好友 + `/users/:nickname` 精确查找）。
- `features`：客户端据此启用功能；未知 feature 必须忽略（不要崩溃）。
- 服务端不要求客户端上报版本；旧客户端不传任何新字段时按默认值工作（旧字段/旧接口全部保留）。

### 低带宽优化（0.1.9）

弱网/小水管下不改功能、只把流量降下来。四条通道，**默认全部对老客户端安全**：

| 手段 | 触发条件 | 效果 | 不触发时的行为（老客户端） |
|---|---|---|---|
| **gzip** | `Accept-Encoding` 含 `gzip` **且** JSON >1KB | `Content-Encoding: gzip` + 压缩后的 `Content-Length` + `Vary: Accept-Encoding` | 发明文（`Accept-Encoding` 里没 gzip 就不压） |
| **ETag/304** | 客户端带 `If-None-Match` 且内容哈希一致 | `304` + 空 body（仍带 `ETag`/`Vary`），不重传、不重解析 | 不带 `If-None-Match` 就照旧 `200` + 完整 body |
| **精简会话列表** | `GET /rooms?compact=1`（或 `?withMembers=0`） | 去掉 `members` 数组、只留 `memberCount` | 默认**仍内嵌 `members`**（见下方说明） |
| **推送合并** | WS 连接带 `?coalesce=1` | `{t:"messages", items:[...]}`（200ms）/ `{t:"presence", items:[...]}`（1s）/ `{t:"read", items:[...]}`（500ms） | 没带 flag 的连接永远收单条帧 |

#### 为什么 `GET /rooms` 默认仍带 `members`（而不是按原计划默认去掉）

原计划把 `members` 改成必须 `?withMembers=1` 才返回，但**当前客户端把它当基础设施用**，默认去掉会静默坏功能：

| 依赖点 | 位置 | 默认去掉 `members` 的后果 |
|---|---|---|
| 房间密钥包裹对象集合 | `e2ee/E2eeAccount.kt:596`（`room.members.map{...}.toSet()`） | 集合为空 → **没人能收到包裹密钥**，私密聊天全部解不开 |
| `isCreator` 判定 | `e2ee/E2eeAccount.kt:609`（`room.members.firstOrNull()?.id == myUserId`） | 恒为 false → E2EE 房间**永远不 bootstrap/rotate** |
| 成员快照合并 | `ui/ChatSession.kt:1366`、`applyMembers` | 成员列表被清空，群成员页/在线点/「N 人」全为 0 |
| 在线去重、群成员展示 | `MainActivity.kt:3268/3282`、`ui/GroupScreens.kt:195/517` | 在线状态与人数错误 |

同时**老 APK 已经在用户手上**，服务端默认改契约会让它们直接坏掉。因此按「加法」处理：

- **默认不变**：`GET /rooms` 照旧内嵌 `members`（只**新增** `memberCount` 字段），`apiVersion` 升到 `1.9` 属于**加法**，1.8 客户端零改动可用；
- **想省流量就显式要精简**：`?compact=1`（等价 `?withMembers=0`）→ 不带 `members`、只给 `memberCount`；
- 新客户端在会话列表场景（只要名字/最后一条/未读数）用 `compact=1`，进房间或做密钥协商前再 `GET /rooms/:id/members` 拉完整成员——**按需拉取**，比一次性把大群成员列表塞进列表接口更省。

#### 推送合并的开关与兼容

- **按连接协商**：`?coalesce=1` 才合并。合并帧是**数组形态**，老客户端不认识会直接丢消息，所以绝不给没声明的连接发。
- 窗口内只有 1 条 → 发**原来那种单条帧**（`{t:"message"}` / `{t:"presence"}` / `{t:"read"}`），客户端两种都要能吃。
- `presence` 合并按 `userId` 去重（只留最后一次在线状态）、`read` 合并按 `(userId, deviceId)` 去重（只留最新位置）、`message` **不去重**（每一条都要）。
- 窗口从**第一条**进队列开始计，不随新条目顺延（避免高频群里永远不发）。
- 服务端开关：`--coalesce`（所有连接都合并）/ `--no-coalesce`（全关，测试与排障用）。

#### 带宽统计

`GET /admin/stats` 的 `bandwidth` 段（**内存计数，重启清零**）：

```json
"bandwidth": {
  "bytesOut": 184320, "bytesIn": 2048, "wsFrames": 96,
  "since": "2026-11-28T13:34:22.348Z",
  "bytesOutToday": 184320, "bytesInToday": 2048,
  "requests": 42, "notModified": 7,
  "gzipSavedBytes": 51234, "coalescedFrames": 12,
  "uptimeSeconds": 3600
}
```

`bytesOut` 是**压缩后**实际写出的字节（HTTP body + WS 帧），`bytesIn` 是收到的请求体字节（含流式上传），
`gzipSavedBytes` 是压缩省下的字节数，`notModified` 是 304 命中次数，`coalescedFrames` 是合并掉的帧数。
`bytesOutToday` / `bytesInToday` 与 `bytesOut` / `bytesIn` **同口径**（自 `since` 起累计，所以「今天」= 本次进程生命周期）。

### 版本不一致提示与 426（0.1.9）

两种不一致都要能说清楚，服务端只负责**把事实给出去**，怎么提示由客户端决定：

| 情况 | 服务端表现 | 客户端该做什么 |
|---|---|---|
| 客户端太旧（`clientVersion < minClientVersion`） | 登录/注册照常 200，`warnings[]` 带 `{code:"CLIENT_TOO_OLD", clientVersion, minClientVersion, serverVersion}` | 弹提示（是否阻断由客户端按 `minClientVersion` 决定） |
| 服务端太旧（`clientApiVersion > apiVersion`） | 登录/注册照常 200，`warnings[]` 带 `{code:"SERVER_TOO_OLD_FOR_CLIENT", clientApiVersion, serverApiVersion, serverVersion}` | 非阻断提示「服务器版本较旧，部分新功能不可用」 |
| 客户端协议过旧（`clientApiVersion < minClientApiVersion`） | 登录/注册 200 且 `warnings[]` 带 `CLIENT_API_TOO_OLD`；**读接口 200、写接口 426** | 提示升级；写操作按 426 处理 |

- `warnings[]` 只在客户端**带了** `clientVersion` / `clientApiVersion` 时才可能非空；不带就是 `[]`（老客户端不受影响）。
- `clientVersion` / `clientApiVersion` 记进会话：`sessions.json` 的 `clientVersion` / `clientApiVersion` 字段（老会话加载时补 `null`，`null` 表示「不知道」，不做任何拦截）。
- **426 `CLIENT_UPGRADE_REQUIRED`**：响应体 `error.minClientVersion` / `error.minClientApiVersion` / `error.serverVersion` / `error.apiVersion`，
  响应头 `X-Min-Client-Version` / `X-Min-Client-Api-Version`，客户端据此显示「服务器需要 0.1.x 以上版本」。
- **哪些算写**：HTTP 里除 `GET`/`HEAD`/`OPTIONS` 之外的方法；WS 里 `send` / `edit` / `delete` / `pin` / `forward` / `draft`。
  `read`（已读上报）与 `call:*`（通话信令）**不算写**，协议过旧也照旧放行——否则老客户端连未读数都同步不了。

### 客户端 ↔ 后端兼容矩阵

| 后端版本 | 与 1.3 客户端 | 与 1.4 客户端 | 说明 |
|---|---|---|---|
| **1.5.0** | 兼容 | 兼容 | 旧接口/旧字段保持；新增 voice/search/房间名唯一/转让服主/好友申请 WS；旧客户端不感知新能力 |
| **1.6.0** | 兼容 | 兼容 | 新增注销账号（旧客户端无入口即不受影响）；`members` 增 `deleted`、`/users/:nickname` 新增、`USER_DELETED` 错误码 |
| **1.7.x（含 1.7.1 品牌更名 Aegis）** | 兼容 | 兼容 | 新增流式上传/限流/Range/头像/能力协商/admin logs；旧客户端继续用 base64 JSON 上传与旧 `/server/info` 字段；新能力用 `features` 判断 |
| **1.8.0** | 兼容 | 兼容 | 新增 `POST /rooms/:id/join`（按 roomId 加入/申请）与 `join-request` 支持 roomId；pending 申请给管理员推 WS `join_request`；旧接口/字段不变 |
| **1.9.0** | 兼容 | 兼容 | 用户资料：`PATCH /users/me` 新增 `bio`/`avatarId`；`GET /users/:nickname`、`GET /friends`、`GET /rooms/:id/members` 与 `GET /rooms` 内嵌 `members` 新增 `bio/avatarId/avatarUrl/online/lastSeenAt`；旧字段与错误码不变，旧 `data/*.json` 启动自动补默认值 |
| **0.1.2** | 兼容 | 兼容 | Telegram 式双模式：房间新增 `encryption`，普通房间一律 `server`（明文 `text`，旧客户端的收发路径不变）；旧客户端若仍向**普通房间**发 `enc` 会收到 400 `ENC_NOT_ALLOWED`——**这是唯一的行为收紧**，改用 `POST /secret-chats/:nickname` 建私密聊天即可；旧库里带 keys/`enc` 的私聊自动迁移为 `e2ee`，历史密钥与历史消息都不动 |
| **0.1.3** | 兼容 | 兼容 | 服务器生命周期（`lifecycle`）与紧急公告（`urgentNotice`）：只在 `/server/info`、登录/注册响应**新增字段**，旧客户端不读即不受影响 |
| **0.1.4** | 兼容 | 兼容 | 顺序数字 ID：用户对象新增 `uid`（纯新增字段），内部主键 `id` 语义不变；新增 `GET /users/me`、`GET /users/by-uid/:uid`、`POST /friend-requests/by-uid/:uid`；`PATCH /users/me` 带 `uid` 现在 400 `IMMUTABLE_FIELD`（旧客户端不会发这个字段）；旧 `users.json` 启动自动按 `createdAt` 补号 |
| **0.1.5** | 兼容 | 兼容 | 多设备 + 已读/草稿同步：`reads`/`readBy`/`GET /rooms/:id/reads.lastSeq` 仍是**用户级折叠值**（旧客户端不感知），新增的都是只增字段（`deviceReads`、`drafts`、`read` 帧的 `deviceId`/`deviceSeq`、`GET /devices` 的 `online`/`sessions`、`GET /rooms/:id/reads` 每项的 `devices`、`GET /rooms` 每项的 `draft`）；旧客户端不带 `deviceId` 时按当前 token 的设备记录，行为不变；旧 `rooms.json` 启动自动补 `deviceReads:{}`/`drafts:{}` |
| **0.1.6** | 兼容 | 兼容 | 设备迁移（换手机）：新增 `/devices/migrate/*` 八个接口与 WS `migrate_request`/`migrate_done`/`migrate_cancelled`，**纯新增**（没有改任何既有接口的语义与错误码）；中转包是可选路径，不用它也可靠 `.aegisbak` 文件迁移；旧 `data/` 启动自动建 `migrations.json` 与 `migrations/` 目录 |
| **0.1.7** | 兼容 | 兼容 | 数字 ID 登录：`POST /auth/login` 新增 `{identifier, password}`（纯数字 ≤18 位按 `uid`、其余按昵称），新增 `POST /auth/check`；**老 `{nickname, password}` 请求体继续可用且语义不变**，登录失败文案统一为「账号或密码错误」（错误码仍是 `AUTH_FAILED`），响应新增 `features.login_by_uid`，其余字段/接口不动 |
| **0.1.8** | 兼容 | 兼容 | 私密聊天补充：WS 新增 `key_request` 转发、`screen_captured` 截屏提示与 `screen_protected` 开关广播；房间对象新增只增字段 `screenProtected`（e2ee 默认 `true`、普通房间 `false`），新增 `PATCH /rooms/:id/screen-protection`；旧客户端忽略新字段/新帧即不受影响，普通房间行为一字未变 |
| **0.1.9** | 兼容 | 兼容 | 低带宽 + 版本兼容：gzip 压缩（只对 >1KB 的 JSON 生效，客户端不支持就发明文）、ETag/304（需客户端自己发 `If-None-Match`，不发就照旧 200）、`GET /rooms?compact=1` 精简列表（**默认不变，仍带 `members`**）、WS 合并帧（**只有带 `?coalesce=1` 的连接才有**，其余连接一律单条帧）、`/admin/stats.bandwidth`、登录/注册 `warnings[]` 与 426。`apiVersion` 1.8 → 1.9 是**加法**：1.8 客户端不做任何改动即可继续工作；**唯一需要客户端主动使用的能力**（压缩/304/精简/合并）都靠 `features` 或 query 协商 |
| **0.1.10** | 兼容 | 兼容 | QQ 式群功能 + 服务器级低带宽模式：群文件/相册/语音聚合（`GET /rooms/:id/files`、`/files/stats`、`DELETE /rooms/:id/files/:messageId`）、精华消息、群名片（成员对象新增 `cardName`、消息新增 `senderCardName`/`senderDisplayName`）、群投票（4 个接口 + `room.polls`），全部是**新增接口/新增字段**，旧客户端不调用即不受影响；`PUT /admin/settings` 新增 `lowBandwidth`（默认 `false`，关闭时行为与 0.1.9 一致；开启后 `GET /rooms` 默认精简、消息默认页 30、WS 强制合并、gzip 阈值 512B）。**唯一的行为收紧**：群文件删除是真删消息（`deletedAt`），旧的 `DELETE /messages/:id?scope=all` 语义与 2 分钟窗口不变 |

| **0.1.11** | 兼容 | 兼容 | 私密聊天席位可转移：新增 `POST /rooms/:id/keys/rebind`，`GET /rooms/:id/keys` 响应新增 `autoRebound`（原席位设备离线时自动转移），`features` 新增 `e2ee_seat_rebind`，WS 新增 `secret_seat_moved`。**唯一的行为变化**：席位在别的设备且那台设备**不在线**时，`GET /keys` 不再回空视图而是自动转移——这只影响“同账号换设备且旧设备离线”的场景（正是本次要修的问题），其它字段/错误码/`PUT /keys`/`missing` 语义逐字不变；旧客户端看到多出来的 `autoRebound` 会忽略，拿到密钥后照常解密 |

> 1.3 / 1.4 客户端连接 1.5~1.7 后端时，除“新建私聊需好友（1.2.0 起）”“频道默认仅管理员发言（群管理）”等已发布行为外，
> 均不需要改客户端即可工作；新功能（语音消息、服务器头像、流式上传、能力协商）需要新版客户端主动使用。

### 动态 / 帖子

动态（帖子）与房间消息**相互独立**，是全服务器可见的时间线，服务器同样只存储、不解析内容：

```json
{
  "id": "p_...",
  "authorId": "u_...",
  "authorName": "Alice",
  "text": "晒一张图",
  "attachmentId": "up_...",
  "createdAt": "2026-10-25T12:00:00.000Z",
  "archived": false
}
```

| 方法 | 路径 | 认证 | 说明 |
|---|---|---|---|
| POST | `/posts` | 是 | `{text, attachmentId?}` → post。带附件时 `text` 允许为空串；`attachmentId` 必须是已上传的附件，否则 400 `INVALID_ATTACHMENT` |
| GET | `/posts?limit=50` | 是 | 全服务器动态，按 `createdAt` 倒序；`limit` 默认 50、最大 200 |
| PATCH | `/posts/:id` | 是（仅作者） | 部分更新 `{text?, archived?}`；`archived` 必须是布尔值 |
| DELETE | `/posts/:id` | 是（仅作者） | 物理删除（`posts.json` 中移除记录）→ `{ok:true}` |

- 只有作者能修改/删除自己的动态，其他用户返回 403 `FORBIDDEN`；动态不存在返回 404 `POST_NOT_FOUND`。
- 动态只保存 `attachmentId` 引用，不保存 base64 本体；附件仍由 `/uploads` 提供。
- 动态没有 `enc` 字段，也不参与房间的双模式：动态始终是服务器侧明文（`text`，服务器不解析内容）；
  附件加密由客户端自行处理（服务器看到的仍是上传的字节）。
- 动态全局可见（所有登录用户），没有分页游标/点赞/评论/可见范围，属于后续里程碑。

### 已读回执

- `POST /rooms/:id/read`（房间成员）请求体 `{"lastSeq": 12, "deviceId": "dev_x"}`：记录**本设备**在该房间的已读位置，
  **只增不减**（重复上报更小的值会被忽略，响应返回实际生效值）。
- **0.1.5 已读折叠规则（多设备）**：
  1. 明细：`room.deviceReads[userId][deviceId] = { lastReadSeq, updatedAt }`；同一设备只增不减。
     明细有上限：**每用户每房间最多保留 20 台设备**（按 `updatedAt` 丢最旧的）——不带 `deviceId` 登录会不断产生新设备 id，
     不设上限会无限膨胀；丢明细**不会**让已读位置回退，因为折叠值已经存在 `room.reads` 里。
  2. 折叠：用户级 `room.reads[userId] = 该用户所有设备（含旧版整数）里最大的 lastReadSeq`。
  3. **对端看到的仍是用户级**：`readBy` / `GET /rooms/:id/reads` 的 `lastSeq` 就是折叠值——手机读到第 10 条、平板只读到第 3 条，别人看到的是 10。
  4. 广播 `{"t":"read","roomId":"r_...","userId":"u_...","deviceId":"dev_x","lastSeq":10,"deviceSeq":3,"updatedAt":"..."}`：
     `lastSeq` 给对端（用户级），`deviceSeq` 给同账号其它设备（这是那台设备自己的位置），同账号的**每条连接都会收到**。
  5. `deviceId` 不传时取当前 token 的设备；传了不属于自己的设备 → 400 `INVALID_DEVICE`。
- `GET /rooms/:id/reads` 返回 `[{userId,lastSeq,devices:[{deviceId,lastReadSeq,updatedAt}]}]`，覆盖房间全部当前成员；
  从没上报过的成员 `lastSeq = 0`、`devices` 为空数组。
- WebSocket 也可以发 `{"t":"read","roomId":"r_...","lastSeq":12}`，效果与 REST 一致（同样广播）；WS 上报时设备身份**取这条连接自己的 deviceId**，不接受帧里的 deviceId。
- 已读数据存在 `rooms.json` 的 `reads`（用户级折叠值）+ `deviceReads`（设备明细），重启后保留；非成员访问返回 403 `NOT_MEMBER`。

### 草稿（0.1.5，跨设备同步）

- `PUT /rooms/:id/draft`（房间成员）请求体 `{"text": "还没发出去的话"}`：写入**自己**在该房间的草稿，返回 `{ok,roomId,userId,draft:{text,updatedAt}}`。
- 限制：`text` 必须是非空字符串或空串，**≤4000 字符**（超长 400 `INVALID_PARAMETER`，非字符串同样 400）；
  **空串 / 纯空白 = 清除**（等价于 `DELETE /rooms/:id/draft`），清除后 `draft` 为 `null`。
- 读：`GET /rooms/:id/draft` 取自己的草稿；`GET /rooms` 里每个会话带 `draft`（同上结构，没有草稿为 `null`），客户端进会话时直接恢复。
- 同步规则：草稿按**账号**存（`rooms.json` 的 `drafts[userId]`），同账号跨设备**共用一份**，
  **按 `updatedAt` 后者覆盖**（服务器收到即打时间戳，平板后写的会盖掉手机先写的）。
  写入成功后给同账号**其它设备**推 `{"t":"draft","roomId":"r_...","userId":"u_...","draft":{"text":"...","updatedAt":"..."}}`（清除时 `draft:null`）。
- 隐私：草稿是**每用户一份**，对方 `GET /rooms/:id/draft` 读到的是自己的（通常是 `null`），看不到你的草稿。
- WS 也能写草稿：`{"t":"draft","roomId":"r_...","text":"..."}` → 回 `{"t":"draft_ack","draft":...}` 并给其它设备推 `draft`。
- 离线策略（客户端）：断网时先落本地，联网后再 `PUT` 覆盖；服务器不做冲突合并，永远是“最后写入的赢”。

### 在线状态（presence）

- 在线 = 当前至少有一条 WebSocket 连接；连接数按 userId 计数，最后一个连接断开才算下线。
- 上线/下线会向**所有在线连接**广播 `{"t":"presence","userId":"u_...","online":true|false}`。
- `GET /presence?ids=u1,u2` → `[{userId,online}]`（可批量查询，最多 200 个；不带 `ids` 时返回当前所有在线用户）。
- `GET /rooms/:id/presence` → `[{userId,online}]`（房间成员，需为成员）。
- `admin/stats` 增加 `onlineUsers`（在线人数）与 `onlineList`（`[{id,nickname}]`）。
- presence 只存在内存里：服务器重启后所有人先视为离线。

### 好友验证（微信逻辑）

好友关系是**对称**的；建私聊要求双方已是好友（历史私聊不受影响）。

| 场景 | 结果 |
|---|---|
| `POST /friend-requests {nickname, message?}` | 200 → 好友申请 `{id,fromId,fromNickname,toId,toNickname,message,status:"pending",createdAt}` |
| 加自己 / 已是好友 / 已有 pending 申请 / 存在拉黑关系 | 400（`INVALID_PARAMETER` / `ALREADY_FRIENDS` / `REQUEST_PENDING` / `BLOCKED`） |
| `GET /friend-requests?direction=in\|out` | 收到的/发出的申请列表（含 `status`、`createdAt`、`respondedAt`） |
| `POST /friend-requests/:id/accept` | 仅被申请方，200 → `status:"accepted"`，双方成为好友 |
| `POST /friend-requests/:id/reject` | 仅被申请方，200 → `status:"rejected"` |
| `GET /friends` | `[{id,nickname,remark,createdAt}]` |
| `DELETE /friends/:nickname` | 双方解除好友（200 `{ok:true}`），历史私聊房间保留 |
| `PATCH /friends/:nickname {remark}` | **仅好友**可改；`remark` 是查看者私有的备注（对方看不到），空字符串清除，≤32 字符 |

- 好友数据存 `friends.json`，申请存 `friend-requests.json`，重启后保留。
- 重复接受/拒绝已处理申请返回 409 `REQUEST_NOT_PENDING`；非被申请方操作返回 403 `FORBIDDEN`。
- **实时推送**：
  - 新申请创建后，向在线的被申请者推 `{"t":"friend_request","request":{...}}`（离线则收不到，登录后用 `GET /friend-requests` 拉取）；
  - 接受/拒绝后，向申请方和被申请方**双方**在线连接推 `{"t":"friend_update","request":{...（含最新 status）}}`。
  - `GET /friend-requests` 的返回不变，WS 只是加速通知。

### 拉黑

- `POST /blocks {nickname}` → 拉黑（重复拉黑 409 `ALREADY_BLOCKED`，不能拉黑自己）。
- `GET /blocks` → `[{id,nickname}]`。
- `DELETE /blocks/:nickname` → 取消拉黑（没拉黑过 404 `NOT_BLOCKED`）。
- 拉黑后：被拉黑方在**任何双方共同的房间**发消息都会 403 `BLOCKED`（REST 与 WS 一致）；
  被拉黑方向对方发好友申请会 400 `BLOCKED`；被拉黑方与对方建新私聊会 403 `BLOCKED`（已有私聊仍可读历史）。
- 拉黑不自动解除好友关系；拉黑名单存 `users.json` 的 `blocked` 字段，重启后保留。

### 昵称修改

- `PATCH /users/me {nickname}`：唯一（大小写不敏感）、≤32 字符；重名 409 `NICKNAME_TAKEN`。
- 更新 `users.json` 与昵称索引：之后用新昵称登录/查询；旧昵称不能再登录。
- 消息里的 `senderName` 是发送时的**历史快照**，不随改名变化（`senderId` 不变，客户端可用用户资料覆盖显示）。
- 好友列表、房间成员列表里的昵称是实时的（改名后立即展示新昵称）。
- 已注销用户释放的昵称可以重新注册/改名为它（老记录保留为墓碑，不再能被查询/登录）。

### 顺序数字 ID（`uid`，0.1.4）

用户对象除了内部主键 `id`（`u_<uuid>` 随机串，**语义完全不变**）之外，还多一个 `uid` ——
像微信号那样的**顺序数字 ID**：客户端默认不展示它，昵称才是展示名。

```json
{
  "id": "u_0d3c...",
  "uid": 1,
  "nickname": "Alice",
  "createdAt": "2026-11-28T12:27:54.291Z",
  "bio": "",
  "avatarId": null,
  "avatarUrl": null,
  "online": false,
  "lastSeenAt": "2026-11-28T12:27:54.295Z"
}
```

规则：

- **正整数、全服唯一、按注册顺序分配**：第一个注册的用户 `uid = 1`，第二个 `2`，依此类推；并发注册也不会重号。
- **永不变更**：改昵称、改资料、改设备都不影响 `uid`；`PATCH /users/me` 里出现 `uid` 一律 **400 `IMMUTABLE_FIELD`**（整单拒绝，不会“忽略这个字段然后改别的”）。
- **不接受客户端指定**：`POST /auth/register` 里传 `uid` 会被忽略，服务端只按计数器发号。
- 计数器是 `data/meta.json` 的 `nextUid`：注册时 `uid = nextUid`，然后 `nextUid += 1`，**先落盘发号再建用户**（进程中途挂掉最多跳号，不会重号）。
- **号码不回收**：账号注销后号码空着，不再发给任何人（`users.json` 里的墓碑记录保留 `uid`）；新用户继续往后排。
  所以“第 N 个注册的人”和“现有用户数”是两回事，`uid` 中间出现空洞是正常的。
- 重启不重排：`nextUid` 只增不减，两次重启后所有映射完全一致。

新增/变化的接口：

| 方法 | 路径 | 认证 | 说明 |
|---|---|---|---|
| GET | `/users/me` | 是 | 当前登录用户的公开资料（含 `uid`） |
| GET | `/users/by-uid/:uid` | 是 | 按数字 ID 找人，与 `GET /users/:nickname` **完全同结构**；号码不存在 404 `USER_NOT_FOUND`、已注销 404 `USER_DELETED`、非正整数 400 `INVALID_PARAMETER` |
| POST | `/friend-requests/by-uid/:uid` | 是 | 按数字 ID 加好友；`POST /friend-requests {uid, message?}` 等价（`uid` 优先于 `nickname`） |
| POST | `/auth/register` · `/auth/login` | 否 | 响应里的 `user` 带 `uid`（注册仍只收 `nickname`，号码由服务端发） |
| PATCH | `/users/me` | 是 | body 带 `uid` → 400 `IMMUTABLE_FIELD` |

`uid` 出现在：注册/登录响应、`GET /users/me`、`GET /users/:nickname`、`GET /users/by-uid/:uid`、
`GET /friends` 每项、`GET /rooms/:id/members` 每项、`GET /rooms` 内嵌的 `members`。
**列表类接口不额外暴露**（没有“按 uid 列全员”的接口），`GET /users/by-uid/:uid` 只做精确命中。

### 用数字 ID 登录（0.1.7）

登录不用非记昵称：`POST /auth/login` 的 `identifier` 填 **数字 ID** 或 **昵称** 都行。

判定规则（服务端唯一一处逻辑 `findUserByLoginIdentifier`）：

| 输入 | 判定 |
|---|---|
| 纯数字、**≤18 位**（如 `12`） | **先按 `uid` 查**；该号码没有账号时，才回落按同名的纯数字昵称查 |
| 其它（含超 18 位的长数字串） | 按昵称查（`trim`、不区分大小写，与 0.1.6 完全一致） |
| 老请求体 `{nickname, password}` | **只按昵称查**（不做 uid 判定），旧客户端/旧脚本语义一字未变 |

- 一个输入框两种用法：`identifier: "12"` 与 `identifier: "Alice"` 都能登。
- **纯数字优先按 uid**：如果恰好有人把昵称取成 `12`，而 `uid=12` 也存在，那么 `identifier: "12"` 命中的是 **uid=12 的人**；
  昵称 `12` 那位用 **老请求体** `{nickname: "12"}` 登录即可（这也是老请求体保留 uid 之外语义的原因）。
- 失败一律 `401 AUTH_FAILED`「账号或密码错误」：账号不存在、号码不存在、密码错、账号已注销**响应体逐字节相同**，
  不泄露“号存在但密码错”，也不泄露注销状态。
- 登录页想实时提示“这个 ID 存在”时用 `POST /auth/check {identifier}` → `{exists, uid?, nickname?}`
  （只这三个字段，没有任何密码相关字段；已注销账号 `exists:false`）。
- 服务器关停（`closed`）后 `/auth/login` 与 `/auth/check` 都仍然可用（只读），注册照旧 403 `SERVER_CLOSED`。

```bash
# 用数字 ID 登录（uid=12）
curl -s -X POST "$BASE/auth/login" -H 'Content-Type: application/json' \
  -d '{"identifier":"12","password":"secret123","deviceId":"alice-phone","deviceName":"Alice 的手机"}'

# 同一个接口用昵称登录
curl -s -X POST "$BASE/auth/login" -H 'Content-Type: application/json' \
  -d '{"identifier":"Alice","password":"secret123"}'

# 老请求体仍然可用（只按昵称查）
curl -s -X POST "$BASE/auth/login" -H 'Content-Type: application/json' \
  -d '{"nickname":"Alice","password":"secret123"}'

# 登录页查号：存在 → {"exists":true,"uid":12,"nickname":"Alice"}；不存在 → {"exists":false}
curl -s -X POST "$BASE/auth/check" -H 'Content-Type: application/json' \
  -d '{"identifier":"12"}'
```

**老数据迁移**：启动时检查 `users.json`——没有 `uid`（或非法/重复）的用户按 `createdAt` 升序
（完全相同则按 `id` 字典序）依次补 `1..N`，并把 `meta.json` 的 `nextUid` 设为 `N+1`，
结果写回 `users.json` + `meta.json`。已注销的墓碑同样参与补号（占号）。
迁移**幂等**：所有用户都有合法唯一 `uid` 时不做任何写入，重启多少次结果都一样。

### 用户资料（`bio` / 头像 / `lastSeenAt`）

资料页（好友资料、成员资料）需要的信息由服务端统一返回，字段在所有入口保持一致：

| 入口 | 返回形式 |
|---|---|
| `GET /users/me` | `{id,uid,nickname,createdAt,bio,avatarId,avatarUrl,online,lastSeenAt}` |
| `GET /users/:nickname` | `{id,uid,nickname,deleted:false,createdAt,bio,avatarId,avatarUrl,online,lastSeenAt}` |
| `GET /users/by-uid/:uid` | 与 `GET /users/:nickname` **完全同结构**（0.1.4） |
| `GET /friends` 每项 | `{id,uid,nickname,remark,createdAt,bio,avatarId,avatarUrl,online,lastSeenAt}` |
| `GET /rooms/:id/members` 每项 | `{id,uid,nickname,role,cardName,online,deleted,muteUntil,bio,avatarId,avatarUrl,lastSeenAt}`（`cardName` 0.1.10 群名片、`muteUntil` 0.1.1 单人禁言到期时间，未设置为 `null`） |
| WS `members` 快照 `members[]` | **与 `GET /rooms/:id/members` 逐字段相同**（0.1.12；同一个序列化函数 `toPublicRoomMember`） |
| `GET /rooms` 的 `members` | 同 `GET /rooms/:id/members`（只是不带 `muteUntil`，见房间对象说明） |

- `bio`：自由文本，**≤200 个字符**（按 Unicode 码点计），原样存储（不 trim、允许换行）；非字符串或超长 → 400 `INVALID_PARAMETER`。默认 `""`。
- `avatarId`：指向 `uploads.json` 里已存在且 `mime` 为 `image/*` 的附件；`null` / `""` 表示清除头像。
  不存在、非图片、非字符串 → 400 `INVALID_AVATAR`。默认 `null`。
- `avatarUrl`：服务端拼好的下载地址（`/api/v1/uploads/<id>`），无头像时为 `null`，客户端直接用即可。
- `online`：是否有 WebSocket 连接（只存在内存，服务器重启后从 false 开始）。
- `lastSeenAt`：ISO 时间字符串，**每次认证请求 / 建连时刷新**（复用会话 `lastSeenAt` 的活跃逻辑），资料页可直接显示“最后活跃”。
  设备列表 `GET /devices` 的 `lastSeen` 语义不变。刷新只改内存，随下一次用户数据落盘一起保存；服务器重启后取最后落盘值（不会因为重启丢成 null）。
- 更新：`PATCH /users/me {bio?, avatarId?}`，只改自己（没有改他人资料的接口）；只传资料时可以不带 `nickname`。
  一次请求里的字段**全部校验通过后才写入**：`{bio:"ok", avatarId:"up_missing"}` 整体 400，不会只改一半。
- 已注销账号：`GET /users/:nickname` 仍是 404 `USER_DELETED`；成员列表里墓碑项 `deleted=true`、`bio=""`、`avatarId/avatarUrl=null`。
- **旧数据迁移**：1.8.0 及更早的 `users.json` 没有这些字段，启动时自动补 `bio=""`、`avatarId=null`，
  `lastSeenAt` 取该用户所有会话里最晚的 `lastSeenAt`（没有会话时用 `createdAt`），并把迁移结果写回文件，不会报错。

#### 资料 / 好友 / 拉黑的实时同步（0.1.12，WS 单播）

以前 `PATCH /users/me`、好友备注、删好友、拉黑/解除**一帧都不发**：改完昵称头像，别人的成员列表、
好友列表、消息气泡、资料页全靠各自那次 GET，永远停在旧资料。0.1.12 补了四个**单播**帧
（`sendToUser`，同一账号的每条连接都会收到）：

| 触发接口 | 帧 | 收件人 | 说明 |
| --- | --- | --- | --- |
| `PATCH /users/me`（昵称 / 头像 / 签名） | `user_updated` | 好友 ∪ 共同房间成员 ∪ 自己 | 每次请求都发一帧（带当前完整资料，客户端按 `userId` 覆盖） |
| `PATCH /friends/:nickname`（备注） | `friend_updated` | 双方 | 每侧 `remark` 是**收件人自己**给对方的备注（不泄露），`friend` 是 `GET /friends` 同构项 |
| `DELETE /friends/:nickname`（删好友） | `friend_removed` | 双方 | `userId`/`nickname` 是**对方**（收件人视角），`byUserId` 是删人的一方 |
| `POST /blocks` / `DELETE /blocks/:nickname` | `block_updated` | 双方 | `blocked` 是动作方向，另有 `blockedByMe` / `blockedMe` 两个接收者视角的布尔 |

```json
{ "t": "user_updated", "userId": "u_alice", "nickname": "Alice2", "uid": 1, "avatarId": "up_...", "avatarUrl": "/api/v1/uploads/up_...", "bio": "签名", "updatedAt": "2026-11-29T06:19:34.499Z" }
{ "t": "friend_updated", "userId": "u_bob", "nickname": "Bob", "remark": "老同学", "friend": { "id": "u_bob", "nickname": "Bob", "remark": "老同学", "createdAt": "...", "uid": 2, "bio": "", "avatarId": null, "avatarUrl": null, "online": true, "lastSeenAt": "..." }, "byUserId": "u_alice", "byNickname": "Alice", "updatedAt": "..." }
{ "t": "friend_removed", "userId": "u_alice", "nickname": "Alice", "byUserId": "u_alice", "byNickname": "Alice", "removedAt": "..." }
{ "t": "block_updated", "userId": "u_bob", "nickname": "Bob", "blocked": true, "blockedByMe": false, "blockedMe": true, "byUserId": "u_bob", "byNickname": "Bob", "updatedAt": "..." }
```

- **收件人范围**：`user_updated` 发给「好友 ∪ 共同房间成员 ∪ 自己」——只算**有共同房间**的人，
  全服公告频道（所有人隐式可见、`members` 为空）不算“共同房间”，所以不会变成全服广播；
  无关用户（既非好友、也无共同房间）**一帧都收不到**（smoke 有断言）。
- **不落库、不重放**：离线的人推不出去，下次 `GET /friends` / `GET /rooms/:id/members` 拿到的是权威值。
- **客户端接法（建议）**：按「旁路 hub」模式接（照 `data/NoticeHub.kt`），**不要**往 `shared` 的
  `ServerEvent` 里加子类型（桌面端 `AppState.kt` 另有一份 `when` 编译契约）。
- **只增字段**：`user_updated` 额外带 `uid` / `updatedAt`，`friend_updated` 额外带 `friend` / `byUserId` /
  `byNickname` / `updatedAt`，`friend_removed` 额外带 `by*` / `removedAt`，`block_updated` 额外带
  `blockedByMe` / `blockedMe` / `by*` / `updatedAt`；老客户端忽略未知帧即可。

### 导出我的元数据（`GET /users/me/export`，0.1.8）

客户端导出 `.aegisbak` 时要带一段“账号摘要”，由这个接口一次给全（需登录；**永远只给调用者本人**，
没有 `:id` / `:nickname` 之类的路径参数，拿不到别人的）：

```json
{
  "account": { "id": "u_...", "uid": 12, "nickname": "Alice", "createdAt": "2026-10-26T12:00:00.000Z", "bio": "", "avatarUrl": null },
  "friends": [{ "id": "u_...", "uid": 13, "nickname": "Bob", "remark": "老鲍", "createdAt": "2026-10-27T09:00:00.000Z" }],
  "rooms":   [{ "id": "r_...", "name": "技术交流", "kind": "group", "encryption": "server", "role": "creator", "createdAt": "2026-10-27T09:10:00.000Z" }],
  "posts":   [{ "id": "p_...", "text": "...", "createdAt": "2026-10-27T09:20:00.000Z" }],
  "exportedAt": "2026-11-28T13:00:00.000Z"
}
```

- `account`：`id`/`uid`/`nickname`/`createdAt` 来自用户记录，`bio`/`avatarUrl` 来自资料字段（没有头像时 `avatarUrl=null`）；
  `uid` 与 `GET /users/me` 完全一致（客户端拿它对账）。
- `friends`：与 `GET /friends` 同源，但只摘 `id/uid/nickname/remark/createdAt`（`remark` 是**本人视角**的备注；
  不带对方的 `bio`/`online`/`lastSeenAt` 这类会随时间变的字段）。已注销好友不会出现在这里（与 `GET /friends` 一致）。
- `rooms`：与 `GET /rooms` 同一份列表（含全服公告频道；私聊的 `name` 取对方昵称），只摘 6 个结构字段，
  **不展开 `members`**，也不带 `draft`/`muteAll`/`reads` 等会话状态。
- `posts`：**只含本人发的动态**，按发布时间倒序，**最多 500 条**（元数据很小，因此不分页；更旧的动态不带，用
  `GET /posts` 或 `.aegisbak` 里的本地库补）。
- `exportedAt`：服务端生成时间（ISO 8601 / UTC）。
- **不导出**：任何他人的消息正文、任何房间密钥（`roomKeys`/`keysByEpoch`/`keyEpochs`）、公钥、
  密码哈希、房间成员列表、附件字节（附件用 `GET /uploads/:id` 单独取）。
- 权限：未认证 401 `UNAUTHORIZED`；**已注销账号**的旧 token 立即 401（与 `GET /users/me` 同语义）；
  该接口只读，重复调用不改变任何数据。
- smoke 覆盖：顶层/account/friends/rooms/posts 的**字段集精确比对**、`uid` 与 `/users/me` 一致、
  只含本人（对原始响应文本断言没有他人消息/动态/密钥/成员/无关账号）、未认证 401、注销后 401、
  508 条动态截断到 500 条且保持倒序。

### 注销账号

`DELETE /api/v1/users/me`（需登录 + 请求体 `{password}` 二次确认）：

```json
{ "ok": true, "userId": "u_...", "deletedAt": "2026-10-26T12:00:00.000Z" }
```

- **服主必须先转让**：如果当前用户是服务器 owner，返回 409 `OWNER_MUST_TRANSFER`
  （先调 `POST /admin/transfer-owner` 把服主交给别人，再用非 owner 身份注销）。
- 密码错误 → 403 `AUTH_FAILED`；缺少 `password` → 400；未认证 → 401。
- 软删除（`users.json` 里写 `deletedAt`，记录不物理删除）：
  - 该用户全部 sessions 立即撤销，旧 token 后续请求 401；该用户在线 WebSocket 被服务端以 close code `4002` 断开并广播 presence 下线；
  - 昵称释放（可被重新注册），`publicKey` 清空；
  - 从好友关系、好友申请（双向）、拉黑名单（双向）、房间加入申请中清理；
  - 发出的消息、动态、附件等都保留，消息里的 `senderName` 保留历史快照。
- **群主注销**：房间保留、不删除；`creatorId` 保留原 id 作为墓碑引用，`creatorDeleted=true`、`creatorName="已注销用户"`；
  该用户在 `members` 中保留（`deleted:true`、昵称显示“已注销用户”），其它成员与消息历史不受影响。
  房间没有自动改选新群主（可继续被 admin 管理，但 creator 专属操作不可用）。
- **DM 房间保留**：对方看到的私聊名变为“已注销用户”，历史消息仍可读。
- **针对已注销用户的操作返回 404 `USER_DELETED`**：好友申请、建私聊、邀请入群、拉黑、转让服主、查询资料/公钥等；
  重新注册同名账号后，该昵称指向新用户，不再是墓碑。
- 查询接口：`GET /users/:nickname` 已注销返回 404 `USER_DELETED`；
  `GET /rooms/:id/members` 每项含 `deleted` 字段；`GET /friends`/`GET /blocks` 不返回已注销用户。

### 房间对象与角色权限（频道 / 群）

房间对象（`GET /rooms`、`PATCH /rooms/:id` 等返回）：

```json
{
  "id": "r_...",
  "name": "dev-team",
  "kind": "group",
  "encryption": "server",
  "screenProtected": false,
  "description": "研发讨论群",
  "creatorId": "u_...",
  "creatorDeleted": false,
  "creatorName": "Alice",
  "role": "creator",
  "defaultPermissions": {
    "sendMessages": true,
    "pinMessages": false,
    "inviteUsers": true,
    "kickUsers": false,
    "changeInfo": false,
    "deleteMessages": false
  },
  "joinApproval": false,
  "members": [{ "id": "u_...", "nickname": "Alice", "role": "creator", "deleted": false }],
  "createdAt": "2026-10-25T12:00:00.000Z",
  "pinned": false,
  "publicRead": false,
  "publicWrite": false,
  "muteAll": false,
  "muteAllUntil": null
}
```

- 已注销群主：`creatorId` 仍是墓碑引用，`creatorDeleted=true`、`creatorName="已注销用户"`，成员项 `deleted=true`。

- 角色：`creator`（房主，恒有全部权限）、`admin`（管理员，恒有全部权限）、`member`（普通成员，受 `defaultPermissions` 限制）。
- 权限位：`sendMessages` / `pinMessages` / `inviteUsers` / `kickUsers` / `changeInfo` / `deleteMessages`。
  `PATCH /rooms/:id {defaultPermissions:{...}}` 只更新传入的位；未知权限位或非布尔值返回 400。
- **频道默认仅管理员发言**：`kind=channel` 新建时 `sendMessages=false`；群默认 `sendMessages=true`。
  其余默认位：group 为 `pinMessages=false, inviteUsers=true, kickUsers=false, changeInfo=false, deleteMessages=false`；
  channel 为 `pinMessages=false, inviteUsers=true, kickUsers=false, changeInfo=false, deleteMessages=false`。
  以上都可通过 `PATCH /rooms/:id {defaultPermissions}` 调整（creator/admin 不受影响）。
- `admin` 权限恒全部为真，不受 `defaultPermissions` 影响；DM 双方成员均可收发（不走权限位）。
- 0.1.1 新增房间字段：`pinned`（全服公告恒为 true，其余 false）、`publicRead` / `publicWrite`（公告频道 true/false）、
  `muteAll` / `muteAllUntil`（全员禁言状态）、`member.muteUntil`（成员个人禁言到期时间）；均为**只增字段**，旧客户端可忽略。
- 0.1.2 新增房间字段 `encryption`：`"server"`（默认，密钥由服务器保管，消息明文）| `"e2ee"`（私密聊天，只允许 1:1 DM）。
  **一个房间任意时刻只有一种模式，创建后不可更改**（`PATCH /rooms/:id {encryption}` 传不同值 → 400 `E2EE_IMMUTABLE`）；
  频道/群/全服公告恒为 `server`，私密聊天恒为 `e2ee` 且不参与普通私聊/名称唯一/邀请链接等频道群能力。
- 0.1.8 新增房间字段 `screenProtected`：私密聊天「禁止截屏与录屏」，**e2ee 默认 `true`、普通房间恒 `false`**；
  只随房间对象返回，客户端据此加/清 `FLAG_SECURE`。私密聊天双方可通过
  `PATCH /rooms/:id/screen-protection {screenProtected:boolean}` 切换（见下表），普通房间调它 409 `NOT_E2EE`。
- 管理类操作固定为 creator/admin：`PATCH /rooms/:id`、查看/审批加入申请、更新群公告板；提升/取消管理员、删群、群主转让固定为 creator。

### 房间成员管理（频道 / 群）

- `GET /rooms/:id/members` → `[{id,uid,nickname,role,cardName,online,deleted,muteUntil,bio,avatarId,avatarUrl,lastSeenAt}]`
  （成员；已注销群成员 deleted=true）。**WS `members` 快照用的是同一个序列化函数，字段集合逐字相同**（0.1.12 修复）。
- `POST /rooms/:id/members {nickname}`：拥有 `inviteUsers` 权限的成员邀请**自己的好友**加入 channel/group。
  - 私聊不允许（400 `INVALID_PARAMETER`）；重复加入 409 `ALREADY_MEMBER`；非好友 400 `NOT_FRIENDS`；
    存在拉黑关系 400 `BLOCKED`；`memberCap > 0` 且房间已满 403 `ROOM_FULL`；无邀请权限 403 `FORBIDDEN`。
  - 成功返回更新后的 room（`members` 已包含新成员）。
- `POST /rooms/:id/members/:nickname/promote` / `demote`：仅 creator；提升为 admin / 降回 member。
- `DELETE /rooms/:id/members/me` 或 `POST /rooms/:id/leave`：退出房间（房主退出也允许，房间保留，成员为空时仅能从数据文件看到）。
- `DELETE /rooms/:id/members/:nickname`：拥有 `kickUsers` 权限（creator/admin）可移除成员；非 creator 不能移除管理员；
  不能移除房主；不能移除自己（请用退出）；目标不是成员 404 `MEMBER_NOT_FOUND`。
- 成员变更会向房间成员广播：
  `{"t":"member_joined","roomId":"r_...","userId":"u_..."}` 或
  `{"t":"member_left","roomId":"r_...","userId":"u_..."}`，随后跟一条
  `{"t":"members","roomId":"r_...","members":[{id,uid,nickname,role,cardName,online,deleted,muteUntil,bio,avatarId,avatarUrl,lastSeenAt}]}` 全量快照
  （**与 `GET /rooms/:id/members` 完全同构**；0.1.12 之前这里只有 `{id,nickname}`，
  客户端整份覆盖 → 每次有人进出群/升降管理员/改名，全群 `role` 变回 `member`、`cardName` 清空、`online` 全灭）；
  角色变更广播 `{"t":"member_updated","roomId":"r_...","userId":"u_...","role":"admin"}` + `members` 快照；
  房间信息变更（名称/描述/权限/审批开关）广播 `{"t":"room_updated","roomId","room":{...}}`；
  删群广播 `{"t":"room_deleted","roomId"}`。

### 全服公告频道（0.1.1）

服务器级**单例房间**，服务器初始化时自动创建，固定 `id = "room_announcement"`：

```json
{
  "id": "room_announcement",
  "kind": "announcement",
  "name": "全服公告",
  "creatorId": "<服务器 owner>",
  "members": [],
  "publicRead": true,
  "publicWrite": false,
  "pinned": true,
  "canPost": false,
  "defaultPermissions": { "sendMessages": false, "pinMessages": false, "inviteUsers": false, "kickUsers": false, "changeInfo": false, "deleteMessages": false }
}
```

- **所有人隐式可读**：不写 `memberIds`（避免每注册一个人就写一条），`GET /rooms` 恒返回并固定排在第一条（`pinned:true`）；
  `GET /rooms/room_announcement/messages`、`POST .../read` 等成员接口对任意登录用户可用，`/members` 返回空数组。
- **只有服主（以及服主指定的人）能发**：其他人 `POST /rooms/room_announcement/messages` → 403 `READ_ONLY`
  「全服公告只有服主可以发布」。房间对象带 `canPost` 字段供客户端置灰输入框。
- **发布人开关**：`PUT /admin/announcement/settings {adminPost, posters?}`（仅 owner）：
  - `adminPost=false`（默认）：只有服主能发；
  - `adminPost=true`：`posters` 里的 userId（服主自动包含）也能发；`posters` 会持久化在房间记录里；
  - 设置写入 `settings.json`（`announcementAdminPost`），重启保留；WS 广播 `announcement_settings`。
- **受限操作**：不能删房、不能退出/被踢、不能加成员/设管理员、不能禁言、不能单独转让群主、只能由服主改显示名；
  以上统一 403 `READ_ONLY`（`PATCH` 未知字段 400 `INVALID_PARAMETER`）。
- **服务器 owner 变化**：`POST /admin/transfer-owner` 后公告频道 `creatorId` / 角色 / 发布人自动跟随新 owner，并广播 `room_owner_changed`。
- 公告频道消息走普通消息接口（`server` 模式明文、`clientMsgId`、置顶、已读都一致；不接受 `enc`/`att`），WS 广播发给**所有在线连接**（不只是 `members`）。

### 群公告板（0.1.1）

房间级公告，独立于聊天流：

- `GET /rooms/:id/notice`（成员）→
  `{text, updatedAt, updatedBy, updatedByName, readByCount, memberCount}`；
  `updatedBy` 是 userId（`updatedByName` 是昵称快照），`readByCount` 是当前成员的已读人数。
- `PUT /rooms/:id/notice {text}`（creator/admin）：`text` ≤2000 字符，空字符串表示清除；每次更新**重置已读**；WS 广播 `notice_updated`。
- `POST /rooms/:id/notice/read`（成员）：记录已读（重复上报不重复计数）→ `{ok,roomId,userId,readAt,readByCount,memberCount}`；WS 广播 `notice_read`。
- DM 不支持群公告（400）；公告板的 `notice` / `noticeReads` 存在 `rooms.json` 房间记录里，重启保留。

### 禁言（0.1.1）

- **全员禁言**：`PATCH /rooms/:id {muteAll: true, muteAllUntil?: "ISO"}`（creator/admin）。
  `muteAllUntil` 缺省/null = 一直禁言直到手动解除；到期后**读时自动视为解除**（不需要定时任务），
  `GET /rooms` 里 `muteAll` 会按生效状态返回 `false`、`muteAllUntil` 返回 `null`（存储标记保留到下次 PATCH）。
  `{muteAll:false}` 关闭并清空到期时间；只传 `muteAllUntil` 非空时自动开启全员禁言。
- **单人禁言**：`POST /rooms/:id/members/:userId/mute {durationMinutes}`（需要 `kickUsers` 权限，creator/admin 恒有）：
  `0` = 解除；`1~525600`（1 年）→ 到期时间 = now + N 分钟。返回 `{ok,roomId,userId,nickname,muted,muteUntil}`，WS 广播 `member_muted`。
  不能禁言房主、不能禁言自己；管理员只能被房主禁言；目标不是成员 404 `MEMBER_NOT_FOUND`。
- **发言判定**：全员禁言时非 creator/admin → 403 `MUTED`；个人禁言未到期时同样 403 `MUTED`
  （个人禁言优先，管理员也会被房主单独禁言）；错误体额外带
  `{"retryAfterSeconds": <秒数|null>, "muteUntil": "ISO|null", "muteAll": true|false}` 与 `Retry-After` 头；
  没设到期时间时 `retryAfterSeconds = null`。
- `GET /rooms/:id/members` 每项额外带 `muteUntil`（未禁言/已到期为 `null`），客户端据此渲染成员列表“禁言/解除”。
- 禁言状态存在 `rooms.json`（`muteAll` / `muteAllUntil` / `mutes`），重启保留。

#### 禁言实时同步（WS `room_mute_updated`，能力标记 `room_mute_realtime`）

禁言 UI 的数据源是 `GET /rooms` 的 `muteAll` / `members[].muteUntil`。以前服务端只在
`PATCH /rooms/:id` 广播 `room_updated`、在单人禁言时广播 `member_muted`，客户端并不会因为这两帧
重新读禁言字段——**结果：管理员禁言某人之后，被禁言的人界面不变，直到他自己发一条消息收到
403 `MUTED`，客户端才去重拉 `GET /rooms`，界面才「突然」变成禁言态。**

现在服务端在这两个接口成功后，额外向该房间所有在线成员广播一帧完整的禁言快照：

| 触发点 | 广播 | 说明 |
| --- | --- | --- |
| `PATCH /rooms/:id`（body 带 `muteAll` / `muteAllUntil`） | `room_mute_updated`（`action:"mute_all"`）+ 既有 `room_updated` | 开/关全员禁言、改到期时间都算 |
| `POST /rooms/:id/members/:userId/mute` | `room_mute_updated`（`action:"member_mute"`，带 `userId`）+ 既有 `member_muted` | `durationMinutes:0` 解除禁言同样广播（`mutedUserIds` 里不再有这个人） |

载荷字段（只增不减，老客户端忽略未知帧即可）：

```json
{
  "t": "room_mute_updated",
  "roomId": "r_...",
  "muteAll": true,
  "muteAllUntil": null,
  "mutedUserIds": ["u_bob"],
  "memberMutes": { "u_bob": "2026-11-29T12:00:00.000Z" },
  "userId": "u_bob",
  "byUserId": "u_admin",
  "action": "member_mute",
  "updatedAt": "2026-11-29T11:00:00.000Z"
}
```

- `muteAll` / `muteAllUntil` 与 `GET /rooms` 同一套判定：到期后按「已解除」返回（`false` / `null`）；
  `muteAllUntil: null` = 永久，直到手动解除。
- `memberMutes` / `mutedUserIds` 只含**仍生效**的单人禁言（已到期、已解除的人不在里面）。
- 广播范围同其它房间帧：该房间所有在线成员的每条连接（含操作者自己，多设备一起刷新）；
  非成员与离线成员收不到——离线的人下次 `GET /rooms` 拿到的是权威值，不需要重放。
- 客户端（Android）落地：帧 → `RoomMuteSync`（Compose 状态）→ `AnnouncementController.meta()` 合并出
  新的 `muteAll` / `memberMuteUntil` → 聊天页输入栏与群管理面板当帧重组。文案分三种：
  全员禁言「已开启全员禁言（还有 12 分钟）」、只针对自己「你被禁言了，还有 12 分钟 / 需管理员解除」，
  两者同时成立时**全员禁言优先**。

### 撤回时限（0.1.1）

`DELETE /messages/:id?scope=all` 仍是“为所有人撤回”，但新增时间窗：

- 作者撤回**自己的**消息：2 分钟内允许；超过 → 403 `TOO_LATE`「超过 2 分钟，不能撤回了」。
- 有 `deleteMessages` 权限的（creator/admin/权限位打开的成员）不限时，可删任意消息（DM 仍只允许删自己的）。
  DM 双方按既有规则恒有全部权限位，因此 DM 内撤回不受 2 分钟限制（与 `canUser` 语义一致）。
- `scope=me`（只为自己隐藏）不受时间窗限制。
- 客户端应据 `deletedAt` / `senderId` / `createdAt` 判断是否展示“撤回”入口，服务端仍会兜底校验。

### @所有人（0.1.1）

- 消息体新增布尔字段 `mentionsAll`（`POST /rooms/:id/messages` 与 WS `{t:"send"}`），消息对象原样返回；旧消息缺省为 `false`。
- **权限**：仅 `creator` / `admin` / 拥有 `pinMessages` 权限的成员可用；其他人 → 403 `FORBIDDEN`「你没有 @所有人 的权限」。
- **限频**：同一用户每自然小时最多 **3 次**成功发送 `mentionsAll:true`；第 4 次 → 429 `TOO_MANY_MENTIONS`，
  错误体带 `retryAfterSeconds` 与 `Retry-After` 头。计数在内存（重启清零），`clientMsgId` 幂等重发不重复计数。
- 广播/列表与普通消息一致；客户端在消息气泡上显示“@所有人”标记即可，服务端不展开成员列表。

### 群主转让（房间级，0.1.1）

`POST /rooms/:id/transfer-owner {userId}`：

- 仅当前 `creator` 可调用（其他人 403 `FORBIDDEN`）。
- 目标必须是本房间成员（`404 MEMBER_NOT_FOUND`）、不是自己（400 `INVALID_PARAMETER`）、未注销（404 `USER_DELETED`）。
- 成功后新群主 `role=creator`，原群主降为 `admin`；返回
  `{ok,roomId,creatorId,creatorName,previousOwnerId,room}`，WS 广播
  `{"t":"room_owner_changed","roomId","creatorId","creatorName","previousOwnerId"}`。
- DM 不支持（400）；全服公告频道跟随服务器 owner，不能单独转让（403 `READ_ONLY`）。
- 与 `POST /admin/transfer-owner`（服务器 owner）互不影响：前者只改房间，后者只改服务器管理权。

### 群文件 / 群相册 / 群语音（0.1.10）

QQ 式群文件：不新建索引表，**直接从房间里的附件消息聚合**（`message.attachmentId` → `uploads.json`），
所以“聊天里有什么”与“文件列表里有什么”永远是同一份事实。

- `GET /rooms/:id/files?type=file|image|voice&cursor=&limit=50`（成员）→
  `{roomId, items:[{id,messageId,name,size,mime,uploaderId,uploaderName,uploaderCardName,createdAt,url,type,seq,durationMs}], nextCursor, type, limit}`
  - `id` = 附件 id（`up_…`，下载地址 `url = /api/v1/uploads/:id`）；`messageId` = 那条附件消息；同一个附件被发两次会出现两项（`messageId` 不同）；
  - `type` 取消息的 `kind`（`image`/`file`/`voice`）；**没有 `kind` 的老消息按 mime 猜**：`image/*` → `image`，其余 → `file`（不猜语音）；
  - 排序：`seq` 倒序（一个房间内 `seq` 单调递增，等价于上传时间倒序）；
  - 分页：`limit` 默认 50、上限 200；`cursor` = 上一页最后一条的 `seq`，翻到底 `nextCursor = null`；
  - 只返回**当前用户可见**的消息（`deletedAt`、自己 `deletedFor` 掉的不算）；`type` 非法 400 `INVALID_PARAMETER`。
- `GET /rooms/:id/files/stats`（成员）→
  `{roomId, count, bytes, byType:{file,image,voice}, bytesByType:{file,image,voice}, uploaders:[{uploaderId,uploaderName,count,bytes}], latestAt}`
  （`byType` 是**条数**，字节看 `bytesByType`；`uploaders` 按条数倒序，客户端“按上传人分组”可以直接用）。
- `DELETE /rooms/:id/files/:messageId`（需要 `deleteMessages` 权限，creator/admin 恒有）→
  `{ok, roomId, messageId, attachmentId, removed:true, mode:"message_soft_deleted"}`；WS 广播 `deleted` + `file_removed`。
- **删除语义：真删消息，不是只从列表隐藏**（`mode` 字段写死 `message_soft_deleted`）：
  - 走的是与 `DELETE /messages/:id?scope=all` 完全相同的 `deleteMessage(...)`：写 `deletedAt`、清置顶、广播 `deleted`，
    因此**原消息会从聊天记录里一起消失**，不能再被引用/转发/设为精华；
  - 为什么不做“只从文件列表隐藏”：那会让同一个附件在「文件列表」和「聊天记录」里给出相反答案（列表没了、聊天里还在），
    用户会以为删除失败；而单独维护一张隐藏表又要多一套清理与一致性规则，收益不抵复杂度；
  - **附件字节不 GC**：`data/uploads/` 里的文件仍在（其它消息可能还引用同一个 `attachmentId`，转发/多房间分享都合法），
    知道 URL 的人仍能下载。这里的“删除”是**聊天层语义**，不是存储层擦除；
  - 普通成员（没有 `deleteMessages` 权限位）即使删的是自己上传的文件也会 403 —— 撤销自己的附件请走
    `DELETE /messages/:id?scope=all`（作者 2 分钟窗口）或让管理员操作；DM 按 `canUser` 的 DM 规则（只能删自己的）。
- 群文件对**所有房间**开放（群 / 频道 / DM 都能看，私密聊天的附件也能聚合）；精华/名片/投票是群功能，见下。
- **新增广播 `file_added`（0.1.13+）**：任何带附件的新消息（普通发送 / WS `send` / 转发）都会给房间成员推一帧
  `{t:"file_added", roomId, id, messageId, name, size, mime, type, uploaderId, uploaderName, uploaderCardName, createdAt, url, seq, durationMs}`
  ——**载荷与列表项逐字段同构**（就是 `toPublicRoomFile` 的输出），客户端零请求就能在「群文件 / 群相册 / 群语音」
  三个 Tab 顶部插一行。不带附件的消息不发；**私密聊天（e2ee）不发**（文件名/大小是明文元数据，
  而 e2ee 的附件在 `att` 信封里，服务端不该往外推）。

### 精华消息（0.1.10）

- `GET /rooms/:id/highlights`（成员）→
  `{roomId, items:[{messageId, createdAt, byId, byName, missing, message}], count, max:200, canManage}`
  - `message` 是原消息（实时读，字段同消息对象，带 `senderCardName`）；`missing:true` 表示原消息已删除（`message:null`），记录仍保留；
  - 排序：设为精华的时间倒序。
- `POST /rooms/:id/highlights {messageId}`（creator/admin）→ `{ok, created, roomId, messageId, highlight, count, max}`
  - **幂等**：同一条消息重复设置返回 200、`created:false`，不新增、不刷新 `createdAt`；
  - 消息不存在 404 `MESSAGE_NOT_FOUND`、属于别的房间 404、已删除 400 `INVALID_PARAMETER`、缺 `messageId` 400；
  - 只有**新设**时才广播 `highlight_added`。
  - **`highlight_added` 帧的载荷（0.1.13+）**：`{roomId, messageId, byId, byName, createdAt, excerpt, senderId,
    senderName, senderDisplayName, kind, seq}` ——`byId/byName` 是**操作者**（谁设的精华），
    `senderId/senderName/senderDisplayName/kind/seq` 是**原消息**的发送者与类型，`excerpt` 是消息正文前 **80 个字**
    （纯附件消息用类型名：`[图片]` / `[文件]` / `[语音]`）。有了这些，客户端收到帧就能**零请求**在精华列表插一行
    （以前帧里只有 `messageId`，客户端只能标脏后重拉 `GET /rooms/:id/highlights`）。老客户端忽略新字段即可。
- `DELETE /rooms/:id/highlights/:messageId`（creator/admin）→ `{ok, removed, roomId, messageId, count}`；
  没设过也 200（`removed:false`，幂等）；真的删掉时广播 `highlight_removed`。
- 存储：`room.highlights`（`rooms.json`），**上限 200 条，超出丢最旧**；DM 400、全服公告频道 403 `READ_ONLY`。

### 群名片（群内昵称，0.1.10）

QQ 的“我在本群的昵称”，按房间隔离，存在 `rooms.json` 的 `room.cards[userId]`：

- `PUT /rooms/:id/members/me/card {cardName}`（**本人**，成员）→ `{ok, roomId, userId, cardName, nickname, member}`
  - `cardName` 必须是字符串、trim 后 **≤32 个字符**（按 code point 计，emoji 算 1 个）；空串/纯空白 = **清除**（回 `cardName:null`）；
    超长或非字符串 400 `INVALID_PARAMETER`；
  - 只能改自己（路径固定 `members/me`）；非成员 403 `NOT_MEMBER`、DM 400、全服公告频道 403 `READ_ONLY`；
  - 改名（`PATCH /users/me {nickname}`）**不会**影响群名片，两者互不覆盖；
  - 退群/被踢时名片一起清掉（旧数据残留由启动迁移清理）。
- 读：
  - `GET /rooms/:id/members` 每项带 `cardName`（没设过 `null`）；`GET /rooms` 内嵌的 `members` 同样带 `cardName`；
  - **消息对象**带 `senderCardName`（没设过 `null`）与 `senderDisplayName`（= `cardName || senderName`，客户端直接显示它即可），
    `senderName` 仍是原始昵称（改名后旧消息也跟着变，这是既有语义）；
  - 名片**实时解析**：设完名片，该成员的历史消息立刻显示新名片（不写进消息文件）。
- WS：`member_card_updated {roomId, userId, nickname, cardName, updatedBy}` + 完整 `members` 快照。

### 名片消息（`kind = "card"`）

把**一个人**当成一条消息发给别人（QQ/微信的「个人名片」）。名片是**结构化**消息，
不是一段文本——这样对方能直接看到头像、昵称、`ID n`，也能点进去加好友。

- 发送：`POST /rooms/:id/messages`
  ```json
  {"kind": "card", "cardUserId": "u_xxx", "text": "小明\nID 42", "clientMsgId": "cmid-…"}
  ```
  - `cardUserId` **必填**，且必须是**本服务器上的活跃用户**：不存在/已注销 → 400 `CARD_USER_NOT_FOUND`；
  - `kind = "card"` 但缺少 `cardUserId` → 400 `INVALID_CARD_USER`；
    **其它 kind 带 `cardUserId`** 同样 400 `INVALID_CARD_USER`（不许把名片字段挂到图片/文件上）；
  - `text` 是**给人看的**那一行（昵称 + 换行 + `ID n`）：老客户端不认识 `kind` 时按普通文本读，
    历史里仍然看得懂这是谁的名片；也正因为有它，目标注销后消息还能读；
  - 服务器只存 `cardUserId`，**不存昵称/头像**：卡片资料每次读的时候实时解析。
- 读：消息对象新增两个字段
  - `cardUserId`：原始引用（目标注销后仍然是那个 id）；
  - `cardUser`：`{id, nickname, uid, avatarId, avatarUrl}`——**当下**解析出的公开资料，
    目标注销/查不到时是 `null`（客户端据此退回文本渲染，不报错）。刻意不含 `bio`/`online`/`lastSeenAt`：
    一张被转发到别的群的名片不该把这些一起带过去。
  - 缺少这两个字段的老消息一切照旧（`null`），旧客户端也完全不受影响。
- 转发：名片可以转发；`cardUserId` 跟着走。**目标已注销的名片转发时降级成纯文本**（`kind` 一起丢掉），
  因为服务器不接受没有目标的名片消息，而降级后的文本本身就带着昵称和 ID。
- 群文件：名片没有 `attachmentId`，不会进 `GET /rooms/:id/files`。
- 找目标：用 `GET /users/search?q=`（昵称候选列表）或 `GET /users/by-uid/:uid`（精确），见用户接口表。
- 能力标记：`/server/info.features` 里的 `card_message`（名片）+ `user_search`（按昵称找人）。

### 群投票（0.1.10）

- `POST /rooms/:id/polls`（**任意成员**都可以发起）→ 完整投票对象

  ```json
  { "question": "午饭吃什么？", "options": ["面条", "米饭", "火锅"],
    "multiple": false, "anonymous": false, "durationHours": 24 }
  ```

  - `question` 非空 ≤200 字符；`options` **2~10** 个、每个非空 ≤80 字符（也接受 `[{text:"…"}]`）；
  - `multiple` / `anonymous` 是布尔（缺省 false）；`durationHours` 正数 ≤720（小时），缺省/`0`/`null` = 不限期；
  - 不合法 400 `INVALID_PARAMETER`（文案说明是哪个字段）；DM 400、全服公告频道 403 `READ_ONLY`；
  - 存储：`room.polls`（`rooms.json`），**上限 50 个，超出丢最旧**。
- 投票对象：

  ```json
  { "id": "poll_…", "roomId": "r_…", "question": "…",
    "options": [{ "id": "po_…", "text": "面条", "votes": 2, "percent": 66.7, "mine": true,
                  "voterIds": ["u_…"], "voterNames": ["Alice"] }],
    "multiple": false, "anonymous": false,
    "createdAt": "…", "createdById": "u_…", "createdByName": "Bob",
    "durationHours": 24, "closesAt": "…",
    "closed": false, "closedAt": null, "closedById": null, "closedReason": null,
    "totalVotes": 3, "voterCount": 2, "myVotes": ["po_…"], "voted": true, "canClose": false }
  ```

  - `percent` 分母是**投票人数**（`voterCount`），多选时各选项百分比之和 >100% 是正常的；`totalVotes` 是选项票数之和；
  - **匿名投票**（`anonymous:true`）：`voterIds` / `voterNames` **整个字段都不存在**，只给票数与百分比；
    `myVotes`/`voted` 只描述调用者自己（匿名不等于看不见自己投了什么）。
- `POST /rooms/:id/polls/:pollId/vote {optionIds:["po_…"]}`（成员）→
  `{ok, changed, roomId, pollId, optionIds, previousOptionIds, poll}`
  - **重复投票 = 改票**（整份替换，不累加）：同一选项再投一次 `changed:false`，换选项 `changed:true`；
  - 单选（`multiple:false`）只能给 1 个选项（≥2 个 400）；不存在的选项 400；空数组 400；
  - 已结束（手动关过或已到期）→ 409 `POLL_CLOSED`；投票不存在 404 `POLL_NOT_FOUND`；WS 广播 `poll_updated`。
- `GET /rooms/:id/polls?status=all|open|closed&limit=50`（成员）→
  `{roomId, items, count, total, openCount, closedCount, max:50, canCreate, canManage}`，按创建时间倒序。
- `POST /rooms/:id/polls/:pollId/close`（**creator/admin**）→ `{ok, alreadyClosed, roomId, pollId, poll}`；
  重复结束幂等（`alreadyClosed:true`，不改 `closedAt`）；WS 广播 `poll_closed`。
- **到期自动结束**：`closesAt` 到点后**读时判定**为已结束（`closed:true`、`closedReason:"expired"`、`closedById:null`），
  第一次读到时会顺手落盘（幂等）；到期后投票 409、也不能再被“手动结束”（返回 `alreadyClosed:true`）。不需要定时任务。
- **WS 帧里的 `poll` 是按收件人视角生成的（0.1.13+）**：`poll_created` / `poll_updated` / `poll_closed` 三帧
  从「发一份旁观者视角」改成「**每个在线成员算一份**」，帧里额外带 `viewerId`（这份 `poll` 是给谁的），
  `poll.myVotes` / `poll.canClose` 就是**收件人自己**的值。这样同账号另一台设备改票后，本机收到帧就能立刻
  更正「我投了哪几项」，不必等 20 秒轮询重拉。同一个用户的多条连接共用一份序列化结果（N 个用户只算 N 次）。
  老客户端不认识 `viewerId`、也不需要：它们本来就用 `GET /rooms/:id/polls` 的结果渲染「我投了哪个」。
  客户端判断口径：`viewerId == 我的 userId` → 帧里的 `myOptionIds` 可以直接用；**没有 `viewerId`**（老服务端）
  → 必须保留本地的勾选。

### 服务器级低带宽模式（0.1.10）

服主在服务器设置里一键切换，**默认关闭**；关闭时行为与 0.1.9 完全一致（老客户端零影响）。

- 开关：`GET /admin/settings` / `PUT /admin/settings {lowBandwidth: boolean}`（owner，其它人 403；非布尔 400）；
  落盘 `settings.json`，**重启保留**；每次变更 WS 广播 `server_settings {settings:{…}}`（所有在线连接）。
- 读：`/server/info` 顶层带 `lowBandwidth:boolean`；`GET /rooms` 的**每个房间项**也带 `lowBandwidth`
  （数组响应没有顶层字段）；能力标记新增 `low_bandwidth_mode`。
- 开启后（服务端单向收紧，不需要客户端配合）：

  | 项 | 关闭（0.1.9） | 开启 |
  |---|---|---|
  | `GET /rooms` 默认 | 内嵌 `members` | **精简**（不带 `members`，只给 `memberCount`）；`?withMembers=1` 或 `?compact=0` 显式要成员仍给全量 |
  | `GET /rooms/:id/messages` 默认页 | 50 | **30**（显式 `?limit=` 仍按客户端要求，上限 200） |
  | `GET /posts` 默认页 | 50 | 30（同一个 `parseLimit`） |
  | WS 推送合并 | 只有带 `?coalesce=1` 的连接合并 | **强制合并**（已建立的连接也立即生效），窗口 message 200ms / presence **2000ms** / read **1000ms** |
  | gzip 阈值 | >1024B | **>512B** |

- 例外：运维显式 `--no-coalesce` 时低带宽模式也不强制合并（排障/压测用）。
- 关闭后立刻恢复：新请求按 0.1.9 的默认值走，WS 连接回到“只有 `?coalesce=1` 才合并”。
- 已建立的 WS 连接不需要重连：合并开关按“当前是否低带宽”实时判定，切换后下一帧即生效。

### 邀请链接与加入审批

- `POST /rooms/:id/invite-link`：拥有 `inviteUsers` 权限可生成/获取邀请码；`{reset:true}` 会重置（旧码立即失效）。
  返回 `{roomId, code, url:"/api/v1/join/<code>", joinApproval}`。邀请码存 `rooms.json`，重启后保留。
- `GET /join/:code`（需登录）：预览 `{roomId,name,kind,description,memberCount,joinApproval,alreadyMember}`；
  无效/已重置 404 `INVITE_LINK_INVALID`。
- `POST /rooms/join {code}`：
  - 房间 `joinApproval=false` → 直接加入，返回 `{status:"joined", room}`；
  - 房间 `joinApproval=true` → 创建 pending 申请，返回 `{status:"pending", request, room}`（重复申请 409 `REQUEST_PENDING`）；
  - 已是成员 409 `ALREADY_MEMBER`；满员 403 `ROOM_FULL`。
- `POST /rooms/join-request {code, message?}` 或 `{roomId, message?}`（二选一）：显式提交加入申请（总是 pending，供管理员审批），并给在线管理员推 WS `join_request`。
- `POST /rooms/:id/join`：搜索后按 roomId 加入；`joinApproval=false` 直接加入并广播 `member_joined`/`members`，`true` 则创建 pending 申请并推送管理员。
- `GET /rooms/:id/join-requests?status=pending|approved|rejected`（creator/admin）：列出申请（含 
ickname`、`message`、状态）。
- `POST /rooms/:id/join-requests/:requestId/approve`：通过申请并加为普通成员（满员 403 `ROOM_FULL`，已处理 409 `REQUEST_NOT_PENDING`）。
- `POST /rooms/:id/join-requests/:requestId/reject`：拒绝申请。
- 加入申请存 `join-requests.json`；删群时会一并清理该房间的申请。

### 群邀请审核制 + 通讯录「群审核」（0.1.14）

**发邀请在群里，处理邀请在通讯录**——两件事分开：

1. **发邀请（群内）**：群聊右上角「邀请别人加入群聊」→ `POST /rooms/:id/members {nickname}`。
   **默认只创建 pending 邀请，不写 `room.members`**，响应 `{status:"pending",inviteId,roomId,
   roomName,inviterId,inviterName,targetId,targetName,invite}`，同时给被邀请人推 WS
   `room_invite`（帧名沿用旧版，帧里 `status:"pending"` + `invite`）。
2. **处理邀请（通讯录「群审核」）**：`GET /rooms/invites` 一次给出两类待处理条目
   （`type:"invite"` 别人邀请我进群 / `type:"join_request"` 别人申请进我的群），
   客户端「群审核」页用两个 Tab 渲染，每条都能同意 / 拒绝，处理完这条就从列表里消失：
   - `POST /rooms/invites/:inviteId/accept` → **同意后才真的进群**（写成员 + 广播
     `member_joined`；满员 403 `ROOM_FULL`；已处理 409 `INVITE_NOT_PENDING`）；
   - `POST /rooms/invites/:inviteId/reject` → 邀请作废，**不进群**；
   - 入群申请走 `POST /rooms/:id/join-requests/:requestId/approve|reject`。
3. **强制拉入（群主/管理员）**：`{nickname, force:true}` 直接加入（成员当场生效 + 广播
   `member_joined`，响应是房间对象 + `status:"added"`），并仍留一条回执——被拉的人在
   「群审核」里拒绝就等于退出该群。**普通成员带 `force` 一律 403 `FORBIDDEN`**（权限校验
   先于昵称等校验）。
4. 同一人重复邀请同一个群时复用那条 pending 记录；房间被删时该条按 `stale` 处理并从列表
   里消失。邀请记录仍存 `room-invites.json`（`{id,roomId,inviterId,inviteeId,status,createdAt}`）。

smoke 覆盖（[25c] 段）：邀请后对方不在 `GET /members` 里、`GET /invites` 能看到 pending
（含 roomName / inviterName / targetName / createdAt）、同意后才进群、拒绝后不进群且列表
消失、重复拒绝 409、`force` 由 creator 直接加入（`status:"added"`）、普通成员 `force` 403。

### 房间搜索（加入群聊/频道）

`GET /rooms/search?q=<关键词>`（需登录）按**名称子串**搜索全服务器的 channel/group（大小写不敏感）：

```json
[
  { "id": "r_...", "name": "dev-team", "kind": "group", "memberCount": 12, "joinApproval": false }
]
```

- 只返回 `channel` / `group`（不含 DM）；最多 20 条，按名称排序。
- `q` 为空/缺失返回 400 `INVALID_PARAMETER`。
- 搜索结果不含邀请码；搜索后可直接用 `roomId` 调 `POST /rooms/:id/join`（无需邀请码，`joinApproval` 决定直接加入/申请），也可用邀请码或 `POST /rooms/join-request {roomId}`。
- 频道/群名称在创建与 `PATCH /rooms/:id` 改名时**全局唯一**（大小写不敏感）：同名返回 409 `ROOM_NAME_TAKEN`；
  DM 名称不参与唯一性。

### 服务器设置（owner）

`GET /admin/settings` → `{"name","memberCap","registration","inviteCode","retentionDays","avatarId","avatarUrl","ownerId","ownerNickname"}`

`PUT /admin/settings` 支持部分更新（只传要改的字段）：

| 字段 | 校验 | 效果 |
|---|---|---|
| 
ame` | 非空、≤64 字符、无控制字符 | `server/info.name` 立即更新 |
| `memberCap` | 非负整数，0 = 不限 | 服务器总注册用户达到上限后注册返回 403 `MEMBER_LIMIT_REACHED`；同时作为**每个房间的成员上限**，满员拉人返回 403 `ROOM_FULL` |
| `registration` | `open` / `invite` / `closed` | 注册模式立即生效 |
| `inviteCode` | 字符串、≤128 字符 | `invite` 模式必须匹配；切到 invite 且为空时自动生成 |
| `retentionDays` | 非负整数，0 = 永久 | 立即执行一次清理，并影响之后的定时清理 |
| `avatarId` | 已上传附件的 id 且 mime 为 `image/*`；
ull`/`""` 清除 | 立即更新 `settings.avatarId/avatarUrl` 与 `/server/info.avatarId/avatarUrl`；非法 400 `INVALID_AVATAR` |

设置写入数据目录的 `settings.json`，重启后保留；命令行参数优先于它。

### 服务器头像

1. 先通过 `POST /uploads` 上传一张图片（流式或旧 base64 均可）。
2. owner 调 `PUT /admin/settings {"avatarId":"up_..."}`；响应与 `GET /admin/settings` 返回 `avatarId` 与 `avatarUrl:"/api/v1/uploads/<id>"`。
3. `GET /server/info` 同步返回 `avatarId` / `avatarUrl`（未设置时均为 
ull`），客户端列表/服务器设置页可直接展示。
4. 校验：附件不存在或 mime 不是 `image/*` → 400 `INVALID_AVATAR`；非 owner → 403；清除传 `avatarId:null` 或 `""`。
5. 头像只保存附件引用（不复制字节），附件仍按原有 10MB/鉴权规则访问；持久化在 `data/settings.json`。

### 管理员日志（owner）

`GET /admin/logs?lines=200`（owner）：

```json
{
  "capacity": 1000,
  "logs": [
    { "time": "2026-10-26T12:00:00.000Z", "level": "info", "event": "upload_stream_completed", "detail": { "uploadId": "up_...", "userId": "u_...", "size": 12345, "durationMs": 42 } }
  ]
}
```

- 进程内环形缓冲（容量 **1000**），`lines` 默认 200、范围 1~1000，非法 400；非 owner 403。
- 记录内容：服务器启动/关闭、上传开始/完成/失败/超限/并发拒绝、慢请求（≥2s）、HTTP 4xx/5xx、WS 帧错误/未处理异常、
  设置更新（只记字段名）、转让服主、账号注销、保留期清理、clientError 等。
- **自动脱敏**：token / password / authorization / secret / publicKey / privateKey / data / ciphertext / text / content / sdp / candidate / inviteCode
  等键替换为 `[redacted]`，字符串截断 300 字符、嵌套深度 3 层。
- 日志只在内存，**重启即清空**；用于排查“无法连接/上传失败”，不做持久化审计。

### 转让服主（owner only）

`POST /admin/transfer-owner {nickname}`：

- 仅**当前 owner**可调用；目标用户必须存在（404 `USER_NOT_FOUND`），不能转让给自己（400）。
- 成功后更新 `meta.json` 的 `ownerUserId`，`GET /admin/settings` 的 `ownerId` / `ownerNickname` 立即变化；
  URL 不变、token 不变，旧 owner 之后访问 `/admin/settings`、`/admin/stats`、`/admin/transfer-owner` 都会 403 `FORBIDDEN`。
- 会向**所有在线连接**广播 `{"t":"server_owner_changed","ownerId":"u_...","ownerNickname":"Bob"}`。
- 转让只改变服务器管理权，不影响好友/房间角色/消息数据。

### 邀请码注册

`registration=invite` 时：

- 请求体不带邀请码（或两者都为空）→ 403 `INVITE_REQUIRED`。
- 邀请码不匹配 → 403 `INVITE_INVALID`。
- 匹配 → 注册成功。字段名支持 `inviteCode`（推荐），兼容旧字段 `invite`。

### 加密模式：server / e2ee（0.1.2 Telegram 式双模式）

> **一句话**：普通聊天/群/频道/DM 由**服务器保管密钥**（服务器能读明文，换机/多设备天然无缝，不再出现“正在获取密钥/无法解密”）；
> 只有**私密聊天（Secret Chat）**做端到端加密，且明确告知、只在 1:1 会话里出现。

#### 状态机

```
创建时定型（之后不可改）
  POST /rooms {kind:"channel"|"group"}            ──▶ server   （频道/群一律 server）
  全服公告频道（room_announcement，服务器自动建） ──▶ server
  POST /rooms/dm {nickname}                        ──▶ server   （普通私聊）
  POST /secret-chats/:nickname                     ──▶ e2ee     （私密聊天，1:1）
  POST /rooms/dm {nickname, encryption:"e2ee"}     ──▶ e2ee     （等价写法）

PATCH /rooms/:id {encryption: 同值}  ──▶ 200（幂等）
PATCH /rooms/:id {encryption: 不同值} ──▶ 400 E2EE_IMMUTABLE
POST  /rooms {encryption:"e2ee"}（频道/群）──▶ 400 E2EE_ONLY_DM
```

- `encryption` 只有两种取值，**同一房间只能是一种**；`e2ee ⇒ kind:"dm" && 成员恒为 2`。
- 频道/群/全服公告：`POST /rooms {encryption:"e2ee"}` → 400 `E2EE_ONLY_DM`；`PATCH` 改成 e2ee → 400 `E2EE_IMMUTABLE`。
- 私密聊天：不能加人（400 `INVALID_PARAMETER`）、改名、退出（400 `E2EE_IMMUTABLE`）、删除（400）、
  生成邀请链接（400）、被加入（DM 不可 join）；**不能转成普通房间**。
- 私密聊天与普通私聊是**两条线程**（Telegram 模型）：`POST /rooms/dm` 只复用 `server` 私聊，
  `POST /secret-chats/:nickname` 只复用 `e2ee` 私聊；同一个好友对可以同时存在两条。

#### 私密聊天的密钥 + 设备绑定

1. `POST /auth/register` 可选 `publicKey`（base64/base64url，≤16KB）。`GET /users/:nickname/publicKey` 供对方取公钥。
2. `PUT /rooms/:id/keys`（**仅 e2ee**）：`{epoch, wrapped:{<userId>: "<base64 包裹密钥>"}}` 或
   `{epochs:{"1":{<userId>:blob},"2":{…}}}`（`keys` 别名，最多 64 个 epoch）。同 epoch 按 userId **合并**、幂等；
   更高 epoch 推进 `currentEpoch`，旧 epoch 的 blob 永久保留（历史消息补读），提交旧 epoch 不会清空新 epoch。
3. `GET /rooms/:id/keys`（**仅 e2ee**）返回
   `{epoch, keys:{<自己>:blob}, keysByEpoch:{"1":{<自己>:blob},…}, keyEpochs:[1,2], deviceBound, deviceId, encryption}`；
   永远不含其他成员的 blob。
4. **设备席位**：私密聊天只在**创建它的设备**和**对方首次参与的那台设备**上有效——
   创建者创建时即占位；对方首次发布/读取包裹密钥（或发消息）时绑定自己的设备。
   席位记在 `room.e2eeDevices[userId] = deviceId`（`rooms.json`，重启保留）。
   之后**同账号的第三台设备**：`GET /keys` → 200 但 `keys/keysByEpoch` 为空、`deviceBound:false`；
   `PUT /keys`、发消息、编辑消息 → 403 `E2EE_DEVICE_UNAUTHORIZED`。（会话本身在房间列表里可见，客户端据此提示“此设备无法解密”。）
   - **4.1 席位可转移（0.1.11）**——换新手机后要能继续看到/解开历史消息：
     - **显式转移**：`POST /rooms/:id/keys/rebind`（成员 + 仅 e2ee）→ 席位强制绑到当前设备，
       回完整密钥视图 + `moved` / `previousDeviceId`；当前设备已是席位时 `moved:false`（幂等，不推帧）。
       从别的设备抢过来时 `moved:true`、`previousDeviceId` = 旧设备，并给**旧设备**单播
       WS `secret_seat_moved{roomId,userId,fromDeviceId,toDeviceId,at}`（旧设备据此清本地解密缓存并提示）。
     - **自动转移**：`GET /rooms/:id/keys` 发现「当前设备没有席位」且「原席位设备**不在线**」
       （该 `deviceId` 当前没有活跃 WS 连接）时，自动把席位转给当前设备，响应 `autoRebound:true`。
       原设备**在线**时保持 0.1.2 老行为（空视图 + `deviceBound:false`），客户端提示「在旧设备上确认」。
     - **兼容**：只新增 `autoRebound` / `moved` / `previousDeviceId`；`deviceBound` / `deviceId` / `encryption`
       字段与 `PUT /keys`、`GET /keys/missing` 语义不变；旧客户端忽略新字段即可。
     - **隐私**：转移的是**密钥包裹的读取权**，不是明文。服务器仍然只存不透明 blob，不解析、不解密、
       不落明文；已经下发到旧设备的 blob 无法收回——换机后请 `DELETE /devices/:id` 撤销旧设备并清本地数据。
5. `GET /rooms/:id/keys/missing`（creator/admin）：当前（或指定）epoch 还缺包裹密钥的成员
   `{epoch, missing:[userId], missingMembers:[{id,nickname}]}`，据此逐个补发。`?epoch=N` 可查历史 epoch。
6. 消息只存 `enc`（+ 可选 `att` 信封），`text` 恒为空字符串；服务器不读取、不校验、不落明文。

#### 各接口在两种模式下的返回语义

| 接口 | `server` 房间 | `e2ee` 房间（私密聊天） |
|---|---|---|
| `POST /rooms/:id/messages` | 明文 `text` 必填（带附件/语音时可为空）；带 `enc`/`att` → 400 `ENC_NOT_ALLOWED` | `enc` 必填（缺 → 400 `ENC_REQUIRED`）；`text` 非空 → 403 `E2EE_REQUIRED`；带 `forwardedFrom` → 403 `FORWARD_FORBIDDEN`；非绑定设备 → 403 `E2EE_DEVICE_UNAUTHORIZED`；成功时 `text:""` + `enc`/`att` 原样返回 |
| `PATCH /messages/:id` | 只改 `text`；带 `enc`/`att` → 400 `ENC_NOT_ALLOWED` | 只改 `enc`/`att`（都不传 400 `ENC_REQUIRED`）；明文 → 403 `E2EE_REQUIRED`；非绑定设备 → 403 `E2EE_DEVICE_UNAUTHORIZED` |
| `GET /rooms/:id/messages` | 返回明文 `text`，`enc/att` 为 null | 返回 `text:""` + `enc`/`att`（密文，服务器不解） |
| `POST /messages/:id/forward` | 正常转发（`forwardedFrom` = 原发送者昵称） | 目标为 e2ee → 403 `FORWARD_FORBIDDEN`；来源为 e2ee → 403 `FORWARD_FORBIDDEN` |
| `PUT /rooms/:id/keys` | 409 `NOT_E2EE` | 200 `{ok,epoch,epochs}`；非绑定设备 403 `E2EE_DEVICE_UNAUTHORIZED` |
| `GET /rooms/:id/keys` | 409 `NOT_E2EE` | 200（席位设备带 blob；席位在别的设备且那台**在线** → 空视图 + `deviceBound:false`；那台**离线** → 0.1.11 自动转移 + `autoRebound:true` + 完整 blob） |
| `POST /rooms/:id/keys/rebind` | 409 `NOT_E2EE` | 200 完整密钥视图 + `moved`/`previousDeviceId`（幂等 `moved:false`；转移时给旧设备推 WS `secret_seat_moved`） |
| `GET /rooms/:id/keys/missing` | 409 `NOT_E2EE` | creator/admin 200；普通成员 403 `FORBIDDEN` |
| `POST /rooms/:id/members`（加人） | 频道/群正常；DM 400 | 400 `INVALID_PARAMETER`（私聊不支持加人） |
| `PATCH /rooms/:id`（改名等） | 正常（受权限位） | 400（DM 不支持改信息）；`encryption` 不同值 → 400 `E2EE_IMMUTABLE` |
| `POST /rooms/:id/leave`、`DELETE /rooms/:id/members/me` | 正常退出 | 400 `E2EE_IMMUTABLE` |
| `DELETE /rooms/:id` | 频道/群 creator 可删 | 400（DM 不支持删除） |
| `POST /secret-chats/:nickname` | 不涉及（该接口只建 e2ee；已存在则返回同一条，不新建） | 创建/返回已有私密聊天（幂等） |
| `GET /rooms` | `encryption:"server"` | `encryption:"e2ee"` |
| `admin/stats` | 计入 `channels/groups/dms` | 计入 `dms`，并单独计入 `secretChats` |

#### 旧数据迁移（启动时自动执行）

| 旧房间 | 判定 | 说明 |
|---|---|---|
| 私聊（dm，2 人）有 `roomKeys`（任一 epoch 非空） | `e2ee` | 历史包裹密钥原样保留，首次 `GET /keys` 把当前设备绑成席位 |
| 私聊（dm，2 人）历史消息带 `enc` | `e2ee` | 只按数据判定，不改动任何历史消息 |
| 私聊（dm，2 人）两者都没有 | `server` | 普通私聊，明文会话 |
| 频道 / 群 / 全服公告（即使残留 `roomKeys` 或 `enc` 历史） | `server` | **e2ee 只允许 1:1**，群的残留包裹密钥不再对外提供（`/keys` 409） |
| 其它 kind（channel / group / announcement） | `server` | 硬约束：e2ee 只允许 1:1 私聊 |
| 成员数 ≠ 2 的**旧** dm（没有 `encryption` 字段） | `server` | 迁移判定要求结构上是 1:1；**已经建好的私密聊天不会因为成员变动被降级**（模式不可更改） |

判定结果写回 `rooms.json`（`encryption` 字段），之后固定不变。迁移只增字段，不改任何历史消息或旧包裹密钥。
非法值（不是 `server`/`e2ee`）会被重新判定。

### 服务器生命周期（关停 / 跑路 + 迁移信息）与紧急公告（0.1.3）

服主要关服务器（“跑路”）时，服务端提供一套**只读关停 + 迁移引导**的机制：数据不删、历史仍可读，
但一切写入关闭，并在全服公告频道自动留一张“为什么关、还剩几天、新家在哪”的公告卡。

#### 状态机

```
            PUT /admin/lifecycle {state:"pending", shutdownAt}        pending 到期 / immediate:true
running ───────────────────────────────────────────────► pending ───────────────────────────────► closed
   ▲                                                        │                                        │
   └──────────────── POST /admin/lifecycle/cancel ───────────┴────────────────────────────────────────┘
```

| 状态 | 含义 | 写操作 | 注册 | 登录/读历史 |
|---|---|---|---|---|
| `running` | 正常运行 | 正常 | 正常 | 正常 |
| `pending` | 已排期关停（客户端显示倒计时） | 正常 | 正常 | 正常 |
| `closed` | 已关停（只读） | **403 `SERVER_CLOSED`** | **403 `SERVER_CLOSED`** | **正常**（数据不删） |

- **判定时机**：服务器**启动时**判一次 + **每个 HTTP 请求 / 每个 WS 帧**再判一次（不依赖定时任务，进程睡死也不会“过期还开着”）。
  `pending` 且（`immediate:true` 或 `now >= shutdownAt`）→ 自动落成 `closed`（写盘 `state/closedAt/updatedAt`），并补一条公告 + WS 广播 `server_lifecycle`。
- **落盘**：`lifecycle` 与 `urgentNotice` 存在数据目录的 `settings.json`（重启保留）。
- **`closed` 期间仍然放行的写接口**（白名单，其余一律 403 `SERVER_CLOSED`）：
  `POST /auth/login`、`POST /auth/check`（0.1.7，只读查号）、`PUT /admin/lifecycle`、`POST /admin/lifecycle/cancel`、
  `POST /admin/urgent-notice`、`DELETE /admin/urgent-notice`、
  `POST /rooms/:id/read`、`POST /rooms/:id/notice/read`（已读上报属于“读”）。
  WS 只放行 `ping` 与 `read`；`send/edit/delete/pin/forward/call:*` 返回 `{t:"error", code:"SERVER_CLOSED"}`。
- **不做的事**：不删消息、不删账号、不踢人下线、不清群、不提供任何远程“清库”接口（真要删数据只能在服务器本机操作）。
  已发出的关停公告一律保留（`system` 消息**不受 `retentionDays` 清理**）。
- `migrate.url` 只接受 http(s)（防止 `javascript:` 之类被客户端当按钮打开）；`fingerprint` 是证书锁定用，服务器只存不校验。
- `updatedBy`（操作者 userId）只在 `GET/PUT /admin/lifecycle` 等 owner 接口返回；
  `/server/info`、登录/注册响应里的 `lifecycle.updatedBy` 恒为 `null`（未认证接口不暴露 owner id）。

#### 关停公告自动联动（全服公告频道）

设置 / 修改 / 取消关停计划时，服务端会以**服主身份**往全服公告频道（`room_announcement`）自动发一条消息，
`senderName` = 服主昵称、`system:true`、`systemEvent:"server_lifecycle"`、`lifecycleState` 对应状态，
迁移信息带 `migrateUrl`/`migrateName`（客户端渲染「前往新服务器」卡片）。文案模板：

| 场景 | 正文 |
|---|---|
| `pending`（有迁移） | `服务器将于 2026-12-05 关停，还有 5 天。数据会保留，你可以把账号迁到「新家 Aegis」。` + 换行 `前往新服务器：https://new.example.com:8443` |
| `pending`（无迁移） | `服务器将于 2026-12-05 关停，还有 5 天。数据会保留。` |
| `immediate` / 到期自动关停 | `服务器已停止服务，历史消息仍可查看。`（有迁移信息仍附「前往新服务器」行） |
| `cancel` | `关停计划已取消，服务器继续正常运行。` |

- `note`（服主留言，≤500 字符）非空时追加一行 `服主留言：…`。
- 日期按 `shutdownAt` 的 **UTC 日期**（`YYYY-MM-DD`）展示，天数向上取整（不足一天算 1 天）。
- 公告走 `system` 消息，**不占**客户端 `clientMsgId`/@所有人配额/禁言规则，客户端也不能自己伪造（`system` 字段只由服务器写）。

#### 紧急公告

- `POST /admin/urgent-notice {text, ttlHours?}`：`text` 1~500 字符（允许换行，拒绝其它控制字符）；
  `ttlHours` 默认 24，`0`/`null` = 不自动失效，允许小数（便于短时公告），上限 8760（1 年）。
  返回 `{ok, urgentNotice:{id, text, createdAt, createdBy, createdByName, ttlHours, expiresAt}}`，并 WS 广播 `urgent_notice`。
- `GET /admin/urgent-notice` → `{urgentNotice, expired}`；`DELETE` → `{ok, deleted, id}` 并广播 `urgent_notice_removed`（重复撤回 `deleted:false`）。
- `/server/info` 与登录/注册响应都带 `urgentNotice`——**只在有效期内非 null**（过期自动当没有，客户端不用自己算时间）。
- 客户端弹窗规则见 `docs/server-lifecycle-spec.md` 1.4（红色不可关闭弹窗、同 id 不重复弹、关停倒计时按 serverId+shutdownAt 记 dismissed）。

#### WS 事件（0.1.3）

| 事件 | 触发 | 载荷 |
|---|---|---|
| `server_lifecycle` | 关停计划设置/修改/取消、`pending` 到期自动 `closed` | `{t:"server_lifecycle", lifecycle}`（同 `GET /admin/lifecycle`） |
| `urgent_notice` | 服主发布/覆盖紧急公告 | `{t:"urgent_notice", urgentNotice}` |
| `urgent_notice_removed` | 服主撤回紧急公告 | `{t:"urgent_notice_removed", id}` |
| `message` | 关停公告自动发进全服公告频道 | `{t:"message", message}`（`message.system === true`） |

示例见下方 curl 示例。

## 错误格式

```json
{ "error": { "code": "NICKNAME_TAKEN", "message": "昵称已被占用" } }
```

| HTTP | code | 说明 |
|---|---|---|
| 400 | `MIGRATE_CODE_INVALID` / `MIGRATE_CODE_EXPIRED` / `MIGRATE_SAME_DEVICE` / `MIGRATE_BLOB_ABORTED` / `INVALID_PARAMETER` / `INVALID_NICKNAME` / `PASSWORD_TOO_SHORT` / `INVALID_SCOPE` / `INVALID_REPLY` / `BAD_JSON` / `MESSAGE_TOO_LONG` / `INVALID_ATTACHMENT` / `ALREADY_FRIENDS` / `REQUEST_PENDING` / `NOT_FRIENDS` / `BLOCKED` / `BAD_CALL_FRAME` / `INVALID_AVATAR` / `UPLOAD_ABORTED` / `E2EE_ONLY_DM` / `E2EE_IMMUTABLE` / `ENC_NOT_ALLOWED` / `ENC_REQUIRED` / `IMMUTABLE_FIELD` | 参数校验失败 / 好友申请与房间规则不满足 / 通话信令非法 / 头像非法 / 上传中断 / e2ee 只允许 1:1 / 加密模式与私密聊天结构不可变 / server 房间不接受 enc·att / e2ee 房间缺 enc / 迁移码无效·已过期·发起设备自己接管 / 中转包上传中断（可从已收字节续传） |
| 401 | `UNAUTHORIZED` / `AUTH_FAILED` | 未认证 / 令牌无效或设备已撤销 / 登录失败（账号或密码错误，0.1.7 起数字 ID 与昵称同一文案，不区分“号不存在”与“密码错”） |
| 403 | `MIGRATE_NOT_OWNER` / `FORBIDDEN` / `NOT_MEMBER` / `REGISTRATION_CLOSED` / `INVITE_REQUIRED` / `INVITE_INVALID` / `MEMBER_LIMIT_REACHED` / `NOT_FRIENDS` / `BLOCKED` / `ROOM_FULL` / `READ_ONLY` / `MUTED` / `TOO_LATE` / `E2EE_REQUIRED` / `FORWARD_FORBIDDEN` / `E2EE_DEVICE_UNAUTHORIZED` / `SCREEN_PROTECTED` / `SERVER_CLOSED` | 无权限 / 注册受限 / 非好友建私聊 / 被拉黑发消息 / 房间满员 / 权限位不足 / 全服公告只读 / 被禁言（带 `retryAfterSeconds`）/ 超过 2 分钟不能撤回 / 私密聊天收到明文 / 私密聊天禁止转发 / 非绑定设备 / **截屏保护开启时不转发截屏提示** / **别人的迁移码 / 非参与设备碰中转包** / **服务器已关停（只读模式）** |
| 404 | `NOT_FOUND` / `ROOM_NOT_FOUND` / `MESSAGE_NOT_FOUND` / `POLL_NOT_FOUND`（0.1.10 群投票不存在） / `USER_NOT_FOUND` / `USER_DELETED` / `DEVICE_NOT_FOUND` / `UPLOAD_NOT_FOUND` / `POST_NOT_FOUND` / `REQUEST_NOT_FOUND` / `FRIEND_NOT_FOUND` / `MEMBER_NOT_FOUND` / `NOT_BLOCKED` / `INVITE_LINK_INVALID` / `JOIN_REQUEST_NOT_FOUND` | 资源不存在 / 邀请链接失效 / 用户已注销 |
| 409 | `MIGRATE_CODE_USED` / `MIGRATE_NOT_ACCEPTED` / `MIGRATE_ALREADY_COMPLETED` / `MIGRATE_BLOB_OFFSET_MISMATCH` / `POLL_CLOSED`（0.1.10 投票已结束·到期也按已结束） / `NICKNAME_TAKEN` / `MESSAGE_DELETED` / `ALREADY_MEMBER` / `ALREADY_BLOCKED` / `REQUEST_NOT_PENDING` / `ALREADY_ADMIN` / `NOT_ADMIN` / `ROOM_NAME_TAKEN` / `OWNER_MUST_TRANSFER` / `NOT_E2EE` | 冲突 / 状态不允许 / 频道群重名 / 服主注销前需先转让 / **对 server 房间调用密钥接口** / 迁移码被别的设备接管 / 未接管就 complete·传包 / 迁移已完成 / 中转包 offset 与已收字节不符 |
| 411 | `LENGTH_REQUIRED` | 流式上传 / 迁移中转包缺少 `Content-Length` |
| 413 | `PAYLOAD_TOO_LARGE` / `FILE_TOO_LARGE` / `MIGRATE_BLOB_TOO_LARGE` | 普通 JSON 请求体超过 1MB / 单个附件超过 10MB / 迁移中转包超过 200MB（流式声明超限立即 413） |
| 415 | `UNSUPPORTED_MEDIA_TYPE` / `MIGRATE_BLOB_INVALID_TYPE` | 上传的 `Content-Type` 不是 `application/octet-stream` 或 `application/json` / 迁移中转包不是 `application/octet-stream` |
| 416 | （无 JSON body） | `Range` 越界/非法，响应带 `Content-Range: bytes */<size>` |
| 429 | `TOO_MANY_UPLOADS` / `TOO_MANY_MENTIONS` | 并发上传超过每用户 2 / 全局 8（`Retry-After: 1`）/ @所有人超过每人每小时 3 次（带 `retryAfterSeconds`） |
| 500 | `INTERNAL` / `UPLOAD_FAILED` | 服务器内部错误 / 流式上传写盘失败 |

## curl / PowerShell 示例

Bash / macOS / Linux：

```bash
BASE=http://127.0.0.1:8080/api/v1

# 注册（返回 token；deviceId/deviceName 可选）
curl -s -X POST "$BASE/auth/register" \
  -H 'Content-Type: application/json' \
  -d '{"nickname":"alice","password":"secret123","deviceId":"alice-pc","deviceName":"Alice 的电脑"}'

TOKEN='<上一步返回的 token>'
AUTH="Authorization: Bearer $TOKEN"
# 客户端 User-Agent 示例（服务端不校验，推荐使用 Aegis 前缀）：
# UA='Aegis-Client/1.7'; curl -s -A "$UA" -H "$AUTH" "$BASE/rooms"

# 登录（可指定另一台设备）
curl -s -X POST "$BASE/auth/login" -H 'Content-Type: application/json' \
  -d '{"nickname":"alice","password":"secret123","deviceId":"alice-phone","deviceName":"Alice 的手机"}'

# 0.1.7 用数字 ID 登录（同一个接口，identifier 填 uid 或昵称都行）
curl -s -X POST "$BASE/auth/login" -H 'Content-Type: application/json' \
  -d '{"identifier":"12","password":"secret123","deviceId":"alice-phone"}'
# 登录页查号：{"exists":true,"uid":12,"nickname":"Alice"} / {"exists":false}
curl -s -X POST "$BASE/auth/check" -H 'Content-Type: application/json' \
  -d '{"identifier":"12"}'

# 服务器信息 / 我的房间 / 我的设备
curl -s "$BASE/server/info"
curl -s -H "$AUTH" "$BASE/rooms"
curl -s -H "$AUTH" "$BASE/devices"

# 撤销某台设备（该设备 token 立即失效）；撤销其它所有设备
curl -s -X DELETE -H "$AUTH" "$BASE/devices/<deviceId>"
curl -s -X DELETE -H "$AUTH" "$BASE/devices?scope=others"

# 创建频道、群、私聊
curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"name":"general","kind":"channel"}' "$BASE/rooms"
curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"name":"dev-team","kind":"group"}' "$BASE/rooms"
curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"nickname":"bob"}' "$BASE/rooms/dm"

# 发消息（clientMsgId 用于幂等）
curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"text":"hello","clientMsgId":"cmid-1"}' "$BASE/rooms/<roomId>/messages"

# 上传附件：推荐流式二进制（Content-Length + octet-stream，不整包进内存）
curl -s -X POST -H "$AUTH" \
  -H 'Content-Type: application/octet-stream' \
  -H "Content-Length: $(stat -c%s ./pic.png)" \
  --data-binary @./pic.png \
  "$BASE/uploads?filename=pic.png&mime=image%2Fpng"
# 旧版 base64 JSON 仍兼容：
# DATA=$(base64 -w0 ./pic.png)
# curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
#   -d "{\"filename\":\"pic.png\",\"mime\":\"image/png\",\"data\":\"$DATA\"}" "$BASE/uploads"

curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"text":"看图","kind":"image","attachmentId":"<uploadId>","clientMsgId":"cmid-img-1"}' \
  "$BASE/rooms/<roomId>/messages"
# 下载（支持 Range 断点/分片）
curl -s -H "$AUTH" -o downloaded.png "$BASE/uploads/<uploadId>"
curl -s -H "$AUTH" -H 'Range: bytes=0-1023' -o part0.bin "$BASE/uploads/<uploadId>"

# 语音消息（kind=voice + durationMs 毫秒，0~300000；附件沿用 uploads）
curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"text":"","kind":"voice","durationMs":3200,"attachmentId":"<uploadId>","clientMsgId":"cmid-voice-1"}' \
  "$BASE/rooms/<roomId>/messages"

# 房间搜索（加入群聊/频道）
curl -s -H "$AUTH" "$BASE/rooms/search?q=dev"

# 动态 / 帖子：发布（可带附件）、时间线、编辑归档、删除
curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"text":"第一条动态","attachmentId":"<uploadId 可选>"}' "$BASE/posts"
curl -s -H "$AUTH" "$BASE/posts?limit=50"
curl -s -X PATCH -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"text":"编辑后的动态","archived":true}' "$BASE/posts/<postId>"
curl -s -X DELETE -H "$AUTH" "$BASE/posts/<postId>"

# 双模式：普通房间（server）直接发明文；私密聊天（e2ee）只发加密信封
curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"text":"普通房间的明文（TLS 传输，服务器保管密钥）","clientMsgId":"cmid-plain-1"}' \
  "$BASE/rooms/<roomId>/messages"

# 建/取私密聊天（双方必须是好友；重复创建返回已有房间）
curl -s -X POST -H "$AUTH" "$BASE/secret-chats/bob"
# 等价写法：curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
#   -d '{"nickname":"bob","encryption":"e2ee"}' "$BASE/rooms/dm"

# 私密聊天：上传公钥 / 查询公钥 / 存-取包裹密钥 / 发加密信封
curl -s -X POST -H 'Content-Type: application/json' \
  -d '{"nickname":"bob","password":"secret123","publicKey":"<base64 public key>"}' "$BASE/auth/register"
curl -s -H "$AUTH" "$BASE/users/bob/publicKey"
curl -s -X PUT -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"epoch":1,"wrapped":{"<userId>":"<base64 wrapped room key>"}}' "$BASE/rooms/<secretChatId>/keys"
curl -s -H "$AUTH" "$BASE/rooms/<secretChatId>/keys"      # deviceBound=false 表示这台设备不是私密聊天的席位
curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"enc":{"v":1,"alg":"AES-256-GCM","epoch":1,"ct":"<base64 ciphertext>"},"clientMsgId":"cmid-enc-1"}' \
  "$BASE/rooms/<secretChatId>/messages"                   # 注意：不带 text，text 会存成空串
# 普通房间调密钥接口：409 NOT_E2EE；私密聊天发明文：403 E2EE_REQUIRED；私密聊天转发：403 FORWARD_FORBIDDEN

# 服务器生命周期（跑路/关停 + 迁移信息，仅 owner）
curl -s -H "$AUTH" "$BASE/admin/lifecycle"
# 5 天后关停，留言 + 迁移到新家（会自动往全服公告频道发一条 system 消息）
curl -s -X PUT -H "$AUTH" -H 'Content-Type: application/json' -d '{
  "state":"pending",
  "shutdownAt":"2026-12-05T00:00:00Z",
  "note":"维护成本太高，谢谢大家这几年",
  "migrate":{"name":"新家 Aegis","url":"https://new.example.com:8443","fingerprint":"AB:CD:..."}
}' "$BASE/admin/lifecycle"
curl -s -X PUT -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"immediate":true}' "$BASE/admin/lifecycle"        # 立即关停（忽略 shutdownAt）
curl -s -X POST -H "$AUTH" "$BASE/admin/lifecycle/cancel" # 取消关停 → running（关停期间也能调，否则恢复不了）
# 关停后：GET 照常；POST/PUT/PATCH/DELETE 一律 403 SERVER_CLOSED（登录与已读上报除外）

# 紧急公告（全服红条，仅 owner；ttlHours 默认 24，0 = 不自动失效）
curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"text":"今晚 23:00 全服停机维护，请提前保存","ttlHours":24}' "$BASE/admin/urgent-notice"
curl -s -H "$AUTH" "$BASE/admin/urgent-notice"            # {urgentNotice, expired}
curl -s -X DELETE -H "$AUTH" "$BASE/admin/urgent-notice"   # 撤回

# 已读回执 / 在线状态 / 成员列表
curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"lastSeq":10}' "$BASE/rooms/<roomId>/read"
curl -s -H "$AUTH" "$BASE/rooms/<roomId>/reads"
curl -s -H "$AUTH" "$BASE/presence?ids=<userId1>,<userId2>"
curl -s -H "$AUTH" "$BASE/rooms/<roomId>/presence"
curl -s -H "$AUTH" "$BASE/rooms/<roomId>/members"

# 好友 / 备注 / 拉黑 / 改昵称 / 房间拉人 / 退出房间
curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"nickname":"bob","message":"你好"}' "$BASE/friend-requests"
curl -s -H "$AUTH" "$BASE/friend-requests?direction=in"
curl -s -X POST -H "$AUTH" "$BASE/friend-requests/<requestId>/accept"
curl -s -H "$AUTH" "$BASE/friends"
curl -s -X PATCH -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"remark":"老同学"}' "$BASE/friends/bob"
curl -s -X DELETE -H "$AUTH" "$BASE/friends/bob"
curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"nickname":"bob"}' "$BASE/blocks"
curl -s -H "$AUTH" "$BASE/blocks"
curl -s -X DELETE -H "$AUTH" "$BASE/blocks/bob"
curl -s -X PATCH -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"nickname":"alice2"}' "$BASE/users/me"
curl -s -H "$AUTH" "$BASE/users/bob"
# 注销账号（服主必须先把 owner 转让出去；成功后当前 token 立即失效）
curl -s -X DELETE -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"password":"secret123"}' "$BASE/users/me"
curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"nickname":"bob"}' "$BASE/rooms/<roomId>/members"
curl -s -X DELETE -H "$AUTH" "$BASE/rooms/<roomId>/members/me"

# 群/频道管理：改信息、邀请链接、加入、审批、角色、踢人、退群、删群
curl -s -X PATCH -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"description":"研发群","defaultPermissions":{"sendMessages":true,"inviteUsers":true},"joinApproval":true}' \
  "$BASE/rooms/<roomId>"
curl -s -X POST -H "$AUTH" "$BASE/rooms/<roomId>/invite-link"
curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"reset":true}' "$BASE/rooms/<roomId>/invite-link"
curl -s -H "$AUTH" "$BASE/join/<code>"
curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"code":"<code>"}' "$BASE/rooms/join"
# 搜索后按 roomId 加入（joinApproval=false 直接进，true 返回 pending 申请）
curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"roomId":"<roomId>"}' "$BASE/rooms/<roomId>/join"
curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"code":"<code>","message":"申请加入"}' "$BASE/rooms/join-request"
curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"roomId":"<roomId>","message":"申请加入"}' "$BASE/rooms/join-request"
curl -s -H "$AUTH" "$BASE/rooms/<roomId>/join-requests?status=pending"
curl -s -X POST -H "$AUTH" "$BASE/rooms/<roomId>/join-requests/<requestId>/approve"
curl -s -X POST -H "$AUTH" "$BASE/rooms/<roomId>/members/<nickname>/promote"
curl -s -X POST -H "$AUTH" "$BASE/rooms/<roomId>/members/<nickname>/demote"
curl -s -X DELETE -H "$AUTH" "$BASE/rooms/<roomId>/members/<nickname>"
curl -s -X POST -H "$AUTH" "$BASE/rooms/<roomId>/leave"
curl -s -X DELETE -H "$AUTH" "$BASE/rooms/<roomId>"

# 通话信令走 WebSocket（ws://host:port/ws?token=<token>），服务器只中继：
# {"t":"call:offer","toUserId":"u_...","callId":"call-1","sdp":"v=0..."}
# {"t":"call:answer","toUserId":"u_...","callId":"call-1","sdp":"v=0..."}
# {"t":"call:ice","toUserId":"u_...","callId":"call-1","candidate":{"candidate":"...","sdpMid":"0"}}
# {"t":"call:hangup","toUserId":"u_...","callId":"call-1"}
# 目标离线/非好友/被拉黑时，主叫收到 {"t":"call:unavailable",...}

# 服务器设置（owner）
curl -s -H "$AUTH" "$BASE/admin/settings"
curl -s -X PUT -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"name":"我的服务器","memberCap":100,"registration":"invite","retentionDays":7}' \
  "$BASE/admin/settings"
# 服务器头像（先上传一张 image/*，再设置 avatarId；null 清除）
curl -s -X PUT -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"avatarId":"<uploadId>"}' "$BASE/admin/settings"

# 版本能力协商（旧客户端可忽略新字段）
curl -s "$BASE/server/info"

# 管理员日志（owner；默认 200 行，最多 1000；已脱敏）
curl -s -H "$AUTH" "$BASE/admin/logs?lines=200"

# 转让服主（仅当前 owner；旧 owner 之后访问管理接口 403；WS 广播 server_owner_changed）
curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"nickname":"bob"}' "$BASE/admin/transfer-owner"

# 分页补洞 / owner 统计
curl -s -H "$AUTH" "$BASE/rooms/<roomId>/messages?afterSeq=10&limit=50"
curl -s -H "$AUTH" "$BASE/admin/stats"
```

Windows PowerShell（`curl` 在 PowerShell 里是 `Invoke-WebRequest` 别名，建议直接用原生 `curl.exe`，或）：

```powershell
$base = 'http://127.0.0.1:8080/api/v1'
$reg = Invoke-RestMethod -Method Post -Uri "$base/auth/register" `
  -ContentType 'application/json' -Body '{"nickname":"alice","password":"secret123"}'
$headers = @{ Authorization = "Bearer $($reg.token)" }

Invoke-RestMethod -Method Post -Uri "$base/rooms" -Headers $headers `
  -ContentType 'application/json' -Body '{"name":"general","kind":"channel"}'

Invoke-RestMethod -Method Post -Uri "$base/rooms/<roomId>/messages" -Headers $headers `
  -ContentType 'application/json' -Body '{"text":"hello","clientMsgId":"cmid-1"}'

# 设备 / 设置
Invoke-RestMethod -Uri "$base/devices" -Headers $headers
Invoke-RestMethod -Method Put -Uri "$base/admin/settings" -Headers $headers `
  -ContentType 'application/json' -Body '{"retentionDays":7}'
```

## WebSocket 协议

连接地址：`ws://<host>:<port>/ws?token=<token>`（HTTPS 监听对应 `wss://<host>:<httpsPort>/ws?token=<token>`）；token 缺失、无效或设备已撤销时握手返回 `HTTP 401`。
握手完成后所有帧都是 JSON 文本帧（UTF-8）。服务端不做内容审核，只做转发和存储。

### 客户端 → 服务器

```json
{ "t": "ping" }
{ "t": "send",    "roomId": "r_...", "text": "hello", "clientMsgId": "uuid", "replyToId": "m_..." }
{ "t": "send",    "roomId": "r_...", "text": "@所有人 今晚发版", "mentionsAll": true, "clientMsgId": "uuid" }
{ "t": "send",    "roomId": "r_...", "text": "", "kind": "image", "attachmentId": "up_..." }
{ "t": "send",    "roomId": "r_...", "text": "<base64 ciphertext>", "enc": { "v": 1, "alg": "AES-256-GCM", "epoch": 1 } }
{ "t": "edit",    "messageId": "m_...", "text": "新内容", "enc": { "v": 1, "alg": "AES-256-GCM", "epoch": 2 } }
{ "t": "delete",  "messageId": "m_...", "scope": "me" }
{ "t": "delete",  "messageId": "m_...", "scope": "all" }
{ "t": "pin",     "messageId": "m_...", "pinned": true }
{ "t": "forward", "messageId": "m_...", "roomId": "r_..." }
{ "t": "read",    "roomId": "r_...", "lastSeq": 12 }
{ "t": "key_request", "roomId": "r_...", "epoch": 3 }
{ "t": "screen_captured", "roomId": "r_...", "at": "2026-11-28T13:05:00.000Z" }
{ "t": "call:offer",  "toUserId": "u_...", "callId": "call-1", "sdp": "v=0..." }
{ "t": "call:answer", "toUserId": "u_...", "callId": "call-1", "sdp": "v=0..." }
{ "t": "call:ice",    "toUserId": "u_...", "callId": "call-1", "candidate": { "candidate": "...", "sdpMid": "0" } }
{ "t": "call:hangup", "toUserId": "u_...", "callId": "call-1" }
{ "t": "call:busy",   "toUserId": "u_...", "callId": "call-1" }
{ "t": "call:reject", "toUserId": "u_...", "callId": "call-1" }
```

兼容字段：`roomId` 可写成 `room`，`messageId` 可写成 `id`，`clientMsgId` 可写成 `cmid`。
权限与 REST 完全一致：非成员不能收发；编辑/`scope=all` 仅作者；`scope=me` 仅影响自己。
`kind` / `attachmentId` / `enc` 与 REST 语义相同，服务器原样存储并广播。

### 服务器 → 客户端

```json
{ "t": "pong", "ts": "2026-10-25T12:00:00.000Z" }
{ "t": "message",  "message": { ...message 对象... } }
{ "t": "edited",   "message": { ...message 对象... } }
{ "t": "deleted",  "messageId": "m_...", "roomId": "r_...", "scope": "me", "userId": "u_..." }
{ "t": "deleted",  "messageId": "m_...", "roomId": "r_...", "scope": "all", "senderId": "u_..." }
{ "t": "pinned",   "message": { ...message 对象... } }
{ "t": "unpinned", "message": { ...message 对象... } }
{ "t": "read",     "roomId": "r_...", "userId": "u_...", "lastSeq": 12 }
{ "t": "presence", "userId": "u_...", "online": true }
{ "t": "member_joined", "roomId": "r_...", "userId": "u_..." }
{ "t": "member_left",   "roomId": "r_...", "userId": "u_..." }
{ "t": "members",  "roomId": "r_...", "members": [ { "id": "u_...", "uid": 3, "nickname": "Alice", "role": "admin", "cardName": "小爱", "online": true, "deleted": false, "muteUntil": null, "bio": "", "avatarId": null, "avatarUrl": null, "lastSeenAt": "..." } ] }   // 与 GET /rooms/:id/members 逐字段同构（0.1.12）
{ "t": "member_updated", "roomId": "r_...", "userId": "u_...", "role": "admin" }
{ "t": "room_updated",   "roomId": "r_...", "room": { ...room 对象... } }
{ "t": "room_deleted",   "roomId": "r_..." }
{ "t": "call:offer",  "callId": "call-1", "fromUserId": "u_...", "toUserId": "u_...", "sdp": "v=0..." }
{ "t": "call:answer", "callId": "call-1", "fromUserId": "u_...", "toUserId": "u_...", "sdp": "v=0..." }
{ "t": "call:ice",    "callId": "call-1", "fromUserId": "u_...", "toUserId": "u_...", "candidate": { ... } }
{ "t": "call:hangup", "callId": "call-1", "fromUserId": "u_...", "toUserId": "u_..." }
{ "t": "call:busy",   "callId": "call-1", "fromUserId": "u_...", "toUserId": "u_..." }
{ "t": "call:reject", "callId": "call-1", "fromUserId": "u_...", "toUserId": "u_..." }
{ "t": "call:unavailable", "callId": "call-1", "toUserId": "u_...", "code": "CALL_TARGET_OFFLINE", "reason": "offline" }
{ "t": "friend_request", "request": { ...好友申请对象... } }
{ "t": "friend_update",  "request": { ...好友申请对象（含最新 status）... } }
{ "t": "user_updated",   "userId": "u_...", "nickname": "Alice2", "uid": 1, "avatarId": "up_...", "avatarUrl": "/api/v1/uploads/up_...", "bio": "签名", "updatedAt": "..." }   // 0.1.12 资料变更（好友 + 共同房间成员 + 自己）
{ "t": "friend_updated", "userId": "u_...", "nickname": "Bob", "remark": "老同学", "friend": { ...GET /friends 同构项... }, "byUserId": "u_...", "byNickname": "Alice", "updatedAt": "..." }   // 0.1.12 好友备注变更（remark 是收件人自己那份）
{ "t": "friend_removed", "userId": "u_...", "nickname": "Alice", "byUserId": "u_...", "byNickname": "Alice", "removedAt": "..." }   // 0.1.12 好友关系解除（双方都收到，userId 是对方）
{ "t": "block_updated",  "userId": "u_...", "nickname": "Bob", "blocked": true, "blockedByMe": true, "blockedMe": false, "byUserId": "u_...", "byNickname": "Alice", "updatedAt": "..." }   // 0.1.12 拉黑/解除（双方都收到）
{ "t": "server_owner_changed", "ownerId": "u_...", "ownerNickname": "Bob" }
{ "t": "notice_updated", "roomId": "r_...", "notice": { "text": "...", "updatedAt": "...", "updatedBy": "u_...", "updatedByName": "Alice", "readByCount": 0, "memberCount": 12 } }
{ "t": "notice_read", "roomId": "r_...", "userId": "u_...", "readByCount": 1, "memberCount": 12 }
{ "t": "member_muted", "roomId": "r_...", "userId": "u_...", "muteUntil": "2026-11-29T12:00:00.000Z", "byUserId": "u_..." }
{ "t": "room_mute_updated", "roomId": "r_...", "muteAll": true, "muteAllUntil": null, "mutedUserIds": ["u_..."], "memberMutes": { "u_...": "2026-11-29T12:00:00.000Z" }, "userId": "u_...", "byUserId": "u_...", "action": "member_mute", "updatedAt": "2026-11-29T11:00:00.000Z" }   // 禁言实时同步（整间房快照）
{ "t": "room_owner_changed", "roomId": "r_...", "creatorId": "u_...", "creatorName": "Bob", "previousOwnerId": "u_..." }
{ "t": "announcement_settings", "roomId": "room_announcement", "adminPost": true, "posters": ["u_..."] }
{ "t": "join_request", "request": { ...room join request... } }
{ "t": "room_invite", "roomId": "r_...", "roomName": "member-lab", "inviterId": "u_...", "inviterName": "Alice", "invite": { "id": "ri_...", "type": "invite", "roomId": "r_...", "roomName": "member-lab", "inviterName": "Alice", "createdAt": "...", "status": "pending" } }   // 被直接拉进群（收件人 = 被邀请人）
{ "t": "server_lifecycle",       "lifecycle": { "state": "pending", "shutdownAt": "2026-12-05T00:00:00.000Z", "daysLeft": 5, "migrate": { ... } } }
{ "t": "urgent_notice",          "urgentNotice": { "id": "un_...", "text": "今晚 23:00 停机", "createdAt": "...", "ttlHours": 24, "expiresAt": "..." } }
{ "t": "urgent_notice_removed",  "id": "un_..." }
{ "t": "migrate_request",  "code": "K7M2P9QX", "newDeviceId": "d_...", "newDeviceName": "Pixel 9", "serverTime": "..." }   // 0.1.6 只推给发起迁移的旧设备
{ "t": "migrate_done",     "code": "K7M2P9QX", "byDeviceId": "d_...", "byDeviceName": "Pixel 9", "blobBytes": 3584, "serverTime": "..." }
{ "t": "migrate_cancelled","code": "K7M2P9QX", "byDeviceId": "d_...", "serverTime": "..." }
{ "t": "key_request", "roomId": "r_...", "epoch": 3, "fromUserId": "u_...", "fromNickname": "Alice" }   // 0.1.8 私密聊天申请补发密钥（只发给其他成员）
{ "t": "screen_protected", "roomId": "r_...", "enabled": false, "screenProtected": false, "updatedBy": "u_..." }   // 0.1.8 截屏保护开关变化
{ "t": "screen_captured", "roomId": "r_...", "fromUserId": "u_...", "at": "2026-11-28T13:05:00.000Z" }   // 0.1.8 对方截屏提示（保护关闭时才有）
{ "t": "file_removed", "roomId": "r_...", "messageId": "m_...", "attachmentId": "up_...", "removedBy": "u_...", "removedByName": "Alice" }   // 0.1.10 群文件被删（同时已广播 deleted）
{ "t": "highlight_added",   "roomId": "r_...", "messageId": "m_...", "byId": "u_...", "byName": "Alice", "createdAt": "...", "excerpt": "消息正文前 80 字（附件消息是 [图片]/[文件]/[语音]）", "senderId": "u_...", "senderName": "Bob", "senderDisplayName": "小鲍", "kind": null, "seq": 12 }   // 0.1.10 设为精华（只有新设才推）；0.1.13+ 起带摘要/发送者/seq → 客户端零请求插行
{ "t": "file_added", "roomId": "r_...", "id": "up_...", "messageId": "m_...", "name": "report.pdf", "size": 1234, "mime": "application/pdf", "type": "file", "uploaderId": "u_...", "uploaderName": "Bob", "uploaderCardName": null, "createdAt": "...", "url": "/api/v1/uploads/up_...", "seq": 13, "durationMs": null }   // 0.1.13+ 群文件新增（载荷与 GET /rooms/:id/files 的列表项同构；私密聊天不发）
{ "t": "highlight_removed", "roomId": "r_...", "messageId": "m_...", "byId": "u_..." }   // 0.1.10 取消精华
{ "t": "member_card_updated", "roomId": "r_...", "userId": "u_...", "nickname": "Bob", "cardName": "小鲍", "updatedBy": "u_..." }   // 0.1.10 群名片变化（随后紧跟 members 快照）
{ "t": "poll_created", "roomId": "r_...", "pollId": "poll_...", "viewerId": "u_...（收件人）", "poll": { ...投票对象（收件人视角：myVotes/canClose 是他的）... } }   // 0.1.10；0.1.13+ 起按收件人逐个生成
{ "t": "poll_updated", "roomId": "r_...", "pollId": "poll_...", "voterCount": 2, "viewerId": "u_...", "poll": { ... } }   // 0.1.10 有人投票/改票（同样按收件人视角）
{ "t": "poll_closed",  "roomId": "r_...", "pollId": "poll_...", "closedById": "u_...", "closedAt": "...", "viewerId": "u_...", "poll": { ... } }   // 0.1.10 提前结束
{ "t": "secret_seat_moved", "roomId": "r_...", "userId": "u_...", "fromDeviceId": "d_old", "toDeviceId": "d_new", "at": "2026-11-29T01:20:00.000Z" }   // 0.1.11 私密聊天席位被转走（只推给原席位设备）
{ "t": "server_settings", "settings": { "name": "...", "lowBandwidth": true, "memberCap": 0, ... } }   // 0.1.10 服主改设置（所有在线连接）
{ "t": "error",    "code": "FORBIDDEN", "message": "只能编辑自己发送的消息" }
{ "t": "error",    "code": "SERVER_CLOSED", "message": "服务器已关停：仅可登录查看历史内容" }   // 0.1.3 关停后所有写帧
```

- 事件会广播给房间内所有在线的成员连接（包括操作者自己的其他连接）；**全服公告频道**例外：没有 `memberIds`，所有事件广播给全部在线连接。
- `read` / `members` / `member_joined` / `member_left` / `member_updated` / `room_updated` / `room_deleted`
  只发给该房间的在线成员；`presence` 上线/下线事件与 `server_owner_changed` 发给**所有在线连接**（全局）。
- `friend_request` 单播给在线的被申请者；`friend_update` 单播给申请方与被申请方双方（离线用户靠 REST 拉取）。
- `user_updated`（0.1.12）单播给「该用户的好友 ∪ 共同房间成员 ∪ 自己」的每条在线连接：`PATCH /users/me`
  改昵称/头像/签名后立刻推一帧完整资料，客户端据此同步成员列表、好友列表、消息气泡与资料页。
  无关用户（既非好友、也无共同房间）收不到；全服公告频道（隐式成员）不算共同房间。
- `friend_updated` / `friend_removed` / `block_updated`（0.1.12）都是**单播给双方**（含各自的多台设备）：
  备注变更、删好友、拉黑/解除拉黑立刻同步；`friend_updated.remark` 是**收件人自己**那份备注（按人隔离），
  `block_updated` 另带 `blockedByMe` / `blockedMe` 两个接收者视角的布尔。三者都不落库、不重放。
- `join_request` 单播给房间在线 creator/admin（申请 pending 时推送；离线管理员靠 `GET /rooms/:id/join-requests` 拉取）。
- `migrate_request` / `migrate_done` / `migrate_cancelled`（0.1.6）只**单播给同一账号的某一台设备**（按 `deviceId` 精确匹配），
  不发广播；该设备离线时事件直接丢掉（不落库、不重放），旧设备下次连上用 `GET /devices/migrate/:code` 补状态即可。
- `notice_updated` / `notice_read` / `member_muted` / `room_owner_changed` 发给该房间的在线成员（公告频道全局广播）；
  `announcement_settings` 发给所有在线连接（设置变更）。
- `room_mute_updated` 发给该房间**所有在线成员**（含操作者自己的每条连接）。它是「禁言实时同步」的唯一
  通道：`muteAll` 变化和单人禁言/解除都会推一帧**整间房快照**，客户端收到即可刷新输入栏禁用态与
  成员列表禁言状态，**不必**等自己发一条消息收到 403 `MUTED` 之后再去拉 `GET /rooms`。
  帧里 `memberMutes` 是 `{userId: untilIso}`（只含仍生效的人），`mutedUserIds` 是它的键；
  `userId` 是这次变更针对的成员（全员禁言时为 `null`），`action` 区分 `mute_all` / `member_mute`。
- `secret_seat_moved`（0.1.11）只**单播给原席位设备**（按 `deviceId` 精确匹配，同账号其它设备收不到）：
  同一账号的某台设备用 `POST /rooms/:id/keys/rebind` 把私密聊天席位抢过去时推送，载荷
  `{roomId,userId,fromDeviceId,toDeviceId,at}`。**不落库、不重放**——旧设备离线时推不出去，
  它下次 `GET /rooms/:id/keys` 会看到 `deviceBound:false`，客户端据此提示“密钥已移到新设备”。
  主动 `/keys/rebind` 与 `GET /keys` 自动转移都会推这一帧（自动转移时旧设备本来就不在线，通常推 0 条）。
- `key_request` / `screen_captured`（0.1.8）**只发给该房间的其他成员**：申请人/截屏者本人（含同账号其它设备）收不到，
  非成员收不到；两个事件都**不落库、不回执、不重放**，对方离线就丢掉（客户端下次进房间靠 REST 补状态）。
  `key_request` 仅 e2ee 房间可用（普通房间 409 `NOT_E2EE`，非成员 403 `NOT_MEMBER`，`epoch` 非 0..1000000 整数 400 `INVALID_PARAMETER`）；
  `screen_captured` 仅 `screenProtected === false` 时接受，保护开启时回 `{t:"error",code:"SCREEN_PROTECTED"}`。
- `screen_protected`（0.1.8）与 `room_updated` 一起发给该房间所有在线连接（含改开关的人），客户端据此更新
  `RoomDto.screenProtected` 并立即加/清 `FLAG_SECURE`。
- **0.1.9 合并帧（只在连接带 `?coalesce=1` 时出现）**：同样的语义，多条合并成一帧数组——
  `{ "t": "messages", "items": [message, ...] }`、`{ "t": "presence", "items": [{ "userId": "u_...", "online": true }, ...] }`、
  `{ "t": "read", "items": [{ "roomId": "r_...", "userId": "u_...", "deviceId": "d_...", "lastSeq": 12, "deviceSeq": 12, "updatedAt": "..." }, ...] }`。
  窗口内只有 1 条时仍发单条帧（`{t:"message"}` 等）。客户端必须同时支持两种形态：`t === "messages"` 就遍历 `items` 当多条单条帧处理。
  没带 `?coalesce=1` 的连接**永远**收单条帧，所以老客户端不需要任何改动。
- **0.1.10 低带宽模式强制合并**：服主打开 `lowBandwidth` 后，即使连接没带 `?coalesce=1` 也按上面的合并帧推送
  （窗口 message 200ms / presence **2000ms** / read **1000ms**），**已建立的连接也立即生效**；关掉立刻恢复“只有 `?coalesce=1` 才合并”。
  运维显式 `--no-coalesce` 时低带宽模式也不会强制合并。非合并类事件（`poll_created`、`member_card_updated` 等）永远单帧立即发。
- `mentionsAll` 与 REST 一致：WS `send` 帧也受权限与每小时 3 次限频约束，超限回 `{t:"error",code:"TOO_MANY_MENTIONS"}`。
- `GET /presence` 与 `GET /rooms/:id/presence` 可用于连接建立后补一次全量在线状态。
- 拉黑/加入审批目前只有 REST，没有 WS 推送事件。
- 服务端会回应 WebSocket 协议层 `ping`（0x9）帧为 `pong`（0xA）；JSON 的 `{t:"ping"}` 也会收到 `{t:"pong"}`。
- 服务端发送的帧不掩码；客户端发送的数据帧必须掩码（RFC 6455）。
- WebSocket 错误码补充：`BAD_FRAME`（帧不是合法 JSON 或结构错误）、`UNKNOWN_FRAME_TYPE`（未知的 `t` 类型）、`BAD_CALL_FRAME`（通话信令缺字段/过大）。都会以 `{t:"error", code, message}` 返回，不会断开连接。
- 发送/置顶/邀请/踢人按权限位校验（REST 与 WS 一致）；无权限返回 403 `FORBIDDEN`。
- 转发来源由服务端写入（原消息发送者），客户端自填的 `forwardedFrom` 会被忽略，防止伪造“转发自 X”。
- 设备被撤销时，该设备已建立的 WebSocket 连接会被服务端以 close code `4001`（`device revoked`）断开。
- 账号注销时，该用户的 WebSocket 连接会被服务端以 close code `4002`（`account deleted`）断开，并广播 presence 下线。

### 通话信令中继（服务器不懂媒体）

WebSocket 帧类型：`call:offer` / `call:answer` / `call:ice` / `call:hangup` / `call:busy` / `call:reject`。
服务器只做**授权 + 单播转发**，不解析、不存储 `sdp` / `candidate`，也不接触音视频媒体：

- 必填 `toUserId`、`callId`（≤128 字符）；`offer`/`answer` 可带 `sdp`（≤64KB），`ice` 可带 `candidate`（JSON ≤8KB）。
- 转发条件：目标用户存在、**在线**（有 WS 连接）、双方是好友**或**至少同在一个房间、且不存在拉黑关系。
- 满足条件时，帧会带 `fromUserId` 转发给目标用户的所有 WS 连接（即 `call:offer` 仍以 `call:offer` 到达被叫）。
- 不满足时只回给主叫一条：
  `{"t":"call:unavailable","callId","toUserId","code","reason"}`，
  `code` 取值：`CALL_TARGET_NOT_FOUND`（用户不存在/给自己打）、
  `CALL_TARGET_OFFLINE`（离线，reason=offline）、
  `CALL_BLOCKED`（拉黑关系）、`CALL_NOT_ALLOWED`（非好友且无共同房间，reason=not_allowed）。
- `call:busy` / `call:reject` / `call:hangup` 是无状态控制帧，服务端只转发，不维护通话状态机；
  客户端负责超时、重试、拒绝/忙音展示。通话信令不落盘，重启/断线即丢失。

## 保留期清理

- `retentionDays` 默认 30，`0` 表示永久保留。
- 超过保留期的消息会在**启动时**、**每 60 秒**，以及 `PUT /admin/settings` 修改 `retentionDays` 后**立即**被物理删除（写入数据文件）。
- 只删消息、不回收 `seq`；客户端游标仍然有效，`afterSeq` 补洞会自然跳过被删区间。
- 附件（`data/uploads/`）不参与保留期清理，需要手动清理（见“已知限制”）。

## 统计接口

`GET /api/v1/admin/stats`（仅 owner / 服务器创建者）：

```json
{
  "cpuPercent": 0.5,
  "memoryPercent": 42.3,
  "uptimeSeconds": 120,
  "users": 2,
  "deletedUsers": 0,
  "rooms": 4,
  "channels": 2,
  "groups": 1,
  "dms": 1,
  "messages": 13,
  "storageBytes": 20480,
  "retentionDays": 30,
  "onlineUsers": 1,
  "onlineList": [{ "id": "u_...", "nickname": "Alice" }],
  "bandwidth": {
    "bytesOut": 184320,
    "bytesIn": 2048,
    "wsFrames": 96,
    "since": "2026-11-28T13:34:22.348Z",
    "bytesOutToday": 184320,
    "bytesInToday": 2048,
    "requests": 42,
    "notModified": 7,
    "gzipSavedBytes": 51234,
    "coalescedFrames": 12,
    "uptimeSeconds": 3600
  }
}
```

`messages` 为当前持久化的消息总数（包含已软删除的），`storageBytes` 为数据目录占用（含附件）。
`users` 只统计活跃（未注销）账号，`deletedUsers` 为已注销账号数（软删除记录仍在 `users.json`）。
`rooms` 包含全服公告频道；`channels` / `groups` / `dms` 仍只统计对应 kind（全服公告不计入这三项）。
`0.1.1` 起成员项额外返回 `muteUntil`，房间项额外返回 `pinned/muteAll/muteAllUntil`。
`0.1.2` 起额外返回 `secretChats`（私密聊天数，已包含在 `dms` 里），房间项额外返回 `encryption`。
`onlineUsers` / `onlineList` 是实时在线状态（内存态，重启后从 0 开始）。
`bandwidth`（0.1.9）是**内存计数，重启清零**：`bytesOut` = 写出去的响应体字节（gzip **压缩后**）+ WS 帧字节，
`bytesIn` = 收到的请求体字节（含流式上传/迁移中转包），`wsFrames` = 发出的 WS 文本帧数，
`since` = 本次进程启动时间，`gzipSavedBytes` = 压缩省下的字节，`notModified` = 304 命中次数，
`coalescedFrames` = 合并推送省下的帧数，`requests` = 走到 JSON 响应写出层的请求数。
`bytesOutToday` / `bytesInToday` 与 `bytesOut` / `bytesIn` **同口径**（自 `since` 起累计）。

### 轻量统计 `?light=1`（0.1.13+）

`GET /api/v1/admin/stats?light=1`（同样 owner only，非 owner 403 `FORBIDDEN`）只回三个数字，给**高频轮询**用：

```json
{ "light": true, "users": 2, "onlineUsers": 1, "messages": 13, "rooms": 4, "uptimeSeconds": 120 }
```

- 与完整版同源、同口径：`users` = 活跃账号数、`onlineUsers` = 当前在线连接对应的用户数、`messages` = 持久化消息总数；
- **不做** CPU 采样、内存占用计算、`data/uploads` 目录遍历（`storageBytes`）和在线名单拼装——每 15 秒拉一次也不心疼；
- `light:true` 让客户端能区分「这是轻量版，其它字段没有」；`?light=0` / 不传 → 完整版（老行为逐字段不变）。
- 客户端用法：设置页的「服务器状态」15 秒轮询走 `?light=1`，只更新在线/成员/消息数三个数字；
  Admin 页的 1 秒轮询、手动刷新仍走完整版（CPU/存储/带宽那些字段只有完整版有）。

## 测试

```powershell
node server/test/smoke.mjs
node server/test/https-smoke.mjs   # 需要 tools/tls/server.crt + server.key
```

`https-smoke.mjs` 用随机 HTTP/HTTPS 端口启动真实服务器，校验：
HTTP 仍可用、`https://` + `--cacert` 等价的 Node CA 校验通过、未受信客户端被拒、
以及 TLS 上的 WebSocket Upgrade 握手（101 + Sec-WebSocket-Accept）正常。

smoke 测试会：

1. 用随机端口 + 临时数据目录启动真实服务器进程；
2. 覆盖注册、重名、错密码、登录、server/info、建频道/群/私聊、发消息、`clientMsgId` 幂等、回复、编辑、删除 `scope=me`/`scope=all`、转发、置顶/取消置顶/置顶列表、`afterSeq` 分页、admin/stats、非法权限、WS 握手 + ping/pong + 广播 + 发送；
3. 覆盖**设备管理**：注册/登录带 `deviceId`/`deviceName`、设备列表 `current`/`lastSeen`、撤销单个设备后 token 401、撤销其它设备、重复撤销 404、非法 scope 400；
4. 覆盖**附件**：上传（含中文文件名）、登录用户下载逐字节比对、未认证 401、不存在 404、非法 base64 400、超过 10MB → 413、消息 `kind`/`attachmentId` 原样存取、附件消息空 text、非法 kind/attachmentId；
5. 覆盖**动态 / 帖子**：发帖（带附件 / 纯文字 / 纯图片空文字）、列表时间倒序与 limit、未认证 401、附件不存在 400、非作者修改/删除 403、作者编辑与归档、删除后列表减少、删除不存在 404、`posts.json` 持久化与“只存 attachmentId 不存附件本体”；
6. 覆盖**服务器设置**：owner 读写、非 owner 403、非法值 400、`server/info` 跟随、memberCap 限制注册、邀请码模式（无/错/对邀请码）、自定义邀请码；
7. 覆盖**私密聊天 E2EE 存储**（全部跑在 `POST /secret-chats/:nickname` 建出来的 e2ee 会话上）：`publicKey` 注册与查询（大小写不敏感 / 404 / 401 / null）、私聊包裹密钥 PUT 合并与 epoch 推进、GET 只返回自己那份且 `keysByEpoch` 覆盖全部历史 epoch（不泄露他人 blob）、多 epoch 一次 PUT 与幂等重放、`GET /rooms/:id/keys/missing` 缺密钥成员清单（creator/admin 200、普通成员/非成员 403、非法 epoch 400、补发后清空）、非成员 403、非法 epoch/wrapped 400、消息 `enc`/`att` 原样存取（`text` 恒为空）、编辑 `enc`、数据文件里没有明文、WS 广播透传 `enc`；
8. 覆盖**已读回执 / 在线状态**：上报已读与只增不减、`GET /reads` 覆盖全部成员、WS `read` 广播与 WS 上报、非成员 403、非法参数 400；两个 WS 上下线广播、`GET /presence`、`GET /rooms/:id/presence`、`admin/stats.onlineUsers/onlineList`、关闭连接后在线列表清空；
9. 覆盖**好友 / 备注 / 拉黑 / 改昵称**：申请（自己/不存在/重复/已是好友）、in/out 列表、非接收者 403、接受/拒绝、非好友不能建私聊、好友后可建私聊、备注设置/清除/超长/非好友 403/私有性、拉黑后好友申请 400 `BLOCKED`、发消息 403 `BLOCKED`、解除拉黑恢复、删除好友后私聊房间保留、改昵称后旧昵称不能登录/重名 409/历史 `senderName` 快照；
10. 覆盖**房间成员管理**：非成员不能加人、非好友 400、未知用户 404、重复 409、DM 不能加人、`GET /members` 含 online、房主 kick、非房主 kick 403、成员退出/重复退出、房主退出后房间保留、`memberCap` 满员 403 `ROOM_FULL`、WS `member_joined`/`member_left`/`members` 广播；
11. 覆盖**群/频道角色与权限矩阵**：默认权限（群可发言 / 频道仅管理员）、PATCH 名称描述权限、room_updated 广播、成员发言/置顶/邀请/改信息被权限位拒绝（403）、promote/demote + `member_updated` 广播、管理员越权提升 403、踢人/被踢访问 403、非房主删群 403、退群/重复退群、频道只读与管理员发言；
12. 覆盖**邀请链接与加入审批**：生成/预览/无效码 404/重置后旧码失效、直接加入、重复加入 409、审批群 pending/重复申请 409、审批前不可访问、普通成员看申请 403、approve 后成为成员并可发言、重复审批 409、reject 后仍非成员、非法 status 过滤 400、删群 + `room_deleted` 广播 + 房间从列表消失、DM 不支持 PATCH/邀请链接；
13. 覆盖**通话信令**：好友之间 offer/answer/ice/hangup/busy/reject 单播转发与 sdp/candidate 原样透传、同房间非好友可呼叫、目标离线 `call:unavailable`(offline)、非好友无共同房间 `CALL_NOT_ALLOWED`、目标不存在 `CALL_TARGET_NOT_FOUND`、缺 callId `BAD_CALL_FRAME`；
14. 覆盖**真机反馈**：频道/群重名创建与改名 409 `ROOM_NAME_TAKEN`（大小写不敏感、DM 不计）、房间搜索（字段/大小写/无结果/空关键词 400/未认证 401/只返回 channel/group）、语音消息 `kind=voice` + `durationMs`（原样存取/持久化/越界 400/缺字段 400/转发保留）、好友申请 WS `friend_request` 与接受/拒绝 `friend_update` 双方推送、转让服主（非 owner 403/不存在 404/自己 400/旧 owner 失去管理权/新 owner 可管理/WS `server_owner_changed`/还原）；
15. 覆盖**注销账号**：未认证 401、owner 未转让 409 `OWNER_MUST_TRANSFER`（转给他人后可注销）、密码错误 403、缺 password 400、软删除后旧 token 401/不能重复注销、presence 下线广播与 WS 断开、好友/拉黑/待处理申请清理、群成员 deleted=true 且昵称“已注销用户”、消息历史仍可读且 senderName 快照保留、昵称可重新注册（新 id）、针对已注销用户的好友申请/私聊/邀请/查询/转让服主 404 `USER_DELETED`、群主注销后群保留 + creatorId 墓碑 + creatorDeleted/creatorName、群主注销后普通成员仍可发言、`admin/stats` 的 `users/deletedUsers` 统计；
16. 覆盖**1.7.x 流式上传/限流/头像/能力协商/日志**：`/server/info` 的 `version/apiVersion/minClientVersion/features` 与旧字段兼容；`application/octet-stream` 流式上传、size/filename、下载内容一致；`Range: bytes=0-9`/`bytes=10-` 206 与 `Content-Range`、越界 416；声明超 10MB 的流式上传立即 413 `FILE_TOO_LARGE`；两个慢上传占满每用户并发后第三个 429 `TOO_MANY_UPLOADS` + `Retry-After`，且上传期间其它 HTTP 仍可用、槽位释放后可继续上传；`PUT /admin/settings {avatarId}` 成功/非图片 400 `INVALID_AVATAR`/不存在 400/非 owner 403，`/server/info` 同步 avatarId/avatarUrl；旧 base64 上传字段不变；错误 Content-Type 415；`GET /admin/logs` 容量 1000、含上传事件、脱敏 token/密码、非 owner 403、非法 lines 400；重启后头像与版本 1.9.0 保留；
17. 覆盖**按 roomId 加入/申请**：搜索定位→POST /rooms/:id/join 直接加入（status joined、成员包含自己、WS member_joined/members 广播）、重复 409、房间不存在 404、DM 400、满员 403、审批群 pending + 管理员 join_request 推送 + 重复申请 409 + 审批通过后成为成员/已成员再 join 409、join-request {roomId} 提交/推送/拒绝、code/roomId 同时或都不传 400、房间不存在 404、邀请码加入回归；
18. 覆盖**1.9.0 用户资料**：`GET /users/:nickname` 默认 `bio=""`/`avatarId=null`/`avatarUrl=null`/`online=false`/`lastSeenAt` 为 ISO；上传 image/* 后 `PATCH /users/me {bio,avatarId}` 只改资料（不带 nickname 也合法）且不改昵称，`/users/:nickname`、`GET /friends`、`GET /rooms/:id/members`、`GET /rooms` 内嵌 `members` 都能读到新值，`avatarUrl` 可下载且字节一致；201 字符 bio / 非字符串 bio → 400 `INVALID_PARAMETER`（200 字符允许）；不存在附件 / 非 image/* 附件 / 非字符串 avatarId → 400 `INVALID_AVATAR`；bio 合法 + avatarId 非法时整体 400 不写半份数据；空 body 仍 400 `INVALID_NICKNAME`、未认证 401；`PATCH /users/:nickname` 他人路径 404 `NOT_FOUND`、用 `/users/me` 抢他人昵称 409 且对方与自己资料都不变；`avatarId=null` 清除后 `avatarUrl` 同步为 null；重启后 bio/avatarId/avatarUrl 与头像字节保留、`users.json` 落盘三字段；旧 `users.json`（删掉三个字段、`createdAt` 改成 2024）启动不报错，迁移补 `bio=""`/`avatarId=null`/`lastSeenAt`（回填为会话活跃时间）并写回文件，迁移后仍可正常读写资料；
19. 覆盖**0.1.1 群管理**：全服公告频道固定置顶/隐式可读/不写 members、普通成员发公告 403 `READ_ONLY`、服主可发、`PUT /admin/announcement/settings`（非 owner 403/类型 400/`adminPost` 开关 + `posters` 指定发布人）、公告消息 WS 广播到所有在线用户、不可删房/退出/踢人/加成员/单独转让、只有服主可改名；群公告板初始值/权限/`updatedBy`/`updatedByName`/已读人数与重置/`notice_updated` 广播/2000 字符上限/DM 400；全员禁言（管理员豁免/成员 403 `MUTED` + `retryAfterSeconds`/到期自动解除/关闭）、单人禁言（时长校验、`0` 解除、非 creator 不能禁言管理员、不能禁言房主/自己、成员列表 `muteUntil`、`member_muted` 广播）、公告频道与 DM 不支持禁言；@所有人（成员 403、管理员 3 次后 429 `TOO_MANY_MENTIONS`、服主独立配额、`pinMessages` 权限可发、`mentionsAll` 非布尔 400、`clientMsgId` 幂等不重复计数）；房间级群主转让（非 creator 403、非成员 404、自己 400、DM/公告频道拒绝、转让后 role 互换与 `room_owner_changed` 广播、原群主失去 creator 专属操作、新群主可设管理员、转让回滚）；重启后公告开关/公告历史/公告板已读/禁言状态与到期解除全部保留；超过 2 分钟撤回 403 `TOO_LATE`、有 `deleteMessages` 权限可删旧消息、2 分钟内撤回成功；
20. 覆盖**0.1.2 双模式**：`server/info` 版本 `0.1.3`/`apiVersion 1.9`/`features` 声明 `server_side_keys`·`secret_chat`·`e2ee_device_binding`·`encryption_immutable`；`GET /rooms` 每个房间都带 `encryption`（公告/频道/群/普通私聊 = `server`，私密聊天 = `e2ee`）、对方列表同样可见、`admin/stats.secretChats` 计数；创建规则（频道/群传 `e2ee` → 400 `E2EE_ONLY_DM`、非法 encryption 400 `INVALID_PARAMETER`、显式 `server` 可建）；密钥接口对 server 房间一律 409 `NOT_E2EE`（频道/群/公告/普通私聊四类逐一验证，PUT/GET/missing 都覆盖）；收发互斥（server 频道/群/私聊发 `enc`·`att` → 400 `ENC_NOT_ALLOWED` 且明文照旧 200、`enc`/`att` 为 null；私密聊天发明文 403 `E2EE_REQUIRED`、不带 `enc` 400 `ENC_REQUIRED`、被拒绝的明文没有落盘、消息文件里 `text` 全为空串；编辑同样受模式约束：server 消息塞 `enc` 400 `ENC_NOT_ALLOWED`、私密聊天改明文 403 `E2EE_REQUIRED`、不带信封 400 `ENC_REQUIRED`）；转发双向拒绝（普通 → 私密、私密 → 频道、私密聊天里自塞 `forwardedFrom` 都是 403 `FORWARD_FORBIDDEN`）；私密聊天不可加人/改名/退出/删房/邀请链接/转普通（400，`encryption` 改动 400 `E2EE_IMMUTABLE`、同值幂等 200、频道改 e2ee 也 400）；设备绑定（同账号第三台设备 `GET /keys` → 200 + `deviceBound:false` + 空 `keys`/`keysByEpoch`/`keyEpochs`、`PUT /keys`、发消息、编辑消息 403 `E2EE_DEVICE_UNAUTHORIZED`，创建设备与对方绑定设备仍能拿到自己的 blob，对方第二台设备同样是空视图）；创建前置条件（陌生人 403 `NOT_FRIENDS`、自己 400、不存在 404 `USER_NOT_FOUND`、未认证 401、`POST /rooms/dm {encryption:"e2ee"}` 与 `POST /secret-chats`（body 传昵称）都指向同一条私密聊天）；
21. 覆盖**0.1.2 旧数据迁移**：造一份 0.1.1 形状的数据（没有 `encryption` 字段、dmAB 带 `roomKeys`、group 残留 `roomKeys`、dmCD 与频道历史消息带 `enc`），重启后私聊（有 keys / 有 enc 历史）→ `e2ee`、频道/群/全服公告 → `server`（即使有残留 keys/enc 也不升级，e2ee 只允许 1:1）、`rooms.json` 写回 `encryption` 且旧包裹密钥一字不动、迁移后 e2ee 私聊 `GET /keys` 仍能读到旧 blob（首次读取即绑定设备）、server 房间 `GET /keys` 409、e2ee 私聊拒绝明文（403）、频道拒绝 `enc`（400）、群仍可发明文（200）；
22. 覆盖**0.1.3 生命周期与紧急公告**：`GET /admin/lifecycle` 未认证 401 / 非 owner 403 / owner 200（初始 `running`、`migrate:null`、`announcementRoomId`），`server/info` 与登录/注册响应带 `lifecycle`·`urgentNotice`；参数校验（非法 `state`、`pending` 缺 `shutdownAt`、非法时间、501 字符 `note`、非 http(s) `migrate.url` → 400，且失败不改状态）；紧急公告权限与校验（非 owner 403、>500 字符/空白/负 `ttlHours` 400、500 字符边界 200、默认 `ttlHours=24`）、WS 广播 `urgent_notice`/`urgent_notice_removed`、撤回幂等 `deleted:false`、小数 `ttlHours` 到期后 `server/info` 与 `GET /admin/urgent-notice` 自动失效（`expired:true`）；排期关停（`daysLeft`、`updatedBy`、`migrate` 回填）→ **自动往全服公告频道发 `system:true` 消息**（服主署名、spec 文案模板、迁移地址行、服主留言、`migrateUrl` 字段、普通成员可读、WS `server_lifecycle` + `message` 广播）、pending 期间写操作正常；到期后**请求触达即自动 `closed`**（`effectiveState`/`closedAt`/`daysLeft` 归零、补一条 immediate 公告）；`closed` 后注册 403 `SERVER_CLOSED`、发消息/建群/改资料/上传/改设置/发动态/撤销设备/加好友全部 403 `SERVER_CLOSED`、WS `send` 返回 `SERVER_CLOSED` 而 `ping` 仍 pong，但读房间列表/历史消息/全服公告/`admin/stats`/已读上报与**登录**全部正常（登录响应 `lifecycle.state="closed"`、拿到的 token 可读历史）；`POST /admin/lifecycle/cancel`（非 owner 403）→ 回 `running`、清 `shutdownAt`/`migrate`、补“关停已取消”公告、重复取消不再发、写操作与注册恢复、owner 改设置恢复；`immediate:true` 立即 `closed` 且忽略 `shutdownAt`、重启后仍只读且可登录/可读公告、服主可取消；**启动时判定**（把 `settings.json` 里的 `shutdownAt` 改成过去 → 重启即 `closed` 并补公告）；`system` 公告**不受 `retentionDays` 清理**（30 天前的 system 公告保留、普通公告被清掉）；
23. 覆盖**0.1.4 顺序数字 ID（uid）**：全新服务器注册按顺序发号（第一个 `uid=1`、第二个 2、第三个 3，登录响应与 `GET /users/me` 同值，内部主键仍是 `u_xxx`）；**并发注册 5 个不重号且连续**（4..8）；公开字段覆盖（`GET /users/:nickname`、`GET /friends` 每项、`GET /rooms/:id/members` 每项、`GET /rooms` 内嵌 `members` 都带 `uid`）；`GET /users/by-uid/:uid` 命中/字段集与 `/users/:nickname` 完全一致/不存在 404 `USER_NOT_FOUND`/`0` 与 `abc` 400 `INVALID_PARAMETER`/未认证 401；按 ID 加好友（`POST /friend-requests/by-uid/:uid` 与 body `{uid}` 都命中正确对象，旧 `{nickname}` 路径仍 200，自己 400，不存在 404）；`PATCH /users/me` 改昵称后 `uid` 不变且 by-uid 命中新昵称，body 带 `uid` → 400 `IMMUTABLE_FIELD`（连带 bio 也不写）；**注销后号码不回收**（`by-uid` 查墓碑 404 `USER_DELETED`、`users.json` 墓碑保留 `uid`、下一个新用户拿 9 而不是 2、按墓碑 uid 加好友 404 `USER_DELETED`）；**重启两次不重排**（`by-uid` 映射与 `meta.json` 的 `nextUid` 都不变、只增不减、`users.json` 里 uid 全唯一正整数）；**老数据迁移**（造一份没有 uid 的 `users.json`：最早注册的已注销账号拿 1、按 `createdAt` 升序补 2/3、`createdAt` 相同按 `id` 字典序、`nextUid=5`、新注册从 5 开始、墓碑号码 by-uid 404 `USER_DELETED`，重启两次映射与计数器完全不变）；
24. 覆盖**0.1.5 多设备同时在线 + 已读折叠 + 草稿同步**：同账号两台设备（手机/平板）各自 `deviceId` 登录**不互踢**（新设备登录后旧 token 仍 200、WS 两条同时在线、`presence` 为在线）；同一条房间消息**两台设备都收到推送**；`GET /devices` 两台各一条且 `current`/`online`/`name`/`lastSeen` 正确（两台同时在线时 `online` 都是 `true`）；**已读折叠取最大**（手机报 3、平板报 1 → 用户级仍是 3、平板设备位置 1、对端 `GET /reads` 看到的 `lastSeq=3`、`devices` 明细两台都在）；同账号另一台设备收到 `read` 事件（带来源 `deviceId`，用户级 `lastSeq` 与设备级 `deviceSeq` 分开）；同一设备重复报小值不回退；**草稿跨设备同步**（手机写 → 平板 `GET /rooms/:id/draft` 与 `GET /rooms.draft` 都读到、平板改 → 手机读到新值即后者覆盖、WS `draft` 事件同步给另一台、对方读到 `null` 即草稿按用户隔离）、长度校验（4001 字/非字符串 400、4000 字边界 200）、空串与纯空白清除且幂等、落盘到 `rooms.json` 的 `drafts`；设备明细上限（21 台设备上报后明细只留 20 条、淘汰不影响用户级折叠值）；**撤销一台设备另一台不受影响**（`DELETE /devices/:id` → 该设备 WS 被 4001 断开、token 立即 401、剩下那台 token 与 WS 照常收推送、账号仍在线、再撤销同一台 404 `DEVICE_NOT_FOUND`、撤销后已读折叠值与草稿都保留）；**越权**（撤销别人的设备 404、已读带别人的 `deviceId` 400 `INVALID_DEVICE`、非成员读/写已读与草稿 403 `NOT_MEMBER`、未登录 401）；收尾两台都断开后 `presence` 才转离线（按连接数计，不按设备数硬编码）。
25. 覆盖**0.1.6 设备迁移（换手机）**：旧设备 `start` 返回 8 位码（`/^[A-Z0-9]{8}$/`）/`expiresIn=300`/`serverTime`/绑定发起设备/中转包上限 200MB，同一台旧设备再 `start` 让上一个码立即作废（旧码 400 `MIGRATE_CODE_INVALID`）；**错误码与越权**（`ZZZZZZZZ` 与 4 位码 400 `MIGRATE_CODE_INVALID`、第三方账号用别人的 code 403 `MIGRATE_NOT_OWNER`、发起设备自己 accept 400 `MIGRATE_SAME_DEVICE`、未接管就 complete 409 `MIGRATE_NOT_ACCEPTED`、未接管就上传中转包 409）；**新设备 accept** → 旧设备 WS 收到 `migrate_request{code,newDeviceId,newDeviceName}`、同一台重复 accept 幂等 `reused:true`、同账号第三台设备抢接管 409 `MIGRATE_CODE_USED`；**中转包**：`HEAD` 0→1024→3072 字节、`?offset=1024` 分块、不传 `offset` 即断点续传（累计 3584）、offset 对不上 409 `MIGRATE_BLOB_OFFSET_MISMATCH`、声明超 200MB 413 `MIGRATE_BLOB_TOO_LARGE`、非 octet-stream 415、旧设备下载 403 `MIGRATE_NOT_OWNER`、新设备下载逐段比对（A/B/C 三段 3584 字节）、`Range: bytes=0-9` → 206 10 字节；**complete** → 旧设备 WS 收到 `migrate_done`（带 `blobBytes`）、码立即失效（再 accept 400）、**完成即清理**（`data/migrations/` 下没有 `.blob`）、重复 complete 400；**旧设备不在线**：`accept` 仍 200 但 `oldDevice.online=false`/`notified=false`，旧设备事后 `GET /devices/migrate/:code` 能看到 `accepted`（角色 `initiator`、带新设备名）、第三方查状态 403；`DELETE` 取消 → `cancelled` 且取消后码失效；**撤销旧设备** → 旧 token 401 且迁移码立即作废；**过期**：另起一个 `--migrate-ttl 1` 服务器，等 1.2 秒后 accept 400 `MIGRATE_CODE_EXPIRED`、complete 同样过期、状态 `expired`，重启后 `migrations.json` 里的记录仍在（仍 `expired`）且能重新生成迁移码；全流程未认证一律 401（start/accept/complete/GET blob/PUT blob）；
26. 覆盖**0.1.7 数字 ID 登录**：`/server/info` 的 `version=0.1.9` 与 `features.login_by_uid`（无重复项、旧标记一个没少）；注册响应带 `user.uid`（第一个注册是 1、第二个 2）；**用 uid 登录**（`{identifier:"1"}` 200 / 命中同一 `user.id` / 响应 `uid` 一致 / `deviceId`·`deviceName` 照常登记 / 新 token 能访问 `/users/me`）、**用昵称登录**（`loginbob` 小写、`  LoginBob  ` 带空格 trim 后仍命中）、**老请求体兼容**（`{nickname:"LOGINBOB"}` 200 且换设备拿到另一个 token）；**失败统一**（不存在的号码 / 号码+错误密码 / 不存在的昵称 / 老请求体不存在的昵称 全部 401 `AUTH_FAILED`，四种响应体**逐字节相同**、文案「账号或密码错误」；空 body 与缺 `password` 400 `INVALID_PARAMETER`）；**纯数字优先按 uid**（注册昵称 `"1"` 的用户 uid=3，`identifier:"1"`+uid1 的密码 200 命中 uid=1、用昵称 `"1"` 的密码则 401；同一账号走老请求体 `{nickname:"1"}` 仍 200 命中昵称 `"1"` 的人）；**uid 不存在回落昵称**（密码正确 200）；**超 18 位长数字按昵称**（401）；`POST /auth/check` 命中 `{exists:true,uid,nickname}`（字段集恰好三个、无任何密码信息）/ 用昵称查同样命中 / 纯数字按 uid 优先 / 未命中 200 `{"exists":false}`（不是 404）/ 空白·缺字段·非字符串 400；已注销账号：查号 `exists:false`（号码与昵称都查不到）、uid 登录 401 且响应与不存在一致；**关停后**（`immediate:true` → `closed`）：`/auth/check` 仍 200 且能报告存在、uid 登录仍 200（`lifecycle.state="closed"` 只读看历史）、注册 403 `SERVER_CLOSED`，取消关停恢复 `running`；
27. 覆盖**0.1.8 私密聊天补充**：`/server/info` 的 `version=0.1.9` 与 `features.key_request_relay`·`screen_protected`·`screen_capture_notice`（无重复项）；房间对象带 `screenProtected`（普通群 `false`、私密聊天默认 `true`，对方 `GET /rooms` 同值）；`PATCH /rooms/:id/screen-protection` 校验（普通房间 409 `NOT_E2EE`、非成员 403 `NOT_MEMBER`、缺字段/非布尔 400 `INVALID_PARAMETER`，客户端两种字段名 `{screenProtected}` 与 `{enabled}` 都接受）；WS `key_request` 只转发给**其他成员**（`{roomId,epoch,fromUserId,fromNickname}` 字段精确、申请人自己与非成员收不到、不落库、非 e2ee 409 `NOT_E2EE`、非成员 403 `NOT_MEMBER`、非法 epoch 400、房间不存在 404）；`screen_captured` 保护开启时 403 `SCREEN_PROTECTED` 且对方收不到、保护关闭后双向转发 `{roomId,fromUserId,at}`（截屏者自己/非成员收不到、不落库）；关闭/重新开启保护时双方 WS 都收到 `screen_protected{enabled,screenProtected,updatedBy}` + `room_updated`，`GET /rooms` 与 `rooms.json` 同步；重启后显式 `false` 仍保留（默认值不覆盖显式关闭），版本仍是 `0.1.9`；
28. 停止服务器、把一条消息的时间改成 3 天前、以 `--retention-days 1` 重启，验证旧消息被清理而新消息保留；
29. 再以 `--retention-days 0` 重启验证设置/动态/好友/备注/拉黑/已读/昵称/房间角色与邀请码/头像持久化与 CLI 优先级，然后 `PUT retentionDays=1` 验证**设置修改后立即清理**；
30. 覆盖**0.1.9 低带宽 + 版本兼容**（独立 `data-bw` 临时目录 + 独立实例，共 112 条断言）：
   `/server/info` 的 `version=0.1.9`/`serverVersion`/`apiVersion=1.9`/`recommendedClientVersion`/`minClientVersion=0.1.0`/`minClientApiVersion=1.3`
   与 8 个新能力标记（无重复项）；**gzip**（205 条消息的页 `Accept-Encoding: gzip` → `Content-Encoding: gzip`、
   `Content-Length` = 压缩后字节数、体积不到明文一半、`gunzip` 后与明文**逐字节一致**、带 `Vary`；`<1KB` 的 `/users/me` **不压**；
   附件下载要 gzip 也**不压**且字节不变；`HEAD /server/info` 200、**无 body、不压**、仍带 `ETag`+`Vary`）；
   **ETag/304**（`/server/info`·`/users/me`·`/rooms`·`/rooms/:id/messages` 都带 `W/"..."`；命中 → 304 **空体**且仍带 `ETag`+`Vary`；
   ETag 不匹配 → 200 全文；`/users/me`、`/rooms` 连发两次 ETag 相同（`lastSeenAt` 抖动不参与哈希）；发一条新消息后 ETag 变化 → 不再 304，用新 ETag 再问 → 304）；
   **分页**（默认 `limit=50`、`?limit=200` 给 200、`?limit=999` 也只给 200、`?afterSeq=200` 只剩 5 条且是 201..205）；
   **会话列表**（默认内嵌 `members` 且带 `memberCount`；`?compact=1` 无 `members`、`memberCount` 正确、保留 name/kind/role/createdAt；
   `?withMembers=0` 等价 compact、`?withMembers=1` 显式要成员；精简响应体更小）；
   **推送合并**（`?coalesce=1` 连接：连发 3 条 → 一帧 `{t:"messages", items:[3]}`、items 顺序与字段正确、窗口内不再有单条 `message` 帧；
   只发 1 条 → 单条 `{t:"message"}`（兼容路径）；**没带 flag 的连接连发 3 条 → 3 个单条帧、永远收不到 `messages` 帧**；
   两人 1s 内上线 → 一帧 `{t:"presence", items:[2]}` 且 `online:true`；下线 → 合并帧 `online:false`；
   两人 500ms 内已读 → 一帧 `{t:"read", items:[2]}` 带 `userId`/`lastSeq`）；
   **带宽统计**（`bandwidth` 四个字段齐全、`since` 是 ISO；制造流量后 `bytesOut`/`bytesIn`/`wsFrames`/`requests` 都递增、
   `gzipSavedBytes>0`、`notModified>=1`、`coalescedFrames>=3`）；
   **版本兼容**（注册带 `clientVersion`/`clientApiVersion` → 响应回显 + 无 warnings；`clientVersion:0.0.9` → `CLIENT_TOO_OLD` 且带 `minClientVersion`；
   `sessions.json` 记到 `clientVersion`/`clientApiVersion`；`clientApiVersion:2.0` → `SERVER_TOO_OLD_FOR_CLIENT`；
   `clientApiVersion:1.0` → `CLIENT_API_TOO_OLD`；该 token **读接口 200、写接口 426 `CLIENT_UPGRADE_REQUIRED`**，
   响应体/响应头都带 `minClientVersion`；不带版本字段的老客户端 `warnings:[]` 且写操作照样 200）；
31. 覆盖**0.1.10 QQ 式群功能 + 服务器级低带宽模式**（独立 `data-group-extras` / `data-low-bandwidth` 两个临时目录 + 两个实例，
   共 260 条断言）：
   **群文件**（4 个附件消息聚合、倒序、字段集、`type` 过滤 image/file/voice、非法 type 400、`limit=2` 两页 + `nextCursor` +
   翻到底 `nextCursor:null`、游标到底空列表、非法游标 400、`stats` 的 count/bytes/byType/bytesByType/uploaders、非成员 403、
   未认证 401、无 `deleteMessages` 的成员（含上传者本人）403、非附件消息 400、跨房间 404、群主删成功后列表/统计同步减少、
   **原消息从聊天列表消失**（真删消息）、重复删除幂等、WS `file_removed`）；
   **精华消息**（普通成员设/删 403、群主设成功 + `highlight_added`、重复设置幂等且不刷新时间、成员可读、非成员 403、
   canManage 按角色、缺/错 messageId 400/404、跨房间 404、已删除消息 400、取消 + `highlight_removed`、重复取消幂等、
   全服公告频道 403 `READ_ONLY`、**上限 200 丢最旧**、落盘 `room.highlights`）；
   **群名片**（本人设置/回显/`member_card_updated`、成员列表与 `GET /rooms` 内嵌成员都带 `cardName`、消息
   `senderCardName`/`senderDisplayName` 优先名片、超 32 字 400、非字符串 400、空串清除回 `null` 且消息回落昵称、
   **改名后名片保留**、落盘 `room.cards`、非成员 403、公告频道 403、32 个 emoji 允许、被移出群后名片清掉）；
   **群投票**（普通成员可发起、选项 id 唯一、问题/选项/有效期各项 400、`durationHours:0` 不限期、投票/同票 `changed:false`/
   改票 `changed:true` + `previousOptionIds`、单选给多个 400、选项不存在 400、空选项 400、非成员投票 403、列表 myVotes/canClose、
   多选 `totalVotes:2`、**匿名投票不出现 voterIds/voterNames/任何 userId 且票数可见**、本人仍看得到 myVotes、普通成员结束 403、
   群主结束 + `poll_closed`、重复结束幂等不改 `closedAt`、已结束投票 409 `POLL_CLOSED`、不存在 404 `POLL_NOT_FOUND`、
   **到期读时判定 `closedReason:"expired"` 且再投 409**、`status=open|closed` 过滤与 `open+closed=total`、非法 status 400、
   **上限 50 丢最旧**、落盘 `room.polls` 含 votes、私聊/公告频道 400/403）；
   **低带宽模式**（默认 `false` → 行为与 0.1.9 一致：`GET /rooms` 内嵌 members、消息默认页 50、WS 不带 `?coalesce=1` 收单条帧、
   512B~1KB 响应不压；非服主 403、非布尔 400；服主开启 → `/server/info.lowBandwidth:true` + `server_settings` 广播 +
   `GET /rooms` 默认精简（`?withMembers=1` 仍可要全量）+ 消息默认页 30（显式 `?limit` 照旧）+ WS **强制合并帧** +
   512B 以上响应 `Content-Encoding: gzip` 且 `gunzip` 后一致；**重启保留**；关闭后全部恢复，`settings.json` 落 `lowBandwidth:false`）；
32. 覆盖**禁言实时同步（WS `room_mute_updated`）**（在 [35] 段内，共 30 条断言）：
   管理员开全员禁言 → 房间**其他成员**的 WS 立即收到 `room_mute_updated{muteAll:true}`（`action:"mute_all"`、
   `byUserId` 是操作者、`userId:null`、永久时 `muteAllUntil:null`、`mutedUserIds` 是空数组、`memberMutes` 是对象、
   `updatedAt` 是 ISO 时间），同时 REST 视图 `muteAll` 同步为 `true`；单人禁言 → 广播帧 `action:"member_mute"`、
   `userId` 是被禁言的人、`memberMutes[userId]` 与接口返回的 `muteUntil` 逐字一致、全员禁言字段仍为 `true`；
   解除单人禁言（`durationMinutes:0`）同样广播且 `mutedUserIds` 里不再有他；**被禁言的人自己也收到**（含"自己刚被禁言"
   与"自己被解除"两种帧，客户端据此自己恢复输入栏）；关闭全员禁言广播 `muteAll:false` + `muteAllUntil:null` + 空 `mutedUserIds`；
   **非成员收不到**该帧（600ms 内无帧）；收尾恢复为未禁言，不影响同一实例后续用例。
33. 覆盖**0.1.12 实时广播补齐**（独立 `data-realtime` 临时目录 + 独立实例，共 59 条断言）：
   **P0 `members` 快照载荷**——`GET /rooms/:id/members` 与 WS `members` 快照**字段集合逐个一致**
   （`id/uid/nickname/role/cardName/online/deleted/muteUntil/bio/avatarId/avatarUrl/lastSeenAt`，
   而且每个字段的**值**也逐个比对，`lastSeenAt` 因为每次认证请求都会刷新而单独排除）；升管理员后快照里
   `role:"admin"`（不再被抹成 `member`）、`cardName` 保留、`online` 仍是 `true`、`creator` 正确、`muteUntil:null`；
   **`user_updated`**——改昵称 + 头像 + 签名后好友的在线连接收到
   `{userId,nickname,uid,avatarId,avatarUrl,bio,updatedAt}` 且逐字段正确，同账号自己的连接也收到；
   **`friend_updated`**——设备注后双方都收到，改备注的一方 `remark:"老同学"`、对方 `remark:null`（按人隔离、不泄露）；
   **`friend_removed`**——删好友后被删方与删人方都收到（`userId` 是对方、`byUserId` 是删人的一方）；
   **`block_updated`**——拉黑后双方都收到且 `blocked`/`blockedByMe`/`blockedMe` 方向正确，解除拉黑广播 `blocked:false`；
   **无关用户（既非好友、也无共同房间）600ms 内这四种帧一条都收不到**。
34. 全部通过打印 `PASS: N 项断言全部通过` 并 exit 0，失败打印 `FAIL` 并 exit 1（临时目录会保留用于排查）。

## 已知限制

- **只有私密聊天是 E2EE**（0.1.2 起）：普通聊天/群/频道/私聊由服务器保管密钥，服务器**能读明文**（`text` 明文落盘，靠 TLS 保护）；
  私密聊天（e2ee）才是“服务器不读”——服务器只存公钥、per-recipient 包裹密钥和 `enc`/`att` 信封，不校验、不解析、不做密钥分发编排，
  生成/包裹/分发/epoch 轮换全部由客户端负责。
- 私密聊天的**设备绑定是“首次参与即占位”**（没有 Telegram 那种显式 accept 握手）：对方的第一台来要密钥的设备会占住席位，
  之后换设备只能由客户端提示“此设备无法解密”，服务端不支持把私密聊天迁移到另一台设备（也没有“重新协商/换设备”接口）。
- 私密聊天**不支持转发、加人、改名、退出**：这是 Telegram 模型的产品约束，不是遗留缺口；也不支持在私密聊天里用服务器侧附件
  （`kind`/`attachmentId` 仍可写，但客户端应先加密附件再上传，服务端不校验附件字节是否是密文）。
- `forward` 复制文本/`kind`/`attachmentId`，但**不复制 `enc`**：密文与房间/epoch 绑定，转发应由客户端重新加密后再发送。
- 附件访问控制被简化为“任意登录用户可读”（没有上传者/房间成员校验）；没有缩略图、分片上传（客户端分片）、断点续传、病毒扫描；
  附件不参与保留期清理，服务器不会自动删除 `data/uploads/`。
- 并发上传限制（每用户 2 / 全局 8）是**单进程内存计数**，多实例部署不共享；429 的 `Retry-After` 固定 1 秒。
- 流式上传要求 `Content-Length`（不支持 chunked）；旧 base64 JSON 路径仍会整包读进内存（仅为 1.3/1.4 客户端兼容保留）。
- 下载 Range 只支持单段（不支持 multipart/byteranges）；**附件下载没有 ETag/If-Range**（0.1.9 的 ETag 只给
  `GET /rooms`、`GET /rooms/:id/messages`、`GET /server/info`、`GET /users/me` 四个 JSON 接口，附件仍然每次整段传）。
- **gzip 只压 JSON**（0.1.9）：附件、迁移中转包、WS 帧都不压（WS 没有 permessage-deflate）；也不认 `br`/`zstd`，
  客户端只接受 brotli 时服务端发明文（浏览器会自动带 `gzip`，所以网页端也能吃到压缩）。压缩阈值固定 1KB，不可配置。
- **ETag 是弱校验且不覆盖全部字段**（0.1.9）：`W/"..."` 由内容 sha1 生成，但**`lastSeenAt` 不参与哈希**——
  这个字段每次请求都会被 `touchSession` 刷新，算进去 ETag 就永远命不中。所以命中 304 只代表「列表结构/消息内容没变」，
  `lastSeenAt` / 草稿这类秒级字段客户端要拿最新值仍需定期 200 拉一次（在线状态另有 WS `presence`）。
- **`GET /rooms` 默认仍然内嵌 `members`**（0.1.9）：精简模式要显式 `?compact=1`。原因是当前客户端的 E2EE 密钥包裹
  与 `isCreator` 判定都从 `room.members` 推导（见「低带宽优化」一节的依赖表），默认去掉会让私密聊天静默失效。
  大群列表的省流量靠客户端主动选择，服务端不做默认破坏性变更。
- **推送合并要客户端自己开**（0.1.9）：只有 WS 连接带 `?coalesce=1` 才发合并帧；默认 `?coalesce` 缺省即单条帧。
  这是刻意的（老 APK 不认识 `{t:"messages"}` 会直接丢消息）。合并窗口固定 200ms/1s/500ms，不可按连接配置；
  队列只存内存，连接断开时未发出的合并帧直接丢弃（不重放，客户端靠 `afterSeq` 补）。
- **带宽统计是内存计数器**（0.1.9）：不按天滚动、不做历史持久化，重启即清零（`since` 是本次启动时间）；
  流式下载按声明的字节数计（不是逐块累加），跨进程/多实例不汇总。
- **协议过旧只挡写不挡读**（0.1.9）：`clientApiVersion < 1.3` 的会话仍能读历史（426 只出现在写接口与 WS 写帧上），
  这是为了不让老客户端变成「连未读都同步不了」；想彻底断掉旧协议需要另外加硬闸。
- **群文件是聚合视图，没有独立索引/去重**（0.1.10）：每次请求遍历该房间的消息文件（内存 + 逐条 `uploads.json` 查表），
  万条消息的群会慢一点；同一个附件被转发两次会出现两条（`messageId` 不同），服务端不做去重。
  `DELETE /rooms/:id/files/:messageId` 是**真删消息**（写 `deletedAt`），**附件字节不 GC**——`data/uploads/` 里的文件仍在，
  知道 URL 的任意登录用户仍能下载（附件访问控制一直是“任意登录用户可读”，见上）。
- **精华 200 条 / 投票 50 个是硬上限**（0.1.10）：超出直接丢最旧的，没有分页/归档；精华记录在被精华的消息删除后仍保留
  （`missing:true`），不会自动清理。
- **匿名投票只是 API 不暴露投票人**（0.1.10）：`room.polls[].votes` 里仍然存着 `userId → optionIds`（否则没法改票、没法防重复），
  能读 `rooms.json` 的人（服主/运维）仍然看得到谁投了什么；“匿名”是对**其他成员的接口视图**而言。
- **群投票没有提醒/截止通知**（0.1.10）：到期靠客户端下次读 `GET /polls` 时判定，不发 WS 提醒，也不给“还有 1 小时截止”的推送。
- **低带宽模式是服务器级全局开关**（0.1.10）：没有按用户/按房间粒度，也不能只对某台设备生效；它只影响
  列表精简、默认页大小、WS 合并与 gzip 阈值，**不压缩附件、不给 WS 加 permessage-deflate、不降图片质量**
  （客户端侧的“省流量模式”是另一套，见客户端文档）。
- 服务器头像只是附件引用：附件被（未来的清理机制）删除后头像会 404；服务端不校验图片像素尺寸/格式，只校验 mime `image/*`。
- `GET /admin/logs` 是**进程内内存环形缓冲**（1000 条，重启清空），不是持久化审计日志；只保留最近事件、按行数截取。
- 动态是**全服务器可见**的简单时间线：只有 `limit`（没有游标分页）、没有点赞/评论/可见范围；
  删除是物理删除。动态 `text` 可以直接放 base64 密文，但没有 `enc` 元数据字段（如需 E2EE 动态元数据需另行扩展）。
- `uid` 是**只增不减**的顺序号：注销后号码空着不再发给任何人（墓碑占号），所以 `uid` 会出现空洞；
  没有“回收号码/整理号码”的接口，也没有把某个号码指定给某人的能力（管理员也不能改 `uid`）。
- 设备按 `deviceId` 聚合：同一 `deviceId` 多次登录会产生多个会话，`DELETE /devices/:id` 会一起撤销；
  已撤销的会话记录保留（`revokedAt`，审计用），不物理删除。
- 没有 refresh token / 令牌过期机制；退出登录通过撤销当前设备实现。
- 邀请码是单一全局明文邀请码（存 `data/settings.json`，owner 可见），没有多邀请码/使用次数/过期时间。
- **明文兼容**：不带 `enc` 的消息仍按明文存储/传输；不要用公网明文部署存敏感内容。
  HTTP 8080 仅为过渡兼容保留，生产流量应使用 HTTPS 8443（自签证书 + 客户端锁定）。
- **证书是自签的**：没有公共 CA/域名，客户端通过内置证书 pinning 校验；证书轮换必须同步发新版 App，
  且自签名不会自动续期（当前证书 2031-10-25 到期）。服务端不做 OCSP/CRL 吊销检查。
- 只支持单进程、单机 JSON 文件存储；没有数据库、没有水平扩展。
- 没有通用请求速率限制、没有登录失败锁定（只有上传并发限制 429 与 @所有人 每人每小时 3 次）。
- **数字 ID 登录的边界**（0.1.7）：纯数字输入**永远先按 uid 判定**，所以如果某个人的昵称是纯数字、且同号 uid 也有人，他必须走**老请求体** `{nickname:"..."}` 才能登进自己账号（登录框里填同一个数字会进 uid 那个人）；`POST /auth/check` 同样按 uid 优先。超过 18 位的数字串一律当昵称（避免超出 JS 安全整数后误命中）。
- **截屏保护只是客户端约束**（0.1.8）：`screenProtected` 由服务端存储与广播，真正的拦截是客户端在私密聊天窗口加 `FLAG_SECURE`；
  服务端只转发 `screen_captured` 提示，**不检测、不阻止**截屏，也挡不住用另一台手机拍屏幕或对桌面端（X11/Wayland）录屏。
  Android 14 以下没有截屏回调，客户端只能做 `FLAG_SECURE`，不会产生 `screen_captured`；关闭保护后提示也只发给在线对方，离线则丢弃（不落库、不重放）。
- `@所有人` 限频是**单进程内存计数**，重启清零、多实例不共享；按 userId 累计（多设备共用同一配额）。
- **关停是“只读”而不是“下线”**（0.1.3）：`closed` 后进程仍在跑、数据仍占盘、账号仍可登录读历史，只拦截写操作；
  服务器不提供远程“清库/删数据”接口，真要删数据只能停机后在数据目录手动操作（或整机下线）。
- 关停状态**没有定时任务**：`pending` 到期由“启动时 + 每个请求/WS 帧”判定，所以**完全无人访问时状态不会自己翻**，
  直到下一个请求触达才落成 `closed`（客户端下次请求即看到 `closed`，不会看到过期还开着的窗口）。
- 关停公告只能发进**全服公告频道**（每台服务器固定一条频道），没有按房间/按用户的定向公告；
  紧急公告**全服同时只有一条**（再发会覆盖上一条并换新 id），没有历史公告列表/定时发布/定向推送。
- 紧急公告的 `ttlHours` 上限 1 年、最小可为小数；失效只影响“客户端是否还弹”，服务端不会主动清理 `settings.json` 里的旧记录。
- 关停期间 `DELETE /devices`（撤销设备）也被视为写操作被拦（403 `SERVER_CLOSED`），只有登录、已读上报和服主生命周期/紧急公告接口可用。
- 全服公告的 `announcementAdminPost` / `posters` 只授予**公告频道发布权**，不是服务器管理员角色；
  `posters` 里是 userId，最多 50 人，服主自动包含。
- 好友申请、拉黑、备注：好友申请新增/接受/拒绝有 WS 推送（`friend_request`/`friend_update`，仅在线用户）；
  离线通知靠登录后 `GET /friend-requests` 拉取；申请列表没有分页/已读标记。
- 在线状态（presence）只在单进程内存里统计（userId↔连接数），重启清零、多实例不共享；
  `admin/stats.onlineList` 只含昵称，不含设备/房间维度。
- `memberCap` 同一个字段同时表示“服务器总注册用户上限”和“每个房间成员上限”（按需求复用）。
- 群/频道：只有单层 creator/admin/member，没有自定义角色/权限组；admin 恒有全部权限位，
  不能单独限制某个管理员；promote/demote 与删群固定为 creator，没有“转让房主”接口。
- 频道/群名称全局唯一（大小写不敏感）：旧数据里若已存在重名房间不会自动改名，只影响之后的创建/改名。
- 转让服主只改 `meta.json`，没有审计日志/二次确认；转让后旧 owner 立刻失去管理权限，新 owner 立即生效。
- 房间搜索只做名称子串匹配（大小写不敏感），没有分页/排序权重/成员数过滤；不含邀请码，加入仍走邀请码/审批。
- 语音消息服务器只存 `durationMs` 与附件引用，不做转码/波形/时长校验（客户端传 0~300000 毫秒）。
- 每个房间只有一个邀请码，`reset` 会直接让旧码失效；邀请码不过期、无使用次数限制。
- 加入申请只有 pending/approved/rejected 状态，没有 WS 推送、没有分页；被拒绝后可再次申请。
- 拉黑不会自动解除好友、也不会隐藏历史消息；被拉黑方仍可读取已有房间历史，只是不能发新消息。
- 通话是**无状态信令中继**：服务器不维护通话会话、不做超时/振铃/忙线判定、不存储或审计信令，
  也不提供 STUN/TURN/媒体转发；需要双方都在线且是好友或同房间，否则 `call:unavailable`。
- 已读回执对外只有“每用户每房间一个用户级 `lastSeq`”（0.1.5 起服务端内部保留每设备明细 `deviceReads`），
  仍然没有“某条消息被哪些人读过/已读人数”这种逐条已读列表；`deviceReads` 只用于折叠与同账号同步，不是对外审计接口。
- 草稿同步是“**最后写入的赢**”：服务器只按收到的先后打 `updatedAt`，不合并两端的编辑内容，
  也没有草稿历史/冲突提示；离线编辑后联网会直接覆盖另一台设备的草稿。
- 多设备同时在线**没有上限**（不做设备数限制/新设备登录确认）：同一账号可以被无限台设备同时登录，
  想清理只能在 `GET /devices` 里逐台撤销。
- **设备迁移不搬密钥、也不长期存包**（0.1.6）：服务端只做「8 位一次性码的接管信令」和「≤200MB 的可选中转包」；
  中转包是客户端已加密的不透明字节（二维码里的 6 位口令由旧设备生成、服务器不保存），`complete` 即删、24 小时没人取也删，
  服务器既解不开也读不出内容。旧设备彻底不可用（丢了/坏了）时迁移走不通，只能用之前导出的 `.aegisbak` 离线恢复；
  迁移完成后服务器**不会自动撤销旧设备**（`GET /devices` 里仍能看到，要不要踢由用户自己 `DELETE /devices/:id`）。
- **注销是软删除**：`users.json` 保留带 `deletedAt` 的记录（消息/动态/附件/房间历史需要引用），不物理删除；
  昵称墓碑在重新注册前的这段时间里仍占用昵称索引（针对它的操作返回 `USER_DELETED`），重新注册后被新用户覆盖。
- 群主注销后房间保留但不自动改选群主：`creatorId` 为墓碑引用，creator 专属操作（promote/demote/删群）不再可用，
  admin 仍可按权限管理；如需继续管理请先由 admin 处理（没有“房主转让”接口）。
- 注销不删除该用户上传的附件与发出的动态（历史完整性），也不删除其 E2EE 房间密钥 blob；
  客户端应在注销后清除本地 token/资料与本地密钥。
- 房间与消息的删除是软删除（保留字段），消息保留期清理是物理删除；成员退出/被移除是直接改 `members`；
  删群会物理删除房间、消息文件与该房间加入申请（附件不删除）。
- 单连接广播为同步遍历，适合小规模（设计目标 ≤200 人）。
- **实时广播已经补齐的两处 + 仍然缺的两处**（0.1.13 收口）：
  1. ~~群文件「新增」没有专用帧~~ → **已补 `file_added`**（见「群文件 / 群相册 / 群语音」一节）：任何带附件的新消息 /
     转发都会推一帧与列表项同构的载荷，私密聊天不发。客户端收到就插一行，不用退出重进。
  2. ~~服务器状态数字没有轻量接口~~ → **已补 `GET /admin/stats?light=1`**（见「轻量统计」一节）：只回在线/成员/消息数，
     设置页 15 秒轮询用它；CPU/内存/存储/带宽那几项仍然只有完整版（1 秒轮询/手动刷新）。
  3. **群头像仍然没有字段**（本批不做）：`RoomDto` 里没有 `avatarId`/`avatarUrl`，`PATCH /rooms/:id` 也不接受群头像，
     改群头像要等产品先定（是复用 `uploads` 还是新增字段）。现状：群/频道只能用首字母色块头像。
  4. **登录设备列表 / 新设备登录仍然没有帧**（本批不做）：`GET /devices` 只在进设备页时拉一次；没有
     `device_added` / `device_revoked` 之类的推送（被撤销的那台会收到 `close code 4001`，其余设备无感，
     要靠用户手动下拉刷新设备页）。做它需要先定「哪些设备事件值得打扰用户」和「撤销自己的当前设备时怎么提示」，
     属于产品决策，没有在收口批次里顺手加协议。
- 数据目录不做备份；直接拷贝 `server/data` 即可备份（JSON 原子写，通常不会半截）。
