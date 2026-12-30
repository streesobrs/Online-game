const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

// 加载配置
const config = require('./config');
const logger = require('./utils/logger');
const dataStore = require('./utils/dataStore');
const sessionTokenUtil = require('./utils/sessionToken');
const runtimeConfig = require('./modules/runtimeConfig');
const { getClientIp } = require('./utils/clientIp');
const { resolveDeviceInfo } = require('./utils/deviceInfo');

// 初始化运行时配置（从磁盘加载覆盖值，必须在使用config之前调用）
runtimeConfig.init(config);

// 加载模块
const UserManager = require('./modules/UserManager');
const GameManager = require('./modules/GameManager');
const { DouDiZhuManager } = require('./modules/DouDiZhuManager');
const AdminManager = require('./modules/AdminManager');
const ChatManager = require('./modules/ChatManager');
const VersionManager = require('./modules/VersionManager');
const AccountManager = require('./modules/AccountManager');
const AchievementManager = require('./modules/AchievementManager');
const AIManager = require('./modules/AIManager');
const AILearningManager = require('./modules/AILearningManager');
const ThemeManager = require('./modules/ThemeManager');
const FeedbackManager = require('./modules/FeedbackManager');
const GameFeedbackManager = require('./modules/GameFeedbackManager');
const AnnouncementManager = require('./modules/AnnouncementManager');
const ShopManager = require('./modules/ShopManager');
const LotteryManager = require('./modules/LotteryManager');
const FriendsManager = require('./modules/FriendsManager');
const OperationLogger = require('./modules/OperationLogger');
const UpdateManager = require('./modules/UpdateManager');
const GitUpdateManager = require('./modules/GitUpdateManager');

// 初始化Express应用
const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST'],
    credentials: true
  },
  pingTimeout: config.server.socket.pingTimeout,
  pingInterval: config.server.socket.pingInterval,
  transports: ['websocket', 'polling'],
  upgradeTimeout: config.server.socket.upgradeTimeout,
  maxHttpBufferSize: config.server.socket.maxHttpBufferSize,
  // 认证中间件
  allowRequest: (req, callback) => {
    const token = req._query.token || (req.headers.authorization?.replace('Bearer ', ''));
    // 不需要认证，允许所有连接
    callback(null, true);
  }
});

// 中间件
app.use(cors());

// gzip 压缩中间件（优雅降级：未安装 compression 时跳过）
try {
  const compression = require('compression');
  app.use(compression({ level: 6, threshold: 1024 }));
} catch (e) {
  logger.warn('未安装 compression 模块，响应未压缩。建议执行 npm install compression');
}

// 安全 HTTP 头中间件（优雅降级：未安装 helmet 时跳过）
try {
  const helmet = require('helmet');
  // COOP 与 Origin-Agent-Cluster 仅在「可信来源」（HTTPS 或 localhost）下有效；
  // 通过明文 HTTP + IP 访问时浏览器会直接忽略并打印警告，故这类请求不下发。
  app.use((req, res, next) => {
    const host = String(req.headers.host || '').split(':')[0];
    const isTrustedOrigin = req.secure
      || req.headers['x-forwarded-proto'] === 'https'
      || host === 'localhost'
      || host === '127.0.0.1';
    helmet({
      contentSecurityPolicy: false, // 关闭CSP避免破坏内联脚本（前端单文件架构）
      crossOriginEmbedderPolicy: false,
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      crossOriginOpenerPolicy: isTrustedOrigin ? undefined : false,
      originAgentCluster: isTrustedOrigin ? undefined : false,
    })(req, res, next);
  });
} catch (e) {
  logger.warn('未安装 helmet 模块，安全头未启用。建议执行 npm install helmet');
}

app.use(express.json({ limit: config.server.http.bodyLimit }));
app.use(express.urlencoded({ extended: true, limit: config.server.http.bodyLimit }));

// Token认证中间件
function authenticateToken(req, res, next) {
  const token = req.headers.authorization?.replace('Bearer ', '') || req.body.token || req.query.token;

  if (!token) {
    return res.status(401).json({ success: false, message: '缺少认证Token' });
  }

  if (adminManager && adminManager.verifyToken(token)) {
    // 附带管理员身份，供路由记录操作日志（时间/客户端/用户/操作）
    // verifyToken 内部已包含静态 Token（仅在配置了 ADMIN_TOKEN 时）与动态 Token 的校验
    req.adminToken = token;
    req.adminIdentity = adminManager.resolveIdentity(token);
    return next();
  }

  return res.status(401).json({ success: false, message: '无效的认证Token' });
}

// 用户端 REST 鉴权：只信任服务端签发的会话 Token，不再信任请求体里的 userId
function authenticateUser(req, res, next) {
  const authorization = String(req.headers.authorization || '');
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  const accountId = token ? sessionTokenUtil.verifySessionToken(token) : null;

  if (!accountId) {
    return res.status(401).json({ success: false, message: '登录状态已失效，请重新登录' });
  }

  req.authAccountId = accountId;
  next();
}

// 可选鉴权：有合法 Token 时附带身份，用于「本人可见完整资料、他人只看公开资料」的场景
function optionalUser(req, res, next) {
  const authorization = String(req.headers.authorization || '');
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  req.authAccountId = token ? sessionTokenUtil.verifySessionToken(token) : null;
  next();
}

// 校验目标账号必须与登录身份一致，防止越权操作他人数据
function requireSelf(getTargetId) {
  return (req, res, next) => {
    const targetId = getTargetId(req);
    if (!targetId || String(targetId) !== req.authAccountId) {
      return res.status(403).json({ success: false, message: '无权操作该账号' });
    }
    next();
  };
}

// 登录失败限流：同一来源 IP + 用户名连续失败 5 次后锁定 10 分钟
const loginFailureMap = new Map();
const LOGIN_FAILURE_LIMIT = 5;
const LOGIN_FAILURE_WINDOW = 10 * 60 * 1000;
const LOGIN_LOCK_DURATION = 10 * 60 * 1000;

function getLoginKey(socket, username) {
  const ip = socket.handshake?.address || socket.conn?.remoteAddress || 'unknown';
  return `${ip}|${String(username || '').toLowerCase()}`;
}

function getLoginLockRemaining(key) {
  const entry = loginFailureMap.get(key);
  if (!entry) return 0;
  if (Date.now() - entry.firstAt > LOGIN_FAILURE_WINDOW) {
    loginFailureMap.delete(key);
    return 0;
  }
  if (entry.lockedUntil && entry.lockedUntil > Date.now()) {
    return Math.ceil((entry.lockedUntil - Date.now()) / 60000);
  }
  return 0;
}

function recordLoginFailure(key) {
  const now = Date.now();
  const entry = loginFailureMap.get(key) || { count: 0, firstAt: now, lockedUntil: 0 };
  entry.count += 1;
  if (entry.count >= LOGIN_FAILURE_LIMIT) {
    entry.lockedUntil = now + LOGIN_LOCK_DURATION;
    entry.count = 0;
  }
  loginFailureMap.set(key, entry);

  // 防止大量随机用户名把失败记录表撑大：超过阈值时清理已过期条目
  if (loginFailureMap.size > 5000) {
    for (const [k, v] of loginFailureMap) {
      if ((!v.lockedUntil || v.lockedUntil <= now) && now - v.firstAt > LOGIN_FAILURE_WINDOW) {
        loginFailureMap.delete(k);
      }
    }
  }
}

function clearLoginFailures(key) {
  loginFailureMap.delete(key);
}

// 管理端 REST 操作日志统一入口：记录 时间/操作人/操作/目标
function logAdminRest(req, action, details = {}, target = {}) {
  if (!operationLogger) return;
  const identity = req.adminIdentity || { accountId: 'static-admin', username: '内置管理员' };
  operationLogger.getAdminAction(
    identity.accountId, identity.username, action,
    target.targetId || '', target.targetName || '', details
  );
}

// 静态文件服务 - 只暴露前端目录。
// 注意：不要在这里挂载项目根目录，否则 data/（账号与密码哈希）、server/（源码）、.git 都能被直接下载。
// 旧浏览器/直接访问 /favicon.ico 时统一跳到 SVG 图标，避免控制台 404。
app.get('/favicon.ico', (req, res) => {
  res.redirect(302, '/favicon.svg');
});
app.use(express.static(path.join(__dirname, '..', 'client')));

// 静态资源服务 - 勋章图标等
app.use('/assets', express.static(path.join(__dirname, 'assets')));

// 主题样式静态服务（新皮肤格式：元数据 json + 样式 css）
app.use('/themes', express.static(path.join(__dirname, 'config', 'themes')));

// 自定义头像静态服务
app.use('/data/cosmetics/avatars', express.static(path.join(__dirname, '..', 'data', 'cosmetics', 'avatars')));

// v2 客户端灰度访问入口（不影响 v1）
// 第三方库（vendor/three 等）体积大、变更少，单独给 1 小时浏览器缓存，减少重复下载
const v2StaticOptions = {
  setHeaders(res, filePath) {
    if (/[\\/]vendor[\\/]/.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=3600');
    }
  },
};
app.use('/beta', express.static(path.join(__dirname, '..', 'client-v2'), v2StaticOptions));
app.use('/preview', express.static(path.join(__dirname, '..', 'client-v2'), v2StaticOptions));

// 刷怪肉鸽图鉴目录：返回 buffs/ 与 monsters/ 下的单文件列表，前端动态 import 后自动排布
app.get('/api/survivors/catalog', (req, res) => {
  const base = path.join(__dirname, '..', 'client-v2', 'src', 'games', 'survivors');
  const list = (dir) => {
    try {
      return fs.readdirSync(path.join(base, dir))
        .filter((file) => file.endsWith('.js'))
        .sort();
    } catch (e) {
      return [];
    }
  };
  res.set('Cache-Control', 'no-store');
  res.json({ buffs: list('buffs'), monsters: list('monsters') });
});

// API路由
app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'admin.html'));
});

app.get('/docs', (req, res) => {
  res.sendFile(path.join(__dirname, 'docs.html'));
});

// 健康检查
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    timestamp: Date.now(),
    uptime: Date.now() - serverStartTime,
    version: config.version  // 完整版本号 (major.minor.patch.build)
  });
});

// ========== 更新系统API ==========
app.get('/api/update/status', authenticateToken, (req, res) => {
  try {
    const status = updateManager.getPublicStatus();
    res.json({
      success: true,
      status: {
        state: status.status === 'in_progress' ? 'updating' :
          status.status === 'restarting' ? 'updating' :
            status.status === 'failed' ? 'failed' :
              status.status === 'rolled_back' ? 'failed' :
                status.status === 'rollback_failed' ? 'failed' :
                  status.status === 'success' ? 'success' :
                    (updateManager.currentZipPath ? 'uploaded' : 'idle'),
        currentVersion: status.serverVersion || config.version,
        // 详细阶段列表：前端逐步骤展示
        phases: status.phases || {},
        currentPhase: status.currentPhase || null,
        updateId: status.updateId || null,
        message: status.message || '',
        worker: status.worker || null,
        packageInfo: updateManager.currentZipPath ? {
          path: updateManager.currentZipPath,
          size: require('fs').existsSync(updateManager.currentZipPath) ? require('fs').statSync(updateManager.currentZipPath).size : 0,
          fileCount: status.phases && status.phases.extract ? (status.phases.extract.fileCount || 0) : 0,
          version: status.version && status.version.to ? status.version.to : null
        } : null,
        lastError: status.error,
        lastBackup: status.availableBackups && status.availableBackups.length > 0 ? (() => {
          const b = status.availableBackups[status.availableBackups.length - 1];
          return { id: b.name, version: b.manifest ? b.manifest.fromVersion : 'unknown', timestamp: new Date(b.mtime).toLocaleString('zh-CN') };
        })() : null
      }
    });
  } catch (err) {
    logger.error('获取更新状态失败', { error: err.message });
    res.status(500).json({ success: false, message: err.message });
  }
});

app.get('/api/update/backups', authenticateToken, (req, res) => {
  try {
    const backups = updateManager._listBackups();
    const list = backups.map(b => {
      const m = b.manifest || {};
      const sizeMB = (b.size / 1024 / 1024).toFixed(2);
      // 按操作类型分组文件
      const filesByOp = {};
      if (m.files) {
        for (const f of m.files) {
          const op = f.operation || 'update';
          if (!filesByOp[op]) filesByOp[op] = [];
          filesByOp[op].push({
            path: f.path,
            operation: f.operation,
            size: f.size,
            sizeFormatted: f.size > 1024 ? (f.size / 1024).toFixed(1) + ' KB' : f.size + ' B',
            hash: f.hash ? f.hash.substring(0, 12) + '...' : null,
            hashFull: f.hash || null
          });
        }
      }
      return {
        id: b.name,
        fromVersion: m.fromVersion || 'unknown',
        toVersion: m.toVersion || null,
        version: m.fromVersion || 'unknown',
        timestamp: new Date(b.mtime).toLocaleString('zh-CN'),
        timestampISO: new Date(b.mtime).toISOString(),
        backupTime: m.backupTime ? new Date(m.backupTime).toLocaleString('zh-CN') : null,
        updateId: m.updateId || null,
        fileCount: m.files ? m.files.length : 0,
        sizeRaw: b.size,
        sizeFormatted: sizeMB > 1 ? sizeMB + ' MB' : ((b.size / 1024).toFixed(1) + ' KB'),
        reason: m.toVersion ? `更新到 ${m.toVersion}` : '手动备份',
        filesByOp: filesByOp,
        files: m.files || []
      };
    }).reverse();
    res.json({ success: true, backups: list });
  } catch (err) {
    logger.error('获取备份列表失败', { error: err.message });
    res.status(500).json({ success: false, message: err.message, backups: [] });
  }
});

// 获取文件行级 diff
app.get('/api/update/diff', authenticateToken, (req, res) => {
  try {
    const backup = req.query.backup;
    const file = req.query.file;
    if (!backup || !file) {
      return res.status(400).json({ success: false, message: '缺少参数 backup 或 file' });
    }
    const result = updateManager.getFileDiff(backup, file);
    res.json({ success: true, ...result });
  } catch (err) {
    logger.error('获取文件 diff 失败', { error: err.message });
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/update/upload', authenticateToken, express.raw({
  limit: config.update.maxUploadSize,
  type: ['application/zip', 'application/octet-stream', 'application/x-zip-compressed']
}), async (req, res) => {
  try {
    if (!config.update.enabled) {
      return res.status(403).json({ success: false, message: '更新功能未启用' });
    }
    if (updateManager.status && updateManager.status.status === 'in_progress') {
      return res.status(409).json({ success: false, message: '已有更新正在进行中' });
    }
    if (!req.body || req.body.length === 0) {
      return res.status(400).json({ success: false, message: '未收到文件数据' });
    }
    const result = await updateManager.saveUploadedFile(req.body, 'update.zip');
    logAdminRest(req, 'update_upload', {
      size: result.size,
      sizeFormatted: (result.size / 1024 / 1024).toFixed(2) + ' MB',
      hash: result.hash
    });
    res.json({
      success: true,
      message: '上传成功',
      packageInfo: {
        size: result.size,
        sizeFormatted: (result.size / 1024 / 1024).toFixed(2) + ' MB',
        hash: result.hash,
        fileCount: 0,
        version: null
      }
    });
  } catch (err) {
    logger.error('更新包上传失败', { error: err.message });
    res.status(400).json({ success: false, message: err.message });
  }
});

app.post('/api/update/start', authenticateToken, async (req, res) => {
  try {
    if (!config.update.enabled) {
      return res.status(403).json({ success: false, message: '更新功能未启用' });
    }
    if (updateManager.status && updateManager.status.status === 'in_progress') {
      return res.status(409).json({ success: false, message: '已有更新正在进行中' });
    }
    res.json({ success: true, message: '更新开始执行' });
    logAdminRest(req, 'update_start', {
      currentVersion: config.version
    });
    updateManager.startUpdate().catch(err => {
      logger.error('更新执行失败', { error: err.message });
    });
  } catch (err) {
    logger.error('启动更新失败', { error: err.message });
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/update/cancel', authenticateToken, (req, res) => {
  try {
    updateManager.cancelUpdate();
    logAdminRest(req, 'update_cancel');
    res.json({ success: true, message: '更新已取消' });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

app.post('/api/update/rollback', authenticateToken, async (req, res) => {
  try {
    const backupName = req.body.backupName || req.body.backupId;
    if (!backupName) {
      return res.status(400).json({ success: false, message: '请指定要回滚的备份' });
    }
    res.json({ success: true, message: '开始回滚，服务将重启' });
    logAdminRest(req, 'update_rollback', { backupName }, { targetId: backupName, targetName: backupName });
    updateManager.manualRollback(backupName).catch(err => {
      logger.error('回滚失败', { error: err.message });
    });
  } catch (err) {
    logger.error('回滚失败', { error: err.message });
    res.status(500).json({ success: false, message: err.message });
  }
});

app.delete('/api/update/backup/:name', authenticateToken, (req, res) => {
  try {
    updateManager.deleteBackup(req.params.name);
    logAdminRest(req, 'update_delete_backup', { backupName: req.params.name }, { targetId: req.params.name, targetName: req.params.name });
    res.json({ success: true, message: '备份已删除' });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// Git 自动更新：检查远端最新提交
app.get('/api/update/git/check', authenticateToken, async (req, res) => {
  try {
    if (!config.update.git.enabled) {
      return res.status(403).json({ success: false, message: 'Git 自动更新未启用' });
    }
    const result = await gitUpdateManager.check(req.query.force === '1');
    res.json({ success: true, ...result });
  } catch (err) {
    logger.error('Git 检查更新失败', { error: err.message });
    res.status(500).json({ success: false, message: err.message });
  }
});

// Git 自动更新：生成更新包并执行更新
app.post('/api/update/git/apply', authenticateToken, async (req, res) => {
  try {
    if (!config.update.enabled || !config.update.git.enabled) {
      return res.status(403).json({ success: false, message: 'Git 自动更新未启用' });
    }
    if (updateManager.status && updateManager.status.status === 'in_progress') {
      return res.status(409).json({ success: false, message: '已有更新正在进行中' });
    }
    const result = await gitUpdateManager.apply();
    logAdminRest(req, 'update_git_apply', {
      version: result.version,
      commit: result.shortCommit,
      fromVersion: result.fromVersion
    }, { targetId: result.shortCommit, targetName: result.version });
    res.json({ success: true, message: '已开始自动更新', ...result });
  } catch (err) {
    logger.error('Git 自动更新启动失败', { error: err.message });
    res.status(400).json({ success: false, message: err.message });
  }
});

// 获取等级经验配置
app.get('/api/config/levelExp', (req, res) => {
  try {
    const configPath = path.join(__dirname, 'config', 'levelExp.json');
    const data = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    res.json({ success: true, data: data.levelExp || {} });
  } catch (err) {
    logger.error('获取等级配置失败', { error: err.message });
    res.status(500).json({ success: false, data: {} });
  }
});

// ========== 商店API ==========

// 获取商店数据
app.get('/api/shop/data', authenticateUser, requireSelf(req => req.query.userId), async (req, res) => {
  try {
    const userId = req.query.userId;
    const data = await shopManager.getShopData(userId, accountManager);
    res.json({ success: true, data });
  } catch (err) {
    logger.error('获取商店数据失败', { error: err.message });
    res.status(500).json({ success: false, message: '获取失败' });
  }
});

// 购买商品
app.post('/api/shop/buy', authenticateUser, requireSelf(req => req.body.userId), async (req, res) => {
  try {
    const { userId, itemId, quantity = 1 } = req.body;
    if (!userId || !itemId) {
      return res.status(400).json({ success: false, message: '参数错误' });
    }
    if (quantity < 1 || quantity > config.shop.maxPurchaseQuantity) {
      return res.status(400).json({ success: false, message: '数量不合法' });
    }
    const result = await shopManager.purchaseItem(userId, itemId, quantity, accountManager);
    res.json(result);
  } catch (err) {
    logger.error('购买失败', { error: err.message });
    res.status(500).json({ success: false, message: '购买失败' });
  }
});

// 商业街首页聚合数据（新版商城）
app.get('/api/shop/storefront', authenticateUser, requireSelf(req => req.query.userId), async (req, res) => {
  try {
    const { userId } = req.query;
    if (!userId) {
      return res.status(400).json({ success: false, message: '参数错误' });
    }
    const result = await shopManager.getStorefront(userId, accountManager);
    res.json(result);
  } catch (err) {
    logger.error('获取商业街数据失败', { error: err.message });
    res.status(500).json({ success: false, message: '获取失败' });
  }
});

// 分区商品目录（新版商城）
app.get('/api/shop/catalog', authenticateUser, requireSelf(req => req.query.userId), async (req, res) => {
  try {
    const { userId, section } = req.query;
    if (!userId) {
      return res.status(400).json({ success: false, message: '参数错误' });
    }
    const result = await shopManager.getCatalog(section, userId, accountManager);
    res.json(result);
  } catch (err) {
    logger.error('获取商品目录失败', { error: err.message });
    res.status(500).json({ success: false, message: '获取失败' });
  }
});

// 商品详情（新版商城）
app.get('/api/shop/item/:itemId', authenticateUser, requireSelf(req => req.query.userId), async (req, res) => {
  try {
    const { userId } = req.query;
    const { itemId } = req.params;
    if (!userId || !itemId) {
      return res.status(400).json({ success: false, message: '参数错误' });
    }
    const result = await shopManager.getItemDetail(itemId, userId, accountManager);
    if (!result.success) {
      return res.status(404).json(result);
    }
    res.json(result);
  } catch (err) {
    logger.error('获取商品详情失败', { error: err.message });
    res.status(500).json({ success: false, message: '获取失败' });
  }
});

// 背包视图（新版独立背包页）
app.get('/api/inventory', authenticateUser, requireSelf(req => req.query.userId), async (req, res) => {
  try {
    const { userId } = req.query;
    if (!userId) {
      return res.status(400).json({ success: false, message: '参数错误' });
    }
    const result = await accountManager.getInventoryView(userId, shopManager);
    res.json(result);
  } catch (err) {
    logger.error('获取背包视图失败', { error: err.message });
    res.status(500).json({ success: false, message: '获取失败' });
  }
});

// 获取用户背包
app.get('/api/shop/inventory', authenticateUser, requireSelf(req => req.query.userId), async (req, res) => {
  try {
    const { userId } = req.query;
    if (!userId) {
      return res.status(400).json({ success: false, message: '参数错误' });
    }
    const result = await accountManager.getInventory(userId);
    res.json(result);
  } catch (err) {
    logger.error('获取背包失败', { error: err.message });
    res.status(500).json({ success: false, message: '获取失败' });
  }
});

// 获取用户外观
app.get('/api/shop/cosmetics', authenticateUser, requireSelf(req => req.query.userId), async (req, res) => {
  try {
    const { userId } = req.query;
    if (!userId) {
      return res.status(400).json({ success: false, message: '参数错误' });
    }
    const result = await accountManager.getCosmetics(userId);
    res.json(result);
  } catch (err) {
    logger.error('获取外观失败', { error: err.message });
    res.status(500).json({ success: false, message: '获取失败' });
  }
});

// 装备外观
app.post('/api/shop/cosmetics/equip', authenticateUser, requireSelf(req => req.body.userId), async (req, res) => {
  try {
    const { userId, category, cosmeticId } = req.body;
    if (!userId || !category) {
      return res.status(400).json({ success: false, message: '参数错误' });
    }
    const result = await accountManager.equipCosmetic(userId, category, cosmeticId);
    res.json(result);
  } catch (err) {
    logger.error('装备失败', { error: err.message });
    res.status(500).json({ success: false, message: '装备失败' });
  }
});

// 获取所有外观配置
app.get('/api/shop/cosmetics/config', async (req, res) => {
  try {
    const result = accountManager.getAllCosmeticsConfig();
    res.json(result);
  } catch (err) {
    logger.error('获取外观配置失败', { error: err.message });
    res.status(500).json({ success: false, message: '获取失败' });
  }
});

// 上传自定义头像
app.post('/api/avatar/upload', authenticateUser, requireSelf(req => req.body.userId), async (req, res) => {
  try {
    const { userId, avatar, replaceIndex, name } = req.body;
    if (!userId || !avatar) {
      return res.status(400).json({ success: false, message: '参数错误' });
    }
    const result = await accountManager.saveCustomAvatar(userId, avatar, replaceIndex, name);
    res.json(result);
  } catch (err) {
    logger.error('上传头像失败', { error: err.message });
    res.status(500).json({ success: false, message: '上传失败' });
  }
});

// 删除自定义头像
app.post('/api/avatar/delete', authenticateUser, requireSelf(req => req.body.userId), async (req, res) => {
  try {
    const { userId, avatarFile } = req.body;
    if (!userId || !avatarFile) {
      return res.status(400).json({ success: false, message: '参数错误' });
    }
    const result = await accountManager.deleteCustomAvatar(userId, avatarFile);
    res.json(result);
  } catch (err) {
    logger.error('删除头像失败', { error: err.message });
    res.status(500).json({ success: false, message: '删除失败' });
  }
});

// 重命名自定义头像
app.post('/api/avatar/rename', authenticateUser, requireSelf(req => req.body.userId), async (req, res) => {
  try {
    const { userId, avatarFile, name } = req.body;
    if (!userId || !avatarFile || !name) {
      return res.status(400).json({ success: false, message: '参数错误' });
    }
    const result = await accountManager.renameCustomAvatar(userId, avatarFile, name);
    res.json(result);
  } catch (err) {
    logger.error('改名失败', { error: err.message });
    res.status(500).json({ success: false, message: '改名失败' });
  }
});

// 获取用户会员信息
app.get('/api/shop/vip', authenticateUser, requireSelf(req => req.query.userId), async (req, res) => {
  try {
    const { userId } = req.query;
    if (!userId) {
      return res.status(400).json({ success: false, message: '参数错误' });
    }
    const result = await accountManager.getVip(userId);
    res.json(result);
  } catch (err) {
    logger.error('获取会员信息失败', { error: err.message });
    res.status(500).json({ success: false, message: '获取失败' });
  }
});

// 获取星钻余额
app.get('/api/currency/balance', authenticateUser, requireSelf(req => req.query.userId), async (req, res) => {
  try {
    const { userId } = req.query;
    if (!userId) {
      return res.status(400).json({ success: false, message: '参数错误' });
    }
    const result = await accountManager.getCurrency(userId);
    res.json(result);
  } catch (err) {
    logger.error('获取星钻余额失败', { error: err.message });
    res.status(500).json({ success: false, message: '获取失败' });
  }
});

// 使用道具
app.post('/api/shop/use-item', authenticateUser, requireSelf(req => req.body.userId), async (req, res) => {
  try {
    const { userId, itemId } = req.body;
    if (!userId || !itemId) {
      return res.status(400).json({ success: false, message: '参数错误' });
    }
    const result = await accountManager.useItem(userId, itemId, 1, shopManager);
    if (result.success) {
      const [invResult, currencyResult] = await Promise.all([
        accountManager.getInventory(userId),
        accountManager.getCurrency(userId)
      ]);
      result.account = {
        inventory: invResult.inventory || {},
        starCoins: currencyResult?.balance ?? 0
      };
    }
    res.json(result);
  } catch (err) {
    logger.error('使用道具失败', { error: err.message });
    res.status(500).json({ success: false, message: '使用失败' });
  }
});

// ========== 抽奖API（二期） ==========

// 抽奖信息（费用 / 保底 / 碎片 / 兑换价 / 奖池 / 记录）
app.get('/api/shop/lottery/info', authenticateUser, requireSelf(req => req.query.userId), async (req, res) => {
  try {
    const { userId } = req.query;
    if (!userId) {
      return res.status(400).json({ success: false, message: '参数错误' });
    }
    const result = await lotteryManager.getInfo(userId, accountManager);
    res.json(result);
  } catch (err) {
    logger.error('获取抽奖信息失败', { error: err.message });
    res.status(500).json({ success: false, message: '获取失败' });
  }
});

// 抽奖（单抽 / 十连）
app.post('/api/shop/lottery/draw', authenticateUser, requireSelf(req => req.body.userId), async (req, res) => {
  try {
    const { userId, count = 1 } = req.body;
    if (!userId) {
      return res.status(400).json({ success: false, message: '参数错误' });
    }
    const result = await lotteryManager.draw(userId, count, accountManager);
    res.json(result);
  } catch (err) {
    logger.error('抽奖失败', { error: err.message });
    res.status(500).json({ success: false, message: '抽奖失败' });
  }
});

// 兑换码（个人资料内使用）
app.post('/api/redeem-code', authenticateUser, requireSelf(req => req.body.userId), async (req, res) => {
  try {
    const { userId, code } = req.body;
    if (!userId || !code) {
      return res.status(400).json({ success: false, message: '请输入兑换码' });
    }
    const result = await accountManager.redeemCode(userId, code);
    res.json(result);
  } catch (err) {
    logger.error('兑换码失败', { error: err.message });
    res.status(500).json({ success: false, message: '兑换失败' });
  }
});

// 每日签到 / 每周任务
app.get('/api/daily/status', authenticateUser, async (req, res) => {
  try {
    const result = await accountManager.getDailyStatus(req.authAccountId);
    res.json(result);
  } catch (err) {
    logger.error('获取每日状态失败', { error: err.message });
    res.status(500).json({ success: false, message: '获取每日状态失败' });
  }
});

app.post('/api/daily/check-in', authenticateUser, async (req, res) => {
  try {
    const result = await accountManager.dailyCheckIn(req.authAccountId);
    res.json(result);
  } catch (err) {
    logger.error('每日签到失败', { error: err.message });
    res.status(500).json({ success: false, message: '签到失败' });
  }
});

app.post('/api/daily/claim', authenticateUser, async (req, res) => {
  try {
    const { taskId } = req.body || {};
    const result = await accountManager.claimDailyTask(req.authAccountId, taskId);
    res.json(result);
  } catch (err) {
    logger.error('领取每周任务失败', { error: err.message });
    res.status(500).json({ success: false, message: '领取失败' });
  }
});

// 每日一题（五子棋 / 中国象棋残局）
app.get('/api/puzzle/daily', authenticateUser, async (req, res) => {
  try {
    const result = await accountManager.getDailyPuzzle(req.authAccountId);
    res.json(result);
  } catch (err) {
    logger.error('获取每日一题失败', { error: err.message });
    res.status(500).json({ success: false, message: '获取每日一题失败' });
  }
});

app.post('/api/puzzle/submit', authenticateUser, async (req, res) => {
  try {
    const result = await accountManager.submitDailyPuzzle(req.authAccountId, req.body || {});
    res.json(result);
  } catch (err) {
    logger.error('提交每日一题失败', { error: err.message });
    res.status(500).json({ success: false, message: '提交失败' });
  }
});

// 星钻兑换抽奖券（1 张 / 10 张）
app.post('/api/shop/lottery/tickets', authenticateUser, requireSelf(req => req.body.userId), async (req, res) => {
  try {
    const { userId, count = 1 } = req.body;
    if (!userId) {
      return res.status(400).json({ success: false, message: '参数错误' });
    }
    const result = await lotteryManager.buyTickets(userId, count, accountManager);
    res.json(result);
  } catch (err) {
    logger.error('兑换抽奖券失败', { error: err.message });
    res.status(500).json({ success: false, message: '兑换失败' });
  }
});

// 外观碎片兑换
app.post('/api/shop/lottery/exchange', authenticateUser, requireSelf(req => req.body.userId), async (req, res) => {
  try {
    const { userId, cosmeticId } = req.body;
    if (!userId || !cosmeticId) {
      return res.status(400).json({ success: false, message: '参数错误' });
    }
    const result = await lotteryManager.exchange(userId, cosmeticId, accountManager);
    res.json(result);
  } catch (err) {
    logger.error('碎片兑换失败', { error: err.message });
    res.status(500).json({ success: false, message: '兑换失败' });
  }
});

// 抽奖记录
app.get('/api/shop/lottery/records', authenticateUser, requireSelf(req => req.query.userId), async (req, res) => {
  try {
    const { userId } = req.query;
    if (!userId) {
      return res.status(400).json({ success: false, message: '参数错误' });
    }
    const result = await lotteryManager.getRecords(userId, accountManager);
    res.json(result);
  } catch (err) {
    logger.error('获取抽奖记录失败', { error: err.message });
    res.status(500).json({ success: false, message: '获取失败' });
  }
});

// 获取活跃buff
app.get('/api/buffs/:userId', authenticateUser, requireSelf(req => req.params.userId), async (req, res) => {
  try {
    const userId = req.params.userId;
    const account = await accountManager._getAccount(userId);
    const buffs = account?.activeBuffs || {};
    res.json({ success: true, buffs });
  } catch (err) {
    logger.error('获取活跃buff失败', { error: err.message });
    res.status(500).json({ success: false, message: '获取失败' });
  }
});

// 系统状态API
app.get('/api/status', (req, res) => {
  res.json({
    onlineUsers: userManager.getOnlineCount(),
    waitingUsers: userManager.getWaitingCount(),
    playingUsers: userManager.getPlayingCount(),
    totalConnections: userManager.getSystemStats().totalConnections,
    peakOnline: userManager.getSystemStats().peakOnline,
    timestamp: Date.now()
  });
});

// AI 学习模型状态（供后台 / 调试观察进化进度；可用 ?gameType 查询单个棋种）
app.get('/api/ai/model', (req, res) => {
  const gameType = req.query.gameType;
  if (gameType) {
    const data = aiLearningManager.getStats(gameType);
    if (!data) return res.status(400).json({ success: false, message: '不支持的游戏类型' });
    return res.json({ success: true, data });
  }
  res.json({ success: true, data: aiLearningManager.getAllStats() });
});

// 重置 AI 学习模型为基线（管理员；body.gameType 可指定单个棋种，默认 all 重置全部）
app.post('/api/ai/model/reset', authenticateToken, async (req, res) => {
  try {
    const gameType = req.body?.gameType || 'all';
    const data = await aiLearningManager.reset(gameType);
    logAdminRest(req, 'reset_ai_model', { gameType }, {});
    res.json({ success: true, data });
  } catch (err) {
    logger.error('重置 AI 模型失败', { error: err.message });
    res.status(500).json({ success: false, message: '重置失败' });
  }
});

// 版本信息API（统一从 config.versionData 获取）
app.get('/version', (req, res) => {
  const v = config.versionData;
  res.json({
    version: v.displayVersion,
    fullVersion: v.version,
    build: v.build,
    major: v.major,
    minor: v.minor,
    patch: v.patch,
    timestamp: Date.now()
  });
});

// 认证验证API
app.post('/api/auth/verify', (req, res) => {
  const { token } = req.body;
  if (!token) {
    return res.json({ success: false, message: '缺少Token' });
  }

  // 校验 token（静态 Token 仅在显式配置 ADMIN_TOKEN 时有效）
  if (adminManager && adminManager.verifyToken(token)) {
    res.json({ success: true, message: 'Token有效' });
  } else {
    res.json({ success: false, message: 'Token无效' });
  }
});

// ========== 登录设备管理 API ==========

/** 从请求头 Authorization 中解析当前 Token 绑定的设备 ID */
function getTokenDeviceId(req) {
  const authorization = String(req.headers.authorization || '');
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  const parsed = token ? sessionTokenUtil.parseSessionToken(token) : null;
  return parsed?.deviceId || '';
}

/** 踢下线被移除设备的在线会话 */
function kickRevokedDeviceSessions(accountId, revokedDeviceIds) {
  if (!accountId || !revokedDeviceIds || revokedDeviceIds.length === 0) return;
  const revoked = new Set(revokedDeviceIds);
  for (const session of userManager.onlineUsers.values()) {
    if (!session || session.accountId !== accountId) continue;
    if (!session.deviceId || !revoked.has(session.deviceId)) continue;
    try {
      session.socket?.emit('kicked', {
        reason: '该设备已被移出登录设备列表，请重新登录',
        code: 'device_revoked'
      });
      session.socket?.disconnect(true);
    } catch (e) { /* 忽略断开异常 */ }
  }
}

// ========== 二级密码 API（全局通用安全验证） ==========

// 查询二级密码状态
app.get('/api/account/secondary-password', authenticateUser, requireSelf((req) => req.query.userId), async (req, res) => {
  try {
    const result = await accountManager.getSecondaryPasswordStatus(req.query.userId);
    if (!result.success) return res.status(400).json({ success: false, message: result.message || '查询失败' });
    res.json({
      success: true,
      enabled: !!result.enabled,
      corrupted: !!result.corrupted,
      hasRecoveryCode: !!result.hasRecoveryCode,
      hasPrimaryPassword: !!result.hasPrimaryPassword,
      updatedAt: result.updatedAt || 0,
    });
  } catch (err) {
    logger.error('查询二级密码状态失败', { error: err.message });
    res.status(500).json({ success: false, message: '查询失败' });
  }
});

// 设置 / 修改二级密码（返回一次性恢复码，仅本次可见）
app.post('/api/account/secondary-password/set', authenticateUser, requireSelf((req) => req.body.userId), async (req, res) => {
  try {
    const { userId, password, oldPassword } = req.body || {};
    const result = await accountManager.setSecondaryPassword(userId, password, oldPassword);
    if (!result.success) {
      return res.status(400).json({ success: false, code: result.code, message: result.message || '设置失败' });
    }
    res.json({
      success: true,
      message: result.message,
      enabled: true,
      updatedAt: result.updatedAt || 0,
      recoveryCode: result.recoveryCode || '',
    });
  } catch (err) {
    logger.error('设置二级密码失败', { error: err.message });
    res.status(500).json({ success: false, message: '设置失败' });
  }
});

// 忘记二级密码：使用恢复码重置
app.post('/api/account/secondary-password/recover', authenticateUser, requireSelf((req) => req.body.userId), async (req, res) => {
  try {
    const { userId, recoveryCode, newPassword } = req.body || {};
    const result = await accountManager.recoverSecondaryPassword(userId, recoveryCode, newPassword);
    if (!result.success) {
      return res.status(400).json({ success: false, code: result.code, message: result.message || '重置失败' });
    }
    res.json({
      success: true,
      message: result.message,
      enabled: true,
      updatedAt: result.updatedAt || 0,
      recoveryCode: result.recoveryCode || '',
    });
  } catch (err) {
    logger.error('恢复码重置二级密码失败', { error: err.message });
    res.status(500).json({ success: false, message: '重置失败' });
  }
});

// 忘记二级密码：使用账号主密码重置
app.post('/api/account/secondary-password/reset-by-primary', authenticateUser, requireSelf((req) => req.body.userId), async (req, res) => {
  try {
    const { userId, primaryPassword, newPassword } = req.body || {};
    const result = await accountManager.resetSecondaryPasswordByPrimary(userId, primaryPassword, newPassword);
    if (!result.success) {
      return res.status(400).json({ success: false, code: result.code, message: result.message || '重置失败' });
    }
    res.json({
      success: true,
      message: result.message,
      enabled: true,
      updatedAt: result.updatedAt || 0,
      recoveryCode: result.recoveryCode || '',
    });
  } catch (err) {
    logger.error('主密码重置二级密码失败', { error: err.message });
    res.status(500).json({ success: false, message: '重置失败' });
  }
});

// 校验二级密码（供前端弹窗预校验，或未来其他模块调用；服务端敏感操作仍需各自校验）
app.post('/api/account/secondary-password/verify', authenticateUser, requireSelf((req) => req.body.userId), async (req, res) => {
  try {
    const { userId, password } = req.body || {};
    const result = await accountManager.verifySecondaryPassword(userId, password);
    res.json({ success: true, valid: !!result.success, code: result.code, message: result.message || '' });
  } catch (err) {
    logger.error('校验二级密码失败', { error: err.message });
    res.status(500).json({ success: false, message: '校验失败' });
  }
});

// 获取当前账号的登录设备列表
app.get('/api/account/devices', authenticateUser, requireSelf((req) => req.query.userId), async (req, res) => {
  try {
    const userId = req.query.userId;
    const currentDeviceId = getTokenDeviceId(req);
    const result = await accountManager.getLoginDevices(userId, currentDeviceId);
    if (!result.success) {
      return res.status(400).json({ success: false, message: result.message || '读取失败' });
    }
    res.json({ success: true, devices: result.devices, currentDeviceId });
  } catch (err) {
    logger.error('获取登录设备列表失败', { error: err.message });
    res.status(500).json({ success: false, message: '获取失败' });
  }
});

// 移除登录设备（单台或除当前设备外的全部）
app.post('/api/account/devices/revoke', authenticateUser, requireSelf((req) => req.body.userId), async (req, res) => {
  try {
    const { userId, deviceId, allOthers, secondaryPassword } = req.body || {};
    const currentDeviceId = getTokenDeviceId(req);

    // 下线设备属于敏感操作，必须校验二级密码
    const verifyResult = await accountManager.verifySecondaryPassword(userId, secondaryPassword);
    if (!verifyResult.success) {
      return res.status(400).json({ success: false, code: verifyResult.code, message: verifyResult.message || '二级密码校验失败' });
    }

    if (allOthers) {
      if (!currentDeviceId) {
        return res.status(400).json({ success: false, message: '当前设备未绑定，请重新登录后再操作' });
      }
      const before = await accountManager.getLoginDevices(userId, currentDeviceId);
      const revokedIds = (before.devices || [])
        .filter((d) => !d.isCurrent)
        .map((d) => d.deviceId);
      const result = await accountManager.revokeOtherLoginDevices(userId, currentDeviceId);
      if (!result.success) {
        return res.status(400).json({ success: false, message: result.message || '操作失败' });
      }
      kickRevokedDeviceSessions(userId, revokedIds);
      const after = await accountManager.getLoginDevices(userId, currentDeviceId);
      return res.json({ success: true, message: '已下线其他设备', devices: after.devices || [] });
    }

    if (!deviceId) {
      return res.status(400).json({ success: false, message: '缺少设备 ID' });
    }
    if (currentDeviceId && deviceId === currentDeviceId) {
      return res.status(400).json({ success: false, message: '不能移除当前正在使用的设备' });
    }
    const result = await accountManager.revokeLoginDevice(userId, deviceId);
    if (!result.success) {
      return res.status(400).json({ success: false, message: result.message || '操作失败' });
    }
    kickRevokedDeviceSessions(userId, [deviceId]);
    const after = await accountManager.getLoginDevices(userId, currentDeviceId);
    res.json({ success: true, message: '已下线该设备', devices: after.devices || [] });
  } catch (err) {
    logger.error('移除登录设备失败', { error: err.message });
    res.status(500).json({ success: false, message: '操作失败' });
  }
});

// 排行榜API
app.get('/api/leaderboard', async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 10;
    const gameType = req.query.gameType || null;
    const leaderboard = await userManager.getLeaderboard(limit, gameType);
    res.json({ success: true, data: leaderboard });
  } catch (err) {
    logger.error('获取排行榜API错误', { error: err.message });
    res.status(500).json({ success: false, message: '获取排行榜失败' });
  }
});

// 可观战游戏列表API
app.get('/api/spectate/games', (req, res) => {
  res.json({
    success: true,
    data: gameManager.getSpectatableGames()
  });
});

// ========== 主题相关API ==========

// 获取所有主题
app.get('/api/themes', (req, res) => {
  try {
    const themes = themeManager.getAllThemes();
    res.json({
      success: true,
      data: themes
    });
  } catch (err) {
    logger.error('获取主题列表失败', { error: err.message });
    res.status(500).json({
      success: false,
      message: '获取主题列表失败'
    });
  }
});

// 获取单个主题
app.get('/api/themes/:id', (req, res) => {
  try {
    const theme = themeManager.getTheme(req.params.id);
    if (!theme) {
      return res.status(404).json({
        success: false,
        message: '主题不存在'
      });
    }
    res.json({
      success: true,
      data: theme
    });
  } catch (err) {
    logger.error('获取主题失败', { id: req.params.id, error: err.message });
    res.status(500).json({
      success: false,
      message: '获取主题失败'
    });
  }
});

// 添加主题（仅管理员）
app.post('/api/themes', authenticateToken, async (req, res) => {
  try {
    const result = await themeManager.addTheme(req.body);
    if (result && result.success) {
      const themeName = req.body.name || req.body.id || '';
      logAdminRest(req, 'theme_add', { themeId: req.body.id, themeName: req.body.name },
        { targetId: req.body.id || '', targetName: themeName });
    }
    res.json(result);
  } catch (err) {
    logger.error('添加主题失败', { error: err.message });
    res.status(500).json({
      success: false,
      message: '添加主题失败'
    });
  }
});

// 更新主题（仅管理员）
app.put('/api/themes/:id', authenticateToken, async (req, res) => {
  try {
    const result = await themeManager.updateTheme(req.params.id, req.body);
    if (result && result.success) {
      logAdminRest(req, 'theme_update', { themeId: req.params.id, fields: Object.keys(req.body || {}) },
        { targetId: req.params.id, targetName: req.body.name || req.params.id });
    }
    res.json(result);
  } catch (err) {
    logger.error('更新主题失败', { id: req.params.id, error: err.message });
    res.status(500).json({
      success: false,
      message: '更新主题失败'
    });
  }
});

// 删除主题（仅管理员）
app.delete('/api/themes/:id', authenticateToken, async (req, res) => {
  try {
    const result = await themeManager.deleteTheme(req.params.id);
    if (result && result.success) {
      logAdminRest(req, 'theme_delete', { themeId: req.params.id }, { targetId: req.params.id, targetName: req.params.id });
    }
    res.json(result);
  } catch (err) {
    logger.error('删除主题失败', { id: req.params.id, error: err.message });
    res.status(500).json({
      success: false,
      message: '删除主题失败'
    });
  }
});

// 重新加载主题（仅管理员）
app.post('/api/themes/reload', authenticateToken, async (req, res) => {
  try {
    const result = await themeManager.reloadThemes();
    logAdminRest(req, 'theme_reload');
    res.json(result);
  } catch (err) {
    logger.error('重新加载主题失败', { error: err.message });
    res.status(500).json({
      success: false,
      message: '重新加载主题失败'
    });
  }
});

// ========== 账号管理API ==========

// 获取所有账号列表（需要认证）
app.get('/api/accounts', authenticateToken, async (req, res) => {
  try {
    const { limit = 50, offset = 0 } = req.query;
    const accounts = await accountManager.getAllAccounts(parseInt(limit), parseInt(offset));
    res.json({
      success: true,
      data: accounts,
      pagination: {
        limit: parseInt(limit),
        offset: parseInt(offset)
      }
    });
  } catch (err) {
    logger.error('获取账号列表失败', { error: err.message });
    res.status(500).json({
      success: false,
      message: '获取账号列表失败'
    });
  }
});

// 搜索账号（需要认证）
app.get('/api/accounts/search', authenticateToken, async (req, res) => {
  try {
    const { keyword } = req.query;
    if (!keyword) {
      return res.status(400).json({
        success: false,
        message: '请提供搜索关键词'
      });
    }
    const accounts = await accountManager.getAllAccounts(config.validation.accountSearchLimit, 0);
    const filtered = accounts.filter(a =>
      a.username?.toLowerCase().includes(keyword.toLowerCase()) ||
      a.nickname?.toLowerCase().includes(keyword.toLowerCase()) ||
      a.id?.toLowerCase().includes(keyword.toLowerCase())
    );
    res.json({
      success: true,
      data: filtered,
      count: filtered.length
    });
  } catch (err) {
    logger.error('搜索账号失败', { error: err.message });
    res.status(500).json({
      success: false,
      message: '搜索账号失败'
    });
  }
});

// 获取单个账号详情（需要认证）
app.get('/api/accounts/:id', authenticateToken, async (req, res) => {
  try {
    const account = await accountManager.getAccount(req.params.id);
    if (!account) {
      return res.status(404).json({
        success: false,
        message: '账号不存在'
      });
    }
    res.json({
      success: true,
      data: account
    });
  } catch (err) {
    logger.error('获取账号详情失败', { error: err.message });
    res.status(500).json({
      success: false,
      message: '获取账号详情失败'
    });
  }
});

// 修改用户经验值（需要认证）
app.put('/api/accounts/:id/exp', authenticateToken, async (req, res) => {
  try {
    const { operation, amount } = req.body;
    if (!operation || amount === undefined) {
      return res.status(400).json({
        success: false,
        message: '请提供操作类型和数量'
      });
    }
    const result = await accountManager.modifyUserExp(req.params.id, operation, parseInt(amount));
    if (result && result.success) {
      logAdminRest(req, 'account_modify_exp', { operation, amount: parseInt(amount) },
        { targetId: req.params.id, targetName: result.data?.account?.nickname || req.params.id });
    }
    res.json(result);
  } catch (err) {
    logger.error('修改用户经验失败', { error: err.message });
    res.status(500).json({
      success: false,
      message: '修改用户经验失败'
    });
  }
});

// ========== 游戏相关API ==========

// 获取游戏历史记录
app.get('/api/games/history', authenticateUser, requireSelf(req => req.query.accountId), async (req, res) => {
  try {
    const { accountId, limit = 20, offset = 0 } = req.query;
    // limit=all 表示返回全部记录（前端本地分页用），否则按 offset/limit 分页
    const all = String(limit) === 'all';
    const limitNum = all ? null : Math.max(1, parseInt(limit) || 20);
    const offsetNum = Math.max(0, parseInt(offset) || 0);
    const history = await gameManager.getGameHistory(accountId, limitNum, offsetNum);
    res.json({
      success: true,
      data: history,
      pagination: {
        limit: all ? history.length : limitNum,
        offset: offsetNum,
        ...(all ? { total: history.length } : {})
      }
    });
  } catch (err) {
    logger.error('获取游戏历史失败', { error: err.message });
    res.status(500).json({
      success: false,
      message: '获取游戏历史失败'
    });
  }
});

// ========== 刷怪肉鸽云存档 ==========
// 只按登录身份存取自己的存档（不接收 accountId，天然 self），服务端仅做最后写入存储，
// 新旧判定交给客户端比较 updatedAt / clientUpdatedAt
const SURVIVOR_SAVE_MAX_BYTES = 256 * 1024;
const SURVIVOR_SAVE_BLOCKED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// 深拷贝前的结构校验：拒原型污染键、限制深度/键数/数组长度/字符串长度，数字必须有限
function isValidSurvivorValue(value, depth = 0) {
  if (depth > 6) return false;
  if (value === null) return true;
  const type = typeof value;
  if (type === 'number') return Number.isFinite(value);
  if (type === 'string') return value.length <= 2048;
  if (type === 'boolean') return true;
  if (Array.isArray(value)) {
    if (value.length > 2000) return false;
    return value.every((item) => isValidSurvivorValue(item, depth + 1));
  }
  if (type === 'object') {
    const keys = Object.keys(value);
    if (keys.length > 500) return false;
    return keys.every((key) => (
      !SURVIVOR_SAVE_BLOCKED_KEYS.has(key) && isValidSurvivorValue(value[key], depth + 1)
    ));
  }
  return false;
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

app.get('/api/survivors/save', authenticateUser, async (req, res) => {
  try {
    const record = await dataStore.readOne('survivorSaves', req.authAccountId);
    if (!record) {
      return res.json({ success: true, save: null, updatedAt: 0 });
    }
    const updatedAt = record.updatedAt || 0;
    res.json({
      success: true,
      save: {
        meta: record.meta || {},
        best: record.best || {},
        stats: record.stats || null,
        run: record.run === undefined ? null : record.run,
        updatedAt,
        clientUpdatedAt: record.clientUpdatedAt || 0
      },
      updatedAt
    });
  } catch (err) {
    logger.warn('读取刷怪肉鸽存档失败', { accountId: req.authAccountId, error: err.message });
    res.status(500).json({ success: false, message: '读取存档失败' });
  }
});

app.put('/api/survivors/save', authenticateUser, async (req, res) => {
  try {
    const { meta, best, clientUpdatedAt } = req.body || {};
    const run = req.body?.run;
    const stats = req.body?.stats;
    if (!isPlainObject(meta) || !isPlainObject(best)
      || !(run === null || run === undefined || isPlainObject(run))
      || !(stats === null || stats === undefined || isPlainObject(stats))) {
      return res.status(400).json({ success: false, message: '存档格式不正确' });
    }

    const body = {
      meta,
      best,
      stats: stats === undefined ? null : stats,
      run: run === undefined ? null : run,
    };
    if (!isValidSurvivorValue(body)) {
      return res.status(400).json({ success: false, message: '存档数据不合法' });
    }
    // 校验通过后再深拷贝，避免原型污染对象被写入磁盘
    const payload = structuredClone(body);
    if (Buffer.byteLength(JSON.stringify(payload)) > SURVIVOR_SAVE_MAX_BYTES) {
      return res.status(413).json({ success: false, message: '存档体积超出限制' });
    }

    const updatedAt = Date.now();
    await dataStore.writeOne('survivorSaves', req.authAccountId, {
      id: req.authAccountId,
      accountId: req.authAccountId,
      meta: payload.meta,
      best: payload.best,
      stats: payload.stats,
      run: payload.run,
      clientUpdatedAt: Math.max(0, Math.floor(Number(clientUpdatedAt) || 0)),
      updatedAt
    });
    res.json({ success: true, updatedAt });
    // 存档写入后异步检查刷怪肉鸽成就，不阻塞保存响应
    checkSurvivorAchievements(req.authAccountId, {
      meta: payload.meta,
      best: payload.best,
      stats: payload.stats,
    }).catch((err) => {
      logger.warn('刷怪肉鸽成就检查异常', { accountId: req.authAccountId, error: err.message });
    });
  } catch (err) {
    logger.warn('保存刷怪肉鸽存档失败', { accountId: req.authAccountId, error: err.message });
    res.status(500).json({ success: false, message: '保存存档失败' });
  }
});

// 管理员：获取所有对局记录（分页+筛选）
app.get('/api/admin/games', authenticateToken, async (req, res) => {
  try {
    const { gameType, result, page = 1, pageSize = 20, keyword } = req.query;
    const p = parseInt(page) || 1;
    const ps = parseInt(pageSize) || 20;
    const allGames = await dataStore.read('games');
    let games = Array.isArray(allGames) ? allGames : [];

    if (gameType && gameType !== 'all') {
      games = games.filter(g => g.gameType === gameType);
    }
    if (result && result !== 'all') {
      games = games.filter(g => g.result === result);
    }
    if (keyword) {
      const kw = keyword.toLowerCase();
      games = games.filter(g =>
        (g.player1Nickname && g.player1Nickname.toLowerCase().includes(kw)) ||
        (g.player2Nickname && g.player2Nickname.toLowerCase().includes(kw)) ||
        (g.gameId && g.gameId.toLowerCase().includes(kw))
      );
    }

    games.sort((a, b) => (b.endTime || b.savedAt || 0) - (a.endTime || a.savedAt || 0));

    const total = games.length;
    const totalPages = Math.max(1, Math.ceil(total / ps));
    const start = (p - 1) * ps;
    const pageData = games.slice(start, start + ps).map(g => ({
      gameId: g.gameId,
      gameType: g.gameType,
      player1: g.player1Nickname || g.player1 || '-',
      player2: g.player2Nickname || g.player2 || '-',
      winner: g.winner,
      winnerNickname: g.winner === g.player1 ? (g.player1Nickname || g.player1)
        : g.winner === g.player2 ? (g.player2Nickname || g.player2)
          : g.winner === 'ai' ? 'AI' : (g.winner || '-'),
      result: g.result,
      moveCount: Array.isArray(g.moves) ? g.moves.length : 0,
      duration: g.duration || 0,
      startTime: g.startTime,
      endTime: g.endTime,
      gameMode: g.gameMode || 'pvp',
      difficulty: g.difficulty,
      score: g.score,
      winReason: g.winReason
    }));

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const todayTime = today.getTime();
    const stats = {
      total: allGames.length,
      todayGames: allGames.filter(g => (g.endTime || g.savedAt || 0) >= todayTime).length,
      pvpGames: allGames.filter(g => !g.gameMode || g.gameMode === 'pvp').length,
      aiGames: allGames.filter(g => g.gameMode === 'ai').length,
      activeGames: gameManager.games.size,
      aiActiveGames: gameManager.aiGames.size
    };

    res.json({ success: true, data: pageData, pagination: { page: p, pageSize: ps, total, totalPages }, stats });
  } catch (err) {
    logger.error('获取对局列表失败', { error: err.message });
    res.status(500).json({ success: false, message: '获取对局列表失败' });
  }
});

// 管理员：获取操作日志列表（分页+筛选）
app.get('/api/admin/operation-logs', authenticateToken, async (req, res) => {
  try {
    const { userId, username, action, category, targetId, clientType, startDate, endDate, page = 1, pageSize = 50, includeTrace = 'false' } = req.query;
    const result = await operationLogger.queryLogs({
      userId, username, action, category, targetId, clientType, startDate, endDate, page, pageSize,
      includeTrace: includeTrace === 'true'
    });
    res.json({ success: true, ...result });
  } catch (err) {
    logger.error('获取操作日志失败', { error: err.message });
    res.status(500).json({ success: false, message: '获取操作日志失败' });
  }
});

// ========== 反馈相关API ==========

// 获取反馈列表
app.get('/api/feedbacks', async (req, res) => {
  try {
    const feedbacks = await feedbackManager.getFeedbackList();
    res.json({
      success: true,
      data: feedbacks
    });
  } catch (err) {
    logger.error('获取反馈列表失败', { error: err.message });
    res.status(500).json({
      success: false,
      message: '获取反馈列表失败'
    });
  }
});

// 提交反馈
app.post('/api/feedbacks', authenticateUser, requireSelf(req => req.body.accountId), async (req, res) => {
  try {
    const { accountId, nickname, type, title, content } = req.body;
    if (!accountId || !nickname || !title || !content) {
      return res.status(400).json({
        success: false,
        message: '缺少必要参数'
      });
    }

    const result = await feedbackManager.submitFeedback(accountId, nickname, type, title, content);
    res.json(result);
  } catch (err) {
    logger.error('提交反馈失败', { error: err.message });
    res.status(500).json({
      success: false,
      message: '提交反馈失败'
    });
  }
});

// 投票
app.post('/api/feedbacks/:id/vote', authenticateUser, requireSelf(req => req.body.accountId), async (req, res) => {
  try {
    const { id } = req.params;
    const { accountId, voteType = 'up' } = req.body;
    if (!accountId) {
      return res.status(400).json({
        success: false,
        message: '缺少必要参数'
      });
    }

    const result = await feedbackManager.voteFeedback(id, accountId, voteType);
    // 广播实时更新
    if (result.success) {
      feedbackManager.getFeedbackList().then(all => io.emit('feedbacks_list', { feedbacks: all }));
    }
    res.json(result);
  } catch (err) {
    logger.error('投票失败', { error: err.message });
    res.status(500).json({
      success: false,
      message: '投票失败'
    });
  }
});

// 添加评论
app.post('/api/feedbacks/:id/comments', authenticateUser, requireSelf(req => req.body.accountId), async (req, res) => {
  try {
    const { id } = req.params;
    const { accountId, content } = req.body;
    if (!accountId || !content) {
      return res.status(400).json({
        success: false,
        message: '缺少必要参数'
      });
    }

    const result = await feedbackManager.addComment(id, accountId, content);
    // 广播实时更新
    if (result.success) {
      feedbackManager.getFeedbackList().then(all => io.emit('feedbacks_list', { feedbacks: all }));
    }
    res.json(result);
  } catch (err) {
    logger.error('添加评论失败', { error: err.message });
    res.status(500).json({
      success: false,
      message: '添加评论失败'
    });
  }
});

// 更新反馈状态（管理员）
app.put('/api/feedbacks/:id/status', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;
    const validStatus = ['pending', 'processing', 'resolved', 'closed'];
    if (!validStatus.includes(status)) {
      return res.status(400).json({ success: false, message: '无效的状态值' });
    }
    const result = await feedbackManager.updateFeedbackStatus(id, status);
    // 广播实时更新
    if (result.success) {
      logAdminRest(req, 'feedback_status', { status }, { targetId: id, targetName: id });
      feedbackManager.getFeedbackList().then(all => io.emit('feedbacks_list', { feedbacks: all }));
    }
    res.json(result);
  } catch (err) {
    logger.error('更新反馈状态失败', { error: err.message });
    res.status(500).json({ success: false, message: '更新失败' });
  }
});

// ========== 游戏内快捷反馈相关API（独立文件与独立处理流程） ==========

// 获取游戏内反馈列表（后台用，需管理员令牌）
app.get('/api/game-feedbacks', authenticateToken, async (req, res) => {
  try {
    const feedbacks = await gameFeedbackManager.getFeedbackList();
    res.json({
      success: true,
      data: feedbacks
    });
  } catch (err) {
    logger.error('获取游戏内反馈列表失败', { error: err.message });
    res.status(500).json({
      success: false,
      message: '获取游戏内反馈列表失败'
    });
  }
});

// 提交游戏内反馈
app.post('/api/game-feedbacks', authenticateUser, requireSelf(req => req.body.accountId), async (req, res) => {
  try {
    const { accountId, nickname, type, title, content, gameType, gameContext } = req.body;
    if (!accountId || !nickname || !gameType || !title || !content) {
      return res.status(400).json({
        success: false,
        message: '缺少必要参数'
      });
    }

    const result = await gameFeedbackManager.submitFeedback(
      accountId,
      nickname,
      { type, title, content, gameType, gameContext }
    );
    res.json(result);
  } catch (err) {
    logger.error('提交游戏内反馈失败', { error: err.message });
    res.status(500).json({
      success: false,
      message: '提交游戏内反馈失败'
    });
  }
});

// 处理游戏内反馈（更新状态 / 处理备注）
app.put('/api/game-feedbacks/:id/status', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const { status, note } = req.body;
    if (status === undefined && note === undefined) {
      return res.status(400).json({ success: false, message: '缺少需要更新的字段' });
    }
    const result = await gameFeedbackManager.updateFeedbackStatus(id, status, note);
    if (result.success) {
      logAdminRest(req, 'game_feedback_handle', { status: status ?? null, hasNote: note !== undefined }, { targetId: id, targetName: id });
    }
    res.json(result);
  } catch (err) {
    logger.error('处理游戏内反馈失败', { error: err.message });
    res.status(500).json({ success: false, message: '更新失败' });
  }
});

// ========== 公告相关API ==========

/** 公告变更后向所有在线客户端推送最新列表 */
async function broadcastAnnouncements() {
  try {
    const announcements = await announcementManager.list();
    io.emit('announcements_updated', { announcements, timestamp: Date.now() });
  } catch (err) {
    logger.error('广播公告失败', { error: err.message });
  }
}

// 获取公告列表（公开，所有人可见）
app.get('/api/announcements', async (req, res) => {
  try {
    const includeExpired = req.query.includeExpired === '1';
    const announcements = await announcementManager.list({ includeExpired });
    res.json({ success: true, data: announcements });
  } catch (err) {
    logger.error('获取公告列表失败', { error: err.message });
    res.status(500).json({ success: false, message: '获取公告列表失败' });
  }
});

// 获取当前账号需要弹窗展示的公告
app.get('/api/announcements/popup', authenticateUser, async (req, res) => {
  try {
    const announcements = await announcementManager.getPopupFor(req.authAccountId);
    res.json({ success: true, data: announcements });
  } catch (err) {
    logger.error('获取弹窗公告失败', { error: err.message });
    res.status(500).json({ success: false, message: '获取弹窗公告失败' });
  }
});

// 标记弹窗公告已读（用于一次性 / 周期弹窗）
app.post('/api/announcements/:id/ack', authenticateUser, async (req, res) => {
  try {
    const result = await announcementManager.ackPopup(req.params.id, req.authAccountId);
    res.json(result);
  } catch (err) {
    logger.error('记录弹窗已读失败', { id: req.params.id, error: err.message });
    res.status(500).json({ success: false, message: '记录弹窗已读失败' });
  }
});

// 发布公告（管理员）
app.post('/api/announcements', authenticateToken, async (req, res) => {
  try {
    const result = await announcementManager.create(req.body || {}, req.adminIdentity || {});
    if (result.success) broadcastAnnouncements();
    res.json(result);
  } catch (err) {
    logger.error('发布公告失败', { error: err.message });
    res.status(500).json({ success: false, message: '发布公告失败' });
  }
});

// 编辑公告（管理员）
app.put('/api/announcements/:id', authenticateToken, async (req, res) => {
  try {
    const result = await announcementManager.update(req.params.id, req.body || {}, req.adminIdentity || {});
    if (result.success) broadcastAnnouncements();
    res.json(result);
  } catch (err) {
    logger.error('更新公告失败', { id: req.params.id, error: err.message });
    res.status(500).json({ success: false, message: '更新公告失败' });
  }
});

// 删除公告（管理员）
app.delete('/api/announcements/:id', authenticateToken, async (req, res) => {
  try {
    const result = await announcementManager.remove(req.params.id, req.adminIdentity || {});
    if (result.success) broadcastAnnouncements();
    res.json(result);
  } catch (err) {
    logger.error('删除公告失败', { id: req.params.id, error: err.message });
    res.status(500).json({ success: false, message: '删除公告失败' });
  }
});

// 获取游戏回放
app.get('/api/games/replay/:id', async (req, res) => {
  try {
    const replay = await gameManager.getGameReplay(req.params.id);
    if (!replay) {
      return res.status(404).json({
        success: false,
        message: '游戏回放不存在'
      });
    }
    res.json({
      success: true,
      data: replay
    });
  } catch (err) {
    logger.error('获取游戏回放失败', { error: err.message });
    res.status(500).json({
      success: false,
      message: '获取游戏回放失败'
    });
  }
});

// 获取游戏统计数据
app.get('/api/games/stats', async (req, res) => {
  try {
    const stats = {
      activeGames: gameManager.getActiveGameCount?.() || 0,
      onlineUsers: userManager.getOnlineCount?.() || 0,
      timestamp: Date.now()
    };
    res.json({
      success: true,
      data: stats
    });
  } catch (err) {
    logger.error('获取游戏统计失败', { error: err.message });
    res.status(500).json({
      success: false,
      message: '获取游戏统计失败'
    });
  }
});

// ========== 用户相关API ==========

// 获取当前在线用户列表
app.get('/api/users/online', async (req, res) => {
  try {
    const users = userManager.getOnlineUsers?.() || [];
    const onlineUsers = users.map(u => ({
      userId: u.accountId,
      nickname: u.nickname,
      loginType: u.loginType,
      gameType: u.gameType,
      status: u.status
    }));
    res.json({
      success: true,
      data: onlineUsers,
      count: onlineUsers.length
    });
  } catch (err) {
    logger.error('获取在线用户失败', { error: err.message });
    res.status(500).json({
      success: false,
      message: '获取在线用户失败'
    });
  }
});

// 搜索用户
app.get('/api/users/search', async (req, res) => {
  try {
    const { keyword } = req.query;
    if (!keyword) {
      return res.status(400).json({
        success: false,
        message: '请提供搜索关键词'
      });
    }
    const accounts = await accountManager.getAllAccounts(config.validation.accountSearchLimit, 0);
    const filtered = accounts.filter(a =>
      a.username?.toLowerCase().includes(keyword.toLowerCase()) ||
      a.nickname?.toLowerCase().includes(keyword.toLowerCase()) ||
      a.id?.toLowerCase().includes(keyword.toLowerCase())
    );
    res.json({
      success: true,
      data: filtered,
      count: filtered.length
    });
  } catch (err) {
    logger.error('搜索用户失败', { error: err.message });
    res.status(500).json({
      success: false,
      message: '搜索用户失败'
    });
  }
});

// 获取所有玩家公开信息（供聊天页展示离线玩家、发起离线私信）
app.get('/api/users/all', async (req, res) => {
  try {
    const limit = Math.max(1, Math.min(parseInt(req.query.limit) || 200, 200));
    const accounts = await accountManager.getAllAccounts();
    const players = accounts
      .map((a) => {
        // 优先用账号里已存的 level；缺失时才从 exp 反算
        const profileLevel = a.account?.profile?.level;
        const level = (typeof profileLevel === 'number' && profileLevel > 0)
          ? profileLevel
          : accountManager.calculateLevelAndExp(a.account?.exp || a.account?.profile?.exp || 0).level;
        return {
          accountId: a.account?.id,
          nickname: a.account?.nickname || a.username || `玩家${String(a.account?.id || '').slice(0, 4)}`,
          level,
          lastLogin: a.account?.lastLogin || null,
        };
      })
      .sort((x, y) => (y.lastLogin || 0) - (x.lastLogin || 0))
      .slice(0, limit);
    res.json({
      success: true,
      data: players,
      count: players.length
    });
  } catch (err) {
    logger.error('获取所有玩家失败', { error: err.message });
    res.status(500).json({
      success: false,
      message: '获取所有玩家失败'
    });
  }
});

// 批量获取玩家公开外观（聊天/在线列表一次请求拿全部头像，避免 N 个用户 N 次请求）
app.get('/api/users/cosmetics', async (req, res) => {
  try {
    const ids = String(req.query.ids || '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean)
      .slice(0, 50);
    const entries = await Promise.all(
      ids.map(async (id) => {
        const account = await accountManager.getAccount(id);
        return [id, account ? { equipped: account.cosmetics?.equipped || {} } : null];
      })
    );
    res.json({
      success: true,
      data: Object.fromEntries(entries.filter(([, value]) => value))
    });
  } catch (err) {
    logger.error('批量获取玩家外观失败', { error: err.message });
    res.status(500).json({ success: false, message: '批量获取玩家外观失败' });
  }
});

// 获取指定玩家的公开外观（仅已装备，供聊天/好友头像等场景使用，不返回 owned）
app.get('/api/users/:accountId/cosmetics', async (req, res) => {
  try {
    const account = await accountManager.getAccount(req.params.accountId);
    if (!account) {
      return res.status(404).json({ success: false, message: '账号不存在' });
    }
    res.json({
      success: true,
      cosmetics: { equipped: account.cosmetics?.equipped || {} }
    });
  } catch (err) {
    logger.error('获取玩家外观失败', { error: err.message });
    res.status(500).json({ success: false, message: '获取玩家外观失败' });
  }
});

// ========== 好友相关API ==========
// 获取好友状态：好友列表 + 收到的申请 + 已发出的申请
app.get('/api/friends/:accountId', authenticateUser, requireSelf(req => req.params.accountId), async (req, res) => {
  try {
    const { accountId } = req.params;
    if (!accountId) {
      return res.json({ success: false, message: '参数不完整' });
    }
    const data = await friendsManager.getFriendState(accountId);
    res.json({ success: true, data });
  } catch (err) {
    logger.error('获取好友列表失败', { error: err.message });
    res.status(500).json({ success: false, message: '获取好友列表失败' });
  }
});

// 发起好友申请
app.post('/api/friends/request', authenticateUser, requireSelf(req => req.body.fromUserId), async (req, res) => {
  try {
    const { fromUserId, toUserId } = req.body || {};
    if (!fromUserId || !toUserId) {
      return res.json({ success: false, message: '参数不完整' });
    }
    const result = await friendsManager.request(fromUserId, toUserId);
    // 通知对方（在线时实时推送）
    if (result.success) {
      const targetSocket = userManager.getSocketByAccountId(toUserId);
      if (targetSocket) {
        if (result.autoAccepted) {
          targetSocket.emit('friend_request_accepted', {
            withUserId: fromUserId,
            withNickname: result.fromNickname,
            timestamp: result.createdAt,
          });
        } else {
          targetSocket.emit('friend_request_received', {
            fromUserId,
            fromNickname: result.fromNickname,
            timestamp: result.createdAt,
          });
        }
      }
    }
    res.json(result);
  } catch (err) {
    logger.error('发起好友申请失败', { error: err.message });
    res.status(500).json({ success: false, message: '发起好友申请失败' });
  }
});

// 同意/拒绝好友申请
app.post('/api/friends/respond', authenticateUser, requireSelf(req => req.body.userId), async (req, res) => {
  try {
    const { userId, fromUserId, accept } = req.body || {};
    if (!userId || !fromUserId) {
      return res.json({ success: false, message: '参数不完整' });
    }
    const result = await friendsManager.respond(userId, fromUserId, !!accept);
    // 同意后通知申请人
    if (result.success && accept) {
      const requesterSocket = userManager.getSocketByAccountId(fromUserId);
      if (requesterSocket) {
        requesterSocket.emit('friend_request_accepted', {
          withUserId: userId,
          withNickname: result.responderNickname,
          timestamp: Date.now(),
        });
      }
    }
    res.json(result);
  } catch (err) {
    logger.error('处理好友申请失败', { error: err.message });
    res.status(500).json({ success: false, message: '处理好友申请失败' });
  }
});

// 删除好友
app.delete('/api/friends/:accountId/:friendId', authenticateUser, requireSelf(req => req.params.accountId), async (req, res) => {
  try {
    const { accountId, friendId } = req.params;
    if (!accountId || !friendId) {
      return res.json({ success: false, message: '参数不完整' });
    }
    const result = await friendsManager.remove(accountId, friendId);
    res.json(result);
  } catch (err) {
    logger.error('删除好友失败', { error: err.message });
    res.status(500).json({ success: false, message: '删除好友失败' });
  }
});

// ========== 聊天相关API ==========

// 获取聊天历史
app.get('/api/chat/history', async (req, res) => {
  try {
    const { scope = 'global', gameId } = req.query;
    const history = chatManager.getChatHistory?.(scope, gameId) || [];
    res.json({
      success: true,
      data: history,
      scope: scope,
      gameId: gameId
    });
  } catch (err) {
    logger.error('获取聊天历史失败', { error: err.message });
    res.status(500).json({
      success: false,
      message: '获取聊天历史失败'
    });
  }
});

// 广播系统消息（需要认证）
app.post('/api/chat/broadcast', authenticateToken, async (req, res) => {
  try {
    const { message } = req.body;
    if (!message) {
      return res.status(400).json({
        success: false,
        message: '请提供广播消息内容'
      });
    }
    io.emit('broadcast', {
      type: 'system',
      message: message,
      timestamp: Date.now()
    });
    logAdminRest(req, 'chat_broadcast', { message });
    res.json({
      success: true,
      message: '广播发送成功'
    });
  } catch (err) {
    logger.error('广播消息失败', { error: err.message });
    res.status(500).json({
      success: false,
      message: '广播消息失败'
    });
  }
});

// ========== 系统管理API ==========

// 获取系统日志（需要认证）
app.get('/api/system/logs', authenticateToken, async (req, res) => {
  try {
    const { type, limit = 100 } = req.query;
    const logs = logger.getLogs?.(type, parseInt(limit)) || [];
    res.json({
      success: true,
      data: logs,
      count: logs.length
    });
  } catch (err) {
    logger.error('获取系统日志失败', { error: err.message });
    res.status(500).json({
      success: false,
      message: '获取系统日志失败'
    });
  }
});

// 设置维护模式（需要认证）
app.post('/api/system/maintenance', authenticateToken, async (req, res) => {
  try {
    const { enabled, message } = req.body;
    io.emit('maintenance_mode', {
      enabled: enabled,
      message: message || '服务器正在维护中',
      timestamp: Date.now()
    });
    logAdminRest(req, 'system_maintenance', { enabled: !!enabled, message: message || '' });
    res.json({
      success: true,
      message: enabled ? '服务器已进入维护模式' : '服务器已退出维护模式'
    });
  } catch (err) {
    logger.error('设置维护模式失败', { error: err.message });
    res.status(500).json({
      success: false,
      message: '设置维护模式失败'
    });
  }
});

// 获取详细系统统计（需要认证）
app.get('/api/system/stats', authenticateToken, async (req, res) => {
  try {
    const stats = {
      onlineUsers: userManager.getOnlineCount?.() || 0,
      waitingUsers: userManager.getWaitingCount?.() || 0,
      playingUsers: userManager.getPlayingCount?.() || 0,
      totalAccounts: (await accountManager.getAllAccounts(1, 0)).length,
      system: userManager.getSystemStats?.() || {},
      timestamp: Date.now()
    };
    res.json({
      success: true,
      data: stats
    });
  } catch (err) {
    logger.error('获取系统统计失败', { error: err.message });
    res.status(500).json({
      success: false,
      message: '获取系统统计失败'
    });
  }
});

// ========== 成就相关API ==========

// 获取所有成就列表
app.get('/api/achievements', async (req, res) => {
  try {
    const achievements = achievementManager?.getAllAchievements?.() || [];
    res.json({
      success: true,
      data: achievements,
      count: achievements.length
    });
  } catch (err) {
    logger.error('获取成就列表失败', { error: err.message });
    res.status(500).json({
      success: false,
      message: '获取成就列表失败'
    });
  }
});

// 获取单个成就详情
app.get('/api/achievements/:id', async (req, res) => {
  try {
    const achievement = achievementManager?.getAchievement?.(req.params.id) || null;
    if (!achievement) {
      return res.status(404).json({
        success: false,
        message: '成就不存在'
      });
    }
    res.json({
      success: true,
      data: achievement
    });
  } catch (err) {
    logger.error('获取成就详情失败', { error: err.message });
    res.status(500).json({
      success: false,
      message: '获取成就详情失败'
    });
  }
});

// 添加用户成就（需要认证）
app.post('/api/achievements/:id/award', authenticateToken, async (req, res) => {
  try {
    const { accountId } = req.body;
    if (!accountId) {
      return res.status(400).json({
        success: false,
        message: '请提供用户ID'
      });
    }
    const result = await accountManager.addUserAchievement(accountId, req.params.id);
    if (result && result.success) {
      logAdminRest(req, 'achievement_award', { achievementId: req.params.id },
        { targetId: accountId, targetName: req.params.id });
    }
    res.json(result);
  } catch (err) {
    logger.error('添加用户成就失败', { error: err.message });
    res.status(500).json({
      success: false,
      message: '添加用户成就失败'
    });
  }
});

// ========== 排行榜API扩展 ==========

// 按游戏类型获取排行榜
app.get('/api/leaderboard/games', async (req, res) => {
  try {
    const { type = 'all', limit = 20 } = req.query;
    const leaderboard = await userManager.getLeaderboard(parseInt(limit), type);
    res.json({
      success: true,
      data: leaderboard,
      gameType: type
    });
  } catch (err) {
    logger.error('获取游戏排行榜失败', { error: err.message });
    res.status(500).json({
      success: false,
      message: '获取游戏排行榜失败'
    });
  }
});

// 获取每日排行榜
app.get('/api/leaderboard/daily', async (req, res) => {
  try {
    const { limit = 20 } = req.query;
    const leaderboard = await userManager.getLeaderboard(parseInt(limit), 'all');
    res.json({
      success: true,
      data: leaderboard,
      period: 'daily'
    });
  } catch (err) {
    logger.error('获取每日排行榜失败', { error: err.message });
    res.status(500).json({
      success: false,
      message: '获取每日排行榜失败'
    });
  }
});

// 获取周排行榜
app.get('/api/leaderboard/weekly', async (req, res) => {
  try {
    const { limit = 20 } = req.query;
    const leaderboard = await userManager.getLeaderboard(parseInt(limit), 'all');
    res.json({
      success: true,
      data: leaderboard,
      period: 'weekly'
    });
  } catch (err) {
    logger.error('获取周排行榜失败', { error: err.message });
    res.status(500).json({
      success: false,
      message: '获取周排行榜失败'
    });
  }
});

// ========== 星钻货币系统 API ==========

// 获取用户星钻余额
app.get('/api/currency/:accountId', authenticateUser, requireSelf(req => req.params.accountId), async (req, res) => {
  try {
    const result = await accountManager.getCurrency(req.params.accountId);
    res.json(result);
  } catch (err) {
    logger.error('获取星钻余额失败', { error: err.message });
    res.status(500).json({ success: false, message: '获取星钻余额失败' });
  }
});

// 获取星钻交易记录
app.get('/api/currency/:accountId/transactions', authenticateUser, requireSelf(req => req.params.accountId), async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 50;
    const result = await accountManager.getCurrencyTransactions(req.params.accountId, limit);
    res.json(result);
  } catch (err) {
    logger.error('获取星钻交易记录失败', { error: err.message });
    res.status(500).json({ success: false, message: '获取星钻交易记录失败' });
  }
});

// 获取经验记录
app.get('/api/currency/:accountId/exp-transactions', authenticateUser, requireSelf(req => req.params.accountId), async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 50;
    const result = await accountManager.getExpTransactions(req.params.accountId, limit);
    res.json(result);
  } catch (err) {
    logger.error('获取经验记录失败', { error: err.message });
    res.status(500).json({ success: false, message: '获取经验记录失败' });
  }
});

// ========== 老玩家星钻补偿 API ==========

// 触发补偿（只执行一次，已补偿的账号自动跳过）
app.post('/api/currency/compensate', authenticateToken, async (req, res) => {
  try {
    const result = await accountManager.compensateOldPlayers();
    if (result && result.success && operationLogger) {
      const identity = req.adminIdentity || { accountId: 'system', username: '系统' };
      operationLogger.getAdminAction(identity.accountId, identity.username, 'compensate_old_players', '', '', {
        total: result.total, compensated: result.compensated, skipped: result.skipped, totalCoins: result.totalCoins
      });
    }
    res.json(result);
  } catch (err) {
    logger.error('星钻补偿失败', { error: err.message });
    res.status(500).json({ success: false, message: '补偿失败' });
  }
});

// 查询单个账号是否已补偿
app.get('/api/currency/:accountId/compensation', authenticateUser, requireSelf(req => req.params.accountId), async (req, res) => {
  try {
    const { accountId } = req.params;
    const account = await accountManager.getAccount(accountId);
    if (!account) {
      return res.json({ success: false, message: '账号不存在' });
    }
    res.json({
      success: true,
      compensated: !!account.compensatedAt,
      compensatedAt: account.compensatedAt || null,
      summary: account.compensationSummary || null
    });
  } catch (err) {
    logger.error('查询补偿状态失败', { error: err.message });
    res.status(500).json({ success: false, message: '查询失败' });
  }
});

// ========== 等级奖励系统 API ==========

// 获取可领取的等级奖励列表
app.get('/api/level-rewards/:accountId', authenticateUser, requireSelf(req => req.params.accountId), async (req, res) => {
  try {
    const result = await accountManager.getAvailableLevelRewards(req.params.accountId);
    res.json(result);
  } catch (err) {
    logger.error('获取等级奖励列表失败', { error: err.message });
    res.status(500).json({ success: false, message: '获取等级奖励列表失败' });
  }
});

// 获取当前经验倍率信息
app.get('/api/event-multiplier', (req, res) => {
  try {
    const eventMult = accountManager.getEventMultiplier();
    const multipliers = {
      level: {
        '1~10': 1.0,
        '11~20': 1.5,
        '21~30': 2.0,
        '31~40': 2.5,
        '41+': 3.0,
      },
      event: eventMult,
      today: new Date().toLocaleDateString('zh-CN', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })
    };
    res.json(multipliers);
  } catch (err) {
    logger.error('获取经验倍率信息失败', { error: err.message });
    res.json({ event: { multiplier: 1.0, label: '' } });
  }
});

/**
 * 某月每日经验倍率日历
 * 只看「日期相关」的倍率（工作日/周末/中国节假日/国际节假日），不包含等级段、VIP、道具等个人倍率。
 * GET /api/multiplier-calendar?year=YYYY&month=M（month 1–12）
 */
app.get('/api/multiplier-calendar', async (req, res) => {
  try {
    let year = parseInt(req.query.year, 10);
    let month = parseInt(req.query.month, 10);
    const now = new Date();
    if (!Number.isFinite(year) || !Number.isFinite(month)) {
      year = now.getFullYear();
      month = now.getMonth() + 1;
    }
    month = Math.max(1, Math.min(12, Math.round(month)));
    // 允许 +/- 5 年范围，避免有人扫历史/未来爆请求
    year = Math.max(now.getFullYear() - 5, Math.min(now.getFullYear() + 5, Math.round(year)));

    // 确保该年的节假日缓存已加载（非当前年走按需加载）
    if (year !== now.getFullYear() && !AccountManager.holidayCacheByYear[year]) {
      try {
        await AccountManager.loadHolidayCacheForYear(year);
      } catch (e) {
        // 加载失败就继续用降级逻辑（周末 + 国际节假日），接口本身不报错
        logger.warn('日历查询：加载指定年份节假日失败', { year, error: e.message });
      }
    }

    const lastDay = new Date(year, month, 0).getDate();
    const days = [];
    for (let d = 1; d <= lastDay; d++) {
      const date = new Date(year, month - 1, d);
      const mult = accountManager.getMultiplierForDate(date);
      days.push({
        date: `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
        dayOfWeek: date.getDay(),
        multiplier: mult.multiplier,
        label: mult.label,
        holidayName: mult.holidayName || null,
        isWeekend: mult.isWeekend,
        isHoliday: mult.isHoliday,
        isMakeup: !!mult.isMakeup,
      });
    }

    res.json({
      success: true,
      year,
      month,
      monthName: `${year}年${month}月`,
      today: now.getFullYear() === year && now.getMonth() + 1 === month ? now.getDate() : null,
      days,
      fallback: year !== now.getFullYear() ? !AccountManager.holidayCacheByYear[year] : false,
    });
  } catch (err) {
    logger.error('获取经验倍率日历失败', { error: err.message });
    res.status(500).json({ success: false, message: '获取日历失败' });
  }
});

// 领取所有可领取的等级奖励
app.post('/api/level-rewards/:accountId/claim', authenticateUser, requireSelf(req => req.params.accountId), async (req, res) => {
  try {
    const result = await accountManager.checkLevelRewards(req.params.accountId);
    res.json(result);
  } catch (err) {
    logger.error('领取等级奖励失败', { error: err.message });
    res.status(500).json({ success: false, message: '领取等级奖励失败' });
  }
});

// ========== 个人资料 API ==========

// 获取完整的个人资料信息（含等级、成就、货币）
app.get('/api/profile/:accountId', optionalUser, async (req, res) => {
  try {
    const accountId = req.params.accountId;
    // 身份只来自服务端校验过的 Token，不再信任 query 里的 selfId
    const selfId = req.authAccountId || null;
    const account = await accountManager.getAccount(accountId);
    if (!account) {
      return res.status(404).json({ success: false, message: '账号不存在' });
    }

    // 获取货币信息
    const currency = await accountManager.getCurrency(accountId);

    // 获取等级奖励信息
    const levelRewards = await accountManager.getAvailableLevelRewards(accountId);

    // 获取成就信息
    const achievements = achievementManager?.getAllAchievements?.() || [];
    const userAchievements = accountManager._normalizeAchievements
      ? accountManager._normalizeAchievements(account.achievements || [])
      : (account.achievements || []);

    // 计算已解锁成就
    const unlockedAchievements = achievements.filter(a => userAchievements.includes(a.id));
    const achievementProgress = {
      total: achievements.length,
      unlocked: unlockedAchievements.length,
      percentage: achievements.length > 0 ? Math.round((unlockedAchievements.length / achievements.length) * 100) : 0
    };

    // 获取游戏统计数据
    const games = account.games || {};

    let totalGames = 0;
    let totalWins = 0;
    let totalDraws = 0;
    let totalLosses = 0;
    let bestStreak = 0;
    for (const g of Object.values(games)) {
      totalGames += (g.played || g.totalGames || 0);
      totalWins += (g.wins || 0);
      totalDraws += (g.draws || 0);
      totalLosses += (g.losses || 0);
      const streak = (g.bestStreak || g.maxStreak || 0);
      if (streak > bestStreak) bestStreak = streak;
    }

    // 合并隐私设置：user 自定义的覆盖默认值
    const privacyDefaults = config.privacyDefaults || {};
    const userPrivacy = account.account?.privacy || {};
    const privacy = { ...privacyDefaults, ...userPrivacy };

    // 判断是否为本人访问
    const isOwner = selfId && selfId === accountId;

    // 构建 account 子对象（按隐私过滤）
    const accountOut = {
      id: account.account?.id,
      username: account.account?.username,
      nickname: account.account?.nickname,
      type: account.account?.type,
      // 以下字段按需公开：
      createdAt: (privacy.createdAt || isOwner) ? account.account?.createdAt : null,
      lastLogin: (privacy.lastLogin || isOwner) ? (account.account?.lastLogin || null) : null,
      lastSeen: (privacy.lastSeen || isOwner) ? (account.account?.lastSeen || null) : null,
      loginCount: (privacy.loginCount || isOwner) ? (account.account?.loginCount || 0) : null,
      hasPassword: isOwner ? (account.hasPassword || false) : null,
      isAdmin: (privacy.isAdmin || isOwner) ? (account.account?.isAdmin === true) : null
    };

    // profile 子对象：
    //   - bio 按需公开
    //   - level/exp 永远公开（用户说不需要隐藏）
    const rawProfile = account.account?.profile || { level: 1, exp: 0 };
    const profileOut = { ...rawProfile };
    if (!isOwner) {
      if (!privacy.bio) delete profileOut.bio;
    }

    // currency：永远不对外显示（用户明确要求）
    const currencyOut = isOwner ? (currency.balance || 0) : null;
    const statsOut = (privacy.stats || isOwner) ? {
      totalGames, totalWins, totalDraws, totalLosses, bestStreak,
      winRate: totalGames > 0 ? Math.round((totalWins / totalGames) * 100) : 0
    } : null;
    const achievementsOut = (privacy.achievements || isOwner) ? {
      unlocked: unlockedAchievements,
      progress: achievementProgress,
      badges: account.badges || [],
      badgeDefinitions: achievementManager.getBadgeDefinitions()
    } : null;

    res.json({
      success: true,
      // 把最终隐私设置也带回来，方便前端显示"公开/隐藏"状态（本人）或"🔒 私密"（他人）
      privacy: privacy,
      // 自定义快捷键属于个人设置，只在本人查看时返回
      shortcuts: isOwner ? (account.account?.shortcuts || {}) : undefined,
      isOwner: isOwner,
      data: {
        account: accountOut,
        profile: profileOut,
        currency: currencyOut,
        levelRewards: levelRewards.success ? {
          available: levelRewards.available || [],
          future: levelRewards.future || [],
          claimedLevels: levelRewards.claimedLevels || [],
          totalClaimed: levelRewards.totalClaimed || 0,
          // 完整档位表（含已领取的与未解锁的）：客户端整页画里程碑都靠它，不再自己抄一份奖励文案
          all: levelRewards.all || [],
          // 「小等级」每级固定发的星钻（大等级另有里程碑奖励），客户端画等级阶梯要用
          perLevelCoins: levelRewards.perLevelCoins || 0
        } : { available: [], future: [], claimedLevels: [], totalClaimed: 0, all: [], perLevelCoins: 0 },
        achievements: achievementsOut,
        stats: statsOut,
        games,
        activeBuffs: account.activeBuffs || {},
        // 称号 / 背景 / 皮肤等公开展示数据（不返回 owned，避免泄露他人资产）
        cosmetics: { equipped: account.cosmetics?.equipped || {} },
        inventory: isOwner ? {
          undoCount: account.inventory?.undoCount || 0,
          hintCount: account.inventory?.hintCount || 0
        } : null
      }
    });
  } catch (err) {
    logger.error('获取个人资料失败', { error: err.message });
    res.status(500).json({ success: false, message: '获取个人资料失败' });
  }
});

// ========== 邮件系统 API ==========

// 获取用户邮件列表
app.get('/api/mails/:accountId', authenticateUser, requireSelf(req => req.params.accountId), async (req, res) => {
  try {
    const { accountId } = req.params;
    const result = await accountManager.getMails(accountId);
    res.json(result);
  } catch (err) {
    logger.error('获取邮件列表失败', { error: err.message });
    res.status(500).json({ success: false, message: '获取邮件列表失败' });
  }
});

// 领取单封邮件
app.post('/api/mails/:accountId/claim/:mailId', authenticateUser, requireSelf(req => req.params.accountId), async (req, res) => {
  try {
    const { accountId, mailId } = req.params;
    const result = await accountManager.claimMail(accountId, mailId);
    res.json(result);
  } catch (err) {
    logger.error('领取邮件失败', { error: err.message });
    res.status(500).json({ success: false, message: '领取邮件失败' });
  }
});

// 一键领取所有邮件
app.post('/api/mails/:accountId/claim-all', authenticateUser, requireSelf(req => req.params.accountId), async (req, res) => {
  try {
    const { accountId } = req.params;
    const result = await accountManager.claimAllMails(accountId);
    res.json(result);
  } catch (err) {
    logger.error('批量领取邮件失败', { error: err.message });
    res.status(500).json({ success: false, message: '批量领取邮件失败' });
  }
});

// 标记所有邮件为已读
app.post('/api/mails/:accountId/read-all', authenticateUser, requireSelf(req => req.params.accountId), async (req, res) => {
  try {
    const { accountId } = req.params;
    const result = await accountManager.readAllMails(accountId);
    res.json(result);
  } catch (err) {
    logger.error('标记已读失败', { error: err.message });
    res.status(500).json({ success: false, message: '操作失败' });
  }
});

// 标记单封邮件为已读
app.post('/api/mails/:accountId/read/:mailId', authenticateUser, requireSelf(req => req.params.accountId), async (req, res) => {
  try {
    const { accountId, mailId } = req.params;
    const result = await accountManager.readMail(accountId, mailId);
    res.json(result);
  } catch (err) {
    logger.error('标记邮件已读失败', { error: err.message });
    res.status(500).json({ success: false, message: '操作失败' });
  }
});

// 删除单封邮件
app.delete('/api/mails/:accountId/:mailId', authenticateUser, requireSelf(req => req.params.accountId), async (req, res) => {
  try {
    const { accountId, mailId } = req.params;
    const result = await accountManager.deleteMail(accountId, mailId);
    res.json(result);
  } catch (err) {
    logger.error('删除邮件失败', { error: err.message });
    res.status(500).json({ success: false, message: '删除邮件失败' });
  }
});

// 清理所有已领取的邮件
app.post('/api/mails/:accountId/cleanup', authenticateUser, requireSelf(req => req.params.accountId), async (req, res) => {
  try {
    const { accountId } = req.params;
    const result = await accountManager.deleteClaimedMails(accountId);
    res.json(result);
  } catch (err) {
    logger.error('清理邮件失败', { error: err.message });
    res.status(500).json({ success: false, message: '清理邮件失败' });
  }
});

// 初始化管理器
const versionManager = new VersionManager();
const operationLogger = new OperationLogger();
const accountManager = new AccountManager(io);
accountManager.operationLogger = operationLogger;
// 后台加载节假日数据
AccountManager.initHolidays().catch(err => logger.warn('节假日初始化失败', { error: err.message }));
// 启动时迁移邮件和背包数据到独立存储
AccountManager.migrateAll().then(result => {
  if (result.migratedAccounts > 0) {
    logger.info('邮件和背包数据迁移完成', { migratedAccounts: result.migratedAccounts, mailCount: result.mailCount, inventoryItemCount: result.inventoryItemCount });
  }
}).catch(err => {
  logger.warn('邮件和背包数据迁移失败', { error: err.message });
});
const userManager = new UserManager(accountManager);
userManager.operationLogger = operationLogger;
// 注入客户端类型解析器：所有操作日志自动带上用户当前使用的客户端（v1 / v2）
operationLogger.setClientResolver((accountId) => userManager.getUserByAccountId(accountId)?.clientType || null);
logger.info('用户管理器初始化完成');

const achievementManager = new AchievementManager(accountManager, userManager);
achievementManager.operationLogger = operationLogger;
// 启动时同步勋章数据；随后迁移旧账号的棋种统计键（串行执行，避免同时写同一批账号文件）
achievementManager.migrateLegacyAchievementIds()
  .then(() => achievementManager.syncAllBadges())
  .then(() => accountManager.migrateLegacyGameStats())
  .then(() => achievementManager.redistributeAchievementRewards())
  .catch(err => logger.warn('启动数据迁移失败', { error: err.message }));
logger.info('勋章系统初始化完成');

const aiManager = new AIManager();
logger.info('AI引擎初始化完成');

const aiLearningManager = new AILearningManager({ aiManager });
logger.info('AI在线学习管理器初始化完成');

const gameManager = new GameManager(userManager, accountManager, achievementManager, aiManager);
gameManager.aiLearningManager = aiLearningManager;
gameManager.operationLogger = operationLogger;
logger.info('游戏管理器初始化完成');

// 斗地主：独立的 3 人房间体系（不影响 GameManager 的 1v1 对局）
const douDiZhuManager = new DouDiZhuManager({ userManager, logger, accountManager, gameManager, achievementManager });
logger.info('斗地主管理器初始化完成');

const chatManager = new ChatManager(userManager, gameManager, accountManager);
chatManager.operationLogger = operationLogger;
logger.info('聊天系统初始化完成');

const adminManager = new AdminManager(userManager, gameManager, chatManager, accountManager, io, achievementManager);
adminManager.operationLogger = operationLogger;
logger.info('后台管理系统初始化完成');

// 未配置 ADMIN_UPGRADE_KEY 时，每次启动生成一次性随机密钥并写入日志，便于本地自助提权
(function ensureAdminUpgradeKey() {
  if (config.admin.upgradeKey) {
    logger.info('管理员升级密钥已通过 ADMIN_UPGRADE_KEY 配置');
    return;
  }
  config.admin.upgradeKey = `adm-${crypto.randomBytes(16).toString('hex')}`;
  logger.warn('未配置 ADMIN_UPGRADE_KEY，已生成本次启动的临时管理员升级密钥（每次启动都会变化）', {
    upgradeKey: config.admin.upgradeKey
  });
})();

// 安全提示：静态管理员 Token 必须显式配置且足够随机，未配置时只允许管理员账号登录
(function checkAdminTokenConfig() {
  if (!config.admin.token) {
    logger.warn('未配置 ADMIN_TOKEN：已禁用静态管理员令牌，请使用管理员账号登录后台');
    return;
  }
  if (config.admin.token.length < config.admin.requireStaticTokenLength) {
    logger.warn('ADMIN_TOKEN 长度不足，已忽略该配置（建议至少 24 位随机字符串）');
    config.admin.token = null;
    return;
  }
  logger.info('已启用静态管理员令牌（ADMIN_TOKEN）');
})();

const feedbackManager = FeedbackManager;
logger.info('反馈系统初始化完成');
const gameFeedbackManager = GameFeedbackManager;
gameFeedbackManager.accountManager = accountManager;
gameFeedbackManager.operationLogger = operationLogger;
logger.info('游戏内反馈系统初始化完成');
const shopManager = new ShopManager();
shopManager.operationLogger = operationLogger;
const lotteryManager = new LotteryManager();
// 注入accountManager到FeedbackManager用于实时查询昵称
feedbackManager.accountManager = accountManager;
feedbackManager.operationLogger = operationLogger;

const announcementManager = AnnouncementManager;
announcementManager.operationLogger = operationLogger;
logger.info('公告系统初始化完成');

const friendsManager = new FriendsManager();
friendsManager.userManager = userManager;
friendsManager.accountManager = accountManager;
friendsManager.operationLogger = operationLogger;
logger.info('好友系统初始化完成');

// 服务器启动时增加构建版本号
const newVersion = versionManager.incrementBuild();
logger.info(`服务器版本更新: ${newVersion}`);

// 启动时生成一次更新日志（与打包时 package.bat 的做法一致）：
// 有 git 仓库就按提交历史重算；没有 git 时从 GitHub API 拉一次再合并进现有日志。
// generate() 内部已兜底，失败不会影响启动，这里不需要 await
if (!process.pkg) {
  try {
    require('./scripts/gen-changelog').generate();
  } catch (e) {
    logger.warn('更新日志生成跳过', { error: e.message });
  }
}
const themeManager = new ThemeManager();
const updateManager = new UpdateManager(io);
const gitUpdateManager = new GitUpdateManager(updateManager);

// ========== FFmpeg 自动检测（用于 GIF 头像压缩） ==========
(function initFfmpeg() {
  try {
    if (config.ffmpeg && config.ffmpeg.path && fs.existsSync(config.ffmpeg.path)) {
      process.env.FFMPEG_PATH = config.ffmpeg.path;
      logger.info('使用配置的 FFmpeg 路径', { path: config.ffmpeg.path });
      return;
    }

    if (process.env.FFMPEG_PATH && fs.existsSync(process.env.FFMPEG_PATH)) {
      logger.info('使用环境变量指定的 FFmpeg 路径', { path: process.env.FFMPEG_PATH });
      return;
    }

    const { execFileSync, execSync } = require('child_process');
    const isWin = process.platform === 'win32';

    // 先测试当前进程的 PATH 里有没有（最理想情况）
    try {
      execFileSync('ffmpeg', ['-version'], { stdio: 'ignore', timeout: 2000 });
      logger.info('FFmpeg 已在 PATH 中可用');
      return;
    } catch (e) { /* 继续 */ }

    function injectFfmpeg(foundPath) {
      if (!foundPath || !fs.existsSync(foundPath)) return false;
      process.env.FFMPEG_PATH = foundPath;
      const ffmpegDir = path.dirname(foundPath);
      if (process.env.PATH) {
        if (!process.env.PATH.includes(ffmpegDir)) {
          process.env.PATH = ffmpegDir + path.delimiter + process.env.PATH;
        }
      } else {
        process.env.PATH = ffmpegDir;
      }
      return true;
    }

    if (isWin) {
      // 关键: 从注册表读取系统最新的 PATH（绕过进程启动时缓存的 PATH）
      let freshPathDirs = [];
      try {
        // 读取系统级 PATH (HKLM)
        const sysOut = execSync('reg query "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment" /v Path', { encoding: 'utf8', timeout: 3000 });
        const sysMatch = sysOut.match(/Path\s+(?:REG_SZ|REG_EXPAND_SZ|REG_MULTI_SZ)\s+([\s\S]+?)(?:\r?\n\r?\n|$)/i);
        if (sysMatch) {
          freshPathDirs.push(...sysMatch[1].trim().split(';').filter(Boolean));
        }
      } catch (e) { /* 读取 HKLM 失败，继续 */ }
      try {
        // 读取用户级 PATH (HKCU)
        const userOut = execSync('reg query "HKCU\\Environment" /v Path', { encoding: 'utf8', timeout: 3000 });
        const userMatch = userOut.match(/Path\s+(?:REG_SZ|REG_EXPAND_SZ|REG_MULTI_SZ)\s+([\s\S]+?)(?:\r?\n\r?\n|$)/i);
        if (userMatch) {
          freshPathDirs.push(...userMatch[1].trim().split(';').filter(Boolean));
        }
      } catch (e) { /* 读取 HKCU 失败，继续 */ }

      // 展开环境变量（如 %SystemRoot%），然后在每个目录中查找 ffmpeg.exe
      for (let dir of freshPathDirs) {
        dir = dir.replace(/%([^%]+)%/g, (match, name) => process.env[name] || match);
        const candidate = path.join(dir, 'ffmpeg.exe');
        try {
          if (fs.existsSync(candidate)) {
            if (injectFfmpeg(candidate)) {
              logger.info('从系统注册表 PATH 中找到 FFmpeg 并已注入', { path: candidate });
              return;
            }
          }
        } catch (e) { /* 路径可能无效，跳过 */ }
      }

      // 常见安装位置兜底（扫描常见盘符 C:\ D:\ E:\ 等）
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
      const winCandidates = commonDirs.map(dir => path.join(dir, 'ffmpeg.exe'));
      for (const candidate of winCandidates) {
        if (fs.existsSync(candidate)) {
          if (injectFfmpeg(candidate)) {
            logger.info('在系统目录找到 FFmpeg 并已注入', { path: candidate });
            return;
          }
        }
      }
    }

    // Linux/macOS
    const nixCandidates = ['/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg', '/opt/bin/ffmpeg'];
    for (const candidate of nixCandidates) {
      if (fs.existsSync(candidate)) {
        if (injectFfmpeg(candidate)) {
          logger.info('自动检测到 FFmpeg', { path: candidate });
          return;
        }
      }
    }

    logger.warn('未找到 FFmpeg，GIF 头像将不被压缩。可通过以下方式解决：');
    logger.warn('  1. 在 config.js 中设置 config.ffmpeg.path = "你的ffmpeg完整路径"（最稳妥）');
    logger.warn('  2. 设置环境变量 FFMPEG_PATH 后启动服务器');
    logger.warn('  3. 安装 ffmpeg 到系统 PATH 后重启服务器（如 scoop install ffmpeg）');
  } catch (err) {
    logger.warn('FFmpeg 自动检测出错，跳过 GIF 压缩', { error: err.message });
  }
})();

const serverStartTime = Date.now();

// ========== Socket.IO 连接处理 ==========

// 初始化贪吃蛇游戏存储（在连接回调外部，全局共享）
io.snakeGames = new Map(); // 存储进行中的游戏

// 判断客户端版本类型（v1 / v2）：优先取客户端上报值，其次按访问路径（/beta、/preview）兜底
function detectClientType(socket, data) {
  const declared = String(data?.clientType || '').toLowerCase();
  if (declared === 'v1' || declared === 'v2') return declared;
  const referer = socket?.handshake?.headers?.referer || '';
  if (/\/(beta|preview)(\/|$)/.test(referer)) return 'v2';
  return 'v1';
}

// 将当前会话使用的客户端类型写入账号，供后台管理查看
// data 为空时沿用会话中已识别的类型，避免登录阶段把类型覆盖回默认值
function recordSessionClient(socket, session, data) {
  if (!session || !accountManager) return;
  if (data && (data.clientType || data.clientVersion)) {
    session.clientType = detectClientType(socket, data);
    session.clientVersion = data.clientVersion || session.clientVersion || null;
  } else if (!session.clientType) {
    session.clientType = detectClientType(socket, null);
  }
  if (session.accountId) {
    accountManager.recordClientInfo(session.accountId, session.clientType, session.clientVersion);
  }
}

// 汇总各 gameType 的成就判定用统计（结算检查与成就页共用，避免两处各拼一套字段）
// 消消乐四种玩法成绩互相隔离：标准无尽 highScore/maxCombo、三色爽局 highScore3/maxCombo3、
// 肉鸽试炼 rogueMaxFloor/rogueHighScore，成就条件与这里一一对应
// rogueByGame：可选的肉鸽养成存档（_normalizeRogue 的形状），按 gameKey 传入，
// games 里不存这份数据（它在独立的 match3 存档文件里）；通关/进阶/角色/硬核统计都从它派生
function normalizeSurvivorGameStats(record) {
  const s = record?.stats || {};
  const meta = record?.meta || {};
  const best = record?.best || {};
  const num = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : 0);
  const talentLevels = Object.values(meta.talents || {}).reduce((sum, v) => sum + num(v), 0);
  return {
    runs: num(s.totalRuns),
    totalTime: num(s.totalTimeSec),
    kills: num(s.totalKills),
    bossKills: num(s.totalBossKills),
    bestTime: Math.max(num(s.bestTimeSec), num(best.time)),
    bestKills: Math.max(num(s.bestKills), num(best.kills)),
    bestLevel: num(s.bestLevel),
    talentLevels,
    talentEarned: num(meta.earned),
  };
}

function buildGameTypeStats(games, rogueByGame = null, survivorSave = null) {
  const stats = {
    bestStreak: 0,
    bestMaxStreak: 0,
    gameTypeWins: {},
    gameTypeHighScores: {},
    gameTypeMaxLevel: {},
    gameTypeMaxCombo: {},
    gameTypeStars: {},
    gameTypeHighScores3: {},
    gameTypeMaxCombo3: {},
    gameTypeRogueFloor: {},
    gameTypeRogueScore: {},
    gameTypeRogueWins: {},
    gameTypeRogueBossKills: {},
    gameTypeRogueAscension: {},
    gameTypeRogueHardcoreWins: {},
    gameTypeRogueCharWins: {},
    gameTypeRogueCharRuns: {},
    gameTypeGames: {},
    gameTypeLosses: {},
    gameTypeMaxStreaks: {},
    gameTypeLandlordWins: {},
    gameTypeFarmerWins: {},
    gameTypeSprings: {},
    gameTypeAntiSprings: {},
    gameTypeBombs: {},
    gameTypeMaxMultiplier: {},
    gameTypeRockets: {},
    gameTypeBid3: {},
    gameTypeBid3Wins: {},
    gameTypeFastWins: {},
    gameTypeTrusteeWins: {},
    gameTypeCleanWins: {},
    gameTypeSpringed: {},
    gameTypeMaxWinMultiplier: {},
    // 刷怪肉鸽累计/最佳战绩（独立云存档，不写 accounts.games）
    gameTypeSurvivorRuns: {},
    gameTypeSurvivorKills: {},
    gameTypeSurvivorBossKills: {},
    gameTypeSurvivorBestTime: {},
    gameTypeSurvivorBestKills: {},
    gameTypeSurvivorBestLevel: {},
    gameTypeSurvivorTotalTime: {},
    gameTypeSurvivorTalentLevels: {},
    gameTypeSurvivorTalentEarned: {}
  };
  for (const [gameKey, gd] of Object.entries(games || {})) {
    stats.bestStreak = Math.max(stats.bestStreak, gd.streak || 0);
    stats.bestMaxStreak = Math.max(stats.bestMaxStreak, gd.maxStreak || 0);
    stats.gameTypeWins[gameKey] = gd.wins || 0;
    stats.gameTypeLosses[gameKey] = gd.losses || 0;
    stats.gameTypeMaxStreaks[gameKey] = gd.maxStreak || 0;
    stats.gameTypeHighScores[gameKey] = gd.highScore || 0;
    stats.gameTypeMaxLevel[gameKey] = gd.maxLevel || 0;
    stats.gameTypeMaxCombo[gameKey] = gd.maxCombo || 0;
    stats.gameTypeStars[gameKey] = gd.totalStars || 0;
    stats.gameTypeHighScores3[gameKey] = gd.highScore3 || 0;
    stats.gameTypeMaxCombo3[gameKey] = gd.maxCombo3 || 0;
    stats.gameTypeRogueFloor[gameKey] = gd.rogueMaxFloor || 0;
    stats.gameTypeRogueScore[gameKey] = gd.rogueHighScore || 0;
    stats.gameTypeGames[gameKey] = gd.totalGames || 0;
    stats.gameTypeLandlordWins[gameKey] = gd.landlordWins || 0;
    stats.gameTypeFarmerWins[gameKey] = gd.farmerWins || 0;
    stats.gameTypeSprings[gameKey] = gd.springCount || 0;
    stats.gameTypeAntiSprings[gameKey] = gd.antiSpringCount || 0;
    stats.gameTypeBombs[gameKey] = gd.bombCount || 0;
    stats.gameTypeMaxMultiplier[gameKey] = gd.maxMultiplier || 0;
    stats.gameTypeRockets[gameKey] = gd.rocketCount || 0;
    stats.gameTypeBid3[gameKey] = gd.bid3Count || 0;
    stats.gameTypeBid3Wins[gameKey] = gd.bid3WinCount || 0;
    stats.gameTypeFastWins[gameKey] = gd.fastWinCount || 0;
    stats.gameTypeTrusteeWins[gameKey] = gd.trusteeWins || 0;
    stats.gameTypeCleanWins[gameKey] = gd.cleanWinCount || 0;
    stats.gameTypeSpringed[gameKey] = gd.springedCount || 0;
    stats.gameTypeMaxWinMultiplier[gameKey] = gd.maxWinMultiplier || 0;
    const rogue = rogueByGame?.[gameKey];
    stats.gameTypeRogueWins[gameKey] = rogue?.stats?.wins || 0;
    stats.gameTypeRogueBossKills[gameKey] = rogue?.stats?.bossKills || 0;
    // 进阶通关（最高通关过的进阶）/ 硬核通关数 / 各角色通关数（开发方案 4.5 成就口径）
    stats.gameTypeRogueAscension[gameKey] = rogue?.stats?.bestAscWin || 0;
    stats.gameTypeRogueHardcoreWins[gameKey] = rogue?.hardcore?.wins || 0;
    const charWins = {};
    const charRuns = {};
    for (const [charId, cs] of Object.entries(rogue?.charStats || {})) {
      if (cs && cs.wins > 0) charWins[charId] = cs.wins;
      if (cs && cs.runs > 0) charRuns[charId] = cs.runs;
    }
    stats.gameTypeRogueCharWins[gameKey] = charWins;
    // 各角色累计出战轮数（开发方案 3.8 扩展）：供「出战 N 轮」类角色成就取数
    stats.gameTypeRogueCharRuns[gameKey] = charRuns;
  }
  if (survivorSave) {
    const sv = normalizeSurvivorGameStats(survivorSave);
    stats.gameTypeGames.survivors = sv.runs;
    stats.gameTypeSurvivorRuns.survivors = sv.runs;
    stats.gameTypeSurvivorKills.survivors = sv.kills;
    stats.gameTypeSurvivorBossKills.survivors = sv.bossKills;
    stats.gameTypeSurvivorBestTime.survivors = sv.bestTime;
    stats.gameTypeSurvivorBestKills.survivors = sv.bestKills;
    stats.gameTypeSurvivorBestLevel.survivors = sv.bestLevel;
    stats.gameTypeSurvivorTotalTime.survivors = sv.totalTime;
    stats.gameTypeSurvivorTalentLevels.survivors = sv.talentLevels;
    stats.gameTypeSurvivorTalentEarned.survivors = sv.talentEarned;
  }
  return stats;
}

/** 刷怪肉鸽存档更新后检查成就（含新手成就、累计/最佳战绩成就） */
async function checkSurvivorAchievements(accountId, saveRecord) {
  if (!achievementManager) return;
  try {
    const account = await accountManager.getAccount(accountId);
    if (!account) return;
    const stats = account.stats || {};
    const activityInfo = accountManager.normalizeActivity(account.account?.activity || {});
    const activity = activityInfo.activity || {};
    const gameTypeStats = buildGameTypeStats(account.games, null, saveRecord);
    const playedGameTypes = account.games
      ? Object.keys(account.games).filter((k) => (account.games[k].totalGames || 0) > 0).length
      : 0;
    const unlocked = await achievementManager.checkAchievements(accountId, {
      ...stats,
      ...(stats.flags || {}),
      ...activity,
      inGame: true,
      level: account.account?.profile?.level || 1,
      streak: gameTypeStats.bestStreak,
      maxStreak: gameTypeStats.bestMaxStreak,
      allGameTypes: playedGameTypes >= 3,
      singleGameType: playedGameTypes === 1 && (stats.totalGames || 0) > 1,
      wins: stats.totalWins || 0,
      losses: stats.totalLosses || 0,
      draws: stats.totalDraws || 0,
      badges: stats.badges || 0,
      games: account.games,
      ...gameTypeStats,
      timestamp: Date.now(),
    });
    if (unlocked.length > 0) {
      const socket = userManager.getSocketByAccountId?.(accountId);
      if (socket && socket.connected) {
        socket.emit('achievements_unlocked', { achievements: unlocked });
      }
      await userManager.syncAccountData(accountId, io).catch(() => {});
    }
  } catch (err) {
    logger.warn('刷怪肉鸽成就检查失败', { accountId, error: err.message });
  }
}

/**
 * 过滤消消乐局内暂存：丢掉过期与结构不完整的，只留下发得出去的
 *
 * 暂存由客户端生成，服务端不解析内容（棋盘快照与玩法强耦合，解释它等于在服务端
 * 再实现一遍引擎），只做三件事：形状检查、过期丢弃、体积上限——见 match3_save_session
 */
function pruneMatch3Sessions(sessions) {
  const { maxAgeMs, variants } = config.match3Session;
  const now = Date.now();
  const out = {};
  for (const variant of variants) {
    const session = sessions?.[variant];
    if (!session || typeof session !== 'object') continue;
    if (!Number.isFinite(session.ts) || now - session.ts > maxAgeMs) continue;
    out[variant] = session;
  }
  return out;
}

// 主命名空间
io.on('connection', (socket) => {
  logger.connectEvent(socket.id, { ip: socket.handshake.address });
  const snakeGames = io.snakeGames;

  // 斗地主事件（ddz_*）
  douDiZhuManager.attachSocket(socket);

  // 维护模式检查（返回true表示被拦截）
  function checkMaintenance(actionType = 'game') {
    if (!config.system.maintenanceEnabled) return false;
    // 管理员不受限制
    if (adminManager.isAdmin(socket)) return false;

    // 根据actionType检查是否该操作被阻止
    let isBlocked = false;
    switch (actionType) {
      case 'game':
      case 'match':
      case 'challenge':
      case 'ai_game':
      case 'spectate':
        isBlocked = config.system.maintenanceBlockNewGames !== false;
        break;
      case 'chat':
        isBlocked = config.system.maintenanceBlockChat === true;
        break;
      case 'shop':
      case 'purchase':
        isBlocked = config.system.maintenanceBlockShop !== false;
        break;
      case 'mail':
      case 'email':
        isBlocked = config.system.maintenanceBlockMail !== false;
        break;
      case 'register':
      case 'signup':
        isBlocked = config.system.maintenanceBlockRegister !== false;
        break;
      case 'profile':
      case 'update_profile':
        isBlocked = config.system.maintenanceBlockProfile === true;
        break;
      default:
        isBlocked = true;
    }

    if (!isBlocked) return false;

    socket.emit('maintenance_blocked', {
      message: config.system.maintenanceMessage || '系统维护中，请稍后再试',
      blockedAction: actionType,
      endTime: config.system.maintenanceEndTime || 0
    });
    return true;
  }

  // 获取当前登录用户信息的辅助函数
  function getSocketUser() {
    const session = userManager.getUserBySocketId(socket.id);
    if (!session || !session.accountId) return null;
    return {
      userId: session.accountId,
      username: session.nickname || session.accountData?.account?.nickname || session.accountData?.account?.username || ''
    };
  }

  // Socket 事件全量追踪日志（排除高频噪音事件）
  const TRACE_EXCLUDE_EVENTS = new Set([
    'snake_update', 'snake_food_update', 'user_status',
    'disconnect', 'error'
  ]);

  async function logSocketEvent(eventName, data, extraDetails = {}) {
    if (TRACE_EXCLUDE_EVENTS.has(eventName)) return;
    const user = getSocketUser();
    if (!user) return;
    try {
      await operationLogger.logSocketEvent(user.userId, user.username, eventName, data, extraDetails);
    } catch (err) {
      // 静默失败，不影响主流程
    }
  }

  // 构建"进行中对局"快照（重连恢复 / 主动查询 get_current_game 共用）
  function buildGameReconnectSnapshot(userSession) {
    if (!userSession || !userSession.accountId) return null;
    if (userSession.game === 'ai') {
      const aiGame = gameManager.aiGames.get(userSession.accountId);
      if (!aiGame || aiGame.status !== 'playing') return null;
      return {
        mode: 'ai',
        gameId: aiGame.gameId || userSession.game,
        gameType: aiGame.gameType,
        difficulty: aiGame.difficulty,
        board: aiGame.board,
        currentPlayer: aiGame.currentPlayer,
        moves: aiGame.moves,
        // 围棋重连恢复：附带劫点与连续停手次数，避免客户端在劫点误落子
        ...(aiGame.gameType === 'go'
          ? { ko: aiGame.goKo || null, goPassCount: aiGame.goPassCount || 0 }
          : {}),
        reconnected: true,
      };
    }
    const game = gameManager.games.get(userSession.game);
    if (!game || game.status !== 'playing') return null;
    return {
      mode: 'pvp',
      gameId: game.gameId,
      gameType: game.gameType,
      board: game.board,
      currentPlayer: game.currentPlayer,
      player1: game.player1,
      player2: game.player2,
      player1Nickname: game.player1Nickname,
      player2Nickname: game.player2Nickname,
      moves: game.moves,
      yourTurn: game.currentPlayer === (game.player1 === userSession.accountId ? 1 : 2),
      reconnected: true,
    };
  }

  // 处理客户端连接事件（包含版本号和token）
  socket.on('client_connect', async (data) => {
    logger.info('收到客户端连接请求', {
      socketId: socket.id,
      clientVersion: data?.clientVersion,
      token: data?.token ? 'exists' : 'none'
    });

    // 检查版本兼容性
    const versionCheck = versionManager.checkCompatibility(data?.clientVersion || '1.0.0');
    socket.emit('version_check', versionCheck);

    // 处理用户连接（新的统一连接逻辑）
    const userSession = await userManager.handleUserConnection(socket, data, io);

    if (!userSession) {
      logger.error('用户连接处理失败', { socketId: socket.id });
      return;
    }

    // 客户端携带了 token 但恢复失败（已过期/无效）：明确通知客户端清理登录态并重新登录
    if (data?.token && data.token !== 'none' && !userSession.accountId) {
      socket.emit('session_expired', { message: '登录状态已失效，请重新登录', token: data.token });
      logger.info('客户端Token已失效，已提示重新登录', { socketId: socket.id });
    }

    // 记录本次连接使用的客户端类型（v1 / v2）
    recordSessionClient(socket, userSession, data);

    // 如果是已登录的账号，发送登录结果
    if (userSession.accountId && userSession.accountData && userSession.accountData.account?.type !== 'anonymous') {
      const account = userSession.accountData;
      const permissions = config.permissions[account.account?.type] || config.permissions.registered;

      const result = {
        success: true,
        message: '自动登录成功',
        data: {
          account: account,
          permissions: permissions,
          token: userSession.token,
          loginType: 'account'
        }
      };

      socket.emit('login_result', result);
      logger.info('自动登录成功', {
        socketId: socket.id,
        accountId: userSession.accountId
      });

      // 记录操作日志：token 自动登录（socket 重连不算一次新的登录）
      if (operationLogger && !userSession.isReconnect) {
        operationLogger.getLogin(
          userSession.accountId,
          account.account?.nickname || account.account?.username || userSession.nickname || '',
          socket.handshake?.address || '',
          { loginType: 'token' }
        );
      }
    }

    // 重连时恢复游戏状态
    if (userSession.accountId && userSession.status === 'playing' && userSession.game) {
      try {
        const snapshot = buildGameReconnectSnapshot(userSession);
        if (snapshot) {
          socket.emit(snapshot.mode === 'ai' ? 'ai_game_start' : 'game_reconnected', snapshot);
          logger.info('重连恢复游戏', { accountId: userSession.accountId, gameId: snapshot.gameId, mode: snapshot.mode });
        } else {
          // 游戏已不存在，重置用户状态（避免卡在 playing 无法匹配）
          userSession.status = 'online';
          userSession.game = null;
          userSession.gameType = null;
        }
      } catch (err) {
        logger.error('重连恢复游戏状态失败', { accountId: userSession.accountId, error: err.message });
      }
    }

    // 发送当前维护状态（如果在维护中）
    if (config.system.maintenanceEnabled) {
      socket.emit('maintenance_notice', {
        enabled: true,
        message: config.system.maintenanceMessage,
        timestamp: Date.now(),
        endTime: config.system.maintenanceEndTime || 0,
        startTime: config.system.maintenanceStartTime,
        durationMinutes: config.system.maintenanceCountdownMinutes,
        blockNewGames: config.system.maintenanceBlockNewGames,
        blockChat: config.system.maintenanceBlockChat,
        blockShop: config.system.maintenanceBlockShop,
        blockMail: config.system.maintenanceBlockMail,
        blockRegister: config.system.maintenanceBlockRegister,
        blockProfile: config.system.maintenanceBlockProfile
      });
    }
  });

  // ========== 登录相关事件 ==========

  // 游客登录
  socket.on('guest_login', async (data) => {
    logger.info('收到游客登录请求', { socketId: socket.id });

    const result = await userManager.handleGuestLogin(socket, data);

    if (result.success) {
      const account = result.data.account;
      const permissions = config.permissions.guest;
      const accountId = result.data.account.account.id;

      socket.emit('login_result', {
        success: true,
        message: '游客登录成功',
        data: {
          account: account,
          permissions: permissions,
          token: result.data.token,
          loginType: 'guest'
        }
      });

      // 记录客户端类型（v1 / v2）
      recordSessionClient(socket, userManager.getUserBySocketId(socket.id), null);

      // 记录操作日志
      if (operationLogger) {
        operationLogger.getLogin(accountId, account.account?.nickname || account.account?.username || '', socket.handshake?.address || '', { loginType: 'guest' });
      }

      // 广播用户上线
      userManager.broadcastUserStatus(accountId, 'online', io);
    } else {
      socket.emit('login_result', result);
    }
  });

  // ========== 账号相关事件 ==========

  // 注册账号
  socket.on('account_register', async (data) => {
    const { username, password, nickname } = data;

    // 获取当前用户会话
    const userSession = userManager.getUserBySocketId(socket.id);
    const guestAccountId = userSession?.accountId;

    logger.info('收到账号注册请求', {
      socketId: socket.id,
      guestAccountId,
      username
    });

    const result = await accountManager.register(username, password, nickname, guestAccountId, getClientIp(socket));

    // 如果注册成功且是游客升级，更新用户会话
    if (result.success && guestAccountId && userSession) {
      // 获取更新后的账号信息
      const updatedAccount = await accountManager.getAccount(guestAccountId);
      if (updatedAccount) {
        userSession.accountData = updatedAccount;
        userSession.nickname = updatedAccount.account?.nickname || userSession.nickname;

        // 发送更新后的用户信息
        socket.emit('user_updated', {
          accountId: guestAccountId,
          nickname: userSession.nickname,
          accountType: 'registered'
        });
      }
    } else if (result.success && !guestAccountId) {
      // 匿名用户直接注册，需要更新会话
      const newAccountId = result.id;
      const sessionToken = accountManager.generateSessionToken(newAccountId);

      // 更新用户会话
      if (userSession) {
        // 删除旧的匿名会话
        userManager.onlineUsers.delete(socket.id);

        // 创建新的账号会话
        userSession.accountId = newAccountId;
        userSession.token = sessionToken;
        userSession.nickname = result.nickname;
        userSession.accountType = 'registered';

        // 获取完整账号数据
        const newAccount = await accountManager.getAccount(newAccountId);
        if (newAccount) {
          userSession.accountData = newAccount;
        }

        // 存储新的会话
        userManager.socketToAccount.set(socket.id, newAccountId);
        userManager.onlineUsers.set(newAccountId, userSession);
        try { socket.join(newAccountId); } catch (e) { /* 忽略房间加入错误 */ }
      }

      // 广播用户上线
      userManager.broadcastUserStatus(newAccountId, 'online', io);
    }

    // 记录客户端类型（v1 / v2）
    if (result.success) {
      recordSessionClient(socket, userSession, null);
    }

    // 记录操作日志（注册成功时）
    if (result.success && operationLogger) {
      const registeredId = guestAccountId || result.id;
      const nickname = result.nickname || userSession?.nickname || '';
      operationLogger.log({
        userId: registeredId,
        username: nickname,
        action: 'register',
        category: 'account',
        targetName: username,
        details: { upgraded: !!guestAccountId }
      });
    }

    socket.emit('account_action_result', {
      action: 'register',
      ...result
    });
  });

  // 账号密码登录
  socket.on('account_login', async (data) => {
    const { username, password } = data || {};
    logger.info('收到账号登录请求', { socketId: socket.id, username });

    const loginKey = getLoginKey(socket, username);
    const lockMinutes = getLoginLockRemaining(loginKey);
    if (lockMinutes > 0) {
      logger.warn('账号登录被限流', { socketId: socket.id, username, lockMinutes });
      socket.emit('login_result', {
        success: false,
        message: `登录失败次数过多，请 ${lockMinutes} 分钟后再试`
      });
      return;
    }

    if (!username || !password) {
      socket.emit('login_result', { success: false, message: '请输入用户名和密码' });
      return;
    }

    const loginIp = getClientIp(socket);
    const loginUa = socket.handshake?.headers?.['user-agent'] || '';
    const loginDevice = resolveDeviceInfo(
      { deviceId: data?.deviceId, deviceName: data?.deviceName, userAgent: loginUa },
      loginUa,
      loginIp
    );
    const result = await accountManager.accountLogin(username, password, loginIp, loginDevice);

    if (result.success) {
      clearLoginFailures(loginKey);
    } else {
      recordLoginFailure(loginKey);
    }

    if (result.success && result.data) {
      // 获取当前用户会话（若 client_connect 尚未完成会话初始化，则直接补建会话，避免登录结果成功但 socket 仍未绑定）
      let userSession = userManager.getUserBySocketId(socket.id);
      const newAccountId = result.data.account.account.id;
      if (!userSession) {
        userSession = {
          accountId: newAccountId,
          socketId: socket.id,
          socket,
          isReconnect: false,
          token: result.data.token,
          deviceId: loginDevice.deviceId,
          nickname: result.data.account.account?.nickname || '未登录',
          accountType: result.data.account.account?.type || 'registered',
          status: 'online',
          game: null,
          gameType: null,
          connectedAt: Date.now(),
          lastActivity: Date.now(),
          accountData: result.data.account,
          ip: socket.handshake?.address || '',
          userAgent: socket.handshake?.headers?.['user-agent'],
          warningSent: false
        };
        userManager.socketToAccount.set(socket.id, newAccountId);
        userManager.onlineUsers.set(newAccountId, userSession);
        try { socket.join(newAccountId); } catch (e) { /* 忽略房间加入错误 */ }
      }
      if (userSession) {
        // 更新用户会话为登录账号
        userSession.accountData = result.data.account;
        userSession.token = result.data.token;
        userSession.deviceId = loginDevice.deviceId;
        userSession.nickname = result.data.account.account?.nickname || userSession.nickname;
        userSession.accountType = result.data.account.account?.type || userSession.accountType || 'registered';

        // 更新会话映射
        const oldAccountId = userSession.accountId;

        if (oldAccountId !== newAccountId) {
          userManager.socketToAccount.set(socket.id, newAccountId);
          // 删除匿名会话条目（key 为 socket.id）和旧账号条目
          userManager.onlineUsers.delete(socket.id);
          userManager.onlineUsers.delete(oldAccountId);
          userManager.onlineUsers.set(newAccountId, userSession);
          userSession.accountId = newAccountId;
          try { socket.join(newAccountId); } catch (e) { /* 忽略房间加入错误 */ }
        }

        // 刷新在线用户列表给此客户端（清除旧的匿名条目）
        userManager.sendOnlineUsers(socket);

        // 广播用户上线
        userManager.broadcastUserStatus(newAccountId, 'online', io);

        // 检查回归玩家成就（标记取自本次登录的计算结果，不是账号里的旧值）
        if (achievementManager) {
          const activity = result.data.activity || {};
          if (activity.returnPlayer || activity.longReturnPlayer) {
            await achievementManager.checkAchievements(newAccountId, {
              returnPlayer: !!activity.returnPlayer,
              longReturnPlayer: !!activity.longReturnPlayer
            });
          }
        }

        // 记录操作日志
        if (operationLogger) {
          operationLogger.getLogin(newAccountId, userSession?.nickname || username, socket.handshake?.address || '', { loginType: 'password' });
        }

        logger.info('账号登录成功', {
          socketId: socket.id,
          accountId: newAccountId,
          username
        });

        // 记录客户端类型（v1 / v2）
        recordSessionClient(socket, userSession, null);
      }
    }

    socket.emit('login_result', result);
  });

  // 游客登录（已弃用，现在自动处理）
  socket.on('guest_login', async () => {
    logger.warn('收到已弃用的guest_login事件', { socketId: socket.id });

    const userSession = userManager.getUserBySocketId(socket.id);
    if (userSession && userSession.accountData) {
      const account = userSession.accountData;
      const permissions = config.permissions[account.account?.type] || config.permissions.guest;

      // 记录操作日志
      if (operationLogger) {
        operationLogger.getLogin(userSession.accountId, userSession.nickname || '', socket.handshake?.address || '', { loginType: 'guest' });
      }

      const result = {
        success: true,
        message: '游客登录成功',
        data: {
          account: account,
          permissions: permissions,
          token: userSession.token,
          loginType: 'guest'
        }
      };

      socket.emit('login_result', result);
    } else {
      socket.emit('login_result', {
        success: false,
        message: '游客登录失败，请重新连接'
      });
    }
  });

  // 更新账号资料
  socket.on('account_update_profile', async (data) => {
    const userSession = userManager.getUserBySocketId(socket.id);
    if (!userSession) {
      socket.emit('account_action_result', {
        action: 'update_profile',
        success: false,
        message: '用户未登录'
      });
      return;
    }

    const { nickname, profile, privacy, shortcuts } = data;
    // 更新前的快照，用于比对出真正发生变化的字段（客户端常回传整份 profile）
    const before = userSession.accountData?.account || {};
    const result = await accountManager.updateProfile(userSession.accountId, { nickname, profile, privacy, shortcuts });

    if (result.success) {
      const account = await accountManager.getAccount(userSession.accountId);
      result.account = account;

      // 更新用户会话
      if (account) {
        userSession.accountData = account;
        userSession.nickname = account.account?.nickname || userSession.nickname;
      }

      // 记录操作日志：只记录真正变化的字段，避免出现无意义的空记录
      if (operationLogger) {
        const fields = [];
        if (nickname && nickname !== before.nickname) fields.push('nickname');
        if (profile && typeof profile === 'object') {
          for (const [k, v] of Object.entries(profile)) {
            if (v !== before.profile?.[k]) fields.push(`profile.${k}`);
          }
        }
        if (privacy && typeof privacy === 'object') {
          for (const [k, v] of Object.entries(privacy)) {
            if (v !== before.privacy?.[k]) fields.push(`privacy.${k}`);
          }
        }
        if (shortcuts && typeof shortcuts === 'object') {
          // 快捷键整份替换，只记一次「有变化」
          if (JSON.stringify(shortcuts) !== JSON.stringify(before.shortcuts || {})) fields.push('shortcuts');
        }

        if (fields.length > 0) {
          operationLogger.log({
            userId: userSession.accountId,
            username: userSession.nickname || '',
            action: 'profile_update',
            category: 'account',
            targetName: nickname || '',
            ip: socket.handshake?.address || '',
            details: {
              fields,
              nickname: nickname || undefined,
              profile: profile && typeof profile === 'object' ? profile : undefined,
              privacy: privacy && typeof privacy === 'object' ? privacy : undefined,
              shortcuts: shortcuts && typeof shortcuts === 'object' ? shortcuts : undefined
            }
          });
        }
      }
    }

    socket.emit('account_action_result', {
      action: 'update_profile',
      ...result
    });
  });

  // 修改密码
  socket.on('account_change_password', async (data) => {
    const userSession = userManager.getUserBySocketId(socket.id);
    if (!userSession) {
      socket.emit('account_action_result', {
        action: 'change_password',
        success: false,
        message: '用户未登录'
      });
      return;
    }

    const { oldPassword, newPassword } = data;
    const result = await accountManager.changePassword(userSession.accountId, oldPassword, newPassword);

    // 记录操作日志
    if (result.success && operationLogger) {
      operationLogger.log({
        userId: userSession.accountId,
        username: userSession.nickname || '',
        action: 'password_change',
        category: 'account',
        ip: socket.handshake?.address || ''
      });
    }

    socket.emit('account_action_result', {
      action: 'change_password',
      ...result
    });
  });

  // 设置密码（用于没有密码的账号首次设置密码）
  socket.on('account_set_password', async (data) => {
    const userSession = userManager.getUserBySocketId(socket.id);
    if (!userSession) {
      socket.emit('account_action_result', {
        action: 'set_password',
        success: false,
        message: '用户未登录'
      });
      return;
    }

    const { password } = data;
    const result = await accountManager.setPassword(userSession.accountId, password);

    // 记录操作日志
    if (result.success && operationLogger) {
      operationLogger.log({
        userId: userSession.accountId,
        username: userSession.nickname || '',
        action: 'password_set',
        category: 'account',
        ip: socket.handshake?.address || ''
      });
    }

    socket.emit('account_action_result', {
      action: 'set_password',
      ...result
    });
  });

  // 升级为管理员
  socket.on('admin_upgrade_account', async (data) => {
    const { accountId, upgradeKey } = data;

    logger.info('收到升级为管理员请求', {
      socketId: socket.id,
      accountId
    });

    const result = await adminManager.upgradeWithKey(accountId, upgradeKey);

    // 记录操作日志（提权属敏感操作）
    if (result && result.success && operationLogger) {
      const userSession = userManager.getUserBySocketId(socket.id);
      operationLogger.log({
        userId: accountId,
        username: userSession?.nickname || '',
        action: 'admin_upgrade',
        category: 'account',
        targetId: accountId,
        ip: socket.handshake?.address || ''
      });
    }

    socket.emit('admin_upgrade_result', result);
  });

  // 重置密码（找回密码）
  socket.on('account_reset_password', async (data) => {
    const { username, password } = data;
    const result = await accountManager.resetPassword(username, password);

    // 记录操作日志（找回密码属敏感操作）
    if (result.success && operationLogger) {
      operationLogger.log({
        userId: result.accountId || result.id || '',
        username: result.nickname || username || '',
        action: 'password_reset',
        category: 'account',
        targetName: username || '',
        ip: socket.handshake?.address || ''
      });
    }

    socket.emit('account_action_result', {
      action: 'reset_password',
      ...result
    });
  });

  // 退出登录（客户端主动登出，与断线重连区分）
  socket.on('logout', async () => {
    const userSession = userManager.getUserBySocketId(socket.id);
    if (!userSession || !userSession.accountId) {
      socket.emit('logout_result', { success: true });
      return;
    }

    // 与断线一致地处理进行中的匹配/对局（此时会话还在）
    gameManager.handleUserDisconnect(socket.id, io);
    await userManager.handleUserLogout(userSession.accountId, io);

    socket.emit('logout_result', { success: true });
  });

  // 通过token获取账号信息
  socket.on('get_account_by_token', async (data) => {
    const { token } = data;
    const tokenUa = socket.handshake?.headers?.['user-agent'] || '';
    const tokenIp = getClientIp(socket);
    const tokenDevice = resolveDeviceInfo(
      { deviceId: data?.deviceId, deviceName: data?.deviceName, userAgent: tokenUa },
      tokenUa,
      tokenIp
    );
    const result = await accountManager.getAccountByToken(token, tokenIp, tokenDevice);

    // 创建用户会话，确保后续操作（如转正）能拿到 accountId
    if (result.success && result.data) {
      const accountId = result.data.account?.account?.id || result.data.account?.id;
      if (accountId) {
        const tokenDeviceId = sessionTokenUtil.parseSessionToken(token)?.deviceId || tokenDevice.deviceId;
        let userSession = userManager.getUserBySocketId(socket.id);
        if (!userSession) {
          userSession = {
            socket: socket,
            socketId: socket.id,
            accountId: accountId,
            token: token,
            deviceId: tokenDeviceId,
            nickname: result.data.account?.account?.nickname || result.data.account?.nickname || '玩家',
            accountType: result.data.account?.account?.type || 'guest',
            accountData: result.data,
            loginTime: Date.now()
          };
          userManager.socketToAccount.set(socket.id, accountId);
          userManager.onlineUsers.set(accountId, userSession);
          try { socket.join(accountId); } catch (e) { /* 忽略房间加入错误 */ }

          // 记录操作日志：此处新建会话说明本次是 token 登录（client_connect 未抢先建会话）
          if (operationLogger) {
            operationLogger.getLogin(accountId, userSession.nickname || '', socket.handshake?.address || '', { loginType: 'token' });
          }
        } else {
          userSession.accountData = result.data;
          userSession.token = token;
          userSession.deviceId = tokenDeviceId;
          userSession.accountId = accountId;
          userManager.socketToAccount.set(socket.id, accountId);
          userManager.onlineUsers.set(accountId, userSession);
          try { socket.join(accountId); } catch (e) { /* 忽略房间加入错误 */ }
        }
      }
    }

    socket.emit('account_info', result);
  });

  // ========== 星钻货币系统 Socket 事件 ==========

  // 获取星钻信息
  socket.on('get_currency', async (data) => {
    const userSession = userManager.getUserBySocketId(socket.id);
    if (userSession && userSession.accountId) {
      const result = await accountManager.getCurrency(userSession.accountId);
      socket.emit('currency_info', result);
    }
  });

  // 获取星钻交易记录
  socket.on('get_currency_transactions', async (data) => {
    const userSession = userManager.getUserBySocketId(socket.id);
    if (userSession && userSession.accountId) {
      const limit = data?.limit || 50;
      const result = await accountManager.getCurrencyTransactions(userSession.accountId, limit);
      socket.emit('currency_transactions', result);
    }
  });

  // 获取等级奖励
  socket.on('get_level_rewards', async (data) => {
    const userSession = userManager.getUserBySocketId(socket.id);
    if (userSession && userSession.accountId) {
      const result = await accountManager.getAvailableLevelRewards(userSession.accountId);
      socket.emit('level_rewards', result);
    }
  });

  // 领取等级奖励
  socket.on('claim_level_rewards', async (data) => {
    const userSession = userManager.getUserBySocketId(socket.id);
    if (userSession && userSession.accountId) {
      const result = await accountManager.checkLevelRewards(userSession.accountId);
      socket.emit('level_rewards_claimed', result);
      // 通知客户端账号信息已更新
      if (result.success && result.rewards.length > 0) {
        const updatedAccount = await accountManager.getAccount(userSession.accountId);
        socket.emit('account_updated', { account: updatedAccount });
      }
    }
  });

  // ========== 用户相关事件 ==========

  // 更新用户状态
  socket.on('user_status', (data) => {
    const userSession = userManager.getUserBySocketId(socket.id);
    if (userSession && userSession.accountId && data.status === 'online') {
      userManager.updateUserStatus(userSession.accountId, 'online', data.game);
      userManager.broadcastUserStatus(userSession.accountId, 'online', io);
    }
  });

  // 活跃续期：单机/本地判定的玩法（消消乐、AI 对战等）长时间不产生其它事件，
  // 客户端在对局中定时上报，避免被「长时间无操作」判定误踢，导致对局结算上报丢失
  socket.on('user_activity', () => {
    const userSession = userManager.getUserBySocketId(socket.id);
    if (!userSession) return;
    // 登录用户以 accountId 为会话键，匿名用户以 socket.id 为会话键
    userManager.updateUserActivity(userSession.accountId || socket.id);
  });

  // 获取排行榜
  socket.on('get_leaderboard', async (data) => {
    const limit = data?.limit || 20;
    const gameType = data?.gameType || null;
    const leaderboard = await userManager.getLeaderboard(limit, gameType);
    socket.emit('leaderboard', { leaderboard });
  });

  // 获取当前玩家自己的排名（不在前20时显示）
  socket.on('get_my_rank', async (data) => {
    const userSession = userManager.getUserBySocketId(socket.id);
    if (!userSession || !userSession.accountId) {
      socket.emit('my_rank', { inTopList: true });
      return;
    }
    const gameType = data?.gameType || 'all';
    // 获取完整榜单（不限量）来判断排名
    const fullLeaderboard = await userManager.getLeaderboard(1000, gameType);
    const myIdx = fullLeaderboard.findIndex(p => p.id === userSession.accountId);
    if (myIdx === -1) {
      socket.emit('my_rank', { inTopList: true });
      return;
    }
    const myRank = myIdx + 1;
    const inTopList = myRank <= 20;
    if (inTopList) {
      socket.emit('my_rank', { inTopList: true });
    } else {
      socket.emit('my_rank', {
        inTopList: false,
        player: fullLeaderboard[myIdx]
      });
    }
  });

  // ========== 反馈相关事件 ==========

  // 获取反馈列表
  socket.on('get_feedbacks', async () => {
    const feedbacks = await feedbackManager.getFeedbackList();
    socket.emit('feedbacks_list', { feedbacks });
  });

  // 提交反馈
  socket.on('submit_feedback', async (data) => {
    const userSession = userManager.getUserBySocketId(socket.id);
    if (!userSession || !userSession.accountId) {
      socket.emit('error', { message: '请先登录' });
      return;
    }

    const result = await feedbackManager.submitFeedback(
      userSession.accountId,
      userSession.nickname,
      data.type,
      data.title,
      data.content
    );

    if (result.success) {
      socket.emit('feedback_submitted', { feedback: result.feedback });
      // 广播给所有用户更新反馈列表
      const allFeedbacks = await feedbackManager.getFeedbackList();
      io.emit('feedbacks_list', { feedbacks: allFeedbacks });
    } else {
      socket.emit('error', { message: result.message });
    }
  });

  // 投票
  socket.on('vote_feedback', async (data) => {
    const userSession = userManager.getUserBySocketId(socket.id);
    if (!userSession || !userSession.accountId) {
      socket.emit('error', { message: '请先登录' });
      return;
    }

    const result = await feedbackManager.voteFeedback(
      data.feedbackId,
      userSession.accountId,
      data.voteType || 'up'
    );

    if (result.success) {
      socket.emit('feedback_voted', { feedback: result.feedback });
      // 广播给所有用户更新反馈列表
      const allFeedbacks = await feedbackManager.getFeedbackList();
      io.emit('feedbacks_list', { feedbacks: allFeedbacks });
    } else {
      socket.emit('error', { message: result.message });
    }
  });

  // 添加评论
  socket.on('add_comment', async (data) => {
    const userSession = userManager.getUserBySocketId(socket.id);
    if (!userSession || !userSession.accountId) {
      socket.emit('error', { message: '请先登录' });
      return;
    }

    const result = await feedbackManager.addComment(
      data.feedbackId,
      userSession.accountId,
      data.content
    );

    if (result.success) {
      socket.emit('comment_added', { feedback: result.feedback });
      // 广播给所有用户更新反馈列表
      const allFeedbacks = await feedbackManager.getFeedbackList();
      io.emit('feedbacks_list', { feedbacks: allFeedbacks });
    } else {
      socket.emit('error', { message: result.message });
    }
  });

  // 楼中楼回复
  socket.on('reply_comment', async (data) => {
    const userSession = userManager.getUserBySocketId(socket.id);
    if (!userSession || !userSession.accountId) {
      socket.emit('error', { message: '请先登录' });
      return;
    }
    const result = await feedbackManager.replyComment(data.feedbackId, data.commentId, userSession.accountId, data.content);
    if (result.success) {
      const allFeedbacks = await feedbackManager.getFeedbackList();
      io.emit('feedbacks_list', { feedbacks: allFeedbacks });
    } else {
      socket.emit('error', { message: result.message });
    }
  });

  // 评论点赞
  socket.on('like_comment', async (data) => {
    const userSession = userManager.getUserBySocketId(socket.id);
    if (!userSession || !userSession.accountId) {
      socket.emit('error', { message: '请先登录' });
      return;
    }
    const result = await feedbackManager.likeComment(data.feedbackId, data.commentId, userSession.accountId);
    if (result.success) {
      const allFeedbacks = await feedbackManager.getFeedbackList();
      io.emit('feedbacks_list', { feedbacks: allFeedbacks });
    } else {
      socket.emit('error', { message: result.message });
    }
  });

  // 删除评论
  socket.on('delete_comment', async (data) => {
    const userSession = userManager.getUserBySocketId(socket.id);
    if (!userSession || !userSession.accountId) {
      socket.emit('error', { message: '请先登录' });
      return;
    }
    const result = await feedbackManager.deleteComment(data.feedbackId, data.commentId, userSession.accountId);
    if (result.success) {
      const allFeedbacks = await feedbackManager.getFeedbackList();
      io.emit('feedbacks_list', { feedbacks: allFeedbacks });
    } else {
      socket.emit('error', { message: result.message });
    }
  });

  // 获取成就列表
  socket.on('get_achievements', async (data) => {
    const userSession = userManager.getUserBySocketId(socket.id);
    if (userSession && userSession.accountId) {
      const account = await accountManager.getAccount(userSession.accountId);
      if (!account) return;

      const stats = account?.stats || {};
      // 展示前先归一化，跨天/周/月后周期成就不再显示旧进度
      const activity = accountManager.normalizeActivity(account?.account?.activity || {}).activity;
      const level = account?.account?.profile?.level || 1;

      // 聚合所有游戏类型的统计（胜利 / 最高分 / 消消乐各玩法进度），供 game_type 类成就使用
      // 肉鸽通关 / Boss 数在独立养成存档里，单独取一次（读缓存文件，开销与拉星表同级）
      const rogueMeta = await accountManager.getMatch3Rogue(userSession.accountId);
      const survivorSave = await dataStore.readOne('survivorSaves', userSession.accountId);
      const gameTypeStats = buildGameTypeStats(
        account?.games,
        rogueMeta ? { match3: rogueMeta } : null,
        survivorSave,
      );

      // 兼容新旧成就格式：统一转为纯ID数组
      const rawAchievements = account?.achievements || [];
      const userAchievementIds = Array.isArray(rawAchievements)
        ? (rawAchievements.length > 0 && typeof rawAchievements[0] === 'object'
          ? rawAchievements.map(a => a.id)
          : rawAchievements.slice())
        : [];

      const categories = achievementManager.getAchievementsByCategory({
        ...stats,
        ...(stats.flags || {}),       // 展开 flags：firstGame, nightGame 等
        ...activity,                   // activity 字段：chatMessages, dailyGames, weeklyGames, monthlyGames
        level,
        streak: gameTypeStats.bestStreak,     // 当前连胜
        maxStreak: gameTypeStats.bestMaxStreak, // 历史最大连胜
        achievementCount: userAchievementIds.length,
        badges: stats.badges || 0,
        wins: stats.totalWins || 0,
        losses: stats.totalLosses || 0,
        draws: stats.totalDraws || 0,
        ...gameTypeStats,
      });

      // 为每个成就添加解锁状态
      Object.values(categories).forEach(category => {
        category.achievements.forEach(achievement => {
          achievement.isUnlocked = userAchievementIds.includes(achievement.id);
        });
      });

      const totalAchievements = achievementManager.achievements.length;
      socket.emit('achievements_list', { categories, userAchievements: userAchievementIds, totalAchievements });
    }
  });

  // 获取游戏历史
  socket.on('get_game_history', async (data) => {
    const userSession = userManager.getUserBySocketId(socket.id);
    if (userSession && userSession.accountId) {
      const limit = data?.limit || 10;
      const history = await gameManager.getGameHistory(userSession.accountId, limit);
      socket.emit('game_history', { history });
    }
  });

  // 获取游戏回放
  socket.on('get_game_replay', async (data) => {
    const { gameId } = data;
    if (!gameId) {
      socket.emit('error', { message: '缺少游戏ID' });
      return;
    }

    const replay = await gameManager.getGameReplay(gameId);
    if (replay) {
      socket.emit('game_replay', { replay });
    } else {
      socket.emit('error', { message: '未找到该游戏记录' });
    }
  });

  // ========== 匹配相关事件 ==========

  // 匹配请求
  socket.on('match_request', (data) => {
    if (checkMaintenance()) return;
    const userSession = userManager.getUserBySocketId(socket.id);
    if (!userSession || !userSession.accountId) {
      socket.emit('error', { message: '请先登录' });
      return;
    }

    const gameType = data?.game;
    if (!gameType) {
      socket.emit('error', { message: '请选择游戏类型' });
      return;
    }

    const success = gameManager.handleMatchRequest(socket.id, gameType, io);
    if (!success) {
      socket.emit('error', { message: '无法开始匹配' });
    }
  });

  // 挑战请求
  socket.on('challenge_request', (data) => {
    if (checkMaintenance()) return;
    const userSession = userManager.getUserBySocketId(socket.id);
    if (!userSession || !userSession.accountId) {
      socket.emit('error', { message: '请先登录' });
      return;
    }
    gameManager.handleChallengeRequest(socket.id, data, io);
  });

  // 挑战响应
  socket.on('challenge_response', (data) => {
    gameManager.handleChallengeResponse(socket.id, data, io);
  });

  // 取消匹配
  socket.on('cancel_match', () => {
    gameManager.handleCancelMatch(socket.id, io);
  });

  // ========== 游戏相关事件 ==========

  // 游戏移动
  socket.on('move', async (data) => {
    const success = await gameManager.handleMove(socket.id, data, io);
    if (!success) {
      socket.emit('error', { message: '无效的移动' });
    }
  });

  // 游戏重置请求
  socket.on('reset', (data) => {
    gameManager.handleReset(socket.id, data, io);
  });

  // 游戏重置确认
  socket.on('reset_confirm', (data) => {
    const requestId = data ? data.requestId : null;
    gameManager.handleResetConfirm(socket.id, io, requestId);
  });

  // 游戏重置拒绝
  socket.on('reset_reject', (data) => {
    const requestId = data ? data.requestId : null;
    gameManager.handleResetReject(socket.id, io, requestId);
  });

  // 游戏结果
  socket.on('game_result', async (data) => {
    const success = await gameManager.handleGameResult(socket.id, data, io);
    if (!success) {
      socket.emit('error', { message: '无效的游戏结果' });
    }
  });

  // ========== 游戏内道具使用事件 ==========

  // 游戏内使用道具（悔棋卡/提示卡）
  socket.on('game_use_item', async (data) => {
    const user = userManager.getUserBySocketId(socket.id);
    if (!user || !user.accountId) {
      socket.emit('error', { message: '用户未登录' });
      return;
    }
    const { itemId } = data;
    if (!itemId) {
      socket.emit('error', { message: '参数错误' });
      return;
    }
    const result = await accountManager.useItem(user.accountId, itemId, 1);
    if (result.success) {
      const invResult = await accountManager.getInventory(user.accountId);
      const inv = invResult?.inventory || {};
      socket.emit('game_item_used', {
        success: true,
        itemId,
        undoCount: inv.undoCount || 0,
        hintCount: inv.hintCount || 0,
        items: inv.items || {}
      });
    } else {
      socket.emit('game_item_used', {
        success: false,
        itemId,
        message: result.message || '使用道具失败'
      });
    }
  });

  // ========== 悔棋相关事件 ==========

  // 请求悔棋
  socket.on('undo_request', () => {
    const user = userManager.getUserBySocketId(socket.id);
    if (!user) {
      socket.emit('error', { message: '用户不存在' });
      return;
    }
    gameManager.handleUndoRequest(socket.id, io);
  });

  // 回应悔棋请求（同意或拒绝）
  socket.on('undo_response', (data) => {
    const user = userManager.getUserBySocketId(socket.id);
    if (!user) {
      socket.emit('error', { message: '用户不存在' });
      return;
    }
    const { accepted } = data;
    gameManager.handleUndoResponse(socket.id, accepted, io);
  });

  // ========== 提示卡相关事件 ==========

  // 请求提示
  socket.on('request_hint', async () => {
    const user = userManager.getUserBySocketId(socket.id);
    if (!user) {
      socket.emit('error', { message: '用户不存在' });
      return;
    }
    await gameManager.handleHintRequest(socket.id, io);
  });

  // ========== AI对战相关事件 ==========

  // 开始AI对战
  socket.on('ai_game_start', (data) => {
    if (checkMaintenance()) return;
    const user = userManager.getUserBySocketId(socket.id);
    if (!user) {
      socket.emit('error', { message: '用户不存在' });
      return;
    }

    const { gameType, difficulty } = data;

    const success = gameManager.createAIGame(user.accountId, gameType, difficulty, io);
    if (!success) {
      socket.emit('error', { message: '创建AI对战失败' });
    }
  });

  // AI对战移动（data.pass 表示围棋停一手）
  socket.on('ai_move', async (data) => {
    const user = userManager.getUserBySocketId(socket.id);
    if (!user) {
      socket.emit('error', { message: '用户不存在' });
      return;
    }

    if (data && data.pass) {
      const ok = await gameManager.handleAIPass(user.accountId, io);
      if (!ok) socket.emit('error', { message: '停一手失败' });
      return;
    }

    const position = data ? data.position : null;

    const success = await gameManager.handleAIMove(user.accountId, position, io);
    if (!success) {
      socket.emit('error', { message: 'AI对战移动失败' });
    }
  });

  // AI游戏结果
  socket.on('ai_game_result', async (data) => {
    const user = userManager.getUserBySocketId(socket.id);
    if (!user) {
      socket.emit('error', { message: '用户不存在' });
      return;
    }

    const { result, gameType, difficulty, duration } = data;
    const isWin = result === 'win';
    const isAI = true;

    try {
      // 结束AI游戏并保存记录（如果游戏还在进行中）
      await gameManager.endAIGame(user.accountId, result, io);

      // 注意：endAIGame内部已经处理了用户统计更新

      logger.info('AI游戏结束', {
        accountId: user.accountId,
        result,
        gameType,
        difficulty
      });

    } catch (err) {
      logger.error('处理AI游戏结果失败', { error: err.message });
    }
  });

  // 返回大厅
  socket.on('return_lobby', () => {
    gameManager.handleReturnLobby(socket.id, io);
  });

  // 客户端主动查询当前进行中的对局（战局内刷新后恢复对局用）
  socket.on('get_current_game', () => {
    const userSession = userManager.getUserBySocketId(socket.id);
    const snapshot = buildGameReconnectSnapshot(userSession);
    socket.emit('current_game', snapshot);
  });

  // 放弃恢复当前对局：结束对局并复位用户状态，解除"无法匹配"的卡死状态
  socket.on('discard_current_game', () => {
    const success = gameManager.handleReturnLobby(socket.id, io, '放弃恢复对局');
    socket.emit('discard_game_result', {
      success,
      message: success ? '已放弃对局，状态已恢复' : '放弃对局失败',
    });
  });

  // ========== 贪吃蛇游戏相关事件 ==========

  // 贪吃蛇游戏更新
  socket.on('snake_update', (data) => {
    const user = userManager.getUserBySocketId(socket.id);
    if (!user) return;

    const { matchId, playerId, snake, direction, score } = data;

    try {
      // 获取游戏
      let game = snakeGames.get(matchId);
      if (!game) {
        game = {
          matchId,
          player1: null,
          player2: null,
          player1Snake: null,
          player2Snake: null,
          player1Score: 0,
          player2Score: 0,
          foods: data.foods || [],
          gameTimeLeft: 120,
          startTime: Date.now()
        };
        snakeGames.set(matchId, game);
      }

      // 更新玩家数据
      let isNewPlayer = false;

      // 确保playerId是字符串类型
      const stringPlayerId = String(playerId);
      const gamePlayer1 = game.player1 !== null ? String(game.player1) : null;
      const gamePlayer2 = game.player2 !== null ? String(game.player2) : null;

      if (gamePlayer1 === null) {
        game.player1 = stringPlayerId;
        game.player1Snake = snake;
        game.player1Score = score;
        game.foods = data.foods || game.foods;
        game.gameTimeLeft = data.gameTimeLeft !== undefined ? data.gameTimeLeft : game.gameTimeLeft;
        isNewPlayer = true;
      } else if (gamePlayer1 === stringPlayerId) {
        game.player1Snake = snake;
        game.player1Score = score;
        game.foods = data.foods || game.foods;
        game.gameTimeLeft = data.gameTimeLeft !== undefined ? data.gameTimeLeft : game.gameTimeLeft;
      }

      if (gamePlayer2 === null && stringPlayerId !== gamePlayer1) {
        game.player2 = stringPlayerId;
        game.player2Snake = snake;
        game.player2Score = score;
        game.foods = data.foods || game.foods;
        game.gameTimeLeft = data.gameTimeLeft !== undefined ? data.gameTimeLeft : game.gameTimeLeft;
        isNewPlayer = true;
      } else if (gamePlayer2 === stringPlayerId) {
        game.player2Snake = snake;
        game.player2Score = score;
        game.foods = data.foods || game.foods;
        game.gameTimeLeft = data.gameTimeLeft !== undefined ? data.gameTimeLeft : game.gameTimeLeft;
      }

      // 如果是新玩家加入，同步双方状态
      if (isNewPlayer && game.player1 && game.player2) {
        // 通知玩家1关于玩家2的状态
        const player1User = userManager.getUserByAccountId(game.player1);
        if (player1User && player1User.socketId) {
          const player1Socket = io.sockets.sockets.get(player1User.socketId);
          if (player1Socket) {
            player1Socket.emit('snake_opponent_update', {
              snake: game.player2Snake,
              score: game.player2Score,
              foods: game.foods,
              gameTimeLeft: game.gameTimeLeft
            });
          }
        }

        // 通知玩家2关于玩家1的状态
        const player2User = userManager.getUserByAccountId(game.player2);
        if (player2User && player2User.socketId) {
          const player2Socket = io.sockets.sockets.get(player2User.socketId);
          if (player2Socket) {
            player2Socket.emit('snake_opponent_update', {
              snake: game.player1Snake,
              score: game.player1Score,
              foods: game.foods,
              gameTimeLeft: game.gameTimeLeft
            });
          }
        }
      }

      // 转发更新给对手
      const opponentId = String(game.player1) === String(playerId) ? game.player2 : game.player1;

      if (opponentId) {
        try {
          // 直接通过userManager查找对手socket并发送更新
          const opponentUser = userManager.getUserByAccountId(opponentId);
          if (opponentUser && opponentUser.socketId) {
            const opponentSocket = io.sockets.sockets.get(opponentUser.socketId);
            if (opponentSocket) {
              const opponentSnake = String(game.player1) === String(opponentId) ? game.player1Snake : game.player2Snake;
              const opponentScore = String(game.player1) === String(opponentId) ? game.player1Score : game.player2Score;

              opponentSocket.emit('snake_opponent_update', {
                snake: snake,
                score: score,
                foods: game.foods,
                gameTimeLeft: game.gameTimeLeft,
                opponentSnake: opponentSnake,
                opponentScore: opponentScore
              });
            }
          }
        } catch (err) {
          logger.error('转发贪吃蛇更新失败', { error: err.message });
        }
      }

    } catch (err) {
      logger.error('处理贪吃蛇更新失败', { error: err.message });
    }
  });

  // 贪吃蛇食物更新
  socket.on('snake_food_update', (data) => {
    const user = userManager.getUserBySocketId(socket.id);
    if (!user) return;

    const { matchId, playerId, foods } = data;

    try {
      // 获取游戏
      const game = snakeGames.get(matchId);
      if (!game) return;

      // 验证玩家身份
      if (game.player1 !== playerId && game.player2 !== playerId) return;

      // 更新食物状态
      game.foods = foods;

      // 转发食物更新给对手
      const opponentId = game.player1 === playerId ? game.player2 : game.player1;
      if (opponentId) {
        const opponentUser = userManager.getUserByAccountId(opponentId);
        if (opponentUser && opponentUser.socketId) {
          const opponentSocket = io.sockets.sockets.get(opponentUser.socketId);
          if (opponentSocket) {
            opponentSocket.emit('snake_food_sync', {
              foods: game.foods
            });
          }
        }
      }

    } catch (err) {
      logger.error('处理贪吃蛇食物更新失败', { error: err.message });
    }
  });

  // 贪吃蛇全量状态请求
  socket.on('snake_request_full_state', (data) => {
    const user = userManager.getUserBySocketId(socket.id);
    if (!user) return;

    const { matchId } = data;

    try {
      // 获取游戏
      const game = snakeGames.get(matchId);
      if (!game) return;

      // 确定玩家身份
      const isPlayer1 = game.player1 === user.accountId;
      const isPlayer2 = game.player2 === user.accountId;

      if (!isPlayer1 && !isPlayer2) return;

      // 发送全量状态
      socket.emit('snake_full_state_sync', {
        isPlayer1: isPlayer1,
        player1Snake: game.player1Snake,
        player1Score: game.player1Score,
        player2Snake: game.player2Snake,
        player2Score: game.player2Score,
        foods: game.foods,
        gameTimeLeft: game.gameTimeLeft
      });

    } catch (err) {
      logger.error('处理贪吃蛇全量状态请求失败', { error: err.message });
    }
  });

  // 贪吃蛇游戏开始
  socket.on('snake_game_start', (data) => {
    const user = userManager.getUserBySocketId(socket.id);
    if (!user) {
      socket.emit('error', { message: '用户不存在' });
      return;
    }

    const accountId = user.accountId;
    const { gameType } = data;

    try {
      logger.info('贪吃蛇游戏开始', {
        accountId: user.accountId,
        gameType
      });

      // 记录操作日志
      if (operationLogger) {
        operationLogger.log({
          userId: accountId || '',
          username: user.nickname || '',
          action: 'snake_start',
          category: 'game',
          targetName: gameType || 'snake',
          ip: socket.handshake?.address || ''
        });
      }

      // 可以在这里添加游戏开始时的统计或其他逻辑

    } catch (err) {
      logger.error('处理贪吃蛇游戏开始失败', { error: err.message });
    }
  });

  // 贪吃蛇游戏结束
  socket.on('snake_game_end', async (data) => {
    const user = userManager.getUserBySocketId(socket.id);
    if (!user) {
      socket.emit('error', { message: '用户不存在' });
      return;
    }

    const accountId = user.accountId;
    const { score, highScore: clientHighScore, gameType, moveHistory } = data;
    // 贪吃蛇真实时长：取第一步时间戳到结算时刻，供快速/慢速/持久战成就判定
    const snakeStartTime = moveHistory && moveHistory.length > 0 ? moveHistory[0].timestamp : null;
    const snakeDuration = snakeStartTime ? Math.max(0, Date.now() - snakeStartTime) : 0;

    try {
      // 记录游戏结束日志（无论用户是否登录）
      logger.info('贪吃蛇游戏结束', {
        accountId: user.accountId,
        score,
        moveCount: moveHistory ? moveHistory.length : 0
      });

      // 保存游戏记录
      if (gameManager && gameManager.saveSnakeGameRecord) {
        await gameManager.saveSnakeGameRecord({
          accountId: user.accountId,
          score: score,
          gameType: gameType,
          moveHistory: moveHistory,
          startTime: snakeStartTime || Date.now(),
          endTime: Date.now()
        });
      }

      // 更新用户统计（如果用户已登录）
      if (accountId && gameManager.accountManager) {
        const account = await gameManager.accountManager.getAccount(accountId);
        if (account) {
          // 读取当前值，计算新值
          const currentSnake = account.games.snake || {};
          const currentScore = currentSnake.totalScore || 0;
          const currentGames = currentSnake.totalGames || 0;
          const currentHigh = currentSnake.highScore || 0;
          const currentSnakeStats = account.stats?.snakeGames || {};

          const newHighScore = Math.max(
            score || 0,
            clientHighScore || 0,
            currentHigh
          );

          // 只更新具体字段，避免覆盖 security 等敏感字段
          // 注意：games.snake.totalGames 由下方 updateGameStats 统一累加，这里不再重复 +1
          const snakeUpdates = {
            'games.snake.totalScore': currentScore + score,
            'games.snake.highScore': newHighScore,
            'games.snake.lastPlayedAt': Date.now(),
            'stats.totalScore': (account.stats?.totalScore || 0) + score
          };

          if (newHighScore > currentHigh) {
            snakeUpdates['stats.snakeGames.totalGames'] = (currentSnakeStats.totalGames || 0) + 1;
            snakeUpdates['stats.snakeGames.totalScore'] = (currentSnakeStats.totalScore || 0) + score;
            snakeUpdates['stats.snakeGames.highScore'] = newHighScore;

            // 记录新高分
            logger.info('贪吃蛇游戏新高分', {
              accountId: user.accountId,
              score: newHighScore
            });
          }

          await gameManager.accountManager.updateUser(accountId, snakeUpdates);

          // 更新游戏统计数据（用于排行榜）
          // 贪吃蛇游戏：如果分数大于100，则认为是获胜
          const result = score > config.snakeRewards.winScoreThreshold ? 'win' : 'loss';
          await gameManager.accountManager.updateGameStats(accountId, result, 'snake', false, null, snakeDuration || null);

          // 给予经验值奖励（基于分数）
          if (gameManager.accountManager) {
            const expReward = config.snakeRewards.baseExp + Math.floor((score || 0) / config.snakeRewards.expPerScoreDivisor);
            if (expReward > 0) {
              const expResult = await gameManager.accountManager.addExp(accountId, expReward);
              if (expResult.success) {
                socket.emit('exp_gained', { expResult });
                // 同步账号数据并广播最新在线列表（等级变化对其他玩家可见）
                await userManager.syncAccountData(accountId, io);
              }
            }
          }

          // 通知客户端账号数据已更新（使用 getAccount 重新读取，自动剥离 security）
          const updatedAccount = await gameManager.accountManager.getAccount(accountId);
          socket.emit('account_updated', { account: updatedAccount });
        }
      }

      // 检查成就（如果用户已登录）
      if (accountId && gameManager.achievementManager) {
        // 读取更新后的账号数据，构建完整 stats 供成就检查
        const postAccount = await gameManager.accountManager.getAccount(accountId);
        if (postAccount) {
          const snakeLevel = postAccount.account?.profile?.level || 1;
          const isWinner = score > config.snakeRewards.winScoreThreshold;
          const playedGameTypes = postAccount.games ? Object.keys(postAccount.games).filter(k => postAccount.games[k].totalGames > 0).length : 0;

          // 聚合所有游戏类型的连胜数据和最高分
          let snakeBestStreak = 0;
          let snakeBestMaxStreak = 0;
          const gameTypeWins = {};
          const gameTypeHighScores = {};
          if (postAccount.games) {
            Object.values(postAccount.games).forEach(g => {
              snakeBestStreak = Math.max(snakeBestStreak, g.streak || 0);
              snakeBestMaxStreak = Math.max(snakeBestMaxStreak, g.maxStreak || 0);
            });
            for (const [gk, gd] of Object.entries(postAccount.games)) {
              gameTypeWins[gk] = gd.wins || 0;
              gameTypeHighScores[gk] = gd.highScore || 0;
            }
          }

          const unlockedAchievements = await gameManager.achievementManager.checkAchievements(accountId, {
            ...postAccount.stats,
            ...(postAccount.stats?.flags || {}),
            // 用当前游戏时间覆盖持久标志位
            nightGame: (() => { const h = new Date().getHours(); return h >= 2 && h <= 6; })(),
            weekendGame: (() => { const d = new Date().getDay(); return d === 0 || d === 6; })(),
            ...(postAccount.account?.activity || {}),
            gameType: 'snake',
            score: score,
            level: snakeLevel,
            streak: snakeBestStreak,
            maxStreak: snakeBestMaxStreak,
            inGame: true,
            result: isWinner ? 'win' : 'loss',
            silentWin: true,
            lonerWin: true,
            allGameTypes: playedGameTypes >= 3,
            singleGameType: playedGameTypes === 1 && (postAccount.stats?.totalGames || 0) > 1,
            quickGame: snakeDuration > 0 && snakeDuration <= config.gameRewards.quickGameThreshold,
            slowGame: snakeDuration >= config.gameRewards.slowGameThreshold,
            gameDuration: snakeDuration / 60000,
            maxMoves: moveHistory && moveHistory.length > 0 ? moveHistory.length : 99999,
            wins: postAccount.stats?.totalWins || 0,
            losses: postAccount.stats?.totalLosses || 0,
            draws: postAccount.stats?.totalDraws || 0,
            gameTypeWins,
            gameTypeHighScores,
            games: postAccount.games,
            timestamp: Date.now()
          });
          // 贪吃蛇结束解锁的成就需通知客户端（对齐棋类/AI 对战：成就解锁弹窗）
          if (unlockedAchievements.length > 0 && socket && socket.connected) {
            socket.emit('achievements_unlocked', { achievements: unlockedAchievements });
          }
        }
      }


    } catch (err) {
      logger.error('处理贪吃蛇游戏结果失败', { error: err.message });
    }
  });

  // 同步贪吃蛇最高分（客户端进入贪吃蛇页面时触发）
  socket.on('snake_sync_highscore', async (data) => {
    const user = userManager.getUserBySocketId(socket.id);
    if (!user || !user.accountId) {
      return; // 未登录用户不处理
    }

    const clientHighScore = data?.highScore || 0;
    if (clientHighScore <= 0) return;

    try {
      const account = await gameManager.accountManager.getAccount(user.accountId);
      if (account) {
        const currentHighScore = account.games.snake?.highScore || 0;

        if (clientHighScore > currentHighScore) {
          // 只更新具体字段，避免覆盖 security
          const updates = {
            'games.snake.highScore': clientHighScore,
            'stats.snakeGames.highScore': clientHighScore
          };
          await gameManager.accountManager.updateUser(user.accountId, updates);

          logger.info('贪吃蛇高分已同步', {
            accountId: user.accountId,
            highScore: clientHighScore,
            previousHighScore: currentHighScore
          });

          // 记录操作日志
          if (operationLogger) {
            operationLogger.log({
              userId: user.accountId,
              username: user.nickname || '',
              action: 'snake_highscore',
              category: 'game',
              targetName: 'snake',
              amount: clientHighScore,
              ip: socket.handshake?.address || '',
              details: { previousHighScore: currentHighScore, highScore: clientHighScore }
            });
          }

          // 通知客户端账号数据已更新
          const updatedAccount = await gameManager.accountManager.getAccount(user.accountId);
          socket.emit('account_updated', { account: updatedAccount });
        }
      }
    } catch (err) {
      logger.error('同步贪吃蛇高分失败', { error: err.message });
    }
  });

  // 消消乐游戏开始
  socket.on('match3_game_start', (data) => {
    const user = userManager.getUserBySocketId(socket.id);
    if (!user) {
      socket.emit('error', { message: '用户不存在' });
      return;
    }

    const { mode, level } = data || {};

    try {
      logger.info('消消乐游戏开始', { accountId: user.accountId, mode, level });

      if (operationLogger) {
        operationLogger.log({
          userId: user.accountId || '',
          username: user.nickname || '',
          action: 'match3_start',
          category: 'game',
          targetName: 'match3',
          details: { mode, level },
          ip: socket.handshake?.address || ''
        });
      }
    } catch (err) {
      logger.error('处理消消乐游戏开始失败', { error: err.message });
    }
  });

  // 消消乐游戏结束
  socket.on('match3_game_end', async (data) => {
    const user = userManager.getUserBySocketId(socket.id);
    if (!user) {
      socket.emit('error', { message: '用户不存在' });
      return;
    }

    const accountId = user.accountId;
    const { mode, level, floor, score, maxCombo, moves, durationMs, cleared, stars } = data || {};
    // 肉鸽：本轮选到的祝福次数与达成的局内任务数，只作养成存档的统计字段（不参与发放），
    // 因此这里只做形状检查，具体白名单与次数上限由 AccountManager.addRogueEssence 过滤
    const picks = data && typeof data.picks === 'object' && data.picks !== null ? data.picks : null;
    const questsDone = Math.max(0, Math.floor(data?.questsDone || 0));
    // 胜利闭环（开发方案 3.3）：非 rogue 模式一律按未通关处理，防伪造字段
    const rogueWin = mode === 'rogue' && data?.win === true;
    const rogueEndless = mode === 'rogue' && data?.endless === true;
    const rogueBossKills = mode === 'rogue'
      ? Math.max(0, Math.min(3, Math.floor(data?.bossKills || 0)))
      : 0;
    // 入口选择（开发方案 3.8–3.10）：角色 / 进阶 / 硬核只在 rogue 模式有意义。
    // 这里只做形状规范化，真正「是否已解锁」的资格校验在 AccountManager.addRogueEssence 里
    // 据养成存档权威判定（未解锁一律夹回默认 / 0 / false）
    const rogueCharacter = mode === 'rogue' && typeof data?.character === 'string'
      ? data.character
      : null;
    const rogueAscension = mode === 'rogue' ? Math.max(0, Math.floor(data?.ascension || 0)) : 0;
    const rogueHardcore = mode === 'rogue' && data?.hardcore === true;

    try {
      logger.info('消消乐游戏结束', { accountId, mode, level, floor, score, maxCombo, moves, durationMs });

      // 未登录（游客）不落库、不发经验
      if (!accountId || !gameManager || !gameManager.accountManager) return;

      const rewards = config.match3Rewards;
      const safeScore = Math.max(0, Math.floor(score || 0));
      const safeMoves = Math.max(0, Math.floor(moves || 0));
      const safeDuration = Math.max(0, Math.floor(durationMs || 0));

      // 反刷分校验（开发方案 9.4）：任一不通过则不发经验、不入榜
      // 三色爽局每步得分高一个量级（实测 16,600 vs 标准无尽的 2,400），肉鸽因可降到 3 色并叠得分倍率祝福更高，
      // 两者都用独立上限，否则正常玩家会被误判
      const perMoveCap = mode === 'endless3'
        ? (rewards.endless3MaxScorePerMove || rewards.maxScorePerMove)
        : mode === 'rogue'
          ? (rewards.rogueMaxScorePerMove || rewards.maxScorePerMove)
          : rewards.maxScorePerMove;
      // 深渊（31+）段放宽：肉鸽层数成长祝福线性放大得分倍率，本层目标分又按客户端
      // ROGUE.goalGrowth^(层数-1) 指数上涨，玩家为达标必然打出同量级的分，固定上限会误杀正常长局
      // （实测第 48 层均步得分 2892 万）。这里按同一条曲线逐层放大上限，1~30 层强度不变
      const rogueAbyssFrom = Math.max(0, ...Object.values(config.match3Rogue.bosses).map((b) => Math.floor(b.depth || 0)));
      const rogueFloor = Math.max(0, Math.floor(floor || 0));
      const abyssGrowth = mode === 'rogue' && rogueFloor > rogueAbyssFrom
        ? Math.pow(rewards.rogueAbyssCapGrowth || 1, rogueFloor - rogueAbyssFrom)
        : 1;
      const perMoveCapForRun = perMoveCap * abyssGrowth;
      const account = await gameManager.accountManager.getAccount(accountId);
      const currentMaxLevel = account?.games?.match3?.maxLevel || 0;
      const violations = [];
      if (safeMoves <= 0) {
        violations.push('no_moves');
      } else {
        if (safeScore > safeMoves * perMoveCapForRun) violations.push('score_per_move');
        if (safeDuration < safeMoves * rewards.minMsPerMove) violations.push('duration_per_move');
      }
      if (mode === 'level' && (!Number.isFinite(level) || level < 1 || level > currentMaxLevel + 1)) {
        violations.push('level_jump');
      }
      // 肉鸽：层数只由到达层数换算成精华与经验（不按分），所以必须挡住「层数报个大数」。
      // 每层至少要花掉 1 步，层数不可能超过总步数——这条比单步得分上限更直接
      if (mode === 'rogue' && rogueFloor > safeMoves) {
        violations.push('floor_per_move');
      }
      if (mode === 'rogue') {
        // 胜利闭环自洽性（开发方案 3.3）：Boss 在 10/20/30，击败数必须与层数匹配；
        // 通关必须到达第 30 层且三个 Boss 全击败；深渊（31+）只能发生在通关之后
        const bossDepths = Object.values(config.match3Rogue.bosses)
          .map((b) => b.depth).sort((a, b) => a - b);
        if (rogueBossKills > 0 && rogueFloor < bossDepths[rogueBossKills - 1]) {
          violations.push('rogue_boss_kills');
        }
        if (rogueWin && (rogueFloor < 30 || rogueBossKills < 3)) {
          violations.push('rogue_win');
        }
        if (rogueEndless && (rogueFloor < 31 || !rogueWin)) {
          violations.push('rogue_endless');
        }
        if (!rogueWin && rogueFloor > 30) {
          violations.push('rogue_abyss_without_win');
        }
      }

      if (violations.length > 0) {
        logger.warn('消消乐上报数据未通过校验，不予发奖', {
          accountId, mode, level, floor, score: safeScore, moves: safeMoves, durationMs: safeDuration, violations
        });
        if (operationLogger) {
          operationLogger.log({
            userId: accountId,
            username: user.nickname || '',
            action: 'match3_reject',
            category: 'game',
            targetName: 'match3',
            amount: safeScore,
            details: { mode, level, floor, score: safeScore, moves: safeMoves, durationMs: safeDuration, violations },
            ip: socket.handshake?.address || ''
          });
        }
        socket.emit('match3_result', {
          success: false,
          rejected: true,
          message: '成绩未通过校验，本次不计入经验与榜单'
        });
        return;
      }

      // 保存成绩（只更新账号字段，不写 games 集合，避免进入对战历史）
      const saved = await gameManager.saveMatch3Record({
        accountId,
        mode,
        level,
        floor,
        score: safeScore,
        maxCombo,
        moves: safeMoves,
        durationMs: safeDuration,
        cleared,
        stars,
        picks,
        questsDone,
        win: rogueWin,
        bossKills: rogueBossKills,
        endless: rogueEndless,
        character: rogueCharacter,
        ascension: rogueAscension,
        hardcore: rogueHardcore
      });
      if (!saved.success) {
        socket.emit('match3_result', { success: false, message: saved.message || '保存失败' });
        return;
      }

      // 游戏统计（单人游戏无胜负，result 传 null）
      await gameManager.accountManager.updateGameStats(accountId, null, 'match3', false, null, safeDuration);

      // 经验：基础 + 分数换算，闯关模式按星级额外加成
      // 各模式的得分数量级差很远（闯关几千 / 标准无尽数十万 / 三色爽局数百万），除数必须分开定，
      // 否则尺度最大的模式单位时间经验会被严重稀释。未配置时逐级回退。
      // 肉鸽是例外：它**不按分数**，而是按到达层数换算再乘局外增益「经验共鸣」——
      // 深层得分倍率能堆到 ×45，标定实测满级玩家整轮总分是未养成者的 72 倍，
      // 按分发等于把「堆分」白送成账号等级（见开发方案 5.7）
      const starCount = mode === 'level' ? Math.max(0, Math.min(3, Math.floor(stars || 0))) : 0;
      let expReward;
      if (mode === 'rogue') {
        const rogueFloor = Math.min(
          config.match3Rogue.maxFloor,
          Math.max(0, Math.floor(floor || 0))
        );
        // 倍率取本轮结算后的存档（结算不改增益等级）；口径与客户端 estimateExp 一致
        const expMult = gameManager.accountManager.rogueBuffMult(saved.progress?.rogue?.meta, 'expboost');
        const base = Math.floor(rogueFloor * rogueFloor * rewards.rogueExpFloorFactor);
        expReward = rewards.baseExp + Math.floor(base * expMult);
      } else {
        const scoreDivisorByMode = {
          level: rewards.expPerScoreDivisor,
          endless: rewards.endlessExpPerScoreDivisor || rewards.expPerScoreDivisor,
          endless3: rewards.endless3ExpPerScoreDivisor
            || rewards.endlessExpPerScoreDivisor
            || rewards.expPerScoreDivisor
        };
        const scoreDivisor = scoreDivisorByMode[mode] || rewards.expPerScoreDivisor;
        expReward = rewards.baseExp +
          Math.floor(safeScore / scoreDivisor) +
          starCount * rewards.starBonus;
      }

      if (expReward > 0) {
        const expResult = await gameManager.accountManager.addExp(accountId, expReward);
        if (expResult.success) {
          socket.emit('exp_gained', { expResult });
          await userManager.syncAccountData(accountId, io);
        }
      }

      // 通知客户端账号数据已更新（getAccount 会自动剥离 security）
      const updatedAccount = await gameManager.accountManager.getAccount(accountId);
      socket.emit('account_updated', { account: updatedAccount });
      socket.emit('match3_result', { success: true, exp: expReward, progress: saved.progress });

      // 检查成就
      if (gameManager.achievementManager) {
        const postAccount = await gameManager.accountManager.getAccount(accountId);
        if (postAccount) {
          const playedGameTypes = postAccount.games
            ? Object.keys(postAccount.games).filter(k => postAccount.games[k].totalGames > 0).length
            : 0;

          // 聚合各游戏类型的最高分 / 闯关进度 / 消消乐各玩法成绩，供 game_type 类成就使用
          // 肉鸽通关 / Boss 击败数来自独立养成存档（本局结算后的最新值）
          const rogueMeta = mode === 'rogue' ? saved.progress?.rogue?.meta : null;
          const gameTypeStats = buildGameTypeStats(
            postAccount.games,
            rogueMeta ? { match3: rogueMeta } : null,
          );

          const unlockedAchievements = await gameManager.achievementManager.checkAchievements(accountId, {
            ...postAccount.stats,
            ...(postAccount.stats?.flags || {}),
            ...(postAccount.account?.activity || {}),
            inGame: true,
            gameType: 'match3',
            score: safeScore,
            stars: starCount,
            level: postAccount.account?.profile?.level || 1,
            streak: gameTypeStats.bestStreak,
            maxStreak: gameTypeStats.bestMaxStreak,
            allGameTypes: playedGameTypes >= 3,
            singleGameType: playedGameTypes === 1 && (postAccount.stats?.totalGames || 0) > 1,
            wins: postAccount.stats?.totalWins || 0,
            losses: postAccount.stats?.totalLosses || 0,
            draws: postAccount.stats?.totalDraws || 0,
            quickGame: safeDuration > 0 && safeDuration <= config.gameRewards.quickGameThreshold,
            slowGame: safeDuration >= config.gameRewards.slowGameThreshold,
            gameDuration: safeDuration / 60000,
            games: postAccount.games,
            ...gameTypeStats,
            // 本局事件态：本局通关立刻解锁，不必等下一次读档
            rogueWin: mode === 'rogue' && rogueWin === true,
            rogueBossKills: mode === 'rogue' ? rogueBossKills : 0,
            timestamp: Date.now()
          });

          if (unlockedAchievements.length > 0 && socket && socket.connected) {
            socket.emit('achievements_unlocked', { achievements: unlockedAchievements });
          }
        }
      }
    } catch (err) {
      logger.error('处理消消乐游戏结果失败', { error: err.message });
    }
  });

  // 同步消消乐进度（客户端进入消消乐页面时触发）
  socket.on('match3_sync_progress', async () => {
    const user = userManager.getUserBySocketId(socket.id);
    if (!user || !user.accountId) {
      return; // 未登录用户不处理
    }

    try {
      const account = await gameManager.accountManager.getAccount(user.accountId);
      if (!account) return;

      const match3 = account.games?.match3 || {};
      // 逐关星表在独立集合里（data/match3/<用户ID>.json），不在账号文件
      const stars = await gameManager.accountManager.getMatch3Stars(user.accountId);
      socket.emit('match3_progress', {
        maxLevel: match3.maxLevel || 0,
        stars,
        totalStars: match3.totalStars || 0,
        endless: {
          highScore: match3.highScore || 0,
          bestCombo: match3.maxCombo || 0
        },
        endless3: {
          highScore: match3.highScore3 || 0,
          bestCombo: match3.maxCombo3 || 0
        },
        // 肉鸽试炼的隔离战绩：最高层数与最高分都不与其它模式互相污染。
        // 外加局外养成：meta 是存档（精华余额 / 祝福等级 / 里程碑领取），
        // cfg 是养成数值表（等级上限 / 费用 / 里程碑定义）——随进度一起下发，
        // 客户端就不必镜像一份价格常量，服务端改一处数值即时生效
        rogue: {
          maxFloor: match3.rogueMaxFloor || 0,
          highScore: match3.rogueHighScore || 0,
          meta: await gameManager.accountManager.getMatch3Rogue(user.accountId),
          cfg: config.match3Rogue
        },
        // 经验奖励配置：客户端据此实时显示「预计经验」（公式见上面的 match3_game_end），
        // 避免客户端镜像一份常量而与服务端漂移。服务器仍以本次下发的值为准发经验
        rewards: config.match3Rewards,
        // 局内暂存（未结算的一局，按玩法分档）：换设备 / 清缓存后还能接着打。
        // 与最高分不同，暂存不做 max 合并——它是一份「当前进度」，只能取最新的那份
        sessions: pruneMatch3Sessions(await gameManager.accountManager.getMatch3Sessions(user.accountId))
      });
    } catch (err) {
      logger.error('同步消消乐进度失败', { error: err.message });
    }
  });

  // 上报消消乐局内暂存（客户端每次状态变化都写本地，云端按节奏推一份）
  socket.on('match3_save_session', async (data) => {
    const user = userManager.getUserBySocketId(socket.id);
    if (!user || !user.accountId) {
      return; // 未登录用户不处理：暂存留在本地，登录后下一次上报会补上
    }

    const { variant, session } = data || {};
    if (!config.match3Session.variants.includes(variant)) {
      logger.warn('消消乐暂存玩法非法', { accountId: user.accountId, variant });
      return;
    }

    try {
      if (session) {
        // 只做边界校验，不解释内容（见 pruneMatch3Sessions 的说明）：
        // 体积挡住把暂存当免费云盘用；mode 必须与玩法一致，避免把 A 玩法的快照塞进 B
        if (typeof session !== 'object' || session.mode !== variant) {
          logger.warn('消消乐暂存结构非法', { accountId: user.accountId, variant });
          return;
        }
        let payload;
        try {
          payload = JSON.stringify(session);
        } catch {
          return; // 循环引用等无法序列化的情况：静默丢弃，不值得污染日志
        }
        if (payload.length > config.match3Session.maxBytes) {
          logger.warn('消消乐暂存超出体积上限', {
            accountId: user.accountId, variant, bytes: payload.length
          });
          return;
        }
      }

      const ok = await gameManager.accountManager.saveMatch3Session(user.accountId, variant, session || null);
      socket.emit('match3_session_saved', { variant, ok });
    } catch (err) {
      logger.error('保存消消乐暂存失败', { accountId: user.accountId, variant, error: err.message });
    }
  });

  // 消消乐本地存档完整性校验失败打点（开发方案 4.7.5）：
  // 只用于发现 localStorage 截断 / 写坏 / 版本混写这类客户端写入端 bug，不做任何处罚
  socket.on('match3_integrity_fail', (data) => {
    const user = userManager.getUserBySocketId(socket.id);
    const kind = data?.kind === 'meta' || data?.kind === 'session' ? data.kind : 'unknown';
    const reason = typeof data?.reason === 'string' ? data.reason.slice(0, 40) : 'unknown';
    logger.warn('消消乐存档校验失败打点', { accountId: user?.accountId || null, kind, reason });
  });

  // 肉鸽局外养成：解锁 / 升级一条养成项（祝福或局外增益，开发方案 5.7）
  // 客户端只发一个 id 过来，价格与等级上限都在服务端现算、精华在锁内扣，
  // 所以改本地存档变不出等级来
  socket.on('match3_rogue_upgrade', async (data) => {
    const user = userManager.getUserBySocketId(socket.id);
    if (!user || !user.accountId) {
      socket.emit('match3_rogue_meta', { ok: false, message: '登录后才能解锁' });
      return;
    }

    // 祝福与局外增益共用这条事件（同一张稀有度表、同一种精华），
    // 所以 id 落在其中任意一张表里就算合法；两张表都没有则拒绝
    const perkId = data && data.perkId;
    const known = typeof perkId === 'string'
      && (Object.prototype.hasOwnProperty.call(config.match3Rogue.perks, perkId)
        || Object.prototype.hasOwnProperty.call(config.match3Rogue.buffs, perkId));
    if (!known) {
      socket.emit('match3_rogue_meta', { ok: false, message: '没有这个养成项' });
      return;
    }

    try {
      const res = await gameManager.accountManager.upgradeRoguePerk(user.accountId, perkId);
      socket.emit('match3_rogue_meta', {
        ok: res.ok,
        message: res.message,
        perkId,
        scope: res.scope,
        cost: res.cost,
        lv: res.lv,
        kind: res.kind,
        meta: res.rogue
      });

      if (res.ok) {
        logger.info('肉鸽养成项已升级', {
          accountId: user.accountId, perkId, scope: res.scope, lv: res.lv, cost: res.cost
        });
        if (operationLogger) {
          operationLogger.log({
            userId: user.accountId,
            username: user.nickname || '',
            action: res.kind === 'unlock' ? 'match3_rogue_unlock' : 'match3_rogue_upgrade',
            category: 'game',
            targetName: 'match3',
            amount: res.cost,
            details: { perkId, scope: res.scope || 'perk', lv: res.lv },
            ip: socket.handshake?.address || ''
          });
        }
      }
    } catch (err) {
      logger.error('肉鸽养成项升级失败', { accountId: user.accountId, perkId, error: err.message });
      socket.emit('match3_rogue_meta', { ok: false, message: '操作失败，请稍后再试' });
    }
  });

  // 肉鸽局外养成：领取图鉴收集里程碑
  // 达成条件由服务端按存档自己算（AccountManager._rogueMilestoneState），不采信客户端上报的进度
  socket.on('match3_rogue_claim', async (data) => {
    const user = userManager.getUserBySocketId(socket.id);
    if (!user || !user.accountId) {
      socket.emit('match3_rogue_meta', { ok: false, message: '登录后才能领取奖励' });
      return;
    }

    const milestoneId = data && data.milestoneId;
    if (typeof milestoneId !== 'string'
      || !config.match3Rogue.milestones.some((m) => m.id === milestoneId)) {
      socket.emit('match3_rogue_meta', { ok: false, message: '没有这个里程碑' });
      return;
    }

    try {
      const res = await gameManager.accountManager.claimRogueMilestone(user.accountId, milestoneId);
      socket.emit('match3_rogue_meta', {
        ok: res.ok,
        message: res.message,
        milestoneId,
        reward: res.reward,
        name: res.name,
        meta: res.rogue
      });

      if (res.ok) {
        logger.info('肉鸽图鉴里程碑已领取', {
          accountId: user.accountId, milestoneId, reward: res.reward
        });
        if (operationLogger) {
          operationLogger.log({
            userId: user.accountId,
            username: user.nickname || '',
            action: 'match3_rogue_milestone',
            category: 'game',
            targetName: 'match3',
            amount: res.reward,
            details: { milestoneId, name: res.name },
            ip: socket.handshake?.address || ''
          });
        }
      }
    } catch (err) {
      logger.error('领取肉鸽里程碑失败', { accountId: user.accountId, milestoneId, error: err.message });
      socket.emit('match3_rogue_meta', { ok: false, message: '操作失败，请稍后再试' });
    }
  });

  // 肉鸽局外养成：一键领取全部已达成里程碑
  // 与单条领取共用服务端判定，只是把循环放进同一把存档锁里，避免客户端连发多请求
  socket.on('match3_rogue_claim_all', async () => {
    const user = userManager.getUserBySocketId(socket.id);
    if (!user || !user.accountId) {
      socket.emit('match3_rogue_meta', { ok: false, message: '登录后才能领取奖励' });
      return;
    }

    try {
      const res = await gameManager.accountManager.claimRogueMilestones(user.accountId);
      const message = res.ok
        ? `已领取 ${res.count} 项里程碑，共 ✦${res.reward}`
        : res.message;
      socket.emit('match3_rogue_meta', {
        ok: res.ok,
        message,
        count: res.count,
        reward: res.reward,
        meta: res.rogue
      });

      if (res.ok) {
        logger.info('肉鸽图鉴里程碑已批量领取', {
          accountId: user.accountId, count: res.count, reward: res.reward
        });
        if (operationLogger) {
          operationLogger.log({
            userId: user.accountId,
            username: user.nickname || '',
            action: 'match3_rogue_milestone_batch',
            category: 'game',
            targetName: 'match3',
            amount: res.reward,
            details: { count: res.count },
            ip: socket.handshake?.address || ''
          });
        }
      }
    } catch (err) {
      logger.error('批量领取肉鸽里程碑失败', { accountId: user.accountId, error: err.message });
      socket.emit('match3_rogue_meta', { ok: false, message: '操作失败，请稍后再试' });
    }
  });

  // ========== 观战相关事件 ==========

  // 开始观战（支持 gameId 直连，或从好友列表按 accountId 解析当前对局）
  socket.on('spectate_join', (data) => {
    const user = userManager.getUserBySocketId(socket.id);
    if (!user) {
      socket.emit('error', { message: '用户不存在' });
      return;
    }

    const { gameId, accountId } = data || {};
    const targetGameId = gameId || (accountId ? gameManager.getLiveGameIdForAccount(accountId) : null);

    if (!targetGameId) {
      socket.emit('error', { message: '该玩家当前没有可观看的对局' });
      return;
    }

    const result = gameManager.addSpectator(targetGameId, user.accountId, io);

    if (result.success) {
      socket.emit('spectate_joined', result.game);
    } else {
      socket.emit('error', { message: result.message });
    }
  });

  // 结束观战
  socket.on('spectate_leave', (data) => {
    const user = userManager.getUserBySocketId(socket.id);
    if (user && user.game) {
      gameManager.removeSpectator(user.game, user.accountId, io);
    }
  });

  // 获取可观战列表
  socket.on('get_spectate_list', () => {
    const games = gameManager.getSpectatableGames();
    socket.emit('spectate_list', { games });
  });

  // ========== 聊天相关事件 ==========

  // 聊天消息后检查成就（话痨等聊天类成就即时解锁，不再依赖打局顺带检查）
  async function checkChatAchievements(accountId, socket) {
    try {
      if (!gameManager.achievementManager) return;
      const account = await gameManager.accountManager.getAccount(accountId);
      if (!account) return;
      const raw = account.achievements || [];
      const currentIds = Array.isArray(raw)
        ? (raw.length > 0 && typeof raw[0] === 'object' ? raw.map(a => a.id) : raw.slice())
        : [];
      const unlocked = await gameManager.achievementManager.checkAchievements(accountId, {
        ...(account.account?.activity || {}),
        achievementCount: currentIds.length,
        badges: account.stats?.badges || 0,
      });
      if (unlocked.length > 0 && socket && socket.connected) {
        socket.emit('achievements_unlocked', { achievements: unlocked });
      }
    } catch (err) {
      logger.error('聊天成就检查失败', { accountId, error: err.message });
    }
  }

  // 全局聊天
  socket.on('chat_global', async (data) => {
    if (config.system.maintenanceEnabled && config.system.maintenanceBlockChat && !adminManager.isAdmin(socket)) {
      socket.emit('chat_error', { message: config.system.maintenanceMessage || '系统维护中' });
      return;
    }
    const result = chatManager.handleGlobalChat(socket.id, data, io);
    if (result.success) {
      // 等待聊天计数落库后再检查成就，避免第 50/200 条延迟一条才解锁
      if (result.statsPromise) await result.statsPromise.catch(() => {});
      const userSession = userManager.getUserBySocketId(socket.id);
      if (userSession && userSession.accountId) {
        await checkChatAchievements(userSession.accountId, socket);
      }
    } else {
      socket.emit('chat_error', { message: result.message });
      // 如果是被禁言，发送广播通知
      if (result.message && result.message.includes('禁言')) {
        socket.emit('system_broadcast', {
          message: result.message,
          timestamp: Date.now(),
          from: '系统'
        });
      }
    }
  });

  // 游戏内聊天
  socket.on('chat_game', async (data) => {
    if (config.system.maintenanceEnabled && config.system.maintenanceBlockChat && !adminManager.isAdmin(socket)) {
      socket.emit('chat_error', { message: config.system.maintenanceMessage || '系统维护中' });
      return;
    }
    const result = chatManager.handleGameChat(socket.id, data, io);
    if (result.success) {
      // 等待计数落库后再检查成就（话痨等即时解锁；局内消息也计入统计）
      if (result.statsPromise) await result.statsPromise.catch(() => {});
      const userSession = userManager.getUserBySocketId(socket.id);
      if (userSession && userSession.accountId) {
        await checkChatAchievements(userSession.accountId, socket);
      }
    } else {
      socket.emit('chat_error', { message: result.message });
      // 如果是被禁言，发送广播通知
      if (result.message && result.message.includes('禁言')) {
        socket.emit('system_broadcast', {
          message: result.message,
          timestamp: Date.now(),
          from: '系统'
        });
      }
    }
  });

  // 私聊
  socket.on('chat_private', (data) => {
    if (config.system.maintenanceEnabled && config.system.maintenanceBlockChat && !adminManager.isAdmin(socket)) {
      socket.emit('chat_error', { message: config.system.maintenanceMessage || '系统维护中' });
      return;
    }
    const result = chatManager.handlePrivateChat(socket.id, data, io);
    if (!result.success) {
      socket.emit('chat_error', { message: result.message });
    }
  });

  // 观战弹幕（仅观战者，只发给同局观战者）
  socket.on('spectate_chat', (data) => {
    const result = chatManager.handleSpectateChat(socket.id, data || {}, io);
    if (!result.success) {
      socket.emit('chat_error', { message: result.message });
    }
  });

  // 撤回消息（本人 + 2 分钟内）
  socket.on('recall_message', (data) => {
    const result = chatManager.recallMessage(socket.id, data || {}, io);
    if (!result.success) {
      socket.emit('chat_error', { message: result.message });
    }
  });

  // 获取聊天历史
  socket.on('get_chat_history', (data) => {
    const { scope, gameId } = data;
    let history = [];

    if (scope === 'global') {
      history = chatManager.getGlobalChatHistory();
    } else if (scope === 'game' && gameId) {
      history = chatManager.getGameChatHistory(gameId);
    }

    socket.emit('chat_history', { scope, gameId, history });
  });

  // 获取与某人的私聊历史
  socket.on('get_private_history', (data) => {
    const { targetUserId } = data || {};
    const user = userManager.getUserBySocketId(socket.id);
    if (!user) {
      // client_connect 尚未完成绑定的瞬时状态，按空历史兜底，不报错打扰
      socket.emit('private_history', { targetUserId, history: [] });
      return;
    }
    const history = chatManager.getPrivateHistory(user.accountId, targetUserId);
    socket.emit('private_history', { targetUserId, history });
  });

  // 获取私聊会话列表
  socket.on('get_private_conversations', () => {
    const user = userManager.getUserBySocketId(socket.id);
    if (!user) {
      // client_connect 尚未完成绑定的瞬时状态，按空列表兜底，不报错打扰
      socket.emit('private_conversations', { conversations: [] });
      return;
    }
    const conversations = chatManager.getPrivateConversations(user.accountId);
    socket.emit('private_conversations', { conversations });
  });

  // ========== 错误处理 ==========

  socket.on('error', (err) => {
    logger.error('Socket错误', { socketId: socket.id, error: err.message });
  });

  // ========== 全量操作追踪中间件 ==========
  // 自动记录所有 Socket 事件（排除高频噪音），用于异常排查和路径回放
  const TRACE_ACTIONS = new Set([
    // 游戏操作
    'move', 'ai_move', 'game_result', 'ai_game_result', 'reset', 'reset_confirm', 'reset_reject',
    'match_request', 'cancel_match', 'challenge_request', 'challenge_response',
    'return_lobby', 'undo_request', 'undo_response', 'request_hint', 'game_use_item',
    'ai_game_start',
    // 观战
    'spectate_join', 'spectate_leave', 'get_spectate_list',
    // 账号
    'client_connect', 'account_login', 'guest_login', 'account_register',
    'account_update_profile', 'account_change_password', 'account_set_password',
    'account_reset_password',
    // 贪吃蛇
    'snake_game_start', 'snake_game_end', 'snake_sync_highscore', 'snake_request_full_state',
    // 消消乐
    'match3_game_start', 'match3_game_end', 'match3_sync_progress', 'match3_save_session',
    // 聊天
    'chat_global', 'chat_game', 'chat_private',
    'get_private_history', 'get_private_conversations',
    // 反馈
    'submit_feedback', 'vote_feedback', 'add_comment', 'reply_comment', 'like_comment', 'delete_comment'
  ]);

  socket.use(([event, ...args], next) => {
    // 任何客户端消息都视为「有操作」，刷新会话活跃时间，
    // 避免一直在操作的玩家（落子、聊天、对局事件等）被误判为挂机踢下线
    const session = userManager.getUserBySocketId(socket.id);
    if (session) {
      userManager.updateUserActivity(session.accountId || socket.id);
    }

    if (TRACE_ACTIONS.has(event)) {
      const user = getSocketUser();
      if (user) {
        const data = args[0] || {};
        operationLogger.logSocketEvent(user.userId, user.username, event, data).catch(() => { });
      }
    }
    next();
  });

  // ========== 断开连接 ==========

  socket.on('disconnect', (reason) => {
    logger.disconnectEvent(socket.id, { reason });

    // 处理游戏断开（包含等待队列清理）
    gameManager.handleUserDisconnect(socket.id, io);

    // 处理用户断开
    userManager.handleUserDisconnect(socket.id, io);
  });
});

// ========== 管理员命名空间 ==========

const adminNamespace = io.of('/admin');

// 未认证连接只允许调用登录相关事件，其余管理事件一律拒绝
const ADMIN_LOGIN_EVENTS = new Set(['admin_account_login', 'admin_user_token_login']);

adminNamespace.use((socket, next) => {
  const token = socket.handshake.auth.token || socket.handshake.query.token;
  // 允许不带 token 的连接（用于账号登录）
  if (!token) {
    return next();
  }
  if (adminManager.verifyToken(token)) {
    next();
  } else {
    next(new Error('认证失败'));
  }
});

adminNamespace.on('connection', (socket) => {
  logger.info('管理员连接', { socketId: socket.id });

  // 事件级鉴权：除登录事件外，未认证连接发出的事件全部丢弃。
  // 这样即使有人绕过后台页面直接连接 /admin 命名空间，也无法调用任何管理接口。
  // 这里静默丢弃而不回发 auth_error，避免后台登录过程中（登录请求尚未返回时）误触发前端登出。
  socket.use(([event], next) => {
    if (ADMIN_LOGIN_EVENTS.has(event)) return next();
    if (adminManager.isAdmin(socket)) return next();
    logger.debug('拒绝未认证的管理员事件', { socketId: socket.id, event });
  });

  const token = socket.handshake.auth.token || socket.handshake.query.token;

  // 如果有 token，直接使用 token 登录
  if (token) {
    adminManager.handleAdminConnection(socket, token, io);
  }

  // 处理账号登录请求
  socket.on('admin_account_login', async (data) => {
    const { username, password } = data || {};

    logger.info('收到后台账号登录请求', {
      socketId: socket.id,
      username
    });

    const loginKey = `admin|${getLoginKey(socket, username)}`;
    const lockMinutes = getLoginLockRemaining(loginKey);
    if (lockMinutes > 0) {
      socket.emit('admin_login_result', {
        success: false,
        message: `登录失败次数过多，请 ${lockMinutes} 分钟后再试`
      });
      return;
    }

    const result = await adminManager.verifyAccountLogin(username, password);

    if (result.success) {
      clearLoginFailures(loginKey);
    } else {
      recordLoginFailure(loginKey);
    }

    if (result.success) {
      // 登录成功，发送结果和 token
      socket.emit('admin_login_result', {
        success: true,
        token: result.token,
        account: result.account
      });

      // 使用新 token 建立管理员连接
      adminManager.handleAdminConnection(socket, result.token, io);
    } else {
      // 登录失败
      socket.emit('admin_login_result', {
        success: false,
        message: result.message
      });
    }
  });

  // 通过普通用户的 userToken 自动登录（从游戏大厅/个人资料页跳转的管理员）
  socket.on('admin_user_token_login', async (data) => {
    const { userToken } = data;

    logger.info('收到通过用户Token自动登录请求', {
      socketId: socket.id,
      hasToken: !!userToken
    });

    if (!userToken) {
      socket.emit('admin_login_result', {
        success: false,
        message: '缺少用户Token'
      });
      return;
    }

    // 验证用户Token并获取账号信息
    const accountResult = await adminManager.verifyUserTokenAndGetAdminAccount(userToken);

    if (accountResult.success) {
      // 登录成功，发送结果和 token
      socket.emit('admin_login_result', {
        success: true,
        token: accountResult.token,
        account: accountResult.account,
        isAutoLogin: true
      });

      // 使用新 token 建立管理员连接
      adminManager.handleAdminConnection(socket, accountResult.token, io);
      logger.info('通过用户Token自动登录成功', {
        socketId: socket.id,
        username: accountResult.account?.account?.username || accountResult.account?.username
      });
    } else {
      // 登录失败
      socket.emit('admin_login_result', {
        success: false,
        message: accountResult.message
      });
    }
  });

  // 踢出用户
  socket.on('kick_user', (data) => {
    const { accountId, reason } = data;
    adminManager.kickUser(socket, accountId, reason);
  });

  // 结束游戏
  socket.on('end_game', (data) => {
    const { gameId } = data;
    adminManager.endGame(socket, gameId);
  });

  // 广播消息
  socket.on('broadcast', (data) => {
    const { message } = data;
    adminManager.broadcastMessage(socket, message, io);
  });

  // 获取排行榜
  socket.on('get_leaderboard', (data) => {
    adminManager.getLeaderboard(socket, data?.limit || 10);
  });

  // 获取游戏历史
  socket.on('get_game_history', (data) => {
    adminManager.getGameHistory(socket, data);
  });

  // 获取最近游戏（仪表盘用，仅最近8条）
  socket.on('get_recent_games', () => {
    adminManager.getRecentGames(socket);
  });

  // 获取系统配置
  socket.on('get_config', () => {
    adminManager.getSystemConfig(socket);
  });

  // 更新配置
  socket.on('update_config', (data) => {
    adminManager.updateSystemConfig(socket, data);
  });

  // 维护模式
  socket.on('maintenance_mode', (data) => {
    const { enabled, message, durationMinutes = 0, blockChat = false, kick = true } = data || {};
    adminManager.setMaintenanceMode(socket, enabled, { message, durationMinutes, blockChat, kick }, io);
  });

  // 调度维护（预告模式）
  socket.on('maintenance_schedule', (data) => {
    adminManager.scheduleMaintenance(socket, data || {}, io);
  });

  // 获取维护历史
  socket.on('get_maintenance_history', () => {
    adminManager.getMaintenanceHistory(socket);
  });

  // 清理数据
  socket.on('cleanup_data', (data) => {
    adminManager.cleanupData(socket, data);
  });

  // 获取系统统计
  socket.on('get_system_stats', () => {
    adminManager.getSystemStats(socket);
  });

  // 禁言用户
  socket.on('mute_user', (data) => {
    const { accountId, duration, reason } = data;
    adminManager.muteUser(socket, accountId, duration, reason);
  });

  // 解除禁言
  socket.on('unmute_user', (data) => {
    const { accountId } = data;
    adminManager.unmuteUser(socket, accountId);
  });

  // 获取用户详情
  socket.on('get_user_detail', (data) => {
    const { accountId } = data;
    adminManager.getUserDetail(socket, accountId);
  });

  // 获取用户游戏历史
  socket.on('get_user_game_history', (data) => {
    const { accountId, limit } = data;
    adminManager.getUserGameHistory(socket, accountId, limit);
  });

  // 获取聊天记录
  socket.on('get_chat_history_admin', (data) => {
    adminManager.getChatHistory(socket, data);
  });

  // 给特定用户发送消息
  socket.on('send_user_message', (data) => {
    const { accountId, message } = data;
    adminManager.sendUserMessage(socket, accountId, message);
  });

  // 重置游戏
  socket.on('reset_game', (data) => {
    const { gameId } = data;
    adminManager.resetGame(socket, gameId);
  });

  // ========== 兑换码管理 ==========

  // 获取兑换码列表
  socket.on('get_redeem_codes', () => {
    adminManager.getRedeemCodes(socket);
  });

  // 新建 / 编辑兑换码
  socket.on('save_redeem_code', (data) => {
    adminManager.saveRedeemCode(socket, data || {});
  });

  // 删除兑换码
  socket.on('delete_redeem_code', (code) => {
    adminManager.deleteRedeemCode(socket, code);
  });

  // ========== 账号管理 ==========

  // 获取所有账号
  socket.on('get_all_accounts', () => {
    adminManager.getAllAccounts(socket);
  });

  // 获取等级经验配置
  socket.on('get_level_exp_config', () => {
    try {
      const fs = require('fs');
      const path = require('path');
      const configPath = path.join(__dirname, 'config/levelExp.json');
      const configData = fs.readFileSync(configPath, 'utf8');
      const config = JSON.parse(configData);
      socket.emit('level_exp_config', config);
    } catch (err) {
      logger.error('获取等级经验配置失败', { error: err.message });
      socket.emit('level_exp_config', { levelExp: {} });
    }
  });

  // 获取账号详情
  socket.on('get_account_detail', (data) => {
    const { id } = data;
    adminManager.getAccountDetail(socket, id);
  });

  // 删除账号
  socket.on('delete_account', (data) => {
    const { id } = data;
    adminManager.deleteAccount(socket, id);
  });

  // 升级为管理员
  socket.on('upgrade_to_admin', (data) => {
    const { accountId } = data;
    adminManager.upgradeToAdmin(socket, accountId);
  });

  // 降级管理员
  socket.on('downgrade_from_admin', (data) => {
    const { accountId } = data;
    adminManager.downgradeFromAdmin(socket, accountId);
  });

  // 封禁账号
  socket.on('ban_account', (data) => {
    const { accountId, reason } = data;
    adminManager.banAccount(socket, accountId, reason);
  });

  // 解封账号
  socket.on('unban_account', (data) => {
    const { accountId } = data;
    adminManager.unbanAccount(socket, accountId);
  });

  // 重置密码
  socket.on('reset_password', (data) => {
    const { accountId, password } = data;
    adminManager.resetPassword(socket, accountId, password);
  });

  // 创建账号
  socket.on('create_account', (data) => {
    const { username, password, nickname, isAdmin } = data;
    adminManager.createAccount(socket, username, password, nickname, isAdmin);
  });

  // 修改用户经验值
  socket.on('modify_user_exp', (data) => {
    const { id, operation, amount } = data;
    adminManager.modifyUserExp(socket, id, operation, amount);
  });

  // 添加用户成就
  socket.on('add_user_achievement', (data) => {
    const { id, achievementId } = data;
    adminManager.addUserAchievement(socket, id, achievementId);
  });

  // 移除用户成就
  socket.on('remove_user_achievement', (data) => {
    const { id, achievementId } = data;
    adminManager.removeUserAchievement(socket, id, achievementId);
  });

  // 重置用户成就
  socket.on('reset_user_achievements', (data) => {
    const { id } = data;
    adminManager.resetUserAchievements(socket, id);
  });

  // ========== 邮件系统 & 物品发放 ==========

  // 给用户发送邮件（带物品/星钻/经验）
  socket.on('send_mail_to_user', (data) => {
    adminManager.sendMailToUser(socket, data);
  });

  // 批量发送邮件给多个用户
  socket.on('send_mail_batch', (data) => {
    adminManager.sendMailToMultiple(socket, data);
  });

  // 发送全站邮件
  socket.on('send_mail_all', (data) => {
    adminManager.sendMailToAllUsers(socket, data);
  });

  // 直接发放星钻（立即到账）
  socket.on('grant_starcoins', (data) => {
    const { id, amount, reason } = data;
    adminManager.grantStarCoinsToUser(socket, id, Number(amount), reason || '管理员发放');
  });

  // 直接发放经验
  socket.on('grant_exp', (data) => {
    const { id, amount, reason } = data;
    adminManager.grantExpToUser(socket, id, Number(amount), reason || '管理员发放');
  });

  // 直接发放物品
  socket.on('grant_items', (data) => {
    const { id, items } = data;
    adminManager.grantItemsToUser(socket, id, items);
  });

  // 获取用户邮件列表（管理员查看）
  socket.on('get_user_mails', (data) => {
    const { id } = data;
    adminManager.getUserMails(socket, id);
  });

  // 获取物品列表
  socket.on('get_items_list', () => {
    adminManager.getItemsList(socket);
  });

  // 撤回邮件（已领取不可撤回）
  socket.on('revoke_mail', (data = {}) => {
    const { userId, mailId } = data;
    adminManager.revokeMail(socket, userId, mailId);
  });

  // 删除邮件记录
  socket.on('delete_mail', (data = {}) => {
    const { userId, mailId } = data;
    adminManager.deleteMail(socket, userId, mailId);
  });

  // 邮件模板：读取 / 保存 / 删除
  socket.on('get_mail_templates', () => {
    adminManager.getMailTemplates(socket);
  });

  socket.on('save_mail_template', (data = {}) => {
    adminManager.saveMailTemplate(socket, data);
  });

  socket.on('delete_mail_template', (data = {}) => {
    adminManager.deleteMailTemplate(socket, data.id);
  });

  // 定时邮件队列：读取 / 取消
  socket.on('get_scheduled_mails', () => {
    adminManager.getScheduledMails(socket);
  });

  socket.on('cancel_scheduled_mail', (data = {}) => {
    adminManager.cancelScheduledMail(socket, data.jobId);
  });

  // 获取成就列表（管理员用，返回所有成就定义供添加成就模态框使用）
  socket.on('get_achievements_list', () => {
    if (!adminManager.checkAdminAuth(socket)) {
      socket.emit('achievements_list', { categories: [], error: '未授权' });
      return;
    }
    try {
      const categoriesObj = achievementManager.getAchievementsByCategory({});
      const categories = Object.values(categoriesObj);
      socket.emit('achievements_list', { categories });
    } catch (err) {
      logger.error('获取成就列表失败', { error: err.message });
      socket.emit('achievements_list', { categories: [] });
    }
  });

  // 获取用户选择列表
  socket.on('get_users_select_list', (data) => {
    adminManager.getUsersForSelect(socket, data.keyword);
  });

  // 获取经验值获取记录
  socket.on('get_exp_records', (data) => {
    adminManager.getExpRecords(socket, data || {});
  });

  // 获取星钻获取/消费记录
  socket.on('get_coin_records', (data) => {
    adminManager.getCoinRecords(socket, data || {});
  });

  // 获取邮件发送/领取记录
  socket.on('get_mail_records', (data) => {
    adminManager.getMailRecords(socket, data || {});
  });

  // ========== 系统设置管理 ==========
  // 获取所有可编辑的系统设置
  socket.on('get_system_settings', () => {
    try {
      if (!adminManager.checkAdminAuth(socket)) return;
      const settings = runtimeConfig.getAllSettings();
      const categories = runtimeConfig.getCategories();
      socket.emit('system_settings', { success: true, settings, categories });
    } catch (err) {
      logger.error('获取系统设置失败', { error: err.message });
      socket.emit('system_settings', { success: false, error: err.message });
    }
  });

  // 更新单个系统设置
  socket.on('update_system_setting', (data) => {
    try {
      if (!adminManager.checkAdminAuth(socket)) return;
      const { key, value } = data || {};
      if (!key) {
        socket.emit('setting_updated', { success: false, error: '缺少配置项key' });
        return;
      }
      const result = runtimeConfig.updateSetting(key, value);
      socket.emit('setting_updated', result);
    } catch (err) {
      logger.error('更新系统设置失败', { error: err.message });
      socket.emit('setting_updated', { success: false, error: err.message });
    }
  });

  // 重置单个设置为默认值
  socket.on('reset_system_setting', (data) => {
    try {
      if (!adminManager.checkAdminAuth(socket)) return;
      const { key } = data || {};
      if (!key) {
        socket.emit('setting_reset', { success: false, error: '缺少配置项key' });
        return;
      }
      const result = runtimeConfig.resetSetting(key);
      socket.emit('setting_reset', result);
    } catch (err) {
      logger.error('重置系统设置失败', { error: err.message });
      socket.emit('setting_reset', { success: false, error: err.message });
    }
  });

  // 重置所有设置为默认值
  socket.on('reset_all_settings', () => {
    try {
      if (!adminManager.checkAdminAuth(socket)) return;
      const result = runtimeConfig.resetAllSettings();
      socket.emit('all_settings_reset', result);
    } catch (err) {
      logger.error('重置所有系统设置失败', { error: err.message });
      socket.emit('all_settings_reset', { success: false, error: err.message });
    }
  });

  // ========== 实时日志 ==========
  socket.on('subscribe_logs', () => {
    if (!adminManager.checkAdminAuth(socket)) return;
    adminManager.subscribeLogs(socket);
  });

  socket.on('unsubscribe_logs', () => {
    adminManager.unsubscribeLogs(socket);
  });

  socket.on('get_log_files', () => {
    if (!adminManager.checkAdminAuth(socket)) return;
    adminManager.getLogFiles(socket);
  });

  socket.on('read_log_file', (data) => {
    if (!adminManager.checkAdminAuth(socket)) return;
    adminManager.readLogFile(socket, data?.filename, data?.lines || 200);
  });

  // ========== 系统更新 ==========
  socket.on('get_update_status', () => {
    if (!adminManager.checkAdminAuth(socket)) return;
    socket.emit('update_status', updateManager.getPublicStatus());
  });

  socket.on('update_upload_chunk', async (data) => {
    if (!adminManager.checkAdminAuth(socket)) return;
    try {
      const result = await updateManager.saveUploadedChunk(
        Buffer.from(data.chunk), data.index, data.total, data.uploadId
      );
      socket.emit('update_upload_progress', result);
    } catch (err) {
      socket.emit('update_upload_error', { message: err.message });
    }
  });

  socket.on('update_start_upload', async (data) => {
    if (!adminManager.checkAdminAuth(socket)) return;
    try {
      if (!config.update.enabled) {
        return socket.emit('update_error', { message: '更新功能未启用' });
      }
      if (updateManager.status && updateManager.status.status === 'in_progress') {
        return socket.emit('update_error', { message: '已有更新正在进行中' });
      }
      const result = await updateManager.assembleUpload(
        data.uploadId, data.filename, data.size, data.hash
      );
      socket.emit('update_upload_ready', { size: result.size });
    } catch (err) {
      socket.emit('update_error', { message: err.message });
    }
  });

  socket.on('update_start', () => {
    if (!adminManager.checkAdminAuth(socket)) return;
    try {
      if (!config.update.enabled) {
        return socket.emit('update_error', { message: '更新功能未启用' });
      }
      if (updateManager.status && updateManager.status.status === 'in_progress') {
        return socket.emit('update_error', { message: '已有更新正在进行中' });
      }
      socket.emit('update_started', { message: '更新开始执行' });
      updateManager.startUpdate().catch(err => {
        logger.error('更新执行失败', { error: err.message });
      });
    } catch (err) {
      socket.emit('update_error', { message: err.message });
    }
  });

  socket.on('update_cancel', () => {
    if (!adminManager.checkAdminAuth(socket)) return;
    try {
      updateManager.cancelUpdate();
      socket.emit('update_cancelled', { message: '更新已取消' });
    } catch (err) {
      socket.emit('update_error', { message: err.message });
    }
  });

  socket.on('update_rollback', (data) => {
    if (!adminManager.checkAdminAuth(socket)) return;
    try {
      if (!data || !data.backupName) {
        return socket.emit('update_error', { message: '请指定要回滚的备份' });
      }
      socket.emit('update_rollback_started', { message: '开始回滚，服务将重启' });
      updateManager.manualRollback(data.backupName).catch(err => {
        logger.error('回滚失败', { error: err.message });
      });
    } catch (err) {
      socket.emit('update_error', { message: err.message });
    }
  });

  socket.on('update_delete_backup', (data) => {
    if (!adminManager.checkAdminAuth(socket)) return;
    try {
      if (!data || !data.backupName) return;
      updateManager.deleteBackup(data.backupName);
      socket.emit('update_backup_deleted', { backupName: data.backupName });
      socket.emit('update_status', updateManager.getPublicStatus());
    } catch (err) {
      socket.emit('update_error', { message: err.message });
    }
  });

  // ========== 管理员操作追踪中间件 ==========
  const TRACE_ADMIN_EVENTS = new Set([
    'admin_account_login', 'admin_user_token_login',
    'kick_user', 'end_game', 'broadcast', 'reset_game',
    'update_config', 'maintenance_mode', 'maintenance_schedule',
    'mute_user', 'unmute_user', 'delete_account',
    'modify_user_exp', 'grant_starcoins', 'grant_exp', 'grant_items',
    'send_mail_to_user', 'send_mail_batch', 'send_mail_all',
    'revoke_mail', 'delete_mail', 'save_mail_template', 'delete_mail_template', 'cancel_scheduled_mail',
    'add_user_achievement', 'remove_user_achievement', 'reset_user_achievements',
    'cleanup_data',
    'update_backup_db', 'update_restore_backup', 'update_apply_update',
    'update_upload_package', 'update_set_channel', 'update_delete_backup',
    'update_start_upload', 'update_start', 'update_cancel', 'update_rollback',
    'update_system_setting', 'reset_system_setting', 'reset_all_settings'
  ]);

  socket.use(([event, ...args], next) => {
    if (TRACE_ADMIN_EVENTS.has(event)) {
      const adminInfo = adminManager.adminSockets.get(socket.id);
      if (adminInfo) {
        const data = args[0] || {};
        operationLogger.logSocketEvent(adminInfo.accountId || '', adminInfo.username || '管理员', event, data, { category: 'admin' }).catch(() => { });
      }
    }
    next();
  });

  // 断开连接
  socket.on('disconnect', () => {
    adminManager.handleAdminDisconnect(socket);
  });

  // 错误处理
  socket.on('error', (err) => {
    logger.error('管理员Socket错误', { socketId: socket.id, error: err.message });
  });
});

// ========== 定时任务 ==========

// 定时邮件调度（每 30 秒检查是否有到期的定时邮件）
if (accountManager && typeof accountManager.startMailScheduler === 'function') {
  accountManager.startMailScheduler();
}

// 检查不活跃用户（每5分钟）
setInterval(() => {
  const result = userManager.checkInactiveUsers(io);
  if (result.inactiveCount > 0 || result.warningCount > 0) {
    logger.info('检查不活跃用户', {
      inactiveCount: result.inactiveCount,
      warningCount: result.warningCount
    });
  }
}, 300000);

// 保存统计数据（每10分钟）
setInterval(() => {
  userManager.saveStats().catch(err => {
    logger.error('保存统计数据失败', { error: err.message });
  });
}, 600000);

// 每天0点检查邮件触发器（VIP每日礼包等）
// 计算到下一个0点的时间，用 setTimeout 递归，避免 setInterval 频繁检查
function scheduleDailyMailTrigger() {
  const now = new Date();
  const nextMidnight = new Date(now);
  nextMidnight.setHours(24, 0, 0, 0); // 下一个0点
  const delay = nextMidnight.getTime() - now.getTime();

  logger.info('邮件触发器-每日任务已计划', {
    nextRunAt: nextMidnight.toLocaleString('zh-CN', { hour12: false }),
    delayMinutes: Math.round(delay / 60000)
  });

  setTimeout(async () => {
    if (!accountManager || !accountManager.checkAndSendAllTriggers) return;
    try {
      const results = await accountManager.checkAndSendAllTriggers();
      logger.info('邮件触发器-每日任务执行完成', {
        vipDailySent: results.vipDaily?.sent || 0,
        vipDailyTotal: results.vipDaily?.total || 0
      });
    } catch (err) {
      logger.error('邮件触发器-每日任务执行失败', { error: err.message });
    }
    // 递归调用，计划下一天的0点
    scheduleDailyMailTrigger();
  }, delay);
}
scheduleDailyMailTrigger();

// ========== 启动服务器 ==========

const PORT = config.server.port;
const HOST = config.server.host;

server.listen(PORT, HOST, async () => {
  const os = require('os');
  const interfaces = os.networkInterfaces();
  const addresses = [];

  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        addresses.push(iface.address);
      }
    }
  }

  const displayHost = addresses.length > 0 ? addresses[0] : 'localhost';

  let accountCount = 0;
  let gameCount = 0;
  let chatCount = 0;
  let mailCount = 0;
  let inventoryCount = 0;
  try {
    const accounts = await dataStore.read('accounts');
    accountCount = accounts.length;
    const games = await dataStore.read('games');
    gameCount = games.length;
    const chats = await dataStore.read('chats');
    chatCount = chats.length;
    const mails = await dataStore.read('mails');
    mailCount = mails.length;
    const inventory = await dataStore.read('inventory');
    inventoryCount = inventory.length;
  } catch (e) {
    // 数据文件可能不存在
  }

  const memoryUsage = process.memoryUsage();
  const memoryMB = Math.round(memoryUsage.rss / 1024 / 1024);
  const heapMB = Math.round(memoryUsage.heapUsed / 1024 / 1024);

  logger.info('服务器启动成功', {
    port: PORT,
    host: HOST,
    env: config.server.env,
    version: versionManager.getServerVersion(),
    accounts: accountCount,
    games: gameCount,
    chats: chatCount,
    mails: mailCount,
    inventory: inventoryCount,
    memoryMB: memoryMB,
    heapMB: heapMB,
    nodeVersion: process.version,
    platform: process.platform
  });

  console.log(`=================================`);
  console.log(`🎮 游戏服务器已启动`);
  console.log(`📍 地址: http://${displayHost}:${PORT}`);
  console.log(`🔧 管理后台: http://${displayHost}:${PORT}/admin`);
  console.log(`=================================`);
  console.log(`📊 数据统计: ${accountCount} 账号 | ${gameCount} 对局 | ${chatCount} 聊天 | ${mailCount} 邮件`);
  console.log(`💾 内存占用: ${memoryMB}MB (Heap: ${heapMB}MB)`);
  console.log(`=================================`);

  if (addresses.length > 1) {
    console.log(`📶 其他可用地址:`);
    addresses.slice(1).forEach(addr => {
      console.log(`   - http://${addr}:${PORT}`);
    });
  }

  // 服务器启动后立即检查一次邮件触发器（VIP每日礼包等）
  setTimeout(async () => {
    if (!accountManager || !accountManager.checkAndSendAllTriggers) return;
    try {
      const results = await accountManager.checkAndSendAllTriggers();
      logger.info('服务器启动-邮件触发器执行完成', {
        vipDailySent: results.vipDaily?.sent || 0,
        vipDailyTotal: results.vipDaily?.total || 0
      });
    } catch (err) {
      logger.error('服务器启动-邮件触发器执行失败', { error: err.message });
    }
  }, 3000);

  // 启动后检查更新状态（重启后验证更新是否成功）
  setTimeout(() => {
    updateManager.verifyStartup().catch(err => {
      logger.error('更新状态验证失败', { error: err.message });
    });
  }, 5000);
});

// 优雅关闭
process.on('SIGTERM', async () => {
  logger.info('收到SIGTERM信号，开始优雅关闭...');

  // 通知所有用户
  io.emit('server_shutdown', { message: '服务器即将维护，请保存游戏进度' });

  // 保存数据
  await userManager.saveStats();
  try {
    await operationLogger.flushIndexes();
  } catch (e) { /* 忽略索引刷盘失败 */ }

  // 关闭服务器
  server.close(() => {
    logger.info('服务器已关闭');
    process.exit(0);
  });
});

process.on('SIGINT', async () => {
  logger.info('收到SIGINT信号，开始优雅关闭...');

  io.emit('server_shutdown', { message: '服务器即将维护，请保存游戏进度' });
  await userManager.saveStats();
  try {
    await operationLogger.flushIndexes();
  } catch (e) { /* 忽略索引刷盘失败 */ }

  server.close(() => {
    logger.info('服务器已关闭');
    process.exit(0);
  });
});

// 未捕获异常处理
// Node.js 官方建议：未捕获异常后进程状态不可预测，应记录日志后退出，
// 由外部进程管理器（pm2/系统服务）负责重启。这里保留 3 秒写日志缓冲再退出。
let isShuttingDown = false;
process.on('uncaughtException', (err) => {
  if (isShuttingDown) return;
  isShuttingDown = true;
  logger.error('未捕获的异常，进程将退出', { error: err.message, stack: err.stack });
  setTimeout(() => process.exit(1), 3000);
});

process.on('unhandledRejection', (reason, promise) => {
  // 直接打 { reason } 时 Error 会被序列化成 {}，看不出原因，这里补上 message/stack
  logger.error('未处理的Promise拒绝', {
    error: reason instanceof Error ? reason.message : String(reason),
    stack: reason instanceof Error ? reason.stack : undefined
  });
});
