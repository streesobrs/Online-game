// AccountManager.js - 账号管理模块
const crypto = require('crypto');
const { execFile, execFileSync } = require('child_process');
const logger = require('../utils/logger');
const config = require('../config');
const dataStore = require('../utils/dataStore');
const sessionToken = require('../utils/sessionToken');
const { normalizeAchievementId, normalizeAchievementList } = require('./achievementIds');
const fs = require('fs');
const path = require('path');

// 每账号邮箱保留的最大邮件数（超出时丢弃最早的，连同其中未领取的奖励）。
// 邮件存在 dataStore 的独立文件里，这个上限直接决定单文件体积，调大前先估一下磁盘量
const MAIL_LIMIT = 500;

// 排行榜里消消乐的榜单键：各玩法得分尺度不可比（见 GameManager.saveMatch3Record 的分开存档），
// 因此不设「消消乐总榜」，按玩法各排各的，每个榜只取本玩法的字段
const MATCH3_LEADERBOARD_TYPES = ['match3-level', 'match3-endless', 'match3-endless3', 'match3-rogue'];

// 肉鸽 meta 存档当前版本认识的顶层字段（开发方案 4.7）；
// 其余 key（排除弃用的 version 与客户端本地签名字段 _ck）归一化时收进 _ext 透传袋，
// 版本回滚期间不把新版本写的字段抹掉
const ROGUE_META_KNOWN_KEYS = new Set([
  'saveVer', 'version', 'essence', 'essenceEarned', 'perks', 'buffs', 'claimed', 'stats',
  // P5/P6（开发方案 3.8–3.10）新增：角色战绩 / 已解锁最高进阶 / 硬核独立统计
  'charStats', 'ascension', 'hardcore'
]);

// ---- 活动周期键（按本地时区，用于日/周/月计数重置） ----
function dayKeyOf(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}
function weekKeyOf(ts) {
  const d = new Date(ts);
  const offset = (d.getDay() + 6) % 7; // 周一为一周起点
  const monday = new Date(d.getFullYear(), d.getMonth(), d.getDate() - offset);
  return `${monday.getFullYear()}-${monday.getMonth() + 1}-${monday.getDate()}`;
}
function monthKeyOf(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth() + 1}`;
}

class AccountManager {
  constructor(io = null) {
    // 密码哈希迭代次数 - 可根据需要调整
    this.iterations = config.security.passwordHashIterations;
    // 密钥长度
    this.keyLength = config.security.passwordKeyLength;
    // 哈希算法
    this.digest = 'sha512';
    // socket.io 引用，用于发送实时通知
    this.io = io;
    // 加载等级经验配置
    this.levelExpConfig = this.loadLevelExpConfig();
    // 商店配置缓存（避免请求路径上同步读文件阻塞事件循环）
    // 结构: { [fileName]: { data, ts } }
    this._shopConfigCache = {};
    this._shopConfigTTL = 30000; // 30秒缓存，平衡新鲜度与性能
    // 排行榜缓存（读多写少）：结构 { [gameType]: { ts, list } }
    this._leaderboardCache = {};
    this._leaderboardTTL = 10000; // 10秒缓存，避免重复请求全量排序
  }

  // 读取商店配置（带 TTL 缓存，避免高并发下阻塞事件循环）
  _getShopConfig(fileName) {
    const now = Date.now();
    const cached = this._shopConfigCache[fileName];
    if (cached && (now - cached.ts) < this._shopConfigTTL) {
      return cached.data;
    }
    const filePath = path.join(__dirname, '..', 'config', 'shop', fileName);
    if (!fs.existsSync(filePath)) return null;
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    this._shopConfigCache[fileName] = { data, ts: now };
    return data;
  }

  // 清除商店配置缓存（配置变更后可手动调用）
  invalidateShopConfigCache() {
    this._shopConfigCache = {};
  }

  // 节假日名称→倍率映射
  static HOLIDAY_MULTIPLIERS = {
    '春节': config.holidays.majorHolidayMultiplier,
    '除夕': config.holidays.majorHolidayMultiplier,
    '国庆节': config.holidays.majorHolidayMultiplier,
    '元旦': config.holidays.normalHolidayMultiplier,
    '劳动节': config.holidays.normalHolidayMultiplier,
    '清明节': config.holidays.normalHolidayMultiplier,
    '端午节': config.holidays.normalHolidayMultiplier,
    '中秋节': config.holidays.normalHolidayMultiplier,
  };

  // 节假日缓存（静态）
  static holidayCache = null;
  static holidayCacheDate = null; // 缓存日期字符串，用于判断是否过期
  /** 多年份节假日缓存，结构: { [year]: { [mmdd]: info } } */
  static holidayCacheByYear = {};
  /** 正在加载中的年份（Promise 去重，避免同月并发请求打多份） */
  static holidayLoadingByYear = {};

  // 节假日缓存文件路径
  static get HOLIDAY_CACHE_PATH() {
    return path.join(__dirname, '..', 'config', 'holidayCache.json');
  }

  // 从本地文件读取节假日缓存
  static loadHolidayCacheFromFile() {
    try {
      if (fs.existsSync(AccountManager.HOLIDAY_CACHE_PATH)) {
        const raw = fs.readFileSync(AccountManager.HOLIDAY_CACHE_PATH, 'utf8');
        const data = JSON.parse(raw);
        const yearNow = new Date().getFullYear();
        if (data.year === yearNow && data.cache) {
          AccountManager.holidayCache = data.cache;
          AccountManager.holidayCacheDate = yearNow;
          AccountManager.holidayCacheByYear[yearNow] = data.cache;
          logger.info('节假日缓存加载成功', { year: yearNow, count: Object.keys(data.cache).length });
          return true;
        }
      }
    } catch (err) {
      logger.warn('读取节假日缓存文件失败', { error: err.message });
    }
    return false;
  }

  // 保存节假日缓存到本地文件
  static saveHolidayCacheToFile(year, cache) {
    try {
      const data = JSON.stringify({ year, cache, updatedAt: new Date().toISOString() });
      fs.writeFileSync(AccountManager.HOLIDAY_CACHE_PATH, data, 'utf8');
    } catch (err) {
      logger.warn('保存节假日缓存失败', { error: err.message });
    }
  }

  /**
   * 从节假日 API 加载指定年份的数据，结果同时写入 holidayCacheByYear 和（若为当前年）holidayCache。
   * 返回归一化的缓存对象；网络失败时返回 {}。
   */
  static async loadHolidayCacheForYear(year) {
    if (AccountManager.holidayCacheByYear[year]) {
      return AccountManager.holidayCacheByYear[year];
    }
    if (AccountManager.holidayLoadingByYear[year]) {
      return AccountManager.holidayLoadingByYear[year];
    }

    const url = `https://api.jiejiariapi.com/v1/holidays/${year}`;
    const promise = (async () => {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        const cache = {};
        for (const [dateStr, info] of Object.entries(data)) {
          if (info.isOffDay) {
            const mult = AccountManager.HOLIDAY_MULTIPLIERS[info.name] || config.holidays.normalHolidayMultiplier;
            cache[dateStr] = { name: info.name, multiplier: mult };
          } else {
            cache[dateStr] = { name: info.name, multiplier: config.exp.workdayMultiplier, isMakeup: true };
          }
        }
        AccountManager.holidayCacheByYear[year] = cache;
        if (year === new Date().getFullYear()) {
          AccountManager.holidayCache = cache;
          AccountManager.holidayCacheDate = year;
          AccountManager.saveHolidayCacheToFile(year, cache);
        }
        logger.info('节假日数据加载成功', { year, count: Object.keys(cache).length });
        return cache;
      } catch (err) {
        logger.warn('节假日API获取失败，仅使用周末翻倍', { year, error: err.message });
        AccountManager.holidayCacheByYear[year] = {};
        return {};
      } finally {
        delete AccountManager.holidayLoadingByYear[year];
      }
    })();
    AccountManager.holidayLoadingByYear[year] = promise;
    return promise;
  }

  // 从 API 获取节假日数据（启动时一次性加载当前年，已委托给 loadHolidayCacheForYear）
  static async initHolidays() {
    // 先尝试加载本地缓存，有有效缓存则跳过API请求
    if (AccountManager.loadHolidayCacheFromFile()) {
      return;
    }

    const year = new Date().getFullYear();
    await AccountManager.loadHolidayCacheForYear(year);
  }

  loadLevelExpConfig() {
    try {
      const configPath = path.join(__dirname, '../config/levelExp.json');
      const configData = fs.readFileSync(configPath, 'utf8');
      const config = JSON.parse(configData);
      return config.levelExp || {};
    } catch (err) {
      logger.error('加载等级经验配置失败', { error: err.message });
      // 默认使用 level * 100 的公式
      return {};
    }
  }

  getExpForLevel(level) {
    if (this.levelExpConfig[level]) {
      return this.levelExpConfig[level];
    }
    // 如果配置表中没有，使用最高配置等级的经验值（避免超出配置后经验暴跌）
    if (!this._maxLevelExp) {
      const keys = Object.keys(this.levelExpConfig).map(Number);
      if (keys.length > 0) {
        this._maxLevelExp = Math.max(...keys);
      } else {
        this._maxLevelExp = 1;
      }
    }
    if (level > this._maxLevelExp) {
      return this.levelExpConfig[this._maxLevelExp] || config.exp.baseExpPerLevel;
    }
    // 等级 <=1 的特殊情况
    return (level - 1) * config.exp.baseExpPerLevel;
  }

  getTotalExpForLevel(level) {
    let totalExp = 0;
    for (let i = 1; i <= level; i++) {
      totalExp += this.getExpForLevel(i);
    }
    return totalExp;
  }

  // 获取配置中的最高等级
  getMaxLevel() {
    const keys = Object.keys(this.levelExpConfig).map(Number);
    return Math.max(...keys, 1);
  }

  // 根据总经验值计算等级和剩余经验值（上限按配置文件自动确定）
  calculateLevelAndExp(totalExp) {
    const maxLevel = this.getMaxLevel();
    let level = 1;
    let exp = totalExp;

    while (level < maxLevel && exp >= this.getExpForLevel(level + 1)) {
      exp -= this.getExpForLevel(level + 1);
      level++;
    }

    return { level, exp };
  }

  // 生成密码盐
  generateSalt() {
    return crypto.randomBytes(config.security.passwordSaltBytes).toString('hex');
  }

  // 哈希密码
  hashPassword(password, salt, iterations = this.iterations) {
    return crypto.pbkdf2Sync(password, salt, iterations, this.keyLength, this.digest).toString('hex');
  }

  // 异步哈希密码：PBKDF2 在线程池执行，避免登录/注册时同步阻塞事件循环
  hashPasswordAsync(password, salt, iterations = this.iterations) {
    return new Promise((resolve, reject) => {
      crypto.pbkdf2(password, salt, iterations, this.keyLength, this.digest, (err, derivedKey) => {
        if (err) reject(err);
        else resolve(derivedKey.toString('hex'));
      });
    });
  }

  // 异步验证密码（常量时间比较，防止时序攻击）
  async verifyPasswordAsync(password, salt, hash, iterations = this.iterations) {
    if (!salt || !hash) {
      return false;
    }
    const hashToVerify = await this.hashPasswordAsync(password, salt, iterations);
    try {
      const a = Buffer.from(hashToVerify, 'hex');
      const b = Buffer.from(hash, 'hex');
      if (a.length !== b.length) {
        crypto.timingSafeEqual(a, a);
        return false;
      }
      return crypto.timingSafeEqual(a, b);
    } catch (err) {
      logger.error('密码验证失败', { error: err.message });
      return false;
    }
  }

  // 读取账号密码哈希使用的迭代次数（历史账号没有该字段时按旧默认值处理）
  getPasswordIterations(security) {
    const value = Number(security?.passwordIterations);
    return Number.isFinite(value) && value > 0 ? value : 10000;
  }

  // 验证密码（使用常量时间比较，防止时序攻击）
  verifyPassword(password, salt, hash, iterations = this.iterations) {
    if (!salt || !hash) {
      return false;
    }
    const hashToVerify = this.hashPassword(password, salt, iterations);
    try {
      // 长度不同时也先做一次常量时间比较以保持时间恒定
      const a = Buffer.from(hashToVerify, 'hex');
      const b = Buffer.from(hash, 'hex');
      if (a.length !== b.length) {
        // 长度不一致直接返回 false，但仍做一次比较以避免长度泄漏
        crypto.timingSafeEqual(a, a);
        return false;
      }
      return crypto.timingSafeEqual(a, b);
    } catch (err) {
      logger.error('密码验证失败', { error: err.message });
      return false;
    }
  }

  // 生成用户ID
  generateUserId() {
    return crypto.randomBytes(config.security.userIdBytes).toString('hex');
  }

  // 生成会话token（带 HMAC 签名，客户端无法伪造 accountId；deviceId 用于绑定登录设备）
  generateSessionToken(accountId, deviceId = '') {
    return sessionToken.signSessionToken(accountId, deviceId);
  }

  // 验证会话token，成功返回 accountId
  verifySessionToken(token) {
    return sessionToken.verifySessionToken(token);
  }

  // 追加一条登录历史（最多保留最近 10 条），返回新数组供 dataStore.update 使用
  buildLoginHistory(account, ip, type, time = Date.now()) {
    const history = Array.isArray(account?.account?.loginHistory)
      ? account.account.loginHistory
      : [];
    return [...history, { ip: ip || '未知', time, type: type || 'login' }].slice(-10);
  }

  /** 合并一条登录设备记录（同一 deviceId 覆盖更新，最多保留最近活跃的 10 台） */
  buildLoginDevices(account, device, time = Date.now(), loginType = 'password') {
    const list = Array.isArray(account?.account?.loginDevices)
      ? account.account.loginDevices.slice()
      : [];
    if (!device || !device.deviceId) return list;
    const idx = list.findIndex((d) => d && d.deviceId === device.deviceId);
    const entry = {
      deviceId: device.deviceId,
      name: device.name || '未知设备',
      ip: device.ip || '',
      loginType: loginType || 'password',
      createdAt: idx >= 0 ? (list[idx].createdAt || time) : time,
      lastLoginAt: time,
      lastActiveAt: time,
    };
    if (idx >= 0) list[idx] = entry;
    else list.push(entry);
    list.sort((a, b) => (b.lastActiveAt || 0) - (a.lastActiveAt || 0));
    return list.slice(0, 10);
  }

  /** Token 中绑定的设备是否仍允许登录：无 deviceId（旧 token）或尚未建立设备列表时放行 */
  isDeviceAllowed(account, deviceId) {
    if (!deviceId) return true;
    const list = account?.account?.loginDevices;
    if (!Array.isArray(list) || list.length === 0) return true;
    return list.some((d) => d && d.deviceId === deviceId);
  }

  /** 通过 Token 恢复登录时刷新设备活跃时间；旧 token 未带设备则按本次上报补建 */
  buildDeviceTouchUpdate(account, device, time = Date.now()) {
    if (!device || !device.deviceId) return null;
    const list = Array.isArray(account?.account?.loginDevices)
      ? account.account.loginDevices.slice()
      : [];
    const idx = list.findIndex((d) => d && d.deviceId === device.deviceId);
    if (idx < 0) {
      return this.buildLoginDevices(account, device, time, 'token');
    }
    list[idx] = {
      ...list[idx],
      name: list[idx].name || device.name || '未知设备',
      ip: device.ip || list[idx].ip || '',
      lastActiveAt: time,
    };
    list.sort((a, b) => (b.lastActiveAt || 0) - (a.lastActiveAt || 0));
    return list;
  }

  /** 读取登录设备列表（附带是否为当前设备标记） */
  async getLoginDevices(accountId, currentDeviceId = '') {
    try {
      const account = await this.getAccount(accountId);
      if (!account) return { success: false, message: '账号不存在' };
      const list = Array.isArray(account.account?.loginDevices) ? account.account.loginDevices : [];
      const devices = list.map((d) => ({
        deviceId: d.deviceId,
        name: d.name || '未知设备',
        ip: d.ip || '',
        loginType: d.loginType || 'password',
        createdAt: d.createdAt || 0,
        lastLoginAt: d.lastLoginAt || 0,
        lastActiveAt: d.lastActiveAt || d.lastLoginAt || 0,
        isCurrent: !!currentDeviceId && d.deviceId === currentDeviceId,
      }));
      return { success: true, devices };
    } catch (err) {
      logger.error('读取登录设备列表失败', { accountId, error: err.message });
      return { success: false, message: '读取失败' };
    }
  }

  /** 移除一台登录设备（对应 Token 将无法再恢复登录） */
  async revokeLoginDevice(accountId, deviceId) {
    try {
      const account = await dataStore.findOne('accounts', { 'account.id': accountId });
      if (!account) return { success: false, message: '账号不存在' };
      const list = Array.isArray(account.account?.loginDevices) ? account.account.loginDevices : [];
      const next = list.filter((d) => d && d.deviceId !== deviceId);
      if (next.length === list.length) {
        return { success: false, message: '设备不存在或已下线' };
      }
      await dataStore.update('accounts', { 'account.id': accountId }, {
        'account.loginDevices': next,
        'account.updatedAt': Date.now(),
      });
      return { success: true, devices: next };
    } catch (err) {
      logger.error('移除登录设备失败', { accountId, deviceId, error: err.message });
      return { success: false, message: '操作失败' };
    }
  }

  /** 移除除当前设备外的全部登录设备 */
  async revokeOtherLoginDevices(accountId, currentDeviceId = '') {
    try {
      const account = await dataStore.findOne('accounts', { 'account.id': accountId });
      if (!account) return { success: false, message: '账号不存在' };
      const list = Array.isArray(account.account?.loginDevices) ? account.account.loginDevices : [];
      const next = currentDeviceId ? list.filter((d) => d && d.deviceId === currentDeviceId) : [];
      if (next.length === list.length) {
        return { success: false, message: '没有其他登录设备' };
      }
      await dataStore.update('accounts', { 'account.id': accountId }, {
        'account.loginDevices': next,
        'account.updatedAt': Date.now(),
      });
      return { success: true, devices: next };
    } catch (err) {
      logger.error('移除其他登录设备失败', { accountId, error: err.message });
      return { success: false, message: '操作失败' };
    }
  }

  // 每周任务配置（进度来自 activity 里的本周计数，奖励通过邮件发放）
  static WEEKLY_TASKS = [
    { id: 'games5', name: '完成 5 局对局', metric: 'weeklyGames', target: 5, reward: { exp: 300, starCoins: 30 } },
    { id: 'win2', name: '赢得 2 局对局', metric: 'weeklyWins', target: 2, reward: { exp: 250, starCoins: 25 } },
    { id: 'ai3', name: '与 AI 对战 3 局', metric: 'weeklyAiGames', target: 3, reward: { exp: 200, starCoins: 20 } },
    { id: 'aiWin1', name: '战胜 AI 1 次', metric: 'weeklyAiWins', target: 1, reward: { exp: 180, starCoins: 18 } },
    { id: 'gobang2', name: '玩 2 局五子棋', metric: 'weeklyGobangGames', target: 2, reward: { exp: 150, starCoins: 15 } },
    { id: 'go1', name: '玩 1 局围棋', metric: 'weeklyGoGames', target: 1, reward: { exp: 120, starCoins: 12 } },
    { id: 'chess1', name: '玩 1 局中国象棋', metric: 'weeklyChessGames', target: 1, reward: { exp: 120, starCoins: 12 } },
    { id: 'snake1', name: '玩 1 局贪吃蛇', metric: 'weeklySnakeGames', target: 1, reward: { exp: 120, starCoins: 12 } },
    { id: 'match3_1', name: '玩 1 局消消乐', metric: 'weeklyMatch3Games', target: 1, reward: { exp: 120, starCoins: 12 } },
    { id: 'chat10', name: '发送 10 条聊天', metric: 'weeklyChatMessages', target: 10, reward: { exp: 150, starCoins: 15 } },
    { id: 'time20', name: '累计游玩 20 分钟', metric: 'weeklyPlaySeconds', target: 1200, reward: { exp: 200, starCoins: 20 } },
  ];

  // 每周重置的计数项
  static WEEKLY_COUNTERS = [
    'weeklyGames', 'weeklyWins', 'weeklyChatMessages',
    'weeklyAiGames', 'weeklyAiWins', 'weeklyPlaySeconds',
    'weeklyGobangGames', 'weeklyGoGames', 'weeklyChessGames',
    'weeklySnakeGames', 'weeklyMatch3Games',
  ];

  // 棋种 -> 每周计数项
  static WEEKLY_GAME_KEYS = {
    gobang: 'weeklyGobangGames',
    go: 'weeklyGoGames',
    'chinese-chess': 'weeklyChessGames',
    snake: 'weeklySnakeGames',
    match3: 'weeklyMatch3Games',
  };

  /**
   * 归一化活动计数：跨自然日/周/月时把周期计数清零。
   * @returns {{activity: object, changed: boolean}} changed 为 true 时调用方应把 activity 写回
   */
  normalizeActivity(rawActivity, now = Date.now()) {
    const activity = { ...(rawActivity || {}) };
    let changed = false;

    const dailyKey = dayKeyOf(now);
    // 兼容旧账号：从每日任务升级到每周任务时，部分周计数从未写入过，
    // 若直接按 0 计算会让已有进度看起来被清空，这里用当日计数做一次初值填充
    if (typeof activity.weeklyGames !== 'number') {
      activity.weeklyGames = Number(activity.dailyGames) || 0;
      changed = true;
    }
    if (typeof activity.weeklyWins !== 'number') {
      activity.weeklyWins = Number(activity.dailyWins) || 0;
      changed = true;
    }
    if (typeof activity.weeklyChatMessages !== 'number') {
      activity.weeklyChatMessages = Number(activity.dailyChatMessages) || 0;
      changed = true;
    }
    for (const key of AccountManager.WEEKLY_COUNTERS) {
      if (typeof activity[key] !== 'number') {
        activity[key] = 0;
        changed = true;
      }
    }
    if (!activity.lastDailyReset || dayKeyOf(activity.lastDailyReset) !== dailyKey) {
      activity.dailyGames = 0;
      activity.dailyWins = 0;
      activity.dailyChatMessages = 0;
      activity.lastDailyReset = now;
      changed = true;
    }
    const weeklyKey = weekKeyOf(now);
    if (!activity.lastWeeklyReset || weekKeyOf(activity.lastWeeklyReset) !== weeklyKey) {
      for (const key of AccountManager.WEEKLY_COUNTERS) activity[key] = 0;
      activity.lastWeeklyReset = now;
      changed = true;
    }
    if (!activity.lastMonthlyReset || monthKeyOf(activity.lastMonthlyReset) !== monthKeyOf(now)) {
      activity.monthlyGames = 0;
      activity.lastMonthlyReset = now;
      changed = true;
    }
    if (!activity.weeklyTaskClaims || activity.weeklyTaskClaims.week !== weeklyKey) {
      activity.weeklyTaskClaims = { week: weeklyKey, ids: [] };
      changed = true;
    }
    return { activity, changed };
  }

  // 签到奖励：连续天数越高奖励越多，第 7 天额外送 1 张抽奖券
  _dailySignInReward(streak) {
    const s = Math.max(1, Math.min(Number(streak) || 1, 7));
    return {
      starCoins: 20 + s * 5,
      exp: 100 + s * 20,
      tickets: s === 7 ? 1 : 0,
    };
  }

  // 每日签到 / 任务状态
  async getDailyStatus(accountId) {
    try {
      const account = await dataStore.findOne('accounts', { 'account.id': accountId });
      if (!account) return { success: false, message: '账号不存在' };

      const now = Date.now();
      const { activity } = this.normalizeActivity(account.account?.activity || {}, now);
      const today = dayKeyOf(now);
      const weekKey = weekKeyOf(now);
      const signedToday = Number(activity.lastSignIn) > 0 && dayKeyOf(activity.lastSignIn) === today;
      const streak = Number(activity.signInStreak) || 0;
      const claimedIds = activity.weeklyTaskClaims?.week === weekKey
        ? (activity.weeklyTaskClaims.ids || [])
        : [];

      const tasks = AccountManager.WEEKLY_TASKS.map((t) => {
        const progress = Math.min(t.target, Number(activity[t.metric]) || 0);
        return {
          id: t.id,
          name: t.name,
          target: t.target,
          progress,
          reward: t.reward,
          done: progress >= t.target,
          claimed: claimedIds.includes(t.id),
        };
      });

      return {
        success: true,
        data: {
          signedToday,
          streak,
          // 未签到时展示「今天签到可得」
          signInReward: this._dailySignInReward(signedToday ? streak : streak + 1),
          tasks,
        },
      };
    } catch (err) {
      logger.error('获取每日状态失败', { accountId, error: err.message });
      return { success: false, message: '获取每日状态失败' };
    }
  }

  // 每日签到：连续签到天数累加，奖励通过邮件发放
  async dailyCheckIn(accountId) {
    try {
      const account = await dataStore.findOne('accounts', { 'account.id': accountId });
      if (!account) return { success: false, message: '账号不存在' };

      const now = Date.now();
      const { activity } = this.normalizeActivity(account.account?.activity || {}, now);
      const today = dayKeyOf(now);

      if (Number(activity.lastSignIn) > 0 && dayKeyOf(activity.lastSignIn) === today) {
        return { success: false, message: '今天已经签到过了' };
      }

      const yesterday = dayKeyOf(now - 24 * 60 * 60 * 1000);
      const continued = Number(activity.lastSignIn) > 0
        && dayKeyOf(activity.lastSignIn) === yesterday;
      const streak = continued ? (Number(activity.signInStreak) || 0) + 1 : 1;

      activity.signInStreak = streak;
      activity.lastSignIn = now;

      await dataStore.update('accounts', { 'account.id': accountId }, {
        'account.activity': activity,
        'account.updatedAt': now
      });

      const reward = this._dailySignInReward(streak);
      await this.sendMail(accountId, {
        title: `每日签到 · 连续 ${streak} 天`,
        content: `连续签到第 ${streak} 天，感谢你的坚持，奖励已附上。`,
        starCoins: reward.starCoins,
        exp: reward.exp,
        tickets: reward.tickets,
        from: '每日签到',
      });

      logger.info('每日签到成功', { accountId, streak });
      return { success: true, message: `签到成功，连续 ${streak} 天`, data: { streak, reward } };
    } catch (err) {
      logger.error('每日签到失败', { accountId, error: err.message });
      return { success: false, message: '签到失败，请稍后重试' };
    }
  }

  // 领取每周任务奖励（奖励通过邮件发放）
  async claimDailyTask(accountId, taskId) {
    const task = AccountManager.WEEKLY_TASKS.find((t) => t.id === taskId);
    if (!task) return { success: false, message: '任务不存在' };

    try {
      const account = await dataStore.findOne('accounts', { 'account.id': accountId });
      if (!account) return { success: false, message: '账号不存在' };

      const now = Date.now();
      const { activity } = this.normalizeActivity(account.account?.activity || {}, now);
      const weekKey = weekKeyOf(now);
      const claims = activity.weeklyTaskClaims?.week === weekKey
        ? activity.weeklyTaskClaims
        : { week: weekKey, ids: [] };

      if (claims.ids.includes(task.id)) {
        return { success: false, message: '该任务本周已领取' };
      }
      if ((Number(activity[task.metric]) || 0) < task.target) {
        return { success: false, message: '任务尚未完成' };
      }

      claims.ids.push(task.id);
      activity.weeklyTaskClaims = claims;

      await dataStore.update('accounts', { 'account.id': accountId }, {
        'account.activity': activity,
        'account.updatedAt': now
      });

      await this.sendMail(accountId, {
        title: `每周任务 · ${task.name}`,
        content: '任务奖励已发放，继续加油！',
        starCoins: task.reward.starCoins || 0,
        exp: task.reward.exp || 0,
        tickets: task.reward.tickets || 0,
        from: '每周任务',
      });

      logger.info('每周任务奖励领取', { accountId, taskId: task.id });
      return { success: true, message: '领取成功，奖励已发送到邮箱', data: { taskId: task.id, reward: task.reward } };
    } catch (err) {
      logger.error('领取每周任务失败', { accountId, taskId, error: err.message });
      return { success: false, message: '领取失败，请稍后重试' };
    }
  }

  // ---- 每日一题：五子棋残局（黑先，一步连成五子）----
  // 题目按自然日轮换（同一天全服同一题），答案由服务端校验，客户端拿不到 solutions
  static PUZZLE_SIZE = 19;
  static PUZZLE_REWARD = { starCoins: 60, exp: 300 };
  static DAILY_PUZZLES = [
    {
      id: 'p1',
      type: 'attack',
      title: '横向收官',
      tip: '黑棋右侧被堵，找出另一端的制胜点。',
      black: [[9, 5], [9, 6], [9, 7], [9, 8], [7, 7], [11, 7], [8, 9]],
      white: [[9, 9], [8, 8], [10, 8], [7, 9], [11, 9], [6, 6]],
      solutions: [[9, 4]],
    },
    {
      id: 'p2',
      type: 'attack',
      title: '纵向突破',
      tip: '四子竖排，上方已封，落子何处？',
      black: [[4, 9], [5, 9], [6, 9], [7, 9], [4, 6], [6, 6], [8, 11]],
      white: [[3, 9], [5, 8], [7, 8], [9, 9], [5, 11], [7, 11]],
      solutions: [[8, 9]],
    },
    {
      id: 'p3',
      type: 'attack',
      title: '斜线一击',
      tip: '顺着对角线看，答案就在延长线尽头。',
      black: [[5, 5], [6, 6], [7, 7], [8, 8], [6, 4], [8, 10]],
      white: [[4, 4], [7, 5], [5, 7], [9, 6], [4, 8]],
      solutions: [[9, 9]],
    },
    {
      id: 'p4',
      type: 'attack',
      title: '反斜连线',
      tip: '另一条对角线同样致命。',
      black: [[4, 10], [5, 9], [6, 8], [7, 7], [6, 10], [4, 6]],
      white: [[3, 11], [5, 5], [7, 11], [3, 7], [9, 10]],
      solutions: [[8, 6]],
    },
    {
      id: 'p5',
      type: 'gap',
      title: '补中制胜',
      tip: '中间留了一个空位，填上就是五连。',
      black: [[9, 4], [9, 5], [9, 7], [9, 8], [7, 5], [11, 7]],
      white: [[9, 3], [9, 9], [8, 6], [10, 6], [7, 8]],
      solutions: [[9, 6]],
    },
    {
      id: 'p6',
      type: 'gap',
      title: '竖缝补刀',
      tip: '竖线上的缺口，就是唯一的胜点。',
      black: [[5, 4], [6, 4], [8, 4], [9, 4], [6, 3], [8, 5]],
      white: [[4, 4], [10, 4], [6, 5], [8, 6], [7, 6]],
      solutions: [[7, 4]],
    },
    {
      id: 'p7',
      type: 'attack',
      title: '边路封杀',
      tip: '横向四子已被白棋封住一端，另一端就是胜点。',
      black: [[5, 4], [5, 5], [5, 6], [5, 7], [3, 6], [7, 8], [4, 10]],
      white: [[5, 3], [4, 7], [6, 7], [3, 9], [6, 4]],
      solutions: [[5, 8]],
    },
    {
      id: 'p8',
      type: 'attack',
      title: '纵线延伸',
      tip: '竖线四子只差一步，注意上方已被白棋占据。',
      black: [[7, 12], [8, 12], [9, 12], [10, 12], [8, 10], [10, 14], [6, 8]],
      white: [[6, 12], [11, 13], [9, 11], [7, 14], [11, 9]],
      solutions: [[11, 12]],
    },
    {
      id: 'p9',
      type: 'attack',
      title: '斜线封口',
      tip: '沿对角线方向延伸，左上角已被封死。',
      black: [[4, 4], [5, 5], [6, 6], [7, 7], [5, 3], [7, 9], [3, 8]],
      white: [[3, 3], [8, 10], [6, 8], [7, 5], [4, 7]],
      solutions: [[8, 8]],
    },
    {
      id: 'p10',
      type: 'attack',
      title: '反斜制胜',
      tip: '反斜线四子，右下被堵，胜点在另一头。',
      black: [[5, 12], [6, 11], [7, 10], [8, 9], [6, 13], [4, 10], [9, 13]],
      white: [[9, 8], [4, 11], [8, 11], [5, 9], [10, 12]],
      solutions: [[4, 13]],
    },
    {
      id: 'p11',
      type: 'gap',
      title: '中间开花',
      tip: '横向 XX_XX，中间的空位就是答案。',
      black: [[9, 6], [9, 7], [9, 9], [9, 10], [7, 7], [11, 9]],
      white: [[9, 5], [9, 11], [8, 8], [10, 8], [7, 10]],
      solutions: [[9, 8]],
    },
    {
      id: 'p12',
      type: 'gap',
      title: '竖线补缺',
      tip: '竖线中间少了一颗，补上即五连。',
      black: [[6, 14], [7, 14], [9, 14], [10, 14], [7, 12], [9, 16]],
      white: [[5, 14], [11, 14], [8, 13], [8, 15], [6, 16]],
      solutions: [[8, 14]],
    },
    {
      id: 'p13',
      type: 'double',
      title: '双线齐发',
      tip: '横竖两条线各差一步，两个胜点任选其一。',
      black: [[5, 5], [5, 6], [5, 7], [5, 8], [7, 5], [8, 5], [9, 5], [10, 5], [3, 7], [12, 7]],
      white: [[5, 4], [6, 5], [6, 9], [4, 5], [11, 9], [8, 8], [9, 9]],
      solutions: [[5, 9], [11, 5]],
    },
    {
      id: 'p14',
      type: 'double',
      title: '双向必杀',
      tip: '斜线与横线同时叫杀，任选一个成五点。',
      black: [[4, 4], [5, 5], [6, 6], [7, 7], [10, 6], [10, 7], [10, 9], [10, 10], [12, 12], [2, 10]],
      white: [[3, 3], [10, 5], [10, 11], [11, 8], [9, 8], [5, 9], [7, 9]],
      solutions: [[8, 8], [10, 8]],
    },
    {
      id: 'p15',
      type: 'defense',
      title: '紧急封堵',
      tip: '白棋横向四连只差一步，黑棋必须堵住开口。',
      black: [[6, 5], [8, 7], [4, 9], [9, 4], [7, 11]],
      white: [[6, 6], [6, 7], [6, 8], [6, 9]],
      solutions: [[6, 10]],
    },
    {
      id: 'p16',
      type: 'defense',
      title: '纵线救火',
      tip: '白棋竖向四连，别让它在下方连成五子。',
      black: [[7, 12], [8, 9], [10, 14], [6, 11], [13, 9]],
      white: [[8, 12], [9, 12], [10, 12], [11, 12]],
      solutions: [[12, 12]],
    },
    {
      id: 'p17',
      type: 'defense',
      title: '斜线堵截',
      tip: '白棋斜向四连，找出必须封堵的落点。',
      black: [[4, 4], [6, 8], [8, 6], [4, 8], [9, 5], [3, 9]],
      white: [[5, 5], [6, 6], [7, 7], [8, 8]],
      solutions: [[9, 9]],
    },
    {
      id: 'p18',
      type: 'defense',
      title: '反斜封死',
      tip: '白棋反斜四连，别让它连成五子。',
      black: [[4, 13], [5, 9], [7, 12], [9, 10], [6, 13], [10, 7]],
      white: [[5, 12], [6, 11], [7, 10], [8, 9]],
      solutions: [[9, 8]],
    },
    {
      id: 'p19',
      type: 'attack',
      title: '对角收官',
      tip: '斜向四子，左下已封，往右上落子。',
      black: [[6, 5], [7, 6], [8, 7], [9, 8], [4, 7], [10, 5], [8, 11]],
      white: [[10, 9], [4, 5], [8, 9], [6, 7], [11, 12]],
      solutions: [[5, 4]],
    },
    {
      id: 'p20',
      type: 'attack',
      title: '贴边连五',
      tip: '贴着上边线的四子，只差最右一格。',
      black: [[2, 8], [2, 9], [2, 10], [2, 11], [4, 6], [0, 9], [5, 12]],
      white: [[2, 7], [4, 9], [1, 11], [3, 13], [0, 6]],
      solutions: [[2, 12]],
    },
  ];

  // 中国象棋残局（红方先行；line 按「红、黑、红…」顺序记录正解，黑方由客户端自动应对）
  // rows 简写：大写红方、小写黑方；K/k 帅将、A/a 仕士、B/b 相象、N/n 马、R/r 车、C/c 炮、P/p 兵卒
  static XIANGQI_PUZZLES = [
    {
      id: 'x1',
      title: '车马绝杀',
      tip: '红先，一步将死黑方。',
      rows: [
        '...ak....',
        'R........',
        '....N....',
        '.........',
        '.....R...',
        '.........',
        '.........',
        '.........',
        '.........',
        '....K....',
      ],
      line: [[4, 5, 0, 5]],
    },
    {
      id: 'x2',
      title: '卧槽马',
      tip: '红先，一步将死黑方。',
      rows: [
        '...aka...',
        'R........',
        '.........',
        '...N.....',
        '....p....',
        '.........',
        '.........',
        '.........',
        '.........',
        '....K....',
      ],
      line: [[3, 3, 2, 5]],
    },
    {
      id: 'x3',
      title: '双车夺宫',
      tip: '红先，一步将死黑方。',
      rows: [
        'R..ak....',
        '....a....',
        '......N..',
        '.........',
        '.....R...',
        '.........',
        '.........',
        '.........',
        '.........',
        '....K....',
      ],
      line: [[4, 5, 0, 5]],
    },
    {
      id: 'x4',
      title: '双马守门',
      tip: '红先，一步将死黑方。',
      rows: [
        '....k....',
        '....p....',
        '..N...N..',
        '.........',
        'R........',
        '.........',
        '.........',
        '.........',
        '.........',
        '....K....',
      ],
      line: [[4, 0, 0, 0]],
    },
    {
      id: 'x5',
      title: '两步成杀',
      tip: '红先，两步将死黑方。第一手要把黑将逼到绝路。',
      rows: [
        '...ak....',
        '.........',
        '.N.......',
        '....p.N..',
        '.........',
        '........C',
        '.........',
        '.........',
        '.........',
        '....K..R.',
      ],
      line: [[9, 7, 0, 7], [0, 4, 1, 4], [5, 8, 5, 4]],
    },
    {
      id: 'x6',
      title: '反败为胜',
      defense: true,
      tip: '黑方下一手就要将死红方，红方必须抢先出手，两步反杀。',
      rows: [
        '...ak....',
        '.........',
        '.N.......',
        '....p.N..',
        '.........',
        '........C',
        '.........',
        '....p....',
        '...p.....',
        'r..AK..R.',
      ],
      line: [[9, 7, 0, 7], [0, 4, 1, 4], [5, 8, 5, 4]],
    },
  ];

  /** 把象棋残局简写行转成棋盘数据（10×9 的 {name,color}|null 数组） */
  static parseXiangqiRows(rows) {
    const map = {
      K: ['帅', 'red'], A: ['仕', 'red'], B: ['相', 'red'], N: ['马', 'red'],
      R: ['车', 'red'], C: ['炮', 'red'], P: ['兵', 'red'],
      k: ['将', 'black'], a: ['士', 'black'], b: ['象', 'black'], n: ['马', 'black'],
      r: ['车', 'black'], c: ['炮', 'black'], p: ['卒', 'black'],
    };
    return rows.map((line) => [...line].map((ch) => {
      const item = map[ch];
      return item ? { name: item[0], color: item[1] } : null;
    }));
  }

  /** 本地日期对应的天序号（同一天全服同一题） */
  static puzzleDayIndex(now = Date.now()) {
    const d = new Date(now);
    const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    return Math.floor(dayStart / 86400000);
  }

  /** 取当天题目（含答案，仅供服务端内部使用）：双数日五子棋，单数日象棋 */
  static puzzleOfDay(now = Date.now()) {
    const day = AccountManager.puzzleDayIndex(now);
    const index = Math.floor(day / 2);
    const xiangqi = day % 2 === 1;
    const list = xiangqi ? AccountManager.XIANGQI_PUZZLES : AccountManager.DAILY_PUZZLES;
    return { ...list[index % list.length], game: xiangqi ? 'xiangqi' : 'gobang' };
  }

  // 获取每日一题状态（不返回答案）
  async getDailyPuzzle(accountId) {
    try {
      const account = await dataStore.findOne('accounts', { 'account.id': accountId });
      if (!account) return { success: false, message: '账号不存在' };

      const now = Date.now();
      const today = dayKeyOf(now);
      const puzzle = AccountManager.puzzleOfDay(now);
      const progress = account.account?.activity?.puzzle;
      const isToday = progress && progress.date === today && progress.puzzleId === puzzle.id;
      const totalSteps = puzzle.game === 'xiangqi'
        ? Math.ceil((puzzle.line || []).length / 2)
        : 1;

      return {
        success: true,
        data: {
          date: today,
          puzzleId: puzzle.id,
          game: puzzle.game,
          title: puzzle.title,
          tip: puzzle.tip,
          size: AccountManager.PUZZLE_SIZE,
          black: puzzle.black,
          white: puzzle.white,
          layout: puzzle.game === 'xiangqi' ? AccountManager.parseXiangqiRows(puzzle.rows) : null,
          defense: !!puzzle.defense,
          totalSteps,
          reward: AccountManager.PUZZLE_REWARD,
          solved: !!(isToday && progress.solved),
          attempts: isToday ? (Number(progress.attempts) || 0) : 0,
        },
      };
    } catch (err) {
      logger.error('获取每日一题失败', { accountId, error: err.message });
      return { success: false, message: '获取每日一题失败' };
    }
  }

  // 提交每日一题答案（服务端校验，答对后奖励通过邮件发放，每日仅一次）
  async submitDailyPuzzle(accountId, payload = {}) {
    try {
      const account = await dataStore.findOne('accounts', { 'account.id': accountId });
      if (!account) return { success: false, message: '账号不存在' };

      const now = Date.now();
      const today = dayKeyOf(now);
      const puzzle = AccountManager.puzzleOfDay(now);
      const { activity } = this.normalizeActivity(account.account?.activity || {}, now);
      const prev = activity.puzzle && activity.puzzle.date === today && activity.puzzle.puzzleId === puzzle.id
        ? activity.puzzle
        : { date: today, puzzleId: puzzle.id, solved: false, attempts: 0 };

      let correct = false;
      let finished = true;
      let reply = null;
      let step = 1;
      let totalSteps = 1;
      if (puzzle.game === 'xiangqi') {
        // line 按「红、黑、红…」排列；客户端回传红方已走的全部走法，服务端逐手比对
        const line = puzzle.line || [];
        const redMoves = line.filter((_, i) => i % 2 === 0);
        totalSteps = redMoves.length;
        const moves = Array.isArray(payload.moves)
          ? payload.moves.map((m) => (Array.isArray(m) ? m.map(Number) : []))
          : [];
        const inRange = moves.length > 0 && moves.length <= redMoves.length
          && moves.every((m) => m.length === 4 && m.every(Number.isInteger)
            && m[0] >= 0 && m[0] < 10 && m[2] >= 0 && m[2] < 10
            && m[1] >= 0 && m[1] < 9 && m[3] >= 0 && m[3] < 9);
        if (!inRange) return { success: false, message: '走法无效' };
        step = moves.length;
        correct = moves.every(([fr, fc, tr, tc], i) => {
          const [a, b, x, y] = redMoves[i];
          return a === fr && b === fc && x === tr && y === tc;
        });
        if (correct) {
          finished = step >= redMoves.length;
          if (!finished) reply = line[step * 2 - 1];
        }
      } else {
        const row = Number(payload.r);
        const col = Number(payload.c);
        const size = AccountManager.PUZZLE_SIZE;
        if (!Number.isInteger(row) || !Number.isInteger(col) || row < 0 || col < 0 || row >= size || col >= size) {
          return { success: false, message: '落点无效' };
        }
        const occupied = [...puzzle.black, ...puzzle.white]
          .some(([rr, cc]) => rr === row && cc === col);
        if (occupied) return { success: false, message: '该位置已有棋子' };
        correct = puzzle.solutions.some(([rr, cc]) => rr === row && cc === col);
      }

      if (!correct) {
        activity.puzzle = { ...prev, attempts: (Number(prev.attempts) || 0) + 1 };
        await dataStore.update('accounts', { 'account.id': accountId }, {
          'account.activity': activity,
          'account.updatedAt': now
        });
        let failMessage = '这一步没有形成五连，再想想';
        if (puzzle.game === 'xiangqi') {
          failMessage = puzzle.defense
            ? '这一步没能破解黑方的杀招，再想想'
            : '这一步不是正解，再想想';
        } else if (puzzle.type === 'defense') {
          failMessage = '这一步没挡住白棋，再想想';
        }
        return {
          success: true,
          data: { correct: false, attempts: activity.puzzle.attempts, step: 0, totalSteps, message: failMessage },
        };
      }

      if (prev.solved) return { success: false, message: '今日残局已经通关' };

      // 多步残局：中间步只记录尝试次数，最后一步才发奖励
      if (!finished) {
        activity.puzzle = {
          date: today,
          puzzleId: puzzle.id,
          solved: false,
          attempts: (Number(prev.attempts) || 0) + 1,
        };
        await dataStore.update('accounts', { 'account.id': accountId }, {
          'account.activity': activity,
          'account.updatedAt': now
        });
        return {
          success: true,
          data: {
            correct: true,
            finished: false,
            attempts: activity.puzzle.attempts,
            reply,
            step,
            totalSteps,
          },
        };
      }

      activity.puzzle = {
        date: today,
        puzzleId: puzzle.id,
        solved: true,
        attempts: (Number(prev.attempts) || 0) + 1,
        solvedAt: now,
      };
      await dataStore.update('accounts', { 'account.id': accountId }, {
        'account.activity': activity,
        'account.updatedAt': now
      });

      const reward = AccountManager.PUZZLE_REWARD;
      await this.sendMail(accountId, {
        title: `每日一题 · ${puzzle.title}`,
        content: '残局挑战成功！奖励已附上，明天再来挑战新题目。',
        starCoins: reward.starCoins,
        exp: reward.exp,
        from: '每日一题',
      });

      logger.info('每日一题通关', { accountId, puzzleId: puzzle.id });
      return { success: true, data: { correct: true, finished: true, solved: true, reward, step, totalSteps } };
    } catch (err) {
      logger.error('提交每日一题失败', { accountId, error: err.message });
      return { success: false, message: '提交失败，请稍后重试' };
    }
  }

  // 检查用户名是否已存在
  async usernameExists(username) {
    try {
      const account = await dataStore.findOne('accounts', { 'account.username': username.toLowerCase(), 'account.type': { $ne: 'guest' } });
      return !!account;
    } catch (err) {
      logger.error('检查用户名失败', { username, error: err.message });
      return false;
    }
  }

  // 游客登录
  async guestLogin() {
    try {
      // 创建游客用户
      const guestUser = await this.createGuestUser();
      if (!guestUser) {
        return {
          success: false,
          message: '创建游客账号失败'
        };
      }

      // 获取权限配置
      const config = require('../config');
      const permissions = config.permissions.guest;

      // 返回完整的登录响应
      return {
        success: true,
        message: '游客登录成功',
        data: {
          account: guestUser,
          permissions: permissions,
          token: this.generateSessionToken(guestUser.id),
          loginType: 'guest'
        }
      };
    } catch (err) {
      logger.error('游客登录失败', { error: err.message });
      return {
        success: false,
        message: '游客登录失败'
      };
    }
  }

  // 账号密码登录
  async accountLogin(username, password, ip = '', device = null) {
    try {
      logger.info('开始账号登录验证', { username });

      // 查找用户（用户名转小写匹配）
      const account = await dataStore.findOne('accounts', {
        'account.username': username.toLowerCase(),
        'account.type': { $ne: 'guest' }
      });

      if (!account) {
        logger.warn('账号登录失败 - 用户不存在', { username });
        return {
          success: false,
          message: '用户名或密码错误'
        };
      }

      logger.info('找到用户', { id: account.account?.id, username: account.account?.username });

      // 验证密码
      const hasSalt = !!account.account?.security?.passwordSalt;
      const hasHash = !!account.account?.security?.passwordHash;
      logger.info('密码验证信息', { hasSalt, hasHash });

      if (!(await this.verifyPasswordAsync(password, account.account?.security?.passwordSalt,
        account.account?.security?.passwordHash, this.getPasswordIterations(account.account?.security)))) {
        logger.warn('账号登录失败 - 密码验证失败', { username, id: account.account?.id });
        return {
          success: false,
          message: '用户名或密码错误'
        };
      }

      // 旧账号哈希迭代次数偏低时，在登录成功后透明升级
      const storedIterations = this.getPasswordIterations(account.account?.security);
      if (storedIterations < this.iterations) {
        try {
          const upgradedSalt = this.generateSalt();
          const upgradedHash = await this.hashPasswordAsync(password, upgradedSalt);
          await dataStore.update('accounts', { 'account.id': account.account.id }, {
            'account.security': {
              passwordSalt: upgradedSalt,
              passwordHash: upgradedHash,
              passwordIterations: this.iterations
            }
          });
          account.account.security = {
            passwordSalt: upgradedSalt,
            passwordHash: upgradedHash,
            passwordIterations: this.iterations
          };
        } catch (e) {
          logger.warn('密码哈希升级失败', { id: account.account.id, error: e.message });
        }
      }

      // 检查是否为回归玩家（用于成就检测）
      const now = Date.now();
      const lastLogin = account.account?.lastLogin || 0;
      const daysSinceLastLogin = (now - lastLogin) / (1000 * 60 * 60 * 24);
      const returnPlayer = daysSinceLastLogin >= 7;
      const longReturnPlayer = daysSinceLastLogin >= 30;

      // 更新最后登录时间、登录次数、登录 IP 与登录历史
      const loginCount = (account.account?.loginCount || 0) + 1;
      const lastLoginIp = ip || account.account?.lastLoginIp || null;
      const loginHistory = this.buildLoginHistory(account, ip, 'password', now);
      const deviceInfo = device && device.deviceId ? device : null;
      const loginDevices = this.buildLoginDevices(account, deviceInfo, now, 'password');
      await dataStore.update('accounts', { 'account.id': account.account.id }, {
        'account.lastLogin': now,
        'account.lastSeen': now,
        'account.lastLoginIp': lastLoginIp,
        'account.loginHistory': loginHistory,
        'account.loginDevices': loginDevices,
        'account.activity.returnPlayer': returnPlayer,
        'account.activity.longReturnPlayer': longReturnPlayer,
        'account.loginCount': loginCount,
        'account.updatedAt': now
      });

      // 获取权限配置
      const config = require('../config');
      const permissions = config.permissions[account.account.type] || config.permissions.registered;

      // 返回完整的登录响应
      const safeAccount = {
        ...account,
        account: {
          ...account.account,
          lastLoginIp,
          loginHistory,
          loginDevices,
          security: undefined
        }
      };

      return {
        success: true,
        message: '登录成功',
        data: {
          account: safeAccount,
          permissions: permissions,
          token: this.generateSessionToken(account.account.id, deviceInfo?.deviceId || ''),
          loginType: 'account',
          // 本次登录新算出的回归标记（safeAccount 里带的是更新前的旧值）
          activity: { returnPlayer, longReturnPlayer }
        }
      };
    } catch (err) {
      logger.error('账号登录失败', { username, error: err.message });
      return {
        success: false,
        message: '登录失败，请稍后重试'
      };
    }
  }

  // 记录客户端类型（v1 / v2），供后台管理查看用户使用的客户端
  async recordClientInfo(accountId, clientType, clientVersion = null) {
    try {
      if (!accountId || (clientType !== 'v1' && clientType !== 'v2')) return false;

      const account = await dataStore.findOne('accounts', { 'account.id': accountId });
      if (!account) return false;

      const now = Date.now();
      const prev = account.account?.client || {};
      const unchanged = prev.type === clientType && prev.version === (clientVersion || prev.version || null);
      // 类型未变化且一小时内已记录过，跳过写入，避免重连时频繁落盘
      if (unchanged && now - (prev.lastSeen || 0) < 60 * 60 * 1000) return false;

      await dataStore.update('accounts', { 'account.id': accountId }, {
        'account.client.type': clientType,
        'account.client.version': clientVersion || prev.version || null,
        'account.client.firstSeen': prev.firstSeen || now,
        'account.client.lastSeen': now
      });
      return true;
    } catch (err) {
      logger.error('记录客户端类型失败', { accountId, clientType, error: err.message });
      return false;
    }
  }

  // 验证会话令牌并获取账号信息
  async verifyTokenAndGetAccount(token, ip = '', deviceHint = null) {
    try {
      const parsed = sessionToken.parseSessionToken(token);
      const accountId = parsed?.accountId || null;
      if (!accountId) {
        return {
          success: false,
          message: 'Token无效或已过期'
        };
      }

      const account = await this.getAccount(accountId);
      if (!account) {
        return {
          success: false,
          message: '账号不存在'
        };
      }

      // 设备管理：Token 绑定的设备被移除后禁止再恢复登录
      const tokenDeviceId = parsed.deviceId || '';
      if (tokenDeviceId && !this.isDeviceAllowed(account, tokenDeviceId)) {
        return {
          success: false,
          message: '该设备已被移出登录设备列表，请重新登录'
        };
      }

      const now = Date.now();
      const device = tokenDeviceId
        ? { deviceId: tokenDeviceId, name: deviceHint?.name || '', ip: ip || '' }
        : (deviceHint && deviceHint.deviceId ? deviceHint : null);
      const loginDevices = this.buildDeviceTouchUpdate(account, device, now);

      // 更新最后登录时间（及设备活跃时间）
      if (loginDevices) {
        await dataStore.update('accounts', { 'account.id': accountId }, {
          'account.lastSeen': now,
          'account.loginDevices': loginDevices,
          'account.updatedAt': now
        });
      } else {
        await this.updateLastSeen(accountId);
      }

      return {
        success: true,
        data: {
          account: account,
          loginType: account.account?.type || 'guest',
          token: this.generateSessionToken(accountId, device?.deviceId || tokenDeviceId)
        }
      };
    } catch (err) {
      logger.error('验证token并获取账号信息失败', { error: err.message });
      return {
        success: false,
        message: '验证失败'
      };
    }
  }

  // 更新最后在线时间
  async updateLastSeen(accountId) {
    try {
      await dataStore.update('accounts', { 'account.id': accountId }, {
        'account.lastSeen': Date.now(),
        'account.updatedAt': Date.now()
      });
    } catch (err) {
      logger.error('更新最后在线时间失败', { accountId, error: err.message });
    }
  }

  // 获取账号信息
  async getAccount(accountId) {
    try {
      const account = await dataStore.findOne('accounts', { 'account.id': accountId });
      if (!account) {
        return null;
      }

      const hasPassword = !!(account.account?.security?.passwordSalt && account.account?.security?.passwordHash);

      // 不返回密码相关信息
      return {
        ...account,
        hasPassword,
        account: {
          ...account.account,
          security: undefined
        }
      };
    } catch (err) {
      logger.error('获取账号信息失败', { accountId, error: err.message });
      return null;
    }
  }

  // 获取排行榜（带短 TTL 缓存，避免每次请求都全量重排）
  async getLeaderboard(limit = 20, gameType = 'all') {
    try {
      const typeKey = gameType || 'all';
      const now = Date.now();
      const cached = this._leaderboardCache[typeKey];
      let rankedList;
      if (cached && (now - cached.ts) < this._leaderboardTTL) {
        rankedList = cached.list;
      } else {
        rankedList = await this._buildLeaderboard(typeKey);
        this._leaderboardCache[typeKey] = { ts: now, list: rankedList };
      }
      return rankedList.slice(0, limit);
    } catch (err) {
      logger.error('获取排行榜失败', { error: err.message });
      return [];
    }
  }

  // 构建完整排行榜（按名次排好序，供 getLeaderboard 缓存复用）
  async _buildLeaderboard(gameType) {
    try {
      const accounts = await this.getAllAccounts();

      // 去重，基于accountId
      const uniqueAccounts = [];
      const seenIds = new Set();

      for (const account of accounts) {
        const accountId = account.account?.id;
        if (accountId && !seenIds.has(accountId)) {
          seenIds.add(accountId);
          uniqueAccounts.push(account);
        }
      }

      // 获取游戏类型的辅助函数
      const getGameStats = (account, type) => {
        if (!type || type === 'all') {
          // 总榜：所有游戏合计
          const games = account.games || {};
          let totalWins = 0, totalLosses = 0, totalDraws = 0, totalGames = 0;
          let maxStreakOverall = 0;
          Object.values(games).forEach(g => {
            totalWins += g.wins || 0;
            totalLosses += g.losses || 0;
            totalDraws += g.draws || 0;
            totalGames += g.totalGames || 0;
            if ((g.maxStreak || 0) > maxStreakOverall) maxStreakOverall = g.maxStreak;
          });
          // 总榜连胜 = 最后玩过的游戏类型的连胜
          const lastGameType = Object.keys(games).reverse().find(k => games[k]?.lastPlayedAt);
          const streak = lastGameType ? (games[lastGameType]?.streak || 0) : 0;
          return { wins: totalWins, losses: totalLosses, draws: totalDraws, totalGames, streak, maxStreak: maxStreakOverall };
        }
        // 单人游戏（贪吃蛇）：无胜负概念，排序看最高分
        if (type === 'snake') {
          const g = account.games?.snake || {};
          const score = account.stats?.snakeGames?.highScore || g.highScore || 0;
          return { wins: 0, losses: 0, draws: 0, totalGames: g.totalGames || 0, streak: 0, maxStreak: 0, score };
        }
        // 消消乐：每个榜单只取本玩法的成绩字段，避免不同玩法的分数混在一起比
        if (MATCH3_LEADERBOARD_TYPES.includes(type)) {
          const m3 = account.games?.match3 || {};
          const stats = account.stats?.match3Games || {};
          // 榜单键后缀即玩法名（level / endless / endless3 / rogue），与 gamesByMode 的键一致
          const mode = type.slice('match3-'.length);
          const base = {
            wins: 0, losses: 0, draws: 0,
            // 局数只算本玩法：games.match3.totalGames 是全部玩法的合计
            totalGames: m3.gamesByMode?.[mode] || 0,
            streak: 0, maxStreak: 0
          };
          if (type === 'match3-level') {
            return { ...base, score: m3.maxLevel || 0, maxLevel: m3.maxLevel || 0, totalStars: m3.totalStars || 0 };
          }
          if (type === 'match3-endless3') {
            return { ...base, score: m3.highScore3 || 0 };
          }
          if (type === 'match3-rogue') {
            return { ...base, score: m3.rogueHighScore || 0, maxFloor: m3.rogueMaxFloor || 0 };
          }
          // match3-endless：标准无尽最高分（stats 兜底兼容旧存档）
          return { ...base, score: stats.highScore || m3.highScore || 0 };
        }
        const g = account.games?.[type] || {};
        const wins = g.wins || 0;
        const losses = g.losses || 0;
        const draws = g.draws || 0;
        const totalGames = g.totalGames || 0;
        return { wins, losses, draws, totalGames, streak: g.streak || 0, maxStreak: g.maxStreak || 0, score: 0 };
      };

      // 计算排序依据：返回可逐项比较的数值数组（主指标在前，同主指标时比后面的）
      const getSortValues = (account, type) => {
        if (!type || type === 'all') {
          return [Object.values(account.games || {}).reduce((sum, g) => sum + (g.wins || 0), 0)];
        }
        if (type === 'snake') {
          return [account.stats?.snakeGames?.highScore || account.games?.snake?.highScore || 0];
        }
        // 闯关比「已通关的最高关」，同关数比总星数；肉鸽比到达层数，同层数比本轮最高分
        const m3 = account.games?.match3 || {};
        if (type === 'match3-level') return [m3.maxLevel || 0, m3.totalStars || 0];
        if (type === 'match3-endless') return [account.stats?.match3Games?.highScore || m3.highScore || 0];
        if (type === 'match3-endless3') return [m3.highScore3 || 0];
        if (type === 'match3-rogue') return [m3.rogueMaxFloor || 0, m3.rogueHighScore || 0];
        return [account.games?.[type]?.wins || 0];
      };

      return uniqueAccounts
        .sort((a, b) => {
          const valuesA = getSortValues(a, gameType);
          const valuesB = getSortValues(b, gameType);
          for (let i = 0; i < valuesA.length; i++) {
            if (valuesB[i] !== valuesA[i]) return valuesB[i] - valuesA[i];
          }
          // 并列时按等级排序
          const lvA = a.account?.profile?.level || 1;
          const lvB = b.account?.profile?.level || 1;
          return lvB - lvA;
        })
        .map((account, index) => {
          const stats = getGameStats(account, gameType);
          const name = account.account?.nickname || account.account?.username || `玩家${account.account?.id?.substr(0, 4) || '0000'}`;
          const total = stats.totalGames || stats.wins + stats.losses + stats.draws;
          const winrateNum = total > 0 ? Math.round((stats.wins / total) * 100) : 0;

          return {
            rank: index + 1,
            id: account.account?.id,
            username: account.account?.username,
            name: name,
            level: account.account?.profile?.level || 1,
            exp: account.account?.profile?.exp || 0,
            wins: stats.wins,
            losses: stats.losses,
            draws: stats.draws,
            totalGames: total,
            streak: stats.streak,
            maxStreak: stats.maxStreak,
            score: stats.score || 0,
            maxLevel: stats.maxLevel || 0,
            totalStars: stats.totalStars || 0,
            maxFloor: stats.maxFloor || 0,
            winrate: `${winrateNum}%`,
            winrateNum: winrateNum,
            // 排行榜 VIP 金色高亮（会员生效中）
            isVip: this._vipActive(account),
            vipType: this._vipActive(account) ? (account.vip?.type || null) : null
          };
        });
    } catch (err) {
      logger.error('构建排行榜失败', { error: err.message });
      return [];
    }
  }

  // 重置密码
  async resetPassword(username, newPassword) {
    try {
      // 查找账号
      const accounts = await dataStore.read('accounts');
      const accountIndex = accounts.findIndex(a => a.account.username === username);

      if (accountIndex === -1) {
        return {
          success: false,
          message: '账号不存在'
        };
      }

      const account = accounts[accountIndex];

      // 生成新的盐和哈希
      const salt = crypto.randomBytes(config.security.passwordSaltBytes).toString('hex');
      const hash = await this.hashPasswordAsync(newPassword, salt);

      // 更新账号信息（保留二级密码等其他安全字段）
      account.account.security = {
        ...(account.account.security || {}),
        passwordSalt: salt,
        passwordHash: hash,
        passwordIterations: this.iterations
      };
      account.account.updatedAt = Date.now();
      account.updatedAt = Date.now();

      // 保存更新
      await dataStore.writeOne('accounts', account.account.id, account);

      return {
        success: true,
        message: '密码重置成功'
      };
    } catch (err) {
      logger.error('重置密码失败', { username, error: err.message });
      return {
        success: false,
        message: '重置密码失败，请稍后重试'
      };
    }
  }

  // 创建游客用户
  async createGuestUser(nickname = null, ip = '', device = null) {
    const guestId = this.generateUserId();
    const now = Date.now();
    const guestUser = {
      id: guestId,
      account: {
        id: guestId,
        type: 'guest',
        username: null,
        nickname: this.normalizeNickname(nickname, `玩家${guestId.substr(0, 4)}`),
        createdAt: now,
        updatedAt: now,
        lastSeen: now,
        lastLogin: now,
        lastLoginIp: ip || null,
        loginHistory: ip ? [{ ip, time: now, type: 'guest' }] : [],
        loginDevices: device && device.deviceId
          ? this.buildLoginDevices({}, device, now, 'guest')
          : [],
        loginCount: 1,
        profile: {
          avatar: null,
          bio: '',
          exp: 0,
          level: 1
        },
        security: null,
        activity: {
          chatMessages: 0,
          signInStreak: 0,
          returnPlayer: false,
          longReturnPlayer: false,
          dailyGames: 0,
          weeklyGames: 0,
          monthlyGames: 0,
          lastDailyReset: now,
          lastWeeklyReset: now,
          lastMonthlyReset: now
        }
      },
      games: {
        gobang: {
          wins: 0,
          losses: 0,
          draws: 0,
          totalGames: 0,
          streak: 0,
          maxStreak: 0,
          aiWins: 0,
          aiDifficulty: null,
          aiResult: null,
          lastPlayedAt: null
        },
        'chinese-chess': {
          wins: 0,
          losses: 0,
          draws: 0,
          totalGames: 0,
          streak: 0,
          maxStreak: 0,
          lastPlayedAt: null
        },
        go: {
          wins: 0,
          losses: 0,
          draws: 0,
          totalGames: 0,
          streak: 0,
          maxStreak: 0,
          lastPlayedAt: null
        },
        snake: {
          totalGames: 0,
          highScore: 0,
          totalScore: 0,
          lastPlayedAt: null
        },
        match3: {
          totalGames: 0,
          highScore: 0,
          totalScore: 0,
          maxCombo: 0,
          maxLevel: 0,
          totalStars: 0,
          lastPlayedAt: null
        }
      },
      stats: {
        totalGames: 0,
        totalWins: 0,
        totalLosses: 0,
        totalDraws: 0,
        comebackStreak: 0,
        lowLevelWins: 0,
        lastGamePlayedAt: null,
        flags: {
          firstGame: false,
          nightGame: false,
          weekendGame: false,
          silentWin: false,
          allGameTypes: false,
          singleGameType: false,
          quickGame: false,
          slowGame: false,
          luckyWin: false,
          unluckyLoss: false,
          lonerWin: false
        }
      },
      permissions: {
        role: 'guest',
        access: {
          chat: true,
          createGame: true,
          joinGame: true,
          spectate: true,
          leaderboard: true
        }
      },
      achievements: []
    };

    try {
      await dataStore.add('accounts', guestUser);
      logger.info('创建游客用户', { guestId, nickname: guestUser.account.nickname });

      // 不返回敏感信息
      const { ...safeGuest } = guestUser;
      return safeGuest;
    } catch (err) {
      logger.error('创建游客用户失败', { guestId, error: err.message });
      return null;
    }
  }

  // 获取用户信息（支持游客和注册用户）
  async getUser(accountId) {
    try {
      const user = await dataStore.findOne('accounts', { 'account.id': accountId });
      if (!user) {
        return null;
      }

      // 不返回密码相关信息
      const safeUser = {
        ...user,
        account: {
          ...user.account,
          security: undefined
        }
      };
      return safeUser;
    } catch (err) {
      logger.error('获取用户信息失败', { accountId, error: err.message });
      return null;
    }
  }

  // 通过token获取账号信息
  async getAccountByToken(token, ip = '', deviceHint = null) {
    try {
      // 验证token并获取账号ID与绑定设备
      const parsed = sessionToken.parseSessionToken(token);
      const accountId = parsed?.accountId || null;
      if (!accountId) {
        return {
          success: false,
          message: 'Token无效或已过期'
        };
      }

      // 获取账号信息
      const account = await this.getAccount(accountId);
      if (!account) {
        return {
          success: false,
          message: '账号不存在'
        };
      }

      const tokenDeviceId = parsed.deviceId || '';
      if (tokenDeviceId && !this.isDeviceAllowed(account, tokenDeviceId)) {
        return {
          success: false,
          message: '该设备已被移出登录设备列表，请重新登录'
        };
      }

      // 更新最后登录时间、登录次数、登录 IP 与登录历史
      const now = Date.now();
      const loginCount = (account.account?.loginCount || 0) + 1;
      const lastLoginIp = ip || account.account?.lastLoginIp || null;
      const loginHistory = this.buildLoginHistory(account, ip, 'token', now);
      const device = tokenDeviceId
        ? { deviceId: tokenDeviceId, name: deviceHint?.name || '', ip: ip || '' }
        : (deviceHint && deviceHint.deviceId ? deviceHint : null);
      const loginDevices = this.buildDeviceTouchUpdate(account, device, now);
      const updateFields = {
        'account.lastLogin': now,
        'account.lastSeen': now,
        'account.lastLoginIp': lastLoginIp,
        'account.loginHistory': loginHistory,
        'account.loginCount': loginCount,
        'account.updatedAt': now
      };
      if (loginDevices) updateFields['account.loginDevices'] = loginDevices;
      await dataStore.update('accounts', { 'account.id': account.account.id }, updateFields);

      // 获取权限配置
      const config = require('../config');
      const permissions = config.permissions[account.account.type] || config.permissions.registered;

      return {
        success: true,
        data: {
          account: account,
          permissions: permissions,
          loginType: account.account.type === 'guest' ? 'guest' : 'account',
          token: this.generateSessionToken(accountId, device?.deviceId || tokenDeviceId) // 每次验证成功刷新token
        }
      };
    } catch (err) {
      logger.error('通过token获取账号信息失败', { error: err.message });
      return {
        success: false,
        message: '获取账号信息失败'
      };
    }
  }

  // 更新用户信息（支持游客和注册用户）
  async updateUser(id, updates) {
    try {
      const user = await dataStore.findOne('accounts', { 'account.id': id });
      if (!user) {
        return {
          success: false,
          message: '用户不存在'
        };
      }

      // 更新用户信息
      const updateData = { ...updates, 'account.updatedAt': Date.now() };
      await dataStore.update('accounts', { 'account.id': id }, updateData);

      logger.info('更新用户信息', { id, updates: Object.keys(updates) });

      return {
        success: true,
        message: '更新成功'
      };
    } catch (err) {
      logger.error('更新用户信息失败', { id, error: err.message });
      return {
        success: false,
        message: '更新失败'
      };
    }
  }

  // 注册新账号（支持游客升级）
  async register(username, password, nickname = null, guestAccountId = null, ip = '') {
    // 验证用户名
    if (!this.validateUsername(username)) {
      return {
        success: false,
        message: '用户名只能包含字母、数字和下划线，长度3-20位'
      };
    }

    // 验证密码
    if (!this.validatePassword(password)) {
      return {
        success: false,
        message: '密码长度至少6位'
      };
    }

    // 检查用户名是否已存在
    if (await this.usernameExists(username)) {
      logger.warn('账号注册失败 - 用户名已存在', { username, guestAccountId });
      return {
        success: false,
        message: '用户名已存在'
      };
    }

    // 检查是否有游客账号需要升级
    let guestAccount = null;
    if (guestAccountId) {
      guestAccount = await dataStore.findOne('accounts', {
        'account.id': guestAccountId,
        'account.type': 'guest'
      });
    }

    // 创建密码哈希
    const salt = this.generateSalt();
    const passwordHash = await this.hashPasswordAsync(password, salt);
    const now = Date.now();

    if (guestAccount) {
      // 升级游客账号为正式账号，保持原有 id 不变
      const updatedAccount = {
        ...guestAccount,
        account: {
          ...guestAccount.account,
          type: 'registered',
          username: username.toLowerCase(),
          nickname: this.normalizeNickname(nickname, username),
          updatedAt: now,
          lastLoginIp: ip || guestAccount.account.lastLoginIp || null,
          loginHistory: this.buildLoginHistory(guestAccount, ip, 'register', now),
          security: {
            passwordSalt: salt,
            passwordHash: passwordHash,
            passwordIterations: this.iterations
          },
          activity: {
            ...guestAccount.account.activity,
            lastLogin: now,
            lastSeen: now
          }
        },
        permissions: {
          ...guestAccount.permissions,
          role: 'registered'
        }
      };

      try {
        // 直接更新账号（保持 id 不变）
        await dataStore.update('accounts', { 'account.id': guestAccountId }, updatedAccount);
        logger.info('游客账号升级为正式账号', {
          id: guestAccountId,
          username
        });

        return {
          success: true,
          id: guestAccountId,
          username: updatedAccount.account.username,
          nickname: updatedAccount.account.nickname,
          message: '注册成功'
        };
      } catch (err) {
        logger.error('账号升级失败', { username, error: err.message });
        return {
          success: false,
          message: '注册失败，请稍后重试'
        };
      }
    } else {
      // 没有游客账号，创建新账号
      const accountId = this.generateUserId();
      const account = {
        id: accountId,
        account: {
          id: accountId,
          type: 'registered',
          username: username.toLowerCase(),
          nickname: this.normalizeNickname(nickname, username),
          createdAt: now,
          updatedAt: now,
          lastSeen: now,
          lastLogin: now,
          lastLoginIp: ip || null,
          loginHistory: ip ? [{ ip, time: now, type: 'register' }] : [],
          loginCount: 1,
          profile: {
            avatar: null,
            bio: '',
            exp: 0,
            level: 1
          },
          security: {
            passwordSalt: salt,
            passwordHash: passwordHash,
            passwordIterations: this.iterations
          },
          activity: {
            chatMessages: 0,
            signInStreak: 0,
            returnPlayer: false,
            longReturnPlayer: false,
            dailyGames: 0,
            weeklyGames: 0,
            monthlyGames: 0,
            lastDailyReset: now,
            lastWeeklyReset: now,
            lastMonthlyReset: now
          }
        },
        games: {
          gobang: {
            wins: 0,
            losses: 0,
            draws: 0,
            totalGames: 0,
            streak: 0,
            maxStreak: 0,
            aiWins: 0,
            aiDifficulty: null,
            aiResult: null,
            lastPlayedAt: null
          },
          'chinese-chess': {
            wins: 0,
            losses: 0,
            draws: 0,
            totalGames: 0,
            streak: 0,
            maxStreak: 0,
            lastPlayedAt: null
          },
          go: {
            wins: 0,
            losses: 0,
            draws: 0,
            totalGames: 0,
            streak: 0,
            maxStreak: 0,
            lastPlayedAt: null
          },
          snake: {
            totalGames: 0,
            highScore: 0,
            totalScore: 0,
            lastPlayedAt: null
          },
          match3: {
            totalGames: 0,
            highScore: 0,
            totalScore: 0,
            maxCombo: 0,
            maxLevel: 0,
            totalStars: 0,
            lastPlayedAt: null
          }
        },
        stats: {
          totalGames: 0,
          totalWins: 0,
          totalLosses: 0,
          totalDraws: 0,
          comebackStreak: 0,
          lowLevelWins: 0,
          lastGamePlayedAt: null,
          flags: {
            firstGame: false,
            nightGame: false,
            weekendGame: false,
            silentWin: false,
            allGameTypes: false,
            singleGameType: false,
            quickGame: false,
            slowGame: false,
            luckyWin: false,
            unluckyLoss: false,
            lonerWin: false
          }
        },
        permissions: {
          role: 'registered',
          access: {
            chat: true,
            createGame: true,
            joinGame: true,
            spectate: true,
            leaderboard: true
          }
        },
        achievements: []
      };

      try {
        await dataStore.add('accounts', account);
        logger.info('新账号注册', { id: accountId, username });

        return {
          success: true,
          id: accountId,
          username: account.account.username,
          nickname: account.account.nickname,
          message: '注册成功'
        };
      } catch (err) {
        logger.error('账号注册失败', { username, error: err.message });
        return {
          success: false,
          message: '注册失败，请稍后重试'
        };
      }
    }
  }

  // 登录
  async login(username, password, ip = '') {
    try {
      const account = await dataStore.findOne('accounts', { 'account.username': username.toLowerCase() });

      if (!account) {
        return {
          success: false,
          message: '用户名或密码错误'
        };
      }

      // 验证密码
      const isValid = await this.verifyPasswordAsync(password, account.account?.security?.passwordSalt, account.account?.security?.passwordHash, this.getPasswordIterations(account.account?.security));

      if (!isValid) {
        return {
          success: false,
          message: '用户名或密码错误'
        };
      }

      // 检查是否为回归玩家（用于成就检测）
      const now = Date.now();
      const lastLogin = account.account?.lastLogin || 0;
      const daysSinceLastLogin = (now - lastLogin) / (1000 * 60 * 60 * 24);
      const returnPlayer = daysSinceLastLogin >= 7;
      const longReturnPlayer = daysSinceLastLogin >= 30;

      // 更新最后登录时间、登录次数、登录 IP 与登录历史
      const loginCount = (account.account?.loginCount || 0) + 1;
      const lastLoginIp = ip || account.account?.lastLoginIp || null;
      const loginHistory = this.buildLoginHistory(account, ip, 'password', now);
      await dataStore.update('accounts', { 'account.id': account.account.id }, {
        'account.lastLogin': now,
        'account.lastSeen': now,
        'account.lastLoginIp': lastLoginIp,
        'account.loginHistory': loginHistory,
        'account.activity.returnPlayer': returnPlayer,
        'account.activity.longReturnPlayer': longReturnPlayer,
        'account.loginCount': loginCount,
        'account.updatedAt': now
      });

      logger.info('账号登录', { id: account.account.id, username: account.account.username });

      // 生成登录token
      const loginToken = crypto.randomBytes(32).toString('hex');

      // 不返回敏感信息
      const hasPassword = !!(account.account?.security?.passwordSalt && account.account?.security?.passwordHash);
      const safeAccount = {
        ...account,
        hasPassword,
        account: {
          ...account.account,
          lastLoginIp,
          loginHistory,
          security: undefined
        }
      };

      return {
        success: true,
        account: safeAccount,
        token: loginToken,
        message: '登录成功'
      };
    } catch (err) {
      logger.error('账号登录失败', { username, error: err.message });
      return {
        success: false,
        message: '登录失败，请稍后重试'
      };
    }
  }

  // 获取账号信息
  async getAccount(id) {
    try {
      const account = await dataStore.findOne('accounts', { 'account.id': id });
      if (!account) {
        return null;
      }

      const hasPassword = !!(account.account?.security?.passwordSalt && account.account?.security?.passwordHash);

      // 背包只从独立存储读取，忽略账号文档中的遗留 inventory（避免旧数据被再次写回）
      let inventory = null;
      try {
        const invResult = await this.getInventory(id);
        if (invResult && invResult.inventory) {
          inventory = invResult.inventory;
        }
      } catch (invErr) {
        logger.warn('获取账号背包数据失败', { id, error: invErr.message });
      }

      const safeAccount = {
        ...account,
        hasPassword,
        inventory: inventory || { items: {}, undoCount: 0, hintCount: 0 },
        account: {
          ...account.account,
          security: undefined
        }
      };
      return safeAccount;
    } catch (err) {
      logger.error('获取账号信息失败', { id, error: err.message });
      return null;
    }
  }

  // 更新账号资料
  async updateProfile(id, updates) {
    try {
      // 仍需 findOne 确认账号存在（dataStore.update 对不存在的 ID 会静默失败）
      const account = await dataStore.findOne('accounts', { id: id });
      if (!account) {
        logger.warn('账号不存在', { id });
        return {
          success: false,
          message: '账号不存在'
        };
      }

      const updateData = {};

      // 处理nickname更新
      if (updates.nickname !== undefined) {
        updateData['account.nickname'] = this.normalizeNickname(updates.nickname, account.account?.nickname || '玩家');
      }

      // 处理profile更新：用 dot-notation 精确更新每个字段，
      // 让 dataStore.update 的 processNestedUpdates 直接作用在最新读取的数据上，
      // 避免先 read 再 merge 再 write 时携带过期的 exp/level 等字段造成数据丢失
      if (updates.profile !== undefined && typeof updates.profile === 'object') {
        for (const [key, value] of Object.entries(updates.profile)) {
          updateData[`account.profile.${key}`] = value;
        }
      }

      // 处理隐私设置更新：逐项 dot-notation，只接受 DEFAULT_PRIVACY 里定义的合法 key 和 boolean 值
      if (updates.privacy !== undefined && typeof updates.privacy === 'object') {
        const validKeys = Object.keys(config.privacyDefaults || {});
        // 顺便清除历史遗留：旧版本 privacy 曾被错误地写进 account.profile.privacy
        // 写入 account.privacy.xxx 的同时，标记删除 account.profile.privacy
        updateData['account.profile.privacy'] = null; // dot-notation 删除

        for (const [key, value] of Object.entries(updates.privacy)) {
          if (!validKeys.includes(key)) {
            logger.warn('跳过非法隐私设置 key', { id, key });
            continue;
          }
          if (typeof value !== 'boolean') {
            logger.warn('跳过非 boolean 隐私值', { id, key, value });
            continue;
          }
          updateData[`account.privacy.${key}`] = value;
        }

        // 用当前 validKeys 重建整个 account.privacy 对象，清掉废弃 key（如旧版遗留的 level/currency）
        const rebuiltPrivacy = {};
        for (const k of validKeys) {
          // 新值里有就用新值，否则保留现有值，否则走 config 默认值
          rebuiltPrivacy[k] = (updates.privacy[k] !== undefined)
            ? !!updates.privacy[k]
            : (account.account?.privacy?.[k] !== undefined
              ? !!account.account.privacy[k]
              : (config.privacyDefaults?.[k] ?? true));
        }
        updateData['account.privacy'] = rebuiltPrivacy;
      }

      // 处理自定义快捷键：只存「与默认不同的覆盖项」，键位格式做白名单校验，
      // 非法项丢弃而不整体报错（避免一个坏键位导致整份设置存不上）
      if (updates.shortcuts !== undefined && typeof updates.shortcuts === 'object' && updates.shortcuts !== null && !Array.isArray(updates.shortcuts)) {
        const rebuiltShortcuts = {};
        for (const [key, value] of Object.entries(updates.shortcuts).slice(0, 128)) {
          if (typeof key !== 'string' || !/^[a-zA-Z][\w.]{0,47}$/.test(key)) {
            logger.warn('跳过非法快捷键 id', { id, key });
            continue;
          }
          if (typeof value !== 'string') continue;
          // 归一化键位串：小写字母数字 + 修饰键前缀，如 'g' / '1' / 'enter' / 'ctrl+shift+k' / 'num1'
          const combo = value.trim().toLowerCase();
          if (!combo || combo.length > 24 || !/^[a-z0-9+]+$/.test(combo)) {
            logger.warn('跳过非法快捷键键位', { id, key, value });
            continue;
          }
          rebuiltShortcuts[key] = combo;
        }
        updateData['account.shortcuts'] = rebuiltShortcuts;
      }

      if (Object.keys(updateData).length === 0) {
        return { success: true, message: '无更新内容' };
      }

      updateData['account.updatedAt'] = Date.now();

      await dataStore.update('accounts', { id: id }, updateData);
      logger.info('账号资料更新', { id, keys: Object.keys(updateData) });

      return {
        success: true,
        message: '资料更新成功'
      };
    } catch (err) {
      logger.error('更新账号资料失败', { id, error: err.message });
      return {
        success: false,
        message: '更新失败，请稍后重试'
      };
    }
  }

  // 更新聊天消息统计
  async updateChatMessages(id) {
    try {
      const account = await dataStore.findOne('accounts', { 'account.id': id });
      if (!account) {
        return { success: false, message: '账号不存在' };
      }

      const now = Date.now();
      // 先归一化，保证跨天后当日聊天计数从 0 开始
      const { activity } = this.normalizeActivity(account.account?.activity || { chatMessages: 0 }, now);
      activity.chatMessages = (activity.chatMessages || 0) + 1;
      activity.dailyChatMessages = (activity.dailyChatMessages || 0) + 1;
      activity.weeklyChatMessages = (activity.weeklyChatMessages || 0) + 1;

      await dataStore.update('accounts', { 'account.id': id }, { 'account.activity': activity, 'account.updatedAt': now });
      logger.info('聊天消息统计更新', { id, total: activity.chatMessages, daily: activity.dailyChatMessages });

      return { success: true };
    } catch (err) {
      logger.error('更新聊天消息统计失败', { id, error: err.message });
      return { success: false, message: '更新失败' };
    }
  }

  // 更新游戏统计
  async updateGameStats(id, result, gameType = null, isAI = false, aiDifficulty = null, duration = null, extra = null) {
    try {
      const account = await dataStore.findOne('accounts', { 'account.id': id });
      if (!account) {
        return { success: false, message: '账号不存在' };
      }

      // 初始化游戏统计数据
      // 老账号可能缺少后来新增的棋种键（如 chess 改名为 chinese-chess 后旧账号没有新键），
      // 缺键时这里按默认结构补齐，否则该棋种的胜负永远不累计、对应成就进度一直是 0
      const games = account.games || {};
      const defaultGames = {
        gobang: {
          wins: 0,
          losses: 0,
          draws: 0,
          totalGames: 0,
          streak: 0,
          maxStreak: 0,
          aiWins: 0,
          aiDifficulty: null,
          aiResult: null,
          lastPlayedAt: null
        },
        'chinese-chess': {
          wins: 0,
          losses: 0,
          draws: 0,
          totalGames: 0,
          streak: 0,
          maxStreak: 0,
          aiWins: 0,
          lastPlayedAt: null
        },
        go: {
          wins: 0,
          losses: 0,
          draws: 0,
          totalGames: 0,
          streak: 0,
          maxStreak: 0,
          lastPlayedAt: null
        },
        snake: {
          totalGames: 0,
          highScore: 0,
          totalScore: 0,
          lastPlayedAt: null
        },
        match3: {
          totalGames: 0,
          highScore: 0,
          totalScore: 0,
          maxCombo: 0,
          maxLevel: 0,
          totalStars: 0,
          lastPlayedAt: null
        },
        doudizhu: {
          wins: 0,
          losses: 0,
          draws: 0,
          totalGames: 0,
          streak: 0,
          maxStreak: 0,
          landlordGames: 0,
          landlordWins: 0,
          farmerGames: 0,
          farmerWins: 0,
          springCount: 0,
          antiSpringCount: 0,
          bombCount: 0,
          maxMultiplier: 0,
          rocketCount: 0,
          bid3Count: 0,
          bid3WinCount: 0,
          fastWinCount: 0,
          trusteeWins: 0,
          cleanWinCount: 0,
          springedCount: 0,
          maxWinMultiplier: 0,
          lastPlayedAt: null
        }
      };
      for (const [key, entry] of Object.entries(defaultGames)) {
        if (!games[key]) games[key] = { ...entry };
      }
      // 老账号补齐斗地主后来新增的专属统计字段
      Object.entries(defaultGames.doudizhu).forEach(([field, fallback]) => {
        if (field === 'lastPlayedAt' || typeof games.doudizhu[field] === 'number') return;
        games.doudizhu[field] = fallback;
      });

      // 初始化统计数据
      const stats = account.stats || {
        totalGames: 0,
        totalWins: 0,
        totalLosses: 0,
        totalDraws: 0,
        comebackStreak: 0,
        lowLevelWins: 0,
        lastGamePlayedAt: null,
        flags: {
          firstGame: false,
          nightGame: false,
          weekendGame: false,
          silentWin: false,
          allGameTypes: false,
          singleGameType: false,
          quickGame: false,
          slowGame: false,
          luckyWin: false,
          unluckyLoss: false,
          lonerWin: false
        }
      };

      // 初始化活动数据（先归一化：跨天/周/月时清零周期计数）
      const now = Date.now();
      const { activity } = this.normalizeActivity(account.account?.activity || {}, now);

      // 处理游戏结果
      if (gameType && games[gameType]) {
        const gameData = games[gameType];
        gameData.totalGames += 1;
        gameData.lastPlayedAt = now;

        if (result === 'win') {
          gameData.wins += 1;
          gameData.streak += 1;
          if (gameData.streak > gameData.maxStreak) {
            gameData.maxStreak = gameData.streak;
          }
          if (isAI) {
            gameData.aiWins = (gameData.aiWins || 0) + 1;
            gameData.aiDifficulty = aiDifficulty;
            gameData.aiResult = 'win';
          }
        } else if (result === 'loss') {
          gameData.losses += 1;
          gameData.streak = 0;
          if (isAI) {
            gameData.aiDifficulty = aiDifficulty;
            gameData.aiResult = 'loss';
          }
        } else if (result === 'draw') {
          gameData.draws += 1;
          if (isAI) {
            gameData.aiDifficulty = aiDifficulty;
            gameData.aiResult = 'draw';
          }
        }
      }

      // 斗地主专属统计：地主/农民胜场、春天/反春、炸弹数、最高倍数
      if (gameType === 'doudizhu' && extra && typeof extra === 'object' && games.doudizhu) {
        const ddz = games.doudizhu;
        if (extra.isLandlord) {
          ddz.landlordGames = (ddz.landlordGames || 0) + 1;
          if (result === 'win') ddz.landlordWins = (ddz.landlordWins || 0) + 1;
        } else {
          ddz.farmerGames = (ddz.farmerGames || 0) + 1;
          if (result === 'win') ddz.farmerWins = (ddz.farmerWins || 0) + 1;
        }
        if (extra.spring) ddz.springCount = (ddz.springCount || 0) + 1;
        if (extra.antiSpring) ddz.antiSpringCount = (ddz.antiSpringCount || 0) + 1;
        ddz.bombCount = (ddz.bombCount || 0) + Math.max(0, Number(extra.bombCount) || 0);
        ddz.maxMultiplier = Math.max(ddz.maxMultiplier || 0, Number(extra.multiplier) || 0);
        // 趣味成就用统计
        ddz.rocketCount = (ddz.rocketCount || 0) + Math.max(0, Number(extra.rocketCount) || 0);
        if (extra.bid3) ddz.bid3Count = (ddz.bid3Count || 0) + 1;
        if (extra.bid3Win) ddz.bid3WinCount = (ddz.bid3WinCount || 0) + 1;
        if (extra.fastWin) ddz.fastWinCount = (ddz.fastWinCount || 0) + 1;
        if (extra.trusteeWin) ddz.trusteeWins = (ddz.trusteeWins || 0) + 1;
        if (extra.cleanWin) ddz.cleanWinCount = (ddz.cleanWinCount || 0) + 1;
        if (extra.springed) ddz.springedCount = (ddz.springedCount || 0) + 1;
        ddz.maxWinMultiplier = Math.max(ddz.maxWinMultiplier || 0, Number(extra.winMultiplier) || 0);
      }

      // 更新统计数据
      stats.totalGames += 1;
      stats.lastGamePlayedAt = now;

      if (result === 'win') {
        stats.totalWins += 1;
      } else if (result === 'loss') {
        stats.totalLosses += 1;
      } else if (result === 'draw') {
        stats.totalDraws += 1;
      }

      // 更新真人对战和AI对战统计
      if (isAI) {
        stats.aiWins = (stats.aiWins || 0) + (result === 'win' ? 1 : 0);
        stats.aiLosses = (stats.aiLosses || 0) + (result === 'loss' ? 1 : 0);
        stats.aiDraws = (stats.aiDraws || 0) + (result === 'draw' ? 1 : 0);
      } else {
        stats.humanWins = (stats.humanWins || 0) + (result === 'win' ? 1 : 0);
        stats.humanLosses = (stats.humanLosses || 0) + (result === 'loss' ? 1 : 0);
        stats.humanDraws = (stats.humanDraws || 0) + (result === 'draw' ? 1 : 0);
      }

      // 更新逆转连胜：仅「曾落后并翻盘」的胜利 +1，其余胜利/失败清零
      const isComebackWin = result === 'win' && !!(extra && extra.comeback);
      if (result === 'win') {
        stats.comebackStreak = isComebackWin ? (stats.comebackStreak || 0) + 1 : 0;
      } else if (result === 'loss') {
        stats.comebackStreak = 0;
      }

      // 更新低等级胜利计数：10 级以下（1-9 级）的胜利
      if (result === 'win') {
        const playerLevel = account.account?.profile?.level || 1;
        if (playerLevel < 10) {
          stats.lowLevelWins = (stats.lowLevelWins || 0) + 1;
        }
      }

      // 更新活动数据
      activity.dailyGames = (activity.dailyGames || 0) + 1;
      activity.weeklyGames = (activity.weeklyGames || 0) + 1;
      activity.monthlyGames = (activity.monthlyGames || 0) + 1;
      if (result === 'win') {
        activity.dailyWins = (activity.dailyWins || 0) + 1;
        activity.weeklyWins = (activity.weeklyWins || 0) + 1;
      }
      if (isAI) {
        activity.weeklyAiGames = (activity.weeklyAiGames || 0) + 1;
        if (result === 'win') {
          activity.weeklyAiWins = (activity.weeklyAiWins || 0) + 1;
        }
      }
      const weeklyGameKey = AccountManager.WEEKLY_GAME_KEYS[gameType];
      if (weeklyGameKey) {
        activity[weeklyGameKey] = (activity[weeklyGameKey] || 0) + 1;
      }
      // 单局时长最多计 2 小时，避免异常数据刷任务进度
      if (typeof duration === 'number' && duration > 0) {
        activity.weeklyPlaySeconds = (activity.weeklyPlaySeconds || 0)
          + Math.min(Math.round(duration / 1000), 7200);
      }

      // 检查是否是首次游戏
      if (stats.totalGames === 1) {
        stats.flags.firstGame = true;
      }

      // 说明：夜间 / 周末游戏不再写入持久 flags，成就判定改为按结算时刻实时计算，
      // 避免历史夜间游玩记录导致白天也误解锁「夜猫子」「周末玩家」等成就

      // 保存更新后的数据
      await dataStore.update('accounts', { 'account.id': id }, {
        games: games,
        stats: stats,
        'account.activity': activity,
        'account.updatedAt': now
      });

      logger.info('游戏统计更新', { id, result, gameType, totalGames: stats.totalGames });

      return { success: true };
    }
    catch (err) {
      logger.error('更新游戏统计失败', { id, error: err.message });
      return { success: false, message: '更新失败' };
    }
  }

  // 迁移旧版棋种统计键：早期账号的 games 用 chess / xiangqi 作键名，
  // 改名为 chinese-chess 后旧键既不会被新对局累计（updateGameStats 找不到新键就跳过），
  // 成就页也读不到。这里把旧键并到新键，并从对局记录回填真实战绩（旧键里的计数从未累加过）
  async migrateLegacyGameStats() {
    try {
      const accounts = await dataStore.find('accounts', {});
      const legacyOwners = accounts.filter(a => a.games && (a.games.chess || a.games.xiangqi));
      if (legacyOwners.length === 0) return;

      // 先扫一遍象棋对局记录（新旧两种键名目录都可能有），按账号汇总胜负平
      const countsByAccount = new Map();
      for (const folder of ['chinese-chess', 'chess', 'xiangqi']) {
        const dir = path.join(config.paths.games, folder);
        let files;
        try {
          files = await fs.promises.readdir(dir);
        } catch (err) {
          if (err.code === 'ENOENT') continue;
          throw err;
        }
        for (const file of files) {
          if (!file.endsWith('.json')) continue;
          try {
            const record = JSON.parse(await fs.promises.readFile(path.join(dir, file), 'utf8'));
            for (const playerId of [record.player1, record.player2]) {
              if (!playerId || playerId === 'ai') continue;
              const counts = countsByAccount.get(playerId) || {
                wins: 0, losses: 0, draws: 0, totalGames: 0, aiWins: 0, lastPlayedAt: null
              };
              counts.totalGames += 1;
              if (record.result === 'draw') {
                counts.draws += 1;
              } else if (record.winner === playerId) {
                counts.wins += 1;
                if (record.gameMode === 'ai') counts.aiWins += 1;
              } else {
                counts.losses += 1;
              }
              const playedAt = record.endTime || record.savedAt || null;
              if (playedAt && (!counts.lastPlayedAt || playedAt > counts.lastPlayedAt)) {
                counts.lastPlayedAt = playedAt;
              }
              countsByAccount.set(playerId, counts);
            }
          } catch (err) {
            logger.warn('读取象棋对局记录失败', { folder, file, error: err.message });
          }
        }
      }

      for (const account of legacyOwners) {
        const id = account.account?.id || account.id;
        if (!id) continue;
        const legacy = account.games.chess || account.games.xiangqi || {};
        const existing = account.games['chinese-chess'] || {};
        const counts = countsByAccount.get(id);
        const games = { ...account.games };
        delete games.chess;
        delete games.xiangqi;
        games['chinese-chess'] = {
          wins: counts ? counts.wins : (existing.wins || legacy.wins || 0),
          losses: counts ? counts.losses : (existing.losses || legacy.losses || 0),
          draws: counts ? counts.draws : (existing.draws || legacy.draws || 0),
          totalGames: counts ? counts.totalGames : (existing.totalGames || legacy.totalGames || 0),
          streak: existing.streak || legacy.streak || 0,
          maxStreak: existing.maxStreak || legacy.maxStreak || 0,
          aiWins: counts ? counts.aiWins : (existing.aiWins || legacy.aiWins || 0),
          lastPlayedAt: (counts && counts.lastPlayedAt) || existing.lastPlayedAt || legacy.lastPlayedAt || null
        };
        await dataStore.update('accounts', { 'account.id': id }, { games });
        logger.info('迁移旧版象棋统计', {
          id,
          wins: games['chinese-chess'].wins,
          losses: games['chinese-chess'].losses,
          totalGames: games['chinese-chess'].totalGames
        });
      }
    } catch (err) {
      logger.error('迁移旧版棋种统计失败', { error: err.message });
    }
  }

  // 国际节假日配置（按计算规则）
  static INTERNATIONAL_HOLIDAYS() {
    return [
      // 固定日期
      { rule: 'fixed', month: 1, day: 1, name: '元旦', multiplier: 2.0 },
      { rule: 'fixed', month: 2, day: 14, name: '情人节', multiplier: 1.5 },
      { rule: 'fixed', month: 3, day: 8, name: '妇女节', multiplier: 1.5 },
      { rule: 'fixed', month: 4, day: 22, name: '地球日', multiplier: 1.5 },
      { rule: 'fixed', month: 6, day: 1, name: '儿童节', multiplier: 2.0 },
      { rule: 'fixed', month: 10, day: 31, name: '万圣节', multiplier: 1.5 },
      { rule: 'fixed', month: 12, day: 25, name: '圣诞节', multiplier: 2.0 },

      // 计算日期
      // 母亲节：5月第二个周日
      { rule: 'weekday', month: 5, week: 2, weekday: 0, name: '母亲节', multiplier: 2.0 },
      // 父亲节：6月第三个周日
      { rule: 'weekday', month: 6, week: 3, weekday: 0, name: '父亲节', multiplier: 2.0 },
      // 感恩节：11月第四个周四
      { rule: 'weekday', month: 11, week: 4, weekday: 4, name: '感恩节', multiplier: 2.0 },
    ];
  }

  // 计算某个月第N个星期几的日期
  static calcNthWeekdayOfMonth(year, month, week, weekday) {
    // 当月1号
    const first = new Date(year, month - 1, 1);
    // 1号是星期几
    const firstWeekday = first.getDay();
    // 第一个目标星期几是几号
    let diff = weekday - firstWeekday;
    if (diff < 0) diff += 7;
    const firstDate = 1 + diff; // 第一个目标星期几的日期
    const date = firstDate + (week - 1) * 7;
    // 安全检查：不超过当月天数
    const lastDay = new Date(year, month, 0).getDate();
    if (date > lastDay) return null;
    return date;
  }

  // 获取国际节假日（如果有），接受任意日期参数
  getInternationalHoliday(date = new Date()) {
    const year = date.getFullYear();
    const month = date.getMonth() + 1;
    const day = date.getDate();

    const holidays = AccountManager.INTERNATIONAL_HOLIDAYS();
    for (const h of holidays) {
      let match = false;
      if (h.rule === 'fixed') {
        match = (month === h.month && day === h.day);
      } else if (h.rule === 'weekday') {
        const calcDay = AccountManager.calcNthWeekdayOfMonth(year, h.month, h.week, h.weekday);
        match = (calcDay !== null && month === h.month && day === calcDay);
      }
      if (match) {
        return { multiplier: h.multiplier, label: h.name + '限时翻倍×' + h.multiplier };
      }
    }
    return null;
  }

  /**
   * 通用版：按任意日期计算当天的「活动倍率」。
   * 优先级（与 getEventMultiplier 一致）：中国节假日 > 国际节假日 > 周末 > 工作日。
   * @param {Date} [date] - 默认为当前时刻
   * @returns {{ multiplier: number, label: string, holidayName?: string, isWeekend: boolean, isHoliday: boolean }}
   */
  getMultiplierForDate(date = new Date()) {
    const year = date.getFullYear();
    const month = date.getMonth() + 1;
    const day = date.getDate();
    const dayOfWeek = date.getDay();
    const isWeekend = (dayOfWeek === 0 || dayOfWeek === 6);
    const mmdd = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

    // 1. 中国节假日（API 拉取，优先级最高）
    // 先查当前年的静态缓存（holidayCache 或 holidayCacheByYear）
    const currentYear = new Date().getFullYear();
    let cnCache = null;
    if (year === currentYear) {
      cnCache = AccountManager.holidayCache || AccountManager.holidayCacheByYear[year] || null;
    } else {
      cnCache = AccountManager.holidayCacheByYear[year] || null;
    }

    if (cnCache && cnCache[mmdd]) {
      const h = cnCache[mmdd];
      if (h.isMakeup) {
        // 补班日 = 调休上班（即使落在周末也无加成）
        return { multiplier: config.exp.workdayMultiplier, label: '', holidayName: h.name, isWeekend, isHoliday: false, isMakeup: true };
      }
      if (isWeekend) {
        const stacked = h.multiplier * config.exp.weekendHolidayMultiplier;
        return { multiplier: stacked, label: `${h.name}·周末 限时翻倍×${stacked}`, holidayName: h.name, isWeekend, isHoliday: true };
      }
      return { multiplier: h.multiplier, label: `${h.name} 限时翻倍×${h.multiplier}`, holidayName: h.name, isWeekend, isHoliday: true };
    }

    // 2. 国际节假日（计算规则，不依赖 API）
    const intl = this.getInternationalHoliday(date);
    if (intl) {
      const holidayName = intl.label.split('限时')[0];
      if (isWeekend) {
        const stacked = intl.multiplier * config.exp.weekendHolidayMultiplier;
        return { multiplier: stacked, label: `${holidayName}·周末 限时翻倍×${stacked}`, holidayName, isWeekend, isHoliday: true };
      }
      return { multiplier: intl.multiplier, label: intl.label, holidayName, isWeekend, isHoliday: true };
    }

    // 3. 周末 1.5 倍
    if (isWeekend) {
      return { multiplier: config.exp.weekendMultiplier, label: `周末 限时翻倍×${config.exp.weekendMultiplier}`, isWeekend, isHoliday: false };
    }

    return { multiplier: config.exp.workdayMultiplier, label: '', isWeekend, isHoliday: false };
  }

  // 限时经验倍率：周末/节假日自动翻倍（委托给通用版）
  getEventMultiplier() {
    const { multiplier, label } = this.getMultiplierForDate(new Date());
    return { multiplier, label };
  }

  // 等级经验倍率：等级越高倍率越大，保证后期升级不吃力
  getExpMultiplier(level) {
    const lm = config.exp.levelMultipliers;
    if (level <= lm.low.maxLevel) return lm.low.multiplier;
    if (level <= lm.mid.maxLevel) return lm.mid.multiplier;
    if (level <= lm.high.maxLevel) return lm.high.multiplier;
    if (level <= lm.veryHigh.maxLevel) return lm.veryHigh.multiplier;
    return lm.max.multiplier;
  }

  // 添加经验值
  // applyEventMult: false 表示不应用任何倍率（如经验药水、等级直升券）
  // source: 经验来源标识，用于后台记录统计
  // gameType: 若经验来自对局，记录具体游戏类型（gobang/go/chinese-chess/snake）
  async addExp(id, exp, applyEventMult = true, source = 'battle', gameType = null) {
    try {
      const account = await dataStore.findOne('accounts', { 'account.id': id });
      if (!account) {
        return { success: false, message: '账号不存在' };
      }

      // 获取当前等级
      const oldLevel = account.account?.profile?.level || 1;
      const now = Date.now();
      let finalExp = exp;
      let levelMult = 1;
      let eventLabel = '';
      let totalMult = 1;

      // 只有在 applyEventMult 为 true 时才应用倍率
      if (applyEventMult) {
        levelMult = this.getExpMultiplier(oldLevel);

        // 收集所有倍率和标签
        const multipliers = [];
        const labels = [];

        // 1. 周末/节假日活动倍率
        const eventResult = this.getEventMultiplier();
        if (eventResult.multiplier !== config.exp.workdayMultiplier) {
          multipliers.push(eventResult.multiplier);
          labels.push(eventResult.label);
        }

        // 2. 双倍/三倍经验buff（优先使用三倍）
        if (account.activeBuffs?.tripleExp && account.activeBuffs.tripleExp > now) {
          multipliers.push(config.exp.itemMultipliers.tripleExp);
          labels.push('三倍经验');
        } else if (account.activeBuffs?.doubleExp && account.activeBuffs.doubleExp > now) {
          multipliers.push(config.exp.itemMultipliers.doubleExp);
          labels.push('双倍经验');
        }

        // 3. VIP会员
        if (account.vip?.expireAt > now) {
          const vipBonus = account.vip.expBonus || config.exp.vipDefaultMultiplier;
          multipliers.push(vipBonus);
          labels.push(`VIP×${vipBonus}`);
        }

        // 计算总倍率
        let eventMultTotal = config.exp.workdayMultiplier;
        for (const m of multipliers) {
          eventMultTotal *= m;
        }

        totalMult = levelMult * eventMultTotal;
        finalExp = Math.floor(exp * totalMult);

        // 构建标签
        if (labels.length > 0) {
          eventLabel = labels.join('+');
        }
      }

      // 获取当前总经验值
      const currentExp = account.account?.profile?.exp || 0;
      const newTotalExp = currentExp + finalExp;

      // 计算新的等级和当前等级剩余经验
      const { level, exp: currentLevelExp } = this.calculateLevelAndExp(newTotalExp);

      // 保留原有 profile 属性，只更新 exp 和 level
      const existingProfile = account.account?.profile || {};
      const updatedProfile = {
        ...existingProfile,
        exp: newTotalExp,  // 保存总经验
        level: level
      };

      // 每获得N点经验，奖励1星钻
      let currencyReward = Math.max(1, Math.floor(finalExp / config.exp.expToCoinRatio));
      // 幸运符提升星钻奖励
      if (account.activeBuffs?.luckBoost && account.activeBuffs.luckBoost > now) {
        currencyReward = Math.floor(currencyReward * 2); // 双倍星钻奖励
      }

      // 升级时额外奖励星钻
      let levelUpCurrency = 0;
      if (level > oldLevel) {
        levelUpCurrency = (level - oldLevel) * config.exp.levelUpCoinReward; // 每升1级奖励星钻
      }

      // 经验与星钻合并为一次写入，避免对同一账号文件反复读改写
      const coinDelta = (currencyReward > 0 ? currencyReward : 0) + levelUpCurrency;
      const updatePayload = {
        'account.profile': updatedProfile,
        'account.updatedAt': now
      };
      let newBalance = account.currency?.starCoins || 0;
      if (coinDelta > 0) {
        newBalance += coinDelta;
        updatePayload.currency = { ...(account.currency || {}), starCoins: newBalance };
      }
      await dataStore.update('accounts', { 'account.id': id }, updatePayload);
      logger.info('添加经验值', { id, addedExp: finalExp, levelMult, eventLabel, totalMult, baseExp: exp, currentExp, newTotalExp, newLevel: level });

      // 记录星钻流水（与余额变动一一对应，合并为一次写入）
      if (coinDelta > 0) {
        try {
          const transactionRecords = await this.getTransactionRecords(id);
          const username = account?.account?.nickname || account?.account?.username || '';
          let runningBalance = newBalance - coinDelta;
          if (currencyReward > 0) {
            runningBalance += currencyReward;
            transactionRecords.transactions.push({
              id: Date.now().toString(36) + Math.random().toString(36).substr(2, config.security.randomIdSuffixLength),
              type: 'earn',
              amount: currencyReward,
              balance: runningBalance,
              source: 'exp_reward',
              gameType,
              reason: `获得${finalExp}经验值奖励`,
              timestamp: Date.now()
            });
            logger.info('添加星钻', { accountId: id, amount: currencyReward, reason: `获得${finalExp}经验值奖励`, balance: runningBalance });
            if (this.operationLogger) {
              this.operationLogger.getCurrencyAdd(id, username, currencyReward, `获得${finalExp}经验值奖励`, { source: 'exp_reward' });
            }
          }
          if (levelUpCurrency > 0) {
            runningBalance += levelUpCurrency;
            transactionRecords.transactions.push({
              id: Date.now().toString(36) + Math.random().toString(36).substr(2, config.security.randomIdSuffixLength),
              type: 'earn',
              amount: levelUpCurrency,
              balance: runningBalance,
              source: 'level_up',
              gameType: null,
              reason: `从${oldLevel}级升到${level}级奖励`,
              timestamp: Date.now()
            });
            logger.info('添加星钻', { accountId: id, amount: levelUpCurrency, reason: `从${oldLevel}级升到${level}级奖励`, balance: runningBalance });
            if (this.operationLogger) {
              this.operationLogger.getCurrencyAdd(id, username, levelUpCurrency, `从${oldLevel}级升到${level}级奖励`, { source: 'level_up' });
            }
          }
          await dataStore.writeOne('currencyTransactions', id, transactionRecords);
        } catch (recErr) {
          logger.warn('记录星钻流水失败', { id, error: recErr.message });
        }
      }

      // 记录升级操作日志
      if (level > oldLevel && this.operationLogger) {
        const username = account?.account?.nickname || account?.account?.username || '';
        this.operationLogger.getLevelUp(id, username, oldLevel, level, { source });
      }
      // 等级奖励不自动发放：升级只解锁，玩家自己到资料页「等级奖励」里领（见 checkLevelRewards）

      // 记录经验值变化操作日志
      if (this.operationLogger && finalExp > 0) {
        const username = account?.account?.nickname || account?.account?.username || '';
        this.operationLogger.getExpChange(id, username, finalExp, source, { oldLevel, newLevel: level, totalExp: newTotalExp });
      }

      // 记录经验变动
      try {
        const expRecords = await this.getExpRecords(id);
        expRecords.transactions.push({
          id: Date.now().toString(36) + Math.random().toString(36).substr(2, config.security.randomIdSuffixLength),
          baseExp: exp,
          bonusExp: finalExp - exp,
          finalExp,
          levelMult,
          source,
          gameType,
          eventLabel: eventLabel || null,
          oldLevel,
          newLevel: level,
          totalExp: newTotalExp,
          timestamp: Date.now()
        });
        await dataStore.writeOne('expTransactions', id, expRecords);
      } catch (recErr) {
        logger.warn('记录经验变动失败', { id, error: recErr.message });
      }

      return {
        success: true,
        level,
        exp: currentLevelExp,
        totalExp: newTotalExp,
        levelUp: level > oldLevel,
        oldLevel,
        currencyReward,
        levelUpCurrency,
        // 经验明细
        baseExp: exp,
        bonusExp: finalExp - exp,      // 额外经验（倍率加成部分）
        finalExp,
        levelMult,
        eventLabel: eventLabel || null
      };
    } catch (err) {
      logger.error('添加经验值失败', { id, error: err.message });
      return { success: false, message: '添加失败' };
    }
  }

  /**
   * 往内存里的 account 记账发星钻，并写一条星钻流水（返回到账后的余额）
   *
   * 只改内存，由调用方随 _saveAccount 一起落盘：不能改用 addCurrency —— 它会自己读库并写库，
   * 紧接着的 _saveAccount 又会把内存里的值写回去，两边的写会打架。
   * 用于「邮件奖励」这两条自己手写经验、绕过 addExp 的路径（见 _applyLevelUpRewards）。
   */
  async _creditCoinsInMemory(userId, account, amount, source, reason) {
    if (!(amount > 0)) return account.currency?.starCoins || 0;
    if (!account.currency) account.currency = { starCoins: 0 };
    account.currency.starCoins = (account.currency.starCoins || 0) + amount;

    try {
      const transactionRecords = await this.getTransactionRecords(userId);
      transactionRecords.transactions.push({
        id: Date.now().toString(36) + Math.random().toString(36).substr(2, config.security.randomIdSuffixLength),
        type: 'earn',
        amount,
        balance: account.currency.starCoins,
        source,
        reason,
        timestamp: Date.now()
      });
      await dataStore.writeOne('currencyTransactions', userId, transactionRecords);
    } catch (recErr) {
      logger.warn('记录星钻流水失败', { userId, source, error: recErr.message });
    }
    return account.currency.starCoins;
  }

  /**
   * 升级奖励：每升 1 级发 levelUpCoinReward 星钻（与 addExp 同口径）
   *
   * 邮件奖励（单封 / 一键领取）是自己手写经验与等级、绕过了 addExp 的，历史上漏了这一步，
   * 导致「一键领取邮件」涨了等级却拿不到升级奖励。升级奖励与等级奖励（里程碑）是两回事：
   * 这张是每级固定的 50 星钻、自动到账；等级奖励要玩家自己到资料页「等级奖励」里领。
   */
  async _applyLevelUpRewards(userId, account, oldLevel, newLevel) {
    if (!(newLevel > oldLevel)) return 0;
    const amount = (newLevel - oldLevel) * config.exp.levelUpCoinReward;
    if (amount <= 0) return 0;

    await this._creditCoinsInMemory(userId, account, amount, 'level_up', `从${oldLevel}级升到${newLevel}级奖励`);

    if (this.operationLogger) {
      const username = account?.account?.nickname || account?.account?.username || '';
      this.operationLogger.getLevelUp(userId, username, oldLevel, newLevel, { source: 'mail_reward' });
    }
    return amount;
  }

  // 修改密码
  async changePassword(id, oldPassword, newPassword) {
    try {
      const account = await dataStore.findOne('accounts', { 'account.id': id });
      if (!account) {
        return {
          success: false,
          message: '账号不存在'
        };
      }

      // 验证旧密码
      const isValid = await this.verifyPasswordAsync(oldPassword, account.account?.security?.passwordSalt, account.account?.security?.passwordHash, this.getPasswordIterations(account.account?.security));
      if (!isValid) {
        return {
          success: false,
          message: '原密码错误'
        };
      }

      // 验证新密码
      if (!this.validatePassword(newPassword)) {
        return {
          success: false,
          message: '新密码长度至少6位'
        };
      }

      // 生成新的密码哈希
      const newSalt = this.generateSalt();
      const newHash = await this.hashPasswordAsync(newPassword, newSalt);

      await dataStore.update('accounts', { 'account.id': id }, {
        'account.security': {
          ...(account.account?.security || {}),
          passwordSalt: newSalt,
          passwordHash: newHash,
          passwordIterations: this.iterations
        },
        'account.updatedAt': Date.now()
      });

      logger.info('密码修改', { id });
      return {
        success: true,
        message: '密码修改成功'
      };
    } catch (err) {
      logger.error('修改密码失败', { id, error: err.message });
      return {
        success: false,
        message: '修改失败，请稍后重试'
      };
    }
  }

  // 设置密码（用于没有密码的账号首次设置密码）
  async setPassword(id, newPassword) {
    try {
      const account = await dataStore.findOne('accounts', { 'account.id': id });
      if (!account) {
        return {
          success: false,
          message: '账号不存在'
        };
      }

      // 验证密码
      if (!this.validatePassword(newPassword)) {
        return {
          success: false,
          message: '密码长度至少6位'
        };
      }

      // 生成密码哈希
      const salt = this.generateSalt();
      const hash = await this.hashPasswordAsync(newPassword, salt);

      await dataStore.update('accounts', { 'account.id': id }, {
        'account.security': {
          ...(account.account?.security || {}),
          passwordSalt: salt,
          passwordHash: hash,
          passwordIterations: this.iterations
        },
        'account.updatedAt': Date.now()
      });

      logger.info('密码设置', { id });
      return {
        success: true,
        message: '密码设置成功'
      };
    } catch (err) {
      logger.error('设置密码失败', { id, error: err.message });
      return {
        success: false,
        message: '设置失败，请稍后重试'
      };
    }
  }

  // ========== 二级密码（全局安全验证，供下线设备等敏感操作复用） ==========

  /** 账号是否已设置二级密码（含「已启用但哈希损坏」的情况，损坏时按已设置处理，避免静默绕过） */
  isSecondaryPasswordSet(account) {
    const sec = account?.account?.security;
    if (!sec) return false;
    if (sec.secondaryPasswordSalt && sec.secondaryPasswordHash) return true;
    return sec.secondaryPasswordEnabled === true;
  }

  /** 二级密码数据是否损坏（标记已启用但缺少哈希） */
  isSecondaryPasswordCorrupted(account) {
    const sec = account?.account?.security || {};
    return sec.secondaryPasswordEnabled === true && !(sec.secondaryPasswordSalt && sec.secondaryPasswordHash);
  }

  /** 生成一次性恢复码，形如 ABCD-EFGH-JKLM（去掉易混淆字符） */
  generateSecondaryRecoveryCode() {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = crypto.randomBytes(12);
    let code = '';
    for (let i = 0; i < 12; i += 1) code += alphabet[bytes[i] % alphabet.length];
    return `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8, 12)}`;
  }

  /** 规范化恢复码输入（去分隔符、转大写） */
  normalizeRecoveryCode(code) {
    return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  }

  /** 生成二级密码与恢复码的哈希，并写入账号；返回明文恢复码（仅本次返回） */
  async writeNewSecondaryPassword(accountId, sec, newPassword) {
    const salt = this.generateSalt();
    const hash = await this.hashPasswordAsync(newPassword, salt);
    const recoveryCode = this.generateSecondaryRecoveryCode();
    const recoveryNormalized = this.normalizeRecoveryCode(recoveryCode);
    const recoverySalt = this.generateSalt();
    const recoveryHash = await this.hashPasswordAsync(recoveryNormalized, recoverySalt);
    const now = Date.now();
    await dataStore.update('accounts', { 'account.id': accountId }, {
      'account.security': {
        ...sec,
        secondaryPasswordEnabled: true,
        secondaryPasswordSalt: salt,
        secondaryPasswordHash: hash,
        secondaryPasswordIterations: this.iterations,
        secondaryPasswordSetAt: now,
        secondaryPasswordRecoverySalt: recoverySalt,
        secondaryPasswordRecoveryHash: recoveryHash,
        secondaryPasswordRecoveryIterations: this.iterations,
        secondaryPasswordRecoverySetAt: now,
      },
      'account.updatedAt': now,
    });
    return { recoveryCode, now };
  }

  /** 查询二级密码状态（不返回任何哈希信息） */
  async getSecondaryPasswordStatus(accountId) {
    try {
      const account = await dataStore.findOne('accounts', { 'account.id': accountId });
      if (!account) return { success: false, message: '账号不存在' };
      const sec = account.account?.security || {};
      const enabled = this.isSecondaryPasswordSet(account);
      return {
        success: true,
        enabled,
        corrupted: this.isSecondaryPasswordCorrupted(account),
        hasRecoveryCode: !!(sec.secondaryPasswordRecoverySalt && sec.secondaryPasswordRecoveryHash),
        hasPrimaryPassword: !!(sec.passwordSalt && sec.passwordHash),
        updatedAt: sec.secondaryPasswordSetAt || 0,
      };
    } catch (err) {
      logger.error('查询二级密码状态失败', { accountId, error: err.message });
      return { success: false, message: '查询失败' };
    }
  }

  /**
   * 设置 / 修改二级密码
   * - 首次设置：仅需 newPassword
   * - 已设置后修改：必须提供正确的 oldPassword
   * - 每次设置/修改都会生成新的恢复码，旧恢复码同时失效
   * @returns {{ success: boolean, recoveryCode?: string, ... }}
   */
  async setSecondaryPassword(accountId, newPassword, oldPassword = null) {
    try {
      const account = await dataStore.findOne('accounts', { 'account.id': accountId });
      if (!account) return { success: false, message: '账号不存在' };
      const sec = account.account?.security || {};
      const hasExisting = this.isSecondaryPasswordSet(account);

      if (this.isSecondaryPasswordCorrupted(account)) {
        return {
          success: false,
          code: 'SECONDARY_PASSWORD_CORRUPTED',
          message: '二级密码数据异常，请通过「忘记二级密码」使用恢复码或主密码重置',
        };
      }

      if (hasExisting) {
        if (!oldPassword) {
          return { success: false, code: 'SECONDARY_PASSWORD_REQUIRED', message: '请输入原二级密码' };
        }
        const oldIterations = Number(sec.secondaryPasswordIterations) || this.iterations;
        const valid = await this.verifyPasswordAsync(oldPassword, sec.secondaryPasswordSalt, sec.secondaryPasswordHash, oldIterations);
        if (!valid) {
          return { success: false, code: 'SECONDARY_PASSWORD_INVALID', message: '原二级密码错误' };
        }
      }

      if (!this.validatePassword(newPassword)) {
        return { success: false, message: '二级密码长度至少6位' };
      }
      if (hasExisting && oldPassword === newPassword) {
        return { success: false, message: '新二级密码不能与原二级密码相同' };
      }

      const { recoveryCode, now } = await this.writeNewSecondaryPassword(accountId, sec, newPassword);

      logger.info('二级密码已更新', { accountId });
      return {
        success: true,
        message: hasExisting ? '二级密码修改成功' : '二级密码设置成功',
        enabled: true,
        updatedAt: now,
        recoveryCode,
      };
    } catch (err) {
      logger.error('设置二级密码失败', { accountId, error: err.message });
      return { success: false, message: '设置失败，请稍后重试' };
    }
  }

  /**
   * 忘记二级密码：使用恢复码重置
   * @returns {{ success: boolean, recoveryCode?: string, ... }}
   */
  async recoverSecondaryPassword(accountId, recoveryCode, newPassword) {
    try {
      const account = await dataStore.findOne('accounts', { 'account.id': accountId });
      if (!account) return { success: false, message: '账号不存在' };
      const sec = account.account?.security || {};
      if (!this.isSecondaryPasswordSet(account)) {
        return { success: false, code: 'SECONDARY_PASSWORD_NOT_SET', message: '尚未设置二级密码' };
      }
      if (!sec.secondaryPasswordRecoverySalt || !sec.secondaryPasswordRecoveryHash) {
        return {
          success: false,
          code: 'RECOVERY_CODE_UNAVAILABLE',
          message: '该账号未保存恢复码，请改用主密码重置或联系管理员',
        };
      }
      const normalized = this.normalizeRecoveryCode(recoveryCode);
      if (normalized.length !== 12) {
        return { success: false, code: 'RECOVERY_CODE_INVALID', message: '恢复码格式不正确' };
      }
      const iterations = Number(sec.secondaryPasswordRecoveryIterations) || this.iterations;
      const valid = await this.verifyPasswordAsync(normalized, sec.secondaryPasswordRecoverySalt, sec.secondaryPasswordRecoveryHash, iterations);
      if (!valid) {
        return { success: false, code: 'RECOVERY_CODE_INVALID', message: '恢复码错误' };
      }
      if (!this.validatePassword(newPassword)) {
        return { success: false, message: '新二级密码长度至少6位' };
      }

      const result = await this.writeNewSecondaryPassword(accountId, sec, newPassword);
      logger.info('二级密码通过恢复码重置', { accountId });
      return {
        success: true,
        message: '二级密码已重置，请保存新的恢复码',
        enabled: true,
        updatedAt: result.now,
        recoveryCode: result.recoveryCode,
      };
    } catch (err) {
      logger.error('恢复码重置二级密码失败', { accountId, error: err.message });
      return { success: false, message: '重置失败，请稍后重试' };
    }
  }

  /**
   * 忘记二级密码：使用账号主密码重置（仅已设置主密码的账号可用）
   * @returns {{ success: boolean, recoveryCode?: string, ... }}
   */
  async resetSecondaryPasswordByPrimary(accountId, primaryPassword, newPassword) {
    try {
      const account = await dataStore.findOne('accounts', { 'account.id': accountId });
      if (!account) return { success: false, message: '账号不存在' };
      const sec = account.account?.security || {};
      if (!this.isSecondaryPasswordSet(account)) {
        return { success: false, code: 'SECONDARY_PASSWORD_NOT_SET', message: '尚未设置二级密码' };
      }
      if (!sec.passwordSalt || !sec.passwordHash) {
        return {
          success: false,
          code: 'PRIMARY_PASSWORD_NOT_SET',
          message: '该账号未设置主密码，请使用恢复码重置或联系管理员',
        };
      }
      if (!primaryPassword || typeof primaryPassword !== 'string') {
        return { success: false, code: 'PRIMARY_PASSWORD_REQUIRED', message: '请输入账号主密码' };
      }
      const primaryIterations = this.getPasswordIterations(sec);
      const valid = await this.verifyPasswordAsync(primaryPassword, sec.passwordSalt, sec.passwordHash, primaryIterations);
      if (!valid) {
        return { success: false, code: 'PRIMARY_PASSWORD_INVALID', message: '账号主密码错误' };
      }
      if (!this.validatePassword(newPassword)) {
        return { success: false, message: '新二级密码长度至少6位' };
      }

      const result = await this.writeNewSecondaryPassword(accountId, sec, newPassword);
      logger.info('二级密码通过主密码重置', { accountId });
      return {
        success: true,
        message: '二级密码已重置，请保存新的恢复码',
        enabled: true,
        updatedAt: result.now,
        recoveryCode: result.recoveryCode,
      };
    } catch (err) {
      logger.error('主密码重置二级密码失败', { accountId, error: err.message });
      return { success: false, message: '重置失败，请稍后重试' };
    }
  }

  /**
   * 校验二级密码（全局通用）
   * @returns {{ success: boolean, code?: string, message?: string }}
   */
  async verifySecondaryPassword(accountId, password) {
    try {
      const account = await dataStore.findOne('accounts', { 'account.id': accountId });
      if (!account) return { success: false, message: '账号不存在' };
      const sec = account.account?.security || {};
      if (!this.isSecondaryPasswordSet(account)) {
        return { success: false, code: 'SECONDARY_PASSWORD_NOT_SET', message: '尚未设置二级密码，请先设置' };
      }
      if (this.isSecondaryPasswordCorrupted(account)) {
        return {
          success: false,
          code: 'SECONDARY_PASSWORD_CORRUPTED',
          message: '二级密码数据异常，请使用恢复码或主密码重置',
        };
      }
      if (!password || typeof password !== 'string') {
        return { success: false, code: 'SECONDARY_PASSWORD_REQUIRED', message: '请输入二级密码' };
      }
      const iterations = Number(sec.secondaryPasswordIterations) || this.iterations;
      const valid = await this.verifyPasswordAsync(password, sec.secondaryPasswordSalt, sec.secondaryPasswordHash, iterations);
      if (!valid) {
        return { success: false, code: 'SECONDARY_PASSWORD_INVALID', message: '二级密码错误' };
      }
      return { success: true };
    } catch (err) {
      logger.error('校验二级密码失败', { accountId, error: err.message });
      return { success: false, message: '校验失败，请稍后重试' };
    }
  }

  // 验证用户名格式
  validateUsername(username) {
    if (!username || typeof username !== 'string') return false;
    if (username.length < config.validation.usernameMinLength || username.length > config.validation.usernameMaxLength) return false;
    return /^[a-zA-Z0-9_]+$/.test(username);
  }

  // 清理昵称：去掉 HTML 尖括号与控制字符并限制长度，避免存储型 XSS
  normalizeNickname(nickname, fallback = '玩家') {
    const raw = typeof nickname === 'string' ? nickname : '';
    const cleaned = raw
      .replace(/[<>]/g, '')
      .replace(/[\u0000-\u001F\u007F]/g, '')
      .trim()
      .slice(0, 32);
    return cleaned || fallback;
  }

  // 验证密码格式
  validatePassword(password) {
    if (!password || typeof password !== 'string') return false;
    return password.length >= config.validation.passwordMinLength;
  }

  // 获取所有账号列表（用于后台管理）
  async getAllAccounts(limit = config.validation.defaultAccountListLimit) {
    try {
      // 强制重新读取数据，确保获取最新状态
      const accounts = await dataStore.read('accounts');

      // 直接返回所有账号，不进行限制和反转，让调用方决定如何处理
      return accounts.map(acc => {
        const safeAcc = {
          ...acc,
          account: {
            ...acc.account,
            security: undefined
          }
        };
        safeAcc.lastLoginAt = safeAcc.account?.lastLogin;
        return safeAcc;
      });
    } catch (err) {
      logger.error('获取账号列表失败', { error: err.message });
      return [];
    }
  }

  // 管理员删除账号
  async deleteAccount(id) {
    try {
      const account = await dataStore.findOne('accounts', { 'account.id': id });
      if (!account) {
        return {
          success: false,
          message: '账号不存在'
        };
      }

      await dataStore.delete('accounts', { 'account.id': id });
      logger.info('账号被删除', { id, username: account.account?.username });

      return {
        success: true,
        message: '账号已删除'
      };
    } catch (err) {
      logger.error('删除账号失败', { id, error: err.message });
      return {
        success: false,
        message: '删除失败，请稍后重试'
      };
    }
  }

  // 管理员升级为管理员
  async upgradeToAdmin(accountId) {
    try {
      const account = await dataStore.findOne('accounts', { 'account.id': accountId });
      if (!account) {
        return {
          success: false,
          message: '账号不存在'
        };
      }

      if (account.account?.isAdmin) {
        return {
          success: false,
          message: '该账号已经是管理员'
        };
      }

      await dataStore.update('accounts', { 'account.id': accountId }, {
        'account.isAdmin': true,
        'account.updatedAt': Date.now()
      });

      logger.info('账号升级为管理员', { accountId, username: account.account?.username });
      return {
        success: true,
        message: '升级成功'
      };
    } catch (err) {
      logger.error('升级管理员失败', { accountId, error: err.message });
      return {
        success: false,
        message: '操作失败'
      };
    }
  }

  // 管理员重置密码
  async resetPasswordByAdmin(accountId, newPassword) {
    try {
      const account = await dataStore.findOne('accounts', { 'account.id': accountId });
      if (!account) {
        return {
          success: false,
          message: '账号不存在'
        };
      }

      if (!this.validatePassword(newPassword)) {
        return {
          success: false,
          message: '密码长度至少6位'
        };
      }

      const newSalt = this.generateSalt();
      const newHash = await this.hashPasswordAsync(newPassword, newSalt);

      await dataStore.update('accounts', { 'account.id': accountId }, {
        'account.security': {
          passwordSalt: newSalt,
          passwordHash: newHash,
          passwordIterations: this.iterations
        },
        'account.type': 'registered',
        'account.updatedAt': Date.now()
      });

      logger.info('管理员重置账号密码', { accountId, username: account.account?.username });
      return {
        success: true,
        message: '密码重置成功'
      };
    } catch (err) {
      logger.error('重置密码失败', { accountId, error: err.message });
      return {
        success: false,
        message: '操作失败'
      };
    }
  }

  // 管理员创建账号
  async createAdminAccount(username, password, nickname, isAdmin = false) {
    try {
      if (!this.validateUsername(username)) {
        return {
          success: false,
          message: '用户名格式不正确（3-20位字母数字下划线）'
        };
      }

      if (!this.validatePassword(password)) {
        return {
          success: false,
          message: '密码长度至少6位'
        };
      }

      const existing = await dataStore.findOne('accounts', { 'account.username': username });
      if (existing) {
        return {
          success: false,
          message: '用户名已存在'
        };
      }

      const salt = this.generateSalt();
      const hash = await this.hashPasswordAsync(password, salt);

      const accountData = {
        account: {
          id: this.generateId(),
          type: 'registered',
          username: username,
          nickname: this.normalizeNickname(nickname, username),
          security: {
            passwordSalt: salt,
            passwordHash: hash,
            passwordIterations: this.iterations
          },
          isAdmin: isAdmin,
          isBanned: false,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          profile: {
            level: 1,
            exp: 0
          },
          stats: {
            gameCount: 0,
            winCount: 0,
            loginCount: 0
          }
        }
      };

      await dataStore.insert('accounts', accountData);
      logger.info('管理员创建账号', { username, nickname, isAdmin });

      return {
        success: true,
        message: '账号创建成功',
        accountId: accountData.account.id
      };
    } catch (err) {
      logger.error('创建账号失败', { username, error: err.message });
      return {
        success: false,
        message: '操作失败'
      };
    }
  }

  // 管理员修改用户经验值
  async modifyUserExp(id, operation, amount) {
    try {
      const account = await dataStore.findOne('accounts', { 'account.id': id });
      if (!account) {
        return {
          success: false,
          message: '账号不存在'
        };
      }

      // 确保profile对象存在
      const profile = account.account?.profile || { exp: 0 };
      let exp = profile.exp || 0;

      switch (operation) {
        case 'add':
          exp = exp + amount;
          break;
        case 'subtract':
          exp = Math.max(0, exp - amount);
          break;
        case 'reset':
          exp = 0;
          break;
        case 'set':
          exp = Math.max(0, amount);
          break;
        default:
          return {
            success: false,
            message: '无效的操作类型'
          };
      }

      // 重新计算等级
      const { level } = this.calculateLevelAndExp(exp);

      // 保留原有profile属性，只更新exp和level
      const existingProfile = account.account?.profile || {};
      const updatedProfile = {
        ...existingProfile,
        exp: exp,
        level: level
      };

      await dataStore.update('accounts', { 'account.id': id }, { 'account.profile': updatedProfile, 'account.updatedAt': Date.now() });
      logger.info('管理员修改用户经验值', { id, operation, amount, oldExp: profile.exp, newExp: exp, newLevel: level });

      return {
        success: true,
        message: '经验值修改成功',
        oldExp: profile.exp,
        newExp: exp,
        level: level
      };
    } catch (err) {
      logger.error('修改用户经验值失败', { id, error: err.message });
      return {
        success: false,
        message: '修改失败，请稍后重试'
      };
    }
  }

  // 管理员添加用户成就
  async addUserAchievement(id, achievementId) {
    try {
      const account = await dataStore.findOne('accounts', { 'account.id': id });
      if (!account) {
        return {
          success: false,
          message: '账号不存在'
        };
      }

      // 兼容新旧格式：统一为语义化字符串 ID 数组
      const normalizedId = normalizeAchievementId(achievementId);
      if (!normalizedId) {
        return { success: false, message: '无效的成就 ID' };
      }
      let achievements = this._normalizeAchievements(account.achievements || []);
      if (achievements.includes(normalizedId)) {
        return {
          success: false,
          message: '该成就已解锁'
        };
      }

      achievements.push(normalizedId);
      await dataStore.update('accounts', { 'account.id': id }, { achievements, 'account.updatedAt': Date.now() });
      logger.info('管理员添加用户成就', { id, achievementId: normalizedId });

      return {
        success: true,
        message: '成就添加成功',
        achievementId: normalizedId
      };
    } catch (err) {
      logger.error('添加用户成就失败', { id, achievementId, error: err.message });
      return {
        success: false,
        message: '添加失败，请稍后重试'
      };
    }
  }

  // 将成就数据统一为语义化字符串 ID 数组（兼容历史数字 ID / 旧对象格式）
  _normalizeAchievements(achievements) {
    return normalizeAchievementList(achievements);
  }

  // 管理员移除用户成就
  async removeUserAchievement(id, achievementId) {
    try {
      const account = await dataStore.findOne('accounts', { 'account.id': id });
      if (!account) {
        return {
          success: false,
          message: '账号不存在'
        };
      }

      // 兼容新旧格式
      const normalizedId = normalizeAchievementId(achievementId);
      const achievements = this._normalizeAchievements(account.achievements || []);
      const index = achievements.indexOf(normalizedId);
      if (index === -1) {
        return {
          success: false,
          message: '该成就未解锁'
        };
      }

      achievements.splice(index, 1);
      await dataStore.update('accounts', { 'account.id': id }, { achievements, 'account.updatedAt': Date.now() });
      logger.info('管理员移除用户成就', { id, achievementId: normalizedId });

      return {
        success: true,
        message: '成就移除成功',
        achievementId: normalizedId
      };
    } catch (err) {
      logger.error('移除用户成就失败', { id, achievementId, error: err.message });
      return {
        success: false,
        message: '移除失败，请稍后重试'
      };
    }
  }

  // 管理员重置用户所有成就
  async resetUserAchievements(id) {
    try {
      const account = await dataStore.findOne('accounts', { 'account.id': id });
      if (!account) {
        return {
          success: false,
          message: '账号不存在'
        };
      }

      const oldAchievements = this._normalizeAchievements(account.achievements || []);
      await dataStore.update('accounts', { 'account.id': id }, { achievements: [], 'account.updatedAt': Date.now() });
      logger.info('管理员重置用户所有成就', { id, count: oldAchievements.length });

      return {
        success: true,
        message: '成就重置成功',
        removedAchievements: oldAchievements
      };
    } catch (err) {
      logger.error('重置用户成就失败', { id, error: err.message });
      return {
        success: false,
        message: '重置失败，请稍后重试'
      };
    }
  }

  // ========== 星钻货币系统 ==========

  // 货币名称配置
  static get CURRENCY_NAME() { return '星钻'; }
  static get CURRENCY_ICON() { return '💎'; }

  // 等级奖励配置
  getLevelRewards() {
    const milestones = config.levelRewards.milestones;
    const result = [];

    // 称号与徽章只挂在部分大等级上（纯展示，服务端暂未落库）
    const levelTitles = {
      10: '对弈达人',
      20: '棋坛高手',
      30: '棋坛精英',
      40: '传奇大师',
      50: '至尊棋圣'
    };

    const levelBadges = {
      20: 'level_20_reward',
      30: 'level_30_reward',
      50: 'level_50_reward'
    };

    for (const [levelStr, milestone] of Object.entries(milestones)) {
      const level = parseInt(levelStr);
      const rewards = [];
      const descParts = [];

      if (milestone.starCoins) {
        rewards.push({ type: 'currency', amount: milestone.starCoins });
        descParts.push(`${milestone.starCoins}💎`);
      }

      if (levelBadges[level]) {
        rewards.push({ type: 'badge', name: levelBadges[level] });
        descParts.push('限定徽章');
      }

      if (levelTitles[level]) {
        rewards.push({ type: 'title', name: levelTitles[level] });
        descParts.push(`称号"${levelTitles[level]}"`);
      }

      if (milestone.expPotions) {
        rewards.push({ type: 'item', id: 'item_exp_potion', count: milestone.expPotions });
        descParts.push(`🧪经验药水×${milestone.expPotions}`);
      }

      if (milestone.undoCards) {
        rewards.push({ type: 'item', id: 'item_undo', count: milestone.undoCards });
        descParts.push(`↩️悔棋卡×${milestone.undoCards}`);
      }

      if (milestone.doubleExpCards) {
        rewards.push({ type: 'item', id: 'item_double_exp', count: milestone.doubleExpCards });
        descParts.push(`✨双倍经验卡×${milestone.doubleExpCards}`);
      }

      if (milestone.hintCards) {
        rewards.push({ type: 'item', id: 'item_hint', count: milestone.hintCards });
        descParts.push(`💡提示卡×${milestone.hintCards}`);
      }

      if (milestone.tripleExpCards) {
        rewards.push({ type: 'item', id: 'item_triple_exp', count: milestone.tripleExpCards });
        descParts.push(`🌟三倍经验卡×${milestone.tripleExpCards}`);
      }

      if (milestone.luckyCharms) {
        rewards.push({ type: 'item', id: 'item_luck_boost', count: milestone.luckyCharms });
        descParts.push(`🍀幸运符×${milestone.luckyCharms}`);
      }

      if (milestone.levelUpTickets) {
        rewards.push({ type: 'item', id: 'item_level_up', count: milestone.levelUpTickets });
        descParts.push(`🚀等级直升券×${milestone.levelUpTickets}`);
      }

      if (milestone.vipDays) {
        const vipMultiplier = milestone.vipMultiplier || config.exp.vipDefaultMultiplier;
        rewards.push({ type: 'vip', days: milestone.vipDays, expBonus: vipMultiplier });
        descParts.push(`💎${milestone.vipDays}天月卡`);
      }

      result.push({
        level,
        rewards,
        description: '获得' + descParts.join(' + ')
      });
    }

    result.sort((a, b) => a.level - b.level);
    return result;
  }

  // 获取用户星钻余额
  async getCurrency(accountId) {
    try {
      const account = await dataStore.findOne('accounts', { 'account.id': accountId });
      const currency = account?.currency || { starCoins: 0 };
      return { success: true, balance: currency.starCoins || 0 };
    } catch (err) {
      logger.error('获取星钻余额失败', { accountId, error: err.message });
      return { success: true, balance: 0 };
    }
  }

  // 获取用户交易记录
  async getTransactionRecords(accountId) {
    try {
      const records = await dataStore.readOne('currencyTransactions', accountId);
      return records || { userId: accountId, transactions: [] };
    } catch (err) {
      logger.error('获取交易记录失败', { accountId, error: err.message });
      return { userId: accountId, transactions: [] };
    }
  }

  // 获取经验记录文件
  async getExpRecords(accountId) {
    try {
      const records = await dataStore.readOne('expTransactions', accountId);
      return records || { userId: accountId, transactions: [] };
    } catch (err) {
      logger.error('获取经验记录失败', { accountId, error: err.message });
      return { userId: accountId, transactions: [] };
    }
  }

  // 添加星钻（带交易记录）
  // gameType: 若交易来自对局（经验兑换），记录具体游戏类型
  async addCurrency(accountId, amount, reason, source = 'system', gameType = null) {
    try {
      if (amount <= 0) return { success: false, message: '数量必须大于0' };

      const account = await dataStore.findOne('accounts', { 'account.id': accountId });
      if (!account) return { success: false, message: '账号不存在' };

      // 更新余额
      const currency = account.currency || { starCoins: 0 };
      const newBalance = (currency.starCoins || 0) + amount;
      currency.starCoins = newBalance;
      await dataStore.update('accounts', { 'account.id': accountId }, { currency, 'account.updatedAt': Date.now() });

      // 添加交易记录到独立集合
      const transactionRecords = await this.getTransactionRecords(accountId);
      transactionRecords.transactions.push({
        id: Date.now().toString(36) + Math.random().toString(36).substr(2, config.security.randomIdSuffixLength),
        type: 'earn',
        amount,
        balance: newBalance,
        source,
        gameType,
        reason,
        timestamp: Date.now()
      });

      await dataStore.writeOne('currencyTransactions', accountId, transactionRecords);
      logger.info('添加星钻', { accountId, amount, reason, balance: newBalance });

      if (this.operationLogger) {
        this.operationLogger.getCurrencyAdd(accountId, account?.account?.nickname || account?.account?.username || '', amount, reason, { source });
      }

      return { success: true, balance: newBalance, added: amount };
    } catch (err) {
      logger.error('添加星钻失败', { accountId, error: err.message });
      return { success: false, message: '添加失败' };
    }
  }

  // 使用星钻（meta 可选：写入交易记录，如 itemId / dealKey）
  async useCurrency(accountId, amount, reason, meta = null) {
    try {
      if (amount <= 0) return { success: false, message: '数量必须大于0' };

      const account = await dataStore.findOne('accounts', { 'account.id': accountId });
      if (!account) return { success: false, message: '账号不存在' };

      const currency = account.currency || { starCoins: 0 };
      const currentBalance = currency.starCoins || 0;

      if (currentBalance < amount) {
        return { success: false, message: '星钻不足', balance: currentBalance };
      }

      const newBalance = currentBalance - amount;
      currency.starCoins = newBalance;
      await dataStore.update('accounts', { 'account.id': accountId }, { currency, 'account.updatedAt': Date.now() });

      // 添加交易记录到独立集合
      const transactionRecords = await this.getTransactionRecords(accountId);
      transactionRecords.transactions.push({
        ...(meta && typeof meta === 'object' ? meta : {}),
        id: Date.now().toString(36) + Math.random().toString(36).substr(2, config.security.randomIdSuffixLength),
        type: 'spend',
        amount,
        balance: newBalance,
        source: 'spend',
        reason,
        timestamp: Date.now()
      });

      await dataStore.writeOne('currencyTransactions', accountId, transactionRecords);
      logger.info('使用星钻', { accountId, amount, reason, balance: newBalance });

      if (this.operationLogger) {
        this.operationLogger.getCurrencySpend(accountId, account?.account?.nickname || account?.account?.username || '', amount, reason);
      }

      return { success: true, balance: newBalance, used: amount };
    } catch (err) {
      logger.error('使用星钻失败', { accountId, error: err.message });
      return { success: false, message: '使用失败' };
    }
  }

  // 读取兑换码配置（带 mtime 缓存，改文件后无需重启）
  _getRedeemConfig() {
    const filePath = path.join(__dirname, '..', 'config', 'redeemCodes.json');
    try {
      const stat = fs.statSync(filePath);
      if (this._redeemConfig && this._redeemConfig.mtime === stat.mtimeMs) {
        return this._redeemConfig.data;
      }
      const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      this._redeemConfig = { mtime: stat.mtimeMs, data };
      return data;
    } catch (err) {
      logger.warn('读取兑换码配置失败', { error: err.message });
      return { codes: {} };
    }
  }

  /**
   * 使用兑换码：校验有效期 / 每账号限用一次，发放星钻、经验、道具、抽奖券
   * @param {string} accountId
   * @param {string} rawCode
   */
  async redeemCode(accountId, rawCode) {
    const code = String(rawCode || '').trim().toUpperCase();
    if (!code) return { success: false, message: '请输入兑换码' };

    const entry = this._getRedeemConfig().codes?.[code];
    if (!entry || entry.enabled === false) {
      return { success: false, message: '兑换码无效或已过期' };
    }

    // 同一账号的兑换串行执行，避免连点重复发放
    const release = await dataStore.acquireLock(`redeem:${accountId}`);
    try {
      const account = await dataStore.findOne('accounts', { 'account.id': accountId });
      if (!account) return { success: false, message: '账号不存在' };

      const used = Array.isArray(account.account?.redeemedCodes) ? account.account.redeemedCodes : [];
      if (entry.oncePerAccount !== false && used.some((item) => item.code === code)) {
        return { success: false, message: '该兑换码已使用过' };
      }

      const rewards = entry.rewards || {};
      const coins = Math.max(0, Number(rewards.starCoins) || 0);
      const exp = Math.max(0, Number(rewards.exp) || 0);
      const tickets = Math.max(0, Number(rewards.tickets) || 0);
      const items = Object.entries(rewards.items || {})
        .map(([id, count]) => ({ id, count: Math.max(1, Number(count) || 1) }))
        .filter((item) => item.id);
      const categoryOf = (id) => {
        if (id.startsWith('frame_')) return 'frame';
        if (id.startsWith('avatar_')) return 'avatar';
        if (id.startsWith('skin_')) return 'skin';
        if (id.startsWith('bg_')) return 'background';
        if (id.startsWith('title_')) return 'title';
        return '';
      };
      const cosmetics = (Array.isArray(rewards.cosmetics) ? rewards.cosmetics : [])
        .map((id) => ({ id: String(id), category: categoryOf(String(id)) }))
        .filter((item) => item.category);

      const granted = [];
      if (coins > 0) granted.push(`💎${coins}`);
      if (exp > 0) granted.push(`经验${exp}`);
      if (tickets > 0) granted.push(`🎫${tickets}`);
      items.forEach((item) => granted.push(`${item.id}×${item.count}`));
      cosmetics.forEach((item) => granted.push(item.id));

      // 奖励统一通过邮件发放，由玩家自行领取
      const sent = await this.sendMail(accountId, {
        title: entry.mailTitle || `兑换码奖励：${entry.name || code}`,
        content: entry.mailContent || `兑换码 ${code} 兑换成功，奖励已通过邮件发放，请查收。`,
        starCoins: coins,
        exp,
        tickets,
        items,
        cosmetics,
        from: '兑换中心',
      });
      if (!sent || sent.success === false) {
        return { success: false, message: '奖励邮件发放失败，请稍后重试' };
      }

      await dataStore.update('accounts', { 'account.id': accountId }, {
        'account.redeemedCodes': [...used, { code, at: Date.now() }],
        'account.updatedAt': Date.now(),
      });

      logger.info('兑换码使用成功', { accountId, code, granted });
      return { success: true, granted, message: '兑换成功，奖励已发送到邮箱，请前往领取' };
    } catch (err) {
      logger.error('兑换码使用失败', { accountId, error: err.message });
      return { success: false, message: '兑换失败' };
    } finally {
      release();
    }
  }

  // 获取星钻交易记录
  async getCurrencyTransactions(accountId, limit = config.validation.defaultTransactionQueryLimit) {
    try {
      const [account, transactionRecords] = await Promise.all([
        dataStore.findOne('accounts', { 'account.id': accountId }),
        this.getTransactionRecords(accountId)
      ]);

      if (!account) return { success: false, message: '账号不存在', transactions: [] };

      const currency = account.currency || { starCoins: 0 };
      const transactions = (transactionRecords.transactions || []).slice(-limit).reverse();
      return { success: true, transactions, balance: currency.starCoins || 0 };
    } catch (err) {
      logger.error('获取星钻交易记录失败', { accountId, error: err.message });
      return { success: false, message: '获取失败', transactions: [] };
    }
  }

  // 获取经验记录
  async getExpTransactions(accountId, limit = config.exp.defaultQueryLimit) {
    try {
      const records = await this.getExpRecords(accountId);
      const transactions = (records.transactions || []).slice(-limit).reverse();
      return { success: true, transactions };
    } catch (err) {
      logger.error('获取经验记录失败', { accountId, error: err.message });
      return { success: false, message: '获取失败', transactions: [] };
    }
  }

  // 检查并领取等级奖励
  async checkLevelRewards(accountId) {
    try {
      const account = await dataStore.findOne('accounts', { 'account.id': accountId });
      if (!account) return { success: false, message: '账号不存在', rewards: [] };

      const currentLevel = account.account?.profile?.level || 1;
      const claimedRewards = account.claimedLevelRewards || [];
      const availableRewards = [];

      const levelRewards = this.getLevelRewards();
      for (const rewardConfig of levelRewards) {
        if (currentLevel >= rewardConfig.level && !claimedRewards.includes(rewardConfig.level)) {
          // 发放奖励
          for (const reward of rewardConfig.rewards) {
            if (reward.type === 'currency') {
              await this.addCurrency(accountId, reward.amount, `达到${rewardConfig.level}级奖励`, 'level_reward');
            } else if (reward.type === 'item') {
              await this.addItem(accountId, reward.id, reward.count);
            } else if (reward.type === 'vip') {
              await this.addVip(accountId, reward.days, reward.expBonus);
            }
            // title 和 badge 类型预留，未来可扩展
          }

          claimedRewards.push(rewardConfig.level);
          availableRewards.push(rewardConfig);
        }
      }

      if (availableRewards.length > 0) {
        await dataStore.update('accounts', { 'account.id': accountId }, {
          claimedLevelRewards: claimedRewards,
          'account.updatedAt': Date.now()
        });
        logger.info('发放等级奖励', { accountId, levels: availableRewards.map(r => r.level) });

        if (this.operationLogger) {
          const levels = availableRewards.map(r => r.level);
          this.operationLogger.log({
            userId: accountId,
            username: account?.account?.nickname || account?.account?.username || '',
            action: 'level_reward_claim',
            category: 'reward',
            targetName: `等级 ${levels.join(',')}`,
            details: { levels }
          });
        }
      }

      return { success: true, rewards: availableRewards, claimedLevels: claimedRewards };
    } catch (err) {
      logger.error('检查等级奖励失败', { accountId, error: err.message });
      return { success: false, message: '检查失败', rewards: [] };
    }
  }

  // 获取可领取的等级奖励列表
  async getAvailableLevelRewards(accountId) {
    try {
      const account = await dataStore.findOne('accounts', { 'account.id': accountId });
      if (!account) return { success: false, message: '账号不存在', rewards: [], claimedLevels: [] };

      const currentLevel = account.account?.profile?.level || 1;
      const claimedRewards = account.claimedLevelRewards || [];
      const levelRewards = this.getLevelRewards();
      const available = levelRewards.filter(r => currentLevel >= r.level && !claimedRewards.includes(r.level));
      const future = levelRewards.filter(r => currentLevel < r.level);

      return {
        success: true,
        available,
        future,
        claimedLevels: claimedRewards,
        totalClaimed: claimedRewards.length,
        // 完整档位表（含已领取的），供资料页一次画出全部里程碑：客户端不再自己维护一份奖励文案
        all: levelRewards.map(r => ({
          ...r,
          claimed: claimedRewards.includes(r.level),
          available: currentLevel >= r.level && !claimedRewards.includes(r.level)
        })),
        // 「小等级」（非 5 的倍数）每级固定发多少星钻：客户端画等级阶梯时标在小节点上
        perLevelCoins: config.exp.levelUpCoinReward,
        currentLevel
      };
    } catch (err) {
      logger.error('获取等级奖励列表失败', { accountId, error: err.message });
      return { success: false, message: '获取失败', rewards: [] };
    }
  }

  // ========== 批量更新账号数据（为新老账号添加货币字段） ==========

  // 为所有账号初始化货币字段（用于数据迁移）
  async initializeCurrencyForAllAccounts() {
    try {
      const accounts = await dataStore.read('accounts');
      let updated = 0;
      for (const account of accounts) {
        if (!account.currency) {
          account.currency = { starCoins: 0, transactions: [] };
          await dataStore.writeOne('accounts', account.account?.id || account.id, account);
          updated++;
        }
      }
      logger.info('初始化账号货币字段', { total: accounts.length, updated });
      return { success: true, total: accounts.length, updated };
    } catch (err) {
      logger.error('初始化货币字段失败', { error: err.message });
      return { success: false, message: '初始化失败' };
    }
  }

  // ========== 老玩家星钻补偿 ==========

  /**
   * 发放新手礼包 + 老玩家补偿（每种账号仅领取一次）
   * 固定部分（所有人）：
   *   - 新手礼包 500💎
   * 额外部分（老玩家，基于已有数据）：
   *   - 每10点经验补偿1星钻
   *   - 每级（从1级开始）补偿50星钻
   *   - 每个成就补偿50星钻
   *   - 每局游戏补偿5星钻
   *   - 每场胜利补偿10星钻
   */
  async compensateOldPlayers() {
    const BASE_BONUS = config.compensation.newPlayerGiftCoins;

    try {
      const accounts = await dataStore.read('accounts');
      const stats = { total: 0, compensated: 0, skipped: 0, totalCoins: 0, errors: [] };

      for (const account of accounts) {
        const accountId = account.account?.id || account.id;
        if (!accountId) continue;
        stats.total++;

        if (account.compensatedAt) {
          stats.skipped++;
          continue;
        }

        try {
          if (!account.currency) account.currency = { starCoins: 0 };

          const level = account.account?.profile?.level || 1;
          const totalExp = account.account?.profile?.exp || 0;
          const achievements = this._normalizeAchievements(account.achievements || []);
          const achievementCount = achievements.length;
          const playerStats = account.stats || {};
          const totalGames = playerStats.totalGames || 0;
          const totalWins = playerStats.totalWins || 0;

          // 老玩家额外部分
          const expComp = Math.max(0, Math.floor(totalExp / config.compensation.expToCoinRate));
          const levelComp = (level - 1) * config.compensation.perLevelCoins;
          const achieveComp = achievementCount * config.compensation.perAchievementCoins;
          const gameComp = totalGames * config.compensation.perGameCoins;
          const winComp = totalWins * config.compensation.perWinCoins;
          const veteranTotal = expComp + levelComp + achieveComp + gameComp + winComp;

          // 总发放 = 固定礼包 + 老玩家额外
          const total = BASE_BONUS + veteranTotal;

          // 发放星钻
          account.currency.starCoins = (account.currency.starCoins || 0) + total;
          account.compensatedAt = Date.now();
          account.compensationSummary = {
            baseBonus: BASE_BONUS,
            expComp, levelComp, achieveComp, achievementCount,
            gameComp, winComp, veteranTotal,
            total,
            oldLevel: level, oldExp: totalExp, oldGames: totalGames, oldWins: totalWins
          };
          await dataStore.writeOne('accounts', accountId, account);

          // 构建原因
          const parts = [`${BASE_BONUS}(新手礼包)`];
          if (expComp > 0) parts.push(`${expComp}(经验)`);
          if (levelComp > 0) parts.push(`${levelComp}(等级)`);
          if (achieveComp > 0) parts.push(`${achieveComp}(${achievementCount}个成就)`);
          if (gameComp > 0) parts.push(`${gameComp}(${totalGames}局)`);
          if (winComp > 0) parts.push(`${winComp}(${totalWins}胜)`);
          const reason = `新手礼包+老玩家补偿：${parts.join(' + ')}`;

          // 交易记录
          const records = await this.getTransactionRecords(accountId);
          records.transactions.push({
            id: Date.now().toString(36) + Math.random().toString(36).substr(2, config.security.randomIdSuffixLength),
            type: 'earn', amount: total, balance: account.currency.starCoins,
            source: 'compensation', reason, timestamp: Date.now()
          });
          // 等级奖励不自动发放：老玩家达到过的档位留在资料页「等级奖励」里等玩家自己领
          await dataStore.writeOne('currencyTransactions', accountId, records);

          stats.compensated++;
          stats.totalCoins += total;

          logger.info('新手礼包+补偿完成', { accountId, baseBonus: BASE_BONUS, veteranTotal, total, balance: account.currency.starCoins });
        } catch (err) {
          logger.error('补偿失败', { accountId, error: err.message });
          stats.errors.push({ accountId, error: err.message });
        }
      }

      logger.info('新手礼包+补偿统计', { total: stats.total, compensated: stats.compensated, skipped: stats.skipped, totalCoins: stats.totalCoins, errors: stats.errors.length });
      return { success: true, ...stats };
    } catch (err) {
      logger.error('新手礼包+补偿失败', { error: err.message });
      return { success: false, message: '领取失败', error: err.message };
    }
  }

  // ========== 内部辅助方法 ==========

  /**
   * 获取原始账号数据（包含完整字段，供内部使用）
   */
  async _getAccount(userId) {
    try {
      const account = await dataStore.findOne('accounts', { 'account.id': userId });
      return account || null;
    } catch (err) {
      logger.error('_getAccount 失败', { userId, error: err.message });
      return null;
    }
  }

  /**
   * 保存账号数据（供内部使用）
   */
  async _saveAccount(userId, account) {
    try {
      await dataStore.writeOne('accounts', userId, account);
      return true;
    } catch (err) {
      logger.error('_saveAccount 失败', { userId, error: err.message });
      return false;
    }
  }

  // ========== 邮件独立存储 ==========

  /**
   * 获取用户邮件（独立存储，不再放在账号数据里）
   */
  async _getMailStore(userId) {
    try {
      let store = await dataStore.readOne('mails', userId);

      // 检查账号里是否还有残留的 mails 字段，有则合并迁移并清理
      const account = await this._getAccount(userId);
      const hasOldMails = account && account.mails && Array.isArray(account.mails) && account.mails.length > 0;

      if (!store && hasOldMails) {
        store = { userId, mails: account.mails };
        await dataStore.writeOne('mails', userId, store);
        delete account.mails;
        await this._saveAccount(userId, account);
        logger.info('邮件数据已迁移到独立存储', { userId, mailCount: store.mails.length });
      } else if (store && hasOldMails) {
        // 独立文件已存在，把账号里的旧邮件合并进去（按 id 去重）
        const existingIds = new Set(store.mails.map(m => m.id));
        for (const oldMail of account.mails) {
          if (!existingIds.has(oldMail.id)) store.mails.push(oldMail);
        }
        await dataStore.writeOne('mails', userId, store);
        delete account.mails;
        await this._saveAccount(userId, account);
        logger.info('邮件数据已迁移到独立存储', { userId, mailCount: store.mails.length });
      } else if (account && account.mails !== undefined && !hasOldMails) {
        // 空数组，直接清理
        delete account.mails;
        await this._saveAccount(userId, account);
      }

      return store || { userId, mails: [] };
    } catch (err) {
      logger.error('获取邮件存储失败', { userId, error: err.message });
      return { userId, mails: [] };
    }
  }

  /**
   * 保存用户邮件到独立存储
   */
  async _saveMailStore(userId, store) {
    try {
      await dataStore.writeOne('mails', userId, store);
      return true;
    } catch (err) {
      logger.error('保存邮件存储失败', { userId, error: err.message });
      return false;
    }
  }

  // ========== 邮件有效期 / 领取条件 / 定时发送 ==========

  /** 规范化邮件领取条件 */
  _normalizeMailConditions(raw) {
    const c = raw && typeof raw === 'object' ? raw : {};
    const minGames = {};
    if (c.minGames && typeof c.minGames === 'object') {
      for (const [type, count] of Object.entries(c.minGames)) {
        const n = Math.max(0, parseInt(count, 10) || 0);
        if (n > 0) minGames[type] = n;
      }
    }
    return {
      minLevel: Math.max(0, parseInt(c.minLevel, 10) || 0),
      minTotalGames: Math.max(0, parseInt(c.minTotalGames, 10) || 0),
      minGames,
      achievements: Array.isArray(c.achievements)
        ? normalizeAchievementList(c.achievements).slice(0, 50)
        : []
    };
  }

  /** 邮件当前是否处于可领取时间区间 */
  _isMailInTimeWindow(mail, now = Date.now()) {
    if (mail.status && mail.status !== 'sent') return false;
    if (mail.revoked) return false;
    const validFrom = Number(mail.validFrom) || 0;
    const validUntil = Number(mail.validUntil) || 0;
    if (validFrom && now < validFrom) return false;
    if (validUntil && now > validUntil) return false;
    return true;
  }

  /** 检查账号是否满足邮件领取条件 */
  _checkMailConditions(account, conditions) {
    const c = this._normalizeMailConditions(conditions);
    const inner = account?.account || account || {};
    const level = Number(inner.profile?.level) || 1;
    const games = account?.games || {};
    const stats = account?.stats || {};
    const achievements = this._normalizeAchievements(account?.achievements || []);
    const missing = [];

    if (c.minLevel > 0 && level < c.minLevel) missing.push(`等级达到 Lv.${c.minLevel}`);
    if (c.minTotalGames > 0) {
      let totalGames = Number(stats.totalGames) || 0;
      if (!totalGames) {
        totalGames = Object.values(games).reduce((sum, g) => sum + (Number(g?.totalGames) || 0), 0);
      }
      if (totalGames < c.minTotalGames) missing.push(`累计对局 ${c.minTotalGames} 局`);
    }

    const gameNames = { gobang: '五子棋', go: '围棋', 'chinese-chess': '象棋', snake: '贪吃蛇', match3: '消消乐' };
    for (const [type, need] of Object.entries(c.minGames)) {
      const played = Number(games[type]?.totalGames) || 0;
      if (played < need) missing.push(`${gameNames[type] || type} ${need} 局`);
    }
    if (c.achievements.length > 0) {
      const owned = new Set(achievements.map(String));
      const lacking = c.achievements.filter(id => !owned.has(String(id)));
      if (lacking.length > 0) missing.push(`解锁 ${lacking.length} 项指定成就`);
    }

    return { ok: missing.length === 0, missing, conditions: c };
  }

  /** 读取待发送的定时邮件任务 */
  async _getScheduledMailJobs() {
    const jobs = await dataStore.read('mailScheduled');
    return Array.isArray(jobs) ? jobs : [];
  }

  /** 加入定时发送队列 */
  async scheduleMailJob({ target, mailData, scheduledAt, createdBy }) {
    const jobs = await this._getScheduledMailJobs();
    const job = {
      id: Date.now().toString(36) + Math.random().toString(36).substr(2, 6),
      target,
      mailData,
      scheduledAt: Number(scheduledAt) || 0,
      createdBy: createdBy || '',
      status: 'pending',
      createdAt: Date.now()
    };
    jobs.push(job);
    await dataStore.write('mailScheduled', jobs.slice(-500));
    logger.info('邮件已加入定时发送队列', { jobId: job.id, target, scheduledAt: job.scheduledAt });
    return { success: true, job };
  }

  /** 取消定时发送任务 */
  async cancelScheduledMailJob(jobId) {
    const jobs = await this._getScheduledMailJobs();
    const index = jobs.findIndex(job => job.id === jobId && job.status === 'pending');
    if (index < 0) return { success: false, message: '定时任务不存在或已完成' };
    jobs.splice(index, 1);
    await dataStore.write('mailScheduled', jobs);
    return { success: true, message: '定时任务已取消' };
  }

  /** 执行到期的定时邮件任务 */
  async runDueScheduledMails() {
    const jobs = await this._getScheduledMailJobs();
    if (!jobs.length) return { executed: 0 };
    const now = Date.now();
    let executed = 0;
    let changed = false;

    for (const job of jobs) {
      if (job.status !== 'pending' || job.scheduledAt > now) continue;
      changed = true;
      try {
        const mailData = { ...(job.mailData || {}), scheduledAt: job.scheduledAt, deliverTime: job.scheduledAt };
        if (job.target?.type === 'user' && job.target.userId) {
          await this.sendMail(job.target.userId, mailData);
        } else if (job.target?.type === 'users' && Array.isArray(job.target.userIds)) {
          await this.sendMailToUsers(job.target.userIds, mailData);
        } else if (job.target?.type === 'all') {
          await this.sendMailToAll(mailData);
        }
        job.status = 'sent';
        job.executedAt = now;
        executed += 1;
      } catch (err) {
        job.status = 'failed';
        job.error = err.message;
        job.executedAt = now;
        logger.error('定时邮件发送失败', { jobId: job.id, error: err.message });
      }
    }

    if (changed) await dataStore.write('mailScheduled', jobs.slice(-500));
    if (executed > 0) logger.info('定时邮件任务执行完成', { executed });
    return { executed };
  }

  /** 启动定时邮件调度（每 5 秒检查一次，保证定时邮件准时投递） */
  startMailScheduler() {
    if (this._mailSchedulerTimer) return;
    this._mailSchedulerTimer = setInterval(() => {
      this.runDueScheduledMails().catch(err => logger.error('定时邮件调度失败', { error: err.message }));
    }, 5000);
    this.runDueScheduledMails().catch(err => logger.error('定时邮件调度失败', { error: err.message }));
    logger.info('定时邮件调度已启动');
  }

  /** 管理员撤回未领取的邮件 */
  async revokeMail(userId, mailId) {
    try {
      const mailStore = await this._getMailStore(userId);
      const mail = (mailStore.mails || []).find(m => m.id === mailId);
      if (!mail) return { success: false, message: '邮件不存在' };
      if (mail.claimed) return { success: false, message: '邮件已被领取，无法撤回' };

      mail.revoked = true;
      mail.revokedAt = Date.now();
      await this._saveMailStore(userId, mailStore);

      if (this.io) {
        try { this.io.to(userId).emit('mail_removed', { mailId, reason: 'revoked' }); } catch (_) { /* ignore */ }
      }
      logger.info('管理员撤回邮件', { userId, mailId });
      return { success: true, message: '邮件已撤回' };
    } catch (err) {
      logger.error('撤回邮件失败', { userId, mailId, error: err.message });
      return { success: false, message: '撤回失败' };
    }
  }

  // ========== 消消乐逐关明细独立存储 ==========

  /**
   * 读取消消乐逐关明细（星表 { 关号: 星数 }）
   *
   * 逐关星数会随关卡数线性增长，混在账号文件里会让每一次账号写入
   * （登录、经验、邮件、聊天…）都把它一起序列化重写一遍，
   * 所以单独存成 data/match3/<userId>.json。
   * 老账号里残留的 games.match3.stars 会在首次读取时迁走、并从账号中删除。
   */
  async getMatch3Stars(userId) {
    try {
      const store = await dataStore.readOne('match3', userId);
      const account = await this._getAccount(userId);
      const legacy = account?.games?.match3?.stars;

      if (!legacy || typeof legacy !== 'object') {
        return store?.stars || {};
      }

      // 迁移：账号里的旧星表与独立文件按关取最高后合并
      const stars = { ...(store?.stars || {}) };
      for (const [level, count] of Object.entries(legacy)) {
        stars[level] = Math.max(stars[level] || 0, count || 0);
      }
      // 走 _patchMatch3Store 而不是整文件写：同一文件里还有局内暂存，不能被迁移顺手清掉
      await this._patchMatch3Store(userId, () => ({ stars }));
      delete account.games.match3.stars;
      await this._saveAccount(userId, account);
      logger.info('消消乐逐关星表已迁移到独立存储', { userId, levels: Object.keys(stars).length });
      return stars;
    } catch (err) {
      logger.error('读取消消乐逐关明细失败', { userId, error: err.message });
      return {};
    }
  }

  /**
   * 保存消消乐逐关明细（星表）
   * @param {string} userId 账号 ID
   * @param {object} stars { 关号: 星数 }
   */
  async saveMatch3Stars(userId, stars) {
    try {
      await this._patchMatch3Store(userId, () => ({ stars: stars || {} }));
      return true;
    } catch (err) {
      logger.error('保存消消乐逐关明细失败', { userId, error: err.message });
      return false;
    }
  }

  /**
   * 读改写「消消乐用户级数据文件」（data/match3/<用户ID>.json）
   *
   * 这个文件同时装两样东西：逐关星表 `stars` 与局内暂存 `sessions`。
   * 都不能整文件覆盖写——否则一方会把另一方抹掉，必须走这里在锁内合并。
   *
   * 传「变更函数」而不是算好的 patch：星表在结算时写，暂存在进层与每 15s 写，
   * 两边若在锁外先各自 read 再 patch，那份旧 `sessions` 仍会互相覆盖（丢星或丢暂存）；
   * 只有把取旧值也关进锁里，合并才真的基于最新内容。
   * @param {string} userId 账号 ID
   * @param {(store: object) => object} mutate 基于锁内的最新 store 返回要合并进去的字段
   */
  async _patchMatch3Store(userId, mutate) {
    // 锁键不能复用 writeOne 内部的 `match3:<id>`（同一把锁里再取会自锁），另开一把包住整个读改写
    const release = await dataStore.acquireLock(`match3:merge:${userId}`);
    try {
      const store = (await dataStore.readOne('match3', userId)) || {};
      const next = { ...store, ...mutate(store), userId };
      // writeOne 失败时返回 false 而不是抛错，这里必须显式转成异常，否则静默丢数据
      const ok = await dataStore.writeOne('match3', userId, next);
      if (!ok) throw new Error('写入消消乐用户级数据失败');
      return next;
    } finally {
      release();
    }
  }

  /**
   * 读取消消乐局内暂存（未结算的一局，按玩法分档）
   * @param {string} userId 账号 ID
   * @returns {Promise<object>} { endless?: object, endless3?: object, rogue?: object }
   */
  async getMatch3Sessions(userId) {
    try {
      const store = await dataStore.readOne('match3', userId);
      return store?.sessions || {};
    } catch (err) {
      logger.error('读取消消乐局内暂存失败', { userId, error: err.message });
      return {};
    }
  }

  /**
   * 保存某玩法的局内暂存（同一玩法只留最新一份，session 传 null 表示清除）
   * @param {string} userId 账号 ID
   * @param {string} variant 玩法 key（endless / endless3 / rogue）
   * @param {object|null} session
   */
  async saveMatch3Session(userId, variant, session) {
    try {
      // 合并必须在锁内基于最新 store 做：先在锁外读 sessions 再 patch，
      // 两个玩法（或两台设备）并发推暂存时，后写的那份会把先写的整块 sessions 覆盖掉
      await this._patchMatch3Store(userId, (store) => {
        const sessions = { ...(store.sessions || {}) };
        if (session) sessions[variant] = session;
        else delete sessions[variant];
        return { sessions };
      });
      return true;
    } catch (err) {
      logger.error('保存消消乐局内暂存失败', { userId, variant, error: err.message });
      return false;
    }
  }

  // ========== 肉鸽局外养成（精华 / 祝福等级 / 图鉴里程碑，开发方案 5.7） ==========

  /**
   * 肉鸽 meta 存档版本迁移（开发方案 4.7）
   *
   * 纯数据、幂等，是 _normalizeRogue 的前置步骤：
   * - 版本读取：saveVer ?? 旧别名 version ?? 1
   * - 旧档按迁移链升到 config.match3Rogue.saveVer（v1→v2 只是改名，结构无破坏）
   * - 高版本档（回滚场景）：不迁移、不报错，原样交归一化层（已知字段照常读、
   *   未知字段进 _ext，saveVer 保留档上的高版本号）
   * @returns {{data:object, future:boolean, ver:number, fresh:boolean}}
   */
  _migrateRogueMeta(saved) {
    const current = config.match3Rogue.saveVer || 1;
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
      return { data: {}, future: false, ver: current, fresh: true };
    }

    let ver = Math.floor(Number(saved.saveVer));
    if (!Number.isInteger(ver) || ver < 1) {
      const legacy = Math.floor(Number(saved.version));
      ver = Number.isInteger(legacy) && legacy >= 1 ? legacy : 1;
    }
    if (ver > current) return { data: saved, future: true, ver, fresh: false };

    // 迁移链：每步只增不改不删。v1→v2：version 改名 saveVer（旧字段不再写回，
    // 弃用已登记，读时 saveVer ?? version 兼容老档）
    const data = { ...saved };
    if (ver < 2) data.saveVer = 2;
    return { data, future: false, ver: current, fresh: false };
  }

  /**
   * 归一化肉鸽养成存档
   *
   * 存档刻意**记录得全**：除等级外还留了解锁时间、最近升级时间、该祝福累计被选次数，
   * 以及局数 / 最深层 / 累计花销等汇总。这些字段眼下的界面用不到，但往后做
   * 「最常用祝福」「首通纪念」这类功能时就不用再补数据了。
   * 等级按稀有度上限裁剪：将来调低上限或存档被改坏时，不会出现超过上限的等级。
   *
   * 先过版本迁移（_migrateRogueMeta），再白名单重建；不认识的顶层 key 收进
   * _ext 透传袋原样回写（开发方案 4.7 回滚保护）。
   */
  _normalizeRogue(saved) {
    const cfg = config.match3Rogue;
    const { data: src, future, ver } = this._migrateRogueMeta(saved);
    const num = (v, min, max) => Math.max(min, Math.min(max, Math.floor(Number(v) || 0)));
    const BIG = Number.MAX_SAFE_INTEGER;

    const perks = {};
    for (const [id, rarity] of Object.entries(cfg.perks)) {
      const raw = src.perks && src.perks[id];
      // 单祝福封顶（perkCaps，如极简主义受 4 色下限约束）优先于稀有度默认上限
      const cap = cfg.perkCaps?.[id] ?? cfg.rarities[rarity].maxLevel;
      const lv = num(raw?.lv, 0, cap);
      if (lv <= 0) continue;
      perks[id] = {
        lv,
        unlockedAt: num(raw?.unlockedAt, 0, BIG),
        upgradedAt: num(raw?.upgradedAt, 0, BIG),
        picks: num(raw?.picks, 0, BIG)
      };
    }
    // 初始解锁：unlockedAt 记 0 表示「开局赠送」，与后来花精华解锁的区分开
    for (const id of cfg.startingPerks) {
      if (!perks[id] && cfg.perks[id]) perks[id] = { lv: 1, unlockedAt: 0, upgradedAt: 0, picks: 0 };
    }

    // 共鸣树节点（跨轮常驻，不进三选一池）：与祝福分开存，形状一样但没有「开局赠送」这一说，
    // 也没有被选次数的概念（它在三选一里根本不出现）
    const buffs = {};
    for (const [id, def] of Object.entries(cfg.buffs)) {
      const raw = src.buffs && src.buffs[id];
      const lv = num(raw?.lv, 0, this._rogueBuffMaxLevel(def));
      if (lv <= 0) continue;
      buffs[id] = {
        lv,
        unlockedAt: num(raw?.unlockedAt, 0, BIG),
        upgradedAt: num(raw?.upgradedAt, 0, BIG)
      };
    }

    const s = src.stats && typeof src.stats === 'object' ? src.stats : {};
    const claimed = src.claimed && typeof src.claimed === 'object' ? src.claimed : {};

    // 角色战绩（开发方案 3.8）：只保留配置里还存在的角色 id，每项裁成非负整数；
    // 未知角色直接丢弃（不塞进 _ext，避免旧角色定义退役后越堆越多）
    const charStats = {};
    const charSrc = src.charStats && typeof src.charStats === 'object' ? src.charStats : {};
    for (const id of Object.keys(cfg.characters || {})) {
      const cs = charSrc[id];
      if (!cs || typeof cs !== 'object') continue;
      charStats[id] = {
        runs: num(cs.runs, 0, BIG),
        bestFloor: num(cs.bestFloor, 0, BIG),
        wins: num(cs.wins, 0, BIG)
      };
    }

    // 透传袋：保留已有 _ext，再把当前版本不认识的顶层 key 收进来
    // （version 是已登记弃用字段、_ck 是客户端本地缓存签名，都不进袋）
    const ext = src._ext && typeof src._ext === 'object' ? { ...src._ext } : {};
    for (const key of Object.keys(src)) {
      if (key === '_ext' || key === '_ck' || ROGUE_META_KNOWN_KEYS.has(key)) continue;
      ext[key] = src[key];
    }

    const out = {
      // 高版本档保留档上的版本号（不盖成当前），让下一个读到它的节点继续走回滚分支
      saveVer: future ? ver : cfg.saveVer,
      essence: num(src.essence, 0, BIG),
      essenceEarned: num(src.essenceEarned, 0, BIG),
      perks,
      buffs,
      // 只保留配置里还存在的里程碑 id：删掉的里程碑不该继续占着「已领取」
      claimed: Object.fromEntries(
        Object.entries(claimed).filter(([id]) => cfg.milestones.some((m) => m.id === id))
      ),
      stats: {
        runs: num(s.runs, 0, BIG),
        bestFloor: num(s.bestFloor, 0, BIG),
        totalCleared: num(s.totalCleared, 0, BIG),
        questsDone: num(s.questsDone, 0, BIG),
        picked: num(s.picked, 0, BIG),      // 累计拿过的祝福张数
        spent: num(s.spent, 0, BIG),        // 累计花掉的精华
        // 胜利闭环（开发方案 3.3）：通关次数 / 三个 Boss 的累计击败数（纯追加统计，不升 saveVer）
        wins: num(s.wins, 0, BIG),
        bossKills: num(s.bossKills, 0, BIG),
        // 进阶通关统计（开发方案 3.10）：通关过的**最高进阶**，供进阶类成就与榜单用；夹到配置上限
        bestAscWin: num(s.bestAscWin, 0, cfg.ascension?.max || 0),
        firstRunAt: num(s.firstRunAt, 0, BIG),
        lastRunAt: num(s.lastRunAt, 0, BIG)
      },
      // 角色战绩（开发方案 3.8）：per-角色 出战轮数 / 最深 / 通关数
      charStats,
      // 已解锁最高进阶（开发方案 3.10）：夹到 [0, 配置上限]，防改档跳到未开放的阶
      ascension: {
        max: num(src.ascension?.max, 0, cfg.ascension?.max || 0)
      },
      // 硬核模式独立统计与解锁标记（开发方案 3.9）：unlocked 由「通关 N 次」在结算时点亮
      hardcore: {
        unlocked: !!(src.hardcore?.unlocked),
        runs: num(src.hardcore?.runs, 0, BIG),
        bestFloor: num(src.hardcore?.bestFloor, 0, BIG),
        wins: num(src.hardcore?.wins, 0, BIG)
      }
    };
    if (Object.keys(ext).length > 0) out._ext = ext;
    return out;
  }

  /**
   * 读取肉鸽养成存档（未建过则返回初始形态：初始解锁三张 + 0 精华）
   * @param {string} userId 账号 ID
   */
  async getMatch3Rogue(userId) {
    try {
      const store = await dataStore.readOne('match3', userId);
      return this._normalizeRogue(store?.rogue);
    } catch (err) {
      logger.error('读取肉鸽局外养成失败', { userId, error: err.message });
      return this._normalizeRogue(null);
    }
  }

  /**
   * 读改写肉鸽养成存档
   *
   * 它与逐关星表、局内暂存在同一个文件里（data/match3/<用户ID>.json），
   * 所以必须走 _patchMatch3Store 在锁内合并——整文件覆盖写会把星表和暂存一起抹掉。
   * mutate 拿到的是「归一化后的最新存档」，直接改即可；写回的就是它。
   * @param {string} userId 账号 ID
   * @param {(rogue: object) => void} mutate
   * @returns {Promise<object>} 写回后的存档
   */
  async _patchMatch3Rogue(userId, mutate) {
    let out = null;
    await this._patchMatch3Store(userId, (store) => {
      out = this._normalizeRogue(store && store.rogue);
      mutate(out);
      return { rogue: out };
    });
    return out;
  }

  /**
   * 共鸣树节点的等级上限
   * - 机制节点（末端那颗，`kind: 'mechanic'`）一次性解锁：上限固定 1，稀有度只决定它多贵
   * - 数值节点：由稀有度决定
   * 与客户端 meta.js 的 maxLevelOf 同一口径，改一边必须同步改另一边。
   */
  _rogueBuffMaxLevel(def) {
    if (!def) return 0;
    if (def.kind === 'mechanic') return 1;
    return config.match3Rogue.rarities[def.rarity].maxLevel;
  }

  /** 某个机制节点是否已点亮（lv ≥ 1）。结算时判断「丰收闭环」等机制是否生效 */
  _rogueMechanicOn(rogue, id) {
    return Math.floor(rogue?.buffs?.[id]?.lv || 0) > 0;
  }

  /**
   * 局外增益在某份养成存档下实际生效的倍率（未解锁 = 1）
   *
   * 局外增益都是「比例类」（经验 / 精华倍率），所以这里只做 mult 一种曲线：
   * `base × (1 + per × (lv − 1))`，取两位小数——**必须与客户端 perks.js 的 valueAt 同口径**，
   * 否则界面预览与结算会差一点。未解锁按 1 而不是 lv1：它是纯增益，没买就没有。
   * @param {object} rogue 养成存档（_normalizeRogue 的形状）
   * @param {string} buffId 增益 id（见 config.match3Rogue.buffs）
   */
  rogueBuffMult(rogue, buffId) {
    const def = config.match3Rogue.buffs[buffId];
    const lv = Math.max(0, Math.floor(rogue?.buffs?.[buffId]?.lv || 0));
    if (!def || lv <= 0) return 1;
    return Math.round(def.base * (1 + (def.per || 0) * (lv - 1)) * 100) / 100;
  }

  /**
   * 进阶精华系数（开发方案 3.10，P6）：1 + per × 阶，封顶。
   * 与客户端 ascension.js 的 ascensionEssenceMult 同口径，改一边必须同步另一边。
   * 进阶 0 返回 1，与不打进阶时逐位一致。
   * @param {number} lv 进阶等级
   */
  rogueAscensionMult(lv) {
    const a = config.match3Rogue.ascension || {};
    const n = Math.max(0, Math.min(a.max || 0, Math.floor(Number(lv) || 0)));
    return Math.min(a.essenceMultCap || 1, 1 + (a.essenceMultPerLevel || 0) * n);
  }

  /**
   * 某角色是否已解锁（开发方案 3.8，P5）：unlock=null 默认开放；
   * `{ stat, value }` 看某项 stats 达标；`{ win }` 看通关次数达标。服务端权威。
   * 与客户端 characters.js 的 characterUnlocked 同口径，改一边必须同步另一边。
   */
  _rogueCharacterUnlocked(id, rogue) {
    const def = config.match3Rogue.characters?.[id];
    if (!def) return false;
    const unlock = def.unlock;
    if (!unlock) return true;
    const st = rogue?.stats || {};
    if (Number.isFinite(unlock.win)) return (st.wins || 0) >= unlock.win;
    if (unlock.stat) return (st[unlock.stat] || 0) >= (unlock.value || 0);
    return false;
  }

  /** 硬核模式是否已解锁（开发方案 3.9，P6）：通关 unlockWins 次后开放 */
  _rogueHardcoreUnlocked(rogue) {
    return (rogue?.stats?.wins || 0) >= (config.match3Rogue.hardcore?.unlockWins || 0);
  }

  /**
   * 结算发放精华 + 累计本轮统计（服务端主动发放，客户端不参与计算）
   *
   * 精华只按**到达层数**换算：肉鸽后期得分倍率能堆到几十倍，按分数结算会让
   * 「打深」与「堆分」两条路的收益差几个量级，层数最直观也最好控。
   * 再乘上局外增益「精华共鸣」（未解锁 ×1，与不买时逐位一致），
   * 机制节点「丰收闭环」再加一笔按层数的定额（未解锁 +0）——两处都得与客户端
   * meta.js 的 essenceForRun 保持同口径，否则结算页显示的数会与到账的对不上。
   *
   * 胜利闭环（开发方案 3.3）：win=true 额外发固定 winBonus；floor>30 的深渊段
   * 不走平方曲线（基础封在 30 层），只叠加调和衰减增量，最终受 maxEssencePerRun 封顶。
   * @param {string} userId 账号 ID
   * @param {object} run { floor, cleared, picks, questsDone, win, bossKills, endless, character, ascension, hardcore }
   * @returns {Promise<{rogue: object, gain: number}>} rogue 为写回后的存档，gain 为本轮发放数
   */
  async addRogueEssence(userId, run) {
    const cfg = config.match3Rogue;
    // 层数先截到上限：正常打不到（标定实测最深 44 层），只拦「层数报个大数」的异常上报
    const floor = Math.min(cfg.maxFloor, Math.max(0, Math.floor(run?.floor || 0)));
    // 兜底：通关标记只在到达第 30 层时生效（server.js 已做同一条校验，这里防内部调用方漏传）
    const win = run?.win === true && floor >= 30;
    const bossKills = Math.max(0, Math.min(3, Math.floor(run?.bossKills || 0)));
    const now = Date.now();
    let gain = 0;
    // 入口选择（开发方案 3.8–3.10）：请求携带的角色 / 进阶 / 硬核先落到锁外，真正的
    // 「是否已解锁」判定放到锁内（要读当前养成存档）；伪造未解锁的高阶 / 硬核只影响系数，
    // 会被夹回合法值，不影响层数等既有反刷分口径
    const reqCharacter = typeof run?.character === 'string' ? run.character : null;
    const reqAscension = Math.max(0, Math.floor(run?.ascension || 0));
    const reqHardcore = run?.hardcore === true;

    const rogue = await this._patchMatch3Rogue(userId, (r) => {
      // 角色：未知 id 或未解锁一律回落到默认角色（只记录，不改经济；防伪造角色统计）
      const charId = reqCharacter && this._rogueCharacterUnlocked(reqCharacter, r)
        ? reqCharacter
        : (cfg.defaultCharacter || 'sorcerer');
      // 进阶：夹到「已解锁最高进阶」与配置上限，防改包声称高阶骗精华系数
      const ascMax = Math.min(cfg.ascension?.max || 0, r.ascension?.max || 0);
      const ascension = Math.max(0, Math.min(ascMax, reqAscension));
      // 硬核：未解锁按非硬核处理（不发更高系数、不计入硬核统计）
      const hardcore = reqHardcore && this._rogueHardcoreUnlocked(r);

      // 基础层数在 30 层封口：深渊段再深也不进平方曲线
      const baseFloor = floor > 30 ? 30 : floor;
      const base = Math.floor((baseFloor * baseFloor) / cfg.essenceDivisor);
      // 线性底薪（与客户端 essenceForRun 同口径）：浅层平方曲线几乎为 0，补一个每层保底；
      // 不参与精华共鸣倍率，避免被结算增益放大成刷取点
      gain = Math.floor(base * this.rogueBuffMult(r, 'essenceboost'))
        + baseFloor * (cfg.depthEssencePerFloor || 0);
      if (this._rogueMechanicOn(r, 'harvest')) {
        gain += Math.floor(baseFloor * (cfg.mechanics?.harvest?.essencePerFloor || 0));
      }
      if (win) {
        gain += Math.max(0, Math.floor(cfg.winBonus || 0));
        // 深渊增量：第 k 层深渊（k=floor-30）给 round(abyssEssenceBase/k)，调和收敛
        if (floor > 30) {
          const abyssBase = Math.max(0, Number(cfg.abyssEssenceBase) || 0);
          for (let k = 1; k <= floor - 30; k += 1) gain += Math.round(abyssBase / k);
        }
      }
      // 进阶 / 硬核结算系数（开发方案 3.9 / 3.10）：越高阶 / 硬核奖励越高，上限由配置夹住。
      // 口径与客户端 meta.js 的 essenceForRun 一致（进阶取 rogueAscensionMult，硬核取 cfg.hardcore.essenceMult）
      gain = Math.floor(gain * this.rogueAscensionMult(ascension)
        * (hardcore ? (cfg.hardcore?.essenceMult || 1) : 1));
      gain = Math.max(0, Math.min(cfg.maxEssencePerRun, gain));
      r.essence += gain;
      r.essenceEarned += gain;
      r.stats.runs += 1;
      r.stats.bestFloor = Math.max(r.stats.bestFloor, floor);
      r.stats.totalCleared += Math.max(0, Math.floor(run?.cleared || 0));
      r.stats.questsDone += Math.max(0, Math.floor(run?.questsDone || 0));
      // 胜利闭环统计：通关次数与累计 Boss 击败数
      if (win) r.stats.wins = (r.stats.wins || 0) + 1;
      r.stats.bossKills = (r.stats.bossKills || 0) + bossKills;
      // 进阶通关统计（开发方案 3.10）：以**校验后的**进阶为准记录「通关过的最高进阶」
      // （伪造未解锁的高阶已在上面被夹回，成就与榜单口径同源）
      if (win) r.stats.bestAscWin = Math.max(r.stats.bestAscWin || 0, ascension);
      r.stats.firstRunAt = r.stats.firstRunAt || now;
      r.stats.lastRunAt = now;

      // 角色战绩（开发方案 3.8）：按（校验后的）角色累计场次 / 最深 / 通关数
      const cs = r.charStats[charId] || { runs: 0, bestFloor: 0, wins: 0 };
      cs.runs += 1;
      cs.bestFloor = Math.max(cs.bestFloor || 0, floor);
      if (win) cs.wins = (cs.wins || 0) + 1;
      r.charStats[charId] = cs;

      // 硬核独立统计（开发方案 3.9）：只在硬核轮里累计
      if (hardcore) {
        r.hardcore.runs = (r.hardcore.runs || 0) + 1;
        r.hardcore.bestFloor = Math.max(r.hardcore.bestFloor || 0, floor);
        if (win) r.hardcore.wins = (r.hardcore.wins || 0) + 1;
      }
      // 解锁点亮（服务端权威）：通关 unlockWins 次后开放硬核；
      // 在本轮选择的进阶「等于当前最高已解锁进阶」时通关，解锁下一阶（与客户端 ascensionUnlocked 同语义）
      r.hardcore.unlocked = (r.stats.wins || 0) >= (cfg.hardcore?.unlockWins || 0);
      if (win && ascension >= (r.ascension.max || 0)) {
        r.ascension.max = Math.min(cfg.ascension?.max || 0, (r.ascension.max || 0) + 1);
      }

      // 本轮选到的祝福计入累计统计。未解锁的不会被抽到，所以只累加存档里已有的条目；
      // 次数按 maxPicksPerRun 截断，避免异常上报把统计顶成大数（统计字段，不参与任何发放）
      let picked = 0;
      for (const [id, n] of Object.entries(run?.picks || {}).slice(0, cfg.maxPicksPerRun)) {
        const saved = r.perks[id];
        if (!saved) continue;
        const count = Math.max(0, Math.min(cfg.maxPicksPerRun, Math.floor(Number(n) || 0)));
        if (count <= 0) continue;
        saved.picks += count;
        picked += count;
      }
      r.stats.picked += picked;
    });
    return { rogue, gain };
  }

  /**
   * 解锁 / 升级一条养成项（祝福或共鸣树节点）
   *
   * 服务端权威：等级上限与价格都按 config.match3Rogue 现算，精华在锁内扣，
   * 客户端只发一个 id 过来，改本地存档改不动数据。
   * 祝福与共鸣树节点共用这一条路径——价格来自同一张稀有度表，只是 id 落在哪张表里就写回哪张表。
   * 共鸣树节点多一道**前置校验**（连线的可视化就是它）：前置没点亮的话，客户端会置灰，
   * 但改包一样能发请求，所以这里必须再拦一次。
   * @param {string} userId 账号 ID
   * @param {string} itemId 祝福 / 共鸣树节点 id
   * @returns {Promise<{ok:boolean, message?:string, cost?:number, lv?:number, kind?:string, scope?:string, rogue:object}>}
   */
  async upgradeRoguePerk(userId, itemId) {
    const cfg = config.match3Rogue;
    const isBuff = Object.prototype.hasOwnProperty.call(cfg.buffs, itemId);
    const buffDef = isBuff ? cfg.buffs[itemId] : null;
    const rarity = isBuff ? buffDef.rarity : cfg.perks[itemId];
    if (!rarity) return { ok: false, message: '没有这个养成项', rogue: null };
    const rar = cfg.rarities[rarity];
    // 单祝福封顶（perkCaps）优先于稀有度上限；共鸣树节点走各自的节点上限
    const maxLevel = isBuff
      ? this._rogueBuffMaxLevel(buffDef)
      : (cfg.perkCaps?.[itemId] ?? rar.maxLevel);
    const bag = isBuff ? 'buffs' : 'perks';

    let result = { ok: false, message: '操作失败' };
    const rogue = await this._patchMatch3Rogue(userId, (r) => {
      const cur = r[bag][itemId]?.lv || 0;
      // 共鸣树的连线即前置：只能沿着自己那条流派往下买
      if (isBuff) {
        const missing = (buffDef.requires || []).find((id) => (r.buffs[id]?.lv || 0) <= 0);
        if (missing) {
          result = { ok: false, message: `需要先点亮前置优势（${missing}）` };
          return;
        }
      }
      if (cur >= maxLevel) {
        result = { ok: false, message: '已经满级了' };
        return;
      }
      // 升到 cur+1 的费用：单祝福单级定价（perkCosts，如极简主义终极档 1000）优先，
      // 否则走稀有度「升级费 × 递增系数^(当前等级-1)」曲线
      const formulaCost = Math.round(rar.upgradeCost * rar.costGrowth ** (cur - 1));
      const cost = cur <= 0
        ? rar.unlockCost
        : (cfg.perkCosts?.[itemId]?.[cur + 1] ?? formulaCost);
      if (r.essence < cost) {
        result = { ok: false, message: `精华不足，还差 ${cost - r.essence}` };
        return;
      }
      const now = Date.now();
      r.essence -= cost;
      r.stats.spent += cost;
      // 祝福多一个 picks（累计被选次数）；共鸣树节点不在三选一里，没有这个字段
      const entry = r[bag][itemId]
        || (isBuff ? { lv: 0, unlockedAt: 0, upgradedAt: 0 } : { lv: 0, unlockedAt: 0, upgradedAt: 0, picks: 0 });
      entry.lv = cur + 1;
      if (cur <= 0) entry.unlockedAt = now;
      else entry.upgradedAt = now;
      r[bag][itemId] = entry;
      result = {
        ok: true, cost, lv: entry.lv, kind: cur <= 0 ? 'unlock' : 'upgrade',
        scope: isBuff ? 'buff' : 'perk'
      };
    });
    return { ...result, rogue };
  }

  /**
   * 领取图鉴收集里程碑（一次性）
   *
   * 达成条件由服务端按存档独立算一遍，不看客户端上报的进度，避免被伪造请求骗奖励。
   * 机制节点「丰收闭环」会把奖励翻倍（未解锁 ×1，与不买时逐位一致）——
   * 客户端 codex 的 milestoneReward 用同一份参数显示，两处必须一致。
   * @param {string} userId 账号 ID
   * @param {string} milestoneId 里程碑 id
   */
  async claimRogueMilestone(userId, milestoneId) {
    const cfg = config.match3Rogue;
    const def = cfg.milestones.find((m) => m.id === milestoneId);
    if (!def) return { ok: false, message: '没有这个里程碑', rogue: null };

    let result = { ok: false, message: '操作失败' };
    const rogue = await this._patchMatch3Rogue(userId, (r) => {
      if (r.claimed[def.id]) {
        result = { ok: false, message: '已经领过了' };
        return;
      }
      const mine = this._rogueMilestoneState(r).find((m) => m.id === def.id);
      if (!mine || !mine.done) {
        result = { ok: false, message: '还没达成' };
        return;
      }
      const mult = this._rogueMechanicOn(r, 'harvest')
        ? (cfg.mechanics?.harvest?.milestoneMult || 1)
        : 1;
      const reward = Math.floor(def.reward * mult);
      r.essence += reward;
      r.essenceEarned += reward;
      r.claimed[def.id] = Date.now();
      result = { ok: true, reward, name: def.name };
    });
    return { ...result, rogue };
  }

  /**
   * 一次性领取所有「已达成且未领取」的里程碑（图鉴的「一键领取」）
   *
   * 与单条领取共用同一套服务端判定和翻倍口径，只是把循环放进同一把存档锁里，
   * 避免客户端连发 N 个请求时重复读写存档。已领取 / 未达成的条目跳过。
   * @param {string} userId 账号 ID
   * @returns {Promise<{ok:boolean, message?:string, count?:number, reward?:number, rogue:object}>}
   */
  async claimRogueMilestones(userId) {
    const cfg = config.match3Rogue;
    let result = { ok: false, message: '没有可领取的里程碑' };
    const rogue = await this._patchMatch3Rogue(userId, (r) => {
      const states = this._rogueMilestoneState(r);
      const pending = states.filter((s) => s.done && !r.claimed[s.id]);
      if (pending.length === 0) return;
      const mult = this._rogueMechanicOn(r, 'harvest')
        ? (cfg.mechanics?.harvest?.milestoneMult || 1)
        : 1;
      let reward = 0;
      for (const state of pending) {
        const def = cfg.milestones.find((m) => m.id === state.id);
        if (!def) continue;
        const add = Math.floor(def.reward * mult);
        r.essence += add;
        r.essenceEarned += add;
        r.claimed[def.id] = Date.now();
        reward += add;
      }
      result = { ok: true, count: pending.length, reward };
    });
    return { ...result, rogue };
  }

  /**
   * 里程碑达成情况（服务端自己算，不信客户端）
   *
   * kind → 进度口径（与客户端 meta.js 的 milestoneState 必须一一对应）：
   * unlocked/maxed/all 看祝福收集度；buffs 看共鸣树点亮数；
   * chars/mastery 看角色解锁与熟练度；picks 看累计选取张数；
   * ascension 看通关过的最高进阶；runs/floor/quests/wins/boss 看累计战绩 stats。
   * @returns {Array<{id:string, need:number, have:number, done:boolean}>}
   */
  _rogueMilestoneState(rogue) {
    const cfg = config.match3Rogue;
    const ids = Object.keys(cfg.perks);
    const unlocked = ids.filter((id) => (rogue.perks[id]?.lv || 0) > 0).length;
    const maxed = ids.filter((id) => {
      const lv = rogue.perks[id]?.lv || 0;
      // 单祝福封顶（perkCaps，如极简主义）优先于稀有度上限，口径与客户端 poolProgress 一致
      const cap = cfg.perkCaps?.[id] ?? cfg.rarities[cfg.perks[id]].maxLevel;
      return lv >= cap;
    }).length;
    // 共鸣树点亮数（buffs 表在归一化时已裁成只含 lv>0 的条目，这里仍按 lv>0 数，稳妥）
    const buffsOn = Object.keys(cfg.buffs)
      .filter((id) => (rogue.buffs[id]?.lv || 0) > 0).length;
    // 角色与熟练度（与客户端 meta.js 的 milestoneState 同口径）：
    // chars 只看资格解锁；mastery 按每个角色出战轮数落在 cfg.masteryTiers 的档数累加
    const charIds = Object.keys(cfg.characters || {});
    const charsOn = charIds.filter((id) => this._rogueCharacterUnlocked(id, rogue)).length;
    const tiers = Array.isArray(cfg.masteryTiers) ? cfg.masteryTiers : [3, 8, 15];
    const mastery = charIds.reduce((sum, id) => {
      const runs = Math.max(0, Math.floor(rogue.charStats?.[id]?.runs || 0));
      return sum + tiers.filter((t) => runs >= t).length;
    }, 0);
    const st = rogue.stats || {};
    const haveOf = {
      unlocked,
      maxed,
      buffs: buffsOn,
      chars: charsOn,
      mastery,
      picks: st.picked || 0,
      ascension: st.bestAscWin || 0,
      runs: st.runs || 0,
      floor: st.bestFloor || 0,
      quests: st.questsDone || 0,
      wins: st.wins || 0,
      boss: st.bossKills || 0
    };
    return cfg.milestones.map((m) => {
      const have = m.kind === 'all' ? unlocked : (haveOf[m.kind] ?? 0);
      const need = m.kind === 'all' ? ids.length : m.need;
      return { id: m.id, need, have, done: have >= need };
    });
  }

  // ========== 背包独立存储 ==========

  /**
   * 获取用户背包（独立存储，不再放在账号数据里）
   */
  async _getInventoryStore(userId) {
    try {
      const store = await dataStore.readOne('inventories', userId);
      const MAX_ITEM_COUNT = 999999;

      // 已存在独立存储：以独立存储为唯一权威数据，账号里的 legacy inventory 只做清理，绝不再合并
      // （旧实现同时合并 legacy 与 store，且首次迁移直接引用 oldInv.items，造成共享引用加倍膨胀）
      if (store) {
        if (store.items) {
          let fixed = false;
          for (const [k, v] of Object.entries(store.items)) {
            if (typeof v === 'string') {
              delete store.items[k]; fixed = true;
              logger.warn('清理字符串类型的 item（可能是对象被当成 itemId）', { userId, itemId: k, value: v });
            } else if (typeof v !== 'number' || !Number.isFinite(v)) {
              delete store.items[k]; fixed = true;
              logger.warn('清理非法类型的 item', { userId, itemId: k, valueType: typeof v, value: v });
            } else if (!Number.isInteger(v)) {
              store.items[k] = Math.round(v); fixed = true;
              logger.warn('修复 float item count', { userId, itemId: k, old: v });
            } else if (v < 0 || v > MAX_ITEM_COUNT) {
              delete store.items[k]; fixed = true;
              logger.error('清理异常 item 数量（疑似历史加倍 bug 遗留）', { userId, itemId: k, value: v });
            }
          }
          for (const field of ['undoCount', 'hintCount']) {
            const v = Number(store[field]) || 0;
            if (!Number.isFinite(v) || v < 0 || v > MAX_ITEM_COUNT) {
              store[field] = 0;
              fixed = true;
              logger.error('清理异常次数（疑似历史加倍 bug 遗留）', { userId, field, value: store[field] });
            }
          }
          if (fixed) {
            await this._saveInventoryStore(userId, store);
          }
        }
        await this._cleanupLegacyInventory(userId);
        return store;
      }

      // 独立存储不存在：首次从账号 legacy 数据迁移（必须拷贝，禁止共享 items 引用）
      const account = await this._getAccount(userId);
      const oldInv = account?.inventory;
      const hasOldData = oldInv && (
        (oldInv.items && Object.keys(oldInv.items).length > 0) ||
        oldInv?.undoCount > 0 ||
        oldInv?.hintCount > 0
      );

      if (hasOldData) {
        const migrated = {
          userId,
          items: { ...(oldInv.items || {}) },
          undoCount: oldInv.undoCount || 0,
          hintCount: oldInv.hintCount || 0
        };
        for (const [k, v] of Object.entries(migrated.items)) {
          if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v > MAX_ITEM_COUNT) {
            delete migrated.items[k];
          }
        }
        await dataStore.writeOne('inventories', userId, migrated);
        await this._cleanupLegacyInventory(userId);
        logger.info('背包数据已迁移到独立存储', { userId, itemCount: Object.keys(migrated.items).length });
        return migrated;
      }

      await this._cleanupLegacyInventory(userId);
      return { userId, items: {}, undoCount: 0, hintCount: 0 };
    } catch (err) {
      logger.error('获取背包存储失败', { userId, error: err.message });
      return { userId, items: {}, undoCount: 0, hintCount: 0 };
    }
  }

  /** 清理账号文档中遗留的 inventory 字段（只删字段，不写回任何快照数据） */
  async _cleanupLegacyInventory(userId) {
    try {
      const account = await this._getAccount(userId);
      if (account && account.inventory !== undefined) {
        delete account.inventory;
        await this._saveAccount(userId, account);
      }
    } catch (err) {
      logger.warn('清理 legacy inventory 失败', { userId, error: err.message });
    }
  }

  /** 扣减背包直存次数（悔棋/提示），不触碰账号文档，避免把旧 inventory 快照写回 */
  async deductInventoryCount(userId, field, count = 1) {
    if (field !== 'undoCount' && field !== 'hintCount') return { success: false, remaining: 0 };
    const invStore = await this._getInventoryStore(userId);
    const current = Math.max(0, Math.floor(Number(invStore[field]) || 0));
    if (current < count) return { success: false, remaining: current };
    invStore[field] = current - count;
    await this._saveInventoryStore(userId, invStore);
    return { success: true, remaining: invStore[field] };
  }

  /**
   * 保存用户背包到独立存储
   */
  async _saveInventoryStore(userId, store) {
    try {
      await dataStore.writeOne('inventories', userId, store);
      return true;
    } catch (err) {
      logger.error('保存背包存储失败', { userId, error: err.message });
      return false;
    }
  }

  /**
   * 全量迁移邮件和背包数据到独立存储（服务器启动时调用一次）
   */
  static async migrateAll() {
    try {
      const accounts = await dataStore.read('accounts');
      if (!accounts || accounts.length === 0) {
        logger.info('无账号数据，跳过迁移');
        return { success: true, migratedAccounts: 0, mailCount: 0, inventoryItemCount: 0 };
      }

      let migratedAccounts = 0;
      let totalMailCount = 0;
      let totalInventoryItemCount = 0;

      for (const account of accounts) {
        const userId = account?.account?.id || account?.id;
        if (!userId) continue;

        let needsSave = false;

        // 只要账号里还有 mails 字段，就合并到独立文件并清理
        if (account.mails && Array.isArray(account.mails) && account.mails.length > 0) {
          let existingMailStore = null;
          try { existingMailStore = await dataStore.readOne('mails', userId); } catch (e) { /* 忽略 */ }

          const existingIds = new Set(
            existingMailStore && existingMailStore.mails
              ? existingMailStore.mails.map(m => m.id)
              : []
          );
          const merged = existingMailStore && existingMailStore.mails
            ? [...existingMailStore.mails]
            : [];

          for (const oldMail of account.mails) {
            if (!existingIds.has(oldMail.id)) merged.push(oldMail);
          }

          await dataStore.writeOne('mails', userId, { userId, mails: merged });
          delete account.mails;
          needsSave = true;
          totalMailCount += merged.length;
          logger.info('迁移邮件数据', { userId, mailCount: merged.length });
        } else if (account.mails !== undefined) {
          delete account.mails;
          needsSave = true;
        }

        // 只要账号里还有 inventory 字段，就合并到独立文件并清理
        if (account.inventory) {
          const oldInv = account.inventory;
          const hasData = (oldInv.items && Object.keys(oldInv.items).length > 0) ||
            oldInv?.undoCount > 0 || oldInv?.hintCount > 0;

          let existingInvStore = null;
          try { existingInvStore = await dataStore.readOne('inventories', userId); } catch (e) { /* 忽略 */ }

          // 已有独立存储时以其为唯一权威数据，legacy inventory 只清理，绝不再次合并（避免历史数据被重复累加）
          if (hasData && !existingInvStore) {
            const migratedItems = { ...(oldInv.items || {}) };
            await dataStore.writeOne('inventories', userId, {
              userId,
              items: migratedItems,
              undoCount: oldInv.undoCount || 0,
              hintCount: oldInv.hintCount || 0
            });
            const itemCount = Object.keys(migratedItems).length;
            totalInventoryItemCount += itemCount;
            logger.info('迁移背包数据', { userId, itemCount });
          }
          delete account.inventory;
          needsSave = true;
        }

        if (needsSave) {
          await dataStore.writeOne('accounts', userId, account);
          migratedAccounts++;
        }
      }

      logger.info('全量迁移完成', { migratedAccounts, totalMailCount, totalInventoryItemCount });
      return { success: true, migratedAccounts, mailCount: totalMailCount, inventoryItemCount: totalInventoryItemCount };
    } catch (err) {
      logger.error('全量迁移失败', { error: err.message, stack: err.stack });
      return { success: false, message: err.message };
    }
  }

  // ========== 背包系统 ==========

  /**
   * 获取用户背包
   */
  async getInventory(userId) {
    const invStore = await this._getInventoryStore(userId);
    const items = {};
    if (invStore.items) {
      for (const [id, val] of Object.entries(invStore.items)) {
        items[id] = Array.isArray(val) ? val.length : (Number(val) || 0);
      }
    }
    const inventory = {
      items,
      undoCount: invStore.undoCount || 0,
      hintCount: invStore.hintCount || 0
    };
    return { success: true, inventory };
  }

  /**
   * 背包视图（新版独立背包页）：补全名称 / 图标 / 分类 / 下架 / 可用性 + 生效中 buff
   * 不改存储结构，读取现有 invStore 与账号 activeBuffs
   */
  async getInventoryView(userId, shopManager = null) {
    const invStore = await this._getInventoryStore(userId);
    const account = await this._getAccount(userId);
    const rawItems = invStore.items || {};
    const entries = [];
    let totalCount = 0;

    for (const [id, val] of Object.entries(rawItems)) {
      const count = Array.isArray(val) ? val.length : (Number(val) || 0);
      if (count <= 0) continue;
      const cfg = shopManager ? shopManager.findItem(id) : null;
      const category = cfg?.category || 'unknown';
      const isPack = category === 'pack';
      const isPermanent = category === 'slot' || cfg?.type === 'permanent';
      const entry = {
        id,
        name: cfg?.name || id,
        description: cfg?.description || '',
        icon: cfg?.icon || (isPack ? '🎁' : '📦'),
        rarity: cfg?.rarity || 'common',
        category,
        type: cfg?.type || (isPack ? 'bundle' : 'item'),
        usable: cfg ? cfg.usable !== false : false,
        enabled: cfg ? cfg.enabled !== false : false,
        delisted: cfg ? cfg.enabled === false : true,
        count,
        group: isPack ? 'pack' : (isPermanent ? 'permanent' : 'consumable'),
        tags: Array.isArray(cfg?.tags) ? cfg.tags : [],
        slots: cfg?.slots || 0,
        effect: cfg?.effect || null,
        meta: Array.isArray(val)
          ? { lockedExp: val[0]?.lockedExp || 0, purchasedLevel: val[0]?.purchasedLevel || null }
          : null,
      };
      entries.push(entry);
      totalCount += count;
    }

    const buffs = [];
    const activeBuffs = account?.activeBuffs || {};
    const now = Date.now();
    [
      { key: 'doubleExp', id: 'doubleExp', name: '双倍经验', icon: '✨' },
      { key: 'tripleExp', id: 'tripleExp', name: '三倍经验', icon: '🌟' },
      { key: 'luckBoost', id: 'luckBoost', name: '幸运符', icon: '🍀' },
    ].forEach(b => {
      const expiresAt = Number(activeBuffs[b.key]) || 0;
      if (expiresAt > now) {
        buffs.push({ id: b.id, name: b.name, icon: b.icon, expiresAt, remainingMs: expiresAt - now });
      }
    });

    const counts = {};
    entries.forEach(e => { counts[e.id] = e.count; });
    return {
      success: true,
      items: entries,
      buffs,
      counts,
      totalCount,
      undoCount: invStore.undoCount || 0,
      hintCount: invStore.hintCount || 0,
    };
  }

  /**
   * 根据等级取动态价格系数（不同等级区间用不同系数）
   */
  getPriceRatio(level) {
    const lr = config.dynamicPricing.levelRatios;
    if (level <= lr.low.maxLevel) return lr.low.ratio;
    if (level <= lr.mid.maxLevel) return lr.mid.ratio;
    if (level <= lr.high.maxLevel) return lr.high.ratio;
    return lr.max.ratio;
  }

  /**
   * 计算某个商品的动态价格（根据用户当前等级）
   */
  getDynamicPrice(itemConfig, currentLevel) {
    if (!itemConfig?.dynamic) return itemConfig?.price || 0;
    const maxLevel = this.getMaxLevel();
    // 达到/超出最高等级时按上一级计算（防止价格回落）
    const calcLevel = Math.min(currentLevel, maxLevel - 1);
    const nextLevel = calcLevel + 1;
    const expNeeded = this.getExpForLevel(nextLevel);

    const maxRatio = itemConfig.maxRatio || config.dynamicPricing.maxRatio;
    const minRatio = itemConfig.minRatio || config.dynamicPricing.minRatio;
    const t = Math.min(1, (calcLevel - 1) / Math.max(1, maxLevel - 1));
    const power = itemConfig.ratioPower || config.dynamicPricing.curveExponent;
    const adjustedT = Math.pow(t, power);
    const ratio = maxRatio - (maxRatio - minRatio) * adjustedT;

    return Math.max(1, Math.floor(expNeeded * ratio));
  }

  /**
   * 获取某个道具的持有数量（兼容数字和数组两种存储格式）
   */
  _getItemCount(invStore, itemId) {
    const val = invStore?.items?.[itemId];
    if (val == null) return 0;
    if (Array.isArray(val)) return val.length;
    return Number(val) || 0;
  }

  /**
   * 添加道具（支持带 meta 信息的道具，meta 模式下用数组存储每个实例）
   */
  async addItem(userId, itemId, count = 1, meta = null, shopManager = null) {
    // 防御：count 必须是正整数，否则拒绝（避免把对象/浮点数/NaN 累加进 inventory）
    if (count == null || typeof count !== 'number' || !Number.isFinite(count) || !Number.isInteger(count) || count <= 0) {
      logger.error('addItem 收到非法 count', { userId, itemId, count, countType: typeof count });
      return { success: false, message: `非法道具数量: ${count}` };
    }
    if (typeof itemId !== 'string' || !itemId) {
      logger.error('addItem 收到非法 itemId', { userId, itemId });
      return { success: false, message: `非法道具 ID: ${itemId}` };
    }

    const invStore = await this._getInventoryStore(userId);
    if (!invStore.items) invStore.items = {};

    // 防御：如果已有值是 float（被之前的 bug 破坏过），round 回整数
    const existing = invStore.items[itemId];
    if (typeof existing === 'number' && !Number.isInteger(existing)) {
      logger.warn('修复 float count', { userId, itemId, old: existing });
      invStore.items[itemId] = Math.round(existing);
    }

    let hasMeta = meta != null;
    if (!hasMeta && shopManager) {
      const cfg = shopManager.findItem(itemId);
      if (cfg?.hasMeta) hasMeta = true;
    }

    if (hasMeta) {
      if (!Array.isArray(invStore.items[itemId])) {
        const existingCount = invStore.items[itemId] || 0;
        invStore.items[itemId] = [];
        for (let i = 0; i < existingCount; i++) {
          invStore.items[itemId].push({});
        }
      }
      for (let i = 0; i < count; i++) {
        invStore.items[itemId].push(meta || {});
      }
    } else {
      invStore.items[itemId] = (invStore.items[itemId] || 0) + count;
    }
    await this._saveInventoryStore(userId, invStore);
    return { success: true };
  }

  /**
   * 从背包中扣除道具（兼容数字和数组两种存储格式）
   */
  _consumeItem(invStore, itemId, count) {
    const val = invStore.items[itemId];
    if (Array.isArray(val)) {
      val.splice(0, count);
      if (val.length === 0) delete invStore.items[itemId];
    } else {
      invStore.items[itemId] = val - count;
      if (invStore.items[itemId] <= 0) delete invStore.items[itemId];
    }
  }

  /**
   * 使用道具（账号级锁：避免与购买 / 开包并发导致重复扣除或重复发放）
   */
  async useItem(userId, itemId, count = 1, shopManager = null) {
    const release = await dataStore.acquireLock(`shop:${userId}`);
    try {
      return await this._useItemLocked(userId, itemId, count, shopManager);
    } finally {
      release();
    }
  }

  async _useItemLocked(userId, itemId, count = 1, shopManager = null) {
    const invStore = await this._getInventoryStore(userId);
    const itemCount = this._getItemCount(invStore, itemId);
    if (itemCount < count) {
      return { success: false, message: '道具不足' };
    }

    // 如果是礼包类型，交由 shopManager 处理
    if (shopManager) {
      const itemInfo = shopManager.findItem(itemId);
      if (itemInfo && itemInfo.category === 'pack') {
        const openResult = await shopManager.openPack(userId, itemId, this);
        if (openResult.success) {
          this._consumeItem(invStore, itemId, count);
          await this._saveInventoryStore(userId, invStore);
          return { ...openResult };
        }
        return openResult;
      }

      // 如果是头像槽位类型物品，直接增加槽位
      if (itemInfo && itemInfo.category === 'slot') {
        const slotAdd = (itemInfo.slots || 1) * count;
        await this.addAvatarSlots(userId, slotAdd);
        this._consumeItem(invStore, itemId, count);
        await this._saveInventoryStore(userId, invStore);

        if (this.operationLogger) {
          this.operationLogger.getItemUse(userId, '', itemId, itemInfo.name || itemId, count, { message: `成功增加${slotAdd}个自定义头像槽位！` });
        }

        return { success: true, message: `成功增加${slotAdd}个自定义头像槽位！` };
      }
    }

    let result = { success: true };
    let expToAdd = 0;
    let eventLabel = '道具使用';
    const account = await this._getAccount(userId);

    switch (itemId) {
      case 'item_double_exp':
        if (!account) return { success: false, message: '账号不存在' };
        if (!account.activeBuffs) account.activeBuffs = {};
        const now = Date.now();
        const existingExpire = account.activeBuffs.doubleExp || now;
        account.activeBuffs.doubleExp = Math.max(existingExpire, now) + config.items.durations.doubleExp;
        result.message = '双倍经验卡已激活！1小时内经验翻倍';
        await this._saveAccount(userId, account);
        break;
      case 'item_luck_boost':
        if (!account) return { success: false, message: '账号不存在' };
        if (!account.activeBuffs) account.activeBuffs = {};
        const luckNow = Date.now();
        const existingLuckExpire = account.activeBuffs.luckBoost || luckNow;
        account.activeBuffs.luckBoost = Math.max(existingLuckExpire, luckNow) + config.items.durations.luckyCharm;
        result.message = '幸运符已激活！1小时内星钻奖励翻倍';
        await this._saveAccount(userId, account);
        break;
      case 'item_triple_exp':
        if (!account) return { success: false, message: '账号不存在' };
        if (!account.activeBuffs) account.activeBuffs = {};
        const tripleNow = Date.now();
        const existingTripleExpire = account.activeBuffs.tripleExp || tripleNow;
        account.activeBuffs.tripleExp = Math.max(existingTripleExpire, tripleNow) + config.items.durations.tripleExp;
        result.message = '三倍经验卡已激活！1小时内经验三倍';
        await this._saveAccount(userId, account);
        break;
      case 'item_exp_potion':
        expToAdd = config.items.effects.expPotion * count;
        eventLabel = '经验药水';
        result.message = `使用成功！获得${expToAdd}经验值`;
        break;
      case 'item_level_up':
        if (!account) return { success: false, message: '账号不存在' };
        const lvUpCurrentLevel = account.account?.profile?.level || 1;
        const lvUpTargetLevel = lvUpCurrentLevel + count;
        let lvUpExp = 0;
        for (let l = lvUpCurrentLevel + 1; l <= lvUpTargetLevel; l++) {
          lvUpExp += this.getExpForLevel(l);
        }
        expToAdd = lvUpExp;
        eventLabel = '等级直升券';
        result.message = `使用成功！等级从${lvUpCurrentLevel}提升到${lvUpTargetLevel}`;
        break;
      case 'item_exp_pack':
        if (!account) return { success: false, message: '账号不存在' };
        // 遍历选中的 count 个实例，累加锁定的经验值
        let lockedTotal = 0;
        const instArr = invStore.items[itemId];
        if (Array.isArray(instArr)) {
          for (let i = 0; i < count && i < instArr.length; i++) {
            lockedTotal += instArr[i]?.lockedExp || 0;
          }
        } else {
          // 老数据（数字形式）：按当前等级换算
          const lv = account.account?.profile?.level || 1;
          lockedTotal = this.getExpForLevel(lv + 1) * count;
        }
        expToAdd = lockedTotal;
        eventLabel = '等级经验包';
        result.message = `使用成功！获得${expToAdd}经验值`;
        break;
      case 'item_reward_exp':
        expToAdd = config.items.effects.expPackage * count;
        eventLabel = '奖励经验包';
        result.message = `使用成功！获得${expToAdd}经验值`;
        break;
      case 'item_undo':
        if (!invStore.undoCount) invStore.undoCount = 0;
        invStore.undoCount += config.items.effects.undoCard * count;
        result.message = `使用成功！获得${config.items.effects.undoCard * count}次悔棋次数`;
        break;
      case 'item_hint':
        if (!invStore.hintCount) invStore.hintCount = 0;
        invStore.hintCount += config.items.effects.hintCard * count;
        result.message = `使用成功！获得${config.items.effects.hintCard * count}次提示次数`;
        break;
      default:
        break;
    }

    // 处理经验添加、星钻奖励、经验记录
    if (expToAdd > 0) {
      if (!account) return { success: false, message: '账号不存在' };
      if (!account.account) account.account = {};
      if (!account.account.profile) account.account.profile = {};

      const oldLevel = account.account.profile.level || 1;
      const oldExp = account.account.profile.exp || 0;
      const newTotalExp = oldExp + expToAdd;

      const { level: calculatedLevel } = this.calculateLevelAndExp(newTotalExp);
      account.account.profile.exp = newTotalExp;
      account.account.profile.level = calculatedLevel;
      const newLevel = calculatedLevel;

      // 道具经验不再折算星钻：避免「星钻 → 经验药水 → 经验 → 星钻」套利闭环
      // 仅对局结算经验走 exp_reward 返币

      if (newLevel > oldLevel) {
        const levelUpCurrency = (newLevel - oldLevel) * config.exp.levelUpCoinReward;
        await this.addCurrency(userId, levelUpCurrency, `从${oldLevel}级升到${newLevel}级奖励`, 'level_up');
      }
      // 等级奖励不自动发放：升级只解锁，玩家自己到资料页「等级奖励」里领（见 checkLevelRewards）

      try {
        const expRecords = await this.getExpRecords(userId);
        expRecords.transactions.push({
          id: Date.now().toString(36) + Math.random().toString(36).substr(2, config.security.randomIdSuffixLength),
          baseExp: expToAdd,
          bonusExp: 0,
          finalExp: expToAdd,
          levelMult: 1,
          source: 'item_use',
          eventLabel: eventLabel,
          oldLevel: oldLevel,
          newLevel: newLevel,
          totalExp: account.account.profile.exp,
          timestamp: Date.now()
        });
        await dataStore.writeOne('expTransactions', userId, expRecords);
      } catch (recErr) {
        logger.warn('记录经验变动失败', { userId, error: recErr.message });
      }

      await this._saveAccount(userId, account);
    }

    // 扣除道具
    this._consumeItem(invStore, itemId, count);

    await this._saveInventoryStore(userId, invStore);

    if (result.success && this.operationLogger) {
      let itemName = itemId;
      if (shopManager) {
        const itemInfo = shopManager.findItem(itemId);
        itemName = itemInfo?.name || itemId;
      }
      const logDetails = {
        message: result.message,
        expGained: expToAdd > 0 ? expToAdd : undefined
      };
      this.operationLogger.getItemUse(userId, account?.account?.nickname || account?.account?.username || '', itemId, itemName, count, logDetails);
    }

    return result;
  }

  // ========== 外观系统 ==========

  /**
   * 获取用户外观
   */
  /** 会员是否生效 */
  _vipActive(account) {
    return (account?.vip?.expireAt || 0) > Date.now();
  }

  /**
   * 是否可使用某个 VIP 限定外观
   * - vipOnly 且会员未生效 → 不可用
   * - vipTier 限定档位（如 vip_year）→ 需对应档位
   */
  _canUseVipCosmetic(account, item) {
    if (!item?.vipOnly) return true;
    if (!this._vipActive(account)) return false;
    if (item.vipTier === 'vip_year') return account.vip?.type === 'vip_year';
    if (item.vipTier === 'vip_season') return ['vip_season', 'vip_year'].includes(account.vip?.type);
    return true;
  }

  /**
   * 计算称号等外观的解锁进度（服务端权威）
   * unlock: { type, value, label }
   * 支持类型：level / pvpWins / cosmetics / balance / match3Level / achievements / vip
   */
  _cosmeticUnlockState(account, unlock) {
    if (!unlock || !unlock.type) {
      return { type: null, target: 0, progress: 0, unlocked: true, label: '' };
    }
    const games = account?.games || {};
    const owned = account?.cosmetics?.owned || {};
    let progress = 0;
    switch (unlock.type) {
      case 'level':
        progress = account?.account?.profile?.level || 1;
        break;
      case 'pvpWins':
        progress = Object.values(games).reduce((sum, g) => sum + (Number(g?.wins) || 0), 0);
        break;
      case 'totalGames':
        progress = Object.values(games).reduce((sum, g) => sum + (Number(g?.totalGames) || 0), 0);
        break;
      case 'maxStreak':
        progress = Object.values(games).reduce((best, g) => Math.max(best, Number(g?.maxStreak) || 0), 0);
        break;
      case 'cosmetics':
        progress = ['frames', 'avatars', 'customAvatars', 'skins', 'backgrounds', 'titles']
          .reduce((sum, key) => sum + (Array.isArray(owned[key]) ? owned[key].length : 0), 0);
        break;
      case 'balance':
        progress = account?.currency?.starCoins || 0;
        break;
      case 'match3Level':
        progress = games?.match3?.maxLevel || 0;
        break;
      case 'match3Stars':
        progress = games?.match3?.totalStars || 0;
        break;
      case 'achievements':
        progress = this._normalizeAchievements(account?.achievements || []).length;
        break;
      case 'vip':
        progress = this._vipActive(account) ? 1 : 0;
        break;
      default:
        return { type: unlock.type, target: 0, progress: 0, unlocked: true, label: unlock.label || '' };
    }
    const target = Number(unlock.value) || 0;
    const unlocked = unlock.type === 'vip' ? progress >= 1 : progress >= target;
    return { type: unlock.type, target, progress, unlocked, label: unlock.label || '' };
  }

  /** 对外：查询某个外观（称号）当前解锁状态 */
  async getCosmeticUnlockState(userId, item) {
    const account = await this._getAccount(userId);
    return this._cosmeticUnlockState(account, item?.unlock);
  }

  async getCosmetics(userId) {
    const account = await this._getAccount(userId);
    const cosmetics = account?.cosmetics || {
      slots: 0,
      owned: { frames: [], avatars: [], customAvatars: [], skins: [], backgrounds: [], titles: [] },
      equipped: { frame: null, avatar: null, avatarCustom: null, skin: null, background: null, title: null }
    };
    if (cosmetics.slots === undefined || cosmetics.slots === null) cosmetics.slots = 0;
    if (!cosmetics.owned.avatars) cosmetics.owned.avatars = [];
    if (!cosmetics.owned.customAvatars) cosmetics.owned.customAvatars = [];
    ['frames', 'skins', 'backgrounds', 'titles'].forEach((key) => {
      if (!Array.isArray(cosmetics.owned[key])) cosmetics.owned[key] = [];
    });
    // 确保用户有默认头像和默认头像框
    if (!cosmetics.owned.avatars.includes('avatar_default')) cosmetics.owned.avatars.push('avatar_default');
    if (!cosmetics.owned.frames.includes('frame_default')) cosmetics.owned.frames.push('frame_default');
    // 如果没有装备任何头像，装备默认头像
    if (!cosmetics.equipped.avatar && !cosmetics.equipped.avatarCustom) cosmetics.equipped.avatar = 'avatar_default';
    // 如果没有装备任何头像框，装备默认头像框
    if (!cosmetics.equipped.frame) cosmetics.equipped.frame = 'frame_default';

    // VIP 限定外观：会员生效时自动拥有，失效时从返回结果中移除并卸下
    const cosmeticCfg = this._getShopConfig('cosmetics.json') || {};
    const bucketEq = { frames: 'frame', skins: 'skin', backgrounds: 'background', titles: 'title' };
    Object.entries(bucketEq).forEach(([bucket, eqKey]) => {
      const cfgBucket = cosmeticCfg[bucket] || {};
      const vipIds = new Set(Object.values(cfgBucket).filter((i) => i.vipOnly).map((i) => i.id));
      if (vipIds.size === 0) return;
      const usableIds = new Set(Object.values(cfgBucket)
        .filter((i) => i.vipOnly && this._canUseVipCosmetic(account, i))
        .map((i) => i.id));
      // 免费 VIP 外观自动拥有；付费限定外观需走购买流程
      const grantIds = new Set(Object.values(cfgBucket)
        .filter((i) => i.vipOnly && !(Number(i.price) > 0) && this._canUseVipCosmetic(account, i))
        .map((i) => i.id));
      grantIds.forEach((id) => {
        if (!cosmetics.owned[bucket].includes(id)) cosmetics.owned[bucket].push(id);
      });
      cosmetics.owned[bucket] = cosmetics.owned[bucket].filter((id) => !vipIds.has(id) || usableIds.has(id));
      if (vipIds.has(cosmetics.equipped[eqKey]) && !usableIds.has(cosmetics.equipped[eqKey])) {
        cosmetics.equipped[eqKey] = bucket === 'frames' ? 'frame_default' : null;
      }
    });

    // 条件称号：达成条件后自动免费获得，同时把当前进度返回给客户端展示
    const unlocks = {};
    if (account) {
      if (!account.cosmetics) account.cosmetics = cosmetics;
      let unlockChanged = false;
      Object.values(cosmeticCfg.titles || {}).forEach((item) => {
        if (!item.unlock) return;
        const state = this._cosmeticUnlockState(account, item.unlock);
        // VIP 限定称号以会员可用性为准（含档位要求）
        if (item.vipOnly) {
          const usable = this._canUseVipCosmetic(account, item);
          unlocks[item.id] = { ...state, unlocked: usable, progress: usable ? 1 : 0, target: 1 };
          return;
        }
        unlocks[item.id] = state;
        if (state.unlocked && !cosmetics.owned.titles.includes(item.id)) {
          cosmetics.owned.titles.push(item.id);
          unlockChanged = true;
        }
      });
      if (unlockChanged) await this._saveAccount(userId, account);
    }

    return { success: true, cosmetics, unlocks };
  }

  /**
   * 添加外观
   */
  async addCosmetic(userId, category, cosmeticId) {
    const account = await this._getAccount(userId);
    if (!account) {
      return { success: false, message: '账号不存在' };
    }
    if (!account.cosmetics) {
      account.cosmetics = {
        owned: { frames: [], avatars: [], customAvatars: [], skins: [], backgrounds: [], titles: [] },
        equipped: { frame: null, avatar: null, avatarCustom: null, skin: null, background: null, title: null }
      };
    }
    if (!account.cosmetics.owned.avatars) account.cosmetics.owned.avatars = [];
    if (!account.cosmetics.owned.customAvatars) account.cosmetics.owned.customAvatars = [];
    ['frames', 'skins', 'backgrounds', 'titles'].forEach((key) => {
      if (!Array.isArray(account.cosmetics.owned[key])) account.cosmetics.owned[key] = [];
    });

    const categoryMap = {
      frame: 'frames',
      avatar: 'avatars',
      skin: 'skins',
      background: 'backgrounds',
      title: 'titles'
    };
    const ownedKey = categoryMap[category];

    if (!ownedKey) {
      return { success: false, message: '类型错误' };
    }

    if (!account.cosmetics.owned[ownedKey].includes(cosmeticId)) {
      account.cosmetics.owned[ownedKey].push(cosmeticId);
    }

    await this._saveAccount(userId, account);
    return { success: true };
  }

  /**
   * 装备外观
   */
  async equipCosmetic(userId, category, cosmeticId) {
    const account = await this._getAccount(userId);
    if (!account) {
      return { success: false, message: '账号不存在' };
    }
    if (!account.cosmetics) {
      account.cosmetics = {
        owned: { frames: [], avatars: [], customAvatars: [], skins: [], backgrounds: [], titles: [] },
        equipped: { frame: null, avatar: null, avatarCustom: null, skin: null, background: null, title: null }
      };
    }
    if (!account.cosmetics.owned.avatars) account.cosmetics.owned.avatars = [];
    if (!account.cosmetics.owned.customAvatars) account.cosmetics.owned.customAvatars = [];
    ['frames', 'skins', 'backgrounds', 'titles'].forEach((key) => {
      if (!Array.isArray(account.cosmetics.owned[key])) account.cosmetics.owned[key] = [];
    });

    if (category === 'avatar') {
      if (cosmeticId === 'custom') {
        if (!account.cosmetics.equipped.avatarCustom) {
          return { success: false, message: '请先上传自定义头像' };
        }
        account.cosmetics.equipped.avatar = null;
      } else {
        if (!account.cosmetics.owned.avatars.includes(cosmeticId) && cosmeticId !== 'avatar_default') {
          return { success: false, message: '未拥有该外观' };
        }
        account.cosmetics.equipped.avatarCustom = null;
        account.cosmetics.equipped.avatar = cosmeticId;
      }
    } else if (category === 'avatarCustom') {
      const hasCustom = account.cosmetics.owned.customAvatars.some(a => a.file === cosmeticId);
      if (!hasCustom) {
        return { success: false, message: '该自定义头像不存在' };
      }
      account.cosmetics.equipped.avatar = null;
      account.cosmetics.equipped.avatarCustom = userId + '/' + cosmeticId;
    } else {
      const categoryMap = {
        frame: 'frames',
        avatar: 'avatars',
        skin: 'skins',
        background: 'backgrounds',
        title: 'titles'
      };
      const ownedKey = categoryMap[category];
      if (!ownedKey) {
        return { success: false, message: '类型错误' };
      }
      // VIP 限定外观：校验会员档位，会员失效则不可装备
      const cosmeticCfg = this._getShopConfig('cosmetics.json') || {};
      const itemCfg = cosmeticCfg[ownedKey]?.[cosmeticId];
      const isVipItem = itemCfg?.vipOnly === true;
      if (isVipItem && !this._canUseVipCosmetic(account, itemCfg)) {
        return { success: false, message: '该外观为 VIP 专属，请先开通会员' };
      }
      if (cosmeticId && !isVipItem && !account.cosmetics.owned[ownedKey].includes(cosmeticId) && cosmeticId !== 'frame_default') {
        return { success: false, message: '未拥有该外观' };
      }
      account.cosmetics.equipped[category] = cosmeticId || null;
    }

    await this._saveAccount(userId, account);

    if (this.operationLogger) {
      this.operationLogger.getCosmeticEquip(userId, account?.account?.nickname || account?.account?.username || '', category, cosmeticId, cosmeticId || '');
    }

    return { success: true };
  }

  /**
   * 保存自定义头像（base64数据）
   * @param {string} userId - 用户ID
   * @param {string} base64Data - base64图片数据
   * @param {number|string} replaceIndex - 可选，要替换的头像索引或文件名。null=新增
   * @param {string} name - 可选，头像名称
   */
  async saveCustomAvatar(userId, base64Data, replaceIndex = null, name = null) {
    try {
      const account = await this._getAccount(userId);
      if (!account) {
        return { success: false, message: '账号不存在' };
      }

      if (!account.cosmetics) {
        account.cosmetics = {
          slots: 0,
          owned: { frames: [], avatars: [], customAvatars: [], skins: [], backgrounds: [], titles: [] },
          equipped: { frame: null, avatar: null, avatarCustom: null, skin: null, background: null, title: null }
        };
      }
      if (!account.cosmetics.owned.customAvatars) account.cosmetics.owned.customAvatars = [];

      const now = Date.now();
      const isVipActive = account.vip?.expireAt > now || account.rank === 'svip' || account.rank === 'admin';
      const defaultSlots = config.avatar.defaultSlots;
      const purchasedSlots = account.cosmetics.slots || 0;
      const vipBonusSlots = isVipActive ? config.avatar.vipBonusSlots : 0;
      const maxAvatars = defaultSlots + purchasedSlots + vipBonusSlots;

      const avatarDir = path.join(__dirname, '..', '..', 'data', 'cosmetics', 'avatars', userId);
      if (!fs.existsSync(avatarDir)) {
        fs.mkdirSync(avatarDir, { recursive: true });
      }

      const mimeMatch = base64Data.match(/^data:image\/(\w+);base64,/);
      const extMap = { png: 'png', gif: 'gif', jpeg: 'jpg', jpg: 'jpg', webp: 'webp', bmp: 'bmp' };
      const ext = mimeMatch && extMap[mimeMatch[1]] ? extMap[mimeMatch[1]] : 'png';

      const existingNames = account.cosmetics.owned.customAvatars.map(a => a.name);
      const getNextDefaultName = () => {
        let n = 1;
        while (existingNames.includes(`自定义头像 ${n}`)) n++;
        return `自定义头像 ${n}`;
      };

      let avatarFile;
      let avatarId;
      let isReplace = false;

      if (replaceIndex !== null && replaceIndex !== undefined && replaceIndex !== '') {
        let targetIdx = -1;
        if (typeof replaceIndex === 'number') {
          targetIdx = replaceIndex;
        } else {
          targetIdx = account.cosmetics.owned.customAvatars.findIndex(a => a.file === replaceIndex);
        }
        if (targetIdx >= 0 && targetIdx < account.cosmetics.owned.customAvatars.length) {
          const oldAvatar = account.cosmetics.owned.customAvatars[targetIdx];
          const oldPath = path.join(avatarDir, oldAvatar.file);
          if (fs.existsSync(oldPath)) {
            try { fs.unlinkSync(oldPath); } catch (e) { }
          }
          avatarId = Date.now().toString();
          avatarFile = avatarId + '.' + ext;
          account.cosmetics.owned.customAvatars[targetIdx] = {
            file: avatarFile,
            name: name || oldAvatar.name || getNextDefaultName(),
            uploadedAt: Date.now()
          };
          isReplace = true;

          if (account.cosmetics.equipped.avatarCustom &&
            account.cosmetics.equipped.avatarCustom.endsWith('/' + oldAvatar.file)) {
            account.cosmetics.equipped.avatarCustom = userId + '/' + avatarFile;
          }
        }
      }

      if (!isReplace) {
        if (account.cosmetics.owned.customAvatars.length >= maxAvatars) {
          return {
            success: false,
            message: `已达到${maxAvatars}个自定义头像上限`,
            needReplace: true,
            currentAvatars: account.cosmetics.owned.customAvatars
          };
        }
        avatarId = Date.now().toString();
        avatarFile = avatarId + '.' + ext;
        account.cosmetics.owned.customAvatars.push({
          file: avatarFile,
          name: name || getNextDefaultName(),
          uploadedAt: Date.now()
        });
      }

      const avatarPath = path.join(avatarDir, avatarFile);
      const base64 = base64Data.replace(/^data:image\/\w+;base64,/, '');
      const buffer = Buffer.from(base64, 'base64');
      fs.writeFileSync(avatarPath, buffer);

      const originalSizeKB = Math.round(buffer.length / 1024);

      // 如果是 GIF，尝试用 ffmpeg 压缩（根据文件大小动态调整策略）
      if (ext === 'gif') {
        try {
          // 文件过小（<3MB）直接跳过，避免越压越大
          const SIZE_THRESHOLD_SKIP_KB = 3 * 1024;
          if (originalSizeKB < SIZE_THRESHOLD_SKIP_KB) {
            logger.info('GIF 头像较小，跳过压缩', { userId, size: originalSizeKB + 'KB' });
          } else {
            const compressedPath = await this._compressGifWithFfmpeg(avatarPath, originalSizeKB);
            if (compressedPath) {
              const compressedSizeKB = Math.round(fs.statSync(compressedPath).size / 1024);
              const reductionRatio = 1 - compressedSizeKB / originalSizeKB;
              // 只有压缩后至少减小 25% 才替换，否则可能反而变大
              if (reductionRatio >= 0.25) {
                logger.info('GIF 头像已压缩', {
                  userId,
                  original: originalSizeKB + 'KB',
                  compressed: compressedSizeKB + 'KB',
                  saved: Math.round(reductionRatio * 100) + '%'
                });
                fs.copyFileSync(compressedPath, avatarPath);
              } else {
                logger.info('GIF 压缩效果不明显（减小不足25%），保留原始文件', {
                  userId,
                  original: originalSizeKB + 'KB',
                  compressed: compressedSizeKB + 'KB',
                  reduction: Math.round(reductionRatio * 100) + '%'
                });
              }
              try { fs.unlinkSync(compressedPath); } catch (e) { }
            }
          }
        } catch (gifErr) {
          logger.warn('GIF 压缩失败，保留原始文件', { userId, error: gifErr.message });
        }
      }

      account.cosmetics.equipped.avatarCustom = userId + '/' + avatarFile;
      account.cosmetics.equipped.avatar = null;
      await this._saveAccount(userId, account);

      if (this.operationLogger) {
        const uploadedAvatar = account.cosmetics.owned.customAvatars.find(a => a.file === avatarFile);
        this.operationLogger.log({
          userId,
          username: account?.account?.nickname || account?.account?.username || '',
          action: 'avatar_upload',
          category: 'cosmetic',
          targetId: avatarFile,
          targetName: uploadedAvatar?.name || avatarFile
        });
      }

      return {
        success: true,
        avatarFile: avatarFile,
        message: '头像上传成功',
        avatars: account.cosmetics.owned.customAvatars,
        equipped: account.cosmetics.equipped.avatarCustom
      };
    } catch (err) {
      logger.error('保存自定义头像失败', { userId, error: err.message });
      return { success: false, message: '头像保存失败' };
    }
  }

  /**
   * 用 ffmpeg 压缩 GIF 动图
   * 根据文件大小动态调整压缩强度，避免越压越大
   * @param {string} inputPath - 原始 GIF 路径
   * @param {number} originalSizeKB - 原始文件大小（KB）
   * @returns {string|null} 压缩后的文件路径，或 null（ffmpeg 不可用）
   */
  async _compressGifWithFfmpeg(inputPath, originalSizeKB) {
    const tmpDir = path.dirname(inputPath);
    const outputPath = path.join(tmpDir, 'tmp_compressed_' + Date.now() + '.gif');

    const ffmpegPath = this._findFfmpeg();
    if (!ffmpegPath) {
      logger.warn('未找到 ffmpeg，跳过 GIF 压缩。如需启用，请安装 ffmpeg 并确保它在 PATH 中');
      return null;
    }

    // 根据文件大小动态调整压缩强度
    let maxSize = 512;      // 最大尺寸
    let fps = 12;           // 帧率
    let maxColors = 128;    // 调色板颜色数

    if (originalSizeKB >= 20 * 1024) {
      // 20MB+：强压缩
      maxSize = 256;
      fps = 8;
      maxColors = 64;
    } else if (originalSizeKB >= 10 * 1024) {
      // 10-20MB：中等偏强压缩
      maxSize = 384;
      fps = 10;
      maxColors = 96;
    } else if (originalSizeKB >= 5 * 1024) {
      // 5-10MB：中等压缩
      maxSize = 448;
      fps = 12;
      maxColors = 128;
    } else {
      // 3-5MB：轻度压缩（主要降帧）
      maxSize = 512;
      fps = 15;
      maxColors = 192;
    }

    const ffmpegConfig = (typeof config !== 'undefined' && config.ffmpeg) || {};
    const timeoutMs = ffmpegConfig.timeout || 30000;

    return new Promise((resolve, reject) => {
      const args = [
        '-i', inputPath,
        '-vf', `fps=${fps},scale=${maxSize}:-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=${maxColors}:stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:diff_mode=rectangle`,
        '-y',
        outputPath
      ];

      execFile(ffmpegPath, args, { timeout: timeoutMs }, (err, stdout, stderr) => {
        if (err) {
          try { fs.unlinkSync(outputPath); } catch (e) { }
          reject(err);
          return;
        }
        if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size === 0) {
          try { fs.unlinkSync(outputPath); } catch (e) { }
          reject(new Error('ffmpeg 输出为空'));
          return;
        }
        resolve(outputPath);
      });
    });
  }

  /**
   * 查找 ffmpeg 可执行文件
   * 优先级：config.ffmpeg.path > process.env.FFMPEG_PATH > 系统 PATH > 注册表读取 > 常见安装位置
   */
  _findFfmpeg() {
    if (this._ffmpegPathCache !== undefined) return this._ffmpegPathCache;

    const isWin = process.platform === 'win32';

    // 1. 配置文件显式指定
    try {
      if (typeof config !== 'undefined' && config.ffmpeg && config.ffmpeg.path && fs.existsSync(config.ffmpeg.path)) {
        this._ffmpegPathCache = config.ffmpeg.path;
        return this._ffmpegPathCache;
      }
    } catch (e) { /* config 可能未加载 */ }

    // 2. 环境变量（server.js 启动时已自动注入）
    if (process.env.FFMPEG_PATH && fs.existsSync(process.env.FFMPEG_PATH)) {
      this._ffmpegPathCache = process.env.FFMPEG_PATH;
      return this._ffmpegPathCache;
    }

    // 3. 当前进程 PATH 中是否已有
    try {
      execFileSync('ffmpeg', ['-version'], { stdio: 'ignore', timeout: config.ffmpeg.versionCheckTimeout });
      this._ffmpegPathCache = 'ffmpeg';
      return 'ffmpeg';
    } catch (e) { /* PATH 中找不到 */ }

    // 4. Windows: 从注册表读取系统最新 PATH（绕过进程缓存）
    if (isWin) {
      const { execSync } = require('child_process');
      let freshPathDirs = [];
      try {
        const sysOut = execSync('reg query "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment" /v Path', { encoding: 'utf8', timeout: config.ffmpeg.registryQueryTimeout });
        const sysMatch = sysOut.match(/Path\s+(?:REG_SZ|REG_EXPAND_SZ|REG_MULTI_SZ)\s+([\s\S]+?)(?:\r?\n\r?\n|$)/i);
        if (sysMatch) freshPathDirs.push(...sysMatch[1].trim().split(';').filter(Boolean));
      } catch (e) { /* 继续 */ }
      try {
        const userOut = execSync('reg query "HKCU\\Environment" /v Path', { encoding: 'utf8', timeout: config.ffmpeg.registryQueryTimeout });
        const userMatch = userOut.match(/Path\s+(?:REG_SZ|REG_EXPAND_SZ|REG_MULTI_SZ)\s+([\s\S]+?)(?:\r?\n\r?\n|$)/i);
        if (userMatch) freshPathDirs.push(...userMatch[1].trim().split(';').filter(Boolean));
      } catch (e) { /* 继续 */ }

      for (let dir of freshPathDirs) {
        dir = dir.replace(/%([^%]+)%/g, (m, name) => process.env[name] || m);
        const candidate = path.join(dir, 'ffmpeg.exe');
        if (fs.existsSync(candidate)) {
          this._ffmpegPathCache = candidate;
          return candidate;
        }
      }

      // 5. 常见安装位置兜底（扫描 C:\ D:\ E:\ 等）
      const userProfile = process.env.USERPROFILE || process.env.HOMEPATH || '';
      const commonDirs = [
        path.join(userProfile, 'scoop', 'shims'),
        path.join('C:\\ProgramData', 'scoop', 'shims'),
        'C:\\ProgramData\\chocolatey\\bin',
        'C:\\ffmpeg\\bin',
        'D:\\ffmpeg\\bin',
        'E:\\ffmpeg\\bin',
        'C:\\Program Files\\ffmpeg\\bin',
        'C:\\Program Files (x86)\\ffmpeg\\bin',
        'D:\\Program Files\\ffmpeg\\bin',
      ];
      for (const dir of commonDirs) {
        const candidate = path.join(dir, 'ffmpeg.exe');
        if (fs.existsSync(candidate)) {
          this._ffmpegPathCache = candidate;
          return candidate;
        }
      }
    }

    // 6. Linux/macOS 常见位置
    const nixCandidates = ['/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg', '/opt/bin/ffmpeg'];
    for (const candidate of nixCandidates) {
      if (fs.existsSync(candidate)) {
        this._ffmpegPathCache = candidate;
        return candidate;
      }
    }

    this._ffmpegPathCache = null;
    return null;
  }

  /**
   * 删除自定义头像
   */
  async deleteCustomAvatar(userId, avatarFile) {
    try {
      const account = await this._getAccount(userId);
      if (!account) {
        return { success: false, message: '账号不存在' };
      }
      if (!account.cosmetics || !account.cosmetics.owned.customAvatars) {
        return { success: false, message: '没有自定义头像' };
      }

      const idx = account.cosmetics.owned.customAvatars.findIndex(a => a.file === avatarFile);
      if (idx < 0) {
        return { success: false, message: '头像不存在' };
      }

      const deletedAvatarName = account.cosmetics.owned.customAvatars[idx].name || avatarFile;

      const avatarDir = path.join(__dirname, '..', '..', 'data', 'cosmetics', 'avatars', userId);
      const filePath = path.join(avatarDir, avatarFile);
      if (fs.existsSync(filePath)) {
        try { fs.unlinkSync(filePath); } catch (e) { }
      }

      account.cosmetics.owned.customAvatars.splice(idx, 1);

      if (account.cosmetics.equipped.avatarCustom &&
        account.cosmetics.equipped.avatarCustom.endsWith('/' + avatarFile)) {
        if (account.cosmetics.owned.customAvatars.length > 0) {
          account.cosmetics.equipped.avatarCustom = userId + '/' + account.cosmetics.owned.customAvatars[0].file;
        } else {
          account.cosmetics.equipped.avatarCustom = null;
        }
      }

      await this._saveAccount(userId, account);

      if (this.operationLogger) {
        this.operationLogger.log({
          userId,
          username: account?.account?.nickname || account?.account?.username || '',
          action: 'avatar_delete',
          category: 'cosmetic',
          targetId: avatarFile,
          targetName: deletedAvatarName
        });
      }

      return { success: true, message: '删除成功', avatars: account.cosmetics.owned.customAvatars };
    } catch (err) {
      logger.error('删除自定义头像失败', { userId, error: err.message });
      return { success: false, message: '删除失败' };
    }
  }

  /**
   * 重命名自定义头像
   */
  async renameCustomAvatar(userId, avatarFile, newName) {
    try {
      const account = await this._getAccount(userId);
      if (!account) {
        return { success: false, message: '账号不存在' };
      }
      if (!account.cosmetics || !account.cosmetics.owned.customAvatars) {
        return { success: false, message: '没有自定义头像' };
      }

      const idx = account.cosmetics.owned.customAvatars.findIndex(a => a.file === avatarFile);
      if (idx < 0) {
        return { success: false, message: '头像不存在' };
      }

      const trimmedName = (newName || '').toString().trim();
      if (!trimmedName) {
        return { success: false, message: '名称不能为空' };
      }
      if (trimmedName.length > 20) {
        return { success: false, message: '名称不能超过20字' };
      }

      const oldAvatarName = account.cosmetics.owned.customAvatars[idx].name || avatarFile;
      account.cosmetics.owned.customAvatars[idx].name = trimmedName;
      await this._saveAccount(userId, account);

      if (this.operationLogger) {
        this.operationLogger.log({
          userId,
          username: account?.account?.nickname || account?.account?.username || '',
          action: 'avatar_rename',
          category: 'cosmetic',
          targetId: avatarFile,
          targetName: trimmedName,
          details: { oldName: oldAvatarName, newName: trimmedName }
        });
      }

      return { success: true, message: '改名成功', avatars: account.cosmetics.owned.customAvatars };
    } catch (err) {
      logger.error('重命名自定义头像失败', { userId, error: err.message });
      return { success: false, message: '改名失败' };
    }
  }

  /**
   * 获取所有可用的外观配置（供客户端展示）
   */
  getAllCosmeticsConfig() {
    try {
      const data = this._getShopConfig('cosmetics.json');
      if (!data) {
        return { success: false, message: '配置不存在' };
      }
      return { success: true, cosmetics: data };
    } catch (err) {
      logger.error('获取外观配置失败', { error: err.message });
      return { success: false, message: '读取失败' };
    }
  }

  // ========== 会员系统 ==========

  /**
   * 获取用户会员信息
   */
  async getVip(userId) {
    const account = await this._getAccount(userId);
    const vip = account?.vip || { type: null, expireAt: 0, expBonus: 0, lastDailyGift: 0, lastWeeklyGift: 0, lastMonthlyGift: 0, lastDailyGiftDate: '' };

    const now = Date.now();
    const isActive = vip.expireAt > now;

    let discountPercent = 0;
    let expBonus = vip.expBonus || 0;
    if (isActive && vip.type) {
      try {
        const vipConfig = this._getShopConfig('vip.json');
        if (vipConfig) {
          const cfg = vipConfig[vip.type];
          if (cfg) {
            discountPercent = cfg.discountPercent || 0;
            expBonus = Math.max(expBonus, cfg.expBonus || 0);
          }
        }
      } catch (e) { /* 读取失败时用默认值 */ }

      if (discountPercent === 0) {
        if (vip.type === 'vip_year' || vip.type === 'vip_season') discountPercent = 15;
        else discountPercent = 10;
      }

      // 检查并发送每日邮件礼包
      try {
        await this.checkAndSendDailyReward(userId);
      } catch (e) {
        logger.warn('每日礼包发送失败', { userId, error: e.message });
      }
    }

    return {
      success: true,
      vip: {
        ...vip,
        expBonus,
        isActive,
        discountPercent,
        remainingDays: isActive ? Math.ceil((vip.expireAt - now) / (1000 * 60 * 60 * 24)) : 0,
        remainingHours: isActive ? Math.ceil((vip.expireAt - now) / (1000 * 60 * 60)) : 0,
        expireAtFormatted: isActive ? new Date(vip.expireAt).toLocaleString('zh-CN', { hour12: false }) : ''
      }
    };
  }

  /**
   * 检查并发送会员每日邮件礼包（根据VIP等级发放不同奖励）
   * 每天最多发一次，通过日期字符串去重
   */
  async checkAndSendDailyReward(userId) {
    const account = await this._getAccount(userId);
    if (!account || !account.vip) return;

    const vip = account.vip;
    const now = Date.now();
    if (vip.expireAt <= now) return; // 非激活会员不发
    if (!vip.type) return;

    const todayDate = new Date(now);
    const today = `${todayDate.getFullYear()}-${String(todayDate.getMonth() + 1).padStart(2, '0')}-${String(todayDate.getDate()).padStart(2, '0')}`;
    if (vip.lastDailyGiftDate === today) return; // 今天已发过

    // 读取每日奖励配置
    let vipConfig;
    try {
      vipConfig = this._getShopConfig('vip.json');
      if (!vipConfig) return;
    } catch (e) { return; }

    const cfg = vipConfig[vip.type];
    if (!cfg || !cfg.dailyReward) return;

    const reward = cfg.dailyReward;

    // 发送邮件
    const mailData = {
      title: reward.title || '会员每日礼包',
      content: reward.content || '每日礼包已送达',
      starCoins: reward.starCoins || 0,
      exp: reward.exp || 0,
      from: '会员中心'
    };
    if (Array.isArray(reward.items) && reward.items.length > 0) {
      mailData.items = reward.items;
    }

    // 发送邮件前二次检查最新状态，防止与 batchCheckAndSendDailyRewards 并发导致重复发
    const freshAccount = await this._getAccount(userId);
    if (!freshAccount || !freshAccount.vip) return;
    if (freshAccount.vip.lastDailyGiftDate === today) return; // 已被定时任务发过了

    const sendResult = await this.sendMail(userId, mailData);
    if (!sendResult.success) return;

    // 记录发送日期，确保每天只发一次
    freshAccount.vip.lastDailyGiftDate = today;
    await this._saveAccount(userId, freshAccount);
    logger.info('会员每日礼包已发放', { userId, vipType: freshAccount.vip.type, date: today });
  }

  /**
   * 批量检查并发送所有VIP每日邮件礼包（服务器定时调用，不依赖用户登录）
   * 遍历所有账号，找出VIP在有效期内且今天还没发过礼包的用户，自动发邮件
   */
  async batchCheckAndSendDailyRewards() {
    try {
      const accounts = await dataStore.read('accounts');
      const now = Date.now();
      const todayDate = new Date(now);
      const today = `${todayDate.getFullYear()}-${String(todayDate.getMonth() + 1).padStart(2, '0')}-${String(todayDate.getDate()).padStart(2, '0')}`;

      // 读取VIP配置
      let vipConfig;
      try {
        vipConfig = this._getShopConfig('vip.json');
        if (!vipConfig) {
          return { success: true, sent: 0, total: 0, reason: 'vip config not found' };
        }
      } catch (e) {
        return { success: false, sent: 0, total: 0, reason: 'vip config read error' };
      }

      let sentCount = 0;
      let totalVipActive = 0;

      for (const account of accounts) {
        try {
          const vip = account.vip;
          if (!vip || !vip.type) continue;
          if (vip.expireAt <= now) continue;
          totalVipActive++;

          const userId = account.account?.id;
          if (!userId) continue;

          // 发送邮件前重新读取最新账号数据，防止与 checkAndSendDailyReward 并发导致重复发
          const freshAccount = await this._getAccount(userId);
          if (!freshAccount || !freshAccount.vip) continue;
          if (freshAccount.vip.expireAt <= now) continue;
          if (freshAccount.vip.lastDailyGiftDate === today) continue; // 已发过，跳过

          const cfg = vipConfig[freshAccount.vip.type];
          if (!cfg || !cfg.dailyReward) continue;

          const reward = cfg.dailyReward;
          const mailData = {
            title: reward.title || '会员每日礼包',
            content: reward.content || '每日礼包已送达',
            starCoins: reward.starCoins || 0,
            exp: reward.exp || 0,
            from: '会员中心'
          };
          if (Array.isArray(reward.items) && reward.items.length > 0) {
            mailData.items = reward.items;
          }

          const sendResult = await this.sendMail(userId, mailData);
          if (sendResult.success) {
            freshAccount.vip.lastDailyGiftDate = today;
            await this._saveAccount(userId, freshAccount);
            sentCount++;
            logger.info('定时任务-会员每日礼包已发放', { userId, vipType: freshAccount.vip.type, date: today });
          }
        } catch (err) {
          logger.warn('定时任务-单个账号VIP礼包发送失败', { accountId: account.account?.id, error: err.message });
        }
      }

      logger.info('定时任务-VIP每日礼包批量检查完成', { activeVip: totalVipActive, sent: sentCount });
      return { success: true, sent: sentCount, total: totalVipActive };
    } catch (err) {
      logger.error('定时任务-VIP每日礼包批量检查失败', { error: err.message });
      return { success: false, sent: 0, total: 0, reason: err.message };
    }
  }

  /**
   * 统一触发器入口：服务器定时调用，检查所有需要发送的邮件
   * 目前包括：VIP每日礼包
   * 后续可扩展：等级奖励邮件、成就邮件、指定时间邮件等
   */
  async checkAndSendAllTriggers() {
    const results = {};
    results.vipDaily = await this.batchCheckAndSendDailyRewards();
    return results;
  }

  /**
   * 添加自定义头像槽位
   */
  async addAvatarSlots(userId, count) {
    const account = await this._getAccount(userId);
    if (!account) {
      return { success: false, message: '账号不存在' };
    }
    if (!account.cosmetics) {
      account.cosmetics = {
        slots: 0,
        owned: { frames: [], avatars: [], customAvatars: [], skins: [], backgrounds: [], titles: [] },
        equipped: { frame: null, avatar: null, avatarCustom: null, skin: null, background: null, title: null }
      };
    }
    account.cosmetics.slots = (account.cosmetics.slots || 0) + count;
    await this._saveAccount(userId, account);
    return { success: true, message: `成功增加${count}个自定义头像槽位` };
  }

  /**
   * 添加会员
   */
  async addVip(userId, days, expBonus) {
    const account = await this._getAccount(userId);
    if (!account) {
      return { success: false, message: '账号不存在' };
    }
    if (!account.vip) {
      account.vip = { type: null, expireAt: 0, expBonus: 0, lastDailyGift: 0, lastWeeklyGift: 0, lastMonthlyGift: 0 };
    }

    const now = Date.now();
    if (account.vip.expireAt > now) {
      account.vip.expireAt += days * 24 * 60 * 60 * 1000;
    } else {
      account.vip.expireAt = now + days * 24 * 60 * 60 * 1000;
    }

    let newType;
    if (days === 7) newType = 'vip_week';
    else if (days === 30) newType = 'vip_month';
    else if (days === 90) newType = 'vip_season';
    else newType = 'vip_year';

    const priority = { vip_week: 1, vip_month: 2, vip_season: 3, vip_year: 4 };
    const currentPriority = priority[account.vip.type] || 0;
    const newPriority = priority[newType] || 0;

    if (newPriority >= currentPriority) {
      account.vip.type = newType;
    }

    account.vip.expBonus = Math.max(account.vip.expBonus || 0, expBonus);

    await this._saveAccount(userId, account);
    return { success: true };
  }

  // ===== 邮件系统 =====

  /**
   * 发送邮件给用户
   */
  async sendMail(userId, mailData) {
    try {
      const account = await this._getAccount(userId);
      if (!account) {
        return { success: false, message: '账号不存在' };
      }

      // 从配置文件读取物品/礼包/外观信息，填充 name/icon
      let itemsConfig = {};
      let packsConfig = {};
      let cosmeticsConfig = {};
      let vipConfig = {};

      try {
        itemsConfig = this._getShopConfig('items.json') || {};
        packsConfig = this._getShopConfig('packs.json') || {};
        cosmeticsConfig = this._getShopConfig('cosmetics.json') || {};
        vipConfig = this._getShopConfig('vip.json') || {};
      } catch (e) { /* 忽略配置读取错误 */ }

      // 处理物品列表：填充 name/icon
      const processedItems = [];
      if (Array.isArray(mailData.items) && mailData.items.length > 0) {
        for (const item of mailData.items) {
          const itemConfig = itemsConfig[item.id] || packsConfig[item.id];
          processedItems.push({
            id: item.id,
            count: item.count || 1,
            name: itemConfig?.name || item.name || item.id,
            icon: itemConfig?.icon || '📦',
            category: itemConfig?.category || 'item'
          });
        }
      }

      // 处理外观列表：填充 name/icon
      const processedCosmetics = [];
      if (Array.isArray(mailData.cosmetics) && mailData.cosmetics.length > 0) {
        const catMap = { frame: 'frames', avatar: 'avatars', skin: 'skins', background: 'backgrounds', title: 'titles' };
        for (const cosmetic of mailData.cosmetics) {
          const catKey = catMap[cosmetic.category] || cosmetic.category;
          const cosmeticConfig = cosmeticsConfig[catKey]?.[cosmetic.id] || {};
          processedCosmetics.push({
            id: cosmetic.id,
            category: cosmetic.category,
            name: cosmeticConfig.name || cosmetic.id,
            icon: cosmeticConfig.icon || '🎨'
          });
        }
      }

      // 处理会员信息
      let processedVip = mailData.vip || null;
      if (processedVip) {
        let vipName = `${processedVip.days}天会员`;
        for (const pkg of Object.values(vipConfig)) {
          if (pkg.days === processedVip.days) {
            vipName = pkg.name || vipName;
            break;
          }
        }
        processedVip = { ...processedVip, name: vipName, icon: '💎' };
      }

      const now = Date.now();
      // 生效时间起点：定时邮件以「计划投递时刻」为基准（调度轮询可能有几秒误差，
      // 用计划时刻可保证后台显示的送达时间与有效期起点一致）；
      // 生效时间早于送达时间时按送达时间算，避免邮件带着一个「过去」的开始时间。
      const baseTime = Number(mailData.deliverTime) || now;
      const validFrom = Math.max(Number(mailData.validFrom) || 0, baseTime);
      // 重要邮件：永久有效、不占邮箱数量上限、不可删除
      const important = mailData.important === true;
      const durationMinutes = important ? 0 : Math.max(0, parseInt(mailData.durationMinutes, 10) || 0);
      const validUntil = important
        ? 0
        : (durationMinutes > 0
          ? validFrom + durationMinutes * 60 * 1000
          : (Number(mailData.validUntil) || 0));

      const mail = {
        id: Date.now().toString(36) + Math.random().toString(36).substr(2, 6),
        title: mailData.title || '系统邮件',
        content: mailData.content || '',
        items: processedItems,
        cosmetics: processedCosmetics,
        vip: processedVip,
        slots: Math.max(0, parseInt(mailData.slots, 10) || 0),
        starCoins: mailData.starCoins || 0,
        exp: mailData.exp || 0,
        tickets: Math.max(0, parseInt(mailData.tickets, 10) || 0),
        from: mailData.from || '系统',
        important,
        permanent: important,
        meta: mailData.meta && typeof mailData.meta === 'object' ? mailData.meta : null,
        // 生效时间区间：validUntil 为 0 表示长期有效
        validFrom,
        validUntil,
        durationMinutes,
        // 领取条件：等级 / 总对局 / 各游戏对局数 / 指定成就
        conditions: this._normalizeMailConditions(mailData.conditions),
        // 定时发送：实际发送时间（用于后台展示）
        scheduledAt: Number(mailData.scheduledAt) || 0,
        status: 'sent',
        revoked: false,
        revokedAt: 0,
        claimed: false,
        read: false,
        createdAt: now
      };

      const mailStore = await this._getMailStore(userId);
      if (!mailStore.mails) mailStore.mails = [];
      mailStore.mails.unshift(mail);

      // 限制普通邮件数量，最多保留 500 封；重要邮件不计入上限，也不会被挤掉
      if (mailStore.mails.length > MAIL_LIMIT) {
        let normalKept = 0;
        mailStore.mails = mailStore.mails.filter((m) => {
          if (m.important) return true;
          normalKept += 1;
          return normalKept <= MAIL_LIMIT;
        });
      }

      await this._saveMailStore(userId, mailStore);
      logger.info('发送邮件', { userId, mailId: mail.id, title: mail.title });

      // 通过 socket.io 通知前端有新邮件
      if (this.io) {
        try {
          this.io.to(userId).emit('mail_received', { mail });
          logger.info('已通知前端新邮件', { userId, mailId: mail.id });
        } catch (notifyErr) {
          logger.warn('通知前端新邮件失败', { userId, mailId: mail.id, error: notifyErr.message });
        }
      }

      return { success: true, mail };
    } catch (err) {
      logger.error('发送邮件失败', { userId, error: err.message, stack: err.stack });
      return { success: false, message: '发送邮件失败' };
    }
  }

  /**
   * 批量发送邮件给多个用户
   */
  async sendMailToUsers(userIds, mailData) {
    const results = [];
    for (const userId of userIds) {
      const result = await this.sendMail(userId, mailData);
      results.push({ userId, ...result });
    }
    return { success: true, results, sentCount: results.filter(r => r.success).length };
  }

  /**
   * 给所有用户发送邮件
   */
  async sendMailToAll(mailData) {
    try {
      const accounts = await this.getAllAccounts();
      const userIds = accounts.map(a => a.account?.id).filter(Boolean);
      return await this.sendMailToUsers(userIds, mailData);
    } catch (err) {
      logger.error('群发邮件失败', { error: err.message });
      return { success: false, message: '群发邮件失败' };
    }
  }

  /** 邮件是否包含可领取奖励 */
  _mailHasReward(mail) {
    return !!(
      (mail.items && mail.items.length > 0)
      || (mail.cosmetics && mail.cosmetics.length > 0)
      || mail.vip
      || mail.slots > 0
      || mail.starCoins > 0
      || mail.exp > 0
      || mail.tickets > 0
    );
  }

  async getMails(userId, options = {}) {
    try {
      const mailStore = await this._getMailStore(userId);
      const now = Date.now();
      const allMails = mailStore.mails || [];
      // 玩家端只返回当前生效区间内的邮件；后台可 includeInactive 查看全部
      const mails = options.includeInactive
        ? allMails
        : allMails.filter(m => this._isMailInTimeWindow(m, now));
      const unreadCount = mails.filter(m => !m.read).length;
      const unclaimedCount = mails.filter(m => !m.claimed && this._mailHasReward(m) && this._isMailInTimeWindow(m, now)).length;
      return { success: true, mails, unreadCount, unclaimedCount };
    } catch (err) {
      logger.error('获取邮件失败', { userId, error: err.message });
      return { success: false, message: '获取邮件失败' };
    }
  }

  /**
   * 领取单封邮件奖励
   */
  async claimMail(userId, mailId) {
    try {
      const account = await this._getAccount(userId);
      if (!account) {
        return { success: false, message: '账号不存在' };
      }
      const mailStore = await this._getMailStore(userId);
      if (!mailStore.mails || mailStore.mails.length === 0) {
        return { success: false, message: '没有邮件' };
      }

      const mailIndex = mailStore.mails.findIndex(m => m.id === mailId);
      if (mailIndex < 0) {
        return { success: false, message: '邮件不存在' };
      }

      const mail = mailStore.mails[mailIndex];
      if (mail.claimed) {
        return { success: false, message: '该邮件已领取' };
      }
      if (mail.status && mail.status !== 'sent') {
        return { success: false, message: '邮件尚未发送' };
      }
      if (mail.revoked) {
        return { success: false, message: '邮件已被撤回' };
      }

      const claimNow = Date.now();
      if (mail.validFrom && claimNow < mail.validFrom) {
        return { success: false, message: '邮件尚未生效' };
      }
      if (mail.validUntil && claimNow > mail.validUntil) {
        return { success: false, message: '邮件已过期' };
      }

      const conditionCheck = this._checkMailConditions(account, mail.conditions);
      if (!conditionCheck.ok) {
        return { success: false, message: `未满足领取条件：${conditionCheck.missing.join('、')}` };
      }

      const rewards = { items: [], cosmetics: [], vip: null, starCoins: 0, exp: 0, slots: 0, tickets: 0 };

      // 发放物品和礼包（使用独立背包存储）
      if (mail.items && mail.items.length > 0) {
        const invStore = await this._getInventoryStore(userId);
        if (!invStore.items) invStore.items = {};
        for (const item of mail.items) {
          invStore.items[item.id] = (invStore.items[item.id] || 0) + item.count;
          rewards.items.push(item);
        }
        await this._saveInventoryStore(userId, invStore);
      }

      // 发放外观
      if (mail.cosmetics && mail.cosmetics.length > 0) {
        if (!account.cosmetics) {
          account.cosmetics = {
            slots: 0,
            owned: { frames: [], avatars: [], customAvatars: [], skins: [], backgrounds: [], titles: [] },
            equipped: { frame: null, avatar: null, avatarCustom: null, skin: null, background: null, title: null }
          };
        }
        if (!account.cosmetics.owned.avatars) account.cosmetics.owned.avatars = [];
        const categoryMap = { frame: 'frames', avatar: 'avatars', skin: 'skins', background: 'backgrounds', title: 'titles' };
        for (const cosmetic of mail.cosmetics) {
          const ownedKey = categoryMap[cosmetic.category];
          if (ownedKey && !account.cosmetics.owned[ownedKey].includes(cosmetic.id)) {
            account.cosmetics.owned[ownedKey].push(cosmetic.id);
            rewards.cosmetics.push(cosmetic);
          }
        }
      }

      // 发放头像槽位
      if (mail.slots && mail.slots > 0) {
        if (!account.cosmetics) {
          account.cosmetics = {
            slots: 0,
            owned: { frames: [], avatars: [], customAvatars: [], skins: [], backgrounds: [], titles: [] },
            equipped: { frame: null, avatar: null, avatarCustom: null, skin: null, background: null, title: null }
          };
        }
        account.cosmetics.slots = (account.cosmetics.slots || 0) + mail.slots;
        rewards.slots = mail.slots;
      }

      // 发放会员
      if (mail.vip && mail.vip.days > 0) {
        if (!account.vip) {
          account.vip = { type: null, expireAt: 0, expBonus: 0, lastDailyGift: 0, lastWeeklyGift: 0, lastMonthlyGift: 0 };
        }
        const now = Date.now();
        if (account.vip.expireAt > now) {
          account.vip.expireAt += mail.vip.days * 24 * 60 * 60 * 1000;
        } else {
          account.vip.expireAt = now + mail.vip.days * 24 * 60 * 60 * 1000;
        }
        account.vip.type = `vip_${mail.vip.days === 7 ? 'week' : mail.vip.days === 30 ? 'month' : 'year'}`;
        account.vip.expBonus = Math.max(account.vip.expBonus || 0, mail.vip.expBonus || 0);
        rewards.vip = mail.vip;
      }

      // 发放星钻
      if (mail.starCoins && mail.starCoins > 0) {
        if (!account.currency) account.currency = { starCoins: 0 };
        account.currency.starCoins = (account.currency.starCoins || 0) + mail.starCoins;
        rewards.starCoins = mail.starCoins;

        // 添加星钻交易记录（独立文件）
        try {
          const transactionRecords = await this.getTransactionRecords(userId);
          transactionRecords.transactions.push({
            id: Date.now().toString(36) + Math.random().toString(36).substr(2, config.security.randomIdSuffixLength),
            type: 'earn',
            amount: mail.starCoins,
            balance: account.currency.starCoins,
            source: 'mail_reward',
            reason: mail.title + ' - 邮件奖励',
            timestamp: Date.now()
          });
          await dataStore.writeOne('currencyTransactions', userId, transactionRecords);
        } catch (recErr) {
          logger.warn('记录邮件星钻奖励失败', { userId, error: recErr.message });
        }
      }

      // 发放经验
      if (mail.exp && mail.exp > 0) {
        if (!account.account) account.account = {};
        if (!account.account.profile) account.account.profile = { exp: 0 };
        const oldExp = account.account.profile.exp || 0;
        const oldLevel = account.account.profile.level || 1;
        const newExp = oldExp + mail.exp;
        const { level: newLevel } = this.calculateLevelAndExp(newExp);
        account.account.profile.exp = newExp;
        account.account.profile.level = newLevel;
        rewards.exp = mail.exp;

        // 添加经验交易记录（独立文件）
        try {
          const expRecords = await this.getExpRecords(userId);
          expRecords.transactions.push({
            id: Date.now().toString(36) + Math.random().toString(36).substr(2, config.security.randomIdSuffixLength),
            baseExp: mail.exp,
            bonusExp: 0,
            finalExp: mail.exp,
            levelMult: 1,
            source: 'mail_reward',
            eventLabel: '邮件奖励',
            oldLevel,
            newLevel,
            totalExp: newExp,
            reason: mail.title,
            timestamp: Date.now()
          });
          await dataStore.writeOne('expTransactions', userId, expRecords);
        } catch (recErr) {
          logger.warn('记录邮件经验奖励失败', { userId, error: recErr.message });
        }

        // 邮件经验不再折算星钻：与道具经验同口径，避免产出闭环
        // 仅对局结算经验走 exp_reward 返币

        // 邮件经验同样会升级，所以升级奖励也要发（旧版漏了，见 _applyLevelUpRewards）
        const levelUpCurrency = await this._applyLevelUpRewards(userId, account, oldLevel, newLevel);
        if (levelUpCurrency > 0) rewards.levelUpCurrency = levelUpCurrency;
      }

      // 发放抽奖券
      if (mail.tickets && mail.tickets > 0) {
        if (!account.lottery) account.lottery = {};
        account.lottery.tickets = (Number(account.lottery.tickets) || 0) + mail.tickets;
        rewards.tickets = mail.tickets;
      }

      // 标记邮件为已领取（使用独立邮件存储）
      mailStore.mails[mailIndex].claimed = true;
      mailStore.mails[mailIndex].read = true;
      mailStore.mails[mailIndex].claimedAt = Date.now();
      if (account.account) account.account.updatedAt = Date.now();

      await this._saveMailStore(userId, mailStore);
      await this._saveAccount(userId, account);
      logger.info('领取邮件奖励', { userId, mailId, rewards });

      if (this.operationLogger) {
        this.operationLogger.log({
          userId,
          username: account?.account?.nickname || account?.account?.username || '',
          action: 'mail_claim',
          category: 'mail',
          targetId: mailId,
          targetName: mail.title,
          details: { mailId, rewards }
        });
      }

      return { success: true, rewards, message: '领取成功' };
    } catch (err) {
      logger.error('领取邮件失败', { userId, mailId, error: err.message });
      return { success: false, message: '领取失败' };
    }
  }

  /**
   * 一键领取所有未领取邮件
   */
  async claimAllMails(userId) {
    try {
      const account = await this._getAccount(userId);
      if (!account) {
        return { success: false, message: '账号不存在' };
      }
      const mailStore = await this._getMailStore(userId);
      if (!mailStore.mails || mailStore.mails.length === 0) {
        return { success: true, claimedCount: 0, rewards: { items: [], cosmetics: [], vip: null, starCoins: 0, exp: 0 } };
      }

      const totalRewards = { items: [], cosmetics: [], vip: null, starCoins: 0, exp: 0, tickets: 0 };
      const itemMap = new Map();
      const cosmeticSet = new Set();
      let vipDaysToAdd = 0;
      let vipMaxExpBonus = 0;
      let claimedCount = 0;
      let starCoinsToAdd = 0;
      let expToAdd = 0;
      let slotsToAdd = 0;
      let ticketsToAdd = 0;

      for (let i = 0; i < mailStore.mails.length; i++) {
        const mail = mailStore.mails[i];
        if (mail.claimed) continue;
        // 未生效 / 已过期 / 已撤回 / 条件不满足的邮件不参与一键领取
        if (!this._isMailInTimeWindow(mail)) continue;
        if (!this._checkMailConditions(account, mail.conditions).ok) continue;

        const hasReward = this._mailHasReward(mail);
        if (!hasReward) {
          mailStore.mails[i].read = true;
          continue;
        }

        if (mail.items && mail.items.length > 0) {
          for (const item of mail.items) {
            const current = itemMap.get(item.id) || 0;
            itemMap.set(item.id, current + item.count);
          }
        }

        if (mail.cosmetics && mail.cosmetics.length > 0) {
          for (const cosmetic of mail.cosmetics) {
            const key = `${cosmetic.category}:${cosmetic.id}`;
            if (!cosmeticSet.has(key)) {
              cosmeticSet.add(key);
            }
          }
        }

        if (mail.vip && mail.vip.days > 0) {
          vipDaysToAdd += mail.vip.days;
          vipMaxExpBonus = Math.max(vipMaxExpBonus, mail.vip.expBonus || 0);
        }

        if (mail.starCoins && mail.starCoins > 0) {
          starCoinsToAdd += mail.starCoins;
        }

        if (mail.exp && mail.exp > 0) {
          expToAdd += mail.exp;
        }

        if (mail.slots && mail.slots > 0) {
          slotsToAdd += mail.slots;
        }

        if (mail.tickets && mail.tickets > 0) {
          ticketsToAdd += mail.tickets;
        }

        mailStore.mails[i].claimed = true;
        mailStore.mails[i].read = true;
        mailStore.mails[i].claimedAt = Date.now();
        claimedCount++;
      }

      // 应用物品奖励（使用独立背包存储）
      if (itemMap.size > 0) {
        const invStore = await this._getInventoryStore(userId);
        if (!invStore.items) invStore.items = {};
        for (const [itemId, count] of itemMap.entries()) {
          invStore.items[itemId] = (invStore.items[itemId] || 0) + count;
          totalRewards.items.push({ id: itemId, count });
        }
        await this._saveInventoryStore(userId, invStore);
      }

      // 应用外观奖励
      if (cosmeticSet.size > 0) {
        if (!account.cosmetics) {
          account.cosmetics = {
            owned: { frames: [], avatars: [], customAvatars: [], skins: [], backgrounds: [], titles: [] },
            equipped: { frame: null, avatar: null, avatarCustom: null, skin: null, background: null, title: null }
          };
        }
        const categoryMap = { frame: 'frames', avatar: 'avatars', skin: 'skins', background: 'backgrounds', title: 'titles' };
        for (const key of cosmeticSet) {
          const [category, id] = key.split(':');
          const ownedKey = categoryMap[category];
          if (ownedKey) {
            if (!account.cosmetics.owned[ownedKey]) account.cosmetics.owned[ownedKey] = [];
            if (!account.cosmetics.owned[ownedKey].includes(id)) {
              account.cosmetics.owned[ownedKey].push(id);
              totalRewards.cosmetics.push({ category, id });
            }
          }
        }
      }

      // 应用头像槽位奖励
      if (slotsToAdd > 0) {
        if (!account.cosmetics) account.cosmetics = { slots: 0 };
        account.cosmetics.slots = (account.cosmetics.slots || 0) + slotsToAdd;
        totalRewards.slots = slotsToAdd;
      }

      // 应用抽奖券奖励
      if (ticketsToAdd > 0) {
        if (!account.lottery) account.lottery = {};
        account.lottery.tickets = (Number(account.lottery.tickets) || 0) + ticketsToAdd;
        totalRewards.tickets = ticketsToAdd;
      }

      // 应用会员奖励
      if (vipDaysToAdd > 0) {
        if (!account.vip) {
          account.vip = { type: null, expireAt: 0, expBonus: 0, lastDailyGift: 0, lastWeeklyGift: 0, lastMonthlyGift: 0 };
        }
        const now = Date.now();
        if (account.vip.expireAt > now) {
          account.vip.expireAt += vipDaysToAdd * 24 * 60 * 60 * 1000;
        } else {
          account.vip.expireAt = now + vipDaysToAdd * 24 * 60 * 60 * 1000;
        }
        account.vip.type = `vip_${vipDaysToAdd === 7 ? 'week' : vipDaysToAdd === 30 ? 'month' : 'year'}`;
        account.vip.expBonus = Math.max(account.vip.expBonus || 0, vipMaxExpBonus);
        totalRewards.vip = { days: vipDaysToAdd, expBonus: vipMaxExpBonus };
      }

      // 应用星钻奖励
      if (starCoinsToAdd > 0) {
        if (!account.currency) account.currency = { starCoins: 0 };
        account.currency.starCoins = (account.currency.starCoins || 0) + starCoinsToAdd;
        totalRewards.starCoins = starCoinsToAdd;

        try {
          const transactionRecords = await this.getTransactionRecords(userId);
          transactionRecords.transactions.push({
            id: Date.now().toString(36) + Math.random().toString(36).substr(2, config.security.randomIdSuffixLength),
            type: 'earn',
            amount: starCoinsToAdd,
            balance: account.currency.starCoins,
            source: 'mail_reward_batch',
            reason: '邮件奖励（批量）',
            timestamp: Date.now()
          });
          await dataStore.writeOne('currencyTransactions', userId, transactionRecords);
        } catch (recErr) {
          logger.warn('记录批量邮件星钻奖励失败', { userId, error: recErr.message });
        }
      }

      // 应用经验奖励
      if (expToAdd > 0) {
        if (!account.account) account.account = {};
        if (!account.account.profile) account.account.profile = { exp: 0 };
        const oldExp = account.account.profile.exp || 0;
        const oldLevel = account.account.profile.level || 1;
        const newExp = oldExp + expToAdd;
        const { level: newLevel } = this.calculateLevelAndExp(newExp);
        account.account.profile.exp = newExp;
        account.account.profile.level = newLevel;
        totalRewards.exp = expToAdd;

        try {
          const expRecords = await this.getExpRecords(userId);
          expRecords.transactions.push({
            id: Date.now().toString(36) + Math.random().toString(36).substr(2, config.security.randomIdSuffixLength),
            baseExp: expToAdd,
            bonusExp: 0,
            finalExp: expToAdd,
            levelMult: 1,
            source: 'mail_reward',
            eventLabel: '邮件奖励',
            oldLevel,
            newLevel,
            totalExp: newExp,
            reason: '批量领取邮件奖励',
            timestamp: Date.now()
          });
          await dataStore.writeOne('expTransactions', userId, expRecords);
        } catch (recErr) {
          logger.warn('记录批量邮件经验奖励失败', { userId, error: recErr.message });
        }

        // 邮件经验不再折算星钻：与道具经验同口径，避免产出闭环
        // 仅对局结算经验走 exp_reward 返币

        // 批量领邮件升级同样要发升级奖励（旧版漏了，见 _applyLevelUpRewards）
        const levelUpCurrency = await this._applyLevelUpRewards(userId, account, oldLevel, newLevel);
        if (levelUpCurrency > 0) totalRewards.levelUpCurrency = levelUpCurrency;
      }

      await this._saveMailStore(userId, mailStore);
      await this._saveAccount(userId, account);
      logger.info('批量领取邮件', { userId, claimedCount, totalRewards });

      if (this.operationLogger) {
        this.operationLogger.log({
          userId,
          username: account?.account?.nickname || account?.account?.username || '',
          action: 'mail_claim_all',
          category: 'mail',
          amount: claimedCount,
          details: { count: claimedCount, rewards: totalRewards }
        });
      }

      return { success: true, claimedCount, rewards: totalRewards };
    } catch (err) {
      logger.error('批量领取邮件失败', { userId, error: err.message });
      return { success: false, message: '批量领取失败' };
    }
  }

  /**
   * 标记邮件为已读
   */
  async readMail(userId, mailId) {
    try {
      const mailStore = await this._getMailStore(userId);
      if (!mailStore.mails || mailStore.mails.length === 0) {
        return { success: false, message: '没有邮件' };
      }

      const mail = mailStore.mails.find(m => m.id === mailId);
      if (!mail) {
        return { success: false, message: '邮件不存在' };
      }

      mail.read = true;
      await this._saveMailStore(userId, mailStore);

      if (this.operationLogger) {
        this.operationLogger.log({
          userId,
          username: '',
          action: 'mail_read',
          category: 'mail',
          targetId: mailId,
          details: { mailId }
        });
      }

      return { success: true };
    } catch (err) {
      logger.error('标记邮件已读失败', { userId, mailId, error: err.message });
      return { success: false, message: '操作失败' };
    }
  }

  /**
   * 标记所有邮件为已读
   */
  async readAllMails(userId) {
    try {
      const mailStore = await this._getMailStore(userId);
      if (!mailStore.mails || mailStore.mails.length === 0) {
        return { success: true, readCount: 0 };
      }

      let count = 0;
      for (const mail of mailStore.mails) {
        if (!mail.read) {
          mail.read = true;
          count++;
        }
      }

      await this._saveMailStore(userId, mailStore);

      if (this.operationLogger) {
        this.operationLogger.log({
          userId,
          username: '',
          action: 'mail_read_all',
          category: 'mail',
          amount: count,
          details: { count }
        });
      }

      return { success: true, readCount: count };
    } catch (err) {
      logger.error('批量标记已读失败', { userId, error: err.message });
      return { success: false, message: '操作失败' };
    }
  }

  /**
   * 删除单封邮件
   */
  async deleteMail(userId, mailId) {
    try {
      const mailStore = await this._getMailStore(userId);
      if (!mailStore.mails || mailStore.mails.length === 0) {
        return { success: true, deleted: 0 };
      }

      const target = mailStore.mails.find(m => m.id === mailId);
      if (!target) return { success: true, deleted: 0 };
      if (target.important) {
        return { success: false, message: '重要邮件不可删除' };
      }

      const beforeLen = mailStore.mails.length;
      mailStore.mails = mailStore.mails.filter(m => m.id !== mailId);
      const deleted = beforeLen - mailStore.mails.length;

      await this._saveMailStore(userId, mailStore);

      if (this.operationLogger) {
        this.operationLogger.log({
          userId,
          username: '',
          action: 'mail_delete',
          category: 'mail',
          targetId: mailId,
          details: { mailId }
        });
      }

      return { success: true, deleted };
    } catch (err) {
      logger.error('删除邮件失败', { userId, mailId, error: err.message });
      return { success: false, message: '删除失败' };
    }
  }

  /**
   * 删除所有已领取的邮件
   */
  async deleteClaimedMails(userId) {
    try {
      const mailStore = await this._getMailStore(userId);
      if (!mailStore.mails || mailStore.mails.length === 0) {
        return { success: true, deleted: 0 };
      }

      const beforeLen = mailStore.mails.length;
      // 重要邮件永久保留，不参与「清理已领取邮件」
      mailStore.mails = mailStore.mails.filter(m => !m.claimed || m.important);
      const deleted = beforeLen - mailStore.mails.length;

      await this._saveMailStore(userId, mailStore);

      if (this.operationLogger) {
        this.operationLogger.log({
          userId,
          username: '',
          action: 'mail_cleanup',
          category: 'mail',
          amount: deleted,
          details: { count: deleted }
        });
      }

      return { success: true, deleted };
    } catch (err) {
      logger.error('清理已领取邮件失败', { userId, error: err.message });
      return { success: false, message: '清理失败' };
    }
  }

  /**
   * 给用户直接发放星钻（不走邮件系统）
   */
  async grantStarCoins(userId, amount, reason = '管理员发放') {
    if (!Number.isInteger(amount) || amount <= 0) {
      return { success: false, message: '星钻数量必须是正整数' };
    }
    const result = await this.addCurrency(userId, amount, reason, 'admin_grant');
    if (result.success) {
      // 发送邮件记录
      await this.sendMail(userId, {
        title: '星钻发放通知',
        content: `${reason}\n\n已成功发放 ${amount} 星钻到您的账户。`,
        starCoins: 0,
        exp: 0,
        from: '系统'
      });
    }
    return result;
  }

  /**
   * 给用户直接发放经验（不走邮件系统）
   */
  async grantExp(userId, amount, reason = '管理员发放') {
    if (!Number.isInteger(amount) || amount <= 0) {
      return { success: false, message: '经验值数量必须是正整数' };
    }
    const result = await this.modifyUserExp(userId, 'add', amount);
    if (result.success) {
      // 发送邮件记录
      await this.sendMail(userId, {
        title: '经验值发放通知',
        content: `${reason}\n\n已成功发放 ${amount} 点经验值到您的账户。`,
        starCoins: 0,
        exp: 0,
        from: '系统'
      });
    }
    return result;
  }

  /**
   * 给用户直接发放物品（不走邮件系统）
   */
  async grantItems(userId, items) {
    try {
      if (!Array.isArray(items) || items.length === 0) {
        return { success: false, message: '物品列表不能为空' };
      }
      const account = await this._getAccount(userId);
      if (!account) {
        return { success: false, message: '账号不存在' };
      }
      const invStore = await this._getInventoryStore(userId);
      if (!invStore.items) invStore.items = {};

      let itemsConfig = {};
      let packsConfig = {};
      try {
        itemsConfig = this._getShopConfig('items.json') || {};
        packsConfig = this._getShopConfig('packs.json') || {};
      } catch (e) { /* 忽略 */ }

      for (const item of items) {
        // 防御：只接受合法的 {id, count}，拒绝非整数 count 或对象
        if (!item.id || typeof item.id !== 'string') continue;
        const cnt = item.count;
        if (cnt == null || typeof cnt !== 'number' || !Number.isInteger(cnt) || cnt <= 0) {
          logger.error('grantItems 跳过非法条目', { userId, item, countType: typeof cnt });
          continue;
        }
        invStore.items[item.id] = (invStore.items[item.id] || 0) + cnt;
      }

      await this._saveInventoryStore(userId, invStore);
      logger.info('管理员发放物品', { userId, items });

      const itemDescriptions = items.map(i => {
        const conf = itemsConfig[i.id] || packsConfig[i.id] || {};
        return `${conf.icon || '📦'} ${conf.name || i.id} ×${i.count}`;
      }).join('\n');
      await this.sendMail(userId, {
        title: '物品发放通知',
        content: `管理员发放物品到您的账户。\n\n发放的物品：\n${itemDescriptions}`,
        starCoins: 0,
        exp: 0,
        from: '系统'
      });

      return { success: true, granted: items };
    } catch (err) {
      logger.error('发放物品失败', { userId, error: err.message, stack: err.stack });
      return { success: false, message: '发放失败' };
    }
  }
}

module.exports = AccountManager;
