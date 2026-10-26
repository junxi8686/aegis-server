# Aegis Server（自托管聊天服务器，M1 后端 + 最终版扩展）

**Aegis Server** 是零第三方依赖的 Node.js 聊天服务器，单进程、JSON 文件持久化，提供 REST + WebSocket 接口。
在 M1 明文 MVP 的基础上补齐了客户端最终版所需的后端能力：

- **设备管理**：设备列表、撤销单个设备、撤销其它设备（撤销后 token 立即失效）
- **附件**：图片/文件上传下载（单文件 ≤10MB），消息带 `kind` / `attachmentId`
- **动态 / 帖子**：发帖、全服务器时间线、编辑、归档、删除（服务器同样不解析内容）
- **服务器设置**：owner 读写 
ame` / `memberCap` / `registration` / `inviteCode` / `retentionDays`
- **E2EE 存储**：身份公钥、房间 per-recipient 包裹密钥、消息 `enc` 元数据；**服务器不解密任何内容**
- **已读回执**：`POST/GET /rooms/:id/read(s)`，WS `read` 事件
- **在线状态**：WS `presence` 上线/下线广播、`GET /presence`、`GET /rooms/:id/presence`、`admin/stats.onlineUsers/onlineList`
- **好友验证**：好友申请（申请/列表/接受/拒绝）、好友列表、好友备注、解除好友；只有好友才能建私聊
- **拉黑**：拉黑/取消拉黑/拉黑列表；被拉黑者发消息 403 `BLOCKED`、好友申请 400 `BLOCKED`
- **昵称修改**：`PATCH /users/me`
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

- 运行时：Node.js **v24**（只使用内置模块，`package.json` 都不需要）
- 服务版本：**1.8.0**（公网由 Lead 统一部署升级，新增字段向后兼容，旧数据启动自动迁移）
- 默认监听：`127.0.0.1:8080`（HTTP）；配置 `tlsCert`/`tlsKey` 后额外监听 `8443`（HTTPS）
- 数据目录：`server/data/`（可用 `--data` 指定）
- 测试：
ode server/test/smoke.mjs`（自带最小 WS 客户端，**845 项断言**）、
ode server/test/https-smoke.mjs`（HTTPS/WSS 冒烟，10 项断言）

## 目录结构

```
server/
├── config.json          启动默认配置（name/host/port/httpsPort/tlsCert/tlsKey/retentionDays/registration/memberCap/inviteCode/avatarId）
├── README.md            本文件
├── src/
│   ├── server.mjs       入口：HTTP 路由、认证、社交/成员/群管理/在线/已读、流式上传、消息逻辑、WS 事件与通话中继
│   ├── store.mjs        JSON 持久化（原子写）+ 用户/会话/房间/消息/附件/动态/好友/拉黑/密钥/设置/加入申请
│   ├── logger.mjs       环形内存日志（GET /admin/logs，自动脱敏）
│   └── ws.mjs           手写 RFC 6455 WebSocket 服务端（握手 + 帧 + ping/pong）
├── test/
│   ├── smoke.mjs        端到端 smoke 测试（零依赖）
│   └── https-smoke.mjs  HTTPS + WSS 冒烟测试（需要证书，见 HTTPS 章节）
└── data/                运行时数据（首次启动自动创建）
    ├── meta.json        owner、数据版本
    ├── users.json       用户（密码只存 scrypt 哈希；可含 publicKey / blocked / deletedAt 软删除墓碑）
    ├── sessions.json    会话/设备（只存 token 的 sha256 哈希、deviceId/deviceName、lastSeen、撤销标记）
    ├── rooms.json       频道 / 群 / 私聊 + 角色权限 + 邀请码 + E2EE 包裹密钥 + 已读回执
    ├── settings.json    管理端保存的运行时设置（覆盖 config.json 默认值）
    ├── uploads.json     附件元数据（上传者、文件名、mime、随机存储名）
    ├── uploads/
    │   └── <随机名>.bin 附件原始字节（服务器不解析内容）
    ├── posts.json       动态 / 帖子（作者快照、text、attachmentId、archived）
    ├── friends.json     好友关系（对称；createdAt / per-user 备注）
    ├── friend-requests.json 好友申请（pending / accepted / rejected）
    ├── join-requests.json   房间加入申请（pending / approved / rejected）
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
| GET | `/server/info` | 否 | 旧字段 `{name, version, retentionDays, registration}` + 新字段 `{apiVersion, minClientVersion, features[], avatarId, avatarUrl}` |
| POST | `/auth/register` | 否 | `{nickname, password, inviteCode?, publicKey?, deviceId?, deviceName?}` → `{token, user, device}` |
| POST | `/auth/login` | 否 | `{nickname, password, deviceId?, deviceName?}` → `{token, user, device}` |
| GET | `/devices` | 是 | 当前用户设备列表 `[{id,name,lastSeen,current}]` |
| DELETE | `/devices/:id` | 是 | 撤销指定设备（该设备全部会话立即失效；也允许撤销当前设备）→ `{ok,revoked,current}` |
| DELETE | `/devices?scope=others` | 是 | 撤销除当前会话外的所有设备 → `{ok,revoked}` |
| POST | `/uploads` | 是 | **流式上传（推荐）**：`Content-Type: application/octet-stream` + `Content-Length`，元数据用 `?filename=&mime=` 或 `X-File-Name`/`X-File-Mime` 头；单文件 ≤10MB → `{id,url,filename,mime,size,createdAt}`。**兼容旧版** `{filename, mime, data(base64)}` JSON；并发每用户 2 / 全局 8，超出 429 `TOO_MANY_UPLOADS` |
| GET | `/uploads/:id` | 是 | 原始字节 + `Content-Type` / `Content-Disposition`（任意登录用户可读）；支持 `Range: bytes=`（206/416）流式下载 |
| GET | `/rooms` | 是 | 我加入的房间：`[{id,name,kind,description,creatorId,role,defaultPermissions,joinApproval,members:[{id,nickname,role}],createdAt}]` |
| GET | `/rooms/search?q=名称` | 是 | 按名称搜索 channel/group（大小写不敏感、含子串）；`[{id,name,kind,memberCount,joinApproval}]`，最多 20 条 |
| POST | `/rooms` | 是 | `{name, kind:"channel"\|"group", description?, defaultPermissions?, joinApproval?}` → room；名称唯一（同名 409 `ROOM_NAME_TAKEN`） |
| PATCH | `/rooms/:id` | 是（creator/admin） | `{name?, description?, defaultPermissions?, joinApproval?}` → room；改名同样要求名称唯一；DM 不支持（400）；WS 广播 `room_updated` |
| DELETE | `/rooms/:id` | 是（creator） | 删除群/频道（含消息文件、加入申请）→ `{ok:true}`；WS 广播 `room_deleted` |
| POST | `/rooms/dm` | 是 | `{nickname}` → 与对方的 2 人私聊（**双方必须是好友**，否则 403 `NOT_FRIENDS`；已有房间不受影响） |
| GET | `/rooms/:id/messages?afterSeq=0&limit=50` | 是 | `{messages:[...], lastSeq}` |
| POST | `/rooms/:id/messages` | 是 | `{text, clientMsgId, replyToId?, kind?, attachmentId?, enc?, durationMs?}` → message（需 `sendMessages` 权限；`kind` 支持 image/file/voice） |
| GET | `/rooms/:id/pinned` | 是 | `[message]` |
| POST | `/rooms/:id/read` | 是（成员） | `{lastSeq}` 上报已读（只增不减）→ `{ok,roomId,userId,lastSeq}`，并 WS 广播 `read` |
| GET | `/rooms/:id/reads` | 是（成员） | `[{userId,lastSeq}]`，覆盖房间全部成员（没上报过为 0） |
| GET | `/rooms/:id/presence` | 是（成员） | `[{userId,online}]` 房间成员在线状态 |
| GET | `/rooms/:id/members` | 是（成员） | `[{id,nickname,role,online,deleted}]` 房间成员列表（已注销成员 deleted=true、昵称显示“已注销用户”） |
| POST | `/rooms/:id/members` | 是（有 `inviteUsers` 权限，且被邀请者是好友） | `{nickname}` 拉人进 channel/group → room；DM 不允许（400）；重复 409 `ALREADY_MEMBER`；满员 403 `ROOM_FULL`；非好友 400 `NOT_FRIENDS`；无权限 403 `FORBIDDEN` |
| POST | `/rooms/:id/members/:nickname/promote` | 是（creator） | 提升为管理员 → room；已是管理员 409 `ALREADY_ADMIN`；WS 广播 `member_updated` |
| POST | `/rooms/:id/members/:nickname/demote` | 是（creator） | 取消管理员 → room；不是管理员 409 `NOT_ADMIN` |
| DELETE | `/rooms/:id/members/me` | 是（成员） | 退出房间（房主退出也允许，房间保留）→ `{ok:true}` |
| POST | `/rooms/:id/leave` | 是（成员） | 退出房间（等价别名）→ `{ok:true,roomId,role}` |
| DELETE | `/rooms/:id/members/:nickname` | 是（有 `kickUsers` 权限） | 移除成员 → `{ok:true,roomId,userId}`；不能移除房主；非 creator 不能移除管理员 |
| POST | `/rooms/:id/invite-link` | 是（有 `inviteUsers` 权限） | `{reset?:true}` 生成/重置邀请码 → `{roomId,code,url,joinApproval}` |
| GET | `/join/:code` | 是 | 邀请链接预览 `{roomId,name,kind,description,memberCount,joinApproval,alreadyMember}`；无效 404 `INVITE_LINK_INVALID` |
| POST | `/rooms/join` | 是 | `{code}` 或 `{roomId}` → `{status:"joined",room}`；需要审批时返回 `{status:"pending",request,room}`；重复加入 409 `ALREADY_MEMBER`；DM 400 |
| POST | `/rooms/:id/join` | 是 | 按 roomId 加入/申请（搜索后“加入群聊/频道”用）：`joinApproval=false` → `{status:"joined",room}`；`true` → `{status:"pending",request,room}`；DM 400；重复 409 `ALREADY_MEMBER`；pending 409 `REQUEST_PENDING`；满员 403 `ROOM_FULL` |
| POST | `/rooms/join-request` | 是 | `{code \| roomId, message?}`（二选一）显式提交加入申请 → `{status:"pending",request}`；同时给在线管理员推 WS `join_request` |
| GET | `/rooms/:id/join-requests?status=pending` | 是（creator/admin） | 加入申请列表 `[{id,roomId,userId,nickname,roomName,message,status,...}]` |
| POST | `/rooms/:id/join-requests/:requestId/approve` | 是（creator/admin） | 通过申请并加为成员 → `{ok:true,request}` |
| POST | `/rooms/:id/join-requests/:requestId/reject` | 是（creator/admin） | 拒绝申请 → `{ok:true,request}` |
| GET | `/presence?ids=u1,u2` | 是 | `[{userId,online}]`；不带 `ids` 时返回当前所有在线用户 |
| PUT | `/rooms/:id/keys` | 是（成员） | `{epoch, wrapped:{userId:base64}}` 合并保存 E2EE 包裹密钥 → `{ok,epoch}` |
| GET | `/rooms/:id/keys` | 是（成员） | `{epoch, keys:{userId:base64}}`，**只返回调用者自己的包裹密钥 + 当前 epoch** |
| PATCH | `/messages/:id` | 是 | `{text, enc?}` → message（仅作者，成功后有 `editedAt`） |
| DELETE | `/messages/:id?scope=me` | 是 | 仅为自己隐藏（写入 `deletedFor`），返回 `{ok:true}` |
| DELETE | `/messages/:id?scope=all` | 是 | 仅作者可为所有人删除（写入 `deletedAt`），返回 `{ok:true}` |
| POST | `/messages/:id/forward` | 是 | `{roomId}` → 目标房间的新 message，`forwardedFrom` = 原发送者昵称 |
| POST | `/messages/:id/pin` | 是 | 置顶，返回 `{ok:true}` |
| DELETE | `/messages/:id/pin` | 是 | 取消置顶，返回 `{ok:true}` |
| POST | `/posts` | 是 | `{text, attachmentId?}` → post（带附件时 `text` 可为空） |
| GET | `/posts?limit=50` | 是 | 全服务器动态列表，按发布时间倒序 `[post]` |
| PATCH | `/posts/:id` | 是（作者） | `{text?, archived?}` → post |
| DELETE | `/posts/:id` | 是（作者） | 物理删除，返回 `{ok:true}` |
| POST | `/friend-requests` | 是 | `{nickname, message?}` → 好友申请（自己/已是好友/重复/拉黑 → 400） |
| GET | `/friend-requests?direction=in\|out` | 是 | 好友申请列表（含 from/to 昵称、status、createdAt），默认 `in` |
| POST | `/friend-requests/:id/accept` | 是（被申请方） | 接受申请，双方成为好友 → request（status=accepted） |
| POST | `/friend-requests/:id/reject` | 是（被申请方） | 拒绝申请 → request（status=rejected） |
| GET | `/friends` | 是 | `[{id,nickname,remark,createdAt}]`（remark 是**查看者自己**设置的备注） |
| PATCH | `/friends/:nickname` | 是（仅好友） | `{remark}` 设置备注（空字符串 = 清除）→ 更新后的 friend |
| DELETE | `/friends/:nickname` | 是（仅好友） | 双方解除好友关系 → `{ok:true}`（历史私聊房间保留） |
| POST | `/blocks` | 是 | `{nickname}` 拉黑 → `{ok:true,user:{id,nickname}}` |
| GET | `/blocks` | 是 | `[{id,nickname}]` 我的拉黑列表 |
| DELETE | `/blocks/:nickname` | 是 | 取消拉黑 → `{ok:true}` |
| PATCH | `/users/me` | 是 | `{nickname}` 修改自己的昵称（唯一、≤32 字符；已注销用户的昵称可被占用）→ user |
| DELETE | `/users/me` | 是 | `{password}` 二次确认后注销账号 → `{ok,userId,deletedAt}`；owner 需先转让（409 `OWNER_MUST_TRANSFER`）、密码错误 403；注销后旧 token 立即 401 |
| GET | `/users/:nickname` | 是 | `{id,nickname,deleted:false,createdAt}`；已注销用户返回 404 `USER_DELETED` |
| GET | `/users/:nickname/publicKey` | 是 | `{nickname, publicKey}`（用户没上传公钥时为 
ull`；已注销 404 `USER_DELETED`） |
| GET | `/admin/settings` | 是（owner） | `{name, memberCap, registration, inviteCode, retentionDays, avatarId, avatarUrl, ownerId, ownerNickname}` |
| PUT | `/admin/settings` | 是（owner） | 部分更新上述运行字段并持久化 → 更新后的 settings；`avatarId` 必须是已上传的 image/* 附件（
ull`/`""` 清除，否则 400 `INVALID_AVATAR`） |
| POST | `/admin/transfer-owner` | 是（owner） | `{nickname}` 转让服主 → `{ok,ownerId,ownerNickname}`；WS 广播 `server_owner_changed`；旧 owner 立即失去管理权限（403） |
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
  "durationMs": null,
  "replyToId": "m_...",
  "forwardedFrom": "Bob",
  "pinned": false,
  "editedAt": null,
  "deletedAt": null,
  "deletedFor": [],
  "createdAt": "2026-10-25T12:00:00.000Z",
  "clientMsgId": "uuid"
}
```

要点：

- `seq` 在**每个房间内**自增，从 1 开始。客户端只按 `seq` 排序、按 `afterSeq` 补洞。
- `clientMsgId` 幂等：同一发送者在同一房间用相同 `clientMsgId` 重发，返回原消息、不新增、不重复广播。
- 消息列表会自动过滤：`deletedAt` 非空的消息，以及 `deletedFor` 包含当前用户的消息。
- 普通文本消息 `text` 必须非空，上限 8000 字符；**带附件/语音（`kind`/`attachmentId`）的消息允许空 `text`**（纯图片/文件/语音）。
- `kind` 接受 `"image"` / `"file"` / `"voice"`；`attachmentId` 必须是已成功上传的附件 id，否则 400 `INVALID_ATTACHMENT`。
- 语音消息（`kind="voice"`）必须带 `durationMs`（整数，`0~300000` 毫秒）；服务器只校验范围并原样存取/返回，不解析音频。
  `durationMs` 非整数/超范围返回 400；转发语音会把 `durationMs` 一起复制。
- `enc` 是**不透明**的 E2EE 元数据对象（如 `{v,alg,epoch}`，JSON ≤1KB），服务器不解释、不修改，原样存取/广播。
  带 `enc` 时 `text` 可以是 base64 密文；`enc` 缺失的消息按明文兼容处理。
- `member` 才能读写房间；频道/群的创建者会自动成为成员。私聊双方均为成员。

### 设备管理

- `GET /devices` 按 `deviceId` 聚合，返回 `[{id,name,lastSeen,current}]`：
  `current=true` 表示这就是当前请求所用 token 对应的设备。同一 `deviceId` 多次登录只算一台设备，`lastSeen` 取最近活跃时间。
- `DELETE /devices/:id` 撤销该设备下的**全部会话**（包括历史登录）；对不存在的设备返回 404 `DEVICE_NOT_FOUND`。
  允许撤销当前设备，此时响应仍为 200，但该 token 的下一次请求即返回 401。
- `DELETE /devices?scope=others` 撤销当前用户除当前会话外的所有会话（其它设备）。scope 只接受 `others`。
- 撤销后 `sessions.json` 中保留带 `revokedAt` 的记录（审计用），但不再能通过认证。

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
  "version": "1.8.0",
  "retentionDays": 30,
  "registration": "open",
  "apiVersion": "1.7",
  "minClientVersion": "1.3",
  "features": [
    "voice", "friend_ws", "transfer_owner", "room_search", "server_avatar",
    "upload_stream", "join_by_room_id", "read_receipts", "presence",
    "group_management", "call_signaling", "account_deletion", "https"
  ],
  "avatarId": null,
  "avatarUrl": null
}
```

- `apiVersion`：服务端协议版本（出现不兼容变更才升级）；`minClientVersion`：建议的最低客户端版本。
- `features`：客户端据此启用功能；未知 feature 必须忽略（不要崩溃）。
- 服务端不要求客户端上报版本；旧客户端不传任何新字段时按默认值工作（旧字段/旧接口全部保留）。

### 客户端 ↔ 后端兼容矩阵

| 后端版本 | 与 1.3 客户端 | 与 1.4 客户端 | 说明 |
|---|---|---|---|
| **1.5.0** | 兼容 | 兼容 | 旧接口/旧字段保持；新增 voice/search/房间名唯一/转让服主/好友申请 WS；旧客户端不感知新能力 |
| **1.6.0** | 兼容 | 兼容 | 新增注销账号（旧客户端无入口即不受影响）；`members` 增 `deleted`、`/users/:nickname` 新增、`USER_DELETED` 错误码 |
| **1.7.x（含 1.7.1 品牌更名 Aegis）** | 兼容 | 兼容 | 新增流式上传/限流/Range/头像/能力协商/admin logs；旧客户端继续用 base64 JSON 上传与旧 `/server/info` 字段；新能力用 `features` 判断 |
| **1.8.0** | 兼容 | 兼容 | 新增 `POST /rooms/:id/join`（按 roomId 加入/申请）与 `join-request` 支持 roomId；pending 申请给管理员推 WS `join_request`；旧接口/字段不变 |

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
- 动态没有 `enc` 字段：如果客户端要做 E2EE 动态，`text` 直接放 base64 密文即可（服务器不解析）；
  附件加密由客户端自行处理（服务器看到的仍是上传的字节）。
- 动态全局可见（所有登录用户），没有分页游标/点赞/评论/可见范围，属于后续里程碑。

### 已读回执

- `POST /rooms/:id/read`（房间成员）请求体 `{"lastSeq": 12}`：记录当前用户在该房间的已读位置，**只增不减**
  （重复上报更小的值会被忽略，响应返回实际生效值）。成功后向房间内在线成员广播
  `{"t":"read","roomId":"r_...","userId":"u_...","lastSeq":12}`。
- `GET /rooms/:id/reads` 返回 `[{userId,lastSeq}]`，覆盖房间全部当前成员；从没上报过的成员 `lastSeq = 0`。
- WebSocket 也可以发 `{"t":"read","roomId":"r_...","lastSeq":12}`，效果与 REST 一致（同样广播）。
- 已读数据存在 `rooms.json` 的 `reads` 字段，重启后保留；非成员访问返回 403 `NOT_MEMBER`。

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
  "createdAt": "2026-10-25T12:00:00.000Z"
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
- 管理类操作固定为 creator/admin：`PATCH /rooms/:id`、查看/审批加入申请；提升/取消管理员与删群固定为 creator。

### 房间成员管理（频道 / 群）

- `GET /rooms/:id/members` → `[{id,nickname,role,online,deleted}]`（成员；已注销群成员 deleted=true）。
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
  `{"t":"members","roomId":"r_...","members":[{id,nickname}]}` 全量快照；
  角色变更广播 `{"t":"member_updated","roomId":"r_...","userId":"u_...","role":"admin"}` + `members` 快照；
  房间信息变更（名称/描述/权限/审批开关）广播 `{"t":"room_updated","roomId","room":{...}}`；
  删群广播 `{"t":"room_deleted","roomId"}`。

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

### E2EE 存储（服务器不解密）

服务器只提供**不透明的密钥/密文存放和分发**，任何解密都在客户端完成：

1. `POST /auth/register` 可选 `publicKey`（base64/base64url 字符串，≤16KB）。`GET /users/:nickname/publicKey` 供其他成员取公钥。
2. 每个房间一条 `PUT /rooms/:id/keys`：`{epoch, wrapped:{<userId>: "<base64 包裹密钥>"}}`。
   同 epoch 重复提交按 userId **合并**；更高 epoch 推进 `currentEpoch`，旧 epoch 的包裹密钥仍保留在数据文件里。
3. `GET /rooms/:id/keys` 只返回 `{epoch: <当前 epoch>, keys: {<自己 userId>: <自己的包裹密钥>}}`，
   不会泄露任何其他成员的包裹密钥；当前 epoch 没有给自己的密钥时 `keys` 为空对象。
4. 消息的 `enc` 元数据原样存取/广播；`text` 存 base64 密文。服务器不读取、不校验密文语义。

示例（两台设备）见下方 curl 示例。注意：`forward` 不会复制 `enc`（密文与房间/epoch 绑定），客户端转发时应重新加密。

## 错误格式

```json
{ "error": { "code": "NICKNAME_TAKEN", "message": "昵称已被占用" } }
```

| HTTP | code | 说明 |
|---|---|---|
| 400 | `INVALID_PARAMETER` / `INVALID_NICKNAME` / `PASSWORD_TOO_SHORT` / `INVALID_SCOPE` / `INVALID_REPLY` / `BAD_JSON` / `MESSAGE_TOO_LONG` / `INVALID_ATTACHMENT` / `ALREADY_FRIENDS` / `REQUEST_PENDING` / `NOT_FRIENDS` / `BLOCKED` / `BAD_CALL_FRAME` / `INVALID_AVATAR` / `UPLOAD_ABORTED` | 参数校验失败 / 好友申请与房间规则不满足 / 通话信令非法 / 头像非法 / 上传中断 |
| 401 | `UNAUTHORIZED` / `AUTH_FAILED` | 未认证 / 令牌无效或设备已撤销 / 昵称密码错误 |
| 403 | `FORBIDDEN` / `NOT_MEMBER` / `REGISTRATION_CLOSED` / `INVITE_REQUIRED` / `INVITE_INVALID` / `MEMBER_LIMIT_REACHED` / `NOT_FRIENDS` / `BLOCKED` / `ROOM_FULL` | 无权限 / 注册受限 / 非好友建私聊 / 被拉黑发消息 / 房间满员 / 权限位不足 |
| 404 | `NOT_FOUND` / `ROOM_NOT_FOUND` / `MESSAGE_NOT_FOUND` / `USER_NOT_FOUND` / `USER_DELETED` / `DEVICE_NOT_FOUND` / `UPLOAD_NOT_FOUND` / `POST_NOT_FOUND` / `REQUEST_NOT_FOUND` / `FRIEND_NOT_FOUND` / `MEMBER_NOT_FOUND` / `NOT_BLOCKED` / `INVITE_LINK_INVALID` / `JOIN_REQUEST_NOT_FOUND` | 资源不存在 / 邀请链接失效 / 用户已注销 |
| 409 | `NICKNAME_TAKEN` / `MESSAGE_DELETED` / `ALREADY_MEMBER` / `ALREADY_BLOCKED` / `REQUEST_NOT_PENDING` / `ALREADY_ADMIN` / `NOT_ADMIN` / `ROOM_NAME_TAKEN` / `OWNER_MUST_TRANSFER` | 冲突 / 状态不允许 / 频道群重名 / 服主注销前需先转让 |
| 411 | `LENGTH_REQUIRED` | 流式上传缺少 `Content-Length` |
| 413 | `PAYLOAD_TOO_LARGE` / `FILE_TOO_LARGE` | 普通 JSON 请求体超过 1MB / 单个附件超过 10MB（流式声明超限立即 413） |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | 上传的 `Content-Type` 不是 `application/octet-stream` 或 `application/json` |
| 416 | （无 JSON body） | `Range` 越界/非法，响应带 `Content-Range: bytes */<size>` |
| 429 | `TOO_MANY_UPLOADS` | 并发上传超过每用户 2 / 全局 8，响应带 `Retry-After: 1` |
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

# E2EE：上传公钥 / 查询公钥 / 存-取房间包裹密钥 / 发密文消息
curl -s -X POST -H 'Content-Type: application/json' \
  -d '{"nickname":"bob","password":"secret123","publicKey":"<base64 public key>"}' "$BASE/auth/register"
curl -s -H "$AUTH" "$BASE/users/bob/publicKey"
curl -s -X PUT -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"epoch":1,"wrapped":{"<userId>":"<base64 wrapped room key>"}}' "$BASE/rooms/<roomId>/keys"
curl -s -H "$AUTH" "$BASE/rooms/<roomId>/keys"
curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"text":"<base64 ciphertext>","enc":{"v":1,"alg":"AES-256-GCM","epoch":1},"clientMsgId":"cmid-enc-1"}' \
  "$BASE/rooms/<roomId>/messages"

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
{ "t": "send",    "roomId": "r_...", "text": "", "kind": "image", "attachmentId": "up_..." }
{ "t": "send",    "roomId": "r_...", "text": "<base64 ciphertext>", "enc": { "v": 1, "alg": "AES-256-GCM", "epoch": 1 } }
{ "t": "edit",    "messageId": "m_...", "text": "新内容", "enc": { "v": 1, "alg": "AES-256-GCM", "epoch": 2 } }
{ "t": "delete",  "messageId": "m_...", "scope": "me" }
{ "t": "delete",  "messageId": "m_...", "scope": "all" }
{ "t": "pin",     "messageId": "m_...", "pinned": true }
{ "t": "forward", "messageId": "m_...", "roomId": "r_..." }
{ "t": "read",    "roomId": "r_...", "lastSeq": 12 }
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
{ "t": "members",  "roomId": "r_...", "members": [ { "id": "u_...", "nickname": "Alice" } ] }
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
{ "t": "server_owner_changed", "ownerId": "u_...", "ownerNickname": "Bob" }
{ "t": "join_request", "request": { ...room join request... } }
{ "t": "error",    "code": "FORBIDDEN", "message": "只能编辑自己发送的消息" }
```

- 事件会广播给房间内所有在线的成员连接（包括操作者自己的其他连接）。
- `read` / `members` / `member_joined` / `member_left` / `member_updated` / `room_updated` / `room_deleted`
  只发给该房间的在线成员；`presence` 上线/下线事件与 `server_owner_changed` 发给**所有在线连接**（全局）。
- `friend_request` 单播给在线的被申请者；`friend_update` 单播给申请方与被申请方双方（离线用户靠 REST 拉取）。
- `join_request` 单播给房间在线 creator/admin（申请 pending 时推送；离线管理员靠 `GET /rooms/:id/join-requests` 拉取）。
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
  "onlineList": [{ "id": "u_...", "nickname": "Alice" }]
}
```

`messages` 为当前持久化的消息总数（包含已软删除的），`storageBytes` 为数据目录占用（含附件）。
`users` 只统计活跃（未注销）账号，`deletedUsers` 为已注销账号数（软删除记录仍在 `users.json`）。
`onlineUsers` / `onlineList` 是实时在线状态（内存态，重启后从 0 开始）。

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
7. 覆盖**E2EE 存储**：`publicKey` 注册与查询（大小写不敏感 / 404 / 401 / null）、房间包裹密钥 PUT 合并与 epoch 推进、GET 只返回自己那份、非成员 403、非法 epoch/wrapped 400、消息 `enc` 与密文原样存取、编辑 `enc`、数据文件里只有密文、WS 广播透传 `enc`；
8. 覆盖**已读回执 / 在线状态**：上报已读与只增不减、`GET /reads` 覆盖全部成员、WS `read` 广播与 WS 上报、非成员 403、非法参数 400；两个 WS 上下线广播、`GET /presence`、`GET /rooms/:id/presence`、`admin/stats.onlineUsers/onlineList`、关闭连接后在线列表清空；
9. 覆盖**好友 / 备注 / 拉黑 / 改昵称**：申请（自己/不存在/重复/已是好友）、in/out 列表、非接收者 403、接受/拒绝、非好友不能建私聊、好友后可建私聊、备注设置/清除/超长/非好友 403/私有性、拉黑后好友申请 400 `BLOCKED`、发消息 403 `BLOCKED`、解除拉黑恢复、删除好友后私聊房间保留、改昵称后旧昵称不能登录/重名 409/历史 `senderName` 快照；
10. 覆盖**房间成员管理**：非成员不能加人、非好友 400、未知用户 404、重复 409、DM 不能加人、`GET /members` 含 online、房主 kick、非房主 kick 403、成员退出/重复退出、房主退出后房间保留、`memberCap` 满员 403 `ROOM_FULL`、WS `member_joined`/`member_left`/`members` 广播；
11. 覆盖**群/频道角色与权限矩阵**：默认权限（群可发言 / 频道仅管理员）、PATCH 名称描述权限、room_updated 广播、成员发言/置顶/邀请/改信息被权限位拒绝（403）、promote/demote + `member_updated` 广播、管理员越权提升 403、踢人/被踢访问 403、非房主删群 403、退群/重复退群、频道只读与管理员发言；
12. 覆盖**邀请链接与加入审批**：生成/预览/无效码 404/重置后旧码失效、直接加入、重复加入 409、审批群 pending/重复申请 409、审批前不可访问、普通成员看申请 403、approve 后成为成员并可发言、重复审批 409、reject 后仍非成员、非法 status 过滤 400、删群 + `room_deleted` 广播 + 房间从列表消失、DM 不支持 PATCH/邀请链接；
13. 覆盖**通话信令**：好友之间 offer/answer/ice/hangup/busy/reject 单播转发与 sdp/candidate 原样透传、同房间非好友可呼叫、目标离线 `call:unavailable`(offline)、非好友无共同房间 `CALL_NOT_ALLOWED`、目标不存在 `CALL_TARGET_NOT_FOUND`、缺 callId `BAD_CALL_FRAME`；
14. 覆盖**真机反馈**：频道/群重名创建与改名 409 `ROOM_NAME_TAKEN`（大小写不敏感、DM 不计）、房间搜索（字段/大小写/无结果/空关键词 400/未认证 401/只返回 channel/group）、语音消息 `kind=voice` + `durationMs`（原样存取/持久化/越界 400/缺字段 400/转发保留）、好友申请 WS `friend_request` 与接受/拒绝 `friend_update` 双方推送、转让服主（非 owner 403/不存在 404/自己 400/旧 owner 失去管理权/新 owner 可管理/WS `server_owner_changed`/还原）；
15. 覆盖**注销账号**：未认证 401、owner 未转让 409 `OWNER_MUST_TRANSFER`（转给他人后可注销）、密码错误 403、缺 password 400、软删除后旧 token 401/不能重复注销、presence 下线广播与 WS 断开、好友/拉黑/待处理申请清理、群成员 deleted=true 且昵称“已注销用户”、消息历史仍可读且 senderName 快照保留、昵称可重新注册（新 id）、针对已注销用户的好友申请/私聊/邀请/查询/转让服主 404 `USER_DELETED`、群主注销后群保留 + creatorId 墓碑 + creatorDeleted/creatorName、群主注销后普通成员仍可发言、`admin/stats` 的 `users/deletedUsers` 统计；
16. 覆盖**1.7.x 流式上传/限流/头像/能力协商/日志**：`/server/info` 的 `version/apiVersion/minClientVersion/features` 与旧字段兼容；`application/octet-stream` 流式上传、size/filename、下载内容一致；`Range: bytes=0-9`/`bytes=10-` 206 与 `Content-Range`、越界 416；声明超 10MB 的流式上传立即 413 `FILE_TOO_LARGE`；两个慢上传占满每用户并发后第三个 429 `TOO_MANY_UPLOADS` + `Retry-After`，且上传期间其它 HTTP 仍可用、槽位释放后可继续上传；`PUT /admin/settings {avatarId}` 成功/非图片 400 `INVALID_AVATAR`/不存在 400/非 owner 403，`/server/info` 同步 avatarId/avatarUrl；旧 base64 上传字段不变；错误 Content-Type 415；`GET /admin/logs` 容量 1000、含上传事件、脱敏 token/密码、非 owner 403、非法 lines 400；重启后头像与版本 1.8.0 保留；
17. 覆盖**按 roomId 加入/申请**：搜索定位→POST /rooms/:id/join 直接加入（status joined、成员包含自己、WS member_joined/members 广播）、重复 409、房间不存在 404、DM 400、满员 403、审批群 pending + 管理员 join_request 推送 + 重复申请 409 + 审批通过后成为成员/已成员再 join 409、join-request {roomId} 提交/推送/拒绝、code/roomId 同时或都不传 400、房间不存在 404、邀请码加入回归；
18. 停止服务器、把一条消息的时间改成 3 天前、以 `--retention-days 1` 重启，验证旧消息被清理而新消息保留；
19. 再以 `--retention-days 0` 重启验证设置/动态/好友/备注/拉黑/已读/昵称/房间角色与邀请码/头像持久化与 CLI 优先级，然后 `PUT retentionDays=1` 验证**设置修改后立即清理**；
20. 全部通过打印 `PASS: N 项断言全部通过` 并 exit 0，失败打印 `FAIL` 并 exit 1（临时目录会保留用于排查）。

## 已知限制

- **E2EE 是“服务器不读”的存储模型**：服务器只存公钥、per-recipient 包裹密钥和密文/`enc` 元数据，不校验、不解析、不做密钥分发编排。
  密钥的生成、包裹、分发、epoch 轮换、成员变更时的重分发全部由客户端负责。
- `forward` 复制文本/`kind`/`attachmentId`，但**不复制 `enc`**：密文与房间/epoch 绑定，转发应由客户端重新加密后再发送。
- 附件访问控制被简化为“任意登录用户可读”（没有上传者/房间成员校验）；没有缩略图、分片上传（客户端分片）、断点续传、病毒扫描；
  附件不参与保留期清理，服务器不会自动删除 `data/uploads/`。
- 并发上传限制（每用户 2 / 全局 8）是**单进程内存计数**，多实例部署不共享；429 的 `Retry-After` 固定 1 秒。
- 流式上传要求 `Content-Length`（不支持 chunked）；旧 base64 JSON 路径仍会整包读进内存（仅为 1.3/1.4 客户端兼容保留）。
- 下载 Range 只支持单段（不支持 multipart/byteranges），没有 ETag/If-Range 缓存协商。
- 服务器头像只是附件引用：附件被（未来的清理机制）删除后头像会 404；服务端不校验图片像素尺寸/格式，只校验 mime `image/*`。
- `GET /admin/logs` 是**进程内内存环形缓冲**（1000 条，重启清空），不是持久化审计日志；只保留最近事件、按行数截取。
- 动态是**全服务器可见**的简单时间线：只有 `limit`（没有游标分页）、没有点赞/评论/可见范围；
  删除是物理删除。动态 `text` 可以直接放 base64 密文，但没有 `enc` 元数据字段（如需 E2EE 动态元数据需另行扩展）。
- 设备按 `deviceId` 聚合：同一 `deviceId` 多次登录会产生多个会话，`DELETE /devices/:id` 会一起撤销；
  已撤销的会话记录保留（`revokedAt`，审计用），不物理删除。
- 没有 refresh token / 令牌过期机制；退出登录通过撤销当前设备实现。
- 邀请码是单一全局明文邀请码（存 `data/settings.json`，owner 可见），没有多邀请码/使用次数/过期时间。
- **明文兼容**：不带 `enc` 的消息仍按明文存储/传输；不要用公网明文部署存敏感内容。
  HTTP 8080 仅为过渡兼容保留，生产流量应使用 HTTPS 8443（自签证书 + 客户端锁定）。
- **证书是自签的**：没有公共 CA/域名，客户端通过内置证书 pinning 校验；证书轮换必须同步发新版 App，
  且自签名不会自动续期（当前证书 2031-10-25 到期）。服务端不做 OCSP/CRL 吊销检查。
- 只支持单进程、单机 JSON 文件存储；没有数据库、没有水平扩展。
- 没有通用请求速率限制、没有登录失败锁定（只有上传并发限制 429）。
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
- 已读回执只记录每用户每房间的 `lastSeq`，没有“已读人数/已读时间戳”等更细的统计。
- **注销是软删除**：`users.json` 保留带 `deletedAt` 的记录（消息/动态/附件/房间历史需要引用），不物理删除；
  昵称墓碑在重新注册前的这段时间里仍占用昵称索引（针对它的操作返回 `USER_DELETED`），重新注册后被新用户覆盖。
- 群主注销后房间保留但不自动改选群主：`creatorId` 为墓碑引用，creator 专属操作（promote/demote/删群）不再可用，
  admin 仍可按权限管理；如需继续管理请先由 admin 处理（没有“房主转让”接口）。
- 注销不删除该用户上传的附件与发出的动态（历史完整性），也不删除其 E2EE 房间密钥 blob；
  客户端应在注销后清除本地 token/资料与本地密钥。
- 房间与消息的删除是软删除（保留字段），消息保留期清理是物理删除；成员退出/被移除是直接改 `members`；
  删群会物理删除房间、消息文件与该房间加入申请（附件不删除）。
- 单连接广播为同步遍历，适合小规模（设计目标 ≤200 人）。
- 数据目录不做备份；直接拷贝 `server/data` 即可备份（JSON 原子写，通常不会半截）。
