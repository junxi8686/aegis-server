// 零依赖的环形内存日志（用于 GET /admin/logs 排查“无法连接/上传失败”）。
//
// 设计：
//   - 固定容量（默认 1000 条）环形缓冲，写入 O(1)，内存有界；
//   - 每条 { time, level, event, detail }，detail 会做脱敏与长度截断；
//   - 脱敏：token/password/authorization/secret/publicKey/privateKey/data/
//     ciphertext/text/content/sdp/candidate 等键直接替换为 '[redacted]'，
//     字符串截断到 300 字符，数组/对象深度限制 3 层。
//   - 不写文件、不打 stdout（避免影响服务器日志与性能）。

const MAX_STRING = 300;
const MAX_DETAIL_DEPTH = 3;
const SENSITIVE_KEY =
  /(token|password|authorization|secret|publickey|privatekey|^data$|ciphertext|^text$|content|^sdp$|candidate|invitecode)/i;

function redactValue(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Error) {
    return { name: value.name, message: String(value.message || '').slice(0, MAX_STRING) };
  }
  if (depth >= MAX_DETAIL_DEPTH) return '[depth-limit]';
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => redactValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (SENSITIVE_KEY.test(key)) {
        out[key] = '[redacted]';
        continue;
      }
      out[key] = redactValue(item, depth + 1);
    }
    return out;
  }
  return String(value).slice(0, MAX_STRING);
}

export class RingLogger {
  constructor(capacity = 1000) {
    this.capacity = Number.isInteger(capacity) && capacity > 0 ? capacity : 1000;
    /** @type {Array<{time: string, level: string, event: string, detail: any}>} */
    this.entries = [];
  }

  log(level, event, detail) {
    try {
      this.entries.push({
        time: new Date().toISOString(),
        level: String(level || 'info'),
        event: String(event || 'event'),
        detail: detail === undefined ? null : redactValue(detail),
      });
      if (this.entries.length > this.capacity) {
        this.entries.splice(0, this.entries.length - this.capacity);
      }
    } catch {
      // 日志本身不允许影响业务。
    }
  }

  info(event, detail) {
    this.log('info', event, detail);
  }

  warn(event, detail) {
    this.log('warn', event, detail);
  }

  error(event, detail) {
    this.log('error', event, detail);
  }

  /** 最近 lines 条（1..capacity），按时间正序返回。 */
  list(lines = 200) {
    const count = Number.isInteger(lines) ? Math.min(Math.max(lines, 1), this.capacity) : 200;
    return this.entries.slice(-count).map((entry) => ({ ...entry }));
  }
}

export const redact = redactValue;
