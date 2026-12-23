/**
 * HTTP API 封装
 * 同源相对路径请求，自动注入 Authorization: Bearer {token}。
 * 参考开发文档第九章 + 附录 B（v1 HTTP API 清单）。
 * 注意：v1 登录/注册走 Socket 事件（account_login / guest_login / account_register），
 * HTTP 侧仅有 /api/auth/verify 用于校验 token。
 */
import { store } from './store.js';
import { toast } from '../components/toast.js';
import { handleSessionExpired } from './session.js';

const BASE_URL = ''; // 同源相对路径（部署在 /beta/ 或 /preview/ 下均指向当前源）

/**
 * 基础请求
 * @param {string} path - 接口路径（如 '/api/shop/data'）
 * @param {Object} [options] - fetch 选项
 * @returns {Promise<any>} 响应 JSON
 * @throws {Error} 网络错误 / HTTP 非 2xx（message 取自服务端返回）
 */
async function request(path, options = {}) {
  const token = store.get('token');
  const headers = {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...options.headers,
  };
  // silent：后台同步类请求失败时不弹提示，由调用方自行降级
  const { silent, ...fetchOptions } = options;

  let res;
  try {
    res = await fetch(`${BASE_URL}${path}`, { ...fetchOptions, headers });
  } catch (err) {
    if (!silent) toast.error(`网络请求失败: ${path}`);
    throw err;
  }

  if (!res.ok) {
    const body = await res.json().catch(() => null);
    const message = body?.message || body?.error || `HTTP ${res.status}`;
    // 401 统一视为登录态失效：清理本地登录态、提示并跳转登录页
    // 只有本次请求确实携带了 token 才处理；未登录时的匿名请求返回 401 不应清空切换中的新登录态
    if (res.status === 401 && token) {
      handleSessionExpired(message);
    }
    const err = new Error(message);
    err.status = res.status;
    throw err;
  }

  return res.json();
}

/**
 * 全局静态配置缓存：外观配置、等级经验表等在会话内不变，
 * 多个模块/多个用户头像同时请求时复用同一个 Promise，避免重复网络请求。
 */
const staticConfigCache = new Map();
function cachedGet(path) {
  if (!staticConfigCache.has(path)) {
    const p = request(path, { method: 'GET' }).catch((err) => {
      staticConfigCache.delete(path); // 失败允许下次重试
      throw err;
    });
    staticConfigCache.set(path, p);
  }
  return staticConfigCache.get(path);
}

/** 全局 API 对象 */
export const api = {
  get: (path) => request(path, { method: 'GET' }),
  post: (path, body) => request(path, { method: 'POST', body: JSON.stringify(body) }),
  put: (path, body) => request(path, { method: 'PUT', body: JSON.stringify(body) }),
  delete: (path) => request(path, { method: 'DELETE' }),

  // ===== 业务接口封装（按附录 B，后续任务按需补全）=====

  auth: {
    /** 校验 token 是否有效 */
    verify: (token) => api.post('/api/auth/verify', { token }),
  },

  account: {
    /** 使用兑换码 @param {string} code */
    redeemCode: (userId, code) => api.post('/api/redeem-code', { userId, code }),
    /** 登录设备列表 */
    getDevices: (userId) => api.get(`/api/account/devices?userId=${encodeURIComponent(userId || '')}`),
    /** 移除单台登录设备（需二级密码） */
    revokeDevice: (userId, deviceId, secondaryPassword) => api.post('/api/account/devices/revoke', { userId, deviceId, secondaryPassword }),
    /** 移除除当前设备外的全部登录设备（需二级密码） */
    revokeOtherDevices: (userId, secondaryPassword) => api.post('/api/account/devices/revoke', { userId, allOthers: true, secondaryPassword }),
    /** 查询二级密码状态 */
    getSecondaryPasswordStatus: (userId) => api.get(`/api/account/secondary-password?userId=${encodeURIComponent(userId || '')}`),
    /** 设置 / 修改二级密码 */
    setSecondaryPassword: (userId, password, oldPassword) => api.post('/api/account/secondary-password/set', { userId, password, oldPassword }),
    /** 使用恢复码重置二级密码 */
    recoverSecondaryPassword: (userId, recoveryCode, newPassword) => api.post('/api/account/secondary-password/recover', { userId, recoveryCode, newPassword }),
    /** 使用账号主密码重置二级密码 */
    resetSecondaryByPrimary: (userId, primaryPassword, newPassword) => api.post('/api/account/secondary-password/reset-by-primary', { userId, primaryPassword, newPassword }),
    /** 校验二级密码 */
    verifySecondaryPassword: (userId, password) => api.post('/api/account/secondary-password/verify', { userId, password }),
  },

  shop: {
    /** 商城数据（商品列表，可传 userId 获取动态价格） */
    getData: (userId) => api.get(`/api/shop/data?userId=${encodeURIComponent(userId || '')}`),
    /** 背包 */
    getInventory: (userId) => api.get(`/api/shop/inventory?userId=${encodeURIComponent(userId || '')}`),
    /** 购买商品 @param {string} itemId @param {number} [quantity=1] */
    buy: (userId, itemId, quantity = 1) => api.post('/api/shop/buy', { userId, itemId, quantity }),
    /** 使用道具 */
    useItem: (userId, itemId) => api.post('/api/shop/use-item', { userId, itemId }),
    /** 星钻余额 */
    getBalance: (userId) => api.get(`/api/currency/balance?userId=${encodeURIComponent(userId || '')}`),
    /** 会员信息 */
    getVip: (userId) => api.get(`/api/shop/vip?userId=${encodeURIComponent(userId || '')}`),
    /** 用户外观（已拥有 + 已装备） */
    getCosmetics: (userId) => api.get(`/api/shop/cosmetics?userId=${encodeURIComponent(userId || '')}`),
    /** 全部外观配置（静态配置，会话内缓存） */
    getCosmeticsConfig: () => cachedGet('/api/shop/cosmetics/config'),
    /** 装备外观 */
    equipCosmetic: (userId, category, cosmeticId) => api.post('/api/shop/cosmetics/equip', { userId, category, cosmeticId }),
    /** 抽奖信息（费用 / 保底 / 碎片 / 奖池 / 记录） */
    getLotteryInfo: (userId) => api.get(`/api/shop/lottery/info?userId=${encodeURIComponent(userId || '')}`),
    /** 抽奖 @param {1|10} count */
    drawLottery: (userId, count = 1) => api.post('/api/shop/lottery/draw', { userId, count }),
    /** 星钻兑换抽奖券 @param {1|10} count */
    buyLotteryTickets: (userId, count = 1) => api.post('/api/shop/lottery/tickets', { userId, count }),
    /** 外观碎片兑换指定外观 */
    exchangeLottery: (userId, cosmeticId) => api.post('/api/shop/lottery/exchange', { userId, cosmeticId }),
    /** 抽奖记录 */
    getLotteryRecords: (userId) => api.get(`/api/shop/lottery/records?userId=${encodeURIComponent(userId || '')}`),

    // ===== 新版商城接口（旧接口全部保留，v1 与旧版商城不受影响）=====
    /** 商业街首页聚合（钱包 / VIP / Banner / 店铺入口 / 今日精选 / 限时特惠 / 每日特惠） */
    getStorefront: (userId) => api.get(`/api/shop/storefront?userId=${encodeURIComponent(userId || '')}`),
    /** 分区商品目录 @param {'items'|'cosmetics'|'packs'|'vip'} section */
    getCatalog: (userId, section) => api.get(`/api/shop/catalog?userId=${encodeURIComponent(userId || '')}&section=${encodeURIComponent(section || '')}`),
    /** 商品详情 */
    getItemDetail: (userId, itemId) => api.get(`/api/shop/item/${encodeURIComponent(itemId)}?userId=${encodeURIComponent(userId || '')}`),
    /** 背包视图（含名称 / 图标 / 下架 / 可用 / 生效中 buff） */
    getInventoryView: (userId) => api.get(`/api/inventory?userId=${encodeURIComponent(userId || '')}`),
  },

  leaderboard: {
    /** 排行榜 @param {number} [limit=10] */
    get: (limit = 10) => api.get(`/api/leaderboard?limit=${limit}`),
  },

  profile: {
    /**
     * 个人资料
     * 自动从 localStorage 读取当前账号 ID 作为 selfId，
     * 后端据此判断"自己看自己"还是"别人看"，并按隐私设置过滤字段
     * @param {string} accountId - 目标账号 ID
     * @param {boolean} [withSelfId=true] - 是否自动带 selfId（默认 true）
     */
    get: (accountId, withSelfId = true) => {
      const selfId = withSelfId ? (localStorage.getItem('currentAccountId') || '') : '';
      const sep = accountId.includes('?') ? '&' : '?';
      return api.get(`/api/profile/${encodeURIComponent(accountId)}${sep}selfId=${encodeURIComponent(selfId)}`);
    },
    /** 等级经验配置（静态配置，会话内缓存） */
    levelExp: () => cachedGet('/api/config/levelExp'),
  },

  daily: {
    /** 每日签到与任务状态 */
    status: () => api.get('/api/daily/status'),
    /** 每日签到 */
    checkIn: () => api.post('/api/daily/check-in', {}),
    /** 领取每日任务奖励 @param {string} taskId */
    claim: (taskId) => api.post('/api/daily/claim', { taskId }),
  },

  puzzle: {
    /** 每日一题（残局）状态与题目 */
    daily: () => api.get('/api/puzzle/daily'),
    /** 提交答案：五子棋 {r,c}；象棋 {from:[r,c], to:[r,c]} */
    submit: (payload) => api.post('/api/puzzle/submit', payload),
  },

  mails: {
    /** 邮件列表 @param {string} accountId */
    get: (accountId) => api.get(`/api/mails/${encodeURIComponent(accountId)}`),
    /** 领取单封邮件 */
    claim: (accountId, mailId) => api.post(`/api/mails/${encodeURIComponent(accountId)}/claim/${encodeURIComponent(mailId)}`),
    /** 一键领取所有邮件 */
    claimAll: (accountId) => api.post(`/api/mails/${encodeURIComponent(accountId)}/claim-all`),
    /** 标记单封邮件为已读 */
    read: (accountId, mailId) => api.post(`/api/mails/${encodeURIComponent(accountId)}/read/${encodeURIComponent(mailId)}`),
    /** 标记全部已读 */
    readAll: (accountId) => api.post(`/api/mails/${encodeURIComponent(accountId)}/read-all`),
    /** 删除单封邮件 */
    remove: (accountId, mailId) => api.delete(`/api/mails/${encodeURIComponent(accountId)}/${encodeURIComponent(mailId)}`),
  },

  currency: {
    /** 星钻交易记录 @param {string} accountId @param {number} [limit=30] */
    transactions: (accountId, limit = 30) => api.get(`/api/currency/${encodeURIComponent(accountId)}/transactions?limit=${limit}`),
    /** 经验记录 @param {string} accountId @param {number} [limit=30] */
    expTransactions: (accountId, limit = 30) => api.get(`/api/currency/${encodeURIComponent(accountId)}/exp-transactions?limit=${limit}`),
  },

  levelRewards: {
    /** 可领取的等级奖励列表 @param {string} accountId */
    get: (accountId) => api.get(`/api/level-rewards/${encodeURIComponent(accountId)}`),
    /** 领取所有可领取的等级奖励 */
    claim: (accountId) => api.post(`/api/level-rewards/${encodeURIComponent(accountId)}/claim`),
  },

  avatar: {
    /** 上传自定义头像 @param {string} avatar - base64 dataURL @param {number} [replaceIndex] @param {string} [name] */
    upload: (userId, avatar, replaceIndex, name) => api.post('/api/avatar/upload', { userId, avatar, replaceIndex, name }),
    /** 删除自定义头像 */
    remove: (userId, avatarFile) => api.post('/api/avatar/delete', { userId, avatarFile }),
    /** 重命名自定义头像 */
    rename: (userId, avatarFile, name) => api.post('/api/avatar/rename', { userId, avatarFile, name }),
  },

  themes: {
    list: () => api.get('/api/themes'),
    get: (id) => api.get(`/api/themes/${id}`),
  },

  users: {
    online: () => api.get('/api/users/online'),
    /** 全部玩家公开信息（含离线，供聊天页离线私聊） */
    all: () => api.get('/api/users/all'),
    search: (query) => api.get(`/api/users/search?q=${encodeURIComponent(query)}`),
    /** 指定玩家公开外观（仅已装备，他人头像展示用） */
    getCosmetics: (accountId) => api.get(`/api/users/${encodeURIComponent(accountId)}/cosmetics`),
    /** 批量获取指定玩家公开外观（头像列表一次请求） */
    getCosmeticsBatch: (accountIds) => api.get(`/api/users/cosmetics?ids=${accountIds.map(encodeURIComponent).join(',')}`),
  },

  /** 好友系统（MVP） */
  friends: {
    /** 好友状态：好友列表 + 收到的申请 + 已发出的申请 */
    get: (accountId) => api.get(`/api/friends/${accountId}`),
    /** 发起好友申请 */
    request: (fromUserId, toUserId) => api.post('/api/friends/request', { fromUserId, toUserId }),
    /** 同意/拒绝好友申请 */
    respond: (userId, fromUserId, accept) => api.post('/api/friends/respond', { userId, fromUserId, accept }),
    /** 删除好友 */
    remove: (accountId, friendId) => api.delete(`/api/friends/${accountId}/${friendId}`),
  },

  chat: {
    history: () => api.get('/api/chat/history'),
  },

  games: {
    /** 对战历史 @param {string} accountId @param {number|'all'} [limit=20] */
    history: (accountId, limit = 20) => api.get(`/api/games/history?accountId=${encodeURIComponent(accountId || '')}&limit=${limit}`),
    stats: () => api.get('/api/games/stats'),
  },

  survivors: {
    /** 拉取刷怪肉鸽云存档（后台同步，失败不弹提示） */
    getSave: () => request('/api/survivors/save', { method: 'GET', silent: true }),
    /** 上传刷怪肉鸽云存档（后台同步，失败不弹提示） */
    putSave: (payload) => request('/api/survivors/save', {
      method: 'PUT',
      body: JSON.stringify(payload),
      silent: true,
    }),
  },

  spectate: {
    list: () => api.get('/api/spectate/games'),
  },

  feedback: {
    list: () => api.get('/api/feedbacks'),
    submit: (data) => api.post('/api/feedbacks', data),
  },

  /** 游戏内快捷反馈（独立数据文件与独立处理流程） */
  gameFeedback: {
    list: () => api.get('/api/game-feedbacks'),
    submit: (data) => api.post('/api/game-feedbacks', data),
  },

  announcements: {
    /** 公告列表 @param {boolean} [includeExpired=false] 是否包含已过期公告（后台用） */
    list: (includeExpired = false) => api.get(`/api/announcements${includeExpired ? '?includeExpired=1' : ''}`),
    /** 当前账号需要弹窗展示的公告 */
    popup: () => api.get('/api/announcements/popup'),
    /** 标记弹窗公告已读 */
    ack: (id) => api.post(`/api/announcements/${encodeURIComponent(id)}/ack`),
  },
};
