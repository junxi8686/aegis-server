#!/usr/bin/env node
// Aegis Server（自托管聊天服务器，M1 MVP + 最终版扩展；零第三方依赖）。
//
// 启动：
//   node server/src/server.mjs
//   node server/src/server.mjs --port 9000 --data ./my-data --retention-days 7
//
// 只使用 Node 内置模块；数据以 JSON 原子写入 --data 指定的目录。
// REST 契约见 server/README.md。
//
// 本版本新增（相对 M1 明文 MVP）：
//   - 设备管理（设备列表 / 撤销单个设备 / 撤销其它设备，撤销后 token 立即 401）
//   - 附件上传下载（单文件 ≤10MB，存 data/uploads/，消息带 kind/attachmentId）
//   - 动态 / 帖子（POST/GET/PATCH/DELETE /posts）
//   - 服务器设置（owner 读写 name/memberCap/registration/inviteCode/retentionDays）
//   - E2EE 存储（publicKey、房间包裹密钥、消息 enc 元数据；服务器不解密任何内容）
//   - 已读回执（POST/GET /rooms/:id/read(s) + WS read 事件）
//   - 在线状态（WS presence 广播、GET /presence、admin/stats.onlineUsers/onlineList）
//   - 好友验证（friend-requests / friends / 备注；建私聊要求好友）
//   - 拉黑（blocks；被拉黑者发消息 403 BLOCKED）
//   - 昵称修改（PATCH /users/me）
//   - 房间成员管理（频道/群拉人、退出、房主移除、WS members 广播）
//   - 群/频道角色与权限（creator/admin/member + 6 个权限位、频道仅管理员发言）
//   - 邀请链接 / 加入审批 / 踢人 / 退群 / 删群
//   - 通话信令中继（call:offer/answer/ice/hangup/busy/reject；服务器不懂媒体）
//   - HTTPS/WSS 同时监听（--https-port/--tls-cert/--tls-key，HTTP 保留过渡）
//   - 1.5.0：房间名唯一、房间搜索、语音消息 durationMs、转让服主、好友申请 WS 推送
//   - 1.6.0：注销账号 DELETE /users/me（软删除/群主墓碑/已注销展示/404 USER_DELETED）
//   - 1.7.0：流式二进制上传/并发限流/Range 下载、服务器头像、版本能力协商、管理员日志
//   - 1.8.0：按 roomId 加入/申请房间（POST /rooms/:id/join、join-request 支持 roomId、管理员 join_request 推送）
//   - 1.9.0：用户资料（bio / avatarId / avatarUrl / online / lastSeenAt，PATCH /users/me 支持资料更新）
//   - 0.1.1：群管理对标 QQ（全服公告频道 / 群公告板 / 全员与单人禁言 / 撤回 2 分钟时限 /
//            @所有人 限频 / 房间级群主转让）
//   - 0.1.2：Telegram 式双模式（普通聊天/群/频道/DM = 服务器保管密钥、明文 text；
//            私密聊天 = 只允许 1:1 DM 的 e2ee，设备绑定，禁止转发/加人/转普通）
//   - 0.1.3：服务器生命周期（running/pending/closed，跑路关停 + 迁移信息）与紧急公告
//            （关停后只读：登录与历史可读，写操作 403 SERVER_CLOSED；关停计划自动发全服公告）
//   - 0.1.4：顺序数字 ID（uid）——注册顺序递增、全服唯一、永不变更、不接受客户端指定；
//            按 ID 找人 GET /users/by-uid/:uid、GET /users/me、POST /friend-requests/by-uid/:uid，
//            老数据按 createdAt 升序补号且幂等（号码不回收，墓碑也占号）
//   - 0.1.5：多设备同时在线 + 已读/草稿同步——每设备一个 token 且互不踢人，WS 按 deviceId
//            区分连接并给同账号全部连接推送；已读按设备上报、服务端取最大折叠成用户级
//            （reads 仍是用户级，明细在 deviceReads）；GET /devices 带 online，DELETE
//            /devices/:id 只断那一台的 WS；草稿 PUT/GET/DELETE /rooms/:id/draft（≤4000 字，
//            空串清除，GET /rooms 里带 draft{text,updatedAt}，跨设备后者覆盖）
//   - 0.1.6：设备迁移（换手机）——旧设备 POST /devices/migrate/start 拿 8 位一次性码
//            （5 分钟、绑定账号 + 发起设备），新设备 accept 后旧设备收到 WS migrate_request；
//            可选中转包 PUT/HEAD/GET /devices/migrate/:code/blob（≤200MB、?offset= 分块、
//            断点续传、服务器只存不透明字节），complete 后旧设备收到 migrate_done、码立即
//            失效并删包；错误码 MIGRATE_CODE_INVALID / MIGRATE_CODE_EXPIRED / MIGRATE_NOT_OWNER 等
//   - 0.1.7：用数字 ID 登录——POST /auth/login 新增 {identifier, password}（纯数字 ≤18 位按 uid 查、
//            其余按昵称；老 {nickname, password} 请求体语义不变）；失败统一 401 AUTH_FAILED
//            「账号或密码错误」不泄露账号是否存在；POST /auth/check {identifier} 登录页查号
//            （只回 exists/uid/nickname）；features 新增 login_by_uid
//   - 0.1.8：私密聊天密钥补发申请与截屏提示——WS `key_request`（房间存在 + 成员 + e2ee
//            才转发给房间**其他成员**，不落库、不回执、不发给申请人自己）；房间字段
//            `screenProtected`（e2ee 默认 true，随房间信息返回）+ PATCH
//            /rooms/:id/screen-protection（私密聊天双方可改，写 rooms.json 并广播
//            screen_protected / room_updated）；WS `screen_captured` 仅在保护关闭时转发
//            {roomId, fromUserId, at}，保护开启时 403 SCREEN_PROTECTED；features 新增
//            key_request_relay / screen_protected / screen_capture_notice
//   - 0.1.10：QQ 式群功能补齐——
//            A) 群文件/群相册：GET /rooms/:id/files?type=file|image|voice&cursor=&limit=
//               从带 attachmentId 的消息聚合（分页 50，seq 倒序游标），GET .../files/stats
//               给 {count,bytes,byType}；有 deleteMessages 权限可 DELETE .../files/:messageId
//               （**真删消息**：软删 deletedAt + WS deleted，附件字节不 GC，见 README）
//            B) 精华消息：GET（成员）/POST（creator/admin，重复设置幂等）/DELETE，
//               落 room.highlights（≤200 丢最旧）
//            C) 群名片：room.cards[userId]（≤32，空串清除），PUT /rooms/:id/members/me/card，
//               随成员列表 cardName 与消息 senderCardName 返回
//            D) 群投票：POST/GET /rooms/:id/polls、.../:pollId/vote（重复投票=改票）、
//               .../:pollId/close（creator/admin）；匿名不暴露投票人，到期读时判定为已结束；
//               落 room.polls（≤50 丢最旧）
//   - 0.1.11：私密聊天设备席位可转移（换设备后仍能看到历史）——
//            A) POST /rooms/:id/keys/rebind：把席位强制绑到当前设备并回完整密钥视图；
//               从别的设备抢过来时回 moved:true + previousDeviceId，并给旧设备推 WS
//               secret_seat_moved（旧设备离线则推不出，靠 deviceBound:false 兜底）；
//               当前设备已是席位 → moved:false（幂等）
//            B) GET /rooms/:id/keys：席位在别的设备且那台设备**不在线**时自动转移
//               （autoRebound:true）；原设备在线仍回空视图 + deviceBound:false（老行为）
//            C) 席位仍存在 room.e2eeDevices（rooms.json 落盘，重启保留）；
//               响应只**新增** autoRebound / moved / previousDeviceId，deviceBound /
//               deviceId / encryption 与 PUT /keys / keys/missing 语义一字未改
//   - 0.1.12+：通讯录「群邀请」——拉人仍是**直接加入**（POST /rooms/:id/members 当场
//            成为成员，不需要对方同意），另外给被邀请人留一条回执 + 推 WS `room_invite`：
//            GET /rooms/invites 返回 {items:[{type:'invite'|'join_request', roomId, roomName,
//            inviterName, createdAt, …}], count}（含待我审批的入群申请），
//            POST /rooms/invites/:inviteId/accept|reject（接受 = 留在群里，拒绝 = 退出该群）

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { EventEmitter } from 'node:events';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

import {
  Store,
  newId,
  nowIso,
  ROOM_PERMISSION_KEYS,
  DEFAULT_ROOM_PERMISSIONS,
  MAX_ROOM_CARD_NAME_LENGTH,
  MAX_ROOM_HIGHLIGHTS,
  MAX_ROOM_POLLS,
} from './store.mjs';
import { RingLogger } from './logger.mjs';
import { attachWebSocketServer } from './ws.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = path.resolve(__dirname, '..');

const APP_VERSION = '1.0';
// 版本/能力协商：apiVersion 为服务端协议版本（破兼容才升级），minClientVersion 为建议最低客户端版本。
// 1.9 只做**加法**（gzip/ETag/compact 列表/推送合并/带宽统计/版本字段），1.8 及更早客户端照旧可用；
// 真正会拒写的是 clientApiVersion < MIN_CLIENT_API_VERSION（回 426 CLIENT_UPGRADE_REQUIRED）。
const API_VERSION = '1.9';
/**
 * 客户端 App 版本下限（宁低勿高）：
 * 当前 App 线是 0.1.x（versionName `0.1`），0.1.x 全部支持；写成 1.3 会让每个
 * 0.1 客户端都被判定「太旧」并弹阻断式升级框——那是假阳性，所以按真实 App 线写。
 */
const MIN_CLIENT_VERSION = '0.1.0';
/** 客户端协议低于这个版本 → 读接口放行、写接口 426（1.3 = 客户端 VersionCompat.REQUIRED_API_VERSION）。 */
const MIN_CLIENT_API_VERSION = '1.3';
/** 推荐客户端版本（= 本服务端的版本；只是提示，不阻断）。 */
const RECOMMENDED_CLIENT_VERSION = APP_VERSION;
const SERVER_FEATURES = [
  'voice',
  'friend_ws',
  'transfer_owner',
  'room_search',
  'server_avatar',
  'upload_stream',
  'join_by_room_id',
  'read_receipts',
  'presence',
  'group_management',
  'call_signaling',
  'account_deletion',
  'https',
  'user_profile',
  // 0.1.1 群管理扩展
  'announcement_channel',
  'room_notice',
  'room_mute',
  // 禁言变更实时推送（WS `room_mute_updated`）：没有它时客户端要等发消息被 403
  // MUTED 才会去拉 `GET /rooms`，被禁言的人界面不会自己变。
  'room_mute_realtime',
  'recall_window',
  'mentions_all',
  'room_owner_transfer',
  // 0.1.2 Telegram 式双模式
  'server_side_keys',
  'secret_chat',
  'e2ee_device_binding',
  'encryption_immutable',
  // 0.1.3 服务器生命周期 + 紧急公告
  'server_lifecycle',
  'urgent_notice',
  'lifecycle_announcement',
  // 0.1.4 顺序数字 ID（uid）+ 按 ID 找人
  'user_uid',
  'user_lookup_by_uid',
  // 0.1.5 多设备同时在线 + 已读折叠 + 草稿同步
  'multi_device',
  'device_scoped_ws',
  'read_fold_max',
  'draft_sync',
  // 0.1.6 设备迁移（换手机）：迁移码 + 可选加密中转包（服务器不解析内容）
  'device_migration',
  'migrate_blob',
  'migrate_resumable',
  // 0.1.7 用数字 ID（uid）或昵称登录 + 登录页存在性检查
  'login_by_uid',
  // 0.1.8 私密聊天：密钥补发申请 / 截屏保护 / 截屏提示
  'key_request_relay',
  'screen_protected',
  'screen_capture_notice',
  // 0.1.9 低带宽优化 + 版本兼容
  'http_gzip',
  'etag_304',
  'compact_room_list',
  'ws_coalesce',
  'bandwidth_stats',
  'version_fields',
  'client_version_warnings',
  'client_upgrade_426',
  // 0.1.10 QQ 式群功能补齐
  'room_files',
  'room_file_stats',
  'room_highlights',
  'room_member_card',
  'room_polls',
  // 0.1.10 服务器级低带宽模式（服主开关）
  'low_bandwidth_mode',
  // 0.1.11 私密聊天设备席位可转移（换设备后仍能解开历史）
  'e2ee_seat_rebind',
  'e2ee_public_key_update',
  // 0.1.13 名片消息（结构化 kind=card + cardUserId）与按昵称找人（候选列表）
  'card_message',
  'user_search',
];

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_TEXT_LENGTH = 8000;
const MAX_NICKNAME_LENGTH = 32;
const MAX_BIO_LENGTH = 200;
const MAX_ROOM_NAME_LENGTH = 64;
const MAX_ROOM_DESCRIPTION_LENGTH = 500;
const MAX_VOICE_DURATION_MS = 300000;
const MIN_PASSWORD_LENGTH = 6;
const DEFAULT_MESSAGE_PAGE = 50;
const MAX_MESSAGE_PAGE = 200;
// ---- 0.1.10 QQ 式群功能（群文件 / 精华消息 / 群名片 / 群投票） -----------
/** 群文件列表固定页大小（游标分页，客户端不传 limit 时用它）。 */
const DEFAULT_ROOM_FILE_PAGE = 50;
/** 群文件列表页大小上限（传大了也按这个截断）。 */
const MAX_ROOM_FILE_PAGE = 200;
/** 群文件类型筛选的合法取值（不传 = 全部附件）。 */
const ROOM_FILE_TYPES = ['file', 'image', 'voice'];
/** 群投票：问题最大长度（按 code point 计）。 */
const MAX_POLL_QUESTION_LENGTH = 200;
/** 群投票：单个选项最大长度。 */
const MAX_POLL_OPTION_LENGTH = 80;
/** 群投票：选项个数下限 / 上限。 */
const MIN_POLL_OPTIONS = 2;
const MAX_POLL_OPTIONS = 10;
/** 群投票：有效期上限（小时）；不传 / 0 = 不限期。 */
const MAX_POLL_DURATION_HOURS = 720;
/** 群投票列表页大小（GET /polls 可选 ?limit=）。 */
const DEFAULT_POLL_PAGE = 50;
// ---- 0.1.10 服务器级「低带宽模式」（服主在设置里开，默认关） --------------
/** 低带宽模式下的 gzip 阈值：512B（普通模式仍是 1024B）。 */
const GZIP_MIN_BYTES_LOW_BANDWIDTH = 512;
/** 低带宽模式下消息/动态列表的默认页大小（普通模式 50）。 */
const LOW_BANDWIDTH_MESSAGE_PAGE = 30;
/** 低带宽模式下 WS 推送合并窗口：message 200ms / presence 2000ms / read 1000ms。 */
const COALESCE_WINDOW_MS_LOW_BANDWIDTH = {
  message: 200,
  presence: 2000,
  read: 1000,
};
// ---- 0.1.7 登录标识符 -------------------------------------------------------
/**
 * 登录标识符按「数字 ID（uid）」解析的最大位数：≤18 位纯数字按 uid 处理
 * （Number 安全整数范围内，超出的一律当昵称，避免精度丢失后误命中别人的号）。
 */
const MAX_LOGIN_UID_DIGITS = 18;
/** 登录标识符的「像 uid」判定：1..18 位纯数字（模块加载时算一次）。 */
const LOGIN_UID_PATTERN = new RegExp(`^\\d{1,${MAX_LOGIN_UID_DIGITS}}$`);

// ---- 0.1.1 群管理扩展 -------------------------------------------------------
/** 全服公告频道固定 id（服务器初始化自动创建，名称由 store 层固定为“全服公告”）。 */
const ANNOUNCEMENT_ROOM_ID = 'room_announcement';
/** 群公告板正文上限（字符）。 */
const MAX_NOTICE_TEXT_LENGTH = 2000;
/** 普通成员撤回自己消息的时间窗（毫秒）：2 分钟。 */
const RECALL_WINDOW_MS = 2 * 60 * 1000;
/** @所有人：每人每小时次数上限与统计窗口。 */
const MENTIONS_ALL_LIMIT = 3;
const MENTIONS_ALL_WINDOW_MS = 60 * 60 * 1000;
/** 单人禁言时长上限（分钟）：1 年。0 = 解除。 */
const MAX_MUTE_MINUTES = 525600;
/** 全服公告发布人（announcementPosters）上限。 */
const MAX_ANNOUNCEMENT_POSTERS = 50;

// ---- 0.1.5 多设备同时在线 / 已读折叠 / 草稿同步 -----------------------------
/** 草稿正文上限（字符）：任务约定 ≤4000，空串等于清除。 */
const MAX_DRAFT_LENGTH = 4000;

// ---- 0.1.8 私密聊天：密钥补发申请 / 截屏提示 -------------------------------
/**
 * `key_request.epoch` 的合理性上限：epoch 由客户端维护，服务端只做范围校验，
 * 不解析也不落库（超过这个值的帧按 400 INVALID_PARAMETER 拒绝）。
 */
const MAX_KEY_REQUEST_EPOCH = 1_000_000;
/** `screen_captured.at` 的长度上限（ISO 时间串，防止客户端塞超长内容）。 */
const MAX_SCREEN_CAPTURED_AT_LENGTH = 64;

// ---- 0.1.6 设备迁移（换手机） ----------------------------------------------
/** 迁移码长度（位）。 */
const MIGRATE_CODE_LENGTH = 8;
/** 迁移码默认有效期（秒）：5 分钟。 */
const DEFAULT_MIGRATE_TTL_SECONDS = 300;
/** 迁移码有效期上限（秒）：1 小时（--migrate-ttl 只用于自测，别配成天）。 */
const MAX_MIGRATE_TTL_SECONDS = 3600;
/**
 * 「已接管」之后的迁移窗口（毫秒）：新设备接管后要上传/下载最多 200MB 中转包，
 * 5 分钟肯定不够，所以接管那一刻另算一个 2 小时窗口；过期同样是 MIGRATE_CODE_EXPIRED。
 */
const MIGRATE_SESSION_TTL_MS = 2 * 60 * 60 * 1000;
/** 中转包大小上限：200MB（任务约定）。 */
const MAX_MIGRATE_BLOB_BYTES = 200 * 1024 * 1024;

// ---- 0.1.3 服务器生命周期（关停/跑路）与紧急公告 ---------------------------
/** 生命周期状态：运行中 / 已排期关停 / 已关停。 */
const LIFECYCLE_STATES = ['running', 'pending', 'closed'];
/** 服主留言上限（字符）。 */
const MAX_LIFECYCLE_NOTE_LENGTH = 500;
/** 迁移信息：新服务器名称 / 地址 / 证书指纹上限。 */
const MAX_MIGRATE_NAME_LENGTH = 64;
const MAX_MIGRATE_URL_LENGTH = 512;
const MAX_MIGRATE_FINGERPRINT_LENGTH = 256;
/** 紧急公告正文上限（字符），与 spec 的 ≤500 一致。 */
const MAX_URGENT_NOTICE_LENGTH = 500;
/** 紧急公告默认有效期（小时）：不传 ttlHours 时 24 小时后自动失效。 */
const DEFAULT_URGENT_TTL_HOURS = 24;
/** ttlHours 上限（1 年）；0 / null 表示不自动失效。 */
const MAX_URGENT_TTL_HOURS = 24 * 365;
/**
 * 关停（closed）后仍然放行的写接口：
 * - 登录（已有账号仍要能登录读历史）
 * - 服主生命周期管理（否则关停后无法取消/延长）
 * - 服主紧急公告（关停后仍要能发“真的停了/迁移到哪”）
 * - 已读上报（读行为的一部分，不算内容写入）
 * 其余写操作一律 403 SERVER_CLOSED（注册也随之关闭）。
 */
const CLOSED_ALLOWED_ROUTES = [
  ['POST', /^\/api\/v1\/auth\/login$/],
  // 0.1.7：登录页一进来就问「这个 ID 存在吗」，关停后也放行（只读、不写任何数据）。
  ['POST', /^\/api\/v1\/auth\/check$/],
  ['PUT', /^\/api\/v1\/admin\/lifecycle$/],
  ['POST', /^\/api\/v1\/admin\/lifecycle\/cancel$/],
  ['POST', /^\/api\/v1\/admin\/urgent-notice$/],
  ['DELETE', /^\/api\/v1\/admin\/urgent-notice$/],
  ['POST', /^\/api\/v1\/rooms\/[^/]+\/read$/],
  ['POST', /^\/api\/v1\/rooms\/[^/]+\/notice\/read$/],
];
/** 关停后仍然放行的 WS 帧（心跳 / 已读上报）；其余写帧一律 SERVER_CLOSED。 */
const WS_ALLOWED_WHEN_CLOSED = new Set(['ping', 'read']);

/**
 * 0.1.9：这些 WS 帧算「写」——协议过旧（clientApiVersion < MIN_CLIENT_API_VERSION）的
 * 连接发它们会被拒（426 CLIENT_UPGRADE_REQUIRED），与 HTTP 写接口同一把尺子。
 * 已读（read）与通话信令（call:*）不算写：它们不改聊天内容，老客户端照旧可用。
 */
const WS_WRITE_FRAMES = new Set(['send', 'edit', 'delete', 'pin', 'forward', 'draft']);

// 并发上传限制 / 超时 / 慢请求日志阈值。
const UPLOAD_MAX_PER_USER = 2;
const UPLOAD_MAX_GLOBAL = 8;
const UPLOAD_SOCKET_TIMEOUT_MS = 120000;
const SERVER_REQUEST_TIMEOUT_MS = 120000;
const SERVER_HEADERS_TIMEOUT_MS = 30000;
const SERVER_KEEPALIVE_TIMEOUT_MS = 65000;
const SLOW_REQUEST_LOG_MS = 2000;
const MAX_LOG_LINES = 1000;
const DEFAULT_LOG_LINES = 200;

/** 环形内存日志（GET /admin/logs 读取，容量 1000）。 */
const serverLog = new RingLogger(MAX_LOG_LINES);

/** @所有人 限频：userId -> 最近一次发送时间戳数组（毫秒，只存内存）。 */
const mentionsAllUsage = new Map();

/** 上传并发计数：每用户 + 全局。 */
const activeUploadsByUser = new Map();
let activeUploadsGlobal = 0;

function acquireUploadSlot(userId) {
  const key = String(userId);
  const usedByUser = activeUploadsByUser.get(key) || 0;
  if (activeUploadsGlobal >= UPLOAD_MAX_GLOBAL || usedByUser >= UPLOAD_MAX_PER_USER) {
    return false;
  }
  activeUploadsByUser.set(key, usedByUser + 1);
  activeUploadsGlobal += 1;
  return true;
}

function releaseUploadSlot(userId) {
  const key = String(userId);
  const usedByUser = activeUploadsByUser.get(key) || 0;
  if (usedByUser <= 1) activeUploadsByUser.delete(key);
  else activeUploadsByUser.set(key, usedByUser - 1);
  activeUploadsGlobal = Math.max(0, activeUploadsGlobal - 1);
}

// 好友申请留言 / 好友备注 / presence 批量查询上限。
const MAX_FRIEND_MESSAGE_LENGTH = 200;
const MAX_FRIEND_REMARK_LENGTH = 32;
const MAX_PRESENCE_IDS = 200;

// 房间加入申请留言 / 通话信令大小上限。
const MAX_JOIN_MESSAGE_LENGTH = 200;
const MAX_CALL_ID_LENGTH = 128;
const MAX_CALL_SDP_LENGTH = 64 * 1024;
const MAX_CALL_CANDIDATE_JSON_LENGTH = 8 * 1024;
const MAX_CALL_PAYLOAD_JSON_LENGTH = 128 * 1024;

// 附件：单文件 ≤10MB；上传请求体是 base64 + JSON，需要单独放宽读体上限。
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_UPLOAD_REQUEST_BYTES = Math.ceil(MAX_UPLOAD_BYTES / 3) * 4 + 1024 * 1024;
const MAX_UPLOAD_FILENAME_LENGTH = 255;
const MAX_MIME_LENGTH = 128;

// 设备 / 设置 / E2EE 校验上限。
const MAX_DEVICE_ID_LENGTH = 128;
const MAX_DEVICE_NAME_LENGTH = 64;
const MAX_SERVER_NAME_LENGTH = 64;
const MAX_INVITE_CODE_LENGTH = 128;
const MAX_PUBLIC_KEY_LENGTH = 16 * 1024;
const MAX_WRAPPED_KEY_LENGTH = 16 * 1024;
const MAX_ENC_JSON_LENGTH = 1024;
/**
 * 私密聊天（e2ee）的信封上限：`enc` / `att` 里装的是客户端加密后的内容，
 * 8000 字符明文 base64 后 ~11KB，这里给到 32KB（server 模式的元数据仍是 1KB）。
 */
const MAX_E2EE_ENVELOPE_JSON_LENGTH = 32 * 1024;
const MAX_KEY_EPOCH = 1000000;
/** 一次 PUT /rooms/:id/keys 最多补发多少个 epoch（历史补发用）。 */
const MAX_KEY_EPOCHS_PER_SUBMIT = 64;

const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const SCRYPT_KEY_LENGTH = 64;

/** @type {any} */
let config = null;
/** @type {Store} */
let store = null;
/** @type {import('./ws.mjs').attachWebSocketServer extends (...args:any)=>infer T ? T : any} */
let wss = null;

/** 在线状态：userId -> 当前 WebSocket 连接数（只存在内存，重启后清零）。 */
const presence = new Map();

function isUserOnline(userId) {
  return presence.has(String(userId));
}

function onlineUserIds() {
  return [...presence.keys()];
}

class HttpError extends Error {
  constructor(status, code, message, headers = null, extra = null) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.headers = headers && typeof headers === 'object' ? headers : null;
    // extra 会合并进 error 对象（如 MUTED 的 retryAfterSeconds）；只增字段，不改旧结构。
    this.extra = extra && typeof extra === 'object' ? extra : null;
  }
}

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 0.1.9 低带宽优化：gzip / ETag 条件请求 / 带宽计数
// ---------------------------------------------------------------------------

/** 只压缩大于该阈值的 JSON（更小的响应加 gzip 头后可能更大，还白费 CPU）。 */
const GZIP_MIN_BYTES = 1024;

/**
 * 带宽计数（**只存在内存**，进程重启清零；`GET /admin/stats` 的 `bandwidth` 读它）。
 *
 * - `bytesOut`：服务端写出去的响应体字节（HTTP 压缩后的大小 + WS 帧）；
 * - `bytesIn`：服务端收到的请求体字节（含流式上传的原始字节）；
 * - `wsFrames`：成功写出的 WS 文本帧数量；
 * - `since`：本次进程启动时间（`bytes*Today` 同口径，见 /admin/stats）。
 *
 * 只做累加、不按日期滚动：重启即归零，所以「今天」= 「自 since 起」。
 */
const bandwidth = {
  since: nowIso(),
  bytesOut: 0,
  bytesIn: 0,
  wsFrames: 0,
  requests: 0,
  notModified: 0,
  /** gzip 省下来的字节数（未压缩大小 - 压缩后大小），用于证明压缩真的生效。 */
  gzipSavedBytes: 0,
  /** WS 合并帧省下来的帧数（多条合并成 1 帧时 +1）。 */
  coalescedFrames: 0,
};

function countBytesOut(bytes) {
  const value = Number(bytes);
  if (Number.isFinite(value) && value > 0) bandwidth.bytesOut += value;
}

function countBytesIn(bytes) {
  const value = Number(bytes);
  if (Number.isFinite(value) && value > 0) bandwidth.bytesIn += value;
}

/** `GET /admin/stats` 的 bandwidth 段（只新增字段，不动 stats 既有结构）。 */
function bandwidthStats() {
  return {
    bytesOut: bandwidth.bytesOut,
    bytesIn: bandwidth.bytesIn,
    wsFrames: bandwidth.wsFrames,
    since: bandwidth.since,
    // 兼容 task-47 原始字段名（与上面同口径：自 since 起累计，重启清零）。
    bytesOutToday: bandwidth.bytesOut,
    bytesInToday: bandwidth.bytesIn,
    requests: bandwidth.requests,
    notModified: bandwidth.notModified,
    gzipSavedBytes: bandwidth.gzipSavedBytes,
    coalescedFrames: bandwidth.coalescedFrames,
    uptimeSeconds: Math.round(process.uptime()),
  };
}

/**
 * Accept-Encoding 里是否接受 gzip（忽略 q=0 与 gzip;q=0.0）。
 * 不认 `br`/`deflate`：只压缩 gzip，客户端不支持就发明文。
 */
function acceptsGzip(req) {
  const header = req && req.headers ? req.headers['accept-encoding'] : null;
  if (!header) return false;
  for (const part of String(header).split(',')) {
    const pieces = part.trim().split(';');
    const name = String(pieces[0] || '').trim().toLowerCase();
    if (name !== 'gzip' && name !== 'x-gzip' && name !== '*') continue;
    let quality = 1;
    for (const param of pieces.slice(1)) {
      const match = /^\s*q\s*=\s*([0-9.]+)\s*$/i.exec(param);
      if (match) quality = Number(match[1]);
    }
    if (Number.isFinite(quality) && quality > 0) return true;
  }
  return false;
}

/**
 * ETag 不参与哈希的「秒级抖动」字段：
 *
 * - `lastSeenAt`：每次请求都会被 touchSession 刷新，同一个人轮询一次就会让别人的
 *   会话列表 ETag 失效——那 ETag 永远命不中，等于没做。它是弱校验（W/），
 *   语义是「列表结构/内容没变」，`lastSeenAt` 这种展示用时间戳不参与。
 * - `online` 参与哈希：上下线是真实状态变化，就该让缓存失效。
 */
const ETAG_VOLATILE_KEYS = new Set(['lastSeenAt']);

/** ETag 的哈希种子：JSON 序列化时丢掉抖动字段（不影响真正返回的 body）。 */
function etagSeedOf(body) {
  return Buffer.from(
    JSON.stringify(body, (key, value) => (ETAG_VOLATILE_KEYS.has(key) ? undefined : value)),
    'utf8',
  );
}

/** 弱 ETag：内容 sha1 → `W/"<base64url>"`；同一份 JSON 字节永远同一个值。 */
function weakEtagOf(data) {
  return `W/"${crypto.createHash('sha1').update(data).digest('base64url')}"`;
}

/** If-None-Match 是否命中（支持 W/"..."、裸 "..."、逗号分隔与 *）。 */
function etagMatches(header, etag) {
  if (!header || !etag) return false;
  const target = String(etag).replace(/^W\//, '').trim();
  for (const raw of String(header).split(',')) {
    const item = raw.trim();
    if (!item) continue;
    if (item === '*') return true;
    if (item.replace(/^W\//, '').trim() === target) return true;
  }
  return false;
}

/**
 * 统一的 JSON 响应写出（0.1.9）：
 *
 * - **gzip**：`Accept-Encoding` 含 gzip 且内容 >1KB → `zlib.gzipSync`，设 `Content-Encoding: gzip`
 *   与正确的 `Content-Length`；HEAD 不压，304 不带体；
 * - **ETag/304**：`options.etag=true` 的接口（GET /rooms、/rooms/:id/messages、/server/info、
 *   /users/me）返回内容哈希 ETag；`If-None-Match` 命中 → **304 空体**（仍带 ETag 与 Vary）；
 * - **Vary: Accept-Encoding**：JSON 响应可能因压缩而变化，统一声明；
 * - 附件上传/下载走 `sendBuffer` / `stream.pipe`，**不经过这里**（绝不压缩、不算 ETag）；
 * - 带宽计数：按实际写出的字节数累加（压缩后的大小）。
 */
function writeJsonResponse(req, res, status, body, extraHeaders = null, options = {}) {
  const data = Buffer.from(JSON.stringify(body), 'utf8');
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...(extraHeaders || {}),
  };
  const isHead = Boolean(req && req.method === 'HEAD');
  const canCompress = !isHead && options.compress !== false;
  let etag = null;
  if (options.etag) {
    etag = weakEtagOf(etagSeedOf(body));
    headers.ETag = etag;
    // 带 ETag 的只读接口：允许客户端存副本自己用 If-None-Match 问（不与他人共享缓存）。
    headers['Cache-Control'] = 'private, no-cache';
  }
  if (canCompress || etag) headers.Vary = 'Accept-Encoding';
  if (etag && req && etagMatches(req.headers['if-none-match'], etag)) {
    bandwidth.notModified += 1;
    // 304 必须没有 body：不带 Content-Length / Content-Encoding，但仍回 ETag 与 Vary。
    res.writeHead(304, headers);
    res.end();
    return;
  }
  let payload = data;
  // 0.1.10：低带宽模式把压缩阈值从 1024B 降到 512B（更小的响应也压）。
  const gzipMinBytes = isLowBandwidthMode() ? GZIP_MIN_BYTES_LOW_BANDWIDTH : GZIP_MIN_BYTES;
  if (canCompress && data.length > gzipMinBytes && acceptsGzip(req)) {
    payload = zlib.gzipSync(data);
    headers['Content-Encoding'] = 'gzip';
    bandwidth.gzipSavedBytes += Math.max(0, data.length - payload.length);
  }
  headers['Content-Length'] = payload.length;
  bandwidth.requests += 1;
  res.writeHead(status, headers);
  if (isHead) res.end();
  else res.end(payload);
  countBytesOut(payload.length);
}

function sendJson(res, status, body, extraHeaders = null) {
  // 没有 req 的场景（错误响应、启动期兜底）：明文、不压、不算 ETag。
  writeJsonResponse(null, res, status, body, extraHeaders, { compress: false });
}

function sendError(res, err) {
  if (res.headersSent) {
    try {
      res.end();
    } catch {
      // ignore
    }
    return;
  }
  sendJson(
    res,
    err.status || 500,
    {
      error: {
        code: err.code || 'INTERNAL',
        message: err.message || '服务器内部错误',
        ...(err.extra && typeof err.extra === 'object' ? err.extra : {}),
      },
    },
    err.headers || null,
  );
}

/** 直接发送二进制响应（附件下载用；**不压缩、不加 ETag**）。 */
function sendBuffer(res, status, data, headers = {}) {
  res.writeHead(status, {
    'Content-Length': data.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(data);
  countBytesOut(data.length);
}

async function unlinkQuietly(filePath) {
  if (!filePath) return;
  try {
    await fs.promises.unlink(filePath);
  } catch {
    // 文件不存在或已被清理，忽略。
  }
}

/**
 * 解析 HTTP Range 头（只支持单段 bytes）。
 * 返回 {start,end} / null（无法满足 → 416）；
 * 无 Range 头时由调用方走整体下载。
 */
function parseByteRange(header, totalSize) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return null;
  let start;
  let end;
  if (!rawStart) {
    // bytes=-N：最后 N 字节
    const suffix = Number(rawEnd);
    if (!Number.isInteger(suffix) || suffix <= 0) return null;
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : totalSize - 1;
    if (!Number.isInteger(start) || !Number.isInteger(end)) return null;
    if (start > end) return null;
    end = Math.min(end, totalSize - 1);
  }
  if (start < 0 || start >= totalSize || end < start) return null;
  return { start, end };
}

/** 上传超限时立即回 413 并断开连接（不把超大 body 读进内存）。 */
function rejectUploadTooLarge(req, res, declared) {
  const body = Buffer.from(
    JSON.stringify({
      error: {
        code: 'FILE_TOO_LARGE',
        message: `附件最大 ${MAX_UPLOAD_BYTES} 字节（收到声明 ${declared} 字节）`,
      },
    }),
    'utf8',
  );
  res.writeHead(413, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    Connection: 'close',
    'Cache-Control': 'no-store',
  });
  res.end(body);
  // 响应刷出后立即断开，避免继续接收超大文件占用带宽/内存。
  res.on('finish', () => {
    try {
      req.destroy();
    } catch {
      // ignore
    }
  });
}

function readBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      countBytesIn(chunk.length);
      if (size > maxBytes) {
        reject(new HttpError(413, 'PAYLOAD_TOO_LARGE', '请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) return resolve({});
      try {
        const parsed = JSON.parse(text);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(new HttpError(400, 'BAD_JSON', '请求体必须是 JSON 对象'));
        }
        resolve(parsed);
      } catch {
        reject(new HttpError(400, 'BAD_JSON', '请求体不是合法的 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function scryptAsync(password, salt, keyLength) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keyLength, SCRYPT_OPTIONS, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scryptAsync(String(password), salt, SCRYPT_KEY_LENGTH);
  const params = SCRYPT_OPTIONS;
  return `scrypt$${params.N}$${params.r}$${params.p}$${salt.toString('hex')}$${key.toString('hex')}`;
}

async function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, saltHex, hashHex] = parts;
  const expected = Buffer.from(hashHex, 'hex');
  if (expected.length === 0) return false;
  try {
    const key = await scryptAsync(String(password), Buffer.from(saltHex, 'hex'), expected.length);
    return key.length === expected.length && crypto.timingSafeEqual(key, expected);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 校验 / 权限
// ---------------------------------------------------------------------------

function normalizeNickname(value) {
  if (typeof value !== 'string') {
    throw new HttpError(400, 'INVALID_NICKNAME', 'nickname 必须是字符串');
  }
  const nickname = value.trim();
  if (!nickname) throw new HttpError(400, 'INVALID_NICKNAME', '昵称不能为空');
  if ([...nickname].length > MAX_NICKNAME_LENGTH) {
    throw new HttpError(400, 'INVALID_NICKNAME', `昵称最长 ${MAX_NICKNAME_LENGTH} 个字符`);
  }
  if (/[\u0000-\u001f\u007f]/.test(nickname)) {
    throw new HttpError(400, 'INVALID_NICKNAME', '昵称包含控制字符');
  }
  return nickname;
}

/** 个人简介（bio）：字符串，≤200 个字符（按 Unicode 码点计），允许换行；原样存储。 */
function normalizeBio(value) {
  if (typeof value !== 'string') {
    throw new HttpError(400, 'INVALID_PARAMETER', 'bio 必须是字符串');
  }
  if ([...value].length > MAX_BIO_LENGTH) {
    throw new HttpError(400, 'INVALID_PARAMETER', `bio 最长 ${MAX_BIO_LENGTH} 个字符`);
  }
  return value;
}

function normalizePassword(value) {
  if (typeof value !== 'string' || value.length < MIN_PASSWORD_LENGTH) {
    throw new HttpError(400, 'PASSWORD_TOO_SHORT', `密码至少 ${MIN_PASSWORD_LENGTH} 位`);
  }
  if (value.length > 256) {
    throw new HttpError(400, 'INVALID_PARAMETER', '密码过长');
  }
  return value;
}

/** 登录标识符原始值：必须是非空字符串（数字 ID 的 0 前缀与空格由判定时处理）。 */
function normalizeLoginIdentifier(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new HttpError(400, 'INVALID_PARAMETER', '需要 identifier（数字 ID 或昵称）');
  }
  return value.trim();
}

/**
 * 0.1.7 登录/查号唯一的判定入口：
 * - 纯数字且 ≤18 位 → **先按 uid**（`findUserByUid`，含已注销墓碑，调用方判断 deletedAt）；
 * - 该号码没有对应账号时才回落到同名的纯数字昵称（老用户用纯数字昵称仍能登录）；
 * - 非纯数字（含超长数字）→ 按昵称（trim、不区分大小写，与 0.1.6 完全一致）。
 * 老请求体 `{nickname, password}` **不走这里**，仍只按昵称查，旧客户端语义一个字都不变。
 * @returns {object|null} store 里的 user 记录
 */
function findUserByLoginIdentifier(identifier) {
  const value = String(identifier).trim();
  if (LOGIN_UID_PATTERN.test(value)) {
    const byUid = store.findUserByUid(value);
    if (byUid) return byUid;
  }
  return store.findUserByNickname(value);
}

function normalizeRoomName(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'name 必须是非空字符串');
  }
  const name = value.trim();
  if ([...name].length > MAX_ROOM_NAME_LENGTH) {
    throw new HttpError(400, 'INVALID_PARAMETER', `房间名最长 ${MAX_ROOM_NAME_LENGTH} 个字符`);
  }
  return name;
}

function normalizeRoomDescription(value) {
  if (typeof value !== 'string') {
    throw new HttpError(400, 'INVALID_PARAMETER', 'description 必须是字符串');
  }
  const description = value.trim();
  if ([...description].length > MAX_ROOM_DESCRIPTION_LENGTH) {
    throw new HttpError(400, 'INVALID_PARAMETER', `房间描述最长 ${MAX_ROOM_DESCRIPTION_LENGTH} 个字符`);
  }
  if (/[\u0000-\u001f\u007f]/.test(description)) {
    throw new HttpError(400, 'INVALID_PARAMETER', '房间描述包含控制字符');
  }
  return description;
}

/** 只校验并返回 body 中出现的权限位（未出现的沿用房间现有值）。 */
function normalizeRoomPermissionsPatch(value) {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'defaultPermissions 必须是对象');
  }
  const patch = {};
  for (const key of Object.keys(value)) {
    if (!ROOM_PERMISSION_KEYS.includes(key)) {
      throw new HttpError(400, 'INVALID_PARAMETER', `未知权限位: ${key}`);
    }
    if (typeof value[key] !== 'boolean') {
      throw new HttpError(400, 'INVALID_PARAMETER', `权限位 ${key} 必须是布尔值`);
    }
    patch[key] = value[key];
  }
  return patch;
}

function normalizeJoinApproval(value) {
  if (typeof value !== 'boolean') {
    throw new HttpError(400, 'INVALID_PARAMETER', 'joinApproval 必须是布尔值');
  }
  return value;
}

function normalizeJoinMessage(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new HttpError(400, 'INVALID_PARAMETER', 'message 必须是字符串');
  }
  const message = value.trim();
  if (!message) return null;
  if ([...message].length > MAX_JOIN_MESSAGE_LENGTH) {
    throw new HttpError(400, 'INVALID_PARAMETER', `申请留言最长 ${MAX_JOIN_MESSAGE_LENGTH} 个字符`);
  }
  if (/[\u0000-\u001f\u007f]/.test(message)) {
    throw new HttpError(400, 'INVALID_PARAMETER', '申请留言包含控制字符');
  }
  return message;
}

function normalizeInviteCodeParam(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new HttpError(400, 'INVALID_PARAMETER', '需要邀请码 code');
  }
  const code = value.trim();
  if (code.length > 128) throw new HttpError(400, 'INVALID_PARAMETER', '邀请码过长');
  return code;
}

function normalizeText(value, allowEmpty = false) {
  if ((value === undefined || value === null) && allowEmpty) return '';
  if (typeof value !== 'string') {
    throw new HttpError(400, 'INVALID_PARAMETER', 'text 必须是字符串');
  }
  if (!value.trim() && !allowEmpty) {
    throw new HttpError(400, 'INVALID_PARAMETER', '消息内容不能为空');
  }
  if ([...value].length > MAX_TEXT_LENGTH) {
    throw new HttpError(400, 'MESSAGE_TOO_LONG', `消息最长 ${MAX_TEXT_LENGTH} 个字符`);
  }
  return value;
}

function normalizeClientMsgId(value) {
  if (value === undefined || value === null || value === '') return null;
  const id = String(value);
  if (id.length > 128) throw new HttpError(400, 'INVALID_PARAMETER', 'clientMsgId 过长');
  return id;
}

// ---- 群管理扩展（0.1.1）：公告板 / 禁言 / @所有人 ----

/** 群公告正文：字符串（允许空 = 清除公告），≤2000 字符，允许换行/制表符。 */
function normalizeNoticeText(value) {
  if (value === undefined || value === null) {
    throw new HttpError(400, 'INVALID_PARAMETER', '需要 text（空字符串表示清除公告）');
  }
  if (typeof value !== 'string') {
    throw new HttpError(400, 'INVALID_PARAMETER', 'text 必须是字符串');
  }
  if ([...value].length > MAX_NOTICE_TEXT_LENGTH) {
    throw new HttpError(400, 'INVALID_PARAMETER', `公告最长 ${MAX_NOTICE_TEXT_LENGTH} 个字符`);
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) {
    throw new HttpError(400, 'INVALID_PARAMETER', '公告包含控制字符');
  }
  return value;
}

function normalizeMuteAll(value) {
  if (typeof value !== 'boolean') {
    throw new HttpError(400, 'INVALID_PARAMETER', 'muteAll 必须是布尔值');
  }
  return value;
}

/** 全员禁言到期时间：null/"" 表示不设到期（一直禁言直到手动解除）；否则必须是合法 ISO 时间。 */
function normalizeMuteAllUntil(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new HttpError(400, 'INVALID_PARAMETER', 'muteAllUntil 必须是 ISO 时间字符串或 null');
  }
  const iso = value.trim();
  if (!iso || !Number.isFinite(Date.parse(iso))) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'muteAllUntil 不是合法时间');
  }
  return new Date(Date.parse(iso)).toISOString();
}

/** 单人禁言时长（分钟）：0 = 解除；1 ~ 525600（1 年）。 */
function normalizeMuteDurationMinutes(value) {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'durationMinutes 必须是整数（0 = 解除）');
  }
  if (value < 0 || value > MAX_MUTE_MINUTES) {
    throw new HttpError(
      400,
      'INVALID_PARAMETER',
      `durationMinutes 必须在 0~${MAX_MUTE_MINUTES} 之间（0 = 解除）`,
    );
  }
  return value;
}

/** 消息里的 mentionsAll：缺省 = false，只接受布尔值。 */
function normalizeMentionsAll(value) {
  if (value === undefined || value === null) return false;
  if (typeof value !== 'boolean') {
    throw new HttpError(400, 'INVALID_PARAMETER', 'mentionsAll 必须是布尔值');
  }
  return value;
}

/** 全服公告发布人列表（userId 数组，去重，自动包含服主；最多 50 人）。 */
function normalizeAnnouncementPosters(value) {
  if (!Array.isArray(value)) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'posters 必须是 userId 数组');
  }
  const ids = [];
  for (const raw of value) {
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new HttpError(400, 'INVALID_PARAMETER', 'posters 里的每一项必须是 userId');
    }
    const user = store.getUser(raw.trim());
    if (!user || user.deletedAt) {
      throw new HttpError(400, 'INVALID_PARAMETER', `posters 中的用户不存在: ${raw}`);
    }
    if (!ids.includes(user.id)) ids.push(user.id);
  }
  if (ids.length > MAX_ANNOUNCEMENT_POSTERS) {
    throw new HttpError(400, 'INVALID_PARAMETER', `发布人最多 ${MAX_ANNOUNCEMENT_POSTERS} 人`);
  }
  return ids;
}

/** 成员定位参数：优先按 userId，其次兼容昵称（客户端契约是 userId）。 */
function resolveRoomMemberTarget(raw) {
  const value = String(raw || '').trim();
  if (!value) throw new HttpError(400, 'INVALID_PARAMETER', '需要 userId');
  const byId = store.getUser(value);
  if (byId) return byId;
  return store.findUserByNickname(value) || null;
}

// ---- 好友 / 拉黑 / presence ----

function normalizeFriendMessage(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new HttpError(400, 'INVALID_PARAMETER', 'message 必须是字符串');
  }
  const message = value.trim();
  if (!message) return null;
  if ([...message].length > MAX_FRIEND_MESSAGE_LENGTH) {
    throw new HttpError(400, 'INVALID_PARAMETER', `好友申请留言最长 ${MAX_FRIEND_MESSAGE_LENGTH} 个字符`);
  }
  if (/[\u0000-\u001f\u007f]/.test(message)) {
    throw new HttpError(400, 'INVALID_PARAMETER', '好友申请留言包含控制字符');
  }
  return message;
}

function parseReadLastSeq(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'lastSeq 必须是非负整数');
  }
  return value;
}

/**
 * 草稿正文（0.1.5）：≤4000 字符；空串 / 纯空白 = 清除。
 * 不 trim 正文本身（用户打了一半的换行/缩进要保留），只 trim 用于判空。
 */
function normalizeDraftText(value) {
  if (value === undefined || value === null) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'text 必须是字符串');
  }
  if (typeof value !== 'string') {
    throw new HttpError(400, 'INVALID_PARAMETER', 'text 必须是字符串');
  }
  if ([...value].length > MAX_DRAFT_LENGTH) {
    throw new HttpError(400, 'INVALID_PARAMETER', `草稿最长 ${MAX_DRAFT_LENGTH} 个字符`);
  }
  if (value.trim() === '') return '';
  return value;
}

function normalizeFriendRemark(value) {
  if (typeof value !== 'string') {
    throw new HttpError(400, 'INVALID_PARAMETER', 'remark 必须是字符串');
  }
  const remark = value.trim();
  if ([...remark].length > MAX_FRIEND_REMARK_LENGTH) {
    throw new HttpError(400, 'INVALID_PARAMETER', `好友备注最长 ${MAX_FRIEND_REMARK_LENGTH} 个字符`);
  }
  if (/[\u0000-\u001f\u007f]/.test(remark)) {
    throw new HttpError(400, 'INVALID_PARAMETER', '好友备注包含控制字符');
  }
  // 空字符串（或纯空白）表示清除备注。
  return remark || null;
}

function parsePresenceIds(raw) {
  if (raw === null || raw === undefined || !String(raw).trim()) return null;
  const ids = [...new Set(String(raw).split(',').map((id) => id.trim()).filter(Boolean))];
  if (ids.length > MAX_PRESENCE_IDS) {
    throw new HttpError(400, 'INVALID_PARAMETER', `ids 最多 ${MAX_PRESENCE_IDS} 个`);
  }
  return ids;
}

/**
 * 消息 kind：`image | file | voice | card`；缺省/null 表示普通文本消息。
 *
 * `card`（0.1.13）：结构化名片消息。目标用户放在 `cardUserId` 里，服务器只存、
 * 不改写；`text` 保存名片上的可读文字（昵称 / `ID n`），老客户端不认识 kind 时
 * 还能当普通文本读——这就是「老消息兼容」的那一半。
 */
function normalizeMessageKind(value) {
  if (value === undefined || value === null || value === '') return null;
  if (value !== 'image' && value !== 'file' && value !== 'voice' && value !== 'card') {
    throw new HttpError(400, 'INVALID_PARAMETER', 'kind 必须是 image / file / voice / card');
  }
  return value;
}

/** 名片指向的用户 id 的长度上限（和 attachmentId 同一个量级）。 */
const MAX_CARD_USER_ID_LENGTH = 128;

/**
 * `cardUserId`：非空字符串，trim 后 ≤128；缺省/null/空串 → null（老消息没有该字段）。
 *
 * 只做**格式**校验；「目标用户是否存在」在 [requireCardTargetUser] 里判，
 * 因为老消息（用户注销之后）读回来时允许目标已不存在。
 */
function normalizeCardUserId(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new HttpError(400, 'INVALID_PARAMETER', 'cardUserId 必须是字符串');
  }
  const id = value.trim();
  if (!id || id.length > MAX_CARD_USER_ID_LENGTH) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'cardUserId 非法');
  }
  return id;
}

/**
 * 名片指向的**活跃**用户；目标不存在 / 已注销 / 没有 id 时返回 null。
 *
 * 读路径（`toPublicMessage`）走它：历史名片的目标注销之后只是退化成纯文本，
 * 不报错、不丢整条消息。
 */
function resolveCardTargetUser(cardUserId) {
  const id = typeof cardUserId === 'string' ? cardUserId.trim() : '';
  if (!id || id.length > MAX_CARD_USER_ID_LENGTH) return null;
  const user = store.getUser(id);
  if (!user || user.deletedAt) return null;
  return user;
}

/**
 * 发名片时的目标校验：必须是本服务器上的活跃用户。
 *
 * 不存在 → 400 `CARD_USER_NOT_FOUND`（客户端把它显示成「这个人已经不在了」），
 * 而不是 404：请求本身是合法的，只是引用了一个失效目标。
 */
function requireCardTargetUser(cardUserId) {
  const user = resolveCardTargetUser(cardUserId);
  if (!user) {
    throw new HttpError(400, 'CARD_USER_NOT_FOUND', '名片上的用户不存在或已注销');
  }
  return user;
}

/** 名片里带出去的那个人：只给公开字段（昵称 / 数字 ID / 头像），不带 bio、在线、最后在线。 */
function toCardUser(user) {
  if (!user) return null;
  const fields = profileFieldsOf(user);
  return {
    id: user.id,
    nickname: user.nickname,
    uid: fields.uid,
    avatarId: fields.avatarId,
    avatarUrl: fields.avatarUrl,
  };
}

/** 语音时长（毫秒）：仅校验范围，服务器只存不解释。 */
function normalizeDurationMs(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_VOICE_DURATION_MS) {
    throw new HttpError(
      400,
      'INVALID_PARAMETER',
      `durationMs 必须是 0~${MAX_VOICE_DURATION_MS} 的整数`,
    );
  }
  return value;
}

/** 附件 id：必须指向一次已成功上传（内容本身仍不解析）。 */
function normalizeAttachmentId(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new HttpError(400, 'INVALID_PARAMETER', 'attachmentId 必须是字符串');
  }
  const id = value.trim();
  if (!id || id.length > 128) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'attachmentId 非法');
  }
  if (!store.getUpload(id)) {
    throw new HttpError(400, 'INVALID_ATTACHMENT', 'attachmentId 对应的附件不存在');
  }
  return id;
}

/**
 * 不透明 JSON 字段（enc / att）：服务器不理解内容，只做深拷贝 + 大小上限。
 * @param {*} value 原始值（undefined 表示客户端没传）
 * @param {string} field 字段名（错误信息用）
 * @param {number} maxLength 序列化后的长度上限
 */
function normalizeOpaqueField(value, field, maxLength = MAX_ENC_JSON_LENGTH) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'INVALID_PARAMETER', `${field} 必须是对象`);
  }
  let serialized;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new HttpError(400, 'INVALID_PARAMETER', `${field} 必须是可 JSON 序列化的对象`);
  }
  if (serialized.length > maxLength) {
    throw new HttpError(400, 'INVALID_PARAMETER', `${field} 元数据过大`);
  }
  return JSON.parse(serialized);
}

/** E2EE 元数据：服务器不理解内容，只做 JSON 原样存取（深拷贝 + 大小上限）。 */
function normalizeMessageEnc(value, maxLength = MAX_ENC_JSON_LENGTH) {
  return normalizeOpaqueField(value, 'enc', maxLength);
}

/** 私密聊天的加密附件信封（`att`）：与 enc 一样是不透明 JSON。 */
function normalizeMessageAtt(value, maxLength = MAX_E2EE_ENVELOPE_JSON_LENGTH) {
  return normalizeOpaqueField(value, 'att', maxLength);
}

// ---- 设备 ----

function normalizeDeviceId(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new HttpError(400, 'INVALID_PARAMETER', 'deviceId 必须是字符串');
  }
  const id = value.trim();
  if (!id) return null;
  if ([...id].length > MAX_DEVICE_ID_LENGTH) {
    throw new HttpError(400, 'INVALID_PARAMETER', `deviceId 最长 ${MAX_DEVICE_ID_LENGTH} 个字符`);
  }
  if (/[\u0000-\u001f\u007f]/.test(id)) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'deviceId 包含控制字符');
  }
  return id;
}

function normalizeDeviceName(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new HttpError(400, 'INVALID_PARAMETER', 'deviceName 必须是字符串');
  }
  const name = value.trim();
  if (!name) return null;
  if ([...name].length > MAX_DEVICE_NAME_LENGTH) {
    throw new HttpError(400, 'INVALID_PARAMETER', `deviceName 最长 ${MAX_DEVICE_NAME_LENGTH} 个字符`);
  }
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'deviceName 包含控制字符');
  }
  return name;
}

/** E2EE 身份公钥：不透明字符串（base64 / base64url）。 */
function normalizePublicKey(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new HttpError(400, 'INVALID_PARAMETER', 'publicKey 必须是字符串');
  }
  const key = value.trim();
  if (!key) return null;
  if (key.length > MAX_PUBLIC_KEY_LENGTH) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'publicKey 过长');
  }
  if (!/^[A-Za-z0-9+/=_-]+$/.test(key)) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'publicKey 必须是 base64/base64url 字符串');
  }
  return key;
}

// ---- 服务器设置 ----

function normalizeServerName(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'name 必须是非空字符串');
  }
  const name = value.trim();
  if ([...name].length > MAX_SERVER_NAME_LENGTH) {
    throw new HttpError(400, 'INVALID_PARAMETER', `服务器名最长 ${MAX_SERVER_NAME_LENGTH} 个字符`);
  }
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    throw new HttpError(400, 'INVALID_PARAMETER', '服务器名包含控制字符');
  }
  return name;
}

function normalizeMemberCap(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'memberCap 必须是非负整数（0 = 不限）');
  }
  return value;
}

function normalizeRegistration(value) {
  if (!['open', 'invite', 'closed'].includes(value)) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'registration 必须是 open | invite | closed');
  }
  return value;
}

function normalizeInviteCode(value) {
  if (typeof value !== 'string') {
    throw new HttpError(400, 'INVALID_PARAMETER', 'inviteCode 必须是字符串');
  }
  const code = value.trim();
  if (code.length > MAX_INVITE_CODE_LENGTH) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'inviteCode 过长');
  }
  if (/[\u0000-\u001f\u007f]/.test(code)) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'inviteCode 包含控制字符');
  }
  return code;
}

function normalizeRetentionDays(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'retentionDays 必须是非负整数（0 = 永久）');
  }
  return value;
}

/** 附件头像：必须是已上传的 image/* 附件；null/'' 表示清除。invalidCode 用于区分调用方错误码。 */
function normalizeAvatarId(value, invalidCode = 'INVALID_PARAMETER') {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new HttpError(400, invalidCode, 'avatarId 必须是字符串或 null');
  }
  const upload = store.getUpload(value);
  if (!upload) {
    throw new HttpError(400, 'INVALID_AVATAR', 'avatarId 对应的附件不存在');
  }
  if (!String(upload.mime || '').startsWith('image/')) {
    throw new HttpError(400, 'INVALID_AVATAR', '头像必须是图片类型（image/*）');
  }
  return upload.id;
}

function avatarUrlOf(avatarId) {
  return avatarId ? `/api/v1/uploads/${avatarId}` : null;
}

/**
 * 用户资料扩展字段（1.9.0）：bio / avatarId / avatarUrl / online / lastSeenAt。
 * 拼进 /users/:nickname、好友列表、房间成员列表，保证各入口字段一致。
 * 0.1.4：一并带上顺序数字 ID（uid），客户端据此显示/核对“像微信号那样的 ID”。
 * 出生即固定，已注销墓碑也保留原号（号码不回收）。
 */
function profileFieldsOf(user) {
  const deleted = Boolean(user.deletedAt);
  const avatarId = !deleted && typeof user.avatarId === 'string' ? user.avatarId : null;
  return {
    uid: Number.isInteger(user.uid) && user.uid > 0 ? user.uid : null,
    bio: !deleted && typeof user.bio === 'string' ? user.bio : '',
    avatarId,
    avatarUrl: avatarUrlOf(avatarId),
    online: !deleted && isUserOnline(user.id),
    lastSeenAt: typeof user.lastSeenAt === 'string' ? user.lastSeenAt : null,
  };
}

function publicSettings() {
  const owner = store.ownerUserId ? store.getUser(store.ownerUserId) : null;
  return {
    name: config.name,
    memberCap: config.memberCap,
    registration: config.registration,
    inviteCode: config.inviteCode,
    retentionDays: config.retentionDays,
    avatarId: config.avatarId || null,
    avatarUrl: avatarUrlOf(config.avatarId),
    ownerId: store.ownerUserId || null,
    ownerNickname: owner ? owner.nickname : null,
    // 0.1.1：全服公告频道（服主发布 / 是否允许指定发布人）
    announcementRoomId: ANNOUNCEMENT_ROOM_ID,
    announcementAdminPost: Boolean(config.announcementAdminPost),
    // 0.1.10：服务器级低带宽模式（客户端据此调整请求参数）
    lowBandwidth: isLowBandwidthMode(),
    // 0.1.3：关停状态与紧急公告（仅 owner 接口，方便管理端一次拿全）
    lifecycle: publicLifecycle(),
    urgentNotice: activeUrgentNotice(),
  };
}

/**
 * 广播用的公开设置：**不含 inviteCode**。
 *
 * `server_settings` 是 broadcastToAll —— 全服任何在线用户都能收到，而
 * 注册邀请码属于服主配置，不该广播给所有人。
 */
function publicSettingsBroadcast() {
  const { inviteCode, ...rest } = publicSettings();
  return rest;
}

function persistSettings() {
  // owner 存放在 meta.json，这里持久化运行时可调的字段。
  store.saveSettings({
    name: config.name,
    memberCap: config.memberCap,
    registration: config.registration,
    inviteCode: config.inviteCode,
    retentionDays: config.retentionDays,
    avatarId: config.avatarId || null,
    announcementAdminPost: Boolean(config.announcementAdminPost),
    // 0.1.10：低带宽模式（重启保留）
    lowBandwidth: isLowBandwidthMode(),
    // 0.1.3：关停计划与紧急公告也落盘（重启保留；pending 到期在启动时判定）
    lifecycle: {
      ...config.lifecycle,
      migrate: config.lifecycle && config.lifecycle.migrate ? { ...config.lifecycle.migrate } : null,
    },
    urgentNotice: config.urgentNotice ? { ...config.urgentNotice } : null,
  });
}

function assertRegistrationAllowed(body) {
  const mode = config.registration;
  if (mode === 'open') return;
  if (mode === 'invite') {
    const expected = String(config.inviteCode || '');
    const provided =
      body.inviteCode !== undefined && body.inviteCode !== null ? body.inviteCode : body.invite;
    if (provided === undefined || provided === null || String(provided) === '') {
      throw new HttpError(403, 'INVITE_REQUIRED', '该服务器仅限邀请注册，需要邀请码');
    }
    if (!expected || String(provided) !== expected) {
      throw new HttpError(403, 'INVITE_INVALID', '邀请码无效');
    }
    return;
  }
  throw new HttpError(403, 'REGISTRATION_CLOSED', '服务器已关闭注册');
}

// ---------------------------------------------------------------------------
// 0.1.3 服务器生命周期（关停/跑路）与紧急公告
// 状态机：running --(排期)--> pending --(到期/立即)--> closed --(cancel)--> running
// 判定放在启动时 + 每个 HTTP 请求 / WS 帧（不依赖定时任务）。
// ---------------------------------------------------------------------------

/** 生命周期默认值（运行中）。 */
function defaultLifecycle() {
  return {
    state: 'running',
    shutdownAt: null,
    immediate: false,
    note: '',
    migrate: null,
    updatedAt: null,
    updatedBy: null,
    closedAt: null,
  };
}

function normalizeLifecycleState(value) {
  if (typeof value !== 'string' || !LIFECYCLE_STATES.includes(value)) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'state 必须是 running | pending | closed');
  }
  return value;
}

function normalizeLifecycleImmediate(value) {
  if (typeof value !== 'boolean') {
    throw new HttpError(400, 'INVALID_PARAMETER', 'immediate 必须是布尔值');
  }
  return value;
}

/** 关停时间：ISO 字符串（任意可被 Date.parse 解析的格式都规整成 ISO），空值表示未排期。 */
function normalizeLifecycleShutdownAt(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new HttpError(400, 'INVALID_PARAMETER', 'shutdownAt 必须是 ISO 时间字符串');
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'shutdownAt 不是合法时间（用 ISO 8601，如 2026-12-05T00:00:00Z）');
  }
  return new Date(ms).toISOString();
}

/** 服主留言（可空、允许换行，禁止其它控制字符）。 */
function normalizeLifecycleNote(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') {
    throw new HttpError(400, 'INVALID_PARAMETER', 'note 必须是字符串');
  }
  const note = value.trim();
  if ([...note].length > MAX_LIFECYCLE_NOTE_LENGTH) {
    throw new HttpError(400, 'INVALID_PARAMETER', `note 最长 ${MAX_LIFECYCLE_NOTE_LENGTH} 个字符`);
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(note)) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'note 包含控制字符');
  }
  return note;
}

/**
 * 迁移信息：undefined = 未提供（沿用旧值）；null = 清除；对象 = 覆盖。
 * url 必须是 http(s)，fingerprint 可选（证书锁定用，服务器只存不校验格式）。
 */
function normalizeLifecycleMigrate(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'migrate 必须是对象或 null');
  }
  const name = typeof value.name === 'string' ? value.name.trim() : '';
  if (!name) throw new HttpError(400, 'INVALID_PARAMETER', 'migrate.name 必须是非空字符串');
  if ([...name].length > MAX_MIGRATE_NAME_LENGTH) {
    throw new HttpError(400, 'INVALID_PARAMETER', `migrate.name 最长 ${MAX_MIGRATE_NAME_LENGTH} 个字符`);
  }
  if (typeof value.url !== 'string' || !value.url.trim()) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'migrate.url 必须是非空字符串');
  }
  const url = value.url.trim();
  if (url.length > MAX_MIGRATE_URL_LENGTH) {
    throw new HttpError(400, 'INVALID_PARAMETER', `migrate.url 最长 ${MAX_MIGRATE_URL_LENGTH} 个字符`);
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new HttpError(400, 'INVALID_PARAMETER', 'migrate.url 不是合法地址');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new HttpError(400, 'INVALID_PARAMETER', 'migrate.url 必须是 http(s) 地址');
  }
  let fingerprint = null;
  if (value.fingerprint !== undefined && value.fingerprint !== null && value.fingerprint !== '') {
    if (typeof value.fingerprint !== 'string') {
      throw new HttpError(400, 'INVALID_PARAMETER', 'migrate.fingerprint 必须是字符串');
    }
    fingerprint = value.fingerprint.trim();
    if (fingerprint.length > MAX_MIGRATE_FINGERPRINT_LENGTH) {
      throw new HttpError(400, 'INVALID_PARAMETER', `migrate.fingerprint 最长 ${MAX_MIGRATE_FINGERPRINT_LENGTH} 个字符`);
    }
  }
  return { name, url, fingerprint };
}

/** 读回 settings.json 里的 lifecycle（损坏时抛错，由 applyStoredSettings 忽略并告警）。 */
function normalizeStoredLifecycle(record) {
  if (record === null || record === undefined) return defaultLifecycle();
  if (typeof record !== 'object' || Array.isArray(record)) {
    throw new Error('lifecycle 必须是对象');
  }
  const state = normalizeLifecycleState(record.state);
  let shutdownAt = normalizeLifecycleShutdownAt(record.shutdownAt);
  const immediate = record.immediate === undefined ? false : normalizeLifecycleImmediate(record.immediate);
  const note = record.note === undefined ? '' : normalizeLifecycleNote(record.note);
  const migrate = normalizeLifecycleMigrate(record.migrate === undefined ? null : record.migrate);
  if (state === 'pending' && !immediate && !shutdownAt) {
    throw new Error('lifecycle.pending 需要 shutdownAt');
  }
  if (state === 'running') shutdownAt = null;
  return {
    state,
    shutdownAt,
    immediate,
    note,
    migrate: migrate || null,
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : null,
    updatedBy: typeof record.updatedBy === 'string' ? record.updatedBy : null,
    closedAt: typeof record.closedAt === 'string' ? record.closedAt : null,
  };
}

/**
 * 当前有效状态：pending 且（immediate 或已过 shutdownAt）视为 closed。
 * 每请求都会算一次，服务器重启后也不会出现“过期了但还开着”的窗口。
 */
function effectiveLifecycleState(lc = config.lifecycle) {
  if (!lc || lc.state === 'running') return 'running';
  if (lc.state === 'closed') return 'closed';
  if (lc.immediate) return 'closed';
  const at = Date.parse(lc.shutdownAt || '');
  if (!Number.isFinite(at)) return 'closed';
  return Date.now() >= at ? 'closed' : 'pending';
}

/** 距离关停还有几天（向上取整；非 pending 或已到期为 0）。 */
function lifecycleDaysLeft(lc = config.lifecycle) {
  if (!lc || lc.state !== 'pending' || !lc.shutdownAt) return 0;
  const at = Date.parse(lc.shutdownAt);
  if (!Number.isFinite(at)) return 0;
  const ms = at - Date.now();
  if (ms <= 0) return 0;
  return Math.max(1, Math.ceil(ms / (24 * 60 * 60 * 1000)));
}

/**
 * 对外暴露的 lifecycle（/server/info、登录/注册、admin 接口共用同一形状）。
 * options.hideActor=true 时把 updatedBy（服主 userId）置空——/server/info 是未认证接口，
 * 不需要把 owner 的 userId 暴露给所有人。
 */
function publicLifecycle(lc = config.lifecycle, options = {}) {
  const current = lc || defaultLifecycle();
  const effectiveState = effectiveLifecycleState(current);
  return {
    state: current.state,
    effectiveState,
    closed: effectiveState === 'closed',
    shutdownAt: current.shutdownAt ?? null,
    immediate: Boolean(current.immediate),
    note: typeof current.note === 'string' ? current.note : '',
    migrate: current.migrate
      ? {
          name: current.migrate.name,
          url: current.migrate.url,
          fingerprint: current.migrate.fingerprint ?? null,
        }
      : null,
    daysLeft: lifecycleDaysLeft(current),
    updatedAt: current.updatedAt ?? null,
    updatedBy: options.hideActor ? null : current.updatedBy ?? null,
    closedAt: current.closedAt ?? null,
    announcementRoomId: ANNOUNCEMENT_ROOM_ID,
  };
}

/** 服务器是否已关停（只读模式）。 */
function isServerClosed() {
  return effectiveLifecycleState() === 'closed';
}

/** 关停后这个请求是否仍然放行（读请求 + 白名单写请求）。 */
function requestAllowedWhenClosed(method, pathname) {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
  return CLOSED_ALLOWED_ROUTES.some(
    ([allowedMethod, pattern]) => allowedMethod === method && pattern.test(pathname),
  );
}

/** 关停公告正文（pending / immediate / cancelled 三种模板，见 docs/server-lifecycle-spec.md 1.3）。 */
function lifecycleAnnouncementText(lc, kind) {
  const lines = [];
  if (kind === 'cancelled') {
    lines.push('关停计划已取消，服务器继续正常运行。');
  } else if (kind === 'immediate') {
    lines.push('服务器已停止服务，历史消息仍可查看。');
  } else {
    const date = String(lc.shutdownAt || '').slice(0, 10);
    const days = lifecycleDaysLeft(lc);
    const migrateName = lc.migrate ? lc.migrate.name : null;
    lines.push(
      migrateName
        ? `服务器将于 ${date} 关停，还有 ${days} 天。数据会保留，你可以把账号迁到「${migrateName}」。`
        : `服务器将于 ${date} 关停，还有 ${days} 天。数据会保留。`,
    );
  }
  // 迁移地址单独一行，客户端渲染成可点卡片（migrateUrl 字段）。
  if (kind !== 'cancelled' && lc.migrate && lc.migrate.url) {
    lines.push(`前往新服务器：${lc.migrate.url}`);
  }
  if (kind !== 'cancelled' && lc.note) lines.push(`服主留言：${lc.note}`);
  return lines.join('\n');
}

/**
 * 往全服公告频道发一条系统消息（服主署名，system:true）。
 * 服务器自动生成，不走 createMessage（不受禁言/@所有人限频影响，也不允许客户端伪造）。
 */
function postLifecycleAnnouncement(kind, lc = config.lifecycle) {
  const owner = store.ownerUserId ? store.getUser(store.ownerUserId) : null;
  if (!owner) return null;
  const room = store.getAnnouncementRoom() || store.ensureAnnouncementRoom(store.ownerUserId);
  if (!room) return null;
  const box = store.messagesBox(room.id);
  const message = {
    id: newId('m'),
    roomId: room.id,
    seq: box.lastSeq + 1,
    senderId: owner.id,
    senderName: owner.nickname,
    text: lifecycleAnnouncementText(lc, kind),
    kind: null,
    attachmentId: null,
    enc: null,
    att: null,
    durationMs: null,
    replyToId: null,
    forwardedFrom: null,
    mentionsAll: false,
    pinned: false,
    pinnedAt: null,
    editedAt: null,
    deletedAt: null,
    deletedFor: [],
    createdAt: nowIso(),
    clientMsgId: null,
    // 0.1.3：服务器系统消息（客户端渲染成卡片，不当作普通聊天消息处理）。
    system: true,
    systemEvent: 'server_lifecycle',
    lifecycleState: lc.state,
    migrateUrl: lc.migrate && lc.migrate.url ? lc.migrate.url : null,
    migrateName: lc.migrate && lc.migrate.name ? lc.migrate.name : null,
  };
  store.appendMessage(message);
  broadcastRoom(room.id, { t: 'message', message: toPublicMessage(message) });
  return message;
}

/** 广播 lifecycle 变化（在线客户端刷新倒计时/只读横幅）。 */
function broadcastLifecycle() {
  broadcastToAll({ t: 'server_lifecycle', lifecycle: publicLifecycle() });
}

/**
 * pending 到期 → 落成 closed。启动时与每个请求/WS 帧都会调用；
 * 只在真正发生状态迁移时写盘 + 发公告 + 广播（幂等）。
 */
function refreshLifecycle() {
  const lc = config.lifecycle;
  if (!lc || lc.state !== 'pending') return lc;
  if (effectiveLifecycleState(lc) !== 'closed') return lc;
  const at = nowIso();
  lc.state = 'closed';
  lc.closedAt = at;
  lc.updatedAt = at;
  persistSettings();
  postLifecycleAnnouncement('immediate', lc);
  broadcastLifecycle();
  serverLog.warn('lifecycle_auto_closed', { shutdownAt: lc.shutdownAt });
  return lc;
}

/** PUT /admin/lifecycle：排期 / 立即关停 / 恢复运行 / 改迁移信息，并把公告补进公告频道。 */
function applyLifecyclePatch(user, body) {
  const patch = body || {};
  const prev = config.lifecycle || defaultLifecycle();
  const nowMs = Date.now();
  if (patch.state === undefined && patch.shutdownAt === undefined && patch.immediate === undefined) {
    throw new HttpError(400, 'INVALID_PARAMETER', '需要 state / shutdownAt / immediate 之一');
  }
  let state;
  if (patch.state !== undefined) state = normalizeLifecycleState(patch.state);
  else if (patch.immediate === true) state = 'closed';
  else state = 'pending';

  const immediate = patch.immediate !== undefined ? normalizeLifecycleImmediate(patch.immediate) : false;
  let shutdownAt = patch.shutdownAt !== undefined ? normalizeLifecycleShutdownAt(patch.shutdownAt) : null;
  const note = patch.note !== undefined ? normalizeLifecycleNote(patch.note) : prev.note || '';
  const migrateInput = normalizeLifecycleMigrate(patch.migrate);
  let migrate = migrateInput === undefined ? (prev.migrate ? { ...prev.migrate } : null) : migrateInput;

  if (immediate) {
    // immediate:true 时忽略 shutdownAt（spec 1.2）
    state = 'closed';
    shutdownAt = null;
  } else if (state === 'pending') {
    if (!shutdownAt) shutdownAt = prev.shutdownAt || null;
    if (!shutdownAt) {
      throw new HttpError(400, 'INVALID_PARAMETER', 'state=pending 时必须提供 shutdownAt');
    }
    // 排到过去的时间 = 立即关停（客户端倒计时不会出现负数）
    if (Date.parse(shutdownAt) <= nowMs) state = 'closed';
  } else if (state === 'running') {
    shutdownAt = null;
    migrate = null;
  } else if (state === 'closed') {
    shutdownAt = shutdownAt || null;
  }

  const at = nowIso();
  const next = {
    state,
    shutdownAt,
    immediate,
    note,
    migrate,
    updatedAt: at,
    updatedBy: user.id,
    closedAt: state === 'closed' ? (prev.state === 'closed' && prev.closedAt ? prev.closedAt : at) : null,
  };
  config.lifecycle = next;
  persistSettings();
  const kind = state === 'closed' ? 'immediate' : state === 'pending' ? 'pending' : 'cancelled';
  postLifecycleAnnouncement(kind, next);
  broadcastLifecycle();
  serverLog.warn('lifecycle_updated', { state, shutdownAt, ownerId: user.id });
  return publicLifecycle(next);
}

/** POST /admin/lifecycle/cancel：回到 running（历史公告保留，另补一条“已取消”）。 */
function cancelLifecycle(user) {
  const prev = config.lifecycle || defaultLifecycle();
  const wasActive = prev.state !== 'running';
  const at = nowIso();
  const next = {
    state: 'running',
    shutdownAt: null,
    immediate: false,
    note: '',
    migrate: null,
    updatedAt: at,
    updatedBy: user.id,
    closedAt: null,
  };
  config.lifecycle = next;
  persistSettings();
  if (wasActive) {
    postLifecycleAnnouncement('cancelled', next);
    broadcastLifecycle();
    serverLog.warn('lifecycle_cancelled', { ownerId: user.id });
  }
  return { ...publicLifecycle(next), cancelled: wasActive };
}

// ---- 紧急公告（全服红条，登录后弹窗） --------------------------------------

function normalizeUrgentNoticeText(value) {
  if (typeof value !== 'string') {
    throw new HttpError(400, 'INVALID_PARAMETER', 'text 必须是字符串');
  }
  const text = value.trim();
  if (!text) throw new HttpError(400, 'INVALID_PARAMETER', 'text 不能为空');
  if ([...text].length > MAX_URGENT_NOTICE_LENGTH) {
    throw new HttpError(400, 'INVALID_PARAMETER', `text 最长 ${MAX_URGENT_NOTICE_LENGTH} 个字符`);
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'text 包含控制字符');
  }
  return text;
}

/** ttlHours：不传 = 24 小时；0 / null = 不自动失效；允许小数（便于短时公告）。 */
function normalizeUrgentTtlHours(value) {
  if (value === undefined) return DEFAULT_URGENT_TTL_HOURS;
  if (value === null) return 0;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'ttlHours 必须是数字');
  }
  if (value < 0 || value > MAX_URGENT_TTL_HOURS) {
    throw new HttpError(
      400,
      'INVALID_PARAMETER',
      `ttlHours 必须在 0~${MAX_URGENT_TTL_HOURS} 之间（0 = 不自动失效）`,
    );
  }
  return value;
}

function publicUrgentNotice(notice) {
  if (!notice) return null;
  return {
    id: notice.id,
    text: notice.text,
    createdAt: notice.createdAt,
    createdBy: notice.createdBy ?? null,
    createdByName: notice.createdByName ?? null,
    ttlHours: notice.ttlHours ?? null,
    expiresAt: notice.expiresAt ?? null,
  };
}

/** 当前有效的紧急公告（过期返回 null，供 /server/info 与登录/注册响应使用）。 */
function activeUrgentNotice() {
  const notice = config.urgentNotice;
  if (!notice) return null;
  if (notice.expiresAt) {
    const at = Date.parse(notice.expiresAt);
    if (!Number.isFinite(at) || at <= Date.now()) return null;
  }
  return publicUrgentNotice(notice);
}

/** 读回 settings.json 里的 urgentNotice（结构非法时抛错，由 applyStoredSettings 忽略）。 */
function normalizeStoredUrgentNotice(record) {
  if (record === null || record === undefined) return null;
  if (typeof record !== 'object' || Array.isArray(record)) {
    throw new Error('urgentNotice 必须是对象或 null');
  }
  const text = normalizeUrgentNoticeText(record.text);
  const ttlHours = record.ttlHours === undefined ? DEFAULT_URGENT_TTL_HOURS : normalizeUrgentTtlHours(record.ttlHours);
  let expiresAt = null;
  if (record.expiresAt !== undefined && record.expiresAt !== null) {
    const ms = Date.parse(record.expiresAt);
    if (!Number.isFinite(ms)) throw new Error('urgentNotice.expiresAt 不是合法时间');
    expiresAt = new Date(ms).toISOString();
  } else if (ttlHours > 0) {
    const created = Date.parse(record.createdAt || '');
    expiresAt = new Date((Number.isFinite(created) ? created : Date.now()) + ttlHours * 3600 * 1000).toISOString();
  }
  return {
    id: typeof record.id === 'string' && record.id ? record.id : newId('un'),
    text,
    createdAt: typeof record.createdAt === 'string' ? record.createdAt : nowIso(),
    createdBy: typeof record.createdBy === 'string' ? record.createdBy : null,
    createdByName: typeof record.createdByName === 'string' ? record.createdByName : null,
    ttlHours,
    expiresAt,
  };
}

/** POST /admin/urgent-notice：发布或覆盖全服紧急公告，并广播给所有在线连接。 */
function publishUrgentNotice(user, body) {
  const text = normalizeUrgentNoticeText(body ? body.text : undefined);
  const ttlHours = normalizeUrgentTtlHours(body ? body.ttlHours : undefined);
  const notice = {
    id: newId('un'),
    text,
    createdAt: nowIso(),
    createdBy: user.id,
    createdByName: user.nickname,
    ttlHours,
    expiresAt: ttlHours > 0 ? new Date(Date.now() + ttlHours * 3600 * 1000).toISOString() : null,
  };
  config.urgentNotice = notice;
  persistSettings();
  broadcastToAll({ t: 'urgent_notice', urgentNotice: publicUrgentNotice(notice) });
  serverLog.warn('urgent_notice_published', { ownerId: user.id, ttlHours });
  return notice;
}

/** DELETE /admin/urgent-notice：撤回（广播 urgent_notice_removed）。 */
function revokeUrgentNotice(user) {
  const existing = config.urgentNotice;
  config.urgentNotice = null;
  persistSettings();
  if (existing) broadcastToAll({ t: 'urgent_notice_removed', id: existing.id });
  serverLog.warn('urgent_notice_revoked', { ownerId: user.id, id: existing ? existing.id : null });
  return { deleted: Boolean(existing), id: existing ? existing.id : null };
}

// ---------------------------------------------------------------------------
// 0.1.9 版本兼容：服务端版本 / 客户端版本 / 协议版本（读放行、写 426）
// ---------------------------------------------------------------------------

/** "0.1.9" → [0,1,9]；非法返回 null（版本字段一律容错，不因为客户端乱发就 400）。 */
function parseVersionParts(raw) {
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim().replace(/^v/i, '');
  if (!text) return null;
  const parts = text.split('.');
  if (parts.length === 0 || parts.length > 4) return null;
  const numbers = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    numbers.push(Number(part));
  }
  return numbers;
}

/** 比较版本字符串：a<b → -1，相等 0，a>b → 1；任一侧解析失败返回 null（= 不判定）。 */
function compareVersions(a, b) {
  const left = parseVersionParts(a);
  const right = parseVersionParts(b);
  if (!left || !right) return null;
  const size = Math.max(left.length, right.length);
  for (let i = 0; i < size; i += 1) {
    const lv = left[i] ?? 0;
    const rv = right[i] ?? 0;
    if (lv !== rv) return lv < rv ? -1 : 1;
  }
  return 0;
}

/** 登录/注册请求体里的可选版本字段（字符串或数字都收；空串/超长按“没带”处理）。 */
function normalizeClientVersionField(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text || text.length > 32) return null;
  return text;
}

/**
 * 登录/注册响应的 `warnings[]`（只提示、不阻断，阻断由客户端按 minClientVersion 决定）：
 *
 * - `CLIENT_TOO_OLD`：客户端版本 < `minClientVersion`（服务端版本高，客户端该升级了）；
 * - `SERVER_TOO_OLD_FOR_CLIENT`：客户端协议 > 服务端 `apiVersion`（客户端比服务端新，
 *   服务端旧 → 客户端的新功能在这台上不可用）；
 * - `CLIENT_API_TOO_OLD`：客户端协议 < `minClientApiVersion`（读接口照旧，**写接口会 426**）。
 */
function clientVersionWarnings({ clientVersion, clientApiVersion }) {
  const warnings = [];
  if (clientVersion && compareVersions(clientVersion, MIN_CLIENT_VERSION) === -1) {
    warnings.push({
      code: 'CLIENT_TOO_OLD',
      clientVersion,
      minClientVersion: MIN_CLIENT_VERSION,
      serverVersion: APP_VERSION,
    });
  }
  if (clientApiVersion && compareVersions(clientApiVersion, API_VERSION) === 1) {
    warnings.push({
      code: 'SERVER_TOO_OLD_FOR_CLIENT',
      clientApiVersion,
      serverApiVersion: API_VERSION,
      serverVersion: APP_VERSION,
    });
  }
  if (clientApiVersion && compareVersions(clientApiVersion, MIN_CLIENT_API_VERSION) === -1) {
    warnings.push({
      code: 'CLIENT_API_TOO_OLD',
      clientApiVersion,
      minClientApiVersion: MIN_CLIENT_API_VERSION,
      minClientVersion: MIN_CLIENT_VERSION,
    });
  }
  return warnings;
}

/**
 * 0.1.10：服务器级「低带宽模式」是否开启（服主在 /admin/settings 里切换，默认关闭）。
 * 关闭时一切行为与 0.1.9 完全一致；开启后才启用精简列表默认值 / 更小分页 /
 * 强制推送合并 / 更低的 gzip 阈值。
 */
function isLowBandwidthMode() {
  return Boolean(config && config.lowBandwidth === true);
}

/** `lowBandwidth` 入参校验（只接受布尔值）。 */
function normalizeLowBandwidth(value) {
  if (typeof value !== 'boolean') {
    throw new HttpError(400, 'INVALID_PARAMETER', 'lowBandwidth 必须是布尔值');
  }
  return value;
}

/** `/server/info` 与登录/注册响应共用的版本字段（旧字段 version/apiVersion 语义不变）。 */
function publicVersionInfo() {
  return {
    version: APP_VERSION,
    serverVersion: APP_VERSION,
    apiVersion: API_VERSION,
    minClientVersion: MIN_CLIENT_VERSION,
    minClientApiVersion: MIN_CLIENT_API_VERSION,
    recommendedClientVersion: RECOMMENDED_CLIENT_VERSION,
    features: [...SERVER_FEATURES],
  };
}

/** 只有写操作受 426 约束；GET/HEAD/OPTIONS 一律放行。 */
function isReadOnlyMethod(method) {
  const verb = String(method || 'GET').toUpperCase();
  return verb === 'GET' || verb === 'HEAD' || verb === 'OPTIONS';
}

/**
 * `clientApiVersion` 低于支持下限 → **读接口放行、写接口 426 `CLIENT_UPGRADE_REQUIRED`**。
 *
 * 不带 `clientApiVersion` 的老客户端（0.1.8 及更早）一律放行：它们按老契约照旧可用。
 * 426 响应带 `minClientVersion` 头与体（客户端据此弹「请升级」）。
 */
function assertClientApiSupported(session, method) {
  if (!session || !session.clientApiVersion) return;
  if (isReadOnlyMethod(method)) return;
  const cmp = compareVersions(session.clientApiVersion, MIN_CLIENT_API_VERSION);
  if (cmp === null || cmp >= 0) return;
  throw new HttpError(
    426,
    'CLIENT_UPGRADE_REQUIRED',
    `客户端协议 ${session.clientApiVersion} 过旧（需要 ≥ ${MIN_CLIENT_API_VERSION}，客户端版本 ≥ ${MIN_CLIENT_VERSION}）：读接口仍可用，写操作请先升级客户端`,
    { 'X-Min-Client-Version': MIN_CLIENT_VERSION, 'X-Min-Client-Api-Version': MIN_CLIENT_API_VERSION },
    {
      clientApiVersion: session.clientApiVersion,
      minClientApiVersion: MIN_CLIENT_API_VERSION,
      minClientVersion: MIN_CLIENT_VERSION,
      serverVersion: APP_VERSION,
      apiVersion: API_VERSION,
    },
  );
}

function parseBearerToken(req) {
  const header = req.headers.authorization || '';
  const match = /^Bearer\s+(.+)$/i.exec(String(header));
  return match ? match[1].trim() : null;
}

/** 找到未撤销的会话并顺手刷新 lastSeen；被撤销/账号已注销的令牌返回 null。 */
function sessionFromToken(token) {
  if (!token) return null;
  const session = store.findSessionByToken(token);
  if (!session || session.revokedAt) return null;
  const user = store.getUser(session.userId);
  if (!user || user.deletedAt) return null;
  store.touchSession(session);
  return session;
}

function authContext(req) {
  const session = sessionFromToken(parseBearerToken(req));
  if (!session) return null;
  const user = store.getUser(session.userId);
  if (!user || user.deletedAt) return null;
  return { session, user };
}

function requireAuthContext(req) {
  const context = authContext(req);
  if (!context) throw new HttpError(401, 'UNAUTHORIZED', '未认证或令牌无效');
  // 0.1.9：协议过旧的客户端只挡写操作（读接口放行），见 assertClientApiSupported。
  assertClientApiSupported(context.session, req && req.method);
  return context;
}

function requireAuth(req) {
  return requireAuthContext(req).user;
}

/**
 * 按昵称解析“可操作的用户”：不存在 → 404 USER_NOT_FOUND；
 * 已注销（昵称墓碑）→ 404 USER_DELETED。
 */
function findActiveUserByNickname(nickname) {
  const user = store.findUserByNickname(nickname);
  if (!user) throw new HttpError(404, 'USER_NOT_FOUND', '用户不存在');
  if (user.deletedAt) throw new HttpError(404, 'USER_DELETED', '该用户已注销');
  return user;
}

/**
 * 0.1.4：按顺序数字 ID（uid）找活跃用户。
 * 格式不对 → 400 INVALID_PARAMETER；号码没发出去过 → 404 USER_NOT_FOUND；
 * 号码属于已注销账号 → 404 USER_DELETED（号码不会被回收再发）。
 */
function findActiveUserByUid(rawUid) {
  const text = typeof rawUid === 'number' ? String(rawUid) : String(rawUid ?? '').trim();
  if (!/^\d+$/.test(text) || Number(text) <= 0) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'uid 必须是正整数');
  }
  const user = store.findUserByUid(Number(text));
  if (!user) throw new HttpError(404, 'USER_NOT_FOUND', '用户不存在');
  if (user.deletedAt) throw new HttpError(404, 'USER_DELETED', '该用户已注销');
  return user;
}

/** `GET /users/search` 一次最多回多少条候选（界面一次也选不过来）。 */
const MAX_USER_SEARCH_RESULTS = 20;
/** 搜索词长度上限（超过就截断，不报错）。 */
const MAX_USER_SEARCH_QUERY_LENGTH = 32;

/**
 * 搜索词归一：trim + 截断。空串 = 不查（返回空列表，不扫全表）。
 */
function normalizeUserSearchQuery(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return '';
  const points = [...text];
  return points.length > MAX_USER_SEARCH_QUERY_LENGTH
    ? points.slice(0, MAX_USER_SEARCH_QUERY_LENGTH).join('')
    : text;
}

/**
 * 按「昵称或数字 ID」找人 → **候选列表**（0 条也正常返回，不抛 404）。
 *
 * 为什么不是 `/users/:nickname`：昵称**可以重复**（注册只保证唯一，改昵称/老数据
 * 都可能撞名），那个接口只能回一个人，客户端于是永远选不到第二个同名的人。
 * 这里改成"返回全部命中"，让人自己选；数字 ID（uid）才是精确定位。
 *
 * 排序：uid 精确命中 → 昵称完全相同 → 昵称前缀 → 昵称包含；同档按注册时间。
 * 只回公开字段（id / 昵称 / uid / 头像 / 简介），已注销账号不出现。
 *
 * @param {string} raw 原始搜索词（`?q=`）
 * @returns {{query: string, users: object[]}}
 */
function searchUsers(raw) {
  const query = normalizeUserSearchQuery(raw);
  if (!query) return { query: '', users: [] };
  const lower = query.toLowerCase();
  const numeric = /^\d+$/.test(query);
  const ranked = [];
  const seen = new Set();
  const push = (user, rank) => {
    if (!user || user.deletedAt || seen.has(user.id)) return;
    seen.add(user.id);
    ranked.push({ user, rank, name: String(user.nickname || '').toLowerCase() });
  };
  // 1) 纯数字：uid 精确命中排最前面（「ID 42」就是唯一的那个人）。
  if (numeric) push(store.findUserByUid(Number(query)), 0);
  // 2) 昵称：全表扫一遍，按命中位置分档。昵称重复 → 这里会出现多条。
  for (const user of store.listActiveUsers()) {
    const name = String(user.nickname || '').toLowerCase();
    const at = name.indexOf(lower);
    if (at < 0) continue;
    push(user, at === 0 ? (name.length === lower.length ? 1 : 2) : 3);
  }
  ranked.sort((a, b) => (a.rank - b.rank) || a.name.localeCompare(b.name));
  const users = ranked.slice(0, MAX_USER_SEARCH_RESULTS).map(({ user }) => {
    const fields = profileFieldsOf(user);
    return {
      id: user.id,
      nickname: user.nickname,
      uid: fields.uid,
      avatarId: fields.avatarId,
      avatarUrl: fields.avatarUrl,
      bio: fields.bio,
    };
  });
  return { query, users };
}

function requireOwner(user) {
  if (user.id !== store.ownerUserId) {
    throw new HttpError(403, 'FORBIDDEN', '仅服务器创建者可以执行该操作');
  }
}

function requireRoom(roomId) {
  const room = store.getRoom(String(roomId || ''));
  if (!room) throw new HttpError(404, 'ROOM_NOT_FOUND', '房间不存在');
  return room;
}

/**
 * 频道/群名称全局唯一（大小写不敏感）；DM 不参与名称唯一。
 * excludeRoomId 用于 PATCH 改名时跳过自己。
 */
function assertRoomNameAvailable(name, excludeRoomId = null) {
  const target = String(name).trim().toLowerCase();
  for (const room of store.rooms.values()) {
    if (room.kind === 'dm') continue;
    if (excludeRoomId && room.id === excludeRoomId) continue;
    if (String(room.name).trim().toLowerCase() === target) {
      throw new HttpError(409, 'ROOM_NAME_TAKEN', '已存在同名频道或群');
    }
  }
}

function requireMembership(room, user) {
  // 全服公告频道：所有登录用户隐式成员（不写 memberIds）。
  if (room.kind === 'announcement') return;
  if (!room.members.includes(user.id)) {
    throw new HttpError(403, 'NOT_MEMBER', '你不是该房间成员');
  }
}

// ---------------------------------------------------------------------------
// 房间角色 / 权限
// ---------------------------------------------------------------------------

function roomRoleOf(room, userId) {
  if (!room) return null;
  if (room.kind === 'announcement') {
    // 全服公告：所有人隐式成员，服主是 creator，其余统一 member；
    // 是否能发言由 canPost 字段 / canPostAnnouncement 单独判定。
    return room.creatorId === userId ? 'creator' : 'member';
  }
  if (!room.members.includes(userId)) return null;
  if (room.roles && typeof room.roles === 'object' && typeof room.roles[userId] === 'string') {
    return room.roles[userId];
  }
  if (room.creatorId === userId) return 'creator';
  return 'member';
}

function isRoomAdmin(room, user) {
  const role = roomRoleOf(room, user.id);
  return role === 'creator' || role === 'admin';
}

/**
 * 权限判定：DM 双方成员都可以（无角色限制）；creator/admin 恒有全部权限；
 * member 按 room.defaultPermissions 的对应权限位。非成员一律 false。
 */
function canUser(room, user, permission) {
  const role = roomRoleOf(room, user.id);
  if (!role) return false;
  if (room.kind === 'dm') return true;
  if (role === 'creator' || role === 'admin') return true;
  return Boolean(room.defaultPermissions && room.defaultPermissions[permission]);
}

function requirePermission(room, user, permission, message) {
  if (!canUser(room, user, permission)) {
    throw new HttpError(403, 'FORBIDDEN', message || '没有该操作的权限');
  }
}

/** 管理类操作（PATCH 房间、查看/处理加入申请）：creator / admin。 */
function requireRoomAdmin(room, user) {
  if (!isRoomAdmin(room, user)) {
    throw new HttpError(403, 'FORBIDDEN', '只有房主或管理员可以执行该操作');
  }
}

function requireCreator(room, user) {
  if (room.creatorId !== user.id) {
    throw new HttpError(403, 'FORBIDDEN', '只有房主可以执行该操作');
  }
}

function assertNotDmRoom(room, action) {
  if (room.kind === 'dm') {
    throw new HttpError(400, 'INVALID_PARAMETER', `私聊不支持${action}`);
  }
}

// ---- 0.1.2 Telegram 式双模式：server（服务器密钥）/ e2ee（私密聊天） --------

/**
 * 房间加密模式。字段缺失按默认 `server` 处理（旧库由 store 启动迁移写入）。
 * @returns {'server'|'e2ee'}
 */
function roomEncryptionOf(room) {
  return room && room.encryption === 'e2ee' ? 'e2ee' : 'server';
}

/** 是否私密聊天（e2ee，恒为 1:1 DM）。 */
function isE2eeRoom(room) {
  return roomEncryptionOf(room) === 'e2ee';
}

/**
 * 房间的截屏保护状态（0.1.8）。
 *
 * 只对私密聊天有意义：e2ee 默认 `true`（禁止截屏/录屏，客户端据此加 FLAG_SECURE），
 * 存储里显式 `false` 才表示「允许截屏 + 截屏时提示对方」；普通房间恒 `false`
 * （服务器密钥模式没有截屏保护这个概念，也不会用这个字段做任何拦截）。
 */
function screenProtectedOf(room) {
  if (!isE2eeRoom(room)) return false;
  return room.screenProtected !== false;
}

/** 客户端传入的 encryption 参数（只接受 "server" / "e2ee"）。 */
function normalizeEncryptionMode(value) {
  if (value === undefined || value === null) return 'server';
  if (value === 'server' || value === 'e2ee') return value;
  throw new HttpError(400, 'INVALID_PARAMETER', 'encryption 必须是 "server" 或 "e2ee"');
}

/**
 * 包裹密钥 / 缺密钥清单只对私密聊天有意义：server 房间统一 409 `NOT_E2EE`
 * （普通房间的密钥由服务器保管，客户端不需要也不应该拿密钥）。
 */
function requireE2eeRoom(room, action = '该操作') {
  if (!isE2eeRoom(room)) {
    throw new HttpError(
      409,
      'NOT_E2EE',
      `该房间是服务器密钥模式（server），${action}只对私密聊天（e2ee）有效`,
    );
  }
}

/** 私密聊天的结构不可变：不能加人 / 改名 / 退出 / 转成普通房间。 */
function assertNotE2eeRoom(room, action) {
  if (isE2eeRoom(room)) {
    throw new HttpError(400, 'E2EE_IMMUTABLE', `私密聊天不支持${action}`);
  }
}

/**
 * 当前会话的设备 id（规范化后；老会话没有 deviceId 时 null）。
 * session.deviceId 来自 sessions.json（注册/登录时已校验过），这里再走一遍规范化防脏数据。
 */
function sessionDeviceId(session) {
  const rawDeviceId = session && typeof session.deviceId === 'string' ? session.deviceId : null;
  return normalizeDeviceId(rawDeviceId) || rawDeviceId || null;
}

/**
 * 设备绑定校验（私密聊天）：把当前 session 的设备绑到席位，并拒绝第三台设备。
 * @returns {{deviceId: string|null, bound: boolean}}
 */
function bindSecretChatDeviceOrThrow(room, user, session, action) {
  const deviceId = sessionDeviceId(session);
  const bound = store.bindSecretChatDevice(room.id, user.id, deviceId);
  if (bound && deviceId && bound !== deviceId) {
    throw new HttpError(
      403,
      'E2EE_DEVICE_UNAUTHORIZED',
      `该私密聊天已绑定其它设备，这台设备不能${action}`,
    );
  }
  return { deviceId, bound: Boolean(bound && deviceId && bound === deviceId) };
}

/**
 * 私密聊天的密钥视图（`GET /rooms/:id/keys` 与 `POST /rooms/:id/keys/rebind` 共用）。
 *
 * 结构必须与 0.1.2 起完全一致：`{epoch, keys, keysByEpoch, keyEpochs, deviceBound, deviceId,
 * encryption}`；0.1.11 只在其上**新增** `autoRebound` / `moved` / `previousDeviceId`。
 *
 * @param {object} room
 * @param {object} user
 * @param {string|null} deviceId 调用方会话的设备 id
 * @param {boolean} bound 当前设备是否持有席位
 */
function secretChatKeysPayload(room, user, deviceId, bound) {
  const view = bound
    ? store.getRoomKeysForUser(room.id, user.id)
    : store.emptyRoomKeysForUser(room.id);
  return { ...view, deviceBound: bound, deviceId, encryption: roomEncryptionOf(room) };
}

/**
 * 0.1.11：席位转移后通知**原席位设备**（WS 单播，按 deviceId 精确匹配）。
 *
 * 载荷固定 `{t, roomId, userId, fromDeviceId, toDeviceId, at}`：旧设备收到后可以清掉
 * 本地解密缓存、提示「密钥已移到新设备」。帧**不落库、不重放**——旧设备离线时
 * 这里返回 `notified: 0`，它下次 `GET /keys` 会看到 `deviceBound:false` 自行提示。
 *
 * @returns {{at: string, notified: number}}
 */
function notifySecretSeatMoved(room, userId, seat, at = nowIso()) {
  const notified = sendToDevice(userId, seat.previousDeviceId, {
    t: 'secret_seat_moved',
    roomId: room.id,
    userId,
    fromDeviceId: seat.previousDeviceId,
    toDeviceId: seat.deviceId,
    at,
  });
  serverLog.info('secret_seat_moved', {
    roomId: room.id,
    userId,
    fromDeviceId: seat.previousDeviceId,
    toDeviceId: seat.deviceId,
    notified,
  });
  return { at, notified };
}

/**
 * 消息收发的模式互斥校验（REST 与 WS 共用）：
 * - server 房间：只收明文 `text`，带 `enc` / `att` → 400 `ENC_NOT_ALLOWED`；
 * - e2ee 房间：只收加密信封（`enc` 必填、`text` 必须为空），明文 → 403 `E2EE_REQUIRED`，
 *   带 `forwardedFrom` 的转发 → 403 `FORWARD_FORBIDDEN`。
 */
function assertMessageEncryptionMode(room, input) {
  if (isE2eeRoom(room)) {
    if (input.forwardedFrom !== undefined && input.forwardedFrom !== null) {
      throw new HttpError(403, 'FORWARD_FORBIDDEN', '私密聊天的消息不能带转发来源（不支持转发）');
    }
    const rawText = input.text;
    if (rawText !== undefined && rawText !== null && rawText !== '') {
      if (typeof rawText !== 'string' || rawText.trim() !== '') {
        throw new HttpError(403, 'E2EE_REQUIRED', '私密聊天只接受加密信封 enc，不能发送明文 text');
      }
    }
    if (input.enc === undefined || input.enc === null) {
      throw new HttpError(400, 'ENC_REQUIRED', '私密聊天消息必须带 enc（客户端加密后的信封）');
    }
    return;
  }
  if ((input.enc !== undefined && input.enc !== null) || (input.att !== undefined && input.att !== null)) {
    throw new HttpError(
      400,
      'ENC_NOT_ALLOWED',
      '该房间由服务器保管密钥（server 模式），不接受 enc/att；请直接用 text（TLS 传输）',
    );
  }
}

// ---- 全服公告频道 / 禁言 / @所有人（0.1.1） ----

function isAnnouncementRoom(room) {
  return Boolean(room) && room.kind === 'announcement';
}

function requireAnnouncementRoom() {
  const room = store.getAnnouncementRoom();
  if (!room) throw new HttpError(404, 'ROOM_NOT_FOUND', '全服公告频道不存在');
  return room;
}

/** 全服公告发布权：服主恒可；announcementAdminPost 开启时，服主指定的发布人也可。 */
function canPostAnnouncement(room, user) {
  if (!isAnnouncementRoom(room) || !user) return false;
  if (room.creatorId === user.id) return true;
  if (!config.announcementAdminPost) return false;
  return Array.isArray(room.announcementPosters) && room.announcementPosters.includes(user.id);
}

/** 公告频道不能删房 / 退出 / 成员管理 / 单独转让 owner。 */
function requireAnnouncementWritable(room, action) {
  if (isAnnouncementRoom(room)) {
    throw new HttpError(403, 'READ_ONLY', `全服公告频道不支持${action}`);
  }
}

/**
 * 当前生效的个人禁言（到期即视为解除，读时判断，不需要定时任务）。
 * @returns {{until: string|null, retryAfterSeconds: number|null}|null}
 */
function activePersonalMute(room, userId) {
  const entry = room && room.mutes ? room.mutes[String(userId)] : null;
  if (!entry || typeof entry.until !== 'string') return null;
  const untilMs = Date.parse(entry.until);
  if (!Number.isFinite(untilMs)) return null;
  const now = Date.now();
  if (untilMs <= now) return null;
  return { until: entry.until, retryAfterSeconds: Math.ceil((untilMs - now) / 1000) };
}

/**
 * 发送消息前的禁言判定：房主永远不受限；管理员不受全员禁言限制；
 * 个人禁言优先（管理员也可能被房主单独禁言）。
 */
function muteStateFor(room, userId) {
  const role = roomRoleOf(room, userId);
  if (!role || role === 'creator') return null;
  const personal = activePersonalMute(room, userId);
  if (personal) return { source: 'member', ...personal };
  if (!room.muteAll || role === 'admin') return null;
  const now = Date.now();
  const untilMs = typeof room.muteAllUntil === 'string' ? Date.parse(room.muteAllUntil) : null;
  if (Number.isFinite(untilMs) && untilMs <= now) return null;
  return {
    source: 'all',
    until: Number.isFinite(untilMs) ? room.muteAllUntil : null,
    retryAfterSeconds: Number.isFinite(untilMs) ? Math.ceil((untilMs - now) / 1000) : null,
  };
}

/** @所有人 权限：creator / admin / 拥有 pinMessages 权限位的成员。 */
function assertMentionsAllAllowed(room, user) {
  const role = roomRoleOf(room, user.id);
  const allowed =
    role === 'creator' || role === 'admin' || canUser(room, user, 'pinMessages');
  if (!allowed) {
    throw new HttpError(403, 'FORBIDDEN', '你没有 @所有人 的权限');
  }
}

/** @所有人 限频（每人每小时 3 次，内存计数，重启清零）。 */
function consumeMentionsAllQuota(userId) {
  const key = String(userId);
  const now = Date.now();
  const recent = (mentionsAllUsage.get(key) || []).filter(
    (timestamp) => now - timestamp < MENTIONS_ALL_WINDOW_MS,
  );
  if (recent.length >= MENTIONS_ALL_LIMIT) {
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((recent[0] + MENTIONS_ALL_WINDOW_MS - now) / 1000),
    );
    throw new HttpError(
      429,
      'TOO_MANY_MENTIONS',
      `@所有人 每小时最多 ${MENTIONS_ALL_LIMIT} 次，请稍后再试`,
      { 'Retry-After': String(retryAfterSeconds) },
      { retryAfterSeconds },
    );
  }
  recent.push(now);
  mentionsAllUsage.set(key, recent);
}

/** 群公告板对外结构：{text, updatedAt, updatedBy, updatedByName, readByCount, memberCount}。 */
function publicNotice(room) {
  const notice = room && room.notice && typeof room.notice === 'object' ? room.notice : {};
  const reads =
    room && room.noticeReads && typeof room.noticeReads === 'object' ? room.noticeReads : {};
  let audience;
  if (isAnnouncementRoom(room)) {
    // 公告频道所有活跃用户都是受众（隐式成员）。
    audience = [...store.users.values()].filter((user) => !user.deletedAt).map((user) => user.id);
  } else {
    audience = Array.isArray(room.members) ? [...room.members] : [];
  }
  const audienceSet = new Set(audience);
  const readByCount = Object.keys(reads).filter((userId) => audienceSet.has(userId)).length;
  const updatedBy = typeof notice.updatedBy === 'string' ? notice.updatedBy : null;
  const updater = updatedBy ? store.getUser(updatedBy) : null;
  return {
    text: typeof notice.text === 'string' ? notice.text : '',
    updatedAt: typeof notice.updatedAt === 'string' ? notice.updatedAt : null,
    updatedBy,
    updatedByName: updater ? displayNickname(updater) : null,
    readByCount,
    memberCount: audienceSet.size,
  };
}

/** 通话被叫关系：双方是好友，或至少同在一个房间（全服公告不算共同房间）。 */
function canRelayCall(fromUserId, toUserId) {
  if (store.areFriends(fromUserId, toUserId)) return true;
  return store
    .listRoomsForUser(fromUserId)
    .some((room) => room.kind !== 'announcement' && room.members.includes(toUserId));
}

function requireMessage(messageId) {
  const ref = store.getMessage(String(messageId || ''));
  if (!ref) throw new HttpError(404, 'MESSAGE_NOT_FOUND', '消息不存在');
  return ref;
}

function requirePost(postId) {
  const post = store.getPost(String(postId || ''));
  if (!post) throw new HttpError(404, 'POST_NOT_FOUND', '动态不存在');
  return post;
}

function requirePostAuthor(post, user) {
  if (post.authorId !== user.id) {
    throw new HttpError(403, 'FORBIDDEN', '只能操作自己发布的动态');
  }
}

function requireFriendRequest(requestId) {
  const request = store.getFriendRequest(String(requestId || ''));
  if (!request) throw new HttpError(404, 'REQUEST_NOT_FOUND', '好友申请不存在');
  return request;
}

function assertRequestRecipient(request, user) {
  if (request.toId !== user.id) {
    throw new HttpError(403, 'FORBIDDEN', '只有被申请方可以处理好友申请');
  }
}

function requireJoinRequest(requestId, roomId) {
  const request = store.getJoinRequest(String(requestId || ''));
  if (!request || request.roomId !== String(roomId)) {
    throw new HttpError(404, 'JOIN_REQUEST_NOT_FOUND', '加入申请不存在');
  }
  return request;
}

/**
 * 取一条**发给当前用户**、还没处理的群邀请。
 *
 * 别人的邀请一律 403（不泄露它是否存在），已处理过的 409。
 */
function requireRoomInviteForMe(inviteId, user) {
  const invite = store.getRoomInvite(String(inviteId || ''));
  if (!invite) {
    throw new HttpError(404, 'INVITE_NOT_FOUND', '邀请不存在或已处理');
  }
  if (invite.inviteeId !== user.id) {
    throw new HttpError(403, 'FORBIDDEN', '只能处理发给自己的群邀请');
  }
  if (invite.status !== 'pending') {
    throw new HttpError(409, 'INVITE_NOT_PENDING', '该邀请已处理');
  }
  return invite;
}

function isVisible(message, userId) {
  if (message.deletedAt) return false;
  const deletedFor = Array.isArray(message.deletedFor) ? message.deletedFor : [];
  return !deletedFor.includes(userId);
}

// ---------------------------------------------------------------------------
// 序列化
// ---------------------------------------------------------------------------

function toPublicUser(user) {
  return {
    id: user.id,
    nickname: user.nickname,
    createdAt: user.createdAt,
    ...profileFieldsOf(user),
  };
}

const DELETED_USER_NAME = '已注销用户';

/** 已注销用户的展示名（历史 senderName 仍保留原昵称快照）。 */
function displayNickname(user) {
  return user && user.deletedAt ? DELETED_USER_NAME : user ? user.nickname : null;
}

function toPublicRoom(room, viewer) {
  const members = room.members
    .map((id) => store.getUser(id))
    .filter(Boolean)
    .map((user) => ({
      id: user.id,
      nickname: displayNickname(user),
      role: roomRoleOf(room, user.id),
      // 0.1.10 群名片（群内昵称）：没设过为 null，客户端回落 nickname。
      cardName: roomCardNameOf(room, user.id),
      deleted: Boolean(user.deletedAt),
      ...profileFieldsOf(user),
    }));
  let name = room.name;
  if (room.kind === 'dm' && viewer) {
    const otherId = room.members.find((id) => id !== viewer.id);
    const other = otherId ? store.getUser(otherId) : null;
    if (other) name = displayNickname(other) || '账户已注销';
  }
  const creator = room.creatorId ? store.getUser(room.creatorId) : null;
  const creatorDeleted = Boolean(room.creatorDeleted) || Boolean(creator && creator.deletedAt);
  const announcement = isAnnouncementRoom(room);
  // 全员禁言到期后按“已解除”返回（客户端无需自己算时间；存储里的标记保留到下次 PATCH）。
  const muteAllUntilMs =
    typeof room.muteAllUntil === 'string' ? Date.parse(room.muteAllUntil) : null;
  const muteAllExpired = Number.isFinite(muteAllUntilMs) && muteAllUntilMs <= Date.now();
  const muteAllActive = Boolean(room.muteAll) && !muteAllExpired;
  return {
    id: room.id,
    name,
    kind: room.kind,
    // 0.1.2：server（服务器保管密钥，默认）/ e2ee（私密聊天，仅 1:1 DM，创建后不可改）。
    encryption: roomEncryptionOf(room),
    // 0.1.8：私密聊天的「禁止截屏与录屏」（e2ee 默认 true；普通房间恒 false）。
    screenProtected: screenProtectedOf(room),
    description: room.description || '',
    creatorId: room.creatorId ?? null,
    creatorDeleted,
    creatorName: creatorDeleted ? DELETED_USER_NAME : creator ? creator.nickname : null,
    role: viewer ? roomRoleOf(room, viewer.id) : null,
    defaultPermissions: room.defaultPermissions ? { ...room.defaultPermissions } : null,
    joinApproval: Boolean(room.joinApproval),
    members,
    createdAt: room.createdAt,
    // 0.1.1 群管理扩展（只增字段）：全服公告固定置顶；禁言状态给客户端渲染输入栏。
    pinned: announcement,
    publicRead: announcement ? true : Boolean(room.publicRead),
    publicWrite: announcement ? false : Boolean(room.publicWrite),
    muteAll: muteAllActive,
    muteAllUntil:
      muteAllActive && typeof room.muteAllUntil === 'string' ? room.muteAllUntil : null,
    ...(announcement
      ? {
          canPost: viewer ? canPostAnnouncement(room, viewer) : false,
          announcementPosters: Array.isArray(room.announcementPosters)
            ? [...room.announcementPosters]
            : [],
        }
      : {}),
    // 0.1.5 草稿：只给发起请求的本人（同账号各设备看到的是同一份），别人拿不到。
    draft: viewer ? store.getRoomDraft(room.id, viewer.id) : null,
  };
}

/**
 * `GET /rooms` 是否走「精简模式」（不内嵌成员列表）：
 * `?compact=1` / `?withMembers=0` → 精简；`?withMembers=1`（或不传）→ 带成员（默认，向后兼容）。
 */
function wantsCompactRoomList(url) {
  // 0.1.10：低带宽模式下**默认精简**（显式 ?withMembers=1 仍可取全量）。
  const lowBandwidthDefault = isLowBandwidthMode();
  if (!url || typeof url.searchParams?.get !== 'function') return lowBandwidthDefault;
  const withMembers = url.searchParams.get('withMembers');
  if (withMembers !== null && withMembers !== '') {
    const value = String(withMembers).trim().toLowerCase();
    return value === '0' || value === 'false' || value === 'no';
  }
  const compact = url.searchParams.get('compact');
  if (compact !== null && compact !== '') {
    const value = String(compact).trim().toLowerCase();
    return value === '1' || value === 'true' || value === 'yes';
  }
  return lowBandwidthDefault;
}

/**
 * 会话列表里的一项：`toPublicRoom` 的完整对象 + `memberCount`。
 *
 * - 默认（compact=false）：成员列表照旧内嵌（老客户端依赖，见 GET /rooms 注释）；
 * - compact=true：**去掉 `members`**，只留 `memberCount`，大群列表能省掉最多几十 KB/次。
 */
function toRoomListItem(room, viewer, compact) {
  const base = toPublicRoom(room, viewer);
  // 0.1.10：每个列表项都带 lowBandwidth，客户端不必再单独请求 /server/info 就知道
  // 当前服务器是不是低带宽模式（数组响应不能加顶层字段，所以放在每一项上）。
  const lowBandwidth = isLowBandwidthMode();
  if (!compact) {
    return { ...base, memberCount: base.members.length, lowBandwidth };
  }
  const { members, ...rest } = base;
  return {
    ...rest,
    memberCount: Array.isArray(members) ? members.length : 0,
    lowBandwidth,
  };
}

/** `GET /rooms/:id/members` 的一项：id/nickname/role/online/deleted + 资料字段。 */
function toPublicRoomMember(room, user) {
  const personalMute = activePersonalMute(room, user.id);
  return {
    id: user.id,
    nickname: displayNickname(user),
    role: roomRoleOf(room, user.id),
    // 0.1.10 群名片（群内昵称）：没设过为 null
    cardName: roomCardNameOf(room, user.id),
    online: !user.deletedAt && isUserOnline(user.id),
    deleted: Boolean(user.deletedAt),
    // 0.1.1：单人禁言到期时间（未禁言/已到期为 null）。
    muteUntil: personalMute ? personalMute.until : null,
    ...profileFieldsOf(user),
  };
}

function toPublicJoinRequest(request) {
  const user = store.getUser(request.userId);
  const room = store.getRoom(request.roomId);
  return {
    id: request.id,
    roomId: request.roomId,
    userId: request.userId,
    nickname: user ? user.nickname : null,
    roomName: room ? room.name : null,
    message: request.message ?? null,
    status: request.status,
    createdAt: request.createdAt,
    respondedAt: request.respondedAt ?? null,
  };
}

/**
 * `GET /rooms/invites` 的一项：**群邀请**（别人邀请我进群，待我处理）。
 *
 * 两种状态都可能出现在这里：
 * - 审核制（默认）：`status:'pending'`，我还**不是**成员，点同意才进群；
 * - 强制拉入（`force`）：我**已经是**成员，这条只是回执，拒绝 = 退出该群。
 *
 * 字段统一给客户端「群审核」页面用：roomId / roomName / inviterName / targetName /
 * status / createdAt。
 */
function toPublicRoomInvite(invite) {
  const room = store.getRoom(invite.roomId);
  const inviter = store.getUser(invite.inviterId);
  const invitee = store.getUser(invite.inviteeId);
  return {
    id: invite.id,
    type: 'invite',
    roomId: invite.roomId,
    roomName: room ? room.name : null,
    inviterId: invite.inviterId,
    inviterName: inviter ? displayNickname(inviter) : null,
    // targetName = 这条邀请涉及的人（被邀请人，也就是收件人本人）。
    targetId: invite.inviteeId,
    targetName: invitee ? displayNickname(invitee) : null,
    createdAt: invite.createdAt,
    status: invite.status,
  };
}

/**
 * `GET /rooms/invites` 的一项：**待我审批的入群申请**。
 *
 * 一套字段（roomId / roomName / inviterName / targetName / status / createdAt）跟邀请
 * 完全一致，客户端同一个「群审核」页面用两个 Tab 渲染；`type` 区分动作：
 * `join_request` 走 `POST /rooms/:id/join-requests/:requestId/approve|reject`。
 */
function toPublicJoinRequestInvite(request) {
  const room = store.getRoom(request.roomId);
  const applicant = store.getUser(request.userId);
  return {
    id: `jr:${request.id}`,
    type: 'join_request',
    requestId: request.id,
    roomId: request.roomId,
    roomName: room ? room.name : null,
    // 申请入群的人就是这条请求的「发起方」，沿用 inviterName 让客户端只需一套字段。
    inviterId: request.userId,
    inviterName: applicant ? displayNickname(applicant) : null,
    userId: request.userId,
    userName: applicant ? displayNickname(applicant) : null,
    // targetName 跟 invite 同义：这条记录涉及的那个人（这里就是申请人）。
    targetId: request.userId,
    targetName: applicant ? displayNickname(applicant) : null,
    message: request.message ?? null,
    createdAt: request.createdAt,
    status: request.status,
  };
}

// ---------------------------------------------------------------------------
// 加入房间（邀请码 / roomId 共用逻辑）
// ---------------------------------------------------------------------------

/** 给房间的 creator/admin 在线连接推送事件（如 join_request）。 */
function notifyRoomAdmins(room, payload) {
  if (!wss) return;
  for (const memberId of room.members) {
    const role = roomRoleOf(room, memberId);
    if (role !== 'creator' && role !== 'admin') continue;
    sendToUser(memberId, payload);
  }
}

function assertRoomJoinable(room, user) {
  if (room.members.includes(user.id)) {
    throw new HttpError(409, 'ALREADY_MEMBER', '你已经是该房间成员');
  }
  if (config.memberCap > 0 && room.members.length >= config.memberCap) {
    throw new HttpError(403, 'ROOM_FULL', `房间成员已达上限（${config.memberCap} 人）`);
  }
}

/** 直接加入（joinApproval=false 或管理员审批通过）：写入成员并广播。 */
function joinRoomDirectly(room, user) {
  store.addRoomMember(room.id, user.id, 'member');
  broadcastMemberChange(room, { t: 'member_joined', roomId: room.id, userId: user.id });
  return room;
}

/** 创建 pending 加入申请，并给在线管理员推送 join_request。 */
function createRoomJoinRequest(room, user, message = null) {
  if (store.findPendingJoinRequest(room.id, user.id)) {
    throw new HttpError(409, 'REQUEST_PENDING', '已提交过加入申请，等待审批');
  }
  const request = store.createJoinRequest({ roomId: room.id, userId: user.id, message });
  notifyRoomAdmins(room, { t: 'join_request', request: toPublicJoinRequest(request) });
  return request;
}

/** 按 {code} 或 {roomId} 解析目标房间（二选一）。 */
function resolveJoinTargetRoom(body) {
  const hasCode = typeof body.code === 'string' && body.code.trim() !== '';
  const hasRoomId = typeof body.roomId === 'string' && body.roomId.trim() !== '';
  if (hasCode === hasRoomId) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'code 与 roomId 必须二选一');
  }
  if (hasCode) {
    const code = normalizeInviteCodeParam(body.code);
    const room = store.findRoomByInviteCode(code);
    if (!room) throw new HttpError(404, 'INVITE_LINK_INVALID', '邀请链接无效或已重置');
    return room;
  }
  const room = store.getRoom(String(body.roomId).trim());
  if (!room) throw new HttpError(404, 'ROOM_NOT_FOUND', '房间不存在');
  return room;
}

/** 邀请链接预览（只需公开字段，不暴露成员隐私细节以外的东西）。 */
function toInvitePreview(room, viewer) {
  return {
    roomId: room.id,
    name: room.name,
    kind: room.kind,
    description: room.description || '',
    memberCount: room.members.length,
    joinApproval: Boolean(room.joinApproval),
    alreadyMember: viewer ? room.members.includes(viewer.id) : false,
  };
}

function toPublicMessage(message, room = null) {
  // 注意：很多地方是 `.map(toPublicMessage)`，第二个实参会被传成**数组下标**，
  // 所以这里必须校验「真的是房间对象」，不能只判空。
  const cardRoom =
    room && typeof room === 'object' && typeof room.id === 'string'
      ? room
      : store.getRoom(message.roomId);
  const senderCardName = roomCardNameOf(cardRoom, message.senderId);
  return {
    id: message.id,
    roomId: message.roomId,
    seq: message.seq,
    senderId: message.senderId,
    senderName: message.senderName,
    // 0.1.10 群名片：发送者的群内昵称（没设过为 null，客户端回落 senderName）
    senderCardName,
    senderDisplayName: senderCardName || message.senderName,
    text: message.text,
    kind: message.kind ?? null,
    // 0.1.13 名片：`cardUserId` 是原始引用（目标注销后仍然是那个 id），
    // `cardUser` 是**当下**解析出来的公开资料；人没了就是 null，客户端退回文本渲染。
    cardUserId: message.cardUserId ?? null,
    cardUser: toCardUser(resolveCardTargetUser(message.cardUserId)),
    attachmentId: message.attachmentId ?? null,
    enc: message.enc ?? null,
    // 0.1.2：私密聊天的加密附件信封（server 房间恒为 null）。
    att: message.att ?? null,
    durationMs: message.durationMs ?? null,
    replyToId: message.replyToId ?? null,
    forwardedFrom: message.forwardedFrom ?? null,
    // 0.1.1：@所有人（旧消息没有该字段，按 false 返回）。
    mentionsAll: Boolean(message.mentionsAll),
    pinned: Boolean(message.pinned),
    editedAt: message.editedAt ?? null,
    deletedAt: message.deletedAt ?? null,
    deletedFor: Array.isArray(message.deletedFor) ? [...message.deletedFor] : [],
    createdAt: message.createdAt,
    clientMsgId: message.clientMsgId ?? null,
    // 0.1.3：服务器生命周期系统消息（关停/迁移公告）。普通消息恒为 false / null。
    system: Boolean(message.system),
    systemEvent: message.systemEvent ?? null,
    lifecycleState: message.lifecycleState ?? null,
    migrateUrl: message.migrateUrl ?? null,
    migrateName: message.migrateName ?? null,
  };
}

function toPublicPost(post) {
  return {
    id: post.id,
    authorId: post.authorId,
    authorName: post.authorName,
    text: post.text,
    attachmentId: post.attachmentId ?? null,
    createdAt: post.createdAt,
    archived: Boolean(post.archived),
  };
}

function toPublicFriend(friend, friendship, viewerId) {
  const remarks =
    friendship && friendship.remarks && typeof friendship.remarks === 'object'
      ? friendship.remarks
      : {};
  const remark = typeof remarks[String(viewerId)] === 'string' ? remarks[String(viewerId)] : null;
  return {
    id: friend.id,
    nickname: friend.nickname,
    remark,
    createdAt: friendship ? friendship.createdAt : null,
    ...profileFieldsOf(friend),
  };
}

function toPublicFriendRequest(request) {
  const from = store.getUser(request.fromId);
  const to = store.getUser(request.toId);
  return {
    id: request.id,
    fromId: request.fromId,
    fromNickname: from ? from.nickname : null,
    toId: request.toId,
    toNickname: to ? to.nickname : null,
    message: request.message ?? null,
    status: request.status,
    createdAt: request.createdAt,
    respondedAt: request.respondedAt ?? null,
  };
}

function toPublicBlockedUser(user) {
  return { id: user.id, nickname: user.nickname };
}

// ---------------------------------------------------------------------------
// 消息业务（REST 与 WS 共用）
// ---------------------------------------------------------------------------

/** 房间内有成员拉黑了发送者时拒绝发送（对 DM / 群 / 频道一致生效）。 */
function assertSenderNotBlocked(room, sender) {
  for (const memberId of room.members) {
    if (memberId === sender.id) continue;
    if (store.isBlocked(memberId, sender.id)) {
      throw new HttpError(403, 'BLOCKED', '对方已将你拉黑，无法发送消息');
    }
  }
}

/**
 * 创建消息（REST 与 WS 共用）。
 * @param {object} room 房间
 * @param {object} user 发送者
 * @param {object} input 客户端载荷
 * @param {{trustedForward?: boolean, deviceId?: string|null}} options
 *   trustedForward：只有服务器内部转发路径可以设置 forwardedFrom；
 *   deviceId：私密聊天的设备绑定判定（第三台设备不能发）。
 */
function createMessage(room, user, input = {}, options = {}) {
  const trustedForward = Boolean(options && options.trustedForward);
  assertSenderNotBlocked(room, user);
  if (isAnnouncementRoom(room)) {
    // 全服公告：只有服主（以及开关打开时服主指定的发布人）能发，其他人只能读。
    if (!canPostAnnouncement(room, user)) {
      throw new HttpError(403, 'READ_ONLY', '全服公告只有服主可以发布');
    }
  } else {
    requirePermission(
      room,
      user,
      'sendMessages',
      room.kind === 'channel' ? '当前频道仅管理员可发言' : '你没有发言权限',
    );
  }
  // 禁言判定：全员禁言（管理员/房主豁免）与个人禁言（到期自动解除）。
  const mute = muteStateFor(room, user.id);
  if (mute) {
    throw new HttpError(
      403,
      'MUTED',
      mute.source === 'all' ? '全员禁言中，暂时不能发言' : '你已被禁言，暂时不能发言',
      mute.retryAfterSeconds ? { 'Retry-After': String(mute.retryAfterSeconds) } : null,
      {
        retryAfterSeconds: mute.retryAfterSeconds,
        muteUntil: mute.until,
        muteAll: mute.source === 'all',
      },
    );
  }
  // ---- 0.1.2 双模式互斥：server 房间只收明文，e2ee 房间只收加密信封 ----
  assertMessageEncryptionMode(room, input);
  const e2ee = isE2eeRoom(room);
  if (e2ee) {
    // 私密聊天只在绑定设备上可用：第三台设备（同账号）不能发消息。
    bindSecretChatDeviceOrThrow(room, user, { deviceId: options ? options.deviceId : null }, '发送消息');
  }
  const kind = normalizeMessageKind(input.kind);
  // 0.1.13 名片：`kind=card` 必须带 `cardUserId`，且目标必须是本服务器的活跃用户；
  // 其它 kind 带上 `cardUserId` 一律 400（避免把名片字段挂到图片/文件上，读回来没人懂）。
  const cardUserId = normalizeCardUserId(input.cardUserId);
  if (kind === 'card') {
    if (!cardUserId) {
      throw new HttpError(400, 'INVALID_CARD_USER', '名片消息必须带 cardUserId');
    }
    requireCardTargetUser(cardUserId);
  } else if (cardUserId) {
    throw new HttpError(400, 'INVALID_CARD_USER', '只有 kind=card 的消息才能带 cardUserId');
  }
  const attachmentId = normalizeAttachmentId(input.attachmentId);
  const enc = e2ee ? normalizeMessageEnc(input.enc, MAX_E2EE_ENVELOPE_JSON_LENGTH) ?? null : null;
  const att = e2ee ? normalizeMessageAtt(input.att) ?? null : null;
  // 语音消息：客户端必须带 durationMs（0~300000），服务器只存不解释。
  let durationMs = null;
  if (input.durationMs !== undefined && input.durationMs !== null) {
    durationMs = normalizeDurationMs(input.durationMs);
  }
  if (kind === 'voice' && durationMs === null) {
    throw new HttpError(400, 'INVALID_PARAMETER', '语音消息需要 durationMs（0~300000 毫秒）');
  }
  // 带附件/语音的消息允许空 text（纯图片/文件/语音）；普通消息仍然必须非空。
  // 私密聊天永远不存明文：text 恒为空字符串，内容只在 enc/att 信封里。
  const text = e2ee ? '' : normalizeText(input.text, Boolean(kind || attachmentId));
  const clientMsgId = normalizeClientMsgId(input.clientMsgId);
  const mentionsAll = normalizeMentionsAll(input.mentionsAll);

  if (clientMsgId) {
    const existing = store
      .messagesBox(room.id)
      .messages.find((message) => message.senderId === user.id && message.clientMsgId === clientMsgId);
    if (existing) return { message: existing, created: false };
  }

  let replyToId = null;
  if (input.replyToId !== undefined && input.replyToId !== null && input.replyToId !== '') {
    replyToId = String(input.replyToId);
    const ref = store.getMessage(replyToId);
    if (!ref || ref.roomId !== room.id) {
      throw new HttpError(400, 'INVALID_REPLY', '被回复的消息不存在');
    }
  }

  let forwardedFrom = null;
  // 客户端不能自填转发来源，只有服务器内部转发路径可以设置。
  if (trustedForward && input.forwardedFrom !== undefined && input.forwardedFrom !== null) {
    forwardedFrom = String(input.forwardedFrom).slice(0, MAX_NICKNAME_LENGTH);
  }

  // @所有人：权限 + 每人每小时 3 次（放在全部参数校验/幂等去重之后，失败请求不占配额）。
  if (mentionsAll) {
    assertMentionsAllAllowed(room, user);
    consumeMentionsAllQuota(user.id);
  }

  const box = store.messagesBox(room.id);
  const message = {
    id: newId('m'),
    roomId: room.id,
    seq: box.lastSeq + 1,
    senderId: user.id,
    senderName: user.nickname,
    text,
    kind,
    // 0.1.13 名片：`kind=card` 时指向的那个人（客户端据此渲染头像 + 昵称 + ID）。
    cardUserId,
    attachmentId,
    enc,
    att,
    durationMs,
    replyToId,
    forwardedFrom,
    mentionsAll,
    pinned: false,
    pinnedAt: null,
    editedAt: null,
    deletedAt: null,
    deletedFor: [],
    createdAt: nowIso(),
    clientMsgId,
  };
  store.appendMessage(message);
  return { message, created: true };
}

function editMessage(user, messageId, input, options = {}) {
  const patch = typeof input === 'string' ? { text: input } : input || {};
  const ref = requireMessage(messageId);
  const room = requireRoom(ref.roomId);
  requireMembership(room, user);
  if (isE2eeRoom(room)) {
    // 和发消息一致：私密聊天只在绑定设备上可编辑（第三台设备没有密钥，也不该改密文）。
    bindSecretChatDeviceOrThrow(room, user, { deviceId: options ? options.deviceId : null }, '编辑消息');
  }
  const message = ref.message;
  if (message.senderId !== user.id) {
    throw new HttpError(403, 'FORBIDDEN', '只能编辑自己发送的消息');
  }
  if (message.deletedAt) {
    throw new HttpError(409, 'MESSAGE_DELETED', '消息已删除，无法编辑');
  }
  const deletedFor = Array.isArray(message.deletedFor) ? message.deletedFor : [];
  if (deletedFor.includes(user.id)) {
    throw new HttpError(404, 'MESSAGE_NOT_FOUND', '消息不存在');
  }
  // ---- 0.1.2 双模式互斥（编辑同样生效） ----
  const e2ee = isE2eeRoom(room);
  if (e2ee) {
    if (patch.text !== undefined && patch.text !== null && String(patch.text).trim() !== '') {
      throw new HttpError(403, 'E2EE_REQUIRED', '私密聊天只能编辑加密信封 enc，不能写入明文 text');
    }
    if (patch.enc === undefined && patch.att === undefined) {
      throw new HttpError(400, 'ENC_REQUIRED', '私密聊天编辑必须带 enc（或 att）');
    }
  } else if (
    (patch.enc !== undefined && patch.enc !== null) ||
    (patch.att !== undefined && patch.att !== null)
  ) {
    throw new HttpError(400, 'ENC_NOT_ALLOWED', '该房间由服务器保管密钥（server 模式），不接受 enc/att');
  }
  const hasAttachment = Boolean(message.kind || message.attachmentId);
  message.text = e2ee ? '' : normalizeText(patch.text, hasAttachment);
  if (e2ee) {
    if (patch.enc !== undefined) {
      message.enc = normalizeMessageEnc(patch.enc, MAX_E2EE_ENVELOPE_JSON_LENGTH);
    }
    if (patch.att !== undefined) message.att = normalizeMessageAtt(patch.att);
  }
  message.editedAt = nowIso();
  store.saveMessage(message);
  broadcastRoom(room.id, { t: 'edited', message: toPublicMessage(message) });
  return message;
}

function deleteMessage(user, messageId, scope) {
  const ref = requireMessage(messageId);
  const room = requireRoom(ref.roomId);
  requireMembership(room, user);
  const message = ref.message;

  if (scope === 'me') {
    if (message.deletedAt) return message; // 已经对所有人删除，无需再记录
    if (!Array.isArray(message.deletedFor)) message.deletedFor = [];
    if (!message.deletedFor.includes(user.id)) {
      message.deletedFor.push(user.id);
      store.saveMessage(message);
    }
    broadcastRoom(room.id, {
      t: 'deleted',
      messageId: message.id,
      roomId: room.id,
      scope: 'me',
      userId: user.id,
    });
    return message;
  }

  if (scope === 'all') {
    // 作者可以删自己的；creator/admin 或拥有 deleteMessages 权限的成员可以删别人的。
    // 私聊里只能删自己的消息（DM 不受房间权限位影响）。
    if (message.senderId !== user.id) {
      if (room.kind === 'dm') {
        throw new HttpError(403, 'FORBIDDEN', '只能删除自己发送的消息');
      }
      requirePermission(room, user, 'deleteMessages', '你没有删除他人消息的权限');
    } else if (!canUser(room, user, 'deleteMessages')) {
      // 0.1.1：普通成员撤回自己的消息只有 2 分钟窗口；有 deleteMessages 权限的不限时。
      const createdMs = Date.parse(message.createdAt);
      if (Number.isFinite(createdMs) && Date.now() - createdMs > RECALL_WINDOW_MS) {
        throw new HttpError(403, 'TOO_LATE', '超过 2 分钟，不能撤回了');
      }
    }
    if (!message.deletedAt) {
      message.deletedAt = nowIso();
      message.pinned = false;
      message.pinnedAt = null;
      store.saveMessage(message);
      broadcastRoom(room.id, {
        t: 'deleted',
        messageId: message.id,
        roomId: room.id,
        scope: 'all',
        senderId: message.senderId,
      });
    }
    return message;
  }

  throw new HttpError(400, 'INVALID_SCOPE', 'scope 必须是 me 或 all');
}

function setPinned(user, messageId, pinned) {
  const ref = requireMessage(messageId);
  const room = requireRoom(ref.roomId);
  requireMembership(room, user);
  const message = ref.message;
  if (!isVisible(message, user.id)) {
    throw new HttpError(404, 'MESSAGE_NOT_FOUND', '消息不存在');
  }
  requirePermission(room, user, 'pinMessages', '你没有置顶/取消置顶的权限');
  message.pinned = Boolean(pinned);
  message.pinnedAt = message.pinned ? nowIso() : null;
  store.saveMessage(message);
  broadcastRoom(room.id, {
    t: message.pinned ? 'pinned' : 'unpinned',
    message: toPublicMessage(message),
  });
  return message;
}

function forwardMessage(user, messageId, targetRoomId) {
  const targetRoom = requireRoom(targetRoomId);
  requireMembership(targetRoom, user);
  // 0.1.2：私密聊天双向禁止转发——不能转发进来（转发会带 forwardedFrom，等于把
  // 第三方的内容塞进端到端加密的会话），也不能转发出去。
  if (isE2eeRoom(targetRoom)) {
    throw new HttpError(403, 'FORWARD_FORBIDDEN', '私密聊天不能接收转发消息');
  }
  const ref = requireMessage(messageId);
  const sourceRoom = requireRoom(ref.roomId);
  requireMembership(sourceRoom, user);
  if (isE2eeRoom(sourceRoom)) {
    throw new HttpError(403, 'FORWARD_FORBIDDEN', '私密聊天的消息不能转发到其它房间');
  }
  if (!isVisible(ref.message, user.id)) {
    throw new HttpError(404, 'MESSAGE_NOT_FOUND', '消息不存在');
  }
  // 转发复制文本与附件引用；enc 不复制（密文与房间/epoch 绑定，客户端应重新加密）。
  const forwardInput = {
    text: ref.message.text,
    forwardedFrom: ref.message.senderName,
  };
  if (ref.message.kind) forwardInput.kind = ref.message.kind;
  // 0.1.13 名片：名片可以转发（「把这个人转给另一个群」），目标是同一条引用。
  // 目标已经注销/不存在时 **降级成纯文本**（kind 一起丢掉）：服务端不接受没有
  // 目标的名片消息，而历史文本本来就带着昵称和 ID，用户仍然看得懂。
  if (ref.message.kind === 'card' && ref.message.cardUserId) {
    if (resolveCardTargetUser(ref.message.cardUserId)) {
      forwardInput.cardUserId = ref.message.cardUserId;
    } else {
      delete forwardInput.kind;
    }
  }
  if (ref.message.attachmentId) forwardInput.attachmentId = ref.message.attachmentId;
  if (ref.message.durationMs !== undefined && ref.message.durationMs !== null) {
    forwardInput.durationMs = ref.message.durationMs;
  }
  const { message } = createMessage(targetRoom, user, forwardInput, { trustedForward: true });
  broadcastRoom(targetRoom.id, { t: 'message', message: toPublicMessage(message) });
  // 0.1.13+：转发带附件的消息 = 目标群里多了一个文件，同样推 `file_added`。
  broadcastFileAdded(targetRoom, message);
  return message;
}

/**
 * 历史消息一页（`GET /rooms/:id/messages`）。
 *
 * 两个游标、两个方向，语义对称（`0` 在两边都表示「不限」）：
 * - `afterSeq`：取 seq **大于**它的那一页（往新翻，客户端追新消息用）；
 * - `beforeSeq`：取 seq **小于**它的那一页（往旧翻，「加载更多历史」用）；
 *   `beforeSeq=0` = 上界不限 → 返回**最新**的一页（客户端首次进房间就这么拉）；
 *   两个都给时是两者取交集（窗口 `afterSeq < seq < beforeSeq`）。
 *
 * 返回里除了既有的 `messages` / `lastSeq`，还多了两个**加法字段**（老客户端忽略）：
 * - `firstSeq`：本页第一条的 seq（空页为 `null`）；反向翻页时拿它当下一页游标；
 * - `hasMore`：同方向**继续翻**是否还有内容（`beforeSeq` = 更早的还有；`afterSeq` = 更新的还有）。
 */
function listMessages(room, user, afterSeq, limit, beforeSeq = null) {
  const box = store.messagesBox(room.id);
  const backward = beforeSeq !== null && beforeSeq !== undefined;
  // `beforeSeq=0` 是「不限上界」（与 `afterSeq=0` 表示「不限下界」对称），不是「seq < 0」。
  const upper = backward && beforeSeq > 0 ? beforeSeq : Infinity;
  const inRange = box.messages
    .filter((message) => message.seq > afterSeq && message.seq < upper)
    .filter((message) => isVisible(message, user.id))
    .sort((a, b) => a.seq - b.seq);
  if (!backward) {
    const page = inRange.slice(0, limit);
    return {
      messages: page.map(toPublicMessage),
      lastSeq: box.lastSeq,
      firstSeq: page.length > 0 ? page[0].seq : null,
      hasMore: inRange.length > page.length,
    };
  }
  // 反向：取「紧挨着上界之前」的那一页 —— 也就是尾部 limit 条（仍按 seq 升序返回）。
  const start = Math.max(0, inRange.length - limit);
  const page = inRange.slice(start);
  return {
    messages: page.map(toPublicMessage),
    lastSeq: box.lastSeq,
    firstSeq: page.length > 0 ? page[0].seq : null,
    hasMore: start > 0,
  };
}

function listPinnedMessages(room, user) {
  return store
    .messagesBox(room.id)
    .messages.filter((message) => message.pinned && isVisible(message, user.id))
    .sort((a, b) => a.seq - b.seq)
    .map(toPublicMessage);
}

// ---------------------------------------------------------------------------
// 0.1.10 QQ 式群功能：群文件聚合 / 精华消息 / 群名片 / 群投票
// ---------------------------------------------------------------------------

/** 纯对象判定（和 store.mjs 同尺子；只用于本段新增字段的脏值兜底）。 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 群名片（群内昵称）：没设过 / 空串 → null（调用方回落到昵称）。 */
function roomCardNameOf(room, userId) {
  if (!room || !isPlainObject(room.cards)) return null;
  const value = room.cards[String(userId)];
  return typeof value === 'string' && value ? value : null;
}

/**
 * 附件消息的归类：`kind` 是权威来源（image / file / voice）；
 * 老消息没有 kind 时按 mime 猜——`image/*` 算图片，其余算文件（不猜语音，语音必须有 kind）。
 */
function fileMessageType(message, upload) {
  if (message.kind === 'image' || message.kind === 'file' || message.kind === 'voice') {
    return message.kind;
  }
  return String((upload && upload.mime) || '').startsWith('image/') ? 'image' : 'file';
}

/** 群文件条目（一个「附件消息」= 一条；同一附件被发两次就是两条，messageId 不同）。 */
function toPublicRoomFile(entry) {
  const { message, upload, type } = entry;
  return {
    // id = 附件 id（客户端下载/预览用它拼 /uploads/:id）
    id: upload.id,
    messageId: message.id,
    name: upload.filename,
    size: upload.size,
    mime: upload.mime,
    uploaderId: message.senderId,
    uploaderName: message.senderName,
    uploaderCardName: roomCardNameOf(store.getRoom(message.roomId), message.senderId),
    createdAt: message.createdAt,
    url: `/api/v1/uploads/${upload.id}`,
    // 便于客户端分类/排序/跳回原消息（加法字段）
    type,
    seq: message.seq,
    durationMs: message.durationMs ?? null,
  };
}

/**
 * 群文件新增广播（`file_added`）。
 *
 * 以前只有 `GET /rooms/:id/files` 这一条路：群里有人传了文件，正在看「群文件」页的
 * 其他人得退出去再进来才看得到。这条帧把**这一条**文件记录（形状与列表项完全一致，
 * 见 [toPublicRoomFile]：messageId/name/size/mime/type/uploaderId/seq…）推给房间成员，
 * 客户端零请求插一行。
 *
 * 不发的两种情况：
 * - 消息没有附件（纯文本/名片/纯语音信封）；
 * - **私密聊天（e2ee）**：文件名/大小是明文元数据，服务端不知道内容也不该往外推
 *   （e2ee 的附件在 `att` 信封里，`attachmentId` 本来也多为空，这里再挡一次）。
 *
 * 上限：只发一条、不合并（文件不像消息那样密集），失败不影响其它连接。
 */
function broadcastFileAdded(room, message) {
  if (!room || !message || !message.attachmentId) return 0;
  if (isE2eeRoom(room)) return 0;
  const upload = store.getUpload(message.attachmentId);
  if (!upload) return 0;
  const entry = { message, upload, type: fileMessageType(message, upload) };
  broadcastRoom(room.id, {
    t: 'file_added',
    roomId: room.id,
    ...toPublicRoomFile(entry),
  });
  return 1;
}

/**
 * 该房间所有「有附件、对当前用户可见」的消息，按 seq 倒序（= 上传时间倒序）。
 * @param {string|null} type file | image | voice；null = 不过滤
 */
function roomFileEntries(room, user, type) {
  const entries = [];
  for (const message of store.messagesBox(room.id).messages) {
    if (!message.attachmentId) continue;
    if (!isVisible(message, user.id)) continue;
    const upload = store.getUpload(message.attachmentId);
    if (!upload) continue;
    const entryType = fileMessageType(message, upload);
    if (type && entryType !== type) continue;
    entries.push({ message, upload, type: entryType });
  }
  entries.sort((a, b) => b.message.seq - a.message.seq);
  return entries;
}

/**
 * 群文件分页：游标是上一页最后一条的 `seq`（seq 在房间内单调递增，等价于创建时间倒序）。
 * 不返回总数（要总数用 /files/stats）。
 */
function listRoomFiles(room, user, { type = null, cursor = 0, limit = DEFAULT_ROOM_FILE_PAGE } = {}) {
  const pageSize = Math.min(Math.max(limit, 1), MAX_ROOM_FILE_PAGE);
  const all = roomFileEntries(room, user, type);
  const startIndex = cursor > 0 ? all.findIndex((entry) => entry.message.seq < cursor) : 0;
  if (startIndex === -1) return { items: [], nextCursor: null };
  const slice = all.slice(startIndex, startIndex + pageSize);
  const hasMore = startIndex + pageSize < all.length;
  return {
    items: slice.map(toPublicRoomFile),
    nextCursor: hasMore && slice.length > 0 ? slice[slice.length - 1].message.seq : null,
  };
}

/** 群文件统计（一次遍历算出总数/总字节/分类/上传人排行）。 */
function roomFilesStats(room, user) {
  const entries = roomFileEntries(room, user, null);
  const byType = { file: 0, image: 0, voice: 0 };
  const bytesByType = { file: 0, image: 0, voice: 0 };
  const uploaders = new Map();
  let bytes = 0;
  for (const entry of entries) {
    const size = Number(entry.upload.size) || 0;
    bytes += size;
    byType[entry.type] += 1;
    bytesByType[entry.type] += size;
    const key = entry.message.senderId;
    const current = uploaders.get(key) || {
      uploaderId: key,
      uploaderName: entry.message.senderName,
      count: 0,
      bytes: 0,
    };
    current.count += 1;
    current.bytes += size;
    uploaders.set(key, current);
  }
  return {
    count: entries.length,
    bytes,
    byType,
    bytesByType,
    // 上传人排行（按条数、字节倒序），客户端「按上传人分组」也可以自己算
    uploaders: [...uploaders.values()].sort(
      (a, b) => b.count - a.count || String(a.uploaderId).localeCompare(String(b.uploaderId)),
    ),
    latestAt: entries.length > 0 ? entries[0].message.createdAt : null,
  };
}

/** 群名片入参：字符串，trim 后 ≤32 个 code point；空串 = 清除。 */
function normalizeCardNameInput(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') {
    throw new HttpError(400, 'INVALID_PARAMETER', 'cardName 必须是字符串');
  }
  const trimmed = value.trim();
  if (trimmed === '') return '';
  if ([...trimmed].length > MAX_ROOM_CARD_NAME_LENGTH) {
    throw new HttpError(
      400,
      'INVALID_PARAMETER',
      `群名片最长 ${MAX_ROOM_CARD_NAME_LENGTH} 个字符`,
    );
  }
  return trimmed;
}

/** 投票是否到期（不含显式关闭）：closesAt 到点即视为结束，读时判定。 */
function pollExpiredByTime(poll) {
  if (!poll || typeof poll.closesAt !== 'string' || !poll.closesAt) return false;
  const ms = Date.parse(poll.closesAt);
  return Number.isFinite(ms) && Date.now() >= ms;
}

/** 投票是否已结束：显式关闭（closed=true）或已到期。 */
function pollIsClosed(poll) {
  return Boolean(poll && poll.closed) || pollExpiredByTime(poll);
}

/**
 * 读到房间时把「已到期但还没标记」的投票惰性落成已结束（closed=true / closedAt=closesAt）。
 * 只在真的有变化时写盘，GET 可以放心调用。
 * @returns {number} 本次标记的数量
 */
function reconcileRoomPolls(room) {
  if (!room || !Array.isArray(room.polls)) return 0;
  let flipped = 0;
  for (const poll of room.polls) {
    if (poll.closed) continue;
    if (!pollExpiredByTime(poll)) continue;
    poll.closed = true;
    poll.closedAt = poll.closesAt;
    poll.closedById = null;
    poll.closedReason = 'expired';
    flipped += 1;
  }
  if (flipped > 0) store.saveRooms();
  return flipped;
}

/** 投票的公开形态：匿名投票**不返回**任何投票人信息（只给票数与百分比）。 */
function toPublicRoomPoll(room, poll, viewer) {
  const closed = pollIsClosed(poll);
  const votes = isPlainObject(poll.votes) ? poll.votes : {};
  const voterIds = Object.keys(votes);
  const voterCount = voterIds.length;
  // 每人只能对一个选项投一票（多选是「一人多选」，分母仍是投票人数）
  const perOption = new Map(poll.options.map((option) => [option.id, 0]));
  for (const optionIds of Object.values(votes)) {
    for (const optionId of optionIds) {
      if (perOption.has(optionId)) perOption.set(optionId, perOption.get(optionId) + 1);
    }
  }
  const mine = viewer && Array.isArray(votes[viewer.id]) ? [...votes[viewer.id]] : [];
  const options = poll.options.map((option) => {
    const count = perOption.get(option.id) || 0;
    const item = {
      id: option.id,
      text: option.text,
      votes: count,
      percent: voterCount > 0 ? Math.round((count / voterCount) * 1000) / 10 : 0,
      mine: mine.includes(option.id),
    };
    if (!poll.anonymous) {
      // 实名投票：给出投票人（供客户端展示头像/昵称）；匿名投票一个都不给。
      item.voterIds = voterIds.filter((voterId) => votes[voterId].includes(option.id));
      item.voterNames = item.voterIds.map((voterId) => {
        const voter = store.getUser(voterId);
        return voter ? displayNickname(voter) : null;
      }).filter(Boolean);
    }
    return item;
  });
  return {
    id: poll.id,
    roomId: room.id,
    question: poll.question,
    options,
    multiple: Boolean(poll.multiple),
    anonymous: Boolean(poll.anonymous),
    createdAt: poll.createdAt,
    createdById: poll.createdById ?? null,
    createdByName: poll.createdByName ?? null,
    durationHours: poll.durationHours ?? null,
    closesAt: poll.closesAt ?? null,
    closed,
    closedAt: poll.closed ? poll.closedAt ?? null : pollExpiredByTime(poll) ? poll.closesAt : null,
    closedById: poll.closed ? poll.closedById ?? null : null,
    closedReason: closed ? (poll.closedReason === 'expired' || pollExpiredByTime(poll) ? 'expired' : 'manual') : null,
    // 统计：totalVotes = 选项票数之和（多选会大于人数），voterCount = 投票人数
    totalVotes: options.reduce((sum, option) => sum + option.votes, 0),
    voterCount,
    myVotes: mine,
    voted: mine.length > 0,
    canClose: Boolean(viewer) && isRoomAdmin(room, viewer) && !closed,
  };
}

/** 群投票发布入参校验（问题 ≤200、选项 2..10 且每个 ≤80、多选/匿名/有效期）。 */
function normalizePollInput(body) {
  const input = body || {};
  if (typeof input.question !== 'string' || !input.question.trim()) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'question 必须是非空字符串');
  }
  const question = input.question.trim();
  if ([...question].length > MAX_POLL_QUESTION_LENGTH) {
    throw new HttpError(
      400,
      'INVALID_PARAMETER',
      `question 最长 ${MAX_POLL_QUESTION_LENGTH} 个字符`,
    );
  }
  if (!Array.isArray(input.options)) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'options 必须是数组');
  }
  if (input.options.length < MIN_POLL_OPTIONS || input.options.length > MAX_POLL_OPTIONS) {
    throw new HttpError(
      400,
      'INVALID_PARAMETER',
      `options 需要 ${MIN_POLL_OPTIONS}~${MAX_POLL_OPTIONS} 个`,
    );
  }
  const texts = input.options.map((option) => {
    const raw = typeof option === 'string' ? option : option && typeof option.text === 'string' ? option.text : null;
    if (raw === null || !raw.trim()) {
      throw new HttpError(400, 'INVALID_PARAMETER', 'option 必须是非空字符串');
    }
    const text = raw.trim();
    if ([...text].length > MAX_POLL_OPTION_LENGTH) {
      throw new HttpError(
        400,
        'INVALID_PARAMETER',
        `option 最长 ${MAX_POLL_OPTION_LENGTH} 个字符`,
      );
    }
    return text;
  });
  for (const flag of ['multiple', 'anonymous']) {
    if (input[flag] !== undefined && input[flag] !== null && typeof input[flag] !== 'boolean') {
      throw new HttpError(400, 'INVALID_PARAMETER', `${flag} 必须是布尔值`);
    }
  }
  let durationHours = null;
  if (input.durationHours !== undefined && input.durationHours !== null && input.durationHours !== 0) {
    const raw = input.durationHours;
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
      throw new HttpError(400, 'INVALID_PARAMETER', 'durationHours 必须是正数（小时）');
    }
    if (raw > MAX_POLL_DURATION_HOURS) {
      throw new HttpError(
        400,
        'INVALID_PARAMETER',
        `durationHours 最大 ${MAX_POLL_DURATION_HOURS} 小时`,
      );
    }
    durationHours = raw;
  }
  return {
    question,
    options: texts.map((text) => ({ id: newId('po'), text })),
    multiple: Boolean(input.multiple),
    anonymous: Boolean(input.anonymous),
    durationHours,
  };
}

/** 群投票选项 id 列表（去重、必须是该投票里真实存在的选项、单选只能选一个）。 */
function normalizePollVoteInput(poll, body) {
  const input = body || {};
  const raw = input.optionIds !== undefined ? input.optionIds : input.optionId;
  const list = Array.isArray(raw) ? raw : raw !== undefined && raw !== null ? [raw] : [];
  if (list.length === 0) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'optionIds 不能为空');
  }
  const valid = new Set(poll.options.map((option) => option.id));
  const optionIds = [];
  for (const item of list) {
    if (typeof item !== 'string' || !item) {
      throw new HttpError(400, 'INVALID_PARAMETER', 'optionIds 必须是字符串数组');
    }
    if (!valid.has(item)) {
      throw new HttpError(400, 'INVALID_PARAMETER', 'optionIds 含该投票不存在的选项');
    }
    if (!optionIds.includes(item)) optionIds.push(item);
  }
  if (!poll.multiple && optionIds.length !== 1) {
    throw new HttpError(400, 'INVALID_PARAMETER', '单选投票只能选一个选项');
  }
  return optionIds;
}

/**
 * 精华消息的公开形态：原消息已删除时仍保留记录，用 missing=true 让客户端显示「原消息已删除」。
 */
function toPublicHighlight(room, entry) {
  const ref = store.getMessage(entry.messageId);
  const message = ref && ref.roomId === room.id ? ref.message : null;
  const visible = Boolean(message) && !message.deletedAt;
  return {
    messageId: entry.messageId,
    createdAt: entry.createdAt,
    byId: entry.byId ?? null,
    byName: entry.byName ?? null,
    missing: !visible,
    message: visible ? toPublicMessage(message, room) : null,
  };
}

/** `highlight_added` 帧里摘要的最大长度（正文前 N 个字符，客户端再折叠一次）。 */
const MAX_HIGHLIGHT_EXCERPT_LENGTH = 80;

/** 附件消息在精华摘要里的占位文本（没有正文可摘时才用）。 */
const HIGHLIGHT_ATTACHMENT_LABELS = {
  image: '[图片]',
  file: '[文件]',
  voice: '[语音]',
};

/**
 * 精华帧的摘要：正文前 80 字；纯附件消息用类型名（`[图片]` / `[文件]` / `[语音]`）。
 *
 * 客户端以前收到 `highlight_added` 只能「标脏 + 重拉列表」（帧里只有 messageId）。
 * 有了这一句摘要 + 发送者 + 时间，客户端可以**零请求**把行插进精华列表。
 */
function highlightExcerpt(room, message) {
  if (!message || message.deletedAt) return '';
  const text = typeof message.text === 'string' ? message.text.trim() : '';
  if (text) return [...text].slice(0, MAX_HIGHLIGHT_EXCERPT_LENGTH).join('');
  if (!message.attachmentId && !message.kind) return '';
  const upload = message.attachmentId ? store.getUpload(message.attachmentId) : null;
  const type = upload ? fileMessageType(message, upload) : message.kind || 'file';
  return HIGHLIGHT_ATTACHMENT_LABELS[type] || HIGHLIGHT_ATTACHMENT_LABELS.file;
}

/**
 * 记录已读（0.1.5 多设备：按设备上报、服务器折叠成用户级）并广播 read 事件。
 *
 * - 明细进 `room.deviceReads[userId][deviceId]`；用户级 `room.reads[userId]` 取最大。
 * - 广播的 `read` 帧带 `deviceId`：同账号其他设备据此更新本地已读位置，也能忽略自己那条。
 * - 对端拿到的仍是用户级 `lastSeq`（readBy 语义不变）。
 *
 * @returns {{lastSeq: number, deviceLastSeq: number, deviceId: string, updatedAt: string}}
 */
function recordRoomRead(room, user, rawLastSeq, deviceId) {
  const lastSeq = parseReadLastSeq(rawLastSeq);
  const updatedAt = nowIso();
  const result = store.setRoomRead(room.id, user.id, lastSeq, deviceId || null, updatedAt);
  const effective = result ? result.deviceSeq : lastSeq;
  broadcastRoom(room.id, {
    t: 'read',
    roomId: room.id,
    userId: user.id,
    deviceId: result ? result.deviceId : deviceId || null,
    lastSeq: result ? result.userSeq : lastSeq,
    deviceSeq: effective,
    updatedAt,
  });
  return {
    lastSeq: result ? result.userSeq : lastSeq,
    deviceLastSeq: effective,
    deviceId: result ? result.deviceId : deviceId || null,
    updatedAt,
  };
}

/**
 * 房间成员快照（`/members` 与 WS `members` 广播共用同一份形状）。
 *
 * 0.1.12 修复：以前这里只发 `{id, nickname}`，而客户端 `ChatSession.applyMembers`
 * 是**整份覆盖** → 任何人进出群/升降管理员/改群名片/禁言触发一次快照，全群的
 * `role` 变回 `member`（管理员当场丢管理入口）、`cardName` 被清空、`online` 全灭。
 * 现在直接复用 `toPublicRoomMember`（`GET /rooms/:id/members` 用的同一个），
 * 两条通道**字段集合完全一致**：id/nickname/role/cardName/online/deleted/muteUntil
 * + uid/bio/avatarId/avatarUrl/lastSeenAt。线上只增字段，老客户端忽略即可。
 */
function publicRoomMembers(room) {
  return room.members
    .map((id) => store.getUser(id))
    .filter(Boolean)
    .map((user) => toPublicRoomMember(room, user));
}

function broadcastMembersSnapshot(room) {
  broadcastRoom(room.id, {
    t: 'members',
    roomId: room.id,
    members: publicRoomMembers(room),
  });
}

/** 成员变更：先发具体事件（member_joined/member_left），再发完整 members 快照。 */
function broadcastMemberChange(room, payload) {
  broadcastRoom(room.id, payload);
  broadcastMembersSnapshot(room);
}

/** 房间信息变更广播（名称/描述/权限/邀请审批等）。 */
function broadcastRoomUpdated(room) {
  broadcastRoom(room.id, {
    t: 'room_updated',
    roomId: room.id,
    room: toPublicRoom(room, null),
  });
}

/** 角色变更广播（promote / demote）。 */
function broadcastRoleChange(room, userId, role) {
  broadcastRoom(room.id, { t: 'member_updated', roomId: room.id, userId, role });
  broadcastMembersSnapshot(room);
}

/**
 * 房间当前的禁言状态（`room_mute_updated` 的载荷来源）。
 *
 * 语义与 `toPublicRoom` / `activePersonalMute` 完全一致：
 * - 全员禁言到期后按「已解除」返回（`muteAll:false`、`muteAllUntil:null`）；
 * - 单人禁言到期后不再出现在 `memberMutes` / `mutedUserIds` 里；
 * - 已经没有 `until` 的脏条目直接跳过，不把历史垃圾推给客户端。
 *
 * @returns {{muteAll: boolean, muteAllUntil: string|null, memberMutes: Record<string,string>, mutedUserIds: string[]}}
 */
function publicMuteState(room) {
  const now = Date.now();
  const muteAllUntilMs =
    typeof room.muteAllUntil === 'string' ? Date.parse(room.muteAllUntil) : null;
  const muteAllExpired = Number.isFinite(muteAllUntilMs) && muteAllUntilMs <= now;
  const muteAllActive = Boolean(room.muteAll) && !muteAllExpired;
  const memberMutes = {};
  const mutedUserIds = [];
  const mutes = room.mutes && typeof room.mutes === 'object' ? room.mutes : {};
  for (const key of Object.keys(mutes)) {
    const active = activePersonalMute(room, key);
    if (!active) continue;
    memberMutes[key] = active.until;
    mutedUserIds.push(key);
  }
  return {
    muteAll: muteAllActive,
    muteAllUntil: muteAllActive && typeof room.muteAllUntil === 'string' ? room.muteAllUntil : null,
    memberMutes,
    mutedUserIds,
  };
}

/**
 * 禁言实时同步（WS `room_mute_updated`）：把**整间房的禁言快照**推给该房间所有在线成员。
 *
 * 为什么需要它：`PATCH /rooms/:id {muteAll}` 与 `POST /rooms/:id/members/:userId/mute`
 * 以前只广播 `room_updated` / `member_muted`，而被禁言的人要等自己下一次发消息被
 * 403 `MUTED` 之后客户端才去拉 `GET /rooms`——于是「管理员禁言了，他界面没动静，
 * 一发消息才突然变成禁言态」。这一帧让输入栏和成员列表在变更那一刻就刷新，
 * 不需要用户做任何操作。
 *
 * 载荷（只增字段，老客户端忽略未知帧即可）：
 * ```
 * { t:'room_mute_updated', roomId, muteAll, muteAllUntil,
 *   mutedUserIds:[userId…], memberMutes:{ userId: untilIso },
 *   userId: 这次变更针对的成员（全员禁言时为 null）,
 *   byUserId: 操作者（系统动作为 null）,
 *   action: 'mute_all' | 'member_mute', updatedAt }
 * ```
 *
 * 广播范围与其它房间帧一致（`broadcastRoom`）：该房间所有在线成员的每条连接，
 * 含操作者自己（同一账号的多台设备因此一起刷新）；非成员、离线成员收不到
 * （离线的人下次 `GET /rooms` 拿到的是权威值，不需要重放）。
 */
function broadcastRoomMuteUpdated(room, { byUserId = null, userId = null, action = 'mute_all' } = {}) {
  if (!room) return null;
  const state = publicMuteState(room);
  const payload = {
    t: 'room_mute_updated',
    roomId: room.id,
    muteAll: state.muteAll,
    muteAllUntil: state.muteAllUntil,
    mutedUserIds: state.mutedUserIds,
    memberMutes: state.memberMutes,
    userId: userId ?? null,
    byUserId: byUserId ?? null,
    action,
    updatedAt: nowIso(),
  };
  broadcastRoom(room.id, payload);
  return payload;
}

// ---------------------------------------------------------------------------
// 资料 / 好友 / 拉黑的实时同步（0.1.12 补齐，WS 单播）
// ---------------------------------------------------------------------------
//
// 为什么需要这一组：`PATCH /users/me`、好友备注、删好友、拉黑/解除以前**一帧都不发**，
// 客户端只能等各自那次 GET（成员列表、好友列表、资料页、消息气泡）——对方永远停在旧资料。
// 这一组帧只做单播（`sendToUser`），不落库、不重放：离线的人下次 `GET /friends` 拿到权威值。

/**
 * 与某个用户「资料相关」的收件人：好友 ∪ 共同房间成员 ∪ 自己（去重）。
 *
 * - 自己是收件人：同账号的其它设备也要刷新（多设备资料一致）；
 * - 全服公告频道对所有人隐式可见（`room.members` 为空），跳过它，否则等于全服广播；
 * - 返回 Set<string>，调用方逐个 `sendToUser`（同一个用户的多条连接都会收到）。
 */
function relatedUserIds(userId) {
  const ids = new Set([String(userId)]);
  for (const friend of store.listFriends(userId)) ids.add(String(friend.id));
  for (const room of store.listRoomsForUser(userId)) {
    if (room.kind === 'announcement') continue;
    for (const memberId of room.members) ids.add(String(memberId));
  }
  return ids;
}

/**
 * 资料变更实时同步（WS `user_updated`）：昵称 / 头像 / 签名改了之后立刻推给
 * 「好友 + 共同房间成员 + 自己」，客户端据此就地改成员列表、好友列表、消息气泡与资料页。
 *
 * 载荷（只增字段）：
 * ```
 * { t:'user_updated', userId, nickname, avatarId, avatarUrl, bio, uid, updatedAt }
 * ```
 * `userId` 一律是**被改资料的人**（不是收件人），客户端按 id 覆盖即可。
 */
function broadcastUserUpdated(user) {
  if (!user) return null;
  const profile = profileFieldsOf(user);
  const payload = {
    t: 'user_updated',
    userId: user.id,
    nickname: user.nickname,
    uid: profile.uid,
    avatarId: profile.avatarId,
    avatarUrl: profile.avatarUrl,
    bio: profile.bio,
    updatedAt: nowIso(),
  };
  let sent = 0;
  for (const recipientId of relatedUserIds(user.id)) sent += sendToUser(recipientId, payload);
  return { payload, sent };
}

/**
 * 好友关系解除（WS `friend_removed`，单播给**双方**的所有在线连接）。
 *
 * 每侧收到的帧里 `userId` / `nickname` 指的是**对方的身份**（收件人视角），
 * `byUserId` / `byNickname` 是实际执行删除的人：被删的一方据此把「我」从好友列表移除，
 * 删人的一方据此刷新自己其它设备的好友列表。
 *
 * ```
 * { t:'friend_removed', userId, nickname, byUserId, byNickname, removedAt }
 * ```
 */
function broadcastFriendRemoved(actor, target) {
  if (!actor || !target) return 0;
  const removedAt = nowIso();
  const pairs = [
    [actor, target],
    [target, actor],
  ];
  let sent = 0;
  for (const [recipient, other] of pairs) {
    sent += sendToUser(recipient.id, {
      t: 'friend_removed',
      userId: other.id,
      nickname: other.nickname,
      byUserId: actor.id,
      byNickname: actor.nickname,
      removedAt,
    });
  }
  return sent;
}

/**
 * 好友备注变更（WS `friend_updated`，单播给双方）。
 *
 * 备注是 **per-user** 的（A 给 B 起的备注只有 A 看得到），所以每侧收到的 `remark`
 * 是**接收者自己**给对方的备注，不会把 A 的备注泄露给 B；`friend` 是 `GET /friends`
 * 的同构项，客户端可以整条替换。附带 `byUserId` 说明是谁改的（另一侧的 remark 没变，
 * 收到帧只是顺带刷新资料字段）。
 *
 * ```
 * { t:'friend_updated', userId, nickname, remark, friend:{...}, byUserId, byNickname, updatedAt }
 * ```
 */
function broadcastFriendRemark(actor, target) {
  if (!actor || !target) return 0;
  const updatedAt = nowIso();
  const friendship = store.getFriendship(actor.id, target.id);
  const pairs = [
    [actor, target],
    [target, actor],
  ];
  let sent = 0;
  for (const [recipient, other] of pairs) {
    const friend = toPublicFriend(other, friendship, recipient.id);
    sent += sendToUser(recipient.id, {
      t: 'friend_updated',
      userId: other.id,
      nickname: other.nickname,
      remark: friend.remark,
      friend,
      byUserId: actor.id,
      byNickname: actor.nickname,
      updatedAt,
    });
  }
  return sent;
}

/**
 * 拉黑 / 解除拉黑（WS `block_updated`，单播给**双方**的所有在线连接）。
 *
 * `blocked` 是**动作方向**（`byUserId` 是否把 `userId` 拉黑了），另外给两个
 * 接收者视角的布尔：`blockedByMe`（我拉黑了对方）/ `blockedMe`（对方拉黑了我），
 * 客户端不用自己推方向。解除拉黑时 `blocked:false`。
 *
 * ```
 * { t:'block_updated', userId, nickname, blocked, blockedByMe, blockedMe,
 *   byUserId, byNickname, updatedAt }
 * ```
 */
function broadcastBlockUpdated(actor, target, blocked) {
  if (!actor || !target) return 0;
  const updatedAt = nowIso();
  const pairs = [
    [actor, target],
    [target, actor],
  ];
  let sent = 0;
  for (const [recipient, other] of pairs) {
    sent += sendToUser(recipient.id, {
      t: 'block_updated',
      userId: other.id,
      nickname: other.nickname,
      blocked: Boolean(blocked),
      blockedByMe: store.isBlocked(recipient.id, other.id),
      blockedMe: store.isBlocked(other.id, recipient.id),
      byUserId: actor.id,
      byNickname: actor.nickname,
      updatedAt,
    });
  }
  return sent;
}

// ---------------------------------------------------------------------------
// 私密聊天（Telegram 式 Secret Chat，0.1.2）
// ---------------------------------------------------------------------------

/**
 * 创建（或取回已有的）私密聊天：双方必须是好友，且必须给得起 1:1。
 *
 * - 只允许 1:1 DM；频道/群/公告频道一律走服务器密钥模式；
 * - 一个好友对最多一条私密聊天（重复创建返回已有房间，不新建）；
 * - 创建者当场把席位绑定到当前 session 的设备：私密聊天只在创建设备上有效，
 *   同账号的第三台设备拿不到密钥、也发不了消息；
 * - 私密聊天与普通私聊是两条线程（Telegram 模型），互不复用。
 */
function createSecretChat(user, session, nickname) {
  if (typeof nickname !== 'string' || !nickname.trim()) {
    throw new HttpError(400, 'INVALID_PARAMETER', '需要 nickname');
  }
  const target = findActiveUserByNickname(nickname.trim());
  if (target.id === user.id) {
    throw new HttpError(400, 'INVALID_PARAMETER', '不能和自己创建私密聊天');
  }
  const existing = store.findSecretChatRoom(user.id, target.id);
  if (existing) return existing;
  if (store.isBlockedEither(user.id, target.id)) {
    throw new HttpError(403, 'BLOCKED', '无法与被拉黑/拉黑你的用户创建私密聊天');
  }
  if (!store.areFriends(user.id, target.id)) {
    throw new HttpError(403, 'NOT_FRIENDS', '只能和好友创建私密聊天');
  }
  const room = store.createRoom({
    name: target.nickname,
    kind: 'dm',
    members: [user.id, target.id],
    encryption: 'e2ee',
  });
  store.bindSecretChatDevice(room.id, user.id, session ? session.deviceId : null);
  // 对方在线时能立刻看到新会话（room_updated 只发给房间成员）。
  broadcastRoom(room.id, { t: 'room_updated', roomId: room.id, room: toPublicRoom(room, null) });
  return room;
}

// ---------------------------------------------------------------------------
// 通话信令中继（服务器只转发，不解析 sdp/candidate，也不碰媒体）
// ---------------------------------------------------------------------------

/** 给某个在线用户的所有 WebSocket 连接发一帧，返回成功发送的连接数。 */
function sendToUser(userId, payload) {
  if (!wss) return 0;
  const text = JSON.stringify(payload);
  let sent = 0;
  for (const ws of wss.connections) {
    const user = ws.context && ws.context.user;
    if (!user || user.id !== String(userId)) continue;
    try {
      ws.sendText(text);
      sent += 1;
    } catch {
      // 单条连接失败忽略
    }
  }
  return sent;
}

/**
 * 给同一账号的**其它设备**推送（0.1.5）：跳过当前这条会话的连接。
 * 用于草稿/已读这类“本机已知道、别的设备要同步”的事件。
 */
function sendToOtherDevices(userId, currentTokenHash, payload) {
  if (!wss) return 0;
  const text = JSON.stringify(payload);
  let sent = 0;
  for (const ws of wss.connections) {
    const context = ws.context || {};
    const user = context.user;
    if (!user || user.id !== String(userId)) continue;
    if (currentTokenHash && context.sessionTokenHash === currentTokenHash) continue;
    try {
      ws.sendText(text);
      sent += 1;
    } catch {
      // 单条连接失败忽略
    }
  }
  return sent;
}

/** 该 deviceId 是否是当前用户名下仍在用的设备（用于校验上报的 deviceId 不许乱填）。 */
function isUserDevice(userId, deviceId) {
  if (!deviceId) return false;
  return store
    .listDevices(userId)
    .some((device) => device.id === deviceId);
}

function handleCallFrame(ws, sender, frame) {
  const toUserId = typeof frame.toUserId === 'string' ? frame.toUserId.trim() : '';
  const callId = typeof frame.callId === 'string' ? frame.callId.trim() : '';
  const unavailable = (code, reason) => {
    ws.sendJson({
      t: 'call:unavailable',
      callId: callId || null,
      toUserId: toUserId || null,
      code,
      reason,
    });
  };
  if (!toUserId || !callId || callId.length > MAX_CALL_ID_LENGTH) {
    throw new HttpError(400, 'BAD_CALL_FRAME', '需要合法的 toUserId / callId');
  }
  const target = store.getUser(toUserId);
  if (!target || target.id === sender.id || target.deletedAt) {
    unavailable('CALL_TARGET_NOT_FOUND', 'not_found');
    return;
  }
  if (!isUserOnline(target.id)) {
    unavailable('CALL_TARGET_OFFLINE', 'offline');
    return;
  }
  if (store.isBlockedEither(sender.id, target.id)) {
    unavailable('CALL_BLOCKED', 'blocked');
    return;
  }
  if (!canRelayCall(sender.id, target.id)) {
    unavailable('CALL_NOT_ALLOWED', 'not_allowed');
    return;
  }
  const payload = {
    t: frame.t,
    callId,
    fromUserId: sender.id,
    toUserId: target.id,
  };
  if (frame.sdp !== undefined && frame.sdp !== null) {
    if (typeof frame.sdp !== 'string') {
      throw new HttpError(400, 'BAD_CALL_FRAME', 'sdp 必须是字符串');
    }
    if (frame.sdp.length > MAX_CALL_SDP_LENGTH) {
      throw new HttpError(400, 'BAD_CALL_FRAME', 'sdp 过大');
    }
    payload.sdp = frame.sdp;
  }
  if (frame.candidate !== undefined) {
    let serialized;
    try {
      serialized = JSON.stringify(frame.candidate);
    } catch {
      throw new HttpError(400, 'BAD_CALL_FRAME', 'candidate 必须是可 JSON 序列化的值');
    }
    if (serialized.length > MAX_CALL_CANDIDATE_JSON_LENGTH) {
      throw new HttpError(400, 'BAD_CALL_FRAME', 'candidate 过大');
    }
    payload.candidate = JSON.parse(serialized);
  }
  if (JSON.stringify(payload).length > MAX_CALL_PAYLOAD_JSON_LENGTH) {
    throw new HttpError(400, 'BAD_CALL_FRAME', '通话信令过大');
  }
  if (sendToUser(target.id, payload) === 0) {
    // 极端竞态：presence 里还有连接但都刚断开。
    unavailable('CALL_TARGET_OFFLINE', 'offline');
  }
}

// ---------------------------------------------------------------------------
// WS 广播
// ---------------------------------------------------------------------------

// ---- 0.1.9 推送合并（message 200ms / presence 1s / read 500ms） -------------
//
// 设计取舍（详见 README「低带宽优化」）：
// - 合并是**按连接协商**的：客户端连 WS 时带 `?coalesce=1` 才走合并帧，老客户端/老 APK
//   永远收到原来的单条帧（{t:"message"} / {t:"presence"} / {t:"read"}），零破坏；
// - 服务端可用 `--coalesce` 强制所有连接合并、`--no-coalesce` 全面关掉（排查/测试用）；
// - 窗口内只有 1 条 → 仍然发原来那种单条帧（这就是「单条兼容路径」）；
// - ≥2 条 → 发一帧数组：`{t:"messages", items:[message,...]}` /
//   `{t:"presence", items:[{userId,online},...]}` / `{t:"read", items:[{...},...]}`。
const COALESCE_WINDOW_MS = {
  message: 200,
  presence: 1000,
  read: 500,
};

/** 合并窗口：低带宽模式用更长的窗口（presence 2000ms / read 1000ms）合并掉更多帧。 */
function coalesceWindowMs(kind) {
  const table = isLowBandwidthMode() ? COALESCE_WINDOW_MS_LOW_BANDWIDTH : COALESCE_WINDOW_MS;
  return table[kind] || COALESCE_WINDOW_MS[kind] || 200;
}

/**
 * 该连接要不要合并推送。
 * 建连时按 `?coalesce=` 与 `--coalesce/--no-coalesce` 定好，存在 `ws.coalesce`；
 * 0.1.10 低带宽模式开启后**已建立的连接也立刻强制合并**（只有 --no-coalesce 例外）。
 */
function connectionWantsCoalesce(ws) {
  if (isLowBandwidthMode() && !(config && config.coalesce === false)) return true;
  return Boolean(ws && ws.coalesce === true);
}

/** 建连时的合并意图：?coalesce=1/0 显式优先，其次看服务端开关。 */
function resolveCoalesceIntent(url) {
  const mode = config && typeof config.coalesce === 'boolean' ? config.coalesce : null;
  const raw = url && url.searchParams ? url.searchParams.get('coalesce') : null;
  // 0.1.10：低带宽模式**强制合并**（无视连接是否带 ?coalesce=1）；
  // 只有运维显式 --no-coalesce（config.coalesce === false）才关得掉（排障/测试用）。
  if (isLowBandwidthMode()) {
    if (mode === false) return false;
    return true;
  }
  if (raw === null || raw === '') return mode === true;
  const value = String(raw).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(value)) return mode === false ? false : true;
  if (['0', 'false', 'no', 'off'].includes(value)) return false;
  return mode === true;
}

function wsSendTextQuietly(ws, text) {
  try {
    ws.sendText(text);
  } catch {
    // 单条连接发送失败不影响其他人
  }
}

/**
 * 给一条连接投递一帧：需要合并的走窗口队列，其余立即发（`text` 是预先序列化好的同一份）。
 */
function deliverFrame(ws, payload, text) {
  if (!connectionWantsCoalesce(ws)) {
    wsSendTextQuietly(ws, text);
    return;
  }
  const kind = payload && payload.t;
  if (kind === 'message' && payload.message) {
    const roomId = payload.message.roomId || '';
    const bucket = wsCoalesceBucket(ws, `m:${roomId}`, 'message');
    bucket.items.push({ message: payload.message });
    return;
  }
  if (kind === 'presence') {
    // presence 只关心「这个人现在在不在」：同一用户只留最后一次状态。
    const bucket = wsCoalesceBucket(ws, 'p', 'presence');
    const item = { userId: payload.userId, online: payload.online };
    const index = bucket.items.findIndex((entry) => entry.userId === payload.userId);
    if (index >= 0) bucket.items[index] = item;
    else bucket.items.push(item);
    return;
  }
  if (kind === 'read') {
    // 同一房间的已读：按 (userId, deviceId) 去重，只留最新位置。
    const bucket = wsCoalesceBucket(ws, `r:${payload.roomId || ''}`, 'read');
    const item = {
      roomId: payload.roomId,
      userId: payload.userId,
      deviceId: payload.deviceId ?? null,
      lastSeq: payload.lastSeq,
      deviceSeq: payload.deviceSeq ?? null,
      updatedAt: payload.updatedAt ?? null,
    };
    const index = bucket.items.findIndex(
      (entry) => entry.userId === item.userId && entry.deviceId === item.deviceId,
    );
    if (index >= 0) bucket.items[index] = item;
    else bucket.items.push(item);
    return;
  }
  wsSendTextQuietly(ws, text);
}

/** 取（或新建）一条连接的一个合并桶；第一次进来时启动窗口定时器。 */
function wsCoalesceBucket(ws, key, kind) {
  if (!ws.coalesceBuckets) ws.coalesceBuckets = new Map();
  let bucket = ws.coalesceBuckets.get(key);
  if (!bucket) {
    bucket = { kind, items: [], timer: null };
    ws.coalesceBuckets.set(key, bucket);
    const windowMs = coalesceWindowMs(kind);
    bucket.timer = setTimeout(() => flushCoalesceBucket(ws, key), windowMs);
    // 别让定时器拖住进程退出（测试/关停时干净）。
    if (typeof bucket.timer.unref === 'function') bucket.timer.unref();
  }
  return bucket;
}

/** 窗口到点：1 条发原样单帧，≥2 条发数组帧。 */
function flushCoalesceBucket(ws, key) {
  const buckets = ws.coalesceBuckets;
  if (!buckets) return;
  const bucket = buckets.get(key);
  if (!bucket) return;
  buckets.delete(key);
  if (bucket.timer) clearTimeout(bucket.timer);
  const items = bucket.items;
  if (!items || items.length === 0) return;
  if (ws.closed) return;
  let payload;
  if (items.length === 1) {
    // 单条兼容路径：和没开合并时完全一样的帧。
    if (bucket.kind === 'message') payload = { t: 'message', message: items[0].message };
    else if (bucket.kind === 'presence') payload = { t: 'presence', ...items[0] };
    else payload = { t: 'read', ...items[0] };
  } else if (bucket.kind === 'message') {
    payload = { t: 'messages', items: items.map((item) => item.message) };
  } else if (bucket.kind === 'presence') {
    payload = { t: 'presence', items: [...items] };
  } else {
    payload = { t: 'read', items: [...items] };
  }
  if (items.length > 1) bandwidth.coalescedFrames += items.length - 1;
  wsSendTextQuietly(ws, JSON.stringify(payload));
}

/** 连接关闭时丢掉未发出去的合并队列（不重放、不补发）。 */
function clearCoalesceBuckets(ws) {
  if (!ws || !ws.coalesceBuckets) return;
  for (const bucket of ws.coalesceBuckets.values()) {
    if (bucket.timer) clearTimeout(bucket.timer);
  }
  ws.coalesceBuckets.clear();
}

function broadcastRoom(roomId, payload) {
  if (!wss) return;
  const room = store.getRoom(roomId);
  if (!room) return;
  const text = JSON.stringify(payload);
  // 全服公告频道没有 memberIds：所有在线连接都要收到（隐式成员）。
  const broadcastToEveryone = room.kind === 'announcement';
  for (const ws of wss.connections) {
    const user = ws.context && ws.context.user;
    if (!user) continue;
    if (!broadcastToEveryone && !room.members.includes(user.id)) continue;
    deliverFrame(ws, payload, text);
  }
}

/**
 * **按收件人视角**逐个生成帧再投递（`buildPayload(user, room)` 每人算一次）。
 *
 * 为什么需要：投票的 `myVotes` / `canClose` 是「看的人」决定的。以前统一用
 * `toPublicRoomPoll(room, poll, null)` 广播一份，所有收件人拿到的是「旁观者视角」——
 * `myVotes` 恒空，同账号另一台设备改票后本机收不到「我投了谁」，只能等 20 秒重拉。
 *
 * 同一个用户的多条连接共用一份序列化结果（多设备同内容），所以 N 个用户只算 N 次。
 * 帧体里额外带 `viewerId`：客户端据此判断「这份 `myVotes` 是不是我自己的」，
 * 老服务端没有这个字段 → 客户端继续按老逻辑（保留本地的 myOptionIds）。
 *
 * @param {(user: {id: string}, room: object) => object|null} buildPayload 返回 null = 这一帧不发给他
 * @returns {number} 成功投递的连接数
 */
function broadcastRoomPerViewer(roomId, buildPayload) {
  if (!wss) return 0;
  const room = store.getRoom(roomId);
  if (!room) return 0;
  const broadcastToEveryone = room.kind === 'announcement';
  const cache = new Map();
  let sent = 0;
  for (const ws of wss.connections) {
    const user = ws.context && ws.context.user;
    if (!user) continue;
    if (!broadcastToEveryone && !room.members.includes(user.id)) continue;
    let text = cache.get(user.id);
    if (text === undefined) {
      const payload = buildPayload(user, room);
      if (!payload) continue;
      text = JSON.stringify(payload);
      cache.set(user.id, text);
    }
    // 投票帧不属于可合并类型（只有 message/presence/read 合并），直发即可。
    wsSendTextQuietly(ws, text);
    sent += 1;
  }
  return sent;
}

/**
 * 只发给「该房间其他成员」的连接（0.1.8 私密聊天转发用）。
 *
 * - 不发给发送者本人（同一账号的多台设备也不发：这些事件是给对方设备的提示）；
 * - 只发给仍是房间成员的在线连接，非成员/已退出的连接收不到；
 * - 不落库、不回执，返回成功发送的连接数（调用方可忽略）。
 */
function sendToRoomMembersExcept(roomId, excludedUserId, payload) {
  if (!wss) return 0;
  const room = store.getRoom(roomId);
  if (!room) return 0;
  const text = JSON.stringify(payload);
  const excluded = String(excludedUserId || '');
  let sent = 0;
  for (const ws of wss.connections) {
    const user = ws.context && ws.context.user;
    if (!user || user.id === excluded) continue;
    if (!room.members.includes(user.id)) continue;
    try {
      ws.sendText(text);
      sent += 1;
    } catch {
      // 单条连接发送失败不影响其他人
    }
  }
  return sent;
}

/** 向所有在线连接广播（presence 用；0.1.9 起同一条连接的 presence 会按 1s 窗口合并）。 */
function broadcastToAll(payload) {
  if (!wss) return;
  const text = JSON.stringify(payload);
  for (const ws of wss.connections) {
    deliverFrame(ws, payload, text);
  }
}

/** WS 连接建立：连接数 +1，首次上线广播 presence(online:true)。 */
function addPresence(userId) {
  const key = String(userId);
  const count = (presence.get(key) || 0) + 1;
  presence.set(key, count);
  if (count === 1) broadcastToAll({ t: 'presence', userId: key, online: true });
}

/** WS 连接关闭：连接数 -1，最后一个连接断开时广播 presence(online:false)。 */
function removePresence(userId) {
  const key = String(userId);
  const count = (presence.get(key) || 0) - 1;
  if (count > 0) {
    presence.set(key, count);
    return;
  }
  if (presence.delete(key)) broadcastToAll({ t: 'presence', userId: key, online: false });
}

async function handleWsFrame(ws, raw) {
  const user = ws.context.user;
  let frame;
  try {
    frame = JSON.parse(String(raw));
  } catch {
    throw new HttpError(400, 'BAD_JSON', '帧必须是合法 JSON');
  }
  if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
    throw new HttpError(400, 'BAD_FRAME', '帧格式错误');
  }

  // 0.1.3：关停后只允许心跳与已读上报；发消息/编辑/撤回/置顶/转发/通话一律 403。
  refreshLifecycle();
  if (isServerClosed() && !WS_ALLOWED_WHEN_CLOSED.has(frame.t)) {
    throw new HttpError(403, 'SERVER_CLOSED', '服务器已关停：仅可登录查看历史内容');
  }

  // 0.1.9：客户端协议过旧 → 写帧 426（读/已读/通话信令照旧放行，与 HTTP 侧一致）。
  if (WS_WRITE_FRAMES.has(frame.t) && ws.context && ws.context.clientApiVersion) {
    const cmp = compareVersions(ws.context.clientApiVersion, MIN_CLIENT_API_VERSION);
    if (cmp === -1) {
      throw new HttpError(
        426,
        'CLIENT_UPGRADE_REQUIRED',
        `客户端协议 ${ws.context.clientApiVersion} 过旧（需要 ≥ ${MIN_CLIENT_API_VERSION}，客户端版本 ≥ ${MIN_CLIENT_VERSION}），请升级客户端后再发送`,
        null,
        {
          clientApiVersion: ws.context.clientApiVersion,
          minClientApiVersion: MIN_CLIENT_API_VERSION,
          minClientVersion: MIN_CLIENT_VERSION,
          serverVersion: APP_VERSION,
          apiVersion: API_VERSION,
        },
      );
    }
  }

  switch (frame.t) {
    case 'ping':
      ws.sendJson({ t: 'pong', ts: nowIso() });
      return;
    case 'send': {
      const room = requireRoom(frame.roomId ?? frame.room);
      requireMembership(room, user);
      const { message, created } = createMessage(room, user, frame, {
        deviceId: ws.context && ws.context.deviceId,
      });
      if (created) {
        broadcastRoom(room.id, { t: 'message', message: toPublicMessage(message) });
        broadcastFileAdded(room, message);
      }
      return;
    }
    case 'edit': {
      editMessage(
        user,
        frame.messageId ?? frame.id,
        { text: frame.text, enc: frame.enc, att: frame.att },
        { deviceId: ws.context && ws.context.deviceId },
      );
      return;
    }
    case 'delete': {
      const scope = frame.scope;
      if (scope !== 'me' && scope !== 'all') {
        throw new HttpError(400, 'INVALID_SCOPE', 'scope 必须是 me 或 all');
      }
      deleteMessage(user, frame.messageId ?? frame.id, scope);
      return;
    }
    case 'pin': {
      const pinned = frame.pinned !== undefined ? Boolean(frame.pinned) : frame.pin !== false;
      setPinned(user, frame.messageId ?? frame.id, pinned);
      return;
    }
    case 'forward': {
      forwardMessage(user, frame.messageId ?? frame.id, frame.roomId ?? frame.room);
      return;
    }
    case 'read': {
      const room = requireRoom(frame.roomId ?? frame.room);
      requireMembership(room, user);
      // 0.1.5：设备身份取这条连接自己的 deviceId（客户端不能借 WS 冒用别的设备）。
      recordRoomRead(room, user, frame.lastSeq, ws.context && ws.context.deviceId);
      return;
    }
    case 'draft': {
      const room = requireRoom(frame.roomId ?? frame.room);
      requireMembership(room, user);
      const text = normalizeDraftText(frame.text);
      const draft = store.setRoomDraft(room.id, user.id, text);
      sendToOtherDevices(user.id, ws.context && ws.context.sessionTokenHash, {
        t: 'draft',
        roomId: room.id,
        userId: user.id,
        draft,
      });
      ws.sendJson({ t: 'draft_ack', roomId: room.id, draft });
      return;
    }
    case 'call:offer':
    case 'call:answer':
    case 'call:ice':
    case 'call:hangup':
    case 'call:busy':
    case 'call:reject':
      handleCallFrame(ws, user, frame);
      return;
    // 0.1.8 私密聊天：申请补发密钥（只转发给房间里的其他成员，不落库、不回执）。
    case 'key_request': {
      const room = requireRoom(frame.roomId ?? frame.room);
      requireMembership(room, user);
      requireE2eeRoom(room, '申请补发密钥');
      const epoch = Number(frame.epoch);
      if (!Number.isInteger(epoch) || epoch < 0 || epoch > MAX_KEY_REQUEST_EPOCH) {
        throw new HttpError(
          400,
          'INVALID_PARAMETER',
          `epoch 必须是 0..${MAX_KEY_REQUEST_EPOCH} 的整数`,
        );
      }
      // 申请人自己（含同账号其它设备）不收到自己发出的申请。
      sendToRoomMembersExcept(room.id, user.id, {
        t: 'key_request',
        roomId: room.id,
        epoch,
        fromUserId: user.id,
        fromNickname: displayNickname(user) || user.nickname,
      });
      return;
    }
    // 0.1.8 私密聊天：截屏提示（保护关闭时才接受；开启保护时 403 SCREEN_PROTECTED）。
    case 'screen_captured': {
      const room = requireRoom(frame.roomId ?? frame.room);
      requireMembership(room, user);
      if (screenProtectedOf(room)) {
        throw new HttpError(
          403,
          'SCREEN_PROTECTED',
          '该私密聊天已开启截屏保护，不转发截屏提示',
        );
      }
      const rawAt = typeof frame.at === 'string' ? frame.at.trim() : '';
      if (rawAt.length > MAX_SCREEN_CAPTURED_AT_LENGTH) {
        throw new HttpError(400, 'INVALID_PARAMETER', 'at 过长');
      }
      sendToRoomMembersExcept(room.id, user.id, {
        t: 'screen_captured',
        roomId: room.id,
        fromUserId: user.id,
        at: rawAt || nowIso(),
      });
      return;
    }
    default:
      throw new HttpError(400, 'UNKNOWN_FRAME_TYPE', `未知帧类型: ${String(frame.t)}`);
  }
}

function handleWsError(ws, err) {
  if (err instanceof HttpError) {
    serverLog.warn('ws_frame_rejected', { code: err.code, message: err.message });
    // 0.1.9：带 extra 的错误（如 426 的 minClientVersion）把字段一起回给客户端；
    // 没有 extra 时帧形状与之前完全一致。
    ws.sendJson({
      t: 'error',
      code: err.code,
      message: err.message,
      ...(err.extra && typeof err.extra === 'object' ? err.extra : {}),
    });
    return;
  }
  serverLog.error('ws_unhandled', {
    message: err && err.message ? err.message : String(err),
    stack: err && err.stack ? String(err.stack).slice(0, 1500) : '',
    userId: ws && ws.context && ws.context.user ? ws.context.user.id : null,
  });
  console.error('[aegis:ws] 处理帧失败:', err);
  ws.sendJson({ t: 'error', code: 'INTERNAL', message: '服务器内部错误' });
}

// ---------------------------------------------------------------------------
// HTTP 路由
// ---------------------------------------------------------------------------

const routes = [];

function route(method, pattern, handler, options = {}) {
  const keys = [];
  const source = `^${pattern.replace(/:([A-Za-z0-9_]+)/g, (_, name) => {
    keys.push(name);
    return '([^/]+)';
  })}$`;
  routes.push({
    method,
    regex: new RegExp(source),
    keys,
    handler,
    // 普通 JSON 请求 1MB；附件上传路由单独放宽（base64 膨胀）。
    maxBodyBytes: options.maxBodyBytes || MAX_BODY_BYTES,
    // rawBody=true 时不在公共层读 body（流式上传自行消费 req）。
    rawBody: Boolean(options.rawBody),
    // 0.1.9：etag=true 的只读接口带内容哈希 ETag，支持 If-None-Match → 304 空体。
    etag: Boolean(options.etag),
  });
}

function matchRoute(method, pathname) {
  for (const entry of routes) {
    if (entry.method !== method) continue;
    const match = entry.regex.exec(pathname);
    if (!match) continue;
    const params = {};
    entry.keys.forEach((key, index) => {
      params[key] = decodeURIComponent(match[index + 1]);
    });
    return {
      handler: entry.handler,
      params,
      maxBodyBytes: entry.maxBodyBytes,
      rawBody: entry.rawBody,
      etag: entry.etag,
    };
  }
  return null;
}

function parseNonNegativeInt(raw, fallback, name) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new HttpError(400, 'INVALID_PARAMETER', `${name} 必须是非负整数`);
  }
  return value;
}

function parseLimit(raw) {
  // 0.1.10：低带宽模式默认页 30（普通模式 50）；显式 ?limit= 仍按客户端要求（上限 200）。
  if (raw === null || raw === undefined || raw === '') {
    return isLowBandwidthMode() ? LOW_BANDWIDTH_MESSAGE_PAGE : DEFAULT_MESSAGE_PAGE;
  }
  const value = Number(raw);
  if (!Number.isInteger(value)) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'limit 必须是整数');
  }
  return Math.min(MAX_MESSAGE_PAGE, Math.max(1, value));
}

/** GET /admin/logs?lines=200 的行数解析（1..1000，默认 200）。 */
function parseLogLines(raw) {
  if (raw === null || raw === undefined || raw === '') return DEFAULT_LOG_LINES;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > MAX_LOG_LINES) {
    throw new HttpError(400, 'INVALID_PARAMETER', `lines 必须是 1~${MAX_LOG_LINES} 的整数`);
  }
  return value;
}

let lastCpuSample = null;

function sampleCpuPercent() {
  const usage = process.cpuUsage();
  const now = process.hrtime.bigint();
  if (!lastCpuSample) {
    lastCpuSample = { usage, now };
    return 0;
  }
  const elapsedUs = Number(now - lastCpuSample.now) / 1000;
  const cpuUs =
    usage.user - lastCpuSample.usage.user + (usage.system - lastCpuSample.usage.system);
  lastCpuSample = { usage, now };
  if (elapsedUs <= 0) return 0;
  return Math.round((cpuUs / elapsedUs) * 10000) / 100;
}

function buildStats() {
  const counts = store.countRoomsByKind();
  const activeUsers = store.countActiveUsers();
  const onlineIds = onlineUserIds();
  const onlineList = onlineIds
    .map((id) => store.getUser(id))
    .filter(Boolean)
    .map((user) => ({ id: user.id, nickname: user.nickname }))
    .sort((a, b) => String(a.nickname).localeCompare(String(b.nickname)));
  return {
    cpuPercent: sampleCpuPercent(),
    memoryPercent: Math.round((1 - os.freemem() / os.totalmem()) * 10000) / 100,
    uptimeSeconds: Math.round(process.uptime()),
    users: activeUsers,
    deletedUsers: store.countUsers() - activeUsers,
    rooms: store.countRooms(),
    channels: counts.channel,
    groups: counts.group,
    dms: counts.dm,
    // 0.1.2：私密聊天数（已计入 dms，这里单独给一份便于客户端展示）。
    secretChats: store.countSecretChats(),
    messages: store.totalMessages(),
    storageBytes: store.storageBytes(),
    retentionDays: config.retentionDays,
    onlineUsers: onlineIds.length,
    onlineList,
    // 0.1.9：带宽计数（内存累加，重启清零；压缩/304/WS 合并的效果都能在这里看到）。
    bandwidth: bandwidthStats(),
  };
}

/**
 * 布尔查询参数（`?light=1` / `true` / `yes`）：缺省、空串、`0`/`false`/`no` 一律 false。
 *
 * 和 `wantsCompactRoomList` 里那段判断同一把尺子，只是抽出来给别的端点复用。
 */
function isTruthyQueryFlag(raw) {
  if (raw === null || raw === undefined) return false;
  const value = String(raw).trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes' || value === 'on';
}

/**
 * `GET /admin/stats?light=1` 的轻量版：只给三个数字（在线 / 成员 / 消息数）。
 *
 * 设置页每 15 秒拉一次，用它代替完整版：完整版要采样 CPU、算内存占用、遍历
 * `data/uploads` 求存储字节、拼在线用户名单，每 15 秒做一遍纯属浪费。
 * 这里全是内存里的计数（O(用户数) / O(房间数)），**不碰磁盘**。
 * `light: true` 让客户端能区分「这是轻量版，其它字段没有」。
 */
function buildLightStats() {
  return {
    light: true,
    users: store.countActiveUsers(),
    onlineUsers: onlineUserIds().length,
    messages: store.totalMessages(),
    rooms: store.countRooms(),
    uptimeSeconds: Math.round(process.uptime()),
  };
}

// ---------------------------------------------------------------------------
// 附件 / E2EE 密钥 校验辅助
// ---------------------------------------------------------------------------
function normalizeUploadFilename(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'filename 必须是非空字符串');
  }
  const base = path.basename(value.trim().replace(/\\/g, '/'));
  if (!base) throw new HttpError(400, 'INVALID_PARAMETER', 'filename 非法');
  const filename = base.replace(/[\u0000-\u001f\u007f]/g, '_');
  if ([...filename].length > MAX_UPLOAD_FILENAME_LENGTH) {
    throw new HttpError(
      400,
      'INVALID_PARAMETER',
      `filename 最长 ${MAX_UPLOAD_FILENAME_LENGTH} 个字符`,
    );
  }
  return filename;
}

function normalizeMime(value) {
  if (value === undefined || value === null || value === '') return 'application/octet-stream';
  if (typeof value !== 'string') {
    throw new HttpError(400, 'INVALID_PARAMETER', 'mime 必须是字符串');
  }
  const mime = value.trim().toLowerCase();
  if (!mime) return 'application/octet-stream';
  if (mime.length > MAX_MIME_LENGTH || !/^[a-z0-9.+-]+\/[a-z0-9.+-]+(;\s*[^;\r\n]+)?$/.test(mime)) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'mime 非法');
  }
  return mime;
}

function decodeUploadBase64(value) {
  if (typeof value !== 'string' || !value) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'data 必须是 base64 字符串');
  }
  if (!/^[A-Za-z0-9+/=\r\n]+$/.test(value)) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'data 不是合法的 base64');
  }
  const data = Buffer.from(value, 'base64');
  if (data.length === 0) throw new HttpError(400, 'INVALID_PARAMETER', '附件内容不能为空');
  if (data.length > MAX_UPLOAD_BYTES) {
    throw new HttpError(413, 'FILE_TOO_LARGE', `附件最大 ${MAX_UPLOAD_BYTES} 字节`);
  }
  return data;
}

function contentDispositionHeader(filename, inline) {
  const original = String(filename || 'file');
  const fallback = original.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(original).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${inline ? 'inline' : 'attachment'}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

// ---------------------------------------------------------------------------
// 附件上传（1.7.0：流式二进制 + 兼容旧 base64 JSON）
// ---------------------------------------------------------------------------

function publicUpload(record) {
  return {
    id: record.id,
    url: `/api/v1/uploads/${record.id}`,
    filename: record.filename,
    mime: record.mime,
    size: record.size,
    createdAt: record.createdAt,
  };
}

/**
 * 流式二进制上传（Content-Type: application/octet-stream + Content-Length）。
 * 边收边写临时文件，超过 10MB 立即中断并清理；成功后 rename 成随机文件名再登记元数据。
 * 元数据通过 query（?filename=&mime=）或 X-File-Name / X-File-Mime 头传入。
 */
async function handleStreamingUpload({ req, res, url, user, startedAt }) {
  const rawFilename = url.searchParams.get('filename') || req.headers['x-file-name'] || 'upload.bin';
  const rawMime = url.searchParams.get('mime') || req.headers['x-file-mime'] || 'application/octet-stream';
  const filename = normalizeUploadFilename(rawFilename);
  const mime = normalizeMime(rawMime);

  const declaredRaw = req.headers['content-length'];
  const declared = Number(declaredRaw);
  if (!Number.isFinite(declared) || declared < 0) {
    throw new HttpError(411, 'LENGTH_REQUIRED', '流式上传需要 Content-Length');
  }
  if (declared > MAX_UPLOAD_BYTES) {
    serverLog.warn('upload_too_large', { userId: user.id, declared, activeGlobal: activeUploadsGlobal });
    rejectUploadTooLarge(req, res, declared);
    return undefined;
  }

  const tempName = `.upload-${crypto.randomBytes(8).toString('hex')}.part`;
  const tempPath = store.uploadPathForTemp(tempName);
  let finalName = null;
  let size = 0;
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      size += chunk.length;
      // 0.1.9：流式上传的原始字节也计进 bandwidth.bytesIn（不走 readBody）。
      countBytesIn(chunk.length);
      if (size > MAX_UPLOAD_BYTES) {
        callback(new HttpError(413, 'FILE_TOO_LARGE', `附件最大 ${MAX_UPLOAD_BYTES} 字节`));
        return;
      }
      callback(null, chunk);
    },
  });
  req.setTimeout(UPLOAD_SOCKET_TIMEOUT_MS, () => {
    try {
      req.destroy(new Error('UPLOAD_TIMEOUT'));
    } catch {
      // ignore
    }
  });
  try {
    await pipeline(req, limiter, fs.createWriteStream(tempPath));
    finalName = store.newUploadStoredName();
    await fs.promises.rename(tempPath, store.uploadPathForTemp(finalName));
    const record = store.registerUpload({
      ownerId: user.id,
      filename,
      mime,
      storedName: finalName,
      size,
    });
    serverLog.info('upload_stream_completed', {
      uploadId: record.id,
      userId: user.id,
      size,
      durationMs: Date.now() - startedAt,
    });
    return publicUpload(record);
  } catch (err) {
    await unlinkQuietly(tempPath);
    if (finalName) await unlinkQuietly(store.uploadPathForTemp(finalName));
    serverLog.warn('upload_stream_failed', {
      userId: user.id,
      size,
      code: err && err.code ? String(err.code) : null,
      message: err && err.message ? String(err.message).slice(0, 200) : '',
    });
    if (err instanceof HttpError) throw err;
    if (
      err &&
      (err.code === 'ECONNRESET' ||
        err.code === 'ERR_STREAM_PREMATURE_CLOSE' ||
        err.code === 'UPLOAD_TIMEOUT' ||
        err.code === 'EPIPE')
    ) {
      throw new HttpError(400, 'UPLOAD_ABORTED', '上传中断或超时');
    }
    throw new HttpError(500, 'UPLOAD_FAILED', '上传失败');
  } finally {
    req.setTimeout(0);
  }
}

/** 旧版 base64 JSON 上传（1.3/1.4/1.5 客户端兼容路径）。 */
async function handleLegacyUpload({ req, user, startedAt }) {
  const body = await readBody(req, MAX_UPLOAD_REQUEST_BYTES);
  const filename = normalizeUploadFilename(body.filename);
  const mime = normalizeMime(body.mime);
  const data = decodeUploadBase64(body.data);
  const record = store.createUpload({ ownerId: user.id, filename, mime, data });
  serverLog.info('upload_legacy_completed', {
    uploadId: record.id,
    userId: user.id,
    size: record.size,
    durationMs: Date.now() - startedAt,
  });
  return publicUpload(record);
}

/** POST /uploads 双模式入口 + 并发槽位（每用户 2、全局 8）。 */
async function handleUploadRoute({ req, res, url, user }) {
  const startedAt = Date.now();
  const contentType = String(req.headers['content-type'] || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  let mode;
  if (contentType === 'application/octet-stream') mode = 'stream';
  else if (contentType === '' || contentType === 'application/json') mode = 'legacy';
  else {
    throw new HttpError(
      415,
      'UNSUPPORTED_MEDIA_TYPE',
      'Content-Type 必须是 application/octet-stream（流式）或 application/json（旧版 base64）',
    );
  }
  if (!acquireUploadSlot(user.id)) {
    serverLog.warn('upload_too_many', {
      userId: user.id,
      mode,
      activeGlobal: activeUploadsGlobal,
    });
    throw new HttpError(429, 'TOO_MANY_UPLOADS', '同时上传的文件太多，请稍后重试', {
      'Retry-After': '1',
    });
  }
  serverLog.info('upload_started', { userId: user.id, mode, activeGlobal: activeUploadsGlobal });
  try {
    if (mode === 'stream') {
      return await handleStreamingUpload({ req, res, url, user, startedAt });
    }
    return await handleLegacyUpload({ req, user, startedAt });
  } finally {
    releaseUploadSlot(user.id);
  }
}

function normalizeKeyEpoch(value) {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_KEY_EPOCH
  ) {
    throw new HttpError(400, 'INVALID_PARAMETER', `epoch 必须是 1~${MAX_KEY_EPOCH} 的整数`);
  }
  return value;
}

function normalizeWrappedKeys(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'wrapped 必须是对象 {userId: base64}');
  }
  const entries = Object.entries(value);
  if (entries.length === 0) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'wrapped 不能为空');
  }
  const wrapped = {};
  for (const [userId, blob] of entries) {
    if (!store.getUser(userId)) {
      throw new HttpError(400, 'INVALID_PARAMETER', `wrapped 中的用户不存在: ${userId}`);
    }
    if (typeof blob !== 'string' || !blob) {
      throw new HttpError(400, 'INVALID_PARAMETER', 'wrapped 中的值必须是非空 base64 字符串');
    }
    if (blob.length > MAX_WRAPPED_KEY_LENGTH) {
      throw new HttpError(400, 'INVALID_PARAMETER', '包裹密钥过长');
    }
    if (!/^[A-Za-z0-9+/=_-]+$/.test(blob)) {
      throw new HttpError(400, 'INVALID_PARAMETER', 'wrapped 必须是 base64 字符串');
    }
    wrapped[userId] = blob;
  }
  return wrapped;
}

/**
 * 解析 `PUT /rooms/:id/keys` 的请求体，支持三种写法（可混用、可幂等重复提交）：
 *
 *   { "epoch": 2, "wrapped": { "u_x": "…" } }            // 旧客户端（单 epoch）
 *   { "epochs": { "1": { "u_x": "…" }, "2": { … } } }    // 多 epoch（历史补发）
 *   { "keys":   { "1": { … }, "2": { … } } }             // 同上，别名
 *
 * 返回按 epoch（数字）分组的包裹密钥；同 epoch 多次提交由 store 层按 userId 合并，
 * 不会清空已有条目。
 */
function normalizeKeyEpochsPayload(body) {
  const byEpoch = {};
  const merge = (rawEpoch, wrappedValue, field) => {
    const epoch = normalizeKeyEpoch(rawEpoch);
    const wrapped = normalizeWrappedKeys(wrappedValue);
    const key = String(epoch);
    byEpoch[key] = { ...(byEpoch[key] || {}), ...wrapped };
  };

  let provided = 0;
  for (const field of ['epochs', 'keys']) {
    const value = body ? body[field] : undefined;
    if (value === undefined) continue;
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new HttpError(
        400,
        'INVALID_PARAMETER',
        `${field} 必须是对象 {epoch: {userId: base64}}，一次可提交多个 epoch`,
      );
    }
    for (const [rawEpoch, wrapped] of Object.entries(value)) {
      if (!/^[0-9]+$/.test(rawEpoch)) {
        throw new HttpError(400, 'INVALID_PARAMETER', `${field} 的键必须是正整数 epoch`);
      }
      merge(Number(rawEpoch), wrapped, field);
      provided += 1;
    }
  }
  if (body && body.epoch !== undefined) {
    merge(body.epoch, body.wrapped, 'epoch/wrapped');
    provided += 1;
  }
  if (provided === 0) {
    throw new HttpError(
      400,
      'INVALID_PARAMETER',
      '必须提供 epoch+wrapped（单 epoch）或 epochs/keys（多 epoch 映射）',
    );
  }
  const epochs = Object.keys(byEpoch)
    .map(Number)
    .sort((left, right) => left - right);
  if (epochs.length > MAX_KEY_EPOCHS_PER_SUBMIT) {
    throw new HttpError(
      400,
      'INVALID_PARAMETER',
      `一次最多提交 ${MAX_KEY_EPOCHS_PER_SUBMIT} 个 epoch`,
    );
  }
  return { byEpoch, epochs };
}

/** 设备被撤销时顺手断开该会话仍然在线的 WebSocket 连接。 */
function closeRevokedConnections(tokenHashes) {
  if (!wss || !Array.isArray(tokenHashes) || tokenHashes.length === 0) return;
  const revoked = new Set(tokenHashes);
  for (const ws of [...wss.connections]) {
    const context = ws.context || {};
    if (!revoked.has(context.sessionTokenHash)) continue;
    try {
      ws.close(4001, 'device revoked');
    } catch {
      ws.terminate();
    }
  }
}

/** 账号注销时断开该用户所有在线连接（presence 会随 close 事件自动移除并广播下线）。 */
function closeUserConnections(userId, reason = 'account deleted') {
  if (!wss) return;
  for (const ws of [...wss.connections]) {
    const context = ws.context || {};
    if (!context.user || context.user.id !== String(userId)) continue;
    try {
      ws.close(4002, reason);
    } catch {
      ws.terminate();
    }
  }
}

// ---------------------------------------------------------------------------
// 0.1.6 设备迁移（换手机）：迁移码 + 可选加密中转包
//
// 职责边界（重要）：客户端的 .aegisbak 已经是口令加密包（data/AegisBackup.kt），
// 服务端**不承担密钥/消息搬运**——这里只做两件事：
//   1) 新设备接管的信令（8 位一次性码 → WS migrate_request / migrate_done）；
//   2) 可选中转：旧设备把已加密的包当**不透明字节**上传，新设备拉走，
//      服务器不解压、不解密、不落明文，完成即删。
// ---------------------------------------------------------------------------

/** 迁移码归一化：去空白/连字符、转大写；格式不对返回 null。 */
function normalizeMigrateCode(value) {
  if (typeof value !== 'string') return null;
  const code = value.replace(/[\s-]/g, '').toUpperCase();
  return new RegExp(`^[A-Z0-9]{${MIGRATE_CODE_LENGTH}}$`).test(code) ? code : null;
}

/** 迁移码有效期（毫秒）：--migrate-ttl / config.migrateTtlSeconds，默认 300 秒。 */
function migrateCodeTtlMs() {
  const seconds = Number(config && config.migrateTtlSeconds);
  if (!Number.isFinite(seconds) || seconds <= 0) return DEFAULT_MIGRATE_TTL_SECONDS * 1000;
  return Math.round(Math.min(seconds, MAX_MIGRATE_TTL_SECONDS) * 1000);
}

/** 某账号的某台设备当前有几条 WS 连接（判断“旧设备在不在线”）。 */
function deviceConnectionCount(userId, deviceId) {
  if (!wss) return 0;
  let count = 0;
  for (const ws of wss.connections) {
    const context = ws.context || {};
    if (!context.user || context.user.id !== String(userId)) continue;
    if (deviceId && context.deviceId !== deviceId) continue;
    count += 1;
  }
  return count;
}

/**
 * 只给某个账号的**某一台设备**推送（0.1.6 迁移信令用）。
 * 该设备当前没有在线连接时返回 0——迁移状态以服务端记录为准，
 * 旧设备下次连上后用 GET /devices/migrate/:code 自己补状态（WS 事件不落库、不重放）。
 */
function sendToDevice(userId, deviceId, payload) {
  if (!wss) return 0;
  const text = JSON.stringify(payload);
  let sent = 0;
  for (const ws of wss.connections) {
    const context = ws.context || {};
    if (!context.user || context.user.id !== String(userId)) continue;
    if (deviceId && context.deviceId !== deviceId) continue;
    try {
      ws.sendText(text);
      sent += 1;
    } catch {
      // 单条连接失败忽略
    }
  }
  return sent;
}

/** 迁移中转包在磁盘上的真实字节数（记录里的 size 只是缓存，回答 HEAD/续传以磁盘为准）。 */
function migrationBlobSizeOnDisk(record) {
  if (!record || !record.blob || !record.blob.storedName) return 0;
  try {
    const stat = fs.statSync(store.migrationPathForName(record.blob.storedName));
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0;
  }
}

function isMigrationInitiator(record, session) {
  return Boolean(record && session && record.deviceId && record.deviceId === session.deviceId);
}

function isMigrationTarget(record, session) {
  return Boolean(
    record && session && record.acceptedDeviceId && record.acceptedDeviceId === session.deviceId,
  );
}

/** 迁移码是否属于当前账号：不是 → 403 MIGRATE_NOT_OWNER（别人的码不能试出来）。 */
function resolveMigration(rawCode, user) {
  const code = normalizeMigrateCode(rawCode);
  if (!code) {
    throw new HttpError(400, 'MIGRATE_CODE_INVALID', '迁移码必须是 8 位字母数字（例如 K7M2P9QX）');
  }
  // 每个迁移请求顺手做一次惰性清理（过期/孤儿中转包），不依赖定时任务。
  store.sweepMigrations();
  const record = store.getMigration(code);
  if (!record) {
    throw new HttpError(400, 'MIGRATE_CODE_INVALID', '迁移码无效或已失效，请在旧设备上重新生成');
  }
  if (record.userId !== String(user.id)) {
    throw new HttpError(403, 'MIGRATE_NOT_OWNER', '这个迁移码不属于当前账号');
  }
  return record;
}

/**
 * 迁移码还“活着”吗：
 * - 终态（completed / cancelled / expired）→ 400 MIGRATE_CODE_INVALID（一次性，用完即废）；
 * - 发起迁移的旧设备已被撤销 → 作废，400 MIGRATE_CODE_INVALID（撤销旧设备 = 主动中止迁移）；
 * - pending 超过 5 分钟 → 400 MIGRATE_CODE_EXPIRED；
 * - accepted 超过接管窗口（2h）→ 400 MIGRATE_CODE_EXPIRED，并清中转包。
 */
function assertMigrationLive(record) {
  const now = Date.now();
  // 超时作废（sweep 或上一次请求已经落成 expired）→ 明确报过期，别混成“码无效”：
  // 客户端要区分「输入的码不对」和「码超时了，重新生成」。
  if (record.status === 'expired') {
    throw new HttpError(400, 'MIGRATE_CODE_EXPIRED', '迁移码已过期，请在旧设备上重新生成');
  }
  if (!['pending', 'accepted'].includes(record.status)) {
    throw new HttpError(400, 'MIGRATE_CODE_INVALID', '迁移码已失效（一次性，用完即废）');
  }
  const initiatorAlive = store
    .listDevices(record.userId)
    .some((device) => device.id === record.deviceId);
  if (!initiatorAlive) {
    store.cancelMigration(record, { reason: 'initiator_device_revoked' });
    throw new HttpError(400, 'MIGRATE_CODE_INVALID', '发起迁移的旧设备已被撤销，迁移码作废');
  }
  if (record.status === 'pending') {
    const expiresAt = Date.parse(record.expiresAt);
    if (Number.isFinite(expiresAt) && now >= expiresAt) {
      store.cancelMigration(record, { reason: 'expired' });
      const seconds = Math.round(migrateCodeTtlMs() / 1000);
      throw new HttpError(400, 'MIGRATE_CODE_EXPIRED', `迁移码已过期（有效期 ${seconds} 秒），请重新生成`);
    }
    return record;
  }
  const sessionExpiresAt = record.sessionExpiresAt ? Date.parse(record.sessionExpiresAt) : NaN;
  if (Number.isFinite(sessionExpiresAt) && now >= sessionExpiresAt) {
    store.cancelMigration(record, { reason: 'expired' });
    throw new HttpError(400, 'MIGRATE_CODE_EXPIRED', '迁移已超过接管有效期，请重新生成迁移码');
  }
  return record;
}

/** 剩余秒数（老字段 expiresIn 用；过期返回 0）。 */
function secondsUntil(iso) {
  const at = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(at)) return 0;
  return Math.max(0, Math.ceil((at - Date.now()) / 1000));
}

/** 迁移记录对外视图（只有这两台设备能拿到；不含任何密钥/包内容）。 */
function migrationView(record, session) {
  const blobSize = migrationBlobSizeOnDisk(record);
  const role = isMigrationInitiator(record, session)
    ? 'initiator'
    : isMigrationTarget(record, session)
      ? 'target'
      : 'observer';
  const live = ['pending', 'accepted'].includes(record.status);
  return {
    code: record.code,
    status: record.status,
    role,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    expiresIn: live ? secondsUntil(record.status === 'pending' ? record.expiresAt : record.sessionExpiresAt) : 0,
    acceptedAt: record.acceptedAt,
    sessionExpiresAt: record.sessionExpiresAt,
    completedAt: record.completedAt,
    oldDevice: {
      id: record.deviceId,
      name: record.deviceName,
      online: deviceConnectionCount(record.userId, record.deviceId) > 0,
    },
    newDevice: record.acceptedDeviceId
      ? {
          id: record.acceptedDeviceId,
          name: record.acceptedDeviceName,
          online: deviceConnectionCount(record.userId, record.acceptedDeviceId) > 0,
        }
      : null,
    blob: {
      maxBytes: MAX_MIGRATE_BLOB_BYTES,
      receivedBytes: blobSize,
      uploaded: blobSize > 0,
      // 只有接管的新设备能下载（老设备上传、新设备下载）。
      downloadable: record.status === 'accepted' && role === 'target',
    },
    serverTime: nowIso(),
  };
}

/** 中转包超限：先回 413 再断开，不把 200MB 读进内存（与附件上传同一套做法）。 */
function rejectMigrateBlobTooLarge(req, res, declared) {
  const body = Buffer.from(
    JSON.stringify({
      error: {
        code: 'MIGRATE_BLOB_TOO_LARGE',
        message: `迁移中转包最大 ${MAX_MIGRATE_BLOB_BYTES} 字节（本次声明 ${declared} 字节）`,
      },
    }),
    'utf8',
  );
  res.writeHead(413, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    Connection: 'close',
    'Cache-Control': 'no-store',
  });
  res.end(body);
  res.on('finish', () => {
    try {
      req.destroy();
    } catch {
      // ignore
    }
  });
}

/** 中转包 PUT 的一致响应头（HEAD / PUT / GET 共用，客户端照它续传）。 */
function migrateBlobHeaders(record, size) {
  return {
    'Content-Type': 'application/octet-stream',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Migrate-Code': record.code,
    'X-Migrate-Status': record.status,
    'X-Migrate-Received-Bytes': String(size),
    'X-Migrate-Max-Bytes': String(MAX_MIGRATE_BLOB_BYTES),
  };
}

function registerRoutes() {
  // 0.1.9：/server/info 带 ETag（内容哈希）——客户端 If-None-Match 命中拿 304 空体，
  // 省掉每次启动/轮询都重传一遍 features/lifecycle/紧急公告。
  route(
    'GET',
    '/api/v1/server/info',
    () => ({
      // 旧字段保持不动（1.3/1.4 客户端兼容）；新增字段只增不删。
      name: config.name,
      retentionDays: config.retentionDays,
      registration: config.registration,
      avatarId: config.avatarId || null,
      avatarUrl: avatarUrlOf(config.avatarId),
      // 版本/能力（0.1.9 增 serverVersion / recommendedClientVersion / minClientApiVersion）：
      // version 与 apiVersion 语义不变，features 只追加。
      ...publicVersionInfo(),
      // 0.1.10：服务器级低带宽模式（客户端据此把列表/分页请求调小）。
      lowBandwidth: isLowBandwidthMode(),
      // 0.1.3：关停状态（倒计时/只读）与有效期内紧急公告（未进主界面前弹窗）。
      // hideActor：/server/info 未认证，不暴露 owner userId。
      lifecycle: publicLifecycle(config.lifecycle, { hideActor: true }),
      urgentNotice: activeUrgentNotice(),
    }),
    { etag: true },
  );

  route('POST', '/api/v1/auth/register', async ({ body }) => {
    assertRegistrationAllowed(body);
    if (config.memberCap > 0 && store.countActiveUsers() >= config.memberCap) {
      throw new HttpError(403, 'MEMBER_LIMIT_REACHED', `服务器成员已达上限（${config.memberCap} 人）`);
    }
    const nickname = normalizeNickname(body.nickname);
    const password = normalizePassword(body.password);
    const publicKey = normalizePublicKey(body.publicKey);
    const deviceId = normalizeDeviceId(body.deviceId) || newId('d');
    const deviceName = normalizeDeviceName(body.deviceName) || '未命名设备';
    // 0.1.9：可选版本字段（老客户端不发 → null，不记录、不提示）。
    const clientVersion = normalizeClientVersionField(body.clientVersion);
    const clientApiVersion = normalizeClientVersionField(body.clientApiVersion);
    // 已注销用户的昵称视为已释放，可以重新注册（昵称索引会被新用户覆盖）。
    const existingNickname = store.findUserByNickname(nickname);
    if (existingNickname && !existingNickname.deletedAt) {
      throw new HttpError(409, 'NICKNAME_TAKEN', '昵称已被占用');
    }
    const passwordHash = await hashPassword(password);
    // scrypt 是异步的，哈希完成后重新检查一次，避免并发注册同时通过。
    const existingAfterHash = store.findUserByNickname(nickname);
    if (existingAfterHash && !existingAfterHash.deletedAt) {
      throw new HttpError(409, 'NICKNAME_TAKEN', '昵称已被占用');
    }
    const user = store.createUser({ nickname, passwordHash, publicKey });
    // 首个用户成为 owner：把全服公告频道的 creator 补上（启动时还没有 owner）。
    if (user.id === store.ownerUserId) store.ensureAnnouncementRoom(user.id);
    const token = store.createSession(user.id, {
      deviceId,
      deviceName,
      clientVersion,
      clientApiVersion,
    });
    return {
      token,
      user: toPublicUser(user),
      device: { id: deviceId, name: deviceName },
      // 0.1.3：注册响应也带关停状态与紧急公告（客户端进主界面前就能拦截）。
      lifecycle: publicLifecycle(config.lifecycle, { hideActor: true }),
      urgentNotice: activeUrgentNotice(),
      // 0.1.9：版本字段 + 版本不一致提示（CLIENT_TOO_OLD / SERVER_TOO_OLD_FOR_CLIENT / CLIENT_API_TOO_OLD）。
      ...publicVersionInfo(),
      clientVersion,
      clientApiVersion,
      warnings: clientVersionWarnings({ clientVersion, clientApiVersion }),
    };
  });

  // 0.1.7：登录支持「数字 ID（uid）或昵称」。
  //   新请求体 {identifier, password, deviceId?, deviceName?}；
  //   老请求体 {nickname, password, ...} 继续可用（只按昵称查，语义与 0.1.6 完全一致）。
  //   两个字段同时出现时 identifier 优先（新客户端只发一个，这里只是兜底规则）。
  //   0.1.9：另收可选 {clientVersion, clientApiVersion}，记进会话并回 warnings[]。
  route('POST', '/api/v1/auth/login', async ({ body }) => {
    const identifier = typeof body.identifier === 'string' ? body.identifier : null;
    const nickname = typeof body.nickname === 'string' ? body.nickname : null;
    if (typeof body.password !== 'string' || (identifier === null && nickname === null)) {
      throw new HttpError(400, 'INVALID_PARAMETER', '需要 identifier（数字 ID 或昵称）和 password');
    }
    const user =
      identifier !== null
        ? findUserByLoginIdentifier(identifier)
        : store.findUserByNickname(nickname.trim());
    // 账号不存在 / 已注销 / 密码错误一律同一个 401，不泄露“号存在但密码错”。
    if (!user || user.deletedAt) throw new HttpError(401, 'AUTH_FAILED', '账号或密码错误');
    const ok = await verifyPassword(body.password, user.passwordHash);
    if (!ok) throw new HttpError(401, 'AUTH_FAILED', '账号或密码错误');
    const deviceId = normalizeDeviceId(body.deviceId) || newId('d');
    const deviceName = normalizeDeviceName(body.deviceName) || '未命名设备';
    const clientVersion = normalizeClientVersionField(body.clientVersion);
    const clientApiVersion = normalizeClientVersionField(body.clientApiVersion);
    const token = store.createSession(user.id, {
      deviceId,
      deviceName,
      clientVersion,
      clientApiVersion,
    });
    return {
      token,
      user: toPublicUser(user),
      device: { id: deviceId, name: deviceName },
      // 0.1.3：关停后仍可登录读历史；这里把 lifecycle 带出去让客户端立刻进入只读模式。
      lifecycle: publicLifecycle(config.lifecycle, { hideActor: true }),
      urgentNotice: activeUrgentNotice(),
      ...publicVersionInfo(),
      clientVersion,
      clientApiVersion,
      warnings: clientVersionWarnings({ clientVersion, clientApiVersion }),
    };
  });

  // 0.1.7：登录页实时提示「这个 ID / 昵称存在」用；只回 {exists, uid?, nickname?}，
  // 不含任何密码相关字段，已注销账号一律 exists:false（注销后不能登录，也没必要暴露墓碑）。
  route('POST', '/api/v1/auth/check', ({ body }) => {
    const identifier = normalizeLoginIdentifier(body.identifier);
    const user = findUserByLoginIdentifier(identifier);
    if (!user || user.deletedAt) return { exists: false };
    return { exists: true, uid: user.uid, nickname: user.nickname };
  });

  /**
   * 会话列表（0.1.9 低带宽）：
   *
   * - **默认仍然内嵌 `members`**：客户端（Android 0.1.x）依赖它算群成员数、在线点、
   *   私密聊天密钥包裹目标、`isCreator` 判定（`room.members.firstOrNull()?.id == 我`）——
   *   默认摘掉成员会直接让老客户端的 E2EE 房间密钥 bootstrap 失效，属于破坏性变更，
   *   因此不默认关闭，改为**显式精简**：`?compact=1`（等价 `?withMembers=0`）不内嵌成员、
   *   只给 `memberCount`；`?withMembers=1` 与默认等价（显式要成员）。
   * - ETag：内容哈希，`If-None-Match` 命中回 304 空体（列表没变就不重传）。
   */
  route(
    'GET',
    '/api/v1/rooms',
    ({ req, url }) => {
      const user = requireAuth(req);
      const compact = wantsCompactRoomList(url);
      return store
        .listRoomsForUser(user.id)
        .sort((a, b) => {
          // 全服公告固定排在最上面（客户端会话列表第一条）。
          const aPinned = a.kind === 'announcement' ? 0 : 1;
          const bPinned = b.kind === 'announcement' ? 0 : 1;
          if (aPinned !== bPinned) return aPinned - bPinned;
          return String(a.createdAt).localeCompare(String(b.createdAt));
        })
        .map((room) => toRoomListItem(room, user, compact));
    },
    { etag: true },
  );

  // ---- 房间搜索（供“加入群聊/频道”用，只匹配名称） ----------------------
  route('GET', '/api/v1/rooms/search', ({ req, url }) => {
    requireAuthContext(req);
    const raw = url.searchParams.get('q');
    const q = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (!q) throw new HttpError(400, 'INVALID_PARAMETER', '需要搜索关键词 q');
    const results = [];
    for (const room of store.rooms.values()) {
      if (room.kind !== 'channel' && room.kind !== 'group') continue;
      if (!String(room.name).toLowerCase().includes(q)) continue;
      results.push({
        id: room.id,
        name: room.name,
        kind: room.kind,
        memberCount: room.members.length,
        joinApproval: Boolean(room.joinApproval),
      });
    }
    return results
      .sort((a, b) => String(a.name).localeCompare(String(b.name)))
      .slice(0, 20);
  });

  route('POST', '/api/v1/rooms', ({ req, body }) => {
    const user = requireAuth(req);
    const name = normalizeRoomName(body.name);
    const kind = body.kind;
    if (kind !== 'channel' && kind !== 'group') {
      throw new HttpError(400, 'INVALID_PARAMETER', 'kind 必须是 channel 或 group');
    }
    // 0.1.2：频道/群一律服务器密钥模式；端到端加密只给 1:1 私密聊天。
    if (normalizeEncryptionMode(body.encryption) === 'e2ee') {
      throw new HttpError(
        400,
        'E2EE_ONLY_DM',
        '端到端加密只支持 1:1 私密聊天，请用 POST /secret-chats/:nickname；频道/群固定 server 模式',
      );
    }
    assertRoomNameAvailable(name);
    const description = body.description !== undefined ? normalizeRoomDescription(body.description) : '';
    const defaultPermissions = normalizeRoomPermissionsPatch(body.defaultPermissions);
    const joinApproval = body.joinApproval !== undefined ? normalizeJoinApproval(body.joinApproval) : false;
    const room = store.createRoom({
      name,
      kind,
      members: [user.id],
      description,
      defaultPermissions,
      joinApproval,
    });
    return toPublicRoom(room, user);
  });

  route('POST', '/api/v1/rooms/dm', ({ req, body }) => {
    const { user, session } = requireAuthContext(req);
    if (typeof body.nickname !== 'string' || !body.nickname.trim()) {
      throw new HttpError(400, 'INVALID_PARAMETER', '需要 nickname');
    }
    // body.encryption === "e2ee" 等价于 POST /secret-chats/:nickname（建私密聊天）。
    if (normalizeEncryptionMode(body.encryption) === 'e2ee') {
      return toPublicRoom(createSecretChat(user, session, body.nickname), user);
    }
    const target = findActiveUserByNickname(body.nickname.trim());
    if (!target) throw new HttpError(404, 'USER_NOT_FOUND', '用户不存在');
    if (target.id === user.id) {
      throw new HttpError(400, 'INVALID_PARAMETER', '不能和自己创建私聊');
    }
    // 已有私聊不受好友/拉黑关系影响（历史上创建的会话仍然可用）。
    const existing = store.findDmRoom(user.id, target.id);
    if (existing) return toPublicRoom(existing, user);
    if (store.isBlockedEither(user.id, target.id)) {
      throw new HttpError(403, 'BLOCKED', '无法与被拉黑/拉黑你的用户创建私聊');
    }
    if (!store.areFriends(user.id, target.id)) {
      throw new HttpError(403, 'NOT_FRIENDS', '只能和好友创建私聊');
    }
    const room = store.createRoom({
      name: target.nickname,
      kind: 'dm',
      members: [user.id, target.id],
    });
    return toPublicRoom(room, user);
  });

  // ---- 私密聊天（Secret Chat）：只允许 1:1，双方必须是好友 -----------------
  route('POST', '/api/v1/secret-chats/:nickname', ({ req, params }) => {
    const { user, session } = requireAuthContext(req);
    const room = createSecretChat(user, session, params.nickname);
    return toPublicRoom(room, user);
  });

  route('POST', '/api/v1/secret-chats', ({ req, body }) => {
    const { user, session } = requireAuthContext(req);
    const room = createSecretChat(user, session, body ? body.nickname : undefined);
    return toPublicRoom(room, user);
  });

  // ---- 房间信息 / 删除 ---------------------------------------------------

  route('PATCH', '/api/v1/rooms/:id', ({ req, params, body }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    // 0.1.2：加密模式创建后不可更改（私密聊天不能转成普通房间，server 房间也不能悄悄
    // 变成 e2ee——那会让已有明文历史突然要求密文）。同值重复提交幂等放行。
    if (
      body &&
      body.encryption !== undefined &&
      normalizeEncryptionMode(body.encryption) !== roomEncryptionOf(room)
    ) {
      throw new HttpError(400, 'E2EE_IMMUTABLE', '房间加密模式创建后不可更改');
    }
    assertNotDmRoom(room, '修改房间信息');
    const patch = body || {};
    // 全服公告频道：只有服主能改，且只能改显示名；没有成员/权限/禁言等设置。
    if (isAnnouncementRoom(room)) {
      requireCreator(room, user);
      const unsupported = Object.keys(patch).filter((key) => key !== 'name');
      if (unsupported.length > 0) {
        throw new HttpError(
          400,
          'INVALID_PARAMETER',
          `全服公告频道不支持修改 ${unsupported.join(', ')}`,
        );
      }
      if (patch.name !== undefined) {
        const nextName = normalizeRoomName(patch.name);
        assertRoomNameAvailable(nextName, room.id);
        room.name = nextName;
        store.saveRooms();
        broadcastRoomUpdated(room);
      }
      return toPublicRoom(room, user);
    }
    requireRoomAdmin(room, user);
    if (patch.name !== undefined) {
      const nextName = normalizeRoomName(patch.name);
      assertRoomNameAvailable(nextName, room.id);
      room.name = nextName;
    }
    if (patch.description !== undefined) room.description = normalizeRoomDescription(patch.description);
    if (patch.defaultPermissions !== undefined) {
      const permissionPatch = normalizeRoomPermissionsPatch(patch.defaultPermissions);
      room.defaultPermissions = { ...room.defaultPermissions, ...permissionPatch };
    }
    if (patch.joinApproval !== undefined) room.joinApproval = normalizeJoinApproval(patch.joinApproval);
    // 0.1.1：全员禁言（muteAll / muteAllUntil）。
    let muteAllTouched = false;
    if (patch.muteAll !== undefined) {
      const muteAll = normalizeMuteAll(patch.muteAll);
      if (!muteAll) {
        store.setRoomMuteAll(room.id, { muteAll: false });
      } else {
        let until;
        if (patch.muteAllUntil !== undefined) {
          until = normalizeMuteAllUntil(patch.muteAllUntil);
        } else {
          // 没显式给到期时间：沿用仍在生效的旧到期时间，已过期的旧值不沿用（否则等于没开）。
          const currentUntilMs =
            typeof room.muteAllUntil === 'string' ? Date.parse(room.muteAllUntil) : null;
          until =
            Number.isFinite(currentUntilMs) && currentUntilMs > Date.now()
              ? room.muteAllUntil
              : null;
        }
        store.setRoomMuteAll(room.id, { muteAll: true, muteAllUntil: until });
      }
      muteAllTouched = true;
    } else if (patch.muteAllUntil !== undefined) {
      const until = normalizeMuteAllUntil(patch.muteAllUntil);
      // 只传到期时间时：给了时间视为开启全员禁言，null 只清到期时间。
      store.setRoomMuteAll(room.id, { muteAll: until !== null ? true : room.muteAll, muteAllUntil: until });
      muteAllTouched = true;
    }
    store.saveRooms();
    // 禁言实时同步：先推「禁言快照」，再推完整房间（两个都是幂等状态，顺序不影响结果）。
    if (muteAllTouched) {
      broadcastRoomMuteUpdated(room, { byUserId: user.id, action: 'mute_all' });
    }
    broadcastRoomUpdated(room);
    return toPublicRoom(room, user);
  });

  // 0.1.8 私密聊天「禁止截屏与录屏」：只对 e2ee 有效，双方成员都可以改。
  // 请求体兼容两种写法：{enabled} 与客户端实际发送的 {screenProtected}。
  route('PATCH', '/api/v1/rooms/:id/screen-protection', ({ req, params, body }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    requireE2eeRoom(room, '截屏保护');
    const patch = body || {};
    const raw =
      patch.enabled !== undefined
        ? patch.enabled
        : patch.screenProtected !== undefined
          ? patch.screenProtected
          : undefined;
    if (typeof raw !== 'boolean') {
      throw new HttpError(400, 'INVALID_PARAMETER', 'enabled 必须是布尔值');
    }
    if (room.screenProtected !== raw) {
      room.screenProtected = raw;
      store.saveRooms();
    }
    // 先发专用事件（客户端据此加/清 FLAG_SECURE），再发完整房间快照（改名/其它字段同步）。
    broadcastRoom(room.id, {
      t: 'screen_protected',
      roomId: room.id,
      enabled: raw,
      screenProtected: raw,
      updatedBy: user.id,
    });
    broadcastRoomUpdated(room);
    return toPublicRoom(room, user);
  });

  route('DELETE', '/api/v1/rooms/:id', ({ req, params }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    requireAnnouncementWritable(room, '删除房间');
    assertNotDmRoom(room, '删除房间');
    requireCreator(room, user);
    const roomId = room.id;
    broadcastRoom(roomId, { t: 'room_deleted', roomId });
    store.deleteRoom(roomId);
    return { ok: true, roomId };
  });

  // 0.1.9：默认 limit=50（页大小收敛，原来就是 50 保持不变）、上限 200；带 ETag（翻页没变化
  // 时客户端 If-None-Match 直接拿 304，不用重传整页 JSON）。
  route(
    'GET',
    '/api/v1/rooms/:id/messages',
    ({ req, url, params }) => {
      const user = requireAuth(req);
      const room = requireRoom(params.id);
      requireMembership(room, user);
      const afterSeq = parseNonNegativeInt(url.searchParams.get('afterSeq'), 0, 'afterSeq');
      const limit = parseLimit(url.searchParams.get('limit'));
      // 0.1.13+：`beforeSeq` 反向翻页（往旧）。缺省=老行为（只看 afterSeq）；
      // 给了就按上界过滤，`beforeSeq=0` = 不限上界 → 最新一页。
      const rawBefore = url.searchParams.get('beforeSeq');
      if (rawBefore === null || rawBefore === '') {
        return listMessages(room, user, afterSeq, limit);
      }
      const beforeSeq = parseNonNegativeInt(rawBefore, 0, 'beforeSeq');
      return listMessages(room, user, afterSeq, limit, beforeSeq);
    },
    { etag: true },
  );

  route('POST', '/api/v1/rooms/:id/messages', ({ req, params, body }) => {
    const { user, session } = requireAuthContext(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    const { message, created } = createMessage(room, user, body, {
      deviceId: session.deviceId,
    });
    if (created) {
      broadcastRoom(room.id, { t: 'message', message: toPublicMessage(message) });
      // 0.1.13+：带附件的消息顺带推一条 `file_added`，群文件/相册/语音页零请求插入。
      broadcastFileAdded(room, message);
    }
    return toPublicMessage(message);
  });

  route('GET', '/api/v1/rooms/:id/pinned', ({ req, params }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    return listPinnedMessages(room, user);
  });

  // ---- 0.1.10 A) 群文件 / 群相册 / 群语音：从附件消息聚合 ----------------

  route('GET', '/api/v1/rooms/:id/files', ({ req, url, params }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    const rawType = String(url.searchParams.get('type') || '').trim().toLowerCase();
    if (rawType && !ROOM_FILE_TYPES.includes(rawType)) {
      throw new HttpError(400, 'INVALID_PARAMETER', 'type 必须是 file / image / voice');
    }
    const cursor = parseNonNegativeInt(url.searchParams.get('cursor'), 0, 'cursor');
    const rawLimit = url.searchParams.get('limit');
    let limit = DEFAULT_ROOM_FILE_PAGE;
    if (rawLimit !== null && rawLimit !== '') {
      const value = Number(rawLimit);
      if (!Number.isInteger(value)) {
        throw new HttpError(400, 'INVALID_PARAMETER', 'limit 必须是整数');
      }
      limit = Math.min(MAX_ROOM_FILE_PAGE, Math.max(1, value));
    }
    const page = listRoomFiles(room, user, { type: rawType || null, cursor, limit });
    return {
      roomId: room.id,
      items: page.items,
      nextCursor: page.nextCursor,
      type: rawType || null,
      limit,
    };
  });

  route('GET', '/api/v1/rooms/:id/files/stats', ({ req, params }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    return { roomId: room.id, ...roomFilesStats(room, user) };
  });

  // 删一条群文件 = **真删消息**（软删 deletedAt + 广播 deleted），不是只从列表隐藏。
  // 理由见 README「群文件」：聊天记录与文件列表必须是同一份事实，否则会出现
  // 「文件列表里没了、聊天里还在」的历史分叉；附件字节本身不 GC（其它消息可能仍引用）。
  route('DELETE', '/api/v1/rooms/:id/files/:messageId', ({ req, params }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    const ref = requireMessage(params.messageId);
    if (ref.roomId !== room.id) {
      throw new HttpError(404, 'MESSAGE_NOT_FOUND', '消息不存在');
    }
    if (!ref.message.attachmentId) {
      throw new HttpError(400, 'INVALID_PARAMETER', '该消息不是附件消息');
    }
    requirePermission(room, user, 'deleteMessages', '你没有删除他人消息的权限');
    // deleteMessage 内部会校验权限、写 deletedAt、清置顶并广播 deleted —— 这里不重复实现。
    deleteMessage(user, ref.message.id, 'all');
    broadcastRoom(room.id, {
      t: 'file_removed',
      roomId: room.id,
      messageId: ref.message.id,
      attachmentId: ref.message.attachmentId,
      removedBy: user.id,
      removedByName: user.nickname,
    });
    return {
      ok: true,
      roomId: room.id,
      messageId: ref.message.id,
      attachmentId: ref.message.attachmentId,
      removed: true,
      // 语义说明：消息被软删（deletedAt 已写），附件字节仍在 data/uploads/ 不做 GC。
      mode: 'message_soft_deleted',
    };
  });

  // ---- 0.1.10 B) 精华消息（成员可读，creator/admin 增删） ---------------

  route('GET', '/api/v1/rooms/:id/highlights', ({ req, params }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    const items = [...(Array.isArray(room.highlights) ? room.highlights : [])]
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .map((entry) => toPublicHighlight(room, entry));
    return {
      roomId: room.id,
      items,
      count: items.length,
      max: MAX_ROOM_HIGHLIGHTS,
      canManage: isRoomAdmin(room, user),
    };
  });

  route('POST', '/api/v1/rooms/:id/highlights', ({ req, params, body }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    assertNotDmRoom(room, '精华消息');
    requireAnnouncementWritable(room, '精华消息');
    requireRoomAdmin(room, user);
    const rawMessageId = body ? body.messageId ?? body.id : undefined;
    if (typeof rawMessageId !== 'string' || !rawMessageId.trim()) {
      throw new HttpError(400, 'INVALID_PARAMETER', '需要 messageId');
    }
    const ref = requireMessage(rawMessageId.trim());
    if (ref.roomId !== room.id) {
      throw new HttpError(404, 'MESSAGE_NOT_FOUND', '消息不存在');
    }
    if (ref.message.deletedAt) {
      throw new HttpError(400, 'INVALID_PARAMETER', '已删除的消息不能设为精华');
    }
    const result = store.addRoomHighlight(room.id, {
      messageId: ref.message.id,
      byId: user.id,
      byName: user.nickname,
    });
    const highlight = toPublicHighlight(room, result.entry);
    if (result.created) {
      // 0.1.13+：帧里补上摘要/发送者/序列/附件类型 —— 客户端据此零请求插入精华列表
      // （以前帧里只有 messageId，客户端只能标脏后重拉 `/highlights`）。
      const senderCardName = roomCardNameOf(room, ref.message.senderId);
      broadcastRoom(room.id, {
        t: 'highlight_added',
        roomId: room.id,
        messageId: ref.message.id,
        byId: user.id,
        byName: user.nickname,
        createdAt: result.entry.createdAt,
        // 加法字段（老客户端忽略）：精华行的全部展示要素。
        excerpt: highlightExcerpt(room, ref.message),
        senderId: ref.message.senderId,
        senderName: ref.message.senderName,
        senderDisplayName: senderCardName || ref.message.senderName,
        kind: ref.message.kind ?? null,
        seq: ref.message.seq,
      });
    }
    return {
      ok: true,
      // 重复设置幂等：created=false，仍是 200，条目与时间不变。
      created: result.created,
      roomId: room.id,
      messageId: ref.message.id,
      highlight,
      count: Array.isArray(room.highlights) ? room.highlights.length : 0,
      max: MAX_ROOM_HIGHLIGHTS,
    };
  });

  route('DELETE', '/api/v1/rooms/:id/highlights/:messageId', ({ req, params }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    assertNotDmRoom(room, '精华消息');
    requireAnnouncementWritable(room, '精华消息');
    requireRoomAdmin(room, user);
    const result = store.removeRoomHighlight(room.id, String(params.messageId));
    if (result.removed) {
      broadcastRoom(room.id, {
        t: 'highlight_removed',
        roomId: room.id,
        messageId: String(params.messageId),
        byId: user.id,
      });
    }
    return {
      ok: true,
      // 幂等：没设过也是 200，removed=false。
      removed: result.removed,
      roomId: room.id,
      messageId: String(params.messageId),
      count: Array.isArray(room.highlights) ? room.highlights.length : 0,
    };
  });

  // ---- 0.1.10 C) 群名片（我在本群的昵称） -------------------------------

  route('PUT', '/api/v1/rooms/:id/members/me/card', ({ req, params, body }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    assertNotDmRoom(room, '群名片');
    requireAnnouncementWritable(room, '群名片');
    const input = body || {};
    const cardName = normalizeCardNameInput(
      input.cardName !== undefined ? input.cardName : input.name,
    );
    store.setRoomMemberCard(room.id, user.id, cardName);
    const publicCardName = roomCardNameOf(room, user.id);
    broadcastRoom(room.id, {
      t: 'member_card_updated',
      roomId: room.id,
      userId: user.id,
      nickname: user.nickname,
      cardName: publicCardName,
      updatedBy: user.id,
    });
    broadcastMembersSnapshot(room);
    return {
      ok: true,
      roomId: room.id,
      userId: user.id,
      // 空串表示「清除名片」，这里回 null，客户端回落昵称
      cardName: publicCardName,
      nickname: user.nickname,
      member: toPublicRoomMember(room, user),
    };
  });

  // ---- 0.1.10 D) 群投票 ------------------------------------------------

  route('POST', '/api/v1/rooms/:id/polls', ({ req, params, body }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    assertNotDmRoom(room, '群投票');
    requireAnnouncementWritable(room, '群投票');
    const input = normalizePollInput(body);
    const poll = {
      id: newId('poll'),
      roomId: room.id,
      question: input.question,
      options: input.options,
      multiple: input.multiple,
      anonymous: input.anonymous,
      durationHours: input.durationHours,
      createdAt: nowIso(),
      createdById: user.id,
      createdByName: user.nickname,
      closesAt:
        input.durationHours !== null
          ? new Date(Date.now() + input.durationHours * 3600 * 1000).toISOString()
          : null,
      closed: false,
      closedAt: null,
      closedById: null,
      closedReason: null,
      votes: {},
      votedAt: {},
    };
    store.addRoomPoll(room.id, poll);
    const publicPoll = toPublicRoomPoll(room, poll, user);
    // 0.1.13+：按收件人逐个生成帧 —— 每个人拿到的是**自己视角**的 `myVotes` / `canClose`
    // （以前统一按 `viewer=null` 广播，`myVotes` 恒空，跨设备改票要等轮询才更正）。
    broadcastRoomPerViewer(room.id, (viewer) => ({
      t: 'poll_created',
      roomId: room.id,
      pollId: poll.id,
      viewerId: viewer.id,
      poll: toPublicRoomPoll(room, poll, viewer),
    }));
    return publicPoll;
  });

  route('GET', '/api/v1/rooms/:id/polls', ({ req, url, params }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    const rawStatus = String(url.searchParams.get('status') || 'all').trim().toLowerCase();
    if (!['all', 'open', 'closed'].includes(rawStatus)) {
      throw new HttpError(400, 'INVALID_PARAMETER', 'status 必须是 all / open / closed');
    }
    // 到期即结束：读时判定并落盘（幂等，没有变化不写）。
    reconcileRoomPolls(room);
    const rawLimit = url.searchParams.get('limit');
    let limit = DEFAULT_POLL_PAGE;
    if (rawLimit !== null && rawLimit !== '') {
      const value = Number(rawLimit);
      if (!Number.isInteger(value)) {
        throw new HttpError(400, 'INVALID_PARAMETER', 'limit 必须是整数');
      }
      limit = Math.min(MAX_ROOM_POLLS, Math.max(1, value));
    }
    const all = Array.isArray(room.polls) ? room.polls : [];
    const filtered = all
      .filter((poll) => {
        if (rawStatus === 'all') return true;
        return rawStatus === 'closed' ? pollIsClosed(poll) : !pollIsClosed(poll);
      })
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    const items = filtered.slice(0, limit).map((poll) => toPublicRoomPoll(room, poll, user));
    return {
      roomId: room.id,
      items,
      count: items.length,
      total: all.length,
      openCount: all.filter((poll) => !pollIsClosed(poll)).length,
      closedCount: all.filter((poll) => pollIsClosed(poll)).length,
      max: MAX_ROOM_POLLS,
      canCreate: true,
      canManage: isRoomAdmin(room, user),
    };
  });

  route('POST', '/api/v1/rooms/:id/polls/:pollId/vote', ({ req, params, body }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    assertNotDmRoom(room, '群投票');
    requireAnnouncementWritable(room, '群投票');
    reconcileRoomPolls(room);
    const poll = store.getRoomPoll(room.id, params.pollId);
    if (!poll) throw new HttpError(404, 'POLL_NOT_FOUND', '投票不存在');
    if (!Array.isArray(poll.options) || poll.options.length === 0) {
      throw new HttpError(409, 'POLL_CLOSED', '投票已结束');
    }
    if (pollIsClosed(poll)) {
      throw new HttpError(409, 'POLL_CLOSED', '投票已结束，不能再投');
    }
    const optionIds = normalizePollVoteInput(poll, body);
    if (!isPlainObject(poll.votes)) poll.votes = {};
    if (!isPlainObject(poll.votedAt)) poll.votedAt = {};
    const previous = Array.isArray(poll.votes[user.id]) ? [...poll.votes[user.id]] : null;
    // 重复投票 = 改票（整份替换，不是累加）。
    poll.votes[user.id] = optionIds;
    poll.votedAt[user.id] = nowIso();
    store.saveRooms();
    const changed =
      previous === null ||
      previous.length !== optionIds.length ||
      previous.some((id, index) => id !== optionIds[index]);
    broadcastRoomPerViewer(room.id, (viewer) => ({
      t: 'poll_updated',
      roomId: room.id,
      pollId: poll.id,
      voterCount: Object.keys(poll.votes).length,
      viewerId: viewer.id,
      poll: toPublicRoomPoll(room, poll, viewer),
    }));
    return {
      ok: true,
      changed,
      roomId: room.id,
      pollId: poll.id,
      optionIds,
      previousOptionIds: previous,
      poll: toPublicRoomPoll(room, poll, user),
    };
  });

  route('POST', '/api/v1/rooms/:id/polls/:pollId/close', ({ req, params }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    assertNotDmRoom(room, '群投票');
    requireAnnouncementWritable(room, '群投票');
    requireRoomAdmin(room, user);
    reconcileRoomPolls(room);
    const poll = store.getRoomPoll(room.id, params.pollId);
    if (!poll) throw new HttpError(404, 'POLL_NOT_FOUND', '投票不存在');
    if (pollIsClosed(poll)) {
      // 已结束（手动关过 / 已到期）：幂等 200，不再改时间与关闭人。
      return {
        ok: true,
        alreadyClosed: true,
        roomId: room.id,
        pollId: poll.id,
        poll: toPublicRoomPoll(room, poll, user),
      };
    }
    poll.closed = true;
    poll.closedAt = nowIso();
    poll.closedById = user.id;
    poll.closedReason = 'manual';
    store.saveRooms();
    broadcastRoomPerViewer(room.id, (viewer) => ({
      t: 'poll_closed',
      roomId: room.id,
      pollId: poll.id,
      closedById: user.id,
      closedAt: poll.closedAt,
      viewerId: viewer.id,
      poll: toPublicRoomPoll(room, poll, viewer),
    }));
    return {
      ok: true,
      alreadyClosed: false,
      roomId: room.id,
      pollId: poll.id,
      poll: toPublicRoomPoll(room, poll, user),
    };
  });

  // ---- 群公告板（房间级，区别于全服公告频道） ----------------------------

  route('GET', '/api/v1/rooms/:id/notice', ({ req, params }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    assertNotDmRoom(room, '群公告');
    return publicNotice(room);
  });

  route('PUT', '/api/v1/rooms/:id/notice', ({ req, params, body }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    assertNotDmRoom(room, '群公告');
    requireRoomAdmin(room, user);
    const text = normalizeNoticeText(body ? body.text : undefined);
    store.setRoomNotice(room.id, { text, updatedBy: user.id });
    const notice = publicNotice(room);
    broadcastRoom(room.id, { t: 'notice_updated', roomId: room.id, notice });
    return notice;
  });

  route('POST', '/api/v1/rooms/:id/notice/read', ({ req, params }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    assertNotDmRoom(room, '群公告');
    const readAt = store.markNoticeRead(room.id, user.id);
    const notice = publicNotice(room);
    broadcastRoom(room.id, {
      t: 'notice_read',
      roomId: room.id,
      userId: user.id,
      readByCount: notice.readByCount,
      memberCount: notice.memberCount,
    });
    return {
      ok: true,
      roomId: room.id,
      userId: user.id,
      readAt,
      readByCount: notice.readByCount,
      memberCount: notice.memberCount,
    };
  });

  // ---- 已读回执（0.1.5 多设备：按设备上报，服务端折叠成用户级） -----------

  route('POST', '/api/v1/rooms/:id/read', ({ req, params, body }) => {
    const { user, session } = requireAuthContext(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    // 设备归属校验：不带就用当前会话的设备；带了必须是本账号仍在用的设备（防冒用别人的 deviceId）。
    const requested = normalizeDeviceId(body.deviceId);
    const deviceId = requested || session.deviceId || null;
    if (requested && requested !== session.deviceId && !isUserDevice(user.id, requested)) {
      throw new HttpError(400, 'INVALID_DEVICE', 'deviceId 不属于当前账号');
    }
    const read = recordRoomRead(room, user, body.lastSeq, deviceId);
    return {
      ok: true,
      roomId: room.id,
      userId: user.id,
      deviceId: read.deviceId,
      // lastSeq = 用户级折叠值（对端 readBy 用）；deviceLastSeq = 本设备自己的位置。
      lastSeq: read.lastSeq,
      deviceLastSeq: read.deviceLastSeq,
      updatedAt: read.updatedAt,
    };
  });

  route('GET', '/api/v1/rooms/:id/reads', ({ req, params }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    const reads = store.getRoomReads(room.id) || {};
    // 用户级 lastSeq 仍是折叠后的最大值；devices 明细供客户端/调试看折叠过程（只增字段）。
    return room.members.map((memberId) => ({
      userId: memberId,
      lastSeq: Number.isInteger(reads[memberId]) ? reads[memberId] : 0,
      devices: store.roomReadDevices(room.id, memberId),
    }));
  });

  // ---- 草稿（0.1.5 多设备同步） -----------------------------------------

  route('PUT', '/api/v1/rooms/:id/draft', ({ req, params, body }) => {
    const { user, session } = requireAuthContext(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    const text = normalizeDraftText(body.text);
    const draft = store.setRoomDraft(room.id, user.id, text);
    // 同账号其它设备同步（本机已知道自己的输入，跳过当前会话）。
    sendToOtherDevices(user.id, session.tokenHash, {
      t: 'draft',
      roomId: room.id,
      userId: user.id,
      draft,
    });
    return { ok: true, roomId: room.id, userId: user.id, draft };
  });

  route('GET', '/api/v1/rooms/:id/draft', ({ req, params }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    return { roomId: room.id, userId: user.id, draft: store.getRoomDraft(room.id, user.id) };
  });

  route('DELETE', '/api/v1/rooms/:id/draft', ({ req, params }) => {
    const { user, session } = requireAuthContext(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    store.setRoomDraft(room.id, user.id, '');
    sendToOtherDevices(user.id, session.tokenHash, {
      t: 'draft',
      roomId: room.id,
      userId: user.id,
      draft: null,
    });
    return { ok: true, roomId: room.id, userId: user.id, draft: null };
  });

  // ---- 在线状态 ----------------------------------------------------------

  route('GET', '/api/v1/presence', ({ req, url }) => {
    requireAuthContext(req);
    const ids = parsePresenceIds(url.searchParams.get('ids'));
    if (ids === null) {
      // 没带 ids 时返回当前所有在线用户（admin/通讯录场景）。
      return onlineUserIds().map((id) => ({ userId: id, online: true }));
    }
    return ids.map((id) => ({ userId: id, online: isUserOnline(id) }));
  });

  route('GET', '/api/v1/rooms/:id/presence', ({ req, params }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    return room.members.map((memberId) => ({
      userId: memberId,
      online: isUserOnline(memberId),
    }));
  });

  // ---- 房间成员 / 角色管理（channel / group；DM 不可拉人） ----------------

  route('GET', '/api/v1/rooms/:id/members', ({ req, params }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    return room.members
      .map((memberId) => store.getUser(memberId))
      .filter(Boolean)
      .map((member) => toPublicRoomMember(room, member));
  });

  /**
   * 拉人进群（0.1.14 起改为**审核制**；邀请入口只在群里，处理入口在通讯录「群审核」）。
   *
   * - 默认 `{nickname}`：只创建一条 `pending` 邀请，**对方还不是成员**，推 WS
   *   `room_invite`（帧名沿用旧版，帧里 `status:'pending'` + `invite`）。被邀请人在
   *   通讯录「群审核 → 收到的邀请」里点同意后才真正写进 `room.members`
   *   （`POST /rooms/invites/:inviteId/accept`），拒绝就作废（`/reject`）。
   * - 群主 / 管理员可带 `{force:true}` 直接拉入：成员当场生效 + 广播
   *   `member_joined`，同时仍留一条回执（对方可以在「群审核」里拒绝 = 退出该群）。
   *   普通成员带 force → 403 `FORBIDDEN`。
   */
  route('POST', '/api/v1/rooms/:id/members', ({ req, params, body }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    requireAnnouncementWritable(room, '添加成员');
    assertNotDmRoom(room, '添加成员');
    requirePermission(room, user, 'inviteUsers', '你没有邀请成员的权限');
    // 强制拉入只给群主/管理员：先判权限，普通成员带 force 直接 403（早于昵称等校验）。
    const force = body.force === true || body.force === 'true' || body.force === 1 || body.force === '1';
    if (force) {
      const role = roomRoleOf(room, user.id);
      if (role !== 'creator' && role !== 'admin') {
        throw new HttpError(403, 'FORBIDDEN', '只有群主或管理员可以直接把人拉进群');
      }
    }
    if (typeof body.nickname !== 'string' || !body.nickname.trim()) {
      throw new HttpError(400, 'INVALID_PARAMETER', '需要 nickname');
    }
    const target = findActiveUserByNickname(body.nickname.trim());
    if (!target) throw new HttpError(404, 'USER_NOT_FOUND', '用户不存在');
    if (target.id === user.id) {
      throw new HttpError(400, 'INVALID_PARAMETER', '不能重复添加自己');
    }
    if (room.members.includes(target.id)) {
      throw new HttpError(409, 'ALREADY_MEMBER', '该用户已在房间中');
    }
    if (store.isBlockedEither(user.id, target.id)) {
      throw new HttpError(400, 'BLOCKED', '存在拉黑关系，无法邀请该用户');
    }
    if (config.memberCap > 0 && room.members.length >= config.memberCap) {
      throw new HttpError(403, 'ROOM_FULL', `房间成员已达上限（${config.memberCap} 人）`);
    }
    if (!store.areFriends(user.id, target.id)) {
      throw new HttpError(400, 'NOT_FRIENDS', '只能邀请自己的好友加入房间');
    }

    // ---- 强制拉入（群主 / 管理员）：成员当场生效，跟旧版一致 --------------
    if (force) {
      store.addRoomMember(room.id, target.id, 'member');
      const forcedInvite = store.createRoomInvite({
        roomId: room.id,
        inviterId: user.id,
        inviteeId: target.id,
      });
      broadcastMemberChange(room, { t: 'member_joined', roomId: room.id, userId: target.id });
      sendToUser(target.id, {
        t: 'room_invite',
        status: 'added',
        forced: true,
        roomId: room.id,
        roomName: room.name,
        inviterId: user.id,
        inviterName: displayNickname(user),
        invite: toPublicRoomInvite(forcedInvite),
      });
      return { ...toPublicRoom(room, user), status: 'added', forced: true };
    }

    // ---- 默认：审核制 → 只落一条 pending 邀请，**不写 room.members** -------
    const roomInvite = store.createRoomInvite({
      roomId: room.id,
      inviterId: user.id,
      inviteeId: target.id,
    });
    const publicInvite = toPublicRoomInvite(roomInvite);
    sendToUser(target.id, {
      t: 'room_invite',
      status: 'pending',
      roomId: room.id,
      roomName: room.name,
      inviterId: user.id,
      inviterName: displayNickname(user),
      targetId: target.id,
      targetName: displayNickname(target),
      invite: publicInvite,
    });
    return {
      status: 'pending',
      inviteId: roomInvite.id,
      roomId: room.id,
      roomName: room.name,
      inviterId: user.id,
      inviterName: displayNickname(user),
      targetId: target.id,
      targetName: displayNickname(target),
      invite: publicInvite,
    };
  });

  // 注意：/members/me 必须注册在 /members/:nickname 之前，否则 me 会被当成昵称。
  route('DELETE', '/api/v1/rooms/:id/members/me', ({ req, params }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    requireAnnouncementWritable(room, '退出频道');
    assertNotE2eeRoom(room, '退出');
    store.removeRoomMember(room.id, user.id);
    broadcastMemberChange(room, { t: 'member_left', roomId: room.id, userId: user.id });
    return { ok: true, roomId: room.id };
  });

  // 新客户端使用的显式“退出房间”接口（与 DELETE /members/me 等价）。
  route('POST', '/api/v1/rooms/:id/leave', ({ req, params }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    requireAnnouncementWritable(room, '退出频道');
    assertNotE2eeRoom(room, '退出');
    const role = roomRoleOf(room, user.id);
    store.removeRoomMember(room.id, user.id);
    broadcastMemberChange(room, { t: 'member_left', roomId: room.id, userId: user.id });
    return { ok: true, roomId: room.id, role };
  });

  route('DELETE', '/api/v1/rooms/:id/members/:nickname', ({ req, params }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    requireAnnouncementWritable(room, '移除成员');
    assertNotDmRoom(room, '移除成员');
    requirePermission(room, user, 'kickUsers', '你没有移除成员的权限');
    const target = findActiveUserByNickname(params.nickname);
    if (!target) throw new HttpError(404, 'USER_NOT_FOUND', '用户不存在');
    if (target.id === user.id) {
      throw new HttpError(400, 'INVALID_PARAMETER', '不能移除自己，请使用退出房间');
    }
    if (target.id === room.creatorId) {
      throw new HttpError(403, 'FORBIDDEN', '不能移除房主');
    }
    if (!room.members.includes(target.id)) {
      throw new HttpError(404, 'MEMBER_NOT_FOUND', '该用户不是房间成员');
    }
    if (roomRoleOf(room, target.id) === 'admin' && room.creatorId !== user.id) {
      throw new HttpError(403, 'FORBIDDEN', '只有房主可以移除管理员');
    }
    store.removeRoomMember(room.id, target.id);
    broadcastMemberChange(room, { t: 'member_left', roomId: room.id, userId: target.id });
    return { ok: true, roomId: room.id, userId: target.id };
  });

  route('POST', '/api/v1/rooms/:id/members/:nickname/promote', ({ req, params }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    requireAnnouncementWritable(room, '设置管理员');
    assertNotDmRoom(room, '设置管理员');
    requireCreator(room, user);
    const target = findActiveUserByNickname(params.nickname);
    if (!target) throw new HttpError(404, 'USER_NOT_FOUND', '用户不存在');
    if (!room.members.includes(target.id)) {
      throw new HttpError(404, 'MEMBER_NOT_FOUND', '该用户不是房间成员');
    }
    if (target.id === room.creatorId) {
      throw new HttpError(400, 'INVALID_PARAMETER', '房主不需要提升为管理员');
    }
    if (roomRoleOf(room, target.id) === 'admin') {
      throw new HttpError(409, 'ALREADY_ADMIN', '该用户已经是管理员');
    }
    store.setRoomRole(room.id, target.id, 'admin');
    broadcastRoleChange(room, target.id, 'admin');
    return toPublicRoom(room, user);
  });

  route('POST', '/api/v1/rooms/:id/members/:nickname/demote', ({ req, params }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    requireAnnouncementWritable(room, '取消管理员');
    assertNotDmRoom(room, '取消管理员');
    requireCreator(room, user);
    const target = findActiveUserByNickname(params.nickname);
    if (!target) throw new HttpError(404, 'USER_NOT_FOUND', '用户不存在');
    if (!room.members.includes(target.id)) {
      throw new HttpError(404, 'MEMBER_NOT_FOUND', '该用户不是房间成员');
    }
    if (roomRoleOf(room, target.id) !== 'admin') {
      throw new HttpError(409, 'NOT_ADMIN', '该用户不是管理员');
    }
    store.setRoomRole(room.id, target.id, 'member');
    broadcastRoleChange(room, target.id, 'member');
    return toPublicRoom(room, user);
  });

  // ---- 禁言（全员在 PATCH /rooms/:id；这里是单人禁言） -------------------

  route('POST', '/api/v1/rooms/:id/members/:userId/mute', ({ req, params, body }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    requireAnnouncementWritable(room, '禁言成员');
    assertNotDmRoom(room, '禁言成员');
    // 需要 kickUsers 权限（creator/admin 恒有）。
    requirePermission(room, user, 'kickUsers', '你没有禁言成员的权限');
    const target = resolveRoomMemberTarget(params.userId);
    if (!target) throw new HttpError(404, 'USER_NOT_FOUND', '用户不存在');
    if (target.deletedAt) throw new HttpError(404, 'USER_DELETED', '该用户已注销');
    if (!room.members.includes(target.id)) {
      throw new HttpError(404, 'MEMBER_NOT_FOUND', '该用户不是房间成员');
    }
    if (target.id === room.creatorId) {
      throw new HttpError(403, 'FORBIDDEN', '不能禁言房主');
    }
    if (target.id === user.id) {
      throw new HttpError(400, 'INVALID_PARAMETER', '不能禁言自己');
    }
    if (roomRoleOf(room, target.id) === 'admin' && room.creatorId !== user.id) {
      throw new HttpError(403, 'FORBIDDEN', '只有房主可以禁言管理员');
    }
    const durationMinutes = normalizeMuteDurationMinutes(body ? body.durationMinutes : undefined);
    const muteUntil =
      durationMinutes > 0 ? new Date(Date.now() + durationMinutes * 60 * 1000).toISOString() : null;
    store.setRoomMemberMute(room.id, target.id, { until: muteUntil, by: user.id });
    broadcastRoom(room.id, {
      t: 'member_muted',
      roomId: room.id,
      userId: target.id,
      muteUntil,
      byUserId: user.id,
    });
    // 禁言实时同步：`member_muted` 只带一个人，客户端还需要「我现在到底能不能发言」
    // 的完整快照（全员禁言 + 所有单人禁言）。解除禁言（durationMinutes = 0）同样走
    // 这一帧，`mutedUserIds` 里就没有这个人了。
    broadcastRoomMuteUpdated(room, {
      byUserId: user.id,
      userId: target.id,
      action: 'member_mute',
    });
    return {
      ok: true,
      roomId: room.id,
      userId: target.id,
      nickname: target.nickname,
      muted: Boolean(muteUntil),
      muteUntil,
    };
  });

  // ---- 群主转让（房间级；服务器 owner 转让见 /admin/transfer-owner） ------

  route('POST', '/api/v1/rooms/:id/transfer-owner', ({ req, params, body }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    requireAnnouncementWritable(room, '转让群主');
    assertNotDmRoom(room, '转让群主');
    requireCreator(room, user);
    const rawTarget = body ? (body.userId ?? body.nickname) : undefined;
    if (typeof rawTarget !== 'string' || !rawTarget.trim()) {
      throw new HttpError(400, 'INVALID_PARAMETER', '需要 userId');
    }
    const target = resolveRoomMemberTarget(rawTarget);
    if (!target) throw new HttpError(404, 'USER_NOT_FOUND', '用户不存在');
    if (target.deletedAt) throw new HttpError(404, 'USER_DELETED', '该用户已注销');
    if (target.id === room.creatorId) {
      throw new HttpError(400, 'INVALID_PARAMETER', '该用户已经是房主');
    }
    if (!room.members.includes(target.id)) {
      throw new HttpError(404, 'MEMBER_NOT_FOUND', '该用户不是房间成员');
    }
    store.setRoomCreator(room.id, target.id);
    broadcastRoom(room.id, {
      t: 'room_owner_changed',
      roomId: room.id,
      creatorId: target.id,
      creatorName: target.nickname,
      previousOwnerId: user.id,
    });
    broadcastRoomUpdated(room);
    return {
      ok: true,
      roomId: room.id,
      creatorId: target.id,
      creatorName: target.nickname,
      previousOwnerId: user.id,
      room: toPublicRoom(room, user),
    };
  });

  // ---- 邀请链接 / 加入房间 / 加入审批 -------------------------------------

  route('POST', '/api/v1/rooms/:id/invite-link', ({ req, params, body }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    requireAnnouncementWritable(room, '生成邀请链接');
    assertNotDmRoom(room, '生成邀请链接');
    requirePermission(room, user, 'inviteUsers', '你没有生成邀请链接的权限');
    const reset = Boolean(body && body.reset === true);
    if (!room.inviteCode || reset) {
      room.inviteCode = crypto.randomBytes(12).toString('base64url');
      store.saveRooms();
    }
    return {
      roomId: room.id,
      code: room.inviteCode,
      url: `/api/v1/join/${room.inviteCode}`,
      joinApproval: Boolean(room.joinApproval),
    };
  });

  route('GET', '/api/v1/join/:code', ({ req, params }) => {
    const user = requireAuth(req);
    const room = store.findRoomByInviteCode(params.code);
    if (!room) throw new HttpError(404, 'INVITE_LINK_INVALID', '邀请链接无效或已重置');
    return toInvitePreview(room, user);
  });

  route('POST', '/api/v1/rooms/join', ({ req, body }) => {
    const user = requireAuth(req);
    const room = resolveJoinTargetRoom(body);
    requireAnnouncementWritable(room, '加入');
    assertNotDmRoom(room, '加入房间');
    assertRoomJoinable(room, user);
    if (room.joinApproval) {
      const request = createRoomJoinRequest(room, user, null);
      return {
        status: 'pending',
        roomId: room.id,
        request: toPublicJoinRequest(request),
        room: toInvitePreview(room, user),
      };
    }
    joinRoomDirectly(room, user);
    return { status: 'joined', room: toPublicRoom(room, user) };
  });

  // 按 roomId 加入/申请（搜索“加入群聊/频道”场景；不需要邀请码）。
  route('POST', '/api/v1/rooms/:id/join', ({ req, params, body }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireAnnouncementWritable(room, '加入');
    assertNotDmRoom(room, '加入房间');
    assertRoomJoinable(room, user);
    if (room.joinApproval) {
      const message = normalizeJoinMessage(body ? body.message : null);
      const request = createRoomJoinRequest(room, user, message);
      return {
        status: 'pending',
        roomId: room.id,
        request: toPublicJoinRequest(request),
        room: toInvitePreview(room, user),
      };
    }
    joinRoomDirectly(room, user);
    return { status: 'joined', room: toPublicRoom(room, user) };
  });

  route('POST', '/api/v1/rooms/join-request', ({ req, body }) => {
    const user = requireAuth(req);
    const room = resolveJoinTargetRoom(body);
    requireAnnouncementWritable(room, '申请加入');
    assertNotDmRoom(room, '加入申请');
    if (room.members.includes(user.id)) {
      throw new HttpError(409, 'ALREADY_MEMBER', '你已经是该房间成员');
    }
    if (config.memberCap > 0 && room.members.length >= config.memberCap) {
      throw new HttpError(403, 'ROOM_FULL', `房间成员已达上限（${config.memberCap} 人）`);
    }
    const message = normalizeJoinMessage(body.message);
    const request = createRoomJoinRequest(room, user, message);
    return { status: 'pending', roomId: room.id, request: toPublicJoinRequest(request) };
  });

  route('GET', '/api/v1/rooms/:id/join-requests', ({ req, url, params }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    assertNotDmRoom(room, '加入审批');
    requireRoomAdmin(room, user);
    const statusFilter = url.searchParams.get('status');
    if (statusFilter !== null && statusFilter !== 'pending' && statusFilter !== 'approved' && statusFilter !== 'rejected') {
      throw new HttpError(400, 'INVALID_PARAMETER', 'status 必须是 pending | approved | rejected');
    }
    return store
      .listJoinRequests(room.id)
      .filter((request) => (statusFilter ? request.status === statusFilter : true))
      .map(toPublicJoinRequest);
  });

  route('POST', '/api/v1/rooms/:id/join-requests/:requestId/approve', ({ req, params }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    assertNotDmRoom(room, '加入审批');
    requireRoomAdmin(room, user);
    const request = requireJoinRequest(params.requestId, room.id);
    if (request.status !== 'pending') {
      throw new HttpError(409, 'REQUEST_NOT_PENDING', '该申请已处理');
    }
    if (!room.members.includes(request.userId)) {
      if (config.memberCap > 0 && room.members.length >= config.memberCap) {
        throw new HttpError(403, 'ROOM_FULL', `房间成员已达上限（${config.memberCap} 人）`);
      }
      store.addRoomMember(room.id, request.userId, 'member');
      store.updateJoinRequest(request, 'approved');
      broadcastMemberChange(room, { t: 'member_joined', roomId: room.id, userId: request.userId });
    } else {
      store.updateJoinRequest(request, 'approved');
    }
    return { ok: true, request: toPublicJoinRequest(request) };
  });

  route('POST', '/api/v1/rooms/:id/join-requests/:requestId/reject', ({ req, params }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    assertNotDmRoom(room, '加入审批');
    requireRoomAdmin(room, user);
    const request = requireJoinRequest(params.requestId, room.id);
    if (request.status !== 'pending') {
      throw new HttpError(409, 'REQUEST_NOT_PENDING', '该申请已处理');
    }
    store.updateJoinRequest(request, 'rejected');
    return { ok: true, request: toPublicJoinRequest(request) };
  });

  // ---- 通讯录「群审核」（别人邀请我进群 + 别人申请进我的群） ----------------

  /**
   * `GET /rooms/invites` —— 群邀请回执 + 待我审批的入群申请（两类，`type` 区分）。
   *
   * - `invite`：别人邀请我进群（审核制下我还没进群，等我在「群审核」里同意；
   *   `force` 直接拉入的那种，我已在群里，这条就是回执，拒绝 = 退出该群）；
   * - `join_request`：别人申请加入我有权限管理的群，等我审批。
   *
   * 只有「群已经不存在」才按过期处理并从列表里去掉；**没进群的 pending 邀请照常返回**
   * （审核制的正常状态），已在群里的回执也返回（拒绝 = 退群）。
   */
  route('GET', '/api/v1/rooms/invites', ({ req }) => {
    const user = requireAuth(req);
    const items = [];
    for (const invite of store.listRoomInvitesFor(user.id)) {
      const targetRoom = store.getRoom(invite.roomId);
      if (!targetRoom) {
        store.updateRoomInvite(invite, 'stale');
        continue;
      }
      items.push(toPublicRoomInvite(invite));
    }
    for (const room of store.listRoomsForUser(user.id)) {
      const role = roomRoleOf(room, user.id);
      if (role !== 'creator' && role !== 'admin') continue;
      for (const request of store.listJoinRequests(room.id)) {
        if (request.status !== 'pending') continue;
        items.push(toPublicJoinRequestInvite(request));
      }
    }
    items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return { items, count: items.length };
  });

  /**
   * 接受群邀请：**审核制下这一步才真的进群**（pending → 写 `room.members`）。
   *
   * `force` 直接拉入的那种我本来就是成员，这里只把回执标 accepted。重复处理 409。
   */
  route('POST', '/api/v1/rooms/invites/:inviteId/accept', ({ req, params }) => {
    const user = requireAuth(req);
    const invite = requireRoomInviteForMe(params.inviteId, user);
    const room = store.getRoom(invite.roomId);
    if (!room) {
      store.updateRoomInvite(invite, 'stale');
      throw new HttpError(404, 'ROOM_NOT_FOUND', '房间已不存在');
    }
    if (!room.members.includes(user.id)) {
      // 被拒绝过又反悔 / 中途被踢：重新加回成员，仍然受人数上限约束。
      if (config.memberCap > 0 && room.members.length >= config.memberCap) {
        throw new HttpError(403, 'ROOM_FULL', `房间成员已达上限（${config.memberCap} 人）`);
      }
      store.addRoomMember(room.id, user.id, 'member');
      broadcastMemberChange(room, { t: 'member_joined', roomId: room.id, userId: user.id });
    }
    store.updateRoomInvite(invite, 'accepted');
    return { ok: true, invite: toPublicRoomInvite(invite), room: toPublicRoom(room, user) };
  });

  /**
   * 拒绝群邀请：pending 邀请直接作废（我本来就没进群）；
   * `force` 那种我已在群里，拒绝等于退出该群。
   */
  route('POST', '/api/v1/rooms/invites/:inviteId/reject', ({ req, params }) => {
    const user = requireAuth(req);
    const invite = requireRoomInviteForMe(params.inviteId, user);
    const room = store.getRoom(invite.roomId);
    if (room && room.members.includes(user.id)) {
      store.removeRoomMember(room.id, user.id);
      broadcastMemberChange(room, { t: 'member_left', roomId: room.id, userId: user.id });
    }
    store.updateRoomInvite(invite, 'rejected');
    return { ok: true, invite: toPublicRoomInvite(invite) };
  });

  // ---- 好友验证（微信式：申请 -> 接受/拒绝 -> 好友） ----------------------

  /** 好友申请公共流程（按昵称 / 按 uid 两个入口共用，行为完全一致）。 */
  function submitFriendRequest(user, target, rawMessage) {
    if (target.id === user.id) {
      throw new HttpError(400, 'INVALID_PARAMETER', '不能添加自己为好友');
    }
    const message = normalizeFriendMessage(rawMessage);
    if (store.areFriends(user.id, target.id)) {
      throw new HttpError(400, 'ALREADY_FRIENDS', '你们已经是好友');
    }
    if (store.isBlockedEither(user.id, target.id)) {
      throw new HttpError(400, 'BLOCKED', '存在拉黑关系，无法发送好友申请');
    }
    if (store.findPendingFriendRequests(user.id, target.id).length > 0) {
      throw new HttpError(400, 'REQUEST_PENDING', '已有待处理的好友申请');
    }
    const request = store.createFriendRequest({ fromId: user.id, toId: target.id, message });
    const payload = toPublicFriendRequest(request);
    // 实时推送给在线的被申请者（离线则等他下次 GET /friend-requests 拉取）。
    sendToUser(target.id, { t: 'friend_request', request: payload });
    return payload;
  }

  // 0.1.4：body 里带 uid 时按数字 ID 找人（优先于 nickname），旧客户端只传 nickname 照旧。
  route('POST', '/api/v1/friend-requests', ({ req, body }) => {
    const { user } = requireAuthContext(req);
    const hasUid = body.uid !== undefined && body.uid !== null && body.uid !== '';
    const hasNickname = typeof body.nickname === 'string' && body.nickname.trim().length > 0;
    if (!hasUid && !hasNickname) {
      throw new HttpError(400, 'INVALID_PARAMETER', '需要 nickname 或 uid');
    }
    const target = hasUid
      ? findActiveUserByUid(body.uid)
      : findActiveUserByNickname(body.nickname.trim());
    return submitFriendRequest(user, target, body.message);
  });

  // 0.1.4：按数字 ID 加好友（“按 ID 找人”的申请入口）；旧路径 /friend-requests 保持可用。
  route('POST', '/api/v1/friend-requests/by-uid/:uid', ({ req, params, body }) => {
    const { user } = requireAuthContext(req);
    const target = findActiveUserByUid(params.uid);
    return submitFriendRequest(user, target, body.message);
  });

  route('GET', '/api/v1/friend-requests', ({ req, url }) => {
    const { user } = requireAuthContext(req);
    const direction = url.searchParams.get('direction') || 'in';
    if (direction !== 'in' && direction !== 'out') {
      throw new HttpError(400, 'INVALID_PARAMETER', 'direction 必须是 in 或 out');
    }
    return store.listFriendRequests(user.id, direction).map(toPublicFriendRequest);
  });

  route('POST', '/api/v1/friend-requests/:id/accept', ({ req, params }) => {
    const { user } = requireAuthContext(req);
    const request = requireFriendRequest(params.id);
    assertRequestRecipient(request, user);
    if (request.status !== 'pending') {
      throw new HttpError(409, 'REQUEST_NOT_PENDING', '好友申请已处理');
    }
    store.updateFriendRequest(request, 'accepted');
    store.addFriendship(request.fromId, request.toId);
    const payload = toPublicFriendRequest(request);
    // 接受后双方都收到 friend_update（在线才推送，离线可拉列表/好友列表）。
    sendToUser(request.fromId, { t: 'friend_update', request: payload });
    sendToUser(request.toId, { t: 'friend_update', request: payload });
    return payload;
  });

  route('POST', '/api/v1/friend-requests/:id/reject', ({ req, params }) => {
    const { user } = requireAuthContext(req);
    const request = requireFriendRequest(params.id);
    assertRequestRecipient(request, user);
    if (request.status !== 'pending') {
      throw new HttpError(409, 'REQUEST_NOT_PENDING', '好友申请已处理');
    }
    store.updateFriendRequest(request, 'rejected');
    const payload = toPublicFriendRequest(request);
    sendToUser(request.fromId, { t: 'friend_update', request: payload });
    sendToUser(request.toId, { t: 'friend_update', request: payload });
    return payload;
  });

  route('GET', '/api/v1/friends', ({ req }) => {
    const { user } = requireAuthContext(req);
    // 好友项在 remark/createdAt 之外也带资料字段，资料页无需再逐个拉 /users/:nickname。
    return store.listFriends(user.id).map((item) => {
      const friend = store.getUser(item.id);
      return friend ? { ...item, ...profileFieldsOf(friend) } : item;
    });
  });

  route('PATCH', '/api/v1/friends/:nickname', ({ req, params, body }) => {
    const { user } = requireAuthContext(req);
    const target = findActiveUserByNickname(params.nickname);
    if (!target) throw new HttpError(404, 'USER_NOT_FOUND', '用户不存在');
    if (!store.areFriends(user.id, target.id)) {
      throw new HttpError(403, 'NOT_FRIENDS', '只有好友才能设置备注');
    }
    if (body.remark === undefined) {
      throw new HttpError(400, 'INVALID_PARAMETER', '需要 remark（空字符串表示清除备注）');
    }
    const remark = normalizeFriendRemark(body.remark);
    const friendship = store.setFriendRemark(user.id, target.id, remark);
    // 0.1.12：备注改了立刻推 `friend_updated` 给双方（备注是按人存的，每侧只看到自己那份）。
    broadcastFriendRemark(user, target);
    return toPublicFriend(target, friendship, user.id);
  });

  route('DELETE', '/api/v1/friends/:nickname', ({ req, params }) => {
    const { user } = requireAuthContext(req);
    const target = findActiveUserByNickname(params.nickname);
    if (!target) throw new HttpError(404, 'USER_NOT_FOUND', '用户不存在');
    if (!store.removeFriendship(user.id, target.id)) {
      throw new HttpError(404, 'FRIEND_NOT_FOUND', '你们不是好友');
    }
    // 0.1.12：删好友要通知双方（以前只改库、不发声，被删的一方好友列表永远留着对方）。
    broadcastFriendRemoved(user, target);
    return { ok: true };
  });

  // ---- 拉黑 --------------------------------------------------------------

  route('POST', '/api/v1/blocks', ({ req, body }) => {
    const { user } = requireAuthContext(req);
    if (typeof body.nickname !== 'string' || !body.nickname.trim()) {
      throw new HttpError(400, 'INVALID_PARAMETER', '需要 nickname');
    }
    const target = findActiveUserByNickname(body.nickname.trim());
    if (!target) throw new HttpError(404, 'USER_NOT_FOUND', '用户不存在');
    if (target.id === user.id) {
      throw new HttpError(400, 'INVALID_PARAMETER', '不能拉黑自己');
    }
    if (!store.blockUser(user.id, target.id)) {
      throw new HttpError(409, 'ALREADY_BLOCKED', '已经拉黑该用户');
    }
    // 0.1.12：拉黑要通知双方（被拉黑的一方要立刻知道「消息发不出去了」，不是等 403）。
    broadcastBlockUpdated(user, target, true);
    return { ok: true, user: toPublicBlockedUser(target) };
  });

  route('GET', '/api/v1/blocks', ({ req }) => {
    const { user } = requireAuthContext(req);
    return store.listBlockedUsers(user.id).map(toPublicBlockedUser);
  });

  route('DELETE', '/api/v1/blocks/:nickname', ({ req, params }) => {
    const { user } = requireAuthContext(req);
    const target = findActiveUserByNickname(params.nickname);
    if (!target) throw new HttpError(404, 'USER_NOT_FOUND', '用户不存在');
    if (!store.unblockUser(user.id, target.id)) {
      throw new HttpError(404, 'NOT_BLOCKED', '没有拉黑该用户');
    }
    // 0.1.12：解除拉黑同样广播（`blocked:false`），双方界面同时恢复。
    broadcastBlockUpdated(user, target, false);
    return { ok: true };
  });

  // ---- 昵称修改 / 个人资料（bio、avatarId） ------------------------------

  // 0.1.4：当前登录用户的公开资料（含顺序数字 ID）。注册/登录响应同结构；
  // 必须注册在 /users/:nickname 之前，否则 "me" 会被当成昵称查。
  // 0.1.9：带 ETag —— 资料没改就 304，客户端不用每次进「我的」都重解析。
  route(
    'GET',
    '/api/v1/users/me',
    ({ req }) => {
      const user = requireAuth(req);
      return toPublicUser(user);
    },
    { etag: true },
  );

  // 0.1.8：导出**本人**的元数据摘要（客户端导出包 `.aegisbak` 里那段账号摘要用）。
  // 只读、只有本人拿得到自己的：不含任何他人的消息正文、不含任何房间密钥/公钥、
  // 不含房间成员列表；动态只取本人发的，倒序最多 500 条（元数据都很小，不分页）。
  // 已注销账号与其它鉴权接口一致：旧 token 立即 401（requireAuth 兜底）。
  route('GET', '/api/v1/users/me/export', ({ req }) => {
    const user = requireAuth(req);
    const profile = profileFieldsOf(user);
    // 导出只给「这一个人」：好友项也只带本人视角的备注，不带对方的 bio/在线状态等动态字段。
    const friends = store.listFriends(user.id).map((item) => {
      const friend = store.getUser(item.id);
      return {
        id: item.id,
        uid: friend ? profileFieldsOf(friend).uid : null,
        nickname: item.nickname,
        remark: item.remark ?? null,
        createdAt: item.createdAt ?? null,
      };
    });
    // 房间只给结构信息（名称/类型/加密模式/我在里面的角色），不展开 members。
    const rooms = store.listRoomsForUser(user.id).map((room) => {
      const view = toPublicRoom(room, user);
      return {
        id: view.id,
        name: view.name,
        kind: view.kind,
        encryption: view.encryption,
        role: view.role,
        createdAt: view.createdAt,
      };
    });
    const EXPORT_POSTS_LIMIT = 500;
    const posts = store
      .listPosts()
      .filter((post) => post.authorId === user.id)
      .slice(0, EXPORT_POSTS_LIMIT)
      .map((post) => ({ id: post.id, text: post.text, createdAt: post.createdAt }));
    return {
      account: {
        id: user.id,
        uid: profile.uid,
        nickname: user.nickname,
        createdAt: user.createdAt,
        bio: profile.bio,
        avatarUrl: profile.avatarUrl,
      },
      friends,
      rooms,
      posts,
      exportedAt: nowIso(),
    };
  });

  // 不带 nickname 只改 bio/avatarId 也合法；三者都没带时保持旧行为（400 INVALID_NICKNAME）。
  route('PATCH', '/api/v1/users/me', ({ req, body }) => {
    const user = requireAuth(req);
    // 0.1.4：uid 由注册顺序分配、永不变更 —— 客户端带 uid 进来直接 400（不静默改号）。
    if (body.uid !== undefined) {
      throw new HttpError(400, 'IMMUTABLE_FIELD', 'uid 由注册顺序分配，不可修改');
    }
    const wantsProfile = body.bio !== undefined || body.avatarId !== undefined;
    let updated = user;
    if (body.nickname !== undefined || !wantsProfile) {
      const nickname = normalizeNickname(body.nickname);
      const existing = store.findUserByNickname(nickname);
      // 已注销用户的昵称已被释放，可以改成它。
      if (existing && existing.id !== user.id && !existing.deletedAt) {
        throw new HttpError(409, 'NICKNAME_TAKEN', '昵称已被占用');
      }
      updated = store.renameUser(user.id, nickname);
    }
    if (wantsProfile) {
      // 先全部校验再写入，避免 bio 合法、avatarId 非法时只改了一半。
      const bio = body.bio === undefined ? undefined : normalizeBio(body.bio);
      const avatarId =
        body.avatarId === undefined ? undefined : normalizeAvatarId(body.avatarId, 'INVALID_AVATAR');
      updated = store.setUserProfile(user.id, { bio, avatarId }) || updated;
    }
    // 0.1.12：昵称/头像/签名改完立刻推 `user_updated` 给「好友 + 共同房间成员 + 自己」。
    // 以前这里一帧都不发：成员列表、好友列表、消息气泡、资料页全靠各自那次 GET，永远停在旧资料。
    broadcastUserUpdated(updated);
    return toPublicUser(updated);
  });

  /**
   * 0.1.12：补写/轮换账号的 E2EE 公钥。
   *
   * 之前 `publicKey` 只在注册时写一次 —— 用「已有账号登录新设备」的设备永远没有
   * 公钥，别人无法把房间密钥包裹给它（真机日志里 `skipped=no-identity` 就是这个）。
   * 已有公钥且不同，必须显式 `rotate: true`：换公钥会让按旧公钥包裹的历史密钥失效，
   * 不允许静默发生。
   */
  route('PUT', '/api/v1/users/me/publicKey', ({ req, body }) => {
    const user = requireAuth(req);
    const publicKey = normalizePublicKey(body.publicKey);
    if (!publicKey) {
      throw new HttpError(400, 'INVALID_PARAMETER', '需要 publicKey（base64/base64url）');
    }
    const existing = typeof user.publicKey === 'string' && user.publicKey ? user.publicKey : null;
    if (existing === publicKey) {
      return { ok: true, unchanged: true, publicKey, rotated: false };
    }
    if (existing && body.rotate !== true) {
      throw new HttpError(
        409,
        'PUBLIC_KEY_IMMUTABLE',
        '该账号已有公钥；换公钥会让按旧公钥包裹的历史消息密钥失效，需要 rotate=true',
      );
    }
    const updated = store.setUserPublicKey(user.id, publicKey);
    return { ok: true, unchanged: false, publicKey, rotated: Boolean(existing), user: toPublicUser(updated) };
  });

  // ---- 注销账号（密码二次确认；服主必须先转让） --------------------------

  route('DELETE', '/api/v1/users/me', async ({ req, body }) => {
    const user = requireAuth(req);
    if (typeof body.password !== 'string' || !body.password) {
      throw new HttpError(400, 'INVALID_PARAMETER', '需要 password 做二次确认');
    }
    const passwordOk = await verifyPassword(body.password, user.passwordHash);
    if (!passwordOk) {
      throw new HttpError(403, 'AUTH_FAILED', '密码错误，无法注销账号');
    }
    if (store.ownerUserId === user.id) {
      throw new HttpError(
        409,
        'OWNER_MUST_TRANSFER',
        '你是服务器 owner，请先通过 POST /admin/transfer-owner 转让服主后再注销',
      );
    }
    const deleted = store.deleteUserAccount(user.id);
    serverLog.warn('account_deleted', { userId: user.id });
    closeUserConnections(user.id, 'account deleted');
    return { ok: true, userId: user.id, deletedAt: deleted ? deleted.deletedAt : nowIso() };
  });

  route('PATCH', '/api/v1/messages/:id', ({ req, params, body }) => {
    const { user, session } = requireAuthContext(req);
    return toPublicMessage(editMessage(user, params.id, body, { deviceId: session.deviceId }));
  });

  /**
   * 清空某个会话的聊天记录（0.1.15）。
   *
   * 语义：**服务器上的消息也一起删**（软删，写 deletedAt），并广播
   * `history_cleared`，这样双方/多设备都立刻清空，不会只剩本机看起来没了。
   *
   * 权限：私聊（dm）任意一方都可以清；群聊需要 deleteMessages 权限。
   */
  route('DELETE', '/api/v1/rooms/:id/messages', ({ req, params }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    if (room.kind !== 'dm') {
      requirePermission(room, user, 'deleteMessages', '你没有清空聊天记录的权限');
    }
    const box = store.messagesFor(room.id);
    let cleared = 0;
    for (const message of box.messages) {
      if (message.deletedAt) continue;
      message.deletedAt = nowIso();
      message.deletedFor = undefined;
      message.pinned = false;
      message.pinnedAt = null;
      cleared += 1;
    }
    store.saveMessages(room.id);
    broadcastRoom(room.id, {
      t: 'history_cleared',
      roomId: room.id,
      byUserId: user.id,
      count: cleared,
      at: nowIso(),
    });
    return { ok: true, roomId: room.id, cleared };
  });

  route('DELETE', '/api/v1/messages/:id', ({ req, url, params }) => {
    const user = requireAuth(req);
    const scope = url.searchParams.get('scope');
    if (scope !== 'me' && scope !== 'all') {
      throw new HttpError(400, 'INVALID_SCOPE', 'scope 必须是 me 或 all');
    }
    deleteMessage(user, params.id, scope);
    return { ok: true };
  });

  route('POST', '/api/v1/messages/:id/forward', ({ req, params, body }) => {
    const user = requireAuth(req);
    const targetRoomId = body.roomId ?? body.room;
    if (typeof targetRoomId !== 'string' || !targetRoomId) {
      throw new HttpError(400, 'INVALID_PARAMETER', '需要 roomId');
    }
    return toPublicMessage(forwardMessage(user, params.id, targetRoomId));
  });

  route('POST', '/api/v1/messages/:id/pin', ({ req, params }) => {
    const user = requireAuth(req);
    setPinned(user, params.id, true);
    return { ok: true };
  });

  route('DELETE', '/api/v1/messages/:id/pin', ({ req, params }) => {
    const user = requireAuth(req);
    setPinned(user, params.id, false);
    return { ok: true };
  });

  route('GET', '/api/v1/admin/stats', ({ req, url }) => {
    const user = requireAuth(req);
    if (user.id !== store.ownerUserId) {
      throw new HttpError(403, 'FORBIDDEN', '仅服务器创建者可查看统计');
    }
    // 0.1.13+：`?light=1` 轻量版（设置页每 15 秒拉一次用）。
    // 完整版要采样 CPU、算内存、遍历存储目录、拼在线名单 —— 每 15 秒做一遍纯属浪费；
    // 轻量版只给三个数字（在线 / 成员 / 消息数），都是内存里的 O(用户数) 加法。
    if (isTruthyQueryFlag(url ? url.searchParams.get('light') : null)) {
      return buildLightStats();
    }
    return buildStats();
  });

  // ---- 设备管理 ----------------------------------------------------------

  route('GET', '/api/v1/devices', ({ req }) => {
    const { user, session } = requireAuthContext(req);
    // 在线连接按 deviceId 统计：同一账号多台设备同时在线时，每台各自一条。
    const onlineByDevice = new Map();
    if (wss) {
      for (const ws of wss.connections) {
        const context = ws.context || {};
        if (!context.user || context.user.id !== user.id) continue;
        const deviceId = context.deviceId || null;
        if (!deviceId) continue;
        onlineByDevice.set(deviceId, (onlineByDevice.get(deviceId) || 0) + 1);
      }
    }
    return store.listDevices(user.id).map((device) => ({
      id: device.id,
      name: device.name,
      lastSeen: device.lastSeen,
      current: device.id === session.deviceId,
      // 0.1.5：这台设备现在是否持有活跃 WS 连接（多设备同时在线时会有多台为 true）。
      online: (onlineByDevice.get(device.id) || 0) > 0,
      sessions: device.sessions,
    }));
  });

  route('DELETE', '/api/v1/devices/:id', ({ req, params }) => {
    const { user, session } = requireAuthContext(req);
    const deviceId = String(params.id || '');
    if (!deviceId) throw new HttpError(400, 'INVALID_PARAMETER', 'deviceId 不能为空');
    const revoked = store.revokeDevice(user.id, deviceId);
    if (revoked.length === 0) {
      throw new HttpError(404, 'DEVICE_NOT_FOUND', '设备不存在或已撤销');
    }
    closeRevokedConnections(revoked);
    return { ok: true, revoked: revoked.length, current: deviceId === session.deviceId };
  });

  route('DELETE', '/api/v1/devices', ({ req, url }) => {
    const { user, session } = requireAuthContext(req);
    const scope = url.searchParams.get('scope') || 'others';
    if (scope !== 'others') {
      throw new HttpError(400, 'INVALID_SCOPE', 'scope 必须是 others');
    }
    const revoked = store.revokeOtherSessions(user.id, session.tokenHash);
    closeRevokedConnections(revoked);
    return { ok: true, revoked: revoked.length };
  });

  // ---- 0.1.6 设备迁移（换手机） ------------------------------------------
  // 旧设备 start → 8 位码；新设备 accept → 旧设备收 WS migrate_request；
  // （可选）旧设备 PUT 中转包 → 新设备 GET；任一方 complete → 旧设备收 migrate_done。
  // 服务器只做信令 + 不透明字节中转，**不碰密钥、不解密、不解析包内容**。

  route('POST', '/api/v1/devices/migrate/start', ({ req }) => {
    const { user, session } = requireAuthContext(req);
    store.sweepMigrations();
    // 同一台旧设备重新生成：把还没被接管的旧码作废（避免一张二维码被用两次）。
    const cancelled = store.cancelPendingMigrations(user.id, session.deviceId);
    const ttlMs = migrateCodeTtlMs();
    const record = store.createMigration({
      userId: user.id,
      deviceId: session.deviceId,
      deviceName: session.deviceName,
      ttlMs,
    });
    serverLog.info('migrate_started', {
      userId: user.id,
      deviceId: session.deviceId,
      code: record.code,
      ttlMs,
      cancelled,
    });
    return {
      code: record.code,
      // 老客户端/二维码只认这两个字段：code + expiresIn(秒)。
      expiresIn: Math.round(ttlMs / 1000),
      serverTime: nowIso(),
      expiresAt: record.expiresAt,
      device: { id: session.deviceId, name: session.deviceName || '未命名设备' },
      blob: { maxBytes: MAX_MIGRATE_BLOB_BYTES, receivedBytes: 0 },
      cancelledPrevious: cancelled,
      hint: '在新设备上登录同一账号后输入这 8 位迁移码',
    };
  });

  route('POST', '/api/v1/devices/migrate/accept', ({ req, body }) => {
    const { user, session } = requireAuthContext(req);
    const record = resolveMigration(body && body.code, user);
    assertMigrationLive(record);
    if (record.deviceId === session.deviceId) {
      throw new HttpError(
        400,
        'MIGRATE_SAME_DEVICE',
        '迁移码要在新设备上使用：发起迁移的旧设备不能自己接管',
      );
    }
    let reused = false;
    if (record.status === 'accepted') {
      if (record.acceptedDeviceId !== session.deviceId) {
        throw new HttpError(
          409,
          'MIGRATE_CODE_USED',
          '这个迁移码已经被另一台设备接管（一次性）',
        );
      }
      // 同一台新设备重复 accept：幂等（扫码重试 / 网络重试），顺手再推一次信令。
      reused = true;
    } else {
      store.acceptMigration(record, {
        deviceId: session.deviceId,
        deviceName: session.deviceName,
        sessionTokenHash: session.tokenHash,
        blobName: store.newMigrationBlobName(),
        sessionTtlMs: MIGRATE_SESSION_TTL_MS,
      });
    }
    // 给**发起迁移的那台旧设备**推信令：通知栏「有台新手机请求接管」。
    const notified = sendToDevice(record.userId, record.deviceId, {
      t: 'migrate_request',
      code: record.code,
      newDeviceId: session.deviceId,
      newDeviceName: session.deviceName || '未命名设备',
      serverTime: nowIso(),
    });
    serverLog.info('migrate_accepted', {
      userId: user.id,
      code: record.code,
      oldDeviceId: record.deviceId,
      newDeviceId: session.deviceId,
      reused,
      notified,
    });
    return {
      code: record.code,
      status: record.status,
      reused,
      acceptedAt: record.acceptedAt,
      sessionExpiresAt: record.sessionExpiresAt,
      expiresIn: secondsUntil(record.sessionExpiresAt),
      // 返回旧设备信息（新设备据此显示“正在等 Pixel 6 打包”）
      oldDevice: {
        id: record.deviceId,
        name: record.deviceName,
        online: deviceConnectionCount(record.userId, record.deviceId) > 0,
        notified: notified > 0,
      },
      newDevice: { id: session.deviceId, name: session.deviceName || '未命名设备' },
      blob: {
        maxBytes: MAX_MIGRATE_BLOB_BYTES,
        receivedBytes: migrationBlobSizeOnDisk(record),
        url: `/api/v1/devices/migrate/${record.code}/blob`,
      },
      serverTime: nowIso(),
    };
  });

  route('POST', '/api/v1/devices/migrate/complete', ({ req, body }) => {
    const { user, session } = requireAuthContext(req);
    const record = resolveMigration(body && body.code, user);
    assertMigrationLive(record);
    if (record.status !== 'accepted') {
      throw new HttpError(409, 'MIGRATE_NOT_ACCEPTED', '还没有新设备接管这个迁移码');
    }
    if (!isMigrationInitiator(record, session) && !isMigrationTarget(record, session)) {
      throw new HttpError(403, 'MIGRATE_NOT_OWNER', '只有参与这次迁移的两台设备可以结束迁移');
    }
    const blobBytes = record.blob ? record.blob.size : 0;
    store.completeMigration(record, {
      deviceId: session.deviceId,
      deviceName: session.deviceName,
    });
    // 通知**另一台**设备：旧设备收到 migrate_done（可以删本地包了），新设备同理。
    const otherDeviceId = isMigrationInitiator(record, session)
      ? record.acceptedDeviceId
      : record.deviceId;
    const notified = sendToDevice(record.userId, otherDeviceId, {
      t: 'migrate_done',
      code: record.code,
      byDeviceId: session.deviceId,
      byDeviceName: session.deviceName || '未命名设备',
      blobBytes,
      serverTime: nowIso(),
    });
    serverLog.info('migrate_completed', {
      userId: user.id,
      code: record.code,
      byDeviceId: session.deviceId,
      blobBytes,
      notified,
    });
    // 迁移完成：码立即失效（再 accept/下载都是 MIGRATE_CODE_INVALID），中转包已删。
    return {
      ok: true,
      code: record.code,
      status: 'completed',
      completedAt: record.completedAt,
      blobBytes,
      blobPurged: true,
      notified: notified > 0,
      serverTime: nowIso(),
    };
  });

  // 迁移状态查询：旧设备不在线时（WS 事件丢了）靠它补状态，客户端重连后调一次即可。
  route('GET', '/api/v1/devices/migrate/:code', ({ req, params }) => {
    const { user, session } = requireAuthContext(req);
    const record = resolveMigration(params.code, user);
    if (!isMigrationInitiator(record, session) && !isMigrationTarget(record, session)) {
      throw new HttpError(403, 'MIGRATE_NOT_OWNER', '只有参与这次迁移的两台设备可以查看迁移状态');
    }
    return migrationView(record, session);
  });

  route('DELETE', '/api/v1/devices/migrate/:code', ({ req, params }) => {
    const { user, session } = requireAuthContext(req);
    const record = resolveMigration(params.code, user);
    if (!isMigrationInitiator(record, session) && !isMigrationTarget(record, session)) {
      throw new HttpError(403, 'MIGRATE_NOT_OWNER', '只有参与这次迁移的两台设备可以取消迁移');
    }
    if (record.status === 'completed') {
      throw new HttpError(409, 'MIGRATE_ALREADY_COMPLETED', '迁移已经完成，不能取消');
    }
    const blobBytes = record.blob ? record.blob.size : 0;
    const otherDeviceId = isMigrationInitiator(record, session)
      ? record.acceptedDeviceId
      : record.deviceId;
    // 已经过期/已取消过的记录不再改写状态（保留「过期」这个事实给客户端看）。
    if (record.status !== 'cancelled' && record.status !== 'expired') {
      store.cancelMigration(record, { reason: 'cancelled' });
      sendToDevice(record.userId, otherDeviceId, {
        t: 'migrate_cancelled',
        code: record.code,
        byDeviceId: session.deviceId,
        serverTime: nowIso(),
      });
      serverLog.info('migrate_cancelled', {
        userId: user.id,
        code: record.code,
        byDeviceId: session.deviceId,
        blobBytes,
      });
    }
    return { ok: true, code: record.code, status: record.status, blobBytes, blobPurged: true };
  });

  /**
   * 中转包上传（旧设备）：`PUT /devices/migrate/:code/blob?offset=N`
   * - 不传 offset = 从已收字节继续（断点续传）；
   * - `offset=0` = 丢弃已收字节重传；
   * - 其它值必须等于已收字节数，否则 409 MIGRATE_BLOB_OFFSET_MISMATCH；
   * - 累计超过 200MB → 413 MIGRATE_BLOB_TOO_LARGE（不读进内存）。
   * 服务器**不解析**包内容，按不透明字节落到 data/migrations/ 里。
   */
  route(
    'PUT',
    '/api/v1/devices/migrate/:code/blob',
    async ({ req, res, url, params }) => {
      const { user, session } = requireAuthContext(req);
      const record = resolveMigration(params.code, user);
      assertMigrationLive(record);
      if (record.status !== 'accepted') {
        throw new HttpError(409, 'MIGRATE_NOT_ACCEPTED', '新设备还没有接管这个迁移码');
      }
      if (!isMigrationInitiator(record, session)) {
        throw new HttpError(403, 'MIGRATE_NOT_OWNER', '只有发起迁移的旧设备可以上传中转包');
      }
      const contentType = String(req.headers['content-type'] || '')
        .split(';')[0]
        .trim()
        .toLowerCase();
      if (contentType !== 'application/octet-stream') {
        throw new HttpError(
          415,
          'MIGRATE_BLOB_INVALID_TYPE',
          '中转包上传需要 Content-Type: application/octet-stream',
        );
      }
      const declared = Number(req.headers['content-length']);
      if (!Number.isFinite(declared) || declared < 0) {
        throw new HttpError(411, 'LENGTH_REQUIRED', '中转包上传需要 Content-Length');
      }
      const currentSize = migrationBlobSizeOnDisk(record);
      const rawOffset = url.searchParams.get('offset');
      let restart = false;
      let offset = currentSize;
      if (rawOffset !== null && rawOffset !== '') {
        offset = parseNonNegativeInt(rawOffset, 0, 'offset');
        if (offset === 0) {
          restart = true;
        } else if (offset !== currentSize) {
          throw new HttpError(
            409,
            'MIGRATE_BLOB_OFFSET_MISMATCH',
            `已收 ${currentSize} 字节，不能从 ${offset} 继续（先 HEAD 拿已收字节，或 offset=0 重传）`,
          );
        }
      }
      if (offset + declared > MAX_MIGRATE_BLOB_BYTES) {
        serverLog.warn('migrate_blob_too_large', {
          userId: user.id,
          code: record.code,
          offset,
          declared,
        });
        rejectMigrateBlobTooLarge(req, res, offset + declared);
        return undefined;
      }

      const storedName =
        record.blob && record.blob.storedName ? record.blob.storedName : store.newMigrationBlobName();
      const filePath = store.migrationPathForName(storedName);
      let written = restart ? 0 : currentSize;
      const limiter = new Transform({
        transform(chunk, _encoding, callback) {
          written += chunk.length;
          countBytesIn(chunk.length);
          if (written > MAX_MIGRATE_BLOB_BYTES) {
            callback(
              new HttpError(
                413,
                'MIGRATE_BLOB_TOO_LARGE',
                `迁移中转包最大 ${MAX_MIGRATE_BLOB_BYTES} 字节`,
              ),
            );
            return;
          }
          callback(null, chunk);
        },
      });
      req.setTimeout(UPLOAD_SOCKET_TIMEOUT_MS, () => {
        try {
          req.destroy(new Error('MIGRATE_BLOB_TIMEOUT'));
        } catch {
          // ignore
        }
      });
      try {
        await pipeline(req, limiter, fs.createWriteStream(filePath, { flags: restart ? 'w' : 'a' }));
        const finalSize = migrationBlobSizeOnDisk({ blob: { storedName } });
        store.setMigrationBlobSize(record, finalSize);
        serverLog.info('migrate_blob_chunk', {
          userId: user.id,
          code: record.code,
          offset,
          size: finalSize,
        });
        return {
          ok: true,
          code: record.code,
          offset,
          receivedBytes: finalSize,
          maxBytes: MAX_MIGRATE_BLOB_BYTES,
          // 客户端据此决定“还差多少块 / 已传完”。
          uploaded: finalSize > 0,
          serverTime: nowIso(),
        };
      } catch (err) {
        // 中途断开：把磁盘真实字节写回记录，客户端下次按 HEAD 续传即可。
        const actual = migrationBlobSizeOnDisk({ blob: { storedName } });
        store.setMigrationBlobSize(record, actual);
        serverLog.warn('migrate_blob_failed', {
          userId: user.id,
          code: record.code,
          received: actual,
          errorCode: err && err.code ? String(err.code) : null,
          message: err && err.message ? String(err.message).slice(0, 200) : '',
        });
        if (err instanceof HttpError) throw err;
        throw new HttpError(
          400,
          'MIGRATE_BLOB_ABORTED',
          `中转包上传中断，已收 ${actual} 字节，可从该位置继续`,
        );
      } finally {
        req.setTimeout(0);
      }
    },
    { rawBody: true },
  );

  // 中转包已收字节（HEAD）：不返回 body，只给头部——客户端据此续传。
  route('HEAD', '/api/v1/devices/migrate/:code/blob', ({ req, res, params }) => {
    const { user, session } = requireAuthContext(req);
    const record = resolveMigration(params.code, user);
    assertMigrationLive(record);
    if (!isMigrationInitiator(record, session) && !isMigrationTarget(record, session)) {
      throw new HttpError(403, 'MIGRATE_NOT_OWNER', '只有参与这次迁移的两台设备可以查看中转包');
    }
    const size = migrationBlobSizeOnDisk(record);
    res.writeHead(200, {
      ...migrateBlobHeaders(record, size),
      'Content-Length': String(size),
    });
    res.end();
    return undefined;
  });

  // 中转包下载（仅接管的新设备）：流式 + 支持 Range，服务器不解析内容。
  route('GET', '/api/v1/devices/migrate/:code/blob', ({ req, res, params }) => {
    const { user, session } = requireAuthContext(req);
    const record = resolveMigration(params.code, user);
    assertMigrationLive(record);
    if (!isMigrationTarget(record, session)) {
      throw new HttpError(403, 'MIGRATE_NOT_OWNER', '中转包只能由接管的新设备下载');
    }
    const size = migrationBlobSizeOnDisk(record);
    if (size <= 0) {
      throw new HttpError(404, 'MIGRATE_BLOB_NOT_FOUND', '旧设备还没有上传中转包');
    }
    const filePath = store.migrationPathForName(record.blob.storedName);
    const headers = { ...migrateBlobHeaders(record, size), 'Accept-Ranges': 'bytes' };
    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      const range = parseByteRange(rangeHeader, size);
      if (!range) {
        res.writeHead(416, {
          ...headers,
          'Content-Range': `bytes */${size}`,
          'Content-Length': 0,
        });
        res.end();
        return undefined;
      }
      const { start, end } = range;
      res.writeHead(206, {
        ...headers,
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Content-Length': end - start + 1,
      });
      const stream = fs.createReadStream(filePath, { start, end });
      stream.on('error', () => {
        try {
          res.destroy();
        } catch {
          // ignore
        }
      });
      stream.pipe(res);
      return undefined;
    }
    res.writeHead(200, { ...headers, 'Content-Length': size });
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
      try {
        res.destroy();
      } catch {
        // ignore
      }
    });
    stream.pipe(res);
    return undefined;
  });

  // ---- 附件（流式二进制 + 旧 base64 JSON 兼容；下载支持 Range） ----------

  route(
    'POST',
    '/api/v1/uploads',
    async ({ req, res, url }) => {
      const { user } = requireAuthContext(req);
      return handleUploadRoute({ req, res, url, user });
    },
    { rawBody: true },
  );

  route('GET', '/api/v1/uploads/:id', ({ req, res, params }) => {
    requireAuthContext(req);
    const record = store.getUpload(params.id);
    if (!record) throw new HttpError(404, 'UPLOAD_NOT_FOUND', '附件不存在');
    const filePath = store.uploadPathFor(record);
    let totalSize;
    try {
      totalSize = fs.statSync(filePath).size;
    } catch {
      throw new HttpError(404, 'UPLOAD_NOT_FOUND', '附件文件不存在');
    }
    const headers = {
      'Content-Type': record.mime,
      'Content-Disposition': contentDispositionHeader(
        record.filename,
        String(record.mime).startsWith('image/'),
      ),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Accept-Ranges': 'bytes',
    };
    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      const range = parseByteRange(rangeHeader, totalSize);
      if (!range) {
        res.writeHead(416, {
          ...headers,
          'Content-Range': `bytes */${totalSize}`,
          'Content-Length': 0,
        });
        res.end();
        return undefined;
      }
      const { start, end } = range;
      res.writeHead(206, {
        ...headers,
        'Content-Range': `bytes ${start}-${end}/${totalSize}`,
        'Content-Length': end - start + 1,
      });
      const stream = fs.createReadStream(filePath, { start, end });
      stream.on('error', () => {
        try {
          res.destroy();
        } catch {
          // ignore
        }
      });
      stream.pipe(res);
      return undefined;
    }
    res.writeHead(200, { ...headers, 'Content-Length': totalSize });
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
      try {
        res.destroy();
      } catch {
        // ignore
      }
    });
    stream.pipe(res);
    return undefined;
  });

  // ---- 服务器设置（owner） ----------------------------------------------

  route('GET', '/api/v1/admin/settings', ({ req }) => {
    const user = requireAuth(req);
    requireOwner(user);
    return publicSettings();
  });

  // 管理员诊断日志（内存环形缓冲，已脱敏 token/密码/消息内容）。
  route('GET', '/api/v1/admin/logs', ({ req, url }) => {
    const user = requireAuth(req);
    requireOwner(user);
    const lines = parseLogLines(url.searchParams.get('lines'));
    return { capacity: serverLog.capacity, logs: serverLog.list(lines) };
  });

  // 转让服主（owner）：更新 meta.json 的 ownerUserId，并广播给所有在线连接。
  route('POST', '/api/v1/admin/transfer-owner', ({ req, body }) => {
    const user = requireAuth(req);
    requireOwner(user);
    if (typeof body.nickname !== 'string' || !body.nickname.trim()) {
      throw new HttpError(400, 'INVALID_PARAMETER', '需要 nickname');
    }
    const target = findActiveUserByNickname(body.nickname.trim());
    if (!target) throw new HttpError(404, 'USER_NOT_FOUND', '用户不存在');
    if (target.id === store.ownerUserId) {
      throw new HttpError(400, 'INVALID_PARAMETER', '该用户已经是服务器 owner');
    }
    store.setOwnerUserId(target.id);
    // 全服公告频道跟随服务器 owner：creator / 角色 / 发布人同步更新。
    const announcement = store.setAnnouncementOwner(target.id);
    serverLog.warn('owner_transferred', {
      fromOwnerId: user.id,
      toOwnerId: target.id,
    });
    broadcastToAll({
      t: 'server_owner_changed',
      ownerId: target.id,
      ownerNickname: target.nickname,
    });
    if (announcement) {
      broadcastRoom(announcement.id, {
        t: 'room_owner_changed',
        roomId: announcement.id,
        creatorId: target.id,
        creatorName: target.nickname,
        previousOwnerId: user.id,
      });
    }
    return { ok: true, ownerId: target.id, ownerNickname: target.nickname };
  });

  // 全服公告频道设置（仅服务器 owner）：是否允许服主指定的发布人也能发。
  route('PUT', '/api/v1/admin/announcement/settings', ({ req, body }) => {
    const user = requireAuth(req);
    requireOwner(user);
    const room = requireAnnouncementRoom();
    const patch = body || {};
    if (patch.adminPost === undefined && patch.posters === undefined) {
      throw new HttpError(400, 'INVALID_PARAMETER', '需要 adminPost 或 posters');
    }
    let adminPost = Boolean(config.announcementAdminPost);
    if (patch.adminPost !== undefined) {
      if (typeof patch.adminPost !== 'boolean') {
        throw new HttpError(400, 'INVALID_PARAMETER', 'adminPost 必须是布尔值');
      }
      adminPost = patch.adminPost;
    }
    let posters = Array.isArray(room.announcementPosters) ? [...room.announcementPosters] : [];
    if (patch.posters !== undefined) {
      const ids = normalizeAnnouncementPosters(patch.posters);
      // 服主永远在发布人列表里（列表只描述“额外指定的人”）。
      posters = [room.creatorId, ...ids.filter((id) => id !== room.creatorId)].filter(Boolean);
      room.announcementPosters = posters;
      store.saveRooms();
    }
    config.announcementAdminPost = adminPost;
    persistSettings();
    const payload = {
      ok: true,
      roomId: room.id,
      adminPost,
      posters: Array.isArray(room.announcementPosters) ? [...room.announcementPosters] : [],
    };
    broadcastToAll({
      t: 'announcement_settings',
      roomId: room.id,
      adminPost,
      posters: payload.posters,
    });
    return payload;
  });

  route('PUT', '/api/v1/admin/settings', ({ req, body }) => {
    const user = requireAuth(req);
    requireOwner(user);
    const patch = body || {};
    // 先把所有字段校验到临时对象；任何一个字段非法都会抛错，且不会部分生效。
    const next = {
      name: patch.name !== undefined ? normalizeServerName(patch.name) : config.name,
      memberCap: patch.memberCap !== undefined ? normalizeMemberCap(patch.memberCap) : config.memberCap,
      registration:
        patch.registration !== undefined
          ? normalizeRegistration(patch.registration)
          : config.registration,
      inviteCode:
        patch.inviteCode !== undefined ? normalizeInviteCode(patch.inviteCode) : config.inviteCode,
      retentionDays:
        patch.retentionDays !== undefined
          ? normalizeRetentionDays(patch.retentionDays)
          : config.retentionDays,
      avatarId: patch.avatarId !== undefined ? normalizeAvatarId(patch.avatarId) : config.avatarId,
      // 0.1.10：服务器级低带宽模式（只接受布尔值；不传保持当前值）。
      lowBandwidth:
        patch.lowBandwidth !== undefined
          ? normalizeLowBandwidth(patch.lowBandwidth)
          : isLowBandwidthMode(),
    };
    const retentionChanged = patch.retentionDays !== undefined;
    // 切到 invite 模式但没有邀请码时自动生成一个，避免把自己锁在门外。
    if (next.registration === 'invite' && !next.inviteCode) {
      next.inviteCode = crypto.randomBytes(6).toString('hex');
    }
    Object.assign(config, next);
    persistSettings();
    serverLog.info('settings_updated', {
      ownerId: user.id,
      changedFields: Object.keys(patch || {}),
      retentionDays: config.retentionDays,
      avatarId: config.avatarId || null,
    });
    if (retentionChanged) {
      const removed = store.cleanupExpired(config.retentionDays);
      if (removed > 0) console.log(`[aegis:retention] 设置更新后立即清理了 ${removed} 条过期消息`);
    }
    // 0.1.10：设置变化广播给所有在线连接（客户端据此立刻切换低带宽行为）。
    broadcastToAll({ t: 'server_settings', settings: publicSettingsBroadcast() });
    return publicSettings();
  });

  // ---- 服务器生命周期（关停/跑路 + 迁移信息，仅 owner，0.1.3） --------------

  route('GET', '/api/v1/admin/lifecycle', ({ req }) => {
    const user = requireAuth(req);
    requireOwner(user);
    return publicLifecycle();
  });

  // 排期 / 立即关停 / 恢复运行 / 改迁移信息；每次变更都会往全服公告频道补一条系统消息。
  route('PUT', '/api/v1/admin/lifecycle', ({ req, body }) => {
    const user = requireAuth(req);
    requireOwner(user);
    return applyLifecyclePatch(user, body);
  });

  // 取消关停：回到 running（历史公告保留，另补一条“关停已取消”）。
  route('POST', '/api/v1/admin/lifecycle/cancel', ({ req }) => {
    const user = requireAuth(req);
    requireOwner(user);
    return cancelLifecycle(user);
  });

  // ---- 紧急公告（全服红条，仅 owner，0.1.3） ------------------------------

  route('POST', '/api/v1/admin/urgent-notice', ({ req, body }) => {
    const user = requireAuth(req);
    requireOwner(user);
    const notice = publishUrgentNotice(user, body);
    return { ok: true, urgentNotice: publicUrgentNotice(notice) };
  });

  route('GET', '/api/v1/admin/urgent-notice', ({ req }) => {
    const user = requireAuth(req);
    requireOwner(user);
    const active = activeUrgentNotice();
    const stored = config.urgentNotice ? publicUrgentNotice(config.urgentNotice) : null;
    return { urgentNotice: active, expired: Boolean(stored && !active) };
  });

  route('DELETE', '/api/v1/admin/urgent-notice', ({ req }) => {
    const user = requireAuth(req);
    requireOwner(user);
    return { ok: true, ...revokeUrgentNotice(user) };
  });

  // ---- E2EE 公钥 / 房间包裹密钥（服务器不解密、不解析） ------------------

  route('GET', '/api/v1/users/:nickname/publicKey', ({ req, params }) => {
    requireAuthContext(req);
    const target = findActiveUserByNickname(params.nickname);
    return { nickname: target.nickname, publicKey: target.publicKey ?? null };
  });

  // 0.1.13：按「昵称或数字 ID」找人 → **候选列表**（`{ query, users: [...] }`）。
  //
  // 必须注册在 `/users/:nickname` **之前**：路由按注册顺序匹配，`search` 会被
  // `:nickname` 吃掉（然后就变成"查一个叫 search 的人"了）。
  //
  // 和 `/users/:nickname` 的区别：昵称可以重复，这里回全部命中（最多 20 条），
  // 客户端把结果摆成候选列表让人选；纯数字时 uid 精确命中排第一。
  // `q` 为空 → 200 + 空列表（不是 400：客户端搜索框清空时会打到它）。
  route('GET', '/api/v1/users/search', ({ req, url }) => {
    requireAuthContext(req);
    return searchUsers(url.searchParams.get('q'));
  });

  // 0.1.4：按顺序数字 ID（uid）查人，结构与 GET /users/:nickname 完全一致。
  // 号码不存在 → 404 USER_NOT_FOUND；号码属于已注销账号 → 404 USER_DELETED（号不回收）。
  route('GET', '/api/v1/users/by-uid/:uid', ({ req, params }) => {
    requireAuthContext(req);
    const target = findActiveUserByUid(params.uid);
    return {
      id: target.id,
      nickname: target.nickname,
      // uid 由 profileFieldsOf 统一带出（0.1.4）。
      deleted: false,
      createdAt: target.createdAt,
      ...profileFieldsOf(target),
    };
  });

  // 用户公开资料：已注销账号返回 404 USER_DELETED（昵称墓碑）。
  route('GET', '/api/v1/users/:nickname', ({ req, params }) => {
    requireAuthContext(req);
    const target = findActiveUserByNickname(params.nickname);
    return {
      id: target.id,
      nickname: target.nickname,
      // uid 由 profileFieldsOf 统一带出（0.1.4）。
      deleted: false,
      createdAt: target.createdAt,
      ...profileFieldsOf(target),
    };
  });

  // 发布包裹密钥：只有私密聊天（e2ee）才有包裹密钥，server 房间 409 NOT_E2EE。
  route('PUT', '/api/v1/rooms/:id/keys', ({ req, params, body }) => {
    const { user, session } = requireAuthContext(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    requireE2eeRoom(room, '发布包裹密钥');
    // 设备绑定：私密聊天只在一台设备上有效（首次发布即绑定，其它设备 403）。
    bindSecretChatDeviceOrThrow(room, user, session, '发布包裹密钥');
    const { byEpoch, epochs } = normalizeKeyEpochsPayload(body);
    const updated = store.setRoomKeysForEpochs(room.id, byEpoch);
    // `epoch` 保持旧语义（更新后的房间当前 epoch），老客户端继续可用。
    return { ok: true, epoch: store.currentRoomEpoch(updated || room), epochs };
  });

  // 调用者自己的包裹密钥：兼容字段 epoch/keys（仅当前 epoch）+ keysByEpoch（全部 epoch）。
  // 私密聊天设备绑定：非绑定的设备（同账号第三台设备）拿到的是空的 keys/keysByEpoch。
  route('GET', '/api/v1/rooms/:id/keys', ({ req, params }) => {
    const { user, session } = requireAuthContext(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    requireE2eeRoom(room, '读取包裹密钥');
    const deviceId = sessionDeviceId(session);
    const seat = store.secretChatDeviceOf(room.id, user.id);
    // 还没有席位（首次参与）：沿用 0.1.2 的行为，把这台设备绑成席位。
    if (!seat) {
      const boundDevice = store.bindSecretChatDevice(room.id, user.id, deviceId);
      const bound = Boolean(boundDevice && deviceId && boundDevice === deviceId);
      return { ...secretChatKeysPayload(room, user, deviceId, bound), autoRebound: false };
    }
    // 席位就在这台设备上：正常给密钥。
    if (deviceId && seat === deviceId) {
      return { ...secretChatKeysPayload(room, user, deviceId, true), autoRebound: false };
    }
    // 席位在**别的设备**上：原设备在线 → 保持 0.1.2 行为（空视图 + deviceBound:false），
    // 客户端据此提示「在旧设备上确认」；原设备**不在线**（没有 WS 连接）→ 0.1.11 自动
    // 把席位转给当前设备，换新手机后历史消息仍能解开。
    if (deviceId && deviceConnectionCount(user.id, seat) === 0) {
      const transferred = store.transferSecretChatDevice(room.id, user.id, deviceId);
      notifySecretSeatMoved(room, user.id, transferred);
      return { ...secretChatKeysPayload(room, user, deviceId, true), autoRebound: true };
    }
    return { ...secretChatKeysPayload(room, user, deviceId, false), autoRebound: false };
  });

  // 0.1.11：把私密聊天的设备席位**显式**转移给当前设备（换设备后拿回历史密钥）。
  // - 鉴权 + 成员 + 仅 e2ee（非成员 403 / 普通房间 409 NOT_E2EE）；
  // - 幂等：当前设备已是席位 → 直接返回完整密钥，`moved:false`；
  // - 从别的设备抢过来 → `moved:true` + `previousDeviceId`，并给旧设备推 WS
  //   `secret_seat_moved`（旧设备离线时推不出去，靠下次 GET /keys 的 deviceBound:false 兜底）。
  route('POST', '/api/v1/rooms/:id/keys/rebind', ({ req, params }) => {
    const { user, session } = requireAuthContext(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    requireE2eeRoom(room, '转移设备席位');
    const deviceId = sessionDeviceId(session);
    if (!deviceId) {
      throw new HttpError(
        400,
        'INVALID_PARAMETER',
        '当前会话没有设备标识（deviceId），无法认领私密聊天席位；请重新登录',
      );
    }
    const transferred = store.transferSecretChatDevice(room.id, user.id, deviceId);
    if (!transferred) {
      // 只有“房间不是私密聊天”或“deviceId 非法”会走到这里，前面都已校验，兜底报同一错误码。
      throw new HttpError(400, 'INVALID_PARAMETER', '无法转移私密聊天席位');
    }
    if (transferred.moved) notifySecretSeatMoved(room, user.id, transferred);
    return {
      ...secretChatKeysPayload(room, user, deviceId, true),
      // 与 GET /keys 绑定成功时结构一致（autoRebound 恒 false，rebind 是显式操作）。
      autoRebound: false,
      moved: transferred.moved,
      previousDeviceId: transferred.moved ? transferred.previousDeviceId : null,
    };
  });

  // 当前（或指定）epoch 还缺包裹密钥的成员：仅房主/管理员可读，用于补发。
  route('GET', '/api/v1/rooms/:id/keys/missing', ({ req, params, url }) => {
    const { user } = requireAuthContext(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    requireE2eeRoom(room, '读取缺密钥成员清单');
    requireRoomAdmin(room, user);
    const rawEpoch = url.searchParams.get('epoch');
    let epoch = null;
    if (rawEpoch !== null && rawEpoch !== '') {
      epoch = normalizeKeyEpoch(Number(rawEpoch));
    }
    const result = store.getMissingRoomKeyMembers(room.id, epoch);
    return {
      epoch: result.epoch,
      missing: result.missing,
      missingMembers: result.missing.map((memberId) => ({
        id: memberId,
        nickname: (store.getUser(memberId) || {}).nickname || null,
      })),
    };
  });

  // ---- 动态 / 帖子（服务器不解析内容；E2EE 时 text 可以为空或密文） --------

  route('POST', '/api/v1/posts', ({ req, body }) => {
    const { user } = requireAuthContext(req);
    const attachmentId = normalizeAttachmentId(body.attachmentId);
    // 带附件的动态允许空文字（纯图片动态）；纯文字动态仍要求非空。
    const text = normalizeText(body.text, Boolean(attachmentId));
    const post = store.createPost({
      authorId: user.id,
      authorName: user.nickname,
      text,
      attachmentId,
    });
    return toPublicPost(post);
  });

  route('GET', '/api/v1/posts', ({ req, url }) => {
    requireAuthContext(req);
    const limit = parseLimit(url.searchParams.get('limit'));
    return store.listPosts(limit).map(toPublicPost);
  });

  route('PATCH', '/api/v1/posts/:id', ({ req, params, body }) => {
    const { user } = requireAuthContext(req);
    const post = requirePost(params.id);
    requirePostAuthor(post, user);
    if (body.text !== undefined) {
      post.text = normalizeText(body.text, Boolean(post.attachmentId));
    }
    if (body.archived !== undefined) {
      if (typeof body.archived !== 'boolean') {
        throw new HttpError(400, 'INVALID_PARAMETER', 'archived 必须是布尔值');
      }
      post.archived = body.archived;
    }
    store.savePost(post);
    return toPublicPost(post);
  });

  route('DELETE', '/api/v1/posts/:id', ({ req, params }) => {
    const { user } = requireAuthContext(req);
    const post = requirePost(params.id);
    requirePostAuthor(post, user);
    store.deletePost(post.id);
    return { ok: true };
  });
}

async function handleRequest(req, res) {
  // 临时诊断开关：AEGIS_ACCESS_LOG=1 时把请求行与响应码打到 stdout（排查客户端加载问题用）
  if (process.env.AEGIS_ACCESS_LOG === '1') {
    const startedAt = Date.now();
    res.on('finish', () => {
      try {
        console.log(`[access] ${req.method} ${req.url} -> ${res.statusCode} (${Date.now() - startedAt}ms)`);
      } catch {}
    });
  }
  const startedAt = process.hrtime.bigint();
  let method = req.method || 'GET';
  let pathname = '/';
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    method = req.method || 'GET';
    pathname = url.pathname;
    // 0.1.3：每个请求判定一次关停状态（pending 到期即 closed），不依赖定时任务。
    refreshLifecycle();
    let matched = matchRoute(method, pathname);
    if (!matched && method === 'HEAD') {
      // 0.1.9：HEAD 只对带 ETag 的只读接口走 GET 兜底（只要响应头、不发 body）——
      // 客户端/运维拿它检查缓存与压缩头；附件、流式接口不在这里兜底（避免白读文件）。
      const getMatch = matchRoute('GET', pathname);
      if (getMatch && getMatch.etag) matched = getMatch;
    }
    if (!matched) {
      throw new HttpError(404, 'NOT_FOUND', `接口不存在: ${method} ${pathname}`);
    }
    // 关停只读：写操作一律 403 SERVER_CLOSED（登录/服主生命周期/紧急公告/已读上报除外）。
    if (isServerClosed() && !requestAllowedWhenClosed(method, pathname)) {
      // 丢掉未读的请求体（上传等原始流尤其需要），避免连接被挂住。
      try {
        req.resume();
      } catch {
        // ignore
      }
      throw new HttpError(403, 'SERVER_CLOSED', '服务器已关停：仅可登录查看历史内容，写操作已关闭');
    }
    // 流式上传等 rawBody 路由自己消费 req，避免公共层提前读整包。
    const body = matched.rawBody ? undefined : await readBody(req, matched.maxBodyBytes);
    const result = await matched.handler({ req, res, url, params: matched.params, body });
    if (!res.headersSent) {
      // 0.1.9：统一走 gzip/ETag 写出；etag=true 的路由支持 If-None-Match → 304。
      writeJsonResponse(req, res, 200, result === undefined ? { ok: true } : result, null, {
        etag: matched.etag,
      });
    }
    logSlowRequest(method, pathname, startedAt, res.statusCode);
  } catch (err) {
    if (err instanceof HttpError) {
      serverLog.warn('http_error', {
        status: err.status,
        code: err.code,
        method,
        path: pathname,
      });
      sendError(res, err);
      logSlowRequest(method, pathname, startedAt, err.status, err.code);
      return;
    }
    serverLog.error('http_unhandled', {
      method,
      path: pathname,
      message: err && err.message ? err.message : String(err),
      stack: err && err.stack ? String(err.stack).slice(0, 1500) : '',
    });
    console.error('[aegis:http] 未处理错误:', err);
    sendError(res, new HttpError(500, 'INTERNAL', '服务器内部错误'));
  }
}

/** 慢请求记入内存日志（用于排查“上传慢/无法连接”）。 */
function logSlowRequest(method, pathname, startedAt, status, code) {
  const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
  if (durationMs < SLOW_REQUEST_LOG_MS) return;
  serverLog.warn('slow_request', {
    method,
    path: pathname,
    status,
    code: code || null,
    durationMs: Math.round(durationMs),
  });
}

// ---------------------------------------------------------------------------
// 配置 / 启动
// ---------------------------------------------------------------------------

function printUsage() {
  console.log(`用法: node server/src/server.mjs [选项]

选项:
  --port <端口>            监听端口（默认 8080，0 表示随机端口）
  --host <地址>            监听地址（默认 127.0.0.1）
  --https-port <端口>      HTTPS 端口（默认 8443，0 表示随机端口；需同时配置证书）
  --tls-cert <路径>        服务器证书 PEM（相对 server/ 或绝对路径）
  --tls-key <路径>         服务器私钥 PEM（相对 server/ 或绝对路径）
  --data <目录>            数据目录（默认 server/data）
  --retention-days <天数>  消息保留天数，0 = 永久（默认 30）
  --registration <模式>    open | invite | closed（默认 open）
  --migrate-ttl <秒>       设备迁移码有效期（默认 300；自测过期用 1~3600）
  --coalesce               强制所有 WS 连接合并推送（默认只有带 ?coalesce=1 的连接合并）
  --no-coalesce            关闭 WS 推送合并（所有连接都发单条帧，测试/排障用）
  -h, --help               显示帮助
`);
}

function loadConfig() {
  const configFile = path.join(SERVER_ROOT, 'config.json');
  let fileConfig = {};
  try {
    fileConfig = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      throw new Error(`读取配置失败 ${configFile}: ${err.message}`);
    }
  }
  if (!fileConfig || typeof fileConfig !== 'object' || Array.isArray(fileConfig)) {
    throw new Error(`配置文件必须是 JSON 对象: ${configFile}`);
  }

  const loaded = {
    name: 'Aegis Official',
    host: '127.0.0.1',
    port: 8080,
    httpsPort: 8443,
    tlsCert: '',
    tlsKey: '',
    retentionDays: 30,
    registration: 'open',
    memberCap: 0,
    inviteCode: '',
    avatarId: null,
    announcementAdminPost: false,
    // 0.1.10：服务器级低带宽模式（默认关；服主在 /admin/settings 里开）。
    lowBandwidth: false,
    // 0.1.6：设备迁移码有效期（秒），默认 300（5 分钟）。
    migrateTtlSeconds: DEFAULT_MIGRATE_TTL_SECONDS,
    // 0.1.9：WS 推送合并策略。null = 只对带 ?coalesce=1 的连接合并（默认，老客户端零影响）；
    // true = 所有连接都合并（--coalesce）；false = 全部关掉（--no-coalesce，测试/排障用）。
    coalesce: null,
    // 0.1.3：默认运行中；settings.json 里的 lifecycle / urgentNotice 会覆盖这里。
    lifecycle: defaultLifecycle(),
    urgentNotice: null,
    ...fileConfig,
  };

  // 环境变量覆盖 config.json（部署时把证书放在 /opt/chatserver/tls，权限 600）。
  if (process.env.CHATUI_HTTPS_PORT) loaded.httpsPort = Number(process.env.CHATUI_HTTPS_PORT);
  if (process.env.CHATUI_TLS_CERT) loaded.tlsCert = process.env.CHATUI_TLS_CERT;
  if (process.env.CHATUI_TLS_KEY) loaded.tlsKey = process.env.CHATUI_TLS_KEY;
  if (process.env.AEGIS_MIGRATE_TTL_SECONDS) {
    loaded.migrateTtlSeconds = Number(process.env.AEGIS_MIGRATE_TTL_SECONDS);
  }

  // 记录哪些配置项来自命令行：CLI > data/settings.json > config.json。
  const cliSet = new Set();
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const takeValue = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`参数 ${arg} 缺少取值`);
      return argv[i];
    };
    if (arg === '--port') {
      loaded.port = Number(takeValue());
      cliSet.add('port');
    } else if (arg === '--https-port') {
      loaded.httpsPort = Number(takeValue());
    } else if (arg === '--tls-cert') {
      loaded.tlsCert = takeValue();
    } else if (arg === '--tls-key') {
      loaded.tlsKey = takeValue();
    } else if (arg === '--host') {
      loaded.host = takeValue();
      cliSet.add('host');
    } else if (arg === '--data') {
      loaded.dataDir = takeValue();
      cliSet.add('dataDir');
    } else if (arg === '--retention-days') {
      loaded.retentionDays = Number(takeValue());
      cliSet.add('retentionDays');
    } else if (arg === '--migrate-ttl') {
      loaded.migrateTtlSeconds = Number(takeValue());
    } else if (arg === '--coalesce') {
      // 0.1.9：所有连接都走合并推送（新客户端全量启用时用）。
      loaded.coalesce = true;
    } else if (arg === '--no-coalesce') {
      // 0.1.9：关掉合并推送（所有连接都收单条帧，测试/排障用）。
      loaded.coalesce = false;
    } else if (arg === '--registration') {
      loaded.registration = takeValue();
      cliSet.add('registration');
    } else if (arg === '--help' || arg === '-h') {
      printUsage();
      process.exit(0);
    } else {
      throw new Error(`未知参数: ${arg}（用 --help 查看用法）`);
    }
  }

  if (typeof loaded.name !== 'string' || !loaded.name.trim()) loaded.name = 'Aegis Official';
  if (typeof loaded.host !== 'string' || !loaded.host.trim()) loaded.host = '127.0.0.1';
  if (!Number.isInteger(loaded.port) || loaded.port < 0 || loaded.port > 65535) {
    throw new Error(`端口非法: ${loaded.port}`);
  }
  if (loaded.httpsPort === undefined || loaded.httpsPort === null) loaded.httpsPort = 8443;
  if (!Number.isInteger(loaded.httpsPort) || loaded.httpsPort < 0 || loaded.httpsPort > 65535) {
    throw new Error(`HTTPS 端口非法: ${loaded.httpsPort}`);
  }
  if (typeof loaded.tlsCert !== 'string' || typeof loaded.tlsKey !== 'string') {
    throw new Error('tlsCert / tlsKey 必须是字符串（PEM 路径，可留空关闭 HTTPS）');
  }
  loaded.tlsCert = loaded.tlsCert.trim();
  loaded.tlsKey = loaded.tlsKey.trim();
  if (Boolean(loaded.tlsCert) !== Boolean(loaded.tlsKey)) {
    throw new Error('tlsCert 与 tlsKey 必须同时配置（或都留空只开 HTTP）');
  }
  loaded.resolvedTlsCert = loaded.tlsCert
    ? path.resolve(SERVER_ROOT, loaded.tlsCert)
    : null;
  loaded.resolvedTlsKey = loaded.tlsKey ? path.resolve(SERVER_ROOT, loaded.tlsKey) : null;
  loaded.tlsEnabled = Boolean(loaded.resolvedTlsCert);
  if (loaded.tlsEnabled) {
    for (const file of [loaded.resolvedTlsCert, loaded.resolvedTlsKey]) {
      try {
        fs.accessSync(file, fs.constants.R_OK);
      } catch {
        throw new Error(`TLS 文件不可读: ${file}（检查路径/权限，私钥应为 600）`);
      }
    }
  }
  if (!Number.isInteger(loaded.retentionDays) || loaded.retentionDays < 0) {
    throw new Error(`retentionDays 必须是非负整数: ${loaded.retentionDays}`);
  }
  if (!['open', 'invite', 'closed'].includes(loaded.registration)) {
    throw new Error(`registration 必须是 open | invite | closed: ${loaded.registration}`);
  }
  // 0.1.6：迁移码有效期只允许 1~3600 秒（--migrate-ttl / AEGIS_MIGRATE_TTL_SECONDS 自测用）。
  if (
    !Number.isFinite(loaded.migrateTtlSeconds) ||
    loaded.migrateTtlSeconds < 1 ||
    loaded.migrateTtlSeconds > MAX_MIGRATE_TTL_SECONDS
  ) {
    throw new Error(
      `migrateTtlSeconds 必须是 1~${MAX_MIGRATE_TTL_SECONDS} 的秒数: ${loaded.migrateTtlSeconds}`,
    );
  }
  loaded.migrateTtlSeconds = Math.round(loaded.migrateTtlSeconds);
  if (loaded.memberCap === undefined || loaded.memberCap === null) loaded.memberCap = 0;
  if (!Number.isInteger(loaded.memberCap) || loaded.memberCap < 0) {
    throw new Error(`memberCap 必须是非负整数（0 = 不限）: ${loaded.memberCap}`);
  }
  if (typeof loaded.inviteCode !== 'string') {
    throw new Error(`inviteCode 必须是字符串: ${typeof loaded.inviteCode}`);
  }
  if (loaded.registration === 'invite' && !loaded.inviteCode) {
    console.warn('[aegis:config] registration=invite 但没有配置 inviteCode，注册需要先由 owner 通过 /admin/settings 设置');
  }
  // 服务器头像：config/settings 里存 avatarId，启动时校验对应附件仍存在且为图片。
  if (loaded.avatarId === undefined || loaded.avatarId === null || loaded.avatarId === '') {
    loaded.avatarId = null;
  } else if (typeof loaded.avatarId !== 'string') {
    throw new Error(`avatarId 必须是字符串或 null: ${typeof loaded.avatarId}`);
  }
  if (typeof loaded.announcementAdminPost !== 'boolean') {
    throw new Error(`announcementAdminPost 必须是布尔值: ${typeof loaded.announcementAdminPost}`);
  }
  loaded.cliSet = cliSet;
  loaded.resolvedDataDir = loaded.dataDir
    ? path.resolve(process.cwd(), String(loaded.dataDir))
    : path.join(SERVER_ROOT, 'data');
  return loaded;
}

/**
 * 应用管理端保存的运行时设置（data/settings.json）。
 * 优先级：命令行参数 > data/settings.json > config.json。损坏的设置会被忽略并告警。
 */
function applyStoredSettings() {
  let stored;
  try {
    stored = store.loadSettings();
  } catch (err) {
    console.warn(`[aegis:settings] 读取持久化设置失败，忽略: ${err && err.message ? err.message : err}`);
    return;
  }
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return;
  const cliSet = config.cliSet instanceof Set ? config.cliSet : new Set();
  const apply = (key, normalize) => {
    if (cliSet.has(key)) return;
    if (stored[key] === undefined) return;
    try {
      config[key] = normalize(stored[key]);
    } catch (err) {
      console.warn(`[aegis:settings] 忽略无效的持久化设置 ${key}: ${err && err.message ? err.message : err}`);
    }
  };
  apply('name', normalizeServerName);
  apply('memberCap', normalizeMemberCap);
  apply('registration', normalizeRegistration);
  apply('inviteCode', normalizeInviteCode);
  apply('retentionDays', normalizeRetentionDays);
  apply('avatarId', (value) => {
    if (value === null || value === '') return null;
    const upload = typeof value === 'string' ? store.getUpload(value) : null;
    if (!upload || !String(upload.mime || '').startsWith('image/')) {
      throw new Error('avatarId 对应的图片附件不存在');
    }
    return upload.id;
  });
  apply('announcementAdminPost', (value) => {
    if (typeof value !== 'boolean') throw new Error('announcementAdminPost 必须是布尔值');
    return value;
  });
  // 0.1.10：低带宽模式开关（旧 settings.json 没有该字段 → 保持默认 false）。
  apply('lowBandwidth', (value) => {
    if (typeof value !== 'boolean') throw new Error('lowBandwidth 必须是布尔值');
    return value;
  });
  // 0.1.3：关停计划（pending 到期在启动时由 refreshLifecycle 落成 closed）与紧急公告。
  apply('lifecycle', normalizeStoredLifecycle);
  apply('urgentNotice', normalizeStoredUrgentNotice);
}

async function main() {
  config = loadConfig();

  store = new Store(config.resolvedDataDir);
  store.init();

  applyStoredSettings();

  // 全服公告频道：服务器级单例，启动即确保存在（owner 未知时先建空 creator，首个用户注册后补）。
  store.ensureAnnouncementRoom(store.ownerUserId);

  // 0.1.3：启动时判一次关停状态（pending 已到期 → closed，并补一条公告）。
  refreshLifecycle();

  const removed = store.cleanupExpired(config.retentionDays);
  if (removed > 0) {
    console.log(`[aegis:retention] 启动时清理了 ${removed} 条超过 ${config.retentionDays} 天的消息`);
  }

  registerRoutes();

  const requestHandler = (req, res) => {
    handleRequest(req, res).catch((err) => {
      console.error('[aegis:http] 请求处理异常:', err);
      sendError(res, new HttpError(500, 'INTERNAL', '服务器内部错误'));
    });
  };

  const httpServer = http.createServer(requestHandler);
  // HTTP 8080 保留做过渡/兼容；配置了证书时再额外开 HTTPS（默认 8443）。
  const servers = [{ server: httpServer, scheme: 'http', port: config.port }];

  if (config.tlsEnabled) {
    const httpsServer = https.createServer(
      {
        cert: fs.readFileSync(config.resolvedTlsCert),
        key: fs.readFileSync(config.resolvedTlsKey),
      },
      requestHandler,
    );
    servers.push({ server: httpsServer, scheme: 'https', port: config.httpsPort });
  }

  // 超时设置：上传 10MB 可能慢，但也不能无限占用连接；普通请求很快。
  for (const entry of servers) {
    entry.server.requestTimeout = SERVER_REQUEST_TIMEOUT_MS;
    entry.server.headersTimeout = SERVER_HEADERS_TIMEOUT_MS;
    entry.server.keepAliveTimeout = SERVER_KEEPALIVE_TIMEOUT_MS;
    entry.server.timeout = 0; // 空闲 socket 由 keepAliveTimeout 管理
    entry.server.on('clientError', (err, socket) => {
      serverLog.warn('http_client_error', {
        code: err && err.code ? String(err.code) : null,
        message: err && err.message ? String(err.message).slice(0, 200) : '',
      });
      try {
        socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      } catch {
        // ignore
      }
    });
  }

  // 一个共享的广播/连接注册表同时服务 HTTP 与 HTTPS 的 WebSocket：协议层
  // （房间消息、presence、通话信令）只看到 `wss.connections`，无需知道连接
  // 来自哪个监听端口。
  wss = new EventEmitter();
  wss.connections = new Set();
  // 0.1.9：WS 带宽计数（帧数 + 字节数），与 HTTP 的计数合成 /admin/stats.bandwidth。
  const wsMetrics = {
    onFrame(bytes, opcode) {
      countBytesOut(bytes);
      // 只把文本数据帧算作 wsFrames（ping/pong/close 不算消息帧）。
      if (opcode === 0x1) bandwidth.wsFrames += 1;
    },
    onBytesIn(bytes) {
      countBytesIn(bytes);
    },
  };
  const wsOptions = {
    path: '/ws',
    metrics: wsMetrics,
    authorize: (_req, url) => {
      const session = sessionFromToken(url.searchParams.get('token'));
      if (!session) return null;
      return {
        user: store.getUser(session.userId),
        sessionTokenHash: session.tokenHash,
        deviceId: session.deviceId,
        // 0.1.9：WS 写操作同样受协议版本约束（见 handleWsFrame 的 426）。
        clientVersion: session.clientVersion || null,
        clientApiVersion: session.clientApiVersion || null,
      };
    },
  };
  for (const entry of servers) {
    const socketServer = attachWebSocketServer(entry.server, wsOptions);
    socketServer.on('connection', (ws, req, url) => {
      // 0.1.9：这条连接要不要合并推送（?coalesce=1 才开；--no-coalesce 强制关）。
      ws.coalesce = resolveCoalesceIntent(url);
      wss.connections.add(ws);
      ws.on('close', () => {
        clearCoalesceBuckets(ws);
        wss.connections.delete(ws);
      });
      wss.emit('connection', ws, req, url);
    });
  }
  wss.on('connection', (ws) => {
    const user = ws.context.user;
    let presenceTracked = true;
    addPresence(user.id);
    console.log(`[aegis:ws] ${user.nickname} 已连接（在线 ${wss.connections.size}）`);
    ws.on('close', () => {
      if (presenceTracked) {
        presenceTracked = false;
        removePresence(user.id);
      }
      console.log(`[aegis:ws] ${user.nickname} 已断开（在线 ${wss.connections.size}）`);
    });
    ws.on('message', (text) => {
      handleWsFrame(ws, text).catch((err) => handleWsError(ws, err));
    });
  });

  await Promise.all(
    servers.map(
      (entry) =>
        new Promise((resolve, reject) => {
          const onError = (err) => {
            entry.server.off('listening', onListening);
            reject(err);
          };
          const onListening = () => {
            entry.server.off('error', onError);
            resolve();
          };
          entry.server.once('error', onError);
          entry.server.once('listening', onListening);
          entry.server.listen(entry.port, config.host);
        }),
    ),
  );

  console.log(`Aegis Server "${config.name}" 已启动`);
  for (const entry of servers) {
    const address = entry.server.address();
    const port = address && typeof address === 'object' ? address.port : entry.port;
    console.log(`listening on ${entry.scheme}://${config.host}:${port}`);
  }
  if (config.tlsEnabled) {
    console.log(`[aegis:tls] HTTPS 已启用，证书: ${config.resolvedTlsCert}`);
  } else {
    console.log('[aegis:tls] 未配置证书（tlsCert/tlsKey 为空），仅提供明文 HTTP；生产请启用 HTTPS');
  }
  console.log(`data dir: ${config.resolvedDataDir}`);
  console.log(
    `retentionDays: ${config.retentionDays} (0 = 永久), registration: ${config.registration}, memberCap: ${config.memberCap > 0 ? config.memberCap : '不限'}`,
  );
  console.log(
    `lifecycle: ${config.lifecycle.state}${isServerClosed() ? '（已关停：只读，写操作 403 SERVER_CLOSED）' : ''}${
      config.urgentNotice && activeUrgentNotice() ? '，紧急公告生效中' : ''
    }`,
  );
  serverLog.info('server_started', {
    version: APP_VERSION,
    apiVersion: API_VERSION,
    tls: Boolean(config.tlsEnabled),
    dataDir: config.resolvedDataDir,
    retentionDays: config.retentionDays,
    registration: config.registration,
    memberCap: config.memberCap,
  });

  const retentionTimer = setInterval(() => {
    try {
      const count = store.cleanupExpired(config.retentionDays);
      if (count > 0) {
        console.log(`[aegis:retention] 定时清理了 ${count} 条过期消息`);
        serverLog.info('retention_cleanup', { removed: count, retentionDays: config.retentionDays });
      }
    } catch (err) {
      console.error('[aegis:retention] 清理失败:', err);
      serverLog.error('retention_failed', { message: err && err.message ? err.message : '' });
    }
  }, 60 * 1000);
  retentionTimer.unref();

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[aegis] 收到 ${signal}，正在关闭…`);
    serverLog.info('server_shutdown', { signal });
    clearInterval(retentionTimer);
    for (const ws of wss.connections) ws.close(1001, 'server shutdown');
    let closedServers = 0;
    for (const entry of servers) {
      entry.server.close(() => {
        closedServers += 1;
        if (closedServers === servers.length) process.exit(0);
      });
    }
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[aegis] 启动失败:', err && err.message ? err.message : err);
  process.exit(1);
});
