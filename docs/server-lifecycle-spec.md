# 服务器生命周期（跑路/关停）+ 紧急公告 + 主题与动画 —— 约定 v1

> 状态：待排期（排在 task-11/12 之后，因为要吃全服公告频道与服务器设置）
> 仓库：`aegis-server` / `aegis-clients/android`

## 1. 服务器生命周期（服主“要跑路了”）

### 1.1 状态模型（存在 server settings 里，`data/config.json` 或 meta）

```json
"lifecycle": {
  "state": "running | pending | closed",
  "shutdownAt": "2026-12-05T00:00:00Z",   // pending 时必填
  "immediate": false,                      // true = 立即关停
  "note": "维护成本太高，谢谢大家这几年",     // 服主留言，可空
  "migrate": {                             // 可选：迁到新服务器
    "name": "新家 Aegis",
    "url": "https://new.example.com:8443",
    "fingerprint": "AB:CD:..."             // 可选，证书锁定用
  },
  "updatedAt": "...", "updatedBy": "userId"
}
```

- `state=closed` 后：**已有账号仍可登录读历史**（数据不删），但所有写操作返回 `403 SERVER_CLOSED`；新注册关闭。真删数据只能服主在服务器本机操作，不提供远程“清库”接口。
- `pending`：客户端显示倒计时；到期后服务端自动转 `closed`（启动时判定 + 每次请求判定，不依赖定时任务）。

### 1.2 接口（仅 owner）

- `GET /api/v1/admin/lifecycle` / `PUT /api/v1/admin/lifecycle`（body 同 1.1，`immediate:true` 时忽略 shutdownAt）
- `POST /api/v1/admin/lifecycle/cancel` → 回到 running（已发出的公告保留，但会补一条“关停已取消”）
- `POST /api/v1/admin/urgent-notice { text, ttlHours? }` → 全服紧急公告；`GET /api/v1/admin/urgent-notice` / `DELETE`
- `/api/v1/server/info` 与登录/注册响应都带上 `lifecycle` 和 `urgentNotice`（供未进主界面前弹窗）

### 1.3 全服公告联动

设置/修改关停计划时，服务端**自动往全服公告频道发一条系统消息**（`system: true`，服主署名）：
- pending：`服务器将于 2026-12-05 关停，还有 5 天。数据会保留，你可以把账号迁到「新家 Aegis」。`
- immediate：`服务器已停止服务，历史消息仍可查看。`
- 迁移信息附一行可点按钮（客户端渲染成卡片）：`前往新服务器：https://new.example.com:8443`

### 1.4 客户端弹窗规则

| 场景 | 触发 | 样式 | 能否关闭 | 关闭后 |
| --- | --- | --- | --- | --- |
| 紧急公告 | 登录成功后、进入主界面之前；在线时收到 WS 也弹 | **红色**（`errorContainer` 底 + `error` 标题 + 警示图标），不可点遮罩关闭，必须点「我知道了」 | 只关当次 | 下次登录若还是同一条（同 id）不再弹；服主改内容换了 id 会再弹 |
| 关停倒计时 | 登录成功后；每个自然日第一次打开也弹 | 红色，标题「服务器将于 N 天后关停」 | 是 | 同一次关停计划内不再弹（本地按 serverId+shutdownAt 记 dismissed） |
| 迁移询问 | 关停弹窗里的次按钮「迁移到新服务器」 | 同一弹窗内二级区域 | 是 | 点「不再提示」后永久不再问（本地标记） |

- 迁移按钮行为：预填地址加入「我的服务器」列表 → 跳到登录页，用户用新服务器账号登录；**不自动搬运密钥/记录**（那是 task-8 的能力，可选接上）
- 三个弹窗都禁止点外部关闭，M3 `AlertDialog`，带 `animateEnterExit`（scale 0.94→1 + fade，180ms）

### 1.5 服务器管理界面（设置 → 服务器管理）

新增两张卡片，只 owner 可见：
- **即将关停**：状态行（运行中/还有 N 天/已关停）→ 详情页：`立即关停` / `N 天后关停`（`SegmentedButton` 选 1/3/7/30 天 + 自定义日期）、留言、迁移地址（名称/URL/指纹）、`保存`（二次确认，红色按钮）、`取消关停`
- **紧急公告**：多行输入（≤500 字）+ 实时红色预览卡 + `发布`（二次确认）+ `撤回`

## 2. 主题：莫奈取色默认开，回退蓝色

- `MaterialTheme` 的 `colorScheme`：
  - `SDK >= 31` 且设置里 `dynamicColor = true`（默认 true）→ `dynamicLightColorScheme(context)` / `dynamicDarkColorScheme(context)`
  - 否则 → **蓝色基线**：primary `#0B57D0`（浅色）/ `#A8C7FA`（深色），容器 `#D3E3FD` / `#0842A0`，其余按 M3 baseline 补全
- 原来的青绿色（teal）只保留为**品牌点缀**（比如启动页、图标），不再作为界面主色
- 设置 → 外观 增加 `莫奈取色（跟随壁纸）` 开关：SDK<31 时置灰并说明「需要 Android 12 及以上」
- 深色模式跟随系统，`dynamicDarkColorScheme` 同样适用

## 3. 动画（克制，150–250ms）

- 页面切换：`AnimatedContent` + `slideInHorizontally(1/8)` + `fadeIn`
- 弹窗：scale 0.94→1 + fade 180ms
- 列表项首次进入：`animateItemPlacement` + fade
- 发送消息：气泡 `slideInVertically(24dp)` + fade
- 底部 tab 切换：图标 `animateFloatAsState` 缩放 1→1.1→1
- 全部走 `@media (prefers-reduced-motion)` 等价物：Compose 里读 `LocalAccessibilityManager`/系统动画时长缩放为 0 时跳过
