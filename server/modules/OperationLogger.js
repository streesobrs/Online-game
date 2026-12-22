const fs = require('fs');
const path = require('path');
const config = require('../config');
const dataStore = require('../utils/dataStore');
const logger = require('../utils/logger');

const MAX_RECORDS_PER_USER = 200000;
const MAX_DAYS = 90;
const TRACE_RETENTION_DAYS = 7;

// 日志中需要脱敏的字段，避免 token / 密码等明文落盘与展示
const SENSITIVE_KEYS = new Set([
  'token', 'usertoken', 'password', 'oldpassword', 'newpassword',
  'confirmpassword', 'secret', 'authorization'
]);

class OperationLogger {
  constructor() {
    this.logDir = path.join(config.paths.data, 'operation_logs');
    this._clientResolver = null;
    // 已确认存在的目录缓存，避免每条日志都同步 existsSync + mkdirSync
    this._ensuredDirs = new Set();
    // 用户日志索引内存缓存：userId -> { positions, loaded, loading, timer, writing, dirty }
    // 每条日志都整文件重写索引是 O(N) 写放大，改为内存追加 + 延迟落盘
    this._userIndexState = new Map();
    this._indexFlushDelayMs = 200;
    this._initDir();
  }

  // 注入客户端类型解析器：传入账号ID，返回该账号当前使用的客户端（v1 / v2）
  setClientResolver(resolver) {
    this._clientResolver = typeof resolver === 'function' ? resolver : null;
  }

  _resolveClientType(userId) {
    if (!userId || !this._clientResolver) return null;
    try {
      return this._clientResolver(userId) || null;
    } catch (e) {
      return null;
    }
  }

  _initDir() {
    if (!fs.existsSync(this.logDir)) {
      fs.mkdirSync(this.logDir, { recursive: true });
    }
  }

  _dateStr(timestamp = Date.now()) {
    const d = new Date(timestamp);
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  _ensureDir(dir) {
    if (this._ensuredDirs.has(dir)) return;
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    this._ensuredDirs.add(dir);
  }

  _dateFile(dateStr, category = 'default') {
    const dir = path.join(this.logDir, category);
    this._ensureDir(dir);
    return path.join(dir, `${dateStr}.jsonl`);
  }

  _userIndexFile(userId) {
    const dir = path.join(this.logDir, 'index');
    this._ensureDir(dir);
    return path.join(dir, `${userId}.json`);
  }

  async _appendToJsonl(filePath, entry) {
    const line = JSON.stringify(entry) + '\n';
    await fs.promises.appendFile(filePath, line, 'utf8');
  }

  async _readJsonl(filePath) {
    try {
      const data = await fs.promises.readFile(filePath, 'utf8');
      return data.trim().split('\n').filter(Boolean).map(line => {
        try {
          return JSON.parse(line);
        } catch (e) {
          return null;
        }
      }).filter(Boolean);
    } catch (e) {
      if (e.code === 'ENOENT') return [];
      logger.warn('读取日志文件失败', { file: filePath, error: e.message });
      return [];
    }
  }

  /**
   * 更新用户日志索引（把这次记录的位置追加进去）
   *
   * 索引原先每条日志都要「读整份 JSON → push → 整份重写」，日志越多越慢（O(N) 写放大）。
   * 现在改为首次从磁盘加载到内存，之后只在内存数组追加，并延迟合并落盘；
   * 落盘仍用 tmp + rename 原子替换，查询时优先读内存里的最新索引。
   */
  async _loadUserIndex(userId) {
    let state = this._userIndexState.get(userId);
    if (!state) {
      state = { positions: [], loaded: false, loading: null, timer: null, writing: null, dirty: false };
      this._userIndexState.set(userId, state);
    }
    if (state.loaded) return state;
    if (!state.loading) {
      state.loading = (async () => {
        try {
          const data = await fs.promises.readFile(this._userIndexFile(userId), 'utf8');
          // 空文件（旧版非原子写截断留下的）当「还没有索引」重建，而不是 parse 报错
          if (data.trim()) {
            const parsed = JSON.parse(data);
            if (Array.isArray(parsed.positions)) {
              state.positions = parsed.positions;
            }
          }
        } catch (e) {
          if (e.code !== 'ENOENT') {
            logger.warn('读取用户日志索引失败', { userId, error: e.message });
          }
        } finally {
          state.loaded = true;
          state.loading = null;
        }
      })();
    }
    await state.loading;
    return state;
  }

  async _updateUserIndex(userId, entry, filePath) {
    try {
      const state = await this._loadUserIndex(userId);
      state.positions.push({
        date: this._dateStr(entry.timestamp),
        category: entry.category === 'trace' ? 'trace' : 'default',
        file: path.basename(filePath),
        timestamp: entry.timestamp,
        id: entry.id
      });

      // 限制索引长度
      if (state.positions.length > MAX_RECORDS_PER_USER) {
        state.positions.splice(0, state.positions.length - MAX_RECORDS_PER_USER);
      }

      this._scheduleIndexFlush(userId, state);
    } catch (e) {
      // 索引只是查询用的加速表，写失败不影响日志正文已落盘
      logger.error('更新用户日志索引失败', { userId, error: e.message });
    }
  }

  _scheduleIndexFlush(userId, state) {
    if (state.timer) return;
    state.timer = setTimeout(() => {
      state.timer = null;
      this._flushUserIndex(userId, state);
    }, this._indexFlushDelayMs);
    if (state.timer.unref) state.timer.unref();
  }

  async _flushUserIndex(userId, state) {
    if (state.writing) {
      state.dirty = true;
      return state.writing;
    }
    const indexFile = this._userIndexFile(userId);
    state.writing = (async () => {
      try {
        const index = { userId, positions: state.positions };
        const tmpPath = indexFile + '.tmp';
        await fs.promises.writeFile(tmpPath, JSON.stringify(index), 'utf8');
        await dataStore.atomicRename(tmpPath, indexFile);
      } catch (e) {
        logger.error('写入用户日志索引失败', { userId, error: e.message });
      }
    })();
    await state.writing;
    state.writing = null;
    if (state.dirty) {
      state.dirty = false;
      return this._flushUserIndex(userId, state);
    }
  }

  // 进程退出前把所有待落盘的用户索引刷盘
  async flushIndexes() {
    const tasks = [];
    for (const [userId, state] of this._userIndexState) {
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
      if (state.loaded) {
        tasks.push(this._flushUserIndex(userId, state));
      }
    }
    await Promise.all(tasks);
  }

  _sanitizeValue(value, maxDepth = 3, currentDepth = 0) {
    if (value === null || value === undefined) return value;
    if (typeof value !== 'object') {
      if (typeof value === 'string' && value.length > 500) {
        return value.substring(0, 500) + '...';
      }
      return value;
    }
    if (currentDepth >= maxDepth) {
      if (Array.isArray(value)) return `[Array(${value.length})]`;
      return '[Object]';
    }
    if (Array.isArray(value)) {
      return value.slice(0, 50).map(v => this._sanitizeValue(v, maxDepth, currentDepth + 1));
    }
    const result = {};
    for (const [k, v] of Object.entries(value)) {
      result[k] = SENSITIVE_KEYS.has(String(k).toLowerCase())
        ? '***'
        : this._sanitizeValue(v, maxDepth, currentDepth + 1);
    }
    return result;
  }

  async log(op) {
    const logEntry = {
      id: Date.now().toString(36) + Math.random().toString(36).substr(2, 8),
      action: op.action || 'unknown',
      category: op.category || 'other',
      timestamp: Date.now()
    };

    if (op.userId) logEntry.userId = op.userId;
    if (op.username) logEntry.username = op.username;
    if (op.targetId) logEntry.targetId = op.targetId;
    if (op.targetName) logEntry.targetName = op.targetName;
    if (op.amount !== undefined && op.amount !== null && op.amount !== 0) logEntry.amount = op.amount;
    if (op.before !== undefined && op.before !== null) logEntry.before = this._sanitizeValue(op.before);
    if (op.after !== undefined && op.after !== null) logEntry.after = this._sanitizeValue(op.after);
    if (op.details !== undefined && op.details !== null && Object.keys(op.details).length > 0) logEntry.details = this._sanitizeValue(op.details);
    if (op.ip) logEntry.ip = op.ip;

    // 统一记录客户端类型（v1 / v2），便于按客户端追溯所有操作
    const clientType = op.clientType || this._resolveClientType(op.userId);
    if (clientType) logEntry.clientType = clientType;

    const userId = op.userId || 'anonymous';
    const isTrace = logEntry.category === 'trace';
    const category = isTrace ? 'trace' : 'default';
    const dateStr = this._dateStr(logEntry.timestamp);
    const filePath = this._dateFile(dateStr, category);

    await this._appendToJsonl(filePath, logEntry);
    await this._updateUserIndex(userId, logEntry, filePath);

    return logEntry;
  }

  async logSocketEvent(userId, username, event, data, details = {}) {
    const sanitized = this._sanitizeValue(data, 2, 0);
    // category 由调用方指定（如管理端事件为 admin），未指定时按追踪日志处理
    const { category, ...extraDetails } = details;
    return this.log({
      userId,
      username,
      action: 'socket_' + event,
      category: category || 'trace',
      details: { event, data: sanitized, ...extraDetails }
    });
  }

  async _readLegacyLogs(startTime, endTime) {
    // 从旧 dataStore 格式读取（兼容迁移期数据）
    const userIds = await this._listLegacyUserIds();
    const allLogs = [];
    for (const id of userIds.slice(0, 500)) {
      try {
        const data = await dataStore.readOne('operationLogs', id);
        if (data && Array.isArray(data.logs)) {
          for (const log of data.logs) {
            if (log.timestamp >= startTime && log.timestamp <= endTime) {
              allLogs.push(log);
            }
          }
        }
      } catch (e) {
        // 静默跳过
      }
    }
    return allLogs;
  }

  async _listLegacyUserIds() {
    try {
      const dir = this.logDir;
      if (!fs.existsSync(dir)) return [];
      const files = await fs.promises.readdir(dir);
      return files.filter(f => f.endsWith('.json') && !f.startsWith('index'))
        .map(f => f.replace('.json', ''));
    } catch (e) {
      return [];
    }
  }

  async queryLogs(params) {
    const { userId, username, action, category, targetId, clientType, startDate, endDate, page = 1, pageSize = 50, includeTrace = false } = params;

    const parsedPage = Math.max(1, parseInt(page) || 1);
    const parsedPageSize = Math.min(200, Math.max(1, parseInt(pageSize) || 50));

    const startTime = startDate ? new Date(startDate).getTime() : Date.now() - 30 * 24 * 60 * 60 * 1000;
    const endTime = endDate ? new Date(endDate).getTime() + 24 * 60 * 60 * 1000 : Date.now();

    let allLogs = [];

    if (userId) {
      // 使用用户索引快速定位：内存里已有最新索引时直接用，避免读到尚未落盘的旧文件
      let index = { userId, positions: [] };
      const memState = this._userIndexState.get(userId);
      if (memState && memState.loaded) {
        index = { userId, positions: memState.positions };
      } else {
        const indexFile = this._userIndexFile(userId);
        try {
          const data = await fs.promises.readFile(indexFile, 'utf8');
          if (data.trim()) {
            index = JSON.parse(data);
          } else {
            // 空索引文件：旧版非原子写被截断留下的，这个账号的日志按 userId 就查不出来了
            logger.warn('用户日志索引为空，该账号将查不到历史日志', { userId });
          }
        } catch (e) {
          if (e.code !== 'ENOENT') {
            logger.warn('读取用户日志索引失败', { userId, error: e.message });
          }
        }
      }

      const relevantPositions = (index.positions || []).filter(pos => {
        if (pos.timestamp < startTime || pos.timestamp > endTime) return false;
        if (!includeTrace && pos.category === 'trace') return false;
        return true;
      });

      const fileCache = new Map();
      for (const pos of relevantPositions) {
        const filePath = path.join(this.logDir, pos.category || 'default', pos.file);
        if (!fileCache.has(filePath)) {
          fileCache.set(filePath, await this._readJsonl(filePath));
        }
      }

      const validIds = new Set(relevantPositions.map(p => p.id));
      for (const logs of fileCache.values()) {
        for (const log of logs) {
          if (log.userId === userId && validIds.has(log.id)) {
            allLogs.push(log);
          }
        }
      }

      // 补充旧 dataStore 格式数据（兼容迁移期）
      const legacyLogs = await this._readLegacyLogs(startTime, endTime);
      for (const log of legacyLogs) {
        if (log.userId === userId) {
          allLogs.push(log);
        }
      }
    } else {
      // 全局查询：按日期范围读取
      const dateList = [];
      for (let t = startTime; t <= endTime; t += 24 * 60 * 60 * 1000) {
        dateList.push(this._dateStr(t));
      }

      for (const dateStr of dateList) {
        const categories = includeTrace ? ['default', 'trace'] : ['default'];
        for (const cat of categories) {
          const filePath = this._dateFile(dateStr, cat);
          const logs = await this._readJsonl(filePath);
          allLogs = allLogs.concat(logs);
        }
      }

      // 补充旧 dataStore 格式数据（兼容迁移期）
      const legacyLogs = await this._readLegacyLogs(startTime, endTime);
      allLogs = allLogs.concat(legacyLogs);
    }

    // 去重：同一条日志可能同时存在于 jsonl 与迁移期旧格式中
    const seenIds = new Set();
    allLogs = allLogs.filter(l => {
      if (!l.id) return true;
      if (seenIds.has(l.id)) return false;
      seenIds.add(l.id);
      return true;
    });

    // 过滤
    let logs = allLogs;
    if (username) logs = logs.filter(l => l.username && l.username.toLowerCase().includes(username.toLowerCase()));
    if (action) logs = logs.filter(l => l.action === action);
    if (category) logs = logs.filter(l => l.category === category);
    if (targetId) logs = logs.filter(l => l.targetId === targetId);
    if (clientType) logs = logs.filter(l => l.clientType === clientType);

    logs.sort((a, b) => b.timestamp - a.timestamp);

    const total = logs.length;
    const totalPages = Math.max(1, Math.ceil(total / parsedPageSize));
    const startIdx = (parsedPage - 1) * parsedPageSize;
    const pageData = logs.slice(startIdx, startIdx + parsedPageSize);

    return {
      data: pageData,
      pagination: { page: parsedPage, pageSize: parsedPageSize, total, totalPages },
      stats: {
        total,
        today: logs.filter(l => {
          const d = new Date(l.timestamp);
          const today = new Date();
          return d.getDate() === today.getDate() && d.getMonth() === today.getMonth() && d.getFullYear() === today.getFullYear();
        }).length
      }
    };
  }

  async cleanup() {
    const cutoffTime = Date.now() - MAX_DAYS * 24 * 60 * 60 * 1000;
    const traceCutoffTime = Date.now() - TRACE_RETENTION_DAYS * 24 * 60 * 60 * 1000;

    try {
      const dirs = ['default', 'trace'];
      for (const dir of dirs) {
        const fullDir = path.join(this.logDir, dir);
        if (!fs.existsSync(fullDir)) continue;
        const files = await fs.promises.readdir(fullDir);
        for (const file of files) {
          if (!file.endsWith('.jsonl')) continue;
          const dateStr = file.replace('.jsonl', '');
          const fileTime = new Date(dateStr).getTime();
          const limit = dir === 'trace' ? traceCutoffTime : cutoffTime;
          if (fileTime < limit) {
            await fs.promises.unlink(path.join(fullDir, file));
          }
        }
      }
    } catch (e) {
      logger.warn('操作日志清理失败', { error: e.message });
    }
  }

  // ===== 便捷方法 =====

  async getItemUse(userId, username, itemId, itemName, count, details = {}) {
    return this.log({
      userId,
      username,
      action: 'item_use',
      category: 'item',
      targetId: itemId,
      targetName: itemName,
      amount: -count,
      details
    });
  }

  async getItemPurchase(userId, username, itemId, itemName, count, price, details = {}) {
    return this.log({
      userId,
      username,
      action: 'item_purchase',
      category: 'item',
      targetId: itemId,
      targetName: itemName,
      amount: count,
      details: { price, ...details }
    });
  }

  async getPackOpen(userId, username, packId, packName, rewards, details = {}) {
    return this.log({
      userId,
      username,
      action: 'pack_open',
      category: 'pack',
      targetId: packId,
      targetName: packName,
      amount: rewards.length,
      details: { rewards, ...details }
    });
  }

  async getCurrencyAdd(userId, username, amount, reason, details = {}) {
    return this.log({
      userId,
      username,
      action: 'currency_add',
      category: 'currency',
      targetName: reason,
      amount: amount,
      details
    });
  }

  async getCurrencySpend(userId, username, amount, reason, details = {}) {
    return this.log({
      userId,
      username,
      action: 'currency_spend',
      category: 'currency',
      targetName: reason,
      amount: -amount,
      details
    });
  }

  async getCosmeticEquip(userId, username, category, itemId, itemName, details = {}) {
    return this.log({
      userId,
      username,
      action: 'cosmetic_equip',
      category: 'cosmetic',
      targetId: itemId,
      targetName: `${category}: ${itemName}`,
      details
    });
  }

  async getCosmeticUnequip(userId, username, category, details = {}) {
    return this.log({
      userId,
      username,
      action: 'cosmetic_unequip',
      category: 'cosmetic',
      targetName: category,
      details
    });
  }

  async getVipPurchase(userId, username, vipName, days, details = {}) {
    return this.log({
      userId,
      username,
      action: 'vip_purchase',
      category: 'vip',
      targetName: vipName,
      amount: days,
      details
    });
  }

  async getVipRenew(userId, username, vipName, days, details = {}) {
    return this.log({
      userId,
      username,
      action: 'vip_renew',
      category: 'vip',
      targetName: vipName,
      amount: days,
      details
    });
  }

  async getExpChange(userId, username, amount, source, details = {}) {
    return this.log({
      userId,
      username,
      action: 'exp_change',
      category: 'exp',
      targetName: source,
      amount: amount,
      details
    });
  }

  async getLevelUp(userId, username, oldLevel, newLevel, details = {}) {
    return this.log({
      userId,
      username,
      action: 'level_up',
      category: 'exp',
      targetName: `等级提升 ${oldLevel} -> ${newLevel}`,
      amount: newLevel - oldLevel,
      details: { oldLevel, newLevel, ...details }
    });
  }

  async getLogin(userId, username, ip = '', details = {}) {
    return this.log({
      userId,
      username,
      action: 'login',
      category: 'account',
      ip,
      details
    });
  }

  async getLogout(userId, username, details = {}) {
    return this.log({
      userId,
      username,
      action: 'logout',
      category: 'account',
      details
    });
  }

  async getRegister(userId, username, details = {}) {
    return this.log({
      userId,
      username,
      action: 'register',
      category: 'account',
      details
    });
  }

  async getAchievementUnlock(userId, username, achievementId, achievementName, details = {}) {
    return this.log({
      userId,
      username,
      action: 'achievement_unlock',
      category: 'achievement',
      targetId: achievementId,
      targetName: achievementName,
      details
    });
  }

  async getChat(userId, username, channel, message, details = {}) {
    return this.log({
      userId,
      username,
      action: 'chat',
      category: 'chat',
      targetName: channel,
      details: { message, ...details }
    });
  }

  async getReport(userId, username, targetUserId, reason, details = {}) {
    return this.log({
      userId,
      username,
      action: 'report',
      category: 'moderation',
      targetId: targetUserId,
      targetName: reason,
      details
    });
  }

  async getAdminAction(adminId, adminName, action, targetId, targetName, details = {}) {
    return this.log({
      userId: adminId,
      username: adminName,
      action: 'admin_' + action,
      category: 'admin',
      targetId: targetId,
      targetName: targetName,
      details
    });
  }
}

module.exports = OperationLogger;
