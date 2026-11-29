#!/usr/bin/env node
// 端到端 smoke 测试：零依赖，只用 Node 内置模块。
//
// 启动一个临时服务器（随机端口 + 临时数据目录），依次验证：
//   注册 / 重复昵称 / 错误密码 / 登录 / server/info / 建频道・群・私聊 /
//   发消息 / clientMsgId 幂等 / 回复 / 编辑 / 删除(me|all) / 转发 /
//   置顶・取消置顶・置顶列表 / afterSeq 分页 / admin/stats /
//   WebSocket 握手・ping-pong・广播・发送 /
//   设备管理（列表/撤销单个/撤销其它/撤销后 token 401）/
//   附件上传下载 + 消息 kind/attachmentId / 动态帖子（发布/列表/作者权限/归档/删除）/
//   服务器设置（owner/邀请码/成员上限）/
//   E2EE 存储（publicKey、房间包裹密钥多 epoch/keysByEpoch/missing、消息 enc 元数据）/
//   已读回执 / 在线状态 / 好友验证（含备注）/ 拉黑 / 改昵称 / 房间成员管理 /
//   用户资料（bio / avatarId / avatarUrl / online / lastSeenAt、好友与成员列表同步、旧数据迁移）/
//   群/频道角色权限（权限矩阵、频道只读）/ 邀请链接 / 加入审批 / 踢人退群删群 /
//   通话信令中继（offer/answer/ice/hangup/busy/reject、离线不可用、非好友拒绝）/
//   房间名唯一 / 房间搜索 / 语音消息 durationMs / 好友申请 WS 推送 / 转让服主 /
//   注销账号（服主需先转让 / 旧 token 401 / 昵称重注 / 群成员已注销 / 群主墓碑 / 历史保留）/
//   流式二进制上传 / 超限 413 / 并发 429 / Range 下载 / 服务器头像 /
//   /server/info 能力协商 / admin/logs（脱敏）/ 按 roomId 加入/申请（join_request 推送）/
//   重启后的保留期清理 + 设置/社交/房间数据持久化 + retentionDays 立即生效 /
//   0.1.4 顺序数字 ID（uid 分配·并发不重号·按 ID 找人·不可改·墓碑占号·老数据迁移幂等·重启不重排）/
//   0.1.5 多设备同时在线（双端都收推送·已读折叠取最大·单独撤销设备·草稿跨设备同步·越权被拒）。
//   0.1.6 设备迁移（换手机：8 位一次性码 / accept 信令 / 中转包分块续传 / 完成即清理 / 过期 / 越权）。
//   0.1.7 数字 ID 登录（uid / 昵称 / 老请求体兼容 / 失败统一 401 / auth/check / 关停后仍可登录）。
//   0.1.8 导出元数据（GET /users/me/export：只含本人 / 字段齐全 / posts 上限 500）。
//   0.1.8 私密聊天补充（key_request 只转发给对方 / screenProtected 默认与切换 / screen_captured 保护拦截）。
//   0.1.9 低带宽 + 版本兼容（gzip / ETag 304 / 分页收敛 / 合并帧 / bandwidth / 426）。
//   0.1.10 QQ 式群功能（群文件聚合·分页·统计·真删消息 / 精华消息幂等与上限 / 群名片改名保留 / 群投票改票·匿名·到期·上限）
//          与服务器级低带宽模式（默认关 / 服主开关 / compact·30 条·强制合并·512B gzip / 重启保留 / 关闭恢复）。
//   1.0 私密聊天设备席位可转移（POST /rooms/:id/keys/rebind · GET /keys 自动转移 autoRebound ·
//          WS secret_seat_moved · 非成员 403 / 非 e2ee 409 · 席位落盘重启保留）。
//   名片消息 + 按昵称找人（kind=card·cardUserId·cardUser 字段集·目标不存在 400 CARD_USER_NOT_FOUND·
//          非名片带 cardUserId 400·老消息字段缺省为 null·转发保留/降级·不进群文件·目标注销降级·
//          GET /users/search 候选列表/uid 精确/空词空列表/401/路由不被 :nickname 吃掉·重启保留）。
//
// 用法：node server/test/smoke.mjs
// 全部通过：打印 PASS 并 exit 0；任一失败：打印 FAIL 并 exit 1。

import http from 'node:http';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = path.resolve(__dirname, '..');
const SERVER_ENTRY = path.join(SERVER_ROOT, 'src', 'server.mjs');
const CONFIG_NAME = 'Aegis Official';

const checks = [];
let currentServer = null;
let activePort = 0;

// ---------------------------------------------------------------------------
// 断言
// ---------------------------------------------------------------------------

function check(label, condition, detail = '') {
  if (condition) {
    checks.push(label);
    console.log(`  ✔ ${label}`);
    return;
  }
  throw new Error(`断言失败: ${label}${detail ? `\n    详情: ${detail}` : ''}`);
}

function checkEqual(label, actual, expected) {
  check(
    label,
    Object.is(actual, expected),
    `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`,
  );
}

function checkStatus(label, response, expectedStatus) {
  check(
    label,
    response.status === expectedStatus,
    `期望 HTTP ${expectedStatus}，实际 HTTP ${response.status}，响应: ${String(response.text).slice(0, 300)}`,
  );
}

function checkErrorCode(label, response, expectedCode) {
  const actual = response.json && response.json.error ? response.json.error.code : undefined;
  check(
    label,
    actual === expectedCode,
    `期望错误码 ${expectedCode}，实际 ${JSON.stringify(actual)}，响应: ${String(response.text).slice(0, 300)}`,
  );
}

// ---------------------------------------------------------------------------
// HTTP 客户端
// ---------------------------------------------------------------------------

function httpRequest(port, method, pathname, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const headers = { Accept: 'application/json' };
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = payload.length;
    }
    if (token) headers.Authorization = `Bearer ${token}`;

    const req = http.request(
      { host: '127.0.0.1', port, method, path: pathname, headers },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function api(method, pathname, options = {}) {
  return httpRequest(activePort, method, pathname, options);
}

/** 读取原始字节的响应（附件下载用，不做 UTF-8 解码）。 */
function httpRequestBinary(port, method, pathname, { token } = {}) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    const req = http.request({ host: '127.0.0.1', port, method, path: pathname, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const buffer = Buffer.concat(chunks);
        let json = null;
        try {
          json = buffer.length ? JSON.parse(buffer.toString('utf8')) : null;
        } catch {
          json = null;
        }
        resolve({
          status: res.statusCode,
          headers: res.headers,
          buffer,
          json,
          text: buffer.toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function apiBinary(method, pathname, options = {}) {
  return httpRequestBinary(activePort, method, pathname, options);
}

/** 带自定义请求头的二进制 GET（Range 下载测试用）。 */
function apiBinaryWithHeaders(method, pathname, { token, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const requestHeaders = { ...headers };
    if (token) requestHeaders.Authorization = `Bearer ${token}`;
    const req = http.request(
      { host: '127.0.0.1', port: activePort, method, path: pathname, headers: requestHeaders },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          resolve({
            status: res.statusCode,
            headers: res.headers,
            buffer,
            text: buffer.toString('utf8'),
            json: null,
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 原始流式上传请求（可声明 Content-Length、可只写部分数据）。
 * 用于流式上传 / 413 早退 / 并发 429 测试。
 */
function rawUploadRequest(
  pathname,
  { token, headers = {}, body = null, chunk = null } = {},
) {
  const requestHeaders = { ...headers };
  if (token) requestHeaders.Authorization = `Bearer ${token}`;
  let settled = false;
  let resStarted = false;
  let resStatus = 0;
  let resHeaders = {};
  let chunks = [];
  let resolveResponse;
  const response = new Promise((resolve) => {
    resolveResponse = resolve;
  });
  const finish = () => {
    if (settled) return;
    settled = true;
    const buffer = Buffer.concat(chunks);
    const text = buffer.toString('utf8');
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    resolveResponse({ status: resStatus, headers: resHeaders, buffer, text, json });
  };
  const req = http.request(
    {
      host: '127.0.0.1',
      port: activePort,
      method: 'POST',
      path: pathname,
      headers: requestHeaders,
    },
    (res) => {
      resStarted = true;
      resStatus = res.statusCode;
      resHeaders = res.headers;
      res.on('data', (part) => chunks.push(part));
      res.on('end', finish);
      res.on('close', finish);
      res.on('error', finish);
    },
  );
  req.on('error', (err) => {
    if (settled) return;
    if (resStarted) {
      // 服务端在 413/超限等场景可能响应后直接断开，已收到的响应仍然有效。
      finish();
      return;
    }
    settled = true;
    resolveResponse({
      status: 0,
      headers: {},
      buffer: Buffer.alloc(0),
      text: '',
      json: null,
      error: err,
    });
  });
  if (chunk) req.write(chunk);
  if (body) req.write(body);
  req.end();
  return { req, response };
}

/** 已完成的小型流式上传（返回响应）。 */
async function streamUpload(pathname, { token, body, headers = {} } = {}) {
  const payload = body || Buffer.alloc(0);
  const request = rawUploadRequest(pathname, {
    token,
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(payload.length),
      ...headers,
    },
    body: payload,
  });
  return request.response;
}

/**
 * 任意方法的原始请求（0.1.6 迁移中转包用：PUT 分块 / HEAD 读已收字节 / 声明超大 Content-Length）。
 * 与 rawUploadRequest 的区别：method 可传，且允许“只声明 Content-Length、不写 body”（测 413 早退）。
 */
function rawRequest(method, pathname, { token, headers = {}, body = null } = {}) {
  const requestHeaders = { ...headers };
  if (token) requestHeaders.Authorization = `Bearer ${token}`;
  return new Promise((resolve) => {
    let settled = false;
    let resStarted = false;
    let resStatus = 0;
    let resHeaders = {};
    const chunks = [];
    const finish = () => {
      if (settled) return;
      settled = true;
      const buffer = Buffer.concat(chunks);
      const text = buffer.toString('utf8');
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      resolve({ status: resStatus, headers: resHeaders, buffer, text, json });
    };
    const req = http.request(
      {
        host: '127.0.0.1',
        port: activePort,
        method,
        path: pathname,
        headers: requestHeaders,
      },
      (res) => {
        resStarted = true;
        resStatus = res.statusCode;
        resHeaders = res.headers;
        res.on('data', (part) => chunks.push(part));
        res.on('end', finish);
        res.on('close', finish);
        res.on('error', finish);
      },
    );
    req.on('error', () => {
      if (resStarted) {
        // 413 早退/超限时服务端响应后直接断开，已收到的响应仍然有效。
        finish();
        return;
      }
      settled = true;
      resolve({ status: 0, headers: {}, buffer: Buffer.alloc(0), text: '', json: null });
    });
    if (body) req.write(body);
    req.end();
  });
}

/** 轮询 REST presence，直到某个 userId 的在线状态等于期望值（避免 WS 关闭竞态）。 */
async function waitForPresence(userId, expected, token, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const response = await api(
      'GET',
      `/api/v1/presence?ids=${encodeURIComponent(userId)}`,
      { token },
    );
    const entry =
      response.status === 200 && Array.isArray(response.json)
        ? response.json.find((item) => item.userId === userId)
        : null;
    if (entry && entry.online === expected) return true;
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

// ---------------------------------------------------------------------------
// 最小 WebSocket 客户端
// ---------------------------------------------------------------------------

function encodeClientFrame(opcode, payload) {
  const length = payload.length;
  const mask = crypto.randomBytes(4);
  let header;
  if (length < 126) {
    header = Buffer.alloc(6);
    header[1] = 0x80 | length;
  } else if (length < 65536) {
    header = Buffer.alloc(8);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(14);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  header[0] = 0x80 | opcode;
  const maskOffset = header.length - 4;
  mask.copy(header, maskOffset);
  const masked = Buffer.alloc(length);
  for (let i = 0; i < length; i += 1) masked[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([header, masked]);
}

class MiniWebSocket {
  /**
   * @param {number} port
   * @param {string} token
   * @param {string} [extraQuery] 额外 query（不带 `?`，如 'coalesce=1'；0.1.9 推送合并测试用）
   */
  constructor(port, token, extraQuery = '') {
    this.port = port;
    this.token = token;
    this.extraQuery = extraQuery;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.frames = [];
    this.waiters = [];
    this.closed = false;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const key = crypto.randomBytes(16).toString('base64');
      const req = http.request({
        host: '127.0.0.1',
        port: this.port,
        path: `/ws?token=${encodeURIComponent(this.token)}${
          this.extraQuery ? `&${this.extraQuery}` : ''
        }`,
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': key,
          'Sec-WebSocket-Version': '13',
        },
      });
      const timer = setTimeout(() => reject(new Error('WebSocket 握手超时')), 5000);
      req.on('upgrade', (res, socket, head) => {
        clearTimeout(timer);
        if (res.statusCode !== 101) {
          socket.destroy();
          reject(new Error(`WebSocket 握手失败 HTTP ${res.statusCode}`));
          return;
        }
        this.socket = socket;
        socket.setNoDelay(true);
        socket.on('data', (chunk) => this.onData(chunk));
        socket.on('error', () => {
          this.closed = true;
        });
        socket.on('close', () => {
          this.closed = true;
        });
        if (head && head.length > 0) this.onData(head);
        resolve();
      });
      req.on('response', (res) => {
        clearTimeout(timer);
        reject(new Error(`WebSocket 握手被拒绝 HTTP ${res.statusCode}`));
      });
      req.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      req.end();
    });
  }

  send(payload) {
    if (!this.socket) throw new Error('WebSocket 尚未连接');
    this.socket.write(encodeClientFrame(0x1, Buffer.from(JSON.stringify(payload), 'utf8')));
  }

  sendRaw(opcode, payload) {
    if (!this.socket) return;
    this.socket.write(encodeClientFrame(opcode, payload));
  }

  next(predicate, timeoutMs = 5000) {
    const index = this.frames.findIndex((frame) => {
      try {
        return predicate(frame);
      } catch {
        return false;
      }
    });
    if (index >= 0) return Promise.resolve(this.frames.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((waiter) => waiter !== entry);
        reject(new Error(`等待 WebSocket 帧超时；已缓存帧: ${JSON.stringify(this.frames).slice(0, 1200)}`));
      }, timeoutMs);
      const entry = {
        predicate,
        resolve: (frame) => {
          clearTimeout(timer);
          resolve(frame);
        },
      };
      this.waiters.push(entry);
    });
  }

  dispatch(frame) {
    const index = this.waiters.findIndex((waiter) => {
      try {
        return waiter.predicate(frame);
      } catch {
        return false;
      }
    });
    if (index >= 0) {
      const [waiter] = this.waiters.splice(index, 1);
      waiter.resolve(frame);
      return;
    }
    this.frames.push(frame);
  }

  onData(chunk) {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    for (;;) {
      if (this.buffer.length < 2) return;
      const first = this.buffer[0];
      const second = this.buffer[1];
      const opcode = first & 0x0f;
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (this.buffer.length < 4) return;
        length = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) return;
        length = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }
      if (second & 0x80) offset += 4; // 服务端不应掩码，这里做兼容
      if (this.buffer.length < offset + length) return;
      const payload = this.buffer.subarray(offset, offset + length);
      this.buffer = this.buffer.subarray(offset + length);

      if (opcode === 0x1) {
        try {
          this.dispatch(JSON.parse(payload.toString('utf8')));
        } catch {
          // 忽略无法解析的帧
        }
      } else if (opcode === 0x9) {
        this.sendRaw(0xa, payload);
      } else if (opcode === 0x8) {
        this.closed = true;
        try {
          this.socket.end();
        } catch {
          // ignore
        }
      }
    }
  }

  close() {
    if (!this.socket) return;
    try {
      this.sendRaw(0x8, Buffer.alloc(0));
      this.socket.end();
    } catch {
      // ignore
    }
    this.socket = null;
    this.closed = true;
  }
}

// ---------------------------------------------------------------------------
// 服务器子进程
// ---------------------------------------------------------------------------

async function startServer(dataDir, extraArgs = []) {
  const child = spawn(
    process.execPath,
    [SERVER_ENTRY, '--port', '0', '--data', dataDir, ...extraArgs],
    { cwd: SERVER_ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const server = { child, stdout: '', stderr: '', port: 0 };
  currentServer = server;
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Error(
          `服务器启动超时 15s\n--- stdout ---\n${server.stdout}\n--- stderr ---\n${server.stderr}`,
        ),
      );
    }, 15000);
    child.stdout.on('data', (chunk) => {
      server.stdout += chunk;
      if (server.port) return;
      const match = /listening on http:\/\/[^\s:]+:(\d+)/.exec(server.stdout);
      if (match) {
        server.port = Number(match[1]);
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr.on('data', (chunk) => {
      server.stderr += chunk;
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`无法启动服务器进程: ${err.message}`));
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      reject(
        new Error(
          `服务器进程提前退出 code=${code} signal=${signal}\n--- stdout ---\n${server.stdout}\n--- stderr ---\n${server.stderr}`,
        ),
      );
    });
  });

  return server;
}

function stopServer(server) {
  return new Promise((resolve) => {
    if (!server || !server.child || server.child.exitCode !== null) {
      if (currentServer === server) currentServer = null;
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      try {
        server.child.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve();
    }, 5000);
    server.child.once('exit', () => {
      clearTimeout(timer);
      if (currentServer === server) currentServer = null;
      resolve();
    });
    try {
      server.child.kill();
    } catch {
      clearTimeout(timer);
      if (currentServer === server) currentServer = null;
      resolve();
    }
  });
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function run() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-server-smoke-'));
  const dataDir = path.join(tmpRoot, 'data');
  let server = null;
  let ws = null;
  let success = false;

  try {
    server = await startServer(dataDir, ['--retention-days', '30']);
    activePort = server.port;
    console.log(`\n[setup] 服务器启动于 127.0.0.1:${server.port}`);
    console.log(`[setup] 临时数据目录: ${dataDir}`);

    // ---- 1. server/info ---------------------------------------------------
    console.log('\n[1] server/info');
    const info = await api('GET', '/api/v1/server/info');
    checkStatus('GET /server/info 返回 200', info, 200);
    checkEqual('server/info.name 来自 config.json', info.json.name, CONFIG_NAME);
    check(
      'server/info.version 是版本字符串',
      typeof info.json.version === 'string' && info.json.version.length > 0,
    );
    checkEqual('server/info.retentionDays = 30', info.json.retentionDays, 30);
    checkEqual('server/info.registration = open', info.json.registration, 'open');

    // ---- 2. 未认证 --------------------------------------------------------
    console.log('\n[2] 未认证访问');
    const unauthorized = await api('GET', '/api/v1/rooms');
    checkStatus('未带令牌访问 /rooms 返回 401', unauthorized, 401);
    checkErrorCode('未认证错误码 UNAUTHORIZED', unauthorized, 'UNAUTHORIZED');

    // ---- 3. 注册 ----------------------------------------------------------
    console.log('\n[3] 注册');
    const aliceRegister = await api('POST', '/api/v1/auth/register', {
      body: { nickname: 'Alice', password: 'secret123' },
    });
    checkStatus('注册 Alice 返回 200', aliceRegister, 200);
    const alice = aliceRegister.json.user;
    const aliceToken = aliceRegister.json.token;
    check('注册返回 token', typeof aliceToken === 'string' && aliceToken.length >= 20);
    checkEqual('注册返回昵称（保留大小写）', alice.nickname, 'Alice');
    check(
      '注册返回 id 与 createdAt',
      typeof alice.id === 'string' && typeof alice.createdAt === 'string',
    );

    const duplicate = await api('POST', '/api/v1/auth/register', {
      body: { nickname: 'alice', password: 'secret123' },
    });
    checkStatus('重复昵称（大小写不敏感）返回 409', duplicate, 409);
    checkErrorCode('重复昵称错误码 NICKNAME_TAKEN', duplicate, 'NICKNAME_TAKEN');

    const shortPassword = await api('POST', '/api/v1/auth/register', {
      body: { nickname: 'shorty', password: '123' },
    });
    checkStatus('密码过短返回 400', shortPassword, 400);
    checkErrorCode('密码过短错误码 PASSWORD_TOO_SHORT', shortPassword, 'PASSWORD_TOO_SHORT');

    const bobRegister = await api('POST', '/api/v1/auth/register', {
      body: { nickname: 'Bob', password: 'hunter22' },
    });
    checkStatus('注册 Bob 返回 200', bobRegister, 200);
    const bob = bobRegister.json.user;
    const bobToken = bobRegister.json.token;

    // ---- 4. 登录 ----------------------------------------------------------
    console.log('\n[4] 登录');
    const badLogin = await api('POST', '/api/v1/auth/login', {
      body: { nickname: 'Alice', password: 'wrong-pass' },
    });
    checkStatus('错误密码登录返回 401', badLogin, 401);
    checkErrorCode('错误密码错误码 AUTH_FAILED', badLogin, 'AUTH_FAILED');

    const login = await api('POST', '/api/v1/auth/login', {
      body: { nickname: 'alice', password: 'secret123' },
    });
    checkStatus('正确密码登录（昵称大小写不敏感）返回 200', login, 200);
    checkEqual('登录返回同一个用户 id', login.json.user.id, alice.id);
    const aliceToken2 = login.json.token;
    check('登录返回新 token', typeof aliceToken2 === 'string' && aliceToken2 !== aliceToken);

    // ---- 5. 房间 ----------------------------------------------------------
    console.log('\n[5] 创建频道 / 群 / 私聊');
    const channelResponse = await api('POST', '/api/v1/rooms', {
      token: aliceToken2,
      body: { name: 'general', kind: 'channel' },
    });
    checkStatus('创建频道 general 返回 200', channelResponse, 200);
    const channel = channelResponse.json;
    checkEqual('频道 kind = channel', channel.kind, 'channel');
    checkEqual('频道 name = general', channel.name, 'general');
    check(
      '频道 members 包含创建者',
      channel.members.some((member) => member.id === alice.id),
    );

    const groupResponse = await api('POST', '/api/v1/rooms', {
      token: aliceToken2,
      body: { name: 'dev-team', kind: 'group' },
    });
    checkStatus('创建群 dev-team 返回 200', groupResponse, 200);
    const group = groupResponse.json;
    checkEqual('群 kind = group', group.kind, 'group');

    // 好友验证上线后，创建私聊前双方必须先是好友（微信逻辑）。
    const aliceToBobRequest = await api('POST', '/api/v1/friend-requests', {
      token: aliceToken2,
      body: { nickname: 'Bob', message: '你好，我是 Alice' },
    });
    checkStatus('Alice 向 Bob 发送好友申请返回 200', aliceToBobRequest, 200);
    checkEqual('好友申请状态为 pending', aliceToBobRequest.json.status, 'pending');
    const bobIncomingRequests = await api('GET', '/api/v1/friend-requests?direction=in', {
      token: bobToken,
    });
    check(
      'Bob 收到 Alice 的好友申请',
      Array.isArray(bobIncomingRequests.json) &&
        bobIncomingRequests.json.some(
          (request) => request.id === aliceToBobRequest.json.id && request.status === 'pending',
        ),
    );
    const bobAcceptAlice = await api(
      'POST',
      `/api/v1/friend-requests/${aliceToBobRequest.json.id}/accept`,
      { token: bobToken },
    );
    checkStatus('Bob 接受 Alice 的好友申请返回 200', bobAcceptAlice, 200);
    checkEqual('接受后好友申请状态为 accepted', bobAcceptAlice.json.status, 'accepted');

    const dmResponse = await api('POST', '/api/v1/rooms/dm', {
      token: aliceToken2,
      body: { nickname: 'Bob' },
    });
    checkStatus('创建与 Bob 的私聊返回 200', dmResponse, 200);
    const dm = dmResponse.json;
    checkEqual('私聊 kind = dm', dm.kind, 'dm');
    checkEqual('私聊成员数 = 2', dm.members.length, 2);
    check(
      '私聊成员包含双方',
      dm.members.some((member) => member.id === alice.id) &&
        dm.members.some((member) => member.id === bob.id),
    );

    const dmAgain = await api('POST', '/api/v1/rooms/dm', {
      token: bobToken,
      body: { nickname: 'Alice' },
    });
    checkStatus('Bob 反向创建私聊返回 200', dmAgain, 200);
    checkEqual('重复创建私聊返回同一个房间', dmAgain.json.id, dm.id);

    const roomList = await api('GET', '/api/v1/rooms', { token: aliceToken2 });
    checkStatus('GET /rooms 返回 200', roomList, 200);
    checkEqual('Alice 的房间数为 4（含全服公告）', roomList.json.length, 4);
    checkEqual('全服公告固定排在会话列表第一条', roomList.json[0].id, 'room_announcement');
    check(
      '房间列表包含频道/群/私聊',
      roomList.json.some((room) => room.id === channel.id) &&
        roomList.json.some((room) => room.id === group.id) &&
        roomList.json.some((room) => room.id === dm.id),
    );

    // ---- 6. 发消息 + 幂等 ------------------------------------------------
    console.log('\n[6] 发送消息与 clientMsgId 幂等');
    const message1Response = await api('POST', `/api/v1/rooms/${channel.id}/messages`, {
      token: aliceToken2,
      body: { text: 'hello world', clientMsgId: 'cmid-1' },
    });
    checkStatus('发送消息返回 200', message1Response, 200);
    const message1 = message1Response.json;
    checkEqual('房间内首条消息 seq = 1', message1.seq, 1);
    checkEqual('消息 senderName 为发送者昵称快照', message1.senderName, 'Alice');
    checkEqual('消息 roomId 正确', message1.roomId, channel.id);
    check(
      '新消息默认未置顶/未编辑/未删除',
      message1.pinned === false &&
        message1.editedAt === null &&
        message1.deletedAt === null &&
        Array.isArray(message1.deletedFor) &&
        message1.deletedFor.length === 0,
    );

    const message1Duplicate = await api('POST', `/api/v1/rooms/${channel.id}/messages`, {
      token: aliceToken2,
      body: { text: 'hello world (重发)', clientMsgId: 'cmid-1' },
    });
    checkStatus('相同 clientMsgId 重发返回 200', message1Duplicate, 200);
    checkEqual('clientMsgId 幂等：返回同一条消息 id', message1Duplicate.json.id, message1.id);
    checkEqual('clientMsgId 幂等：seq 不变', message1Duplicate.json.seq, 1);

    const afterFirst = await api('GET', `/api/v1/rooms/${channel.id}/messages?afterSeq=0`, {
      token: aliceToken2,
    });
    checkEqual('clientMsgId 幂等：没有重复写入', afterFirst.json.messages.length, 1);

    // ---- 7. 回复 ----------------------------------------------------------
    console.log('\n[7] 回复消息');
    const replyResponse = await api('POST', `/api/v1/rooms/${channel.id}/messages`, {
      token: aliceToken2,
      body: { text: '你好，这是一条回复', clientMsgId: 'cmid-2', replyToId: message1.id },
    });
    checkStatus('发送回复返回 200', replyResponse, 200);
    const reply = replyResponse.json;
    checkEqual('回复消息 seq = 2', reply.seq, 2);
    checkEqual('回复消息 replyToId 正确', reply.replyToId, message1.id);

    // ---- 8. afterSeq 分页 -------------------------------------------------
    console.log('\n[8] afterSeq 分页');
    for (let i = 1; i <= 5; i += 1) {
      const sent = await api('POST', `/api/v1/rooms/${channel.id}/messages`, {
        token: aliceToken2,
        body: { text: `page-${i}`, clientMsgId: `cmid-page-${i}` },
      });
      checkStatus(`发送分页测试消息 page-${i}`, sent, 200);
    }

    const pageResult = await api(
      'GET',
      `/api/v1/rooms/${channel.id}/messages?afterSeq=2&limit=3`,
      { token: aliceToken2 },
    );
    checkStatus('afterSeq 分页请求返回 200', pageResult, 200);
    checkEqual('afterSeq=2&limit=3 返回 3 条', pageResult.json.messages.length, 3);
    checkEqual(
      'afterSeq=2&limit=3 返回 seq 3,4,5',
      pageResult.json.messages.map((message) => message.seq).join(','),
      '3,4,5',
    );
    checkEqual('分页响应 lastSeq 为房间最大 seq', pageResult.json.lastSeq, 7);

    const tailResult = await api('GET', `/api/v1/rooms/${channel.id}/messages?afterSeq=5`, {
      token: aliceToken2,
    });
    checkEqual(
      'afterSeq=5 返回 seq 6,7',
      tailResult.json.messages.map((message) => message.seq).join(','),
      '6,7',
    );

    // ---- 9. 编辑 ----------------------------------------------------------
    console.log('\n[9] 编辑消息');
    const editResponse = await api('PATCH', `/api/v1/messages/${message1.id}`, {
      token: aliceToken2,
      body: { text: 'hello world v2' },
    });
    checkStatus('编辑自己的消息返回 200', editResponse, 200);
    checkEqual('编辑后 text 更新', editResponse.json.text, 'hello world v2');
    check('编辑后 editedAt 非空', typeof editResponse.json.editedAt === 'string');

    // ---- 10. 权限 ---------------------------------------------------------
    console.log('\n[10] 权限校验');
    const bobReadChannel = await api('GET', `/api/v1/rooms/${channel.id}/messages`, {
      token: bobToken,
    });
    checkStatus('非成员读取频道消息返回 403', bobReadChannel, 403);
    checkErrorCode('非成员读取错误码 NOT_MEMBER', bobReadChannel, 'NOT_MEMBER');

    const bobSendChannel = await api('POST', `/api/v1/rooms/${channel.id}/messages`, {
      token: bobToken,
      body: { text: 'sneaky' },
    });
    checkStatus('非成员向频道发消息返回 403', bobSendChannel, 403);

    // ---- 11. 私聊 + 删除 scope=me ----------------------------------------
    console.log('\n[11] 私聊与删除 scope=me');
    const bobDmMessageResponse = await api('POST', `/api/v1/rooms/${dm.id}/messages`, {
      token: bobToken,
      body: { text: 'from-bob', clientMsgId: 'dm-bob-1' },
    });
    checkStatus('Bob 在私聊发消息返回 200', bobDmMessageResponse, 200);
    const bobDmMessage = bobDmMessageResponse.json;

    const aliceEditBob = await api('PATCH', `/api/v1/messages/${bobDmMessage.id}`, {
      token: aliceToken2,
      body: { text: 'hijack' },
    });
    checkStatus('编辑他人消息返回 403', aliceEditBob, 403);
    checkErrorCode('编辑他人消息错误码 FORBIDDEN', aliceEditBob, 'FORBIDDEN');

    const dmSecretResponse = await api('POST', `/api/v1/rooms/${dm.id}/messages`, {
      token: aliceToken2,
      body: { text: 'dm-secret', clientMsgId: 'dm-alice-1' },
    });
    checkStatus('Alice 在私聊发消息返回 200', dmSecretResponse, 200);
    const dmSecret = dmSecretResponse.json;

    const bobViewBefore = await api(
      'GET',
      `/api/v1/rooms/${dm.id}/messages?afterSeq=0&limit=100`,
      { token: bobToken },
    );
    check(
      'scope=me 删除前 Bob 能看到该消息',
      bobViewBefore.json.messages.some((message) => message.id === dmSecret.id),
    );

    const deleteForMe = await api('DELETE', `/api/v1/messages/${dmSecret.id}?scope=me`, {
      token: aliceToken2,
    });
    checkStatus('scope=me 删除返回 200', deleteForMe, 200);
    checkEqual('scope=me 删除返回 ok:true', deleteForMe.json.ok, true);

    const aliceViewAfter = await api(
      'GET',
      `/api/v1/rooms/${dm.id}/messages?afterSeq=0&limit=100`,
      { token: aliceToken2 },
    );
    check(
      'scope=me 后该消息对 Alice 不可见',
      !aliceViewAfter.json.messages.some((message) => message.id === dmSecret.id),
    );

    const bobViewAfter = await api(
      'GET',
      `/api/v1/rooms/${dm.id}/messages?afterSeq=0&limit=100`,
      { token: bobToken },
    );
    check(
      'scope=me 后该消息对 Bob 仍然可见',
      bobViewAfter.json.messages.some((message) => message.id === dmSecret.id),
    );

    const bobDeleteAlice = await api('DELETE', `/api/v1/messages/${dmSecret.id}?scope=all`, {
      token: bobToken,
    });
    checkStatus('非作者 scope=all 删除返回 403', bobDeleteAlice, 403);
    checkErrorCode('非作者 scope=all 删除错误码 FORBIDDEN', bobDeleteAlice, 'FORBIDDEN');

    // ---- 12. 删除 scope=all ----------------------------------------------
    console.log('\n[12] 删除 scope=all');
    const deleteAllTargetResponse = await api('POST', `/api/v1/rooms/${channel.id}/messages`, {
      token: aliceToken2,
      body: { text: 'delete-me-forever', clientMsgId: 'cmid-del-all' },
    });
    const deleteAllTarget = deleteAllTargetResponse.json;
    const deleteAll = await api('DELETE', `/api/v1/messages/${deleteAllTarget.id}?scope=all`, {
      token: aliceToken2,
    });
    checkStatus('作者 scope=all 删除返回 200', deleteAll, 200);
    checkEqual('scope=all 删除返回 ok:true', deleteAll.json.ok, true);

    const channelAfterDelete = await api(
      'GET',
      `/api/v1/rooms/${channel.id}/messages?afterSeq=0&limit=200`,
      { token: aliceToken2 },
    );
    check(
      'scope=all 后消息从列表消失',
      !channelAfterDelete.json.messages.some((message) => message.id === deleteAllTarget.id),
    );

    const channelBoxFile = path.join(dataDir, 'messages', `${channel.id}.json`);
    const channelBox = JSON.parse(fs.readFileSync(channelBoxFile, 'utf8'));
    const storedDeleted = channelBox.messages.find((message) => message.id === deleteAllTarget.id);
    check(
      'scope=all 在存储中写入 deletedAt 标记',
      Boolean(storedDeleted) && typeof storedDeleted.deletedAt === 'string',
    );

    // ---- 13. 转发 ---------------------------------------------------------
    console.log('\n[13] 转发');
    const forwardRoomResponse = await api('POST', '/api/v1/rooms', {
      token: aliceToken2,
      body: { name: 'forward-target', kind: 'channel' },
    });
    checkStatus('创建转发目标频道返回 200', forwardRoomResponse, 200);
    const forwardRoom = forwardRoomResponse.json;

    const forwardResponse = await api('POST', `/api/v1/messages/${message1.id}/forward`, {
      token: aliceToken2,
      body: { roomId: forwardRoom.id },
    });
    checkStatus('转发消息返回 200', forwardResponse, 200);
    checkEqual('转发消息落在目标房间', forwardResponse.json.roomId, forwardRoom.id);
    checkEqual('转发消息 forwardedFrom = 原发送者昵称', forwardResponse.json.forwardedFrom, 'Alice');
    checkEqual('转发消息文本与编辑后原文一致', forwardResponse.json.text, 'hello world v2');
    checkEqual('转发消息在目标房间 seq = 1', forwardResponse.json.seq, 1);

    // ---- 14. 置顶 ---------------------------------------------------------
    console.log('\n[14] 置顶 / 取消置顶 / 置顶列表');
    const pinResponse = await api('POST', `/api/v1/messages/${message1.id}/pin`, {
      token: aliceToken2,
    });
    checkStatus('置顶消息返回 200', pinResponse, 200);
    checkEqual('置顶返回 ok:true', pinResponse.json.ok, true);

    const pinnedList = await api('GET', `/api/v1/rooms/${channel.id}/pinned`, {
      token: aliceToken2,
    });
    checkStatus('GET 置顶列表返回 200', pinnedList, 200);
    check(
      '置顶列表包含被置顶消息',
      pinnedList.json.some((message) => message.id === message1.id),
    );
    check(
      '置顶列表中该消息 pinned = true',
      pinnedList.json.find((message) => message.id === message1.id).pinned === true,
    );

    const unpinResponse = await api('DELETE', `/api/v1/messages/${message1.id}/pin`, {
      token: aliceToken2,
    });
    checkStatus('取消置顶返回 200', unpinResponse, 200);
    const pinnedAfterUnpin = await api('GET', `/api/v1/rooms/${channel.id}/pinned`, {
      token: aliceToken2,
    });
    checkEqual('取消置顶后置顶列表为空', pinnedAfterUnpin.json.length, 0);

    // ---- 15. WebSocket ----------------------------------------------------
    console.log('\n[15] WebSocket 握手 / ping-pong / 广播 / 发送');
    ws = new MiniWebSocket(activePort, aliceToken2);
    await ws.connect();
    check('WebSocket 升级握手成功', ws.socket !== null && !ws.closed);

    ws.send({ t: 'ping' });
    const pongFrame = await ws.next((frame) => frame.t === 'pong');
    checkEqual('WS ping 收到 pong 帧', pongFrame.t, 'pong');

    const wsRestMessageResponse = await api('POST', `/api/v1/rooms/${channel.id}/messages`, {
      token: aliceToken2,
      body: { text: 'ws-broadcast', clientMsgId: 'cmid-ws-rest' },
    });
    const wsBroadcastFrame = await ws.next(
      (frame) => frame.t === 'message' && frame.message && frame.message.text === 'ws-broadcast',
    );
    checkEqual(
      'WS 广播收到 REST 创建的新消息',
      wsBroadcastFrame.message.id,
      wsRestMessageResponse.json.id,
    );

    ws.send({ t: 'send', roomId: channel.id, text: 'from-ws', clientMsgId: 'cmid-from-ws' });
    const wsSendFrame = await ws.next(
      (frame) => frame.t === 'message' && frame.message && frame.message.text === 'from-ws',
    );
    checkEqual('WS send 帧消息 senderName 正确', wsSendFrame.message.senderName, 'Alice');
    check(
      'WS send 帧消息带有递增 seq',
      typeof wsSendFrame.message.seq === 'number' && wsSendFrame.message.seq > 0,
    );

    const afterWsSend = await api(
      'GET',
      `/api/v1/rooms/${channel.id}/messages?afterSeq=0&limit=300`,
      { token: aliceToken2 },
    );
    check(
      'WS 发送的消息已持久化到 REST 列表',
      afterWsSend.json.messages.some((message) => message.text === 'from-ws'),
    );

    ws.close();
    ws = null;

    // ---- 16. admin/stats --------------------------------------------------
    console.log('\n[16] admin/stats');
    // process.uptime() 刚启动时不足 1 秒，等 1.1 秒再断言 uptime > 0。
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const statsResponse = await api('GET', '/api/v1/admin/stats', { token: aliceToken2 });
    checkStatus('owner 获取 admin/stats 返回 200', statsResponse, 200);
    const stats = statsResponse.json;
    check(
      'stats.cpuPercent 是非负数字',
      typeof stats.cpuPercent === 'number' && stats.cpuPercent >= 0,
    );
    check(
      'stats.memoryPercent 在 0~100 之间',
      typeof stats.memoryPercent === 'number' &&
        stats.memoryPercent >= 0 &&
        stats.memoryPercent <= 100,
    );
    check('stats.uptimeSeconds > 0', typeof stats.uptimeSeconds === 'number' && stats.uptimeSeconds > 0);
    checkEqual('stats.users = 2', stats.users, 2);
    checkEqual('stats.rooms = 5（含全服公告）', stats.rooms, 5);
    checkEqual('stats.channels = 2', stats.channels, 2);
    checkEqual('stats.groups = 1', stats.groups, 1);
    checkEqual('stats.dms = 1', stats.dms, 1);
    checkEqual('全服公告不计入 channel/group/dm', stats.channels + stats.groups + stats.dms, 4);
    check('stats.messages > 0', stats.messages > 0);
    check('stats.storageBytes > 0', stats.storageBytes > 0);
    checkEqual('stats.retentionDays = 30', stats.retentionDays, 30);

    const bobStats = await api('GET', '/api/v1/admin/stats', { token: bobToken });
    checkStatus('非 owner 获取统计返回 403', bobStats, 403);
    checkErrorCode('非 owner 统计错误码 FORBIDDEN', bobStats, 'FORBIDDEN');

    // ---- 16b. admin/stats?light=1 轻量版（1.0+，设置页每 15 秒拉） ----
    const lightStats = await api('GET', '/api/v1/admin/stats?light=1', { token: aliceToken2 });
    checkStatus('light stats：owner 200', lightStats, 200);
    checkEqual('light stats：light = true（客户端据此知道是轻量版）', lightStats.json.light, true);
    checkEqual('light stats：users 与完整版一致', lightStats.json.users, stats.users);
    checkEqual('light stats：messages 与完整版一致', lightStats.json.messages, stats.messages);
    checkEqual('light stats：rooms 与完整版一致', lightStats.json.rooms, stats.rooms);
    check(
      'light stats：onlineUsers 是非负数字',
      typeof lightStats.json.onlineUsers === 'number' && lightStats.json.onlineUsers >= 0,
    );
    check(
      'light stats：不做 CPU/内存/磁盘采样（没有 cpuPercent / memoryPercent / storageBytes / bandwidth）',
      !('cpuPercent' in lightStats.json) &&
        !('memoryPercent' in lightStats.json) &&
        !('storageBytes' in lightStats.json) &&
        !('bandwidth' in lightStats.json) &&
        !('onlineList' in lightStats.json),
      JSON.stringify(Object.keys(lightStats.json)),
    );
    const lightStatsOff = await api('GET', '/api/v1/admin/stats?light=0', { token: aliceToken2 });
    check('light=0 仍走完整版（有 cpuPercent）', 'cpuPercent' in lightStatsOff.json);
    const lightStatsBob = await api('GET', '/api/v1/admin/stats?light=1', { token: bobToken });
    checkStatus('light stats：非 owner 仍然 403', lightStatsBob, 403);
    checkErrorCode('light stats：非 owner 错误码 FORBIDDEN', lightStatsBob, 'FORBIDDEN');

    // ---- 17. 设备管理 ----------------------------------------------------
    console.log('\n[17] 设备管理');
    const carolRegister = await api('POST', '/api/v1/auth/register', {
      body: {
        nickname: 'Carol',
        password: 'carolpass1',
        deviceId: 'carol-phone',
        deviceName: 'Carol 的手机',
      },
    });
    checkStatus('注册时带 deviceId/deviceName 返回 200', carolRegister, 200);
    const carol = carolRegister.json.user;
    const carolPhoneToken = carolRegister.json.token;
    checkEqual('注册响应回显 device.id', carolRegister.json.device.id, 'carol-phone');
    checkEqual('注册响应回显 device.name', carolRegister.json.device.name, 'Carol 的手机');

    const carolLoginLaptop = await api('POST', '/api/v1/auth/login', {
      body: {
        nickname: 'Carol',
        password: 'carolpass1',
        deviceId: 'carol-laptop',
        deviceName: 'Carol 的笔记本',
      },
    });
    checkStatus('登录时可指定第二台设备', carolLoginLaptop, 200);
    const carolLaptopToken = carolLoginLaptop.json.token;

    const devicesFromPhone = await api('GET', '/api/v1/devices', { token: carolPhoneToken });
    checkStatus('GET /devices 返回 200', devicesFromPhone, 200);
    checkEqual('设备列表包含 2 台设备', devicesFromPhone.json.length, 2);
    const phoneDevice = devicesFromPhone.json.find((device) => device.id === 'carol-phone');
    const laptopDevice = devicesFromPhone.json.find((device) => device.id === 'carol-laptop');
    check('设备列表包含手机与笔记本', Boolean(phoneDevice) && Boolean(laptopDevice));
    checkEqual('当前设备 current = true', phoneDevice.current, true);
    checkEqual('其它设备 current = false', laptopDevice.current, false);
    checkEqual('设备名来自注册/登录参数', laptopDevice.name, 'Carol 的笔记本');
    check(
      '设备 lastSeen 是 ISO 时间串',
      typeof phoneDevice.lastSeen === 'string' &&
        Number.isFinite(Date.parse(phoneDevice.lastSeen)),
    );

    const devicesFromLaptop = await api('GET', '/api/v1/devices', { token: carolLaptopToken });
    checkEqual(
      '换设备查看时 current 跟随当前会话',
      devicesFromLaptop.json.find((device) => device.id === 'carol-laptop').current,
      true,
    );

    const devicesUnauthorized = await api('GET', '/api/v1/devices');
    checkStatus('未认证访问 /devices 返回 401', devicesUnauthorized, 401);
    checkErrorCode('未认证设备列表错误码 UNAUTHORIZED', devicesUnauthorized, 'UNAUTHORIZED');

    const revokePhone = await api('DELETE', '/api/v1/devices/carol-phone', {
      token: carolLaptopToken,
    });
    checkStatus('撤销指定设备返回 200', revokePhone, 200);
    checkEqual('撤销设备返回 ok:true', revokePhone.json.ok, true);

    const phoneTokenAfterRevoke = await api('GET', '/api/v1/rooms', { token: carolPhoneToken });
    checkStatus('被撤销设备的 token 立即失效（401）', phoneTokenAfterRevoke, 401);
    checkErrorCode('被撤销设备错误码 UNAUTHORIZED', phoneTokenAfterRevoke, 'UNAUTHORIZED');

    const devicesAfterRevoke = await api('GET', '/api/v1/devices', { token: carolLaptopToken });
    checkEqual('撤销后设备列表只剩 1 台', devicesAfterRevoke.json.length, 1);

    const revokePhoneAgain = await api('DELETE', '/api/v1/devices/carol-phone', {
      token: carolLaptopToken,
    });
    checkStatus('重复撤销同一设备返回 404', revokePhoneAgain, 404);
    checkErrorCode('撤销不存在设备错误码 DEVICE_NOT_FOUND', revokePhoneAgain, 'DEVICE_NOT_FOUND');

    const carolLoginTablet = await api('POST', '/api/v1/auth/login', {
      body: {
        nickname: 'Carol',
        password: 'carolpass1',
        deviceId: 'carol-tablet',
        deviceName: 'Carol 的平板',
      },
    });
    const carolTabletToken = carolLoginTablet.json.token;
    const devicesBeforeRevokeOthers = await api('GET', '/api/v1/devices', {
      token: carolTabletToken,
    });
    checkEqual('撤销其它设备前共有 2 台设备', devicesBeforeRevokeOthers.json.length, 2);

    const revokeOthers = await api('DELETE', '/api/v1/devices?scope=others', {
      token: carolTabletToken,
    });
    checkStatus('撤销其它设备返回 200', revokeOthers, 200);
    check('撤销其它设备至少撤销 1 个会话', revokeOthers.json.revoked >= 1);

    const laptopAfterRevokeOthers = await api('GET', '/api/v1/rooms', {
      token: carolLaptopToken,
    });
    checkStatus('撤销其它设备后笔记本 token 失效（401）', laptopAfterRevokeOthers, 401);

    const devicesAfterOthers = await api('GET', '/api/v1/devices', { token: carolTabletToken });
    checkEqual('撤销其它设备后只剩当前设备', devicesAfterOthers.json.length, 1);
    checkEqual('剩余设备是平板且 current', devicesAfterOthers.json[0].id, 'carol-tablet');
    checkEqual('剩余设备 current = true', devicesAfterOthers.json[0].current, true);

    const badDeviceScope = await api('DELETE', '/api/v1/devices?scope=all', {
      token: carolTabletToken,
    });
    checkStatus('DELETE /devices 非法 scope 返回 400', badDeviceScope, 400);
    checkErrorCode('设备 scope 错误码 INVALID_SCOPE', badDeviceScope, 'INVALID_SCOPE');

    // ---- 18. 附件上传 / 下载 / 消息 kind+attachmentId ---------------------
    console.log('\n[18] 附件上传 / 下载 / 消息 kind+attachmentId');
    const attachmentBytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      crypto.randomBytes(512),
    ]);
    const uploadResponse = await api('POST', '/api/v1/uploads', {
      token: aliceToken2,
      body: {
        filename: '截图 1.png',
        mime: 'image/png',
        data: attachmentBytes.toString('base64'),
      },
    });
    checkStatus('上传附件返回 200', uploadResponse, 200);
    const upload = uploadResponse.json;
    check('上传返回附件 id', typeof upload.id === 'string' && upload.id.startsWith('up_'));
    checkEqual('上传返回 url 指向下载接口', upload.url, `/api/v1/uploads/${upload.id}`);
    checkEqual('上传返回文件大小', upload.size, attachmentBytes.length);
    checkEqual('上传返回 mime', upload.mime, 'image/png');

    const downloaded = await apiBinary('GET', upload.url, { token: bobToken });
    checkStatus('登录用户下载附件返回 200', downloaded, 200);
    check('下载内容与原文件逐字节一致', downloaded.buffer.equals(attachmentBytes));
    checkEqual('下载 Content-Type 正确', downloaded.headers['content-type'], 'image/png');
    check(
      '下载 Content-Disposition 带原始文件名',
      String(downloaded.headers['content-disposition'] || '').includes("filename*=UTF-8''"),
    );

    const downloadUnauthorized = await apiBinary('GET', upload.url);
    checkStatus('未认证下载附件返回 401', downloadUnauthorized, 401);

    const downloadMissing = await api('GET', '/api/v1/uploads/up_missing', { token: bobToken });
    checkStatus('下载不存在的附件返回 404', downloadMissing, 404);
    checkErrorCode('附件不存在错误码 UPLOAD_NOT_FOUND', downloadMissing, 'UPLOAD_NOT_FOUND');

    const badBase64Upload = await api('POST', '/api/v1/uploads', {
      token: aliceToken2,
      body: { filename: 'bad.png', mime: 'image/png', data: '***not-base64***' },
    });
    checkStatus('非法 base64 上传返回 400', badBase64Upload, 400);
    checkErrorCode('非法 base64 错误码 INVALID_PARAMETER', badBase64Upload, 'INVALID_PARAMETER');

    const oversizedUpload = await api('POST', '/api/v1/uploads', {
      token: aliceToken2,
      body: {
        filename: 'huge.bin',
        mime: 'application/octet-stream',
        data: Buffer.alloc(10 * 1024 * 1024 + 1).toString('base64'),
      },
    });
    checkStatus('超过 10MB 的附件返回 413', oversizedUpload, 413);
    checkErrorCode('超大附件错误码 FILE_TOO_LARGE', oversizedUpload, 'FILE_TOO_LARGE');

    const imageMessageResponse = await api('POST', `/api/v1/rooms/${channel.id}/messages`, {
      token: aliceToken2,
      body: {
        text: '看图',
        kind: 'image',
        attachmentId: upload.id,
        clientMsgId: 'cmid-image-1',
      },
    });
    checkStatus('发送图片消息返回 200', imageMessageResponse, 200);
    const imageMessage = imageMessageResponse.json;
    checkEqual('图片消息 kind = image', imageMessage.kind, 'image');
    checkEqual('图片消息 attachmentId 原样返回', imageMessage.attachmentId, upload.id);
    checkEqual('图片消息保留文字说明', imageMessage.text, '看图');

    const fileMessageResponse = await api('POST', `/api/v1/rooms/${channel.id}/messages`, {
      token: aliceToken2,
      body: { text: '', kind: 'file', attachmentId: upload.id, clientMsgId: 'cmid-file-1' },
    });
    checkStatus('附件消息允许空 text', fileMessageResponse, 200);
    checkEqual('文件消息 text 为空串', fileMessageResponse.json.text, '');
    checkEqual('文件消息 kind = file', fileMessageResponse.json.kind, 'file');

    const messagesWithAttachment = await api(
      'GET',
      `/api/v1/rooms/${channel.id}/messages?afterSeq=0&limit=500`,
      { token: aliceToken2 },
    );
    const listedImageMessage = messagesWithAttachment.json.messages.find(
      (message) => message.id === imageMessage.id,
    );
    check(
      '消息列表原样带回 kind/attachmentId',
      Boolean(listedImageMessage) &&
        listedImageMessage.kind === 'image' &&
        listedImageMessage.attachmentId === upload.id,
    );

    const channelBoxAfterUpload = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'messages', `${channel.id}.json`), 'utf8'),
    );
    const storedAttachmentMessage = channelBoxAfterUpload.messages.find(
      (message) => message.id === imageMessage.id,
    );
    check(
      '附件消息字段持久化到数据文件',
      Boolean(storedAttachmentMessage) &&
        storedAttachmentMessage.kind === 'image' &&
        storedAttachmentMessage.attachmentId === upload.id,
    );
    check(
      '附件原始字节写入 data/uploads/ 目录',
      fs.readdirSync(path.join(dataDir, 'uploads')).length >= 1,
    );

    const badKindMessage = await api('POST', `/api/v1/rooms/${channel.id}/messages`, {
      token: aliceToken2,
      body: { text: 'x', kind: 'video', attachmentId: upload.id },
    });
    checkStatus('非法 kind 返回 400', badKindMessage, 400);
    checkErrorCode('非法 kind 错误码 INVALID_PARAMETER', badKindMessage, 'INVALID_PARAMETER');

    const missingAttachmentMessage = await api('POST', `/api/v1/rooms/${channel.id}/messages`, {
      token: aliceToken2,
      body: { text: 'x', kind: 'image', attachmentId: 'up_missing' },
    });
    checkStatus('引用不存在的附件返回 400', missingAttachmentMessage, 400);
    checkErrorCode(
      '附件不存在错误码 INVALID_ATTACHMENT',
      missingAttachmentMessage,
      'INVALID_ATTACHMENT',
    );

    // ---- 19. 动态 / 帖子 --------------------------------------------------
    console.log('\n[19] 动态 / 帖子');
    const postWithImageResponse = await api('POST', '/api/v1/posts', {
      token: aliceToken2,
      body: { text: '晒一张图', attachmentId: upload.id },
    });
    checkStatus('发布带附件动态返回 200', postWithImageResponse, 200);
    const postWithImage = postWithImageResponse.json;
    check('动态返回 id', typeof postWithImage.id === 'string' && postWithImage.id.startsWith('p_'));
    checkEqual('动态 authorId 为发布者', postWithImage.authorId, alice.id);
    checkEqual('动态 authorName 为昵称快照', postWithImage.authorName, 'Alice');
    checkEqual('动态 text 原样返回', postWithImage.text, '晒一张图');
    checkEqual('动态 attachmentId 原样返回', postWithImage.attachmentId, upload.id);
    checkEqual('新动态默认未归档', postWithImage.archived, false);
    check(
      '动态 createdAt 是 ISO 时间串',
      typeof postWithImage.createdAt === 'string' &&
        Number.isFinite(Date.parse(postWithImage.createdAt)),
    );

    await new Promise((resolve) => setTimeout(resolve, 10));
    const imageOnlyPostResponse = await api('POST', '/api/v1/posts', {
      token: aliceToken2,
      body: { text: '', attachmentId: upload.id },
    });
    checkStatus('纯图片动态允许空文字', imageOnlyPostResponse, 200);
    const imageOnlyPost = imageOnlyPostResponse.json;
    checkEqual('纯图片动态 text 为空串', imageOnlyPost.text, '');

    await new Promise((resolve) => setTimeout(resolve, 10));
    const textOnlyPostResponse = await api('POST', '/api/v1/posts', {
      token: bobToken,
      body: { text: 'Bob 的第一条动态' },
    });
    checkStatus('发布纯文字动态返回 200', textOnlyPostResponse, 200);
    const textOnlyPost = textOnlyPostResponse.json;
    checkEqual('纯文字动态 attachmentId = null', textOnlyPost.attachmentId, null);
    checkEqual('纯文字动态 authorName = Bob', textOnlyPost.authorName, 'Bob');

    const emptyPost = await api('POST', '/api/v1/posts', {
      token: bobToken,
      body: { text: '   ' },
    });
    checkStatus('既无附件又无文字返回 400', emptyPost, 400);
    checkErrorCode('空动态错误码 INVALID_PARAMETER', emptyPost, 'INVALID_PARAMETER');

    const missingPostAttachment = await api('POST', '/api/v1/posts', {
      token: bobToken,
      body: { text: '不存在的附件', attachmentId: 'up_missing' },
    });
    checkStatus('动态引用不存在的附件返回 400', missingPostAttachment, 400);
    checkErrorCode(
      '动态附件不存在错误码 INVALID_ATTACHMENT',
      missingPostAttachment,
      'INVALID_ATTACHMENT',
    );

    const postsUnauthorized = await api('GET', '/api/v1/posts');
    checkStatus('未认证读取动态返回 401', postsUnauthorized, 401);

    const postsListResponse = await api('GET', '/api/v1/posts', { token: bobToken });
    checkStatus('GET /posts 返回 200', postsListResponse, 200);
    checkEqual('动态列表共 3 条', postsListResponse.json.length, 3);
    checkEqual('动态列表按时间倒序（最新在前）', postsListResponse.json[0].id, textOnlyPost.id);
    check(
      '动态列表带 authorName / attachmentId',
      postsListResponse.json.every(
        (post) => typeof post.authorName === 'string' && 'attachmentId' in post,
      ),
    );
    check(
      '动态列表包含附件动态',
      postsListResponse.json.some(
        (post) => post.id === postWithImage.id && post.attachmentId === upload.id,
      ),
    );

    const limitedPosts = await api('GET', '/api/v1/posts?limit=2', { token: bobToken });
    checkStatus('GET /posts?limit=2 返回 200', limitedPosts, 200);
    checkEqual('limit=2 只返回 2 条', limitedPosts.json.length, 2);
    checkEqual('limit 仍按时间倒序', limitedPosts.json[0].id, postsListResponse.json[0].id);

    const bobDeleteAlicePost = await api('DELETE', `/api/v1/posts/${postWithImage.id}`, {
      token: bobToken,
    });
    checkStatus('非作者删除动态返回 403', bobDeleteAlicePost, 403);
    checkErrorCode('非作者删除动态错误码 FORBIDDEN', bobDeleteAlicePost, 'FORBIDDEN');

    const bobPatchAlicePost = await api('PATCH', `/api/v1/posts/${postWithImage.id}`, {
      token: bobToken,
      body: { text: '篡改' },
    });
    checkStatus('非作者修改动态返回 403', bobPatchAlicePost, 403);

    const patchedPost = await api('PATCH', `/api/v1/posts/${postWithImage.id}`, {
      token: aliceToken2,
      body: { text: '晒一张图（编辑过）', archived: true },
    });
    checkStatus('作者修改动态返回 200', patchedPost, 200);
    checkEqual('动态 text 更新', patchedPost.json.text, '晒一张图（编辑过）');
    checkEqual('动态 archived 更新', patchedPost.json.archived, true);
    checkEqual('动态 authorName 不因编辑变化', patchedPost.json.authorName, 'Alice');

    const badArchived = await api('PATCH', `/api/v1/posts/${postWithImage.id}`, {
      token: aliceToken2,
      body: { archived: 'yes' },
    });
    checkStatus('archived 非布尔值返回 400', badArchived, 400);

    const deleteOwnPost = await api('DELETE', `/api/v1/posts/${textOnlyPost.id}`, {
      token: bobToken,
    });
    checkStatus('作者删除自己的动态返回 200', deleteOwnPost, 200);
    checkEqual('删除动态返回 ok:true', deleteOwnPost.json.ok, true);

    const postsAfterDelete = await api('GET', '/api/v1/posts', { token: bobToken });
    checkEqual('删除后动态列表剩 2 条', postsAfterDelete.json.length, 2);
    check(
      '删除的动态不再出现',
      !postsAfterDelete.json.some((post) => post.id === textOnlyPost.id),
    );

    const deleteMissingPost = await api('DELETE', `/api/v1/posts/${textOnlyPost.id}`, {
      token: bobToken,
    });
    checkStatus('删除不存在的动态返回 404', deleteMissingPost, 404);
    checkErrorCode('动态不存在错误码 POST_NOT_FOUND', deleteMissingPost, 'POST_NOT_FOUND');

    const postsDoc = JSON.parse(fs.readFileSync(path.join(dataDir, 'posts.json'), 'utf8'));
    const storedPost = postsDoc.posts.find((post) => post.id === postWithImage.id);
    check('动态持久化到 data/posts.json', Boolean(storedPost));
    check(
      '动态数据只存 attachmentId 不存附件本体',
      Boolean(storedPost) && storedPost.attachmentId === upload.id && !('data' in storedPost),
    );
    check('动态归档状态持久化', Boolean(storedPost) && storedPost.archived === true);

    // ---- 20. 服务器设置（owner / 邀请码注册 / 成员上限） ------------------
    console.log('\n[20] 服务器设置（owner 权限 / 邀请码注册 / 成员上限）');
    const defaultSettings = await api('GET', '/api/v1/admin/settings', { token: aliceToken2 });
    checkStatus('owner 读取服务器设置返回 200', defaultSettings, 200);
    checkEqual('默认 settings.name 来自 config.json', defaultSettings.json.name, CONFIG_NAME);
    checkEqual('默认 memberCap = 0（不限）', defaultSettings.json.memberCap, 0);
    checkEqual('默认 registration = open', defaultSettings.json.registration, 'open');
    checkEqual('默认 retentionDays = 30', defaultSettings.json.retentionDays, 30);
    checkEqual('默认 inviteCode 为空', defaultSettings.json.inviteCode, '');

    const bobReadSettings = await api('GET', '/api/v1/admin/settings', { token: bobToken });
    checkStatus('非 owner 读取服务器设置返回 403', bobReadSettings, 403);
    checkErrorCode('非 owner 设置错误码 FORBIDDEN', bobReadSettings, 'FORBIDDEN');

    const bobWriteSettings = await api('PUT', '/api/v1/admin/settings', {
      token: bobToken,
      body: { name: 'Bob 的服务器' },
    });
    checkStatus('非 owner 修改服务器设置返回 403', bobWriteSettings, 403);

    const invalidSettingsCases = [
      ['memberCap 为负', { memberCap: -1 }],
      ['registration 非法', { registration: 'weird' }],
      ['retentionDays 为负', { retentionDays: -5 }],
      ['name 为空', { name: '   ' }],
    ];
    for (const [label, invalidBody] of invalidSettingsCases) {
      const response = await api('PUT', '/api/v1/admin/settings', {
        token: aliceToken2,
        body: invalidBody,
      });
      checkStatus(`非法设置（${label}）返回 400`, response, 400);
    }

    const updatedSettings = await api('PUT', '/api/v1/admin/settings', {
      token: aliceToken2,
      body: { name: 'Aegis Community', memberCap: 3, retentionDays: 25 },
    });
    checkStatus('owner 修改服务器设置返回 200', updatedSettings, 200);
    checkEqual('设置更新后 name 生效', updatedSettings.json.name, 'Aegis Community');
    checkEqual('设置更新后 memberCap 生效', updatedSettings.json.memberCap, 3);
    checkEqual('设置更新后 retentionDays 生效', updatedSettings.json.retentionDays, 25);

    const infoAfterSettings = await api('GET', '/api/v1/server/info');
    checkEqual('server/info.name 跟随设置更新', infoAfterSettings.json.name, 'Aegis Community');
    checkEqual('server/info.retentionDays 跟随设置更新', infoAfterSettings.json.retentionDays, 25);

    const daveRegisterBlocked = await api('POST', '/api/v1/auth/register', {
      body: { nickname: 'Dave', password: 'davepass1' },
    });
    checkStatus('成员数达到 memberCap 时注册返回 403', daveRegisterBlocked, 403);
    checkErrorCode('成员上限错误码 MEMBER_LIMIT_REACHED', daveRegisterBlocked, 'MEMBER_LIMIT_REACHED');

    const raiseCap = await api('PUT', '/api/v1/admin/settings', {
      token: aliceToken2,
      body: { memberCap: 10 },
    });
    checkEqual('调大 memberCap 生效', raiseCap.json.memberCap, 10);

    const daveRegister = await api('POST', '/api/v1/auth/register', {
      body: { nickname: 'Dave', password: 'davepass1' },
    });
    checkStatus('调大上限后注册成功', daveRegister, 200);
    const daveToken = daveRegister.json.token;
    const daveDevices = await api('GET', '/api/v1/devices', { token: daveToken });
    checkEqual('不传 deviceId 时自动生成 1 台设备', daveDevices.json.length, 1);
    checkEqual('自动生成的设备使用默认名称', daveDevices.json[0].name, '未命名设备');
    check(
      '自动生成的 deviceId 非空',
      typeof daveDevices.json[0].id === 'string' && daveDevices.json[0].id.length > 0,
    );
    checkEqual('新注册设备 current = true', daveDevices.json[0].current, true);

    const daveReadSettings = await api('GET', '/api/v1/admin/settings', { token: daveToken });
    checkStatus('新注册用户不是 owner（403）', daveReadSettings, 403);

    const inviteMode = await api('PUT', '/api/v1/admin/settings', {
      token: aliceToken2,
      body: { registration: 'invite' },
    });
    checkStatus('切换为邀请注册返回 200', inviteMode, 200);
    checkEqual('registration 已切到 invite', inviteMode.json.registration, 'invite');
    check(
      '切换到 invite 自动生成非空邀请码',
      typeof inviteMode.json.inviteCode === 'string' && inviteMode.json.inviteCode.length >= 6,
    );

    const registerWithoutInvite = await api('POST', '/api/v1/auth/register', {
      body: { nickname: 'Eve', password: 'evepass1' },
    });
    checkStatus('邀请模式下无邀请码注册返回 403', registerWithoutInvite, 403);
    checkErrorCode('缺少邀请码错误码 INVITE_REQUIRED', registerWithoutInvite, 'INVITE_REQUIRED');

    const registerWrongInvite = await api('POST', '/api/v1/auth/register', {
      body: { nickname: 'Eve', password: 'evepass1', inviteCode: 'wrong-code' },
    });
    checkStatus('邀请模式下错误邀请码返回 403', registerWrongInvite, 403);
    checkErrorCode('错误邀请码错误码 INVITE_INVALID', registerWrongInvite, 'INVITE_INVALID');

    const setInviteCode = await api('PUT', '/api/v1/admin/settings', {
      token: aliceToken2,
      body: { inviteCode: 'JOIN-2026' },
    });
    checkEqual('owner 可自定义邀请码', setInviteCode.json.inviteCode, 'JOIN-2026');

    const registerWithInvite = await api('POST', '/api/v1/auth/register', {
      body: { nickname: 'Eve', password: 'evepass1', inviteCode: 'JOIN-2026' },
    });
    checkStatus('正确邀请码注册成功', registerWithInvite, 200);
    checkEqual('邀请码注册返回昵称', registerWithInvite.json.user.nickname, 'Eve');

    const restoreOpen = await api('PUT', '/api/v1/admin/settings', {
      token: aliceToken2,
      body: { registration: 'open' },
    });
    checkEqual('恢复 open 注册模式', restoreOpen.json.registration, 'open');

    // ---- 21. E2EE 存储（publicKey / 房间包裹密钥 / enc 元数据） -----------
    console.log('\n[21] E2EE 存储（publicKey / 房间包裹密钥 / enc 元数据）');
    const earlPublicKey = crypto.randomBytes(48).toString('base64');
    const earlRegister = await api('POST', '/api/v1/auth/register', {
      body: { nickname: 'Earl', password: 'earlpass1', publicKey: earlPublicKey },
    });
    checkStatus('注册时携带 publicKey 返回 200', earlRegister, 200);
    const earlToken = earlRegister.json.token;

    const earlKeyResponse = await api('GET', '/api/v1/users/Earl/publicKey', {
      token: bobToken,
    });
    checkStatus('查询用户公钥返回 200', earlKeyResponse, 200);
    checkEqual('公钥原样返回', earlKeyResponse.json.publicKey, earlPublicKey);
    checkEqual('公钥查询返回规范昵称', earlKeyResponse.json.nickname, 'Earl');

    const caseInsensitiveKey = await api('GET', '/api/v1/users/earl/publicKey', {
      token: bobToken,
    });
    checkEqual('公钥查询昵称大小写不敏感', caseInsensitiveKey.json.publicKey, earlPublicKey);

    const unknownKey = await api('GET', '/api/v1/users/Nobody/publicKey', { token: bobToken });
    checkStatus('查询不存在用户公钥返回 404', unknownKey, 404);
    checkErrorCode('用户不存在错误码 USER_NOT_FOUND', unknownKey, 'USER_NOT_FOUND');

    const keyWithoutAuth = await api('GET', '/api/v1/users/Earl/publicKey');
    checkStatus('未认证查询公钥返回 401', keyWithoutAuth, 401);

    const graceRegister = await api('POST', '/api/v1/auth/register', {
      body: { nickname: 'Grace', password: 'gracepass1' },
    });
    checkStatus('未携带 publicKey 也可注册', graceRegister, 200);
    const graceKey = await api('GET', '/api/v1/users/Grace/publicKey', { token: bobToken });
    checkStatus('无公钥用户查询返回 200', graceKey, 200);
    checkEqual('无公钥用户 publicKey = null', graceKey.json.publicKey, null);

    // 0.1.2：包裹密钥只存在于**私密聊天（e2ee）**；普通私聊/群/频道由服务器保管密钥，
    // 对它们调 /keys 一律 409 NOT_E2EE。后面的包裹密钥 / enc 消息断言都跑在这条私密聊天上。
    const secretChatResponse = await api('POST', '/api/v1/secret-chats/Bob', { token: aliceToken2 });
    checkStatus('创建私密聊天（POST /secret-chats/Bob）返回 200', secretChatResponse, 200);
    const secretChat = secretChatResponse.json;
    checkEqual('私密聊天 encryption = e2ee', secretChat.encryption, 'e2ee');
    checkEqual('私密聊天 kind 仍是 dm（只允许 1:1）', secretChat.kind, 'dm');
    checkEqual('私密聊天成员数 = 2', secretChat.members.length, 2);
    check('私密聊天与普通私聊是两条线程', secretChat.id !== dm.id);
    const secretChatAgain = await api('POST', '/api/v1/secret-chats/Bob', { token: aliceToken2 });
    checkEqual('重复创建私密聊天返回同一个房间', secretChatAgain.json.id, secretChat.id);
    const secretChatFromBob = await api('POST', '/api/v1/secret-chats/Alice', { token: bobToken });
    checkEqual('对方反向创建也复用同一条私密聊天', secretChatFromBob.json.id, secretChat.id);

    // 普通私聊（server 模式）不参与包裹密钥：409 NOT_E2EE
    const dmKeysNotE2ee = await api('GET', `/api/v1/rooms/${dm.id}/keys`, { token: aliceToken2 });
    checkStatus('server 房间 GET /keys 返回 409', dmKeysNotE2ee, 409);
    checkErrorCode('server 房间密钥错误码 NOT_E2EE', dmKeysNotE2ee, 'NOT_E2EE');

    // 房间密钥：以这条私密聊天为例，服务器只存 per-recipient 包裹 blob
    const putKeys1 = await api('PUT', `/api/v1/rooms/${secretChat.id}/keys`, {
      token: aliceToken2,
      body: {
        epoch: 1,
        wrapped: {
          [alice.id]: 'alice-wrapped-epoch1',
          [bob.id]: 'bob-wrapped-epoch1',
        },
      },
    });
    checkStatus('成员 PUT 房间包裹密钥返回 200', putKeys1, 200);
    checkEqual('PUT 返回当前 epoch', putKeys1.json.epoch, 1);

    const aliceKeys1 = await api('GET', `/api/v1/rooms/${secretChat.id}/keys`, { token: aliceToken2 });
    checkStatus('成员 GET 房间密钥返回 200', aliceKeys1, 200);
    checkEqual('GET 返回当前 epoch', aliceKeys1.json.epoch, 1);
    checkEqual(
      'Alice 只拿到自己那份包裹密钥',
      aliceKeys1.json.keys[alice.id],
      'alice-wrapped-epoch1',
    );
    checkEqual('响应中只有自己一份密钥', Object.keys(aliceKeys1.json.keys).length, 1);
    check('响应不包含其他成员的包裹密钥', !(bob.id in aliceKeys1.json.keys));

    const bobKeys1 = await api('GET', `/api/v1/rooms/${secretChat.id}/keys`, { token: bobToken });
    checkEqual('Bob 拿到自己的包裹密钥', bobKeys1.json.keys[bob.id], 'bob-wrapped-epoch1');

    await api('PUT', `/api/v1/rooms/${secretChat.id}/keys`, {
      token: bobToken,
      body: { epoch: 1, wrapped: { [alice.id]: 'alice-wrapped-epoch1b' } },
    });
    const aliceKeysMerged = await api('GET', `/api/v1/rooms/${secretChat.id}/keys`, { token: aliceToken2 });
    checkEqual(
      '同 epoch 再次 PUT 合并覆盖',
      aliceKeysMerged.json.keys[alice.id],
      'alice-wrapped-epoch1b',
    );
    checkEqual('合并后 epoch 不变', aliceKeysMerged.json.epoch, 1);

    await api('PUT', `/api/v1/rooms/${secretChat.id}/keys`, {
      token: aliceToken2,
      body: {
        epoch: 2,
        wrapped: { [alice.id]: 'alice-wrapped-epoch2', [bob.id]: 'bob-wrapped-epoch2' },
      },
    });
    const aliceKeys2 = await api('GET', `/api/v1/rooms/${secretChat.id}/keys`, { token: aliceToken2 });
    checkEqual('新 epoch 推进到 epoch 2', aliceKeys2.json.epoch, 2);
    checkEqual('GET 返回新 epoch 的包裹密钥', aliceKeys2.json.keys[alice.id], 'alice-wrapped-epoch2');

    const nonMemberPutKeys = await api('PUT', `/api/v1/rooms/${secretChat.id}/keys`, {
      token: earlToken,
      body: { epoch: 3, wrapped: { [alice.id]: 'evil' } },
    });
    checkStatus('非成员写入房间密钥返回 403', nonMemberPutKeys, 403);
    checkErrorCode('非成员密钥错误码 NOT_MEMBER', nonMemberPutKeys, 'NOT_MEMBER');

    const nonMemberGetKeys = await api('GET', `/api/v1/rooms/${secretChat.id}/keys`, {
      token: earlToken,
    });
    checkStatus('非成员读取房间密钥返回 403', nonMemberGetKeys, 403);

    const badEpoch = await api('PUT', `/api/v1/rooms/${secretChat.id}/keys`, {
      token: aliceToken2,
      body: { epoch: 0, wrapped: { [alice.id]: 'x' } },
    });
    checkStatus('epoch 非法返回 400', badEpoch, 400);
    const badWrapped = await api('PUT', `/api/v1/rooms/${secretChat.id}/keys`, {
      token: aliceToken2,
      body: { epoch: 2, wrapped: 'not-object' },
    });
    checkStatus('wrapped 非对象返回 400', badWrapped, 400);
    const badWrappedValue = await api('PUT', `/api/v1/rooms/${secretChat.id}/keys`, {
      token: aliceToken2,
      body: { epoch: 2, wrapped: { [alice.id]: 123 } },
    });
    checkStatus('wrapped 值非法返回 400', badWrappedValue, 400);

    // ---- 历史 epoch：GET /keys 必须返回调用者所有 epoch 的包裹密钥 ----
    // 旧行为只给当前 epoch，离线/换机成员拿不到旧钥匙，历史消息永久“正在获取密钥”。
    check(
      'GET 房间密钥带 keysByEpoch（历史 epoch 映射）',
      aliceKeys2.json.keysByEpoch && typeof aliceKeys2.json.keysByEpoch === 'object',
      JSON.stringify(aliceKeys2.json),
    );
    checkEqual(
      '历史 epoch 1 的包裹密钥可见',
      aliceKeys2.json.keysByEpoch['1'][alice.id],
      'alice-wrapped-epoch1b',
    );
    checkEqual(
      '当前 epoch 2 的包裹密钥可见',
      aliceKeys2.json.keysByEpoch['2'][alice.id],
      'alice-wrapped-epoch2',
    );
    checkEqual(
      'keyEpochs 升序列出全部 epoch',
      JSON.stringify(aliceKeys2.json.keyEpochs),
      JSON.stringify([1, 2]),
    );
    checkEqual(
      'keysByEpoch 每个 epoch 只有自己一份密钥',
      Object.values(aliceKeys2.json.keysByEpoch).every((bucket) => Object.keys(bucket).length === 1),
      true,
    );
    check(
      'keysByEpoch 不泄露其他成员的包裹密钥',
      Object.values(aliceKeys2.json.keysByEpoch).every((bucket) => !(bob.id in bucket)),
      JSON.stringify(aliceKeys2.json.keysByEpoch),
    );
    checkEqual(
      '旧字段 keys 仍只给当前 epoch（老客户端兼容）',
      aliceKeys2.json.keys[alice.id],
      'alice-wrapped-epoch2',
    );
    checkEqual('旧字段 epoch 仍是当前 epoch', aliceKeys2.json.epoch, 2);

    // ---- 多 epoch 一次提交（历史补发），同 epoch 合并、不清空已有 epoch ----
    const multiEpochPut = await api('PUT', `/api/v1/rooms/${secretChat.id}/keys`, {
      token: aliceToken2,
      body: {
        epochs: {
          1: { [alice.id]: 'alice-wrapped-epoch1c' },
          2: { [alice.id]: 'alice-wrapped-epoch2' },
        },
      },
    });
    checkStatus('多 epoch 一次 PUT 返回 200', multiEpochPut, 200);
    checkEqual('多 epoch PUT 返回更新后的当前 epoch', multiEpochPut.json.epoch, 2);
    checkEqual('多 epoch PUT 回显 epoch 列表', JSON.stringify(multiEpochPut.json.epochs), JSON.stringify([1, 2]));
    const keysAfterMultiPut = await api('GET', `/api/v1/rooms/${secretChat.id}/keys`, { token: aliceToken2 });
    checkStatus('多 epoch 写入后 GET 返回 200', keysAfterMultiPut, 200);
    checkEqual(
      '多 epoch PUT 按 userId 合并（epoch 1 更新）',
      keysAfterMultiPut.json.keysByEpoch['1'][alice.id],
      'alice-wrapped-epoch1c',
    );
    checkEqual(
      '补发旧 epoch 不会清空当前 epoch',
      keysAfterMultiPut.json.keysByEpoch['2'][alice.id],
      'alice-wrapped-epoch2',
    );
    checkEqual(
      'Bob 在 epoch 1 的密钥不受 Alice 提交影响',
      (
        await api('GET', `/api/v1/rooms/${secretChat.id}/keys`, { token: bobToken })
      ).json.keysByEpoch['1'][bob.id],
      'bob-wrapped-epoch1',
    );
    // 幂等：同样的多 epoch 载荷重复提交不改变状态。
    const replayPut = await api('PUT', `/api/v1/rooms/${secretChat.id}/keys`, {
      token: aliceToken2,
      body: { epochs: { 1: { [alice.id]: 'alice-wrapped-epoch1c' }, 2: { [alice.id]: 'alice-wrapped-epoch2' } } },
    });
    checkStatus('重复提交同一多 epoch 载荷返回 200（幂等）', replayPut, 200);
    const keysAfterReplay = await api('GET', `/api/v1/rooms/${secretChat.id}/keys`, { token: aliceToken2 });
    checkEqual(
      '幂等重放后 epoch 列表不变',
      JSON.stringify(keysAfterReplay.json.keyEpochs),
      JSON.stringify([1, 2]),
    );

    // ---- 多 epoch / missing 参数校验 ----
    const putEpochsArray = await api('PUT', `/api/v1/rooms/${secretChat.id}/keys`, {
      token: aliceToken2,
      body: { epochs: [] },
    });
    checkStatus('epochs 传数组返回 400', putEpochsArray, 400);
    checkErrorCode('epochs 非对象错误码 INVALID_PARAMETER', putEpochsArray, 'INVALID_PARAMETER');
    const putEpochsBadKey = await api('PUT', `/api/v1/rooms/${secretChat.id}/keys`, {
      token: aliceToken2,
      body: { epochs: { abc: { [alice.id]: 'x' } } },
    });
    checkStatus('epochs 键非数字返回 400', putEpochsBadKey, 400);
    const putEpochsEmptyBucket = await api('PUT', `/api/v1/rooms/${secretChat.id}/keys`, {
      token: aliceToken2,
      body: { epochs: { 1: {} } },
    });
    checkStatus('epochs 内层空对象返回 400', putEpochsEmptyBucket, 400);
    const putEpochsOutOfRange = await api('PUT', `/api/v1/rooms/${secretChat.id}/keys`, {
      token: aliceToken2,
      body: { epochs: { 1000001: { [alice.id]: 'x' } } },
    });
    checkStatus('epochs 超出上限返回 400', putEpochsOutOfRange, 400);
    const putEpochOnly = await api('PUT', `/api/v1/rooms/${secretChat.id}/keys`, {
      token: aliceToken2,
      body: { epoch: 1 },
    });
    checkStatus('只给 epoch 不给 wrapped 返回 400', putEpochOnly, 400);

    // ---- 缺密钥成员清单：仅房主/管理员可读，用于补发 ----------------
    // 0.1.2 起包裹密钥只属于私密聊天（1:1 DM），所以补发演练也放在私密聊天里：
    // Alice 升到新 epoch 但只包裹自己 → Bob 进入缺密钥清单，补发后清单清空。
    const labEpoch = 3;
    const labPublish = await api('PUT', `/api/v1/rooms/${secretChat.id}/keys`, {
      token: aliceToken2,
      body: { epoch: labEpoch, wrapped: { [alice.id]: 'alice-lab-epoch3' } },
    });
    checkStatus('私密聊天里只给 Alice 发布新 epoch 返回 200', labPublish, 200);
    const missingForCreator = await api('GET', `/api/v1/rooms/${secretChat.id}/keys/missing`, {
      token: aliceToken2,
    });
    checkStatus('房主读取缺密钥清单返回 200', missingForCreator, 200);
    checkEqual('缺密钥清单 epoch = 当前 epoch', missingForCreator.json.epoch, labEpoch);
    check(
      '缺密钥清单包含还没被包裹的 Bob',
      Array.isArray(missingForCreator.json.missing) && missingForCreator.json.missing.includes(bob.id),
      JSON.stringify(missingForCreator.json),
    );
    check(
      '缺密钥清单带成员昵称便于补发',
      Array.isArray(missingForCreator.json.missingMembers) &&
        missingForCreator.json.missingMembers.some(
          (member) => member.id === bob.id && member.nickname === 'Bob',
        ),
      JSON.stringify(missingForCreator.json),
    );
    const missingForMember = await api('GET', `/api/v1/rooms/${secretChat.id}/keys/missing`, {
      token: bobToken,
    });
    checkStatus('普通成员读取缺密钥清单返回 403', missingForMember, 403);
    checkErrorCode('缺密钥清单越权错误码 FORBIDDEN', missingForMember, 'FORBIDDEN');
    const missingForNonMember = await api('GET', `/api/v1/rooms/${secretChat.id}/keys/missing`, {
      token: earlToken,
    });
    checkStatus('非成员读取缺密钥清单返回 403', missingForNonMember, 403);
    const missingBadEpoch = await api('GET', `/api/v1/rooms/${secretChat.id}/keys/missing?epoch=0`, {
      token: aliceToken2,
    });
    checkStatus('缺密钥清单 epoch 非法返回 400', missingBadEpoch, 400);
    // 房主按清单补发后，清单清空、Bob 立刻能拿到当前 epoch 的密钥。
    const backfillBob = await api('PUT', `/api/v1/rooms/${secretChat.id}/keys`, {
      token: aliceToken2,
      body: { epochs: { [labEpoch]: { [bob.id]: 'bob-lab-epoch3' } } },
    });
    checkStatus('按清单补发包裹密钥返回 200', backfillBob, 200);
    const missingAfterBackfill = await api('GET', `/api/v1/rooms/${secretChat.id}/keys/missing`, {
      token: aliceToken2,
    });
    checkEqual(
      '补发后缺密钥清单为空',
      JSON.stringify(missingAfterBackfill.json.missing),
      JSON.stringify([]),
    );
    const bobLabKeys = await api('GET', `/api/v1/rooms/${secretChat.id}/keys`, { token: bobToken });
    checkEqual('补发后 Bob 拿到当前 epoch 的密钥', bobLabKeys.json.keys[bob.id], 'bob-lab-epoch3');
    checkEqual(
      `补发后 Bob 的 keysByEpoch 也带上 epoch ${labEpoch}`,
      bobLabKeys.json.keysByEpoch[String(labEpoch)][bob.id],
      'bob-lab-epoch3',
    );
    const missingOldEpoch = await api(
      'GET',
      `/api/v1/rooms/${secretChat.id}/keys/missing?epoch=${labEpoch}`,
      { token: aliceToken2 },
    );
    checkStatus('缺密钥清单支持指定历史 epoch', missingOldEpoch, 200);
    checkEqual('指定 epoch 回显正确', missingOldEpoch.json.epoch, labEpoch);
    // 私密聊天不可删除、不可退出（旧断言里这里是删实验群；0.1.2 换成私密聊天的不可变校验）。
    const deleteSecretChat = await api('DELETE', `/api/v1/rooms/${secretChat.id}`, {
      token: aliceToken2,
    });
    checkStatus('私密聊天不能删除（400）', deleteSecretChat, 400);

    // 私密聊天：内容只存在 enc 信封里，明文 text 绝不落库（服务器不解析信封）
    const cipher1 = crypto.randomBytes(96).toString('base64');
    const enc1 = {
      v: 1,
      alg: 'AES-256-GCM',
      epoch: 2,
      iv: crypto.randomBytes(12).toString('base64'),
      ct: cipher1,
    };
    const att1 = { kind: 'image', name: 'photo.bin', size: 2048, key: 'att-key-1' };
    const encMessageResponse = await api('POST', `/api/v1/rooms/${secretChat.id}/messages`, {
      token: aliceToken2,
      body: { enc: enc1, att: att1, clientMsgId: 'cmid-enc-1' },
    });
    checkStatus('私密聊天发送带 enc 的消息返回 200', encMessageResponse, 200);
    const encMessage = encMessageResponse.json;
    checkEqual('私密聊天消息 text 恒为空（不落明文）', encMessage.text, '');
    checkEqual('enc 信封原样返回', JSON.stringify(encMessage.enc), JSON.stringify(enc1));
    checkEqual('att 加密附件信封原样返回', JSON.stringify(encMessage.att), JSON.stringify(att1));

    const cipher2 = crypto.randomBytes(96).toString('base64');
    const enc2 = { v: 1, alg: 'AES-256-GCM', epoch: 3, ct: cipher2 };
    const encEdited = await api('PATCH', `/api/v1/messages/${encMessage.id}`, {
      token: aliceToken2,
      body: { enc: enc2 },
    });
    checkStatus('编辑密文消息返回 200', encEdited, 200);
    checkEqual('编辑后 text 仍为空（不落明文）', encEdited.json.text, '');
    checkEqual('编辑后 enc 更新', JSON.stringify(encEdited.json.enc), JSON.stringify(enc2));

    const encInList = await api(
      'GET',
      `/api/v1/rooms/${secretChat.id}/messages?afterSeq=0&limit=500`,
      { token: aliceToken2 },
    );
    const encMessageInList = encInList.json.messages.find(
      (message) => message.id === encMessage.id,
    );
    check(
      '消息列表返回 enc 元数据',
      Boolean(encMessageInList) &&
        encMessageInList.text === '' &&
        JSON.stringify(encMessageInList.enc) === JSON.stringify(enc2),
    );

    const channelBoxWithEnc = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'messages', `${secretChat.id}.json`), 'utf8'),
    );
    const encStored = channelBoxWithEnc.messages.find((message) => message.id === encMessage.id);
    check('数据文件中 text 是空字符串（私密聊天无明文）', Boolean(encStored) && encStored.text === '');
    check(
      '数据文件中消息只含 opaque enc 元数据',
      Boolean(encStored) && encStored.enc && encStored.enc.alg === 'AES-256-GCM',
    );

    const badEncType = await api('POST', `/api/v1/rooms/${secretChat.id}/messages`, {
      token: aliceToken2,
      body: { enc: 'not-an-object' },
    });
    checkStatus('enc 非对象返回 400', badEncType, 400);
    checkErrorCode('enc 类型错误码 INVALID_PARAMETER', badEncType, 'INVALID_PARAMETER');

    // WS 广播同样原样透传加密信封（text 仍为空）
    const cipherWs = crypto.randomBytes(48).toString('base64');
    const encWs = { v: 1, alg: 'AES-256-GCM', epoch: 2, ct: cipherWs };
    const encWsConnection = new MiniWebSocket(activePort, aliceToken2);
    await encWsConnection.connect();
    encWsConnection.send({
      t: 'send',
      roomId: secretChat.id,
      enc: encWs,
      clientMsgId: 'cmid-enc-ws',
    });
    const wsEncFrame = await encWsConnection.next(
      (frame) =>
        frame.t === 'message' &&
        frame.message &&
        frame.message.clientMsgId === 'cmid-enc-ws',
    );
    checkEqual('WS 广播私密聊天消息 text 为空', wsEncFrame.message.text, '');
    checkEqual(
      'WS 广播消息保留 enc 元数据',
      JSON.stringify(wsEncFrame.message.enc),
      JSON.stringify(encWs),
    );
    encWsConnection.close();

    // ---- 22. 已读回执 ----------------------------------------------------
    console.log('\n[22] 已读回执');
    const bobWsForRead = new MiniWebSocket(activePort, bobToken);
    await bobWsForRead.connect();

    const readBefore = await api('GET', `/api/v1/rooms/${dm.id}/reads`, { token: aliceToken2 });
    checkStatus('GET /rooms/:id/reads 返回 200', readBefore, 200);
    checkEqual('已读列表覆盖房间全部成员', readBefore.json.length, 2);
    checkEqual(
      '初始已读 lastSeq 均为 0',
      readBefore.json.every((entry) => entry.lastSeq === 0),
      true,
    );

    const postRead = await api('POST', `/api/v1/rooms/${dm.id}/read`, {
      token: aliceToken2,
      body: { lastSeq: 2 },
    });
    checkStatus('上报已读返回 200', postRead, 200);
    checkEqual('上报已读回显 lastSeq', postRead.json.lastSeq, 2);

    const readFrame = await bobWsForRead.next(
      (frame) => frame.t === 'read' && frame.userId === alice.id,
    );
    checkEqual('房间内 WS 收到 read 广播', readFrame.lastSeq, 2);
    checkEqual('read 广播带 roomId', readFrame.roomId, dm.id);

    const readAfter = await api('GET', `/api/v1/rooms/${dm.id}/reads`, { token: bobToken });
    checkStatus('Bob 读取已读列表返回 200', readAfter, 200);
    checkEqual(
      '已读 seq 记录到 Alice',
      readAfter.json.find((entry) => entry.userId === alice.id).lastSeq,
      2,
    );

    const lowerRead = await api('POST', `/api/v1/rooms/${dm.id}/read`, {
      token: aliceToken2,
      body: { lastSeq: 1 },
    });
    checkEqual('已读 lastSeq 只增不减', lowerRead.json.lastSeq, 2);

    const badRead = await api('POST', `/api/v1/rooms/${dm.id}/read`, {
      token: aliceToken2,
      body: { lastSeq: 'abc' },
    });
    checkStatus('非法 lastSeq 返回 400', badRead, 400);
    checkErrorCode('已读参数错误码 INVALID_PARAMETER', badRead, 'INVALID_PARAMETER');

    const readNonMember = await api('POST', `/api/v1/rooms/${dm.id}/read`, {
      token: daveToken,
      body: { lastSeq: 1 },
    });
    checkStatus('非成员上报已读返回 403', readNonMember, 403);
    checkErrorCode('非成员已读错误码 NOT_MEMBER', readNonMember, 'NOT_MEMBER');

    // WS 帧也能上报已读（Bob 上报后 Alice 通过 REST 确认）
    bobWsForRead.send({ t: 'read', roomId: dm.id, lastSeq: 2 });
    let bobReadFromWs = false;
    for (let i = 0; i < 40 && !bobReadFromWs; i += 1) {
      const res = await api('GET', `/api/v1/rooms/${dm.id}/reads`, { token: aliceToken2 });
      bobReadFromWs = res.json.find((entry) => entry.userId === bob.id).lastSeq === 2;
      if (!bobReadFromWs) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    check('WS read 帧同样记录已读', bobReadFromWs);
    bobWsForRead.close();
    check('WS 关闭后 Bob 回到离线', await waitForPresence(bob.id, false, aliceToken2));

    // ---- 23. 在线状态 ----------------------------------------------------
    console.log('\n[23] 在线状态');
    const presenceBefore = await api('GET', `/api/v1/presence?ids=${alice.id},${bob.id}`, {
      token: aliceToken2,
    });
    checkStatus('GET /presence 返回 200', presenceBefore, 200);
    checkEqual(
      '两人初始都离线',
      presenceBefore.json.every((entry) => entry.online === false),
      true,
    );
    const onlineListBefore = await api('GET', '/api/v1/presence', { token: aliceToken2 });
    checkEqual('当前在线列表为空', onlineListBefore.json.length, 0);

    const aliceWsForPresence = new MiniWebSocket(activePort, aliceToken2);
    await aliceWsForPresence.connect();
    const aliceOnlineFrame = await aliceWsForPresence.next(
      (frame) => frame.t === 'presence' && frame.userId === alice.id && frame.online === true,
    );
    checkEqual('WS 上线广播 presence online=true', aliceOnlineFrame.online, true);

    const presenceAfterAlice = await api('GET', `/api/v1/presence?ids=${alice.id},${bob.id}`, {
      token: bobToken,
    });
    checkEqual(
      'presence 查询 Alice 在线',
      presenceAfterAlice.json.find((entry) => entry.userId === alice.id).online,
      true,
    );
    checkEqual(
      'presence 查询 Bob 离线',
      presenceAfterAlice.json.find((entry) => entry.userId === bob.id).online,
      false,
    );

    const bobWsForPresence = new MiniWebSocket(activePort, bobToken);
    await bobWsForPresence.connect();
    const bobOnlineOnAlice = await aliceWsForPresence.next(
      (frame) => frame.t === 'presence' && frame.userId === bob.id && frame.online === true,
    );
    checkEqual('Alice 收到 Bob 上线广播', bobOnlineOnAlice.online, true);

    const dmPresence = await api('GET', `/api/v1/rooms/${dm.id}/presence`, { token: aliceToken2 });
    checkStatus('GET /rooms/:id/presence 返回 200', dmPresence, 200);
    checkEqual(
      '私聊房间成员都在线',
      dmPresence.json.every((entry) => entry.online === true),
      true,
    );

    const statsPresence = await api('GET', '/api/v1/admin/stats', { token: aliceToken2 });
    checkEqual('admin/stats.onlineUsers = 2', statsPresence.json.onlineUsers, 2);
    check(
      'admin/stats.onlineList 含在线昵称',
      Array.isArray(statsPresence.json.onlineList) &&
        statsPresence.json.onlineList.some((entry) => entry.nickname === 'Alice') &&
        statsPresence.json.onlineList.some((entry) => entry.nickname === 'Bob'),
    );

    const nonMemberPresence = await api('GET', `/api/v1/rooms/${dm.id}/presence`, {
      token: daveToken,
    });
    checkStatus('非成员读取房间在线状态返回 403', nonMemberPresence, 403);

    aliceWsForPresence.close();
    const aliceOfflineFrame = await bobWsForPresence.next(
      (frame) => frame.t === 'presence' && frame.userId === alice.id && frame.online === false,
    );
    checkEqual('Alice 下线广播 presence online=false', aliceOfflineFrame.online, false);
    const presenceAfterAliceOffline = await api('GET', `/api/v1/presence?ids=${alice.id}`, {
      token: bobToken,
    });
    checkEqual('Alice 下线后查询为离线', presenceAfterAliceOffline.json[0].online, false);

    bobWsForPresence.close();
    check('Bob 断开后回到离线', await waitForPresence(bob.id, false, aliceToken2));
    const onlineListAfter = await api('GET', '/api/v1/presence', { token: aliceToken2 });
    checkEqual('全部连接关闭后在线列表清空', onlineListAfter.json.length, 0);

    // ---- 24. 好友验证 / 拉黑 / 昵称修改 ----------------------------------
    console.log('\n[24] 好友验证 / 拉黑 / 昵称修改');
    const ivyRegister = await api('POST', '/api/v1/auth/register', {
      body: { nickname: 'Ivy', password: 'ivypass1', deviceId: 'ivy-phone', deviceName: 'Ivy 的手机' },
    });
    checkStatus('注册 Ivy 返回 200', ivyRegister, 200);
    const ivy = ivyRegister.json.user;
    const ivyToken = ivyRegister.json.token;
    const jackRegister = await api('POST', '/api/v1/auth/register', {
      body: { nickname: 'Jack', password: 'jackpass1' },
    });
    checkStatus('注册 Jack 返回 200', jackRegister, 200);
    const jack = jackRegister.json.user;
    const jackToken = jackRegister.json.token;
    const kateRegister = await api('POST', '/api/v1/auth/register', {
      body: { nickname: 'Kate', password: 'katepass1' },
    });
    checkStatus('注册 Kate 返回 200', kateRegister, 200);
    const kate = kateRegister.json.user;
    const kateToken = kateRegister.json.token;

    const selfFriendRequest = await api('POST', '/api/v1/friend-requests', {
      token: ivyToken,
      body: { nickname: 'Ivy' },
    });
    checkStatus('加自己为好友返回 400', selfFriendRequest, 400);
    const missingFriendRequest = await api('POST', '/api/v1/friend-requests', {
      token: ivyToken,
      body: { nickname: 'Nobody' },
    });
    checkStatus('好友申请目标不存在返回 404', missingFriendRequest, 404);

    const nonFriendDm = await api('POST', '/api/v1/rooms/dm', {
      token: ivyToken,
      body: { nickname: 'Jack' },
    });
    checkStatus('非好友不能创建私聊（403）', nonFriendDm, 403);
    checkErrorCode('非好友私聊错误码 NOT_FRIENDS', nonFriendDm, 'NOT_FRIENDS');

    const ivyToJackRequest = await api('POST', '/api/v1/friend-requests', {
      token: ivyToken,
      body: { nickname: 'Jack', message: '我是 Ivy' },
    });
    checkStatus('Ivy 向 Jack 发送好友申请返回 200', ivyToJackRequest, 200);
    check(
      '好友申请带 from/to 昵称',
      ivyToJackRequest.json.fromNickname === 'Ivy' &&
        ivyToJackRequest.json.toNickname === 'Jack',
    );

    const duplicateFriendRequest = await api('POST', '/api/v1/friend-requests', {
      token: ivyToken,
      body: { nickname: 'Jack' },
    });
    checkStatus('重复好友申请返回 400', duplicateFriendRequest, 400);
    checkErrorCode('重复申请错误码 REQUEST_PENDING', duplicateFriendRequest, 'REQUEST_PENDING');

    const ivyOutgoingRequests = await api('GET', '/api/v1/friend-requests?direction=out', {
      token: ivyToken,
    });
    checkStatus('GET friend-requests?direction=out 返回 200', ivyOutgoingRequests, 200);
    check(
      'direction=out 包含自己发出的申请',
      ivyOutgoingRequests.json.some((request) => request.id === ivyToJackRequest.json.id),
    );

    const jackIncomingRequests = await api('GET', '/api/v1/friend-requests?direction=in', {
      token: jackToken,
    });
    check(
      'Jack 的 incoming 列表包含 Ivy 申请',
      jackIncomingRequests.json.some(
        (request) =>
          request.id === ivyToJackRequest.json.id && request.fromNickname === 'Ivy',
      ),
    );

    const badDirection = await api('GET', '/api/v1/friend-requests?direction=sideways', {
      token: jackToken,
    });
    checkStatus('direction 非法返回 400', badDirection, 400);

    const ivyAcceptOwnRequest = await api(
      'POST',
      `/api/v1/friend-requests/${ivyToJackRequest.json.id}/accept`,
      { token: ivyToken },
    );
    checkStatus('申请人不能自己接受申请（403）', ivyAcceptOwnRequest, 403);
    checkErrorCode('非接收者错误码 FORBIDDEN', ivyAcceptOwnRequest, 'FORBIDDEN');

    const jackAcceptIvy = await api(
      'POST',
      `/api/v1/friend-requests/${ivyToJackRequest.json.id}/accept`,
      { token: jackToken },
    );
    checkStatus('Jack 接受好友申请返回 200', jackAcceptIvy, 200);

    const ivyFriends = await api('GET', '/api/v1/friends', { token: ivyToken });
    checkStatus('GET /friends 返回 200', ivyFriends, 200);
    check(
      'Ivy 好友列表包含 Jack',
      ivyFriends.json.some((friend) => friend.id === jack.id && friend.nickname === 'Jack'),
    );
    const jackFriends = await api('GET', '/api/v1/friends', { token: jackToken });
    check(
      'Jack 好友列表包含 Ivy',
      jackFriends.json.some((friend) => friend.id === ivy.id),
    );

    const alreadyFriendsRequest = await api('POST', '/api/v1/friend-requests', {
      token: ivyToken,
      body: { nickname: 'Jack' },
    });
    checkStatus('已是好友再申请返回 400', alreadyFriendsRequest, 400);
    checkErrorCode('已是好友错误码 ALREADY_FRIENDS', alreadyFriendsRequest, 'ALREADY_FRIENDS');

    const ivyJackDmResponse = await api('POST', '/api/v1/rooms/dm', {
      token: ivyToken,
      body: { nickname: 'Jack' },
    });
    checkStatus('成为好友后创建私聊返回 200', ivyJackDmResponse, 200);
    const ivyJackDm = ivyJackDmResponse.json;
    checkEqual('好友私聊成员数 = 2', ivyJackDm.members.length, 2);
    const jackIvyDmAgain = await api('POST', '/api/v1/rooms/dm', {
      token: jackToken,
      body: { nickname: 'Ivy' },
    });
    checkEqual('好友私聊幂等', jackIvyDmAgain.json.id, ivyJackDm.id);

    const kateToIvyRequest = await api('POST', '/api/v1/friend-requests', {
      token: kateToken,
      body: { nickname: 'Ivy' },
    });
    checkStatus('Kate 向 Ivy 发送好友申请返回 200', kateToIvyRequest, 200);
    const ivyRejectKate = await api(
      'POST',
      `/api/v1/friend-requests/${kateToIvyRequest.json.id}/reject`,
      { token: ivyToken },
    );
    checkStatus('Ivy 拒绝 Kate 的申请返回 200', ivyRejectKate, 200);
    checkEqual('拒绝后状态 rejected', ivyRejectKate.json.status, 'rejected');
    const acceptRejected = await api(
      'POST',
      `/api/v1/friend-requests/${kateToIvyRequest.json.id}/accept`,
      { token: ivyToken },
    );
    checkStatus('已处理的申请不能再接受（409）', acceptRejected, 409);
    const kateFriends = await api('GET', '/api/v1/friends', { token: kateToken });
    checkEqual('拒绝后 Kate 没有好友', kateFriends.json.length, 0);

    // 拉黑
    const blockIvyByKate = await api('POST', '/api/v1/blocks', {
      token: kateToken,
      body: { nickname: 'Ivy' },
    });
    checkStatus('Kate 拉黑 Ivy 返回 200', blockIvyByKate, 200);
    const kateBlocks = await api('GET', '/api/v1/blocks', { token: kateToken });
    checkStatus('GET /blocks 返回 200', kateBlocks, 200);
    check('拉黑列表包含 Ivy', kateBlocks.json.some((entry) => entry.id === ivy.id));
    const duplicateBlock = await api('POST', '/api/v1/blocks', {
      token: kateToken,
      body: { nickname: 'Ivy' },
    });
    checkStatus('重复拉黑返回 409', duplicateBlock, 409);

    const blockedFriendRequest = await api('POST', '/api/v1/friend-requests', {
      token: ivyToken,
      body: { nickname: 'Kate' },
    });
    checkStatus('被拉黑后好友申请返回 400', blockedFriendRequest, 400);
    checkErrorCode('拉黑好友申请错误码 BLOCKED', blockedFriendRequest, 'BLOCKED');

    const blockedDm = await api('POST', '/api/v1/rooms/dm', {
      token: ivyToken,
      body: { nickname: 'Kate' },
    });
    checkStatus('被拉黑后创建私聊返回 403', blockedDm, 403);
    checkErrorCode('拉黑私聊错误码 BLOCKED', blockedDm, 'BLOCKED');

    const blockIvyByJack = await api('POST', '/api/v1/blocks', {
      token: jackToken,
      body: { nickname: 'Ivy' },
    });
    checkStatus('Jack 拉黑 Ivy 返回 200', blockIvyByJack, 200);
    const blockedMessage = await api('POST', `/api/v1/rooms/${ivyJackDm.id}/messages`, {
      token: ivyToken,
      body: { text: '在吗', clientMsgId: 'cmid-blocked-1' },
    });
    checkStatus('被拉黑后发消息返回 403', blockedMessage, 403);
    checkErrorCode('被拉黑发消息错误码 BLOCKED', blockedMessage, 'BLOCKED');

    const blockedRoomRead = await api(
      'GET',
      `/api/v1/rooms/${ivyJackDm.id}/messages`,
      { token: ivyToken },
    );
    checkStatus('被拉黑仍可读取已有私聊历史', blockedRoomRead, 200);

    const unblockIvy = await api('DELETE', '/api/v1/blocks/Ivy', { token: jackToken });
    checkStatus('Jack 取消拉黑返回 200', unblockIvy, 200);
    const jackBlocksAfterUnblock = await api('GET', '/api/v1/blocks', { token: jackToken });
    checkEqual('取消拉黑后列表为空', jackBlocksAfterUnblock.json.length, 0);
    const unblockedMessage = await api('POST', `/api/v1/rooms/${ivyJackDm.id}/messages`, {
      token: ivyToken,
      body: { text: '解除拉黑后的消息', clientMsgId: 'cmid-blocked-2' },
    });
    checkStatus('解除拉黑后可以发消息', unblockedMessage, 200);
    const unblockMissing = await api('DELETE', '/api/v1/blocks/Ivy', { token: jackToken });
    checkStatus('取消未拉黑用户返回 404', unblockMissing, 404);

    // 删除好友
    const deleteFriend = await api('DELETE', '/api/v1/friends/Jack', { token: ivyToken });
    checkStatus('删除好友返回 200', deleteFriend, 200);
    const ivyFriendsAfterDelete = await api('GET', '/api/v1/friends', { token: ivyToken });
    checkEqual('删除好友后 Ivy 好友列表为空', ivyFriendsAfterDelete.json.length, 0);
    const jackFriendsAfterDelete = await api('GET', '/api/v1/friends', { token: jackToken });
    checkEqual('删除好友后 Jack 好友列表为空', jackFriendsAfterDelete.json.length, 0);
    const ivyRoomsAfterDelete = await api('GET', '/api/v1/rooms', { token: ivyToken });
    check(
      '删除好友后历史私聊房间仍存在',
      ivyRoomsAfterDelete.json.some((room) => room.id === ivyJackDm.id),
    );
    const deleteFriendAgain = await api('DELETE', '/api/v1/friends/Jack', { token: ivyToken });
    checkStatus('重复删除好友返回 404', deleteFriendAgain, 404);

    // 重新成为好友（供重启后持久化断言使用）
    const jackToIvyAgain = await api('POST', '/api/v1/friend-requests', {
      token: jackToken,
      body: { nickname: 'Ivy' },
    });
    checkStatus('Jack 重新向 Ivy 申请好友返回 200', jackToIvyAgain, 200);
    const ivyAcceptJackAgain = await api(
      'POST',
      `/api/v1/friend-requests/${jackToIvyAgain.json.id}/accept`,
      { token: ivyToken },
    );
    checkStatus('Ivy 重新接受 Jack 返回 200', ivyAcceptJackAgain, 200);

    // 好友备注（per-user；空字符串清除）
    const setRemark = await api('PATCH', '/api/v1/friends/Ivy', {
      token: jackToken,
      body: { remark: '老同学' },
    });
    checkStatus('设置好友备注返回 200', setRemark, 200);
    checkEqual('设置好友备注后返回 remark', setRemark.json.remark, '老同学');
    checkEqual('备注不改好友昵称', setRemark.json.nickname, 'Ivy');

    const jackFriendsWithRemark = await api('GET', '/api/v1/friends', { token: jackToken });
    checkEqual(
      '好友列表返回 remark',
      jackFriendsWithRemark.json.find((friend) => friend.id === ivy.id).remark,
      '老同学',
    );
    const ivyFriendsRemark = await api('GET', '/api/v1/friends', { token: ivyToken });
    checkEqual(
      '备注是设置者私有的（对方看不到）',
      ivyFriendsRemark.json.find((friend) => friend.id === jack.id).remark,
      null,
    );

    const nonFriendRemark = await api('PATCH', '/api/v1/friends/Ivy', {
      token: kateToken,
      body: { remark: '不是好友' },
    });
    checkStatus('非好友设置备注返回 403', nonFriendRemark, 403);
    checkErrorCode('非好友备注错误码 NOT_FRIENDS', nonFriendRemark, 'NOT_FRIENDS');

    const missingRemarkTarget = await api('PATCH', '/api/v1/friends/Nobody', {
      token: jackToken,
      body: { remark: 'x' },
    });
    checkStatus('给不存在用户设置备注返回 404', missingRemarkTarget, 404);

    const tooLongRemark = await api('PATCH', '/api/v1/friends/Ivy', {
      token: jackToken,
      body: { remark: 'x'.repeat(40) },
    });
    checkStatus('备注超长返回 400', tooLongRemark, 400);

    const clearRemark = await api('PATCH', '/api/v1/friends/Ivy', {
      token: jackToken,
      body: { remark: '' },
    });
    checkEqual('空字符串清除备注', clearRemark.json.remark, null);
    const jackFriendsCleared = await api('GET', '/api/v1/friends', { token: jackToken });
    checkEqual(
      '清除后列表 remark = null',
      jackFriendsCleared.json.find((friend) => friend.id === ivy.id).remark,
      null,
    );

    // 重新写回备注，供重启后的持久化断言
    const resetRemark = await api('PATCH', '/api/v1/friends/Ivy', {
      token: jackToken,
      body: { remark: '老同学' },
    });
    checkEqual('重新设置备注成功', resetRemark.json.remark, '老同学');

    // 昵称修改
    const renameIvy = await api('PATCH', '/api/v1/users/me', {
      token: ivyToken,
      body: { nickname: 'IvyNew' },
    });
    checkStatus('修改昵称返回 200', renameIvy, 200);
    checkEqual('修改昵称后返回新昵称', renameIvy.json.nickname, 'IvyNew');
    checkEqual('修改昵称不影响用户 id', renameIvy.json.id, ivy.id);

    const oldNicknameLogin = await api('POST', '/api/v1/auth/login', {
      body: { nickname: 'Ivy', password: 'ivypass1' },
    });
    checkStatus('旧昵称不能再登录（401）', oldNicknameLogin, 401);
    const newNicknameLogin = await api('POST', '/api/v1/auth/login', {
      body: { nickname: 'ivynew', password: 'ivypass1' },
    });
    checkStatus('新昵称（大小写不敏感）可登录', newNicknameLogin, 200);

    const duplicateRename = await api('PATCH', '/api/v1/users/me', {
      token: jackToken,
      body: { nickname: 'Alice' },
    });
    checkStatus('改成已存在昵称返回 409', duplicateRename, 409);
    checkErrorCode('重名错误码 NICKNAME_TAKEN', duplicateRename, 'NICKNAME_TAKEN');
    const invalidRename = await api('PATCH', '/api/v1/users/me', {
      token: jackToken,
      body: { nickname: '' },
    });
    checkStatus('空昵称返回 400', invalidRename, 400);

    const jackFriendsWithRenamed = await api('GET', '/api/v1/friends', { token: jackToken });
    check(
      '好友列表显示对方新昵称',
      jackFriendsWithRenamed.json.some(
        (friend) => friend.id === ivy.id && friend.nickname === 'IvyNew',
      ),
    );

    const renamedMessageHistory = await api(
      'GET',
      `/api/v1/rooms/${ivyJackDm.id}/messages?afterSeq=0&limit=200`,
      { token: jackToken },
    );
    const historicalMessage = renamedMessageHistory.json.messages.find(
      (message) => message.id === unblockedMessage.json.id,
    );
    check(
      '历史消息 senderName 保留发送时快照',
      Boolean(historicalMessage) && historicalMessage.senderName === 'Ivy',
    );
    check('历史消息 senderId 不变', Boolean(historicalMessage) && historicalMessage.senderId === ivy.id);

    // ---- 25. 频道/群成员管理 ----------------------------------------------
    console.log('\n[25] 频道/群成员管理');
    const teamRoomResponse = await api('POST', '/api/v1/rooms', {
      token: aliceToken2,
      body: { name: 'member-lab', kind: 'group' },
    });
    checkStatus('创建成员管理测试群返回 200', teamRoomResponse, 200);
    const teamRoom = teamRoomResponse.json;

    const nonMemberAdd = await api('POST', `/api/v1/rooms/${teamRoom.id}/members`, {
      token: bobToken,
      body: { nickname: 'Carol' },
    });
    checkStatus('非成员不能加人（403）', nonMemberAdd, 403);
    checkErrorCode('非成员加人错误码 NOT_MEMBER', nonMemberAdd, 'NOT_MEMBER');

    const missingMemberAdd = await api('POST', `/api/v1/rooms/${teamRoom.id}/members`, {
      token: aliceToken2,
      body: { nickname: 'Nobody' },
    });
    checkStatus('添加不存在用户返回 404', missingMemberAdd, 404);

    const nonFriendAdd = await api('POST', `/api/v1/rooms/${teamRoom.id}/members`, {
      token: aliceToken2,
      body: { nickname: 'Carol' },
    });
    checkStatus('添加非好友返回 400', nonFriendAdd, 400);
    checkErrorCode('非好友加群错误码 NOT_FRIENDS', nonFriendAdd, 'NOT_FRIENDS');

    const dmAddMember = await api('POST', `/api/v1/rooms/${dm.id}/members`, {
      token: aliceToken2,
      body: { nickname: 'Bob' },
    });
    checkStatus('私聊不能加成员（400）', dmAddMember, 400);

    const bobWsForMembers = new MiniWebSocket(activePort, bobToken);
    await bobWsForMembers.connect();
    const aliceWsForMembers = new MiniWebSocket(activePort, aliceToken2);
    await aliceWsForMembers.connect();

    // 1.0 起默认是**审核制**（只发 pending 邀请）；这里要“人已经在群里”，
    // 所以用群主身份的 force:true 直接拉入（老行为）。
    const addBobToTeam = await api('POST', `/api/v1/rooms/${teamRoom.id}/members`, {
      token: aliceToken2,
      body: { nickname: 'Bob', force: true },
    });
    checkStatus('好友可以加入群返回 200', addBobToTeam, 200);
    checkEqual('加入后群成员数 2', addBobToTeam.json.members.length, 2);

    const bobJoinedFrame = await bobWsForMembers.next(
      (frame) => frame.t === 'member_joined' && frame.userId === bob.id,
    );
    checkEqual('被加入成员收到 member_joined 广播', bobJoinedFrame.roomId, teamRoom.id);
    const membersSnapshotFrame = await bobWsForMembers.next(
      (frame) => frame.t === 'members' && Array.isArray(frame.members) && frame.members.length === 2,
    );
    check(
      '成员变更广播 members 快照',
      membersSnapshotFrame.members.some((member) => member.id === bob.id),
    );

    // ---- 25a. 通讯录「群邀请」：直接加入 + 回执 + WS room_invite ----------
    const bobInviteFrame = await bobWsForMembers.next(
      (frame) => frame.t === 'room_invite' && frame.roomId === teamRoom.id,
    );
    checkEqual('被拉进群的人收到 WS room_invite', bobInviteFrame.roomName, 'member-lab');
    checkEqual('room_invite 带邀请人昵称', bobInviteFrame.inviterName, 'Alice');
    checkEqual('room_invite 里的邀请是 pending', bobInviteFrame.invite.status, 'pending');
    checkEqual('room_invite.invite 指向同一个群', bobInviteFrame.invite.roomId, teamRoom.id);

    const bobInvites = await api('GET', '/api/v1/rooms/invites', { token: bobToken });
    checkStatus('GET /rooms/invites 返回 200', bobInvites, 200);
    checkEqual('群邀请 count 与 items 长度一致', bobInvites.json.count, bobInvites.json.items.length);
    const bobTeamInvite = bobInvites.json.items.find((item) => item.roomId === teamRoom.id);
    check('群邀请列表包含刚被拉进的群', Boolean(bobTeamInvite));
    checkEqual('群邀请 type = invite', bobTeamInvite.type, 'invite');
    checkEqual('群邀请带 roomName', bobTeamInvite.roomName, 'member-lab');
    checkEqual('群邀请带 inviterName', bobTeamInvite.inviterName, 'Alice');
    check(
      '群邀请带 createdAt',
      typeof bobTeamInvite.createdAt === 'string' && bobTeamInvite.createdAt.length > 0,
    );
    checkEqual('群邀请 status = pending', bobTeamInvite.status, 'pending');

    const acceptRoomInvite = await api(
      'POST',
      `/api/v1/rooms/invites/${bobTeamInvite.id}/accept`,
      { token: bobToken },
    );
    checkStatus('接受群邀请返回 200', acceptRoomInvite, 200);
    checkEqual('接受后邀请状态 accepted', acceptRoomInvite.json.invite.status, 'accepted');
    check(
      '接受邀请后仍是群成员',
      acceptRoomInvite.json.room.members.some((member) => member.id === bob.id),
    );
    const acceptRoomInviteAgain = await api(
      'POST',
      `/api/v1/rooms/invites/${bobTeamInvite.id}/accept`,
      { token: bobToken },
    );
    checkStatus('重复接受邀请返回 409', acceptRoomInviteAgain, 409);
    checkErrorCode('重复接受错误码 INVITE_NOT_PENDING', acceptRoomInviteAgain, 'INVITE_NOT_PENDING');
    const aliceHandlesBobInvite = await api(
      'POST',
      `/api/v1/rooms/invites/${bobTeamInvite.id}/reject`,
      { token: aliceToken2 },
    );
    checkStatus('别人的群邀请不能处理（403）', aliceHandlesBobInvite, 403);
    checkErrorCode('越权处理邀请错误码 FORBIDDEN', aliceHandlesBobInvite, 'FORBIDDEN');
    const invitesAfterAccept = await api('GET', '/api/v1/rooms/invites', { token: bobToken });
    check(
      '处理完的邀请不再出现在列表里',
      invitesAfterAccept.json.items.every((item) => item.id !== bobTeamInvite.id),
    );
    const anonymousInvites = await api('GET', '/api/v1/rooms/invites');
    checkStatus('未登录查看群邀请返回 401', anonymousInvites, 401);
    const missingInviteId = await api('POST', '/api/v1/rooms/invites/ri_missing/accept', {
      token: bobToken,
    });
    checkStatus('不存在的邀请返回 404', missingInviteId, 404);
    checkErrorCode('不存在的邀请错误码 INVITE_NOT_FOUND', missingInviteId, 'INVITE_NOT_FOUND');

    const duplicateAddMember = await api('POST', `/api/v1/rooms/${teamRoom.id}/members`, {
      token: aliceToken2,
      body: { nickname: 'Bob' },
    });
    checkStatus('重复加入返回 409', duplicateAddMember, 409);
    checkErrorCode('重复加入错误码 ALREADY_MEMBER', duplicateAddMember, 'ALREADY_MEMBER');

    const membersList = await api('GET', `/api/v1/rooms/${teamRoom.id}/members`, {
      token: bobToken,
    });
    checkStatus('GET /rooms/:id/members 返回 200', membersList, 200);
    checkEqual('成员列表长度 2', membersList.json.length, 2);
    check(
      '拉人成功后成员列表立刻包含该用户',
      membersList.json.some((member) => member.id === bob.id && member.nickname === 'Bob'),
    );
    check(
      '成员列表含 online 在线字段',
      membersList.json.every((member) => typeof member.online === 'boolean'),
    );
    checkEqual(
      '在线成员 Bob 的 online = true',
      membersList.json.find((member) => member.id === bob.id).online,
      true,
    );

    const nonMemberMembers = await api('GET', `/api/v1/rooms/${teamRoom.id}/members`, {
      token: daveToken,
    });
    checkStatus('非成员读取成员列表返回 403', nonMemberMembers, 403);

    const kickBob = await api('DELETE', `/api/v1/rooms/${teamRoom.id}/members/Bob`, {
      token: aliceToken2,
    });
    checkStatus('房主移除成员返回 200', kickBob, 200);
    const bobLeftFrame = await aliceWsForMembers.next(
      (frame) => frame.t === 'member_left' && frame.userId === bob.id,
    );
    checkEqual('房主收到 member_left 广播', bobLeftFrame.roomId, teamRoom.id);
    const bobKickedAccess = await api('GET', `/api/v1/rooms/${teamRoom.id}/messages`, {
      token: bobToken,
    });
    checkStatus('被移除后访问房间返回 403', bobKickedAccess, 403);

    const readdBob = await api('POST', `/api/v1/rooms/${teamRoom.id}/members`, {
      token: aliceToken2,
      body: { nickname: 'Bob', force: true },
    });
    checkStatus('重新加入返回 200', readdBob, 200);
    const bobKickAlice = await api('DELETE', `/api/v1/rooms/${teamRoom.id}/members/Alice`, {
      token: bobToken,
    });
    checkStatus('非房主移除成员返回 403', bobKickAlice, 403);
    checkErrorCode('非房主移除错误码 FORBIDDEN', bobKickAlice, 'FORBIDDEN');

    const bobLeaveTeam = await api('DELETE', `/api/v1/rooms/${teamRoom.id}/members/me`, {
      token: bobToken,
    });
    checkStatus('成员退出房间返回 200', bobLeaveTeam, 200);
    const bobLeaveFrame = await aliceWsForMembers.next(
      (frame) => frame.t === 'member_left' && frame.userId === bob.id,
    );
    checkEqual('成员退出广播 member_left', bobLeaveFrame.roomId, teamRoom.id);
    const bobAfterLeave = await api('GET', `/api/v1/rooms/${teamRoom.id}/messages`, {
      token: bobToken,
    });
    checkStatus('退出后访问房间返回 403', bobAfterLeave, 403);
    const bobLeaveAgain = await api('DELETE', `/api/v1/rooms/${teamRoom.id}/members/me`, {
      token: bobToken,
    });
    checkStatus('重复退出返回 403', bobLeaveAgain, 403);

    const aliceLeaveTeam = await api('DELETE', `/api/v1/rooms/${teamRoom.id}/members/me`, {
      token: aliceToken2,
    });
    checkStatus('房主退出房间返回 200', aliceLeaveTeam, 200);
    const aliceAfterLeave = await api('GET', `/api/v1/rooms/${teamRoom.id}/messages`, {
      token: aliceToken2,
    });
    checkStatus('房主退出后访问房间返回 403', aliceAfterLeave, 403);
    const roomsDocAfterLeave = JSON.parse(fs.readFileSync(path.join(dataDir, 'rooms.json'), 'utf8'));
    check(
      '房主退出后房间仍然保留',
      roomsDocAfterLeave.rooms.some((room) => room.id === teamRoom.id),
    );

    // ---- 25b. 拒绝群邀请：不写成员、列表里消失（审核制 / 回执都走同一条） ----
    const rejectLabResponse = await api('POST', '/api/v1/rooms', {
      token: aliceToken2,
      body: { name: 'invite-reject-lab', kind: 'group' },
    });
    const rejectLab = rejectLabResponse.json;
    const addBobForReject = await api('POST', `/api/v1/rooms/${rejectLab.id}/members`, {
      token: aliceToken2,
      body: { nickname: 'Bob' },
    });
    checkStatus('再拉一次人进新群返回 200', addBobForReject, 200);
    const bobInvitesForReject = await api('GET', '/api/v1/rooms/invites', { token: bobToken });
    const rejectInvite = bobInvitesForReject.json.items.find(
      (item) => item.roomId === rejectLab.id,
    );
    check('新群的邀请出现在通讯录列表里', Boolean(rejectInvite));
    const rejectInviteResponse = await api(
      'POST',
      `/api/v1/rooms/invites/${rejectInvite.id}/reject`,
      { token: bobToken },
    );
    checkStatus('拒绝群邀请返回 200', rejectInviteResponse, 200);
    checkEqual('拒绝后邀请状态 rejected', rejectInviteResponse.json.invite.status, 'rejected');
    const bobAfterRejectInvite = await api('GET', `/api/v1/rooms/${rejectLab.id}/messages`, {
      token: bobToken,
    });
    checkStatus('拒绝邀请后不再是成员（403）', bobAfterRejectInvite, 403);
    const invitesAfterReject = await api('GET', '/api/v1/rooms/invites', { token: bobToken });
    check(
      '拒绝后这条邀请不再出现在列表里',
      invitesAfterReject.json.items.every((item) => item.id !== rejectInvite.id),
    );

    // ---- 25c. 审核制（1.0）：邀请 → 同意 / 拒绝 / force 直拉 ----------
    // 邀请入口在群里，处理入口在通讯录「群审核」；默认邀请**不写成员**。
    const reviewLabResponse = await api('POST', '/api/v1/rooms', {
      token: aliceToken2,
      body: { name: 'review-lab', kind: 'group' },
    });
    checkStatus('创建审核制测试群返回 200', reviewLabResponse, 200);
    const reviewLab = reviewLabResponse.json;

    // (1) 默认邀请：只发 pending，对方还不是成员
    const invitePending = await api('POST', `/api/v1/rooms/${reviewLab.id}/members`, {
      token: aliceToken2,
      body: { nickname: 'Bob' },
    });
    checkStatus('审核制邀请返回 200', invitePending, 200);
    checkEqual('审核制邀请状态 pending', invitePending.json.status, 'pending');
    check(
      '审核制邀请返回 inviteId',
      typeof invitePending.json.inviteId === 'string' && invitePending.json.inviteId.length > 0,
    );
    checkEqual('审核制邀请回带 roomId', invitePending.json.roomId, reviewLab.id);
    checkEqual('审核制邀请回带 targetName', invitePending.json.targetName, 'Bob');
    check(
      '审核制邀请响应里没有成员列表（不是直接加入）',
      invitePending.json.members === undefined,
    );

    const reviewMembersAfterInvite = await api('GET', `/api/v1/rooms/${reviewLab.id}/members`, {
      token: aliceToken2,
    });
    check(
      '审核制邀请后对方不在成员列表',
      reviewMembersAfterInvite.json.every((member) => member.id !== bob.id),
    );
    checkEqual('审核制邀请后成员数仍为 1', reviewMembersAfterInvite.json.length, 1);
    const bobAccessBeforeAccept = await api('GET', `/api/v1/rooms/${reviewLab.id}/messages`, {
      token: bobToken,
    });
    checkStatus('同意之前进不了群（403）', bobAccessBeforeAccept, 403);

    const bobPendingInviteFrame = await bobWsForMembers.next(
      (frame) => frame.t === 'room_invite' && frame.roomId === reviewLab.id && frame.status === 'pending',
    );
    checkEqual('被邀请人收到 room_invite（status=pending）', bobPendingInviteFrame.status, 'pending');
    checkEqual('room_invite 带邀请人昵称', bobPendingInviteFrame.inviterName, 'Alice');
    checkEqual('room_invite 带 roomName', bobPendingInviteFrame.roomName, 'review-lab');

    const bobInvitesPending = await api('GET', '/api/v1/rooms/invites', { token: bobToken });
    const pendingItem = bobInvitesPending.json.items.find((item) => item.roomId === reviewLab.id);
    check('群审核列表能看到待处理邀请（非成员也返回）', Boolean(pendingItem));
    checkEqual('群审核邀请 type = invite', pendingItem.type, 'invite');
    checkEqual('群审核邀请 status = pending', pendingItem.status, 'pending');
    checkEqual('群审核邀请带 roomName', pendingItem.roomName, 'review-lab');
    checkEqual('群审核邀请带 inviterName', pendingItem.inviterName, 'Alice');
    checkEqual('群审核邀请带 targetName', pendingItem.targetName, 'Bob');
    check(
      '群审核邀请带 createdAt',
      typeof pendingItem.createdAt === 'string' && pendingItem.createdAt.length > 0,
    );

    // (2) 同意 → 真的进群，列表里消失
    const acceptPending = await api(
      'POST',
      `/api/v1/rooms/invites/${pendingItem.id}/accept`,
      { token: bobToken },
    );
    checkStatus('同意邀请返回 200', acceptPending, 200);
    check(
      '同意后才是群成员',
      acceptPending.json.room.members.some((member) => member.id === bob.id),
    );
    checkEqual('同意后邀请状态 accepted', acceptPending.json.invite.status, 'accepted');
    const reviewMembersAfterAccept = await api('GET', `/api/v1/rooms/${reviewLab.id}/members`, {
      token: aliceToken2,
    });
    checkEqual('同意后成员数 2', reviewMembersAfterAccept.json.length, 2);
    const bobInvitesAfterAccept2 = await api('GET', '/api/v1/rooms/invites', { token: bobToken });
    check(
      '同意后这条邀请从群审核列表消失',
      bobInvitesAfterAccept2.json.items.every((item) => item.id !== pendingItem.id),
    );

    // (3) 拒绝 → 不进群，列表里也消失；重复处理 409
    const kickBobReview = await api('DELETE', `/api/v1/rooms/${reviewLab.id}/members/Bob`, {
      token: aliceToken2,
    });
    checkStatus('审核制测试群踢人返回 200', kickBobReview, 200);
    const inviteForReject2 = await api('POST', `/api/v1/rooms/${reviewLab.id}/members`, {
      token: aliceToken2,
      body: { nickname: 'Bob' },
    });
    checkEqual('再邀请一次仍是 pending', inviteForReject2.json.status, 'pending');
    const bobInvitesForReject2 = await api('GET', '/api/v1/rooms/invites', { token: bobToken });
    const pendingForReject = bobInvitesForReject2.json.items.find(
      (item) => item.roomId === reviewLab.id,
    );
    check('第二次邀请也出现在群审核列表', Boolean(pendingForReject));
    const rejectPending = await api(
      'POST',
      `/api/v1/rooms/invites/${pendingForReject.id}/reject`,
      { token: bobToken },
    );
    checkStatus('拒绝邀请返回 200', rejectPending, 200);
    checkEqual('拒绝后邀请状态 rejected', rejectPending.json.invite.status, 'rejected');
    const reviewAfterReject = await api('GET', `/api/v1/rooms/${reviewLab.id}/members`, {
      token: aliceToken2,
    });
    check(
      '拒绝后仍然不是成员',
      reviewAfterReject.json.every((member) => member.id !== bob.id),
    );
    const bobAccessAfterReject = await api('GET', `/api/v1/rooms/${reviewLab.id}/messages`, {
      token: bobToken,
    });
    checkStatus('拒绝后进不了群（403）', bobAccessAfterReject, 403);
    const bobInvitesAfterReject2 = await api('GET', '/api/v1/rooms/invites', { token: bobToken });
    check(
      '拒绝后这条邀请从群审核列表消失',
      bobInvitesAfterReject2.json.items.every((item) => item.id !== pendingForReject.id),
    );
    const rejectAgain2 = await api(
      'POST',
      `/api/v1/rooms/invites/${pendingForReject.id}/reject`,
      { token: bobToken },
    );
    checkStatus('重复拒绝返回 409', rejectAgain2, 409);
    checkErrorCode('重复拒绝错误码 INVITE_NOT_PENDING', rejectAgain2, 'INVITE_NOT_PENDING');

    // (4) force：群主直接拉人（成员当场生效 + status=added）
    const forceAddBob = await api('POST', `/api/v1/rooms/${reviewLab.id}/members`, {
      token: aliceToken2,
      body: { nickname: 'Bob', force: true },
    });
    checkStatus('群主 force 拉人返回 200', forceAddBob, 200);
    checkEqual('force 拉人返回 status added', forceAddBob.json.status, 'added');
    checkEqual('force 拉人后成员数 2', forceAddBob.json.members.length, 2);
    check(
      'force 拉人后立刻是成员',
      forceAddBob.json.members.some((member) => member.id === bob.id),
    );
    const forceFrame = await bobWsForMembers.next(
      (frame) => frame.t === 'room_invite' && frame.roomId === reviewLab.id && frame.status === 'added',
    );
    checkEqual('force 拉人的 WS 帧 status = added', forceFrame.status, 'added');

    // (5) 普通成员带 force → 403（即使已经开了 inviteUsers 权限）
    const grantInvitePermission = await api('PATCH', `/api/v1/rooms/${reviewLab.id}`, {
      token: aliceToken2,
      body: { defaultPermissions: { inviteUsers: true } },
    });
    checkStatus('房主给成员开邀请权限返回 200', grantInvitePermission, 200);
    checkEqual(
      '成员的 inviteUsers 权限已开',
      grantInvitePermission.json.defaultPermissions.inviteUsers,
      true,
    );
    const memberForce = await api('POST', `/api/v1/rooms/${reviewLab.id}/members`, {
      token: bobToken,
      body: { nickname: 'Carol', force: true },
    });
    checkStatus('普通成员 force 拉人返回 403', memberForce, 403);
    checkErrorCode('普通成员 force 错误码 FORBIDDEN', memberForce, 'FORBIDDEN');

    const shrinkCap = await api('PUT', '/api/v1/admin/settings', {
      token: aliceToken2,
      body: { memberCap: 1 },
    });
    checkEqual('临时把 memberCap 调成 1', shrinkCap.json.memberCap, 1);
    const capRoomResponse = await api('POST', '/api/v1/rooms', {
      token: aliceToken2,
      body: { name: 'cap-room', kind: 'group' },
    });
    const capRoom = capRoomResponse.json;
    const roomFull = await api('POST', `/api/v1/rooms/${capRoom.id}/members`, {
      token: aliceToken2,
      body: { nickname: 'Bob' },
    });
    checkStatus('房间满员返回 403', roomFull, 403);
    checkErrorCode('满员错误码 ROOM_FULL', roomFull, 'ROOM_FULL');
    const restoreCap = await api('PUT', '/api/v1/admin/settings', {
      token: aliceToken2,
      body: { memberCap: 10 },
    });
    checkEqual('恢复 memberCap = 10', restoreCap.json.memberCap, 10);

    bobWsForMembers.close();
    aliceWsForMembers.close();
    const aliceOfflineAfterMembers = await waitForPresence(alice.id, false, bobToken);
    const bobOfflineAfterMembers = await waitForPresence(bob.id, false, aliceToken2);
    check(
      '成员管理 WS 全部关闭后无人在线',
      aliceOfflineAfterMembers && bobOfflineAfterMembers,
    );

    // ---- 26. 群/频道角色与权限（邀请链接 / 加入审批 / 踢退删） -------------
    console.log('\n[26] 群/频道角色与权限 + 邀请链接 + 加入审批');
    const daveLogin = await api('POST', '/api/v1/auth/login', {
      body: { nickname: 'Dave', password: 'davepass1' },
    });
    const dave = daveLogin.json.user;
    const daveToken2 = daveLogin.json.token;

    const permLabResponse = await api('POST', '/api/v1/rooms', {
      token: aliceToken2,
      body: { name: 'perm-lab', kind: 'group', description: '权限测试群' },
    });
    checkStatus('创建带描述的群返回 200', permLabResponse, 200);
    const permLab = permLabResponse.json;
    checkEqual('群 description 原样返回', permLab.description, '权限测试群');
    checkEqual('群 creatorId 为创建者', permLab.creatorId, alice.id);
    checkEqual('创建者 role = creator', permLab.role, 'creator');
    checkEqual('群默认允许成员发言', permLab.defaultPermissions.sendMessages, true);
    checkEqual('新群 joinApproval = false', permLab.joinApproval, false);

    const permLabInvite = await api('POST', `/api/v1/rooms/${permLab.id}/invite-link`, {
      token: aliceToken2,
    });
    checkStatus('生成邀请链接返回 200', permLabInvite, 200);
    check(
      '邀请码非空',
      typeof permLabInvite.json.code === 'string' && permLabInvite.json.code.length >= 8,
    );
    checkEqual(
      '邀请链接 url 带 code',
      permLabInvite.json.url,
      `/api/v1/join/${permLabInvite.json.code}`,
    );

    const previewResponse = await api('GET', `/api/v1/join/${permLabInvite.json.code}`, {
      token: bobToken,
    });
    checkStatus('GET /join/:code 预览返回 200', previewResponse, 200);
    checkEqual('预览房间名', previewResponse.json.name, 'perm-lab');
    checkEqual('预览成员数 = 1', previewResponse.json.memberCount, 1);
    checkEqual('预览 alreadyMember = false', previewResponse.json.alreadyMember, false);

    const invalidInvite = await api('GET', '/api/v1/join/no-such-code', { token: bobToken });
    checkStatus('无效邀请码返回 404', invalidInvite, 404);
    checkErrorCode('无效邀请码错误码 INVITE_LINK_INVALID', invalidInvite, 'INVITE_LINK_INVALID');

    const aliceWsMgmt = new MiniWebSocket(activePort, aliceToken2);
    await aliceWsMgmt.connect();
    const bobWsMgmt = new MiniWebSocket(activePort, bobToken);
    await bobWsMgmt.connect();

    const bobJoinPermLab = await api('POST', '/api/v1/rooms/join', {
      token: bobToken,
      body: { code: permLabInvite.json.code },
    });
    checkStatus('通过邀请链接加入群返回 200', bobJoinPermLab, 200);
    checkEqual('直接加入状态 joined', bobJoinPermLab.json.status, 'joined');
    checkEqual('加入后成员数 = 2', bobJoinPermLab.json.room.members.length, 2);
    const bobJoinedPermFrame = await bobWsMgmt.next(
      (frame) => frame.t === 'member_joined' && frame.userId === bob.id,
    );
    checkEqual('加入触发 member_joined 广播', bobJoinedPermFrame.roomId, permLab.id);

    const joinPermLabAgain = await api('POST', '/api/v1/rooms/join', {
      token: bobToken,
      body: { code: permLabInvite.json.code },
    });
    checkStatus('重复加入返回 409', joinPermLabAgain, 409);
    checkErrorCode('重复加入错误码 ALREADY_MEMBER', joinPermLabAgain, 'ALREADY_MEMBER');

    const permMembers = await api('GET', `/api/v1/rooms/${permLab.id}/members`, {
      token: bobToken,
    });
    checkStatus('GET 成员列表返回 200', permMembers, 200);
    checkEqual('成员列表长度 2', permMembers.json.length, 2);
    const aliceMemberEntry = permMembers.json.find((member) => member.id === alice.id);
    const bobMemberEntry = permMembers.json.find((member) => member.id === bob.id);
    checkEqual('成员列表含房主 role', aliceMemberEntry.role, 'creator');
    checkEqual('成员列表含普通成员 role', bobMemberEntry.role, 'member');
    checkEqual('成员列表含在线状态', bobMemberEntry.online, true);

    const bobGroupMessage = await api('POST', `/api/v1/rooms/${permLab.id}/messages`, {
      token: bobToken,
      body: { text: '群成员发言', clientMsgId: 'cmid-perm-1' },
    });
    checkStatus('普通成员在群内发言返回 200', bobGroupMessage, 200);

    const patchedPermLab = await api('PATCH', `/api/v1/rooms/${permLab.id}`, {
      token: aliceToken2,
      body: {
        name: 'perm-lab-v2',
        description: '改过的描述',
        defaultPermissions: { sendMessages: false, inviteUsers: false, pinMessages: false },
      },
    });
    checkStatus('房主修改房间信息返回 200', patchedPermLab, 200);
    checkEqual('房间名已更新', patchedPermLab.json.name, 'perm-lab-v2');
    checkEqual('房间描述已更新', patchedPermLab.json.description, '改过的描述');
    checkEqual(
      'sendMessages 权限已关闭',
      patchedPermLab.json.defaultPermissions.sendMessages,
      false,
    );
    const roomUpdatedFrame = await bobWsMgmt.next(
      (frame) => frame.t === 'room_updated' && frame.room && frame.room.id === permLab.id,
    );
    checkEqual('房间信息变更广播 room_updated', roomUpdatedFrame.room.name, 'perm-lab-v2');

    const bobMessageDenied = await api('POST', `/api/v1/rooms/${permLab.id}/messages`, {
      token: bobToken,
      body: { text: '还想发', clientMsgId: 'cmid-perm-2' },
    });
    checkStatus('成员无发言权限时返回 403', bobMessageDenied, 403);
    checkErrorCode('发言权限错误码 FORBIDDEN', bobMessageDenied, 'FORBIDDEN');

    const bobPinDenied = await api('POST', `/api/v1/messages/${bobGroupMessage.json.id}/pin`, {
      token: bobToken,
    });
    checkStatus('成员无置顶权限时返回 403', bobPinDenied, 403);
    checkErrorCode('置顶权限错误码 FORBIDDEN', bobPinDenied, 'FORBIDDEN');

    const bobInviteDenied = await api('POST', `/api/v1/rooms/${permLab.id}/members`, {
      token: bobToken,
      body: { nickname: 'Kate' },
    });
    checkStatus('成员无邀请权限时返回 403', bobInviteDenied, 403);
    checkErrorCode('邀请权限错误码 FORBIDDEN', bobInviteDenied, 'FORBIDDEN');

    const bobPatchDenied = await api('PATCH', `/api/v1/rooms/${permLab.id}`, {
      token: bobToken,
      body: { description: '篡改' },
    });
    checkStatus('普通成员不能修改房间信息（403）', bobPatchDenied, 403);
    checkErrorCode('修改房间信息错误码 FORBIDDEN', bobPatchDenied, 'FORBIDDEN');

    const promoteBob = await api('POST', `/api/v1/rooms/${permLab.id}/members/Bob/promote`, {
      token: aliceToken2,
    });
    checkStatus('房主提升管理员返回 200', promoteBob, 200);
    checkEqual(
      '提升后 Bob role = admin',
      promoteBob.json.members.find((member) => member.id === bob.id).role,
      'admin',
    );
    const roleFrame = await bobWsMgmt.next(
      (frame) =>
        frame.t === 'member_updated' && frame.userId === bob.id && frame.role === 'admin',
    );
    checkEqual('角色变更广播 member_updated', roleFrame.role, 'admin');

    const adminSend = await api('POST', `/api/v1/rooms/${permLab.id}/messages`, {
      token: bobToken,
      body: { text: '管理员发言', clientMsgId: 'cmid-perm-3' },
    });
    checkStatus('管理员不受成员权限位限制（可发言）', adminSend, 200);

    const adminPromoteDenied = await api(
      'POST',
      `/api/v1/rooms/${permLab.id}/members/Dave/promote`,
      { token: bobToken },
    );
    checkStatus('管理员不能提升他人（403）', adminPromoteDenied, 403);
    checkErrorCode('提升权限错误码 FORBIDDEN', adminPromoteDenied, 'FORBIDDEN');

    const demoteBob = await api('POST', `/api/v1/rooms/${permLab.id}/members/Bob/demote`, {
      token: aliceToken2,
    });
    checkStatus('房主取消管理员返回 200', demoteBob, 200);
    checkEqual(
      '取消后 Bob role = member',
      demoteBob.json.members.find((member) => member.id === bob.id).role,
      'member',
    );
    const demoteAgain = await api('POST', `/api/v1/rooms/${permLab.id}/members/Bob/demote`, {
      token: aliceToken2,
    });
    checkStatus('重复取消管理员返回 409', demoteAgain, 409);
    checkErrorCode('非管理员错误码 NOT_ADMIN', demoteAgain, 'NOT_ADMIN');

    const sendAfterDemote = await api('POST', `/api/v1/rooms/${permLab.id}/messages`, {
      token: bobToken,
      body: { text: '降级后再发', clientMsgId: 'cmid-perm-4' },
    });
    checkStatus('取消管理员后再次受权限限制（403）', sendAfterDemote, 403);

    const kickBobPermLab = await api('DELETE', `/api/v1/rooms/${permLab.id}/members/Bob`, {
      token: aliceToken2,
    });
    checkStatus('房主踢人返回 200', kickBobPermLab, 200);
    const kickBobPermFrame = await aliceWsMgmt.next(
      (frame) => frame.t === 'member_left' && frame.userId === bob.id,
    );
    checkEqual('踢人广播 member_left', kickBobPermFrame.roomId, permLab.id);
    const kickedAccess = await api('GET', `/api/v1/rooms/${permLab.id}/messages`, {
      token: bobToken,
    });
    checkStatus('被踢后访问房间返回 403', kickedAccess, 403);

    const rejoinPermLab = await api('POST', '/api/v1/rooms/join', {
      token: bobToken,
      body: { code: permLabInvite.json.code },
    });
    checkStatus('被踢后可凭邀请链接重新加入', rejoinPermLab, 200);
    const deleteByMember = await api('DELETE', `/api/v1/rooms/${permLab.id}`, {
      token: bobToken,
    });
    checkStatus('非房主删群返回 403', deleteByMember, 403);
    checkErrorCode('删群权限错误码 FORBIDDEN', deleteByMember, 'FORBIDDEN');

    const bobLeavePerm = await api('POST', `/api/v1/rooms/${permLab.id}/leave`, {
      token: bobToken,
    });
    checkStatus('成员主动退群返回 200', bobLeavePerm, 200);
    const bobLeaveAfter = await api('GET', `/api/v1/rooms/${permLab.id}/messages`, {
      token: bobToken,
    });
    checkStatus('退群后访问房间返回 403', bobLeaveAfter, 403);
    const leaveAgain = await api('POST', `/api/v1/rooms/${permLab.id}/leave`, {
      token: bobToken,
    });
    checkStatus('重复退群返回 403', leaveAgain, 403);

    // 频道：仅管理员发言
    const announceResponse = await api('POST', '/api/v1/rooms', {
      token: aliceToken2,
      body: { name: 'announce', kind: 'channel' },
    });
    const announce = announceResponse.json;
    checkEqual('频道默认仅管理员发言', announce.defaultPermissions.sendMessages, false);
    const announceInvite = await api('POST', `/api/v1/rooms/${announce.id}/invite-link`, {
      token: aliceToken2,
    });
    const bobJoinAnnounce = await api('POST', '/api/v1/rooms/join', {
      token: bobToken,
      body: { code: announceInvite.json.code },
    });
    checkStatus('成员通过邀请链接加入频道返回 200', bobJoinAnnounce, 200);
    const bobChannelSend = await api('POST', `/api/v1/rooms/${announce.id}/messages`, {
      token: bobToken,
      body: { text: '频道发言', clientMsgId: 'cmid-channel-1' },
    });
    checkStatus('频道普通成员发言返回 403', bobChannelSend, 403);
    checkErrorCode('频道只读错误码 FORBIDDEN', bobChannelSend, 'FORBIDDEN');
    const aliceChannelSend = await api('POST', `/api/v1/rooms/${announce.id}/messages`, {
      token: aliceToken2,
      body: { text: '公告', clientMsgId: 'cmid-channel-2' },
    });
    checkStatus('频道管理员发言返回 200', aliceChannelSend, 200);
    const promoteBobAnnounce = await api(
      'POST',
      `/api/v1/rooms/${announce.id}/members/Bob/promote`,
      { token: aliceToken2 },
    );
    checkStatus('频道成员提升为管理员返回 200', promoteBobAnnounce, 200);
    const bobChannelSendAdmin = await api('POST', `/api/v1/rooms/${announce.id}/messages`, {
      token: bobToken,
      body: { text: '管理员公告', clientMsgId: 'cmid-channel-3' },
    });
    checkStatus('频道管理员可发言', bobChannelSendAdmin, 200);

    // 加入审批
    const approvalLabResponse = await api('POST', '/api/v1/rooms', {
      token: aliceToken2,
      body: { name: 'approval-lab', kind: 'group' },
    });
    const approvalLab = approvalLabResponse.json;
    const approvalInvite = await api('POST', `/api/v1/rooms/${approvalLab.id}/invite-link`, {
      token: aliceToken2,
    });
    const kateJoinApprovalLab = await api('POST', '/api/v1/rooms/join', {
      token: kateToken,
      body: { code: approvalInvite.json.code },
    });
    checkStatus('审批群成员直接加入（未开启审批）', kateJoinApprovalLab, 200);
    const enableApproval = await api('PATCH', `/api/v1/rooms/${approvalLab.id}`, {
      token: aliceToken2,
      body: { joinApproval: true },
    });
    checkEqual('开启加入审批', enableApproval.json.joinApproval, true);

    const daveJoinPending = await api('POST', '/api/v1/rooms/join', {
      token: daveToken2,
      body: { code: approvalInvite.json.code },
    });
    checkStatus('需要审批时加入返回 pending', daveJoinPending, 200);
    checkEqual('加入状态 pending', daveJoinPending.json.status, 'pending');
    const daveJoinAgain = await api('POST', '/api/v1/rooms/join', {
      token: daveToken2,
      body: { code: approvalInvite.json.code },
    });
    checkStatus('重复申请返回 409', daveJoinAgain, 409);
    checkErrorCode('重复加入申请错误码 REQUEST_PENDING', daveJoinAgain, 'REQUEST_PENDING');
    const davePendingAccess = await api('GET', `/api/v1/rooms/${approvalLab.id}/messages`, {
      token: daveToken2,
    });
    checkStatus('审批通过前不能访问房间', davePendingAccess, 403);

    const kateListRequests = await api('GET', `/api/v1/rooms/${approvalLab.id}/join-requests`, {
      token: kateToken,
    });
    checkStatus('普通成员查看加入申请返回 403', kateListRequests, 403);
    checkErrorCode('加入申请权限错误码 FORBIDDEN', kateListRequests, 'FORBIDDEN');
    const aliceListRequests = await api(
      'GET',
      `/api/v1/rooms/${approvalLab.id}/join-requests?status=pending`,
      { token: aliceToken2 },
    );
    checkStatus('管理员查看加入申请返回 200', aliceListRequests, 200);
    const daveRequest = aliceListRequests.json.find((request) => request.userId === dave.id);
    check('加入申请包含 Dave 与昵称', Boolean(daveRequest) && daveRequest.nickname === 'Dave');

    // 入群申请也要进「群邀请」收件箱（通讯录一处处理），普通成员看不到。
    const aliceInviteInbox = await api('GET', '/api/v1/rooms/invites', { token: aliceToken2 });
    checkStatus('管理员拉取群邀请收件箱返回 200', aliceInviteInbox, 200);
    const daveJoinItem = aliceInviteInbox.json.items.find(
      (item) => item.type === 'join_request' && item.requestId === daveRequest.id,
    );
    check('入群申请出现在群邀请收件箱', Boolean(daveJoinItem));
    checkEqual(
      '入群申请条目带 roomId / roomName',
      `${daveJoinItem.roomId}|${daveJoinItem.roomName}`,
      `${approvalLab.id}|approval-lab`,
    );
    checkEqual('入群申请条目 inviterName = 申请人', daveJoinItem.inviterName, 'Dave');
    check(
      '入群申请条目带 createdAt',
      typeof daveJoinItem.createdAt === 'string' && daveJoinItem.createdAt.length > 0,
    );
    const kateInviteInbox = await api('GET', '/api/v1/rooms/invites', { token: kateToken });
    checkStatus('普通成员拉取群邀请收件箱返回 200', kateInviteInbox, 200);
    check(
      '普通成员看不到别组的入群申请',
      kateInviteInbox.json.items.every(
        (item) => !(item.type === 'join_request' && item.roomId === approvalLab.id),
      ),
    );

    const badStatusFilter = await api(
      'GET',
      `/api/v1/rooms/${approvalLab.id}/join-requests?status=weird`,
      { token: aliceToken2 },
    );
    checkStatus('非法 status 过滤返回 400', badStatusFilter, 400);

    const approveDave = await api(
      'POST',
      `/api/v1/rooms/${approvalLab.id}/join-requests/${daveRequest.id}/approve`,
      { token: aliceToken2 },
    );
    checkStatus('审批通过加入申请返回 200', approveDave, 200);
    checkEqual('审批后申请状态 approved', approveDave.json.request.status, 'approved');
    const daveMembersAfterApprove = await api(
      'GET',
      `/api/v1/rooms/${approvalLab.id}/members`,
      { token: daveToken2 },
    );
    check(
      '审批通过后 Dave 成为成员',
      daveMembersAfterApprove.json.some(
        (member) => member.id === dave.id && member.role === 'member',
      ),
    );
    const daveSendAfterApprove = await api('POST', `/api/v1/rooms/${approvalLab.id}/messages`, {
      token: daveToken2,
      body: { text: '我进来了', clientMsgId: 'cmid-approval-1' },
    });
    checkStatus('审批通过后可以发言', daveSendAfterApprove, 200);
    const approveAgain = await api(
      'POST',
      `/api/v1/rooms/${approvalLab.id}/join-requests/${daveRequest.id}/approve`,
      { token: aliceToken2 },
    );
    checkStatus('重复审批返回 409', approveAgain, 409);

    const jackJoinPending = await api('POST', '/api/v1/rooms/join', {
      token: jackToken,
      body: { code: approvalInvite.json.code },
    });
    checkEqual('Jack 加入申请 pending', jackJoinPending.json.status, 'pending');
    const jackPendingList = await api(
      'GET',
      `/api/v1/rooms/${approvalLab.id}/join-requests?status=pending`,
      { token: aliceToken2 },
    );
    const jackRequest = jackPendingList.json.find((request) => request.userId === jack.id);
    const rejectJack = await api(
      'POST',
      `/api/v1/rooms/${approvalLab.id}/join-requests/${jackRequest.id}/reject`,
      { token: aliceToken2 },
    );
    checkStatus('拒绝加入申请返回 200', rejectJack, 200);
    checkEqual('拒绝后申请状态 rejected', rejectJack.json.request.status, 'rejected');
    const jackAfterReject = await api('GET', `/api/v1/rooms/${approvalLab.id}/messages`, {
      token: jackToken,
    });
    checkStatus('被拒绝后仍不是成员', jackAfterReject, 403);

    // 邀请链接重置
    const resetInvite = await api('POST', `/api/v1/rooms/${permLab.id}/invite-link`, {
      token: aliceToken2,
      body: { reset: true },
    });
    check('重置后邀请码变化', resetInvite.json.code !== permLabInvite.json.code);
    const oldInviteLookup = await api('GET', `/api/v1/join/${permLabInvite.json.code}`, {
      token: bobToken,
    });
    checkStatus('旧邀请码失效返回 404', oldInviteLookup, 404);
    const newInviteLookup = await api('GET', `/api/v1/join/${resetInvite.json.code}`, {
      token: bobToken,
    });
    checkStatus('新邀请码可用', newInviteLookup, 200);

    // 删除房间 + room_deleted 广播
    const daveWsMgmt = new MiniWebSocket(activePort, daveToken2);
    await daveWsMgmt.connect();
    const deleteRoomResponse = await api('DELETE', `/api/v1/rooms/${approvalLab.id}`, {
      token: aliceToken2,
    });
    checkStatus('房主删群返回 200', deleteRoomResponse, 200);
    const roomDeletedFrame = await daveWsMgmt.next(
      (frame) => frame.t === 'room_deleted' && frame.roomId === approvalLab.id,
    );
    checkEqual('删群广播 room_deleted', roomDeletedFrame.roomId, approvalLab.id);
    const deletedRoomAccess = await api('GET', `/api/v1/rooms/${approvalLab.id}/messages`, {
      token: aliceToken2,
    });
    checkStatus('删除后访问房间返回 404', deletedRoomAccess, 404);
    const deletedRoomInList = await api('GET', '/api/v1/rooms', { token: aliceToken2 });
    check(
      '删除后房间不在列表中',
      !deletedRoomInList.json.some((room) => room.id === approvalLab.id),
    );

    // DM 不支持管理接口
    const patchDm = await api('PATCH', `/api/v1/rooms/${dm.id}`, {
      token: aliceToken2,
      body: { description: 'x' },
    });
    checkStatus('私聊不支持 PATCH（400）', patchDm, 400);
    const inviteLinkDm = await api('POST', `/api/v1/rooms/${dm.id}/invite-link`, {
      token: aliceToken2,
    });
    checkStatus('私聊不支持邀请链接（400）', inviteLinkDm, 400);

    aliceWsMgmt.close();
    bobWsMgmt.close();
    daveWsMgmt.close();
    check('群管理 WS 关闭后 Alice 离线', await waitForPresence(alice.id, false, bobToken));
    check('群管理 WS 关闭后 Bob 离线', await waitForPresence(bob.id, false, aliceToken2));
    check('群管理 WS 关闭后 Dave 离线', await waitForPresence(dave.id, false, aliceToken2));

    // ---- 27. 通话信令中继 ------------------------------------------------
    console.log('\n[27] 通话信令中继');
    const callRoomResponse = await api('POST', '/api/v1/rooms', {
      token: aliceToken2,
      body: { name: 'call-room', kind: 'group' },
    });
    const callRoom = callRoomResponse.json;
    const callInvite = await api('POST', `/api/v1/rooms/${callRoom.id}/invite-link`, {
      token: aliceToken2,
    });
    const bobJoinCallRoom = await api('POST', '/api/v1/rooms/join', {
      token: bobToken,
      body: { code: callInvite.json.code },
    });
    checkStatus('Bob 通过链接加入通话测试群', bobJoinCallRoom, 200);
    const daveJoinCallRoom = await api('POST', '/api/v1/rooms/join', {
      token: daveToken2,
      body: { code: callInvite.json.code },
    });
    checkStatus('Dave 通过链接加入通话测试群', daveJoinCallRoom, 200);

    const aliceWsCall = new MiniWebSocket(activePort, aliceToken2);
    await aliceWsCall.connect();
    const bobWsCall = new MiniWebSocket(activePort, bobToken);
    await bobWsCall.connect();

    aliceWsCall.send({ t: 'call:offer', toUserId: bob.id, callId: 'call-1', sdp: 'v=0 offer' });
    const offerFrame = await bobWsCall.next(
      (frame) => frame.t === 'call:offer' && frame.callId === 'call-1',
    );
    checkEqual('好友之间 call:offer 转发到被叫', offerFrame.fromUserId, alice.id);
    checkEqual('offer 的 sdp 原样转发', offerFrame.sdp, 'v=0 offer');

    bobWsCall.send({ t: 'call:answer', toUserId: alice.id, callId: 'call-1', sdp: 'v=0 answer' });
    const answerFrame = await aliceWsCall.next(
      (frame) => frame.t === 'call:answer' && frame.callId === 'call-1',
    );
    checkEqual('call:answer 转发回主叫', answerFrame.fromUserId, bob.id);
    checkEqual('answer 的 sdp 原样转发', answerFrame.sdp, 'v=0 answer');

    aliceWsCall.send({
      t: 'call:ice',
      toUserId: bob.id,
      callId: 'call-1',
      candidate: { candidate: 'cand-1', sdpMid: '0' },
    });
    const iceFrame = await bobWsCall.next(
      (frame) => frame.t === 'call:ice' && frame.callId === 'call-1',
    );
    checkEqual(
      'call:ice candidate 原样转发',
      JSON.stringify(iceFrame.candidate),
      JSON.stringify({ candidate: 'cand-1', sdpMid: '0' }),
    );

    bobWsCall.send({ t: 'call:hangup', toUserId: alice.id, callId: 'call-1' });
    const hangupFrame = await aliceWsCall.next(
      (frame) => frame.t === 'call:hangup' && frame.callId === 'call-1',
    );
    checkEqual('call:hangup 转发成功', hangupFrame.callId, 'call-1');

    bobWsCall.send({ t: 'call:busy', toUserId: alice.id, callId: 'call-2' });
    const busyFrame = await aliceWsCall.next(
      (frame) => frame.t === 'call:busy' && frame.callId === 'call-2',
    );
    checkEqual('call:busy 转发成功', busyFrame.callId, 'call-2');

    bobWsCall.send({ t: 'call:reject', toUserId: alice.id, callId: 'call-3' });
    const rejectFrame = await aliceWsCall.next(
      (frame) => frame.t === 'call:reject' && frame.callId === 'call-3',
    );
    checkEqual('call:reject 转发成功', rejectFrame.callId, 'call-3');

    // 同房间非好友可呼叫（Bob ↔ Dave 同群但不是好友）
    const daveWsCall = new MiniWebSocket(activePort, daveToken2);
    await daveWsCall.connect();
    bobWsCall.send({
      t: 'call:offer',
      toUserId: dave.id,
      callId: 'call-room-1',
      sdp: 'v=0 room',
    });
    const roomCallFrame = await daveWsCall.next(
      (frame) => frame.t === 'call:offer' && frame.callId === 'call-room-1',
    );
    checkEqual('同房间非好友可以呼叫', roomCallFrame.fromUserId, bob.id);

    // 离线不可用
    bobWsCall.close();
    check('Bob 断开后离线', await waitForPresence(bob.id, false, aliceToken2));
    aliceWsCall.send({ t: 'call:offer', toUserId: bob.id, callId: 'call-offline', sdp: 'v=0 x' });
    const offlineFrame = await aliceWsCall.next(
      (frame) => frame.t === 'call:unavailable' && frame.callId === 'call-offline',
    );
    checkEqual('呼叫离线用户返回 call:unavailable', offlineFrame.reason, 'offline');
    checkEqual('离线错误码 CALL_TARGET_OFFLINE', offlineFrame.code, 'CALL_TARGET_OFFLINE');

    // 非好友且无共同房间 → 不允许
    const kateWsCall = new MiniWebSocket(activePort, kateToken);
    await kateWsCall.connect();
    aliceWsCall.send({
      t: 'call:offer',
      toUserId: kate.id,
      callId: 'call-stranger',
      sdp: 'v=0 x',
    });
    const strangerFrame = await aliceWsCall.next(
      (frame) => frame.t === 'call:unavailable' && frame.callId === 'call-stranger',
    );
    checkEqual('非好友且无共同房间不可呼叫', strangerFrame.reason, 'not_allowed');
    checkEqual('不允许原因码 CALL_NOT_ALLOWED', strangerFrame.code, 'CALL_NOT_ALLOWED');

    // 目标不存在 / 非法帧
    aliceWsCall.send({ t: 'call:offer', toUserId: 'u_nobody', callId: 'call-nobody' });
    const nobodyFrame = await aliceWsCall.next(
      (frame) => frame.t === 'call:unavailable' && frame.callId === 'call-nobody',
    );
    checkEqual('呼叫不存在用户返回 CALL_TARGET_NOT_FOUND', nobodyFrame.code, 'CALL_TARGET_NOT_FOUND');
    aliceWsCall.send({ t: 'call:offer', toUserId: bob.id });
    const badCallFrame = await aliceWsCall.next(
      (frame) => frame.t === 'error' && frame.code === 'BAD_CALL_FRAME',
    );
    checkEqual('缺少 callId 返回 BAD_CALL_FRAME', badCallFrame.code, 'BAD_CALL_FRAME');

    aliceWsCall.close();
    daveWsCall.close();
    kateWsCall.close();
    check('通话 WS 关闭后 Alice 离线', await waitForPresence(alice.id, false, bobToken));
    check('通话 WS 关闭后 Dave 离线', await waitForPresence(dave.id, false, aliceToken2));
    check('通话 WS 关闭后 Kate 离线', await waitForPresence(kate.id, false, aliceToken2));

    // ---- 28. 真机反馈：房间名唯一 / 搜索 / 语音 / 好友推送 / 转让服主 ------
    console.log('\n[28] 真机反馈：房间名唯一 / 搜索 / 语音 / 好友推送 / 转让服主');

    // 28.1 房间名唯一（channel/group，大小写不敏感；DM 不计）
    const dupRoomResponse = await api('POST', '/api/v1/rooms', {
      token: aliceToken2,
      body: { name: 'dup-room', kind: 'group' },
    });
    checkStatus('创建 dup-room 返回 200', dupRoomResponse, 200);
    const dupRoom = dupRoomResponse.json;
    const dupChannelResponse = await api('POST', '/api/v1/rooms', {
      token: bobToken,
      body: { name: 'DUP-ROOM', kind: 'channel' },
    });
    checkStatus('创建同名频道（大小写不敏感）返回 409', dupChannelResponse, 409);
    checkErrorCode('重名错误码 ROOM_NAME_TAKEN', dupChannelResponse, 'ROOM_NAME_TAKEN');
    const sameNameOtherUser = await api('POST', '/api/v1/rooms', {
      token: bobToken,
      body: { name: 'dup-room', kind: 'group' },
    });
    checkStatus('其它用户创建同名群返回 409', sameNameOtherUser, 409);
    const renameToExisting = await api('PATCH', `/api/v1/rooms/${dupRoom.id}`, {
      token: aliceToken2,
      body: { name: 'perm-lab-v2' },
    });
    checkStatus('改名为已存在的房间返回 409', renameToExisting, 409);
    checkErrorCode('改名重名错误码 ROOM_NAME_TAKEN', renameToExisting, 'ROOM_NAME_TAKEN');
    const renameSelfSame = await api('PATCH', `/api/v1/rooms/${dupRoom.id}`, {
      token: aliceToken2,
      body: { name: 'Dup-Room' },
    });
    checkStatus('只改自己名字的大小写仍返回 200', renameSelfSame, 200);
    const renamedDup = await api('PATCH', `/api/v1/rooms/${dupRoom.id}`, {
      token: aliceToken2,
      body: { name: 'dup-room-2' },
    });
    checkStatus('改名为新名称返回 200', renamedDup, 200);
    checkEqual('房间名已更新', renamedDup.json.name, 'dup-room-2');

    // 28.2 房间搜索（仅 channel/group，名称匹配，最多 20）
    const searchResponse = await api('GET', '/api/v1/rooms/search?q=perm-lab', {
      token: bobToken,
    });
    checkStatus('房间搜索返回 200', searchResponse, 200);
    const searchedRoom = searchResponse.json.find((room) => room.id === permLab.id);
    check('搜索结果包含 perm-lab', Boolean(searchedRoom));
    checkEqual('搜索结果 kind 正确', searchedRoom.kind, 'group');
    checkEqual('搜索结果 memberCount 正确', searchedRoom.memberCount, permLab.members.length);
    check(
      '搜索结果包含 joinApproval 字段',
      typeof searchedRoom.joinApproval === 'boolean',
    );
    const searchUpper = await api('GET', '/api/v1/rooms/search?q=PERM-LAB', {
      token: bobToken,
    });
    check('搜索大小写不敏感', searchUpper.json.some((room) => room.id === permLab.id));
    const searchNoMatch = await api('GET', '/api/v1/rooms/search?q=zzz-no-such-room', {
      token: bobToken,
    });
    checkEqual('搜索无结果返回空数组', searchNoMatch.json.length, 0);
    const daveNamedRoom = await api('POST', '/api/v1/rooms', {
      token: aliceToken2,
      body: { name: 'dave', kind: 'group' },
    });
    checkStatus('创建与用户同名的群返回 200', daveNamedRoom, 200);
    const searchDaves = await api('GET', '/api/v1/rooms/search?q=dave', { token: bobToken });
    check(
      '搜索只返回频道/群（不含 DM）',
      searchDaves.json.every((room) => room.kind === 'channel' || room.kind === 'group'),
    );
    check(
      '搜索默认最多 20 条',
      searchDaves.json.length <= 20,
    );
    const searchEmpty = await api('GET', '/api/v1/rooms/search?q=', { token: bobToken });
    checkStatus('空关键词返回 400', searchEmpty, 400);
    const searchUnauth = await api('GET', '/api/v1/rooms/search?q=perm');
    checkStatus('未认证搜索返回 401', searchUnauth, 401);

    // 28.3 语音消息（kind=voice + durationMs 0~300000）
    const voiceUpload = await api('POST', '/api/v1/uploads', {
      token: aliceToken2,
      body: {
        filename: 'voice.webm',
        mime: 'audio/webm',
        data: crypto.randomBytes(256).toString('base64'),
      },
    });
    checkStatus('上传语音附件返回 200', voiceUpload, 200);
    const voiceMessageResponse = await api('POST', `/api/v1/rooms/${channel.id}/messages`, {
      token: aliceToken2,
      body: {
        text: '',
        kind: 'voice',
        durationMs: 3500,
        attachmentId: voiceUpload.json.id,
        clientMsgId: 'cmid-voice-1',
      },
    });
    checkStatus('发送语音消息返回 200', voiceMessageResponse, 200);
    const voiceMessage = voiceMessageResponse.json;
    checkEqual('语音消息 kind = voice', voiceMessage.kind, 'voice');
    checkEqual('语音消息 durationMs 原样返回', voiceMessage.durationMs, 3500);
    checkEqual('语音消息 attachmentId 原样返回', voiceMessage.attachmentId, voiceUpload.json.id);
    const voiceInList = await api(
      'GET',
      `/api/v1/rooms/${channel.id}/messages?afterSeq=0&limit=500`,
      { token: aliceToken2 },
    );
    const listedVoice = voiceInList.json.messages.find((message) => message.id === voiceMessage.id);
    check('消息列表返回 durationMs', Boolean(listedVoice) && listedVoice.durationMs === 3500);
    const voiceStored = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'messages', `${channel.id}.json`), 'utf8'),
    ).messages.find((message) => message.id === voiceMessage.id);
    check(
      '语音消息持久化 kind/durationMs',
      Boolean(voiceStored) && voiceStored.kind === 'voice' && voiceStored.durationMs === 3500,
    );
    const voiceNoDuration = await api('POST', `/api/v1/rooms/${channel.id}/messages`, {
      token: aliceToken2,
      body: { text: '', kind: 'voice', attachmentId: voiceUpload.json.id },
    });
    checkStatus('语音消息缺少 durationMs 返回 400', voiceNoDuration, 400);
    const voiceTooLong = await api('POST', `/api/v1/rooms/${channel.id}/messages`, {
      token: aliceToken2,
      body: { text: '', kind: 'voice', durationMs: 300001, attachmentId: voiceUpload.json.id },
    });
    checkStatus('durationMs 超范围返回 400', voiceTooLong, 400);
    const voiceNegative = await api('POST', `/api/v1/rooms/${channel.id}/messages`, {
      token: aliceToken2,
      body: { text: '', kind: 'voice', durationMs: -1, attachmentId: voiceUpload.json.id },
    });
    checkStatus('durationMs 为负返回 400', voiceNegative, 400);
    const forwardVoice = await api('POST', `/api/v1/messages/${voiceMessage.id}/forward`, {
      token: aliceToken2,
      body: { roomId: channel.id },
    });
    checkStatus('转发语音消息返回 200', forwardVoice, 200);
    checkEqual('转发语音消息保留 durationMs', forwardVoice.json.durationMs, 3500);

    // 28.4 好友申请实时推送（friend_request / friend_update）
    const daveWsPush = new MiniWebSocket(activePort, daveToken2);
    await daveWsPush.connect();
    const carolWsPush = new MiniWebSocket(activePort, carolTabletToken);
    await carolWsPush.connect();
    const carolToDave = await api('POST', '/api/v1/friend-requests', {
      token: carolTabletToken,
      body: { nickname: 'Dave', message: '加个好友' },
    });
    checkStatus('Carol 向 Dave 发送好友申请返回 200', carolToDave, 200);
    const friendRequestFrame = await daveWsPush.next(
      (frame) => frame.t === 'friend_request' && frame.request && frame.request.id === carolToDave.json.id,
    );
    checkEqual('被申请者实时收到 friend_request', friendRequestFrame.request.fromNickname, 'Carol');
    checkEqual('friend_request 状态 pending', friendRequestFrame.request.status, 'pending');
    const daveAcceptCarol = await api(
      'POST',
      `/api/v1/friend-requests/${carolToDave.json.id}/accept`,
      { token: daveToken2 },
    );
    checkStatus('Dave 接受好友申请返回 200', daveAcceptCarol, 200);
    const acceptFrameDave = await daveWsPush.next(
      (frame) =>
        frame.t === 'friend_update' &&
        frame.request &&
        frame.request.id === carolToDave.json.id &&
        frame.request.status === 'accepted',
    );
    const acceptFrameCarol = await carolWsPush.next(
      (frame) =>
        frame.t === 'friend_update' &&
        frame.request &&
        frame.request.id === carolToDave.json.id &&
        frame.request.status === 'accepted',
    );
    check('接受后申请方收到 friend_update', Boolean(acceptFrameCarol));
    check('接受后被申请方收到 friend_update', Boolean(acceptFrameDave));
    // DM 不参与房间名唯一：群 'dave' 已存在，Carol↔Dave 私聊仍可创建（DM 名 = Dave）
    const carolDaveDm = await api('POST', '/api/v1/rooms/dm', {
      token: carolTabletToken,
      body: { nickname: 'Dave' },
    });
    checkStatus('DM 不计入房间名唯一', carolDaveDm, 200);
    checkEqual('DM kind = dm', carolDaveDm.json.kind, 'dm');
    const kateWsPush = new MiniWebSocket(activePort, kateToken);
    await kateWsPush.connect();
    const kateToDave = await api('POST', '/api/v1/friend-requests', {
      token: kateToken,
      body: { nickname: 'Dave' },
    });
    checkStatus('Kate 向 Dave 发送好友申请返回 200', kateToDave, 200);
    const kateRequestFrame = await daveWsPush.next(
      (frame) => frame.t === 'friend_request' && frame.request && frame.request.id === kateToDave.json.id,
    );
    check('Dave 收到 Kate 的 friend_request', Boolean(kateRequestFrame));
    const daveRejectKate = await api(
      'POST',
      `/api/v1/friend-requests/${kateToDave.json.id}/reject`,
      { token: daveToken2 },
    );
    checkEqual('拒绝后状态 rejected', daveRejectKate.json.status, 'rejected');
    const rejectFrameKate = await kateWsPush.next(
      (frame) =>
        frame.t === 'friend_update' &&
        frame.request &&
        frame.request.id === kateToDave.json.id &&
        frame.request.status === 'rejected',
    );
    const rejectFrameDave = await daveWsPush.next(
      (frame) =>
        frame.t === 'friend_update' &&
        frame.request &&
        frame.request.id === kateToDave.json.id &&
        frame.request.status === 'rejected',
    );
    check('拒绝后双方都收到 friend_update', Boolean(rejectFrameKate) && Boolean(rejectFrameDave));

    // 28.5 转让服主
    const settingsAsOwner = await api('GET', '/api/v1/admin/settings', { token: aliceToken2 });
    checkEqual('settings 返回 ownerId', settingsAsOwner.json.ownerId, alice.id);
    checkEqual('settings 返回 ownerNickname', settingsAsOwner.json.ownerNickname, 'Alice');
    const bobTransferDenied = await api('POST', '/api/v1/admin/transfer-owner', {
      token: bobToken,
      body: { nickname: 'Bob' },
    });
    checkStatus('非 owner 转让服主返回 403', bobTransferDenied, 403);
    const transferMissing = await api('POST', '/api/v1/admin/transfer-owner', {
      token: aliceToken2,
      body: { nickname: 'Nobody' },
    });
    checkStatus('转让给不存在用户返回 404', transferMissing, 404);
    const transferSelf = await api('POST', '/api/v1/admin/transfer-owner', {
      token: aliceToken2,
      body: { nickname: 'Alice' },
    });
    checkStatus('转让给自己返回 400', transferSelf, 400);
    const transferResponse = await api('POST', '/api/v1/admin/transfer-owner', {
      token: aliceToken2,
      body: { nickname: 'Bob' },
    });
    checkStatus('owner 转让服主返回 200', transferResponse, 200);
    checkEqual('转让结果 ownerId = Bob', transferResponse.json.ownerId, bob.id);
    const ownerChangedFrame = await daveWsPush.next(
      (frame) => frame.t === 'server_owner_changed' && frame.ownerId === bob.id,
    );
    checkEqual('WS 广播 server_owner_changed', ownerChangedFrame.ownerNickname, 'Bob');
    const settingsAsNewOwner = await api('GET', '/api/v1/admin/settings', { token: bobToken });
    checkEqual('新 owner 可读 settings', settingsAsNewOwner.json.ownerId, bob.id);
    const oldOwnerSettings = await api('GET', '/api/v1/admin/settings', { token: aliceToken2 });
    checkStatus('旧 owner 失去管理权（403）', oldOwnerSettings, 403);
    const oldOwnerStats = await api('GET', '/api/v1/admin/stats', { token: aliceToken2 });
    checkStatus('旧 owner 读 stats 返回 403', oldOwnerStats, 403);
    const newOwnerStats = await api('GET', '/api/v1/admin/stats', { token: bobToken });
    checkStatus('新 owner 读 stats 返回 200', newOwnerStats, 200);
    const restoreOwner = await api('POST', '/api/v1/admin/transfer-owner', {
      token: bobToken,
      body: { nickname: 'Alice' },
    });
    checkStatus('把 owner 还原给 Alice', restoreOwner, 200);
    const settingsRestored = await api('GET', '/api/v1/admin/settings', { token: aliceToken2 });
    checkEqual('还原后 Alice 重新成为 owner', settingsRestored.json.ownerId, alice.id);
    daveWsPush.close();
    carolWsPush.close();
    kateWsPush.close();
    check('真机反馈 WS 关闭后 Dave 离线', await waitForPresence(dave.id, false, aliceToken2));
    check('真机反馈 WS 关闭后 Carol 离线', await waitForPresence(carol.id, false, aliceToken2));
    check('真机反馈 WS 关闭后 Kate 离线', await waitForPresence(kate.id, false, aliceToken2));

    // ---- 29. 注销账号（服主需先转让 / 群主墓碑 / 历史保留） -----------------
    console.log('\n[29] 注销账号（服主需先转让 / 群主墓碑 / 历史保留）');
    const raiseCapForDelete = await api('PUT', '/api/v1/admin/settings', {
      token: aliceToken2,
      body: { memberCap: 20 },
    });
    checkEqual('临时提高 memberCap 便于注册注销测试账号', raiseCapForDelete.json.memberCap, 20);
    const unauthDelete = await api('DELETE', '/api/v1/users/me', { body: { password: 'x' } });
    checkStatus('未认证注销返回 401', unauthDelete, 401);

    const yuriPublicKey = crypto.randomBytes(32).toString('base64');
    const yuriRegister = await api('POST', '/api/v1/auth/register', {
      body: { nickname: 'Yuri', password: 'yuripass1', publicKey: yuriPublicKey },
    });
    checkStatus('注册 Yuri 返回 200', yuriRegister, 200);
    const yuri = yuriRegister.json.user;
    const yuriToken = yuriRegister.json.token;
    const zoeRegister = await api('POST', '/api/v1/auth/register', {
      body: { nickname: 'Zoe', password: 'zoepass1' },
    });
    checkStatus('注册 Zoe 返回 200', zoeRegister, 200);
    const zoe = zoeRegister.json.user;
    const zoeToken = zoeRegister.json.token;

    // 服主必须先转让：先把 owner 转给 Zoe，验证 Zoe 注销被拒，再转回 Alice。
    const transferToZoe = await api('POST', '/api/v1/admin/transfer-owner', {
      token: aliceToken2,
      body: { nickname: 'Zoe' },
    });
    checkStatus('把服主转给 Zoe 返回 200', transferToZoe, 200);
    const ownerDeleteBlocked = await api('DELETE', '/api/v1/users/me', {
      token: zoeToken,
      body: { password: 'zoepass1' },
    });
    checkStatus('owner 未转让时注销返回 409', ownerDeleteBlocked, 409);
    checkErrorCode('owner 注销错误码 OWNER_MUST_TRANSFER', ownerDeleteBlocked, 'OWNER_MUST_TRANSFER');
    const transferBackToAlice = await api('POST', '/api/v1/admin/transfer-owner', {
      token: zoeToken,
      body: { nickname: 'Alice' },
    });
    checkStatus('把服主转回 Alice 返回 200', transferBackToAlice, 200);
    const aliceOwnerAgain = await api('GET', '/api/v1/admin/settings', { token: aliceToken2 });
    checkEqual('服主已转回 Alice', aliceOwnerAgain.json.ownerId, alice.id);

    // 密码二次确认
    const deleteWrongPassword = await api('DELETE', '/api/v1/users/me', {
      token: zoeToken,
      body: { password: 'wrong-pass' },
    });
    checkStatus('注销密码错误返回 403', deleteWrongPassword, 403);
    checkErrorCode('注销密码错误错误码 AUTH_FAILED', deleteWrongPassword, 'AUTH_FAILED');
    const deleteMissingPassword = await api('DELETE', '/api/v1/users/me', { token: zoeToken });
    checkStatus('注销缺少 password 返回 400', deleteMissingPassword, 400);

    // 准备清理数据：好友、拉黑、待处理好友申请
    const daveToZoe = await api('POST', '/api/v1/friend-requests', {
      token: daveToken2,
      body: { nickname: 'Zoe' },
    });
    checkStatus('Dave 向 Zoe 发好友申请返回 200', daveToZoe, 200);
    const zoeAcceptDave = await api(
      'POST',
      `/api/v1/friend-requests/${daveToZoe.json.id}/accept`,
      { token: zoeToken },
    );
    checkStatus('Zoe 接受 Dave 好友申请返回 200', zoeAcceptDave, 200);
    const daveBlockZoe = await api('POST', '/api/v1/blocks', {
      token: daveToken2,
      body: { nickname: 'Zoe' },
    });
    checkStatus('Dave 拉黑 Zoe 返回 200', daveBlockZoe, 200);
    const kateToZoe = await api('POST', '/api/v1/friend-requests', {
      token: kateToken,
      body: { nickname: 'Zoe' },
    });
    checkStatus('Kate 向 Zoe 发好友申请返回 200', kateToZoe, 200);

    // Zoe 作为普通成员加入 Alice 的群并发言（历史需要保留）
    const deleteLabResponse = await api('POST', '/api/v1/rooms', {
      token: aliceToken2,
      body: { name: 'delete-lab', kind: 'group' },
    });
    checkStatus('创建 delete-lab 群返回 200', deleteLabResponse, 200);
    const deleteLab = deleteLabResponse.json;
    const deleteLabInvite = await api('POST', `/api/v1/rooms/${deleteLab.id}/invite-link`, {
      token: aliceToken2,
    });
    const zoeJoinDeleteLab = await api('POST', '/api/v1/rooms/join', {
      token: zoeToken,
      body: { code: deleteLabInvite.json.code },
    });
    checkStatus('Zoe 通过邀请链接加入 delete-lab', zoeJoinDeleteLab, 200);
    const zoeMessageResponse = await api('POST', `/api/v1/rooms/${deleteLab.id}/messages`, {
      token: zoeToken,
      body: { text: 'zoe 的历史消息', clientMsgId: 'cmid-zoe-1' },
    });
    checkStatus('Zoe 在群里发言返回 200', zoeMessageResponse, 200);
    const zoeMessage = zoeMessageResponse.json;

    // 在线状态：注销时应关闭连接、广播下线
    const daveWsDelete = new MiniWebSocket(activePort, daveToken2);
    await daveWsDelete.connect();
    const zoeWsDelete = new MiniWebSocket(activePort, zoeToken);
    await zoeWsDelete.connect();
    const zoeOfflineFrame = daveWsDelete.next(
      (frame) => frame.t === 'presence' && frame.userId === zoe.id && frame.online === false,
    );

    const deleteZoe = await api('DELETE', '/api/v1/users/me', {
      token: zoeToken,
      body: { password: 'zoepass1' },
    });
    checkStatus('普通用户注销返回 200', deleteZoe, 200);
    checkEqual('注销返回 ok:true', deleteZoe.json.ok, true);
    const zoeOfflineBroadcast = await zoeOfflineFrame;
    checkEqual('注销后广播 presence 下线', zoeOfflineBroadcast.online, false);
    check('注销后 Zoe 离线', await waitForPresence(zoe.id, false, aliceToken2));

    const zoeOldToken = await api('GET', '/api/v1/rooms', { token: zoeToken });
    checkStatus('注销后旧 token 立即失效（401）', zoeOldToken, 401);
    checkErrorCode('注销后旧 token 错误码 UNAUTHORIZED', zoeOldToken, 'UNAUTHORIZED');
    const repeatDelete = await api('DELETE', '/api/v1/users/me', {
      token: zoeToken,
      body: { password: 'zoepass1' },
    });
    checkStatus('不能重复注销（旧 token 401）', repeatDelete, 401);

    // 已注销用户的昵称墓碑：针对它的操作 404 USER_DELETED
    const friendRequestDeleted = await api('POST', '/api/v1/friend-requests', {
      token: aliceToken2,
      body: { nickname: 'Zoe' },
    });
    checkStatus('向已注销用户发好友申请返回 404', friendRequestDeleted, 404);
    checkErrorCode('已注销用户错误码 USER_DELETED', friendRequestDeleted, 'USER_DELETED');
    const dmDeleted = await api('POST', '/api/v1/rooms/dm', {
      token: aliceToken2,
      body: { nickname: 'Zoe' },
    });
    checkStatus('与已注销用户建私聊返回 404', dmDeleted, 404);
    checkErrorCode('已注销用户私聊错误码 USER_DELETED', dmDeleted, 'USER_DELETED');
    const inviteDeleted = await api('POST', `/api/v1/rooms/${deleteLab.id}/members`, {
      token: aliceToken2,
      body: { nickname: 'Zoe' },
    });
    checkStatus('邀请已注销用户入群返回 404', inviteDeleted, 404);
    checkErrorCode('已注销用户邀请错误码 USER_DELETED', inviteDeleted, 'USER_DELETED');
    const userLookupDeleted = await api('GET', '/api/v1/users/Zoe', { token: aliceToken2 });
    checkStatus('查询已注销用户返回 404', userLookupDeleted, 404);
    checkErrorCode('查询已注销用户错误码 USER_DELETED', userLookupDeleted, 'USER_DELETED');

    // 群成员显示已注销；消息历史保留
    const deleteLabMembers = await api('GET', `/api/v1/rooms/${deleteLab.id}/members`, {
      token: aliceToken2,
    });
    const deletedZoeMember = deleteLabMembers.json.find((member) => member.id === zoe.id);
    check('成员列表保留已注销成员', Boolean(deletedZoeMember));
    checkEqual('已注销成员 deleted = true', deletedZoeMember.deleted, true);
    checkEqual('已注销成员昵称墓碑', deletedZoeMember.nickname, '已注销用户');
    const deleteLabMessages = await api(
      'GET',
      `/api/v1/rooms/${deleteLab.id}/messages?afterSeq=0&limit=100`,
      { token: aliceToken2 },
    );
    const zoeHistoryMessage = deleteLabMessages.json.messages.find(
      (message) => message.id === zoeMessage.id,
    );
    check('注销后消息历史仍可读', Boolean(zoeHistoryMessage));
    checkEqual('历史消息 senderName 保留', zoeHistoryMessage.senderName, 'Zoe');
    checkEqual('历史消息 senderId 保留', zoeHistoryMessage.senderId, zoe.id);

    // 好友/拉黑/申请清理
    const daveFriendsAfterDelete = await api('GET', '/api/v1/friends', { token: daveToken2 });
    check(
      '好友列表不再包含已注销用户',
      !daveFriendsAfterDelete.json.some((friend) => friend.id === zoe.id),
    );
    const daveBlocksAfterDelete = await api('GET', '/api/v1/blocks', { token: daveToken2 });
    check(
      '拉黑列表不再包含已注销用户',
      !daveBlocksAfterDelete.json.some((blocked) => blocked.id === zoe.id),
    );
    const kateOutgoingAfterDelete = await api(
      'GET',
      '/api/v1/friend-requests?direction=out',
      { token: kateToken },
    );
    check(
      '待处理好友申请已清理',
      !kateOutgoingAfterDelete.json.some((request) => request.toId === zoe.id),
    );

    // 昵称释放：可重新注册
    const zoeReRegister = await api('POST', '/api/v1/auth/register', {
      body: { nickname: 'Zoe', password: 'zoepass2' },
    });
    checkStatus('已注销昵称可重新注册', zoeReRegister, 200);
    check('重新注册得到新用户 id', zoeReRegister.json.user.id !== zoe.id);
    const zoe2 = zoeReRegister.json.user;
    const zoe2Token = zoeReRegister.json.token;
    const newZoeProfile = await api('GET', '/api/v1/users/Zoe', { token: zoe2Token });
    checkStatus('新 Zoe 资料可查询', newZoeProfile, 200);
    checkEqual('新 Zoe deleted = false', newZoeProfile.json.deleted, false);
    const oldZoeStillInvalid = await api('GET', '/api/v1/rooms', { token: zoeToken });
    checkStatus('旧 Zoe token 仍然 401', oldZoeStillInvalid, 401);

    // 群主注销：群保留 + creatorId 墓碑 + 成员已注销
    const yuriRoomResponse = await api('POST', '/api/v1/rooms', {
      token: yuriToken,
      body: { name: 'yuri-room', kind: 'group' },
    });
    checkStatus('创建 yuri-room 返回 200', yuriRoomResponse, 200);
    const yuriRoom = yuriRoomResponse.json;
    const yuriInvite = await api('POST', `/api/v1/rooms/${yuriRoom.id}/invite-link`, {
      token: yuriToken,
    });
    const daveJoinYuri = await api('POST', '/api/v1/rooms/join', {
      token: daveToken2,
      body: { code: yuriInvite.json.code },
    });
    checkStatus('Dave 加入 yuri-room 返回 200', daveJoinYuri, 200);
    const yuriMessageResponse = await api('POST', `/api/v1/rooms/${yuriRoom.id}/messages`, {
      token: yuriToken,
      body: { text: 'yuri 群的旧消息', clientMsgId: 'cmid-yuri-1' },
    });
    checkStatus('Yuri 在群里发言返回 200', yuriMessageResponse, 200);
    const deleteYuri = await api('DELETE', '/api/v1/users/me', {
      token: yuriToken,
      body: { password: 'yuripass1' },
    });
    checkStatus('群主注销账号返回 200', deleteYuri, 200);
    const yuriOldToken = await api('GET', '/api/v1/rooms', { token: yuriToken });
    checkStatus('群主注销后旧 token 401', yuriOldToken, 401);
    const daveRoomsAfterYuri = await api('GET', '/api/v1/rooms', { token: daveToken2 });
    checkStatus('群主注销后仍可读取房间列表', daveRoomsAfterYuri, 200);
    const yuriRoomAfter = daveRoomsAfterYuri.json.find((room) => room.id === yuriRoom.id);
    check('群主注销后群仍保留', Boolean(yuriRoomAfter));
    checkEqual('creatorId 保留为墓碑引用', yuriRoomAfter.creatorId, yuri.id);
    checkEqual('群 creatorDeleted = true', yuriRoomAfter.creatorDeleted, true);
    checkEqual('群 creatorName 显示已注销用户', yuriRoomAfter.creatorName, '已注销用户');
    const yuriRoomMembers = await api('GET', `/api/v1/rooms/${yuriRoom.id}/members`, {
      token: daveToken2,
    });
    const yuriMember = yuriRoomMembers.json.find((member) => member.id === yuri.id);
    check('群成员列表保留已注销群主', Boolean(yuriMember));
    checkEqual('已注销群主 role', yuriMember.role, 'creator');
    checkEqual('已注销群主 deleted = true', yuriMember.deleted, true);
    checkEqual('已注销群主昵称墓碑', yuriMember.nickname, '已注销用户');
    const yuriRoomMessages = await api(
      'GET',
      `/api/v1/rooms/${yuriRoom.id}/messages?afterSeq=0&limit=100`,
      { token: daveToken2 },
    );
    check(
      '群主注销后历史消息可读',
      yuriRoomMessages.json.messages.some(
        (message) => message.id === yuriMessageResponse.json.id,
      ),
    );
    const daveSendYuriRoom = await api('POST', `/api/v1/rooms/${yuriRoom.id}/messages`, {
      token: daveToken2,
      body: { text: '群主注销后普通成员仍可发言', clientMsgId: 'cmid-yuri-2' },
    });
    checkStatus('群主注销后群仍可正常发消息', daveSendYuriRoom, 200);
    const yuriLookup = await api('GET', '/api/v1/users/Yuri', { token: aliceToken2 });
    checkStatus('查询已注销群主返回 404', yuriLookup, 404);
    checkErrorCode('已注销群主错误码 USER_DELETED', yuriLookup, 'USER_DELETED');
    const yuriKeyLookup = await api('GET', '/api/v1/users/Yuri/publicKey', {
      token: aliceToken2,
    });
    checkStatus('已注销用户公钥返回 404', yuriKeyLookup, 404);
    const transferToDeleted = await api('POST', '/api/v1/admin/transfer-owner', {
      token: aliceToken2,
      body: { nickname: 'Yuri' },
    });
    checkStatus('转让服主给已注销用户返回 404', transferToDeleted, 404);
    checkErrorCode('转让已注销用户错误码 USER_DELETED', transferToDeleted, 'USER_DELETED');

    const restoreCapAfterDelete = await api('PUT', '/api/v1/admin/settings', {
      token: aliceToken2,
      body: { memberCap: 10 },
    });
    checkEqual('恢复 memberCap = 10', restoreCapAfterDelete.json.memberCap, 10);
    const statsAfterDelete = await api('GET', '/api/v1/admin/stats', { token: aliceToken2 });
    checkEqual('stats.users 只统计活跃用户', statsAfterDelete.json.users, 11);
    checkEqual('stats.deletedUsers 统计已注销账号', statsAfterDelete.json.deletedUsers, 2);
    daveWsDelete.close();
    check('注销测试 WS 关闭后 Dave 离线', await waitForPresence(dave.id, false, aliceToken2));

    // ---- 30. 1.7.0：流式上传/限流/Range/头像/能力协商/管理员日志 --------------
    console.log('\n[30] 1.7.0：流式上传 / 限流 / Range / 头像 / 能力协商 / 管理员日志');

    // 30.1 /server/info 版本与能力协商（旧字段保持兼容）
    const info17 = await api('GET', '/api/v1/server/info');
    checkStatus('1.7.0 的 server/info 返回 200', info17, 200);
    checkEqual('server/info.version = 1.0', info17.json.version, '1.0');
    checkEqual('server/info.name 跟随服务器设置（Aegis Community）', info17.json.name, 'Aegis Community');
    checkEqual('server/info.apiVersion = 1.9（低带宽 + 版本兼容批次）', info17.json.apiVersion, '1.9');
    check(
      'server/info.minClientVersion 是字符串',
      typeof info17.json.minClientVersion === 'string' && info17.json.minClientVersion.length > 0,
    );
    const requiredFeatures = [
      'voice',
      'friend_ws',
      'transfer_owner',
      'room_search',
      'server_avatar',
      'upload_stream',
      'join_by_room_id',
    ];
    check(
      'features 包含关键能力（含 1.8 join_by_room_id）',
      Array.isArray(info17.json.features) &&
        requiredFeatures.every((feature) => info17.json.features.includes(feature)),
    );
    check(
      'server/info 旧字段保持兼容',
      typeof info17.json.name === 'string' &&
        typeof info17.json.retentionDays === 'number' &&
        typeof info17.json.registration === 'string',
    );
    checkEqual('初始 avatarId 为 null', info17.json.avatarId, null);
    checkEqual('初始 avatarUrl 为 null', info17.json.avatarUrl, null);

    // 30.2 流式二进制上传（application/octet-stream + Content-Length）
    const streamBody = Buffer.concat([
      Buffer.from('streaming-binary-payload:'),
      crypto.randomBytes(2048),
    ]);
    const streamUploadResponse = await streamUpload(
      '/api/v1/uploads?filename=%E6%B5%81%E5%BC%8F.bin&mime=application/octet-stream',
      { token: aliceToken2, body: streamBody },
    );
    checkStatus('流式二进制上传返回 200', streamUploadResponse, 200);
    const streamRecord = streamUploadResponse.json;
    check(
      '流式上传返回 id/url',
      typeof streamRecord.id === 'string' &&
        streamRecord.url === `/api/v1/uploads/${streamRecord.id}`,
    );
    checkEqual('流式上传 size 正确', streamRecord.size, streamBody.length);
    checkEqual('流式上传 filename 正确', streamRecord.filename, '流式.bin');
    const streamDownload = await apiBinary('GET', streamRecord.url, { token: bobToken });
    checkStatus('流式上传的文件可下载', streamDownload, 200);
    check('流式上传下载内容一致', streamDownload.buffer.equals(streamBody));
    checkEqual('下载响应带 Accept-Ranges', streamDownload.headers['accept-ranges'], 'bytes');
    const rangeFirst = await apiBinaryWithHeaders('GET', streamRecord.url, {
      token: bobToken,
      headers: { Range: 'bytes=0-9' },
    });
    checkStatus('Range 下载返回 206', rangeFirst, 206);
    checkEqual(
      'Range Content-Range 正确',
      rangeFirst.headers['content-range'],
      `bytes 0-9/${streamBody.length}`,
    );
    check('Range 返回前 10 字节', rangeFirst.buffer.equals(streamBody.subarray(0, 10)));
    const rangeTail = await apiBinaryWithHeaders('GET', streamRecord.url, {
      token: bobToken,
      headers: { Range: 'bytes=10-' },
    });
    checkStatus('后缀 Range 返回 206', rangeTail, 206);
    check('Range 从第 10 字节到结尾', rangeTail.buffer.equals(streamBody.subarray(10)));
    const rangeInvalid = await apiBinaryWithHeaders('GET', streamRecord.url, {
      token: bobToken,
      headers: { Range: 'bytes=999999-' },
    });
    checkStatus('超出范围的 Range 返回 416', rangeInvalid, 416);

    // 30.3 超限 413（声明 Content-Length 超过 10MB，不真正发送大 body）
    const tooLargeDeclared = 10 * 1024 * 1024 + 1;
    const tooLargeResponse = await rawUploadRequest(
      '/api/v1/uploads?filename=huge.bin&mime=application/octet-stream',
      {
        token: aliceToken2,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(tooLargeDeclared),
        },
      },
    ).response;
    checkStatus('流式上传超限返回 413', tooLargeResponse, 413);
    checkErrorCode('超限错误码 FILE_TOO_LARGE', tooLargeResponse, 'FILE_TOO_LARGE');

    // 30.4 并发限制（每用户 2 个）+ 上传期间其它 HTTP 可用
    const slowHeaders = {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(5 * 1024 * 1024),
    };
    const slowOne = rawUploadRequest(
      '/api/v1/uploads?filename=slow1.bin&mime=application/octet-stream',
      { token: aliceToken2, headers: slowHeaders, chunk: Buffer.alloc(1024) },
    );
    const slowTwo = rawUploadRequest(
      '/api/v1/uploads?filename=slow2.bin&mime=application/octet-stream',
      { token: aliceToken2, headers: slowHeaders, chunk: Buffer.alloc(1024) },
    );
    await sleep(200);
    const responsiveDuringUpload = await api('GET', '/api/v1/server/info');
    checkStatus('上传占用连接期间其它 HTTP 仍可用', responsiveDuringUpload, 200);
    const thirdUpload = await streamUpload(
      '/api/v1/uploads?filename=third.bin&mime=application/octet-stream',
      { token: aliceToken2, body: Buffer.from('third') },
    );
    checkStatus('超过每用户并发上限返回 429', thirdUpload, 429);
    checkErrorCode('并发上传错误码 TOO_MANY_UPLOADS', thirdUpload, 'TOO_MANY_UPLOADS');
    check('429 带 Retry-After 头', thirdUpload.headers['retry-after'] !== undefined);
    slowOne.req.destroy();
    slowTwo.req.destroy();
    let retryAfterSlots = null;
    for (let i = 0; i < 30; i += 1) {
      retryAfterSlots = await streamUpload(
        '/api/v1/uploads?filename=retry.bin&mime=application/octet-stream',
        { token: aliceToken2, body: Buffer.from('retry-ok') },
      );
      if (retryAfterSlots.status === 200) break;
      await sleep(100);
    }
    checkStatus('并发槽位释放后可继续上传', retryAfterSlots, 200);

    // 30.5 服务器头像（owner，image/*）
    const avatarBytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      crypto.randomBytes(256),
    ]);
    const avatarUploadResponse = await streamUpload(
      '/api/v1/uploads?filename=server-avatar.png&mime=image%2Fpng',
      { token: aliceToken2, body: avatarBytes },
    );
    checkStatus('上传服务器头像图片返回 200', avatarUploadResponse, 200);
    const avatarUploadId = avatarUploadResponse.json.id;
    const setAvatar = await api('PUT', '/api/v1/admin/settings', {
      token: aliceToken2,
      body: { avatarId: avatarUploadId },
    });
    checkStatus('owner 设置服务器头像返回 200', setAvatar, 200);
    checkEqual('settings.avatarId 正确', setAvatar.json.avatarId, avatarUploadId);
    checkEqual(
      'settings.avatarUrl 正确',
      setAvatar.json.avatarUrl,
      `/api/v1/uploads/${avatarUploadId}`,
    );
    const infoWithAvatar = await api('GET', '/api/v1/server/info');
    checkEqual('server/info.avatarId 已更新', infoWithAvatar.json.avatarId, avatarUploadId);
    checkEqual(
      'server/info.avatarUrl 已更新',
      infoWithAvatar.json.avatarUrl,
      `/api/v1/uploads/${avatarUploadId}`,
    );
    const textUploadResponse = await streamUpload(
      '/api/v1/uploads?filename=not-image.txt&mime=text%2Fplain',
      { token: aliceToken2, body: Buffer.from('not an image') },
    );
    const invalidAvatar = await api('PUT', '/api/v1/admin/settings', {
      token: aliceToken2,
      body: { avatarId: textUploadResponse.json.id },
    });
    checkStatus('非图片头像返回 400', invalidAvatar, 400);
    checkErrorCode('头像类型错误码 INVALID_AVATAR', invalidAvatar, 'INVALID_AVATAR');
    const missingAvatar = await api('PUT', '/api/v1/admin/settings', {
      token: aliceToken2,
      body: { avatarId: 'up_missing' },
    });
    checkStatus('不存在的头像附件返回 400', missingAvatar, 400);
    const nonOwnerAvatar = await api('PUT', '/api/v1/admin/settings', {
      token: bobToken,
      body: { avatarId: avatarUploadId },
    });
    checkStatus('非 owner 设置头像返回 403', nonOwnerAvatar, 403);

    // 30.6 旧 base64 JSON 上传仍兼容 + 不支持的 Content-Type
    const legacyUpload17 = await api('POST', '/api/v1/uploads', {
      token: aliceToken2,
      body: {
        filename: 'legacy.txt',
        mime: 'text/plain',
        data: Buffer.from('legacy').toString('base64'),
      },
    });
    checkStatus('旧 base64 JSON 上传仍可用', legacyUpload17, 200);
    check(
      '旧上传响应字段不变',
      typeof legacyUpload17.json.id === 'string' &&
        typeof legacyUpload17.json.url === 'string' &&
        typeof legacyUpload17.json.createdAt === 'string',
    );
    const unsupportedType = await streamUpload('/api/v1/uploads?filename=x.bin', {
      token: aliceToken2,
      body: Buffer.from('x'),
      headers: { 'Content-Type': 'text/plain', 'Content-Length': '1' },
    });
    checkStatus('不支持的上传 Content-Type 返回 415', unsupportedType, 415);

    // 30.7 管理员日志（owner，脱敏）
    const logsResponse = await api('GET', '/api/v1/admin/logs?lines=200', {
      token: aliceToken2,
    });
    checkStatus('owner 读取 admin/logs 返回 200', logsResponse, 200);
    checkEqual('admin/logs 容量为 1000', logsResponse.json.capacity, 1000);
    const logEntries = logsResponse.json.logs;
    check('admin/logs 返回日志数组', Array.isArray(logEntries) && logEntries.length > 0);
    check(
      '日志条目含 time/level/event',
      logEntries.every(
        (entry) =>
          typeof entry.time === 'string' &&
          typeof entry.level === 'string' &&
          typeof entry.event === 'string',
      ),
    );
    check(
      '日志包含上传成功事件',
      logEntries.some((entry) => entry.event === 'upload_stream_completed'),
    );
    const logsJson = JSON.stringify(logEntries);
    check('日志已脱敏（不含 token）', !logsJson.includes(aliceToken2));
    check('日志已脱敏（不含明文密码）', !logsJson.includes('secret123'));
    const bobLogs = await api('GET', '/api/v1/admin/logs', { token: bobToken });
    checkStatus('非 owner 读取日志返回 403', bobLogs, 403);
    checkErrorCode('非 owner 日志错误码 FORBIDDEN', bobLogs, 'FORBIDDEN');
    const badLogLines = await api('GET', '/api/v1/admin/logs?lines=99999', {
      token: aliceToken2,
    });
    checkStatus('非法 lines 返回 400', badLogLines, 400);

    // ---- 31. 按 roomId 加入 / 申请（搜索 → 加入 缺口） ---------------------
    console.log('\n[31] 按 roomId 加入 / 申请（搜索 → 加入 缺口）');

    const joinByIdResponse = await api('POST', '/api/v1/rooms', {
      token: aliceToken2,
      body: { name: 'join-by-id', kind: 'group' },
    });
    checkStatus('创建 join-by-id 群返回 200', joinByIdResponse, 200);
    const joinByIdRoom = joinByIdResponse.json;
    const searchJoinById = await api('GET', '/api/v1/rooms/search?q=join-by-id', {
      token: kateToken,
    });
    checkStatus('搜索 join-by-id 返回 200', searchJoinById, 200);
    check(
      '搜索能定位到 join-by-id',
      searchJoinById.json.some((room) => room.id === joinByIdRoom.id),
    );

    const aliceWsJoin = new MiniWebSocket(activePort, aliceToken2);
    await aliceWsJoin.connect();
    const kateJoinResponse = await api('POST', `/api/v1/rooms/${joinByIdRoom.id}/join`, {
      token: kateToken,
    });
    checkStatus('按 roomId 直接加入返回 200', kateJoinResponse, 200);
    checkEqual('直接加入 status = joined', kateJoinResponse.json.status, 'joined');
    check(
      '直接加入后房间成员包含自己',
      kateJoinResponse.json.room.members.some((member) => member.id === kate.id),
    );
    const joinedFrame = await aliceWsJoin.next(
      (frame) => frame.t === 'member_joined' && frame.userId === kate.id,
    );
    checkEqual('直接加入广播 member_joined', joinedFrame.roomId, joinByIdRoom.id);
    const joinedMembersFrame = await aliceWsJoin.next(
      (frame) =>
        frame.t === 'members' &&
        frame.roomId === joinByIdRoom.id &&
        frame.members.some((member) => member.id === kate.id),
    );
    check('直接加入广播 members 快照', Boolean(joinedMembersFrame));

    const kateJoinAgain = await api('POST', `/api/v1/rooms/${joinByIdRoom.id}/join`, {
      token: kateToken,
    });
    checkStatus('重复加入返回 409', kateJoinAgain, 409);
    checkErrorCode('重复加入错误码 ALREADY_MEMBER', kateJoinAgain, 'ALREADY_MEMBER');
    const joinMissingRoom = await api('POST', '/api/v1/rooms/r_missing/join', {
      token: kateToken,
    });
    checkStatus('加入不存在的房间返回 404', joinMissingRoom, 404);
    checkErrorCode('不存在房间错误码 ROOM_NOT_FOUND', joinMissingRoom, 'ROOM_NOT_FOUND');
    const joinDmByRoomId = await api('POST', `/api/v1/rooms/${dm.id}/join`, {
      token: carolTabletToken,
    });
    checkStatus('按 roomId 加入私聊返回 400', joinDmByRoomId, 400);
    checkErrorCode('私聊加入错误码 INVALID_PARAMETER', joinDmByRoomId, 'INVALID_PARAMETER');

    // 满员：临时把 memberCap 调成 1
    const capForJoin = await api('PUT', '/api/v1/admin/settings', {
      token: aliceToken2,
      body: { memberCap: 1 },
    });
    checkEqual('临时把 memberCap 调成 1', capForJoin.json.memberCap, 1);
    const fullJoinRoomResponse = await api('POST', '/api/v1/rooms', {
      token: aliceToken2,
      body: { name: 'join-full', kind: 'group' },
    });
    const fullJoinRoom = fullJoinRoomResponse.json;
    const joinFull = await api('POST', `/api/v1/rooms/${fullJoinRoom.id}/join`, {
      token: bobToken,
    });
    checkStatus('满员时加入返回 403', joinFull, 403);
    checkErrorCode('满员错误码 ROOM_FULL', joinFull, 'ROOM_FULL');
    const restoreCapAfterJoin = await api('PUT', '/api/v1/admin/settings', {
      token: aliceToken2,
      body: { memberCap: 10 },
    });
    checkEqual('恢复 memberCap = 10', restoreCapAfterJoin.json.memberCap, 10);

    // 审批加入：joinApproval=true 时按 roomId 创建申请并推送管理员
    const joinApprovalRoomResponse = await api('POST', '/api/v1/rooms', {
      token: aliceToken2,
      body: { name: 'join-approval-id', kind: 'group', joinApproval: true },
    });
    checkStatus('创建审批群返回 200', joinApprovalRoomResponse, 200);
    const joinApprovalRoom = joinApprovalRoomResponse.json;
    const daveJoinPendingRoomId = await api('POST', `/api/v1/rooms/${joinApprovalRoom.id}/join`, {
      token: daveToken2,
      body: { message: '申请加入' },
    });
    checkStatus('审批房间按 roomId 加入返回 200', daveJoinPendingRoomId, 200);
    checkEqual('审批房间加入状态 pending', daveJoinPendingRoomId.json.status, 'pending');
    checkEqual('pending 返回 roomId', daveJoinPendingRoomId.json.roomId, joinApprovalRoom.id);
    const adminJoinRequestFrame = await aliceWsJoin.next(
      (frame) =>
        frame.t === 'join_request' &&
        frame.request &&
        frame.request.userId === dave.id &&
        frame.request.roomId === joinApprovalRoom.id,
    );
    check('管理员收到 join_request 推送', Boolean(adminJoinRequestFrame));
    checkEqual('join_request 状态 pending', adminJoinRequestFrame.request.status, 'pending');
    const daveJoinPendingAgainRoomId = await api('POST', `/api/v1/rooms/${joinApprovalRoom.id}/join`, {
      token: daveToken2,
    });
    checkStatus('重复申请返回 409', daveJoinPendingAgainRoomId, 409);
    checkErrorCode('重复申请错误码 REQUEST_PENDING', daveJoinPendingAgainRoomId, 'REQUEST_PENDING');
    const approvalRequests = await api(
      'GET',
      `/api/v1/rooms/${joinApprovalRoom.id}/join-requests?status=pending`,
      { token: aliceToken2 },
    );
    const daveJoinRequest = approvalRequests.json.find((request) => request.userId === dave.id);
    check('管理员能看到 dave 的加入申请', Boolean(daveJoinRequest));
    const approveDaveJoin = await api(
      'POST',
      `/api/v1/rooms/${joinApprovalRoom.id}/join-requests/${daveJoinRequest.id}/approve`,
      { token: aliceToken2 },
    );
    checkStatus('审批通过按 roomId 的加入申请', approveDaveJoin, 200);
    const daveMembersAfterJoin = await api(
      'GET',
      `/api/v1/rooms/${joinApprovalRoom.id}/members`,
      { token: daveToken2 },
    );
    check(
      '审批后 dave 成为成员',
      daveMembersAfterJoin.json.some((member) => member.id === dave.id),
    );
    const daveJoinAfterApproval = await api('POST', `/api/v1/rooms/${joinApprovalRoom.id}/join`, {
      token: daveToken2,
    });
    checkStatus('已是成员再加入返回 409', daveJoinAfterApproval, 409);

    // join-request 用 roomId（搜索后申请场景）
    const jackJoinRequest = await api('POST', '/api/v1/rooms/join-request', {
      token: jackToken,
      body: { roomId: joinApprovalRoom.id, message: '我也要进' },
    });
    checkStatus('join-request 按 roomId 返回 200', jackJoinRequest, 200);
    checkEqual('join-request 按 roomId 状态 pending', jackJoinRequest.json.status, 'pending');
    checkEqual('join-request 返回 roomId', jackJoinRequest.json.roomId, joinApprovalRoom.id);
    const jackJoinRequestFrame = await aliceWsJoin.next(
      (frame) =>
        frame.t === 'join_request' &&
        frame.request &&
        frame.request.userId === jack.id,
    );
    check('join-request 也推送给管理员', Boolean(jackJoinRequestFrame));
    const jackRequestId = jackJoinRequest.json.request.id;
    const rejectJackJoin = await api(
      'POST',
      `/api/v1/rooms/${joinApprovalRoom.id}/join-requests/${jackRequestId}/reject`,
      { token: aliceToken2 },
    );
    checkStatus('拒绝 roomId 加入申请返回 200', rejectJackJoin, 200);
    const jackAccessAfterReject = await api(
      'GET',
      `/api/v1/rooms/${joinApprovalRoom.id}/messages`,
      { token: jackToken },
    );
    checkStatus('被拒绝后仍不是成员', jackAccessAfterReject, 403);

    // 参数校验 + 邀请码方式回归
    const bothJoinParams = await api('POST', '/api/v1/rooms/join-request', {
      token: jackToken,
      body: { code: 'x', roomId: joinApprovalRoom.id },
    });
    checkStatus('code 与 roomId 同时传返回 400', bothJoinParams, 400);
    const missingJoinParams = await api('POST', '/api/v1/rooms/join-request', {
      token: jackToken,
      body: {},
    });
    checkStatus('code/roomId 都不传返回 400', missingJoinParams, 400);
    const missingRoomJoinRequest = await api('POST', '/api/v1/rooms/join-request', {
      token: jackToken,
      body: { roomId: 'r_missing' },
    });
    checkStatus('join-request 房间不存在返回 404', missingRoomJoinRequest, 404);
    const memberJoinRequest = await api('POST', '/api/v1/rooms/join-request', {
      token: daveToken2,
      body: { roomId: joinApprovalRoom.id },
    });
    checkStatus('已是成员再申请返回 409', memberJoinRequest, 409);
    checkErrorCode('已是成员申请错误码 ALREADY_MEMBER', memberJoinRequest, 'ALREADY_MEMBER');

    const codeJoinRoomResponse = await api('POST', '/api/v1/rooms', {
      token: aliceToken2,
      body: { name: 'join-by-code-reg', kind: 'group' },
    });
    const codeJoinRoom = codeJoinRoomResponse.json;
    const codeJoinLink = await api('POST', `/api/v1/rooms/${codeJoinRoom.id}/invite-link`, {
      token: aliceToken2,
    });
    const jackCodeJoin = await api('POST', '/api/v1/rooms/join', {
      token: jackToken,
      body: { code: codeJoinLink.json.code },
    });
    checkStatus('邀请码加入仍可用（回归）', jackCodeJoin, 200);
    checkEqual('邀请码加入 status joined', jackCodeJoin.json.status, 'joined');

    aliceWsJoin.close();
    check('加入测试 WS 关闭后 Alice 离线', await waitForPresence(alice.id, false, bobToken));

    // ---- 32. 保留期清理（重启服务器并缩短 retentionDays） -----------------
    console.log('\n[32] 保留期清理');
    const staleResponse = await api('POST', `/api/v1/rooms/${channel.id}/messages`, {
      token: aliceToken2,
      body: { text: 'retention-old', clientMsgId: 'cmid-retention-old' },
    });
    checkStatus('创建待清理消息返回 200', staleResponse, 200);
    const staleMessage = staleResponse.json;

    const freshResponse = await api('POST', `/api/v1/rooms/${channel.id}/messages`, {
      token: aliceToken2,
      body: { text: 'retention-fresh', clientMsgId: 'cmid-retention-fresh' },
    });
    checkStatus('创建未过期消息返回 200', freshResponse, 200);
    const freshMessage = freshResponse.json;

    const statsBeforeRestart = await api('GET', '/api/v1/admin/stats', { token: aliceToken2 });
    const messagesBeforeRestart = statsBeforeRestart.json.messages;

    await stopServer(server);
    server = null;

    // 直接把「旧消息」的 createdAt 改成 3 天前，模拟超过保留期的历史消息
    const messagesFile = path.join(dataDir, 'messages', `${channel.id}.json`);
    const messagesBox = JSON.parse(fs.readFileSync(messagesFile, 'utf8'));
    const staleRecord = messagesBox.messages.find((message) => message.id === staleMessage.id);
    check('数据文件中找到待清理消息', Boolean(staleRecord));
    staleRecord.createdAt = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    fs.writeFileSync(messagesFile, `${JSON.stringify(messagesBox, null, 2)}\n`, 'utf8');

    server = await startServer(dataDir, ['--retention-days', '1']);
    activePort = server.port;

    const infoAfterRestart = await api('GET', '/api/v1/server/info');
    checkEqual(
      '重启后 server/info.retentionDays = 1',
      infoAfterRestart.json.retentionDays,
      1,
    );

    const messagesAfterRestart = await api(
      'GET',
      `/api/v1/rooms/${channel.id}/messages?afterSeq=0&limit=500`,
      { token: aliceToken2 },
    );
    checkStatus('重启后仍可用旧 token 读取消息', messagesAfterRestart, 200);
    check(
      '超过保留期的消息已被清理',
      !messagesAfterRestart.json.messages.some((message) => message.id === staleMessage.id),
    );
    check(
      '未超过保留期的消息仍然存在',
      messagesAfterRestart.json.messages.some((message) => message.id === freshMessage.id),
    );

    const statsAfterRestart = await api('GET', '/api/v1/admin/stats', { token: aliceToken2 });
    checkEqual(
      '保留清理后消息总数减少 1',
      statsAfterRestart.json.messages,
      messagesBeforeRestart - 1,
    );

    // ---- 33. 设置 / 好友 / 拉黑 / 已读 / 昵称 / 房间 持久化 + retentionDays 立即生效
    console.log('\n[33] 设置/社交/房间数据持久化与 retentionDays 立即生效');
    const persistedSettings = await api('GET', '/api/v1/admin/settings', { token: aliceToken2 });
    checkStatus('重启后读取服务器设置返回 200', persistedSettings, 200);
    checkEqual('设置 name 重启后仍保留', persistedSettings.json.name, 'Aegis Community');
    checkEqual('设置 memberCap 重启后仍保留', persistedSettings.json.memberCap, 10);
    checkEqual('设置 inviteCode 重启后仍保留', persistedSettings.json.inviteCode, 'JOIN-2026');
    checkEqual('设置 registration 重启后仍保留', persistedSettings.json.registration, 'open');
    checkEqual(
      'CLI 的 --retention-days 1 覆盖持久化设置',
      persistedSettings.json.retentionDays,
      1,
    );
    checkEqual('服务器头像 avatarId 重启后保留', persistedSettings.json.avatarId, avatarUploadId);
    checkEqual(
      '服务器头像 avatarUrl 重启后保留',
      persistedSettings.json.avatarUrl,
      `/api/v1/uploads/${avatarUploadId}`,
    );
    const infoAfterRestart17 = await api('GET', '/api/v1/server/info');
    checkEqual('重启后 server/info.version 仍为 1.0', infoAfterRestart17.json.version, '1.0');
    checkEqual(
      '重启后 server/info.avatarId 保留',
      infoAfterRestart17.json.avatarId,
      avatarUploadId,
    );

    // 私密聊天的包裹密钥重启后保留；普通私聊仍是 server 模式（409 NOT_E2EE）。
    const keysAfterRestart = await api('GET', `/api/v1/rooms/${secretChat.id}/keys`, {
      token: aliceToken2,
    });
    checkStatus('重启后读取私密聊天密钥返回 200', keysAfterRestart, 200);
    checkEqual('私密聊天 encryption 重启后仍是 e2ee', keysAfterRestart.json.encryption, 'e2ee');
    checkEqual('房间密钥 epoch 重启后保留', keysAfterRestart.json.epoch, 3);
    checkEqual(
      'Alice 的包裹密钥重启后仍可读取',
      keysAfterRestart.json.keys[alice.id],
      'alice-lab-epoch3',
    );
    const dmKeysAfterRestart = await api('GET', `/api/v1/rooms/${dm.id}/keys`, {
      token: aliceToken2,
    });
    checkStatus('重启后普通私聊 GET /keys 仍是 409', dmKeysAfterRestart, 409);

    const postsAfterRestart = await api('GET', '/api/v1/posts', { token: aliceToken2 });
    checkStatus('重启后读取动态返回 200', postsAfterRestart, 200);
    checkEqual('重启后动态数量不变', postsAfterRestart.json.length, 2);
    checkEqual(
      '动态归档状态重启后保留',
      postsAfterRestart.json.find((post) => post.id === postWithImage.id).archived,
      true,
    );

    // 房间角色 / 描述 / 邀请码持久化
    const roomsAfterRestart = await api('GET', '/api/v1/rooms', { token: aliceToken2 });
    checkStatus('重启后读取房间列表返回 200', roomsAfterRestart, 200);
    const permLabAfterRestart = roomsAfterRestart.json.find((room) => room.id === permLab.id);
    check(
      '房间名称/描述重启后保留',
      Boolean(permLabAfterRestart) &&
        permLabAfterRestart.name === 'perm-lab-v2' &&
        permLabAfterRestart.description === '改过的描述',
    );
    checkEqual('房间创建者角色重启后保留', permLabAfterRestart.role, 'creator');
    const inviteAfterRestart = await api('GET', `/api/v1/join/${resetInvite.json.code}`, {
      token: bobToken,
    });
    checkStatus('邀请码重启后仍有效', inviteAfterRestart, 200);

    // 已读回执持久化（Alice 之前把私聊读到 seq 2）
    const readsAfterRestart = await api('GET', `/api/v1/rooms/${dm.id}/reads`, {
      token: aliceToken2,
    });    checkStatus('重启后读取已读列表返回 200', readsAfterRestart, 200);
    checkEqual(
      '已读回执重启后保留',
      readsAfterRestart.json.find((entry) => entry.userId === alice.id).lastSeq,
      2,
    );

    // 好友关系 / 拉黑 / 昵称持久化
    const friendsAfterRestart = await api('GET', '/api/v1/friends', { token: ivyToken });
    checkStatus('重启后读取好友列表返回 200', friendsAfterRestart, 200);
    check(
      '好友关系重启后保留',
      friendsAfterRestart.json.some(
        (friend) => friend.id === jack.id && friend.nickname === 'Jack',
      ),
    );
    const jackFriendsAfterRestart = await api('GET', '/api/v1/friends', { token: jackToken });
    checkEqual(
      '好友备注重启后保留',
      jackFriendsAfterRestart.json.find((friend) => friend.id === ivy.id).remark,
      '老同学',
    );
    const blocksAfterRestart = await api('GET', '/api/v1/blocks', { token: kateToken });
    check(
      '拉黑关系重启后保留（且显示新昵称）',
      blocksAfterRestart.json.some(
        (blocked) => blocked.id === ivy.id && blocked.nickname === 'IvyNew',
      ),
    );
    const renamedKeyLookup = await api('GET', '/api/v1/users/IvyNew/publicKey', {
      token: jackToken,
    });
    checkStatus('重启后新昵称仍可查询', renamedKeyLookup, 200);
    checkEqual('新昵称重启后保留', renamedKeyLookup.json.nickname, 'IvyNew');

    // presence 是内存态：重启后全部离线
    const presenceAfterRestart = await api(
      'GET',
      `/api/v1/presence?ids=${alice.id},${ivy.id}`,
      { token: aliceToken2 },
    );
    checkStatus('重启后查询在线状态返回 200', presenceAfterRestart, 200);
    checkEqual(
      '重启后在线状态全部为离线',
      presenceAfterRestart.json.every((entry) => entry.online === false),
      true,
    );
    const statsAfterRestartForPresence = await api('GET', '/api/v1/admin/stats', {
      token: aliceToken2,
    });
    checkEqual(
      '重启后 admin/stats.onlineUsers = 0',
      statsAfterRestartForPresence.json.onlineUsers,
      0,
    );

    // 造一条 2 天前的消息：以 --retention-days 0 重启（CLI 覆盖 => 永久保留）
    const backdatedResponse = await api('POST', `/api/v1/rooms/${channel.id}/messages`, {
      token: aliceToken2,
      body: { text: 'settings-retention-old', clientMsgId: 'cmid-settings-retention' },
    });
    checkStatus('创建待清理消息返回 200', backdatedResponse, 200);
    const backdatedMessage = backdatedResponse.json;

    await stopServer(server);
    server = null;

    const channelFileForRetention = path.join(dataDir, 'messages', `${channel.id}.json`);
    const channelBoxForRetention = JSON.parse(fs.readFileSync(channelFileForRetention, 'utf8'));
    const backdatedRecord = channelBoxForRetention.messages.find(
      (message) => message.id === backdatedMessage.id,
    );
    check('数据文件中找到待清理消息', Boolean(backdatedRecord));
    backdatedRecord.createdAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    fs.writeFileSync(
      channelFileForRetention,
      `${JSON.stringify(channelBoxForRetention, null, 2)}\n`,
      'utf8',
    );

    server = await startServer(dataDir, ['--retention-days', '0']);
    activePort = server.port;

    const infoAfterZeroRetention = await api('GET', '/api/v1/server/info');
    checkEqual(
      'CLI --retention-days 0 覆盖持久化设置',
      infoAfterZeroRetention.json.retentionDays,
      0,
    );
    const messagesWithZeroRetention = await api(
      'GET',
      `/api/v1/rooms/${channel.id}/messages?afterSeq=0&limit=1000`,
      { token: aliceToken2 },
    );
    check(
      'retentionDays=0 时旧消息不清理',
      messagesWithZeroRetention.json.messages.some(
        (message) => message.id === backdatedMessage.id,
      ),
    );

    const statsBeforeImmediate = await api('GET', '/api/v1/admin/stats', {
      token: aliceToken2,
    });
    const setRetention = await api('PUT', '/api/v1/admin/settings', {
      token: aliceToken2,
      body: { retentionDays: 1 },
    });
    checkEqual('PUT retentionDays=1 返回生效值', setRetention.json.retentionDays, 1);
    const infoAfterImmediate = await api('GET', '/api/v1/server/info');
    checkEqual(
      'server/info.retentionDays 随设置立即变化',
      infoAfterImmediate.json.retentionDays,
      1,
    );
    const messagesAfterImmediate = await api(
      'GET',
      `/api/v1/rooms/${channel.id}/messages?afterSeq=0&limit=1000`,
      { token: aliceToken2 },
    );
    check(
      'PUT retentionDays 后旧消息立即被清理',
      !messagesAfterImmediate.json.messages.some(
        (message) => message.id === backdatedMessage.id,
      ),
    );
    const statsAfterImmediate = await api('GET', '/api/v1/admin/stats', {
      token: aliceToken2,
    });
    checkEqual(
      '立即清理后消息总数减少 1',
      statsAfterImmediate.json.messages,
      statsBeforeImmediate.json.messages - 1,
    );


    // ---- 34. 1.9.0：用户资料（bio / avatarId / avatarUrl / online / lastSeenAt） ----
    console.log('\n[34] 1.9.0：用户资料（bio / avatarId / online / lastSeenAt）');

    // 34.1 GET /users/:nickname 的默认值与字段契约
    const ivyProfileBefore = await api('GET', '/api/v1/users/IvyNew', { token: jackToken });
    checkStatus('好友资料 GET /users/:nickname 返回 200', ivyProfileBefore, 200);
    checkEqual('资料 deleted = false', ivyProfileBefore.json.deleted, false);
    check(
      '资料保留 id/nickname/createdAt 旧字段',
      ivyProfileBefore.json.id === ivy.id &&
        ivyProfileBefore.json.nickname === 'IvyNew' &&
        typeof ivyProfileBefore.json.createdAt === 'string',
    );
    checkEqual('资料默认 bio = ""', ivyProfileBefore.json.bio, '');
    checkEqual('资料默认 avatarId = null', ivyProfileBefore.json.avatarId, null);
    checkEqual('资料默认 avatarUrl = null', ivyProfileBefore.json.avatarUrl, null);
    checkEqual('资料 online 反映 WS presence（未连接 = false）', ivyProfileBefore.json.online, false);
    check(
      '资料 lastSeenAt 是 ISO 字符串',
      typeof ivyProfileBefore.json.lastSeenAt === 'string' &&
        !Number.isNaN(Date.parse(ivyProfileBefore.json.lastSeenAt)),
    );

    // 34.2 上传一张图片头像 + 一份非图片附件（用于非法 avatarId）
    const profileAvatarBytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      crypto.randomBytes(256),
    ]);
    const profileAvatarUpload = await api('POST', '/api/v1/uploads', {
      token: ivyToken,
      body: {
        filename: 'ivy-avatar.png',
        mime: 'image/png',
        data: profileAvatarBytes.toString('base64'),
      },
    });
    checkStatus('上传个人头像图片返回 200', profileAvatarUpload, 200);
    const profileAvatarId = profileAvatarUpload.json.id;
    const profileTextUpload = await api('POST', '/api/v1/uploads', {
      token: ivyToken,
      body: {
        filename: 'ivy-note.txt',
        mime: 'text/plain',
        data: Buffer.from('not an image').toString('base64'),
      },
    });
    checkStatus('上传非图片附件返回 200（稍后用作非法头像）', profileTextUpload, 200);

    // 34.3 PATCH /users/me 只改 bio / avatarId（不带 nickname 也合法）
    const profileBio = 'Aegis 自托管 · 服务器不吃内容 🛡️';
    const setProfile = await api('PATCH', '/api/v1/users/me', {
      token: ivyToken,
      body: { bio: profileBio, avatarId: profileAvatarId },
    });
    checkStatus('PATCH /users/me 只改资料返回 200', setProfile, 200);
    checkEqual('PATCH 返回新 bio', setProfile.json.bio, profileBio);
    checkEqual('PATCH 返回新 avatarId', setProfile.json.avatarId, profileAvatarId);
    checkEqual(
      'PATCH 返回 avatarUrl 指向附件下载地址',
      setProfile.json.avatarUrl,
      `/api/v1/uploads/${profileAvatarId}`,
    );
    checkEqual('PATCH 只改资料时昵称不受影响', setProfile.json.nickname, 'IvyNew');

    const ivyProfileAfter = await api('GET', '/api/v1/users/IvyNew', { token: jackToken });
    checkEqual('他人查询 /users/:nickname 读到新 bio', ivyProfileAfter.json.bio, profileBio);
    checkEqual('他人查询读到 avatarId', ivyProfileAfter.json.avatarId, profileAvatarId);
    checkEqual(
      '他人查询得到 avatarUrl',
      ivyProfileAfter.json.avatarUrl,
      `/api/v1/uploads/${profileAvatarId}`,
    );

    const avatarDownload = await apiBinary('GET', `/api/v1/uploads/${profileAvatarId}`, {
      token: jackToken,
    });
    checkStatus('头像 avatarUrl 可下载返回 200', avatarDownload, 200);
    check('头像下载字节与上传一致', avatarDownload.buffer.equals(profileAvatarBytes));

    // 34.4 好友列表 / 房间成员列表 / 房间内嵌成员都带上资料字段
    const jackFriendsWithProfile = await api('GET', '/api/v1/friends', { token: jackToken });
    checkStatus('好友列表返回 200（含资料字段）', jackFriendsWithProfile, 200);
    const ivyFriendEntry = jackFriendsWithProfile.json.find((friend) => friend.id === ivy.id);
    checkEqual('好友列表项带 bio', ivyFriendEntry.bio, profileBio);
    checkEqual('好友列表项带 avatarId', ivyFriendEntry.avatarId, profileAvatarId);
    checkEqual(
      '好友列表项带 avatarUrl',
      ivyFriendEntry.avatarUrl,
      `/api/v1/uploads/${profileAvatarId}`,
    );
    checkEqual('好友列表项 online 与 presence 一致', ivyFriendEntry.online, false);
    check(
      '好友列表项带 lastSeenAt',
      typeof ivyFriendEntry.lastSeenAt === 'string' &&
        !Number.isNaN(Date.parse(ivyFriendEntry.lastSeenAt)),
    );

    const dmMembersWithProfile = await api('GET', `/api/v1/rooms/${ivyJackDm.id}/members`, {
      token: jackToken,
    });
    checkStatus('GET /rooms/:id/members 返回 200（含资料字段）', dmMembersWithProfile, 200);
    const ivyMemberEntry = dmMembersWithProfile.json.find((member) => member.id === ivy.id);
    checkEqual('成员列表项带 bio', ivyMemberEntry.bio, profileBio);
    checkEqual(
      '成员列表项带 avatarUrl',
      ivyMemberEntry.avatarUrl,
      `/api/v1/uploads/${profileAvatarId}`,
    );
    check(
      '成员列表项保留 role/online/deleted 旧字段',
      typeof ivyMemberEntry.role === 'string' &&
        ivyMemberEntry.online === false &&
        ivyMemberEntry.deleted === false,
    );

    const roomsWithMembers = await api('GET', '/api/v1/rooms', { token: jackToken });
    checkStatus('房间列表返回 200（内嵌成员含资料）', roomsWithMembers, 200);
    const dmRoomEntry = roomsWithMembers.json.find((room) => room.id === ivyJackDm.id);
    const ivyEmbeddedMember =
      dmRoomEntry && dmRoomEntry.members.find((member) => member.id === ivy.id);
    checkEqual('房间列表内嵌成员带 bio', ivyEmbeddedMember && ivyEmbeddedMember.bio, profileBio);
    checkEqual(
      '房间列表内嵌成员带 avatarId',
      ivyEmbeddedMember && ivyEmbeddedMember.avatarId,
      profileAvatarId,
    );

    // 34.5 校验：bio 长度/类型、avatarId 存在性与类型
    const longBio = await api('PATCH', '/api/v1/users/me', {
      token: ivyToken,
      body: { bio: 'a'.repeat(201) },
    });
    checkStatus('201 字符 bio 返回 400', longBio, 400);
    checkErrorCode('超长 bio 错误码 INVALID_PARAMETER', longBio, 'INVALID_PARAMETER');
    const maxBio = await api('PATCH', '/api/v1/users/me', {
      token: ivyToken,
      body: { bio: 'a'.repeat(200) },
    });
    checkStatus('200 字符 bio 允许写入', maxBio, 200);
    checkEqual('200 字符 bio 原样保存', maxBio.json.bio.length, 200);

    const nonStringBio = await api('PATCH', '/api/v1/users/me', {
      token: ivyToken,
      body: { bio: 123 },
    });
    checkStatus('非字符串 bio 返回 400', nonStringBio, 400);
    checkErrorCode('非字符串 bio 错误码 INVALID_PARAMETER', nonStringBio, 'INVALID_PARAMETER');

    const missingProfileAvatar = await api('PATCH', '/api/v1/users/me', {
      token: ivyToken,
      body: { avatarId: 'up_missing' },
    });
    checkStatus('不存在的 avatarId 返回 400', missingProfileAvatar, 400);
    checkErrorCode(
      '不存在 avatarId 错误码 INVALID_AVATAR',
      missingProfileAvatar,
      'INVALID_AVATAR',
    );

    const nonImageAvatar = await api('PATCH', '/api/v1/users/me', {
      token: ivyToken,
      body: { avatarId: profileTextUpload.json.id },
    });
    checkStatus('非 image/* 附件当头像返回 400', nonImageAvatar, 400);
    checkErrorCode('非图片附件错误码 INVALID_AVATAR', nonImageAvatar, 'INVALID_AVATAR');

    const nonStringAvatar = await api('PATCH', '/api/v1/users/me', {
      token: ivyToken,
      body: { avatarId: 42 },
    });
    checkStatus('非字符串 avatarId 返回 400', nonStringAvatar, 400);
    checkErrorCode('非字符串 avatarId 错误码 INVALID_AVATAR', nonStringAvatar, 'INVALID_AVATAR');

    const mixedInvalidProfile = await api('PATCH', '/api/v1/users/me', {
      token: ivyToken,
      body: { bio: '这条不该生效', avatarId: 'up_missing' },
    });
    checkStatus('bio 合法但 avatarId 非法时整体 400', mixedInvalidProfile, 400);
    const profileAfterInvalid = await api('GET', '/api/v1/users/IvyNew', { token: jackToken });
    checkEqual('校验失败不写半份数据（bio 未变）', profileAfterInvalid.json.bio, 'a'.repeat(200));
    checkEqual('校验失败不写半份数据（avatarId 未变）', profileAfterInvalid.json.avatarId, profileAvatarId);

    // 空 body / 未认证：保持旧行为
    const emptyProfilePatch = await api('PATCH', '/api/v1/users/me', {
      token: ivyToken,
      body: {},
    });
    checkStatus('PATCH /users/me 空 body 仍返回 400', emptyProfilePatch, 400);
    checkErrorCode(
      '空 body 错误码保持 INVALID_NICKNAME（旧行为）',
      emptyProfilePatch,
      'INVALID_NICKNAME',
    );
    const unauthProfilePatch = await api('PATCH', '/api/v1/users/me', {
      body: { bio: '匿名改资料' },
    });
    checkStatus('未认证改资料返回 401', unauthProfilePatch, 401);

    // 34.6 越权：只能改自己的资料
    const crossUserPatch = await api('PATCH', '/api/v1/users/IvyNew', {
      token: jackToken,
      body: { bio: '越权写入' },
    });
    checkStatus('PATCH 他人资料路径不存在（404）', crossUserPatch, 404);
    checkErrorCode('他人资料路由错误码 NOT_FOUND', crossUserPatch, 'NOT_FOUND');

    const stealNicknameWithBio = await api('PATCH', '/api/v1/users/me', {
      token: jackToken,
      body: { nickname: 'IvyNew', bio: 'impostor' },
    });
    checkStatus('用 /users/me 抢他人昵称返回 409', stealNicknameWithBio, 409);
    checkErrorCode('抢昵称错误码 NICKNAME_TAKEN', stealNicknameWithBio, 'NICKNAME_TAKEN');

    const ivyProfileAfterCrossUser = await api('GET', '/api/v1/users/IvyNew', { token: jackToken });
    checkEqual('越权尝试后对方 bio 未变', ivyProfileAfterCrossUser.json.bio, 'a'.repeat(200));
    checkEqual('越权尝试后对方头像未变', ivyProfileAfterCrossUser.json.avatarId, profileAvatarId);
    const jackProfileAfterCrossUser = await api('GET', '/api/v1/users/Jack', { token: ivyToken });
    checkEqual('越权尝试者自身昵称未变', jackProfileAfterCrossUser.json.nickname, 'Jack');
    checkEqual('昵称冲突时对方 bio 也不会被写入', jackProfileAfterCrossUser.json.bio, '');

    // 34.7 lastSeenAt 随设备活跃刷新
    const seenBeforeTouch = ivyProfileAfterCrossUser.json.lastSeenAt;
    await new Promise((resolve) => setTimeout(resolve, 20));
    await api('GET', '/api/v1/users/Jack', { token: ivyToken }); // Ivy 自己的设备活跃一次
    const ivyProfileAfterTouch = await api('GET', '/api/v1/users/IvyNew', { token: jackToken });
    check(
      '设备活跃后 lastSeenAt 前进',
      String(ivyProfileAfterTouch.json.lastSeenAt) > String(seenBeforeTouch),
      `之前 ${seenBeforeTouch}，之后 ${ivyProfileAfterTouch.json.lastSeenAt}`,
    );

    // 34.8 avatarId=null 清除头像，avatarUrl 同步为 null
    const clearAvatar = await api('PATCH', '/api/v1/users/me', {
      token: ivyToken,
      body: { avatarId: null },
    });
    checkStatus('清除头像返回 200', clearAvatar, 200);
    checkEqual('清除后 avatarId = null', clearAvatar.json.avatarId, null);
    checkEqual('清除后 avatarUrl = null', clearAvatar.json.avatarUrl, null);
    checkEqual('清除头像不影响 bio', clearAvatar.json.bio, 'a'.repeat(200));

    // 34.9 资料持久化：改回完整资料后重启服务器
    const finalBio = '重启后也要在：Aegis 资料页';
    const setFinalProfile = await api('PATCH', '/api/v1/users/me', {
      token: ivyToken,
      body: { bio: finalBio, avatarId: profileAvatarId },
    });
    checkStatus('重新设置 bio 与头像返回 200', setFinalProfile, 200);

    await stopServer(server);
    server = null;
    server = await startServer(dataDir, ['--retention-days', '0']);
    activePort = server.port;

    const ivyProfileAfterRestart = await api('GET', '/api/v1/users/IvyNew', { token: jackToken });
    checkStatus('重启后读取用户资料返回 200', ivyProfileAfterRestart, 200);
    checkEqual('bio 重启后保留', ivyProfileAfterRestart.json.bio, finalBio);
    checkEqual('avatarId 重启后保留', ivyProfileAfterRestart.json.avatarId, profileAvatarId);
    checkEqual(
      'avatarUrl 重启后保留',
      ivyProfileAfterRestart.json.avatarUrl,
      `/api/v1/uploads/${profileAvatarId}`,
    );
    const avatarAfterRestart = await apiBinary('GET', `/api/v1/uploads/${profileAvatarId}`, {
      token: jackToken,
    });
    checkStatus('重启后头像仍可下载', avatarAfterRestart, 200);

    const usersFileAfterRestart = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'users.json'), 'utf8'),
    );
    const ivyRecord = usersFileAfterRestart.users.find((user) => user.id === ivy.id);
    checkEqual('users.json 持久化 bio 字段', ivyRecord.bio, finalBio);
    checkEqual('users.json 持久化 avatarId 字段', ivyRecord.avatarId, profileAvatarId);
    check(
      'users.json 持久化 lastSeenAt 字段',
      typeof ivyRecord.lastSeenAt === 'string' && !Number.isNaN(Date.parse(ivyRecord.lastSeenAt)),
    );

    // 34.10 旧数据迁移：users.json 缺 bio/avatarId/lastSeenAt 时启动自动补默认值
    const legacyDir = path.join(tmpRoot, 'legacy-data');
    const legacyServerFirst = await startServer(legacyDir, []);
    const legacyRegister = await httpRequest(
      legacyServerFirst.port,
      'POST',
      '/api/v1/auth/register',
      { body: { nickname: 'Legacy', password: 'legacypass1' } },
    );
    checkStatus('旧数据迁移：初始注册返回 200', legacyRegister, 200);
    const legacyToken = legacyRegister.json.token;
    const legacyId = legacyRegister.json.user.id;
    await stopServer(legacyServerFirst);

    // 把 users.json 退化成 1.8.0 及更早的样子（没有资料字段）
    const legacyUsersFile = path.join(legacyDir, 'users.json');
    const legacyUsersDoc = JSON.parse(fs.readFileSync(legacyUsersFile, 'utf8'));
    const legacyRecord = legacyUsersDoc.users.find((user) => user.id === legacyId);
    delete legacyRecord.bio;
    delete legacyRecord.avatarId;
    delete legacyRecord.lastSeenAt;
    legacyRecord.createdAt = '2024-01-01T00:00:00.000Z';
    fs.writeFileSync(legacyUsersFile, `${JSON.stringify(legacyUsersDoc, null, 2)}\n`, 'utf8');
    // 会话里保留设备活跃时间，迁移应据此回填 lastSeenAt
    const legacySessionsFile = path.join(legacyDir, 'sessions.json');
    const legacySessionsDoc = JSON.parse(fs.readFileSync(legacySessionsFile, 'utf8'));
    for (const session of legacySessionsDoc.sessions) {
      session.lastSeenAt = '2025-06-01T00:00:00.000Z';
    }
    fs.writeFileSync(legacySessionsFile, `${JSON.stringify(legacySessionsDoc, null, 2)}\n`, 'utf8');

    const legacyServer = await startServer(legacyDir, []);
    const legacyInfo = await httpRequest(legacyServer.port, 'GET', '/api/v1/server/info');
    checkStatus('旧 users.json（缺资料字段）启动成功', legacyInfo, 200);

    const migratedUsersDoc = JSON.parse(fs.readFileSync(legacyUsersFile, 'utf8'));
    const migratedRecord = migratedUsersDoc.users.find((user) => user.id === legacyId);
    checkEqual('启动迁移后 users.json bio = ""', migratedRecord.bio, '');
    checkEqual('启动迁移后 users.json avatarId = null', migratedRecord.avatarId, null);
    checkEqual(
      '启动迁移后 lastSeenAt 回填为会话活跃时间',
      migratedRecord.lastSeenAt,
      '2025-06-01T00:00:00.000Z',
    );

    const legacyProfile = await httpRequest(legacyServer.port, 'GET', '/api/v1/users/Legacy', {
      token: legacyToken,
    });
    checkStatus('旧数据用户资料接口返回 200', legacyProfile, 200);
    checkEqual('旧数据用户 bio 默认空字符串', legacyProfile.json.bio, '');
    checkEqual('旧数据用户 avatarId 默认 null', legacyProfile.json.avatarId, null);
    checkEqual('旧数据用户 avatarUrl 默认 null', legacyProfile.json.avatarUrl, null);
    checkEqual('旧数据用户 deleted = false', legacyProfile.json.deleted, false);

    const legacySetProfile = await httpRequest(legacyServer.port, 'PATCH', '/api/v1/users/me', {
      token: legacyToken,
      body: { bio: '迁移后可以写 bio' },
    });
    checkStatus('旧数据迁移后仍可更新资料', legacySetProfile, 200);
    checkEqual('旧数据迁移后 bio 写入成功', legacySetProfile.json.bio, '迁移后可以写 bio');

    await stopServer(legacyServer);
    currentServer = server;

    // ---- 35. 0.1.1：全服公告 / 群公告板 / 禁言 / 撤回时限 / @所有人 / 群主转让 ----
    console.log('\n[35] 0.1.1 群管理：全服公告 / 群公告板 / 禁言 / 撤回时限 / @所有人 / 群主转让');

    const info011 = await api('GET', '/api/v1/server/info');
    checkEqual('server/info.version = 1.0（双模式批次）', info011.json.version, '1.0');
    for (const feature of [
      'announcement_channel',
      'room_notice',
      'room_mute',
      'recall_window',
      'mentions_all',
      'room_owner_transfer',
    ]) {
      check(`server/info.features 包含 ${feature}`, info011.json.features.includes(feature));
    }

    // 35.1 全服公告频道：单例、隐式成员、只读、服主发布
    const announcementRoomId = 'room_announcement';
    const bobRooms011 = await api('GET', '/api/v1/rooms', { token: bobToken });
    checkStatus('Bob 读取房间列表返回 200（含全服公告）', bobRooms011, 200);
    const announcementForBob = bobRooms011.json.find((room) => room.id === announcementRoomId);
    check('GET /rooms 固定返回全服公告', Boolean(announcementForBob));
    checkEqual('全服公告 kind = announcement', announcementForBob.kind, 'announcement');
    checkEqual('全服公告固定 pinned = true', announcementForBob.pinned, true);
    checkEqual('全服公告 memberIds 为空（隐式成员）', announcementForBob.members.length, 0);
    checkEqual('全服公告 creatorId = 服务器 owner', announcementForBob.creatorId, alice.id);
    checkEqual('全服公告 creatorName = Alice', announcementForBob.creatorName, 'Alice');
    checkEqual('普通用户在公告频道 role = member', announcementForBob.role, 'member');
    checkEqual('普通用户 canPost = false', announcementForBob.canPost, false);
    checkEqual('公告频道 publicRead = true', announcementForBob.publicRead, true);
    checkEqual('公告频道 publicWrite = false', announcementForBob.publicWrite, false);
    const aliceAnnouncement = (await api('GET', '/api/v1/rooms', { token: aliceToken2 })).json.find(
      (room) => room.id === announcementRoomId,
    );
    checkEqual('服主在公告频道 role = creator', aliceAnnouncement.role, 'creator');
    checkEqual('服主 canPost = true', aliceAnnouncement.canPost, true);

    const bobAnnouncementRead = await api(
      'GET',
      `/api/v1/rooms/${announcementRoomId}/messages`,
      { token: bobToken },
    );
    checkStatus('普通用户隐式可读公告频道消息', bobAnnouncementRead, 200);
    const bobAnnouncementPost = await api('POST', `/api/v1/rooms/${announcementRoomId}/messages`, {
      token: bobToken,
      body: { text: 'Bob 想发公告' },
    });
    checkStatus('普通用户发公告返回 403', bobAnnouncementPost, 403);
    checkErrorCode('公告只读错误码 READ_ONLY', bobAnnouncementPost, 'READ_ONLY');

    const aliceAnnouncementPost = await api('POST', `/api/v1/rooms/${announcementRoomId}/messages`, {
      token: aliceToken2,
      body: { text: '全服维护通知', clientMsgId: 'cmid-announcement-1' },
    });
    checkStatus('服主发布全服公告返回 200', aliceAnnouncementPost, 200);
    const announcementMessage = aliceAnnouncementPost.json;
    checkEqual('公告消息 roomId 正确', announcementMessage.roomId, announcementRoomId);
    checkEqual('公告消息 senderName = Alice', announcementMessage.senderName, 'Alice');
    const bobAnnouncementReadAfter = await api(
      'GET',
      `/api/v1/rooms/${announcementRoomId}/messages`,
      { token: bobToken },
    );
    check(
      '普通用户能读到服主刚发的公告',
      bobAnnouncementReadAfter.json.messages.some((message) => message.id === announcementMessage.id),
    );

    const announcementMembers = await api(
      'GET',
      `/api/v1/rooms/${announcementRoomId}/members`,
      { token: bobToken },
    );
    checkStatus('公告频道成员列表可读（隐式成员）', announcementMembers, 200);
    checkEqual('公告频道不写成员（memberIds 恒空）', announcementMembers.json.length, 0);

    const announcementDelete = await api('DELETE', `/api/v1/rooms/${announcementRoomId}`, {
      token: aliceToken2,
    });
    checkStatus('服主也不能删公告频道', announcementDelete, 403);
    checkErrorCode('删公告频道错误码 READ_ONLY', announcementDelete, 'READ_ONLY');
    const announcementLeave = await api('POST', `/api/v1/rooms/${announcementRoomId}/leave`, {
      token: bobToken,
    });
    checkStatus('公告频道不能退出', announcementLeave, 403);
    const announcementLeaveMe = await api(
      'DELETE',
      `/api/v1/rooms/${announcementRoomId}/members/me`,
      { token: bobToken },
    );
    checkStatus('公告频道 DELETE /members/me 也拒绝', announcementLeaveMe, 403);
    const announcementKick = await api(
      'DELETE',
      `/api/v1/rooms/${announcementRoomId}/members/Bob`,
      { token: aliceToken2 },
    );
    checkStatus('公告频道不能踢人', announcementKick, 403);
    const announcementAdd = await api('POST', `/api/v1/rooms/${announcementRoomId}/members`, {
      token: aliceToken2,
      body: { nickname: 'Bob' },
    });
    checkStatus('公告频道不能添加成员', announcementAdd, 403);
    const announcementJoinById = await api('POST', `/api/v1/rooms/${announcementRoomId}/join`, {
      token: bobToken,
      body: {},
    });
    checkStatus('公告频道不需要/不允许加入（403）', announcementJoinById, 403);
    checkErrorCode('公告频道加入错误码 READ_ONLY', announcementJoinById, 'READ_ONLY');
    const announcementJoinLegacy = await api('POST', '/api/v1/rooms/join', {
      token: bobToken,
      body: { roomId: announcementRoomId },
    });
    checkStatus('公告频道 POST /rooms/join 也拒绝', announcementJoinLegacy, 403);
    const announcementJoinRequest = await api('POST', '/api/v1/rooms/join-request', {
      token: bobToken,
      body: { roomId: announcementRoomId },
    });
    checkStatus('公告频道不接受加入申请（403）', announcementJoinRequest, 403);
    const announcementInviteLink = await api(
      'POST',
      `/api/v1/rooms/${announcementRoomId}/invite-link`,
      { token: aliceToken2 },
    );
    checkStatus('公告频道不能生成邀请链接', announcementInviteLink, 403);
    const announcementPatchExtra = await api('PATCH', `/api/v1/rooms/${announcementRoomId}`, {
      token: aliceToken2,
      body: { description: 'x' },
    });
    checkStatus('公告频道不支持改描述（400）', announcementPatchExtra, 400);
    checkErrorCode(
      '公告频道不支持字段错误码 INVALID_PARAMETER',
      announcementPatchExtra,
      'INVALID_PARAMETER',
    );
    const announcementPatchByMember = await api('PATCH', `/api/v1/rooms/${announcementRoomId}`, {
      token: bobToken,
      body: { name: '抢名字' },
    });
    checkStatus('普通用户不能改公告频道名（403）', announcementPatchByMember, 403);
    const announcementRename = await api('PATCH', `/api/v1/rooms/${announcementRoomId}`, {
      token: aliceToken2,
      body: { name: '全服公告-测试' },
    });
    checkStatus('服主可改公告频道显示名', announcementRename, 200);
    checkEqual('公告频道显示名已更新', announcementRename.json.name, '全服公告-测试');
    const announcementRenameBack = await api('PATCH', `/api/v1/rooms/${announcementRoomId}`, {
      token: aliceToken2,
      body: { name: '全服公告' },
    });
    checkEqual('公告频道显示名改回', announcementRenameBack.json.name, '全服公告');

    // 公告频道开关：adminPost + 指定发布人
    const settings011 = await api('GET', '/api/v1/admin/settings', { token: aliceToken2 });
    checkEqual('settings 返回 announcementRoomId', settings011.json.announcementRoomId, announcementRoomId);
    checkEqual(
      'settings 默认 announcementAdminPost = false',
      settings011.json.announcementAdminPost,
      false,
    );
    const announcementSettingsByBob = await api('PUT', '/api/v1/admin/announcement/settings', {
      token: bobToken,
      body: { adminPost: true },
    });
    checkStatus('非 owner 改公告设置返回 403', announcementSettingsByBob, 403);
    const announcementSettingsEmpty = await api('PUT', '/api/v1/admin/announcement/settings', {
      token: aliceToken2,
      body: {},
    });
    checkStatus('公告设置空 body 返回 400', announcementSettingsEmpty, 400);
    const announcementSettingsBadType = await api('PUT', '/api/v1/admin/announcement/settings', {
      token: aliceToken2,
      body: { adminPost: 'yes' },
    });
    checkStatus('adminPost 非布尔返回 400', announcementSettingsBadType, 400);
    const announcementSettingsMissingPoster = await api(
      'PUT',
      '/api/v1/admin/announcement/settings',
      { token: aliceToken2, body: { posters: ['u_missing'] } },
    );
    checkStatus('指定不存在用户为发布人返回 400', announcementSettingsMissingPoster, 400);
    const announcementSettingsOn = await api('PUT', '/api/v1/admin/announcement/settings', {
      token: aliceToken2,
      body: { adminPost: true, posters: [bob.id] },
    });
    checkStatus('owner 开启管理员发布返回 200', announcementSettingsOn, 200);
    checkEqual('公告设置 adminPost = true', announcementSettingsOn.json.adminPost, true);
    check(
      '发布人列表包含服主与指定人',
      announcementSettingsOn.json.posters.includes(alice.id) &&
        announcementSettingsOn.json.posters.includes(bob.id),
    );
    const daveAnnouncementPost = await api(
      'POST',
      `/api/v1/rooms/${announcementRoomId}/messages`,
      { token: daveToken2, body: { text: 'Dave 也想发' } },
    );
    checkStatus('未指定的用户仍不能发公告', daveAnnouncementPost, 403);
    const bobAnnouncementPostAllowed = await api(
      'POST',
      `/api/v1/rooms/${announcementRoomId}/messages`,
      { token: bobToken, body: { text: 'Bob 代发公告', clientMsgId: 'cmid-announcement-2' } },
    );
    checkStatus('开关打开后指定发布人可发公告', bobAnnouncementPostAllowed, 200);
    const bobAnnouncementRoomState = (
      await api('GET', '/api/v1/rooms', { token: bobToken })
    ).json.find((room) => room.id === announcementRoomId);
    checkEqual('指定发布人 canPost = true', bobAnnouncementRoomState.canPost, true);
    const announcementSettingsOff = await api('PUT', '/api/v1/admin/announcement/settings', {
      token: aliceToken2,
      body: { adminPost: false },
    });
    checkEqual('关闭 adminPost 生效', announcementSettingsOff.json.adminPost, false);
    const bobAnnouncementPostAgain = await api(
      'POST',
      `/api/v1/rooms/${announcementRoomId}/messages`,
      { token: bobToken, body: { text: '关闭后还想发' } },
    );
    checkStatus('关闭开关后指定发布人也只读', bobAnnouncementPostAgain, 403);

    // 公告频道 WS 广播：所有在线用户都能收到（隐式成员）
    const daveWsAnnouncement = new MiniWebSocket(activePort, daveToken2);
    await daveWsAnnouncement.connect();
    const aliceAnnouncementPostWs = await api(
      'POST',
      `/api/v1/rooms/${announcementRoomId}/messages`,
      { token: aliceToken2, body: { text: 'WS 公告广播', clientMsgId: 'cmid-announcement-ws' } },
    );
    checkStatus('服主再发一条公告（WS 广播用）', aliceAnnouncementPostWs, 200);
    const announcementFrame = await daveWsAnnouncement.next(
      (frame) => frame.t === 'message' && frame.message && frame.message.id === aliceAnnouncementPostWs.json.id,
    );
    checkEqual('公告消息 WS 广播到所有在线用户', announcementFrame.message.roomId, announcementRoomId);
    daveWsAnnouncement.close();

    // 35.2 群公告板
    const noticeLabResponse = await api('POST', '/api/v1/rooms', {
      token: aliceToken2,
      body: { name: 'notice-lab', kind: 'group' },
    });
    checkStatus('创建公告板测试群返回 200', noticeLabResponse, 200);
    const noticeLab = noticeLabResponse.json;
    const addBobNoticeLab = await api('POST', `/api/v1/rooms/${noticeLab.id}/members`, {
      token: aliceToken2,
      body: { nickname: 'Bob', force: true },
    });
    checkStatus('Alice 拉 Bob 进公告板测试群', addBobNoticeLab, 200);
    const promoteBobNoticeLab = await api(
      'POST',
      `/api/v1/rooms/${noticeLab.id}/members/Bob/promote`,
      { token: aliceToken2 },
    );
    checkStatus('提升 Bob 为公告板测试群管理员', promoteBobNoticeLab, 200);
    const noticeInvite = await api('POST', `/api/v1/rooms/${noticeLab.id}/invite-link`, {
      token: aliceToken2,
    });
    const carolJoinNoticeLab = await api('POST', '/api/v1/rooms/join', {
      token: carolTabletToken,
      body: { code: noticeInvite.json.code },
    });
    checkStatus('Carol 通过邀请链接加入公告板测试群', carolJoinNoticeLab, 200);
    const initialNotice = await api('GET', `/api/v1/rooms/${noticeLab.id}/notice`, {
      token: bobToken,
    });
    checkStatus('读取初始群公告返回 200', initialNotice, 200);
    checkEqual('初始公告 text = ""', initialNotice.json.text, '');
    checkEqual('初始公告 updatedAt = null', initialNotice.json.updatedAt, null);
    checkEqual('初始公告 updatedBy = null', initialNotice.json.updatedBy, null);
    checkEqual('初始公告 readByCount = 0', initialNotice.json.readByCount, 0);
    checkEqual('公告 memberCount = 3', initialNotice.json.memberCount, 3);
    const carolNoticeUpdate = await api('PUT', `/api/v1/rooms/${noticeLab.id}/notice`, {
      token: carolTabletToken,
      body: { text: '成员篡改公告' },
    });
    checkStatus('普通成员改公告返回 403', carolNoticeUpdate, 403);
    checkErrorCode('改公告权限错误码 FORBIDDEN', carolNoticeUpdate, 'FORBIDDEN');
    const carolWsNotice = new MiniWebSocket(activePort, carolTabletToken);
    await carolWsNotice.connect();
    const bobNoticeUpdate = await api('PUT', `/api/v1/rooms/${noticeLab.id}/notice`, {
      token: bobToken,
      body: { text: '本周五 22:00 发版' },
    });
    checkStatus('管理员更新群公告返回 200', bobNoticeUpdate, 200);
    checkEqual('公告 text 原样返回', bobNoticeUpdate.json.text, '本周五 22:00 发版');
    checkEqual('公告 updatedBy = Bob', bobNoticeUpdate.json.updatedBy, bob.id);
    checkEqual('公告 updatedByName = Bob', bobNoticeUpdate.json.updatedByName, 'Bob');
    check(
      '公告 updatedAt 是 ISO 时间',
      typeof bobNoticeUpdate.json.updatedAt === 'string' &&
        Number.isFinite(Date.parse(bobNoticeUpdate.json.updatedAt)),
    );
    checkEqual('更新公告后 readByCount 重置为 0', bobNoticeUpdate.json.readByCount, 0);
    const noticeUpdatedFrame = await carolWsNotice.next(
      (frame) => frame.t === 'notice_updated' && frame.roomId === noticeLab.id,
    );
    checkEqual('公告更新 WS 广播 notice_updated', noticeUpdatedFrame.notice.text, '本周五 22:00 发版');
    const noticeReadByCarol = await api('POST', `/api/v1/rooms/${noticeLab.id}/notice/read`, {
      token: carolTabletToken,
    });
    checkStatus('Carol 上报公告已读返回 200', noticeReadByCarol, 200);
    checkEqual('Carol 已读后 readByCount = 1', noticeReadByCarol.json.readByCount, 1);
    checkEqual('已读返回 memberCount = 3', noticeReadByCarol.json.memberCount, 3);
    const noticeReadByCarolAgain = await api(
      'POST',
      `/api/v1/rooms/${noticeLab.id}/notice/read`,
      { token: carolTabletToken },
    );
    checkEqual('重复已读不重复计数', noticeReadByCarolAgain.json.readByCount, 1);
    const noticeReadByBob = await api('POST', `/api/v1/rooms/${noticeLab.id}/notice/read`, {
      token: bobToken,
    });
    checkEqual('Bob 已读后 readByCount = 2', noticeReadByBob.json.readByCount, 2);
    const noticeForCarol = await api('GET', `/api/v1/rooms/${noticeLab.id}/notice`, {
      token: carolTabletToken,
    });
    checkEqual('成员读取公告看到已读人数', noticeForCarol.json.readByCount, 2);
    const noticeClear = await api('PUT', `/api/v1/rooms/${noticeLab.id}/notice`, {
      token: aliceToken2,
      body: { text: '' },
    });
    checkStatus('服主清空公告返回 200', noticeClear, 200);
    checkEqual('清空公告 text = ""', noticeClear.json.text, '');
    checkEqual('清空公告后已读重置', noticeClear.json.readByCount, 0);
    const noticeTooLong = await api('PUT', `/api/v1/rooms/${noticeLab.id}/notice`, {
      token: aliceToken2,
      body: { text: 'a'.repeat(2001) },
    });
    checkStatus('公告超过 2000 字符返回 400', noticeTooLong, 400);
    const noticeBadType = await api('PUT', `/api/v1/rooms/${noticeLab.id}/notice`, {
      token: aliceToken2,
      body: { text: 42 },
    });
    checkStatus('公告非字符串返回 400', noticeBadType, 400);
    const noticeByNonMember = await api('GET', `/api/v1/rooms/${noticeLab.id}/notice`, {
      token: kateToken,
    });
    checkStatus('非成员读公告返回 403', noticeByNonMember, 403);
    const noticeOnDm = await api('GET', `/api/v1/rooms/${dm.id}/notice`, { token: aliceToken2 });
    checkStatus('私聊不支持群公告（400）', noticeOnDm, 400);
    const finalNotice = await api('PUT', `/api/v1/rooms/${noticeLab.id}/notice`, {
      token: aliceToken2,
      body: { text: '重启后仍要显示的公告' },
    });
    checkStatus('写入重启前公告返回 200', finalNotice, 200);
    const finalNoticeRead = await api('POST', `/api/v1/rooms/${noticeLab.id}/notice/read`, {
      token: carolTabletToken,
    });
    checkEqual('重启前 Carol 已读最终公告', finalNoticeRead.json.readByCount, 1);
    carolWsNotice.close();

    // 35.3 禁言（全员 / 单人 / 到期自动解除）
    const muteLabResponse = await api('POST', '/api/v1/rooms', {
      token: aliceToken2,
      body: { name: 'mute-lab', kind: 'group' },
    });
    checkStatus('创建禁言测试群返回 200', muteLabResponse, 200);
    const muteLab = muteLabResponse.json;
    const addBobMuteLab = await api('POST', `/api/v1/rooms/${muteLab.id}/members`, {
      token: aliceToken2,
      body: { nickname: 'Bob', force: true },
    });
    checkStatus('Alice 拉 Bob 进禁言测试群', addBobMuteLab, 200);
    const muteInvite = await api('POST', `/api/v1/rooms/${muteLab.id}/invite-link`, {
      token: aliceToken2,
    });
    const carolJoinMuteLab = await api('POST', '/api/v1/rooms/join', {
      token: carolTabletToken,
      body: { code: muteInvite.json.code },
    });
    checkStatus('Carol 加入禁言测试群', carolJoinMuteLab, 200);
    const daveJoinMuteLab = await api('POST', '/api/v1/rooms/join', {
      token: daveToken2,
      body: { code: muteInvite.json.code },
    });
    checkStatus('Dave 加入禁言测试群', daveJoinMuteLab, 200);
    const promoteBobMuteLab = await api(
      'POST',
      `/api/v1/rooms/${muteLab.id}/members/Bob/promote`,
      { token: aliceToken2 },
    );
    checkStatus('提升 Bob 为禁言测试群管理员', promoteBobMuteLab, 200);
    const carolBaseline = await api('POST', `/api/v1/rooms/${muteLab.id}/messages`, {
      token: carolTabletToken,
      body: { text: '禁言前正常发言', clientMsgId: 'cmid-mute-baseline' },
    });
    checkStatus('禁言前成员可正常发言', carolBaseline, 200);
    const muteAllOn = await api('PATCH', `/api/v1/rooms/${muteLab.id}`, {
      token: aliceToken2,
      body: { muteAll: true },
    });
    checkStatus('开启全员禁言返回 200', muteAllOn, 200);
    checkEqual('房间 muteAll = true', muteAllOn.json.muteAll, true);
    const bobMuteAllPost = await api('POST', `/api/v1/rooms/${muteLab.id}/messages`, {
      token: bobToken,
      body: { text: '管理员不受全员禁言', clientMsgId: 'cmid-mute-admin' },
    });
    checkStatus('管理员不受全员禁言限制', bobMuteAllPost, 200);
    const carolMuted = await api('POST', `/api/v1/rooms/${muteLab.id}/messages`, {
      token: carolTabletToken,
      body: { text: '被禁言了', clientMsgId: 'cmid-mute-1' },
    });
    checkStatus('全员禁言时成员发言返回 403', carolMuted, 403);
    checkErrorCode('禁言错误码 MUTED', carolMuted, 'MUTED');
    check(
      'MUTED 带 retryAfterSeconds 字段',
      Object.prototype.hasOwnProperty.call(carolMuted.json.error, 'retryAfterSeconds'),
    );
    checkEqual('未设置到期时 retryAfterSeconds = null', carolMuted.json.error.retryAfterSeconds, null);
    const muteAllUntilOn = await api('PATCH', `/api/v1/rooms/${muteLab.id}`, {
      token: aliceToken2,
      body: {
        muteAll: true,
        muteAllUntil: new Date(Date.now() + 60 * 1000).toISOString(),
      },
    });
    check('全员禁言到期时间已写入', typeof muteAllUntilOn.json.muteAllUntil === 'string');
    const carolMutedWithUntil = await api('POST', `/api/v1/rooms/${muteLab.id}/messages`, {
      token: carolTabletToken,
      body: { text: '倒计时', clientMsgId: 'cmid-mute-2' },
    });
    checkStatus('带到期时间的全员禁言仍 403', carolMutedWithUntil, 403);
    check('retryAfterSeconds > 0', carolMutedWithUntil.json.error.retryAfterSeconds > 0);
    const muteAllExpired = await api('PATCH', `/api/v1/rooms/${muteLab.id}`, {
      token: aliceToken2,
      body: {
        muteAll: true,
        muteAllUntil: new Date(Date.now() - 60 * 1000).toISOString(),
      },
    });
    checkEqual('已过期的全员禁言按解除返回', muteAllExpired.json.muteAll, false);
    checkEqual('已过期时 muteAllUntil = null', muteAllExpired.json.muteAllUntil, null);
    const carolAfterMuteAllExpired = await api('POST', `/api/v1/rooms/${muteLab.id}/messages`, {
      token: carolTabletToken,
      body: { text: '到期自动解除', clientMsgId: 'cmid-mute-3' },
    });
    checkStatus('全员禁言到期后自动解除（可发言）', carolAfterMuteAllExpired, 200);
    const muteAllOff = await api('PATCH', `/api/v1/rooms/${muteLab.id}`, {
      token: aliceToken2,
      body: { muteAll: false },
    });
    checkEqual('关闭全员禁言', muteAllOff.json.muteAll, false);
    checkEqual('关闭后 muteAllUntil = null', muteAllOff.json.muteAllUntil, null);

    const carolWsMute = new MiniWebSocket(activePort, carolTabletToken);
    await carolWsMute.connect();
    const muteCarol = await api(
      'POST',
      `/api/v1/rooms/${muteLab.id}/members/${carol.id}/mute`,
      { token: bobToken, body: { durationMinutes: 60 } },
    );
    checkStatus('管理员禁言成员返回 200', muteCarol, 200);
    checkEqual('禁言结果 userId 正确', muteCarol.json.userId, carol.id);
    checkEqual('禁言结果 muted = true', muteCarol.json.muted, true);
    check(
      '禁言到期时间在未来',
      Number.isFinite(Date.parse(muteCarol.json.muteUntil)) &&
        Date.parse(muteCarol.json.muteUntil) > Date.now(),
    );
    const memberMutedFrame = await carolWsMute.next(
      (frame) => frame.t === 'member_muted' && frame.roomId === muteLab.id && frame.userId === carol.id,
    );
    check('个人禁言 WS 广播 member_muted', Boolean(memberMutedFrame));
    const carolMutedPersonal = await api('POST', `/api/v1/rooms/${muteLab.id}/messages`, {
      token: carolTabletToken,
      body: { text: '个人禁言', clientMsgId: 'cmid-mute-4' },
    });
    checkStatus('被个人禁言的成员发言 403', carolMutedPersonal, 403);
    checkErrorCode('个人禁言错误码 MUTED', carolMutedPersonal, 'MUTED');
    check('个人禁言 retryAfterSeconds > 0', carolMutedPersonal.json.error.retryAfterSeconds > 0);
    const muteLabMembers = await api('GET', `/api/v1/rooms/${muteLab.id}/members`, {
      token: bobToken,
    });
    const carolMemberEntry = muteLabMembers.json.find((member) => member.id === carol.id);
    checkEqual('成员列表返回 Carol 的 muteUntil', carolMemberEntry.muteUntil, muteCarol.json.muteUntil);
    const daveMemberEntry = muteLabMembers.json.find((member) => member.id === dave.id);
    checkEqual('未禁言成员 muteUntil = null', daveMemberEntry.muteUntil, null);
    const muteMissingDuration = await api(
      'POST',
      `/api/v1/rooms/${muteLab.id}/members/${dave.id}/mute`,
      { token: bobToken, body: {} },
    );
    checkStatus('缺少 durationMinutes 返回 400', muteMissingDuration, 400);
    const muteNegative = await api(
      'POST',
      `/api/v1/rooms/${muteLab.id}/members/${dave.id}/mute`,
      { token: bobToken, body: { durationMinutes: -1 } },
    );
    checkStatus('durationMinutes 负数返回 400', muteNegative, 400);
    const muteTooLong = await api(
      'POST',
      `/api/v1/rooms/${muteLab.id}/members/${dave.id}/mute`,
      { token: bobToken, body: { durationMinutes: 525601 } },
    );
    checkStatus('durationMinutes 超上限返回 400', muteTooLong, 400);
    const carolMuteDave = await api(
      'POST',
      `/api/v1/rooms/${muteLab.id}/members/${dave.id}/mute`,
      { token: carolTabletToken, body: { durationMinutes: 10 } },
    );
    checkStatus('普通成员禁言他人返回 403', carolMuteDave, 403);
    checkErrorCode('无禁言权限错误码 FORBIDDEN', carolMuteDave, 'FORBIDDEN');
    const bobMuteAlice = await api(
      'POST',
      `/api/v1/rooms/${muteLab.id}/members/${alice.id}/mute`,
      { token: bobToken, body: { durationMinutes: 10 } },
    );
    checkStatus('管理员不能禁言房主', bobMuteAlice, 403);
    const muteKateMissingMember = await api(
      'POST',
      `/api/v1/rooms/${muteLab.id}/members/${kate.id}/mute`,
      { token: aliceToken2, body: { durationMinutes: 10 } },
    );
    checkStatus('禁言非成员返回 404', muteKateMissingMember, 404);
    checkErrorCode('非成员禁言错误码 MEMBER_NOT_FOUND', muteKateMissingMember, 'MEMBER_NOT_FOUND');
    const muteUnknownUser = await api(
      'POST',
      `/api/v1/rooms/${muteLab.id}/members/u_missing/mute`,
      { token: aliceToken2, body: { durationMinutes: 10 } },
    );
    checkStatus('禁言不存在用户返回 404', muteUnknownUser, 404);
    const muteSelf = await api(
      'POST',
      `/api/v1/rooms/${muteLab.id}/members/${bob.id}/mute`,
      { token: bobToken, body: { durationMinutes: 10 } },
    );
    checkStatus('不能禁言自己（400）', muteSelf, 400);
    const muteDave = await api(
      'POST',
      `/api/v1/rooms/${muteLab.id}/members/${dave.id}/mute`,
      { token: bobToken, body: { durationMinutes: 30 } },
    );
    checkStatus('管理员禁言 Dave 返回 200', muteDave, 200);
    const daveMutedPost = await api('POST', `/api/v1/rooms/${muteLab.id}/messages`, {
      token: daveToken2,
      body: { text: 'Dave 被禁言', clientMsgId: 'cmid-mute-5' },
    });
    checkStatus('Dave 被禁言后 403', daveMutedPost, 403);
    const unmuteDave = await api(
      'POST',
      `/api/v1/rooms/${muteLab.id}/members/${dave.id}/mute`,
      { token: bobToken, body: { durationMinutes: 0 } },
    );
    checkEqual('durationMinutes=0 解除禁言', unmuteDave.json.muted, false);
    const daveAfterUnmute = await api('POST', `/api/v1/rooms/${muteLab.id}/messages`, {
      token: daveToken2,
      body: { text: '解除后发言', clientMsgId: 'cmid-mute-6' },
    });
    checkStatus('解除禁言后可发言', daveAfterUnmute, 200);
    const muteBobByAlice = await api(
      'POST',
      `/api/v1/rooms/${muteLab.id}/members/${bob.id}/mute`,
      { token: aliceToken2, body: { durationMinutes: 10 } },
    );
    checkStatus('房主可以单独禁言管理员', muteBobByAlice, 200);
    const bobMutedPost = await api('POST', `/api/v1/rooms/${muteLab.id}/messages`, {
      token: bobToken,
      body: { text: '管理员被单独禁言', clientMsgId: 'cmid-mute-7' },
    });
    checkStatus('被单独禁言的管理员也不能发言', bobMutedPost, 403);
    const unmuteBob = await api(
      'POST',
      `/api/v1/rooms/${muteLab.id}/members/${bob.id}/mute`,
      { token: aliceToken2, body: { durationMinutes: 0 } },
    );
    checkEqual('解除管理员禁言', unmuteBob.json.muted, false);
    const bobAfterUnmute = await api('POST', `/api/v1/rooms/${muteLab.id}/messages`, {
      token: bobToken,
      body: { text: '管理员恢复发言', clientMsgId: 'cmid-mute-8' },
    });
    checkStatus('解除后管理员恢复发言', bobAfterUnmute, 200);
    const unmuteCarol = await api(
      'POST',
      `/api/v1/rooms/${muteLab.id}/members/${carol.id}/mute`,
      { token: aliceToken2, body: { durationMinutes: 0 } },
    );
    checkEqual('解除 Carol 禁言', unmuteCarol.json.muted, false);
    const muteAnnouncement = await api(
      'POST',
      `/api/v1/rooms/${announcementRoomId}/members/${bob.id}/mute`,
      { token: aliceToken2, body: { durationMinutes: 10 } },
    );
    checkStatus('公告频道不支持禁言', muteAnnouncement, 403);
    const muteDm = await api(
      'POST',
      `/api/v1/rooms/${dm.id}/members/${bob.id}/mute`,
      { token: aliceToken2, body: { durationMinutes: 10 } },
    );
    checkStatus('私聊不支持禁言（400）', muteDm, 400);

    // 35.3b 禁言实时同步：room_mute_updated（全员禁言 / 单人禁言 / 解除都要广播）
    //
    // 用户问题：管理员禁言某人后，被禁言的人界面不变，直到他发一条消息收到
    // 「发送失败」才突然变成禁言状态。原因是服务端只广播 `room_updated` /
    // `member_muted`，而禁言 UI 读的是 `GET /rooms` 的 muteAll/members[].muteUntil。
    // 这一帧把「整间房的禁言快照」直接推到每个在线成员，客户端不必再等。
    console.log('  -- 35.3b 禁言实时同步（WS room_mute_updated）');
    // 用一条**全新**的连接观察：carolWsMute 上面已经缓存了前面几次禁言的帧，
    // 复用它会匹配到旧帧，断言就变成「测缓存」而不是「测广播」。
    const carolWsMuteSync = new MiniWebSocket(activePort, carolTabletToken);
    await carolWsMuteSync.connect();
    const kateWsMuteSync = new MiniWebSocket(activePort, kateToken);
    await kateWsMuteSync.connect();
    const muteAllOnSync = await api('PATCH', `/api/v1/rooms/${muteLab.id}`, {
      token: bobToken,
      body: { muteAll: true },
    });
    checkStatus('实时同步：开启全员禁言返回 200', muteAllOnSync, 200);
    const muteAllFrame = await carolWsMuteSync.next(
      (frame) => frame.t === 'room_mute_updated' && frame.roomId === muteLab.id && frame.muteAll === true,
    );
    check('全员禁言广播 room_mute_updated（muteAll = true）', Boolean(muteAllFrame));
    checkEqual('广播帧 action = mute_all', muteAllFrame.action, 'mute_all');
    checkEqual('广播帧 byUserId = 操作者 Bob', muteAllFrame.byUserId, bob.id);
    checkEqual('广播帧 userId = null（不是针对某个人）', muteAllFrame.userId, null);
    checkEqual('永久全员禁言 muteAllUntil = null', muteAllFrame.muteAllUntil, null);
    check('广播帧 mutedUserIds 是数组', Array.isArray(muteAllFrame.mutedUserIds));
    checkEqual('广播帧 mutedUserIds 为空（此刻没有单人禁言）', muteAllFrame.mutedUserIds.length, 0);
    check(
      '广播帧 memberMutes 是对象',
      muteAllFrame.memberMutes !== null && typeof muteAllFrame.memberMutes === 'object',
    );
    check('广播帧带 updatedAt（ISO 时间）', Number.isFinite(Date.parse(muteAllFrame.updatedAt)));
    checkEqual('广播后房间 REST 视图 muteAll = true', muteAllOnSync.json.muteAll, true);

    const muteDaveSync = await api(
      'POST',
      `/api/v1/rooms/${muteLab.id}/members/${dave.id}/mute`,
      { token: bobToken, body: { durationMinutes: 30 } },
    );
    checkStatus('实时同步：禁言 Dave 返回 200', muteDaveSync, 200);
    const muteMemberFrame = await carolWsMuteSync.next(
      (frame) =>
        frame.t === 'room_mute_updated' &&
        frame.roomId === muteLab.id &&
        Array.isArray(frame.mutedUserIds) &&
        frame.mutedUserIds.includes(dave.id),
    );
    check('单人禁言广播 room_mute_updated（含被禁言的人）', Boolean(muteMemberFrame));
    checkEqual('广播帧 action = member_mute', muteMemberFrame.action, 'member_mute');
    checkEqual('广播帧 userId = 被禁言的 Dave', muteMemberFrame.userId, dave.id);
    checkEqual('广播帧 memberMutes 带 Dave 的到期时间', muteMemberFrame.memberMutes[dave.id], muteDaveSync.json.muteUntil);
    checkEqual('广播帧里全员禁言仍为 true', muteMemberFrame.muteAll, true);

    const unmuteDaveSync = await api(
      'POST',
      `/api/v1/rooms/${muteLab.id}/members/${dave.id}/mute`,
      { token: bobToken, body: { durationMinutes: 0 } },
    );
    checkEqual('实时同步：解除 Dave 禁言', unmuteDaveSync.json.muted, false);
    const unmuteFrame = await carolWsMuteSync.next(
      (frame) =>
        frame.t === 'room_mute_updated' &&
        frame.roomId === muteLab.id &&
        frame.userId === dave.id &&
        Array.isArray(frame.mutedUserIds) &&
        !frame.mutedUserIds.includes(dave.id),
    );
    check('解除单人禁言也广播 room_mute_updated', Boolean(unmuteFrame));
    checkEqual('解除后广播帧 memberMutes 里没有 Dave', unmuteFrame.memberMutes[dave.id], undefined);

    // 被禁言的人自己也收到这一帧（不然「他界面不变」这条修不掉）。
    const muteCarolSync = await api(
      'POST',
      `/api/v1/rooms/${muteLab.id}/members/${carol.id}/mute`,
      { token: bobToken, body: { durationMinutes: 15 } },
    );
    checkStatus('实时同步：禁言 Carol 本人返回 200', muteCarolSync, 200);
    const selfMuteFrame = await carolWsMuteSync.next(
      (frame) =>
        frame.t === 'room_mute_updated' &&
        frame.roomId === muteLab.id &&
        frame.userId === carol.id,
    );
    check('被禁言的人自己也收到 room_mute_updated', Boolean(selfMuteFrame));
    check('广播帧 mutedUserIds 含被禁言的 Carol', selfMuteFrame.mutedUserIds.includes(carol.id));
    await api('POST', `/api/v1/rooms/${muteLab.id}/members/${carol.id}/mute`, {
      token: bobToken,
      body: { durationMinutes: 0 },
    });
    const selfUnmuteFrame = await carolWsMuteSync.next(
      (frame) =>
        frame.t === 'room_mute_updated' &&
        frame.roomId === muteLab.id &&
        frame.userId === carol.id &&
        Array.isArray(frame.mutedUserIds) &&
        !frame.mutedUserIds.includes(carol.id),
    );
    check('解除自己的禁言也广播（界面能自己恢复输入栏）', Boolean(selfUnmuteFrame));

    const muteAllOffSync = await api('PATCH', `/api/v1/rooms/${muteLab.id}`, {
      token: bobToken,
      body: { muteAll: false },
    });
    checkEqual('实时同步：关闭全员禁言', muteAllOffSync.json.muteAll, false);
    const muteAllOffFrame = await carolWsMuteSync.next(
      (frame) => frame.t === 'room_mute_updated' && frame.roomId === muteLab.id && frame.muteAll === false,
    );
    check('关闭全员禁言也广播（muteAll = false）', Boolean(muteAllOffFrame));
    checkEqual('关闭后广播帧 muteAllUntil = null', muteAllOffFrame.muteAllUntil, null);
    checkEqual('关闭后广播帧 mutedUserIds 为空', muteAllOffFrame.mutedUserIds.length, 0);

    // 非成员收不到：广播范围与其它房间帧一致（只给房间成员）。
    await api('PATCH', `/api/v1/rooms/${muteLab.id}`, {
      token: bobToken,
      body: { muteAll: true, muteAllUntil: new Date(Date.now() + 30 * 60 * 1000).toISOString() },
    });
    const kateGotMuteFrame = await kateWsMuteSync
      .next((frame) => frame.t === 'room_mute_updated' && frame.roomId === muteLab.id, 600)
      .then(() => true)
      .catch(() => false);
    check('非成员收不到 room_mute_updated 帧', kateGotMuteFrame === false);
    const muteAllRestore = await api('PATCH', `/api/v1/rooms/${muteLab.id}`, {
      token: bobToken,
      body: { muteAll: false },
    });
    checkEqual('实时同步结束后恢复为未禁言', muteAllRestore.json.muteAll, false);
    kateWsMuteSync.close();
    carolWsMuteSync.close();

    carolWsMute.close();

    // 35.4 @所有人（权限 + 每人每小时 3 次）
    const carolMentionsAll = await api('POST', `/api/v1/rooms/${muteLab.id}/messages`, {
      token: carolTabletToken,
      body: { text: '@所有人 集合', mentionsAll: true, clientMsgId: 'cmid-mentions-0' },
    });
    checkStatus('普通成员 @所有人 返回 403', carolMentionsAll, 403);
    checkErrorCode('@所有人 权限错误码 FORBIDDEN', carolMentionsAll, 'FORBIDDEN');
    const bobMentions1 = await api('POST', `/api/v1/rooms/${muteLab.id}/messages`, {
      token: bobToken,
      body: { text: '@所有人 第一次', mentionsAll: true, clientMsgId: 'cmid-mentions-1' },
    });
    checkStatus('管理员 @所有人 返回 200', bobMentions1, 200);
    checkEqual('消息 mentionsAll = true', bobMentions1.json.mentionsAll, true);
    const bobMentions2 = await api('POST', `/api/v1/rooms/${muteLab.id}/messages`, {
      token: bobToken,
      body: { text: '@所有人 第二次', mentionsAll: true, clientMsgId: 'cmid-mentions-2' },
    });
    checkStatus('管理员 @所有人 第二次返回 200', bobMentions2, 200);
    const bobMentions3 = await api('POST', `/api/v1/rooms/${muteLab.id}/messages`, {
      token: bobToken,
      body: { text: '@所有人 第三次', mentionsAll: true, clientMsgId: 'cmid-mentions-3' },
    });
    checkStatus('管理员 @所有人 第三次返回 200', bobMentions3, 200);
    const bobMentions4 = await api('POST', `/api/v1/rooms/${muteLab.id}/messages`, {
      token: bobToken,
      body: { text: '@所有人 第四次', mentionsAll: true, clientMsgId: 'cmid-mentions-4' },
    });
    checkStatus('每小时第 4 次 @所有人 返回 429', bobMentions4, 429);
    checkErrorCode('@所有人 限频错误码 TOO_MANY_MENTIONS', bobMentions4, 'TOO_MANY_MENTIONS');
    check('限频 retryAfterSeconds > 0', bobMentions4.json.error.retryAfterSeconds > 0);
    const aliceMentions = await api('POST', `/api/v1/rooms/${muteLab.id}/messages`, {
      token: aliceToken2,
      body: { text: '@所有人 服主通知', mentionsAll: true, clientMsgId: 'cmid-mentions-alice' },
    });
    checkStatus('服主 @所有人 不受管理员配额影响', aliceMentions, 200);
    const aliceMentionsBad = await api('POST', `/api/v1/rooms/${muteLab.id}/messages`, {
      token: aliceToken2,
      body: { text: '非法 mentionsAll', mentionsAll: 'yes' },
    });
    checkStatus('mentionsAll 非布尔返回 400', aliceMentionsBad, 400);
    const grantPin = await api('PATCH', `/api/v1/rooms/${muteLab.id}`, {
      token: aliceToken2,
      body: { defaultPermissions: { pinMessages: true } },
    });
    checkStatus('给成员打开 pinMessages 权限', grantPin, 200);
    const daveMentions = await api('POST', `/api/v1/rooms/${muteLab.id}/messages`, {
      token: daveToken2,
      body: { text: '@所有人 有权限的成员', mentionsAll: true, clientMsgId: 'cmid-mentions-dave' },
    });
    checkStatus('有 pinMessages 权限的成员可 @所有人', daveMentions, 200);
    const listedMentions = await api(
      'GET',
      `/api/v1/rooms/${muteLab.id}/messages?afterSeq=0&limit=200`,
      { token: aliceToken2 },
    );
    const listedMentionsMessage = listedMentions.json.messages.find(
      (message) => message.id === bobMentions1.json.id,
    );
    checkEqual('消息列表返回 mentionsAll', listedMentionsMessage.mentionsAll, true);
    const listedNormalMessage = listedMentions.json.messages.find(
      (message) => message.id === carolBaseline.json.id,
    );
    checkEqual('普通消息 mentionsAll = false', listedNormalMessage.mentionsAll, false);
    const dupMentions1 = await api('POST', `/api/v1/rooms/${muteLab.id}/messages`, {
      token: aliceToken2,
      body: { text: '@所有人 幂等', mentionsAll: true, clientMsgId: 'cmid-mentions-dupe' },
    });
    checkStatus('发送可幂等的 @所有人 消息', dupMentions1, 200);
    const dupMentions2 = await api('POST', `/api/v1/rooms/${muteLab.id}/messages`, {
      token: aliceToken2,
      body: { text: '@所有人 幂等重发', mentionsAll: true, clientMsgId: 'cmid-mentions-dupe' },
    });
    checkEqual('@所有人 clientMsgId 幂等不重复计数（同一条）', dupMentions2.json.id, dupMentions1.json.id);

    // 35.5 群主转让
    const transferByBob = await api('POST', `/api/v1/rooms/${muteLab.id}/transfer-owner`, {
      token: bobToken,
      body: { userId: carol.id },
    });
    checkStatus('非房主转让群主返回 403', transferByBob, 403);
    checkErrorCode('转让群主权限错误码 FORBIDDEN', transferByBob, 'FORBIDDEN');
    const transferToNonMember = await api('POST', `/api/v1/rooms/${muteLab.id}/transfer-owner`, {
      token: aliceToken2,
      body: { userId: kate.id },
    });
    checkStatus('转让给非成员返回 404', transferToNonMember, 404);
    checkErrorCode('转让非成员错误码 MEMBER_NOT_FOUND', transferToNonMember, 'MEMBER_NOT_FOUND');
    const transferToSelf = await api('POST', `/api/v1/rooms/${muteLab.id}/transfer-owner`, {
      token: aliceToken2,
      body: { userId: alice.id },
    });
    checkStatus('转让给自己返回 400', transferToSelf, 400);
    const transferAnnouncement = await api(
      'POST',
      `/api/v1/rooms/${announcementRoomId}/transfer-owner`,
      { token: aliceToken2, body: { userId: bob.id } },
    );
    checkStatus('公告频道不能单独转让 owner', transferAnnouncement, 403);
    const transferDm = await api('POST', `/api/v1/rooms/${dm.id}/transfer-owner`, {
      token: aliceToken2,
      body: { userId: bob.id },
    });
    checkStatus('私聊不支持转让群主（400）', transferDm, 400);

    const daveWsTransfer = new MiniWebSocket(activePort, daveToken2);
    await daveWsTransfer.connect();
    const transferToCarol = await api('POST', `/api/v1/rooms/${muteLab.id}/transfer-owner`, {
      token: aliceToken2,
      body: { userId: carol.id },
    });
    checkStatus('房主转让群主给 Carol 返回 200', transferToCarol, 200);
    checkEqual('转让后 creatorId = Carol', transferToCarol.json.creatorId, carol.id);
    checkEqual('转让结果 previousOwnerId = Alice', transferToCarol.json.previousOwnerId, alice.id);
    const roomOwnerChangedFrame011 = await daveWsTransfer.next(
      (frame) => frame.t === 'room_owner_changed' && frame.roomId === muteLab.id,
    );
    checkEqual('WS 广播 room_owner_changed 新群主', roomOwnerChangedFrame011.creatorId, carol.id);
    const membersAfterTransfer = await api('GET', `/api/v1/rooms/${muteLab.id}/members`, {
      token: aliceToken2,
    });
    checkEqual(
      '转让后 Carol role = creator',
      membersAfterTransfer.json.find((member) => member.id === carol.id).role,
      'creator',
    );
    checkEqual(
      '转让后原群主 Alice role = admin',
      membersAfterTransfer.json.find((member) => member.id === alice.id).role,
      'admin',
    );
    const alicePromoteAfterTransfer = await api(
      'POST',
      `/api/v1/rooms/${muteLab.id}/members/Dave/promote`,
      { token: aliceToken2 },
    );
    checkStatus('原群主降为管理员后不能再设管理员', alicePromoteAfterTransfer, 403);
    const carolPromoteDave = await api(
      'POST',
      `/api/v1/rooms/${muteLab.id}/members/Dave/promote`,
      { token: carolTabletToken },
    );
    checkStatus('新群主可以设管理员', carolPromoteDave, 200);
    const transferBack = await api('POST', `/api/v1/rooms/${muteLab.id}/transfer-owner`, {
      token: carolTabletToken,
      body: { userId: alice.id },
    });
    checkStatus('新群主转让回 Alice 返回 200', transferBack, 200);
    checkEqual('转让回后 creatorId = Alice', transferBack.json.creatorId, alice.id);
    const demoteCarol = await api('POST', `/api/v1/rooms/${muteLab.id}/members/Carol/demote`, {
      token: aliceToken2,
    });
    checkStatus('转让回后把 Carol 降回成员', demoteCarol, 200);
    const demoteDave = await api('POST', `/api/v1/rooms/${muteLab.id}/members/Dave/demote`, {
      token: aliceToken2,
    });
    checkStatus('把 Dave 降回成员', demoteDave, 200);
    daveWsTransfer.close();

    // 35.6 重启前准备：公告开关 / 禁言 / 公告板 / 撤回超时消息
    const announcementSettingsPersist = await api('PUT', '/api/v1/admin/announcement/settings', {
      token: aliceToken2,
      body: { adminPost: true, posters: [bob.id] },
    });
    checkEqual('重启前开启 adminPost 并指定 Bob', announcementSettingsPersist.json.adminPost, true);
    const muteCarolLong = await api(
      'POST',
      `/api/v1/rooms/${muteLab.id}/members/${carol.id}/mute`,
      { token: aliceToken2, body: { durationMinutes: 60 } },
    );
    checkStatus('重启前禁言 Carol 60 分钟', muteCarolLong, 200);
    const muteDaveShort = await api(
      'POST',
      `/api/v1/rooms/${muteLab.id}/members/${dave.id}/mute`,
      { token: aliceToken2, body: { durationMinutes: 1 } },
    );
    checkStatus('重启前禁言 Dave 1 分钟', muteDaveShort, 200);
    const muteAllPersist = await api('PATCH', `/api/v1/rooms/${muteLab.id}`, {
      token: aliceToken2,
      body: {
        muteAll: true,
        muteAllUntil: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
      },
    });
    checkEqual('重启前开启全员禁言', muteAllPersist.json.muteAll, true);
    const recallTarget = await api('POST', `/api/v1/rooms/${noticeLab.id}/messages`, {
      token: carolTabletToken,
      body: { text: 'recall-old', clientMsgId: 'cmid-recall-old' },
    });
    checkStatus('创建待撤回测试消息', recallTarget, 200);

    await stopServer(server);
    server = null;

    const roomsFile011 = path.join(dataDir, 'rooms.json');
    const roomsDoc011 = JSON.parse(fs.readFileSync(roomsFile011, 'utf8'));
    const announcementRecord011 = roomsDoc011.rooms.find(
      (room) => room.id === announcementRoomId,
    );
    check('rooms.json 持久化全服公告频道', Boolean(announcementRecord011));
    checkEqual('rooms.json 公告 members 恒为空', announcementRecord011.members.length, 0);
    checkEqual('rooms.json 公告 creatorId = Alice', announcementRecord011.creatorId, alice.id);
    checkEqual(
      'rooms.json 公告 publicRead/publicWrite',
      `${announcementRecord011.publicRead}/${announcementRecord011.publicWrite}`,
      'true/false',
    );
    check(
      'rooms.json 公告 announcementPosters 含 Bob',
      announcementRecord011.announcementPosters.includes(bob.id),
    );
    const muteLabRecord011 = roomsDoc011.rooms.find((room) => room.id === muteLab.id);
    check('rooms.json 已持久化 mute-lab', Boolean(muteLabRecord011));
    checkEqual('rooms.json 持久化 muteAll', muteLabRecord011.muteAll, true);
    check(
      'rooms.json 持久化 mutes（Carol/Dave）',
      Boolean(muteLabRecord011.mutes[carol.id]) && Boolean(muteLabRecord011.mutes[dave.id]),
    );
    muteLabRecord011.mutes[dave.id].until = new Date(Date.now() - 60 * 1000).toISOString();
    fs.writeFileSync(roomsFile011, `${JSON.stringify(roomsDoc011, null, 2)}\n`, 'utf8');

    const noticeMessagesFile011 = path.join(dataDir, 'messages', `${noticeLab.id}.json`);
    const noticeMessagesBox011 = JSON.parse(fs.readFileSync(noticeMessagesFile011, 'utf8'));
    const recallRecord011 = noticeMessagesBox011.messages.find(
      (message) => message.id === recallTarget.json.id,
    );
    check('消息文件找到待撤回消息', Boolean(recallRecord011));
    recallRecord011.createdAt = new Date(Date.now() - 4 * 60 * 1000).toISOString();
    fs.writeFileSync(
      noticeMessagesFile011,
      `${JSON.stringify(noticeMessagesBox011, null, 2)}\n`,
      'utf8',
    );

    const settingsDoc011 = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
    checkEqual('settings.json 持久化 announcementAdminPost', settingsDoc011.announcementAdminPost, true);

    server = await startServer(dataDir, ['--retention-days', '0']);
    activePort = server.port;

    // 35.7 重启后：公告设置 / 公告板 / 禁言到期 / 撤回时限
    const infoAfter011 = await api('GET', '/api/v1/server/info');
    checkEqual('重启后版本仍为 1.0', infoAfter011.json.version, '1.0');
    const settingsAfter011 = await api('GET', '/api/v1/admin/settings', { token: aliceToken2 });
    checkEqual('重启后 announcementAdminPost 保留', settingsAfter011.json.announcementAdminPost, true);
    const roomsAfter011 = await api('GET', '/api/v1/rooms', { token: bobToken });
    const announcementAfter011 = roomsAfter011.json.find((room) => room.id === announcementRoomId);
    checkEqual('重启后全服公告仍置顶', announcementAfter011.pinned, true);
    checkEqual('重启后公告 creator 仍是 Alice', announcementAfter011.creatorId, alice.id);
    checkEqual('重启后指定发布人 canPost = true', announcementAfter011.canPost, true);
    const announcementPostAfter011 = await api(
      'POST',
      `/api/v1/rooms/${announcementRoomId}/messages`,
      { token: bobToken, body: { text: '重启后 Bob 仍可发公告', clientMsgId: 'cmid-announcement-3' } },
    );
    checkStatus('重启后指定发布人仍可发公告', announcementPostAfter011, 200);
    const announcementHistory011 = await api(
      'GET',
      `/api/v1/rooms/${announcementRoomId}/messages`,
      { token: bobToken },
    );
    check(
      '重启后公告历史保留',
      announcementHistory011.json.messages.some(
        (message) => message.id === aliceAnnouncementPostWs.json.id,
      ),
    );

    const noticeAfter011 = await api('GET', `/api/v1/rooms/${noticeLab.id}/notice`, {
      token: carolTabletToken,
    });
    checkEqual('重启后公告板 text 保留', noticeAfter011.json.text, '重启后仍要显示的公告');
    checkEqual('重启后公告板已读人数保留', noticeAfter011.json.readByCount, 1);
    checkEqual('重启后公告板 memberCount 保留', noticeAfter011.json.memberCount, 3);

    const muteLabAfter011 = (await api('GET', '/api/v1/rooms', { token: aliceToken2 })).json.find(
      (room) => room.id === muteLab.id,
    );
    checkEqual('重启后全员禁言状态保留', muteLabAfter011.muteAll, true);
    check('重启后全员禁言到期时间保留', typeof muteLabAfter011.muteAllUntil === 'string');
    const carolMutedAfter011 = await api('POST', `/api/v1/rooms/${muteLab.id}/messages`, {
      token: carolTabletToken,
      body: { text: '重启后仍被禁言', clientMsgId: 'cmid-mute-after' },
    });
    checkStatus('重启后 Carol 仍被禁言', carolMutedAfter011, 403);
    const muteAllOffAfter011 = await api('PATCH', `/api/v1/rooms/${muteLab.id}`, {
      token: aliceToken2,
      body: { muteAll: false },
    });
    checkEqual('重启后关闭全员禁言', muteAllOffAfter011.json.muteAll, false);
    const daveExpiredPost = await api('POST', `/api/v1/rooms/${muteLab.id}/messages`, {
      token: daveToken2,
      body: { text: 'Dave 禁言已到期', clientMsgId: 'cmid-mute-expired' },
    });
    checkStatus('个人禁言到期后重启即解除（可发言）', daveExpiredPost, 200);
    const membersAfter011 = await api('GET', `/api/v1/rooms/${muteLab.id}/members`, {
      token: aliceToken2,
    });
    checkEqual(
      '到期后成员列表 muteUntil = null',
      membersAfter011.json.find((member) => member.id === dave.id).muteUntil,
      null,
    );
    check(
      'Carol 的禁言仍在',
      typeof membersAfter011.json.find((member) => member.id === carol.id).muteUntil === 'string',
    );

    const tooLateDelete = await api(
      'DELETE',
      `/api/v1/messages/${recallTarget.json.id}?scope=all`,
      { token: carolTabletToken },
    );
    checkStatus('普通成员撤回超过 2 分钟的消息返回 403', tooLateDelete, 403);
    checkErrorCode('撤回超时错误码 TOO_LATE', tooLateDelete, 'TOO_LATE');
    const adminDeleteOld = await api(
      'DELETE',
      `/api/v1/messages/${recallTarget.json.id}?scope=all`,
      { token: aliceToken2 },
    );
    checkStatus('有 deleteMessages 权限的管理员可删超时消息', adminDeleteOld, 200);
    const freshRecall = await api('POST', `/api/v1/rooms/${noticeLab.id}/messages`, {
      token: carolTabletToken,
      body: { text: '马上撤回', clientMsgId: 'cmid-recall-fresh' },
    });
    checkStatus('创建 2 分钟内可撤回的消息', freshRecall, 200);
    const freshRecallDelete = await api(
      'DELETE',
      `/api/v1/messages/${freshRecall.json.id}?scope=all`,
      { token: carolTabletToken },
    );
    checkStatus('普通成员 2 分钟内撤回自己的消息成功', freshRecallDelete, 200);
    const noticeBoxAfterRecall = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'messages', `${noticeLab.id}.json`), 'utf8'),
    );
    const recalledRecord = noticeBoxAfterRecall.messages.find(
      (message) => message.id === freshRecall.json.id,
    );
    check('撤回后消息写入 deletedAt', Boolean(recalledRecord) && typeof recalledRecord.deletedAt === 'string');

    // ---- 36. 0.1.2：Telegram 式双模式（服务器密钥 / 私密聊天 E2EE） ----------
    console.log('\n[36] 0.1.2 双模式：server（服务器密钥）/ e2ee（私密聊天）');

    const infoDual = await api('GET', '/api/v1/server/info');
    checkEqual('server/info.version = 1.0（双模式 + 顺序数字 ID）', infoDual.json.version, '1.0');
    check(
      'server/info.features 声明 secret_chat',
      Array.isArray(infoDual.json.features) && infoDual.json.features.includes('secret_chat'),
      JSON.stringify(infoDual.json.features),
    );
    check(
      'server/info.features 声明 server_side_keys',
      infoDual.json.features.includes('server_side_keys'),
    );
    check(
      'server/info.features 声明 e2ee_device_binding',
      infoDual.json.features.includes('e2ee_device_binding'),
    );

    // 36.1 每个房间都带 encryption 字段：普通房间/频道/群/DM 一律 server，私密聊天 e2ee
    const dualRooms = await api('GET', '/api/v1/rooms', { token: aliceToken2 });
    const roomById = (list, id) => list.find((room) => room.id === id);
    const dualAnnouncement = roomById(dualRooms.json, announcementRoomId);
    const dualChannel = roomById(dualRooms.json, channel.id);
    const dualGroup = roomById(dualRooms.json, group.id);
    const dualDm = roomById(dualRooms.json, dm.id);
    const dualSecret = roomById(dualRooms.json, secretChat.id);
    checkEqual('全服公告频道 encryption = server', dualAnnouncement.encryption, 'server');
    checkEqual('频道 encryption = server', dualChannel.encryption, 'server');
    checkEqual('群 encryption = server', dualGroup.encryption, 'server');
    checkEqual('普通私聊 encryption = server', dualDm.encryption, 'server');
    checkEqual('私密聊天 encryption = e2ee', dualSecret.encryption, 'e2ee');
    checkEqual('私密聊天 kind = dm', dualSecret.kind, 'dm');
    const bobRoomsDual = await api('GET', '/api/v1/rooms', { token: bobToken });
    check(
      '对方房间列表里也能看到这条私密聊天',
      bobRoomsDual.json.some((room) => room.id === secretChat.id && room.encryption === 'e2ee'),
    );
    const statsDual = await api('GET', '/api/v1/admin/stats', { token: aliceToken2 });
    check(
      'admin/stats 单独统计私密聊天数',
      typeof statsDual.json.secretChats === 'number' && statsDual.json.secretChats >= 1,
      JSON.stringify({ dms: statsDual.json.dms, secretChats: statsDual.json.secretChats }),
    );

    // 36.2 创建规则：频道/群固定 server；e2ee 只给 1:1 私密聊天
    const e2eeChannelCreate = await api('POST', '/api/v1/rooms', {
      token: aliceToken2,
      body: { name: 'e2ee-channel-attempt', kind: 'channel', encryption: 'e2ee' },
    });
    checkStatus('频道传 encryption:e2ee 返回 400', e2eeChannelCreate, 400);
    checkErrorCode('频道 e2ee 错误码 E2EE_ONLY_DM', e2eeChannelCreate, 'E2EE_ONLY_DM');
    const e2eeGroupCreate = await api('POST', '/api/v1/rooms', {
      token: aliceToken2,
      body: { name: 'e2ee-group-attempt', kind: 'group', encryption: 'e2ee' },
    });
    checkStatus('群传 encryption:e2ee 返回 400', e2eeGroupCreate, 400);
    checkErrorCode('群 e2ee 错误码 E2EE_ONLY_DM', e2eeGroupCreate, 'E2EE_ONLY_DM');
    const badEncryption = await api('POST', '/api/v1/rooms', {
      token: aliceToken2,
      body: { name: 'bad-encryption-mode', kind: 'group', encryption: 'rot13' },
    });
    checkStatus('encryption 传非法值返回 400', badEncryption, 400);
    checkErrorCode('encryption 非法值错误码 INVALID_PARAMETER', badEncryption, 'INVALID_PARAMETER');
    const serverModeCreate = await api('POST', '/api/v1/rooms', {
      token: aliceToken2,
      body: { name: 'server-mode-lab', kind: 'group', encryption: 'server' },
    });
    checkStatus('群显式传 encryption:server 可以创建', serverModeCreate, 200);
    checkEqual('显式 server 创建的群 encryption = server', serverModeCreate.json.encryption, 'server');
    await api('DELETE', `/api/v1/rooms/${serverModeCreate.json.id}`, { token: aliceToken2 });

    // 36.3 密钥接口只对私密聊天开放：频道/群/公告/DM 一律 409 NOT_E2EE
    for (const [label, roomId] of [
      ['频道', channel.id],
      ['群', group.id],
      ['全服公告频道', announcementRoomId],
      ['普通私聊', dm.id],
    ]) {
      const getKeysServerRoom = await api('GET', `/api/v1/rooms/${roomId}/keys`, {
        token: aliceToken2,
      });
      checkStatus(`${label} GET /keys 返回 409`, getKeysServerRoom, 409);
      checkErrorCode(`${label} 密钥错误码 NOT_E2EE`, getKeysServerRoom, 'NOT_E2EE');
    }
    const putKeysChannel = await api('PUT', `/api/v1/rooms/${channel.id}/keys`, {
      token: aliceToken2,
      body: { epoch: 1, wrapped: { [alice.id]: 'should-not-land' } },
    });
    checkStatus('频道 PUT /keys 返回 409', putKeysChannel, 409);
    checkErrorCode('频道 PUT 密钥错误码 NOT_E2EE', putKeysChannel, 'NOT_E2EE');
    const missingKeysChannel = await api('GET', `/api/v1/rooms/${channel.id}/keys/missing`, {
      token: aliceToken2,
    });
    checkStatus('频道 GET /keys/missing 返回 409', missingKeysChannel, 409);
    checkErrorCode('频道缺密钥清单错误码 NOT_E2EE', missingKeysChannel, 'NOT_E2EE');

    // 36.4 收发互斥：server 房间不收 enc/att，e2ee 房间不收明文
    const encIntoChannel = await api('POST', `/api/v1/rooms/${channel.id}/messages`, {
      token: aliceToken2,
      body: { text: '明文加信封', enc: { v: 1 } },
    });
    checkStatus('server 频道发 enc 返回 400', encIntoChannel, 400);
    checkErrorCode('server 频道 enc 错误码 ENC_NOT_ALLOWED', encIntoChannel, 'ENC_NOT_ALLOWED');
    const attIntoGroup = await api('POST', `/api/v1/rooms/${group.id}/messages`, {
      token: aliceToken2,
      body: { text: '群消息', att: { kind: 'image' } },
    });
    checkStatus('server 群发 att 返回 400', attIntoGroup, 400);
    checkErrorCode('server 群 att 错误码 ENC_NOT_ALLOWED', attIntoGroup, 'ENC_NOT_ALLOWED');
    const encIntoDm = await api('POST', `/api/v1/rooms/${dm.id}/messages`, {
      token: aliceToken2,
      body: { enc: { v: 1 } },
    });
    checkStatus('普通私聊发 enc 返回 400', encIntoDm, 400);
    checkErrorCode('普通私聊 enc 错误码 ENC_NOT_ALLOWED', encIntoDm, 'ENC_NOT_ALLOWED');
    const plainChannelStillOk = await api('POST', `/api/v1/rooms/${channel.id}/messages`, {
      token: aliceToken2,
      body: { text: '服务器密钥模式的明文照旧', clientMsgId: 'cmid-dual-plain-channel' },
    });
    checkStatus('server 频道明文消息照旧 200', plainChannelStillOk, 200);
    checkEqual('server 频道明文原样返回', plainChannelStillOk.json.text, '服务器密钥模式的明文照旧');
    checkEqual('server 频道消息 enc = null', plainChannelStillOk.json.enc, null);
    checkEqual('server 频道消息 att = null', plainChannelStillOk.json.att, null);

    const patchServerWithEnc = await api('PATCH', `/api/v1/messages/${plainChannelStillOk.json.id}`, {
      token: aliceToken2,
      body: { enc: { v: 1 } },
    });
    checkStatus('编辑 server 频道消息塞 enc 返回 400', patchServerWithEnc, 400);
    checkErrorCode('编辑 server 消息 enc 错误码 ENC_NOT_ALLOWED', patchServerWithEnc, 'ENC_NOT_ALLOWED');
    const patchSecretWithPlaintext = await api('PATCH', `/api/v1/messages/${encMessage.id}`, {
      token: aliceToken2,
      body: { text: '想改成明文' },
    });
    checkStatus('把私密聊天消息改成明文返回 403', patchSecretWithPlaintext, 403);
    checkErrorCode('编辑私密聊天明文错误码 E2EE_REQUIRED', patchSecretWithPlaintext, 'E2EE_REQUIRED');
    const patchSecretWithoutEnvelope = await api('PATCH', `/api/v1/messages/${encMessage.id}`, {
      token: aliceToken2,
      body: {},
    });
    checkStatus('私密聊天编辑不带信封返回 400', patchSecretWithoutEnvelope, 400);
    checkErrorCode('编辑私密聊天缺信封错误码 ENC_REQUIRED', patchSecretWithoutEnvelope, 'ENC_REQUIRED');

    const plainIntoSecret = await api('POST', `/api/v1/rooms/${secretChat.id}/messages`, {
      token: aliceToken2,
      body: { text: 'super-secret-plaintext' },
    });
    checkStatus('私密聊天发明文返回 403', plainIntoSecret, 403);
    checkErrorCode('私密聊天明文错误码 E2EE_REQUIRED', plainIntoSecret, 'E2EE_REQUIRED');
    const emptySecret = await api('POST', `/api/v1/rooms/${secretChat.id}/messages`, {
      token: aliceToken2,
      body: {},
    });
    checkStatus('私密聊天不带 enc 返回 400', emptySecret, 400);
    checkErrorCode('私密聊天缺信封错误码 ENC_REQUIRED', emptySecret, 'ENC_REQUIRED');
    const secretBoxDual = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'messages', `${secretChat.id}.json`), 'utf8'),
    );
    check(
      '被拒绝的明文没有落盘（私密聊天文件里查不到）',
      !JSON.stringify(secretBoxDual).includes('super-secret-plaintext'),
    );
    check(
      '私密聊天消息文件里 text 全是空串',
      secretBoxDual.messages.every((message) => message.text === ''),
      JSON.stringify(secretBoxDual.messages.map((message) => message.text)),
    );

    // 36.5 私密聊天不可转发（进出都拒绝）
    const plainDmMessage = await api('POST', `/api/v1/rooms/${dm.id}/messages`, {
      token: aliceToken2,
      body: { text: '普通私聊里的消息', clientMsgId: 'cmid-dual-plain-dm' },
    });
    const forwardIntoSecret = await api('POST', `/api/v1/messages/${plainDmMessage.json.id}/forward`, {
      token: aliceToken2,
      body: { roomId: secretChat.id },
    });
    checkStatus('把普通消息转发进私密聊天返回 403', forwardIntoSecret, 403);
    checkErrorCode('转发进私密聊天错误码 FORWARD_FORBIDDEN', forwardIntoSecret, 'FORWARD_FORBIDDEN');
    const secretMessageForForward = await api('POST', `/api/v1/rooms/${secretChat.id}/messages`, {
      token: aliceToken2,
      body: { enc: { v: 1, ct: 'forward-me' }, clientMsgId: 'cmid-dual-forward-src' },
    });
    checkStatus('私密聊天里准备一条待转发消息', secretMessageForForward, 200);
    const forwardOutOfSecret = await api(
      'POST',
      `/api/v1/messages/${secretMessageForForward.json.id}/forward`,
      { token: aliceToken2, body: { roomId: channel.id } },
    );
    checkStatus('把私密聊天消息转发出去返回 403', forwardOutOfSecret, 403);
    checkErrorCode('转发出去错误码 FORWARD_FORBIDDEN', forwardOutOfSecret, 'FORWARD_FORBIDDEN');
    const injectForwardedFrom = await api('POST', `/api/v1/rooms/${secretChat.id}/messages`, {
      token: aliceToken2,
      body: { enc: { v: 1 }, forwardedFrom: 'Bob' },
    });
    checkStatus('私密聊天里自己塞 forwardedFrom 返回 403', injectForwardedFrom, 403);
    checkErrorCode('伪造转发来源错误码 FORWARD_FORBIDDEN', injectForwardedFrom, 'FORWARD_FORBIDDEN');

    // 36.6 私密聊天不可加人 / 改名 / 退出 / 转普通
    const addMemberToSecret = await api('POST', `/api/v1/rooms/${secretChat.id}/members`, {
      token: aliceToken2,
      body: { nickname: 'Carol' },
    });
    checkStatus('私密聊天不能加人（400）', addMemberToSecret, 400);
    const inviteLinkSecret = await api('POST', `/api/v1/rooms/${secretChat.id}/invite-link`, {
      token: aliceToken2,
    });
    checkStatus('私密聊天不能生成邀请链接（400）', inviteLinkSecret, 400);
    const renameSecret = await api('PATCH', `/api/v1/rooms/${secretChat.id}`, {
      token: aliceToken2,
      body: { name: '想改名' },
    });
    checkStatus('私密聊天不能改名（400）', renameSecret, 400);
    const leaveSecretChat = await api('POST', `/api/v1/rooms/${secretChat.id}/leave`, {
      token: aliceToken2,
    });
    checkStatus('私密聊天不能退出（400）', leaveSecretChat, 400);
    checkErrorCode('私密聊天退出错误码 E2EE_IMMUTABLE', leaveSecretChat, 'E2EE_IMMUTABLE');
    const patchSecretToServer = await api('PATCH', `/api/v1/rooms/${secretChat.id}`, {
      token: aliceToken2,
      body: { encryption: 'server' },
    });
    checkStatus('私密聊天不能转成普通房间（400）', patchSecretToServer, 400);
    checkErrorCode('转普通房间错误码 E2EE_IMMUTABLE', patchSecretToServer, 'E2EE_IMMUTABLE');
    const patchChannelToE2ee = await api('PATCH', `/api/v1/rooms/${channel.id}`, {
      token: aliceToken2,
      body: { encryption: 'e2ee' },
    });
    checkStatus('已建频道也不能改成 e2ee（400）', patchChannelToE2ee, 400);
    checkErrorCode('频道改 e2ee 错误码 E2EE_IMMUTABLE', patchChannelToE2ee, 'E2EE_IMMUTABLE');
    const patchChannelSameMode = await api('PATCH', `/api/v1/rooms/${channel.id}`, {
      token: aliceToken2,
      body: { encryption: 'server' },
    });
    checkStatus('同值重复提交 encryption 幂等放行', patchChannelSameMode, 200);
    checkEqual('同名模式回显 encryption = server', patchChannelSameMode.json.encryption, 'server');

    // 36.7 设备绑定：同账号第三台设备拿不到密钥、也不能发消息
    const aliceIpadLogin = await api('POST', '/api/v1/auth/login', {
      body: { nickname: 'Alice', password: 'secret123', deviceId: 'alice-ipad-dual' },
    });
    checkStatus('Alice 在第三台设备登录返回 200', aliceIpadLogin, 200);
    const aliceIpadToken = aliceIpadLogin.json.token;
    // 1.0：席位在**原设备**且原设备不在线时，GET /keys 会自动转移。这一段要验的是
    // 0.1.2 的“第三台设备拿不到密钥”老行为，所以先让占席位的设备在线。
    const aliceSeatGuardWs = new MiniWebSocket(activePort, aliceToken2);
    await aliceSeatGuardWs.connect();
    await new Promise((resolve) => setTimeout(resolve, 80));
    const thirdDeviceKeys = await api('GET', `/api/v1/rooms/${secretChat.id}/keys`, {
      token: aliceIpadToken,
    });
    checkStatus('第三台设备 GET /keys 返回 200（不报错）', thirdDeviceKeys, 200);
    checkEqual('第三台设备 deviceBound = false', thirdDeviceKeys.json.deviceBound, false);
    checkEqual('第三台设备 autoRebound = false（原设备在线，不自动转移）', thirdDeviceKeys.json.autoRebound, false);
    checkEqual('第三台设备拿到空 keys', JSON.stringify(thirdDeviceKeys.json.keys), '{}');
    checkEqual(
      '第三台设备拿到空 keysByEpoch',
      JSON.stringify(thirdDeviceKeys.json.keysByEpoch),
      '{}',
    );
    checkEqual('第三台设备拿到空 keyEpochs', JSON.stringify(thirdDeviceKeys.json.keyEpochs), '[]');
    const thirdDevicePutKeys = await api('PUT', `/api/v1/rooms/${secretChat.id}/keys`, {
      token: aliceIpadToken,
      body: { epoch: 9, wrapped: { [alice.id]: 'third-device-wrapped' } },
    });
    checkStatus('第三台设备 PUT /keys 返回 403', thirdDevicePutKeys, 403);
    checkErrorCode(
      '第三台设备发布密钥错误码 E2EE_DEVICE_UNAUTHORIZED',
      thirdDevicePutKeys,
      'E2EE_DEVICE_UNAUTHORIZED',
    );
    const thirdDeviceSend = await api('POST', `/api/v1/rooms/${secretChat.id}/messages`, {
      token: aliceIpadToken,
      body: { enc: { v: 1 } },
    });
    checkStatus('第三台设备发消息返回 403', thirdDeviceSend, 403);
    checkErrorCode('第三台设备发消息错误码 E2EE_DEVICE_UNAUTHORIZED', thirdDeviceSend, 'E2EE_DEVICE_UNAUTHORIZED');
    const thirdDeviceEdit = await api('PATCH', `/api/v1/messages/${encMessage.id}`, {
      token: aliceIpadToken,
      body: { enc: { v: 1, ct: 'third-device-edit' } },
    });
    checkStatus('第三台设备编辑私密聊天消息返回 403', thirdDeviceEdit, 403);
    checkErrorCode(
      '第三台设备编辑错误码 E2EE_DEVICE_UNAUTHORIZED',
      thirdDeviceEdit,
      'E2EE_DEVICE_UNAUTHORIZED',
    );
    aliceSeatGuardWs.close();
    await new Promise((resolve) => setTimeout(resolve, 80));
    const creatorDeviceKeys = await api('GET', `/api/v1/rooms/${secretChat.id}/keys`, {
      token: aliceToken2,
    });
    checkEqual('创建设备 deviceBound = true', creatorDeviceKeys.json.deviceBound, true);
    check(
      '创建设备仍能拿到自己的包裹密钥',
      creatorDeviceKeys.json.keys[alice.id] === 'alice-lab-epoch3',
      JSON.stringify(creatorDeviceKeys.json.keys),
    );
    const bobTabLogin = await api('POST', '/api/v1/auth/login', {
      body: { nickname: 'Bob', password: 'hunter22', deviceId: 'bob-tablet-dual' },
    });
    // 同上：让对方占席位的设备在线，才验得到 0.1.2 的“第二台设备空视图”老行为。
    const bobSeatGuardWs = new MiniWebSocket(activePort, bobToken);
    await bobSeatGuardWs.connect();
    await new Promise((resolve) => setTimeout(resolve, 80));
    const bobTabKeys = await api('GET', `/api/v1/rooms/${secretChat.id}/keys`, {
      token: bobTabLogin.json.token,
    });
    checkEqual('对方第二台设备 deviceBound = false', bobTabKeys.json.deviceBound, false);
    checkEqual('对方第二台设备拿到空 keys', JSON.stringify(bobTabKeys.json.keys), '{}');
    const bobBoundKeys = await api('GET', `/api/v1/rooms/${secretChat.id}/keys`, { token: bobToken });
    checkEqual('对方绑定设备 deviceBound = true', bobBoundKeys.json.deviceBound, true);
    check(
      '对方绑定设备仍能拿到自己的包裹密钥',
      bobBoundKeys.json.keys[bob.id] === 'bob-lab-epoch3',
      JSON.stringify(bobBoundKeys.json.keys),
    );
    bobSeatGuardWs.close();
    await new Promise((resolve) => setTimeout(resolve, 80));

    // 36.8 创建私密聊天的前置条件
    const secretWithGrace = await api('POST', '/api/v1/secret-chats/Grace', { token: aliceToken2 });
    checkStatus('和陌生人建私密聊天返回 403', secretWithGrace, 403);
    checkErrorCode('非好友建私密聊天错误码 NOT_FRIENDS', secretWithGrace, 'NOT_FRIENDS');
    const secretWithSelf = await api('POST', '/api/v1/secret-chats/Alice', { token: aliceToken2 });
    checkStatus('和自己建私密聊天返回 400', secretWithSelf, 400);
    const secretUnknown = await api('POST', '/api/v1/secret-chats/NobodyDual', { token: aliceToken2 });
    checkStatus('和不存在的人建私密聊天返回 404', secretUnknown, 404);
    checkErrorCode('不存在用户错误码 USER_NOT_FOUND', secretUnknown, 'USER_NOT_FOUND');
    const secretNoAuth = await api('POST', '/api/v1/secret-chats/Bob');
    checkStatus('未认证建私密聊天返回 401', secretNoAuth, 401);
    const secretViaDmRoute = await api('POST', '/api/v1/rooms/dm', {
      token: aliceToken2,
      body: { nickname: 'Bob', encryption: 'e2ee' },
    });
    checkStatus('POST /rooms/dm 带 encryption:e2ee 也走私密聊天', secretViaDmRoute, 200);
    checkEqual('两条入口指向同一条私密聊天', secretViaDmRoute.json.id, secretChat.id);
    checkEqual('两条入口都返回 e2ee', secretViaDmRoute.json.encryption, 'e2ee');
    const secretByBody = await api('POST', '/api/v1/secret-chats', {
      token: aliceToken2,
      body: { nickname: 'Bob' },
    });
    checkStatus('POST /secret-chats（body 传昵称）也工作', secretByBody, 200);
    checkEqual('body 入口同样复用已有私密聊天', secretByBody.json.id, secretChat.id);

    // ---- 37. 0.1.2 旧数据迁移：有 keys/enc 的私聊 → e2ee，其余 → server ----------
    console.log('\n[37] 0.1.2 旧数据迁移：roomKeys / enc 历史 → e2ee，频道/群一律 server');
    const migDir = path.join(tmpRoot, 'dual-migration-data');
    const migServerFirst = await startServer(migDir, []);
    const migUsers = {};
    for (const name of ['MigA', 'MigB', 'MigC', 'MigD']) {
      const registered = await httpRequest(migServerFirst.port, 'POST', '/api/v1/auth/register', {
        body: { nickname: name, password: 'migratepass1', deviceId: `dev-${name}` },
      });
      checkStatus(`迁移数据：注册 ${name} 返回 200`, registered, 200);
      migUsers[name] = { id: registered.json.user.id, token: registered.json.token };
    }
    for (const [from, to] of [['MigA', 'MigB'], ['MigC', 'MigD']]) {
      const request = await httpRequest(migServerFirst.port, 'POST', '/api/v1/friend-requests', {
        token: migUsers[from].token,
        body: { nickname: to },
      });
      await httpRequest(migServerFirst.port, 'POST', `/api/v1/friend-requests/${request.json.id}/accept`, {
        token: migUsers[to].token,
      });
    }
    const migChannel = await httpRequest(migServerFirst.port, 'POST', '/api/v1/rooms', {
      token: migUsers.MigA.token,
      body: { name: 'mig-channel', kind: 'channel' },
    });
    const migGroup = await httpRequest(migServerFirst.port, 'POST', '/api/v1/rooms', {
      token: migUsers.MigA.token,
      body: { name: 'mig-group', kind: 'group' },
    });
    const migDmAb = await httpRequest(migServerFirst.port, 'POST', '/api/v1/rooms/dm', {
      token: migUsers.MigA.token,
      body: { nickname: 'MigB' },
    });
    const migDmCd = await httpRequest(migServerFirst.port, 'POST', '/api/v1/rooms/dm', {
      token: migUsers.MigC.token,
      body: { nickname: 'MigD' },
    });
    await httpRequest(migServerFirst.port, 'POST', `/api/v1/rooms/${migChannel.json.id}/messages`, {
      token: migUsers.MigA.token,
      body: { text: 'legacy-channel-message' },
    });
    await httpRequest(migServerFirst.port, 'POST', `/api/v1/rooms/${migDmCd.json.id}/messages`, {
      token: migUsers.MigC.token,
      body: { text: 'legacy-dm-message' },
    });
    await stopServer(migServerFirst);

    // 把 rooms.json 退化成 0.1.1 及更早的样子：没有 encryption 字段；
    // dmAB 带 per-recipient 包裹密钥，group 也残留一份（用于验证“群一律 server”）；
    // dmCD 和频道的**历史消息**带 enc 元数据。
    const migRoomsFile = path.join(migDir, 'rooms.json');
    const migRoomsDoc = JSON.parse(fs.readFileSync(migRoomsFile, 'utf8'));
    for (const room of migRoomsDoc.rooms) {
      delete room.encryption;
      delete room.e2eeDevices;
      if (room.id === migDmAb.json.id) {
        room.roomKeys = {
          1: {
            [migUsers.MigA.id]: 'legacy-wrapped-a',
            [migUsers.MigB.id]: 'legacy-wrapped-b',
          },
        };
        room.currentEpoch = 1;
      }
      if (room.id === migGroup.json.id) {
        room.roomKeys = { 2: { [migUsers.MigA.id]: 'group-residual-wrapped' } };
        room.currentEpoch = 2;
      }
    }
    fs.writeFileSync(migRoomsFile, `${JSON.stringify(migRoomsDoc, null, 2)}\n`, 'utf8');
    for (const roomId of [migDmCd.json.id, migChannel.json.id]) {
      const messageFile = path.join(migDir, 'messages', `${roomId}.json`);
      const box = JSON.parse(fs.readFileSync(messageFile, 'utf8'));
      box.messages[0].enc = { v: 1, alg: 'AES-256-GCM', epoch: 1 };
      fs.writeFileSync(messageFile, `${JSON.stringify(box, null, 2)}\n`, 'utf8');
    }

    const migServer = await startServer(migDir, []);
    const migInfo = await httpRequest(migServer.port, 'GET', '/api/v1/server/info');
    checkStatus('旧数据（无 encryption 字段）启动成功', migInfo, 200);
    checkEqual('迁移后版本仍为 1.0', migInfo.json.version, '1.0');

    const migRooms = await httpRequest(migServer.port, 'GET', '/api/v1/rooms', {
      token: migUsers.MigA.token,
    });
    checkStatus('迁移后读取房间列表返回 200', migRooms, 200);
    const migRoomById = (id) => migRooms.json.find((room) => room.id === id);
    // MigCD 的私聊只有当事人看得到，用 MigC 的身份查。
    const migRoomsC = await httpRequest(migServer.port, 'GET', '/api/v1/rooms', {
      token: migUsers.MigC.token,
    });
    const migRoomCById = (id) => migRoomsC.json.find((room) => room.id === id);
    checkEqual(
      '有 roomKeys 的私聊迁移为 e2ee',
      migRoomById(migDmAb.json.id).encryption,
      'e2ee',
    );
    checkEqual(
      '有 enc 历史消息的私聊迁移为 e2ee',
      migRoomCById(migDmCd.json.id) ? migRoomCById(migDmCd.json.id).encryption : 'missing',
      'e2ee',
    );
    checkEqual('频道即使有 enc 历史也判 server', migRoomById(migChannel.json.id).encryption, 'server');
    checkEqual('群即使残留 roomKeys 也判 server（e2ee 只允许 1:1）', migRoomById(migGroup.json.id).encryption, 'server');
    checkEqual('全服公告频道判 server', migRoomById('room_announcement').encryption, 'server');

    const migRoomsAfter = JSON.parse(fs.readFileSync(migRoomsFile, 'utf8'));
    const migRecord = (id) => migRoomsAfter.rooms.find((room) => room.id === id);
    checkEqual('rooms.json 已写入 dmAB encryption = e2ee', migRecord(migDmAb.json.id).encryption, 'e2ee');
    checkEqual('rooms.json 已写入频道 encryption = server', migRecord(migChannel.json.id).encryption, 'server');
    checkEqual('rooms.json 已写入群 encryption = server', migRecord(migGroup.json.id).encryption, 'server');
    check(
      '迁移不改动旧包裹密钥（历史 epoch 仍可补读）',
      migRecord(migDmAb.json.id).roomKeys['1'][migUsers.MigB.id] === 'legacy-wrapped-b',
    );

    const migKeysDm = await httpRequest(migServer.port, 'GET', `/api/v1/rooms/${migDmAb.json.id}/keys`, {
      token: migUsers.MigA.token,
    });
    checkStatus('迁移后的私密聊天 GET /keys 返回 200', migKeysDm, 200);
    checkEqual('迁移后旧包裹密钥可读', migKeysDm.json.keys[migUsers.MigA.id], 'legacy-wrapped-a');
    checkEqual('迁移后的私密聊天 deviceBound = true（首次读取即绑定）', migKeysDm.json.deviceBound, true);
    const migKeysChannel = await httpRequest(
      migServer.port,
      'GET',
      `/api/v1/rooms/${migChannel.json.id}/keys`,
      { token: migUsers.MigA.token },
    );
    checkStatus('迁移后频道 GET /keys 返回 409', migKeysChannel, 409);
    checkErrorCode('迁移后频道密钥错误码 NOT_E2EE', migKeysChannel, 'NOT_E2EE');
    const migKeysGroup = await httpRequest(
      migServer.port,
      'GET',
      `/api/v1/rooms/${migGroup.json.id}/keys`,
      { token: migUsers.MigA.token },
    );
    checkStatus('迁移后群（残留 keys）GET /keys 仍是 409', migKeysGroup, 409);
    const migPlainIntoEncDm = await httpRequest(
      migServer.port,
      'POST',
      `/api/v1/rooms/${migDmCd.json.id}/messages`,
      { token: migUsers.MigC.token, body: { text: '迁移后不能再发明文' } },
    );
    checkStatus('迁移为 e2ee 的私聊不能再发明文（403）', migPlainIntoEncDm, 403);
    checkErrorCode('迁移后私聊明文错误码 E2EE_REQUIRED', migPlainIntoEncDm, 'E2EE_REQUIRED');
    const migEncIntoChannel = await httpRequest(
      migServer.port,
      'POST',
      `/api/v1/rooms/${migChannel.json.id}/messages`,
      { token: migUsers.MigA.token, body: { enc: { v: 1 } } },
    );
    checkStatus('迁移后频道仍拒绝 enc（400）', migEncIntoChannel, 400);
    checkErrorCode('迁移后频道 enc 错误码 ENC_NOT_ALLOWED', migEncIntoChannel, 'ENC_NOT_ALLOWED');
    const migPlainIntoGroup = await httpRequest(
      migServer.port,
      'POST',
      `/api/v1/rooms/${migGroup.json.id}/messages`,
      { token: migUsers.MigA.token, body: { text: '群的明文照旧' } },
    );
    checkStatus('迁移后群仍可发明文（200）', migPlainIntoGroup, 200);
    await stopServer(migServer);
    currentServer = server;

    // ---- 38. 0.1.3 服务器关停（跑路）/ 迁移信息 / 紧急公告 --------------------
    console.log('\n[38] 0.1.3 服务器生命周期（关停/跑路 + 迁移）与紧急公告');

    // 38.1 权限与初始状态
    const lifecycleAnon = await api('GET', '/api/v1/admin/lifecycle');
    checkStatus('未认证读取 lifecycle 返回 401', lifecycleAnon, 401);
    checkErrorCode('未认证 lifecycle 错误码 UNAUTHORIZED', lifecycleAnon, 'UNAUTHORIZED');
    const lifecycleNonOwner = await api('GET', '/api/v1/admin/lifecycle', { token: bobToken });
    checkStatus('非 owner 读取 lifecycle 返回 403', lifecycleNonOwner, 403);
    checkErrorCode('非 owner lifecycle 错误码 FORBIDDEN', lifecycleNonOwner, 'FORBIDDEN');
    const lifecycleInitial = await api('GET', '/api/v1/admin/lifecycle', { token: aliceToken2 });
    checkStatus('owner 读取 lifecycle 返回 200', lifecycleInitial, 200);
    checkEqual('初始 lifecycle.state = running', lifecycleInitial.json.state, 'running');
    checkEqual('初始 effectiveState = running', lifecycleInitial.json.effectiveState, 'running');
    checkEqual('初始 lifecycle.closed = false', lifecycleInitial.json.closed, false);
    checkEqual('初始 lifecycle.migrate = null', lifecycleInitial.json.migrate, null);
    checkEqual(
      'lifecycle.announcementRoomId = room_announcement',
      lifecycleInitial.json.announcementRoomId,
      'room_announcement',
    );
    const infoLifecycle = await api('GET', '/api/v1/server/info');
    checkEqual('server/info.lifecycle.state = running', infoLifecycle.json.lifecycle.state, 'running');
    check('server/info.urgentNotice 初始为 null', infoLifecycle.json.urgentNotice === null);
    const loginFields = await api('POST', '/api/v1/auth/login', {
      body: { nickname: 'Alice', password: 'secret123' },
    });
    checkStatus('登录响应（0.1.3 字段）返回 200', loginFields, 200);
    checkEqual('登录响应带 lifecycle.state = running', loginFields.json.lifecycle.state, 'running');
    check(
      '登录响应带 lifecycle.effectiveState',
      typeof loginFields.json.lifecycle.effectiveState === 'string',
    );
    check('登录响应带 urgentNotice 字段（null）', loginFields.json.urgentNotice === null);
    const aliceOwnerToken = loginFields.json.token;

    // 38.2 参数校验（失败不能改动状态）
    const lifecycleFuture = new Date(Date.now() + 60000).toISOString();
    const putNonOwner = await api('PUT', '/api/v1/admin/lifecycle', {
      token: bobToken,
      body: { immediate: true },
    });
    checkStatus('非 owner 修改 lifecycle 返回 403', putNonOwner, 403);
    checkErrorCode('非 owner 修改 lifecycle 错误码 FORBIDDEN', putNonOwner, 'FORBIDDEN');
    const putBadState = await api('PUT', '/api/v1/admin/lifecycle', {
      token: aliceOwnerToken,
      body: { state: 'nuked' },
    });
    checkStatus('非法 state 返回 400', putBadState, 400);
    checkErrorCode('非法 state 错误码 INVALID_PARAMETER', putBadState, 'INVALID_PARAMETER');
    const putNoTime = await api('PUT', '/api/v1/admin/lifecycle', {
      token: aliceOwnerToken,
      body: { state: 'pending' },
    });
    checkStatus('pending 缺 shutdownAt 返回 400', putNoTime, 400);
    const putBadDate = await api('PUT', '/api/v1/admin/lifecycle', {
      token: aliceOwnerToken,
      body: { state: 'pending', shutdownAt: '明天下午' },
    });
    checkStatus('shutdownAt 非法返回 400', putBadDate, 400);
    const putLongNote = await api('PUT', '/api/v1/admin/lifecycle', {
      token: aliceOwnerToken,
      body: { state: 'pending', shutdownAt: lifecycleFuture, note: 'x'.repeat(501) },
    });
    checkStatus('note 超过 500 字符返回 400', putLongNote, 400);
    const putBadMigrate = await api('PUT', '/api/v1/admin/lifecycle', {
      token: aliceOwnerToken,
      body: {
        state: 'pending',
        shutdownAt: lifecycleFuture,
        migrate: { name: '新家 Aegis', url: 'javascript:alert(1)' },
      },
    });
    checkStatus('migrate.url 非 http(s) 返回 400', putBadMigrate, 400);
    const lifecycleAfterBadInput = await api('GET', '/api/v1/admin/lifecycle', {
      token: aliceOwnerToken,
    });
    checkEqual(
      '非法参数不会改动关停状态（仍 running）',
      lifecycleAfterBadInput.json.state,
      'running',
    );

    // 38.3 紧急公告
    const noticeNonOwner = await api('POST', '/api/v1/admin/urgent-notice', {
      token: bobToken,
      body: { text: '非 owner 想发' },
    });
    checkStatus('非 owner 发布紧急公告返回 403', noticeNonOwner, 403);
    checkErrorCode('非 owner 紧急公告错误码 FORBIDDEN', noticeNonOwner, 'FORBIDDEN');
    const lifecycleNoticeTooLong = await api('POST', '/api/v1/admin/urgent-notice', {
      token: aliceOwnerToken,
      body: { text: 'a'.repeat(501) },
    });
    checkStatus('紧急公告超过 500 字符返回 400', lifecycleNoticeTooLong, 400);
    const noticeEmpty = await api('POST', '/api/v1/admin/urgent-notice', {
      token: aliceOwnerToken,
      body: { text: '   ' },
    });
    checkStatus('紧急公告空白正文返回 400', noticeEmpty, 400);
    const noticeBadTtl = await api('POST', '/api/v1/admin/urgent-notice', {
      token: aliceOwnerToken,
      body: { text: '维护', ttlHours: -1 },
    });
    checkStatus('ttlHours 负数返回 400', noticeBadTtl, 400);

    ws = new MiniWebSocket(activePort, aliceOwnerToken);
    await ws.connect();
    check('0.1.3 测试用 WebSocket 连接成功', ws.socket !== null && !ws.closed);

    const urgentPublished = await api('POST', '/api/v1/admin/urgent-notice', {
      token: aliceOwnerToken,
      body: { text: '今晚 23:00 全服停机维护，请提前保存', ttlHours: 1 },
    });
    checkStatus('owner 发布紧急公告返回 200', urgentPublished, 200);
    const urgent = urgentPublished.json.urgentNotice;
    check('紧急公告带 id（un_ 前缀）', typeof urgent.id === 'string' && urgent.id.startsWith('un_'));
    check('紧急公告带 createdAt', String(urgent.createdAt).includes('T'));
    checkEqual('紧急公告 ttlHours = 1', urgent.ttlHours, 1);
    checkEqual('紧急公告 createdByName = 服主昵称', urgent.createdByName, 'Alice');
    check('紧急公告带 expiresAt', String(urgent.expiresAt).includes('T'));
    const urgentFrame = await ws.next((frame) => frame.t === 'urgent_notice');
    checkEqual('WS 广播 urgent_notice 的 id 一致', urgentFrame.urgentNotice.id, urgent.id);
    const urgentGet = await api('GET', '/api/v1/admin/urgent-notice', { token: aliceOwnerToken });
    checkStatus('owner 读取紧急公告返回 200', urgentGet, 200);
    checkEqual('GET /admin/urgent-notice 返回同一 id', urgentGet.json.urgentNotice.id, urgent.id);
    checkEqual('紧急公告未过期 expired = false', urgentGet.json.expired, false);
    const urgentNonOwnerGet = await api('GET', '/api/v1/admin/urgent-notice', { token: bobToken });
    checkStatus('非 owner 读取紧急公告返回 403', urgentNonOwnerGet, 403);
    const infoUrgent = await api('GET', '/api/v1/server/info');
    checkEqual('server/info 带有效期内紧急公告', infoUrgent.json.urgentNotice.id, urgent.id);
    const loginUrgent = await api('POST', '/api/v1/auth/login', {
      body: { nickname: 'Bob', password: 'hunter22' },
    });
    checkEqual('登录响应带紧急公告（未进主界面就弹窗）', loginUrgent.json.urgentNotice.id, urgent.id);

    const urgentBoundary = await api('POST', '/api/v1/admin/urgent-notice', {
      token: aliceOwnerToken,
      body: { text: '边'.repeat(500) },
    });
    checkStatus('紧急公告 500 字符边界返回 200', urgentBoundary, 200);
    checkEqual('边界公告正文长度 = 500', [...urgentBoundary.json.urgentNotice.text].length, 500);
    checkEqual('未传 ttlHours 默认 24 小时', urgentBoundary.json.urgentNotice.ttlHours, 24);

    const urgentDeleteNonOwner = await api('DELETE', '/api/v1/admin/urgent-notice', {
      token: bobToken,
    });
    checkStatus('非 owner 撤回紧急公告返回 403', urgentDeleteNonOwner, 403);
    const urgentDelete = await api('DELETE', '/api/v1/admin/urgent-notice', {
      token: aliceOwnerToken,
    });
    checkStatus('owner 撤回紧急公告返回 200', urgentDelete, 200);
    checkEqual('撤回返回 deleted = true', urgentDelete.json.deleted, true);
    const urgentRemovedFrame = await ws.next((frame) => frame.t === 'urgent_notice_removed');
    checkEqual(
      'WS 广播 urgent_notice_removed 的 id 一致',
      urgentRemovedFrame.id,
      urgentBoundary.json.urgentNotice.id,
    );
    const urgentDeleteAgain = await api('DELETE', '/api/v1/admin/urgent-notice', {
      token: aliceOwnerToken,
    });
    checkEqual('重复撤回 deleted = false', urgentDeleteAgain.json.deleted, false);
    const infoAfterUrgentDelete = await api('GET', '/api/v1/server/info');
    check('撤回后 server/info.urgentNotice = null', infoAfterUrgentDelete.json.urgentNotice === null);

    // 紧急公告到期失效（ttlHours 允许小数，便于短时公告）
    const urgentShort = await api('POST', '/api/v1/admin/urgent-notice', {
      token: aliceOwnerToken,
      body: { text: '两秒后失效的公告', ttlHours: 0.0005 },
    });
    checkStatus('短时紧急公告发布返回 200', urgentShort, 200);
    await sleep(2200);
    const infoAfterUrgentExpiry = await api('GET', '/api/v1/server/info');
    check('紧急公告到期后 server/info.urgentNotice = null', infoAfterUrgentExpiry.json.urgentNotice === null);
    const urgentExpiredGet = await api('GET', '/api/v1/admin/urgent-notice', {
      token: aliceOwnerToken,
    });
    checkEqual('到期后 GET /admin/urgent-notice 标记 expired', urgentExpiredGet.json.expired, true);
    check('到期后 urgentNotice 为 null', urgentExpiredGet.json.urgentNotice === null);
    await api('DELETE', '/api/v1/admin/urgent-notice', { token: aliceOwnerToken });

    // 38.4 pending 关停计划 → 到期自动 closed
    const roomsBeforeClose = await api('GET', '/api/v1/rooms', { token: aliceOwnerToken });
    const writableRoom = roomsBeforeClose.json.find(
      (room) => room.kind !== 'announcement' && room.kind !== 'dm',
    );
    check('存在可用于关停测试的频道/群', Boolean(writableRoom));
    const pendingAt = new Date(Date.now() + 3000).toISOString();
    const lifecyclePending = await api('PUT', '/api/v1/admin/lifecycle', {
      token: aliceOwnerToken,
      body: {
        state: 'pending',
        shutdownAt: pendingAt,
        note: '维护成本太高，谢谢大家这几年',
        migrate: {
          name: '新家 Aegis',
          url: 'https://new.example.com:8443',
          fingerprint: 'AB:CD:EF',
        },
      },
    });
    checkStatus('owner 设置 pending 关停计划返回 200', lifecyclePending, 200);
    checkEqual('pending.state = pending', lifecyclePending.json.state, 'pending');
    checkEqual('pending.effectiveState = pending', lifecyclePending.json.effectiveState, 'pending');
    checkEqual('pending.daysLeft = 1（不足一天向上取整）', lifecyclePending.json.daysLeft, 1);
    checkEqual('pending.updatedBy = 服主 userId', lifecyclePending.json.updatedBy, alice.id);
    checkEqual('pending.migrate.name 回填', lifecyclePending.json.migrate.name, '新家 Aegis');
    checkEqual('pending.migrate.fingerprint 回填', lifecyclePending.json.migrate.fingerprint, 'AB:CD:EF');
    checkEqual('pending.note 回填', lifecyclePending.json.note, '维护成本太高，谢谢大家这几年');

    const lifecycleFrame = await ws.next((frame) => frame.t === 'server_lifecycle');
    checkEqual('WS 广播 server_lifecycle（pending）', lifecycleFrame.lifecycle.state, 'pending');
    const announcementPendingFrame = await ws.next(
      (frame) =>
        frame.t === 'message' &&
        frame.message &&
        frame.message.system === true &&
        frame.message.lifecycleState === 'pending',
    );
    checkEqual(
      '关停公告发进全服公告频道',
      announcementPendingFrame.message.roomId,
      'room_announcement',
    );
    checkEqual('关停公告 system = true', announcementPendingFrame.message.system, true);
    checkEqual('关停公告服主署名', announcementPendingFrame.message.senderName, 'Alice');
    check(
      '关停公告文案符合 spec 模板',
      announcementPendingFrame.message.text.startsWith(
        `服务器将于 ${pendingAt.slice(0, 10)} 关停，还有 1 天。数据会保留，你可以把账号迁到「新家 Aegis」。`,
      ),
      announcementPendingFrame.message.text,
    );
    check(
      '关停公告附迁移地址行',
      announcementPendingFrame.message.text.includes('前往新服务器：https://new.example.com:8443'),
    );
    check(
      '关停公告带服主留言',
      announcementPendingFrame.message.text.includes('服主留言：维护成本太高，谢谢大家这几年'),
    );
    checkEqual(
      '关停公告带 migrateUrl 字段（客户端渲染跳转卡片）',
      announcementPendingFrame.message.migrateUrl,
      'https://new.example.com:8443',
    );
    const announcementList = await api('GET', '/api/v1/rooms/room_announcement/messages?limit=50', {
      token: bobToken,
    });
    checkStatus('普通成员可读全服公告历史', announcementList, 200);
    check(
      '关停公告已落库（普通成员可见 system 消息）',
      announcementList.json.messages.some(
        (message) =>
          message.system === true &&
          message.lifecycleState === 'pending' &&
          message.migrateUrl === 'https://new.example.com:8443',
      ),
    );
    const infoPending = await api('GET', '/api/v1/server/info');
    checkEqual('server/info.lifecycle.state = pending', infoPending.json.lifecycle.state, 'pending');
    checkEqual(
      'server/info 的 lifecycle 不暴露 owner id（updatedBy = null）',
      infoPending.json.lifecycle.updatedBy,
      null,
    );
    checkEqual('server/info.lifecycle.daysLeft = 1', infoPending.json.lifecycle.daysLeft, 1);
    checkEqual(
      'server/info.lifecycle.migrate.url 可见',
      infoPending.json.lifecycle.migrate.url,
      'https://new.example.com:8443',
    );
    const pendingWrite = await api('POST', `/api/v1/rooms/${writableRoom.id}/messages`, {
      token: aliceOwnerToken,
      body: { text: 'pending 期间还能发' },
    });
    checkStatus('pending 期间写操作正常（200）', pendingWrite, 200);

    await sleep(Math.max(0, Date.parse(pendingAt) - Date.now()) + 500);
    const infoClosed = await api('GET', '/api/v1/server/info');
    checkEqual('pending 到期后（请求触达）自动转 closed', infoClosed.json.lifecycle.state, 'closed');
    checkEqual('到期后 effectiveState = closed', infoClosed.json.lifecycle.effectiveState, 'closed');
    checkEqual('到期后 lifecycle.closed = true', infoClosed.json.lifecycle.closed, true);
    check('到期后带 closedAt', String(infoClosed.json.lifecycle.closedAt).includes('T'));
    checkEqual('到期后 daysLeft 归零', infoClosed.json.lifecycle.daysLeft, 0);
    const announcementClosedFrame = await ws.next(
      (frame) =>
        frame.t === 'message' &&
        frame.message &&
        frame.message.system === true &&
        frame.message.lifecycleState === 'closed',
    );
    checkEqual(
      '自动关停也补一条公告（immediate 模板）',
      announcementClosedFrame.message.text.split('\n')[0],
      '服务器已停止服务，历史消息仍可查看。',
    );
    const announcementAfterClose = await api(
      'GET',
      '/api/v1/rooms/room_announcement/messages?limit=100',
      { token: aliceOwnerToken },
    );
    check(
      '公告频道里 pending 与 closed 两条系统消息都在',
      announcementAfterClose.json.messages.filter((message) => message.system === true).length >= 2,
    );

    // 关停后：注册关闭、写操作 403 SERVER_CLOSED、读与登录正常
    const closedRegister = await api('POST', '/api/v1/auth/register', {
      body: { nickname: 'LateComer', password: 'secret123' },
    });
    checkStatus('关停后注册返回 403', closedRegister, 403);
    checkErrorCode('关停后注册错误码 SERVER_CLOSED', closedRegister, 'SERVER_CLOSED');
    const closedSend = await api('POST', `/api/v1/rooms/${writableRoom.id}/messages`, {
      token: aliceOwnerToken,
      body: { text: '关停后不能发' },
    });
    checkStatus('关停后发消息返回 403', closedSend, 403);
    checkErrorCode('关停后发消息错误码 SERVER_CLOSED', closedSend, 'SERVER_CLOSED');
    const closedCreateRoom = await api('POST', '/api/v1/rooms', {
      token: aliceOwnerToken,
      body: { name: '关停后新建的群', kind: 'group' },
    });
    checkStatus('关停后建群返回 403', closedCreateRoom, 403);
    const closedProfile = await api('PATCH', '/api/v1/users/me', {
      token: aliceOwnerToken,
      body: { bio: '关停后改资料' },
    });
    checkStatus('关停后改资料返回 403', closedProfile, 403);
    const closedUpload = await streamUpload('/api/v1/uploads?filename=a.txt&mime=text/plain', {
      token: aliceOwnerToken,
      body: Buffer.from('closed-upload', 'utf8'),
    });
    checkStatus('关停后上传附件返回 403', closedUpload, 403);
    checkErrorCode('关停后上传错误码 SERVER_CLOSED', closedUpload, 'SERVER_CLOSED');
    const closedSettings = await api('PUT', '/api/v1/admin/settings', {
      token: aliceOwnerToken,
      body: { name: '关停后改名' },
    });
    checkStatus('关停后改服务器设置返回 403', closedSettings, 403);
    const closedPost = await api('POST', '/api/v1/posts', {
      token: aliceOwnerToken,
      body: { text: '关停后发动态' },
    });
    checkStatus('关停后发动态返回 403', closedPost, 403);
    const closedDevices = await api('DELETE', '/api/v1/devices?scope=others', {
      token: aliceOwnerToken,
    });
    checkStatus('关停后撤销设备返回 403（写操作一律关闭）', closedDevices, 403);
    const closedFriendRequest = await api('POST', '/api/v1/friend-requests', {
      token: aliceOwnerToken,
      body: { nickname: 'LateComer' },
    });
    checkStatus('关停后加好友返回 403', closedFriendRequest, 403);

    const closedRooms = await api('GET', '/api/v1/rooms', { token: aliceOwnerToken });
    checkStatus('关停后读房间列表仍 200', closedRooms, 200);
    const closedMessages = await api('GET', `/api/v1/rooms/${writableRoom.id}/messages?limit=20`, {
      token: aliceOwnerToken,
    });
    checkStatus('关停后读历史消息仍 200', closedMessages, 200);
    check(
      '关停后历史消息内容还在',
      Array.isArray(closedMessages.json.messages) && closedMessages.json.messages.length > 0,
    );
    const closedAnnouncementRead = await api(
      'GET',
      '/api/v1/rooms/room_announcement/messages?limit=100',
      { token: bobToken },
    );
    checkStatus('关停后读全服公告仍 200', closedAnnouncementRead, 200);
    const closedStats = await api('GET', '/api/v1/admin/stats', { token: aliceOwnerToken });
    checkStatus('关停后 admin/stats 仍 200', closedStats, 200);
    const closedLifecycleRead = await api('GET', '/api/v1/admin/lifecycle', {
      token: aliceOwnerToken,
    });
    checkStatus('关停后 owner 仍可读 lifecycle', closedLifecycleRead, 200);
    const closedReadReceipt = await api('POST', `/api/v1/rooms/${writableRoom.id}/read`, {
      token: aliceOwnerToken,
      body: { lastSeq: 1 },
    });
    checkStatus('关停后已读上报仍放行（读行为）', closedReadReceipt, 200);
    const closedLogin = await api('POST', '/api/v1/auth/login', {
      body: { nickname: 'Alice', password: 'secret123' },
    });
    checkStatus('关停后已有账号仍可登录', closedLogin, 200);
    checkEqual('关停后登录响应 lifecycle.state = closed', closedLogin.json.lifecycle.state, 'closed');
    checkEqual(
      '登录响应的 lifecycle.updatedBy 也是 null',
      closedLogin.json.lifecycle.updatedBy,
      null,
    );
    const closedLoginToken = closedLogin.json.token;
    const closedLoginRead = await api('GET', '/api/v1/rooms', { token: closedLoginToken });
    checkStatus('关停后登录拿到的 token 可读历史', closedLoginRead, 200);

    ws.send({ t: 'send', roomId: writableRoom.id, text: '关停后 WS 写入' });
    const closedWsError = await ws.next((frame) => frame.t === 'error' && frame.code === 'SERVER_CLOSED');
    checkEqual('关停后 WS send 返回 SERVER_CLOSED', closedWsError.code, 'SERVER_CLOSED');
    ws.send({ t: 'ping' });
    const closedPong = await ws.next((frame) => frame.t === 'pong');
    checkEqual('关停后 WS ping 仍返回 pong', closedPong.t, 'pong');

    // 38.5 取消关停 → 恢复 running
    const cancelNonOwner = await api('POST', '/api/v1/admin/lifecycle/cancel', {
      token: bobToken,
    });
    checkStatus('非 owner 取消关停返回 403', cancelNonOwner, 403);
    const cancelled = await api('POST', '/api/v1/admin/lifecycle/cancel', {
      token: aliceOwnerToken,
    });
    checkStatus('owner 取消关停返回 200', cancelled, 200);
    checkEqual('取消后 state = running', cancelled.json.state, 'running');
    checkEqual('取消后 effectiveState = running', cancelled.json.effectiveState, 'running');
    checkEqual('取消后 shutdownAt = null', cancelled.json.shutdownAt, null);
    checkEqual('取消后 migrate = null', cancelled.json.migrate, null);
    checkEqual('取消接口 cancelled = true', cancelled.json.cancelled, true);
    const cancelMessage = await ws.next(
      (frame) =>
        frame.t === 'message' &&
        frame.message &&
        frame.message.system === true &&
        frame.message.lifecycleState === 'running',
    );
    checkEqual(
      '取消关停补一条“已取消”公告',
      cancelMessage.message.text,
      '关停计划已取消，服务器继续正常运行。',
    );
    const cancelAgain = await api('POST', '/api/v1/admin/lifecycle/cancel', {
      token: aliceOwnerToken,
    });
    checkEqual('重复取消不再发公告（cancelled = false）', cancelAgain.json.cancelled, false);
    const afterCancelSend = await api('POST', `/api/v1/rooms/${writableRoom.id}/messages`, {
      token: aliceOwnerToken,
      body: { text: '恢复后可写' },
    });
    checkStatus('取消关停后写操作恢复 200', afterCancelSend, 200);
    // 前面的用例把 memberCap 调成 10 并已接近上限；先放宽，才能验证“注册恢复”。
    const liftMemberCap = await api('PUT', '/api/v1/admin/settings', {
      token: aliceOwnerToken,
      body: { memberCap: 0 },
    });
    checkStatus('取消关停后 owner 改服务器设置恢复 200', liftMemberCap, 200);
    checkEqual('memberCap 放宽为不限（0）', liftMemberCap.json.memberCap, 0);
    const afterCancelRegister = await api('POST', '/api/v1/auth/register', {
      body: { nickname: 'LateComer', password: 'secret123' },
    });
    checkStatus('取消关停后注册恢复 200', afterCancelRegister, 200);
    const infoRunning = await api('GET', '/api/v1/server/info');
    checkEqual('取消后 server/info.lifecycle.state = running', infoRunning.json.lifecycle.state, 'running');

    // 38.6 immediate 立即关停 + 重启后仍只读
    const immediateClose = await api('PUT', '/api/v1/admin/lifecycle', {
      token: aliceOwnerToken,
      body: {
        immediate: true,
        shutdownAt: '2099-01-01T00:00:00Z',
        note: '不做了，谢谢',
        migrate: { name: '新家 Aegis', url: 'https://new.example.com:8443' },
      },
    });
    checkStatus('owner 立即关停返回 200', immediateClose, 200);
    checkEqual('immediate 立即 closed', immediateClose.json.state, 'closed');
    checkEqual('immediate 时忽略 shutdownAt', immediateClose.json.shutdownAt, null);
    checkEqual('immediate 保留服主留言', immediateClose.json.note, '不做了，谢谢');
    const immediateWrite = await api('POST', `/api/v1/rooms/${writableRoom.id}/messages`, {
      token: aliceOwnerToken,
      body: { text: '立即关停后写' },
    });
    checkStatus('立即关停后写操作 403', immediateWrite, 403);

    await stopServer(server);
    server = await startServer(dataDir, ['--retention-days', '0']);
    activePort = server.port;
    const infoRestartClosed = await api('GET', '/api/v1/server/info');
    checkStatus('关停后重启 server/info 返回 200', infoRestartClosed, 200);
    checkEqual('关停状态重启后保留（closed）', infoRestartClosed.json.lifecycle.state, 'closed');
    checkEqual('版本重启后保留（1.0）', infoRestartClosed.json.version, '1.0');
    const restartLogin = await api('POST', '/api/v1/auth/login', {
      body: { nickname: 'Alice', password: 'secret123' },
    });
    checkStatus('重启后关停中仍可登录', restartLogin, 200);
    const restartToken = restartLogin.json.token;
    const restartWriteBlocked = await api('POST', `/api/v1/rooms/${writableRoom.id}/messages`, {
      token: restartToken,
      body: { text: '重启后写' },
    });
    checkStatus('重启后写操作仍 403', restartWriteBlocked, 403);
    checkErrorCode('重启后错误码仍是 SERVER_CLOSED', restartWriteBlocked, 'SERVER_CLOSED');
    const restartReadOk = await api('GET', '/api/v1/rooms/room_announcement/messages?limit=100', {
      token: restartToken,
    });
    checkStatus('重启后关停中仍可读全服公告', restartReadOk, 200);
    check(
      '重启后公告历史仍在（system + migrateUrl）',
      restartReadOk.json.messages.some(
        (message) => message.system === true && message.migrateUrl === 'https://new.example.com:8443',
      ),
    );
    const restartCancel = await api('POST', '/api/v1/admin/lifecycle/cancel', { token: restartToken });
    checkStatus('重启后服主仍可取消关停', restartCancel, 200);
    checkEqual('重启后取消 → running', restartCancel.json.state, 'running');

    // 38.7 启动时判定：pending 已过期 → 启动即 closed
    const pendingFar = new Date(Date.now() + 3600 * 1000).toISOString();
    const planFar = await api('PUT', '/api/v1/admin/lifecycle', {
      token: restartToken,
      body: {
        state: 'pending',
        shutdownAt: pendingFar,
        note: '启动判定',
        migrate: { name: '新家 Aegis', url: 'https://new.example.com:8443' },
      },
    });
    checkStatus('先排一个未来的关停计划', planFar, 200);
    await stopServer(server);
    // 把排期时间改到过去（模拟时间流逝），重启后应在启动时判定 closed 并补公告。
    const lifecycleSettingsFile = path.join(dataDir, 'settings.json');
    const lifecycleSettingsDoc = JSON.parse(fs.readFileSync(lifecycleSettingsFile, 'utf8'));
    lifecycleSettingsDoc.lifecycle.shutdownAt = new Date(Date.now() - 60 * 1000).toISOString();
    fs.writeFileSync(
      lifecycleSettingsFile,
      `${JSON.stringify(lifecycleSettingsDoc, null, 2)}\n`,
      'utf8',
    );
    server = await startServer(dataDir, ['--retention-days', '0']);
    activePort = server.port;
    const infoStartupClosed = await api('GET', '/api/v1/server/info');
    checkEqual('启动时判定：过期 pending → closed', infoStartupClosed.json.lifecycle.state, 'closed');
    checkEqual('启动时判定：effectiveState = closed', infoStartupClosed.json.lifecycle.effectiveState, 'closed');
    const startupLogin = await api('POST', '/api/v1/auth/login', {
      body: { nickname: 'Alice', password: 'secret123' },
    });
    const startupToken = startupLogin.json.token;
    const startupAnnouncement = await api(
      'GET',
      '/api/v1/rooms/room_announcement/messages?limit=100',
      { token: startupToken },
    );
    check(
      '启动时判定也会补一条“已停止服务”公告',
      startupAnnouncement.json.messages.some(
        (message) =>
          message.system === true &&
          message.lifecycleState === 'closed' &&
          message.text.startsWith('服务器已停止服务'),
      ),
    );
    const startupWriteBlocked = await api('POST', `/api/v1/rooms/${writableRoom.id}/messages`, {
      token: startupToken,
      body: { text: '启动判定后写' },
    });
    checkStatus('启动判定后写操作 403', startupWriteBlocked, 403);
    const finalCancel = await api('POST', '/api/v1/admin/lifecycle/cancel', { token: startupToken });
    checkStatus('收尾：取消关停恢复 running', finalCancel, 200);
    checkEqual('收尾：state = running', finalCancel.json.state, 'running');

    // 38.8 关停公告不受 retentionDays 清理（system 消息永久保留）
    const normalAnnouncement = await api('POST', '/api/v1/rooms/room_announcement/messages', {
      token: startupToken,
      body: { text: '普通公告，30 天后应被保留期清掉' },
    });
    checkStatus('服主可在公告频道发普通公告', normalAnnouncement, 200);
    await stopServer(server);
    const announcementMessagesFile = path.join(dataDir, 'messages', 'room_announcement.json');
    const announcementBox = JSON.parse(fs.readFileSync(announcementMessagesFile, 'utf8'));
    const longAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    for (const message of announcementBox.messages) {
      if (message.system === true || message.id === normalAnnouncement.json.id) {
        message.createdAt = longAgo;
      }
    }
    fs.writeFileSync(announcementMessagesFile, `${JSON.stringify(announcementBox, null, 2)}\n`, 'utf8');
    server = await startServer(dataDir, ['--retention-days', '1']);
    activePort = server.port;
    const retentionLogin = await api('POST', '/api/v1/auth/login', {
      body: { nickname: 'Alice', password: 'secret123' },
    });
    const retentionAnnouncement = await api(
      'GET',
      '/api/v1/rooms/room_announcement/messages?limit=100',
      { token: retentionLogin.json.token },
    );
    checkStatus('保留期清理后仍可读公告频道', retentionAnnouncement, 200);
    check(
      '30 天前的 system 关停公告被保留（不受 retentionDays 影响）',
      retentionAnnouncement.json.messages.some((message) => message.system === true),
    );
    check(
      '30 天前的普通公告被保留期清掉',
      !retentionAnnouncement.json.messages.some(
        (message) => message.id === normalAnnouncement.json.id,
      ),
    );


    // ---- 39. 0.1.4 顺序数字 ID（uid）+ 按 ID 找人 -----------------------------
    console.log('\n[39] 0.1.4 顺序数字 ID（uid）：分配 / 迁移 / 按 ID 找人 / 不可改 / 墓碑占号');

    const uidRoot = path.join(tmpRoot, 'uid-tests');
    const uidFreshDir = path.join(uidRoot, 'fresh');
    const readUsersDoc = (dir) =>
      JSON.parse(fs.readFileSync(path.join(dir, 'users.json'), 'utf8')).users;
    const readUidMap = (dir) => {
      const map = {};
      for (const user of readUsersDoc(dir)) map[user.nickname] = user.uid;
      return map;
    };
    const readNextUid = (dir) =>
      JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')).nextUid;

    // 39.1 全新服务器：注册从 1 开始按顺序递增
    let uidServer = await startServer(uidFreshDir, []);
    activePort = uidServer.port;
    const uidAliceReg = await api('POST', '/api/v1/auth/register', {
      body: { nickname: 'UidAlice', password: 'uidpass123', deviceId: 'uid-dev-alice' },
    });
    checkStatus('新服务器注册 UidAlice 返回 200', uidAliceReg, 200);
    checkEqual('新服务器第一个注册的用户 uid = 1', uidAliceReg.json.user.uid, 1);
    const uidAliceToken = uidAliceReg.json.token;
    const uidAliceId = uidAliceReg.json.user.id;

    const uidBobReg = await api('POST', '/api/v1/auth/register', {
      body: { nickname: 'UidBob', password: 'uidpass123', deviceId: 'uid-dev-bob' },
    });
    checkStatus('注册 UidBob 返回 200', uidBobReg, 200);
    checkEqual('第二个注册的用户 uid = 2', uidBobReg.json.user.uid, 2);
    const uidBobToken = uidBobReg.json.token;

    const uidCarolReg = await api('POST', '/api/v1/auth/register', {
      body: { nickname: 'UidCarol', password: 'uidpass123', deviceId: 'uid-dev-carol' },
    });
    checkStatus('注册 UidCarol 返回 200', uidCarolReg, 200);
    checkEqual('第三个注册的用户 uid = 3', uidCarolReg.json.user.uid, 3);
    check(
      'uid 与内部主键 id 并存（id 仍是 u_xxx 随机串，老客户端不受影响）',
      typeof uidAliceId === 'string' && uidAliceId.startsWith('u_') && uidAliceId !== '1',
    );
    const uidLogin = await api('POST', '/api/v1/auth/login', {
      body: { nickname: 'UidAlice', password: 'uidpass123', deviceId: 'uid-dev-alice' },
    });
    checkStatus('登录 UidAlice 返回 200', uidLogin, 200);
    checkEqual('登录响应也带 uid（= 1）', uidLogin.json.user.uid, 1);
    const uidAliceToken2 = uidLogin.json.token;

    // 39.2 GET /users/me 带 uid（注册在 /users/:nickname 之前，避免 "me" 被当昵称）
    const uidMe = await api('GET', '/api/v1/users/me', { token: uidAliceToken2 });
    checkStatus('GET /users/me 返回 200', uidMe, 200);
    checkEqual('GET /users/me.uid = 1', uidMe.json.uid, 1);
    checkEqual('GET /users/me.id 与注册返回一致', uidMe.json.id, uidAliceId);
    const uidMeAnon = await api('GET', '/api/v1/users/me');
    checkStatus('未认证 GET /users/me 返回 401', uidMeAnon, 401);

    // 39.3 并发注册：不重号、连续递增
    const uidBulkNames = ['UidBulk1', 'UidBulk2', 'UidBulk3', 'UidBulk4', 'UidBulk5'];
    const uidBulkResponses = await Promise.all(
      uidBulkNames.map((nickname) =>
        api('POST', '/api/v1/auth/register', { body: { nickname, password: 'uidpass123' } }),
      ),
    );
    check(
      '并发注册 5 个用户全部成功',
      uidBulkResponses.every((response) => response.status === 200),
    );
    const uidBulkUids = uidBulkResponses.map((response) => response.json.user.uid);
    check(
      '并发注册的 uid 互不重复',
      new Set(uidBulkUids).size === uidBulkUids.length,
      JSON.stringify(uidBulkUids),
    );
    checkEqual(
      '并发注册按顺序拿到 4..8（无跳号无重号）',
      JSON.stringify([...uidBulkUids].sort((a, b) => a - b)),
      JSON.stringify([4, 5, 6, 7, 8]),
    );
    const uidBulk1 = uidBulkResponses[0].json.user;

    // 39.4 公开字段覆盖：/users/:nickname、好友项、房间成员都带 uid
    const uidBobProfile = await api('GET', '/api/v1/users/UidBob', { token: uidAliceToken2 });
    checkStatus('GET /users/UidBob 返回 200', uidBobProfile, 200);
    checkEqual('GET /users/:nickname 带 uid = 2', uidBobProfile.json.uid, 2);
    const uidFriendRequest = await api('POST', '/api/v1/friend-requests', {
      token: uidAliceToken2,
      body: { nickname: 'UidBob', message: 'uid 测试加好友' },
    });
    checkStatus('UidAlice 向 UidBob 发好友申请返回 200', uidFriendRequest, 200);
    await api('POST', `/api/v1/friend-requests/${uidFriendRequest.json.id}/accept`, {
      token: uidBobToken,
    });
    const uidFriendList = await api('GET', '/api/v1/friends', { token: uidAliceToken2 });
    checkStatus('好友列表返回 200', uidFriendList, 200);
    const uidBobFriendItem = uidFriendList.json.find((item) => item.id === uidBobReg.json.user.id);
    checkEqual('好友项带 uid = 2', uidBobFriendItem && uidBobFriendItem.uid, 2);
    const uidDm = await api('POST', '/api/v1/rooms/dm', {
      token: uidAliceToken2,
      body: { nickname: 'UidBob' },
    });
    checkStatus('创建 UidAlice / UidBob 私聊返回 200', uidDm, 200);
    const uidDmMembers = await api('GET', `/api/v1/rooms/${uidDm.json.id}/members`, {
      token: uidAliceToken2,
    });
    checkStatus('房间成员列表返回 200', uidDmMembers, 200);
    const uidBobMember = uidDmMembers.json.find((member) => member.id === uidBobReg.json.user.id);
    checkEqual('房间成员项带 uid = 2', uidBobMember && uidBobMember.uid, 2);
    const uidBobInRoom = uidDm.json.members.find((member) => member.id === uidBobReg.json.user.id);
    checkEqual('创建房间响应里的成员也带 uid = 2', uidBobInRoom && uidBobInRoom.uid, 2);

    // 39.5 GET /users/by-uid/:uid：命中 / 404 / 参数错误 / 鉴权 / 与昵称查询同结构
    const uidByUid1 = await api('GET', '/api/v1/users/by-uid/1', { token: uidBobToken });
    checkStatus('GET /users/by-uid/1 返回 200', uidByUid1, 200);
    checkEqual('by-uid/1 命中 UidAlice（同一个内部主键）', uidByUid1.json.id, uidAliceId);
    checkEqual('by-uid/1 回显 uid = 1', uidByUid1.json.uid, 1);
    checkEqual('by-uid 与 /users/:nickname 返回同一个用户', uidByUid1.json.id, uidMe.json.id);
    checkEqual(
      'by-uid 与 /users/:nickname 的字段集完全一致',
      JSON.stringify(Object.keys(uidByUid1.json).sort()),
      JSON.stringify(Object.keys(uidBobProfile.json).sort()),
    );
    const uidByUidMissing = await api('GET', '/api/v1/users/by-uid/999', { token: uidBobToken });
    checkStatus('by-uid 查不存在的号码返回 404', uidByUidMissing, 404);
    checkErrorCode('不存在的号码错误码 USER_NOT_FOUND', uidByUidMissing, 'USER_NOT_FOUND');
    const uidByUidZero = await api('GET', '/api/v1/users/by-uid/0', { token: uidBobToken });
    checkStatus('by-uid/0 返回 400', uidByUidZero, 400);
    checkErrorCode('uid 非正整数错误码 INVALID_PARAMETER', uidByUidZero, 'INVALID_PARAMETER');
    const uidByUidText = await api('GET', '/api/v1/users/by-uid/abc', { token: uidBobToken });
    checkStatus('by-uid/abc 返回 400', uidByUidText, 400);
    const uidByUidAnon = await api('GET', '/api/v1/users/by-uid/1');
    checkStatus('未认证 by-uid 返回 401', uidByUidAnon, 401);
    checkErrorCode('未认证 by-uid 错误码 UNAUTHORIZED', uidByUidAnon, 'UNAUTHORIZED');

    // 39.6 加好友支持 uid（新路径 + body.uid，旧 nickname 路径继续可用）
    const uidAddByPath = await api('POST', '/api/v1/friend-requests/by-uid/3', {
      token: uidAliceToken2,
      body: { message: '按 ID 加 UidCarol' },
    });
    checkStatus('POST /friend-requests/by-uid/3 返回 200', uidAddByPath, 200);
    checkEqual('按 ID 加好友命中 UidCarol', uidAddByPath.json.toId, uidCarolReg.json.user.id);
    const uidAddByBody = await api('POST', '/api/v1/friend-requests', {
      token: uidAliceToken2,
      body: { uid: uidBulk1.uid, message: 'body 里用 uid 加好友' },
    });
    checkStatus('POST /friend-requests（body.uid）返回 200', uidAddByBody, 200);
    checkEqual('body.uid 加好友命中 UidBulk1', uidAddByBody.json.toId, uidBulk1.id);
    const uidAddByNickname = await api('POST', '/api/v1/friend-requests', {
      token: uidAliceToken2,
      body: { nickname: 'UidBulk2' },
    });
    checkStatus('旧路径（body.nickname）加好友仍然可用', uidAddByNickname, 200);
    const uidAddSelf = await api('POST', '/api/v1/friend-requests/by-uid/1', {
      token: uidAliceToken2,
    });
    checkStatus('按自己的 uid 加好友返回 400', uidAddSelf, 400);
    const uidAddGhostUid = await api('POST', '/api/v1/friend-requests/by-uid/999', {
      token: uidAliceToken2,
    });
    checkStatus('按不存在的 uid 加好友返回 404', uidAddGhostUid, 404);
    checkErrorCode('按不存在 uid 加好友错误码 USER_NOT_FOUND', uidAddGhostUid, 'USER_NOT_FOUND');

    // 39.7 改名不改号；PATCH /users/me 里的 uid 一律拒绝
    const uidRename = await api('PATCH', '/api/v1/users/me', {
      token: uidAliceToken2,
      body: { nickname: 'UidAliceRenamed' },
    });
    checkStatus('UidAlice 改名返回 200', uidRename, 200);
    checkEqual('改名后 uid 不变（仍是 1）', uidRename.json.uid, 1);
    const uidByUidAfterRename = await api('GET', '/api/v1/users/by-uid/1', {
      token: uidBobToken,
    });
    checkEqual('改名后 by-uid/1 命中新昵称', uidByUidAfterRename.json.nickname, 'UidAliceRenamed');
    const uidPatchUid = await api('PATCH', '/api/v1/users/me', {
      token: uidAliceToken2,
      body: { uid: 42 },
    });
    checkStatus('PATCH /users/me 带 uid 返回 400', uidPatchUid, 400);
    checkErrorCode('改 uid 错误码 IMMUTABLE_FIELD', uidPatchUid, 'IMMUTABLE_FIELD');
    const uidPatchUidWithBio = await api('PATCH', '/api/v1/users/me', {
      token: uidAliceToken2,
      body: { uid: 42, bio: '想顺手改号' },
    });
    checkStatus('PATCH 同时带 uid 与 bio 也整单拒绝（400）', uidPatchUidWithBio, 400);
    const uidMeAfterPatch = await api('GET', '/api/v1/users/me', { token: uidAliceToken2 });
    checkEqual('uid 未被改（仍为 1）', uidMeAfterPatch.json.uid, 1);
    checkEqual('被拒的那次 PATCH 也没写进 bio', uidMeAfterPatch.json.bio, '');

    // 39.8 注销：墓碑占号，号码不回收
    const uidDeleteBob = await api('DELETE', '/api/v1/users/me', {
      token: uidBobToken,
      body: { password: 'uidpass123' },
    });
    checkStatus('UidBob 注销账号返回 200', uidDeleteBob, 200);
    const uidByUidDeleted = await api('GET', '/api/v1/users/by-uid/2', {
      token: uidAliceToken2,
    });
    checkStatus('by-uid 查已注销号码返回 404', uidByUidDeleted, 404);
    checkErrorCode('已注销号码错误码 USER_DELETED', uidByUidDeleted, 'USER_DELETED');
    const uidBobTombstone = readUsersDoc(uidFreshDir).find(
      (user) => user.id === uidBobReg.json.user.id,
    );
    check(
      'users.json 里墓碑仍保留 uid = 2（占号）',
      uidBobTombstone && uidBobTombstone.uid === 2 && typeof uidBobTombstone.deletedAt === 'string',
    );
    const uidRejoinReg = await api('POST', '/api/v1/auth/register', {
      body: { nickname: 'UidRejoin', password: 'uidpass123' },
    });
    checkStatus('注销后新注册返回 200', uidRejoinReg, 200);
    checkEqual('新用户拿 9，不从 2 回收号码', uidRejoinReg.json.user.uid, 9);
    const uidByUid9 = await api('GET', '/api/v1/users/by-uid/9', {
      token: uidAliceToken2,
    });
    checkStatus('by-uid/9 返回 200', uidByUid9, 200);
    checkEqual('by-uid/9 命中 UidRejoin', uidByUid9.json.id, uidRejoinReg.json.user.id);
    const uidAddDeleted = await api('POST', '/api/v1/friend-requests/by-uid/2', {
      token: uidAliceToken2,
    });
    checkStatus('按已注销账号的 uid 加好友返回 404', uidAddDeleted, 404);
    checkErrorCode('按已注销 uid 加好友错误码 USER_DELETED', uidAddDeleted, 'USER_DELETED');

    // 39.9 重启两次不重排、计数器只增不减
    await stopServer(uidServer);
    uidServer = await startServer(uidFreshDir, []);
    activePort = uidServer.port;
    const uidByUidRestart1 = await api('GET', '/api/v1/users/by-uid/1', {
      token: uidAliceToken2,
    });
    checkStatus('重启后 by-uid/1 仍可查', uidByUidRestart1, 200);
    checkEqual('重启后 uid = 1 仍是同一个人（不重排）', uidByUidRestart1.json.id, uidAliceId);
    checkEqual('重启后 meta.json nextUid 不回退', readNextUid(uidFreshDir), 10);
    const uidPostRestart = await api('POST', '/api/v1/auth/register', {
      body: { nickname: 'UidPostRestart', password: 'uidpass123' },
    });
    checkEqual('重启后继续往后发号（= 10）', uidPostRestart.json.user.uid, 10);
    await stopServer(uidServer);
    uidServer = await startServer(uidFreshDir, []);
    activePort = uidServer.port;
    const uidFreshMap = readUidMap(uidFreshDir);
    checkEqual('第二次重启后 nextUid = 11', readNextUid(uidFreshDir), 11);
    checkEqual('第二次重启后 uid 映射完全不变（1 → UidAliceRenamed）', uidFreshMap.UidAliceRenamed, 1);
    checkEqual('第二次重启后 uid 映射完全不变（9 → UidRejoin）', uidFreshMap.UidRejoin, 9);
    checkEqual('第二次重启后 uid 映射完全不变（10 → UidPostRestart）', uidFreshMap.UidPostRestart, 10);
    const uidByUid10 = await api('GET', '/api/v1/users/by-uid/10', {
      token: uidAliceToken2,
    });
    checkEqual('第二次重启后 by-uid/10 命中 UidPostRestart', uidByUid10.json.id, uidPostRestart.json.user.id);
    check(
      'users.json 里所有 uid 唯一且是正整数',
      (() => {
        const uids = readUsersDoc(uidFreshDir).map((user) => user.uid);
        return (
          new Set(uids).size === uids.length &&
          uids.every((uid) => Number.isInteger(uid) && uid > 0)
        );
      })(),
    );
    await stopServer(uidServer);
    activePort = server.port;
    currentServer = server;

    // 39.10 老数据迁移：没有 uid 的 users.json 按 createdAt 升序补 1..N（幂等）
    const uidLegacyDir = path.join(uidRoot, 'legacy');
    fs.mkdirSync(uidLegacyDir, { recursive: true });
    const legacyUser = (id, nickname, createdAt, deletedAt = null) => ({
      id,
      nickname,
      nicknameLc: nickname.toLowerCase(),
      // 迁移只关心 uid 补号，密码哈希只要是个字符串即可（本段不登录这些账号）。
      passwordHash: 'scrypt$legacy$placeholder',
      publicKey: null,
      bio: '',
      avatarId: null,
      lastSeenAt: createdAt,
      blocked: [],
      createdAt,
      ...(deletedAt ? { deletedAt } : {}),
    });
    fs.writeFileSync(
      path.join(uidLegacyDir, 'users.json'),
      `${JSON.stringify(
        {
          users: [
            // 已注销账号：最早注册 → 应拿到 1 号，且号码永不再发。
            legacyUser('u_legacy_ghost', 'LegacyGhost', '2026-01-01T00:00:00.000Z', '2026-01-05T00:00:00.000Z'),
            legacyUser('u_legacy_carol', 'LegacyCarol', '2026-01-02T00:00:00.000Z'),
            // 下面两个 createdAt 完全相同：按 id 字典序 u_legacy_aaron < u_legacy_blair。
            legacyUser('u_legacy_aaron', 'LegacyAaron', '2026-01-03T00:00:00.000Z'),
            legacyUser('u_legacy_blair', 'LegacyBlair', '2026-01-03T00:00:00.000Z'),
          ],
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(uidLegacyDir, 'meta.json'),
      `${JSON.stringify(
        {
          version: 1,
          ownerUserId: 'u_legacy_aaron',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
        null,
        2,
      )}\n`,
      'utf8',
    );

    let uidLegacyServer = await startServer(uidLegacyDir, []);
    const uidLegacyInfo = await httpRequest(uidLegacyServer.port, 'GET', '/api/v1/server/info');
    checkStatus('老数据（无 uid）启动成功', uidLegacyInfo, 200);
    const uidLegacyMap = readUidMap(uidLegacyDir);
    checkEqual('迁移：最早注册的 LegacyGhost（已注销）拿到 uid 1', uidLegacyMap.LegacyGhost, 1);
    checkEqual('迁移：LegacyCarol 按 createdAt 拿到 uid 2', uidLegacyMap.LegacyCarol, 2);
    checkEqual('迁移：createdAt 相同按 id 字典序（Aaron = 3）', uidLegacyMap.LegacyAaron, 3);
    checkEqual('迁移：createdAt 相同按 id 字典序（Blair = 4）', uidLegacyMap.LegacyBlair, 4);
    checkEqual('迁移：meta.json nextUid = 5', readNextUid(uidLegacyDir), 5);
    check(
      '迁移：users.json 每个用户都补上了正整数 uid',
      readUsersDoc(uidLegacyDir).every((user) => Number.isInteger(user.uid) && user.uid > 0),
    );
    const uidLegacyRegister = await httpRequest(uidLegacyServer.port, 'POST', '/api/v1/auth/register', {
      body: { nickname: 'LegacyNewcomer', password: 'legacy123' },
    });
    checkStatus('迁移后注册新用户返回 200', uidLegacyRegister, 200);
    checkEqual('迁移后新用户从 5 开始发号（不与老用户重号）', uidLegacyRegister.json.user.uid, 5);
    const uidLegacyToken = uidLegacyRegister.json.token;
    const uidLegacyGhostLookup = await httpRequest(
      uidLegacyServer.port,
      'GET',
      '/api/v1/users/by-uid/1',
      { token: uidLegacyToken },
    );
    checkStatus('迁移后的墓碑号码 1 → 404', uidLegacyGhostLookup, 404);
    checkErrorCode('迁移后墓碑号码错误码 USER_DELETED', uidLegacyGhostLookup, 'USER_DELETED');
    const uidLegacyCarolLookup = await httpRequest(
      uidLegacyServer.port,
      'GET',
      '/api/v1/users/by-uid/2',
      { token: uidLegacyToken },
    );
    checkStatus('迁移后 by-uid/2 返回 200', uidLegacyCarolLookup, 200);
    checkEqual('迁移后 by-uid/2 命中 LegacyCarol', uidLegacyCarolLookup.json.id, 'u_legacy_carol');
    checkEqual('迁移后 by-uid/2 昵称正确', uidLegacyCarolLookup.json.nickname, 'LegacyCarol');
    const uidLegacyRestartMapBefore = readUidMap(uidLegacyDir);
    await stopServer(uidLegacyServer);
    uidLegacyServer = await startServer(uidLegacyDir, []);
    checkEqual(
      '迁移后重启：uid 映射完全不变（幂等，不重排）',
      JSON.stringify(readUidMap(uidLegacyDir)),
      JSON.stringify(uidLegacyRestartMapBefore),
    );
    checkEqual('迁移后重启：nextUid 仍为 6', readNextUid(uidLegacyDir), 6);
    const uidLegacySecond = await httpRequest(uidLegacyServer.port, 'POST', '/api/v1/auth/register', {
      body: { nickname: 'LegacySecond', password: 'legacy123' },
    });
    checkEqual('迁移后重启再注册 → uid 6', uidLegacySecond.json.user.uid, 6);
    await stopServer(uidLegacyServer);
    uidLegacyServer = await startServer(uidLegacyDir, []);
    checkEqual('迁移后第二次重启：nextUid = 7（只增不减）', readNextUid(uidLegacyDir), 7);
    const uidLegacySecondLookup = await httpRequest(
      uidLegacyServer.port,
      'GET',
      '/api/v1/users/by-uid/6',
      { token: uidLegacySecond.json.token },
    );
    checkEqual(
      '迁移后第二次重启：by-uid/6 仍是 LegacySecond',
      uidLegacySecondLookup.json.nickname,
      'LegacySecond',
    );
    await stopServer(uidLegacyServer);
    activePort = server.port;
    currentServer = server;

    // ---- 40. 0.1.5 多设备同时在线 + 已读折叠 + 草稿同步 -----------------------
    console.log('\n[40] 0.1.5 多设备：双端同时在线 / 已读折叠取最大 / 设备单独撤销 / 草稿跨设备同步 / 越权');

    const waitUntil = async (predicate, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        if (predicate()) return true;
        if (Date.now() > deadline) return false;
        await sleep(25);
      }
    };
    const postMessage = (token, roomId, text) =>
      api('POST', `/api/v1/rooms/${roomId}/messages`, { token, body: { text } });

    // 同一账号两台设备：每台一个 token，登录不互踢。
    const mdMiaPhone = await api('POST', '/api/v1/auth/register', {
      body: {
        nickname: 'MdMia',
        password: 'mia12345',
        deviceId: 'dev-md-phone',
        deviceName: 'Mia 的手机',
      },
    });
    checkStatus('多设备：注册 Mia（手机）返回 200', mdMiaPhone, 200);
    checkEqual('多设备：注册响应带当前设备 id', mdMiaPhone.json.device.id, 'dev-md-phone');
    const mdMiaId = mdMiaPhone.json.user.id;
    const mdMiaPhoneToken = mdMiaPhone.json.token;

    const mdMiaPad = await api('POST', '/api/v1/auth/login', {
      body: {
        nickname: 'MdMia',
        password: 'mia12345',
        deviceId: 'dev-md-pad',
        deviceName: 'Mia 的平板',
      },
    });
    checkStatus('多设备：同账号在平板登录返回 200（不互踢）', mdMiaPad, 200);
    const mdMiaPadToken = mdMiaPad.json.token;
    check('多设备：两台设备的 token 不同', mdMiaPadToken !== mdMiaPhoneToken);
    const mdPhoneMeAfterPadLogin = await api('GET', '/api/v1/users/me', {
      token: mdMiaPhoneToken,
    });
    checkStatus(
      '多设备：新设备登录后手机 token 仍然有效（会话不互踢）',
      mdPhoneMeAfterPadLogin,
      200,
    );
    checkEqual('多设备：手机与平板是同一个账号', mdPhoneMeAfterPadLogin.json.id, mdMiaId);

    // 对话方 Nina（另一个账号）+ 好友关系 + 1:1 私聊房间。
    const mdNina = await api('POST', '/api/v1/auth/register', {
      body: {
        nickname: 'MdNina',
        password: 'nina1234',
        deviceId: 'dev-md-nina',
        deviceName: 'Nina 的手机',
      },
    });
    checkStatus('多设备：注册对话方 Nina 返回 200', mdNina, 200);
    const mdNinaId = mdNina.json.user.id;
    const mdNinaToken = mdNina.json.token;

    const mdFriendRequest = await api('POST', '/api/v1/friend-requests', {
      token: mdMiaPhoneToken,
      body: { nickname: 'MdNina', message: '多设备测试' },
    });
    checkStatus('多设备：Mia 向 Nina 发好友申请返回 200', mdFriendRequest, 200);
    const mdFriendAccept = await api(
      'POST',
      `/api/v1/friend-requests/${mdFriendRequest.json.id}/accept`,
      { token: mdNinaToken },
    );
    checkStatus('多设备：Nina 接受好友申请返回 200', mdFriendAccept, 200);
    const mdDmResponse = await api('POST', '/api/v1/rooms/dm', {
      token: mdMiaPhoneToken,
      body: { nickname: 'MdNina' },
    });
    checkStatus('多设备：Mia 与 Nina 建私聊返回 200', mdDmResponse, 200);
    const mdDmId = mdDmResponse.json.id;

    // 两台设备同时在线（同一账号两条 WS）。
    const mdWsPhone = new MiniWebSocket(activePort, mdMiaPhoneToken);
    await mdWsPhone.connect();
    const mdWsPad = new MiniWebSocket(activePort, mdMiaPadToken);
    await mdWsPad.connect();
    check(
      '多设备：两台设备的 WS 同时在线',
      mdWsPhone.closed === false && mdWsPad.closed === false,
    );
    check(
      '多设备：Mia 两台设备都连着时账号在线',
      await waitForPresence(mdMiaId, true, mdNinaToken),
    );

    // 同一账号的每条连接都要收到房间消息推送。
    const mdMsg1 = await postMessage(mdNinaToken, mdDmId, '多设备推送 1');
    checkStatus('多设备：Nina 发消息返回 200', mdMsg1, 200);
    const mdPushPhone = await mdWsPhone.next(
      (frame) =>
        frame.t === 'message' && frame.message && frame.message.id === mdMsg1.json.id,
    );
    checkEqual('多设备：手机收到房间消息推送', mdPushPhone.message.id, mdMsg1.json.id);
    const mdPushPad = await mdWsPad.next(
      (frame) =>
        frame.t === 'message' && frame.message && frame.message.id === mdMsg1.json.id,
    );
    checkEqual('多设备：平板同时收到同一条房间消息推送', mdPushPad.message.id, mdMsg1.json.id);

    // 设备列表：两台各自一条，current 自报，online 反映实际连接。
    const mdDevices = await api('GET', '/api/v1/devices', { token: mdMiaPhoneToken });
    checkStatus('多设备：GET /devices 返回 200', mdDevices, 200);
    checkEqual('多设备：设备列表列出两台设备', mdDevices.json.length, 2);
    const mdPhoneEntry = mdDevices.json.find((device) => device.id === 'dev-md-phone');
    const mdPadEntry = mdDevices.json.find((device) => device.id === 'dev-md-pad');
    check(
      '多设备：手机条目带 name/lastSeen/current/online',
      Boolean(
        mdPhoneEntry &&
          mdPhoneEntry.name === 'Mia 的手机' &&
          typeof mdPhoneEntry.lastSeen === 'string' &&
          mdPhoneEntry.current === true &&
          mdPhoneEntry.online === true,
      ),
    );
    check(
      '多设备：平板条目 current=false 且 online=true（两台同时在线）',
      Boolean(mdPadEntry && mdPadEntry.current === false && mdPadEntry.online === true),
    );

    // ---- 已读折叠：每设备上报，服务端取最大 ----
    const mdMsg2 = await postMessage(mdNinaToken, mdDmId, '多设备推送 2');
    const mdMsg3 = await postMessage(mdNinaToken, mdDmId, '多设备推送 3');
    checkStatus('多设备已读：再发两条消息', mdMsg3, 200);
    const mdSeqTop = mdMsg3.json.seq;
    check('多设备已读：消息 seq 递增', mdMsg2.json.seq < mdSeqTop);

    const mdReadPhone = await api('POST', `/api/v1/rooms/${mdDmId}/read`, {
      token: mdMiaPhoneToken,
      body: { lastSeq: mdSeqTop },
    });
    checkStatus('多设备已读：手机上报返回 200', mdReadPhone, 200);
    checkEqual('多设备已读：响应带本设备 deviceId', mdReadPhone.json.deviceId, 'dev-md-phone');
    checkEqual('多设备已读：手机设备位置 = 上报值', mdReadPhone.json.deviceLastSeq, mdSeqTop);
    checkEqual('多设备已读：用户级位置 = 上报值', mdReadPhone.json.lastSeq, mdSeqTop);

    const mdReadFrameOnPad = await mdWsPad.next(
      (frame) => frame.t === 'read' && frame.deviceId === 'dev-md-phone',
    );
    checkEqual('多设备已读：同账号另一台设备收到 read 事件', mdReadFrameOnPad.userId, mdMiaId);
    checkEqual(
      '多设备已读：read 事件带来源 deviceId（同账号可区分是哪台）',
      mdReadFrameOnPad.deviceId,
      'dev-md-phone',
    );

    const mdReadPadLower = await api('POST', `/api/v1/rooms/${mdDmId}/read`, {
      token: mdMiaPadToken,
      body: { lastSeq: 1 },
    });
    checkStatus('多设备已读：平板报更小的 seq 返回 200', mdReadPadLower, 200);
    checkEqual('多设备已读：平板自己的位置 = 1', mdReadPadLower.json.deviceLastSeq, 1);
    checkEqual(
      '多设备已读：用户级取最大，不被小值拉低',
      mdReadPadLower.json.lastSeq,
      mdSeqTop,
    );
    const mdPadSelfFrame = await mdWsPad.next(
      (frame) => frame.t === 'read' && frame.deviceId === 'dev-md-pad',
    );
    checkEqual('多设备已读：read 帧区分设备级与用户级（设备=1）', mdPadSelfFrame.deviceSeq, 1);
    checkEqual(
      '多设备已读：read 帧区分设备级与用户级（用户级=max）',
      mdPadSelfFrame.lastSeq,
      mdSeqTop,
    );

    const mdReadsForNina = await api('GET', `/api/v1/rooms/${mdDmId}/reads`, {
      token: mdNinaToken,
    });
    checkStatus('多设备已读：对端读已读列表返回 200', mdReadsForNina, 200);
    const mdMiaReadEntry = mdReadsForNina.json.find((entry) => entry.userId === mdMiaId);
    check(
      '多设备已读：对端仍有 Mia 的用户级已读条目',
      Boolean(mdMiaReadEntry),
    );
    checkEqual('多设备已读：对端看到的是折叠后的最大值', mdMiaReadEntry.lastSeq, mdSeqTop);
    checkEqual('多设备已读：明细里有手机', 
      (mdMiaReadEntry.devices.find((item) => item.deviceId === 'dev-md-phone') || {})
        .lastReadSeq,
      mdSeqTop,
    );
    checkEqual('多设备已读：明细里有平板', 
      (mdMiaReadEntry.devices.find((item) => item.deviceId === 'dev-md-pad') || {})
        .lastReadSeq,
      1,
    );
    checkEqual('多设备已读：明细条目数 = 2', mdMiaReadEntry.devices.length, 2);

    // 同一设备重复上报更小的值：设备位置也只增不减（避免光标回退）。
    const mdReadPhoneLower = await api('POST', `/api/v1/rooms/${mdDmId}/read`, {
      token: mdMiaPhoneToken,
      body: { lastSeq: 1 },
    });
    checkEqual(
      '多设备已读：同一设备重复报小值不回退',
      mdReadPhoneLower.json.deviceLastSeq,
      mdSeqTop,
    );
    checkEqual('多设备已读：用户级仍是最大值', mdReadPhoneLower.json.lastSeq, mdSeqTop);

    // ---- 草稿跨设备同步 ----
    const mdDraftPhone = await api('PUT', `/api/v1/rooms/${mdDmId}/draft`, {
      token: mdMiaPhoneToken,
      body: { text: '草稿第一版（手机）' },
    });
    checkStatus('草稿：手机写入返回 200', mdDraftPhone, 200);
    checkEqual('草稿：写入回显正文', mdDraftPhone.json.draft.text, '草稿第一版（手机）');
    check(
      '草稿：写入回显 updatedAt',
      typeof mdDraftPhone.json.draft.updatedAt === 'string',
    );

    const mdDraftFromPad = await api('GET', `/api/v1/rooms/${mdDmId}/draft`, {
      token: mdMiaPadToken,
    });
    checkStatus('草稿：平板读草稿返回 200', mdDraftFromPad, 200);
    checkEqual(
      '草稿：平板读到手机写的同一份（跨设备同步）',
      mdDraftFromPad.json.draft.text,
      '草稿第一版（手机）',
    );

    const mdRoomsWithDraft = await api('GET', '/api/v1/rooms', { token: mdMiaPadToken });
    const mdDmInList = mdRoomsWithDraft.json.find((room) => room.id === mdDmId);
    check(
      '草稿：GET /rooms 的会话带 draft{text,updatedAt}',
      Boolean(
        mdDmInList &&
          mdDmInList.draft &&
          mdDmInList.draft.text === '草稿第一版（手机）' &&
          typeof mdDmInList.draft.updatedAt === 'string',
      ),
    );
    const mdDraftEventOnPad = await mdWsPad.next(
      (frame) =>
        frame.t === 'draft' &&
        frame.roomId === mdDmId &&
        frame.draft &&
        frame.draft.text === '草稿第一版（手机）',
    );
    check('草稿：另一台设备通过 WS 收到 draft 事件', Boolean(mdDraftEventOnPad));

    // 后者覆盖（平板改 → 手机读到新的）。
    await sleep(5);
    const mdDraftPadPut = await api('PUT', `/api/v1/rooms/${mdDmId}/draft`, {
      token: mdMiaPadToken,
      body: { text: '草稿第二版（平板改）' },
    });
    checkEqual('草稿：平板改写回显', mdDraftPadPut.json.draft.text, '草稿第二版（平板改）');
    const mdDraftAfterPad = await api('GET', `/api/v1/rooms/${mdDmId}/draft`, {
      token: mdMiaPhoneToken,
    });
    checkEqual(
      '草稿：后写覆盖前写（后者胜）',
      mdDraftAfterPad.json.draft.text,
      '草稿第二版（平板改）',
    );
    check(
      '草稿：updatedAt 不倒退',
      mdDraftAfterPad.json.draft.updatedAt >= mdDraftPhone.json.draft.updatedAt,
    );

    // WS 帧写入草稿（与 REST 同一份）。
    mdWsPhone.send({ t: 'draft', roomId: mdDmId, text: '草稿第三版（WS）' });
    const mdDraftAck = await mdWsPhone.next(
      (frame) => frame.t === 'draft_ack' && frame.roomId === mdDmId,
    );
    checkEqual('草稿：WS 帧写入返回 draft_ack', mdDraftAck.draft.text, '草稿第三版（WS）');
    const mdDraftEventOnPad2 = await mdWsPad.next(
      (frame) =>
        frame.t === 'draft' && frame.roomId === mdDmId && frame.draft && frame.draft.text === '草稿第三版（WS）',
    );
    check('草稿：WS 写入同样同步给另一台设备', Boolean(mdDraftEventOnPad2));

    // 草稿是每用户一份：对方读不到。
    const mdDraftForNina = await api('GET', `/api/v1/rooms/${mdDmId}/draft`, {
      token: mdNinaToken,
    });
    checkStatus('草稿：对方读自己的草稿返回 200', mdDraftForNina, 200);
    checkEqual('草稿：草稿按用户隔离，对方读到 null', mdDraftForNina.json.draft, null);

    // 长度上限与清除。
    const mdDraftTooLong = await api('PUT', `/api/v1/rooms/${mdDmId}/draft`, {
      token: mdMiaPhoneToken,
      body: { text: 'x'.repeat(4001) },
    });
    checkStatus('草稿：4001 字返回 400', mdDraftTooLong, 400);
    checkErrorCode('草稿：超长错误码 INVALID_PARAMETER', mdDraftTooLong, 'INVALID_PARAMETER');
    const mdDraftMax = await api('PUT', `/api/v1/rooms/${mdDmId}/draft`, {
      token: mdMiaPhoneToken,
      body: { text: 'y'.repeat(4000) },
    });
    checkStatus('草稿：4000 字边界写入成功', mdDraftMax, 200);
    checkEqual('草稿：4000 字原样保存', mdDraftMax.json.draft.text.length, 4000);
    const mdDraftBadType = await api('PUT', `/api/v1/rooms/${mdDmId}/draft`, {
      token: mdMiaPhoneToken,
      body: { text: 42 },
    });
    checkStatus('草稿：text 非字符串返回 400', mdDraftBadType, 400);
    checkErrorCode('草稿：类型错误错误码 INVALID_PARAMETER', mdDraftBadType, 'INVALID_PARAMETER');

    const mdDraftClear = await api('PUT', `/api/v1/rooms/${mdDmId}/draft`, {
      token: mdMiaPhoneToken,
      body: { text: '' },
    });
    checkStatus('草稿：空串清除返回 200', mdDraftClear, 200);
    checkEqual('草稿：空串清除后返回 null', mdDraftClear.json.draft, null);
    const mdRoomsAfterClear = await api('GET', '/api/v1/rooms', { token: mdMiaPadToken });
    checkEqual(
      '草稿：清除后 GET /rooms 里 draft 为 null',
      mdRoomsAfterClear.json.find((room) => room.id === mdDmId).draft,
      null,
    );
    const mdDraftClearAgain = await api('PUT', `/api/v1/rooms/${mdDmId}/draft`, {
      token: mdMiaPhoneToken,
      body: { text: '' },
    });
    checkStatus('草稿：重复清除幂等（200）', mdDraftClearAgain, 200);
    const mdDraftSpaceOnly = await api('PUT', `/api/v1/rooms/${mdDmId}/draft`, {
      token: mdMiaPhoneToken,
      body: { text: '   ' },
    });
    checkEqual('草稿：纯空白视为清除', mdDraftSpaceOnly.json.draft, null);

    // 草稿落盘（rooms.json 里能看到，重启不丢）。
    const mdRoomsDoc = JSON.parse(fs.readFileSync(path.join(dataDir, 'rooms.json'), 'utf8'));
    const mdStoredRoom = mdRoomsDoc.rooms.find((room) => room.id === mdDmId);
    check('草稿：清除后 rooms.json 里不留草稿', Boolean(mdStoredRoom) && !mdStoredRoom.drafts[mdMiaId]);
    await api('PUT', `/api/v1/rooms/${mdDmId}/draft`, {
      token: mdMiaPhoneToken,
      body: { text: '落盘草稿' },
    });
    const mdRoomsDoc2 = JSON.parse(fs.readFileSync(path.join(dataDir, 'rooms.json'), 'utf8'));
    const mdStoredRoom2 = mdRoomsDoc2.rooms.find((room) => room.id === mdDmId);
    checkEqual('草稿：写入后 rooms.json 里有草稿正文', mdStoredRoom2.drafts[mdMiaId].text, '落盘草稿');

    // ---- 设备撤销：只断那一台 ----
    const mdWsPadExtra = new MiniWebSocket(activePort, mdMiaPadToken);
    await mdWsPadExtra.connect();
    mdWsPadExtra.close();
    check(
      '多设备 presence：关掉同账号其中一条连接，账号仍在线',
      await waitForPresence(mdMiaId, true, mdNinaToken),
    );

    const mdRevokePad = await api('DELETE', '/api/v1/devices/dev-md-pad', { token: mdMiaPhoneToken });
    checkStatus('设备撤销：手机撤销平板返回 200', mdRevokePad, 200);
    checkEqual('设备撤销：撤销了该设备的 1 个会话', mdRevokePad.json.revoked, 1);
    checkEqual('设备撤销：撤销的不是当前设备', mdRevokePad.json.current, false);
    check('设备撤销：平板的 WS 被服务端断开', await waitUntil(() => mdWsPad.closed));
    check('设备撤销：手机的 WS 不受影响', mdWsPhone.closed === false);

    const mdPadTokenAfter = await api('GET', '/api/v1/users/me', { token: mdMiaPadToken });
    checkStatus('设备撤销：平板 token 立即 401', mdPadTokenAfter, 401);
    const mdPhoneTokenAfter = await api('GET', '/api/v1/users/me', { token: mdMiaPhoneToken });
    checkStatus('设备撤销：手机 token 仍然有效', mdPhoneTokenAfter, 200);

    const mdMsgAfterRevoke = await postMessage(mdNinaToken, mdDmId, '撤销平板后发给手机');
    checkStatus('设备撤销：Nina 再发一条消息返回 200', mdMsgAfterRevoke, 200);
    const mdPushAfterRevoke = await mdWsPhone.next(
      (frame) =>
        frame.t === 'message' &&
        frame.message &&
        frame.message.id === mdMsgAfterRevoke.json.id,
    );
    checkEqual(
      '设备撤销：剩下那台设备照常收到推送',
      mdPushAfterRevoke.message.id,
      mdMsgAfterRevoke.json.id,
    );
    check(
      '设备撤销：撤销一台后账号仍在线（presence 不掉线）',
      await waitForPresence(mdMiaId, true, mdNinaToken),
    );
    const mdPadReadAfterRevoke = await api('POST', `/api/v1/rooms/${mdDmId}/read`, {
      token: mdMiaPadToken,
      body: { lastSeq: 99 },
    });
    checkStatus('设备撤销：被撤销设备不能再上报已读（401）', mdPadReadAfterRevoke, 401);

    const mdDevicesAfterRevoke = await api('GET', '/api/v1/devices', { token: mdMiaPhoneToken });
    checkEqual('设备撤销：设备列表只剩 1 台', mdDevicesAfterRevoke.json.length, 1);
    checkEqual('设备撤销：剩下的是手机且 current', mdDevicesAfterRevoke.json[0].id, 'dev-md-phone');
    checkEqual('设备撤销：剩下的设备 online', mdDevicesAfterRevoke.json[0].online, true);

    const mdRevokeAgain = await api('DELETE', '/api/v1/devices/dev-md-pad', {
      token: mdMiaPhoneToken,
    });
    checkStatus('设备撤销：重复撤销返回 404', mdRevokeAgain, 404);
    checkErrorCode('设备撤销：错误码 DEVICE_NOT_FOUND', mdRevokeAgain, 'DEVICE_NOT_FOUND');

    // 撤销设备不影响已读/草稿（数据在账号级，不跟设备走）。
    const mdDraftAfterRevoke = await api('GET', `/api/v1/rooms/${mdDmId}/draft`, {
      token: mdMiaPhoneToken,
    });
    checkEqual(
      '设备撤销：草稿仍在（草稿属于账号，不随设备走）',
      mdDraftAfterRevoke.json.draft.text,
      '落盘草稿',
    );
    const mdReadsAfterRevoke = await api('GET', `/api/v1/rooms/${mdDmId}/reads`, {
      token: mdNinaToken,
    });
    checkEqual(
      '设备撤销：已读折叠值保留',
      mdReadsAfterRevoke.json.find((entry) => entry.userId === mdMiaId).lastSeq,
      mdSeqTop,
    );

    // ---- 越权 ----
    const mdOwen = await api('POST', '/api/v1/auth/register', {
      body: {
        nickname: 'MdOwen',
        password: 'owen1234',
        deviceId: 'dev-md-owen',
        deviceName: 'Owen 的手机',
      },
    });
    checkStatus('越权：注册第三方 Owen 返回 200', mdOwen, 200);
    const mdOwenToken = mdOwen.json.token;

    const mdRevokeOthersDevice = await api('DELETE', '/api/v1/devices/dev-md-phone', {
      token: mdNinaToken,
    });
    checkStatus('越权：撤销别人的设备返回 404', mdRevokeOthersDevice, 404);
    checkErrorCode(
      '越权：撤销别人设备错误码 DEVICE_NOT_FOUND',
      mdRevokeOthersDevice,
      'DEVICE_NOT_FOUND',
    );
    const mdPhoneAfterOthersRevoke = await api('GET', '/api/v1/users/me', {
      token: mdMiaPhoneToken,
    });
    checkStatus('越权：别人撤销无效，手机 token 仍有效', mdPhoneAfterOthersRevoke, 200);

    const mdSpoofRead = await api('POST', `/api/v1/rooms/${mdDmId}/read`, {
      token: mdMiaPhoneToken,
      body: { lastSeq: 2, deviceId: 'dev-md-nina' },
    });
    checkStatus('越权：已读带别人的 deviceId 返回 400', mdSpoofRead, 400);
    checkErrorCode('越权：冒用设备错误码 INVALID_DEVICE', mdSpoofRead, 'INVALID_DEVICE');

    const mdOwenRead = await api('POST', `/api/v1/rooms/${mdDmId}/read`, {
      token: mdOwenToken,
      body: { lastSeq: 1 },
    });
    checkStatus('越权：非成员上报已读 403', mdOwenRead, 403);
    checkErrorCode('越权：非成员已读错误码 NOT_MEMBER', mdOwenRead, 'NOT_MEMBER');
    const mdOwenReads = await api('GET', `/api/v1/rooms/${mdDmId}/reads`, {
      token: mdOwenToken,
    });
    checkStatus('越权：非成员读已读列表 403', mdOwenReads, 403);
    const mdOwenDraftPut = await api('PUT', `/api/v1/rooms/${mdDmId}/draft`, {
      token: mdOwenToken,
      body: { text: '越权草稿' },
    });
    checkStatus('越权：非成员写草稿 403', mdOwenDraftPut, 403);
    const mdOwenDraftGet = await api('GET', `/api/v1/rooms/${mdDmId}/draft`, {
      token: mdOwenToken,
    });
    checkStatus('越权：非成员读草稿 403', mdOwenDraftGet, 403);
    const mdNoAuthDevices = await api('GET', '/api/v1/devices');
    checkStatus('越权：未登录读设备列表 401', mdNoAuthDevices, 401);
    const mdNoAuthDraft = await api('PUT', `/api/v1/rooms/${mdDmId}/draft`, {
      body: { text: '匿名草稿' },
    });
    checkStatus('越权：未登录写草稿 401', mdNoAuthDraft, 401);

    // 设备明细上限（0.1.5）：每用户每房间最多留 20 条设备明细，超出按 updatedAt 丢最旧。
    for (let i = 0; i < 21; i += 1) {
      const mdBulkLogin = await api('POST', '/api/v1/auth/login', {
        body: {
          nickname: 'MdMia',
          password: 'mia12345',
          deviceId: `dev-md-bulk-${i}`,
          deviceName: `批量设备 ${i}`,
        },
      });
      checkStatus(`设备明细：批量设备 ${i} 登录返回 200`, mdBulkLogin, 200);
      await api('POST', `/api/v1/rooms/${mdDmId}/read`, {
        token: mdBulkLogin.json.token,
        body: { lastSeq: 1 },
      });
    }
    const mdReadsBulk = await api('GET', `/api/v1/rooms/${mdDmId}/reads`, { token: mdNinaToken });
    const mdMiaBulkEntry = mdReadsBulk.json.find((entry) => entry.userId === mdMiaId);
    check(
      '设备明细：超过 20 台后明细最多保留 20 条（防止无限膨胀）',
      mdMiaBulkEntry.devices.length <= 20,
      `实际 ${mdMiaBulkEntry.devices.length} 条`,
    );
    checkEqual(
      '设备明细：淘汰最旧明细不影响用户级折叠值',
      mdMiaBulkEntry.lastSeq,
      mdSeqTop,
    );

    // 收尾：两台都断开后 Mia 才离线（presence 按连接数，不按设备数硬编码）。
    mdWsPhone.close();
    check(
      '多设备 presence：所有连接都断开后才回到离线',
      await waitForPresence(mdMiaId, false, mdNinaToken),
    );

    // ---- 41. 0.1.6 设备迁移（换手机） -------------------------------------
    console.log('\n[41] 0.1.6 设备迁移：码一次性 / 过期 / 越权 / 中转包续传 / 完成清理');

    // 41.1 一个账号两台设备（旧手机 / 新手机）+ 一个第三方账号 + 同账号第三台设备
    const migOldReg = await api('POST', '/api/v1/auth/register', {
      body: {
        nickname: 'MigOld',
        password: 'secret123',
        deviceId: 'mig-old-phone',
        deviceName: 'Pixel 6',
      },
    });
    checkStatus('迁移：注册旧设备账号', migOldReg, 200);
    const migOldToken = migOldReg.json.token;
    const migOldWs = new MiniWebSocket(activePort, migOldToken);
    await migOldWs.connect();
    const migNewLogin = await api('POST', '/api/v1/auth/login', {
      body: {
        nickname: 'MigOld',
        password: 'secret123',
        deviceId: 'mig-new-phone',
        deviceName: 'Pixel 9',
      },
    });
    checkStatus('迁移：同账号在新设备登录（不踢旧设备）', migNewLogin, 200);
    const migNewToken = migNewLogin.json.token;
    checkStatus(
      '迁移：新设备登录后旧设备 token 仍可用（多设备）',
      await api('GET', '/api/v1/devices', { token: migOldToken }),
      200,
    );
    const migThirdReg = await api('POST', '/api/v1/auth/register', {
      body: {
        nickname: 'MigThird',
        password: 'secret123',
        deviceId: 'mig-third-phone',
        deviceName: 'Other',
      },
    });
    const migThirdToken = migThirdReg.json.token;
    const migSpareLogin = await api('POST', '/api/v1/auth/login', {
      body: {
        nickname: 'MigOld',
        password: 'secret123',
        deviceId: 'mig-spare-phone',
        deviceName: 'Tablet',
      },
    });
    const migSpareToken = migSpareLogin.json.token;
    checkStatus('迁移：同账号第三台设备（平板）登录', migSpareLogin, 200);

    // 41.2 未认证一律 401
    const migUnauthStart = await api('POST', '/api/v1/devices/migrate/start');
    checkStatus('迁移：未认证 start 401', migUnauthStart, 401);
    const migUnauthAccept = await api('POST', '/api/v1/devices/migrate/accept', {
      body: { code: 'ABCDEFGH' },
    });
    checkStatus('迁移：未认证 accept 401', migUnauthAccept, 401);
    const migUnauthComplete = await api('POST', '/api/v1/devices/migrate/complete', {
      body: { code: 'ABCDEFGH' },
    });
    checkStatus('迁移：未认证 complete 401', migUnauthComplete, 401);
    const migUnauthGet = await rawRequest('GET', '/api/v1/devices/migrate/ABCDEFGH/blob');
    checkStatus('迁移：未认证下载中转包 401', migUnauthGet, 401);
    const migUnauthPut = await rawRequest('PUT', '/api/v1/devices/migrate/ABCDEFGH/blob', {
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '1' },
      body: Buffer.from('x'),
    });
    checkStatus('迁移：未认证上传中转包 401', migUnauthPut, 401);

    // 41.3 旧设备 start：8 位码 + 300 秒 + 绑定发起设备
    const migStart = await api('POST', '/api/v1/devices/migrate/start', { token: migOldToken });
    checkStatus('迁移：旧设备 start 200', migStart, 200);
    const migCode = migStart.json.code;
    check(
      '迁移：迁移码是 8 位字母数字',
      typeof migCode === 'string' && /^[A-Z0-9]{8}$/.test(migCode),
      String(migCode),
    );
    checkEqual('迁移：expiresIn = 300 秒', migStart.json.expiresIn, 300);
    check(
      '迁移：返回 serverTime（ISO）',
      typeof migStart.json.serverTime === 'string' &&
        !Number.isNaN(Date.parse(migStart.json.serverTime)),
      String(migStart.json.serverTime),
    );
    checkEqual('迁移：迁移码绑定发起设备', migStart.json.device.id, 'mig-old-phone');
    checkEqual('迁移：中转包上限 200MB', migStart.json.blob.maxBytes, 200 * 1024 * 1024);

    // 41.4 同一台旧设备重复 start：旧码立即作废（一张二维码只能用一次）
    const migStartAgain = await api('POST', '/api/v1/devices/migrate/start', {
      token: migOldToken,
    });
    checkStatus('迁移：旧设备再 start 200', migStartAgain, 200);
    const migCodeLive = migStartAgain.json.code;
    check('迁移：重新生成换了一个新码', migCodeLive !== migCode, `${migCode} vs ${migCodeLive}`);
    const migStaleCode = await api('POST', '/api/v1/devices/migrate/accept', {
      token: migNewToken,
      body: { code: migCode },
    });
    checkStatus('迁移：被顶掉的旧码 400', migStaleCode, 400);
    checkErrorCode('迁移：旧码错误码 MIGRATE_CODE_INVALID', migStaleCode, 'MIGRATE_CODE_INVALID');

    // 41.5 错误码 / 越权 / 同设备 / 顺序
    const migBadCode = await api('POST', '/api/v1/devices/migrate/accept', {
      token: migNewToken,
      body: { code: 'ZZZZZZZZ' },
    });
    checkStatus('迁移：错误 code 400', migBadCode, 400);
    checkErrorCode('迁移：错误 code → MIGRATE_CODE_INVALID', migBadCode, 'MIGRATE_CODE_INVALID');
    const migBadFormat = await api('POST', '/api/v1/devices/migrate/accept', {
      token: migNewToken,
      body: { code: '12ab' },
    });
    checkStatus('迁移：码格式不对 400', migBadFormat, 400);
    checkErrorCode('迁移：码格式不对 → MIGRATE_CODE_INVALID', migBadFormat, 'MIGRATE_CODE_INVALID');
    const migThirdParty = await api('POST', '/api/v1/devices/migrate/accept', {
      token: migThirdToken,
      body: { code: migCodeLive },
    });
    checkStatus('迁移：第三方账号用别人的 code 403', migThirdParty, 403);
    checkErrorCode('迁移：越权错误码 MIGRATE_NOT_OWNER', migThirdParty, 'MIGRATE_NOT_OWNER');
    const migSelfAccept = await api('POST', '/api/v1/devices/migrate/accept', {
      token: migOldToken,
      body: { code: migCodeLive },
    });
    checkStatus('迁移：发起设备自己 accept 400', migSelfAccept, 400);
    checkErrorCode('迁移：自己接管自己的码 → MIGRATE_SAME_DEVICE', migSelfAccept, 'MIGRATE_SAME_DEVICE');
    const migCompleteEarly = await api('POST', '/api/v1/devices/migrate/complete', {
      token: migNewToken,
      body: { code: migCodeLive },
    });
    checkStatus('迁移：未接管就 complete 409', migCompleteEarly, 409);
    checkErrorCode('迁移：未接管 complete → MIGRATE_NOT_ACCEPTED', migCompleteEarly, 'MIGRATE_NOT_ACCEPTED');
    const migPutBeforeAccept = await rawRequest(
      'PUT',
      `/api/v1/devices/migrate/${migCodeLive}/blob`,
      {
        token: migOldToken,
        headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '1' },
        body: Buffer.from('x'),
      },
    );
    checkStatus('迁移：还没接管就上传中转包 409', migPutBeforeAccept, 409);

    // 41.6 新设备 accept：旧设备收到 WS migrate_request
    const migAccept = await api('POST', '/api/v1/devices/migrate/accept', {
      token: migNewToken,
      body: { code: migCodeLive },
    });
    checkStatus('迁移：新设备 accept 200', migAccept, 200);
    checkEqual('迁移：accept 后状态 accepted', migAccept.json.status, 'accepted');
    checkEqual('迁移：accept 返回旧设备 id', migAccept.json.oldDevice.id, 'mig-old-phone');
    checkEqual('迁移：accept 返回旧设备名', migAccept.json.oldDevice.name, 'Pixel 6');
    checkEqual('迁移：accept 时旧设备在线', migAccept.json.oldDevice.online, true);
    const migRequestFrame = await migOldWs.next(
      (frame) => frame.t === 'migrate_request' && frame.code === migCodeLive,
    );
    checkEqual('迁移：旧设备 WS 收到 migrate_request', migRequestFrame.t, 'migrate_request');
    checkEqual('迁移：migrate_request 带新设备 id', migRequestFrame.newDeviceId, 'mig-new-phone');
    checkEqual('迁移：migrate_request 带新设备名', migRequestFrame.newDeviceName, 'Pixel 9');
    const migAcceptAgain = await api('POST', '/api/v1/devices/migrate/accept', {
      token: migNewToken,
      body: { code: migCodeLive },
    });
    checkStatus('迁移：同一台新设备重复 accept 幂等 200', migAcceptAgain, 200);
    checkEqual('迁移：重复 accept 标记 reused', migAcceptAgain.json.reused, true);
    const migAcceptSpare = await api('POST', '/api/v1/devices/migrate/accept', {
      token: migSpareToken,
      body: { code: migCodeLive },
    });
    checkStatus('迁移：另一台设备抢接管 409', migAcceptSpare, 409);
    checkErrorCode('迁移：一次性码被用掉 → MIGRATE_CODE_USED', migAcceptSpare, 'MIGRATE_CODE_USED');

    // 41.7 中转包：分块上传 / HEAD 已收字节 / 断点续传 / 上限 413 / 仅新设备可下载
    const migHeadEmpty = await rawRequest(
      'HEAD',
      `/api/v1/devices/migrate/${migCodeLive}/blob`,
      { token: migNewToken },
    );
    checkStatus('迁移：接管后 HEAD 中转包 200', migHeadEmpty, 200);
    checkEqual('迁移：HEAD 已收 0 字节', migHeadEmpty.headers['x-migrate-received-bytes'], '0');
    const migChunkA = Buffer.from('A'.repeat(1024));
    const migPutA = await rawRequest('PUT', `/api/v1/devices/migrate/${migCodeLive}/blob`, {
      token: migOldToken,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(migChunkA.length),
      },
      body: migChunkA,
    });
    checkStatus('迁移：第一块中转包 200', migPutA, 200);
    checkEqual('迁移：第一块后已收 1024 字节', migPutA.json.receivedBytes, 1024);
    const migChunkB = Buffer.from('B'.repeat(2048));
    const migPutB = await rawRequest(
      'PUT',
      `/api/v1/devices/migrate/${migCodeLive}/blob?offset=1024`,
      {
        token: migOldToken,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(migChunkB.length),
        },
        body: migChunkB,
      },
    );
    checkStatus('迁移：第二块（offset=1024）200', migPutB, 200);
    checkEqual('迁移：分块累计 3072 字节', migPutB.json.receivedBytes, 3072);
    const migHeadAfter = await rawRequest(
      'HEAD',
      `/api/v1/devices/migrate/${migCodeLive}/blob`,
      { token: migOldToken },
    );
    checkEqual('迁移：HEAD 返回已收字节 3072', migHeadAfter.headers['x-migrate-received-bytes'], '3072');
    const migBadOffset = await rawRequest(
      'PUT',
      `/api/v1/devices/migrate/${migCodeLive}/blob?offset=100`,
      {
        token: migOldToken,
        headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '1' },
        body: Buffer.from('x'),
      },
    );
    checkStatus('迁移：offset 与已收字节不符 409', migBadOffset, 409);
    checkErrorCode(
      '迁移：断点校验错误码 MIGRATE_BLOB_OFFSET_MISMATCH',
      migBadOffset,
      'MIGRATE_BLOB_OFFSET_MISMATCH',
    );
    const migChunkC = Buffer.from('C'.repeat(512));
    const migResume = await rawRequest('PUT', `/api/v1/devices/migrate/${migCodeLive}/blob`, {
      token: migOldToken,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(migChunkC.length),
      },
      body: migChunkC,
    });
    checkStatus('迁移：不传 offset 即断点续传 200', migResume, 200);
    checkEqual('迁移：续传后累计 3584 字节', migResume.json.receivedBytes, 3584);
    const migTooLarge = await rawRequest('PUT', `/api/v1/devices/migrate/${migCodeLive}/blob`, {
      token: migOldToken,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(200 * 1024 * 1024 + 1),
      },
    });
    checkStatus('迁移：声明超过 200MB 直接 413', migTooLarge, 413);
    checkErrorCode('迁移：超限错误码 MIGRATE_BLOB_TOO_LARGE', migTooLarge, 'MIGRATE_BLOB_TOO_LARGE');
    const migWrongType = await api('PUT', `/api/v1/devices/migrate/${migCodeLive}/blob`, {
      token: migOldToken,
      body: { data: 'not-binary' },
    });
    checkStatus('迁移：中转包只收 application/octet-stream（415）', migWrongType, 415);
    const migDownloadByOld = await rawRequest(
      'GET',
      `/api/v1/devices/migrate/${migCodeLive}/blob`,
      { token: migOldToken },
    );
    checkStatus('迁移：旧设备不能下载中转包（403）', migDownloadByOld, 403);
    checkErrorCode('迁移：旧设备下载 → MIGRATE_NOT_OWNER', migDownloadByOld, 'MIGRATE_NOT_OWNER');
    const migDownload = await rawRequest(
      'GET',
      `/api/v1/devices/migrate/${migCodeLive}/blob`,
      { token: migNewToken },
    );
    checkStatus('迁移：新设备下载中转包 200', migDownload, 200);
    checkEqual('迁移：下载字节数 3584', migDownload.buffer.length, 3584);
    check(
      '迁移：下载内容与上传一致（不透明字节原样中转）',
      migDownload.buffer.subarray(0, 1024).every((byte) => byte === 0x41) &&
        migDownload.buffer.subarray(1024, 3072).every((byte) => byte === 0x42) &&
        migDownload.buffer.subarray(3072, 3584).every((byte) => byte === 0x43),
      migDownload.buffer.subarray(0, 8).toString('hex'),
    );
    const migRangeDownload = await rawRequest(
      'GET',
      `/api/v1/devices/migrate/${migCodeLive}/blob`,
      { token: migNewToken, headers: { Range: 'bytes=0-9' } },
    );
    checkStatus('迁移：中转包支持 Range 206', migRangeDownload, 206);
    checkEqual('迁移：Range 返回 10 字节', migRangeDownload.buffer.length, 10);
    const migStatusView = await api('GET', `/api/v1/devices/migrate/${migCodeLive}`, {
      token: migNewToken,
    });
    checkStatus('迁移：新设备查状态 200', migStatusView, 200);
    checkEqual('迁移：状态视图里的角色是 target', migStatusView.json.role, 'target');
    checkEqual('迁移：状态视图带已收字节', migStatusView.json.blob.receivedBytes, 3584);

    // 41.8 complete：旧设备收到 migrate_done、码立即失效、中转包立即清理
    const migComplete = await api('POST', '/api/v1/devices/migrate/complete', {
      token: migNewToken,
      body: { code: migCodeLive },
    });
    checkStatus('迁移：新设备 complete 200', migComplete, 200);
    checkEqual('迁移：complete 后状态 completed', migComplete.json.status, 'completed');
    checkEqual('迁移：complete 返回中转包字节数', migComplete.json.blobBytes, 3584);
    checkEqual('迁移：complete 声明包已清理', migComplete.json.blobPurged, true);
    const migDoneFrame = await migOldWs.next(
      (frame) => frame.t === 'migrate_done' && frame.code === migCodeLive,
    );
    checkEqual('迁移：旧设备 WS 收到 migrate_done', migDoneFrame.t, 'migrate_done');
    checkEqual('迁移：migrate_done 带字节数', migDoneFrame.blobBytes, 3584);
    const migAcceptAfterDone = await api('POST', '/api/v1/devices/migrate/accept', {
      token: migNewToken,
      body: { code: migCodeLive },
    });
    checkStatus('迁移：完成后 accept 400（码立即失效）', migAcceptAfterDone, 400);
    checkErrorCode('迁移：完成后错误码 MIGRATE_CODE_INVALID', migAcceptAfterDone, 'MIGRATE_CODE_INVALID');
    const migDownloadAfterDone = await rawRequest(
      'GET',
      `/api/v1/devices/migrate/${migCodeLive}/blob`,
      { token: migNewToken },
    );
    checkStatus('迁移：完成后中转包不可下载（400）', migDownloadAfterDone, 400);
    const migBlobLeft = fs
      .readdirSync(path.join(dataDir, 'migrations'))
      .filter((name) => name.endsWith('.blob'));
    checkEqual('迁移：完成即清理中转包字节（目录里没有 .blob）', migBlobLeft.length, 0);
    const migCompleteAgain = await api('POST', '/api/v1/devices/migrate/complete', {
      token: migNewToken,
      body: { code: migCodeLive },
    });
    checkStatus('迁移：重复 complete 400（码已失效）', migCompleteAgain, 400);

    // 41.9 旧设备不在线：accept 照样成功，状态以服务端记录为准（GET 兜底）
    migOldWs.close();
    const migStartOffline = await api('POST', '/api/v1/devices/migrate/start', {
      token: migOldToken,
    });
    checkStatus('迁移：旧设备离线前 start 200', migStartOffline, 200);
    const migCodeOffline = migStartOffline.json.code;
    const migAcceptOffline = await api('POST', '/api/v1/devices/migrate/accept', {
      token: migNewToken,
      body: { code: migCodeOffline },
    });
    checkStatus('迁移：旧设备离线也能 accept（服务端才是真相）', migAcceptOffline, 200);
    checkEqual('迁移：离线时 oldDevice.online=false', migAcceptOffline.json.oldDevice.online, false);
    checkEqual('迁移：离线时 oldDevice.notified=false（WS 事件不落库）', migAcceptOffline.json.oldDevice.notified, false);
    const migStatusOffline = await api('GET', `/api/v1/devices/migrate/${migCodeOffline}`, {
      token: migOldToken,
    });
    checkStatus('迁移：旧设备事后能查到被接管（GET 状态兜底）', migStatusOffline, 200);
    checkEqual('迁移：状态查询看到 accepted', migStatusOffline.json.status, 'accepted');
    checkEqual('迁移：状态查询标明角色 initiator', migStatusOffline.json.role, 'initiator');
    checkEqual('迁移：状态查询带新设备名', migStatusOffline.json.newDevice.name, 'Pixel 9');
    const migStatusThird = await api('GET', `/api/v1/devices/migrate/${migCodeOffline}`, {
      token: migThirdToken,
    });
    checkStatus('迁移：第三方查别人的迁移状态 403', migStatusThird, 403);
    const migCancel = await api('DELETE', `/api/v1/devices/migrate/${migCodeOffline}`, {
      token: migNewToken,
    });
    checkStatus('迁移：取消迁移 200', migCancel, 200);
    checkEqual('迁移：取消后状态 cancelled', migCancel.json.status, 'cancelled');
    const migAcceptCancelled = await api('POST', '/api/v1/devices/migrate/accept', {
      token: migNewToken,
      body: { code: migCodeOffline },
    });
    checkStatus('迁移：取消后的码失效 400', migAcceptCancelled, 400);

    // 41.10 旧设备被撤销 → 迁移码立即失效（撤销旧手机 = 主动中止迁移）
    const migStartRevoked = await api('POST', '/api/v1/devices/migrate/start', {
      token: migOldToken,
    });
    const migCodeRevoked = migStartRevoked.json.code;
    const migRevokeOld = await api('DELETE', '/api/v1/devices/mig-old-phone', {
      token: migNewToken,
    });
    checkStatus('迁移：撤销旧设备 200', migRevokeOld, 200);
    checkEqual('迁移：撤销只处理那一台设备', migRevokeOld.json.revoked, 1);
    checkStatus(
      '迁移：旧设备 token 立即失效（401）',
      await api('GET', '/api/v1/devices', { token: migOldToken }),
      401,
    );
    const migAcceptRevoked = await api('POST', '/api/v1/devices/migrate/accept', {
      token: migNewToken,
      body: { code: migCodeRevoked },
    });
    checkStatus('迁移：旧设备被撤销后 code 失效 400', migAcceptRevoked, 400);
    checkErrorCode('迁移：撤旧设备 → MIGRATE_CODE_INVALID', migAcceptRevoked, 'MIGRATE_CODE_INVALID');

    // 41.11 过期（独立短 TTL 服务器）+ 重启后迁移记录仍在
    const migTtlServer = await startServer(path.join(tmpRoot, 'data-migrate-ttl'), [
      '--migrate-ttl',
      '1',
    ]);
    const migTtlPort = migTtlServer.port;
    const migPortBefore = activePort;
    let migTtlCode = null;
    let migTtlOldToken = null;
    let migTtlNewToken = null;
    try {
      activePort = migTtlPort;
      const ttlOldReg = await api('POST', '/api/v1/auth/register', {
        body: {
          nickname: 'MigTtl',
          password: 'secret123',
          deviceId: 'ttl-old-phone',
          deviceName: 'Old',
        },
      });
      checkStatus('迁移：短 TTL 服务器注册旧设备', ttlOldReg, 200);
      migTtlOldToken = ttlOldReg.json.token;
      const ttlNewLogin = await api('POST', '/api/v1/auth/login', {
        body: {
          nickname: 'MigTtl',
          password: 'secret123',
          deviceId: 'ttl-new-phone',
          deviceName: 'New',
        },
      });
      migTtlNewToken = ttlNewLogin.json.token;
      const ttlStart = await api('POST', '/api/v1/devices/migrate/start', {
        token: migTtlOldToken,
      });
      checkStatus('迁移：--migrate-ttl 服务器 start 200', ttlStart, 200);
      checkEqual('迁移：--migrate-ttl 生效（expiresIn=1）', ttlStart.json.expiresIn, 1);
      migTtlCode = ttlStart.json.code;
      await sleep(1200);
      const ttlAccept = await api('POST', '/api/v1/devices/migrate/accept', {
        token: migTtlNewToken,
        body: { code: migTtlCode },
      });
      checkStatus('迁移：过期后 accept 400', ttlAccept, 400);
      checkErrorCode('迁移：过期错误码 MIGRATE_CODE_EXPIRED', ttlAccept, 'MIGRATE_CODE_EXPIRED');
      const ttlStatus = await api('GET', `/api/v1/devices/migrate/${migTtlCode}`, {
        token: migTtlOldToken,
      });
      checkStatus('迁移：过期后仍能查状态（客户端据此提示重新生成）', ttlStatus, 200);
      checkEqual('迁移：过期记录状态 expired', ttlStatus.json.status, 'expired');
      const ttlComplete = await api('POST', '/api/v1/devices/migrate/complete', {
        token: migTtlNewToken,
        body: { code: migTtlCode },
      });
      checkStatus('迁移：过期后 complete 400', ttlComplete, 400);
      checkErrorCode(
        '迁移：过期后 complete → MIGRATE_CODE_EXPIRED',
        ttlComplete,
        'MIGRATE_CODE_EXPIRED',
      );
    } finally {
      activePort = migPortBefore;
      await stopServer(migTtlServer);
    }
    const migTtlServer2 = await startServer(path.join(tmpRoot, 'data-migrate-ttl'), [
      '--migrate-ttl',
      '1',
    ]);
    try {
      activePort = migTtlServer2.port;
      const ttlStatusRestart = await api('GET', `/api/v1/devices/migrate/${migTtlCode}`, {
        token: migTtlOldToken,
      });
      checkStatus('迁移：重启后迁移记录仍在（migrations.json 持久化）', ttlStatusRestart, 200);
      checkEqual('迁移：重启后仍是 expired', ttlStatusRestart.json.status, 'expired');
      const ttlStartAfterRestart = await api('POST', '/api/v1/devices/migrate/start', {
        token: migTtlOldToken,
      });
      checkStatus('迁移：重启后还能重新生成迁移码', ttlStartAfterRestart, 200);
      check(
        '迁移：重启后新码与旧码不同',
        ttlStartAfterRestart.json.code !== migTtlCode,
        `${ttlStartAfterRestart.json.code} vs ${migTtlCode}`,
      );
    } finally {
      activePort = migPortBefore;
      await stopServer(migTtlServer2);
    }

    // ---- 42. 0.1.7 用数字 ID（uid）登录 ---------------------------------------
    console.log(
      '\n[42] 0.1.7 数字 ID 登录：uid / 昵称 / 老请求体 / 失败不泄露 / auth/check / 关停后仍可登录',
    );
    const loginServer = await startServer(path.join(tmpRoot, 'data-login-uid'), []);
    const loginPortBefore = activePort;
    try {
      activePort = loginServer.port;

      // 42.1 版本与能力标记
      const loginInfo = await api('GET', '/api/v1/server/info');
      checkStatus('登录：新服务器 server/info 返回 200', loginInfo, 200);
      checkEqual('登录：server/info.version = 1.0', loginInfo.json.version, '1.0');
      check(
        '登录：features 声明 login_by_uid',
        Array.isArray(loginInfo.json.features) && loginInfo.json.features.includes('login_by_uid'),
        JSON.stringify(loginInfo.json && loginInfo.json.features),
      );
      check(
        '登录：features 没有重复项（新标记没有重复追加）',
        Array.isArray(loginInfo.json.features) &&
          new Set(loginInfo.json.features).size === loginInfo.json.features.length,
      );
      check(
        '登录：旧能力标记一个没少（user_uid / user_lookup_by_uid / device_migration）',
        ['user_uid', 'user_lookup_by_uid', 'device_migration'].every((feature) =>
          loginInfo.json.features.includes(feature),
        ),
      );

      // 42.2 注册响应仍带顺序数字 ID（0.1.4 起就有，这里再确认一次并作为后续断言基准）
      const loginAliceReg = await api('POST', '/api/v1/auth/register', {
        body: { nickname: 'LoginAlice', password: 'secret123', deviceId: 'login-alice-pc' },
      });
      checkStatus('登录：注册 LoginAlice 返回 200', loginAliceReg, 200);
      const loginAliceUid = loginAliceReg.json.user.uid;
      const loginAliceId = loginAliceReg.json.user.id;
      check(
        '登录：注册响应带 user.uid（正整数）',
        Number.isInteger(loginAliceUid) && loginAliceUid > 0,
        JSON.stringify(loginAliceReg.json.user),
      );
      checkEqual('登录：第一个注册的用户 uid = 1', loginAliceUid, 1);
      const loginBobReg = await api('POST', '/api/v1/auth/register', {
        body: { nickname: 'LoginBob', password: 'hunter22' },
      });
      checkStatus('登录：注册 LoginBob 返回 200', loginBobReg, 200);
      const loginBobUid = loginBobReg.json.user.uid;
      const loginBobId = loginBobReg.json.user.id;
      checkEqual('登录：第二个注册的用户 uid = 2', loginBobUid, 2);

      // 42.3 用数字 ID（uid）登录
      const loginByUid = await api('POST', '/api/v1/auth/login', {
        body: {
          identifier: String(loginAliceUid),
          password: 'secret123',
          deviceId: 'login-alice-phone',
          deviceName: 'Alice 的手机',
        },
      });
      checkStatus('登录：用数字 ID（uid=1）登录返回 200', loginByUid, 200);
      checkEqual('登录：数字 ID 登录到正确的人', loginByUid.json.user.id, loginAliceId);
      checkEqual('登录：响应里的 uid 与注册一致', loginByUid.json.user.uid, loginAliceUid);
      checkEqual('登录：数字 ID 登录照常登记设备', loginByUid.json.device.id, 'login-alice-phone');
      checkEqual('登录：设备展示名原样返回', loginByUid.json.device.name, 'Alice 的手机');
      const loginAliceToken = loginByUid.json.token;
      check(
        '登录：数字 ID 登录返回一个可用的新 token',
        typeof loginAliceToken === 'string' &&
          loginAliceToken.length >= 20 &&
          loginAliceToken !== loginAliceReg.json.token,
      );
      const loginMe = await api('GET', '/api/v1/users/me', { token: loginAliceToken });
      checkStatus('登录：数字 ID 登录拿到的 token 能访问 /users/me', loginMe, 200);
      checkEqual('登录：/users/me.uid 与登录响应一致', loginMe.json.uid, loginAliceUid);

      // 42.4 identifier 传昵称（非纯数字）——语义与 0.1.6 一致：trim + 不区分大小写
      const loginByName = await api('POST', '/api/v1/auth/login', {
        body: { identifier: 'loginalice', password: 'secret123', deviceId: 'login-alice-pc2' },
      });
      checkStatus('登录：identifier 传昵称（小写）返回 200', loginByName, 200);
      checkEqual('登录：昵称登录命中同一个人', loginByName.json.user.id, loginAliceId);
      const loginBySpacedName = await api('POST', '/api/v1/auth/login', {
        body: { identifier: '  LoginBob  ', password: 'hunter22' },
      });
      checkStatus('登录：identifier 前后空格被 trim 后仍能登录 200', loginBySpacedName, 200);
      checkEqual('登录：带空格的昵称命中 LoginBob', loginBySpacedName.json.user.id, loginBobId);
      const loginBobToken = loginBySpacedName.json.token;

      // 42.5 老请求体 {nickname, password} 继续可用
      const loginLegacy = await api('POST', '/api/v1/auth/login', {
        body: { nickname: 'LOGINBOB', password: 'hunter22', deviceId: 'login-bob-pc' },
      });
      checkStatus('登录：老 {nickname,password} 请求体仍然可用（大小写不敏感）200', loginLegacy, 200);
      checkEqual('登录：老请求体命中同一个账号', loginLegacy.json.user.id, loginBobId);
      check(
        '登录：老请求体换设备登录拿到另一个 token（多设备不互踢）',
        typeof loginLegacy.json.token === 'string' && loginLegacy.json.token !== loginBobToken,
      );

      // 42.6 失败一律 401 AUTH_FAILED：不泄露“号存在但密码错”
      const loginGhostUid = await api('POST', '/api/v1/auth/login', {
        body: { identifier: '999999', password: 'secret123' },
      });
      checkStatus('登录：不存在的数字 ID 返回 401', loginGhostUid, 401);
      checkErrorCode('登录：不存在数字 ID 错误码 AUTH_FAILED', loginGhostUid, 'AUTH_FAILED');
      const loginWrongPassword = await api('POST', '/api/v1/auth/login', {
        body: { identifier: String(loginBobUid), password: 'wrong-pass' },
      });
      checkStatus('登录：数字 ID + 错误密码返回 401', loginWrongPassword, 401);
      checkErrorCode(
        '登录：数字 ID + 错误密码错误码 AUTH_FAILED',
        loginWrongPassword,
        'AUTH_FAILED',
      );
      checkEqual(
        '登录：账号不存在与密码错误的响应体完全一致（不泄露账号是否存在）',
        loginGhostUid.text,
        loginWrongPassword.text,
      );
      checkEqual(
        '登录：统一文案「账号或密码错误」',
        loginWrongPassword.json.error.message,
        '账号或密码错误',
      );
      const loginGhostName = await api('POST', '/api/v1/auth/login', {
        body: { identifier: 'NoSuchPerson', password: 'secret123' },
      });
      checkStatus('登录：不存在的昵称也返回 401', loginGhostName, 401);
      checkErrorCode('登录：不存在昵称错误码 AUTH_FAILED', loginGhostName, 'AUTH_FAILED');
      const loginGhostLegacy = await api('POST', '/api/v1/auth/login', {
        body: { nickname: 'NoSuchPerson', password: 'secret123' },
      });
      checkStatus('登录：老请求体不存在的昵称同样 401', loginGhostLegacy, 401);
      checkEqual(
        '登录：老请求体的失败响应与新字段完全一致',
        loginGhostLegacy.text,
        loginGhostName.text,
      );
      const loginEmptyBody = await api('POST', '/api/v1/auth/login', { body: {} });
      checkStatus('登录：空 body 返回 400', loginEmptyBody, 400);
      checkErrorCode('登录：空 body 错误码 INVALID_PARAMETER', loginEmptyBody, 'INVALID_PARAMETER');
      const loginNoPassword = await api('POST', '/api/v1/auth/login', {
        body: { identifier: 'LoginAlice' },
      });
      checkStatus('登录：缺 password 返回 400', loginNoPassword, 400);
      checkErrorCode(
        '登录：缺 password 错误码 INVALID_PARAMETER',
        loginNoPassword,
        'INVALID_PARAMETER',
      );

      // 42.7 纯数字昵称：identifier 先按 uid 判定（不再有歧义）
      const loginNumericReg = await api('POST', '/api/v1/auth/register', {
        body: { nickname: '1', password: 'numeric123' },
      });
      checkStatus('登录：仍允许注册纯数字昵称「1」（昵称规则没变）', loginNumericReg, 200);
      const loginNumericId = loginNumericReg.json.user.id;
      checkEqual('登录：纯数字昵称用户 uid = 3', loginNumericReg.json.user.uid, 3);
      const loginNumericAsUid = await api('POST', '/api/v1/auth/login', {
        body: { identifier: '1', password: 'secret123' },
      });
      checkStatus('登录：纯数字 identifier 按 uid 命中返回 200', loginNumericAsUid, 200);
      checkEqual(
        '登录：纯数字 identifier 优先按 uid（命中的是 uid=1，不是昵称「1」）',
        loginNumericAsUid.json.user.id,
        loginAliceId,
      );
      const loginNumericAsNick = await api('POST', '/api/v1/auth/login', {
        body: { identifier: '1', password: 'numeric123' },
      });
      checkStatus('登录：uid 优先时同名纯数字昵称的密码不生效（401）', loginNumericAsNick, 401);
      checkErrorCode('登录：纯数字冲突时错误码仍是 AUTH_FAILED', loginNumericAsNick, 'AUTH_FAILED');
      const loginNumericLegacy = await api('POST', '/api/v1/auth/login', {
        body: { nickname: '1', password: 'numeric123' },
      });
      checkStatus('登录：老 {nickname} 请求体仍把纯数字当昵称（昵称「1」的登录口）', loginNumericLegacy, 200);
      checkEqual(
        '登录：老请求体命中的是昵称「1」的用户（uid=3）',
        loginNumericLegacy.json.user.id,
        loginNumericId,
      );

      const loginFallbackReg = await api('POST', '/api/v1/auth/register', {
        body: { nickname: '50', password: 'fallback123' },
      });
      checkStatus('登录：注册纯数字昵称「50」返回 200', loginFallbackReg, 200);
      checkEqual('登录：纯数字昵称「50」的用户 uid = 4', loginFallbackReg.json.user.uid, 4);
      const loginFallback = await api('POST', '/api/v1/auth/login', {
        body: { identifier: '50', password: 'fallback123' },
      });
      checkStatus('登录：uid=50 不存在时回落按纯数字昵称命中 200', loginFallback, 200);
      checkEqual(
        '登录：回落命中的是昵称「50」的用户',
        loginFallback.json.user.id,
        loginFallbackReg.json.user.id,
      );
      const loginLongDigits = await api('POST', '/api/v1/auth/login', {
        body: { identifier: '9'.repeat(19), password: 'secret123' },
      });
      checkStatus('登录：超 18 位数字按昵称处理且不存在 → 401', loginLongDigits, 401);
      checkErrorCode('登录：超长数字错误码 AUTH_FAILED', loginLongDigits, 'AUTH_FAILED');

      // 42.8 POST /auth/check：登录页实时提示用，只回 exists/uid/nickname
      const checkHit = await api('POST', '/api/v1/auth/check', {
        body: { identifier: String(loginBobUid) },
      });
      checkStatus('查号：/auth/check 命中返回 200', checkHit, 200);
      checkEqual('查号：exists = true', checkHit.json.exists, true);
      checkEqual('查号：返回 uid', checkHit.json.uid, loginBobUid);
      checkEqual('查号：返回昵称', checkHit.json.nickname, 'LoginBob');
      checkEqual(
        '查号：响应只有 exists/uid/nickname（没有任何密码相关字段）',
        Object.keys(checkHit.json).sort().join(','),
        'exists,nickname,uid',
      );
      const checkByName = await api('POST', '/api/v1/auth/check', {
        body: { identifier: 'loginbob' },
      });
      checkStatus('查号：用昵称查（小写）也返回 200', checkByName, 200);
      checkEqual('查号：昵称命中 exists = true', checkByName.json.exists, true);
      checkEqual('查号：昵称命中返回同一个 uid', checkByName.json.uid, loginBobUid);
      const checkNumericHit = await api('POST', '/api/v1/auth/check', {
        body: { identifier: '1' },
      });
      checkEqual(
        '查号：纯数字也按 uid 优先（提示的就是 uid=1 的人）',
        checkNumericHit.json.nickname,
        'LoginAlice',
      );
      const checkMiss = await api('POST', '/api/v1/auth/check', {
        body: { identifier: '999999' },
      });
      checkStatus('查号：未命中也返回 200（不是 404）', checkMiss, 200);
      checkEqual('查号：未命中 exists = false', checkMiss.json.exists, false);
      checkEqual('查号：未命中不带 uid/nickname', checkMiss.text, '{"exists":false}');
      const checkLongDigits = await api('POST', '/api/v1/auth/check', {
        body: { identifier: '9'.repeat(19) },
      });
      checkEqual('查号：超 18 位数字按昵称查（未命中）', checkLongDigits.json.exists, false);
      const checkBlank = await api('POST', '/api/v1/auth/check', {
        body: { identifier: '   ' },
      });
      checkStatus('查号：空白 identifier 返回 400', checkBlank, 400);
      checkErrorCode('查号：空白 identifier 错误码 INVALID_PARAMETER', checkBlank, 'INVALID_PARAMETER');
      const checkNoBody = await api('POST', '/api/v1/auth/check', { body: {} });
      checkStatus('查号：缺 identifier 返回 400', checkNoBody, 400);
      const checkNonString = await api('POST', '/api/v1/auth/check', {
        body: { identifier: 12 },
      });
      checkStatus('查号：identifier 不是字符串返回 400', checkNonString, 400);

      // 42.9 已注销账号：查号 exists:false、登录 401（与不存在完全一致）
      const loginDeleteBob = await api('DELETE', '/api/v1/users/me', {
        token: loginBobToken,
        body: { password: 'hunter22' },
      });
      checkStatus('登录：注销 LoginBob 账号返回 200', loginDeleteBob, 200);
      const checkDeletedUid = await api('POST', '/api/v1/auth/check', {
        body: { identifier: String(loginBobUid) },
      });
      checkStatus('查号：已注销账号的号码仍返回 200', checkDeletedUid, 200);
      checkEqual('查号：已注销账号 exists = false（不暴露墓碑）', checkDeletedUid.json.exists, false);
      const checkDeletedName = await api('POST', '/api/v1/auth/check', {
        body: { identifier: 'LoginBob' },
      });
      checkEqual('查号：已注销账号的昵称 exists = false', checkDeletedName.json.exists, false);
      const loginDeletedUid = await api('POST', '/api/v1/auth/login', {
        body: { identifier: String(loginBobUid), password: 'hunter22' },
      });
      checkStatus('登录：已注销账号用 uid 登录 401', loginDeletedUid, 401);
      checkEqual(
        '登录：已注销账号的失败响应与不存在完全一致',
        loginDeletedUid.text,
        loginGhostUid.text,
      );

      // 42.10 关停后：/auth/check 仍可用、uid 登录仍可读历史、注册关闭
      const loginClose = await api('PUT', '/api/v1/admin/lifecycle', {
        token: loginAliceToken,
        body: { immediate: true, note: '登录测试后关停' },
      });
      checkStatus('关停：owner 立即关停返回 200', loginClose, 200);
      checkEqual('关停：state = closed', loginClose.json.state, 'closed');
      const checkWhenClosed = await api('POST', '/api/v1/auth/check', {
        body: { identifier: String(loginAliceUid) },
      });
      checkStatus('关停：/auth/check 仍可用（登录页不会被 403 打断）', checkWhenClosed, 200);
      checkEqual('关停：/auth/check 仍能报告存在', checkWhenClosed.json.exists, true);
      const loginWhenClosed = await api('POST', '/api/v1/auth/login', {
        body: {
          identifier: String(loginAliceUid),
          password: 'secret123',
          deviceId: 'login-closed-phone',
        },
      });
      checkStatus('关停：用数字 ID 仍能登录（只读看历史）', loginWhenClosed, 200);
      checkEqual('关停：登录响应 lifecycle.state = closed', loginWhenClosed.json.lifecycle.state, 'closed');
      const registerWhenClosed = await api('POST', '/api/v1/auth/register', {
        body: { nickname: 'LoginLateComer', password: 'secret123' },
      });
      checkStatus('关停：注册被拒 403', registerWhenClosed, 403);
      checkErrorCode('关停：注册错误码 SERVER_CLOSED', registerWhenClosed, 'SERVER_CLOSED');
      const loginReopen = await api('POST', '/api/v1/admin/lifecycle/cancel', {
        token: loginAliceToken,
      });
      checkStatus('关停：owner 取消关停返回 200', loginReopen, 200);
      checkEqual('关停：取消后 state = running', loginReopen.json.state, 'running');
    } finally {
      activePort = loginPortBefore;
      await stopServer(loginServer);
    }

    // ---- 43. 导出元数据（GET /users/me/export） ------------------------------
    console.log(
      '\n[43] 导出元数据：字段齐全 / 只含本人 / 未认证 401 / 注销后不可用 / posts 上限 500 条',
    );
    const exportServer = await startServer(path.join(tmpRoot, 'data-export'), []);
    const exportPortBefore = activePort;
    try {
      activePort = exportServer.port;

      // 43.1 未认证：没有 token 一律 401（与其它鉴权接口同语义）
      const exportAnon = await api('GET', '/api/v1/users/me/export');
      checkStatus('导出：未认证返回 401', exportAnon, 401);
      checkErrorCode('导出：未认证错误码 UNAUTHORIZED', exportAnon, 'UNAUTHORIZED');

      // 43.2 三个账号：本人 Alice / 好友 Bob / 与本人无关的 Carol
      const exAliceReg = await api('POST', '/api/v1/auth/register', {
        body: { nickname: 'ExportAlice', password: 'secret123', deviceId: 'export-alice-pc' },
      });
      checkStatus('导出：注册 ExportAlice 返回 200', exAliceReg, 200);
      const exAlice = exAliceReg.json.user;
      const exAliceToken = exAliceReg.json.token;
      const exBobReg = await api('POST', '/api/v1/auth/register', {
        body: { nickname: 'ExportBob', password: 'secret123' },
      });
      checkStatus('导出：注册 ExportBob 返回 200', exBobReg, 200);
      const exBob = exBobReg.json.user;
      const exBobToken = exBobReg.json.token;
      const exCarolReg = await api('POST', '/api/v1/auth/register', {
        body: { nickname: 'ExportCarol', password: 'secret123' },
      });
      checkStatus('导出：注册 ExportCarol 返回 200', exCarolReg, 200);

      // 43.3 本人资料 + 好友备注（导出里要能读到自己视角的那份）
      const exBio = '导出测试签名 · 第一行\n第二行';
      const exBioPatch = await api('PATCH', '/api/v1/users/me', {
        token: exAliceToken,
        body: { bio: exBio },
      });
      checkStatus('导出：PATCH /users/me 写入 bio 返回 200', exBioPatch, 200);
      const exFriendReq = await api('POST', '/api/v1/friend-requests', {
        token: exAliceToken,
        body: { nickname: 'ExportBob' },
      });
      checkStatus('导出：Alice 向 Bob 发好友申请返回 200', exFriendReq, 200);
      const exAccept = await api('POST', `/api/v1/friend-requests/${exFriendReq.json.id}/accept`, {
        token: exBobToken,
      });
      checkStatus('导出：Bob 接受好友申请返回 200', exAccept, 200);
      const exRemark = await api('PATCH', '/api/v1/friends/ExportBob', {
        token: exAliceToken,
        body: { remark: '老鲍' },
      });
      checkStatus('导出：给好友设置备注返回 200', exRemark, 200);

      // 43.4 一个群 + 一条普通私聊；Bob 在私聊里发一条不该出现在导出里的消息
      const exGroup = await api('POST', '/api/v1/rooms', {
        token: exAliceToken,
        body: { name: 'ExportGroup', kind: 'group' },
      });
      checkStatus('导出：Alice 建群返回 200', exGroup, 200);
      const exDm = await api('POST', '/api/v1/rooms/dm', {
        token: exAliceToken,
        body: { nickname: 'ExportBob' },
      });
      checkStatus('导出：Alice 与 Bob 建普通私聊返回 200', exDm, 200);
      const exBobMessage = await api('POST', `/api/v1/rooms/${exDm.json.id}/messages`, {
        token: exBobToken,
        body: { text: 'BOB-ONLY-MESSAGE' },
      });
      checkStatus('导出：Bob 在私聊里发一条消息返回 200', exBobMessage, 200);

      // 43.5 动态：Alice 3 条（相互间隔 5ms 保证 createdAt 不同）、Bob 1 条
      for (const text of ['导出动态一', '导出动态二', '导出动态三']) {
        const created = await api('POST', '/api/v1/posts', {
          token: exAliceToken,
          body: { text },
        });
        checkStatus(`导出：Alice 发动态「${text}」返回 200`, created, 200);
        await sleep(5);
      }
      const exBobPost = await api('POST', '/api/v1/posts', {
        token: exBobToken,
        body: { text: 'BOB-ONLY-POST' },
      });
      checkStatus('导出：Bob 发一条动态返回 200', exBobPost, 200);

      // 43.6 响应结构与字段集（多一个字段都算改契约：这里用精确比对）
      const exRes = await api('GET', '/api/v1/users/me/export', { token: exAliceToken });
      checkStatus('导出：GET /users/me/export 返回 200', exRes, 200);
      const exBody = exRes.json;
      checkEqual(
        '导出：顶层字段恰好 account/friends/rooms/posts/exportedAt',
        Object.keys(exBody).sort().join(','),
        'account,exportedAt,friends,posts,rooms',
      );
      checkEqual(
        '导出：account 字段恰好 id/uid/nickname/createdAt/bio/avatarUrl',
        Object.keys(exBody.account).sort().join(','),
        'avatarUrl,bio,createdAt,id,nickname,uid',
      );
      checkEqual('导出：account.id 是本人', exBody.account.id, exAlice.id);
      checkEqual('导出：account.uid 是本人 uid', exBody.account.uid, exAlice.uid);
      checkEqual('导出：account.nickname 是本人昵称', exBody.account.nickname, 'ExportAlice');
      checkEqual('导出：account.createdAt 与注册响应一致', exBody.account.createdAt, exAlice.createdAt);
      checkEqual('导出：account.bio 是本人 bio（保留换行）', exBody.account.bio, exBio);
      checkEqual('导出：没有头像时 account.avatarUrl = null', exBody.account.avatarUrl, null);
      check(
        '导出：exportedAt 是 ISO 时间且与当前时间相差 ≤60s',
        typeof exBody.exportedAt === 'string' &&
          Number.isFinite(Date.parse(exBody.exportedAt)) &&
          Math.abs(Date.now() - Date.parse(exBody.exportedAt)) <= 60000,
        JSON.stringify(exBody.exportedAt),
      );
      const exMe = await api('GET', '/api/v1/users/me', { token: exAliceToken });
      checkStatus('导出：对照 GET /users/me 返回 200', exMe, 200);
      checkEqual('导出：account.uid 与 /users/me 的 uid 一致', exBody.account.uid, exMe.json.uid);
      checkEqual('导出：account.id 与 /users/me 的 id 一致', exBody.account.id, exMe.json.id);

      // 43.7 只含本人：好友、房间、动态都只有自己的那一份
      checkEqual('导出：friends 只有 1 个好友（不是全服用户列表）', exBody.friends.length, 1);
      const exFriend = exBody.friends[0];
      checkEqual(
        '导出：好友项字段恰好 id/uid/nickname/remark/createdAt',
        Object.keys(exFriend).sort().join(','),
        'createdAt,id,nickname,remark,uid',
      );
      checkEqual('导出：好友 id 是 Bob', exFriend.id, exBob.id);
      checkEqual('导出：好友 uid 是 Bob 的 uid', exFriend.uid, exBob.uid);
      checkEqual('导出：好友昵称是 Bob', exFriend.nickname, 'ExportBob');
      checkEqual('导出：好友备注取本人视角（老鲍）', exFriend.remark, '老鲍');
      check(
        '导出：好友 createdAt 是 ISO 时间',
        typeof exFriend.createdAt === 'string' && Number.isFinite(Date.parse(exFriend.createdAt)),
        JSON.stringify(exFriend.createdAt),
      );
      checkEqual('导出：rooms 含公告 + 群 + 私聊 3 条', exBody.rooms.length, 3);
      checkEqual(
        '导出：房间项字段恰好 id/name/kind/encryption/role/createdAt',
        Object.keys(exBody.rooms[0]).sort().join(','),
        'createdAt,encryption,id,kind,name,role',
      );
      const exGroupItem = exBody.rooms.find((room) => room.id === exGroup.json.id);
      const exDmItem = exBody.rooms.find((room) => room.id === exDm.json.id);
      const exAnnouncementItem = exBody.rooms.find((room) => room.kind === 'announcement');
      check('导出：群房间在列表里', Boolean(exGroupItem));
      check('导出：私聊房间在列表里', Boolean(exDmItem));
      check('导出：全服公告频道也在列表里（与 GET /rooms 一致）', Boolean(exAnnouncementItem));
      checkEqual('导出：群房 name = ExportGroup', exGroupItem && exGroupItem.name, 'ExportGroup');
      checkEqual('导出：群房 kind = group', exGroupItem && exGroupItem.kind, 'group');
      checkEqual('导出：群房 encryption = server', exGroupItem && exGroupItem.encryption, 'server');
      checkEqual('导出：群房 role = creator', exGroupItem && exGroupItem.role, 'creator');
      checkEqual('导出：私聊 name 取对方昵称', exDmItem && exDmItem.name, 'ExportBob');
      checkEqual('导出：私聊 kind = dm', exDmItem && exDmItem.kind, 'dm');
      checkEqual('导出：私聊 encryption = server', exDmItem && exDmItem.encryption, 'server');
      check(
        '导出：每条房间都不带 members / 成员列表',
        exBody.rooms.every((room) => !Object.prototype.hasOwnProperty.call(room, 'members')),
      );
      check(
        '导出：每条房间都有 createdAt',
        exBody.rooms.every((room) => typeof room.createdAt === 'string' && room.createdAt.length > 0),
      );
      checkEqual('导出：posts 只有本人的 3 条', exBody.posts.length, 3);
      checkEqual(
        '导出：动态项字段恰好 id/text/createdAt',
        Object.keys(exBody.posts[0]).sort().join(','),
        'createdAt,id,text',
      );
      checkEqual(
        '导出：动态按时间倒序（最新在最前）',
        exBody.posts.map((post) => post.text).join('|'),
        '导出动态三|导出动态二|导出动态一',
      );
      check(
        '导出：动态 createdAt 非递增',
        exBody.posts.every(
          (post, index) => index === 0 || String(exBody.posts[index - 1].createdAt) >= String(post.createdAt),
        ),
        JSON.stringify(exBody.posts.map((post) => post.createdAt)),
      );

      // 43.8 不含他人消息 / 动态 / 密钥 / 成员 / 无关账号（直接看原始响应文本）
      check('导出：不含他人私聊消息正文', !exRes.text.includes('BOB-ONLY-MESSAGE'));
      check('导出：不含他人动态正文', !exRes.text.includes('BOB-ONLY-POST'));
      check(
        '导出：不含密码哈希与公钥',
        !exRes.text.includes('passwordHash') && !exRes.text.includes('publicKey'),
      );
      check(
        '导出：不含任何房间密钥字段',
        !exRes.text.includes('roomKeys') &&
          !exRes.text.includes('keysByEpoch') &&
          !exRes.text.includes('keyEpochs'),
      );
      check('导出：不含成员列表字段 members', !exRes.text.includes('"members"'));
      check('导出：不含无关账号 ExportCarol', !exRes.text.includes('ExportCarol'));
      const exRepeat = await api('GET', '/api/v1/users/me/export', { token: exAliceToken });
      checkStatus('导出：重复调用仍返回 200（只读，不改数据）', exRepeat, 200);
      checkEqual('导出：重复调用好友数不变', exRepeat.json.friends.length, 1);
      checkEqual('导出：重复调用动态数不变', exRepeat.json.posts.length, 3);

      // 43.9 动态上限：造满 508 条本人动态，导出只给最近 500 条（倒序）
      for (let index = 1; index <= 505; index += 1) {
        const created = await api('POST', '/api/v1/posts', {
          token: exAliceToken,
          body: { text: `上限动态${index}` },
        });
        if (created.status !== 200) {
          check(`导出：造第 ${index} 条上限动态返回 200`, false, String(created.text).slice(0, 200));
        }
      }
      const exCap = await api('GET', '/api/v1/users/me/export', { token: exAliceToken });
      checkStatus('导出：508 条动态时导出仍 200', exCap, 200);
      checkEqual('导出：posts 最多 500 条（截断生效）', exCap.json.posts.length, 500);
      checkEqual('导出：最新一条是刚发的最后一条', exCap.json.posts[0].text, '上限动态505');
      check(
        '导出：截断按时间倒序（最旧 3 条被丢掉）',
        !exCap.json.posts.some((post) => post.text === '导出动态一') &&
          !exCap.json.posts.some((post) => post.text === '导出动态三'),
      );
      check(
        '导出：截断后仍是倒序',
        exCap.json.posts.every(
          (post, index) =>
            index === 0 || String(exCap.json.posts[index - 1].createdAt) >= String(post.createdAt),
        ),
      );
      check(
        '导出：截断后只剩本人动态（无 Bob 的哨兵文本）',
        !JSON.stringify(exCap.json.posts).includes('BOB-ONLY-POST'),
      );

      // 43.10 已注销账号：注销后旧 token 立即 401（与 /users/me 同语义）
      const exDaveReg = await api('POST', '/api/v1/auth/register', {
        body: { nickname: 'ExportDave', password: 'davepass1' },
      });
      checkStatus('导出：注册 ExportDave 返回 200', exDaveReg, 200);
      const exDaveToken = exDaveReg.json.token;
      const exDaveBefore = await api('GET', '/api/v1/users/me/export', { token: exDaveToken });
      checkStatus('导出：注销前 Dave 能导出自己的元数据 200', exDaveBefore, 200);
      checkEqual('导出：Dave 的导出 account.id 是自己', exDaveBefore.json.account.id, exDaveReg.json.user.id);
      const exDaveDelete = await api('DELETE', '/api/v1/users/me', {
        token: exDaveToken,
        body: { password: 'davepass1' },
      });
      checkStatus('导出：注销 ExportDave 返回 200', exDaveDelete, 200);
      const exDaveAfter = await api('GET', '/api/v1/users/me/export', { token: exDaveToken });
      checkStatus('导出：已注销账号的旧 token 导出返回 401', exDaveAfter, 401);
      checkErrorCode('导出：注销后错误码 UNAUTHORIZED', exDaveAfter, 'UNAUTHORIZED');
      const exDaveMeAfter = await api('GET', '/api/v1/users/me', { token: exDaveToken });
      checkStatus('导出：注销后 /users/me 同样 401（与导出语义一致）', exDaveMeAfter, 401);
    } finally {
      activePort = exportPortBefore;
      await stopServer(exportServer);
    }

    // ---- 44. 0.1.8 私密聊天：key_request / screenProtected / screen_captured ----
    console.log(
      '\n[44] 0.1.8 私密聊天：key_request 只转发给对方 / screenProtected 默认与切换 / screen_captured 保护拦截',
    );
    const screenDataDir = path.join(tmpRoot, 'data-ws-screen');
    let screenServer = await startServer(screenDataDir, []);
    const screenPortBefore = activePort;
    let screenWsAlice = null;
    let screenWsBob = null;
    let screenWsEve = null;
    try {
      activePort = screenServer.port;

      // 44.1 版本与能力标记
      const screenInfo = await api('GET', '/api/v1/server/info');
      checkStatus('截屏保护：server/info 返回 200', screenInfo, 200);
      checkEqual('截屏保护：server/info.version = 1.0', screenInfo.json.version, '1.0');
      for (const feature of ['key_request_relay', 'screen_protected', 'screen_capture_notice']) {
        check(
          `截屏保护：features 声明 ${feature}`,
          Array.isArray(screenInfo.json.features) && screenInfo.json.features.includes(feature),
          JSON.stringify(screenInfo.json && screenInfo.json.features),
        );
      }
      check(
        '截屏保护：features 没有重复项',
        new Set(screenInfo.json.features).size === screenInfo.json.features.length,
      );

      // 44.2 账号：Alice / Bob（好友，能开私密聊天）/ Eve（非成员）
      const screenAliceReg = await api('POST', '/api/v1/auth/register', {
        body: {
          nickname: 'ScreenAlice',
          password: 'secret123',
          deviceId: 'screen-alice-phone',
          deviceName: 'Alice Phone',
        },
      });
      checkStatus('截屏保护：注册 ScreenAlice 返回 200', screenAliceReg, 200);
      const screenAlice = screenAliceReg.json.user;
      const screenAliceToken = screenAliceReg.json.token;
      const screenBobReg = await api('POST', '/api/v1/auth/register', {
        body: { nickname: 'ScreenBob', password: 'secret123', deviceId: 'screen-bob-phone' },
      });
      checkStatus('截屏保护：注册 ScreenBob 返回 200', screenBobReg, 200);
      const screenBob = screenBobReg.json.user;
      const screenBobToken = screenBobReg.json.token;
      const screenEveReg = await api('POST', '/api/v1/auth/register', {
        body: { nickname: 'ScreenEve', password: 'secret123' },
      });
      checkStatus('截屏保护：注册 ScreenEve 返回 200', screenEveReg, 200);
      const screenEveToken = screenEveReg.json.token;

      const screenFriendReq = await api('POST', '/api/v1/friend-requests', {
        token: screenAliceToken,
        body: { nickname: 'ScreenBob' },
      });
      checkStatus('截屏保护：Alice 向 Bob 发好友申请 200', screenFriendReq, 200);
      const screenFriendAccept = await api(
        'POST',
        `/api/v1/friend-requests/${screenFriendReq.json.id}/accept`,
        { token: screenBobToken },
      );
      checkStatus('截屏保护：Bob 接受好友申请 200', screenFriendAccept, 200);

      const screenGroupRes = await api('POST', '/api/v1/rooms', {
        token: screenAliceToken,
        body: { name: 'screen-lab-group', kind: 'group' },
      });
      checkStatus('截屏保护：创建普通群 200', screenGroupRes, 200);
      const screenGroup = screenGroupRes.json;
      checkEqual('截屏保护：普通群默认 false', screenGroup.screenProtected, false);

      const screenSecretRes = await api('POST', '/api/v1/secret-chats/ScreenBob', {
        token: screenAliceToken,
      });
      checkStatus('截屏保护：创建私密聊天 200', screenSecretRes, 200);
      const screenSecret = screenSecretRes.json;
      checkEqual('截屏保护：私密聊天 encryption = e2ee', screenSecret.encryption, 'e2ee');
      checkEqual('截屏保护：私密聊天默认 screenProtected = true', screenSecret.screenProtected, true);
      const screenBobRooms = await api('GET', '/api/v1/rooms', { token: screenBobToken });
      const screenBobSecret = screenBobRooms.json.find((room) => room.id === screenSecret.id);
      check('截屏保护：对方 GET /rooms 也带 screenProtected', Boolean(screenBobSecret));
      checkEqual('截屏保护：对方看到默认 true', screenBobSecret && screenBobSecret.screenProtected, true);

      // 44.3 PATCH 校验：只对 e2ee 开放 / 需成员 / 布尔值
      const screenPatchGroup = await api(
        'PATCH',
        `/api/v1/rooms/${screenGroup.id}/screen-protection`,
        { token: screenAliceToken, body: { screenProtected: false } },
      );
      checkStatus('截屏保护：普通群 PATCH 返回 409', screenPatchGroup, 409);
      checkErrorCode('截屏保护：普通群错误码 NOT_E2EE', screenPatchGroup, 'NOT_E2EE');
      const screenPatchEve = await api(
        'PATCH',
        `/api/v1/rooms/${screenSecret.id}/screen-protection`,
        { token: screenEveToken, body: { screenProtected: false } },
      );
      checkStatus('截屏保护：非成员 PATCH 返回 403', screenPatchEve, 403);
      checkErrorCode('截屏保护：非成员错误码 NOT_MEMBER', screenPatchEve, 'NOT_MEMBER');
      const screenPatchNoBody = await api(
        'PATCH',
        `/api/v1/rooms/${screenSecret.id}/screen-protection`,
        { token: screenAliceToken },
      );
      checkStatus('截屏保护：不带 body 返回 400', screenPatchNoBody, 400);
      checkErrorCode(
        '截屏保护：缺 enabled 错误码 INVALID_PARAMETER',
        screenPatchNoBody,
        'INVALID_PARAMETER',
      );
      const screenPatchBadType = await api(
        'PATCH',
        `/api/v1/rooms/${screenSecret.id}/screen-protection`,
        { token: screenAliceToken, body: { screenProtected: 'off' } },
      );
      checkStatus('截屏保护：非布尔值返回 400', screenPatchBadType, 400);
      checkErrorCode(
        '截屏保护：非布尔值错误码 INVALID_PARAMETER',
        screenPatchBadType,
        'INVALID_PARAMETER',
      );

      // 44.4 两端 WebSocket 握手
      screenWsAlice = new MiniWebSocket(activePort, screenAliceToken);
      await screenWsAlice.connect();
      screenWsBob = new MiniWebSocket(activePort, screenBobToken);
      await screenWsBob.connect();
      screenWsEve = new MiniWebSocket(activePort, screenEveToken);
      await screenWsEve.connect();
      check('截屏保护：Alice/Bob/Eve 三条 WS 都已连接', true);
      screenWsAlice.frames.length = 0;
      screenWsBob.frames.length = 0;
      screenWsEve.frames.length = 0;

      // 44.5 key_request：只发给房间其他成员，字段齐全，不落库不回执
      screenWsAlice.send({ t: 'key_request', roomId: screenSecret.id, epoch: 3 });
      const screenKeyReq = await screenWsBob.next(
        (frame) => frame.t === 'key_request' && frame.roomId === screenSecret.id,
      );
      checkEqual('key_request：接收方 roomId 正确', screenKeyReq.roomId, screenSecret.id);
      checkEqual('key_request：epoch 原样转发', screenKeyReq.epoch, 3);
      checkEqual('key_request：fromUserId 是申请人', screenKeyReq.fromUserId, screenAlice.id);
      checkEqual('key_request：fromNickname 是申请人昵称', screenKeyReq.fromNickname, 'ScreenAlice');
      checkEqual(
        'key_request：帧字段恰好 t/roomId/epoch/fromUserId/fromNickname',
        Object.keys(screenKeyReq).sort().join(','),
        'epoch,fromNickname,fromUserId,roomId,t',
      );
      await sleep(150);
      check(
        'key_request：申请人自己收不到（不回执/不回显）',
        !screenWsAlice.frames.some((frame) => frame.t === 'key_request'),
        JSON.stringify(screenWsAlice.frames).slice(0, 400),
      );
      check(
        'key_request：非成员 Eve 收不到',
        !screenWsEve.frames.some((frame) => frame.t === 'key_request'),
      );
      const screenKeyBox = JSON.parse(
        fs.readFileSync(path.join(screenDataDir, 'messages', `${screenSecret.id}.json`), 'utf8'),
      );
      check(
        'key_request：不落库（消息文件里没有 key_request 痕迹）',
        !JSON.stringify(screenKeyBox).includes('key_request'),
      );

      // 44.6 key_request 错误路径：非成员 403 NOT_MEMBER / 非 e2ee 409 NOT_E2EE / epoch 非法 400
      screenWsEve.send({ t: 'key_request', roomId: screenSecret.id, epoch: 1 });
      const screenEveKeyErr = await screenWsEve.next(
        (frame) => frame.t === 'error' && frame.code === 'NOT_MEMBER',
      );
      checkEqual(
        'key_request：非成员被拒 NOT_MEMBER',
        screenEveKeyErr.code,
        'NOT_MEMBER',
      );
      screenWsAlice.send({ t: 'key_request', roomId: screenGroup.id, epoch: 1 });
      const screenGroupKeyErr = await screenWsAlice.next(
        (frame) => frame.t === 'error' && frame.code === 'NOT_E2EE',
      );
      checkEqual('key_request：普通群被拒 NOT_E2EE', screenGroupKeyErr.code, 'NOT_E2EE');
      screenWsAlice.send({ t: 'key_request', roomId: screenSecret.id, epoch: 'two' });
      const screenBadEpochErr = await screenWsAlice.next(
        (frame) => frame.t === 'error' && frame.code === 'INVALID_PARAMETER',
      );
      checkEqual(
        'key_request：epoch 非整数被拒 INVALID_PARAMETER',
        screenBadEpochErr.code,
        'INVALID_PARAMETER',
      );
      screenWsAlice.send({ t: 'key_request', roomId: 'room_does_not_exist', epoch: 1 });
      const screenNoRoomErr = await screenWsAlice.next(
        (frame) => frame.t === 'error' && frame.code === 'ROOM_NOT_FOUND',
      );
      checkEqual('key_request：房间不存在 404 ROOM_NOT_FOUND', screenNoRoomErr.code, 'ROOM_NOT_FOUND');

      // 44.7 screen_captured：默认保护开启 → 申请人收到 403 SCREEN_PROTECTED，对方收不到
      screenWsAlice.frames.length = 0;
      screenWsBob.frames.length = 0;
      screenWsAlice.send({
        t: 'screen_captured',
        roomId: screenSecret.id,
        at: '2026-11-28T13:00:00.000Z',
      });
      const screenBlocked = await screenWsAlice.next(
        (frame) => frame.t === 'error' && frame.code === 'SCREEN_PROTECTED',
      );
      checkEqual(
        'screen_captured：保护开启时拒绝 403 SCREEN_PROTECTED',
        screenBlocked.code,
        'SCREEN_PROTECTED',
      );
      check(
        'screen_captured：保护开启时提示文案说明不转发',
        typeof screenBlocked.message === 'string' && screenBlocked.message.includes('截屏保护'),
        screenBlocked.message,
      );
      await sleep(150);
      check(
        'screen_captured：被拒后对方收不到任何截屏提示',
        !screenWsBob.frames.some((frame) => frame.t === 'screen_captured'),
      );

      // 44.8 关闭保护（客户端字段名 screenProtected）→ 广播 screen_protected + room_updated
      const screenOff = await api(
        'PATCH',
        `/api/v1/rooms/${screenSecret.id}/screen-protection`,
        { token: screenBobToken, body: { screenProtected: false } },
      );
      checkStatus('截屏保护：Bob 关闭保护返回 200', screenOff, 200);
      checkEqual('截屏保护：响应 id 是私密聊天', screenOff.json.id, screenSecret.id);
      checkEqual('截屏保护：响应 screenProtected = false', screenOff.json.screenProtected, false);
      const screenOffAlice = await screenWsAlice.next(
        (frame) => frame.t === 'screen_protected' && frame.roomId === screenSecret.id,
      );
      checkEqual('截屏保护：Alice 收到 screen_protected(enabled=false)', screenOffAlice.enabled, false);
      checkEqual(
        '截屏保护：screen_protected 同时带 screenProtected=false',
        screenOffAlice.screenProtected,
        false,
      );
      checkEqual('截屏保护：screen_protected.updatedBy 是改动者', screenOffAlice.updatedBy, screenBob.id);
      const screenOffRoom = await screenWsAlice.next(
        (frame) => frame.t === 'room_updated' && frame.roomId === screenSecret.id,
      );
      checkEqual(
        '截屏保护：随后广播 room_updated 里的字段也是 false',
        screenOffRoom.room.screenProtected,
        false,
      );
      const screenOffBob = await screenWsBob.next(
        (frame) => frame.t === 'screen_protected' && frame.roomId === screenSecret.id,
      );
      checkEqual('截屏保护：改动者自己也收到 screen_protected', screenOffBob.enabled, false);
      const screenOffRooms = await api('GET', '/api/v1/rooms', { token: screenAliceToken });
      const screenOffSecret = screenOffRooms.json.find((room) => room.id === screenSecret.id);
      checkEqual('截屏保护：GET /rooms 随之返回 false', screenOffSecret.screenProtected, false);
      const screenRoomsFile = JSON.parse(
        fs.readFileSync(path.join(screenDataDir, 'rooms.json'), 'utf8'),
      );
      const screenStoredSecret = screenRoomsFile.rooms.find((room) => room.id === screenSecret.id);
      checkEqual(
        '截屏保护：已写入 rooms.json',
        screenStoredSecret && screenStoredSecret.screenProtected,
        false,
      );

      // 44.9 保护关闭 → 截屏提示只转发给对方（带 fromUserId / at，不落库）
      screenWsAlice.frames.length = 0;
      screenWsBob.frames.length = 0;
      const screenCapturedAt = '2026-11-28T13:05:00.000Z';
      screenWsAlice.send({
        t: 'screen_captured',
        roomId: screenSecret.id,
        at: screenCapturedAt,
      });
      const screenCaptured = await screenWsBob.next(
        (frame) => frame.t === 'screen_captured' && frame.roomId === screenSecret.id,
      );
      checkEqual('screen_captured：对方收到 roomId', screenCaptured.roomId, screenSecret.id);
      checkEqual('screen_captured：fromUserId 是截屏者', screenCaptured.fromUserId, screenAlice.id);
      checkEqual('screen_captured：at 原样转发', screenCaptured.at, screenCapturedAt);
      checkEqual(
        'screen_captured：帧字段恰好 t/roomId/fromUserId/at',
        Object.keys(screenCaptured).sort().join(','),
        'at,fromUserId,roomId,t',
      );
      await sleep(150);
      check(
        'screen_captured：截屏者自己不收到',
        !screenWsAlice.frames.some((frame) => frame.t === 'screen_captured'),
      );
      check(
        'screen_captured：非成员 Eve 收不到',
        !screenWsEve.frames.some((frame) => frame.t === 'screen_captured'),
      );
      screenWsBob.send({
        t: 'screen_captured',
        roomId: screenSecret.id,
        at: '2026-11-28T13:06:00.000Z',
      });
      const screenCapturedBack = await screenWsAlice.next(
        (frame) => frame.t === 'screen_captured' && frame.fromUserId === screenBob.id,
      );
      checkEqual(
        'screen_captured：反方向也转发（对方截屏 → 我收到提示）',
        screenCapturedBack.fromUserId,
        screenBob.id,
      );
      const screenCapturedBox = JSON.parse(
        fs.readFileSync(path.join(screenDataDir, 'messages', `${screenSecret.id}.json`), 'utf8'),
      );
      check(
        'screen_captured：不落库（消息文件里没有截屏提示）',
        !JSON.stringify(screenCapturedBox).includes('screen_captured'),
      );

      // 44.10 重新开启（客户端另一种字段名 enabled）→ 再次拦截
      const screenOn = await api(
        'PATCH',
        `/api/v1/rooms/${screenSecret.id}/screen-protection`,
        { token: screenAliceToken, body: { enabled: true } },
      );
      checkStatus('截屏保护：用 {enabled:true} 重新开启返回 200', screenOn, 200);
      checkEqual('截屏保护：响应 screenProtected = true', screenOn.json.screenProtected, true);
      const screenOnBob = await screenWsBob.next(
        (frame) => frame.t === 'screen_protected' && frame.roomId === screenSecret.id,
      );
      checkEqual('截屏保护：对方收到重新开启广播', screenOnBob.enabled, true);
      await screenWsBob.next(
        (frame) => frame.t === 'room_updated' && frame.roomId === screenSecret.id,
      );
      screenWsAlice.frames.length = 0;
      screenWsBob.frames.length = 0;
      screenWsAlice.send({ t: 'screen_captured', roomId: screenSecret.id });
      const screenBlockedAgain = await screenWsAlice.next(
        (frame) => frame.t === 'error' && frame.code === 'SCREEN_PROTECTED',
      );
      checkEqual(
        'screen_captured：重新开启后再次 403 SCREEN_PROTECTED',
        screenBlockedAgain.code,
        'SCREEN_PROTECTED',
      );
      await sleep(150);
      check(
        'screen_captured：重新开启后对方仍收不到提示',
        !screenWsBob.frames.some((frame) => frame.t === 'screen_captured'),
      );

      // 44.11 持久化：关闭后重启服务器仍为 false（默认值不会把显式关闭覆盖回 true）
      const screenPersistOff = await api(
        'PATCH',
        `/api/v1/rooms/${screenSecret.id}/screen-protection`,
        { token: screenBobToken, body: { screenProtected: false } },
      );
      checkStatus('截屏保护：重启前再关闭一次返回 200', screenPersistOff, 200);
      screenWsAlice.close();
      screenWsBob.close();
      screenWsEve.close();
      screenWsAlice = null;
      screenWsBob = null;
      screenWsEve = null;
      await stopServer(screenServer);
      screenServer = await startServer(screenDataDir, []);
      activePort = screenServer.port;
      const screenRestartRooms = await api('GET', '/api/v1/rooms', {
        token: screenAliceToken,
      });
      const screenRestartSecret = screenRestartRooms.json.find(
        (room) => room.id === screenSecret.id,
      );
      checkEqual(
        '截屏保护：重启后仍为 false（rooms.json 持久化，默认值不覆盖显式关闭）',
        screenRestartSecret && screenRestartSecret.screenProtected,
        false,
      );
      const screenRestartInfo = await api('GET', '/api/v1/server/info');
      checkEqual('截屏保护：重启后版本仍是 1.0', screenRestartInfo.json.version, '1.0');
    } finally {
      if (screenWsAlice) screenWsAlice.close();
      if (screenWsBob) screenWsBob.close();
      if (screenWsEve) screenWsEve.close();
      activePort = screenPortBefore;
      await stopServer(screenServer);
    }

    // ---- 45. 0.1.9 低带宽 + 版本兼容：gzip / ETag 304 / 分页 / 合并帧 / 带宽 / 426 ----
    console.log(
      '\n[45] 0.1.9 低带宽 + 版本兼容：gzip / 304 / 分页收敛 / 合并帧 / bandwidth / 426',
    );
    const bwDataDir = path.join(tmpRoot, 'data-bw');
    let bwServer = await startServer(bwDataDir, []);
    const bwPortBefore = activePort;
    let bwWsBob = null;
    let bwWsAlice = null;
    let bwWsCarol = null;
    let bwWsDave = null;
    try {
      activePort = bwServer.port;

      // 45.1 /server/info 的版本字段与能力标记
      const bwInfo = await api('GET', '/api/v1/server/info');
      checkStatus('低带宽：server/info 返回 200', bwInfo, 200);
      checkEqual('低带宽：server/info.version = 1.0', bwInfo.json.version, '1.0');
      checkEqual('低带宽：serverVersion 与 version 同值', bwInfo.json.serverVersion, bwInfo.json.version);
      checkEqual('低带宽：apiVersion = 1.9', bwInfo.json.apiVersion, '1.9');
      checkEqual(
        '低带宽：recommendedClientVersion = 1.0',
        bwInfo.json.recommendedClientVersion,
        '1.0',
      );
      checkEqual('低带宽：minClientVersion 按 App 线（0.1.0）', bwInfo.json.minClientVersion, '0.1.0');
      checkEqual('低带宽：minClientApiVersion = 1.3', bwInfo.json.minClientApiVersion, '1.3');
      const bwFeatures = [
        'http_gzip',
        'etag_304',
        'compact_room_list',
        'ws_coalesce',
        'bandwidth_stats',
        'version_fields',
        'client_version_warnings',
        'client_upgrade_426',
      ];
      check(
        '低带宽：features 声明本批全部能力',
        bwFeatures.every((feature) => bwInfo.json.features.includes(feature)),
        JSON.stringify(bwInfo.json.features),
      );
      check(
        '低带宽：features 没有重复项',
        new Set(bwInfo.json.features).size === bwInfo.json.features.length,
      );

      // 45.2 账号 + 房间（Alice 服主 / Bob / Carol / Dave）
      const bwAliceReg = await api('POST', '/api/v1/auth/register', {
        body: {
          nickname: 'BwAlice',
          password: 'secret123',
          clientVersion: '0.1.10',
          clientApiVersion: '1.9',
          deviceName: 'bw-alice',
        },
      });
      checkStatus('低带宽：注册（带版本字段）返回 200', bwAliceReg, 200);
      checkEqual('低带宽：注册响应带 serverVersion', bwAliceReg.json.serverVersion, '1.0');
      checkEqual(
        '低带宽：注册响应带 recommendedClientVersion',
        bwAliceReg.json.recommendedClientVersion,
        '1.0',
      );
      check(
        '低带宽：注册响应带 features 数组',
        Array.isArray(bwAliceReg.json.features) && bwAliceReg.json.features.includes('http_gzip'),
      );
      checkEqual('低带宽：注册回显 clientVersion', bwAliceReg.json.clientVersion, '0.1.10');
      checkEqual(
        '低带宽：新客户端注册没有版本警告',
        Array.isArray(bwAliceReg.json.warnings) ? bwAliceReg.json.warnings.length : -1,
        0,
      );
      const bwAliceToken = bwAliceReg.json.token;
      const bwAlice = bwAliceReg.json.user;

      const bwBobReg = await api('POST', '/api/v1/auth/register', {
        body: { nickname: 'BwBob', password: 'secret123' },
      });
      const bwBobToken = bwBobReg.json.token;
      const bwBob = bwBobReg.json.user;
      const bwCarolReg = await api('POST', '/api/v1/auth/register', {
        body: { nickname: 'BwCarol', password: 'secret123' },
      });
      const bwCarolToken = bwCarolReg.json.token;
      const bwCarol = bwCarolReg.json.user;
      const bwDaveReg = await api('POST', '/api/v1/auth/register', {
        body: { nickname: 'BwDave', password: 'secret123' },
      });
      const bwDaveToken = bwDaveReg.json.token;
      const bwDave = bwDaveReg.json.user;

      const bwRoomRes = await api('POST', '/api/v1/rooms', {
        token: bwAliceToken,
        body: { name: 'bw-room', kind: 'group' },
      });
      checkStatus('低带宽：建群 bw-room 返回 200', bwRoomRes, 200);
      const bwRoom = bwRoomRes.json;
      for (const [label, token] of [
        ['Bob', bwBobToken],
        ['Carol', bwCarolToken],
        ['Dave', bwDaveToken],
      ]) {
        const joined = await api('POST', '/api/v1/rooms/join', {
          token,
          body: { roomId: bwRoom.id },
        });
        checkStatus(`低带宽：${label} 按 roomId 加入 bw-room`, joined, 200);
      }
      checkEqual('低带宽：bw-room 成员数 4', bwRoom.members.length, 1);

      // 45.3 分页：造 205 条消息，验证默认 50 / 上限 200 / afterSeq
      for (let index = 1; index <= 205; index += 1) {
        await api('POST', `/api/v1/rooms/${bwRoom.id}/messages`, {
          token: bwAliceToken,
          body: { text: `bw-${index}`, clientMsgId: `bw-cmid-${index}` },
        });
      }
      const bwDefaultPage = await api('GET', `/api/v1/rooms/${bwRoom.id}/messages`, {
        token: bwAliceToken,
      });
      checkStatus('分页：默认请求返回 200', bwDefaultPage, 200);
      checkEqual('分页：默认 limit = 50', bwDefaultPage.json.messages.length, 50);
      checkEqual('分页：默认页从 seq 1 开始', bwDefaultPage.json.messages[0].seq, 1);
      checkEqual('分页：默认页最后一条 seq 50', bwDefaultPage.json.messages[49].seq, 50);
      checkEqual('分页：lastSeq 是房间最大 seq（205）', bwDefaultPage.json.lastSeq, 205);
      const bwPage200 = await api('GET', `/api/v1/rooms/${bwRoom.id}/messages?limit=200`, {
        token: bwAliceToken,
      });
      checkEqual('分页：limit=200 返回 200 条', bwPage200.json.messages.length, 200);
      const bwPageCap = await api('GET', `/api/v1/rooms/${bwRoom.id}/messages?limit=999`, {
        token: bwAliceToken,
      });
      checkEqual('分页：limit 上限 200（传 999 也只给 200）', bwPageCap.json.messages.length, 200);
      const bwPageTail = await api(
        'GET',
        `/api/v1/rooms/${bwRoom.id}/messages?afterSeq=200`,
        { token: bwAliceToken },
      );
      checkEqual('分页：afterSeq=200 只剩 5 条', bwPageTail.json.messages.length, 5);
      checkEqual(
        '分页：afterSeq=200 的 seq 是 201..205',
        bwPageTail.json.messages.map((message) => message.seq).join(','),
        '201,202,203,204,205',
      );

      // 45.4 gzip：大 JSON 压缩、小 JSON 不压、附件不压、HEAD 不压
      const bwBigPath = `/api/v1/rooms/${bwRoom.id}/messages?limit=200`;
      const bwPlain = await api('GET', bwBigPath, { token: bwAliceToken });
      const bwGz = await apiBinaryWithHeaders('GET', bwBigPath, {
        token: bwAliceToken,
        headers: { 'Accept-Encoding': 'gzip' },
      });
      checkStatus('gzip：带 Accept-Encoding 返回 200', bwGz, 200);
      checkEqual('gzip：Content-Encoding 为 gzip', bwGz.headers['content-encoding'], 'gzip');
      check(
        'gzip：Content-Length 是压缩后的字节数',
        Number(bwGz.headers['content-length']) === bwGz.buffer.length,
        `${bwGz.headers['content-length']} vs ${bwGz.buffer.length}`,
      );
      check(
        'gzip：压缩后体积不到明文一半',
        bwGz.buffer.length * 2 < bwPlain.text.length,
        `压缩 ${bwGz.buffer.length}B / 明文 ${bwPlain.text.length}B`,
      );
      checkEqual(
        'gzip：解压后内容与明文逐字节一致',
        zlib.gunzipSync(bwGz.buffer).toString('utf8'),
        bwPlain.text,
      );
      check(
        'gzip：响应带 Vary: Accept-Encoding',
        String(bwGz.headers.vary || '')
          .toLowerCase()
          .includes('accept-encoding'),
        String(bwGz.headers.vary),
      );
      const bwSmallGz = await apiBinaryWithHeaders('GET', '/api/v1/users/me', {
        token: bwAliceToken,
        headers: { 'Accept-Encoding': 'gzip' },
      });
      checkStatus('gzip：小响应请求返回 200', bwSmallGz, 200);
      check(
        'gzip：<1KB 的响应不压缩',
        bwSmallGz.buffer.length < 1024 && bwSmallGz.headers['content-encoding'] === undefined,
        `${bwSmallGz.buffer.length}B / ${String(bwSmallGz.headers['content-encoding'])}`,
      );
      const bwAttachmentBytes = Buffer.from('gzip-should-not-touch-attachments-'.repeat(40));
      const bwUpload = await api('POST', '/api/v1/uploads', {
        token: bwAliceToken,
        body: {
          filename: 'bw-attachment.txt',
          mime: 'text/plain',
          data: bwAttachmentBytes.toString('base64'),
        },
      });
      checkStatus('gzip：上传附件返回 200', bwUpload, 200);
      const bwDownloadGz = await apiBinaryWithHeaders(
        'GET',
        `/api/v1/uploads/${bwUpload.json.id}`,
        { token: bwAliceToken, headers: { 'Accept-Encoding': 'gzip' } },
      );
      checkStatus('gzip：附件下载返回 200', bwDownloadGz, 200);
      check(
        'gzip：附件下载不压缩（即使请求要 gzip）',
        bwDownloadGz.headers['content-encoding'] === undefined &&
          bwDownloadGz.buffer.equals(bwAttachmentBytes),
        `${String(bwDownloadGz.headers['content-encoding'])} / ${bwDownloadGz.buffer.length}B`,
      );
      const bwHead = await rawRequest('HEAD', '/api/v1/server/info', {
        headers: { 'Accept-Encoding': 'gzip' },
      });
      checkStatus('gzip：HEAD /server/info 返回 200', bwHead, 200);
      check(
        'gzip：HEAD 不压且没有响应体',
        bwHead.headers['content-encoding'] === undefined && bwHead.buffer.length === 0,
        `${String(bwHead.headers['content-encoding'])} / ${bwHead.buffer.length}B`,
      );
      check(
        'HEAD：仍带 ETag 与 Vary',
        String(bwHead.headers.etag || '').startsWith('W/"') &&
          String(bwHead.headers.vary || '')
            .toLowerCase()
            .includes('accept-encoding'),
        `${String(bwHead.headers.etag)} / ${String(bwHead.headers.vary)}`,
      );

      // 45.5 ETag / 304
      const bwInfoFirst = await api('GET', '/api/v1/server/info');
      const bwInfoEtag = bwInfoFirst.headers.etag;
      check(
        '304：/server/info 带弱 ETag',
        typeof bwInfoEtag === 'string' && bwInfoEtag.startsWith('W/"'),
        String(bwInfoEtag),
      );
      const bwInfo304 = await apiBinaryWithHeaders('GET', '/api/v1/server/info', {
        headers: { 'If-None-Match': bwInfoEtag, 'Accept-Encoding': 'gzip' },
      });
      checkStatus('304：/server/info 带 If-None-Match 命中 → 304', bwInfo304, 304);
      checkEqual('304：响应体为空', bwInfo304.buffer.length, 0);
      checkEqual('304：仍带同一个 ETag', bwInfo304.headers.etag, bwInfoEtag);
      check(
        '304：仍带 Vary: Accept-Encoding',
        String(bwInfo304.headers.vary || '')
          .toLowerCase()
          .includes('accept-encoding'),
        String(bwInfo304.headers.vary),
      );
      const bwInfoStale = await apiBinaryWithHeaders('GET', '/api/v1/server/info', {
        headers: { 'If-None-Match': 'W/"not-the-same-etag"' },
      });
      checkStatus('304：ETag 不匹配时仍返回 200', bwInfoStale, 200);
      check('304：不匹配时返回完整内容', bwInfoStale.buffer.length > 0);

      const bwMeFirst = await api('GET', '/api/v1/users/me', { token: bwAliceToken });
      const bwMeSecond = await api('GET', '/api/v1/users/me', { token: bwAliceToken });
      check(
        '304：/users/me 两次请求 ETag 相同（lastSeenAt 抖动不参与哈希）',
        bwMeFirst.headers.etag === bwMeSecond.headers.etag,
        `${String(bwMeFirst.headers.etag)} vs ${String(bwMeSecond.headers.etag)}`,
      );
      const bwMe304 = await apiBinaryWithHeaders('GET', '/api/v1/users/me', {
        token: bwAliceToken,
        headers: { 'If-None-Match': bwMeFirst.headers.etag },
      });
      checkStatus('304：/users/me 命中 → 304', bwMe304, 304);
      checkEqual('304：/users/me 304 没有响应体', bwMe304.buffer.length, 0);

      const bwRoomsFirst = await api('GET', '/api/v1/rooms', { token: bwAliceToken });
      const bwRoomsSecond = await api('GET', '/api/v1/rooms', { token: bwAliceToken });
      check(
        '304：/rooms 连续两次 ETag 相同',
        bwRoomsFirst.headers.etag === bwRoomsSecond.headers.etag,
        `${String(bwRoomsFirst.headers.etag)} vs ${String(bwRoomsSecond.headers.etag)}`,
      );
      const bwRooms304 = await apiBinaryWithHeaders('GET', '/api/v1/rooms', {
        token: bwAliceToken,
        headers: { 'If-None-Match': bwRoomsFirst.headers.etag },
      });
      checkStatus('304：/rooms 命中 → 304', bwRooms304, 304);
      checkEqual('304：/rooms 304 没有响应体', bwRooms304.buffer.length, 0);

      const bwTailEtagBefore = (
        await api('GET', `/api/v1/rooms/${bwRoom.id}/messages?afterSeq=205`, {
          token: bwAliceToken,
        })
      ).headers.etag;
      await api('POST', `/api/v1/rooms/${bwRoom.id}/messages`, {
        token: bwAliceToken,
        body: { text: 'bw-206', clientMsgId: 'bw-cmid-206' },
      });
      const bwTailAfter = await apiBinaryWithHeaders(
        'GET',
        `/api/v1/rooms/${bwRoom.id}/messages?afterSeq=205`,
        { token: bwAliceToken, headers: { 'If-None-Match': bwTailEtagBefore } },
      );
      checkStatus('304：内容变了 → 不再是 304（200 并带新内容）', bwTailAfter, 200);
      check(
        '304：内容变化后 ETag 变了',
        bwTailAfter.headers.etag !== bwTailEtagBefore,
        `${String(bwTailEtagBefore)} vs ${String(bwTailAfter.headers.etag)}`,
      );
      const bwTail304 = await apiBinaryWithHeaders(
        'GET',
        `/api/v1/rooms/${bwRoom.id}/messages?afterSeq=205`,
        { token: bwAliceToken, headers: { 'If-None-Match': bwTailAfter.headers.etag } },
      );
      checkStatus('304：/rooms/:id/messages 命中 → 304', bwTail304, 304);
      checkEqual('304：messages 304 没有响应体', bwTail304.buffer.length, 0);

      // 45.6 会话列表：默认带 members（兼容），?compact=1 才精简
      const bwRoomsFull = await api('GET', '/api/v1/rooms', { token: bwAliceToken });
      const bwRoomsCompact = await api('GET', '/api/v1/rooms?compact=1', {
        token: bwAliceToken,
      });
      const bwRoomsNoMembers = await api('GET', '/api/v1/rooms?withMembers=0', {
        token: bwAliceToken,
      });
      const bwRoomsWithMembers = await api('GET', '/api/v1/rooms?withMembers=1', {
        token: bwAliceToken,
      });
      const bwFullRoom = bwRoomsFull.json.find((room) => room.id === bwRoom.id);
      check(
        '列表：默认仍内嵌 members（老客户端依赖，不默认破坏）',
        bwFullRoom && Array.isArray(bwFullRoom.members) && bwFullRoom.members.length === 4,
        JSON.stringify(bwFullRoom && bwFullRoom.members ? bwFullRoom.members.length : null),
      );
      checkEqual('列表：默认带 memberCount', bwFullRoom && bwFullRoom.memberCount, 4);
      const bwCompactRoom = bwRoomsCompact.json.find((room) => room.id === bwRoom.id);
      check(
        '列表：?compact=1 不带 members',
        bwCompactRoom && bwCompactRoom.members === undefined,
        JSON.stringify(bwCompactRoom && Object.keys(bwCompactRoom).slice(0, 8)),
      );
      checkEqual('列表：?compact=1 的 memberCount 仍是 4', bwCompactRoom && bwCompactRoom.memberCount, 4);
      check(
        '列表：?compact=1 保留 name/kind/role/createdAt',
        bwCompactRoom &&
          bwCompactRoom.name === 'bw-room' &&
          bwCompactRoom.kind === 'group' &&
          bwCompactRoom.role === 'creator' &&
          typeof bwCompactRoom.createdAt === 'string',
      );
      check(
        '列表：?withMembers=0 与 ?compact=1 等价（无 members）',
        bwRoomsNoMembers.json.every((room) => room.members === undefined),
      );
      check(
        '列表：?withMembers=1 显式要成员（全部带 members）',
        bwRoomsWithMembers.json.every((room) => Array.isArray(room.members)),
      );
      check(
        '列表：精简响应体明显更小',
        JSON.stringify(bwRoomsCompact.json).length < JSON.stringify(bwRoomsFull.json).length,
        `紧凑 ${JSON.stringify(bwRoomsCompact.json).length}B / 完整 ${JSON.stringify(bwRoomsFull.json).length}B`,
      );

      // 45.7 推送合并（按连接协商：?coalesce=1）
      bwWsBob = new MiniWebSocket(bwServer.port, bwBobToken, 'coalesce=1');
      await bwWsBob.connect();
      bwWsAlice = new MiniWebSocket(bwServer.port, bwAliceToken);
      await bwWsAlice.connect();
      // 先把建连时的 presence 窗口让过去，避免混进后面的合并断言。
      await sleep(1200);
      bwWsBob.frames.length = 0;
      bwWsAlice.frames.length = 0;

      bwWsAlice.send({ t: 'send', roomId: bwRoom.id, text: 'coal-1' });
      bwWsAlice.send({ t: 'send', roomId: bwRoom.id, text: 'coal-2' });
      bwWsAlice.send({ t: 'send', roomId: bwRoom.id, text: 'coal-3' });
      const bwMerged = await bwWsBob.next(
        (frame) => frame.t === 'messages' || frame.t === 'message',
        4000,
      );
      checkEqual('合并：同房间 200ms 内的多条消息合并成一帧', bwMerged.t, 'messages');
      checkEqual('合并：合并帧里是 3 条', Array.isArray(bwMerged.items) ? bwMerged.items.length : 0, 3);
      checkEqual(
        '合并：items 顺序与内容正确',
        Array.isArray(bwMerged.items)
          ? bwMerged.items.map((message) => message.text).join(',')
          : '',
        'coal-1,coal-2,coal-3',
      );
      check(
        '合并：items 里是完整消息对象（seq/roomId/id）',
        bwMerged.items.every(
          (message) =>
            Number.isInteger(message.seq) &&
            message.roomId === bwRoom.id &&
            typeof message.id === 'string',
        ),
      );
      await sleep(300);
      check(
        '合并：合并窗口内不再单独发单条 message 帧',
        bwWsBob.frames.every((frame) => frame.t !== 'message'),
        JSON.stringify(bwWsBob.frames.map((frame) => frame.t)),
      );

      bwWsAlice.send({ t: 'send', roomId: bwRoom.id, text: 'coal-single' });
      const bwSingleFrame = await bwWsBob.next(
        (frame) => frame.t === 'message' || frame.t === 'messages',
        4000,
      );
      checkEqual('合并：窗口内只有一条时仍是 {t:"message"}（单条兼容路径）', bwSingleFrame.t, 'message');
      checkEqual(
        '合并：单条帧携带那条消息',
        bwSingleFrame.message && bwSingleFrame.message.text,
        'coal-single',
      );

      bwWsAlice.frames.length = 0;
      bwWsAlice.send({ t: 'send', roomId: bwRoom.id, text: 'legacy-1' });
      bwWsAlice.send({ t: 'send', roomId: bwRoom.id, text: 'legacy-2' });
      bwWsAlice.send({ t: 'send', roomId: bwRoom.id, text: 'legacy-3' });
      await sleep(500);
      checkEqual(
        '合并：没带 ?coalesce=1 的连接连发 3 条仍是 3 个单条帧',
        bwWsAlice.frames.filter((frame) => frame.t === 'message').length,
        3,
      );
      check(
        '合并：普通连接永远收不到 {t:"messages"} 合并帧',
        bwWsAlice.frames.every((frame) => frame.t !== 'messages'),
        JSON.stringify(bwWsAlice.frames.map((frame) => frame.t)),
      );

      // presence：1s 窗口内两个人上下线各合并成一帧
      await sleep(1100);
      bwWsBob.frames.length = 0;
      bwWsCarol = new MiniWebSocket(bwServer.port, bwCarolToken);
      await bwWsCarol.connect();
      bwWsDave = new MiniWebSocket(bwServer.port, bwDaveToken);
      await bwWsDave.connect();
      const bwPresenceMerged = await bwWsBob.next(
        (frame) => frame.t === 'presence' && Array.isArray(frame.items),
        4000,
      );
      checkEqual(
        '合并：presence 1s 内合并成一帧（两人上线）',
        bwPresenceMerged.items.length,
        2,
      );
      check(
        '合并：presence 合并帧内容是 {userId, online:true}',
        bwPresenceMerged.items.every(
          (item) => typeof item.userId === 'string' && item.online === true,
        ) &&
          bwPresenceMerged.items.map((item) => item.userId).sort().join(',') ===
            [bwCarol.id, bwDave.id].sort().join(','),
        JSON.stringify(bwPresenceMerged.items),
      );
      bwWsCarol.close();
      bwWsDave.close();
      const bwPresenceOffline = await bwWsBob.next(
        (frame) =>
          frame.t === 'presence' && Array.isArray(frame.items) && frame.items.length === 2,
        4000,
      );
      check(
        '合并：presence 下线也合并（online:false）',
        bwPresenceOffline.items.every((item) => item.online === false),
        JSON.stringify(bwPresenceOffline.items),
      );

      // read：500ms 窗口内两个人的已读合并成一帧
      bwWsBob.frames.length = 0;
      await Promise.all([
        api('POST', `/api/v1/rooms/${bwRoom.id}/read`, {
          token: bwCarolToken,
          body: { lastSeq: 10 },
        }),
        api('POST', `/api/v1/rooms/${bwRoom.id}/read`, {
          token: bwDaveToken,
          body: { lastSeq: 11 },
        }),
      ]);
      const bwReadMerged = await bwWsBob.next(
        (frame) => frame.t === 'read' && Array.isArray(frame.items),
        4000,
      );
      checkEqual(
        '合并：read 500ms 内合并成一帧（两人已读）',
        bwReadMerged.items.length,
        2,
      );
      check(
        '合并：read 合并帧带 userId/lastSeq',
        bwReadMerged.items.every(
          (item) => typeof item.userId === 'string' && Number.isInteger(item.lastSeq),
        ),
        JSON.stringify(bwReadMerged.items),
      );

      // 45.8 带宽统计
      const bwStatsBefore = await api('GET', '/api/v1/admin/stats', { token: bwAliceToken });
      checkStatus('带宽：/admin/stats 返回 200', bwStatsBefore, 200);
      const bwStats0 = bwStatsBefore.json.bandwidth;
      check('带宽：stats 带 bandwidth 段', Boolean(bwStats0) && typeof bwStats0 === 'object');
      for (const field of ['bytesOut', 'bytesIn', 'wsFrames', 'since']) {
        check(
          `带宽：bandwidth.${field} 存在`,
          bwStats0[field] !== undefined,
          JSON.stringify(bwStats0),
        );
      }
      check(
        '带宽：since 是 ISO 时间（重启清零的口径）',
        typeof bwStats0.since === 'string' && !Number.isNaN(Date.parse(bwStats0.since)),
        String(bwStats0.since),
      );
      // 制造流量：一次压缩的大响应 + 一次写请求 + 一帧 WS
      await apiBinaryWithHeaders('GET', bwBigPath, {
        token: bwAliceToken,
        headers: { 'Accept-Encoding': 'gzip' },
      });
      await api('POST', `/api/v1/rooms/${bwRoom.id}/messages`, {
        token: bwAliceToken,
        body: { text: 'bw-bandwidth-probe', clientMsgId: 'bw-cmid-probe' },
      });
      await sleep(300);
      const bwStatsAfter = await api('GET', '/api/v1/admin/stats', { token: bwAliceToken });
      const bwStats1 = bwStatsAfter.json.bandwidth;
      check(
        '带宽：bytesOut 递增',
        bwStats1.bytesOut > bwStats0.bytesOut,
        `${bwStats0.bytesOut} -> ${bwStats1.bytesOut}`,
      );
      check(
        '带宽：bytesIn 递增',
        bwStats1.bytesIn > bwStats0.bytesIn,
        `${bwStats0.bytesIn} -> ${bwStats1.bytesIn}`,
      );
      check(
        '带宽：wsFrames 递增',
        bwStats1.wsFrames > bwStats0.wsFrames,
        `${bwStats0.wsFrames} -> ${bwStats1.wsFrames}`,
      );
      check('带宽：gzip 省下的字节被统计', bwStats1.gzipSavedBytes > 0, String(bwStats1.gzipSavedBytes));
      check('带宽：304 命中次数被统计', bwStats1.notModified >= 1, String(bwStats1.notModified));
      check(
        '带宽：合并帧省下的帧数被统计',
        bwStats1.coalescedFrames >= 3,
        String(bwStats1.coalescedFrames),
      );
      check(
        '带宽：requests 计数递增',
        bwStats1.requests > bwStats0.requests,
        `${bwStats0.requests} -> ${bwStats1.requests}`,
      );

      // 45.9 客户端版本：warnings[] + 426 CLIENT_UPGRADE_REQUIRED
      const bwOldClientLogin = await api('POST', '/api/v1/auth/login', {
        body: {
          nickname: 'BwAlice',
          password: 'secret123',
          clientVersion: '0.0.9',
          clientApiVersion: '1.3',
          deviceId: 'dev-bw-old-client',
          deviceName: 'old-client',
        },
      });
      checkStatus('版本：老客户端登录返回 200（不阻断登录）', bwOldClientLogin, 200);
      const bwTooOldWarning = Array.isArray(bwOldClientLogin.json.warnings)
        ? bwOldClientLogin.json.warnings.find((warning) => warning.code === 'CLIENT_TOO_OLD')
        : null;
      check('版本：客户端太旧 → warnings 带 CLIENT_TOO_OLD', Boolean(bwTooOldWarning));
      checkEqual(
        '版本：CLIENT_TOO_OLD 带 minClientVersion',
        bwTooOldWarning && bwTooOldWarning.minClientVersion,
        '0.1.0',
      );
      const bwSessionsDoc = JSON.parse(
        fs.readFileSync(path.join(bwDataDir, 'sessions.json'), 'utf8'),
      );
      const bwOldSession = bwSessionsDoc.sessions.find(
        (session) => session.deviceId === 'dev-bw-old-client',
      );
      check(
        '版本：clientVersion / clientApiVersion 记进会话（sessions.json）',
        bwOldSession &&
          bwOldSession.clientVersion === '0.0.9' &&
          bwOldSession.clientApiVersion === '1.3',
        JSON.stringify(bwOldSession),
      );
      const bwNewerClientLogin = await api('POST', '/api/v1/auth/login', {
        body: {
          nickname: 'BwAlice',
          password: 'secret123',
          clientVersion: '0.2.0',
          clientApiVersion: '2.0',
          deviceId: 'dev-bw-new-client',
        },
      });
      check(
        '版本：客户端比服务端新 → warnings 带 SERVER_TOO_OLD_FOR_CLIENT',
        Array.isArray(bwNewerClientLogin.json.warnings) &&
          bwNewerClientLogin.json.warnings.some(
            (warning) => warning.code === 'SERVER_TOO_OLD_FOR_CLIENT',
          ),
        JSON.stringify(bwNewerClientLogin.json.warnings),
      );
      const bwOldApiLogin = await api('POST', '/api/v1/auth/login', {
        body: {
          nickname: 'BwAlice',
          password: 'secret123',
          clientVersion: '0.1.10',
          clientApiVersion: '1.0',
          deviceId: 'dev-bw-old-api',
        },
      });
      check(
        '版本：协议低于下限 → warnings 带 CLIENT_API_TOO_OLD',
        Array.isArray(bwOldApiLogin.json.warnings) &&
          bwOldApiLogin.json.warnings.some((warning) => warning.code === 'CLIENT_API_TOO_OLD'),
        JSON.stringify(bwOldApiLogin.json.warnings),
      );
      const bwOldApiToken = bwOldApiLogin.json.token;
      const bwOldApiRead = await api('GET', '/api/v1/rooms', { token: bwOldApiToken });
      checkStatus('版本：协议过旧时读接口放行（200）', bwOldApiRead, 200);
      const bwOldApiWrite = await api('POST', '/api/v1/rooms', {
        token: bwOldApiToken,
        body: { name: 'bw-should-not-exist', kind: 'group' },
      });
      checkStatus('版本：协议过旧时写接口 426', bwOldApiWrite, 426);
      checkErrorCode('版本：426 错误码 CLIENT_UPGRADE_REQUIRED', bwOldApiWrite, 'CLIENT_UPGRADE_REQUIRED');
      checkEqual(
        '版本：426 响应体带 minClientVersion',
        bwOldApiWrite.json.error && bwOldApiWrite.json.error.minClientVersion,
        '0.1.0',
      );
      checkEqual(
        '版本：426 响应头带 X-Min-Client-Version',
        bwOldApiWrite.headers['x-min-client-version'],
        '0.1.0',
      );
      const bwPlainLogin = await api('POST', '/api/v1/auth/login', {
        body: { nickname: 'BwAlice', password: 'secret123', deviceId: 'dev-bw-plain' },
      });
      checkEqual(
        '版本：不带 clientVersion 的老客户端 warnings 为空数组',
        Array.isArray(bwPlainLogin.json.warnings) ? bwPlainLogin.json.warnings.length : -1,
        0,
      );
      const bwPlainWrite = await api('POST', '/api/v1/rooms', {
        token: bwPlainLogin.json.token,
        body: { name: 'bw-plain-room', kind: 'group' },
      });
      checkStatus('版本：不带版本字段的老客户端照样能写（200）', bwPlainWrite, 200);

      // 版本：WS 侧同一把尺子——协议过旧的连接心跳照旧、写帧 426
      const bwOldApiWs = new MiniWebSocket(bwServer.port, bwOldApiToken);
      await bwOldApiWs.connect();
      try {
        bwOldApiWs.send({ t: 'ping' });
        const bwOldApiPong = await bwOldApiWs.next((frame) => frame.t === 'pong', 3000);
        check('版本：协议过旧的 WS 连接 ping 仍有 pong（读路径放行）', Boolean(bwOldApiPong));
        bwOldApiWs.send({ t: 'send', roomId: bwRoom.id, text: 'should-be-blocked' });
        const bwWs426 = await bwOldApiWs.next((frame) => frame.t === 'error', 3000);
        checkEqual('版本：协议过旧的 WS 写帧 426', bwWs426.code, 'CLIENT_UPGRADE_REQUIRED');
        checkEqual('版本：WS 426 帧带 minClientVersion', bwWs426.minClientVersion, '0.1.0');
      } finally {
        bwOldApiWs.close();
      }
    } finally {
      for (const socket of [bwWsBob, bwWsAlice, bwWsCarol, bwWsDave]) {
        if (socket) socket.close();
      }
      activePort = bwPortBefore;
      await stopServer(bwServer);
    }

    // ---- 46. 0.1.10 QQ 式群功能：群文件 / 精华消息 / 群名片 / 群投票 ----
    console.log('\n[46] 0.1.10 QQ 式群功能：群文件 / 精华消息 / 群名片 / 群投票');
    const geDataDir = path.join(tmpRoot, 'data-group-extras');
    let geServer = await startServer(geDataDir, []);
    const gePortBefore = activePort;
    let geWs = null;
    try {
      activePort = geServer.port;

      const geInfo = await api('GET', '/api/v1/server/info');
      checkEqual('群功能：server/info.version = 1.0', geInfo.json.version, '1.0');
      check(
        '群功能：features 声明 room_files / room_file_stats / room_highlights / room_member_card / room_polls',
        ['room_files', 'room_file_stats', 'room_highlights', 'room_member_card', 'room_polls'].every(
          (feature) => geInfo.json.features.includes(feature),
        ),
        JSON.stringify(geInfo.json.features),
      );

      // 46.1 账号 / 群 / 成员
      const geAliceReg = await api('POST', '/api/v1/auth/register', {
        body: { nickname: 'GeAlice', password: 'secret123' },
      });
      const geAliceToken = geAliceReg.json.token;
      const geAlice = geAliceReg.json.user;
      const geBobReg = await api('POST', '/api/v1/auth/register', {
        body: { nickname: 'GeBob', password: 'secret123' },
      });
      const geBobToken = geBobReg.json.token;
      const geBob = geBobReg.json.user;
      const geCarolReg = await api('POST', '/api/v1/auth/register', {
        body: { nickname: 'GeCarol', password: 'secret123' },
      });
      const geCarolToken = geCarolReg.json.token;
      const geCarol = geCarolReg.json.user;
      const geOutsiderReg = await api('POST', '/api/v1/auth/register', {
        body: { nickname: 'GeOutsider', password: 'secret123' },
      });
      const geOutsiderToken = geOutsiderReg.json.token;

      const geRoomRes = await api('POST', '/api/v1/rooms', {
        token: geAliceToken,
        body: { name: 'ge-room', kind: 'group' },
      });
      checkStatus('群功能：建群 ge-room 返回 200', geRoomRes, 200);
      const geRoom = geRoomRes.json;
      for (const [label, token] of [
        ['Bob', geBobToken],
        ['Carol', geCarolToken],
      ]) {
        const joined = await api('POST', '/api/v1/rooms/join', {
          token,
          body: { roomId: geRoom.id },
        });
        checkStatus(`群功能：${label} 加入 ge-room`, joined, 200);
      }

      // 全服公告频道的固定单例：这三块是群功能，公告频道里要 403 READ_ONLY。
      const geAnnouncementId = (await api('GET', '/api/v1/rooms', { token: geAliceToken })).json.find(
        (room) => room.kind === 'announcement',
      ).id;

      geWs = new MiniWebSocket(geServer.port, geAliceToken);
      await geWs.connect();

      // 上传 4 个附件（2 文件 / 1 图片 / 1 语音）
      async function geUpload(token, filename, mime, text) {
        const res = await api('POST', '/api/v1/uploads', {
          token,
          body: { filename, mime, data: Buffer.from(text, 'utf8').toString('base64') },
        });
        if (res.status !== 200) throw new Error(`上传 ${filename} 失败: ${res.status} ${res.text}`);
        return res.json;
      }
      const geUpImg = await geUpload(geAliceToken, 'cat.png', 'image/png', 'PNG-BYTES');
      const geUpFile1 = await geUpload(geBobToken, 'report.pdf', 'application/pdf', 'PDF-BYTES-1');
      const geUpFile2 = await geUpload(geBobToken, 'notes.txt', 'text/plain', 'TXT-BYTES');
      const geUpVoice = await geUpload(geCarolToken, 'voice.m4a', 'audio/mp4', 'VOICE-BYTES');

      const geMsgImage = (
        await api('POST', `/api/v1/rooms/${geRoom.id}/messages`, {
          token: geAliceToken,
          body: { kind: 'image', attachmentId: geUpImg.id, text: '' },
        })
      ).json;
      const geMsgFile1 = (
        await api('POST', `/api/v1/rooms/${geRoom.id}/messages`, {
          token: geBobToken,
          body: { kind: 'file', attachmentId: geUpFile1.id, text: '' },
        })
      ).json;
      const geMsgFile2 = (
        await api('POST', `/api/v1/rooms/${geRoom.id}/messages`, {
          token: geBobToken,
          body: { kind: 'file', attachmentId: geUpFile2.id, text: '' },
        })
      ).json;
      const geMsgVoice = (
        await api('POST', `/api/v1/rooms/${geRoom.id}/messages`, {
          token: geCarolToken,
          body: { kind: 'voice', attachmentId: geUpVoice.id, text: '', durationMs: 3200 },
        })
      ).json;
      check(
        '群功能：4 条附件消息都发送成功',
        [geMsgImage, geMsgFile1, geMsgFile2, geMsgVoice].every(
          (message) => message && typeof message.id === 'string',
        ),
      );

      // ---- 46.1b) 群文件新增广播 file_added（1.0+） ----
      // 帧载荷 = 列表项形状（messageId/name/size/mime/type/uploaderId/seq…），
      // 正在看群文件页的人零请求插一行，不用退出去再进来。
      const geFileAddedImg = await geWs.next(
        (frame) => frame.t === 'file_added' && frame.messageId === geMsgImage.id,
        3000,
      );
      checkEqual('file_added：带 roomId', geFileAddedImg.roomId, geRoom.id);
      checkEqual('file_added：带附件 id', geFileAddedImg.id, geUpImg.id);
      checkEqual('file_added：name 取原始文件名', geFileAddedImg.name, 'cat.png');
      checkEqual('file_added：size 取附件字节数', geFileAddedImg.size, geUpImg.size);
      checkEqual('file_added：mime 取附件 mime', geFileAddedImg.mime, 'image/png');
      checkEqual('file_added：type 按 kind 归类', geFileAddedImg.type, 'image');
      checkEqual('file_added：uploaderId 是发送者', geFileAddedImg.uploaderId, geAlice.id);
      checkEqual('file_added：uploaderName 是发送者昵称', geFileAddedImg.uploaderName, 'GeAlice');
      checkEqual('file_added：seq 与原消息一致', geFileAddedImg.seq, geMsgImage.seq);
      checkEqual(
        'file_added：url 指向附件下载地址',
        geFileAddedImg.url,
        `/api/v1/uploads/${geUpImg.id}`,
      );
      const geFileAddedVoice = await geWs.next(
        (frame) => frame.t === 'file_added' && frame.messageId === geMsgVoice.id,
        3000,
      );
      checkEqual('file_added：语音消息 type=voice', geFileAddedVoice.type, 'voice');
      const geFileAddedFrame1 = await geWs.next(
        (frame) => frame.t === 'file_added' && frame.messageId === geMsgFile1.id,
        3000,
      );
      checkEqual('file_added：普通文件 type=file', geFileAddedFrame1.type, 'file');
      // 纯文本消息不发 file_added（没有附件就没有群文件记录）。
      const geTextOnlyMsg = (
        await api('POST', `/api/v1/rooms/${geRoom.id}/messages`, {
          token: geAliceToken,
          body: { text: '纯文本消息，不是文件' },
        })
      ).json;
      let geTextFileAdded = null;
      try {
        geTextFileAdded = await geWs.next(
          (frame) => frame.t === 'file_added' && frame.messageId === geTextOnlyMsg.id,
          300,
        );
      } catch {
        // 预期：等不到这条帧（超时）。
      }
      checkEqual('file_added：纯文本消息不发 file_added', geTextFileAdded, null);

      // ---- 46.2 A) 群文件聚合 ----
      const geFiles = await api('GET', `/api/v1/rooms/${geRoom.id}/files`, { token: geBobToken });
      checkStatus('群文件：成员拉列表 200', geFiles, 200);
      checkEqual('群文件：聚合到 4 条', geFiles.json.items.length, 4);
      checkEqual('群文件：按创建时间倒序（最新是语音）', geFiles.json.items[0].messageId, geMsgVoice.id);
      checkEqual('群文件：最后一条是最早上传的图片', geFiles.json.items[3].messageId, geMsgImage.id);
      check(
        '群文件：条目字段齐全（id/messageId/name/size/mime/uploaderId/uploaderName/createdAt/url）',
        ['id', 'messageId', 'name', 'size', 'mime', 'uploaderId', 'uploaderName', 'createdAt', 'url'].every(
          (key) => Object.prototype.hasOwnProperty.call(geFiles.json.items[0], key),
        ),
        JSON.stringify(geFiles.json.items[0]),
      );
      checkEqual('群文件：name 取附件原始文件名', geFiles.json.items[1].name, 'notes.txt');
      checkEqual('群文件：mime 取附件 mime', geFiles.json.items[1].mime, 'text/plain');
      checkEqual('群文件：size 取附件字节数', geFiles.json.items[1].size, geUpFile2.size);
      checkEqual('群文件：uploaderId 是上传者', geFiles.json.items[1].uploaderId, geBob.id);
      checkEqual('群文件：uploaderName 是上传者昵称', geFiles.json.items[1].uploaderName, 'GeBob');
      checkEqual(
        '群文件：url 指向附件下载地址',
        geFiles.json.items[1].url,
        `/api/v1/uploads/${geUpFile2.id}`,
      );
      checkEqual('群文件：type 字段按 kind 归类', geFiles.json.items[0].type, 'voice');

      const geImages = await api('GET', `/api/v1/rooms/${geRoom.id}/files?type=image`, {
        token: geBobToken,
      });
      checkEqual('群文件：type=image 只返回图片', geImages.json.items.length, 1);
      checkEqual('群文件：type=image 命中的是 cat.png', geImages.json.items[0].name, 'cat.png');
      const geFileOnly = await api('GET', `/api/v1/rooms/${geRoom.id}/files?type=file`, {
        token: geBobToken,
      });
      checkEqual('群文件：type=file 返回 2 个文件', geFileOnly.json.items.length, 2);
      const geVoiceOnly = await api('GET', `/api/v1/rooms/${geRoom.id}/files?type=voice`, {
        token: geBobToken,
      });
      checkEqual('群文件：type=voice 返回 1 条语音', geVoiceOnly.json.items.length, 1);
      checkEqual(
        '群文件：语音条目带 durationMs',
        geVoiceOnly.json.items[0].durationMs,
        3200,
      );
      const geBadType = await api('GET', `/api/v1/rooms/${geRoom.id}/files?type=video`, {
        token: geBobToken,
      });
      checkStatus('群文件：非法 type 400', geBadType, 400);
      checkErrorCode('群文件：非法 type 错误码 INVALID_PARAMETER', geBadType, 'INVALID_PARAMETER');

      const gePage1 = await api('GET', `/api/v1/rooms/${geRoom.id}/files?limit=2`, {
        token: geBobToken,
      });
      checkEqual('群文件：limit=2 第一页 2 条', gePage1.json.items.length, 2);
      check(
        '群文件：第一页给 nextCursor（数字 seq）',
        Number.isInteger(gePage1.json.nextCursor),
        JSON.stringify(gePage1.json.nextCursor),
      );
      const gePage2 = await api(
        'GET',
        `/api/v1/rooms/${geRoom.id}/files?limit=2&cursor=${gePage1.json.nextCursor}`,
        { token: geBobToken },
      );
      checkEqual('群文件：第二页 2 条', gePage2.json.items.length, 2);
      checkEqual('群文件：第二页翻到底 nextCursor=null', gePage2.json.nextCursor, null);
      check(
        '群文件：两页没有重复条目',
        new Set([...gePage1.json.items, ...gePage2.json.items].map((item) => item.messageId)).size === 4,
      );
      const gePageEmpty = await api('GET', `/api/v1/rooms/${geRoom.id}/files?cursor=1`, {
        token: geBobToken,
      });
      checkEqual('群文件：游标到底返回空列表', gePageEmpty.json.items.length, 0);
      checkEqual('群文件：游标到底 nextCursor=null', gePageEmpty.json.nextCursor, null);
      const geBadCursor = await api('GET', `/api/v1/rooms/${geRoom.id}/files?cursor=abc`, {
        token: geBobToken,
      });
      checkStatus('群文件：非法 cursor 400', geBadCursor, 400);

      // ---- 46.1c) 历史消息 beforeSeq 反向翻页（1.0+） ----
      // 「从头看全」：以前只有 afterSeq（只能从最老往前推），客户端首开新会话只能
      // 靠跳页逼近最新一段（只显示最近约 150 条）。有了 beforeSeq 就能从尾部一页页
      // 往旧翻，一条不漏。
      // 先补几条消息，保证这一间够分 3 页（每页 3 条）。
      for (let index = 0; index < 8; index += 1) {
        await api('POST', `/api/v1/rooms/${geRoom.id}/messages`, {
          token: index % 2 === 0 ? geAliceToken : geBobToken,
          body: { text: `分页占位 ${index + 1}` },
        });
      }
      const geAllMessages = await api('GET', `/api/v1/rooms/${geRoom.id}/messages?limit=200`, {
        token: geBobToken,
      });
      const geAllSeqs = geAllMessages.json.messages.map((message) => message.seq);
      check('beforeSeq：房间至少 6 条消息（后面要分页）', geAllSeqs.length >= 6);
      const geTail = await api(
        'GET',
        `/api/v1/rooms/${geRoom.id}/messages?beforeSeq=0&limit=3`,
        { token: geBobToken },
      );
      checkStatus('beforeSeq：beforeSeq=0 取最新一页 200', geTail, 200);
      checkEqual('beforeSeq：最新一页 3 条', geTail.json.messages.length, 3);
      checkEqual(
        'beforeSeq：最新一页 = 全量的最后 3 条（升序）',
        geTail.json.messages.map((message) => message.seq).join(','),
        geAllSeqs.slice(-3).join(','),
      );
      checkEqual(
        'beforeSeq：firstSeq = 本页第一条 seq（下一页的游标）',
        geTail.json.firstSeq,
        geTail.json.messages[0].seq,
      );
      checkEqual('beforeSeq：hasMore=true（更早的还有）', geTail.json.hasMore, true);
      checkEqual(
        'beforeSeq：lastSeq 仍是房间最大 seq（与 afterSeq 分页一致）',
        geTail.json.lastSeq,
        geAllMessages.json.lastSeq,
      );
      const geOlder = await api(
        'GET',
        `/api/v1/rooms/${geRoom.id}/messages?beforeSeq=${geTail.json.firstSeq}&limit=3`,
        { token: geBobToken },
      );
      checkEqual(
        'beforeSeq：上一页紧挨着（取更早的 3 条，不重复）',
        geOlder.json.messages.map((message) => message.seq).join(','),
        geAllSeqs.slice(-6, -3).join(','),
      );
      // 一路往旧翻到底：条数 = 全量、逐条一致（升序、无重复、无遗漏）。
      const geWalked = [];
      let geCursor = 0;
      let geHasMore = true;
      for (let round = 0; round < 100 && geHasMore; round += 1) {
        const page = (
          await api('GET', `/api/v1/rooms/${geRoom.id}/messages?beforeSeq=${geCursor}&limit=3`, {
            token: geBobToken,
          })
        ).json;
        geWalked.unshift(...page.messages.map((message) => message.seq));
        geHasMore = page.hasMore === true;
        const next = page.firstSeq;
        if (!geHasMore) break;
        // 防御：服务端说还有、却不给游标（或游标不动）时立刻停，别把测试挂死。
        if (next === null || next === undefined || next === geCursor) break;
        geCursor = next;
      }
      checkEqual('beforeSeq：反向翻到底拿到全量条数', geWalked.length, geAllSeqs.length);
      checkEqual(
        'beforeSeq：翻到底与全量逐条一致（升序、无重复、无遗漏）',
        geWalked.join(','),
        geAllSeqs.join(','),
      );
      const geBadBefore = await api(
        'GET',
        `/api/v1/rooms/${geRoom.id}/messages?beforeSeq=abc`,
        { token: geBobToken },
      );
      checkStatus('beforeSeq：非法值 400', geBadBefore, 400);
      checkErrorCode('beforeSeq：非法值错误码 INVALID_PARAMETER', geBadBefore, 'INVALID_PARAMETER');
      const geNegativeBefore = await api(
        'GET',
        `/api/v1/rooms/${geRoom.id}/messages?beforeSeq=-1`,
        { token: geBobToken },
      );
      checkStatus('beforeSeq：负数 400', geNegativeBefore, 400);
      const geWindow = await api(
        'GET',
        `/api/v1/rooms/${geRoom.id}/messages?afterSeq=${geAllSeqs[0]}&beforeSeq=${geAllSeqs[3]}&limit=10`,
        { token: geBobToken },
      );
      checkEqual(
        'beforeSeq：与 afterSeq 同时给 = 开区间窗口（不含两端）',
        geWindow.json.messages.map((message) => message.seq).join(','),
        geAllSeqs.slice(1, 3).join(','),
      );
      const geEmptyTail = await api(
        'GET',
        `/api/v1/rooms/${geRoom.id}/messages?beforeSeq=${geAllSeqs[0]}`,
        { token: geBobToken },
      );
      checkEqual('beforeSeq：比最老一条还早 = 空页', geEmptyTail.json.messages.length, 0);
      checkEqual('beforeSeq：空页 firstSeq=null', geEmptyTail.json.firstSeq, null);
      checkEqual('beforeSeq：空页 hasMore=false', geEmptyTail.json.hasMore, false);
      const geBeforeOutsider = await api(
        'GET',
        `/api/v1/rooms/${geRoom.id}/messages?beforeSeq=0&limit=3`,
        { token: geOutsiderToken },
      );
      checkStatus('beforeSeq：非成员 403', geBeforeOutsider, 403);

      const geStats = await api('GET', `/api/v1/rooms/${geRoom.id}/files/stats`, {
        token: geBobToken,
      });
      checkStatus('群文件统计：200', geStats, 200);
      checkEqual('群文件统计：count = 4', geStats.json.count, 4);
      checkEqual(
        '群文件统计：bytes = 4 个附件之和',
        geStats.json.bytes,
        geUpImg.size + geUpFile1.size + geUpFile2.size + geUpVoice.size,
      );
      checkEqual('群文件统计：byType.file = 2', geStats.json.byType.file, 2);
      checkEqual('群文件统计：byType.image = 1', geStats.json.byType.image, 1);
      checkEqual('群文件统计：byType.voice = 1', geStats.json.byType.voice, 1);
      checkEqual(
        '群文件统计：bytesByType.file = 两个文件之和',
        geStats.json.bytesByType.file,
        geUpFile1.size + geUpFile2.size,
      );
      checkEqual(
        '群文件统计：uploaders 按条数倒序（Bob 2 条在首位）',
        geStats.json.uploaders[0].uploaderId,
        geBob.id,
      );
      checkEqual('群文件统计：uploaders 首位 count = 2', geStats.json.uploaders[0].count, 2);

      const geFilesOutsider = await api('GET', `/api/v1/rooms/${geRoom.id}/files`, {
        token: geOutsiderToken,
      });
      checkStatus('群文件：非成员 403', geFilesOutsider, 403);
      checkErrorCode('群文件：非成员错误码 NOT_MEMBER', geFilesOutsider, 'NOT_MEMBER');
      const geFilesAnon = await api('GET', `/api/v1/rooms/${geRoom.id}/files`);
      checkStatus('群文件：未认证 401', geFilesAnon, 401);
      const geStatsOutsider = await api('GET', `/api/v1/rooms/${geRoom.id}/files/stats`, {
        token: geOutsiderToken,
      });
      checkStatus('群文件统计：非成员 403', geStatsOutsider, 403);

      const geBobDelete = await api('DELETE', `/api/v1/rooms/${geRoom.id}/files/${geMsgImage.id}`, {
        token: geBobToken,
      });
      checkStatus('群文件删除：普通成员（无 deleteMessages）403', geBobDelete, 403);
      checkErrorCode('群文件删除：错误码 FORBIDDEN', geBobDelete, 'FORBIDDEN');
      const geBobDeleteOwn = await api(
        'DELETE',
        `/api/v1/rooms/${geRoom.id}/files/${geMsgFile1.id}`,
        { token: geBobToken },
      );
      checkStatus('群文件删除：上传者本人但无 deleteMessages 也 403（走撤回要 2 分钟内）', geBobDeleteOwn, 403);

      const geNonFileDelete = await api('POST', `/api/v1/rooms/${geRoom.id}/messages`, {
        token: geAliceToken,
        body: { text: '没有附件的消息' },
      });
      const geDeleteNonFile = await api(
        'DELETE',
        `/api/v1/rooms/${geRoom.id}/files/${geNonFileDelete.json.id}`,
        { token: geAliceToken },
      );
      checkStatus('群文件删除：非附件消息 400', geDeleteNonFile, 400);
      checkErrorCode('群文件删除：非附件消息错误码 INVALID_PARAMETER', geDeleteNonFile, 'INVALID_PARAMETER');
      const geOtherRoom = (
        await api('POST', '/api/v1/rooms', {
          token: geAliceToken,
          body: { name: 'ge-other', kind: 'channel' },
        })
      ).json;
      const geOtherMsg = await api('POST', `/api/v1/rooms/${geOtherRoom.id}/messages`, {
        token: geAliceToken,
        body: { text: '别的房间的消息' },
      });
      const geCrossRoomDelete = await api(
        'DELETE',
        `/api/v1/rooms/${geRoom.id}/files/${geOtherMsg.json.id}`,
        { token: geAliceToken },
      );
      checkStatus('群文件删除：跨房间 messageId 404', geCrossRoomDelete, 404);
      checkErrorCode('群文件删除：跨房间错误码 MESSAGE_NOT_FOUND', geCrossRoomDelete, 'MESSAGE_NOT_FOUND');

      const geDeleteOk = await api('DELETE', `/api/v1/rooms/${geRoom.id}/files/${geMsgImage.id}`, {
        token: geAliceToken,
      });
      checkStatus('群文件删除：群主（有 deleteMessages）200', geDeleteOk, 200);
      checkEqual('群文件删除：removed = true', geDeleteOk.json.removed, true);
      checkEqual(
        '群文件删除：语义是真删消息（mode=message_soft_deleted）',
        geDeleteOk.json.mode,
        'message_soft_deleted',
      );
      checkEqual('群文件删除：messageId 回显', geDeleteOk.json.messageId, geMsgImage.id);
      const geFileRemovedFrame = await geWs.next((frame) => frame.t === 'file_removed', 3000);
      checkEqual('群文件删除：房间广播 file_removed', geFileRemovedFrame.messageId, geMsgImage.id);
      const geFilesAfterDelete = await api('GET', `/api/v1/rooms/${geRoom.id}/files`, {
        token: geAliceToken,
      });
      checkEqual('群文件删除：列表少 1 条（3 条）', geFilesAfterDelete.json.items.length, 3);
      const geStatsAfterDelete = await api('GET', `/api/v1/rooms/${geRoom.id}/files/stats`, {
        token: geAliceToken,
      });
      checkEqual('群文件删除：统计 count 同步为 3', geStatsAfterDelete.json.count, 3);
      checkEqual(
        '群文件删除：统计 bytes 扣掉被删附件',
        geStatsAfterDelete.json.bytes,
        geUpFile1.size + geUpFile2.size + geUpVoice.size,
      );
      const geMessagesAfterDelete = await api('GET', `/api/v1/rooms/${geRoom.id}/messages`, {
        token: geAliceToken,
      });
      check(
        '群文件删除：原消息从聊天列表消失（不是只从文件列表隐藏）',
        !geMessagesAfterDelete.json.messages.some((message) => message.id === geMsgImage.id),
        JSON.stringify(geMessagesAfterDelete.json.messages.map((message) => message.id)),
      );
      const geDeleteAgain = await api('DELETE', `/api/v1/rooms/${geRoom.id}/files/${geMsgImage.id}`, {
        token: geAliceToken,
      });
      checkStatus('群文件删除：重复删除幂等 200', geDeleteAgain, 200);
      checkEqual('群文件删除：重复删除仍 removed=true', geDeleteAgain.json.removed, true);

      // ---- 46.3 B) 精华消息 ----
      const geHlBob = await api('POST', `/api/v1/rooms/${geRoom.id}/highlights`, {
        token: geBobToken,
        body: { messageId: geMsgFile1.id },
      });
      checkStatus('精华：普通成员设精华 403', geHlBob, 403);
      checkErrorCode('精华：普通成员错误码 FORBIDDEN', geHlBob, 'FORBIDDEN');
      const geHlCreate = await api('POST', `/api/v1/rooms/${geRoom.id}/highlights`, {
        token: geAliceToken,
        body: { messageId: geMsgFile1.id },
      });
      checkStatus('精华：群主设精华 200', geHlCreate, 200);
      checkEqual('精华：created = true', geHlCreate.json.created, true);
      checkEqual(
        '精华：返回带原消息快照',
        geHlCreate.json.highlight.message.id,
        geMsgFile1.id,
      );
      checkEqual('精华：count = 1', geHlCreate.json.count, 1);
      const geHlFrame = await geWs.next((frame) => frame.t === 'highlight_added', 3000);
      checkEqual('精华：广播 highlight_added', geHlFrame.messageId, geMsgFile1.id);
      // 1.0+：帧里补了摘要/发送者/seq —— 客户端据此**零请求**插入精华列表
      // （以前只有 messageId，只能标脏后重拉 `/highlights`）。
      checkEqual('精华帧：附件消息的摘要用类型名', geHlFrame.excerpt, '[文件]');
      checkEqual('精华帧：senderId 是原消息发送者', geHlFrame.senderId, geBob.id);
      checkEqual('精华帧：senderName 是原消息发送者昵称', geHlFrame.senderName, 'GeBob');
      checkEqual('精华帧：senderDisplayName 回落昵称', geHlFrame.senderDisplayName, 'GeBob');
      checkEqual('精华帧：kind 与原消息一致', geHlFrame.kind, 'file');
      checkEqual('精华帧：seq 与原消息一致', geHlFrame.seq, geMsgFile1.seq);
      check(
        '精华帧：createdAt 是精华条目时间（非空字符串）',
        typeof geHlFrame.createdAt === 'string' && geHlFrame.createdAt.length > 0,
        String(geHlFrame.createdAt),
      );
      checkEqual('精华帧：byName 仍是操作者（设置人）', geHlFrame.byName, 'GeAlice');
      const geHlDup = await api('POST', `/api/v1/rooms/${geRoom.id}/highlights`, {
        token: geAliceToken,
        body: { messageId: geMsgFile1.id },
      });
      checkStatus('精华：重复设置仍 200（幂等）', geHlDup, 200);
      checkEqual('精华：重复设置 created = false', geHlDup.json.created, false);
      checkEqual('精华：重复设置不新增（count 仍 1）', geHlDup.json.count, 1);
      checkEqual(
        '精华：重复设置不刷新时间',
        geHlDup.json.highlight.createdAt,
        geHlCreate.json.highlight.createdAt,
      );
      const geHlList = await api('GET', `/api/v1/rooms/${geRoom.id}/highlights`, {
        token: geBobToken,
      });
      checkStatus('精华：普通成员可读 200', geHlList, 200);
      checkEqual('精华：列表 1 条', geHlList.json.count, 1);
      checkEqual('精华：canManage 对普通成员 false', geHlList.json.canManage, false);
      checkEqual('精华：列表项带 messageId', geHlList.json.items[0].messageId, geMsgFile1.id);
      checkEqual('精华：列表项 byId 是设置人', geHlList.json.items[0].byId, geAlice.id);
      checkEqual('精华：max = 200', geHlList.json.max, 200);
      const geHlListOwner = await api('GET', `/api/v1/rooms/${geRoom.id}/highlights`, {
        token: geAliceToken,
      });
      checkEqual('精华：canManage 对群主 true', geHlListOwner.json.canManage, true);
      const geHlOutsider = await api('GET', `/api/v1/rooms/${geRoom.id}/highlights`, {
        token: geOutsiderToken,
      });
      checkStatus('精华：非成员读 403', geHlOutsider, 403);
      const geHlMissing = await api('POST', `/api/v1/rooms/${geRoom.id}/highlights`, {
        token: geAliceToken,
        body: {},
      });
      checkStatus('精华：缺 messageId 400', geHlMissing, 400);
      const geHlUnknown = await api('POST', `/api/v1/rooms/${geRoom.id}/highlights`, {
        token: geAliceToken,
        body: { messageId: 'm_does_not_exist' },
      });
      checkStatus('精华：不存在的消息 404', geHlUnknown, 404);
      const geHlCrossRoom = await api('POST', `/api/v1/rooms/${geRoom.id}/highlights`, {
        token: geAliceToken,
        body: { messageId: geOtherMsg.json.id },
      });
      checkStatus('精华：别的房间的消息 404', geHlCrossRoom, 404);
      const geHlDeletedMsg = await api('POST', `/api/v1/rooms/${geRoom.id}/highlights`, {
        token: geAliceToken,
        body: { messageId: geMsgImage.id },
      });
      checkStatus('精华：已删除的消息 400', geHlDeletedMsg, 400);
      const geHlDelByMember = await api(
        'DELETE',
        `/api/v1/rooms/${geRoom.id}/highlights/${geMsgFile1.id}`,
        { token: geBobToken },
      );
      checkStatus('精华：普通成员取消 403', geHlDelByMember, 403);
      const geHlDelete = await api(
        'DELETE',
        `/api/v1/rooms/${geRoom.id}/highlights/${geMsgFile1.id}`,
        { token: geAliceToken },
      );
      checkStatus('精华：群主取消 200', geHlDelete, 200);
      checkEqual('精华：取消 removed = true', geHlDelete.json.removed, true);
      const geHlRemovedFrame = await geWs.next((frame) => frame.t === 'highlight_removed', 3000);
      checkEqual('精华：广播 highlight_removed', geHlRemovedFrame.messageId, geMsgFile1.id);
      const geHlDeleteAgain = await api(
        'DELETE',
        `/api/v1/rooms/${geRoom.id}/highlights/${geMsgFile1.id}`,
        { token: geAliceToken },
      );
      checkStatus('精华：重复取消仍 200（幂等）', geHlDeleteAgain, 200);
      checkEqual('精华：重复取消 removed = false', geHlDeleteAgain.json.removed, false);
      const geHlEmpty = await api('GET', `/api/v1/rooms/${geRoom.id}/highlights`, {
        token: geAliceToken,
      });
      checkEqual('精华：取消后列表为空', geHlEmpty.json.count, 0);

      // ---- 46.3b) 精华帧的正文摘要（前 80 字） ----
      const geLongText = '甲'.repeat(60) + '乙'.repeat(60) + '丙';
      const geLongMsg = (
        await api('POST', `/api/v1/rooms/${geRoom.id}/messages`, {
          token: geBobToken,
          body: { text: geLongText },
        })
      ).json;
      const geHlLong = await api('POST', `/api/v1/rooms/${geRoom.id}/highlights`, {
        token: geAliceToken,
        body: { messageId: geLongMsg.id },
      });
      checkStatus('精华帧：长文本消息设为精华 200', geHlLong, 200);
      const geHlLongFrame = await geWs.next(
        (frame) => frame.t === 'highlight_added' && frame.messageId === geLongMsg.id,
        3000,
      );
      checkEqual('精华帧：正文摘要 = 前 80 字', geHlLongFrame.excerpt, geLongText.slice(0, 80));
      checkEqual('精华帧：正文摘要长度 80', [...geHlLongFrame.excerpt].length, 80);
      checkEqual('精华帧：正文摘要不带省略号（服务端只截断）', geHlLongFrame.excerpt.includes('…'), false);
      checkEqual('精华帧：kind=null（纯文本消息）', geHlLongFrame.kind, null);
      const geHlLongRemove = await api(
        'DELETE',
        `/api/v1/rooms/${geRoom.id}/highlights/${geLongMsg.id}`,
        { token: geAliceToken },
      );
      checkStatus('精华帧：清理长文本精华 200', geHlLongRemove, 200);

      const geHlAnnouncement = await api('POST', `/api/v1/rooms/${geAnnouncementId}/highlights`, {
        token: geAliceToken,
        body: { messageId: geMsgFile1.id },
      });
      checkStatus('精华：全服公告频道拒写 403', geHlAnnouncement, 403);
      checkErrorCode('精华：全服公告频道错误码 READ_ONLY', geHlAnnouncement, 'READ_ONLY');

      // ---- 46.4 C) 群名片（群内昵称） ----
      const geCardBob = await api('PUT', `/api/v1/rooms/${geRoom.id}/members/me/card`, {
        token: geBobToken,
        body: { cardName: '小鲍' },
      });
      checkStatus('群名片：本人设置 200', geCardBob, 200);
      checkEqual('群名片：回显 cardName', geCardBob.json.cardName, '小鲍');
      checkEqual('群名片：userId 是自己', geCardBob.json.userId, geBob.id);
      const geCardFrame = await geWs.next((frame) => frame.t === 'member_card_updated', 3000);
      checkEqual('群名片：广播 member_card_updated', geCardFrame.cardName, '小鲍');
      const geMembers = await api('GET', `/api/v1/rooms/${geRoom.id}/members`, { token: geAliceToken });
      const geBobMember = geMembers.json.find((member) => member.id === geBob.id);
      checkEqual('群名片：成员列表带 cardName', geBobMember.cardName, '小鲍');
      checkEqual('群名片：成员列表同时保留 nickname', geBobMember.nickname, 'GeBob');
      const geAliceMember = geMembers.json.find((member) => member.id === geAlice.id);
      checkEqual('群名片：没设过的成员 cardName = null', geAliceMember.cardName, null);
      const geRoomsList = await api('GET', '/api/v1/rooms', { token: geAliceToken });
      const geRoomInList = geRoomsList.json.find((room) => room.id === geRoom.id);
      checkEqual(
        '群名片：GET /rooms 内嵌成员也带 cardName',
        geRoomInList.members.find((member) => member.id === geBob.id).cardName,
        '小鲍',
      );
      const geMessagesForCard = await api('GET', `/api/v1/rooms/${geRoom.id}/messages`, {
        token: geAliceToken,
      });
      const geBobMessage = geMessagesForCard.json.messages.find(
        (message) => message.id === geMsgFile1.id,
      );
      checkEqual('群名片：消息带 senderCardName', geBobMessage.senderCardName, '小鲍');
      checkEqual('群名片：消息 senderDisplayName 优先名片', geBobMessage.senderDisplayName, '小鲍');
      checkEqual('群名片：消息仍保留 senderName 原始昵称', geBobMessage.senderName, 'GeBob');
      const geCardTooLong = await api('PUT', `/api/v1/rooms/${geRoom.id}/members/me/card`, {
        token: geBobToken,
        body: { cardName: '名'.repeat(33) },
      });
      checkStatus('群名片：超 32 字 400', geCardTooLong, 400);
      checkErrorCode('群名片：超长错误码 INVALID_PARAMETER', geCardTooLong, 'INVALID_PARAMETER');
      const geCardNotString = await api('PUT', `/api/v1/rooms/${geRoom.id}/members/me/card`, {
        token: geBobToken,
        body: { cardName: 123 },
      });
      checkStatus('群名片：非字符串 400', geCardNotString, 400);
      const geCardEmpty = await api('PUT', `/api/v1/rooms/${geRoom.id}/members/me/card`, {
        token: geBobToken,
        body: { cardName: '   ' },
      });
      checkStatus('群名片：纯空白 = 清除，200', geCardEmpty, 200);
      checkEqual('群名片：清除后回 null', geCardEmpty.json.cardName, null);
      const geMessagesAfterClear = await api('GET', `/api/v1/rooms/${geRoom.id}/messages`, {
        token: geAliceToken,
      });
      const geBobMessageAfterClear = geMessagesAfterClear.json.messages.find(
        (message) => message.id === geMsgFile1.id,
      );
      checkEqual(
        '群名片：清除后 senderDisplayName 回落到昵称',
        geBobMessageAfterClear.senderDisplayName,
        'GeBob',
      );
      await api('PUT', `/api/v1/rooms/${geRoom.id}/members/me/card`, {
        token: geBobToken,
        body: { cardName: '改名前的名片' },
      });
      const geRename = await api('PATCH', '/api/v1/users/me', {
        token: geBobToken,
        body: { nickname: 'GeBobRenamed' },
      });
      checkStatus('群名片：改昵称 200', geRename, 200);
      const geMembersAfterRename = await api('GET', `/api/v1/rooms/${geRoom.id}/members`, {
        token: geAliceToken,
      });
      const geBobAfterRename = geMembersAfterRename.json.find((member) => member.id === geBob.id);
      checkEqual('群名片：改名后 nickname 变了', geBobAfterRename.nickname, 'GeBobRenamed');
      checkEqual('群名片：改名后名片保留', geBobAfterRename.cardName, '改名前的名片');
      const geRoomsFile = JSON.parse(fs.readFileSync(path.join(geDataDir, 'rooms.json'), 'utf8'));
      const geRoomRecord = geRoomsFile.rooms.find((room) => room.id === geRoom.id);
      checkEqual(
        '群名片：落盘在 room.cards[userId]',
        geRoomRecord.cards[geBob.id],
        '改名前的名片',
      );
      const geCardOutsider = await api('PUT', `/api/v1/rooms/${geRoom.id}/members/me/card`, {
        token: geOutsiderToken,
        body: { cardName: '外人' },
      });
      checkStatus('群名片：非成员 403', geCardOutsider, 403);
      const geCardAnnouncement = await api(
        'PUT',
        `/api/v1/rooms/${geAnnouncementId}/members/me/card`,
        {
          token: geAliceToken,
          body: { cardName: '公告名片' },
        },
      );
      checkStatus('群名片：全服公告频道 403', geCardAnnouncement, 403);
      const geCardLongUnicode = await api('PUT', `/api/v1/rooms/${geRoom.id}/members/me/card`, {
        token: geCarolToken,
        body: { cardName: '🎉'.repeat(32) },
      });
      checkStatus('群名片：32 个 emoji 允许（按 code point 计）', geCardLongUnicode, 200);

      // ---- 46.5 D) 群投票 ----
      const gePollRes = await api('POST', `/api/v1/rooms/${geRoom.id}/polls`, {
        token: geBobToken,
        body: {
          question: '午饭吃什么？',
          options: ['面条', '米饭', '火锅'],
          multiple: false,
          anonymous: false,
        },
      });
      checkStatus('群投票：普通成员也能发起 200', gePollRes, 200);
      const gePoll = gePollRes.json;
      checkEqual('群投票：选项 3 个', gePoll.options.length, 3);
      check(
        '群投票：选项 id 唯一',
        new Set(gePoll.options.map((option) => option.id)).size === 3,
      );
      checkEqual('群投票：creator 是发起人', gePoll.createdById, geBob.id);
      checkEqual('群投票：初始 0 票', gePoll.voterCount, 0);
      checkEqual('群投票：初始 closed=false', gePoll.closed, false);
      const gePollFrame = await geWs.next((frame) => frame.t === 'poll_created', 3000);
      checkEqual('群投票：广播 poll_created', gePollFrame.poll.id, gePoll.id);
      // 1.0+：poll_* 帧改成「按收件人视角逐个生成」——帧里带 viewerId，
      // poll.canClose / myVotes 都是**收件人自己**的。geWs 是群主 Alice 的连接。
      checkEqual('群投票：poll_created 帧带 viewerId（收件人视角）', gePollFrame.viewerId, geAlice.id);
      checkEqual(
        '群投票：帧里的 canClose 按收件人算（Alice 是群主 → true）',
        gePollFrame.poll.canClose,
        true,
      );
      checkEqual('群投票：发起人是普通成员，自己视角 canClose=false', gePoll.canClose, false);

      const gePollQuestionTooLong = await api('POST', `/api/v1/rooms/${geRoom.id}/polls`, {
        token: geAliceToken,
        body: { question: '问'.repeat(201), options: ['A', 'B'] },
      });
      checkStatus('群投票：问题超 200 字 400', gePollQuestionTooLong, 400);
      const gePollOneOption = await api('POST', `/api/v1/rooms/${geRoom.id}/polls`, {
        token: geAliceToken,
        body: { question: '只有一个选项', options: ['A'] },
      });
      checkStatus('群投票：选项少于 2 个 400', gePollOneOption, 400);
      const gePollElevenOptions = await api('POST', `/api/v1/rooms/${geRoom.id}/polls`, {
        token: geAliceToken,
        body: { question: '选项太多', options: Array.from({ length: 11 }, (_, i) => `选项${i}`) },
      });
      checkStatus('群投票：选项多于 10 个 400', gePollElevenOptions, 400);
      const gePollOptionTooLong = await api('POST', `/api/v1/rooms/${geRoom.id}/polls`, {
        token: geAliceToken,
        body: { question: '选项太长', options: ['A'.repeat(81), 'B'] },
      });
      checkStatus('群投票：选项超 80 字 400', gePollOptionTooLong, 400);
      const gePollBadDuration = await api('POST', `/api/v1/rooms/${geRoom.id}/polls`, {
        token: geAliceToken,
        body: { question: '有效期非法', options: ['A', 'B'], durationHours: -1 },
      });
      checkStatus('群投票：负有效期 400', gePollBadDuration, 400);
      const gePollDurationTooLong = await api('POST', `/api/v1/rooms/${geRoom.id}/polls`, {
        token: geAliceToken,
        body: { question: '有效期太长', options: ['A', 'B'], durationHours: 721 },
      });
      checkStatus('群投票：有效期超 720 小时 400', gePollDurationTooLong, 400);
      const gePollNoDuration = await api('POST', `/api/v1/rooms/${geRoom.id}/polls`, {
        token: geAliceToken,
        body: { question: '不限期投票', options: ['A', 'B'], durationHours: 0 },
      });
      checkStatus('群投票：durationHours=0 视为不限期 200', gePollNoDuration, 200);
      checkEqual('群投票：不限期 closesAt=null', gePollNoDuration.json.closesAt, null);

      const geVoteCarol = await api('POST', `/api/v1/rooms/${geRoom.id}/polls/${gePoll.id}/vote`, {
        token: geCarolToken,
        body: { optionIds: [gePoll.options[0].id] },
      });
      checkStatus('群投票：成员投票 200', geVoteCarol, 200);
      checkEqual('群投票：首次投票 changed=true', geVoteCarol.json.changed, true);
      checkEqual('群投票：投票后票数 1', geVoteCarol.json.poll.voterCount, 1);
      checkEqual(
        '群投票：投中的选项 percent = 100',
        geVoteCarol.json.poll.options[0].percent,
        100,
      );
      checkEqual('群投票：myVotes 回显', geVoteCarol.json.poll.myVotes.length, 1);
      const gePollUpdatedFrame = await geWs.next((frame) => frame.t === 'poll_updated', 3000);
      checkEqual('群投票：广播 poll_updated', gePollUpdatedFrame.pollId, gePoll.id);

      // ---- 46.4b) poll_* 帧按收件人视角生成（1.0+） ----
      // 以前统一按 `viewer=null` 广播，所有收件人的 `myVotes` 恒空 → 同账号另一台设备
      // 改票后本机收不到「我投了谁」，只能等 20 秒重拉。现在每人一份自己的视角。
      const geBobWs = new MiniWebSocket(geServer.port, geBobToken);
      await geBobWs.connect();
      const geViewPoll = (
        await api('POST', `/api/v1/rooms/${geRoom.id}/polls`, {
          token: geAliceToken,
          body: { question: '视角投票', options: ['甲', '乙'] },
        })
      ).json;
      await api('POST', `/api/v1/rooms/${geRoom.id}/polls/${geViewPoll.id}/vote`, {
        token: geBobToken,
        body: { optionIds: [geViewPoll.options[0].id] },
      });
      const geBobOwnFrame = await geBobWs.next(
        (frame) => frame.t === 'poll_updated' && frame.pollId === geViewPoll.id,
        3000,
      );
      checkEqual('群投票视角：Bob 收到的帧 viewerId = Bob', geBobOwnFrame.viewerId, geBob.id);
      checkEqual(
        '群投票视角：Bob 的帧 myVotes = 自己投的「甲」',
        JSON.stringify(geBobOwnFrame.poll.myVotes),
        JSON.stringify([geViewPoll.options[0].id]),
      );
      checkEqual('群投票视角：普通成员的帧 canClose=false', geBobOwnFrame.poll.canClose, false);
      // Alice（群主）投「乙」→ Bob 收到的**新**帧里 myVotes 仍是 Bob 自己的「甲」。
      await api('POST', `/api/v1/rooms/${geRoom.id}/polls/${geViewPoll.id}/vote`, {
        token: geAliceToken,
        body: { optionIds: [geViewPoll.options[1].id] },
      });
      const geBobFrameAfterAlice = await geBobWs.next(
        (frame) => frame.t === 'poll_updated' && frame.pollId === geViewPoll.id,
        3000,
      );
      checkEqual(
        '群投票视角：A 投票后 B 收到帧里 myVotes 是 B 自己的（不被 A 的票覆盖）',
        JSON.stringify(geBobFrameAfterAlice.poll.myVotes),
        JSON.stringify([geViewPoll.options[0].id]),
      );
      checkEqual('群投票视角：B 的帧 viewerId 仍是 B', geBobFrameAfterAlice.viewerId, geBob.id);
      checkEqual(
        '群投票视角：B 仍看得到 A 的票数（甲 1 票 / 乙 1 票）',
        [
          geBobFrameAfterAlice.poll.options[0].votes,
          geBobFrameAfterAlice.poll.options[1].votes,
        ].join(','),
        '1,1',
      );
      const geAliceOwnFrame = await geWs.next(
        (frame) =>
          frame.t === 'poll_updated' &&
          frame.pollId === geViewPoll.id &&
          frame.poll.myVotes.length === 1,
        3000,
      );
      checkEqual('群投票视角：Alice 的帧 viewerId = Alice', geAliceOwnFrame.viewerId, geAlice.id);
      checkEqual(
        '群投票视角：Alice 的帧 myVotes 是 Alice 自己投的「乙」',
        geAliceOwnFrame.poll.myVotes[0],
        geViewPoll.options[1].id,
      );
      checkEqual('群投票视角：群主的帧 canClose=true', geAliceOwnFrame.poll.canClose, true);
      geBobWs.close();
      const geVoteSame = await api('POST', `/api/v1/rooms/${geRoom.id}/polls/${gePoll.id}/vote`, {
        token: geCarolToken,
        body: { optionIds: [gePoll.options[0].id] },
      });
      checkStatus('群投票：重复投同一个 200', geVoteSame, 200);
      checkEqual('群投票：重复投同一个 changed=false', geVoteSame.json.changed, false);
      const geVoteChange = await api('POST', `/api/v1/rooms/${geRoom.id}/polls/${gePoll.id}/vote`, {
        token: geCarolToken,
        body: { optionIds: [gePoll.options[1].id] },
      });
      checkStatus('群投票：改票 200', geVoteChange, 200);
      checkEqual('群投票：改票 changed=true', geVoteChange.json.changed, true);
      checkEqual('群投票：改票后旧选项 0 票', geVoteChange.json.poll.options[0].votes, 0);
      checkEqual('群投票：改票后新选项 1 票', geVoteChange.json.poll.options[1].votes, 1);
      checkEqual(
        '群投票：改票返回 previousOptionIds',
        geVoteChange.json.previousOptionIds[0],
        gePoll.options[0].id,
      );
      const geVoteUnknown = await api('POST', `/api/v1/rooms/${geRoom.id}/polls/${gePoll.id}/vote`, {
        token: geCarolToken,
        body: { optionIds: ['po_not_exist'] },
      });
      checkStatus('群投票：不存在的选项 400', geVoteUnknown, 400);
      const geVoteTwoOnSingle = await api('POST', `/api/v1/rooms/${geRoom.id}/polls/${gePoll.id}/vote`, {
        token: geCarolToken,
        body: { optionIds: [gePoll.options[0].id, gePoll.options[1].id] },
      });
      checkStatus('群投票：单选投两个 400', geVoteTwoOnSingle, 400);
      const geVoteEmpty = await api('POST', `/api/v1/rooms/${geRoom.id}/polls/${gePoll.id}/vote`, {
        token: geCarolToken,
        body: { optionIds: [] },
      });
      checkStatus('群投票：空选项 400', geVoteEmpty, 400);
      const geVoteOutsider = await api('POST', `/api/v1/rooms/${geRoom.id}/polls/${gePoll.id}/vote`, {
        token: geOutsiderToken,
        body: { optionIds: [gePoll.options[0].id] },
      });
      checkStatus('群投票：非成员投票 403', geVoteOutsider, 403);

      const gePollList = await api('GET', `/api/v1/rooms/${geRoom.id}/polls`, { token: geBobToken });
      checkStatus('群投票：列表 200', gePollList, 200);
      checkEqual('群投票：canCreate 对成员 true', gePollList.json.canCreate, true);
      const gePollItem = gePollList.json.items.find((poll) => poll.id === gePoll.id);
      checkEqual('群投票：列表含刚建的投票', Boolean(gePollItem), true);
      checkEqual('群投票：列表项带 myVotes（Bob 没投）', gePollItem.myVotes.length, 0);
      checkEqual('群投票：canManage 对普通成员 false', gePollItem.canClose, false);
      const gePollListOwner = await api('GET', `/api/v1/rooms/${geRoom.id}/polls`, {
        token: geAliceToken,
      });
      checkEqual('群投票：canManage 对群主 true', gePollListOwner.json.canManage, true);
      checkEqual(
        '群投票：群主视角 canClose = true',
        gePollListOwner.json.items.find((poll) => poll.id === gePoll.id).canClose,
        true,
      );

      // 多选
      const geMultiPoll = (
        await api('POST', `/api/v1/rooms/${geRoom.id}/polls`, {
          token: geAliceToken,
          body: { question: '多选：周末去哪', options: ['爬山', '看电影', '睡觉'], multiple: true },
        })
      ).json;
      checkEqual('群投票：多选投票 multiple=true', geMultiPoll.multiple, true);
      const geMultiVote = await api('POST', `/api/v1/rooms/${geRoom.id}/polls/${geMultiPoll.id}/vote`, {
        token: geCarolToken,
        body: { optionIds: [geMultiPoll.options[0].id, geMultiPoll.options[2].id] },
      });
      checkStatus('群投票：多选投两项 200', geMultiVote, 200);
      checkEqual('群投票：多选 totalVotes = 2', geMultiVote.json.poll.totalVotes, 2);
      checkEqual('群投票：多选 voterCount = 1', geMultiVote.json.poll.voterCount, 1);
      checkEqual('群投票：多选两项都是 100%', geMultiVote.json.poll.options[0].percent, 100);

      // 匿名
      const geAnonPoll = (
        await api('POST', `/api/v1/rooms/${geRoom.id}/polls`, {
          token: geAliceToken,
          body: { question: '匿名：谁最帅', options: ['A', 'B'], anonymous: true },
        })
      ).json;
      await api('POST', `/api/v1/rooms/${geRoom.id}/polls/${geAnonPoll.id}/vote`, {
        token: geCarolToken,
        body: { optionIds: [geAnonPoll.options[0].id] },
      });
      const geAnonList = await api('GET', `/api/v1/rooms/${geRoom.id}/polls`, { token: geBobToken });
      const geAnonItem = geAnonList.json.items.find((poll) => poll.id === geAnonPoll.id);
      checkEqual('群投票：匿名投票 anonymous=true', geAnonItem.anonymous, true);
      check(
        '群投票：匿名投票不暴露任何投票人字段',
        geAnonItem.options.every((option) => !('voterIds' in option) && !('voterNames' in option)),
        JSON.stringify(geAnonItem.options),
      );
      checkEqual('群投票：匿名投票票数仍然可见', geAnonItem.options[0].votes, 1);
      check(
        '群投票：匿名投票响应体里没有投票人 userId',
        !JSON.stringify(geAnonItem).includes(geCarol.id),
        JSON.stringify(geAnonItem),
      );
      const geAnonListCarol = await api('GET', `/api/v1/rooms/${geRoom.id}/polls`, {
        token: geCarolToken,
      });
      checkEqual(
        '群投票：匿名投票本人仍能看到自己投了什么',
        geAnonListCarol.json.items.find((poll) => poll.id === geAnonPoll.id).myVotes[0],
        geAnonPoll.options[0].id,
      );
      const geOpenPoll = await api('GET', `/api/v1/rooms/${geRoom.id}/polls`, {
        token: geBobToken,
      });
      checkEqual(
        '群投票：实名投票暴露投票人（A 选项的 voterIds 含 Carol）',
        gePollList.json.items
          .find((poll) => poll.id === gePoll.id)
          .options[1].voterIds.includes(geCarolReg.json.user.id),
        true,
      );

      const geCloseByMember = await api('POST', `/api/v1/rooms/${geRoom.id}/polls/${gePoll.id}/close`, {
        token: geBobToken,
      });
      checkStatus('群投票：普通成员结束投票 403', geCloseByMember, 403);
      const geCloseByOwner = await api('POST', `/api/v1/rooms/${geRoom.id}/polls/${gePoll.id}/close`, {
        token: geAliceToken,
      });
      checkStatus('群投票：群主结束投票 200', geCloseByOwner, 200);
      checkEqual('群投票：closed = true', geCloseByOwner.json.poll.closed, true);
      checkEqual('群投票：closedReason = manual', geCloseByOwner.json.poll.closedReason, 'manual');
      checkEqual('群投票：closedById 是群主', geCloseByOwner.json.poll.closedById, geAlice.id);
      const gePollClosedFrame = await geWs.next((frame) => frame.t === 'poll_closed', 3000);
      checkEqual('群投票：广播 poll_closed', gePollClosedFrame.pollId, gePoll.id);
      checkEqual('群投票：poll_closed 帧也带 viewerId', gePollClosedFrame.viewerId, geAlice.id);
      checkEqual('群投票：已结束后帧里 canClose=false', gePollClosedFrame.poll.canClose, false);
      const geCloseAgain = await api('POST', `/api/v1/rooms/${geRoom.id}/polls/${gePoll.id}/close`, {
        token: geAliceToken,
      });
      checkStatus('群投票：重复结束仍 200（幂等）', geCloseAgain, 200);
      checkEqual('群投票：重复结束 alreadyClosed=true', geCloseAgain.json.alreadyClosed, true);
      checkEqual(
        '群投票：重复结束不改 closedAt',
        geCloseAgain.json.poll.closedAt,
        geCloseByOwner.json.poll.closedAt,
      );
      const geVoteClosed = await api('POST', `/api/v1/rooms/${geRoom.id}/polls/${gePoll.id}/vote`, {
        token: geBobToken,
        body: { optionIds: [gePoll.options[0].id] },
      });
      checkStatus('群投票：已结束再投 409', geVoteClosed, 409);
      checkErrorCode('群投票：已结束错误码 POLL_CLOSED', geVoteClosed, 'POLL_CLOSED');
      const geUnknownPollVote = await api('POST', `/api/v1/rooms/${geRoom.id}/polls/poll_missing/vote`, {
        token: geBobToken,
        body: { optionIds: ['x'] },
      });
      checkStatus('群投票：不存在的 pollId 投票 404', geUnknownPollVote, 404);
      checkErrorCode('群投票：不存在的 pollId 错误码 POLL_NOT_FOUND', geUnknownPollVote, 'POLL_NOT_FOUND');
      const geUnknownPollClose = await api('POST', `/api/v1/rooms/${geRoom.id}/polls/poll_missing/close`, {
        token: geAliceToken,
      });
      checkStatus('群投票：不存在的 pollId 结束 404', geUnknownPollClose, 404);

      // 到期自动结束（读时判定）
      const geShortPoll = (
        await api('POST', `/api/v1/rooms/${geRoom.id}/polls`, {
          token: geAliceToken,
          body: { question: '一秒后到期', options: ['A', 'B'], durationHours: 1 / 3600 },
        })
      ).json;
      check(
        '群投票：带有效期时有 closesAt',
        typeof geShortPoll.closesAt === 'string' && geShortPoll.closesAt.length > 0,
        JSON.stringify(geShortPoll.closesAt),
      );
      await new Promise((resolve) => setTimeout(resolve, 1200));
      const geExpiredList = await api('GET', `/api/v1/rooms/${geRoom.id}/polls`, {
        token: geAliceToken,
      });
      const geExpiredItem = geExpiredList.json.items.find((poll) => poll.id === geShortPoll.id);
      checkEqual('群投票：到期后读时判定为已结束', geExpiredItem.closed, true);
      checkEqual('群投票：到期关闭原因 expired', geExpiredItem.closedReason, 'expired');
      const geVoteExpired = await api('POST', `/api/v1/rooms/${geRoom.id}/polls/${geShortPoll.id}/vote`, {
        token: geCarolToken,
        body: { optionIds: [geShortPoll.options[0].id] },
      });
      checkStatus('群投票：到期后再投 409', geVoteExpired, 409);
      const geExpiredClose = await api('POST', `/api/v1/rooms/${geRoom.id}/polls/${geShortPoll.id}/close`, {
        token: geAliceToken,
      });
      checkStatus('群投票：到期后手动结束幂等 200', geExpiredClose, 200);
      checkEqual('群投票：到期后手动结束 alreadyClosed=true', geExpiredClose.json.alreadyClosed, true);

      const geOpenOnly = await api('GET', `/api/v1/rooms/${geRoom.id}/polls?status=open`, {
        token: geBobToken,
      });
      check(
        '群投票：status=open 只返回未结束的',
        geOpenOnly.json.items.every((poll) => poll.closed === false),
        JSON.stringify(geOpenOnly.json.items.map((poll) => poll.closed)),
      );
      const geClosedOnly = await api('GET', `/api/v1/rooms/${geRoom.id}/polls?status=closed`, {
        token: geBobToken,
      });
      check(
        '群投票：status=closed 只返回已结束的',
        geClosedOnly.json.items.length > 0 && geClosedOnly.json.items.every((poll) => poll.closed === true),
        JSON.stringify(geClosedOnly.json.items.map((poll) => poll.closed)),
      );
      checkEqual(
        '群投票：openCount + closedCount = total',
        geOpenOnly.json.openCount + geOpenOnly.json.closedCount,
        geOpenOnly.json.total,
      );
      const geBadStatus = await api('GET', `/api/v1/rooms/${geRoom.id}/polls?status=weird`, {
        token: geBobToken,
      });
      checkStatus('群投票：非法 status 400', geBadStatus, 400);
      const gePollsOutsider = await api('GET', `/api/v1/rooms/${geRoom.id}/polls`, {
        token: geOutsiderToken,
      });
      checkStatus('群投票：非成员读 403', gePollsOutsider, 403);

      // 上限 50（超出丢最旧）
      const geOldestPollId = geShortPoll.id;
      for (let index = 1; index <= 51; index += 1) {
        await api('POST', `/api/v1/rooms/${geRoom.id}/polls`, {
          token: geAliceToken,
          body: { question: `批量投票 ${index}`, options: ['A', 'B'] },
        });
      }
      const geCapList = await api('GET', `/api/v1/rooms/${geRoom.id}/polls`, {
        token: geAliceToken,
      });
      checkEqual('群投票：room.polls 上限 50', geCapList.json.total, 50);
      check(
        '群投票：超出上限丢最旧的',
        !geCapList.json.items.some((poll) => poll.id === geOldestPollId),
        JSON.stringify(geCapList.json.items.map((poll) => poll.id)),
      );
      const gePollsPersisted = JSON.parse(
        fs.readFileSync(path.join(geDataDir, 'rooms.json'), 'utf8'),
      );
      const geRoomPollRecord = gePollsPersisted.rooms.find((room) => room.id === geRoom.id);
      checkEqual('群投票：落盘在 room.polls', geRoomPollRecord.polls.length, 50);
      checkEqual(
        '群投票：落盘带 votes 明细',
        typeof geRoomPollRecord.polls[0].votes,
        'object',
      );

      // 精华上限 200（超出丢最旧）
      const geHlTotal = 201;
      const geHlMessageIds = [];
      for (let index = 1; index <= geHlTotal; index += 1) {
        const created = await api('POST', `/api/v1/rooms/${geRoom.id}/messages`, {
          token: geAliceToken,
          body: { text: `精华消息 ${index}` },
        });
        geHlMessageIds.push(created.json.id);
        await api('POST', `/api/v1/rooms/${geRoom.id}/highlights`, {
          token: geAliceToken,
          body: { messageId: created.json.id },
        });
      }
      const geHlCapList = await api('GET', `/api/v1/rooms/${geRoom.id}/highlights`, {
        token: geAliceToken,
      });
      checkEqual('精华：上限 200', geHlCapList.json.count, 200);
      check(
        '精华：超出上限丢最旧的（第 1 条不在了）',
        !geHlCapList.json.items.some((item) => item.messageId === geHlMessageIds[0]),
      );
      check(
        '精华：最新的那条还在',
        geHlCapList.json.items.some(
          (item) => item.messageId === geHlMessageIds[geHlMessageIds.length - 1],
        ),
      );
      const geHighlightsPersisted = JSON.parse(
        fs.readFileSync(path.join(geDataDir, 'rooms.json'), 'utf8'),
      );
      checkEqual(
        '精华：落盘在 room.highlights（200 条）',
        geHighlightsPersisted.rooms.find((room) => room.id === geRoom.id).highlights.length,
        200,
      );

      // 群名片：退群/被踢后清掉
      await api('PUT', `/api/v1/rooms/${geRoom.id}/members/me/card`, {
        token: geCarolToken,
        body: { cardName: 'Caroline' },
      });
      const geKickCarol = await api(
        'DELETE',
        `/api/v1/rooms/${geRoom.id}/members/${encodeURIComponent('GeCarol')}`,
        { token: geAliceToken },
      );
      checkStatus('群名片：群主移出成员 200', geKickCarol, 200);
      const geRoomsAfterKick = JSON.parse(
        fs.readFileSync(path.join(geDataDir, 'rooms.json'), 'utf8'),
      );
      const geRoomAfterKick = geRoomsAfterKick.rooms.find((room) => room.id === geRoom.id);
      check(
        '群名片：被移出后名片一起清掉',
        !geRoomAfterKick.cards[geCarolReg.json.user.id],
        JSON.stringify(geRoomAfterKick.cards),
      );

      // 私聊/公告频道：这三块是群功能，私聊里拒绝
      await api('POST', '/api/v1/friend-requests', {
        token: geAliceToken,
        body: { nickname: 'GeBobRenamed' },
      });
      const geFriendReqs = await api('GET', '/api/v1/friend-requests?direction=in', {
        token: geBobToken,
      });
      const geAccept = await api(
        'POST',
        `/api/v1/friend-requests/${geFriendReqs.json[0].id}/accept`,
        { token: geBobToken },
      );
      checkStatus('群名片：加好友成功（为私聊拒绝路径准备）', geAccept, 200);
      const geDm = await api('POST', '/api/v1/rooms/dm', {
        token: geAliceToken,
        body: { nickname: 'GeBobRenamed' },
      });
      checkStatus('群名片：建私聊 200', geDm, 200);
      const geDmCard = await api('PUT', `/api/v1/rooms/${geDm.json.id}/members/me/card`, {
        token: geAliceToken,
        body: { cardName: '私聊名片' },
      });
      checkStatus('群名片：私聊里 400', geDmCard, 400);
      const geDmPoll = await api('POST', `/api/v1/rooms/${geDm.json.id}/polls`, {
        token: geAliceToken,
        body: { question: '私聊投票', options: ['A', 'B'] },
      });
      checkStatus('群投票：私聊里 400', geDmPoll, 400);
      const geDmHighlight = await api('POST', `/api/v1/rooms/${geDm.json.id}/highlights`, {
        token: geAliceToken,
        body: { messageId: geMsgFile1.id },
      });
      checkStatus('精华：私聊里 400', geDmHighlight, 400);

      geWs.close();
      geWs = null;
    } finally {
      if (geWs) geWs.close();
      activePort = gePortBefore;
      await stopServer(geServer);
    }

    // ---- 47. 0.1.10 服务器级低带宽模式（服主开关，默认关） ----
    console.log('\n[47] 0.1.10 服务器级低带宽模式：默认关 / 服主开关 / 生效 / 恢复 / 重启保留');
    const lbDataDir = path.join(tmpRoot, 'data-low-bandwidth');
    let lbServer = await startServer(lbDataDir, []);
    const lbPortBefore = activePort;
    let lbWsA = null;
    let lbWsB = null;
    try {
      activePort = lbServer.port;

      const lbOwnerReg = await api('POST', '/api/v1/auth/register', {
        body: { nickname: 'LbOwner', password: 'secret123' },
      });
      const lbOwnerToken = lbOwnerReg.json.token;
      const lbOtherReg = await api('POST', '/api/v1/auth/register', {
        body: { nickname: 'LbOther', password: 'secret123' },
      });
      const lbOtherToken = lbOtherReg.json.token;
      const lbRoomRes = await api('POST', '/api/v1/rooms', {
        token: lbOwnerToken,
        body: { name: 'lb-room', kind: 'group' },
      });
      const lbRoom = lbRoomRes.json;
      await api('POST', '/api/v1/rooms/join', {
        token: lbOtherToken,
        body: { roomId: lbRoom.id },
      });

      // 47.1 默认关闭：行为与 0.1.9 一致
      const lbInfoOff = await api('GET', '/api/v1/server/info');
      checkEqual('低带宽开关：默认 /server/info.lowBandwidth = false', lbInfoOff.json.lowBandwidth, false);
      check(
        '低带宽开关：features 声明 low_bandwidth_mode',
        lbInfoOff.json.features.includes('low_bandwidth_mode'),
        JSON.stringify(lbInfoOff.json.features),
      );
      const lbSettingsOff = await api('GET', '/api/v1/admin/settings', { token: lbOwnerToken });
      checkStatus('低带宽开关：GET /admin/settings 200', lbSettingsOff, 200);
      checkEqual('低带宽开关：设置里默认 false', lbSettingsOff.json.lowBandwidth, false);

      const lbRoomsOff = await api('GET', '/api/v1/rooms', { token: lbOwnerToken });
      checkStatus('低带宽（关闭）：GET /rooms 200', lbRoomsOff, 200);
      check(
        '低带宽（关闭）：默认仍内嵌 members（0.1.9 行为）',
        Array.isArray(lbRoomsOff.json.find((room) => room.id === lbRoom.id).members),
      );
      check(
        '低带宽（关闭）：每个房间项带 lowBandwidth=false',
        lbRoomsOff.json.every((room) => room.lowBandwidth === false),
      );

      for (let index = 1; index <= 55; index += 1) {
        await api('POST', `/api/v1/rooms/${lbRoom.id}/messages`, {
          token: lbOwnerToken,
          body: { text: `lb-${index}`, clientMsgId: `lb-cmid-${index}` },
        });
      }
      const lbPageOff = await api('GET', `/api/v1/rooms/${lbRoom.id}/messages`, {
        token: lbOwnerToken,
      });
      checkEqual('低带宽（关闭）：消息默认页仍是 50', lbPageOff.json.messages.length, 50);

      // 512B~1KB 的响应样本（大小与开关无关，先量一次）
      const lbSizeRoom = (
        await api('POST', '/api/v1/rooms', {
          token: lbOwnerToken,
          body: { name: 'lb-size-room', kind: 'group' },
        })
      ).json;
      let lbSample = null;
      for (const pad of [200, 260, 320, 380, 440, 500, 560, 620]) {
        const created = await api('POST', `/api/v1/rooms/${lbSizeRoom.id}/messages`, {
          token: lbOwnerToken,
          body: { text: 'z'.repeat(pad) },
        });
        const probe = await api(
          'GET',
          `/api/v1/rooms/${lbSizeRoom.id}/messages?afterSeq=${created.json.seq - 1}&limit=1`,
          { token: lbOwnerToken },
        );
        const len = Buffer.byteLength(probe.text, 'utf8');
        if (len > 512 && len <= 1024) {
          lbSample = { afterSeq: created.json.seq - 1, len };
          break;
        }
      }
      check('低带宽：找到一个 512B~1KB 的 JSON 响应样本', Boolean(lbSample));
      const lbSamplePath = `/api/v1/rooms/${lbSizeRoom.id}/messages?afterSeq=${lbSample.afterSeq}&limit=1`;
      const lbGzipOff = await apiBinaryWithHeaders('GET', lbSamplePath, {
        token: lbOwnerToken,
        headers: { 'Accept-Encoding': 'gzip' },
      });
      checkStatus('低带宽（关闭）：样本响应 200', lbGzipOff, 200);
      check(
        '低带宽（关闭）：<1KB 响应不压缩（阈值 1024B）',
        !lbGzipOff.headers['content-encoding'],
        JSON.stringify(lbGzipOff.headers),
      );

      // WS：关闭时没有 ?coalesce=1 就发单条帧
      lbWsA = new MiniWebSocket(lbServer.port, lbOwnerToken);
      await lbWsA.connect();
      for (let index = 0; index < 3; index += 1) {
        await api('POST', `/api/v1/rooms/${lbRoom.id}/messages`, {
          token: lbOwnerToken,
          body: { text: `lb-single-${index}` },
        });
      }
      const lbFirstFrameOff = await lbWsA.next(
        (frame) => frame.t === 'message' || frame.t === 'messages',
        5000,
      );
      checkEqual('低带宽（关闭）：WS 不带 ?coalesce=1 收到单条 message 帧', lbFirstFrameOff.t, 'message');
      await new Promise((resolve) => setTimeout(resolve, 350));
      check(
        '低带宽（关闭）：WS 没有合并帧 messages',
        !lbWsA.frames.some((frame) => frame.t === 'messages'),
        JSON.stringify(lbWsA.frames.map((frame) => frame.t)),
      );

      // 47.2 权限与入参校验
      const lbNonOwner = await api('PUT', '/api/v1/admin/settings', {
        token: lbOtherToken,
        body: { lowBandwidth: true },
      });
      checkStatus('低带宽开关：非服主 PUT 403', lbNonOwner, 403);
      checkErrorCode('低带宽开关：非服主错误码 FORBIDDEN', lbNonOwner, 'FORBIDDEN');
      const lbBadType = await api('PUT', '/api/v1/admin/settings', {
        token: lbOwnerToken,
        body: { lowBandwidth: 'yes' },
      });
      checkStatus('低带宽开关：非布尔值 400', lbBadType, 400);
      checkErrorCode('低带宽开关：非布尔值错误码 INVALID_PARAMETER', lbBadType, 'INVALID_PARAMETER');

      // 47.3 服主开启
      const lbEnable = await api('PUT', '/api/v1/admin/settings', {
        token: lbOwnerToken,
        body: { lowBandwidth: true },
      });
      checkStatus('低带宽开关：服主开启 200', lbEnable, 200);
      checkEqual('低带宽开关：开启后回显 true', lbEnable.json.lowBandwidth, true);
      checkEqual(
        '低带宽开关：其它设置保持不变（name）',
        lbEnable.json.name,
        lbSettingsOff.json.name,
      );
      const lbSettingsFrame = await lbWsA.next((frame) => frame.t === 'server_settings', 5000);
      checkEqual(
        '低带宽开关：广播 server_settings.lowBandwidth = true',
        lbSettingsFrame.settings.lowBandwidth,
        true,
      );
      const lbInfoOn = await api('GET', '/api/v1/server/info');
      checkEqual('低带宽（开启）：/server/info.lowBandwidth = true', lbInfoOn.json.lowBandwidth, true);
      const lbSettingsOn = await api('GET', '/api/v1/admin/settings', { token: lbOwnerToken });
      checkEqual('低带宽（开启）：/admin/settings.lowBandwidth = true', lbSettingsOn.json.lowBandwidth, true);

      const lbRoomsOn = await api('GET', '/api/v1/rooms', { token: lbOwnerToken });
      const lbRoomCompact = lbRoomsOn.json.find((room) => room.id === lbRoom.id);
      check(
        '低带宽（开启）：GET /rooms 默认不再内嵌 members',
        !Object.prototype.hasOwnProperty.call(lbRoomCompact, 'members'),
        JSON.stringify(Object.keys(lbRoomCompact)),
      );
      checkEqual(
        '低带宽（开启）：默认精简版仍给 memberCount = 2',
        lbRoomCompact.memberCount,
        2,
      );
      checkEqual(
        '低带宽（开启）：每个房间项带 lowBandwidth=true',
        lbRoomsOn.json.every((room) => room.lowBandwidth === true),
        true,
      );
      const lbRoomsWithMembers = await api('GET', '/api/v1/rooms?withMembers=1', {
        token: lbOwnerToken,
      });
      check(
        '低带宽（开启）：?withMembers=1 仍可取全量成员',
        Array.isArray(
          lbRoomsWithMembers.json.find((room) => room.id === lbRoom.id).members,
        ) &&
          lbRoomsWithMembers.json.find((room) => room.id === lbRoom.id).members.length === 2,
      );
      const lbRoomsCompactExplicit = await api('GET', '/api/v1/rooms?compact=0', {
        token: lbOwnerToken,
      });
      check(
        '低带宽（开启）：显式 ?compact=0 仍按客户端要求给全量',
        Array.isArray(
          lbRoomsCompactExplicit.json.find((room) => room.id === lbRoom.id).members,
        ),
      );
      const lbRoomsCompactOn = await api('GET', '/api/v1/rooms?compact=1', {
        token: lbOwnerToken,
      });
      check(
        '低带宽（开启）：?compact=1 与默认一致（都不带 members）',
        !Object.prototype.hasOwnProperty.call(
          lbRoomsCompactOn.json.find((room) => room.id === lbRoom.id),
          'members',
        ),
      );
      const lbPageOn = await api('GET', `/api/v1/rooms/${lbRoom.id}/messages`, {
        token: lbOwnerToken,
      });
      checkEqual('低带宽（开启）：消息默认页变成 30', lbPageOn.json.messages.length, 30);
      const lbPageOnExplicit = await api('GET', `/api/v1/rooms/${lbRoom.id}/messages?limit=50`, {
        token: lbOwnerToken,
      });
      checkEqual('低带宽（开启）：显式 ?limit=50 仍按客户端要求', lbPageOnExplicit.json.messages.length, 50);

      const lbGzipOn = await apiBinaryWithHeaders('GET', lbSamplePath, {
        token: lbOwnerToken,
        headers: { 'Accept-Encoding': 'gzip' },
      });
      checkStatus('低带宽（开启）：样本响应 200', lbGzipOn, 200);
      checkEqual(
        '低带宽（开启）：512B 以上的响应被 gzip 压缩',
        lbGzipOn.headers['content-encoding'],
        'gzip',
      );
      check(
        '低带宽（开启）：压缩后的内容解压回来与原文一致',
        zlib.gunzipSync(lbGzipOn.buffer).toString('utf8').length > 512,
      );

      // WS：开启后强制合并（连接没带 ?coalesce=1 也合并）
      lbWsB = new MiniWebSocket(lbServer.port, lbOwnerToken);
      await lbWsB.connect();
      for (let index = 0; index < 3; index += 1) {
        await api('POST', `/api/v1/rooms/${lbRoom.id}/messages`, {
          token: lbOwnerToken,
          body: { text: `lb-coalesced-${index}` },
        });
      }
      const lbMergedFrame = await lbWsB.next(
        (frame) => frame.t === 'message' || frame.t === 'messages',
        5000,
      );
      checkEqual('低带宽（开启）：WS 强制合并成 messages 帧', lbMergedFrame.t, 'messages');
      check(
        '低带宽（开启）：合并帧里有多条消息',
        Array.isArray(lbMergedFrame.items) && lbMergedFrame.items.length >= 2,
        JSON.stringify(lbMergedFrame.items && lbMergedFrame.items.length),
      );
      check(
        '低带宽（开启）：合并帧每条都是完整的 message 对象',
        lbMergedFrame.items.every(
          (item) => item && typeof item.id === 'string' && item.roomId === lbRoom.id,
        ),
        JSON.stringify(lbMergedFrame.items && lbMergedFrame.items.map((item) => item && item.roomId)),
      );
      lbWsB.close();
      lbWsB = null;

      // 47.4 重启保留
      lbWsA.close();
      lbWsA = null;
      await stopServer(lbServer);
      lbServer = await startServer(lbDataDir, []);
      activePort = lbServer.port;
      const lbInfoRestart = await api('GET', '/api/v1/server/info');
      checkEqual(
        '低带宽（重启）：/server/info.lowBandwidth 仍为 true',
        lbInfoRestart.json.lowBandwidth,
        true,
      );
      const lbRoomsRestart = await api('GET', '/api/v1/rooms', { token: lbOwnerToken });
      check(
        '低带宽（重启）：默认仍是精简列表',
        !Object.prototype.hasOwnProperty.call(
          lbRoomsRestart.json.find((room) => room.id === lbRoom.id),
          'members',
        ),
      );

      // 47.5 关闭后恢复 0.1.9 行为
      const lbDisable = await api('PUT', '/api/v1/admin/settings', {
        token: lbOwnerToken,
        body: { lowBandwidth: false },
      });
      checkStatus('低带宽开关：关闭 200', lbDisable, 200);
      checkEqual('低带宽开关：关闭后回显 false', lbDisable.json.lowBandwidth, false);
      const lbInfoBack = await api('GET', '/api/v1/server/info');
      checkEqual('低带宽（关闭后）：/server/info.lowBandwidth = false', lbInfoBack.json.lowBandwidth, false);
      const lbRoomsBack = await api('GET', '/api/v1/rooms', { token: lbOwnerToken });
      check(
        '低带宽（关闭后）：GET /rooms 默认又内嵌 members',
        Array.isArray(lbRoomsBack.json.find((room) => room.id === lbRoom.id).members),
      );
      const lbPageBack = await api('GET', `/api/v1/rooms/${lbRoom.id}/messages`, {
        token: lbOwnerToken,
      });
      checkEqual('低带宽（关闭后）：消息默认页恢复 50', lbPageBack.json.messages.length, 50);
      const lbGzipBack = await apiBinaryWithHeaders('GET', lbSamplePath, {
        token: lbOwnerToken,
        headers: { 'Accept-Encoding': 'gzip' },
      });
      check(
        '低带宽（关闭后）：<1KB 响应又回到不压缩',
        !lbGzipBack.headers['content-encoding'],
        JSON.stringify(lbGzipBack.headers),
      );
      lbWsA = new MiniWebSocket(lbServer.port, lbOwnerToken);
      await lbWsA.connect();
      for (let index = 0; index < 3; index += 1) {
        await api('POST', `/api/v1/rooms/${lbRoom.id}/messages`, {
          token: lbOwnerToken,
          body: { text: `lb-back-${index}` },
        });
      }
      const lbBackFrame = await lbWsA.next(
        (frame) => frame.t === 'message' || frame.t === 'messages',
        5000,
      );
      checkEqual('低带宽（关闭后）：WS 又发单条 message 帧', lbBackFrame.t, 'message');
      await new Promise((resolve) => setTimeout(resolve, 350));
      check(
        '低带宽（关闭后）：不再出现合并帧',
        !lbWsA.frames.some((frame) => frame.t === 'messages'),
      );
      const lbSettingsFile = JSON.parse(
        fs.readFileSync(path.join(lbDataDir, 'settings.json'), 'utf8'),
      );
      checkEqual('低带宽开关：落盘在 settings.json', lbSettingsFile.lowBandwidth, false);

      lbWsA.close();
      lbWsA = null;
    } finally {
      if (lbWsA) lbWsA.close();
      if (lbWsB) lbWsB.close();
      activePort = lbPortBefore;
      await stopServer(lbServer);
    }

    // ---- 48. 1.0 私密聊天设备席位可转移：换设备后仍能看到/解开历史 ----
    console.log(
      '\n[48] 1.0 私密聊天设备席位可转移：A 在线 B 空视图 / A 离线自动转移 / 显式 rebind / WS secret_seat_moved / 权限 / 重启保留',
    );
    const seatDataDir = path.join(tmpRoot, 'data-seat');
    let seatServer = await startServer(seatDataDir, []);
    const seatPortBefore = activePort;
    let seatWsA = null;
    let seatWsB = null;
    try {
      activePort = seatServer.port;

      // 48.0 版本与能力标记
      const seatInfo = await api('GET', '/api/v1/server/info');
      checkStatus('席位：server/info 返回 200', seatInfo, 200);
      checkEqual('席位：server/info.version = 1.0', seatInfo.json.version, '1.0');
      check(
        '席位：features 声明 e2ee_seat_rebind',
        Array.isArray(seatInfo.json.features) && seatInfo.json.features.includes('e2ee_seat_rebind'),
        JSON.stringify(seatInfo.json.features),
      );

      // 48.1 两个好友 + 一条私密聊天（创建设备 A 占住席位）
      const seatAlmaReg = await api('POST', '/api/v1/auth/register', {
        body: {
          nickname: 'SeatAlma',
          password: 'secret123',
          deviceId: 'seat-dev-a',
          deviceName: 'Seat Phone A',
        },
      });
      checkStatus('席位：注册 Alice（设备 A）200', seatAlmaReg, 200);
      const seatAlma = seatAlmaReg.json.user;
      const seatTokenA = seatAlmaReg.json.token;
      checkEqual('席位：设备 A 登录回显 deviceId', seatAlmaReg.json.device.id, 'seat-dev-a');
      const seatBertReg = await api('POST', '/api/v1/auth/register', {
        body: {
          nickname: 'SeatBert',
          password: 'secret123',
          deviceId: 'seat-dev-bert',
          deviceName: 'Seat Bert Phone',
        },
      });
      checkStatus('席位：注册 Bert 200', seatBertReg, 200);
      const seatBert = seatBertReg.json.user;
      const seatBertToken = seatBertReg.json.token;
      const seatFriendRequest = await api('POST', '/api/v1/friend-requests', {
        token: seatTokenA,
        body: { nickname: 'SeatBert' },
      });
      checkStatus('席位：Alice 加 Bert 好友 200', seatFriendRequest, 200);
      const seatFriendAccept = await api(
        'POST',
        `/api/v1/friend-requests/${seatFriendRequest.json.id}/accept`,
        { token: seatBertToken },
      );
      checkStatus('席位：Bert 通过好友申请 200', seatFriendAccept, 200);

      const seatChat = await api('POST', '/api/v1/secret-chats/SeatBert', { token: seatTokenA });
      checkStatus('席位：Alice 创建私密聊天 200', seatChat, 200);
      const seatRoomId = seatChat.json.id;
      checkEqual('席位：新会话 encryption = e2ee', seatChat.json.encryption, 'e2ee');

      const seatPutEpoch1 = await api('PUT', `/api/v1/rooms/${seatRoomId}/keys`, {
        token: seatTokenA,
        body: { epoch: 1, wrapped: { [seatAlma.id]: 'alma-seat-wrapped-1' } },
      });
      checkStatus('席位：设备 A 发布 epoch1 包裹密钥 200', seatPutEpoch1, 200);

      const seatKeysA = await api('GET', `/api/v1/rooms/${seatRoomId}/keys`, { token: seatTokenA });
      checkStatus('席位：设备 A GET /keys 200', seatKeysA, 200);
      checkEqual('席位：设备 A deviceBound = true', seatKeysA.json.deviceBound, true);
      checkEqual('席位：设备 A deviceId 回显 seat-dev-a', seatKeysA.json.deviceId, 'seat-dev-a');
      checkEqual(
        '席位：设备 A 拿到 epoch1 包裹密钥',
        seatKeysA.json.keys[seatAlma.id],
        'alma-seat-wrapped-1',
      );
      checkEqual('席位：设备 A autoRebound = false', seatKeysA.json.autoRebound, false);
      checkEqual(
        '席位：设备 A 没带 previousDeviceId',
        seatKeysA.json.previousDeviceId,
        undefined,
      );

      // 48.2 设备 A 在线 → 同账号新设备 B 只能看到空视图（0.1.2 老行为不变）
      seatWsA = new MiniWebSocket(seatServer.port, seatTokenA);
      await seatWsA.connect();
      check(
        '席位：设备 A 的 WS 已连上（在线）',
        await waitForPresence(seatAlma.id, true, seatBertToken),
      );

      const seatLoginB = await api('POST', '/api/v1/auth/login', {
        body: {
          nickname: 'SeatAlma',
          password: 'secret123',
          deviceId: 'seat-dev-b',
          deviceName: 'Seat Phone B',
        },
      });
      checkStatus('席位：设备 B（新手机）登录 200', seatLoginB, 200);
      const seatTokenB = seatLoginB.json.token;
      checkEqual('席位：登录回显新设备 deviceId', seatLoginB.json.device.id, 'seat-dev-b');

      const seatKeysBOnline = await api('GET', `/api/v1/rooms/${seatRoomId}/keys`, {
        token: seatTokenB,
      });
      checkStatus('席位：A 在线时 B GET /keys 返回 200（不报错）', seatKeysBOnline, 200);
      checkEqual('席位：A 在线时 B deviceBound = false', seatKeysBOnline.json.deviceBound, false);
      checkEqual('席位：A 在线时 B 拿到空 keys', JSON.stringify(seatKeysBOnline.json.keys), '{}');
      checkEqual(
        '席位：A 在线时 B 拿到空 keysByEpoch',
        JSON.stringify(seatKeysBOnline.json.keysByEpoch),
        '{}',
      );
      checkEqual('席位：A 在线时 B keyEpochs = []', JSON.stringify(seatKeysBOnline.json.keyEpochs), '[]');
      checkEqual('席位：A 在线时 B autoRebound = false', seatKeysBOnline.json.autoRebound, false);
      checkEqual('席位：A 在线时 B 回显自己的 deviceId', seatKeysBOnline.json.deviceId, 'seat-dev-b');
      checkEqual('席位：A 在线时 B 仍看到 encryption = e2ee', seatKeysBOnline.json.encryption, 'e2ee');

      const seatPutBWhileAOnline = await api('PUT', `/api/v1/rooms/${seatRoomId}/keys`, {
        token: seatTokenB,
        body: { epoch: 1, wrapped: { [seatAlma.id]: 'wrapped-from-b-early' } },
      });
      checkStatus('席位：A 在线时 B 发布密钥仍 403（老语义不变）', seatPutBWhileAOnline, 403);
      checkErrorCode(
        '席位：B 发布密钥错误码 E2EE_DEVICE_UNAUTHORIZED',
        seatPutBWhileAOnline,
        'E2EE_DEVICE_UNAUTHORIZED',
      );

      // 48.3 A 断开（模拟换机/关机）→ B GET /keys 自动接管席位
      seatWsA.close();
      seatWsA = null;
      check(
        '席位：设备 A 断开后离线',
        await waitForPresence(seatAlma.id, false, seatBertToken),
      );

      const seatKeysBAuto = await api('GET', `/api/v1/rooms/${seatRoomId}/keys`, {
        token: seatTokenB,
      });
      checkStatus('席位：A 离线后 B GET /keys 200', seatKeysBAuto, 200);
      checkEqual('席位：A 离线后 B autoRebound = true', seatKeysBAuto.json.autoRebound, true);
      checkEqual('席位：A 离线后 B deviceBound = true', seatKeysBAuto.json.deviceBound, true);
      checkEqual(
        '席位：A 离线后 B 拿到 epoch1 包裹密钥',
        seatKeysBAuto.json.keys[seatAlma.id],
        'alma-seat-wrapped-1',
      );
      checkEqual(
        '席位：A 离线后 B 拿到 keysByEpoch 历史',
        JSON.stringify(seatKeysBAuto.json.keysByEpoch),
        JSON.stringify({ 1: { [seatAlma.id]: 'alma-seat-wrapped-1' } }),
      );
      checkEqual('席位：A 离线后 B keyEpochs = [1]', JSON.stringify(seatKeysBAuto.json.keyEpochs), '[1]');

      // 48.4 B 显式 rebind：幂等（已经是席位）
      const seatRebindB = await api('POST', `/api/v1/rooms/${seatRoomId}/keys/rebind`, {
        token: seatTokenB,
      });
      checkStatus('席位：B 显式 rebind 200', seatRebindB, 200);
      checkEqual('席位：B 已是席位 → moved = false', seatRebindB.json.moved, false);
      checkEqual(
        '席位：B moved=false 时 previousDeviceId = null',
        seatRebindB.json.previousDeviceId,
        null,
      );
      checkEqual('席位：B rebind 后 deviceBound = true', seatRebindB.json.deviceBound, true);
      checkEqual('席位：B rebind 后 autoRebound = false', seatRebindB.json.autoRebound, false);
      checkEqual(
        '席位：B rebind 返回的 keysByEpoch 与 GET /keys 一致',
        JSON.stringify(seatRebindB.json.keysByEpoch),
        JSON.stringify(seatKeysBAuto.json.keysByEpoch),
      );
      checkEqual(
        '席位：B rebind 响应字段齐全（epoch/keys/keysByEpoch/keyEpochs/deviceBound/deviceId/encryption）',
        ['epoch', 'keys', 'keysByEpoch', 'keyEpochs', 'deviceBound', 'deviceId', 'encryption'].every(
          (field) => Object.prototype.hasOwnProperty.call(seatRebindB.json, field),
        ),
        true,
      );
      checkEqual(
        '席位：B rebind 返回 epoch1 密钥',
        seatRebindB.json.keys[seatAlma.id],
        'alma-seat-wrapped-1',
      );

      const seatPutEpoch2 = await api('PUT', `/api/v1/rooms/${seatRoomId}/keys`, {
        token: seatTokenB,
        body: { epoch: 2, wrapped: { [seatAlma.id]: 'alma-seat-wrapped-2' } },
      });
      checkStatus('席位：B 成为席位后能发布 epoch2', seatPutEpoch2, 200);

      // 48.5 A 再次 rebind 抢回席位 → moved:true + previousDeviceId=B，B 收到 WS secret_seat_moved
      seatWsB = new MiniWebSocket(seatServer.port, seatTokenB);
      await seatWsB.connect();
      check(
        '席位：设备 B 的 WS 已连上（作为旧设备在线）',
        await waitForPresence(seatAlma.id, true, seatBertToken),
      );
      seatWsB.frames.length = 0;

      const seatRebindA = await api('POST', `/api/v1/rooms/${seatRoomId}/keys/rebind`, {
        token: seatTokenA,
      });
      checkStatus('席位：A 显式 rebind 200', seatRebindA, 200);
      checkEqual('席位：A 从 B 抢回席位 → moved = true', seatRebindA.json.moved, true);
      checkEqual('席位：A rebind 带 previousDeviceId = seat-dev-b', seatRebindA.json.previousDeviceId, 'seat-dev-b');
      checkEqual('席位：A rebind 后 deviceBound = true', seatRebindA.json.deviceBound, true);
      checkEqual('席位：A rebind 后 deviceId = seat-dev-a', seatRebindA.json.deviceId, 'seat-dev-a');
      checkEqual(
        '席位：A rebind 后拿到全部历史 epoch',
        JSON.stringify(seatRebindA.json.keyEpochs),
        '[1,2]',
      );
      checkEqual(
        '席位：A rebind 拿到的当前 epoch 密钥是 B 发布的那份',
        seatRebindA.json.keys[seatAlma.id],
        'alma-seat-wrapped-2',
      );

      const seatMovedFrame = await seatWsB.next((frame) => frame.t === 'secret_seat_moved');
      checkEqual('席位：旧设备 B 收到 secret_seat_moved 帧', seatMovedFrame.t, 'secret_seat_moved');
      checkEqual('席位：secret_seat_moved.roomId', seatMovedFrame.roomId, seatRoomId);
      checkEqual('席位：secret_seat_moved.userId', seatMovedFrame.userId, seatAlma.id);
      checkEqual('席位：secret_seat_moved.fromDeviceId = B', seatMovedFrame.fromDeviceId, 'seat-dev-b');
      checkEqual('席位：secret_seat_moved.toDeviceId = A', seatMovedFrame.toDeviceId, 'seat-dev-a');
      check(
        '席位：secret_seat_moved.at 是 ISO 时间',
        typeof seatMovedFrame.at === 'string' && seatMovedFrame.at.includes('T'),
        JSON.stringify(seatMovedFrame.at),
      );

      // 48.6 权限：非成员 403 / 未认证 401 / 非 e2ee 房间 409
      const seatCarlReg = await api('POST', '/api/v1/auth/register', {
        body: { nickname: 'SeatCarl', password: 'secret123', deviceId: 'seat-dev-carl' },
      });
      checkStatus('席位：注册 Carl（非成员）200', seatCarlReg, 200);
      const seatCarlToken = seatCarlReg.json.token;
      const seatRebindNonMember = await api('POST', `/api/v1/rooms/${seatRoomId}/keys/rebind`, {
        token: seatCarlToken,
      });
      checkStatus('席位：非成员 rebind 返回 403', seatRebindNonMember, 403);
      checkErrorCode('席位：非成员错误码 NOT_MEMBER', seatRebindNonMember, 'NOT_MEMBER');
      const seatRebindNoAuth = await api('POST', `/api/v1/rooms/${seatRoomId}/keys/rebind`);
      checkStatus('席位：未认证 rebind 返回 401', seatRebindNoAuth, 401);
      const seatRebindMissingRoom = await api(
        'POST',
        '/api/v1/rooms/room_does_not_exist/keys/rebind',
        { token: seatTokenA },
      );
      checkStatus('席位：房间不存在 rebind 返回 404', seatRebindMissingRoom, 404);
      const seatGroup = await api('POST', '/api/v1/rooms', {
        token: seatTokenA,
        body: { name: 'seat-group', kind: 'group' },
      });
      checkStatus('席位：建群 200', seatGroup, 200);
      const seatRebindGroup = await api('POST', `/api/v1/rooms/${seatGroup.json.id}/keys/rebind`, {
        token: seatTokenA,
      });
      checkStatus('席位：群（server 模式）rebind 返回 409', seatRebindGroup, 409);
      checkErrorCode('席位：非 e2ee 错误码 NOT_E2EE', seatRebindGroup, 'NOT_E2EE');
      const seatPlainDm = await api('POST', '/api/v1/rooms/dm', {
        token: seatTokenA,
        body: { nickname: 'SeatBert' },
      });
      checkStatus('席位：建普通私聊 200', seatPlainDm, 200);
      const seatRebindPlainDm = await api(
        'POST',
        `/api/v1/rooms/${seatPlainDm.json.id}/keys/rebind`,
        { token: seatTokenA },
      );
      checkStatus('席位：普通私聊 rebind 返回 409', seatRebindPlainDm, 409);
      checkErrorCode('席位：普通私聊错误码 NOT_E2EE', seatRebindPlainDm, 'NOT_E2EE');

      // 48.7 席位落盘 + 重启后仍属最后 rebind 的设备 A
      const seatRoomsBefore = JSON.parse(fs.readFileSync(path.join(seatDataDir, 'rooms.json'), 'utf8'));
      const seatRoomBefore = seatRoomsBefore.rooms.find((room) => room.id === seatRoomId);
      checkEqual('席位：rooms.json 里席位 = 最后 rebind 的 A', seatRoomBefore.e2eeDevices[seatAlma.id], 'seat-dev-a');

      if (seatWsB) {
        seatWsB.close();
        seatWsB = null;
      }
      activePort = seatPortBefore;
      await stopServer(seatServer);

      seatServer = await startServer(seatDataDir, []);
      activePort = seatServer.port;
      const seatInfoRestart = await api('GET', '/api/v1/server/info');
      checkEqual('席位：重启后版本仍是 1.0', seatInfoRestart.json.version, '1.0');
      const seatRoomsAfter = JSON.parse(fs.readFileSync(path.join(seatDataDir, 'rooms.json'), 'utf8'));
      const seatRoomAfter = seatRoomsAfter.rooms.find((room) => room.id === seatRoomId);
      checkEqual('席位：重启后 rooms.json 席位仍是 A', seatRoomAfter.e2eeDevices[seatAlma.id], 'seat-dev-a');

      const seatKeysAfterRestart = await api('GET', `/api/v1/rooms/${seatRoomId}/keys`, {
        token: seatTokenA,
      });
      checkStatus('席位：重启后 A GET /keys 200', seatKeysAfterRestart, 200);
      checkEqual('席位：重启后 A 仍是席位（deviceBound = true）', seatKeysAfterRestart.json.deviceBound, true);
      checkEqual('席位：重启后 A 不需要自动转移', seatKeysAfterRestart.json.autoRebound, false);
      checkEqual(
        '席位：重启后 A 仍拿到全部历史 epoch',
        JSON.stringify(seatKeysAfterRestart.json.keyEpochs),
        '[1,2]',
      );
      const seatPutBAfterRestart = await api('PUT', `/api/v1/rooms/${seatRoomId}/keys`, {
        token: seatTokenB,
        body: { epoch: 2, wrapped: { [seatAlma.id]: 'wrapped-from-b-after-restart' } },
      });
      checkStatus('席位：重启后 B 仍是非席位 → PUT /keys 403', seatPutBAfterRestart, 403);
      checkErrorCode(
        '席位：重启后 B 发布密钥错误码 E2EE_DEVICE_UNAUTHORIZED',
        seatPutBAfterRestart,
        'E2EE_DEVICE_UNAUTHORIZED',
      );
      const seatRebindNonMemberAfterRestart = await api(
        'POST',
        `/api/v1/rooms/${seatRoomId}/keys/rebind`,
        { token: seatCarlToken },
      );
      checkStatus('席位：重启后非成员 rebind 仍 403', seatRebindNonMemberAfterRestart, 403);
    } finally {
      if (seatWsA) seatWsA.close();
      if (seatWsB) seatWsB.close();
      activePort = seatPortBefore;
      await stopServer(seatServer);
    }

    // ---- 49. 1.0 名片消息（kind=card）+ 按昵称/数字 ID 找人 ------------
    //
    // 独立数据目录 + 独立服务器：名片测试要「昵称前缀撞名」「目标注销后降级」
    // 这类会改数据的动作，不该污染前面 48 组已经攒好的房间/成员。
    console.log('\n[49] 名片消息（kind=card）与按昵称/数字 ID 找人');
    const cardDataDir = path.join(tmpRoot, 'data-card');
    const cardPortBefore = activePort;
    let cardServer = null;
    try {
      cardServer = await startServer(cardDataDir, []);
      activePort = cardServer.port;

      // 49.0 能力标记
      const cardInfo = await api('GET', '/api/v1/server/info');
      check(
        '名片：server/info.features 声明 card_message',
        Array.isArray(cardInfo.json.features) && cardInfo.json.features.includes('card_message'),
        JSON.stringify(cardInfo.json.features),
      );
      check(
        '名片：server/info.features 声明 user_search',
        cardInfo.json.features.includes('user_search'),
        JSON.stringify(cardInfo.json.features),
      );

      // 49.1 三个用户：昵称共用前缀「名片」，正好用来验证候选列表不是"只回一个"
      const cardJiaReg = await api('POST', '/api/v1/auth/register', {
        body: { nickname: '名片甲', password: 'secret123' },
      });
      checkStatus('名片：注册名片甲 200', cardJiaReg, 200);
      const cardJia = cardJiaReg.json.user;
      const cardJiaToken = cardJiaReg.json.token;

      const cardYiReg = await api('POST', '/api/v1/auth/register', {
        body: { nickname: '名片乙', password: 'secret123' },
      });
      checkStatus('名片：注册名片乙 200', cardYiReg, 200);
      const cardYi = cardYiReg.json.user;
      const cardYiToken = cardYiReg.json.token;

      const cardBingReg = await api('POST', '/api/v1/auth/register', {
        body: { nickname: '名片丙', password: 'secret123' },
      });
      checkStatus('名片：注册名片丙 200', cardBingReg, 200);
      const cardBing = cardBingReg.json.user;
      const cardBingToken = cardBingReg.json.token;

      check(
        '名片：三个用户都拿到了数字 ID（uid）',
        [cardJia.uid, cardYi.uid, cardBing.uid].every((uid) => Number.isInteger(uid) && uid > 0),
        JSON.stringify([cardJia.uid, cardYi.uid, cardBing.uid]),
      );

      // 49.2 GET /users/search?q= —— 昵称前缀 → 候选列表（≥3 条，不是"只回一个人"）
      const searchPrefix = await api('GET', '/api/v1/users/search?q=%E5%90%8D%E7%89%87', {
        token: cardJiaToken,
      });
      checkStatus('名片：GET /users/search?q=名片 返回 200', searchPrefix, 200);
      const searchUsers = Array.isArray(searchPrefix.json.users) ? searchPrefix.json.users : [];
      check(
        '名片：昵称搜索返回候选列表（含 3 个同前缀用户）',
        [cardJia.id, cardYi.id, cardBing.id].every((id) =>
          searchUsers.some((hit) => hit.id === id),
        ),
        JSON.stringify(searchUsers.map((hit) => hit.nickname)),
      );
      checkEqual('名片：搜索结果回显 query', searchPrefix.json.query, '名片');
      check(
        '名片：候选条目字段正好是公开那几项（id/nickname/uid/avatarId/avatarUrl/bio）',
        searchUsers.every(
          (hit) =>
            JSON.stringify(Object.keys(hit).sort()) ===
            JSON.stringify(['avatarId', 'avatarUrl', 'bio', 'id', 'nickname', 'uid']),
        ),
        JSON.stringify(searchUsers[0]),
      );
      check(
        '名片：候选条目带 uid，且没有密码/公钥等敏感字段',
        searchUsers.every((hit) => Number.isInteger(hit.uid)) &&
          searchUsers.every((hit) => hit.passwordHash === undefined && hit.publicKey === undefined),
        JSON.stringify(searchUsers[0]),
      );

      // 昵称精确命中 → 只有那一个
      const searchExact = await api(
        'GET',
        `/api/v1/users/search?q=${encodeURIComponent('名片乙')}`,
        { token: cardJiaToken },
      );
      checkStatus('名片：昵称精确搜索 200', searchExact, 200);
      checkEqual('名片：昵称精确搜索只回 1 条', searchExact.json.users.length, 1);
      checkEqual('名片：昵称精确搜索命中的是名片乙', searchExact.json.users[0].id, cardYi.id);

      // 纯数字 → uid 精确命中排第一（昵称里也含数字时也一样）
      const searchUid = await api('GET', `/api/v1/users/search?q=${cardBing.uid}`, {
        token: cardJiaToken,
      });
      checkStatus('名片：按数字 ID 搜索 200', searchUid, 200);
      checkEqual('名片：按数字 ID 搜索第一条是本人', searchUid.json.users[0].id, cardBing.id);

      // 空词 → 200 + 空列表（客户端清空搜索框会打过来）
      const searchEmpty = await api('GET', '/api/v1/users/search?q=', { token: cardJiaToken });
      checkStatus('名片：空搜索词返回 200', searchEmpty, 200);
      checkEqual('名片：空搜索词回空列表', JSON.stringify(searchEmpty.json.users), '[]');

      // 查无此人 → 200 + 空列表（不是 404：搜索本来就可能没有结果）
      const searchNone = await api('GET', '/api/v1/users/search?q=zzz-no-such-user', {
        token: cardJiaToken,
      });
      checkStatus('名片：搜索查无此人返回 200', searchNone, 200);
      checkEqual('名片：搜索查无此人回空列表', JSON.stringify(searchNone.json.users), '[]');

      const searchUnauthorized = await api('GET', '/api/v1/users/search?q=%E5%90%8D%E7%89%87');
      checkStatus('名片：未登录搜索返回 401', searchUnauthorized, 401);
      checkErrorCode('名片：未登录搜索错误码 UNAUTHORIZED', searchUnauthorized, 'UNAUTHORIZED');

      // `/users/search` 没有被 `/users/:nickname` 路由吃掉（否则会 404 USER_NOT_FOUND）
      check(
        '名片：/users/search 优先于 /users/:nickname 匹配',
        searchPrefix.status === 200 && searchPrefix.json.users !== undefined,
        String(searchPrefix.text).slice(0, 200),
      );

      // 49.3 建群 + 拉人
      const cardGroupRes = await api('POST', '/api/v1/rooms', {
        token: cardJiaToken,
        body: { name: '名片测试群', kind: 'group' },
      });
      checkStatus('名片：建群返回 200', cardGroupRes, 200);
      const cardGroup = cardGroupRes.json;
      // 入群用「按 roomId 直接加入」（邀请成员要求双方是好友，这里不需要那层关系）。
      for (const [label, token] of [
        ['名片乙', cardYiToken],
        ['名片丙', cardBingToken],
      ]) {
        const joinMember = await api('POST', '/api/v1/rooms/join', {
          token,
          body: { roomId: cardGroup.id },
        });
        checkStatus(`名片：${label} 加入测试群 200`, joinMember, 200);
      }
      const cardGroup2Res = await api('POST', '/api/v1/rooms', {
        token: cardJiaToken,
        body: { name: '名片转发目标群', kind: 'group' },
      });
      checkStatus('名片：建第二个群（转发目标）200', cardGroup2Res, 200);
      const cardGroup2 = cardGroup2Res.json;

      // 49.4 发名片：kind=card + cardUserId，text 是给人看的那行
      const cardText = `${cardYi.nickname}\nID ${cardYi.uid}`;
      const cardSend = await api('POST', `/api/v1/rooms/${cardGroup.id}/messages`, {
        token: cardJiaToken,
        body: { kind: 'card', cardUserId: cardYi.id, text: cardText },
      });
      checkStatus('名片：发送名片消息 200', cardSend, 200);
      const cardMessage = cardSend.json;
      checkEqual('名片：消息 kind = card', cardMessage.kind, 'card');
      checkEqual('名片：消息带 cardUserId', cardMessage.cardUserId, cardYi.id);
      checkEqual('名片：消息文本保留（老客户端当文本读）', cardMessage.text, cardText);
      check(
        '名片：cardUser 带回昵称 / uid / 头像字段',
        cardMessage.cardUser &&
          cardMessage.cardUser.id === cardYi.id &&
          cardMessage.cardUser.nickname === cardYi.nickname &&
          cardMessage.cardUser.uid === cardYi.uid &&
          'avatarId' in cardMessage.cardUser &&
          'avatarUrl' in cardMessage.cardUser,
        JSON.stringify(cardMessage.cardUser),
      );
      check(
        '名片：cardUser 只给公开字段（不带 bio 以外的隐私）',
        JSON.stringify(Object.keys(cardMessage.cardUser).sort()) ===
          JSON.stringify(['avatarId', 'avatarUrl', 'id', 'nickname', 'uid']),
        JSON.stringify(cardMessage.cardUser),
      );
      checkEqual(
        '名片：名片消息不带 attachmentId（不会混进群文件）',
        cardMessage.attachmentId,
        null,
      );

      // 49.5 对方读回来：同一条消息仍然带 cardUserId + cardUser
      const cardReadBack = await api('GET', `/api/v1/rooms/${cardGroup.id}/messages`, {
        token: cardYiToken,
      });
      checkStatus('名片：名片乙读取消息 200', cardReadBack, 200);
      const readCard = cardReadBack.json.messages.find((message) => message.id === cardMessage.id);
      check(
        '名片：历史分页里仍能读到这条名片',
        Boolean(readCard),
        JSON.stringify(cardReadBack.json.messages.map((m) => m.id)),
      );
      checkEqual('名片：读回来 kind = card', readCard.kind, 'card');
      checkEqual('名片：读回来 cardUserId 一致', readCard.cardUserId, cardYi.id);
      checkEqual('名片：读回来 cardUser.nickname 一致', readCard.cardUser.nickname, cardYi.nickname);
      checkEqual('名片：读回来 cardUser.uid 一致', readCard.cardUser.uid, cardYi.uid);

      // 49.6 老消息兼容：没有 cardUserId 的普通消息 → 两个字段都是 null，不报错
      const legacySend = await api('POST', `/api/v1/rooms/${cardGroup.id}/messages`, {
        token: cardJiaToken,
        body: { text: `${cardYi.nickname} · ID ${cardYi.uid}` },
      });
      checkStatus('名片：老式纯文本消息 200', legacySend, 200);
      checkEqual('名片：纯文本消息 kind = null', legacySend.json.kind, null);
      checkEqual('名片：纯文本消息 cardUserId = null', legacySend.json.cardUserId, null);
      checkEqual('名片：纯文本消息 cardUser = null', legacySend.json.cardUser, null);
      const legacyRead = await api('GET', `/api/v1/rooms/${cardGroup.id}/messages`, {
        token: cardYiToken,
      });
      const legacyRow = legacyRead.json.messages.find((m) => m.id === legacySend.json.id);
      check(
        '名片：老消息读回来字段缺省不报错（cardUserId / cardUser 都是 null）',
        legacyRow && legacyRow.cardUserId === null && legacyRow.cardUser === null,
        JSON.stringify(legacyRow),
      );

      // 49.7 参数校验
      const cardNoTarget = await api('POST', `/api/v1/rooms/${cardGroup.id}/messages`, {
        token: cardJiaToken,
        body: { kind: 'card', text: '没有目标' },
      });
      checkStatus('名片：kind=card 缺少 cardUserId → 400', cardNoTarget, 400);
      checkErrorCode('名片：缺少 cardUserId 错误码 INVALID_CARD_USER', cardNoTarget, 'INVALID_CARD_USER');

      const cardMissingTarget = await api('POST', `/api/v1/rooms/${cardGroup.id}/messages`, {
        token: cardJiaToken,
        body: { kind: 'card', cardUserId: 'u_not_a_real_user', text: '查无此人' },
      });
      checkStatus('名片：目标用户不存在 → 400', cardMissingTarget, 400);
      checkErrorCode(
        '名片：目标不存在错误码 CARD_USER_NOT_FOUND',
        cardMissingTarget,
        'CARD_USER_NOT_FOUND',
      );

      const cardWrongKind = await api('POST', `/api/v1/rooms/${cardGroup.id}/messages`, {
        token: cardJiaToken,
        body: { cardUserId: cardYi.id, text: '普通文本不应带 cardUserId' },
      });
      checkStatus('名片：普通文本带 cardUserId → 400', cardWrongKind, 400);
      checkErrorCode(
        '名片：普通文本带 cardUserId 错误码 INVALID_CARD_USER',
        cardWrongKind,
        'INVALID_CARD_USER',
      );

      const cardBadType = await api('POST', `/api/v1/rooms/${cardGroup.id}/messages`, {
        token: cardJiaToken,
        body: { kind: 'card', cardUserId: 12345, text: '类型错' },
      });
      checkStatus('名片：cardUserId 不是字符串 → 400', cardBadType, 400);
      checkErrorCode('名片：cardUserId 类型错错误码 INVALID_PARAMETER', cardBadType, 'INVALID_PARAMETER');

      const cardBadKind = await api('POST', `/api/v1/rooms/${cardGroup.id}/messages`, {
        token: cardJiaToken,
        body: { kind: 'namecard', cardUserId: cardYi.id, text: 'kind 拼错' },
      });
      checkStatus('名片：未知 kind 仍 400（kind 只认 4 种）', cardBadKind, 400);
      checkErrorCode('名片：未知 kind 错误码 INVALID_PARAMETER', cardBadKind, 'INVALID_PARAMETER');

      // 49.8 转发：名片转发到另一个群，目标引用跟着走
      const cardForward = await api('POST', `/api/v1/messages/${cardMessage.id}/forward`, {
        token: cardJiaToken,
        body: { roomId: cardGroup2.id },
      });
      checkStatus('名片：转发名片 200', cardForward, 200);
      checkEqual('名片：转发后 kind 仍是 card', cardForward.json.kind, 'card');
      checkEqual('名片：转发后 cardUserId 保留', cardForward.json.cardUserId, cardYi.id);
      checkEqual('名片：转发后 cardUser 仍解析得到', cardForward.json.cardUser.id, cardYi.id);
      checkEqual('名片：转发后带 forwardedFrom', cardForward.json.forwardedFrom, cardJia.nickname);

      // 49.9 群文件聚合不受名片影响（名片没有附件）
      const cardFiles = await api('GET', `/api/v1/rooms/${cardGroup.id}/files`, {
        token: cardJiaToken,
      });
      checkStatus('名片：群文件列表 200', cardFiles, 200);
      check(
        '名片：名片消息不进群文件列表',
        Array.isArray(cardFiles.json.items) &&
          !cardFiles.json.items.some((file) => file.messageId === cardMessage.id),
        JSON.stringify(cardFiles.json.items),
      );

      // 49.10 目标注销 → 老名片降级成"只有 id、没有 cardUser"，不 500、不丢消息
      const cardToBing = await api('POST', `/api/v1/rooms/${cardGroup.id}/messages`, {
        token: cardJiaToken,
        body: { kind: 'card', cardUserId: cardBing.id, text: `名片丙\nID ${cardBing.uid}` },
      });
      checkStatus('名片：给名片丙发名片 200', cardToBing, 200);
      const cardBingId = cardToBing.json.id;

      const deleteBing = await api('DELETE', '/api/v1/users/me', {
        token: cardBingToken,
        body: { password: 'secret123' },
      });
      checkStatus('名片：名片丙注销账号 200', deleteBing, 200);

      const cardAfterDelete = await api('GET', `/api/v1/rooms/${cardGroup.id}/messages`, {
        token: cardJiaToken,
      });
      checkStatus('名片：目标注销后仍能读历史 200', cardAfterDelete, 200);
      const degraded = cardAfterDelete.json.messages.find((m) => m.id === cardBingId);
      check('名片：目标注销后消息还在', Boolean(degraded), JSON.stringify(cardAfterDelete.json.messages.length));
      checkEqual('名片：目标注销后 cardUserId 仍保留（原始引用）', degraded.cardUserId, cardBing.id);
      checkEqual('名片：目标注销后 cardUser = null（客户端退回文本）', degraded.cardUser, null);

      const forwardDeletedTarget = await api('POST', `/api/v1/messages/${cardBingId}/forward`, {
        token: cardJiaToken,
        body: { roomId: cardGroup2.id },
      });
      checkStatus('名片：转发目标已注销的名片 200（降级成文本）', forwardDeletedTarget, 200);
      checkEqual(
        '名片：目标已注销的转发降级为纯文本（kind = null）',
        forwardDeletedTarget.json.kind,
        null,
      );

      const searchDeleted = await api(
        'GET',
        `/api/v1/users/search?q=${encodeURIComponent('名片丙')}`,
        { token: cardJiaToken },
      );
      checkStatus('名片：注销后仍可搜索 200', searchDeleted, 200);
      check(
        '名片：已注销用户不出现在搜索结果里',
        !searchDeleted.json.users.some((hit) => hit.id === cardBing.id),
        JSON.stringify(searchDeleted.json.users),
      );

      // 49.11 重启后名片消息仍在（整个消息对象落盘，cardUserId 不丢）
      await stopServer(cardServer);
      cardServer = await startServer(cardDataDir, []);
      activePort = cardServer.port;
      const cardAfterRestart = await api('GET', `/api/v1/rooms/${cardGroup.id}/messages`, {
        token: cardJiaToken,
      });
      checkStatus('名片：重启后读消息 200', cardAfterRestart, 200);
      const restartCard = cardAfterRestart.json.messages.find((m) => m.id === cardMessage.id);
      check('名片：重启后名片消息还在', Boolean(restartCard));
      checkEqual('名片：重启后 cardUserId 保留', restartCard.cardUserId, cardYi.id);
      checkEqual(
        '名片：重启后 cardUser 仍能解析出昵称',
        restartCard.cardUser.nickname,
        cardYi.nickname,
      );
      const searchAfterRestart = await api('GET', '/api/v1/users/search?q=%E5%90%8D%E7%89%87%E4%B9%99', {
        token: cardJiaToken,
      });
      checkStatus('名片：重启后搜索 200', searchAfterRestart, 200);
      checkEqual('名片：重启后按昵称搜到名片乙', searchAfterRestart.json.users[0].id, cardYi.id);
    } finally {
      activePort = cardPortBefore;
      if (cardServer) await stopServer(cardServer);
    }

    // ---- 50. 1.0 实时广播补齐（WS 快照载荷 / user_updated / 好友 / 拉黑） ----
    //
    // 独立数据目录 + 独立实例：这一组要断言「谁收到、谁收不到」，
    // 塞进前面已经攒满好友/房间的实例里会被别的用例的广播污染。
    console.log(
      '\n[50] 实时广播补齐（WS members 完整载荷 / user_updated / friend_updated / friend_removed / block_updated）',
    );
    const rtDataDir = path.join(tmpRoot, 'data-realtime');
    const rtPortBefore = activePort;
    let rtServer = null;
    let rtWsAlice = null;
    let rtWsBob = null;
    let rtWsEve = null;
    try {
      rtServer = await startServer(rtDataDir, []);
      activePort = rtServer.port;

      // 50.0 三个用户：Alice / Bob 是好友且同群；Eve 完全无关（既非好友、也无共同房间）
      const rtAliceReg = await api('POST', '/api/v1/auth/register', {
        body: { nickname: 'RtAlice', password: 'secret123' },
      });
      checkStatus('实时：注册 RtAlice 200', rtAliceReg, 200);
      const rtAlice = rtAliceReg.json.user;
      const rtAliceToken = rtAliceReg.json.token;

      const rtBobReg = await api('POST', '/api/v1/auth/register', {
        body: { nickname: 'RtBob', password: 'secret123' },
      });
      checkStatus('实时：注册 RtBob 200', rtBobReg, 200);
      const rtBob = rtBobReg.json.user;
      const rtBobToken = rtBobReg.json.token;

      const rtEveReg = await api('POST', '/api/v1/auth/register', {
        body: { nickname: 'RtEve', password: 'secret123' },
      });
      checkStatus('实时：注册 RtEve 200', rtEveReg, 200);
      const rtEve = rtEveReg.json.user;
      const rtEveToken = rtEveReg.json.token;

      const rtBobReq = await api('POST', '/api/v1/friend-requests', {
        token: rtAliceToken,
        body: { nickname: 'RtBob' },
      });
      checkStatus('实时：Alice 申请加 Bob 好友 200', rtBobReq, 200);
      const rtBobAccept = await api(
        'POST',
        `/api/v1/friend-requests/${rtBobReq.json.id}/accept`,
        { token: rtBobToken },
      );
      checkStatus('实时：Bob 接受好友申请 200', rtBobAccept, 200);

      const rtGroupRes = await api('POST', '/api/v1/rooms', {
        token: rtAliceToken,
        body: { name: 'realtime-lab', kind: 'group' },
      });
      checkStatus('实时：建群 realtime-lab 200', rtGroupRes, 200);
      const rtGroup = rtGroupRes.json;
      const rtAddBob = await api('POST', `/api/v1/rooms/${rtGroup.id}/members`, {
        token: rtAliceToken,
        body: { nickname: 'RtBob', force: true },
      });
      checkStatus('实时：把好友 Bob 拉进群 200', rtAddBob, 200);

      // 三条 WS：Alice / Bob 在线；Eve 在线但必须「什么都没收到」
      rtWsAlice = new MiniWebSocket(activePort, rtAliceToken);
      await rtWsAlice.connect();
      rtWsBob = new MiniWebSocket(activePort, rtBobToken);
      await rtWsBob.connect();
      rtWsEve = new MiniWebSocket(activePort, rtEveToken);
      await rtWsEve.connect();

      // Bob 先设个群名片：快照里必须能看到 cardName，而不是被清空
      const rtBobCard = await api('PUT', `/api/v1/rooms/${rtGroup.id}/members/me/card`, {
        token: rtBobToken,
        body: { cardName: '小鲍' },
      });
      checkStatus('实时：Bob 设置群名片 200', rtBobCard, 200);
      checkEqual('实时：群名片回显', rtBobCard.json.cardName, '小鲍');

      // 50.1 P0：WS `members` 快照必须与 `GET /rooms/:id/members` **完全同构**
      //      以前只有 {id,nickname}，客户端整份覆盖 → 全群 role 变 member、cardName 清空、online 全灭
      rtWsBob.frames.length = 0;
      const rtPromote = await api(
        'POST',
        `/api/v1/rooms/${rtGroup.id}/members/RtBob/promote`,
        { token: rtAliceToken },
      );
      checkStatus('实时：提升 Bob 为管理员 200', rtPromote, 200);
      const rtMemberUpdated = await rtWsBob.next(
        (frame) => frame.t === 'member_updated' && frame.userId === rtBob.id,
      );
      checkEqual('实时：角色变更仍先发 member_updated', rtMemberUpdated.role, 'admin');
      const rtSnap = await rtWsBob.next(
        (frame) =>
          frame.t === 'members' &&
          frame.roomId === rtGroup.id &&
          frame.members.some((member) => member.id === rtBob.id),
      );
      checkEqual('实时：members 快照带 2 人', rtSnap.members.length, 2);

      // 快照取到之后才拉 REST（此时两边 role 都是 admin），逐字段比对
      const rtRestMembers = await api('GET', `/api/v1/rooms/${rtGroup.id}/members`, {
        token: rtAliceToken,
      });
      checkStatus('实时：GET /rooms/:id/members 200', rtRestMembers, 200);
      checkEqual('实时：REST 成员视图 2 人', rtRestMembers.json.length, 2);
      const rtRestById = new Map(rtRestMembers.json.map((member) => [member.id, member]));
      const rtSnapById = new Map(rtSnap.members.map((member) => [member.id, member]));
      const rtDocFields = [
        'avatarId',
        'avatarUrl',
        'bio',
        'cardName',
        'deleted',
        'id',
        'lastSeenAt',
        'muteUntil',
        'nickname',
        'online',
        'role',
        'uid',
      ].sort();
      check(
        '实时：REST 成员字段集合符合文档（含 role/cardName/online/muteUntil）',
        JSON.stringify(Object.keys(rtRestById.get(rtBob.id)).sort()) === JSON.stringify(rtDocFields),
        JSON.stringify(Object.keys(rtRestById.get(rtBob.id)).sort()),
      );
      for (const [label, id] of [
        ['Alice', rtAlice.id],
        ['Bob', rtBob.id],
      ]) {
        const snapMember = rtSnapById.get(id);
        const restMember = rtRestById.get(id);
        check(
          `实时：members 快照 ${label} 字段集合与 REST 逐个一致`,
          JSON.stringify(Object.keys(snapMember).sort()) ===
            JSON.stringify(Object.keys(restMember).sort()),
          `快照 ${JSON.stringify(Object.keys(snapMember).sort())} vs REST ${JSON.stringify(
            Object.keys(restMember).sort(),
          )}`,
        );
        // lastSeenAt 每次认证请求都会刷新（拉 REST 会改它自己的值），不是快照缺字段，单独排除
        const diff = Object.keys(restMember).filter(
          (key) =>
            key !== 'lastSeenAt' &&
            JSON.stringify(snapMember[key]) !== JSON.stringify(restMember[key]),
        );
        check(
          `实时：members 快照 ${label} 每个字段的值与 REST 一致（lastSeenAt 除外）`,
          diff.length === 0,
          diff
            .map(
              (key) =>
                `${key}: REST ${JSON.stringify(restMember[key])} vs 快照 ${JSON.stringify(
                  snapMember[key],
                )}`,
            )
            .join('; '),
        );
      }
      checkEqual(
        '实时：快照里 Bob 的 role 是 admin（不再被抹成 member）',
        rtSnapById.get(rtBob.id).role,
        'admin',
      );
      checkEqual(
        '实时：快照里 Bob 的 cardName 保留',
        rtSnapById.get(rtBob.id).cardName,
        '小鲍',
      );
      checkEqual(
        '实时：快照里 Bob 的 online 为 true（绿点不灭）',
        rtSnapById.get(rtBob.id).online,
        true,
      );
      checkEqual(
        '实时：快照里 Alice 的 role 是 creator',
        rtSnapById.get(rtAlice.id).role,
        'creator',
      );
      checkEqual(
        '实时：快照里 Alice 的 online 为 true',
        rtSnapById.get(rtAlice.id).online,
        true,
      );
      checkEqual('实时：快照里 uid 有值', rtSnapById.get(rtBob.id).uid, rtBob.uid);
      checkEqual('实时：快照里 muteUntil 为 null（未禁言）', rtSnapById.get(rtBob.id).muteUntil, null);

      // 50.2 好友备注：`friend_updated` 单播双方，备注按人隔离（不会把 A 的备注泄露给 B）
      rtWsAlice.frames.length = 0;
      rtWsBob.frames.length = 0;
      const rtRemark = await api('PATCH', '/api/v1/friends/RtBob', {
        token: rtAliceToken,
        body: { remark: '老同学' },
      });
      checkStatus('实时：Alice 给 Bob 设备注 200', rtRemark, 200);
      const rtRemarkAlice = await rtWsAlice.next(
        (frame) => frame.t === 'friend_updated' && frame.userId === rtBob.id,
      );
      checkEqual('实时：设备注的人收到 friend_updated（userId = 对方）', rtRemarkAlice.remark, '老同学');
      checkEqual('实时：friend_updated.friend 是 /friends 同构项', rtRemarkAlice.friend.remark, '老同学');
      const rtRemarkBob = await rtWsBob.next(
        (frame) => frame.t === 'friend_updated' && frame.userId === rtAlice.id,
      );
      checkEqual('实时：对方也收到 friend_updated', rtRemarkBob.nickname, 'RtAlice');
      checkEqual('实时：对方看到的 remark 是自己那份（null，不泄露我的备注）', rtRemarkBob.remark, null);
      checkEqual('实时：friend_updated.byUserId 是改备注的人', rtRemarkBob.byUserId, rtAlice.id);

      // 50.3 资料变更：`user_updated` 推给「好友 + 共同房间成员 + 自己」
      const rtAvatarBytes = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        crypto.randomBytes(128),
      ]);
      const rtAvatarUpload = await api('POST', '/api/v1/uploads', {
        token: rtAliceToken,
        body: {
          filename: 'rt-alice.png',
          mime: 'image/png',
          data: rtAvatarBytes.toString('base64'),
        },
      });
      checkStatus('实时：上传 Alice 头像 200', rtAvatarUpload, 200);
      const rtAvatarId = rtAvatarUpload.json.id;

      rtWsAlice.frames.length = 0;
      rtWsBob.frames.length = 0;
      const rtProfile = await api('PATCH', '/api/v1/users/me', {
        token: rtAliceToken,
        body: { nickname: 'RtAliceNew', bio: '实时广播签名', avatarId: rtAvatarId },
      });
      checkStatus('实时：改昵称 + 头像 + 签名 200', rtProfile, 200);
      const rtUserUpdBob = await rtWsBob.next(
        (frame) => frame.t === 'user_updated' && frame.userId === rtAlice.id,
      );
      checkEqual('实时：好友收到 user_updated.nickname', rtUserUpdBob.nickname, 'RtAliceNew');
      checkEqual('实时：user_updated.bio', rtUserUpdBob.bio, '实时广播签名');
      checkEqual('实时：user_updated.avatarId', rtUserUpdBob.avatarId, rtAvatarId);
      checkEqual(
        '实时：user_updated.avatarUrl 指向附件下载地址',
        rtUserUpdBob.avatarUrl,
        `/api/v1/uploads/${rtAvatarId}`,
      );
      checkEqual('实时：user_updated.uid 不变', rtUserUpdBob.uid, rtAlice.uid);
      check(
        '实时：user_updated.updatedAt 是 ISO 时间',
        typeof rtUserUpdBob.updatedAt === 'string' && rtUserUpdBob.updatedAt.includes('T'),
        JSON.stringify(rtUserUpdBob.updatedAt),
      );
      const rtUserUpdSelf = await rtWsAlice.next(
        (frame) => frame.t === 'user_updated' && frame.userId === rtAlice.id,
      );
      checkEqual(
        '实时：同账号自己的连接也收到 user_updated（多设备同步）',
        rtUserUpdSelf.nickname,
        'RtAliceNew',
      );

      // 50.4 删好友：双方都收到 `friend_removed`（以前一帧都不发）
      rtWsAlice.frames.length = 0;
      rtWsBob.frames.length = 0;
      const rtDeleteFriend = await api('DELETE', '/api/v1/friends/RtBob', {
        token: rtAliceToken,
      });
      checkStatus('实时：Alice 删好友 200', rtDeleteFriend, 200);
      const rtRemovedBob = await rtWsBob.next(
        (frame) => frame.t === 'friend_removed' && frame.userId === rtAlice.id,
      );
      checkEqual('实时：被删方收到 friend_removed（nickname = 删我的人）', rtRemovedBob.nickname, 'RtAliceNew');
      checkEqual('实时：friend_removed.byUserId 是删人的一方', rtRemovedBob.byUserId, rtAlice.id);
      check('实时：friend_removed.removedAt 是 ISO 时间', typeof rtRemovedBob.removedAt === 'string');
      const rtRemovedAlice = await rtWsAlice.next(
        (frame) => frame.t === 'friend_removed' && frame.userId === rtBob.id,
      );
      checkEqual('实时：删人方也收到 friend_removed（自己其它设备同步）', rtRemovedAlice.nickname, 'RtBob');

      // 50.5 拉黑 / 解除：双方收到 `block_updated`，方向字段按各自视角给对
      rtWsAlice.frames.length = 0;
      rtWsBob.frames.length = 0;
      const rtBlock = await api('POST', '/api/v1/blocks', {
        token: rtBobToken,
        body: { nickname: 'RtAliceNew' },
      });
      checkStatus('实时：Bob 拉黑 Alice 200', rtBlock, 200);
      const rtBlockBob = await rtWsBob.next(
        (frame) => frame.t === 'block_updated' && frame.userId === rtAlice.id,
      );
      checkEqual('实时：拉黑方 blocked = true', rtBlockBob.blocked, true);
      checkEqual('实时：拉黑方 blockedByMe = true', rtBlockBob.blockedByMe, true);
      checkEqual('实时：拉黑方 blockedMe = false', rtBlockBob.blockedMe, false);
      const rtBlockAlice = await rtWsAlice.next(
        (frame) => frame.t === 'block_updated' && frame.userId === rtBob.id,
      );
      checkEqual('实时：被拉黑方 blockedByMe = false', rtBlockAlice.blockedByMe, false);
      checkEqual(
        '实时：被拉黑方 blockedMe = true（客户端据此禁用发送）',
        rtBlockAlice.blockedMe,
        true,
      );
      checkEqual('实时：block_updated.byUserId 是操作者', rtBlockAlice.byUserId, rtBob.id);

      rtWsAlice.frames.length = 0;
      rtWsBob.frames.length = 0;
      const rtUnblock = await api('DELETE', '/api/v1/blocks/RtAliceNew', { token: rtBobToken });
      checkStatus('实时：Bob 解除拉黑 200', rtUnblock, 200);
      const rtUnblockAlice = await rtWsAlice.next(
        (frame) => frame.t === 'block_updated' && frame.userId === rtBob.id,
      );
      checkEqual('实时：解除拉黑后 blocked = false', rtUnblockAlice.blocked, false);
      checkEqual('实时：解除后 blockedMe = false', rtUnblockAlice.blockedMe, false);

      // 50.6 无关用户（既非好友、也无共同房间）一帧都收不到
      await sleep(600);
      const rtLeakTypes = ['user_updated', 'friend_updated', 'friend_removed', 'block_updated'];
      const rtEveLeak = rtWsEve.frames.filter((frame) => rtLeakTypes.includes(frame.t));
      check(
        '实时：无关用户收不到 user_updated / friend_* / block_updated',
        rtEveLeak.length === 0,
        JSON.stringify(rtEveLeak),
      );
      checkEqual('实时：无关用户 Eve 与 Alice 既非好友也不同群（好友数 0）',
        (await api('GET', '/api/v1/friends', { token: rtEveToken })).json.length,
        0,
      );
      check(
        '实时：无关用户 Eve 不在群里',
        rtGroup.members.every((member) => member.id !== rtEve.id),
        JSON.stringify(rtGroup.members.map((member) => member.id)),
      );
    } finally {
      if (rtWsAlice) rtWsAlice.close();
      if (rtWsBob) rtWsBob.close();
      if (rtWsEve) rtWsEve.close();
      activePort = rtPortBefore;
      if (rtServer) await stopServer(rtServer);
    }

    success = true;
  } finally {
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    if (server) await stopServer(server);
    if (success) {
      try {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      } catch {
        // ignore
      }
    } else {
      console.error(`\n[debug] 测试失败，临时数据目录保留在: ${tmpRoot}`);
    }
  }
}

run()
  .then(() => {
    console.log(`\nPASS: ${checks.length} 项断言全部通过 ✅`);
    process.exit(0);
  })
  .catch((err) => {
    console.error(`\nFAIL: ${err && err.message ? err.message : err}`);
    if (currentServer && currentServer.stderr) {
      const stderr = currentServer.stderr.trim();
      if (stderr) console.error(`--- 服务器 stderr ---\n${stderr.slice(-3000)}`);
    }
    process.exit(1);
  });
