// UserManager.js - 用户连接和会话管理模块
// 职责：管理在线用户、Socket连接、实时用户状态
// 数据持久化由AccountManager负责
const crypto = require('crypto');
const config = require('../config');
const logger = require('../utils/logger');
const dataStore = require('../utils/dataStore');
const { getClientIp } = require('../utils/clientIp');
const { resolveDeviceInfo } = require('../utils/deviceInfo');

class UserManager {
  constructor(accountManager = null) {
    this.accountManager = accountManager;
    this.operationLogger = null;
    // Socket连接管理：socketId -> accountId
    this.socketToAccount = new Map();
    // 在线用户管理：accountId -> 用户会话数据
    this.onlineUsers = new Map();
    // 断开重连定时器：accountId -> timeoutId
    this.disconnectTimers = new Map();
    // 重连宽限期（毫秒）
    this.RECONNECT_GRACE_PERIOD = config.session.reconnectGracePeriod;
    // 系统统计
    this.stats = {
      totalConnections: 0,
      peakOnline: 0,
      totalGames: 0
    };
    this.loadStats();
  }

  // 加载统计数据
  async loadStats() {
    try {
      const saved = await dataStore.read('systemStats');
      if (saved && saved.length > 0) {
        this.stats = { ...this.stats, ...saved[0] };
      }
    } catch (err) {
      logger.warn('加载统计数据失败', { error: err.message });
    }
  }

  // 保存统计数据
  async saveStats() {
    await dataStore.write('systemStats', [this.stats]);
  }

  // 生成用户ID
  generateUserId() {
    return crypto.randomBytes(config.security.guestUserIdBytes).toString('hex'); // 8位十六进制
  }

  // 处理用户连接 - 只负责连接管理，不自动分配ID
  async handleUserConnection(socket, data, io) {
    this.stats.totalConnections++;

    let accountId = null;
    let accountData = null;
    let sessionToken = null;
    let deviceId = '';

    try {
      const socketUa = socket.handshake?.headers?.['user-agent'] || '';
      const socketIp = getClientIp(socket);
      const deviceHint = resolveDeviceInfo(
        { deviceId: data?.deviceId, deviceName: data?.deviceName, userAgent: socketUa },
        socketUa,
        socketIp
      );

      // 情况1：客户端提供了保存的token，尝试验证并恢复会话
      if (data && data.token && data.token !== 'none' && this.accountManager) {
        const tokenResult = await this.accountManager.verifyTokenAndGetAccount(data.token, socketIp, deviceHint);
        if (tokenResult.success) {
          accountId = tokenResult.data.account.account.id;
          accountData = tokenResult.data.account;
          sessionToken = tokenResult.data.token || data.token; // 优先使用刷新后的 token（绑定设备）
          deviceId = deviceHint.deviceId || '';
          logger.info('通过token恢复会话', { accountId, socketId: socket.id });
        }
      }

      // 情况2：没有有效token，创建匿名会话（不分配ID）
      if (!accountId) {
        sessionToken = null;
        accountData = {
          account: {
            id: null,
            type: 'anonymous',
            nickname: '未登录',
            profile: { level: 1, exp: 0 }
          },
          stats: {
            totalGames: 0,
            wins: 0,
            losses: 0,
            draws: 0
          }
        };
        logger.info('创建匿名会话', { socketId: socket.id });
      }

      let userSession;
      const isReconnect = accountId && this.onlineUsers.has(accountId);

      // 通过 token 恢复的登录同样计入登录：更新最后登录时间与登录次数
      // （socket 重连不算，避免网络抖动/多标签页重复累加）
      if (accountId && !isReconnect && accountData?.account) {
        try {
          const now = Date.now();
          const ip = getClientIp(socket);
          const inner = accountData.account;
          const lastLogin = Number(inner.lastLogin) || 0;
          // 60 秒内已有登录记录（如密码登录、v1 的 get_account_by_token）时不重复累加次数
          const recentLogin = lastLogin > 0 && now - lastLogin < 60 * 1000;
          const loginCount = (inner.loginCount || 0) + (recentLogin ? 0 : 1);
          // 与密码登录间隔 60 秒内视为同一次登录，不重复写历史
          const history = Array.isArray(inner.loginHistory) ? inner.loginHistory : [];
          const loginHistory = recentLogin ? history : [...history, { ip, time: now, type: 'token' }].slice(-10);
          await dataStore.update('accounts', { 'account.id': accountId }, {
            'account.lastLogin': now,
            'account.lastSeen': now,
            'account.lastLoginIp': ip,
            'account.loginHistory': loginHistory,
            'account.loginCount': loginCount,
            'account.updatedAt': now
          });
          inner.lastLogin = now;
          inner.lastSeen = now;
          inner.lastLoginIp = ip;
          inner.loginHistory = loginHistory;
          inner.loginCount = loginCount;
        } catch (err) {
          logger.error('更新恢复登录信息失败', { accountId, error: err.message });
        }
      }

      // 关键竞态保护：异步校验 token 期间，用户可能已在同一 socket 上完成账号登录。
      // 此时不能再按匿名/旧 token 会话覆盖，直接复用已绑定的真实账号会话。
      const boundSession = this.getUserBySocketId(socket.id);
      if (boundSession && boundSession.accountId && boundSession.accountId !== accountId) {
        boundSession.socket = socket;
        boundSession.socketId = socket.id;
        boundSession.connectedAt = boundSession.connectedAt || Date.now();
        boundSession.lastActivity = Date.now();
        const boundAccount = boundSession.accountData?.account || {};
        socket.emit('user_connected', {
          accountId: boundSession.accountId,
          token: boundSession.token,
          nickname: boundSession.nickname,
          status: boundSession.status,
          accountType: boundAccount.type || boundSession.accountType || 'registered',
          stats: boundSession.accountData?.stats || {},
          maintenance: config.system.maintenanceEnabled ? {
            enabled: true,
            message: config.system.maintenanceMessage,
            endTime: config.system.maintenanceEndTime || 0,
            startTime: config.system.maintenanceStartTime,
            durationMinutes: config.system.maintenanceCountdownMinutes,
            blockNewGames: config.system.maintenanceBlockNewGames,
            blockChat: config.system.maintenanceBlockChat,
            blockShop: config.system.maintenanceBlockShop,
            blockMail: config.system.maintenanceBlockMail,
            blockRegister: config.system.maintenanceBlockRegister,
            blockProfile: config.system.maintenanceBlockProfile
          } : { enabled: false }
        });
        logger.info('连接校验期间已完成登录，复用已绑定会话', {
          socketId: socket.id,
          boundAccountId: boundSession.accountId,
          ignoredTokenAccountId: accountId
        });
        return boundSession;
      }

      if (isReconnect) {
        // 重连：恢复已有会话，取消清理定时器
        const existingSession = this.onlineUsers.get(accountId);
        const pendingTimer = this.disconnectTimers.get(accountId);
        if (pendingTimer) {
          clearTimeout(pendingTimer);
          this.disconnectTimers.delete(accountId);
        }

        // 更新socket引用
        const oldSocketId = existingSession.socketId;
        if (oldSocketId && oldSocketId !== socket.id) {
          this.socketToAccount.delete(oldSocketId);
        }

        existingSession.socketId = socket.id;
        existingSession.socket = socket;
        existingSession.connectedAt = Date.now();
        existingSession.lastActivity = Date.now();
        existingSession.disconnectedAt = null;
        existingSession.ip = socket.handshake.address;
        if (deviceId) existingSession.deviceId = deviceId;
        if (accountData && accountData.account) {
          existingSession.accountData = accountData;
          existingSession.nickname = accountData.account.nickname || existingSession.nickname;
        }
        userSession = existingSession;
        userSession.isReconnect = true;

        this.socketToAccount.set(socket.id, accountId);

        // 重新加入私人房间
        try {
          socket.join(accountId);
        } catch (roomErr) {
          logger.warn('用户重连加入房间失败', { accountId, error: roomErr.message });
        }

        logger.info('用户重连成功，恢复会话', {
          accountId,
          oldSocketId,
          newSocketId: socket.id,
          status: existingSession.status,
          game: existingSession.game || null
        });
      } else {
        // 新连接：创建新会话
        userSession = {
          accountId: accountId,
          socketId: socket.id,
          socket: socket,
          isReconnect: false,
          token: sessionToken,
          deviceId: deviceId || '',
          nickname: accountData.account?.nickname || '未登录',
          status: 'online',
          game: null,
          gameType: null,
          connectedAt: Date.now(),
          lastActivity: Date.now(),
          accountData: accountData,
          ip: socket.handshake.address,
          userAgent: socket.handshake.headers['user-agent'],
          warningSent: false
        };

        // 存储会话数据
        this.socketToAccount.set(socket.id, accountId || socket.id);
        if (accountId) {
          this.onlineUsers.set(accountId, userSession);
          try {
            socket.join(accountId);
            logger.info('用户加入房间', { accountId, socketId: socket.id });
          } catch (roomErr) {
            logger.warn('用户加入房间失败', { accountId, error: roomErr.message });
          }
        } else {
          this.onlineUsers.set(socket.id, userSession);
        }
      }

      // 更新峰值在线人数
      if (this.onlineUsers.size > this.stats.peakOnline) {
        this.stats.peakOnline = this.onlineUsers.size;
        await this.saveStats();
      }

      logger.userAction(accountId || socket.id, isReconnect ? '重连' : '连接', { ip: userSession.ip });

      // 构建连接响应
      const config = require('../config');
      const connectResponse = {
        accountId: accountId,
        token: sessionToken,
        nickname: userSession.nickname,
        status: userSession.status,
        accountType: accountData.account?.type || 'anonymous',
        stats: accountData.stats || {},
        maintenance: config.system.maintenanceEnabled ? {
          enabled: true,
          message: config.system.maintenanceMessage,
          endTime: config.system.maintenanceEndTime || 0,
          startTime: config.system.maintenanceStartTime,
          durationMinutes: config.system.maintenanceCountdownMinutes,
          blockNewGames: config.system.maintenanceBlockNewGames,
          blockChat: config.system.maintenanceBlockChat,
          blockShop: config.system.maintenanceBlockShop,
          blockMail: config.system.maintenanceBlockMail,
          blockRegister: config.system.maintenanceBlockRegister,
          blockProfile: config.system.maintenanceBlockProfile
        } : { enabled: false }
      };

      // 如果重连时正在游戏中，告知客户端恢复游戏状态
      if (isReconnect && userSession.status === 'playing') {
        connectResponse.reconnected = true;
        connectResponse.game = userSession.game;
        connectResponse.gameType = userSession.gameType;
      }

      socket.emit('user_connected', connectResponse);

      // 广播用户上线（只有已登录用户）
      if (accountId) {
        this.broadcastUserStatus(accountId, 'online', io);
      }

      // 发送在线用户列表
      this.sendOnlineUsers(socket);

      // 发送系统统计
      socket.emit('system_stats', {
        onlineUsers: this.onlineUsers.size,
        peakOnline: this.stats.peakOnline,
        totalConnections: this.stats.totalConnections
      });

      return userSession;

    } catch (err) {
      logger.error('处理用户连接失败', { socketId: socket.id, error: err.message });

      socket.emit('connection_error', {
        message: '连接失败，请稍后重试',
        code: 'CONNECTION_FAILED'
      });

      return null;
    }
  }

  // 更新用户状态
  updateUserStatus(accountId, status, gameType = null) {
    const userSession = this.onlineUsers.get(accountId);
    if (userSession) {
      userSession.status = status;
      if (gameType) userSession.gameType = gameType;
      userSession.lastActivity = Date.now();
      return userSession;
    }
    return null;
  }

  // 更新用户活动时间
  updateUserActivity(accountId) {
    const userSession = this.onlineUsers.get(accountId);
    if (userSession) {
      userSession.lastActivity = Date.now();
      this.resetUserWarning(accountId);
    }
  }

  // 更新用户统计 - 委托给AccountManager
  async updateUserStats(accountId, result, gameType = null, isAI = false, aiDifficulty = null, duration = null, extra = null) {
    if (this.accountManager) {
      try {
        // 委托给AccountManager处理数据持久化
        const statsResult = await this.accountManager.updateGameStats(accountId, result, gameType, isAI, aiDifficulty, duration, extra);

        // 更新本地会话数据
        const userSession = this.onlineUsers.get(accountId);
        if (userSession && statsResult.success) {
          // 获取更新后的账号数据
          const updatedAccount = await this.accountManager.getAccount(accountId);
          if (updatedAccount) {
            userSession.accountData = updatedAccount;
            userSession.nickname = updatedAccount.account?.nickname || userSession.nickname;

            // 通知客户端
            const socket = this.getSocketByAccountId(accountId);
            if (socket) {
              socket.emit('account_updated', { account: updatedAccount });
            }
          }
        }

        return statsResult;
      } catch (err) {
        logger.error('更新用户统计失败', { accountId, error: err.message });
        return { success: false, message: '更新统计失败' };
      }
    }
    return { success: false, message: 'AccountManager不可用' };
  }

  // 广播用户状态
  broadcastUserStatus(accountId, status, io) {
    const userSession = this.onlineUsers.get(accountId);
    if (userSession) {
      io.emit('user_status', {
        accountId: accountId,
        nickname: userSession.nickname,
        status,
        gameType: userSession.gameType,
        accountType: userSession.accountData?.account?.type || 'guest',
        level: userSession.accountData?.account?.profile?.level || 1,
        timestamp: Date.now()
      });
    }
  }

  // 构建在线用户列表数据
  getOnlineUsersData() {
    return Array.from(this.onlineUsers.values())
      .filter(userSession => {
        if (!userSession.accountId) return false;
        if (!userSession.socket) return false; // 已断开但在宽限期内的用户不显示在线
        if (userSession.accountId === userSession.socketId) return false; // 匿名用户
        return true;
      })
      .map(userSession => ({
        accountId: userSession.accountId,
        nickname: userSession.nickname,
        status: userSession.status,
        gameType: userSession.gameType,
        accountType: userSession.accountData?.account?.type || 'guest',
        level: userSession.accountData?.account?.profile?.level || 1
      }));
  }

  // 发送在线用户列表（给单个 socket）
  sendOnlineUsers(socket) {
    socket.emit('online_users', this.getOnlineUsersData());
  }

  // 广播在线用户列表到所有在线 socket
  broadcastOnlineUsers(io) {
    io.emit('online_users', this.getOnlineUsersData());
  }

  // 同步账号数据（等级/经验等变化后调用）：刷新会话中的账号缓存，并广播最新在线列表
  async syncAccountData(accountId, io, account = null) {
    if (!accountId || !this.accountManager) return;
    const userSession = this.onlineUsers.get(String(accountId));
    if (!userSession) return;
    try {
      const fresh = account || await this.accountManager.getAccount(String(accountId));
      if (fresh) {
        userSession.accountData = fresh;
        userSession.nickname = fresh.account?.nickname || userSession.nickname;
      }
      this.broadcastOnlineUsers(io);
    } catch (err) {
      logger.warn('同步账号数据失败', { accountId, error: err.message });
    }
  }

  // 处理用户断开连接
  async handleUserDisconnect(socketId, io) {
    const accountId = this.socketToAccount.get(socketId);
    if (!accountId) return null;

    // 检查是否是匿名用户（accountId === socketId）
    if (accountId === socketId) {
      // 匿名用户，直接清理
      this.onlineUsers.delete(socketId);
      this.socketToAccount.delete(socketId);
      logger.info('匿名用户断开连接', { socketId });
      return null;
    }

    // 已登录用户
    const userSession = this.onlineUsers.get(accountId);
    if (!userSession) {
      this.socketToAccount.delete(socketId);
      return null;
    }

    // 取消之前的重连定时器（如果有）
    const existingTimer = this.disconnectTimers.get(accountId);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }

    logger.userAction(accountId, '断开连接', {
      onlineDuration: Date.now() - userSession.connectedAt
    });

    // 记录操作日志
    if (this.operationLogger) {
      this.operationLogger.getLogout(accountId, userSession.nickname || '', { onlineDuration: Date.now() - userSession.connectedAt });
    }

    // 标记为断开状态，但保留会话数据（给重连留宽限期）
    userSession.disconnectedAt = Date.now();
    userSession.socket = null;
    userSession.socketId = null;
    this.socketToAccount.delete(socketId);

    // 广播离线状态
    this.broadcastUserStatus(accountId, 'offline', io);

    // 保存最后在线时间
    if (this.accountManager) {
      try {
        await this.accountManager.updateLastSeen(accountId);
      } catch (err) {
        logger.warn('保存最后在线时间失败', { accountId, error: err.message });
      }
    }

    // 设置延迟清理定时器
    const timer = setTimeout(() => {
      this.finalizeDisconnect(accountId, io);
    }, this.RECONNECT_GRACE_PERIOD);
    this.disconnectTimers.set(accountId, timer);

    return userSession;
  }

  // 用户主动退出登录：记录日志、下线，并把当前 socket 还原为匿名会话（便于退出后直接重新登录）
  async handleUserLogout(accountId, io) {
    if (!accountId) return null;

    const userSession = this.onlineUsers.get(accountId);
    if (!userSession) return null;

    const socketId = userSession.socketId;

    // 取消重连定时器
    const timer = this.disconnectTimers.get(accountId);
    if (timer) {
      clearTimeout(timer);
      this.disconnectTimers.delete(accountId);
    }

    // 记录操作日志
    if (this.operationLogger) {
      this.operationLogger.getLogout(accountId, userSession.nickname || '', {
        onlineDuration: Date.now() - userSession.connectedAt,
        reason: 'manual'
      });
    }

    // 广播离线状态
    this.broadcastUserStatus(accountId, 'offline', io);

    // 保存最后在线时间
    if (this.accountManager) {
      try {
        await this.accountManager.updateLastSeen(accountId);
      } catch (err) {
        logger.warn('保存最后在线时间失败', { accountId, error: err.message });
      }
    }

    // 退出账号所在房间，并把会话还原为匿名状态
    this.onlineUsers.delete(accountId);
    if (socketId) {
      try { userSession.socket?.leave(accountId); } catch (e) { /* 忽略离开房间错误 */ }
      userSession.accountId = null;
      userSession.token = null;
      userSession.nickname = '未登录';
      userSession.accountType = 'anonymous';
      userSession.accountData = {
        account: {
          id: null,
          type: 'anonymous',
          nickname: '未登录',
          profile: { level: 1, exp: 0 }
        },
        stats: { totalGames: 0, wins: 0, losses: 0, draws: 0 }
      };
      userSession.status = 'online';
      userSession.game = null;
      userSession.gameType = null;
      this.socketToAccount.set(socketId, socketId);
      this.onlineUsers.set(socketId, userSession);
    }

    logger.info('用户主动退出登录', { accountId, socketId });
    return userSession;
  }

  // 最终清理断开的用户会话（宽限期结束后调用）
  finalizeDisconnect(accountId, io) {
    this.disconnectTimers.delete(accountId);
    const userSession = this.onlineUsers.get(accountId);
    if (!userSession) return;

    // 如果用户已经重连（socket已恢复），不清理
    if (userSession.socket && userSession.socketId) {
      return;
    }

    logger.info('用户重连宽限期结束，清理会话', { accountId });

    // 清理游戏状态（如果还在游戏中）
    if (userSession.status === 'playing') {
      userSession.status = 'online';
      userSession.game = null;
      userSession.gameType = null;
    }

    this.onlineUsers.delete(accountId);
  }

  // 获取用户会话（通过socketId）
  getUserBySocketId(socketId) {
    const accountId = this.socketToAccount.get(socketId);
    // 如果accountId是socketId本身（匿名用户），直接返回
    if (accountId === socketId) {
      return this.onlineUsers.get(socketId);
    }
    return accountId ? this.onlineUsers.get(accountId) : null;
  }

  // 游客登录 - 分配游客账号
  async handleGuestLogin(socket, data = null) {
    try {
      if (!this.accountManager) {
        return { success: false, message: 'AccountManager不可用' };
      }

      const socketUa = socket.handshake?.headers?.['user-agent'] || '';
      const socketIp = getClientIp(socket);
      const device = resolveDeviceInfo(
        { deviceId: data?.deviceId, deviceName: data?.deviceName, userAgent: socketUa },
        socketUa,
        socketIp
      );
      const guestResult = await this.accountManager.createGuestUser(null, socketIp, device);
      if (!guestResult) {
        return { success: false, message: '创建游客账号失败' };
      }

      const accountId = guestResult.account.id;
      const sessionToken = this.accountManager.generateSessionToken(accountId, device.deviceId);

      // 更新用户会话
      const userSession = this.getUserBySocketId(socket.id);
      if (userSession) {
        // 删除旧的匿名会话
        this.onlineUsers.delete(socket.id);

        // 创建新的游客会话
        userSession.accountId = accountId;
        userSession.token = sessionToken;
        userSession.deviceId = device.deviceId;
        userSession.nickname = guestResult.account.nickname;
        userSession.accountData = guestResult;
        userSession.accountType = 'guest';

        // 存储新的会话
        this.socketToAccount.set(socket.id, accountId);
        this.onlineUsers.set(accountId, userSession);
      }

      logger.info('游客登录成功', { accountId, socketId: socket.id });

      return {
        success: true,
        message: '游客登录成功',
        data: {
          account: guestResult,
          token: sessionToken,
          loginType: 'guest'
        }
      };
    } catch (err) {
      logger.error('游客登录失败', { socketId: socket.id, error: err.message });
      return { success: false, message: '游客登录失败' };
    }
  }

  // 账号登录 - 验证用户名密码
  async handleAccountLogin(socket, username, password) {
    try {
      if (!this.accountManager) {
        return { success: false, message: 'AccountManager不可用' };
      }

      const result = await this.accountManager.login(username, password, getClientIp(socket));
      if (!result.success) {
        return result;
      }

      const account = result.account;
      const accountId = account.account.id;
      const sessionToken = this.accountManager.generateSessionToken(accountId);

      // 更新用户会话
      const userSession = this.getUserBySocketId(socket.id);
      if (userSession) {
        // 删除旧的匿名会话
        this.onlineUsers.delete(socket.id);

        // 创建新的账号会话
        userSession.accountId = accountId;
        userSession.token = sessionToken;
        userSession.nickname = account.account.nickname;
        userSession.accountData = account;
        userSession.accountType = account.account.type;

        // 存储新的会话
        this.socketToAccount.set(socket.id, accountId);
        this.onlineUsers.set(accountId, userSession);
      }

      logger.info('账号登录成功', { accountId, username, socketId: socket.id });

      return {
        success: true,
        message: '账号登录成功',
        data: {
          account: account,
          token: sessionToken,
          loginType: 'account'
        }
      };
    } catch (err) {
      logger.error('账号登录失败', { username, socketId: socket.id, error: err.message });
      return { success: false, message: '账号登录失败' };
    }
  }

  // 获取用户会话（通过accountId）
  getUserByAccountId(accountId) {
    return this.onlineUsers.get(accountId);
  }

  // 获取用户socket（通过accountId）
  getSocketByAccountId(accountId) {
    const userSession = this.onlineUsers.get(accountId);
    return userSession ? userSession.socket : null;
  }

  // 获取所有在线用户
  getAllUsers() {
    return Array.from(this.onlineUsers.values());
  }

  // 获取在线用户数
  getOnlineCount() {
    let count = 0;
    for (const userSession of this.onlineUsers.values()) {
      if (userSession.socket) count++;
    }
    return count;
  }

  // 获取等待匹配的用户数
  getWaitingCount(gameType = null) {
    let count = 0;
    for (const userSession of this.onlineUsers.values()) {
      if (!userSession.socket) continue;
      if (userSession.status === 'waiting') {
        if (!gameType || userSession.gameType === gameType) {
          count++;
        }
      }
    }
    return count;
  }

  // 获取游戏中的用户数
  getPlayingCount() {
    let count = 0;
    for (const userSession of this.onlineUsers.values()) {
      if (!userSession.socket) continue;
      if (userSession.status === 'playing') {
        count++;
      }
    }
    return count;
  }

  // 踢出用户
  // code: 踢出类型（inactive=长时间未活动，可自动重连恢复登录；其余视为管理/封禁类踢出）
  kickUser(accountId, reason = '管理员操作', code = null) {
    const socket = this.getSocketByAccountId(accountId);
    if (socket) {
      socket.emit('kicked', { reason, code });
      socket.disconnect(true);
      logger.userAction(accountId, '被踢出', { reason, code });
      return true;
    }
    return false;
  }

  // 检查不活跃用户
  checkInactiveUsers(io, timeout = config.game.inactivityTimeout) {
    const now = Date.now();
    const inactiveUsers = [];
    const warningUsers = [];

    for (const [accountId, userSession] of this.onlineUsers) {
      if (userSession.status === 'online') {
        const inactivityTime = now - userSession.lastActivity;

        // 第一阶段：15分钟无活动，发送警告
        if (inactivityTime > config.session.inactiveWarningTime && !userSession.warningSent) {
          warningUsers.push({ accountId, userSession, inactivityTime });
        }

        // 第二阶段：超过超时时间，准备断开
        if (inactivityTime > timeout) {
          inactiveUsers.push(accountId);
        }
      }
    }

    // 发送警告消息
    for (const { accountId, userSession, inactivityTime } of warningUsers) {
      const socket = this.getSocketByAccountId(accountId);
      if (socket) {
        const remainingMinutes = Math.ceil((timeout - inactivityTime) / 1000 / 60);
        socket.emit('inactive_warning', {
          message: `您已${Math.floor(inactivityTime / 1000 / 60)}分钟未活动，${remainingMinutes}分钟后将被断开连接`,
          level: 'warning',
          remainingTime: remainingMinutes * 60 * 1000
        });
        userSession.warningSent = true;
        logger.info('发送不活跃警告', { accountId, inactivityTime: Math.floor(inactivityTime / 1000 / 60) });
      }
    }

    // 处理超时用户
    for (const accountId of inactiveUsers) {
      const socket = this.getSocketByAccountId(accountId);
      if (socket) {
        socket.emit('inactive_warning', {
          message: '您已长时间未活动，即将断开连接',
          level: 'critical'
        });

        // 30秒后断开连接
        setTimeout(() => {
          const userSession = this.onlineUsers.get(accountId);
          if (userSession && userSession.status === 'online') {
            this.kickUser(accountId, '长时间未活动', 'inactive');
            logger.info('断开不活跃用户', { accountId, inactivityTime: Math.floor((Date.now() - userSession.lastActivity) / 1000 / 60) });
          }
        }, config.session.inactiveKickDelay); // 30秒后断开
      }
    }

    return { inactiveCount: inactiveUsers.length, warningCount: warningUsers.length };
  }

  // 重置用户警告状态
  resetUserWarning(accountId) {
    const userSession = this.onlineUsers.get(accountId);
    if (userSession && userSession.warningSent) {
      userSession.warningSent = false;
      logger.info('重置用户警告状态', { accountId });
    }
  }

  // 获取排行榜 - 委托给AccountManager
  async getLeaderboard(limit = 10, gameType = 'all') {
    if (!this.accountManager) {
      logger.error('AccountManager不可用，无法获取排行榜');
      return [];
    }

    try {
      return await this.accountManager.getLeaderboard(limit, gameType);
    } catch (err) {
      logger.error('获取排行榜失败', { error: err.message });
      return [];
    }
  }
  // 获取系统统计
  getSystemStats() {
    return {
      ...this.stats,
      onlineUsers: this.onlineUsers.size,
      waitingUsers: this.getWaitingCount(),
      playingUsers: this.getPlayingCount()
    };
  }
}

module.exports = UserManager;
