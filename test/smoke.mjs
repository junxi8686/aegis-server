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
//   E2EE 存储（publicKey、房间包裹密钥、消息 enc 元数据）/
//   已读回执 / 在线状态 / 好友验证（含备注）/ 拉黑 / 改昵称 / 房间成员管理 /
//   群/频道角色权限（权限矩阵、频道只读）/ 邀请链接 / 加入审批 / 踢人退群删群 /
//   通话信令中继（offer/answer/ice/hangup/busy/reject、离线不可用、非好友拒绝）/
//   房间名唯一 / 房间搜索 / 语音消息 durationMs / 好友申请 WS 推送 / 转让服主 /
//   注销账号（服主需先转让 / 旧 token 401 / 昵称重注 / 群成员已注销 / 群主墓碑 / 历史保留）/
//   流式二进制上传 / 超限 413 / 并发 429 / Range 下载 / 服务器头像 /
//   /server/info 能力协商 / admin/logs（脱敏）/ 按 roomId 加入/申请（join_request 推送）/
//   重启后的保留期清理 + 设置/社交/房间数据持久化 + retentionDays 立即生效。
//
// 用法：node server/test/smoke.mjs
// 全部通过：打印 PASS 并 exit 0；任一失败：打印 FAIL 并 exit 1。

import http from 'node:http';
import crypto from 'node:crypto';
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
  constructor(port, token) {
    this.port = port;
    this.token = token;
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
        path: `/ws?token=${encodeURIComponent(this.token)}`,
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
    checkEqual('Alice 的房间数为 3', roomList.json.length, 3);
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
    checkEqual('stats.rooms = 4', stats.rooms, 4);
    checkEqual('stats.channels = 2', stats.channels, 2);
    checkEqual('stats.groups = 1', stats.groups, 1);
    checkEqual('stats.dms = 1', stats.dms, 1);
    check('stats.messages > 0', stats.messages > 0);
    check('stats.storageBytes > 0', stats.storageBytes > 0);
    checkEqual('stats.retentionDays = 30', stats.retentionDays, 30);

    const bobStats = await api('GET', '/api/v1/admin/stats', { token: bobToken });
    checkStatus('非 owner 获取统计返回 403', bobStats, 403);
    checkErrorCode('非 owner 统计错误码 FORBIDDEN', bobStats, 'FORBIDDEN');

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

    // 房间密钥：以 Alice/Bob 的私聊房间为例，服务器只存 per-recipient 包裹 blob
    const putKeys1 = await api('PUT', `/api/v1/rooms/${dm.id}/keys`, {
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

    const aliceKeys1 = await api('GET', `/api/v1/rooms/${dm.id}/keys`, { token: aliceToken2 });
    checkStatus('成员 GET 房间密钥返回 200', aliceKeys1, 200);
    checkEqual('GET 返回当前 epoch', aliceKeys1.json.epoch, 1);
    checkEqual(
      'Alice 只拿到自己那份包裹密钥',
      aliceKeys1.json.keys[alice.id],
      'alice-wrapped-epoch1',
    );
    checkEqual('响应中只有自己一份密钥', Object.keys(aliceKeys1.json.keys).length, 1);
    check('响应不包含其他成员的包裹密钥', !(bob.id in aliceKeys1.json.keys));

    const bobKeys1 = await api('GET', `/api/v1/rooms/${dm.id}/keys`, { token: bobToken });
    checkEqual('Bob 拿到自己的包裹密钥', bobKeys1.json.keys[bob.id], 'bob-wrapped-epoch1');

    await api('PUT', `/api/v1/rooms/${dm.id}/keys`, {
      token: bobToken,
      body: { epoch: 1, wrapped: { [alice.id]: 'alice-wrapped-epoch1b' } },
    });
    const aliceKeysMerged = await api('GET', `/api/v1/rooms/${dm.id}/keys`, { token: aliceToken2 });
    checkEqual(
      '同 epoch 再次 PUT 合并覆盖',
      aliceKeysMerged.json.keys[alice.id],
      'alice-wrapped-epoch1b',
    );
    checkEqual('合并后 epoch 不变', aliceKeysMerged.json.epoch, 1);

    await api('PUT', `/api/v1/rooms/${dm.id}/keys`, {
      token: aliceToken2,
      body: {
        epoch: 2,
        wrapped: { [alice.id]: 'alice-wrapped-epoch2', [bob.id]: 'bob-wrapped-epoch2' },
      },
    });
    const aliceKeys2 = await api('GET', `/api/v1/rooms/${dm.id}/keys`, { token: aliceToken2 });
    checkEqual('新 epoch 推进到 epoch 2', aliceKeys2.json.epoch, 2);
    checkEqual('GET 返回新 epoch 的包裹密钥', aliceKeys2.json.keys[alice.id], 'alice-wrapped-epoch2');

    const nonMemberPutKeys = await api('PUT', `/api/v1/rooms/${dm.id}/keys`, {
      token: earlToken,
      body: { epoch: 3, wrapped: { [alice.id]: 'evil' } },
    });
    checkStatus('非成员写入房间密钥返回 403', nonMemberPutKeys, 403);
    checkErrorCode('非成员密钥错误码 NOT_MEMBER', nonMemberPutKeys, 'NOT_MEMBER');

    const nonMemberGetKeys = await api('GET', `/api/v1/rooms/${dm.id}/keys`, {
      token: earlToken,
    });
    checkStatus('非成员读取房间密钥返回 403', nonMemberGetKeys, 403);

    const badEpoch = await api('PUT', `/api/v1/rooms/${dm.id}/keys`, {
      token: aliceToken2,
      body: { epoch: 0, wrapped: { [alice.id]: 'x' } },
    });
    checkStatus('epoch 非法返回 400', badEpoch, 400);
    const badWrapped = await api('PUT', `/api/v1/rooms/${dm.id}/keys`, {
      token: aliceToken2,
      body: { epoch: 2, wrapped: 'not-object' },
    });
    checkStatus('wrapped 非对象返回 400', badWrapped, 400);
    const badWrappedValue = await api('PUT', `/api/v1/rooms/${dm.id}/keys`, {
      token: aliceToken2,
      body: { epoch: 2, wrapped: { [alice.id]: 123 } },
    });
    checkStatus('wrapped 值非法返回 400', badWrappedValue, 400);

    // 消息 enc 元数据 + base64 密文 text（服务器不解析）
    const cipher1 = crypto.randomBytes(96).toString('base64');
    const enc1 = {
      v: 1,
      alg: 'AES-256-GCM',
      epoch: 2,
      iv: crypto.randomBytes(12).toString('base64'),
    };
    const encMessageResponse = await api('POST', `/api/v1/rooms/${channel.id}/messages`, {
      token: aliceToken2,
      body: { text: cipher1, enc: enc1, clientMsgId: 'cmid-enc-1' },
    });
    checkStatus('发送带 enc 的密文消息返回 200', encMessageResponse, 200);
    const encMessage = encMessageResponse.json;
    checkEqual('密文 text 原样返回', encMessage.text, cipher1);
    checkEqual('enc 元数据原样返回', JSON.stringify(encMessage.enc), JSON.stringify(enc1));

    const cipher2 = crypto.randomBytes(96).toString('base64');
    const enc2 = { v: 1, alg: 'AES-256-GCM', epoch: 3 };
    const encEdited = await api('PATCH', `/api/v1/messages/${encMessage.id}`, {
      token: aliceToken2,
      body: { text: cipher2, enc: enc2 },
    });
    checkStatus('编辑密文消息返回 200', encEdited, 200);
    checkEqual('编辑后密文更新', encEdited.json.text, cipher2);
    checkEqual('编辑后 enc 更新', JSON.stringify(encEdited.json.enc), JSON.stringify(enc2));

    const encInList = await api(
      'GET',
      `/api/v1/rooms/${channel.id}/messages?afterSeq=0&limit=500`,
      { token: aliceToken2 },
    );
    const encMessageInList = encInList.json.messages.find(
      (message) => message.id === encMessage.id,
    );
    check(
      '消息列表返回 enc 元数据',
      Boolean(encMessageInList) &&
        encMessageInList.text === cipher2 &&
        JSON.stringify(encMessageInList.enc) === JSON.stringify(enc2),
    );

    const channelBoxWithEnc = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'messages', `${channel.id}.json`), 'utf8'),
    );
    const encStored = channelBoxWithEnc.messages.find((message) => message.id === encMessage.id);
    check('数据文件中 text 存的是密文', Boolean(encStored) && encStored.text === cipher2);
    check(
      '数据文件中消息只含 opaque enc 元数据',
      Boolean(encStored) && encStored.enc && encStored.enc.alg === 'AES-256-GCM',
    );

    const badEncType = await api('POST', `/api/v1/rooms/${channel.id}/messages`, {
      token: aliceToken2,
      body: { text: 'x', enc: 'not-an-object' },
    });
    checkStatus('enc 非对象返回 400', badEncType, 400);
    checkErrorCode('enc 类型错误码 INVALID_PARAMETER', badEncType, 'INVALID_PARAMETER');

    // WS 广播同样原样透传密文与 enc
    const cipherWs = crypto.randomBytes(48).toString('base64');
    const encWs = { v: 1, alg: 'AES-256-GCM', epoch: 2 };
    const encWsConnection = new MiniWebSocket(activePort, aliceToken2);
    await encWsConnection.connect();
    encWsConnection.send({
      t: 'send',
      roomId: channel.id,
      text: cipherWs,
      enc: encWs,
      clientMsgId: 'cmid-enc-ws',
    });
    const wsEncFrame = await encWsConnection.next(
      (frame) =>
        frame.t === 'message' &&
        frame.message &&
        frame.message.clientMsgId === 'cmid-enc-ws',
    );
    checkEqual('WS 广播消息保留密文 text', wsEncFrame.message.text, cipherWs);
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

    const addBobToTeam = await api('POST', `/api/v1/rooms/${teamRoom.id}/members`, {
      token: aliceToken2,
      body: { nickname: 'Bob' },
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
      body: { nickname: 'Bob' },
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
    checkEqual('server/info.version = 1.8.0', info17.json.version, '1.8.0');
    checkEqual('server/info.name 跟随服务器设置（Aegis Community）', info17.json.name, 'Aegis Community');
    checkEqual('server/info.apiVersion = 1.7', info17.json.apiVersion, '1.7');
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
    checkEqual('重启后 server/info.version 仍为 1.8.0', infoAfterRestart17.json.version, '1.8.0');
    checkEqual(
      '重启后 server/info.avatarId 保留',
      infoAfterRestart17.json.avatarId,
      avatarUploadId,
    );

    const keysAfterRestart = await api('GET', `/api/v1/rooms/${dm.id}/keys`, {
      token: aliceToken2,
    });
    checkStatus('重启后读取房间密钥返回 200', keysAfterRestart, 200);
    checkEqual('房间密钥 epoch 重启后保留', keysAfterRestart.json.epoch, 2);
    checkEqual(
      'Alice 的包裹密钥重启后仍可读取',
      keysAfterRestart.json.keys[alice.id],
      'alice-wrapped-epoch2',
    );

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
