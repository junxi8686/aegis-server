# Aegis 密钥托管 / 迁移 / 通讯录索引 —— 设计约定 v1

> 状态：待排期（等当前消息修复 + M3 收敛两个子任务合并后开工）
> 适用仓库：`aegis-server`（Node，零依赖）、`aegis-clients/android`（Kotlin + Compose M3）

## 0. 一个必须先说清的事实

服务器手里能拿到的东西只有两种：

| 存的东西 | 服主能看到 | 服主能解开内容吗 |
| --- | --- | --- |
| **包裹后的房间密钥**（用每个用户 X25519 公钥封装的 blob） | 能看、能导出、能删 | **不能**，没有用户私钥 |
| **用户身份私钥**（`identity`） | 能看、能删 | **能**（拿到就等于拿到这个账号的全部消息） |

所以产品上是两个开关，不是一个：

- `keyEscrow.mode = "wrapped"`：只托管**包裹密钥**。服主能做审计（谁、哪个房间、哪一代、什么时候、哪台设备）、能删、能帮人补发入口，但读不到聊天内容。**推荐默认值。**
- `keyEscrow.mode = "identity"`：连用户身份私钥一起托管（换手机时不需要旧设备在场）。服主在技术上可以解开该用户的全部消息。选这个必须在设置页写清后果，并要求服主二次确认 + 全服广播一条系统消息。

两者都可以 `"off"`：服务器不保存任何密钥，只转发。

## 1. 服务端：托管策略 + 审计 + 生命周期

### 1.1 数据模型（`data/keyvault.json`，单独文件，不进 `rooms.json`）

```
{
  "policy": { "mode": "off|wrapped|identity", "autoPurge": true, "updatedAt": "...", "updatedBy": "userId" },
  "records": [
    {
      "id": "kv_01H...",
      "userId": "u_...",              // 这个密钥属于谁
      "roomId": "r_..." ,             // 房间密钥才有；身份私钥为 null
      "epoch": 3,                     // 房间密钥的代数；身份私钥为 null
      "kind": "roomKey|identityKey|deviceKey",
      "label": "技术交流 · 第 3 代 · 小林的 Pixel 8",   // 服务端生成的清晰备注
      "blob": "base64...",            // 不透明
      "alg": "X25519-HPKE+AES-256-GCM",
      "deviceId": "d_...",            // 哪台设备上传/归属
      "deviceName": "Pixel 8",
      "createdAt": "...",
      "ackedBy": ["u_alice", "u_bob"],// 已确认收到的成员（自动清理用）
      "pendingFor": ["u_carol"],      // 还没确认的成员
      "purgedAt": null
    }
  ]
}
```

### 1.2 策略接口（仅 owner）

- `GET /api/v1/admin/key-policy` → `{ mode, autoPurge, updatedAt, updatedBy, counts:{records,users,rooms} }`
- `PUT /api/v1/admin/key-policy` `{ mode, autoPurge? }`
  - `identity` 模式必须带 `{ confirm: "I understand" }`，否则 400 `CONFIRM_REQUIRED`
  - 切换后写一条 owner 审计日志；`off` 时把 `records` 里 `purgedAt` 全打上，并在 24h 内物理删除（留 `purgedAt` 墓碑）
- 变更广播 WS `server_policy_changed`，客户端设置页跟着变

### 1.3 审计接口（仅 owner）

- `GET /api/v1/admin/key-records?q=&kind=&roomId=&userId=&cursor=&limit=`
  - 返回按用户聚合的列表：`[{userId, nickname, letters, count, lastUploadedAt}]`
  - `q` 同时匹配昵称 / 房间名 / 备注
- `GET /api/v1/admin/key-records/:userId` → 该用户所有记录（含 label、room、epoch、设备、时间、ackedBy）
- `DELETE /api/v1/admin/key-records/:id` → 打 `purgedAt`，物理删除延后；WS 通知该用户 `key_record_removed`
- `GET /api/v1/admin/key-records/:userId/export` → 打包 zip/JSON（给服主备份用，需 `confirm`）

**排序与分组**：服务端返回 `letters`（`"A".."Z"`、`"#"` 表示非字母：表情、数字、符号），由昵称首字符算：
- 拉丁字母（含全角）→ 大写首字母
- 中文 → 走客户端拼音首字母（服务端给 `pinyinInitial` 字段，宁可客户端算也别在服务端引依赖；服务端只保证 `#` 类正确）
- 表情 / 符号 / 数字 → `"#"`

### 1.4「不保留」模式：确认后自动删除

服务器只在**所有收件人确认收到**之后删：

1. 上传密钥时服务端算出 `pendingFor` = 房间成员（除上传者）
2. 收件人客户端成功解开并入库后调 `POST /rooms/:id/keys/:epoch/ack` → 服务端把该用户从 `pendingFor` 移到 `ackedBy`
3. `autoPurge=true` 且 `pendingFor` 为空 → 立刻 `purgedAt=now`，24h 后物理删除，WS 广播 `key_purged`
4. 有成员长期不在线 → 超过 `autoPurgeTtlHours`（默认 72h）仍保留，只写审计日志，不静默丢

### 1.5 迁移（换手机）

- `POST /api/v1/devices/migrate/start` → `{ code: "8位", expiresIn: 300 }`（一次性，绑定发起账号）
- 新设备 `POST /api/v1/devices/migrate/accept {code}` → 服务端校验后**只在中转队列**存加密包，给旧设备一条 WS `migrate_request`
- 旧设备打包 `{ identityKey(用口令二次加密), roomKey 全量, 本地消息库 }` 上传，新设备拉取后解密入库，双方都删中转包
- 迁移包大小上限 200MB，断点续传；完成后 `POST /api/v1/devices/migrate/complete`
- **口令**由旧设备生成 6 位数字，二维码里一起带，服务端不保存

## 2. 客户端

### 2.1 服主密钥管理（设置 → 服务器管理 → 密钥托管）

- 顶部策略卡：当前模式 + 一句话后果 + 切换（切到 `identity` 需输入确认短语）
- 搜索框（常驻，输入即过滤，带 200ms 防抖）
- 用户列表：M3 `ListItem`，左侧头像 + 昵称，副标题「12 条密钥 · 最近 10-26」，右侧数量徽标
- **右侧 A–Z 索引条**：`# A B C … Z`，触摸拖动实时跳转，当前字母高亮气泡（M3 tonal），滚动停止 800ms 后自动淡出；点一下跳分组首项；分组头 `sticky`
- **非字母单独一组 `#`**（表情、数字、符号都进这里），排在最后
- 点用户 → 该用户密钥列表：每条一眼能看懂 `label`（房间 · 第 N 代 · 设备 · 时间），长按/右滑删除，删除二次确认（M3 `AlertDialog`），删除后列表项淡出 200ms
- 空态：`这个用户还没有留下密钥`

### 2.2 「不保留」模式下用户侧

- 设置 → 端到端加密 里显示：`本服务器不保留密钥，双方确认收到后自动删除`（只在设置里，不在聊天页）
- 解密成功后客户端静默 `ack`，失败要能重试（握手/网络失败时不 ack，避免误删）

### 2.3 通讯录索引（普通用户也用得上）

- 通讯录页同样加 `# A–Z` 索引条 + 分组头 + 搜索
- 分组顺序：`#` 固定最后；`A–Z` 升序；空分组不显示
- 动画：滚动惯性用 Compose 默认，索引条跳转用 `animateScrollToItem`（250ms），分组头切换用 `AnimatedVisibility`，别做花哨效果

### 2.4 迁移入口

- 我的 → 设备管理 → `迁移到新手机`：旧设备出二维码（含 code + 口令 + 服务器地址），新设备扫码
- 迁移中显示进度（密钥 n/m、消息 x/y 条），可中断续传
- 完成后给一份**校验报告**：`身份密钥 1/1 · 房间密钥 12/12 · 消息 3,204 条 · 3 条缺密钥（列出是哪几个房间）`

## 3. 你还没提、但会明显影响体验的一点

**密钥健康度 + 缺密钥自助补发**：

- 每台设备维护一份「我缺哪些房间的哪一代密钥」，设置 → 端到端加密 里显示一个数字入口：`3 个会话有消息解不开`
- 点进去是清单（房间 + 条数 + 最早时间），每条一个 `申请补发` 按钮
- 申请发到该房间的在线成员（WS `key_request`），持钥者一键补发（服务端已有 `missing` 接口）
- 换手机迁移完、或者离线很久回来，最先看到的就是这个，而不是聊天里一堆“无法解密”

配套一条：**发送方在对方缺密钥时不要静默降级明文**（现在是这个行为），改成横幅提示 `对方还没拿到密钥，这条会等对方确认后再显示`。

## 4. 验收

- 服务端 smoke 新增：策略切换权限/确认短语、records 聚合与搜索、ack 后自动清理、TTL 不误删、迁移 code 一次性/过期、`#` 分组正确
- 客户端：`RoomKeyHistoryTest` 同款思路加 keyvault/迁移单测；UI 走 M3，不加自绘组件
- 性能：1000 用户密钥列表滚动 60fps（Compose `LazyColumn` + key），索引条拖动不掉帧
