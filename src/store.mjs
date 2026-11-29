// 零依赖 JSON 持久化层。
//
// 数据布局（全部位于 --data 指定的数据目录下）：
//   meta.json                 服务器元信息（owner、数据版本、顺序数字 ID 计数器 nextUid 等）
//   users.json                用户列表（密码只存 scrypt 哈希；含 uid（0.1.4 顺序数字 ID）、
//                             publicKey/blocked、bio / avatarId / lastSeenAt 资料字段）
//   sessions.json             会话（只存 token 的 sha256 哈希；设备 id/名称、
//                             最后活跃时间、撤销标记）
//   rooms.json                房间列表（channel / group / dm，含角色/权限/邀请码、
//                             E2EE 包裹密钥、已读回执）
//   messages/<roomId>.json    每个房间一个消息文件 { roomId, lastSeq, messages: [] }
//   settings.json             管理端保存的运行时设置（覆盖 config.json 默认值）
//   uploads.json              附件元数据（上传者、mime、随机存储文件名）
//   uploads/<随机名>.bin      附件原始字节（服务器不解析内容）
//   posts.json                动态 / 帖子（作者快照、text、attachmentId、archived）
//   friends.json              好友关系（对称；createdAt / remark）
//   friend-requests.json      好友申请（pending / accepted / rejected）
//   join-requests.json        房间加入申请（pending / approved / rejected）
//   migrations.json           设备迁移（换手机）信令：8 位一次性迁移码、发起/接管设备、
//                             状态与过期时间（0.1.6；不存任何密钥或消息内容）
//   migrations/<随机名>.blob  迁移中转包的原始字节（服务器只存不透明字节，不解析、不落明文）
//
// 所有写入都走 writeJsonAtomic：先写同目录临时文件，再 rename 覆盖，
// 保证进程崩溃/断电时不会留下半截 JSON。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const DATA_VERSION = 1;

export const nowIso = () => new Date().toISOString();

export function newId(prefix) {
  return `${prefix}_${crypto.randomUUID()}`;
}

// ---- 0.1.6 设备迁移（换手机）码 ----
/** 迁移码长度：8 位，二维码/手输都够用。 */
export const MIGRATE_CODE_LENGTH = 8;
/**
 * 迁移码字符集（31 个）：数字 2-9 + 大写字母去掉 I / L（和 1 看错）。
 * 0 与 O 不在集合里，`0/O/1/I/L` 这类混淆字符一个都不出现。
 */
export const MIGRATE_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

/**
 * 随机迁移码（默认 8 位）。用 `crypto.randomInt` 取值（无模偏差），
 * 是否与已有码冲突由调用方（Store.createMigration）重试处理。
 */
export function newMigrationCode(length = MIGRATE_CODE_LENGTH) {
  const count = Math.max(1, Number(length) || MIGRATE_CODE_LENGTH);
  let code = '';
  for (let i = 0; i < count; i += 1) {
    code += MIGRATE_CODE_ALPHABET[crypto.randomInt(MIGRATE_CODE_ALPHABET.length)];
  }
  return code;
}

/** 好友关系的对称 key：两个 userId 排序后用 | 连接。 */
export function friendshipKey(userIdA, userIdB) {
  return [String(userIdA), String(userIdB)].sort().join('|');
}

/** 房间权限位（角色 creator/admin 恒有全部权限，member 看 defaultPermissions）。 */
export const ROOM_PERMISSION_KEYS = [
  'sendMessages',
  'pinMessages',
  'inviteUsers',
  'kickUsers',
  'changeInfo',
  'deleteMessages',
];

/** 新建房间的默认成员权限。频道默认“仅管理员发言”。 */
export const DEFAULT_ROOM_PERMISSIONS = {
  channel: {
    sendMessages: false,
    pinMessages: false,
    inviteUsers: true,
    kickUsers: false,
    changeInfo: false,
    deleteMessages: false,
  },
  group: {
    sendMessages: true,
    pinMessages: false,
    inviteUsers: true,
    kickUsers: false,
    changeInfo: false,
    deleteMessages: false,
  },
  dm: {
    sendMessages: true,
    pinMessages: true,
    inviteUsers: false,
    kickUsers: false,
    changeInfo: false,
    deleteMessages: false,
  },
  // 全服公告频道：所有人隐式可读，普通成员没有任何管理/发言权限；
  // 只有服主（creator）与服主指定的发布人（announcementPosters + 服务器开关）能发。
  announcement: {
    sendMessages: false,
    pinMessages: false,
    inviteUsers: false,
    kickUsers: false,
    changeInfo: false,
    deleteMessages: false,
  },
};

/**
 * 房间加密模式（0.1.2 Telegram 式双模式）：
 *   - `server`：普通聊天/群/频道/DM，密钥由服务器保管，消息明文 `text` 存储（TLS 传输），
 *               多设备/换机天然无缝；
 *   - `e2ee`：**只允许 1:1 私聊（kind:"dm"）** 的私密聊天，服务器只存 per-recipient 包裹
 *               密钥与 `enc` 信封，绝不落明文。
 * 互斥：一个房间任意时刻只有一种模式，创建后不可更改。
 */
export const ROOM_ENCRYPTION_SERVER = 'server';
export const ROOM_ENCRYPTION_E2EE = 'e2ee';
export const ROOM_ENCRYPTION_MODES = [ROOM_ENCRYPTION_SERVER, ROOM_ENCRYPTION_E2EE];
export const DEFAULT_ROOM_ENCRYPTION = ROOM_ENCRYPTION_SERVER;

/**
 * 每个用户每房间保留的设备级已读明细条数上限（0.1.5）。
 * 每次不带 deviceId 登录都会生成新的 deviceId，长期下来明细会无限膨胀；
 * 超过上限时按 updatedAt 丢掉最旧的条目——用户级折叠值存在 `room.reads` 里，
 * 丢明细**不会**让已读位置回退。
 */
export const MAX_READ_DEVICES_PER_USER = 20;

// ---- 0.1.10 QQ 式群功能（群名片 / 精华消息 / 群投票）---------------------
/** 群名片（群内昵称）最大字符数（按 code point 计，和昵称同尺子）。 */
export const MAX_ROOM_CARD_NAME_LENGTH = 32;
/** 每个房间保留的精华消息条数上限：超出后**丢最旧**的（append 顺序即时间顺序）。 */
export const MAX_ROOM_HIGHLIGHTS = 200;
/** 每个房间保留的群投票个数上限：超出后**丢最旧**的。 */
export const MAX_ROOM_POLLS = 50;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 统一补齐房间的角色/权限/描述/邀请码等字段（兼容 1.2.0 旧数据）。
 * 返回 true 表示发生了迁移，需要落盘。
 */
function normalizeRoomRecord(room) {
  let migrated = false;
  const before = {
    creatorId: room.creatorId,
    creatorDeleted: room.creatorDeleted,
    roles: room.roles,
    defaultPermissions: room.defaultPermissions,
    description: room.description,
    joinApproval: room.joinApproval,
    inviteCode: room.inviteCode,
    muteAll: room.muteAll,
    muteAllUntil: room.muteAllUntil,
    mutes: room.mutes,
    notice: room.notice,
    noticeReads: room.noticeReads,
    announcementPosters: room.announcementPosters,
    publicRead: room.publicRead,
    publicWrite: room.publicWrite,
    encryption: room.encryption,
    e2eeDevices: room.e2eeDevices,
    // 0.1.8 截屏保护
    screenProtected: room.screenProtected,
    // 0.1.5 多设备
    deviceReads: room.deviceReads,
    drafts: room.drafts,
    // 0.1.10 群名片 / 精华消息 / 群投票
    cards: room.cards,
    highlights: room.highlights,
    polls: room.polls,
  };
  room.members = Array.isArray(room.members) ? room.members : [];
  // 全服公告频道是隐式成员房间（members 恒为空），creatorId 不能因为不在 members 里被清掉。
  const implicitMemberRoom = room.kind === 'announcement';
  if (
    typeof room.creatorId !== 'string' ||
    (!implicitMemberRoom && !room.members.includes(room.creatorId))
  ) {
    room.creatorId = room.members[0] || null;
  }
  if (typeof room.creatorDeleted !== 'boolean') room.creatorDeleted = false;
  if (typeof room.description !== 'string') room.description = '';
  const defaults = DEFAULT_ROOM_PERMISSIONS[room.kind] || DEFAULT_ROOM_PERMISSIONS.group;
  if (!isPlainObject(room.defaultPermissions)) {
    room.defaultPermissions = { ...defaults };
  } else {
    for (const key of ROOM_PERMISSION_KEYS) {
      if (typeof room.defaultPermissions[key] !== 'boolean') {
        room.defaultPermissions[key] = defaults[key];
      }
    }
  }
  if (!isPlainObject(room.roles)) room.roles = {};
  for (const memberId of room.members) {
    if (!Object.prototype.hasOwnProperty.call(room.roles, memberId)) {
      room.roles[memberId] = memberId === room.creatorId ? 'creator' : 'member';
    }
  }
  for (const roleUserId of Object.keys(room.roles)) {
    if (!room.members.includes(roleUserId)) delete room.roles[roleUserId];
  }
  if (room.creatorId) room.roles[room.creatorId] = 'creator';
  if (typeof room.joinApproval !== 'boolean') room.joinApproval = false;
  if (room.inviteCode !== null && typeof room.inviteCode !== 'string') room.inviteCode = null;
  if (room.inviteCode === undefined) room.inviteCode = null;
  room.currentEpoch = Number.isInteger(room.currentEpoch) && room.currentEpoch >= 0
    ? room.currentEpoch
    : 0;
  if (!isPlainObject(room.roomKeys)) room.roomKeys = {};
  if (!isPlainObject(room.reads)) room.reads = {};
  // ---- 0.1.5 多设备：按设备上报的已读位置（userId -> deviceId -> {lastReadSeq, updatedAt}） ----
  // room.reads 保持“用户级折叠值”不变（对端 readBy / 现有接口语义），deviceReads 只是明细。
  if (!isPlainObject(room.deviceReads)) room.deviceReads = {};
  for (const [readUserId, devices] of Object.entries(room.deviceReads)) {
    if (!isPlainObject(devices)) {
      delete room.deviceReads[readUserId];
      continue;
    }
    for (const [readDeviceId, entry] of Object.entries(devices)) {
      if (
        !isPlainObject(entry) ||
        !Number.isInteger(entry.lastReadSeq) ||
        entry.lastReadSeq < 0
      ) {
        delete devices[readDeviceId];
        continue;
      }
      if (typeof entry.updatedAt !== 'string') entry.updatedAt = null;
    }
    if (Object.keys(devices).length === 0) delete room.deviceReads[readUserId];
  }
  // ---- 0.1.5 多设备：草稿（每房间每用户一份，跨设备共享；空串即删除） ----
  if (!isPlainObject(room.drafts)) room.drafts = {};
  for (const [draftUserId, entry] of Object.entries(room.drafts)) {
    if (!isPlainObject(entry) || typeof entry.text !== 'string' || entry.text === '') {
      delete room.drafts[draftUserId];
      continue;
    }
    if (typeof entry.updatedAt !== 'string') entry.updatedAt = null;
  }
  // ---- 群管理扩展（0.1.1）：全员禁言 / 个人禁言 / 群公告板 / 全服公告发布人 ----
  if (typeof room.muteAll !== 'boolean') room.muteAll = false;
  if (room.muteAllUntil !== null && typeof room.muteAllUntil !== 'string') room.muteAllUntil = null;
  if (room.muteAllUntil === undefined) room.muteAllUntil = null;
  if (!isPlainObject(room.mutes)) room.mutes = {};
  for (const [mutedUserId, entry] of Object.entries(room.mutes)) {
    if (!isPlainObject(entry) || typeof entry.until !== 'string' || !entry.until) {
      delete room.mutes[mutedUserId];
      continue;
    }
    if (typeof entry.updatedAt !== 'string') entry.updatedAt = null;
    if (typeof entry.by !== 'string') entry.by = null;
  }
  if (!isPlainObject(room.notice)) {
    room.notice = { text: '', updatedAt: null, updatedBy: null };
  } else {
    if (typeof room.notice.text !== 'string') room.notice.text = '';
    if (typeof room.notice.updatedAt !== 'string') room.notice.updatedAt = null;
    if (typeof room.notice.updatedBy !== 'string') room.notice.updatedBy = null;
  }
  if (!isPlainObject(room.noticeReads)) room.noticeReads = {};
  if (!Array.isArray(room.announcementPosters)) room.announcementPosters = [];
  room.announcementPosters = [
    ...new Set(room.announcementPosters.filter((id) => typeof id === 'string' && id)),
  ];
  if (room.kind === 'announcement' && room.creatorId && !room.announcementPosters.includes(room.creatorId)) {
    room.announcementPosters.unshift(room.creatorId);
  }
  if (typeof room.publicRead !== 'boolean') room.publicRead = room.kind === 'announcement';
  if (typeof room.publicWrite !== 'boolean') room.publicWrite = false;
  // ---- 0.1.2 双模式：encryption / e2eeDevices ----
  // 旧数据没有 encryption：这里不猜（历史消息要等 init 读完消息文件才能判定），
  // 非法值先清掉，由 init() 的迁移步骤统一写入（见 deriveRoomEncryption）。
  if (room.encryption !== ROOM_ENCRYPTION_SERVER && room.encryption !== ROOM_ENCRYPTION_E2EE) {
    delete room.encryption;
  }
  // 私密聊天的设备席位：userId -> deviceId（创建/首次参与的设备；其它设备拿不到密钥）。
  if (!isPlainObject(room.e2eeDevices)) room.e2eeDevices = {};
  for (const [deviceUserId, deviceId] of Object.entries(room.e2eeDevices)) {
    if (typeof deviceId !== 'string' || !deviceId) delete room.e2eeDevices[deviceUserId];
  }
  // ---- 0.1.8 截屏保护（房间级）----
  // 只对私密聊天有意义：e2ee 默认 true（禁止截屏/录屏），server 房间恒 false。
  // 旧数据可能还没有 encryption（要等 init() 里 deriveRoomEncryption 判定），
  // 这里先清掉非法值，未知模式交给 init() 的迁移步骤补齐。
  if (typeof room.screenProtected !== 'boolean') delete room.screenProtected;
  if (room.encryption === ROOM_ENCRYPTION_E2EE) {
    if (room.screenProtected !== false) room.screenProtected = true;
  } else if (room.encryption === ROOM_ENCRYPTION_SERVER) {
    room.screenProtected = false;
  }
  // ---- 0.1.10 群名片（userId -> 群内昵称）----
  // 只允许字符串；空串/超长按「截到上限」处理（持久化数据永远不因脏值炸掉）；
  // 非成员的残留名片直接丢掉（退群/被踢时已经删，这里是旧数据兜底）。
  if (!isPlainObject(room.cards)) room.cards = {};
  for (const [cardUserId, cardName] of Object.entries(room.cards)) {
    if (typeof cardName !== 'string' || cardName.trim() === '') {
      delete room.cards[cardUserId];
      continue;
    }
    if (!room.members.includes(cardUserId)) {
      delete room.cards[cardUserId];
      continue;
    }
    const trimmed = cardName.trim();
    room.cards[cardUserId] =
      [...trimmed].length > MAX_ROOM_CARD_NAME_LENGTH
        ? [...trimmed].slice(0, MAX_ROOM_CARD_NAME_LENGTH).join('')
        : trimmed;
  }
  // ---- 0.1.10 精华消息（数组，最旧在前；上限 200 丢最旧）----
  if (!Array.isArray(room.highlights)) room.highlights = [];
  room.highlights = room.highlights.filter(
    (entry) => isPlainObject(entry) && typeof entry.messageId === 'string' && entry.messageId,
  );
  for (const entry of room.highlights) {
    if (typeof entry.byId !== 'string') entry.byId = null;
    if (typeof entry.byName !== 'string') entry.byName = null;
    if (typeof entry.createdAt !== 'string') entry.createdAt = nowIso();
  }
  if (room.highlights.length > MAX_ROOM_HIGHLIGHTS) {
    room.highlights = room.highlights.slice(room.highlights.length - MAX_ROOM_HIGHLIGHTS);
  }
  // ---- 0.1.10 群投票（数组，最旧在前；上限 50 丢最旧）----
  if (!Array.isArray(room.polls)) room.polls = [];
  room.polls = room.polls
    .filter((poll) => isPlainObject(poll) && typeof poll.id === 'string' && poll.id)
    .map((poll) => {
      if (typeof poll.question !== 'string') poll.question = '';
      if (!Array.isArray(poll.options)) poll.options = [];
      poll.options = poll.options.filter(
        (option) => isPlainObject(option) && typeof option.id === 'string' && option.id,
      );
      for (const option of poll.options) {
        if (typeof option.text !== 'string') option.text = '';
      }
      if (typeof poll.multiple !== 'boolean') poll.multiple = false;
      if (typeof poll.anonymous !== 'boolean') poll.anonymous = false;
      if (!isPlainObject(poll.votes)) poll.votes = {};
      // 票数只认该 poll 里真实存在的 option id（防止脏数据把统计算歪）。
      const optionIds = new Set(poll.options.map((option) => option.id));
      for (const [voterId, optionIdsOfVoter] of Object.entries(poll.votes)) {
        const cleaned = Array.isArray(optionIdsOfVoter)
          ? [...new Set(optionIdsOfVoter.filter((id) => optionIds.has(id)))]
          : [];
        if (cleaned.length === 0) delete poll.votes[voterId];
        else poll.votes[voterId] = cleaned;
      }
      if (!isPlainObject(poll.votedAt)) poll.votedAt = {};
      if (typeof poll.closed !== 'boolean') poll.closed = false;
      if (typeof poll.closedAt !== 'string') poll.closedAt = null;
      if (typeof poll.closedById !== 'string') poll.closedById = null;
      if (typeof poll.closesAt !== 'string') poll.closesAt = null;
      if (typeof poll.durationHours !== 'number') poll.durationHours = null;
      if (typeof poll.createdAt !== 'string') poll.createdAt = nowIso();
      if (typeof poll.createdById !== 'string') poll.createdById = null;
      if (typeof poll.createdByName !== 'string') poll.createdByName = null;
      return poll;
    });
  if (room.polls.length > MAX_ROOM_POLLS) {
    room.polls = room.polls.slice(room.polls.length - MAX_ROOM_POLLS);
  }
  for (const key of Object.keys(before)) {
    if (JSON.stringify(before[key]) !== JSON.stringify(room[key])) {
      migrated = true;
      break;
    }
  }
  return migrated;
}

export function readJson(file, fallback) {  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return fallback;
    throw err;
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`数据文件不是合法 JSON: ${file} (${err.message})`);
  }
}

export function writeJsonAtomic(file, value) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(
    dir,
    `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  const text = `${JSON.stringify(value, null, 2)}\n`;
  fs.writeFileSync(tmp, text, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export class Store {
  constructor(dataDir) {
    this.dataDir = path.resolve(dataDir);
    this.messagesDir = path.join(this.dataDir, 'messages');
    this.metaFile = path.join(this.dataDir, 'meta.json');
    this.usersFile = path.join(this.dataDir, 'users.json');
    this.sessionsFile = path.join(this.dataDir, 'sessions.json');
    this.roomsFile = path.join(this.dataDir, 'rooms.json');
    this.settingsFile = path.join(this.dataDir, 'settings.json');
    this.uploadsDir = path.join(this.dataDir, 'uploads');
    this.uploadsFile = path.join(this.dataDir, 'uploads.json');
    this.postsFile = path.join(this.dataDir, 'posts.json');
    this.friendsFile = path.join(this.dataDir, 'friends.json');
    this.friendRequestsFile = path.join(this.dataDir, 'friend-requests.json');
    this.joinRequestsFile = path.join(this.dataDir, 'join-requests.json');
    // 群邀请回执：被直接拉进群的人留一条 pending 记录，通讯录「群邀请」据此显示
    // 「Alice 邀请你加入《群》」，同意 = 留在群里，拒绝 = 退出该群。
    this.roomInvitesFile = path.join(this.dataDir, 'room-invites.json');
    // 0.1.6 设备迁移（换手机）：信令记录 + 中转包目录（都不含密钥/明文）
    this.migrationsFile = path.join(this.dataDir, 'migrations.json');
    this.migrationsDir = path.join(this.dataDir, 'migrations');

    /** @type {Map<string, any>} userId -> user */
    this.users = new Map();
    /** @type {Map<string, string>} 小写昵称 -> userId */
    this.nicknames = new Map();
    /** @type {Map<string, any>} tokenHash -> session */
    this.sessions = new Map();
    /** @type {Map<string, any>} roomId -> room */
    this.rooms = new Map();
    /** @type {Map<string, {roomId: string, lastSeq: number, messages: any[]}>} */
    this.messages = new Map();
    /** @type {Map<string, {roomId: string, message: any}>} messageId -> ref */
    this.messageIndex = new Map();
    /** @type {Map<string, any>} uploadId -> upload record */
    this.uploads = new Map();
    /** @type {Map<string, any>} postId -> post */
    this.posts = new Map();
    /** @type {Map<string, any>} friendshipKey(a,b)（userId 排序后）-> friendship */
    this.friendships = new Map();
    /** @type {Map<string, any>} requestId -> friend request */
    this.friendRequests = new Map();
    /** @type {Map<string, any>} requestId -> room join request */
    this.joinRequests = new Map();
    /** @type {Map<string, any>} inviteId -> room invite（被直接拉进群的回执） */
    this.roomInvites = new Map();
    /**
     * 0.1.6 设备迁移（换手机）：迁移码 -> 迁移记录。
     * 只放信令（谁发起、谁接管、状态、过期时间）和中转包元数据，
     * **不放任何密钥或消息内容**（包体是客户端加密后的不透明字节，见 migrations/）。
     * @type {Map<string, any>}
     */
    this.migrations = new Map();
    /**
     * 0.1.4 顺序数字 ID（uid）：全服唯一、注册时按顺序分配、永不变更。
     * nextUid 是下一个可用号码（存 meta.json，只增不减；已注销墓碑也占号不回收）。
     * @type {number}
     */
    this.nextUid = 1;
    /** @type {Map<number, string>} uid -> userId（0.1.4 数字 ID 索引） */
    this.uidIndex = new Map();
    this.ownerUserId = null;
    this.createdAt = nowIso();
  }

  init() {
    fs.mkdirSync(this.messagesDir, { recursive: true });
    fs.mkdirSync(this.uploadsDir, { recursive: true });

    const meta = readJson(this.metaFile, {});
    this.ownerUserId = typeof meta.ownerUserId === 'string' ? meta.ownerUserId : null;
    if (typeof meta.createdAt === 'string') this.createdAt = meta.createdAt;
    // 0.1.4：顺序数字 ID 计数器（缺失/非法先当 1，下面 migrateUserUids 会按老用户重算）。
    this.nextUid = Number.isInteger(meta.nextUid) && meta.nextUid > 0 ? meta.nextUid : 1;

    const usersDoc = readJson(this.usersFile, { users: [] });
    let usersMigrated = false;
    /** 旧数据缺 lastSeenAt 的用户（等 sessions 读完再用设备活跃时间回填）。 */
    const usersWithoutLastSeen = [];
    for (const user of Array.isArray(usersDoc.users) ? usersDoc.users : []) {
      user.blocked = Array.isArray(user.blocked) ? user.blocked : [];
      // 1.9.0 资料字段迁移：旧 users.json 没有 bio/avatarId/lastSeenAt 时补默认值。
      if (typeof user.bio !== 'string') {
        user.bio = '';
        usersMigrated = true;
      }
      if (user.avatarId !== null && typeof user.avatarId !== 'string') {
        user.avatarId = null;
        usersMigrated = true;
      }
      if (typeof user.lastSeenAt !== 'string' || !user.lastSeenAt) {
        user.lastSeenAt = typeof user.createdAt === 'string' ? user.createdAt : nowIso();
        usersWithoutLastSeen.push(user);
        usersMigrated = true;
      }
      this.users.set(user.id, user);
      this.nicknames.set(String(user.nicknameLc || user.nickname).toLowerCase(), user.id);
    }

    // 0.1.4：老数据补顺序数字 ID（无 uid 的用户按 createdAt 升序补 1..N）。
    if (this.migrateUserUids() > 0) usersMigrated = true;

    const sessionsDoc = readJson(this.sessionsFile, { sessions: [] });
    let sessionsMigrated = false;
    /** userId -> 该用户所有会话里最晚的 lastSeenAt（迁移回填用）。 */
    const latestSessionSeen = new Map();
    for (const session of Array.isArray(sessionsDoc.sessions) ? sessionsDoc.sessions : []) {
      if (!session || !session.tokenHash || !session.userId) continue;
      // M1 旧数据没有设备字段：升级时补一个稳定的设备 id，避免设备列表出现空值。
      if (typeof session.deviceId !== 'string' || !session.deviceId) {
        session.deviceId = `d_${String(session.tokenHash).slice(0, 12)}`;
        sessionsMigrated = true;
      }
      if (typeof session.deviceName !== 'string' || !session.deviceName) {
        session.deviceName = '旧设备';
        sessionsMigrated = true;
      }
      if (typeof session.lastSeenAt !== 'string' || !session.lastSeenAt) {
        session.lastSeenAt = typeof session.createdAt === 'string' ? session.createdAt : nowIso();
        sessionsMigrated = true;
      }
      if (!('revokedAt' in session)) {
        session.revokedAt = null;
        sessionsMigrated = true;
      }
      // 0.1.9：客户端版本字段（老会话没有 → 补 null，不迁移成某个值：null 表示“不知道”，
      // 也就不会触发 426 写拦截）。
      if (!('clientVersion' in session)) {
        session.clientVersion = null;
        sessionsMigrated = true;
      }
      if (!('clientApiVersion' in session)) {
        session.clientApiVersion = null;
        sessionsMigrated = true;
      }
      this.sessions.set(session.tokenHash, session);
      const seen = String(session.lastSeenAt || session.createdAt || '');
      const recorded = latestSessionSeen.get(session.userId);
      if (seen && (!recorded || seen.localeCompare(recorded) > 0)) {
        latestSessionSeen.set(session.userId, seen);
      }
    }

    // 旧用户没有 lastSeenAt 时，用会话里的设备活跃时间回填（比 createdAt 更真实）。
    for (const user of usersWithoutLastSeen) {
      const seen = latestSessionSeen.get(user.id);
      if (seen && seen.localeCompare(String(user.lastSeenAt)) > 0) user.lastSeenAt = seen;
    }

    const roomsDoc = readJson(this.roomsFile, { rooms: [] });
    let roomsMigrated = false;
    for (const room of Array.isArray(roomsDoc.rooms) ? roomsDoc.rooms : []) {
      if (!room || typeof room.id !== 'string') continue;
      if (normalizeRoomRecord(room)) roomsMigrated = true;
      this.rooms.set(room.id, room);
    }

    const uploadsDoc = readJson(this.uploadsFile, { uploads: [] });
    for (const upload of Array.isArray(uploadsDoc.uploads) ? uploadsDoc.uploads : []) {
      if (upload && typeof upload.id === 'string') this.uploads.set(upload.id, upload);
    }

    const postsDoc = readJson(this.postsFile, { posts: [] });
    for (const post of Array.isArray(postsDoc.posts) ? postsDoc.posts : []) {
      if (!post || typeof post.id !== 'string') continue;
      post.archived = Boolean(post.archived);
      post.attachmentId = typeof post.attachmentId === 'string' ? post.attachmentId : null;
      this.posts.set(post.id, post);
    }

    const friendsDoc = readJson(this.friendsFile, { friendships: [] });
    for (const friendship of Array.isArray(friendsDoc.friendships) ? friendsDoc.friendships : []) {
      if (!friendship || !Array.isArray(friendship.userIds) || friendship.userIds.length !== 2) {
        continue;
      }
      const [firstId, secondId] = friendship.userIds;
      // 备注是 per-user 的：remarks[viewerId] = 该查看者给对方的备注。
      const remarks =
        friendship.remarks && typeof friendship.remarks === 'object' && !Array.isArray(friendship.remarks)
          ? friendship.remarks
          : {};
      // 兼容早期只有单条 remark 的数据：迁移给双方。
      if (typeof friendship.remark === 'string' && friendship.remark) {
        remarks[firstId] = friendship.remark;
        remarks[secondId] = friendship.remark;
      }
      this.friendships.set(friendshipKey(firstId, secondId), {
        userIds: [firstId, secondId],
        createdAt: typeof friendship.createdAt === 'string' ? friendship.createdAt : nowIso(),
        remarks,
      });
    }

    const requestsDoc = readJson(this.friendRequestsFile, { requests: [] });
    for (const request of Array.isArray(requestsDoc.requests) ? requestsDoc.requests : []) {
      if (!request || typeof request.id !== 'string' || !request.fromId || !request.toId) continue;
      this.friendRequests.set(request.id, request);
    }

    const joinRequestsDoc = readJson(this.joinRequestsFile, { requests: [] });
    for (const request of Array.isArray(joinRequestsDoc.requests) ? joinRequestsDoc.requests : []) {
      if (!request || typeof request.id !== 'string' || !request.roomId || !request.userId) continue;
      this.joinRequests.set(request.id, request);
    }

    const roomInvitesDoc = readJson(this.roomInvitesFile, { invites: [] });
    for (const invite of Array.isArray(roomInvitesDoc.invites) ? roomInvitesDoc.invites : []) {
      if (!invite || typeof invite.id !== 'string' || !invite.roomId || !invite.inviteeId) continue;
      this.roomInvites.set(invite.id, invite);
    }

    // 0.1.6 设备迁移：旧数据没有 migrations.json / migrations/ 目录时自动创建（空即正常）。
    fs.mkdirSync(this.migrationsDir, { recursive: true });
    this.loadMigrations();

    for (const roomId of this.rooms.keys()) {
      const box = readJson(path.join(this.messagesDir, `${roomId}.json`), {
        roomId,
        lastSeq: 0,
        messages: [],
      });
      box.roomId = roomId;
      box.lastSeq = Number.isInteger(box.lastSeq) ? box.lastSeq : 0;
      box.messages = Array.isArray(box.messages) ? box.messages : [];
      this.messages.set(roomId, box);
      for (const message of box.messages) {
        this.messageIndex.set(message.id, { roomId, message });
        if (message.seq > box.lastSeq) box.lastSeq = message.seq;
      }
    }

    // 0.1.2 双模式迁移：加密模式判定要用到历史消息（enc），所以放在消息文件读完之后。
    for (const room of this.rooms.values()) {
      const derived = this.deriveRoomEncryption(room);
      if (room.encryption !== derived) {
        room.encryption = derived;
        roomsMigrated = true;
      }
      // 0.1.8 截屏保护：加密模式确定后才能补默认值。
      // e2ee 默认 true（显式 false 保留 = 用户主动允许截屏），server 房间恒 false。
      const expectedScreenProtected =
        derived === ROOM_ENCRYPTION_E2EE ? room.screenProtected !== false : false;
      if (room.screenProtected !== expectedScreenProtected) {
        room.screenProtected = expectedScreenProtected;
        roomsMigrated = true;
      }
    }

    // 兼容/修复：有用户但没有 owner 时，把最早注册的用户设为 owner。
    if (!this.ownerUserId && this.users.size > 0) {
      const first = [...this.users.values()].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))[0];
      this.ownerUserId = first.id;
    }
    this.saveMeta();
    if (sessionsMigrated) this.saveSessions();
    if (roomsMigrated) this.saveRooms();
    if (usersMigrated) this.saveUsers();
  }

  // ---------- 持久化 ----------

  saveMeta() {
    writeJsonAtomic(this.metaFile, {
      version: DATA_VERSION,
      ownerUserId: this.ownerUserId,
      // 0.1.4：顺序数字 ID 计数器（下一个可用号码）。
      nextUid: this.nextUid,
      createdAt: this.createdAt,
      updatedAt: nowIso(),
    });
  }

  saveUsers() {
    writeJsonAtomic(this.usersFile, { users: [...this.users.values()] });
  }

  saveSessions() {
    writeJsonAtomic(this.sessionsFile, { sessions: [...this.sessions.values()] });
  }

  saveRooms() {
    writeJsonAtomic(this.roomsFile, { rooms: [...this.rooms.values()] });
  }

  /** 取某个房间的消息盒子（不存在就建一个空盒子）。清空聊天记录等批量操作要用。 */
  messagesFor(roomId) {
    let box = this.messages.get(roomId);
    if (!box) {
      box = { roomId, lastSeq: 0, messages: [] };
      this.messages.set(roomId, box);
    }
    if (!Array.isArray(box.messages)) box.messages = [];
    return box;
  }

  saveMessages(roomId) {
    const box = this.messages.get(roomId);
    if (!box) return;
    writeJsonAtomic(path.join(this.messagesDir, `${roomId}.json`), box);
  }

  /**
   * 0.1.4 顺序数字 ID（uid）迁移：
   * 缺 uid / uid 非法 / uid 重复的老用户，按 createdAt 升序（相同则按 id 字典序）
   * 依次补号，从“已有最大号 + 1”开始（全新数据即 1..N），并同步 nextUid。
   * 已注销墓碑（deletedAt）在 users.json 里，照样占号，号码不回收、不重排。
   * 幂等：全部用户都有合法且唯一的 uid 时不做任何改动（重启多少次结果都一样）。
   * @returns {number} 本次补号的用户数（0 = 无需迁移）
   */
  migrateUserUids() {
    const ordered = [...this.users.values()].sort((a, b) => {
      const byCreated = String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
      return byCreated !== 0 ? byCreated : String(a.id).localeCompare(String(b.id));
    });
    /** @type {Set<number>} 已被占用的号码（含墓碑）。 */
    const taken = new Set();
    /** @type {number} 当前最大号码。 */
    let maxUid = 0;
    /** 需要补号的用户（保持 createdAt 升序）。 */
    const pending = [];
    for (const user of ordered) {
      const uid = user.uid;
      if (Number.isInteger(uid) && uid > 0 && !taken.has(uid)) {
        taken.add(uid);
        if (uid > maxUid) maxUid = uid;
      } else {
        pending.push(user);
      }
    }
    // meta.json 里已发出去的号码（哪怕对应用户记录丢了）也不能再发一次。
    if (this.nextUid - 1 > maxUid) maxUid = this.nextUid - 1;
    for (const user of pending) {
      maxUid += 1;
      user.uid = maxUid;
      taken.add(maxUid);
    }
    this.nextUid = maxUid + 1;
    this.uidIndex = new Map();
    for (const user of this.users.values()) {
      if (Number.isInteger(user.uid) && user.uid > 0 && !this.uidIndex.has(user.uid)) {
        this.uidIndex.set(user.uid, user.id);
      }
    }
    return pending.length;
  }

  // ---------- 用户 ----------

  createUser({ nickname, passwordHash, isOwner = false, publicKey = null }) {
    const now = nowIso();
    // 0.1.4：顺序数字 ID —— 注册顺序递增、全服唯一、永不变更、不接受客户端指定。
    // 号码与计数器先落盘再建用户：进程在两者之间挂掉只会“跳过”号码，绝不会重复发放。
    const uid = this.nextUid;
    this.nextUid = uid + 1;
    const user = {
      id: newId('u'),
      uid,
      nickname,
      nicknameLc: nickname.toLowerCase(),
      passwordHash,
      publicKey: typeof publicKey === 'string' && publicKey ? publicKey : null,
      // 1.9.0 资料字段：bio 自由文本（≤200 字符，服务端只校验长度）、
      // avatarId 指向 uploads.json 里的 image/* 附件、lastSeenAt 设备活跃时间。
      bio: '',
      avatarId: null,
      lastSeenAt: now,
      blocked: [],
      createdAt: now,
    };
    this.users.set(user.id, user);
    this.nicknames.set(user.nicknameLc, user.id);
    this.uidIndex.set(uid, user.id);
    if (!this.ownerUserId || isOwner) this.ownerUserId = user.id;
    this.saveMeta();
    this.saveUsers();
    return user;
  }

  getUser(userId) {
    return this.users.get(userId) || null;
  }

  findUserByNickname(nickname) {
    const id = this.nicknames.get(String(nickname).trim().toLowerCase());
    return id ? this.getUser(id) : null;
  }

  /**
   * 0.1.4：按顺序数字 ID 查用户（含已注销墓碑，调用方自己判断 deletedAt）。
   * 非法/不存在的号码一律返回 null。
   */
  findUserByUid(uid) {
    const wanted = typeof uid === 'string' && /^\d+$/.test(uid.trim()) ? Number(uid.trim()) : uid;
    if (!Number.isInteger(wanted) || wanted <= 0) return null;
    const id = this.uidIndex.get(wanted);
    return id ? this.users.get(id) || null : null;
  }

  countUsers() {
    return this.users.size;
  }

  /** 活跃（未注销）用户数；注册上限、统计使用。 */
  countActiveUsers() {
    let count = 0;
    for (const user of this.users.values()) if (!user.deletedAt) count += 1;
    return count;
  }

  /**
   * 全部活跃（未注销）用户，按注册时间升序。
   *
   * 给「按昵称找人」用（`GET /users/search`）：昵称不唯一，所以服务端必须能扫
   * 全表并**返回候选列表**，而不是像 `/users/:nickname` 那样只认唯一昵称。
   * 已注销墓碑（`deletedAt`）不出现：号还在，但人不能加。
   */
  listActiveUsers() {
    const out = [];
    for (const user of this.users.values()) if (!user.deletedAt) out.push(user);
    return out.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  }

  /**
   * 软删除账号：保留 users.json 记录（deletedAt / 昵称墓碑），
   * 清理会话、好友、好友申请、加入申请、拉黑、publicKey；
   * 群主身份转为墓碑（creatorDeleted=true，昵称显示“已注销用户”），房间/消息历史保留。
   * 昵称索引暂时保留指向墓碑（便于返回 404 USER_DELETED），重新注册同名账号会覆盖索引。
   */
  deleteUserAccount(userId) {
    const user = this.users.get(String(userId));
    if (!user || user.deletedAt) return null;
    const now = nowIso();
    user.deletedAt = now;
    user.publicKey = null;
    user.blocked = [];
    // 墓碑不保留个人资料（好友/成员列表只显示“已注销用户”）。
    user.bio = '';
    user.avatarId = null;

    // 撤销该用户所有会话（token 立即失效）。
    let sessionsChanged = false;
    for (const session of this.sessions.values()) {
      if (session.userId !== user.id || session.revokedAt) continue;
      session.revokedAt = now;
      sessionsChanged = true;
    }
    if (sessionsChanged) this.saveSessions();

    // 清理好友关系。
    let friendsChanged = false;
    for (const [key, friendship] of this.friendships) {
      if (friendship.userIds.includes(user.id)) {
        this.friendships.delete(key);
        friendsChanged = true;
      }
    }
    if (friendsChanged) this.saveFriends();

    // 清理好友申请（两个方向）。
    let friendRequestsChanged = false;
    for (const [requestId, request] of this.friendRequests) {
      if (request.fromId === user.id || request.toId === user.id) {
        this.friendRequests.delete(requestId);
        friendRequestsChanged = true;
      }
    }
    if (friendRequestsChanged) this.saveFriendRequests();

    // 清理该用户发出的房间加入申请。
    let joinRequestsChanged = false;
    for (const [requestId, request] of this.joinRequests) {
      if (request.userId === user.id) {
        this.joinRequests.delete(requestId);
        joinRequestsChanged = true;
      }
    }
    if (joinRequestsChanged) this.saveJoinRequests();

    // 清理该用户相关的群邀请回执（发出的 / 收到的）。
    let roomInvitesChanged = false;
    for (const [inviteId, invite] of this.roomInvites) {
      if (invite.inviterId === user.id || invite.inviteeId === user.id) {
        this.roomInvites.delete(inviteId);
        roomInvitesChanged = true;
      }
    }
    if (roomInvitesChanged) this.saveRoomInvites();

    // 清理所有拉黑关系（自己拉黑别人 / 别人拉黑自己）。
    let blocksChanged = false;
    for (const other of this.users.values()) {
      if (other.id === user.id) continue;
      if (Array.isArray(other.blocked) && other.blocked.includes(user.id)) {
        other.blocked = other.blocked.filter((id) => id !== user.id);
        blocksChanged = true;
      }
    }
    if (blocksChanged) this.saveUsers();

    // 群主注销：房间保留，creatorId 保留为墓碑引用 + creatorDeleted 标记。
    let roomsChanged = false;
    for (const room of this.rooms.values()) {
      // 0.1.1：注销用户从禁言名单 / 公告已读 / 全服公告发布人里清掉。
      if (isPlainObject(room.mutes) && room.mutes[user.id]) {
        delete room.mutes[user.id];
        roomsChanged = true;
      }
      if (isPlainObject(room.noticeReads) && room.noticeReads[user.id]) {
        delete room.noticeReads[user.id];
        roomsChanged = true;
      }
      if (Array.isArray(room.announcementPosters) && room.announcementPosters.includes(user.id)) {
        room.announcementPosters = room.announcementPosters.filter((id) => id !== user.id);
        roomsChanged = true;
      }
      if (!room.members.includes(user.id)) continue;
      if (room.creatorId === user.id && !room.creatorDeleted) {
        room.creatorDeleted = true;
        room.creatorDeletedAt = now;
        roomsChanged = true;
      }
    }
    if (roomsChanged) this.saveRooms();

    this.saveUsers();
    return user;
  }

  /** 转让服务器 owner（只改 meta.json，不改变用户角色/好友关系）。 */
  setOwnerUserId(userId) {
    const user = this.users.get(String(userId));
    if (!user) return null;
    this.ownerUserId = user.id;
    this.saveMeta();
    return user;
  }

  /** 修改昵称：同步更新大小写不敏感索引；消息里的 senderName 是历史快照不追溯。 */
  renameUser(userId, nickname) {
    const user = this.users.get(String(userId));
    if (!user) return null;
    this.nicknames.delete(String(user.nicknameLc));
    user.nickname = nickname;
    user.nicknameLc = nickname.toLowerCase();
    this.nicknames.set(user.nicknameLc, user.id);
    this.saveUsers();
    return user;
  }

  /**
   * 更新个人资料（bio / avatarId，字段级可选；avatarId=null 表示清除头像）。
   * 长度与附件类型校验在 server 层完成，这里只负责写入与落盘。
   */
  setUserProfile(userId, { bio, avatarId } = {}) {
    const user = this.users.get(String(userId));
    if (!user) return null;
    let changed = false;
    if (typeof bio === 'string' && user.bio !== bio) {
      user.bio = bio;
      changed = true;
    }
    if (avatarId !== undefined && user.avatarId !== avatarId) {
      user.avatarId = avatarId;
      changed = true;
    }
    if (changed) this.saveUsers();
    return user;
  }

  /**
   * 0.1.12：账号公钥可补写/轮换。
   *
   * 注册时公钥只写一次，导致「登录到新设备」的账号永远没有公钥可用
   * （新设备的身份密钥无法被其他人包裹）。这里允许补写；已有且不同时
   * 由路由层要求 rotate=true，避免静默把历史包裹密钥变成不可解。
   */
  setUserPublicKey(userId, publicKey) {
    const user = this.users.get(String(userId));
    if (!user) return null;
    if (user.publicKey === publicKey) return user;
    user.publicKey = publicKey;
    this.saveUsers();
    return user;
  }

  // ---------- 拉黑 ----------

  isBlocked(blockerId, blockedId) {
    const blocker = this.users.get(String(blockerId));
    if (!blocker || !Array.isArray(blocker.blocked)) return false;
    return blocker.blocked.includes(String(blockedId));
  }

  /** 任意一方拉黑另一方即为 true。 */
  isBlockedEither(userIdA, userIdB) {
    return this.isBlocked(userIdA, userIdB) || this.isBlocked(userIdB, userIdA);
  }

  blockUser(userId, targetId) {
    const user = this.users.get(String(userId));
    if (!user) return false;
    if (!Array.isArray(user.blocked)) user.blocked = [];
    if (user.blocked.includes(String(targetId))) return false;
    user.blocked.push(String(targetId));
    this.saveUsers();
    return true;
  }

  unblockUser(userId, targetId) {
    const user = this.users.get(String(userId));
    if (!user || !Array.isArray(user.blocked)) return false;
    const index = user.blocked.indexOf(String(targetId));
    if (index < 0) return false;
    user.blocked.splice(index, 1);
    this.saveUsers();
    return true;
  }

  listBlockedUsers(userId) {
    const user = this.users.get(String(userId));
    if (!user || !Array.isArray(user.blocked)) return [];
    return user.blocked.map((id) => this.getUser(id)).filter(Boolean);
  }

  // ---------- 好友关系 / 好友申请 ----------

  areFriends(userIdA, userIdB) {
    return this.friendships.has(friendshipKey(userIdA, userIdB));
  }

  getFriendship(userIdA, userIdB) {
    return this.friendships.get(friendshipKey(userIdA, userIdB)) || null;
  }

  listFriends(userId) {
    const viewerId = String(userId);
    const items = [];
    for (const friendship of this.friendships.values()) {
      if (!friendship.userIds.includes(viewerId)) continue;
      const otherId = friendship.userIds.find((id) => id !== viewerId);
      const other = otherId ? this.getUser(otherId) : null;
      if (!other) continue;
      const remarks =
        friendship.remarks && typeof friendship.remarks === 'object' ? friendship.remarks : {};
      items.push({
        id: other.id,
        nickname: other.nickname,
        remark: typeof remarks[viewerId] === 'string' ? remarks[viewerId] : null,
        createdAt: friendship.createdAt,
      });
    }
    return items.sort((a, b) => String(a.nickname).localeCompare(String(b.nickname)));
  }

  addFriendship(userIdA, userIdB) {
    const key = friendshipKey(userIdA, userIdB);
    const existing = this.friendships.get(key);
    if (existing) return existing;
    const friendship = {
      userIds: [String(userIdA), String(userIdB)],
      createdAt: nowIso(),
      remarks: {},
    };
    this.friendships.set(key, friendship);
    this.saveFriends();
    return friendship;
  }

  /** 设置「我」给好友的备注（per-user）；remark 为空时清除。仅好友关系内可调用。 */
  setFriendRemark(userId, otherId, remark) {
    const friendship = this.friendships.get(friendshipKey(userId, otherId));
    if (!friendship) return null;
    if (!friendship.remarks || typeof friendship.remarks !== 'object') friendship.remarks = {};
    const key = String(userId);
    if (remark) friendship.remarks[key] = remark;
    else delete friendship.remarks[key];
    this.saveFriends();
    return friendship;
  }

  removeFriendship(userIdA, userIdB) {
    const removed = this.friendships.delete(friendshipKey(userIdA, userIdB));
    if (removed) this.saveFriends();
    return removed;
  }

  createFriendRequest({ fromId, toId, message = null }) {
    const request = {
      id: newId('fr'),
      fromId: String(fromId),
      toId: String(toId),
      message: typeof message === 'string' && message ? message : null,
      status: 'pending',
      createdAt: nowIso(),
      respondedAt: null,
    };
    this.friendRequests.set(request.id, request);
    this.saveFriendRequests();
    return request;
  }

  getFriendRequest(requestId) {
    return this.friendRequests.get(String(requestId)) || null;
  }

  /** direction=in：别人发给我的；out：我发给别人的。按创建时间倒序。 */
  listFriendRequests(userId, direction) {
    const items = [...this.friendRequests.values()].filter((request) =>
      direction === 'out' ? request.fromId === String(userId) : request.toId === String(userId),
    );
    return items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  /** 两个人之间是否已有 pending 申请（任一方向）。 */
  findPendingFriendRequests(userIdA, userIdB) {
    const a = String(userIdA);
    const b = String(userIdB);
    return [...this.friendRequests.values()].filter(
      (request) =>
        request.status === 'pending' &&
        ((request.fromId === a && request.toId === b) || (request.fromId === b && request.toId === a)),
    );
  }

  updateFriendRequest(request, status) {
    request.status = status;
    request.respondedAt = nowIso();
    this.saveFriendRequests();
    return request;
  }

  // ---------- 房间加入申请 ----------

  createJoinRequest({ roomId, userId, message = null }) {
    const request = {
      id: newId('jr'),
      roomId: String(roomId),
      userId: String(userId),
      message: typeof message === 'string' && message ? message : null,
      status: 'pending',
      createdAt: nowIso(),
      respondedAt: null,
    };
    this.joinRequests.set(request.id, request);
    this.saveJoinRequests();
    return request;
  }

  getJoinRequest(requestId) {
    return this.joinRequests.get(String(requestId)) || null;
  }

  /** 房间的加入申请，按创建时间倒序。 */
  listJoinRequests(roomId) {
    return [...this.joinRequests.values()]
      .filter((request) => request.roomId === String(roomId))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  findPendingJoinRequest(roomId, userId) {
    return (
      [...this.joinRequests.values()].find(
        (request) =>
          request.roomId === String(roomId) &&
          request.userId === String(userId) &&
          request.status === 'pending',
      ) || null
    );
  }

  updateJoinRequest(request, status) {
    request.status = status;
    request.respondedAt = nowIso();
    this.saveJoinRequests();
    return request;
  }

  // ---------- 群邀请回执（被直接拉进群的人） --------------------------------

  /**
   * 记录一条「有人把你拉进群」的回执。
   *
   * 拉人本身是**直接加入**（成员当场生效，不需要对方同意）；这条记录只是让被
   * 邀请人在通讯录里看到「谁邀请我进了哪个群」，并给它一个「同意（留在群里）/
   * 拒绝（退出该群）」的入口。同一个人被同一个人重复拉进同一个群时复用旧记录。
   */
  createRoomInvite({ roomId, inviterId, inviteeId }) {
    const existing = this.findPendingRoomInvite(roomId, inviteeId);
    if (existing) {
      existing.inviterId = String(inviterId);
      existing.createdAt = nowIso();
      this.saveRoomInvites();
      return existing;
    }
    const invite = {
      id: newId('ri'),
      roomId: String(roomId),
      inviterId: String(inviterId),
      inviteeId: String(inviteeId),
      status: 'pending',
      createdAt: nowIso(),
      respondedAt: null,
    };
    this.roomInvites.set(invite.id, invite);
    this.saveRoomInvites();
    return invite;
  }

  getRoomInvite(inviteId) {
    return this.roomInvites.get(String(inviteId)) || null;
  }

  /** 我收到的、还没处理的群邀请，按创建时间倒序。 */
  listRoomInvitesFor(userId) {
    return [...this.roomInvites.values()]
      .filter((invite) => invite.inviteeId === String(userId) && invite.status === 'pending')
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  findPendingRoomInvite(roomId, inviteeId) {
    return (
      [...this.roomInvites.values()].find(
        (invite) =>
          invite.roomId === String(roomId) &&
          invite.inviteeId === String(inviteeId) &&
          invite.status === 'pending',
      ) || null
    );
  }

  updateRoomInvite(invite, status) {
    invite.status = status;
    invite.respondedAt = nowIso();
    this.saveRoomInvites();
    return invite;
  }

  // ---------- 会话 / 设备 ----------

  createSession(userId, options = {}) {
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const now = nowIso();
    const session = {
      tokenHash,
      userId,
      deviceId: typeof options.deviceId === 'string' && options.deviceId ? options.deviceId : newId('d'),
      deviceName:
        typeof options.deviceName === 'string' && options.deviceName ? options.deviceName : '未命名设备',
      createdAt: now,
      lastSeenAt: now,
      revokedAt: null,
      // 0.1.9：登录/注册时客户端自报的版本（没有就 null，服务端不猜）。
      clientVersion: typeof options.clientVersion === 'string' && options.clientVersion
        ? options.clientVersion
        : null,
      clientApiVersion: typeof options.clientApiVersion === 'string' && options.clientApiVersion
        ? options.clientApiVersion
        : null,
    };
    this.sessions.set(tokenHash, session);
    this.saveSessions();
    // 用户级 lastSeenAt（资料页展示）跟随会话活跃时间；只改内存，随下次 saveUsers 落盘。
    const user = this.users.get(String(userId));
    if (user) user.lastSeenAt = now;
    return token;
  }

  findSessionByToken(token) {
    if (!token) return null;
    const tokenHash = crypto.createHash('sha256').update(String(token)).digest('hex');
    return this.sessions.get(tokenHash) || null;
  }

  /** 记录一次成功认证的活跃时间（只改内存，随下次 saveSessions 落盘）。 */
  touchSession(session) {
    if (!session) return;
    const now = nowIso();
    session.lastSeenAt = now;
    // 用户级 lastSeenAt 供资料页（GET /users/:nickname / 好友列表 / 成员列表）展示。
    const user = this.users.get(String(session.userId));
    if (user) user.lastSeenAt = now;
  }

  /**
   * 当前用户的在线设备列表（按 deviceId 聚合，撤销的设备不出现）。
   * 同一设备多次登录只算一个设备，lastSeen 取最近一次。
   */
  listDevices(userId) {
    const byDevice = new Map();
    for (const session of this.sessions.values()) {
      if (session.userId !== userId || session.revokedAt) continue;
      const id = session.deviceId || String(session.tokenHash).slice(0, 12);
      let entry = byDevice.get(id);
      if (!entry) {
        entry = {
          id,
          name: session.deviceName || '未命名设备',
          lastSeen: session.lastSeenAt || session.createdAt,
          sessions: 0,
        };
        byDevice.set(id, entry);
      }
      entry.sessions += 1;
      if (String(session.lastSeenAt || '').localeCompare(String(entry.lastSeen || '')) >= 0) {
        entry.lastSeen = session.lastSeenAt || session.createdAt;
        entry.name = session.deviceName || entry.name;
      }
    }
    return [...byDevice.values()].sort((a, b) =>
      String(b.lastSeen).localeCompare(String(a.lastSeen)),
    );
  }

  /** 撤销某个设备下的全部会话，返回被撤销会话的 tokenHash 列表。 */
  revokeDevice(userId, deviceId) {
    const revoked = [];
    const now = nowIso();
    for (const session of this.sessions.values()) {
      if (session.userId !== userId || session.deviceId !== deviceId || session.revokedAt) continue;
      session.revokedAt = now;
      revoked.push(session.tokenHash);
    }
    if (revoked.length > 0) this.saveSessions();
    return revoked;
  }

  /** 撤销当前用户除当前会话外的所有会话（= 撤销其它设备），返回 tokenHash 列表。 */
  revokeOtherSessions(userId, currentTokenHash) {
    const revoked = [];
    const now = nowIso();
    for (const session of this.sessions.values()) {
      if (session.userId !== userId || session.revokedAt) continue;
      if (session.tokenHash === currentTokenHash) continue;
      session.revokedAt = now;
      revoked.push(session.tokenHash);
    }
    if (revoked.length > 0) this.saveSessions();
    return revoked;
  }

  // ---------- 房间 ----------

  createRoom({ name, kind, members, description = '', defaultPermissions, joinApproval = false, encryption = DEFAULT_ROOM_ENCRYPTION }) {
    const memberIds = [...new Set(members)];
    const defaults = DEFAULT_ROOM_PERMISSIONS[kind] || DEFAULT_ROOM_PERMISSIONS.group;
    // 双模式互斥：e2ee 只允许 1:1 私聊；频道/群/公告频道一律 server。
    const wanted = ROOM_ENCRYPTION_MODES.includes(encryption) ? encryption : DEFAULT_ROOM_ENCRYPTION;
    const mode = kind === 'dm' && memberIds.length === 2 ? wanted : DEFAULT_ROOM_ENCRYPTION;
    const room = {
      id: newId('r'),
      name,
      kind,
      description,
      members: memberIds,
      creatorId: memberIds[0] || null,
      roles: Object.fromEntries(
        memberIds.map((id) => [id, id === memberIds[0] ? 'creator' : 'member']),
      ),
      defaultPermissions: { ...defaults, ...(isPlainObject(defaultPermissions) ? defaultPermissions : {}) },
      joinApproval: Boolean(joinApproval),
      inviteCode: null,
      createdAt: nowIso(),
      // 0.1.1 群管理扩展字段（旧房间由 normalizeRoomRecord 补齐）。
      muteAll: false,
      muteAllUntil: null,
      mutes: {},
      notice: { text: '', updatedAt: null, updatedBy: null },
      noticeReads: {},
      announcementPosters: [],
      publicRead: false,
      publicWrite: false,
      // 0.1.2 双模式：server（服务器密钥）/ e2ee（私密聊天，创建后不可改）。
      encryption: mode,
      e2eeDevices: {},
      // 0.1.8 截屏保护：私密聊天默认开启（禁止截屏/录屏），普通房间恒 false。
      screenProtected: mode === ROOM_ENCRYPTION_E2EE,
      // 0.1.5 多设备：用户级折叠已读 + 设备级明细 + 跨设备草稿。
      reads: {},
      deviceReads: {},
      drafts: {},
      // 0.1.10 QQ 式群功能：群名片 / 精华消息 / 群投票。
      cards: {},
      highlights: [],
      polls: [],
    };
    this.rooms.set(room.id, room);
    this.saveRooms();
    this.messages.set(room.id, { roomId: room.id, lastSeq: 0, messages: [] });
    this.saveMessages(room.id);
    return room;
  }

  getRoom(roomId) {
    return this.rooms.get(roomId) || null;
  }

  /** 按邀请码找房间（邀请码一次性随机串，不区分大小写）。 */
  findRoomByInviteCode(code) {
    const target = String(code || '').trim();
    if (!target) return null;
    for (const room of this.rooms.values()) {
      if (room.inviteCode && String(room.inviteCode).toLowerCase() === target.toLowerCase()) {
        return room;
      }
    }
    return null;
  }

  /** 加成员（角色默认 member；creator 不会被覆盖）。公告频道是隐式成员，不写 members。 */
  addRoomMember(roomId, userId, role = 'member') {
    const room = this.getRoom(roomId);
    if (!room) return null;
    if (room.kind === 'announcement') return room;
    if (!room.members.includes(userId)) room.members.push(userId);
    if (!isPlainObject(room.roles)) room.roles = {};
    const currentRole = room.roles[userId];
    if (room.creatorId === userId) room.roles[userId] = 'creator';
    else if (currentRole !== 'creator' && currentRole !== 'admin') room.roles[userId] = role;
    this.saveRooms();
    return room;
  }

  /** 移除成员，同步删掉角色。公告频道没有可移除的显式成员。 */
  removeRoomMember(roomId, userId) {
    const room = this.getRoom(roomId);
    if (!room) return null;
    if (room.kind === 'announcement') return room;
    room.members = room.members.filter((id) => id !== userId);
    if (isPlainObject(room.roles)) delete room.roles[userId];
    // 0.1.10：退群/被踢时名片一起清掉（投票记录保留，投票是历史事实）。
    if (isPlainObject(room.cards)) delete room.cards[userId];
    this.saveRooms();
    return room;
  }

  setRoomRole(roomId, userId, role) {
    const room = this.getRoom(roomId);
    if (!room) return null;
    if (!isPlainObject(room.roles)) room.roles = {};
    room.roles[userId] = role;
    this.saveRooms();
    return room;
  }

  /**
   * 群主转让（房间级）：新群主 = creator，原群主降为 admin。
   * 公告频道的 owner 跟随服务器 owner，不走这里。
   */
  setRoomCreator(roomId, userId) {
    const room = this.getRoom(roomId);
    if (!room) return null;
    const previousCreatorId = room.creatorId;
    if (!isPlainObject(room.roles)) room.roles = {};
    if (previousCreatorId && previousCreatorId !== userId) {
      room.roles[previousCreatorId] = 'admin';
    }
    room.roles[userId] = 'creator';
    room.creatorId = userId;
    room.creatorDeleted = false;
    delete room.creatorDeletedAt;
    this.saveRooms();
    return room;
  }

  // ---------- 全服公告频道（服务器级单例，隐式成员） ----------

  /**
   * 确保全服公告频道存在（id 固定 room_announcement）。服务器启动与首个用户
   * 注册（owner 确定）时调用；owner 变化时同步 creatorId / 发布人。
   * members 恒为空（所有人按 kind==='announcement' 隐式可读）。
   */
  ensureAnnouncementRoom(ownerUserId = null) {
    const roomId = 'room_announcement';
    const owner = typeof ownerUserId === 'string' && ownerUserId ? ownerUserId : null;
    const existing = this.rooms.get(roomId);
    if (!existing) {
      const room = {
        id: roomId,
        name: '全服公告',
        kind: 'announcement',
        description: '',
        members: [],
        creatorId: owner,
        roles: owner ? { [owner]: 'creator' } : {},
        defaultPermissions: { ...DEFAULT_ROOM_PERMISSIONS.announcement },
        joinApproval: false,
        inviteCode: null,
        createdAt: nowIso(),
        currentEpoch: 0,
        roomKeys: {},
        reads: {},
        muteAll: false,
        muteAllUntil: null,
        mutes: {},
        notice: { text: '', updatedAt: null, updatedBy: null },
        noticeReads: {},
        announcementPosters: owner ? [owner] : [],
        publicRead: true,
        publicWrite: false,
        // 全服公告频道恒为服务器密钥模式（群发可见内容，换机天然可读）。
        encryption: ROOM_ENCRYPTION_SERVER,
        e2eeDevices: {},
        // 0.1.8 截屏保护只对私密聊天有意义，公告频道恒关闭。
        screenProtected: false,
        // 0.1.5 多设备：设备级已读明细 + 跨设备草稿（公告频道通常没有草稿，字段仍补齐）。
        deviceReads: {},
        drafts: {},
      };
      this.rooms.set(roomId, room);
      this.saveRooms();
      this.messages.set(roomId, { roomId, lastSeq: 0, messages: [] });
      this.saveMessages(roomId);
      return room;
    }
    if (owner && existing.creatorId !== owner) {
      return this.setAnnouncementOwner(owner);
    }
    if (owner && !Array.isArray(existing.announcementPosters)) {
      existing.announcementPosters = [];
      this.saveRooms();
    }
    return existing;
  }

  getAnnouncementRoom() {
    return this.rooms.get('room_announcement') || null;
  }

  /** 服务器 owner 变化时，公告频道 creator / 角色 / 发布人跟着换。 */
  setAnnouncementOwner(ownerId) {
    const room = this.rooms.get('room_announcement');
    if (!room) return null;
    const previousOwnerId = room.creatorId;
    if (!isPlainObject(room.roles)) room.roles = {};
    room.creatorId = ownerId;
    room.roles = { [ownerId]: 'creator' };
    if (!Array.isArray(room.announcementPosters)) room.announcementPosters = [];
    // 旧 owner 自动获得过的发布权随 owner 一起交出去（显式指定的其他人保留）。
    room.announcementPosters = [
      ownerId,
      ...room.announcementPosters.filter((id) => id !== previousOwnerId && id !== ownerId),
    ];
    this.saveRooms();
    return room;
  }

  // ---------- 群公告板（房间级，区别于全服公告） ----------

  /** 更新公告板：重置已读记录（新公告需要重新已读）。 */
  setRoomNotice(roomId, { text, updatedBy }) {
    const room = this.getRoom(roomId);
    if (!room) return null;
    room.notice = { text, updatedAt: nowIso(), updatedBy };
    room.noticeReads = {};
    this.saveRooms();
    return room;
  }

  /** 记录某个成员已读当前公告，返回已读时间（ISO）。 */
  markNoticeRead(roomId, userId) {
    const room = this.getRoom(roomId);
    if (!room) return null;
    if (!isPlainObject(room.noticeReads)) room.noticeReads = {};
    const at = nowIso();
    room.noticeReads[String(userId)] = at;
    this.saveRooms();
    return at;
  }

  // ---------- 0.1.10 群名片 / 精华消息 / 群投票 ----------

  /**
   * 设置群名片（群内昵称）。空串/纯空白 = 清除名片（回到昵称）。
   * 长度校验在 server 层做（400 INVALID_PARAMETER）；这里只按上限截断兜底。
   */
  setRoomMemberCard(roomId, userId, cardName) {
    const room = this.getRoom(roomId);
    if (!room) return null;
    if (!isPlainObject(room.cards)) room.cards = {};
    const trimmed = typeof cardName === 'string' ? cardName.trim() : '';
    if (!trimmed) {
      delete room.cards[userId];
    } else {
      room.cards[userId] = [...trimmed].length > MAX_ROOM_CARD_NAME_LENGTH
        ? [...trimmed].slice(0, MAX_ROOM_CARD_NAME_LENGTH).join('')
        : trimmed;
    }
    this.saveRooms();
    return room;
  }

  /**
   * 设为精华：**幂等**——同一 messageId 只会有一条记录，重复调用返回 created:false。
   * 数组按加入时间 append（最旧在前），超过 MAX_ROOM_HIGHLIGHTS 丢最旧的。
   */
  addRoomHighlight(roomId, { messageId, byId, byName }) {
    const room = this.getRoom(roomId);
    if (!room) return null;
    if (!Array.isArray(room.highlights)) room.highlights = [];
    const existing = room.highlights.find((entry) => entry.messageId === messageId);
    if (existing) return { room, entry: existing, created: false };
    const entry = { messageId, byId: byId ?? null, byName: byName ?? null, createdAt: nowIso() };
    room.highlights.push(entry);
    if (room.highlights.length > MAX_ROOM_HIGHLIGHTS) {
      room.highlights = room.highlights.slice(room.highlights.length - MAX_ROOM_HIGHLIGHTS);
    }
    this.saveRooms();
    return { room, entry, created: true };
  }

  /** 取消精华：没设过返回 removed:false（幂等，不报错）。 */
  removeRoomHighlight(roomId, messageId) {
    const room = this.getRoom(roomId);
    if (!room) return null;
    if (!Array.isArray(room.highlights)) room.highlights = [];
    const index = room.highlights.findIndex((entry) => entry.messageId === messageId);
    if (index === -1) return { room, removed: false, entry: null };
    const [entry] = room.highlights.splice(index, 1);
    this.saveRooms();
    return { room, removed: true, entry };
  }

  /** 新增群投票（append，最旧在前；超过 MAX_ROOM_POLLS 丢最旧的）。 */
  addRoomPoll(roomId, poll) {
    const room = this.getRoom(roomId);
    if (!room) return null;
    if (!Array.isArray(room.polls)) room.polls = [];
    room.polls.push(poll);
    if (room.polls.length > MAX_ROOM_POLLS) {
      room.polls = room.polls.slice(room.polls.length - MAX_ROOM_POLLS);
    }
    this.saveRooms();
    return room;
  }

  /** 按 id 找房间里的投票。 */
  getRoomPoll(roomId, pollId) {
    const room = this.getRoom(roomId);
    if (!room || !Array.isArray(room.polls)) return null;
    return room.polls.find((poll) => poll.id === String(pollId)) || null;
  }

  // ---------- 禁言（全员 / 单人） ----------
  /** 全员禁言开关 + 可选到期时间（直到到期前一直禁言）。 */
  setRoomMuteAll(roomId, { muteAll, muteAllUntil = null }) {
    const room = this.getRoom(roomId);
    if (!room) return null;
    room.muteAll = Boolean(muteAll);
    room.muteAllUntil = room.muteAll && typeof muteAllUntil === 'string' ? muteAllUntil : null;
    this.saveRooms();
    return room;
  }

  /** 单人禁言：until 为 ISO 到期时间；null 表示解除。 */
  setRoomMemberMute(roomId, userId, { until = null, by = null } = {}) {
    const room = this.getRoom(roomId);
    if (!room) return null;
    if (!isPlainObject(room.mutes)) room.mutes = {};
    const key = String(userId);
    if (typeof until === 'string' && until) {
      room.mutes[key] = { until, updatedAt: nowIso(), by: by ? String(by) : null };
    } else {
      delete room.mutes[key];
    }
    this.saveRooms();
    return room;
  }

  /** 删除房间及其消息文件、加入申请。 */
  deleteRoom(roomId) {
    const room = this.getRoom(roomId);
    if (!room) return false;
    this.rooms.delete(roomId);
    this.messages.delete(roomId);
    for (const [messageId, ref] of this.messageIndex) {
      if (ref.roomId === roomId) this.messageIndex.delete(messageId);
    }
    let requestsChanged = false;
    for (const [requestId, request] of this.joinRequests) {
      if (request.roomId === roomId) {
        this.joinRequests.delete(requestId);
        requestsChanged = true;
      }
    }
    let invitesChanged = false;
    for (const [inviteId, invite] of this.roomInvites) {
      if (invite.roomId === roomId) {
        this.roomInvites.delete(inviteId);
        invitesChanged = true;
      }
    }
    try {
      fs.unlinkSync(path.join(this.messagesDir, `${roomId}.json`));
    } catch {
      // 消息文件不存在时忽略
    }
    this.saveRooms();
    if (requestsChanged) this.saveJoinRequests();
    if (invitesChanged) this.saveRoomInvites();
    return true;
  }

  /**
   * 迁移判定（0.1.2）：房间应当是什么加密模式。
   *
   * - **只有 1:1 私聊（kind:"dm" 且 2 人）可能升级为 e2ee**：频道/群/全服公告即使
   *   残留旧包裹密钥或 `enc` 历史，也一律 `server`（e2ee 的结构前提就是 1:1）；
   * - 私聊里**有 per-recipient 包裹密钥**（`roomKeys` 任一 epoch 非空）→ `e2ee`；
   * - 或**历史消息带 `enc` 元数据** → `e2ee`；
   * - 其余（含显式写了 `server` 的旧库）→ 保持 `server`。
   */
  deriveRoomEncryption(room) {
    // 硬约束：e2ee 只能是 1:1 私聊；频道/群/全服公告永远 server（不看历史数据里残留的 keys/enc）。
    if (!room || room.kind !== 'dm') return DEFAULT_ROOM_ENCRYPTION;
    // 已经建好的私密聊天：模式不可更改，不因为成员变动（注销墓碑/历史脏数据）被悄悄降级成 server。
    if (room.encryption === ROOM_ENCRYPTION_E2EE) return ROOM_ENCRYPTION_E2EE;
    // 迁移判定只对「还没定过模式」的旧数据生效，且要求结构上是 1:1。
    if (!Array.isArray(room.members) || room.members.length !== 2) return DEFAULT_ROOM_ENCRYPTION;
    if (room.encryption === ROOM_ENCRYPTION_SERVER) return ROOM_ENCRYPTION_SERVER;
    const buckets = room.roomKeys;
    const hasWrappedKeys =
      isPlainObject(buckets) &&
      Object.keys(buckets).some((epoch) => {
        const bucket = buckets[epoch];
        return isPlainObject(bucket) && Object.keys(bucket).length > 0;
      });
    if (hasWrappedKeys) return ROOM_ENCRYPTION_E2EE;
    const box = this.messages.get(room.id);
    const hasEncMessage = Boolean(
      box &&
        Array.isArray(box.messages) &&
        box.messages.some(
          (message) => message && message.enc && typeof message.enc === 'object',
        ),
    );
    return hasEncMessage ? ROOM_ENCRYPTION_E2EE : DEFAULT_ROOM_ENCRYPTION;
  }

  /** 房间的加密模式（未写入时按默认 server 返回）。 */
  roomEncryption(room) {
    return room && room.encryption === ROOM_ENCRYPTION_E2EE
      ? ROOM_ENCRYPTION_E2EE
      : ROOM_ENCRYPTION_SERVER;
  }

  /** 是否是私密聊天（e2ee，恒为 1:1 DM）。 */
  isSecretChat(room) {
    return Boolean(room) && room.kind === 'dm' && this.roomEncryption(room) === ROOM_ENCRYPTION_E2EE;
  }

  listRoomsForUser(userId) {
    // 全服公告频道对所有人隐式可见（不写 memberIds，避免每注册一个人就写一条）。
    return [...this.rooms.values()].filter(
      (room) => room.members.includes(userId) || room.kind === 'announcement',
    );
  }

  /**
   * 找普通私聊（server 模式）。私密聊天（e2ee）是另一条线程，不参与普通私聊复用：
   * 同一个好友对可以同时存在一条普通私聊和一条私密聊天（Telegram 模型）。
   */
  findDmRoom(userIdA, userIdB) {
    for (const room of this.rooms.values()) {
      if (room.kind !== 'dm' || room.members.length !== 2) continue;
      if (this.isSecretChat(room)) continue;
      if (room.members.includes(userIdA) && room.members.includes(userIdB)) return room;
    }
    return null;
  }

  /** 找私密聊天（e2ee）：一个好友对最多一条。 */
  findSecretChatRoom(userIdA, userIdB) {
    for (const room of this.rooms.values()) {
      if (!this.isSecretChat(room) || room.members.length !== 2) continue;
      if (room.members.includes(userIdA) && room.members.includes(userIdB)) return room;
    }
    return null;
  }

  /**
   * 私密聊天的设备席位（userId -> deviceId）。
   *
   * 私密聊天只在一台设备上有效：创建者用创建时的设备占位；对方在**首次参与**
   * （发布/读取包裹密钥、发消息）时绑定自己的设备。之后该账号的其它设备
   * 拿不到密钥（GET /keys 返回空）、也不能发布密钥或发消息。
   *
   * @returns {string|null} 该用户当前绑定的 deviceId（未绑定且没有 deviceId 可绑时 null）
   */
  bindSecretChatDevice(roomId, userId, deviceId) {
    const room = this.getRoom(roomId);
    if (!this.isSecretChat(room)) return null;
    if (!isPlainObject(room.e2eeDevices)) room.e2eeDevices = {};
    const current = room.e2eeDevices[userId];
    if (typeof current === 'string' && current) return current;
    if (typeof deviceId !== 'string' || !deviceId) return null;
    room.e2eeDevices[userId] = deviceId;
    this.saveRooms();
    return deviceId;
  }

  /** 该用户在私密聊天里绑定的设备（未绑定 null）。 */
  secretChatDeviceOf(roomId, userId) {
    const room = this.getRoom(roomId);
    if (!this.isSecretChat(room) || !isPlainObject(room.e2eeDevices)) return null;
    const deviceId = room.e2eeDevices[userId];
    return typeof deviceId === 'string' && deviceId ? deviceId : null;
  }

  /**
   * 0.1.11：把私密聊天的设备席位**转移**到指定设备（显式 rebind 与自动接管共用）。
   *
   * 与 bindSecretChatDevice 的分工：
   * - bindSecretChatDevice 只在**还没有席位**时占位（PUT /keys、发消息、首次 GET 沿用）；
   * - 这个方法会**覆盖**已有席位。换新设备登录后，新设备靠它拿到完整密钥视图；
   *   旧设备此后 GET /keys 会看到 `deviceBound:false`（已经下发的 blob 无法收回）。
   *
   * 席位仍写在 `room.e2eeDevices[userId]`（rooms.json 落盘，重启保留）。
   *
   * @returns {{previousDeviceId: string|null, deviceId: string, moved: boolean}|null}
   *   null = 不是私密聊天 / deviceId 非法；`moved:false` = 席位本来就在这台设备上（幂等）。
   */
  transferSecretChatDevice(roomId, userId, deviceId) {
    const room = this.getRoom(roomId);
    if (!this.isSecretChat(room)) return null;
    if (typeof deviceId !== 'string' || !deviceId) return null;
    if (!isPlainObject(room.e2eeDevices)) room.e2eeDevices = {};
    const previousDeviceId = this.secretChatDeviceOf(roomId, userId);
    if (previousDeviceId === deviceId) {
      return { previousDeviceId, deviceId, moved: false };
    }
    room.e2eeDevices[userId] = deviceId;
    this.saveRooms();
    return { previousDeviceId, deviceId, moved: Boolean(previousDeviceId) };
  }

  /**
   * 私密聊天的「空密钥视图」：结构与 getRoomKeysForUser 一致，但没有任何 blob。
   * 用于非创建设备（同账号第三台设备）：服务端确认它是成员，但不给密钥。
   */
  emptyRoomKeysForUser(roomId) {
    const room = this.getRoom(roomId);
    return {
      epoch: this.currentRoomEpoch(room),
      keys: {},
      keysByEpoch: {},
      keyEpochs: [],
    };
  }

  /** 私密聊天数量（admin/stats 用）。 */
  countSecretChats() {
    let count = 0;
    for (const room of this.rooms.values()) if (this.isSecretChat(room)) count += 1;
    return count;
  }

  countRooms() {
    return this.rooms.size;
  }

  countRoomsByKind() {
    const counts = { channel: 0, group: 0, dm: 0 };
    for (const room of this.rooms.values()) {
      if (counts[room.kind] === undefined) continue;
      counts[room.kind] += 1;
    }
    return counts;
  }

  // ---------- 已读回执（每设备上报、用户级折叠、只增不减） ----------

  /**
   * 记录一次已读上报（0.1.5 多设备）。
   *
   * - 明细写进 `room.deviceReads[userId][deviceId] = { lastReadSeq, updatedAt }`，
   *   同一设备只增不减（重复上报更小的 seq 不会回退光标）。
   * - 折叠：用户级 `room.reads[userId]` = 该用户所有设备里**最大**的 lastReadSeq。
   *   对端看到的仍是用户级只读位置，与旧版本完全一致（旧数据里没有 deviceId 的
   *   整数同样参与取最大，保证升级不丢已读）。
   *
   * @param {string} roomId
   * @param {string} userId
   * @param {number} lastSeq 本设备看到的最后一条 seq
   * @param {string|null} [deviceId] 上报设备；空则记为 'unknown'
   * @param {string} [updatedAt] 上报时间（默认 now）
   * @returns {{deviceId: string, deviceSeq: number, userSeq: number, folded: boolean}|null}
   */
  setRoomRead(roomId, userId, lastSeq, deviceId = null, updatedAt = nowIso()) {
    const room = this.getRoom(roomId);
    if (!room) return null;
    if (!isPlainObject(room.reads)) room.reads = {};
    if (!isPlainObject(room.deviceReads)) room.deviceReads = {};
    const deviceKey = typeof deviceId === 'string' && deviceId ? deviceId : 'unknown';
    if (!isPlainObject(room.deviceReads[userId])) room.deviceReads[userId] = {};
    const devices = room.deviceReads[userId];
    const previous = isPlainObject(devices[deviceKey]) ? devices[deviceKey] : null;
    const previousSeq =
      previous && Number.isInteger(previous.lastReadSeq) ? previous.lastReadSeq : 0;
    const deviceSeq = Math.max(previousSeq, lastSeq);
    devices[deviceKey] = {
      lastReadSeq: deviceSeq,
      updatedAt: typeof updatedAt === 'string' && updatedAt ? updatedAt : nowIso(),
    };
    // 明细上限：设备太多时丢最旧的（折叠值在 reads 里，不会因此回退）。
    const deviceIds = Object.keys(devices);
    let prunedCount = 0;
    if (deviceIds.length > MAX_READ_DEVICES_PER_USER) {
      const dropCount = deviceIds.length - MAX_READ_DEVICES_PER_USER;
      prunedCount = dropCount;
      deviceIds
        .filter((id) => id !== deviceKey)
        .sort((left, right) =>
          String((devices[left] || {}).updatedAt || '').localeCompare(
            String((devices[right] || {}).updatedAt || ''),
          ),
        )
        .slice(0, dropCount)
        .forEach((id) => delete devices[id]);
    }
    const before = Number.isInteger(room.reads[userId]) ? room.reads[userId] : 0;
    const userSeq = Math.max(before, this.foldRoomRead(room, userId));
    room.reads[userId] = userSeq;
    const changed =
      !previous || previous.lastReadSeq !== deviceSeq || before !== userSeq || prunedCount > 0;
    if (changed) this.saveRooms();
    return { deviceId: deviceKey, deviceSeq, userSeq, folded: userSeq !== deviceSeq };
  }

  /** 某用户的用户级已读位置 = 该用户全部设备上报值（含旧版整数）里的最大值。 */
  foldRoomRead(room, userId) {
    if (!room) return 0;
    let max = 0;
    if (isPlainObject(room.reads) && Number.isInteger(room.reads[userId])) {
      max = room.reads[userId];
    }
    const devices = isPlainObject(room.deviceReads) ? room.deviceReads[userId] : null;
    if (isPlainObject(devices)) {
      for (const entry of Object.values(devices)) {
        if (isPlainObject(entry) && Number.isInteger(entry.lastReadSeq) && entry.lastReadSeq > max) {
          max = entry.lastReadSeq;
        }
      }
    }
    return max;
  }

  /** 某用户的设备级已读明细：[{deviceId, lastReadSeq, updatedAt}]（按 seq 降序）。 */
  roomReadDevices(roomId, userId) {
    const room = this.getRoom(roomId);
    if (!room || !isPlainObject(room.deviceReads)) return [];
    const devices = room.deviceReads[userId];
    if (!isPlainObject(devices)) return [];
    return Object.entries(devices)
      .filter(([, entry]) => isPlainObject(entry) && Number.isInteger(entry.lastReadSeq))
      .map(([deviceId, entry]) => ({
        deviceId,
        lastReadSeq: entry.lastReadSeq,
        updatedAt: entry.updatedAt || null,
      }))
      .sort((a, b) => b.lastReadSeq - a.lastReadSeq || String(a.deviceId).localeCompare(String(b.deviceId)));
  }

  getRoomReads(roomId) {
    const room = this.getRoom(roomId);
    if (!room) return null;
    return room.reads && typeof room.reads === 'object' && !Array.isArray(room.reads)
      ? room.reads
      : {};
  }

  // ---------- 草稿（0.1.5 多设备同步；每房间每用户一份，空串即清除） ----------

  /**
   * 写入草稿：同账号跨设备共用一份，按 updatedAt 后者覆盖（服务器收到即打时间戳）。
   * @returns {{text: string, updatedAt: string}|null} 写入后的草稿；清除时返回 null
   */
  setRoomDraft(roomId, userId, text, updatedAt = nowIso()) {
    const room = this.getRoom(roomId);
    if (!room) return null;
    if (!isPlainObject(room.drafts)) room.drafts = {};
    if (typeof text !== 'string' || text === '') {
      if (Object.prototype.hasOwnProperty.call(room.drafts, userId)) {
        delete room.drafts[userId];
        this.saveRooms();
      }
      return null;
    }
    const draft = {
      text,
      updatedAt: typeof updatedAt === 'string' && updatedAt ? updatedAt : nowIso(),
    };
    room.drafts[userId] = draft;
    this.saveRooms();
    return { ...draft };
  }

  /** 读草稿：{text, updatedAt} 或 null。 */
  getRoomDraft(roomId, userId) {
    const room = this.getRoom(roomId);
    if (!room || !isPlainObject(room.drafts)) return null;
    const draft = room.drafts[userId];
    if (!isPlainObject(draft) || typeof draft.text !== 'string' || draft.text === '') return null;
    return { text: draft.text, updatedAt: draft.updatedAt || null };
  }

  // ---------- E2EE 房间密钥（服务器只存不透明 blob） ----------

  /** 房间当前的包裹密钥 epoch（0 表示还没人发布过密钥）。 */
  currentRoomEpoch(room) {
    return Number.isInteger(room && room.currentEpoch) && room.currentEpoch >= 0
      ? room.currentEpoch
      : 0;
  }

  /** 某个 epoch 的 per-recipient 包裹密钥桶（永远是对象，缺失时为空对象）。 */
  roomKeyBucket(room, epoch) {
    const buckets = room && room.roomKeys;
    if (!buckets || typeof buckets !== 'object' || Array.isArray(buckets)) return {};
    const bucket = buckets[String(epoch)];
    return bucket && typeof bucket === 'object' && !Array.isArray(bucket) ? bucket : {};
  }

  /**
   * 合并保存多个 epoch 的 per-recipient 包裹密钥（幂等）。
   *
   * - 同一个 epoch 多次提交按 userId 合并，已有条目不会被覆盖成空；
   * - 不会删除任何已有 epoch（历史 epoch 必须留给后来者补读）；
   * - 更高的 epoch 会推进 room.currentEpoch。
   *
   * @param {{[epoch: string|number]: {[userId: string]: string}}} byEpoch
   * @returns {object|null} 更新后的 room
   */
  setRoomKeysForEpochs(roomId, byEpoch) {
    const room = this.getRoom(roomId);
    if (!room) return null;
    if (!byEpoch || typeof byEpoch !== 'object' || Array.isArray(byEpoch)) return room;
    if (!room.roomKeys || typeof room.roomKeys !== 'object' || Array.isArray(room.roomKeys)) {
      room.roomKeys = {};
    }
    let changed = false;
    let maxEpoch = this.currentRoomEpoch(room);
    for (const [rawEpoch, wrapped] of Object.entries(byEpoch)) {
      const epoch = Number(rawEpoch);
      if (!Number.isInteger(epoch) || epoch < 1) continue;
      if (!wrapped || typeof wrapped !== 'object' || Array.isArray(wrapped)) continue;
      const bucketKey = String(epoch);
      const existing = room.roomKeys[bucketKey];
      const bucket =
        existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : {};
      for (const [userId, blob] of Object.entries(wrapped)) {
        if (typeof blob !== 'string' || !blob) continue;
        if (bucket[userId] === blob) continue;
        bucket[userId] = blob;
        changed = true;
      }
      room.roomKeys[bucketKey] = bucket;
      if (epoch > maxEpoch) maxEpoch = epoch;
    }
    if (maxEpoch !== this.currentRoomEpoch(room)) {
      room.currentEpoch = maxEpoch;
      changed = true;
    }
    if (changed) {
      room.keysUpdatedAt = nowIso();
      this.saveRooms();
    }
    return room;
  }

  /** 合并保存某个 epoch 的 per-recipient 包裹密钥（单 epoch 兼容入口）。 */
  setRoomKeys(roomId, epoch, wrapped) {
    return this.setRoomKeysForEpochs(roomId, { [String(epoch)]: wrapped });
  }

  /**
   * 返回调用者自己在该房间**全部 epoch** 的包裹密钥。
   *
   * 兼容字段（老客户端）：`epoch` = 当前 epoch，`keys` = 仅当前 epoch 的
   * `{userId: blob}`。新增字段：`keysByEpoch` = `{epoch: {userId: blob}}`，
   * 只包含调用者自己的 blob（不泄露其他成员），以及 `keyEpochs`（升序）。
   * 历史 epoch 必须在离线/换机/重装后也能补拿，否则旧消息永远解不开。
   */
  getRoomKeysForUser(roomId, userId) {
    const room = this.getRoom(roomId);
    if (!room) return null;
    const epoch = this.currentRoomEpoch(room);
    const keysByEpoch = {};
    const keyEpochs = [];
    const buckets = room.roomKeys;
    if (buckets && typeof buckets === 'object' && !Array.isArray(buckets)) {
      for (const rawEpoch of Object.keys(buckets)) {
        const candidate = Number(rawEpoch);
        if (!Number.isInteger(candidate) || candidate < 1) continue;
        const bucket = this.roomKeyBucket(room, candidate);
        const blob = typeof bucket[userId] === 'string' ? bucket[userId] : null;
        if (!blob) continue;
        keysByEpoch[String(candidate)] = { [userId]: blob };
        keyEpochs.push(candidate);
      }
    }
    keyEpochs.sort((left, right) => left - right);
    const currentBlob = keysByEpoch[String(epoch)] ? keysByEpoch[String(epoch)][userId] : null;
    return {
      epoch,
      keys: currentBlob ? { [userId]: currentBlob } : {},
      keysByEpoch,
      keyEpochs,
    };
  }

  /**
   * 某个 epoch（默认当前 epoch）还缺包裹密钥的房间成员。
   *
   * 创建者据此补发：成员列表变化、对方离线、或在轮换之后才加入的成员，
   * 都可能没有当前 epoch 的 blob。
   *
   * @returns {{epoch: number, missing: string[]}|null}
   */
  getMissingRoomKeyMembers(roomId, epoch = null) {
    const room = this.getRoom(roomId);
    if (!room) return null;
    const target = Number.isInteger(epoch) && epoch >= 1 ? epoch : this.currentRoomEpoch(room);
    const bucket = this.roomKeyBucket(room, target);
    const missing = (Array.isArray(room.members) ? room.members : []).filter(
      (memberId) => typeof bucket[memberId] !== 'string' || !bucket[memberId],
    );
    return { epoch: target, missing };
  }

  // ---------- 附件 ----------

  /** 随机存储文件名（流式上传先写临时文件，成功后 rename 成这个）。 */
  newUploadStoredName() {
    return `${crypto.randomBytes(16).toString('hex')}.bin`;
  }

  /** 附件的绝对路径。 */
  uploadPathFor(record) {
    return path.join(this.uploadsDir, record.storedName);
  }

  /** 附件临时文件路径（流式上传用，带隐藏前缀便于识别/清理）。 */
  uploadPathForTemp(tempName) {
    return path.join(this.uploadsDir, tempName);
  }

  /**
   * 流式上传完成（文件已 rename 到最终位置）后登记元数据并持久化 uploads.json。
   * 与 createUpload 的区别：不再写文件字节，避免把 10MB 读进内存。
   */
  registerUpload({ ownerId, filename, mime, storedName, size }) {
    const record = {
      id: newId('up'),
      ownerId,
      filename,
      mime,
      size,
      storedName,
      createdAt: nowIso(),
    };
    this.uploads.set(record.id, record);
    this.saveUploads();
    return record;
  }

  createUpload({ ownerId, filename, mime, data }) {
    fs.mkdirSync(this.uploadsDir, { recursive: true });
    const id = newId('up');
    const storedName = this.newUploadStoredName();
    fs.writeFileSync(path.join(this.uploadsDir, storedName), data);
    const record = {
      id,
      ownerId,
      filename,
      mime,
      size: data.length,
      storedName,
      createdAt: nowIso(),
    };
    this.uploads.set(id, record);
    this.saveUploads();
    return record;
  }

  getUpload(uploadId) {
    return this.uploads.get(String(uploadId)) || null;
  }

  readUploadData(record) {
    return fs.readFileSync(this.uploadPathFor(record));
  }

  saveUploads() {
    writeJsonAtomic(this.uploadsFile, { uploads: [...this.uploads.values()] });
  }

  // ---------- 0.1.6 设备迁移（换手机） ----------

  /**
   * 迁移中转包的绝对路径。
   * storedName 是服务器自己生成的随机名（不接受客户端输入），这里再 basename 一次兜底。
   */
  migrationPathForName(storedName) {
    return path.join(this.migrationsDir, path.basename(String(storedName || '')));
  }

  /** 新中转包随机文件名（隐藏字节的真实名字，避免用迁移码当路径）。 */
  newMigrationBlobName() {
    return `${crypto.randomBytes(16).toString('hex')}.blob`;
  }

  /** 按迁移码取记录（大小写不敏感；不存在返回 null）。 */
  getMigration(code) {
    if (!code) return null;
    return this.migrations.get(String(code).toUpperCase()) || null;
  }

  loadMigrations() {
    const doc = readJson(this.migrationsFile, { migrations: [] });
    this.migrations.clear();
    for (const record of Array.isArray(doc.migrations) ? doc.migrations : []) {
      if (!record || typeof record.code !== 'string' || !record.userId || !record.deviceId) continue;
      const normalized = {
        code: String(record.code).toUpperCase(),
        userId: record.userId,
        deviceId: record.deviceId,
        deviceName: typeof record.deviceName === 'string' ? record.deviceName : '未命名设备',
        status: ['pending', 'accepted', 'completed', 'cancelled', 'expired'].includes(record.status)
          ? record.status
          : 'expired',
        createdAt: typeof record.createdAt === 'string' ? record.createdAt : nowIso(),
        expiresAt: typeof record.expiresAt === 'string' ? record.expiresAt : nowIso(),
        acceptedAt: typeof record.acceptedAt === 'string' ? record.acceptedAt : null,
        acceptedDeviceId: typeof record.acceptedDeviceId === 'string' ? record.acceptedDeviceId : null,
        acceptedDeviceName: typeof record.acceptedDeviceName === 'string' ? record.acceptedDeviceName : null,
        acceptedSessionHash:
          typeof record.acceptedSessionHash === 'string' ? record.acceptedSessionHash : null,
        sessionExpiresAt: typeof record.sessionExpiresAt === 'string' ? record.sessionExpiresAt : null,
        completedAt: typeof record.completedAt === 'string' ? record.completedAt : null,
        completedBy: typeof record.completedBy === 'string' ? record.completedBy : null,
        cancelledAt: typeof record.cancelledAt === 'string' ? record.cancelledAt : null,
        blob:
          record.blob && typeof record.blob.storedName === 'string'
            ? {
                storedName: record.blob.storedName,
                size: Number.isInteger(record.blob.size) && record.blob.size >= 0 ? record.blob.size : 0,
                updatedAt: typeof record.blob.updatedAt === 'string' ? record.blob.updatedAt : null,
              }
            : null,
      };
      // 重启后仍可能残留“已终结但中转包没删干净”的记录：启动时补一次清理。
      this.migrations.set(normalized.code, normalized);
    }
    this.sweepMigrations();
  }

  saveMigrations() {
    writeJsonAtomic(this.migrationsFile, { migrations: [...this.migrations.values()] });
  }

  /**
   * 新建迁移码（8 位，一次性）。
   * 字符集去掉了 0/O/1/I/L 这类看错的字符，二维码/手输都友好。
   */
  createMigration({ userId, deviceId, deviceName, ttlMs }) {
    let code = newMigrationCode(MIGRATE_CODE_LENGTH);
    for (let attempt = 0; attempt < 16 && this.migrations.has(code); attempt += 1) {
      code = newMigrationCode(MIGRATE_CODE_LENGTH);
    }
    const now = Date.now();
    const record = {
      code,
      userId,
      deviceId,
      deviceName: deviceName || '未命名设备',
      status: 'pending',
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlMs).toISOString(),
      acceptedAt: null,
      acceptedDeviceId: null,
      acceptedDeviceName: null,
      acceptedSessionHash: null,
      sessionExpiresAt: null,
      completedAt: null,
      completedBy: null,
      cancelledAt: null,
      blob: null,
    };
    this.migrations.set(code, record);
    this.saveMigrations();
    return record;
  }

  /** 新设备接管迁移码：绑定新设备，并给这段“接管期”单独算一个有效期。 */
  acceptMigration(record, { deviceId, deviceName, sessionTokenHash, blobName, sessionTtlMs }) {
    const now = Date.now();
    record.status = 'accepted';
    record.acceptedAt = new Date(now).toISOString();
    record.acceptedDeviceId = deviceId;
    record.acceptedDeviceName = deviceName || '未命名设备';
    record.acceptedSessionHash = sessionTokenHash || null;
    record.sessionExpiresAt = new Date(now + sessionTtlMs).toISOString();
    // 中转包文件在接管时就占好名字：HEAD 能先报 0 字节，PUT 分块往同一个文件追加。
    if (!record.blob) {
      record.blob = { storedName: blobName || this.newMigrationBlobName(), size: 0, updatedAt: null };
    }
    this.saveMigrations();
    return record;
  }

  /** 记录中转包已收字节（每写完一块更新一次；size 以磁盘实际大小为准）。 */
  setMigrationBlobSize(record, size) {
    if (!record) return null;
    if (!record.blob) record.blob = { storedName: this.newMigrationBlobName(), size: 0, updatedAt: null };
    record.blob.size = Number.isInteger(size) && size >= 0 ? size : 0;
    record.blob.updatedAt = nowIso();
    this.saveMigrations();
    return record.blob;
  }

  /** 删掉中转包字节（只留记录，blob=null）。返回是否真的删了文件。 */
  purgeMigrationBlob(record) {
    if (!record || !record.blob) return false;
    const filePath = this.migrationPathForName(record.blob.storedName);
    let removed = false;
    try {
      fs.rmSync(filePath, { force: true });
      removed = true;
    } catch {
      removed = false;
    }
    record.blob = null;
    return removed;
  }

  /** 迁移完成：状态置 completed 并**立即**清掉中转包（任务要求“完成即清理”）。 */
  completeMigration(record, { deviceId, deviceName }) {
    const blobBytes = record.blob ? record.blob.size : 0;
    this.purgeMigrationBlob(record);
    record.status = 'completed';
    record.completedAt = nowIso();
    record.completedBy = deviceId || null;
    record.completedByName = deviceName || null;
    this.saveMigrations();
    return blobBytes;
  }

  /** 作废一个迁移码（主动取消 / 旧设备被撤销 / 超时）：顺手清中转包。 */
  cancelMigration(record, { reason = 'cancelled' } = {}) {
    if (!record) return 0;
    const blobBytes = record.blob ? record.blob.size : 0;
    this.purgeMigrationBlob(record);
    if (record.status !== 'completed') {
      record.status = reason === 'expired' ? 'expired' : 'cancelled';
      if (reason === 'expired') record.expiredAt = nowIso();
      else record.cancelledAt = nowIso();
      record.cancelReason = reason;
    }
    this.saveMigrations();
    return blobBytes;
  }

  /** 同一台旧设备重新生成迁移码前：把它还没被接管的旧码作废（避免一码多用）。 */
  cancelPendingMigrations(userId, deviceId) {
    let cancelled = 0;
    for (const record of this.migrations.values()) {
      if (record.userId !== userId || record.deviceId !== deviceId) continue;
      if (record.status !== 'pending') continue;
      this.cancelMigration(record, { reason: 'regenerated' });
      cancelled += 1;
    }
    return cancelled;
  }

  /**
   * 惰性清理（每个迁移请求 + 启动时各跑一次，不依赖定时器）：
   * 1. pending 超过 5 分钟 → expired；
   * 2. accepted 超过接管期（默认 2h）→ expired 并清中转包；
   * 3. 中转包最后写入超过 24h（没人来取了）→ 清字节，留记录；
   * 4. 终态记录超过 24h → 整条删掉（码不再存在，查询返回 MIGRATE_CODE_INVALID）。
   * @returns {{expired:number, blobsPurged:number, dropped:number}}
   */
  sweepMigrations(now = Date.now()) {
    const MIGRATE_BLOB_IDLE_MS = 24 * 60 * 60 * 1000;
    let expired = 0;
    let blobsPurged = 0;
    let dropped = 0;
    let changed = false;
    for (const [code, record] of [...this.migrations.entries()]) {
      const expiresAt = Date.parse(record.expiresAt);
      const sessionExpiresAt = record.sessionExpiresAt ? Date.parse(record.sessionExpiresAt) : null;
      if (record.status === 'pending' && Number.isFinite(expiresAt) && now >= expiresAt) {
        record.status = 'expired';
        record.expiredAt = new Date(now).toISOString();
        record.cancelReason = 'expired';
        expired += 1;
        changed = true;
      } else if (
        record.status === 'accepted' &&
        Number.isFinite(sessionExpiresAt) &&
        now >= sessionExpiresAt
      ) {
        record.status = 'expired';
        record.expiredAt = new Date(now).toISOString();
        record.cancelReason = 'session_expired';
        if (record.blob) {
          this.purgeMigrationBlob(record);
          blobsPurged += 1;
        }
        expired += 1;
        changed = true;
      }
      // 没人来取的中转包：最后写入超过 24h 就删字节（记录留着，客户端可重新上传）。
      if (record.blob) {
        const touched = Date.parse(record.blob.updatedAt || record.acceptedAt || record.createdAt);
        if (Number.isFinite(touched) && now - touched > MIGRATE_BLOB_IDLE_MS) {
          this.purgeMigrationBlob(record);
          blobsPurged += 1;
          changed = true;
        }
      }
      // 终态记录保留 24h 便于排查，之后整条删掉（迁移码彻底不复存在）。
      if (['completed', 'cancelled', 'expired'].includes(record.status)) {
        const closedAt = Date.parse(
          record.completedAt || record.cancelledAt || record.expiredAt || record.createdAt,
        );
        if (Number.isFinite(closedAt) && now - closedAt > MIGRATE_BLOB_IDLE_MS) {
          this.migrations.delete(code);
          dropped += 1;
          changed = true;
        }
      }
    }
    if (changed) this.saveMigrations();
    return { expired, blobsPurged, dropped };
  }

  // ---------- 动态 / 帖子 ----------

  createPost({ authorId, authorName, text, attachmentId }) {
    const post = {
      id: newId('p'),
      authorId,
      authorName,
      text,
      attachmentId: attachmentId || null,
      createdAt: nowIso(),
      archived: false,
    };
    this.posts.set(post.id, post);
    this.savePosts();
    return post;
  }

  getPost(postId) {
    return this.posts.get(String(postId)) || null;
  }

  /** 全服务器动态，按发布时间倒序（同时间按 id 倒序，保证顺序稳定）。 */
  listPosts(limit) {
    const all = [...this.posts.values()].sort((a, b) => {
      const byTime = String(b.createdAt).localeCompare(String(a.createdAt));
      return byTime !== 0 ? byTime : String(b.id).localeCompare(String(a.id));
    });
    return Number.isInteger(limit) && limit > 0 ? all.slice(0, limit) : all;
  }

  savePost(post) {
    if (!post || !this.posts.has(post.id)) return;
    this.savePosts();
  }

  deletePost(postId) {
    const deleted = this.posts.delete(String(postId));
    if (deleted) this.savePosts();
    return deleted;
  }

  savePosts() {
    writeJsonAtomic(this.postsFile, { posts: [...this.posts.values()] });
  }

  saveFriends() {
    writeJsonAtomic(this.friendsFile, { friendships: [...this.friendships.values()] });
  }

  saveFriendRequests() {
    writeJsonAtomic(this.friendRequestsFile, { requests: [...this.friendRequests.values()] });
  }

  saveJoinRequests() {
    writeJsonAtomic(this.joinRequestsFile, { requests: [...this.joinRequests.values()] });
  }

  saveRoomInvites() {
    writeJsonAtomic(this.roomInvitesFile, { invites: [...this.roomInvites.values()] });
  }

  // ---------- 运行时设置（管理端保存，覆盖 config.json 默认值） ----------

  loadSettings() {
    return readJson(this.settingsFile, null);
  }

  saveSettings(settings) {
    writeJsonAtomic(this.settingsFile, settings);
  }

  // ---------- 消息 ----------

  messagesBox(roomId) {
    let box = this.messages.get(roomId);
    if (!box) {
      box = { roomId, lastSeq: 0, messages: [] };
      this.messages.set(roomId, box);
    }
    return box;
  }

  appendMessage(message) {
    const box = this.messagesBox(message.roomId);
    box.lastSeq = Math.max(box.lastSeq, message.seq);
    box.messages.push(message);
    this.messageIndex.set(message.id, { roomId: message.roomId, message });
    this.saveMessages(message.roomId);
    return message;
  }

  saveMessage(message) {
    const ref = this.messageIndex.get(message.id);
    if (!ref) return;
    this.saveMessages(ref.roomId);
  }

  getMessage(messageId) {
    return this.messageIndex.get(messageId) || null;
  }

  totalMessages() {
    let total = 0;
    for (const box of this.messages.values()) total += box.messages.length;
    return total;
  }

  // ---------- 保留期清理 ----------

  /**
   * 删除 createdAt 早于 retentionDays 天的消息。
   * retentionDays <= 0 表示永久保留。返回被删除的条数。
   * 注意：只删消息，不回收 seq，客户端已有的游标仍然有效。
   */
  cleanupExpired(retentionDays) {
    const days = Number(retentionDays);
    if (!Number.isFinite(days) || days <= 0) return 0;
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    let removed = 0;
    for (const box of this.messages.values()) {
      const kept = [];
      for (const message of box.messages) {
        // 0.1.3：服务器生命周期公告（system 消息）永久保留——关停后用户仍要能看到
        // “服务器为什么关了 / 该迁去哪”，不能被 retentionDays 清掉。
        if (message.system === true) {
          kept.push(message);
          continue;
        }
        const created = Date.parse(message.createdAt);
        if (Number.isFinite(created) && created < cutoff) {
          this.messageIndex.delete(message.id);
          removed += 1;
        } else {
          kept.push(message);
        }
      }
      if (kept.length !== box.messages.length) {
        box.messages = kept;
        this.saveMessages(box.roomId);
      }
    }
    return removed;
  }

  // ---------- 统计 ----------

  storageBytes() {
    let total = 0;
    const walk = (dir) => {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile()) {
          try {
            total += fs.statSync(full).size;
          } catch {
            // 文件可能刚被 rename，忽略
          }
        }
      }
    };
    walk(this.dataDir);
    return total;
  }
}
