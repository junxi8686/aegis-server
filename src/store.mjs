// 零依赖 JSON 持久化层。
//
// 数据布局（全部位于 --data 指定的数据目录下）：
//   meta.json                 服务器元信息（owner、数据版本等）
//   users.json                用户列表（密码只存 scrypt 哈希；含 publicKey/blocked）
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
};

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
  };
  room.members = Array.isArray(room.members) ? room.members : [];
  if (typeof room.creatorId !== 'string' || !room.members.includes(room.creatorId)) {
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
    this.ownerUserId = null;
    this.createdAt = nowIso();
  }

  init() {
    fs.mkdirSync(this.messagesDir, { recursive: true });
    fs.mkdirSync(this.uploadsDir, { recursive: true });

    const meta = readJson(this.metaFile, {});
    this.ownerUserId = typeof meta.ownerUserId === 'string' ? meta.ownerUserId : null;
    if (typeof meta.createdAt === 'string') this.createdAt = meta.createdAt;

    const usersDoc = readJson(this.usersFile, { users: [] });
    for (const user of Array.isArray(usersDoc.users) ? usersDoc.users : []) {
      user.blocked = Array.isArray(user.blocked) ? user.blocked : [];
      this.users.set(user.id, user);
      this.nicknames.set(String(user.nicknameLc || user.nickname).toLowerCase(), user.id);
    }

    const sessionsDoc = readJson(this.sessionsFile, { sessions: [] });
    let sessionsMigrated = false;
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
      this.sessions.set(session.tokenHash, session);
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

    // 兼容/修复：有用户但没有 owner 时，把最早注册的用户设为 owner。
    if (!this.ownerUserId && this.users.size > 0) {
      const first = [...this.users.values()].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))[0];
      this.ownerUserId = first.id;
    }
    this.saveMeta();
    if (sessionsMigrated) this.saveSessions();
    if (roomsMigrated) this.saveRooms();
  }

  // ---------- 持久化 ----------

  saveMeta() {
    writeJsonAtomic(this.metaFile, {
      version: DATA_VERSION,
      ownerUserId: this.ownerUserId,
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

  saveMessages(roomId) {
    const box = this.messages.get(roomId);
    if (!box) return;
    writeJsonAtomic(path.join(this.messagesDir, `${roomId}.json`), box);
  }

  // ---------- 用户 ----------

  createUser({ nickname, passwordHash, isOwner = false, publicKey = null }) {
    const user = {
      id: newId('u'),
      nickname,
      nicknameLc: nickname.toLowerCase(),
      passwordHash,
      publicKey: typeof publicKey === 'string' && publicKey ? publicKey : null,
      blocked: [],
      createdAt: nowIso(),
    };
    this.users.set(user.id, user);
    this.nicknames.set(user.nicknameLc, user.id);
    if (!this.ownerUserId || isOwner) {
      this.ownerUserId = user.id;
      this.saveMeta();
    }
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
    };
    this.sessions.set(tokenHash, session);
    this.saveSessions();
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
    session.lastSeenAt = nowIso();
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

  createRoom({ name, kind, members, description = '', defaultPermissions, joinApproval = false }) {
    const memberIds = [...new Set(members)];
    const defaults = DEFAULT_ROOM_PERMISSIONS[kind] || DEFAULT_ROOM_PERMISSIONS.group;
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

  /** 加成员（角色默认 member；creator 不会被覆盖）。 */
  addRoomMember(roomId, userId, role = 'member') {
    const room = this.getRoom(roomId);
    if (!room) return null;
    if (!room.members.includes(userId)) room.members.push(userId);
    if (!isPlainObject(room.roles)) room.roles = {};
    const currentRole = room.roles[userId];
    if (room.creatorId === userId) room.roles[userId] = 'creator';
    else if (currentRole !== 'creator' && currentRole !== 'admin') room.roles[userId] = role;
    this.saveRooms();
    return room;
  }

  /** 移除成员，同步删掉角色。 */
  removeRoomMember(roomId, userId) {
    const room = this.getRoom(roomId);
    if (!room) return null;
    room.members = room.members.filter((id) => id !== userId);
    if (isPlainObject(room.roles)) delete room.roles[userId];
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
    try {
      fs.unlinkSync(path.join(this.messagesDir, `${roomId}.json`));
    } catch {
      // 消息文件不存在时忽略
    }
    this.saveRooms();
    if (requestsChanged) this.saveJoinRequests();
    return true;
  }

  listRoomsForUser(userId) {
    return [...this.rooms.values()].filter((room) => room.members.includes(userId));
  }

  findDmRoom(userIdA, userIdB) {
    for (const room of this.rooms.values()) {
      if (room.kind !== 'dm' || room.members.length !== 2) continue;
      if (room.members.includes(userIdA) && room.members.includes(userIdB)) return room;
    }
    return null;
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

  // ---------- 已读回执（每用户每房间只增不减） ----------

  setRoomRead(roomId, userId, lastSeq) {
    const room = this.getRoom(roomId);
    if (!room) return null;
    if (!room.reads || typeof room.reads !== 'object' || Array.isArray(room.reads)) {
      room.reads = {};
    }
    const current = Number.isInteger(room.reads[userId]) ? room.reads[userId] : 0;
    if (lastSeq > current) {
      room.reads[userId] = lastSeq;
      this.saveRooms();
      return lastSeq;
    }
    return current;
  }

  getRoomReads(roomId) {
    const room = this.getRoom(roomId);
    if (!room) return null;
    return room.reads && typeof room.reads === 'object' && !Array.isArray(room.reads)
      ? room.reads
      : {};
  }

  // ---------- E2EE 房间密钥（服务器只存不透明 blob） ----------

  /**
   * 合并保存某个 epoch 的 per-recipient 包裹密钥。
   * 同 epoch 多次提交按 userId 合并；更高 epoch 会推进 room.currentEpoch。
   */
  setRoomKeys(roomId, epoch, wrapped) {
    const room = this.getRoom(roomId);
    if (!room) return null;
    if (!room.roomKeys || typeof room.roomKeys !== 'object' || Array.isArray(room.roomKeys)) {
      room.roomKeys = {};
    }
    const bucketKey = String(epoch);
    const existing = room.roomKeys[bucketKey];
    const bucket =
      existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : {};
    Object.assign(bucket, wrapped);
    room.roomKeys[bucketKey] = bucket;
    room.currentEpoch = Math.max(
      Number.isInteger(room.currentEpoch) && room.currentEpoch >= 0 ? room.currentEpoch : 0,
      epoch,
    );
    room.keysUpdatedAt = nowIso();
    this.saveRooms();
    return room;
  }

  /** 只返回调用者自己在该房间当前 epoch 的包裹密钥。 */
  getRoomKeysForUser(roomId, userId) {
    const room = this.getRoom(roomId);
    if (!room) return null;
    const epoch = Number.isInteger(room.currentEpoch) && room.currentEpoch >= 0 ? room.currentEpoch : 0;
    const bucket = (room.roomKeys && room.roomKeys[String(epoch)]) || {};
    const wrapped = typeof bucket[userId] === 'string' ? bucket[userId] : null;
    return { epoch, keys: wrapped ? { [userId]: wrapped } : {} };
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
