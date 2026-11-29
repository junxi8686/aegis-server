// 手写 RFC 6455 WebSocket 服务端（零依赖）。
//
// 只实现本项目需要的子集：
//   - HTTP Upgrade 握手（Sec-WebSocket-Accept / 版本 13 校验）
//   - 文本帧（0x1）、续帧（0x0）、关闭（0x8）、ping（0x9）、pong（0xA）
//   - 客户端帧必须掩码，服务端发送不掩码
//   - 单帧上限 4MB；收到 ping 自动回 pong（服务端也可主动 ping）
//
// 用法：
//   const wss = attachWebSocketServer(httpServer, {
//     path: '/ws',
//     authorize: (req, url) => ({ user }) | null,   // 返回 null 则回 401
//   });
//   wss.on('connection', (ws) => { ws.on('message', (text) => ...); });

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 4 * 1024 * 1024;

const OPCODE_CONTINUATION = 0x0;
const OPCODE_TEXT = 0x1;
const OPCODE_BINARY = 0x2;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;
const OPCODE_PONG = 0xa;

export class WebSocketConnection extends EventEmitter {
  /**
   * @param {import('node:net').Socket} socket
   * @param {{onFrame?: (bytes: number, opcode: number) => void, onBytesIn?: (bytes: number) => void}} [metrics]
   */
  constructor(socket, metrics = null) {
    super();
    this.socket = socket;
    this.closed = false;
    this.buffer = Buffer.alloc(0);
    this.fragmentOpcode = null;
    this.fragments = [];
    // 0.1.9：带宽计数钩子（服务器侧只读累加，不改协议行为）。
    this.metrics = metrics || null;

    socket.setNoDelay(true);
    socket.on('data', (chunk) => this.onData(chunk));
    socket.on('error', () => this.finish());
    socket.on('end', () => this.finish());
    socket.on('close', () => this.finish());
  }

  /** 服务器侧主动关闭连接（发送 close 帧后关闭 TCP）。 */
  close(code = 1000, reason = '') {
    if (this.closed) return;
    const reasonBuffer = Buffer.from(String(reason).slice(0, 120), 'utf8');
    const payload = Buffer.alloc(2 + reasonBuffer.length);
    payload.writeUInt16BE(code, 0);
    reasonBuffer.copy(payload, 2);
    try {
      this.sendFrame(OPCODE_CLOSE, payload);
    } catch {
      // ignore
    }
    this.closed = true;
    try {
      this.socket.end();
    } catch {
      // ignore
    }
    this.emit('close');
  }

  /** 直接断开 TCP（不握手关闭帧），用于异常清理。 */
  terminate() {
    try {
      this.socket.destroy();
    } catch {
      // ignore
    }
    this.finish();
  }

  sendJson(value) {
    return this.sendText(JSON.stringify(value));
  }

  sendText(text) {
    return this.sendFrame(OPCODE_TEXT, Buffer.from(String(text), 'utf8'));
  }

  ping(payload = Buffer.alloc(0)) {
    return this.sendFrame(OPCODE_PING, Buffer.from(payload));
  }

  sendFrame(opcode, payload) {
    if (this.closed) return false;
    const length = payload.length;
    let header;
    if (length < 126) {
      header = Buffer.alloc(2);
      header[1] = length;
    } else if (length < 65536) {
      header = Buffer.alloc(4);
      header[1] = 126;
      header.writeUInt16BE(length, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(length), 2);
    }
    header[0] = 0x80 | opcode; // FIN + opcode
    try {
      this.socket.write(Buffer.concat([header, payload]));
      if (this.metrics && typeof this.metrics.onFrame === 'function') {
        try {
          this.metrics.onFrame(header.length + payload.length, opcode);
        } catch {
          // 计数失败不能影响发送
        }
      }
      return true;
    } catch {
      this.finish();
      return false;
    }
  }

  finish() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }

  onData(chunk) {
    if (this.closed) return;
    if (this.metrics && typeof this.metrics.onBytesIn === 'function') {
      try {
        this.metrics.onBytesIn(chunk.length);
      } catch {
        // 计数失败不能影响收包
      }
    }
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);

    for (;;) {
      if (this.closed) {
        this.buffer = Buffer.alloc(0);
        return;
      }
      if (this.buffer.length < 2) return;

      const first = this.buffer[0];
      const second = this.buffer[1];
      const fin = (first & 0x80) !== 0;
      const rsv = first & 0x70;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;

      if (rsv !== 0) {
        this.close(1002, '不支持的扩展位');
        return;
      }
      if (length === 126) {
        if (this.buffer.length < 4) return;
        length = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) return;
        const big = this.buffer.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME_BYTES)) {
          this.close(1009, '帧过大');
          return;
        }
        length = Number(big);
        offset = 10;
      }
      if (length > MAX_FRAME_BYTES) {
        this.close(1009, '帧过大');
        return;
      }
      if (!masked) {
        this.close(1002, '客户端数据帧必须使用掩码');
        return;
      }
      if (this.buffer.length < offset + 4) return;
      const maskKey = this.buffer.subarray(offset, offset + 4);
      offset += 4;
      if (this.buffer.length < offset + length) return;

      const framed = this.buffer.subarray(offset, offset + length);
      this.buffer = this.buffer.subarray(offset + length);

      const payload = Buffer.allocUnsafe(length);
      for (let i = 0; i < length; i += 1) {
        payload[i] = framed[i] ^ maskKey[i & 3];
      }

      this.handleFrame(fin, opcode, payload);
    }
  }

  handleFrame(fin, opcode, payload) {
    if (opcode === OPCODE_CLOSE) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
      this.close(code === 1005 ? 1000 : code, '');
      return;
    }
    if (opcode === OPCODE_PING) {
      this.sendFrame(OPCODE_PONG, payload);
      return;
    }
    if (opcode === OPCODE_PONG) {
      this.emit('pong', payload);
      return;
    }
    if (opcode === OPCODE_TEXT || opcode === OPCODE_BINARY) {
      if (this.fragmentOpcode !== null) {
        this.close(1002, '非预期的数据帧');
        return;
      }
      if (!fin) {
        this.fragmentOpcode = opcode;
        this.fragments = [payload];
        return;
      }
      this.emitPayload(opcode, payload);
      return;
    }
    if (opcode === OPCODE_CONTINUATION) {
      if (this.fragmentOpcode === null) {
        this.close(1002, '非预期的续帧');
        return;
      }
      this.fragments.push(payload);
      const total = this.fragments.reduce((sum, part) => sum + part.length, 0);
      if (total > MAX_FRAME_BYTES) {
        this.close(1009, '帧过大');
        return;
      }
      if (!fin) return;
      const complete = Buffer.concat(this.fragments);
      const originalOpcode = this.fragmentOpcode;
      this.fragmentOpcode = null;
      this.fragments = [];
      this.emitPayload(originalOpcode, complete);
      return;
    }
    this.close(1002, '未知操作码');
  }

  emitPayload(opcode, payload) {
    if (opcode === OPCODE_BINARY) {
      this.emit('binary', payload);
      return;
    }
    this.emit('message', payload.toString('utf8'));
  }
}

function rejectUpgrade(socket, status, statusText) {
  try {
    socket.write(`HTTP/1.1 ${status} ${statusText}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {
    // ignore
  }
  try {
    socket.destroy();
  } catch {
    // ignore
  }
}

/**
 * 在 http.Server 上挂载 WebSocket 升级处理。
 * @param {import('node:http').Server} server
 * @param {{path?: string, authorize?: (req: import('node:http').IncomingMessage, url: URL) => any}} [options]
 */
export function attachWebSocketServer(server, options = {}) {
  const wss = new EventEmitter();
  /** @type {Set<WebSocketConnection>} */
  wss.connections = new Set();
  const expectedPath = options.path || '/ws';

  server.on('upgrade', (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }
    if (url.pathname !== expectedPath) {
      rejectUpgrade(socket, 404, 'Not Found');
      return;
    }

    const upgrade = String(req.headers.upgrade || '').toLowerCase();
    const key = req.headers['sec-websocket-key'];
    const version = String(req.headers['sec-websocket-version'] || '');
    if (upgrade !== 'websocket' || !key || version !== '13') {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }

    let context = null;
    if (typeof options.authorize === 'function') {
      try {
        context = options.authorize(req, url);
      } catch {
        context = null;
      }
      if (context === null || context === undefined || context === false) {
        rejectUpgrade(socket, 401, 'Unauthorized');
        return;
      }
    }

    const accept = crypto
      .createHash('sha1')
      .update(String(key) + WS_GUID)
      .digest('base64');

    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '',
        '',
      ].join('\r\n'),
    );

    if (head && head.length > 0) socket.unshift(head);

    const ws = new WebSocketConnection(socket, options.metrics || null);
    ws.context = context;
    ws.request = req;
    ws.url = url;
    wss.connections.add(ws);
    ws.on('close', () => wss.connections.delete(ws));
    wss.emit('connection', ws, req, url);
  });

  return wss;
}
