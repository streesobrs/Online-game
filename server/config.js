const path = require('path');
const fs = require('fs');

// 默认版本号（当 version.json 不存在时使用）
const DEFAULT_VERSION = { major: 1, minor: 0, patch: 0, build: 100 };

// 获取 version.json 的存储路径（兼容开发和 pkg 打包环境）
function getVersionJsonPath() {
  const isPkg = typeof process.pkg !== 'undefined';
  if (isPkg) {
    return path.join(path.dirname(process.execPath), 'version.json');
  }
  return path.join(__dirname, 'version.json');
}

// 从 version.json 加载完整版本数据
function loadVersionData() {
  const versionPath = getVersionJsonPath();

  // pkg 打包环境：如果外部没有 version.json，尝试从打包资源复制
  const isPkg = typeof process.pkg !== 'undefined';
  if (isPkg && !fs.existsSync(versionPath)) {
    try {
      const internalPath = path.join(__dirname, 'version.json');
      if (fs.existsSync(internalPath)) {
        const data = fs.readFileSync(internalPath, 'utf8');
        fs.writeFileSync(versionPath, data, 'utf8');
        console.info('已从打包资源复制 version.json 到程序目录');
      }
    } catch (err) {
      console.warn('复制 version.json 失败:', err.message);
    }
  }

  try {
    if (fs.existsSync(versionPath)) {
      const data = JSON.parse(fs.readFileSync(versionPath, 'utf8'));
      return {
        major: data.major || DEFAULT_VERSION.major,
        minor: data.minor || DEFAULT_VERSION.minor,
        patch: data.patch || DEFAULT_VERSION.patch,
        build: data.build || DEFAULT_VERSION.build
      };
    }
  } catch (err) {
    console.warn('读取 version.json 失败，使用默认版本:', err.message);
  }
  return { ...DEFAULT_VERSION };
}

// 构建版本字符串
function buildVersionString(v) {
  return `${v.major}.${v.minor}.${v.patch}.${v.build}`;
}

// 保存版本数据到 version.json
function saveVersionData(versionData) {
  try {
    const versionPath = getVersionJsonPath();
    fs.writeFileSync(versionPath, JSON.stringify(versionData, null, 2), 'utf8');
    return true;
  } catch (err) {
    console.error('保存 version.json 失败:', err.message);
    return false;
  }
}

// 加载并构建版本数据对象
const _versionData = loadVersionData();

function getStorageRoot() {
  if (process.env.STORAGE_ROOT) {
    return process.env.STORAGE_ROOT;
  }
  const isPkg = typeof process.pkg !== 'undefined';
  if (isPkg) {
    return path.dirname(process.execPath);
  } else {
    return path.join(__dirname, '..');
  }
}

const storageRoot = getStorageRoot();

module.exports = {
  // 版本号相关（统一从 version.json 加载，作为项目唯一版本数据源）
  version: buildVersionString(_versionData),  // 完整版本号: "major.minor.patch.build"
  versionData: {                              // 完整版本数据对象
    major: _versionData.major,
    minor: _versionData.minor,
    patch: _versionData.patch,
    build: _versionData.build,
    version: buildVersionString(_versionData),
    displayVersion: `${_versionData.major}.${_versionData.minor}.${_versionData.patch}`
  },

  // 版本号操作方法（供 VersionManager 等模块使用）
  _versionInternals: {
    getVersionJsonPath,
    loadVersionData,
    saveVersionData,
    buildVersionString,
    DEFAULT_VERSION,
    reload() {
      Object.assign(_versionData, loadVersionData());
      return _versionData;
    },
    incrementBuild() {
      _versionData.build += 1;
      saveVersionData(_versionData);
      return buildVersionString(_versionData);
    },
    updateVersion(major, minor, patch) {
      if (major !== undefined) _versionData.major = major;
      if (minor !== undefined) _versionData.minor = minor;
      if (patch !== undefined) _versionData.patch = patch;
      saveVersionData(_versionData);
      return buildVersionString(_versionData);
    }
  },

  // ========== 服务器基础配置 ==========
  server: {
    port: process.env.PORT || 8080,
    host: process.env.HOST || '0.0.0.0',
    env: process.env.NODE_ENV || 'development',
    // 是否信任反向代理转发来的客户端 IP（X-Forwarded-For / X-Real-IP）。
    // 仅当服务部署在 Nginx/CDN 等可信代理之后才可开启，直连时开启会允许客户端伪造 IP。
    trustProxy: String(process.env.TRUST_PROXY || '').toLowerCase() === 'true',
    // Socket.IO 实时通信配置
    socket: {
      pingTimeout: 120000,        // ping超时时间（毫秒），超过此时间无响应判定为断开（2分钟）
      pingInterval: 30000,        // ping心跳包发送间隔（毫秒）（30秒）
      upgradeTimeout: 10000,      // 协议升级超时时间（毫秒）（10秒）
      maxHttpBufferSize: 1e6      // HTTP最大缓冲区大小（字节），限制单条消息大小（1MB）
    },
    // HTTP 请求体限制
    http: {
      bodyLimit: '10mb'           // Express请求体最大大小（用于上传头像等）
    }
  },

  // ========== 管理员后台配置 ==========
  admin: {
    // 静态管理员令牌：只有在显式配置 ADMIN_TOKEN 环境变量时才启用。
    // 不再提供内置默认值，避免源码泄露后任何人都能获得后台权限。
    token: process.env.ADMIN_TOKEN || null,
    requireStaticTokenLength: 24,                  // 静态Token最小长度，过短会被拒绝
    updateInterval: 2000,                          // 管理后台数据自动刷新间隔（毫秒）
    tokenExpiry: 24 * 60 * 60 * 1000,              // 管理员登录Token有效期（24小时）
    maxActiveSessions: 3,                          // 同一管理员最大同时在线会话数
    enableDynamicTokens: true,                     // 是否启用动态Token生成
    tokenCleanupInterval: 5 * 60 * 1000,           // 过期Token定期清理间隔（5分钟）
    tokenBytes: 32,                                // 动态Token随机字节数（64位十六进制）
    defaultMuteMinutes: 10,                        // 管理员一键禁言默认时长（分钟）
    allowedUsernames: process.env.ADMIN_USERNAMES ? process.env.ADMIN_USERNAMES.split(',') : ['admin'],
    upgradeKey: process.env.ADMIN_UPGRADE_KEY || null   // 未配置时由 server.js 每次启动生成临时密钥并写入日志
  },

  // ========== 系统运维配置 ==========
  system: {
    maintenanceEnabled: false,                      // 维护模式开关
    maintenanceMessage: '系统维护中，请稍后再试',     // 维护提示消息
    maintenanceBlockNewGames: true,                 // 维护中阻止开新局
    maintenanceBlockChat: false,                    // 维护中阻止聊天
    maintenanceBlockShop: true,                     // 维护中阻止商城购买
    maintenanceBlockMail: true,                     // 维护中阻止邮件发送
    maintenanceBlockRegister: true,                 // 维护中阻止新用户注册
    maintenanceBlockProfile: false,                 // 维护中阻止修改资料
    maintenanceKickOnEnable: false,                 // 开启维护时是否踢出所有玩家
    maintenanceCountdownMinutes: 0,                 // 维护预计时长（分钟），0为不确定
    maintenanceNoticeMinutes: 5                     // 开启维护前提前通知分钟数
  },

  // ========== 游戏基础配置 ==========
  game: {
    types: {
      GOBANG: 'gobang',
      GO: 'go',
      CHINESE_CHESS: 'chinese-chess',
      SNAKE: 'snake'
    },
    maxWaitTime: 300000,                           // 匹配队列最大等待时间（5分钟）
    maxGameTime: 3600000,                          // 单局游戏最大时长（1小时），超时强制结束
    inactivityTimeout: 30 * 60 * 1000,             // 玩家长时间无操作超时（30分钟）
    challengeTimeout: 60000,                        // 好友挑战请求超时时间（60秒）
    gameIdSuffixLength: 9,                         // 游戏ID随机后缀长度（位）
    boardSizes: {
      gobang: 19,                                   // 五子棋棋盘 19×19（与 GameManager.initializeGobangBoard 一致）
      go: 21,                                       // 围棋棋盘 21×21（与 GameManager.initializeGoBoard 一致）
      chineseChess: { rows: 10, cols: 9 }           // 中国象棋棋盘 10行×9列
    }
  },

  // ========== 数据存储路径 ==========
  paths: {
    data: path.join(storageRoot, 'data'),
    logs: path.join(storageRoot, 'logs'),
    accounts: path.join(storageRoot, 'data', 'accounts'),
    games: path.join(storageRoot, 'data', 'games'),
    stats: path.join(storageRoot, 'data', 'stats.json')
  },

  // ========== 日志配置 ==========
  log: {
    level: process.env.LOG_LEVEL || 'info',         // 日志级别: debug/info/warn/error
    maxFiles: 7,                                     // 日志文件最大保留天数
    maxSize: '10m',                                  // 单个日志文件最大大小
    adminBufferSize: 500,                            // 管理后台实时日志缓冲区大小（条）
    adminMaxDisplay: 1000,                           // 管理后台日志页面最大显示条数
    adminFileReadLines: 500,                         // 查看历史日志文件时默认读取行数
    adminFileReadMaxLines: 2000                      // 查看历史日志文件时最大允许读取行数
  },

  // ========== 用户权限配置 ==========
  permissions: {
    // 游客权限
    guest: {
      canPlayGames: true, canChat: true, canViewLeaderboard: true,
      canViewProfiles: false, canEditProfile: false, canChangePassword: false,
      canSaveStats: false, canCreateRooms: false, canInviteFriends: false,
      maxGamesPerDay: 10, maxChatMessages: 50
    },
    // 注册用户权限
    registered: {
      canPlayGames: true, canChat: true, canViewLeaderboard: true,
      canViewProfiles: true, canEditProfile: true, canChangePassword: true,
      canSaveStats: true, canCreateRooms: true, canInviteFriends: true,
      maxGamesPerDay: 100, maxChatMessages: 500
    },
    // 管理员权限
    admin: {
      canPlayGames: true, canChat: true, canViewLeaderboard: true,
      canViewProfiles: true, canEditProfile: true, canChangePassword: true,
      canSaveStats: true, canCreateRooms: true, canInviteFriends: true,
      canManageUsers: true, canManageGames: true, canViewSystemStats: true,
      maxGamesPerDay: 1000, maxChatMessages: 1000
    }
  },

  // ========== API限流配置 ==========
  rateLimit: {
    windowMs: 60000,                                // 限流统计时间窗口（1分钟）
    maxRequests: 100                                // 窗口内最大请求数
  },

  // ========== 个人主页隐私默认配置 ==========
  // true = 公开（所有人可见），false = 仅自己可见
  // account.privacy 缺失时使用这些默认值，旧用户无需迁移
  // 注：level/exp 永远公开、currency 永远不对外显示，不在此列表中
  privacyDefaults: {
    bio: true,              // 个性签名
    createdAt: true,        // 注册时间
    isAdmin: true,          // 是否管理员
    stats: true,            // 战绩统计（对局/胜/负/胜率/连胜）
    achievements: true,     // 徽章/成就
    loginCount: false,      // 登录次数
    lastLogin: false,       // 最后登录时间
    lastSeen: false,        // 最后在线时间
  },

  // ========== FFmpeg配置（GIF头像压缩） ==========
  ffmpeg: {
    path: process.env.FFMPEG_PATH || null,          // ffmpeg可执行文件路径（null为自动检测）
    maxSize: 512,                                   // GIF最大尺寸（像素）
    fps: 15,                                        // GIF帧率
    maxColors: 128,                                 // GIF调色板颜色数
    timeout: 30000,                                 // 单个GIF处理最大时长（30秒）
    versionCheckTimeout: 2000,                      // ffmpeg版本检测超时（毫秒）
    registryQueryTimeout: 3000                      // Windows注册表查询超时（毫秒）
  },

  // ========== 安全与认证配置 ==========
  security: {
    passwordHashIterations: 210000,                 // PBKDF2密码哈希迭代次数（越高越安全但越慢）
    passwordKeyLength: 64,                          // 密码哈希密钥长度（字节）
    passwordSaltBytes: 16,                          // 密码盐值随机字节数
    userIdBytes: 8,                                 // 注册用户ID随机字节数（16位十六进制）
    guestUserIdBytes: 4,                            // 游客/会话级短ID字节数（8位十六进制）
    sessionTokenBytes: 16,                          // 会话Token随机字节数（32位十六进制）
    sessionTokenExpiry: 7 * 24 * 60 * 60 * 1000,   // 会话Token有效期（7天）
    randomIdSuffixLength: 5,                        // 交易记录等随机ID后缀长度
    adminTokenBytes: 32                             // 管理员动态Token随机字节数
  },

  // ========== 经验值系统配置 ==========
  exp: {
    baseExpPerLevel: 100,                           // 等级经验基数（每级所需经验 = (level-1) × 该值）
    // 按等级段的经验获取倍率（高等级倍率越高，升级越快）
    levelMultipliers: {
      low: { maxLevel: 10, multiplier: 1.0 },       // Lv1-10：1倍经验
      mid: { maxLevel: 20, multiplier: 1.5 },       // Lv11-20：1.5倍经验
      high: { maxLevel: 30, multiplier: 2.0 },      // Lv21-30：2倍经验
      veryHigh: { maxLevel: 40, multiplier: 2.5 },  // Lv31-40：2.5倍经验
      max: { multiplier: 3.0 }                       // Lv41+：3倍经验
    },
    weekendMultiplier: 1.5,                         // 周末经验倍率
    weekendHolidayMultiplier: 1.5,                  // 周末+节假日叠加倍率
    defaultHolidayMultiplier: 2.0,                  // 节假日API获取失败时的默认倍率
    workdayMultiplier: 1.0,                         // 补班日（调休上班）倍率（无加成）
    // 道具经验倍率
    itemMultipliers: {
      doubleExp: 2.0,                               // 双倍经验卡倍率
      tripleExp: 3.0                                // 三倍经验卡倍率
    },
    vipDefaultMultiplier: 2.0,                      // VIP月卡默认经验加成倍率
    expToCoinRatio: 10,                             // 经验兑换星钻比率（每10点经验兑换1星钻）
    levelUpCoinReward: 50,                          // 每升1级奖励星钻数量
    defaultQueryLimit: 50                           // 经验记录默认查询条数
  },

  // ========== 节假日经验倍率配置 ==========
  holidays: {
    // 固定日期的普通节假日（2倍经验），格式 MMDD
    majorHolidays: {
      '0101': 2.0,    // 元旦
      '0501': 2.0,    // 劳动节
      '0405': 2.0,    // 清明节（近似日期，实际以API返回为准）
      '0622': 2.0,    // 端午节（近似日期）
      '0929': 2.0,    // 中秋节（近似日期）
    },
    majorHolidayMultiplier: 2.5,                    // 重大节假日倍率（春节/除夕/国庆节，由API名称匹配）
    normalHolidayMultiplier: 2.0                    // 普通节假日倍率
  },

  // ========== 对战经验奖励配置 ==========
  gameRewards: {
    // PvP玩家对战基础经验
    pvp: {
      win: 300,                                     // 胜利奖励经验
      draw: 150,                                    // 平局奖励经验
      lose: 75                                      // 失败安慰经验
    },
    // AI对战基础经验
    ai: {
      win: 200,                                     // 胜利奖励经验
      draw: 100,                                    // 平局奖励经验
      lose: 50                                      // 失败安慰经验
    },
    // AI难度倍率（基础经验 × 难度倍率 = 实际获得）
    aiDifficultyMultiplier: {
      easy: 1.0,                                    // 简单难度：1倍
      medium: 1.5,                                  // 中等难度：1.5倍
      hard: 2.0,                                    // 困难难度：2倍
      evolve: 2.5                                   // 进化难度：2.5倍
    },
    quickGameThreshold: 5 * 60 * 1000,              // 快速游戏判定（5分钟内结束，经验打折）
    slowGameThreshold: 15 * 60 * 1000               // 慢速游戏判定（15分钟以上，经验加成）
  },

  // ========== AI 自主学习配置（五子棋 / 中国象棋 / 围棋的 hard / evolve）==========
  aiLearning: {
    enabled: true,
    games: ['gobang', 'chinese-chess', 'go'],       // 三款联机棋种各自独立模型文件
    difficulties: ['hard', 'evolve'],               // 仅困难及以上参与学习与使用学习权重
    learningRate: 0.02,                             // 每局倍率梯度步长
    regularization: 0.01,                           // 向基线回归的正则强度，防止漂移
    advantageTemperature: 50,                       // 基线策略 softmax 温度（相对优势信用分配）
    advantageCandidates: 12,                        // 每个决策点枚举的备选落点数
    streakDamping: 0.2,                             // 连胜/连败超过 2 局后的学习率衰减
    minMoves: 6,                                    // 少于该步数的对局不学习（异常/中途退出）
    minGamesForStats: 8,                            // 开局库/局面统计生效前的最低学习局数
    difficultyWeight: { hard: 0.6, evolve: 1.0 },   // 进化档样本权重更高
    maxOpeningEntries: 300,                         // 开局库最大键数
    maxPositionEntries: 800,                        // 局面统计最大键数
    evolve: {
      timeBudgetMs: 380,                            // 迭代加深搜索时间预算（worker 内执行，不阻塞主线程）
      maxDepth: 10,                                 // 迭代加深最大层数
      candidateLimit: 16,                           // 根层候选池（困难档保持 10）
      vcfMaxDepth: 8,                               // VCF 连续冲四逼胜搜索深度
      vcfBranchLimit: 4,                            // VCF 每层最大分支数
      chess: {                                      // 象棋进化档（worker 内执行）
        timeBudgetMs: 380, maxDepth: 4, candidateLimit: 14, moveLimit: 14
      },
      go: {                                         // 围棋进化档（worker 内执行）
        timeBudgetMs: 420, maxDepth: 3, candidateLimit: 16
      }
    }
  },

  // ========== 贪吃蛇游戏奖励配置 ==========
  snakeRewards: {
    winScoreThreshold: 100,                         // 胜利分数阈值（达到该分数判定胜利）
    baseExp: 50,                                    // 游戏结束基础经验奖励
    expPerScoreDivisor: 2                           // 经验换算除数（每N分1经验，即分数/2）
  },

  // ========== 消消乐游戏奖励配置 ==========
  match3Rewards: {
    baseExp: 30,                                    // 单局结束基础经验奖励
    expPerScoreDivisor: 300,                        // 闯关模式经验换算除数（每N分1经验；闯关一局得分几千，配 perTile=30 刚好）
    endlessExpPerScoreDivisor: 60,                  // 无尽模式经验换算除数（无尽一局能打到数十万分，尺度大 100 倍，除数须同比下调）
    endless3ExpPerScoreDivisor: 1200,               // 三色爽局经验换算除数（一局可打到数百万分，是标准无尽的约 20 倍尺度；
    // 取 1200 让它的「经验/分钟」与标准无尽大致同档，不因为分高就爆经验）
    starBonus: 20,                                  // 闯关模式每颗星额外经验（仅闯关生效）
    maxScorePerMove: 25000,                         // 单步最高合理得分（反刷分：score ≤ moves × 本值）
    // 客户端按颜色数缩放得分后，实测单步极值：4色8948 / 5色12498 / 6色5148 / 7色4961 / 8色5871
    // 取约 2 倍余量避免误杀正常长连锁；改 client-v2 的 COLOR_SCORE_MULTIPLIER 后需同步复核
    endless3MaxScorePerMove: 60000,                 // 三色爽局的单步上限（同上规则）
    // 固定 3 色连锁极长，实测人类水平每步均分约 16,600、单步最高约 15 万，故单独放宽到 60000（约 3.6 倍余量）
    rogueExpFloorFactor: 1.16,                      // 肉鸽试炼经验换算系数：经验 = ⌊到达层数² × 本值⌋ × 局外「经验共鸣」
    // 不再按「整轮总分 ÷ 除数」换算：深层得分倍率能堆到 ×45，标定实测满级玩家整轮总分是未养成者的 72 倍，
    // 按分发等于把「堆分」直接白送成账号等级。系数 1.16 让第 30 层 ≈ 1044 经验，与旧版（30 + 4709万/45000 ≈ 1076）同档，
    // 未养成玩家的一轮收益基本不变，只有后期那条爆发被压平（第 39 层约 1764 × 倍率）
    // （改 config.js / perks.js 的 ROGUE 数值后需重跑 tests/match3-rogue-balance.mjs 复核此项）
    rogueMaxScorePerMove: 18000000,                 // 肉鸽试炼的单步上限（同上规则）
    // 肉鸽是娱乐玩法且分数尺度刻意放大：层数成长祝福（每深 1 层倍率再乘一档）+「同色磁石」，
    // 再叠加「极简主义」Lv3 把盘面压到 3 色（三色每步得分比 4 色高约 10 倍），满级 build 的整轮均步得分被推到百万量级。
    // 标定脚本（tests/match3-rogue-balance.mjs）实测「全满级」档 16 次 run 的整轮均步得分最高 4,628,416，
    // 故取 18000000（约 3.9 倍余量）——对正常玩家等同不设限，只兜底拦住明显伪造的上报
    // （改 perks.js 的祝福池、config.js 的 goalGrowth / magnetMult，或放开 minColors 后需重新标定此项）
    rogueAbyssCapGrowth: 1.33,                      // 深渊（31 层起）单步上限的每层放大系数
    // 上面这条固定上限只标定到「通关段」（1~30 层）。深渊段（31+）不适用固定上限：
    // 层数成长祝福线性放大得分倍率，本层目标分本身又按客户端 ROGUE.goalGrowth^(层数-1) 指数上涨，
    // 玩家为达标必然打出同量级的分（实测第 48 层整轮均步得分 2892 万，是固定上限的 1.6 倍，
    // 正常长局会被 score_per_move 误杀）。故深渊段把上限按同一条曲线放大，
    // 取值与客户端 ROGUE.goalGrowth 手工同步；改一边必须同步改另一边
    minMsPerMove: 300                               // 单步最短合理耗时毫秒（反刷分：durationMs ≥ moves × 本值）
  },

  // ========== 消消乐局内暂存（云同步，开发方案 5.4 / 8） ==========
  // 暂存 = 「未结算的一局」，客户端每次状态变化都写本地，云端按节奏收一份，
  // 于是换设备 / 清缓存后还能接着打。服务端只做校验与保管，不解释内容
  match3Session: {
    maxBytes: 32768,                                // 单份暂存的序列化上限（棋盘快照实测 2~4KB，留余量同时挡住异常载荷）
    maxAgeMs: 7 * 24 * 60 * 60 * 1000,              // 超过此时长视为过期：换季回来不该再提示「继续上一局」
    variants: ['endless', 'endless3', 'rogue']      // 允许云同步的玩法（兼作 variant 合法性校验白名单）
  },

  // ========== 肉鸽试炼局外养成（精华 / 祝福解锁与升级，开发方案 5.7） ==========
  // 这里是**权威**：精华余额、祝福等级、里程碑领取都只由服务端发放与扣减，客户端只展示与发起请求。
  // 数值与 client-v2/src/games/match3/config/config.js 的 ROGUE_META 是一份手工同步的镜像
  // （那边供引擎、图鉴与标定脚本使用）；改一边必须同步改另一边。
  match3Rogue: {
    // 局外 meta 存档版本号（开发方案 4.7）：服务端权威，随 match3_progress 下发，
    // 客户端 config.js 的 ROGUE_META.saveVer 是手工同步的镜像；改存档结构先升这里再写迁移步。
    // v1：只有 version 字段；v2：version 改名 saveVer，未知 key 进 _ext 透传袋
    saveVer: 2,
    // 稀有度 → 等级上限与费用（maxLevel=2 表示 lv1 之外还能升 1 次）
    rarities: {
      // 与客户端同表：普通 / 稀有 5 级，史诗 4 级
      common: { maxLevel: 5, unlockCost: 20, upgradeCost: 25, costGrowth: 1.5 },
      rare: { maxLevel: 5, unlockCost: 50, upgradeCost: 70, costGrowth: 1.5 },
      epic: { maxLevel: 4, unlockCost: 100, upgradeCost: 150, costGrowth: 1.5 }
    },
    // 单祝福等级封顶（覆盖稀有度默认上限）。
    // 极简主义封到 3 级：Lv1/2 只把 6 色降到 5/4 色；Lv3 是 1000 精华终极档，能压到 3 色
    // （3 色单步得分约暴涨 10 倍），故不再继续往上开
    perkCaps: {
      minimal: 3
    },
    // 单祝福单级升级定价覆盖：key=祝福 id，value={ 目标等级: 精华价 }。
    // 极简主义 Lv2→Lv3 这一跳收 1000（普通曲线只会算到几十精华，撑不起「终极档」定位）。
    // 与客户端 perks.js 里 minimal.costOverride 手工镜像
    perkCosts: {
      minimal: { 3: 1000 }
    },
    // 祝福池：id → 稀有度。服务端不需要祝福的具体效果，只要这张表来定价 + 校验 id 合法性；
    // 新增祝福必须两边同时登记（客户端 perks.js 的 rarity 字段 + 这里）
    perks: {
      supply: 'common', minimal: 'common', arsenal: 'common', bomber: 'common',
      scout: 'common', shield: 'common', shuffle: 'common', collector: 'common',
      taskcolor: 'common',
      focus: 'rare', rainbow: 'rare', deepsteps: 'rare',
      magnet: 'epic', abyss: 'epic', storm: 'epic', barrage: 'epic', bloodpact: 'epic'
    },
    // 共鸣树（跨轮常驻的局外增益）：id → 定义。与祝福共用同一张稀有度表与同一种精华，但**不进三选一池**。
    // 结构与客户端 perks.js 的 META_BUFFS 一一对应，改一边必须同步改另一边：
    // - rarity：定价用（数值节点的等级上限也由它决定）
    // - kind：'value' 数值节点（可逐级升级）/ 'mechanic' 机制节点（一次性解锁，上限固定 1，不看稀有度）
    // - requires：前置节点 id（连线）。买之前必须已点亮，客户端置灰、这里是权威拦截
    // - base / per：只有**结算侧**要用到的倍率才登记（经验 / 精华共鸣是服务端乘上去的）；
    //   其余节点（起始补给 / 常驻护盾 / 免费洗牌等）只在客户端局内生效，服务端不重算，故不登记效果
    buffs: {
      expboost: { rarity: 'epic', kind: 'value', requires: [], base: 1.2, per: 0.15 },
      essenceboost: { rarity: 'rare', kind: 'value', requires: ['expboost'], base: 1.1, per: 0.1 },
      harvest: { rarity: 'epic', kind: 'mechanic', requires: ['essenceboost'] },
      opening: { rarity: 'common', kind: 'value', requires: [] },
      rainbowgift: { rarity: 'rare', kind: 'value', requires: ['opening'] },
      planning: { rarity: 'epic', kind: 'mechanic', requires: ['rainbowgift'] },
      shieldwall: { rarity: 'common', kind: 'value', requires: [] },
      reshuffle: { rarity: 'common', kind: 'value', requires: ['shieldwall'] },
      rewind: { rarity: 'epic', kind: 'mechanic', requires: ['reshuffle'] }
    },
    // 机制节点参数（共鸣树末端的大节点，见客户端 config.js 的 ROGUE_META.mechanics）：
    // 只有「丰收闭环」是**结算侧**的——服务端要自己算，必须与客户端 essenceForRun 同口径；
    // 另两个（先手规划 / 时光倒流）只在客户端局内生效，登记在这里只为保持一份完整镜像
    mechanics: {
      harvest: { milestoneMult: 2, essencePerFloor: 2 },
      planning: { firstFloorMovesMult: 2, firstFloorPicks: 2 },
      rewind: { retriesPerRun: 1 }
    },
    // 角色 / 职业（开发方案 3.8，P5）：与客户端 rogue/characters.js 手工镜像。
    // 服务端不需要角色的数值细节，只登记「资格校验」够用的一层：解锁条件 + 角色自带起手。
    // - unlock：null=默认开放；{ stat, value }=某项 stats 达标；{ win }=通关次数达标
    // - startPerks / startRelics：仅为镜像留痕（角色起手在客户端注入，服务端不重算）
    characters: {
      sorcerer: { unlock: null, startPerks: ['focus'], startRelics: ['infinite_chain'] },
      guardian: { unlock: { stat: 'bestFloor', value: 15 }, startPerks: [], startRelics: ['guardian_ward'] },
      palette: { unlock: { win: 1 }, startPerks: ['magnet'], startRelics: ['recolor_pact'] },
      // 扩展 4 个角色（与客户端 characters.js 手工镜像）
      bounty: { unlock: { stat: 'bestFloor', value: 8 }, startPerks: ['supply'], startRelics: ['bounty_pact'] },
      bomber: { unlock: { stat: 'bossKills', value: 1 }, startPerks: ['bomber'], startRelics: ['bomb_primer'] },
      gambler: { unlock: { stat: 'runs', value: 5 }, startPerks: ['scout'], startRelics: ['loaded_dice'] },
      prism: { unlock: { stat: 'questsDone', value: 5 }, startPerks: ['rainbow'], startRelics: ['prism_pact'] }
    },
    defaultCharacter: 'sorcerer',
    // 进阶难度（开发方案 3.10，P6）：与客户端 config.js 的 ROGUE_META.ascension 手工镜像。
    // 服务端只用它算结算精华系数与夹住「已解锁最高进阶」（必须前一级有 win 记录才解锁下一级）
    ascension: {
      max: 10,
      essenceMultPerLevel: 0.05,   // 每高 1 阶，本轮精华 ×(1 + 0.05×阶)
      essenceMultCap: 1.5          // 系数上限：进阶 10 = ×1.5 封顶
    },
    // 硬核模式（开发方案 3.9，P6）：与客户端 config.js 的 ROGUE_META.hardcore 手工镜像。
    // 关掉全部局外加成换更高精华系数（叠加在进阶系数之上）；unlockWins=通关 N 次后开放
    hardcore: {
      unlockWins: 1,
      essenceMult: 1.5
    },
    startingPerks: ['supply', 'minimal', 'focus'],  // 新号初始解锁（必须都是成长类，保证开局三选一有牌）
    essenceDivisor: 5,                              // 本轮精华 = ⌊到达层数² / 这个数⌋
    depthEssencePerFloor: 1,                        // 每层精华底薪：平方曲线之外的线性部分（浅层保底）
    // 角色熟练度档位（出战轮数门槛）：与客户端 characters.js 的 MASTERY_TIERS 手工镜像。
    // 服务端只用它算「熟练度累计等级」类里程碑，不参与任何发放系数
    masteryTiers: [3, 8, 15],
    maxFloor: 100,                                  // 单轮层数上限：精华与经验都按它截断（正常打不到，只拦异常上报）
    maxEssencePerRun: 50000,                        // 单轮发放上限：正常 50 层也就 500 精华，只为拦住异常上报
    maxPicksPerRun: 50,                             // 单轮上报的祝福选取次数上限（统计字段，宽松校验）
    // 胜利闭环（开发方案 3.3）：通关固定精华 + 深渊 31+ 衰减增量基数（第 k 层深渊给 round(base/k)）
    winBonus: 200,
    abyssEssenceBase: 10,
    // Boss 表：与客户端 config.js 的 ROGUE_BOSSES 手工镜像。
    // 服务端不重算局内血量，但要用 depth / hpMult 做结算反刷分校验（win 必须真打过第 30 层），
    // rewardRarity 只是声明（保底抽牌在客户端发生，服务端无法也无需验证）
    bosses: {
      chain_warden: { depth: 10, biome: 'plain', name: '锁链守卫', hpMult: 1.5, rewardRarity: 'epic' },
      frost_reverent: { depth: 20, biome: 'frost', name: '霜蚀主教', hpMult: 1.6, rewardRarity: 'epic' },
      core_titan: { depth: 30, biome: 'core', name: '熔核巨神', hpMult: 1.0, rewardRarity: 'epic' }
    },
    // 图鉴收集里程碑（一次性领取，只发精华）
    // kind：unlocked=已解锁祝福数 / maxed=已满级祝福数 / all=集齐全部 /
    // buffs=共鸣树已点亮节点数 / runs=累计出战轮数 / floor=最深到达层 /
    // quests=累计完成局内任务数 / wins=通关次数 / boss=累计击败 Boss 数
    // 与客户端 config.js 的 ROGUE_META.milestones 手工镜像，顺序即展示分组顺序
    milestones: [
      // 祝福收集
      { id: 'unlock3', name: '解锁 3 种祝福', kind: 'unlocked', need: 3, reward: 20 },
      { id: 'unlock6', name: '解锁 6 种祝福', kind: 'unlocked', need: 6, reward: 40 },
      { id: 'unlock10', name: '解锁 10 种祝福', kind: 'unlocked', need: 10, reward: 80 },
      { id: 'unlockAll', name: '集齐全部祝福', kind: 'all', reward: 200 },
      { id: 'maxAny', name: '任意一张升到满级', kind: 'maxed', need: 1, reward: 30 },
      { id: 'max3', name: '3 张升到满级', kind: 'maxed', need: 3, reward: 120 },
      { id: 'max6', name: '6 张升到满级', kind: 'maxed', need: 6, reward: 260 },
      // 共鸣树
      { id: 'buff3', name: '点亮 3 个共鸣节点', kind: 'buffs', need: 3, reward: 60 },
      { id: 'buff6', name: '点亮 6 个共鸣节点', kind: 'buffs', need: 6, reward: 150 },
      { id: 'buffAll', name: '点亮整棵共鸣树', kind: 'buffs', need: 9, reward: 320 },
      // 历练挑战（进度取 stats）
      { id: 'run5', name: '出战 5 轮', kind: 'runs', need: 5, reward: 30 },
      { id: 'run20', name: '出战 20 轮', kind: 'runs', need: 20, reward: 100 },
      { id: 'floor10', name: '最深抵达第 10 层', kind: 'floor', need: 10, reward: 40 },
      { id: 'floor20', name: '最深抵达第 20 层', kind: 'floor', need: 20, reward: 100 },
      { id: 'quest20', name: '累计完成 20 个局内任务', kind: 'quests', need: 20, reward: 50 },
      { id: 'quest50', name: '累计完成 50 个局内任务', kind: 'quests', need: 50, reward: 130 },
      { id: 'win1', name: '通关 1 次', kind: 'wins', need: 1, reward: 150 },
      { id: 'win3', name: '通关 3 次', kind: 'wins', need: 3, reward: 360 },
      { id: 'boss3', name: '累计击败 3 个 Boss', kind: 'boss', need: 3, reward: 120 },
      { id: 'boss9', name: '累计击败 9 个 Boss', kind: 'boss', need: 9, reward: 300 },
      // 角色与熟练度（开发方案 5.7 调整）：chars=已解锁角色数 / mastery=熟练度等级之和
      { id: 'char3', name: '解锁 3 个角色', kind: 'chars', need: 3, reward: 80 },
      { id: 'charAll', name: '解锁全部 7 个角色', kind: 'chars', need: 7, reward: 220 },
      { id: 'mastery4', name: '角色熟练度累计 4 级', kind: 'mastery', need: 4, reward: 100 },
      { id: 'mastery9', name: '角色熟练度累计 9 级', kind: 'mastery', need: 9, reward: 240 },
      // 进阶（ascension=通关过的最高进阶，stats.bestAscWin）
      { id: 'asc3', name: '在进阶 3 通关', kind: 'ascension', need: 3, reward: 200 },
      { id: 'asc6', name: '在进阶 6 通关', kind: 'ascension', need: 6, reward: 360 },
      // 祝福抽取（picks=累计选到的祝福张数，stats.picked）
      { id: 'pick50', name: '累计选取 50 张祝福', kind: 'picks', need: 50, reward: 80 }
    ]
  },

  // ========== 各游戏关卡静态限制表（关卡平台结构校验用，不是引擎，只是数值） ==========
  levelLimits: {
    match3: { maxBytes: 32768, maxRows: 12, maxCols: 10, maxCells: 120, schemaVersion: 1 }
  },

  // ========== 道具系统配置 ==========
  items: {
    // 时效性道具持续时间（毫秒）
    durations: {
      doubleExp: 60 * 60 * 1000,                    // 双倍经验卡：1小时
      luckyCharm: 60 * 60 * 1000,                   // 幸运符（星钻翻倍）：1小时
      tripleExp: 60 * 60 * 1000                     // 三倍经验卡：1小时
    },
    // 即时使用道具效果数值
    effects: {
      expPotion: 500,                               // 经验药水：使用后立即获得500经验
      expPackage: 3000,                             // 奖励经验包：使用后立即获得3000经验
      undoCard: 3,                                  // 悔棋卡：使用后获得3次悔棋机会
      hintCard: 5                                   // 提示卡：使用后获得5次提示机会
    },
    // 道具ID常量（须与 server/config/shop/items.json 保持一致）
    ids: {
      exp_potion: 'item_exp_potion',
      exp_pack: 'item_exp_pack',
      reward_exp: 'item_reward_exp',
      undo: 'item_undo',
      hint: 'item_hint',
      double_exp: 'item_double_exp',
      triple_exp: 'item_triple_exp',
      luck_boost: 'item_luck_boost',
      level_up: 'item_level_up',
      snake_revive: 'item_snake_revive'
    },
    undoCardGrants: 3,                              // 每张悔棋卡增加的悔棋次数
    hintCardGrants: 5                               // 每张提示卡增加的提示次数
  },

  // ========== 等级奖励（里程碑）==========
  // 等级分两种（按末位判断）：末位是 0 或 5（也就是 5 的倍数）= 大等级，其余（1-4、6-9）= 小等级。
  // - 小等级：每级固定发 levelUpCoinReward 星钻，自动到账（见 addExp / _applyLevelUpRewards）
  // - 大等级：5/10/15/…/50 共 10 档，额外给下面这份里程碑奖励，**不自动发放**，
  //   玩家在资料页「等级奖励」里手动领取（见 AccountManager.checkLevelRewards）
  levelRewards: {
    milestones: {
      5: { starCoins: 120, expPotions: 3, hintCards: 2 },
      10: { starCoins: 300, expPotions: 5, doubleExpCards: 2, hintCards: 3, vipDays: 7, vipMultiplier: 2.0 },
      15: { starCoins: 450, expPotions: 8, doubleExpCards: 2, undoCards: 3 },
      20: { starCoins: 900, expPotions: 15, tripleExpCards: 2, luckyCharms: 1, vipDays: 30, vipMultiplier: 2.0 },
      25: { starCoins: 900, expPotions: 12, doubleExpCards: 4, hintCards: 5, undoCards: 4 },
      30: { starCoins: 2000, expPotions: 25, tripleExpCards: 4, luckyCharms: 3, vipDays: 30, vipMultiplier: 2.0 },
      35: { starCoins: 1500, expPotions: 20, tripleExpCards: 2, undoCards: 6 },
      40: { starCoins: 3600, expPotions: 40, tripleExpCards: 6, luckyCharms: 4, levelUpTickets: 1, vipDays: 30, vipMultiplier: 2.0 },
      45: { starCoins: 2400, expPotions: 30, tripleExpCards: 3, luckyCharms: 2 },
      50: { starCoins: 6000, expPotions: 60, tripleExpCards: 12, luckyCharms: 6, levelUpTickets: 3, vipDays: 30, vipMultiplier: 2.0 }
    }
  },

  // ========== 老玩家补偿配置 ==========
  compensation: {
    newPlayerGiftCoins: 500,                        // 新手礼包基础星钻
    expToCoinRate: 10,                              // 历史经验补偿率（每10点经验补1星钻）
    perLevelCoins: 50,                              // 每达到1级补偿50星钻
    perAchievementCoins: 50,                        // 每个已解锁成就补偿50星钻
    perGameCoins: 5,                                // 每局对战补偿5星钻
    perWinCoins: 10                                 // 每场胜利额外补偿10星钻
  },

  // ========== 会话与连接配置 ==========
  session: {
    reconnectGracePeriod: 30000,                    // 断开重连宽限期（30秒内重连可恢复会话）
    inactiveWarningTime: 15 * 60 * 1000,            // 不活跃用户警告时间（15分钟无操作发提醒）
    inactiveKickDelay: 30000,                       // 警告后延迟断开时间（30秒）
    aiGameCleanupDelay: 5000                        // AI游戏结束后延迟清理时间（5秒，等待结算动画）
  },

  // ========== 游戏超时与计时配置 ==========
  gameTimeouts: {
    matchTimeout: 30000,                            // 匹配超时（30秒未匹配成功自动取消）
    snakeGameDuration: 120,                         // 贪吃蛇单局时长（秒）
    snakeSyncDelay: 500,                            // 贪吃蛇开局同步延迟（毫秒，等待双方准备）
    inactivityWarn: 5 * 60 * 1000,                  // 长时间未落子警告（5分钟）
    timerCheckInterval: 30000,                      // 游戏计时器检查间隔（30秒巡检一次）
    resetRequestTimeout: 30000,                     // 重置游戏请求响应超时（30秒）
    earlyGameAbortTime: 60000,                      // 开局1分钟内离开判定为无效游戏
    earlyGameAbortMoves: 5,                         // 无效游戏步数阈值（步数<5且时间<1分钟）
    quickDrawTime: 2 * 60 * 1000,                   // 开局2分钟内离开判定为快速平局
    quickDrawMoves: 10,                             // 快速平局步数阈值（步数<10且时间<2分钟）
    defaultBoardSize: 15                            // 默认棋盘大小（五子棋/围棋）
  },

  // ========== 聊天系统配置 ==========
  chat: {
    maxHistoryMessages: 100,                        // 单房间内存中保留的最大聊天历史条数
    defaultMuteDuration: 60 * 60 * 1000,            // 默认禁言时长（1小时）
    rateLimitWindowMs: 60000,                       // 消息频率限制时间窗口（1分钟）
    maxMessagesPerMinute: 20,                       // 每分钟最大消息数（防刷屏）
    maxMessageLength: 500,                          // 单条消息最大字符数
    permanentMuteThresholdMinutes: 365 * 24 * 60,   // 永久禁言判定阈值（分钟，设为1年以上视为永久）
    defaultHistoryLimit: 50,                        // 聊天历史默认加载条数
    defaultQueryLimit: 50                           // 聊天记录管理后台默认查询条数
  },

  // ========== 输入验证与查询限制配置 ==========
  validation: {
    usernameMinLength: 3,                           // 用户名最小长度
    usernameMaxLength: 20,                          // 用户名最大长度
    passwordMinLength: 6,                           // 密码最小长度
    defaultAccountListLimit: 50,                    // 账号列表默认分页条数
    defaultTransactionQueryLimit: 50,               // 交易/经验记录默认查询条数
    accountSearchLimit: 100,                        // 后台搜索账号时最大加载数量
    defaultLogLimit: 100,                           // 日志查询默认条数
    defaultLeaderboardLimit: 10,                    // 排行榜默认显示条数
    defaultGameHistoryLimit: 50,                    // 游戏记录默认查询条数
    defaultUserGameHistoryLimit: 20                 // 用户个人游戏历史默认查询条数
  },

  // ========== 商店配置 ==========
  shop: {
    configCheckInterval: 30000,                     // 商店配置热更新检查间隔（30秒）
    vipDiscountPercent: 10,                         // VIP折扣百分比（10=9折，即价格×90%）
    discountDenominator: 100,                       // 折扣计算分母（百分比换算）
    userGrayMod: 100,                               // 用户灰度哈希取模值（百分比分流）
    defaultHotUpdateInterval: 30000,                // 默认热更新检查间隔（毫秒）
    maxPurchaseQuantity: 999,                       // 单次购买最大数量限制
    maxDiscountPercent: 50,                         // 单件商品最大折扣百分比（兜底保护）
    dailyDealTimeZone: 'Asia/Shanghai',             // 每日特惠刷新时区
    storefrontHotUpdate: true                       // 运营货架配置热更新
  },

  // ========== 头像配置 ==========
  avatar: {
    defaultSlots: 3,                                // 默认自定义头像槽位数
    vipBonusSlots: 10                               // VIP用户额外头像槽位数
  },

  // ========== 动态定价配置 ==========
  // 等级经验包等商品的价格随等级动态变化
  dynamicPricing: {
    levelRatios: {
      low: { maxLevel: 10, ratio: 0.5 },            // Lv1-10：价格系数0.5（低等级便宜）
      mid: { maxLevel: 25, ratio: 0.35 },           // Lv11-25：价格系数0.35
      high: { maxLevel: 40, ratio: 0.25 },          // Lv26-40：价格系数0.25
      max: { ratio: 0.18 }                          // Lv41+：价格系数0.18（高等级贵）
    },
    maxRatio: 0.5,                                  // 动态价格最大系数（最低价格）
    minRatio: 0.18,                                 // 动态价格最小系数（最高价格）
    curveExponent: 0.7                              // 价格曲线幂次（控制平滑度）
  },

  // ========== 系统自动更新配置 ==========
  update: {
    enabled: true,                                  // 是否启用自动更新功能
    maxUploadSize: 100 * 1024 * 1024,              // 更新包最大大小 100MB
    maxExtractSize: 500 * 1024 * 1024,             // 解压后最大总大小 500MB
    maxFileCount: 2000,                             // 最大文件数量
    allowedPaths: [                                 // 默认白名单（会被 server/update-whitelist.json 合并覆盖，新增路径请改该文件，无需改本配置）
      'server', 'client', 'client-v2', 'package.json', 'package-lock.json',
      'version.json', 'start.bat', 'start.ps1', 'package.bat', 'updater'
    ],
    blockedPaths: [                                 // 禁止更新的路径
      'data', 'logs', 'update', 'config.js', '.env'
    ],
    backupDir: 'update/backup',                     // 备份目录
    tempDir: 'update/temp',                         // 临时解压目录
    uploadDir: 'update/uploads',                    // 上传包临时存储
    statusFile: 'update/update-status.json',        // 更新状态文件
    lockFile: 'update/update.lock',                 // 更新锁文件
    flagFile: 'restart.flag',                       // 重启标记文件
    maxBackups: 3,                                  // 保留的最大版本备份数
    gracePeriodSeconds: 30,                         // 优雅关闭等待时间（秒）
    restartTimeoutSeconds: 60,                      // 新进程启动超时（秒）
    healthCheckRetries: 30,                         // 健康检查最大重试次数
    healthCheckIntervalMs: 2000,                    // 健康检查间隔（毫秒）
    rollbackOnStartupFailure: true,                 // 启动失败自动回滚
    autoRollbackCrashThreshold: 3,                  // 时间窗口内崩溃多少次触发自动回滚
    autoRollbackCrashWindowMs: 10 * 60 * 1000,     // 崩溃计数时间窗口（10分钟）
    requireSignature: false,                        // 是否要求数字签名（默认关闭，可后续开启）
    chunkSize: 5 * 1024 * 1024,                    // 分片上传大小 5MB

    // ===== 以下为新增配置项（原硬编码值统一迁移至此） =====

    // 更新流程超时控制
    staleStateTimeout: 30 * 60 * 1000,             // 更新停滞状态超时（毫秒），超过此时间未完成的更新视为异常中断
    staleLockTimeout: 2 * 60 * 60 * 1000,          // 锁文件过期超时（毫秒），超过此时间的旧锁将被清理

    // 日志与历史
    logTailMaxLength: 200,                          // 更新日志尾部队列最大条目数
    publicHistoryLimit: 20,                         // 公开状态接口返回的历史记录最大条数
    historyMaxEntries: 50,                          // 更新历史文件（update-history.json）最大保留数

    // 随机ID生成
    updateIdRandomBytes: 3,                         // 更新ID随机后缀字节数
    extractDirRandomBytes: 3,                       // 临时解压目录随机名后缀字节数

    // 重启与关闭延迟控制
    restartPollIntervalMs: 500,                     // 重启时等待旧进程退出的轮询间隔（毫秒）
    shutdownDelayMs: 2000,                          // 发送关闭信号后的等待延迟（毫秒），用于消息推送完成
    processExitDelayMs: 1000,                       // 广播重启消息后到实际 process.exit 的延迟（毫秒）

    // 解压与差异分析
    skipDirsInDiff: ['node_modules'],               // 差异分析时跳过的目录名
    expectedTopDirs: ['server', 'client', 'client-v2'],          // 更新包预期顶级目录（用于自动扁平化检测）
    expectedTopFiles: ['package.json', 'start.bat', 'version.json'], // 更新包预期顶级文件

    // 校验进度
    validateProgressDenominator: 50,                // 校验阶段进度计算基数（越大进度增长越慢）

    // ===== Git 自动更新（管理页一键检查/更新） =====
    git: {
      enabled: true,                                // 是否启用 Git 自动更新
      remote: 'origin',                             // 本地仓库远端名
      branch: 'main',                               // 跟踪分支
      owner: 'streesobrs',                          // GitHub 仓库所有者（无本地 Git 时走 GitHub API）
      repo: 'Online-game',                          // GitHub 仓库名
      token: process.env.GITHUB_TOKEN || '',        // 私有仓库或提高 API 限流时配置
      proxyPrefix: process.env.GITHUB_PROXY || 'https://gh-proxy.org/', // GitHub 直连失败时的加速代理前缀（留空禁用）
      checkTimeoutMs: 20000,                        // git fetch / GitHub API 超时（毫秒）
      downloadTimeoutMs: 120000,                    // 生成/下载更新包超时（毫秒）
      cacheTtlMs: 60000,                            // 检查结果缓存时间（毫秒）
      stateFile: 'update/git-update-state.json'     // 已部署提交记录（用于判断是否有新提交）
    }
  },

  // ========== 数据存储配置 ==========
  dataStore: {
    renameRetries: 5,                               // 文件原子写入重命名最大重试次数
    retryDelayBaseMs: 50                            // 重试延迟基数（毫秒），实际延迟 = base × 重试次数
  },

  // ========== 界面显示配置 ==========
  display: {
    nicknameTruncateLength: 8                       // 日志中昵称/ID显示截断长度（字符）
  }
};
