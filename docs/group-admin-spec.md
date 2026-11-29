# 群管理对标 QQ + 全服公告频道 —— 约定 v1

> 状态：待排期（等 task-5 消息解密、task-10 通话闪退两路收工）
> 仓库：`aegis-server` / `aegis-clients/android`

## 1. 现有能力 vs QQ 群管理

| QQ 的功能 | Aegis 现在 | 结论 |
| --- | --- | --- |
| 群主 / 管理员 / 成员三级 | ✅ `creator/admin/member` + 6 个权限位 | 已有，够用 |
| 设/撤管理员 | ✅ `POST/DELETE /rooms/:id/admins` | 已有 |
| 踢人 | ✅ 有 `kickUsers` 权限位 | 已有 |
| 入群审批 / 邀请链接 | ✅ 邀请码 + 审批 + `join_request` 推送 | 已有 |
| 频道仅管理员发言 | ✅ 频道默认如此 | 已有 |
| 置顶消息 | ✅ `pin` 事件 + 置顶列表 | 已有 |
| 撤回消息 | ⚠️ 删除有，但**没有 2 分钟时限**，管理员删任意消息也没有明确文案 | **补** |
| 群公告（独立于聊天流、带已读人数） | ❌ 只有 demo 数据里的假“公告” | **补** |
| 全员禁言 / 单人禁言（定时） | ❌ 完全没有 | **补**（QQ 招牌） |
| 群主转让（房间级） | ❌ 只有服务器服主转让 | **补** |
| @所有人 / @某人 | ❌ 没有 | **补**（带权限与频率限制） |
| 群文件 / 群相册 | ⚠️ 附件能发，但没有聚合入口 | 后续 |
| 精华消息 / 群待办 / 群投票 | ❌ | 后续，优先级低 |
| 群名片（群内昵称） | ❌ | 后续 |
| 成员搜索 / 按角色分组 | ⚠️ 有成员列表，没搜索/分组 | **补**（便宜） |

## 2. 全服公告频道（用户明确要的）

**形态**：和普通聊天一模一样的界面，但是一个**服务器级单例会话**：进服务器就在会话列表最上面，图标是现成的 `!`（`ChannelIcon(announcement = true)` 已实现），有未读角标，不能退出、不能被踢、不需要加入。

**数据**：`kind: "announcement"` 的 room，服务器初始化时自动创建：
```
{ id: "room_announcement", kind: "announcement", name: "全服公告",
  creatorId: "<owner>", memberIds: [], publicRead: true, publicWrite: false,
  permissions: { sendMessages: false, ... }, announcementPosters: ["<owner>"] }
```
- 所有人自动视为成员（不写进 memberIds，读取时按 `kind === 'announcement'` 放行），避免每注册一个用户就往房间塞一条
- 只有 `owner` 和 `announcementPosters` 里的人能发消息；其他人发 → `403 READ_ONLY`，客户端输入框置灰显示「全服公告只有服主可以发布」
- 不能删房间、不能改名（除 owner 改显示名）、不能设置成员
- 服务器设置里可配：是否允许管理员也能发（`announcementAdminPost: true/false`，默认 false）

**接口**：
- `GET /rooms` 里固定返回这个房间（置顶字段 `pinned: true`）
- `PUT /admin/announcement/settings { adminPost }`（owner）
- 消息走现有 `POST /rooms/:id/messages`，权限判定按上面规则

**客户端**：
- 会话列表第一条固定「全服公告」，`!` 图标 + "服主" 标签
- 进房间顶部一条 `InfoCard`：`仅服主可以发布，其他成员只能阅读`（M3 tonal 卡片，不用红字）
- 非发布者：输入栏替换成一条灰色 `Text`「全服公告只有服主可以发布」，不显示发送按钮
- 服主：正常输入 + 发送；发送前确认一次（避免误发全服），有「不再提醒」开关
- 未读角标同普通会话；进房间后已读

## 3. 禁言（QQ 那套）

- 全员禁言：`PATCH /rooms/:id { muteAll: true, muteAllUntil?: ISO }`，仅 creator/admin
- 单人禁言：`POST /rooms/:id/members/:userId/mute { durationMinutes }`（0 = 解除），需要 `kickUsers` 或 admin
- 发送消息时服务端判定：`muteAll` 且不是 creator/admin → `403 MUTED`，带 `retryAfterSeconds`；个人 `muteUntil > now` → 同样
- 客户端：被禁言时输入栏置灰 + 一行倒计时「你被禁言，还有 12 分钟」；管理员在成员列表每行有「禁言」菜单（1 小时 / 1 天 / 7 天 / 解除）
- 全员禁言开关放在「群管理 → 权限」里，M3 `Switch` + 到期时间选择

## 4. 群公告板（房间级，区别于全服公告）

- `GET /rooms/:id/notice` / `PUT /rooms/:id/notice { text }`（creator/admin）
- 返回 `{ text, updatedAt, updatedBy, readByCount, memberCount }`
- 客户端：房间信息页顶部一张卡片显示公告全文 + `已读 8/12`；成员进房间后自动上报已读（`POST /rooms/:id/notice/read`）
- 公告更新时 WS 推 `notice_updated`，房间顶部出现一条可点开的横幅（M3 `Surface` tonal），点开看全文

## 5. 其它三个便宜但很有用的

- **撤回时限**：普通成员 2 分钟内可删自己的；有 `deleteMessages` 权限的不限时。超时返回 `403 TOO_LATE`，客户端提示「超过 2 分钟，不能撤回了」
- **@所有人**：`message.mentionsAll`，只有 creator/admin/有 `pinMessages` 的人能用，每人每小时 3 次（服务端计数），客户端输入 `@` 弹出「所有人」选项
- **群主转让**：`POST /rooms/:id/transfer-owner { userId }`，仅当前 creator；转让后原群主变 admin；WS 广播 `room_owner_changed`

## 6. M3 约束

全部用 M3 默认组件：`Switch` / `ListItem` / `AlertDialog` / `ModalBottomSheet` / `SegmentedButton`（时段选择），左右 16dp，卡片 `shapes.medium`；不要再出现自绘高度或硬编码色值。禁言状态用 `colorScheme.error` 的文字，不用红色背景块。

## 7. 验收

- 服务端 smoke：公告频道只读/服主可发/管理员开关、禁言全员与个人（含到期自动解除）、撤回超时、@所有人限频、群主转让后权限变化
- 客户端：编译绿 + 关键路径单测（公告频道输入栏状态、禁言倒计时、成员列表禁言菜单）；UI 不许在聊天页加常驻说明，公告说明只在房间顶部一条
