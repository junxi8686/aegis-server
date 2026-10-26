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

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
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
} from './store.mjs';
import { RingLogger } from './logger.mjs';
import { attachWebSocketServer } from './ws.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = path.resolve(__dirname, '..');

const APP_VERSION = '1.8.0';
// 版本/能力协商：apiVersion 为服务端协议版本（破兼容才升级），minClientVersion 为建议最低客户端版本。
const API_VERSION = '1.7';
const MIN_CLIENT_VERSION = '1.3';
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
];

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_TEXT_LENGTH = 8000;
const MAX_NICKNAME_LENGTH = 32;
const MAX_ROOM_NAME_LENGTH = 64;
const MAX_ROOM_DESCRIPTION_LENGTH = 500;
const MAX_VOICE_DURATION_MS = 300000;
const MIN_PASSWORD_LENGTH = 6;
const DEFAULT_MESSAGE_PAGE = 50;
const MAX_MESSAGE_PAGE = 200;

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
const MAX_KEY_EPOCH = 1000000;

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
  constructor(status, code, message, headers = null) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.headers = headers && typeof headers === 'object' ? headers : null;
  }
}

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

function sendJson(res, status, body, extraHeaders = null) {
  const data = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': data.length,
    'Cache-Control': 'no-store',
    ...(extraHeaders || {}),
  });
  res.end(data);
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
      },
    },
    err.headers || null,
  );
}

/** 直接发送二进制响应（附件下载用）。 */
function sendBuffer(res, status, data, headers = {}) {
  res.writeHead(status, {
    'Content-Length': data.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(data);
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

function normalizePassword(value) {
  if (typeof value !== 'string' || value.length < MIN_PASSWORD_LENGTH) {
    throw new HttpError(400, 'PASSWORD_TOO_SHORT', `密码至少 ${MIN_PASSWORD_LENGTH} 位`);
  }
  if (value.length > 256) {
    throw new HttpError(400, 'INVALID_PARAMETER', '密码过长');
  }
  return value;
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

/** 消息 kind：image | file | voice；缺省/null 表示普通文本消息。 */
function normalizeMessageKind(value) {
  if (value === undefined || value === null || value === '') return null;
  if (value !== 'image' && value !== 'file' && value !== 'voice') {
    throw new HttpError(400, 'INVALID_PARAMETER', 'kind 必须是 image / file / voice');
  }
  return value;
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

/** E2EE 元数据：服务器不理解内容，只做 JSON 原样存取（深拷贝 + 大小上限）。 */
function normalizeMessageEnc(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'enc 必须是对象');
  }
  let serialized;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new HttpError(400, 'INVALID_PARAMETER', 'enc 必须是可 JSON 序列化的对象');
  }
  if (serialized.length > MAX_ENC_JSON_LENGTH) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'enc 元数据过大');
  }
  return JSON.parse(serialized);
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

/** 服务器头像：必须是已上传的 image/* 附件；null/'' 表示清除。 */
function normalizeAvatarId(value) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new HttpError(400, 'INVALID_PARAMETER', 'avatarId 必须是字符串或 null');
  }
  const upload = store.getUpload(value);
  if (!upload) {
    throw new HttpError(400, 'INVALID_AVATAR', 'avatarId 对应的附件不存在');
  }
  if (!String(upload.mime || '').startsWith('image/')) {
    throw new HttpError(400, 'INVALID_AVATAR', '服务器头像必须是图片类型（image/*）');
  }
  return upload.id;
}

function avatarUrlOf(avatarId) {
  return avatarId ? `/api/v1/uploads/${avatarId}` : null;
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
  };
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
  if (!room.members.includes(user.id)) {
    throw new HttpError(403, 'NOT_MEMBER', '你不是该房间成员');
  }
}

// ---------------------------------------------------------------------------
// 房间角色 / 权限
// ---------------------------------------------------------------------------

function roomRoleOf(room, userId) {
  if (!room || !room.members.includes(userId)) return null;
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

/** 通话被叫关系：双方是好友，或至少同在一个房间。 */
function canRelayCall(fromUserId, toUserId) {
  if (store.areFriends(fromUserId, toUserId)) return true;
  return store
    .listRoomsForUser(fromUserId)
    .some((room) => room.members.includes(toUserId));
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
      deleted: Boolean(user.deletedAt),
    }));
  let name = room.name;
  if (room.kind === 'dm' && viewer) {
    const otherId = room.members.find((id) => id !== viewer.id);
    const other = otherId ? store.getUser(otherId) : null;
    if (other) name = displayNickname(other) || '账户已注销';
  }
  const creator = room.creatorId ? store.getUser(room.creatorId) : null;
  const creatorDeleted = Boolean(room.creatorDeleted) || Boolean(creator && creator.deletedAt);
  return {
    id: room.id,
    name,
    kind: room.kind,
    description: room.description || '',
    creatorId: room.creatorId ?? null,
    creatorDeleted,
    creatorName: creatorDeleted ? DELETED_USER_NAME : creator ? creator.nickname : null,
    role: viewer ? roomRoleOf(room, viewer.id) : null,
    defaultPermissions: room.defaultPermissions ? { ...room.defaultPermissions } : null,
    joinApproval: Boolean(room.joinApproval),
    members,
    createdAt: room.createdAt,
  };
}

/** GET /rooms/:id/members 的一项：id/nickname/role/online/deleted。 */
function toPublicRoomMember(room, user) {
  return {
    id: user.id,
    nickname: displayNickname(user),
    role: roomRoleOf(room, user.id),
    online: !user.deletedAt && isUserOnline(user.id),
    deleted: Boolean(user.deletedAt),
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

function toPublicMessage(message) {
  return {
    id: message.id,
    roomId: message.roomId,
    seq: message.seq,
    senderId: message.senderId,
    senderName: message.senderName,
    text: message.text,
    kind: message.kind ?? null,
    attachmentId: message.attachmentId ?? null,
    enc: message.enc ?? null,
    durationMs: message.durationMs ?? null,
    replyToId: message.replyToId ?? null,
    forwardedFrom: message.forwardedFrom ?? null,
    pinned: Boolean(message.pinned),
    editedAt: message.editedAt ?? null,
    deletedAt: message.deletedAt ?? null,
    deletedFor: Array.isArray(message.deletedFor) ? [...message.deletedFor] : [],
    createdAt: message.createdAt,
    clientMsgId: message.clientMsgId ?? null,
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

function createMessage(room, user, input = {}, trustedForward = false) {
  assertSenderNotBlocked(room, user);
  requirePermission(
    room,
    user,
    'sendMessages',
    room.kind === 'channel' ? '当前频道仅管理员可发言' : '你没有发言权限',
  );
  const kind = normalizeMessageKind(input.kind);
  const attachmentId = normalizeAttachmentId(input.attachmentId);
  const enc = normalizeMessageEnc(input.enc) ?? null;
  // 语音消息：客户端必须带 durationMs（0~300000），服务器只存不解释。
  let durationMs = null;
  if (input.durationMs !== undefined && input.durationMs !== null) {
    durationMs = normalizeDurationMs(input.durationMs);
  }
  if (kind === 'voice' && durationMs === null) {
    throw new HttpError(400, 'INVALID_PARAMETER', '语音消息需要 durationMs（0~300000 毫秒）');
  }
  // 带附件/语音的消息允许空 text（纯图片/文件/语音）；普通消息仍然必须非空。
  const text = normalizeText(input.text, Boolean(kind || attachmentId));
  const clientMsgId = normalizeClientMsgId(input.clientMsgId);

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

  const box = store.messagesBox(room.id);
  const message = {
    id: newId('m'),
    roomId: room.id,
    seq: box.lastSeq + 1,
    senderId: user.id,
    senderName: user.nickname,
    text,
    kind,
    attachmentId,
    enc,
    durationMs,
    replyToId,
    forwardedFrom,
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

function editMessage(user, messageId, input) {
  const patch = typeof input === 'string' ? { text: input } : input || {};
  const ref = requireMessage(messageId);
  const room = requireRoom(ref.roomId);
  requireMembership(room, user);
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
  const hasAttachment = Boolean(message.kind || message.attachmentId);
  message.text = normalizeText(patch.text, hasAttachment);
  if (patch.enc !== undefined) message.enc = normalizeMessageEnc(patch.enc);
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
  const ref = requireMessage(messageId);
  const sourceRoom = requireRoom(ref.roomId);
  requireMembership(sourceRoom, user);
  if (!isVisible(ref.message, user.id)) {
    throw new HttpError(404, 'MESSAGE_NOT_FOUND', '消息不存在');
  }
  // 转发复制文本与附件引用；enc 不复制（密文与房间/epoch 绑定，客户端应重新加密）。
  const forwardInput = {
    text: ref.message.text,
    forwardedFrom: ref.message.senderName,
  };
  if (ref.message.kind) forwardInput.kind = ref.message.kind;
  if (ref.message.attachmentId) forwardInput.attachmentId = ref.message.attachmentId;
  if (ref.message.durationMs !== undefined && ref.message.durationMs !== null) {
    forwardInput.durationMs = ref.message.durationMs;
  }
  const { message } = createMessage(targetRoom, user, forwardInput, true);
  broadcastRoom(targetRoom.id, { t: 'message', message: toPublicMessage(message) });
  return message;
}

function listMessages(room, user, afterSeq, limit) {
  const box = store.messagesBox(room.id);
  const messages = box.messages
    .filter((message) => message.seq > afterSeq && isVisible(message, user.id))
    .sort((a, b) => a.seq - b.seq)
    .slice(0, limit)
    .map(toPublicMessage);
  return { messages, lastSeq: box.lastSeq };
}

function listPinnedMessages(room, user) {
  return store
    .messagesBox(room.id)
    .messages.filter((message) => message.pinned && isVisible(message, user.id))
    .sort((a, b) => a.seq - b.seq)
    .map(toPublicMessage);
}

/** 记录已读（只增不减）并广播 read 事件；返回实际生效的 lastSeq。 */
function recordRoomRead(room, user, rawLastSeq) {
  const lastSeq = parseReadLastSeq(rawLastSeq);
  const effective = store.setRoomRead(room.id, user.id, lastSeq);
  broadcastRoom(room.id, {
    t: 'read',
    roomId: room.id,
    userId: user.id,
    lastSeq: effective,
  });
  return effective;
}

/** 房间成员快照（用于 /members 与 WS members 广播）。 */
function publicRoomMembers(room) {
  return room.members
    .map((id) => store.getUser(id))
    .filter(Boolean)
    .map((user) => ({ id: user.id, nickname: user.nickname }));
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

function broadcastRoom(roomId, payload) {
  if (!wss) return;
  const room = store.getRoom(roomId);
  if (!room) return;
  const text = JSON.stringify(payload);
  for (const ws of wss.connections) {
    const user = ws.context && ws.context.user;
    if (!user) continue;
    if (!room.members.includes(user.id)) continue;
    try {
      ws.sendText(text);
    } catch {
      // 单条连接发送失败不影响其他人
    }
  }
}

/** 向所有在线连接广播（presence 用）。 */
function broadcastToAll(payload) {
  if (!wss) return;
  const text = JSON.stringify(payload);
  for (const ws of wss.connections) {
    try {
      ws.sendText(text);
    } catch {
      // 忽略单条连接失败
    }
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

  switch (frame.t) {
    case 'ping':
      ws.sendJson({ t: 'pong', ts: nowIso() });
      return;
    case 'send': {
      const room = requireRoom(frame.roomId ?? frame.room);
      requireMembership(room, user);
      const { message, created } = createMessage(room, user, frame);
      if (created) broadcastRoom(room.id, { t: 'message', message: toPublicMessage(message) });
      return;
    }
    case 'edit': {
      editMessage(user, frame.messageId ?? frame.id, { text: frame.text, enc: frame.enc });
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
      recordRoomRead(room, user, frame.lastSeq);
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
    default:
      throw new HttpError(400, 'UNKNOWN_FRAME_TYPE', `未知帧类型: ${String(frame.t)}`);
  }
}

function handleWsError(ws, err) {
  if (err instanceof HttpError) {
    serverLog.warn('ws_frame_rejected', { code: err.code, message: err.message });
    ws.sendJson({ t: 'error', code: err.code, message: err.message });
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
  if (raw === null || raw === undefined || raw === '') return DEFAULT_MESSAGE_PAGE;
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
    messages: store.totalMessages(),
    storageBytes: store.storageBytes(),
    retentionDays: config.retentionDays,
    onlineUsers: onlineIds.length,
    onlineList,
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

function registerRoutes() {
  route('GET', '/api/v1/server/info', () => ({
    // 旧字段保持不动（1.3/1.4 客户端兼容）；新增字段只增不删。
    name: config.name,
    version: APP_VERSION,
    retentionDays: config.retentionDays,
    registration: config.registration,
    apiVersion: API_VERSION,
    minClientVersion: MIN_CLIENT_VERSION,
    features: [...SERVER_FEATURES],
    avatarId: config.avatarId || null,
    avatarUrl: avatarUrlOf(config.avatarId),
  }));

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
    const token = store.createSession(user.id, { deviceId, deviceName });
    return { token, user: toPublicUser(user), device: { id: deviceId, name: deviceName } };
  });

  route('POST', '/api/v1/auth/login', async ({ body }) => {
    if (typeof body.nickname !== 'string' || typeof body.password !== 'string') {
      throw new HttpError(400, 'INVALID_PARAMETER', '需要 nickname 和 password');
    }
    const user = store.findUserByNickname(body.nickname.trim());
    // 已注销账号不能再登录；对外与密码错误同一响应，避免探测注销状态。
    if (!user || user.deletedAt) throw new HttpError(401, 'AUTH_FAILED', '昵称或密码错误');
    const ok = await verifyPassword(body.password, user.passwordHash);
    if (!ok) throw new HttpError(401, 'AUTH_FAILED', '昵称或密码错误');
    const deviceId = normalizeDeviceId(body.deviceId) || newId('d');
    const deviceName = normalizeDeviceName(body.deviceName) || '未命名设备';
    const token = store.createSession(user.id, { deviceId, deviceName });
    return { token, user: toPublicUser(user), device: { id: deviceId, name: deviceName } };
  });

  route('GET', '/api/v1/rooms', ({ req }) => {
    const user = requireAuth(req);
    return store
      .listRoomsForUser(user.id)
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
      .map((room) => toPublicRoom(room, user));
  });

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
    const user = requireAuth(req);
    if (typeof body.nickname !== 'string' || !body.nickname.trim()) {
      throw new HttpError(400, 'INVALID_PARAMETER', '需要 nickname');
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

  // ---- 房间信息 / 删除 ---------------------------------------------------

  route('PATCH', '/api/v1/rooms/:id', ({ req, params, body }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    assertNotDmRoom(room, '修改房间信息');
    requireRoomAdmin(room, user);
    const patch = body || {};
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
    store.saveRooms();
    broadcastRoomUpdated(room);
    return toPublicRoom(room, user);
  });

  route('DELETE', '/api/v1/rooms/:id', ({ req, params }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    assertNotDmRoom(room, '删除房间');
    requireCreator(room, user);
    const roomId = room.id;
    broadcastRoom(roomId, { t: 'room_deleted', roomId });
    store.deleteRoom(roomId);
    return { ok: true, roomId };
  });

  route('GET', '/api/v1/rooms/:id/messages', ({ req, url, params }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    const afterSeq = parseNonNegativeInt(url.searchParams.get('afterSeq'), 0, 'afterSeq');
    const limit = parseLimit(url.searchParams.get('limit'));
    return listMessages(room, user, afterSeq, limit);
  });

  route('POST', '/api/v1/rooms/:id/messages', ({ req, params, body }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    const { message, created } = createMessage(room, user, body);
    if (created) broadcastRoom(room.id, { t: 'message', message: toPublicMessage(message) });
    return toPublicMessage(message);
  });

  route('GET', '/api/v1/rooms/:id/pinned', ({ req, params }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    return listPinnedMessages(room, user);
  });

  // ---- 已读回执 ----------------------------------------------------------

  route('POST', '/api/v1/rooms/:id/read', ({ req, params, body }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    const lastSeq = recordRoomRead(room, user, body.lastSeq);
    return { ok: true, roomId: room.id, userId: user.id, lastSeq };
  });

  route('GET', '/api/v1/rooms/:id/reads', ({ req, params }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    const reads = store.getRoomReads(room.id) || {};
    return room.members.map((memberId) => ({
      userId: memberId,
      lastSeq: Number.isInteger(reads[memberId]) ? reads[memberId] : 0,
    }));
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

  route('POST', '/api/v1/rooms/:id/members', ({ req, params, body }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    assertNotDmRoom(room, '添加成员');
    requirePermission(room, user, 'inviteUsers', '你没有邀请成员的权限');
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
    store.addRoomMember(room.id, target.id, 'member');
    broadcastMemberChange(room, { t: 'member_joined', roomId: room.id, userId: target.id });
    return toPublicRoom(room, user);
  });

  // 注意：/members/me 必须注册在 /members/:nickname 之前，否则 me 会被当成昵称。
  route('DELETE', '/api/v1/rooms/:id/members/me', ({ req, params }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    store.removeRoomMember(room.id, user.id);
    broadcastMemberChange(room, { t: 'member_left', roomId: room.id, userId: user.id });
    return { ok: true, roomId: room.id };
  });

  // 新客户端使用的显式“退出房间”接口（与 DELETE /members/me 等价）。
  route('POST', '/api/v1/rooms/:id/leave', ({ req, params }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    const role = roomRoleOf(room, user.id);
    store.removeRoomMember(room.id, user.id);
    broadcastMemberChange(room, { t: 'member_left', roomId: room.id, userId: user.id });
    return { ok: true, roomId: room.id, role };
  });

  route('DELETE', '/api/v1/rooms/:id/members/:nickname', ({ req, params }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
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

  // ---- 邀请链接 / 加入房间 / 加入审批 -------------------------------------

  route('POST', '/api/v1/rooms/:id/invite-link', ({ req, params, body }) => {
    const user = requireAuth(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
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

  // ---- 好友验证（微信式：申请 -> 接受/拒绝 -> 好友） ----------------------

  route('POST', '/api/v1/friend-requests', ({ req, body }) => {
    const { user } = requireAuthContext(req);
    if (typeof body.nickname !== 'string' || !body.nickname.trim()) {
      throw new HttpError(400, 'INVALID_PARAMETER', '需要 nickname');
    }
    const target = findActiveUserByNickname(body.nickname.trim());
    if (!target) throw new HttpError(404, 'USER_NOT_FOUND', '用户不存在');
    if (target.id === user.id) {
      throw new HttpError(400, 'INVALID_PARAMETER', '不能添加自己为好友');
    }
    const message = normalizeFriendMessage(body.message);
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
    return store.listFriends(user.id);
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
    return toPublicFriend(target, friendship, user.id);
  });

  route('DELETE', '/api/v1/friends/:nickname', ({ req, params }) => {
    const { user } = requireAuthContext(req);
    const target = findActiveUserByNickname(params.nickname);
    if (!target) throw new HttpError(404, 'USER_NOT_FOUND', '用户不存在');
    if (!store.removeFriendship(user.id, target.id)) {
      throw new HttpError(404, 'FRIEND_NOT_FOUND', '你们不是好友');
    }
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
    return { ok: true };
  });

  // ---- 昵称修改 ----------------------------------------------------------

  route('PATCH', '/api/v1/users/me', ({ req, body }) => {
    const user = requireAuth(req);
    const nickname = normalizeNickname(body.nickname);
    const existing = store.findUserByNickname(nickname);
    // 已注销用户的昵称已被释放，可以改成它。
    if (existing && existing.id !== user.id && !existing.deletedAt) {
      throw new HttpError(409, 'NICKNAME_TAKEN', '昵称已被占用');
    }
    const updated = store.renameUser(user.id, nickname);
    return toPublicUser(updated);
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
    const user = requireAuth(req);
    return toPublicMessage(editMessage(user, params.id, body));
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

  route('GET', '/api/v1/admin/stats', ({ req }) => {
    const user = requireAuth(req);
    if (user.id !== store.ownerUserId) {
      throw new HttpError(403, 'FORBIDDEN', '仅服务器创建者可查看统计');
    }
    return buildStats();
  });

  // ---- 设备管理 ----------------------------------------------------------

  route('GET', '/api/v1/devices', ({ req }) => {
    const { user, session } = requireAuthContext(req);
    return store.listDevices(user.id).map((device) => ({
      id: device.id,
      name: device.name,
      lastSeen: device.lastSeen,
      current: device.id === session.deviceId,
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
    serverLog.warn('owner_transferred', {
      fromOwnerId: user.id,
      toOwnerId: target.id,
    });
    broadcastToAll({
      t: 'server_owner_changed',
      ownerId: target.id,
      ownerNickname: target.nickname,
    });
    return { ok: true, ownerId: target.id, ownerNickname: target.nickname };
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
    return publicSettings();
  });

  // ---- E2EE 公钥 / 房间包裹密钥（服务器不解密、不解析） ------------------

  route('GET', '/api/v1/users/:nickname/publicKey', ({ req, params }) => {
    requireAuthContext(req);
    const target = findActiveUserByNickname(params.nickname);
    return { nickname: target.nickname, publicKey: target.publicKey ?? null };
  });

  // 用户公开资料：已注销账号返回 404 USER_DELETED（昵称墓碑）。
  route('GET', '/api/v1/users/:nickname', ({ req, params }) => {
    requireAuthContext(req);
    const target = findActiveUserByNickname(params.nickname);
    return { id: target.id, nickname: target.nickname, deleted: false, createdAt: target.createdAt };
  });

  route('PUT', '/api/v1/rooms/:id/keys', ({ req, params, body }) => {
    const { user } = requireAuthContext(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    const epoch = normalizeKeyEpoch(body.epoch);
    const wrapped = normalizeWrappedKeys(body.wrapped);
    const updated = store.setRoomKeys(room.id, epoch, wrapped);
    return { ok: true, epoch: updated ? updated.currentEpoch : epoch };
  });

  route('GET', '/api/v1/rooms/:id/keys', ({ req, params }) => {
    const { user } = requireAuthContext(req);
    const room = requireRoom(params.id);
    requireMembership(room, user);
    return store.getRoomKeysForUser(room.id, user.id);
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
  const startedAt = process.hrtime.bigint();
  let method = req.method || 'GET';
  let pathname = '/';
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    method = req.method || 'GET';
    pathname = url.pathname;
    const matched = matchRoute(method, pathname);
    if (!matched) {
      throw new HttpError(404, 'NOT_FOUND', `接口不存在: ${method} ${pathname}`);
    }
    // 流式上传等 rawBody 路由自己消费 req，避免公共层提前读整包。
    const body = matched.rawBody ? undefined : await readBody(req, matched.maxBodyBytes);
    const result = await matched.handler({ req, res, url, params: matched.params, body });
    if (!res.headersSent) sendJson(res, 200, result === undefined ? { ok: true } : result);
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
    ...fileConfig,
  };

  // 环境变量覆盖 config.json（部署时把证书放在 /opt/chatserver/tls，权限 600）。
  if (process.env.CHATUI_HTTPS_PORT) loaded.httpsPort = Number(process.env.CHATUI_HTTPS_PORT);
  if (process.env.CHATUI_TLS_CERT) loaded.tlsCert = process.env.CHATUI_TLS_CERT;
  if (process.env.CHATUI_TLS_KEY) loaded.tlsKey = process.env.CHATUI_TLS_KEY;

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
}

async function main() {
  config = loadConfig();

  store = new Store(config.resolvedDataDir);
  store.init();

  applyStoredSettings();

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
  const wsOptions = {
    path: '/ws',
    authorize: (_req, url) => {
      const session = sessionFromToken(url.searchParams.get('token'));
      if (!session) return null;
      return {
        user: store.getUser(session.userId),
        sessionTokenHash: session.tokenHash,
        deviceId: session.deviceId,
      };
    },
  };
  for (const entry of servers) {
    const socketServer = attachWebSocketServer(entry.server, wsOptions);
    socketServer.on('connection', (ws, req, url) => {
      wss.connections.add(ws);
      ws.on('close', () => wss.connections.delete(ws));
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
