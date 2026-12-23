/**
 * 导航元数据（核心）
 * 一份元数据，多个消费者：导航栏、快捷键、路由表、成就分类、移动端菜单均由此派生。
 *
 * 统一游戏大厅：五子棋/围棋/象棋/贪吃蛇/AI对战/联机匹配已整合为单一「游戏」导航项。
 */

export const NAV_ITEMS = [
  // ===== 游戏（统一大厅，整合联机匹配 + AI对战 + 4 棋种）=====
  {
    id: 'games',
    type: 'game',
    name: '游戏',
    icon: '🎮',
    shortcut: 'G',
    order: 1,
    mobileTab: true, // 手机底部标签栏入口
  },

  // ===== 功能 =====
  {
    // 消消乐：入口已并入统一游戏大厅的「单机游戏」Tab，
    // type 用 game 使其不进入 FEATURES（导航栏不再单独展示），但路由 #/match3 仍然有效
    id: 'match3',
    type: 'game',
    name: '消消乐',
    icon: '🍬',
    shortcut: 'M',
    category: '游戏',
    order: 2,
  },
  {
    // 3D 火车驾驶：单机游戏，入口同样在「游戏 → 单机游戏」Tab 内
    id: 'train3d',
    type: 'game',
    name: '3D驾驶',
    icon: '🚆',
    category: '游戏',
    order: 3,
  },
  {
    // 刷怪肉鸽（测试版 Demo）：入口在大厅，单独路由便于直接打开/刷新
    id: 'survivors',
    type: 'game',
    name: '刷怪肉鸽',
    icon: '⚔️',
    category: '游戏',
    order: 4,
  },
  {
    // 斗地主：3 人联机房间制，入口在大厅，单独路由
    id: 'doudizhu',
    type: 'game',
    name: '斗地主',
    icon: '🃏',
    category: '游戏',
    order: 5,
  },
  {
    id: 'announcements',
    type: 'feature',
    name: '公告',
    icon: '📢',
    shortcut: 'N',
    category: '社交',
    order: 7,
  },
  {
    id: 'friends',
    type: 'feature',
    name: '好友',
    icon: '💛',
    shortcut: 'H',
    category: '社交',
    order: 8,
    mobileTab: true,
  },
  {
    id: 'chat',
    type: 'feature',
    name: '聊天',
    icon: '💬',
    shortcut: 'C',
    category: '社交',
    order: 9,
    mobileTab: true,
  },
  {
    id: 'achievements',
    type: 'feature',
    name: '成就',
    icon: '🏆',
    shortcut: 'A',
    category: '辅助',
    order: 10,
    inProfile: true, // 已迁移进个人资料页，导航栏不再单独展示
  },
  {
    id: 'leaderboard',
    type: 'feature',
    name: '排行榜',
    icon: '📊',
    shortcut: 'L',
    category: '辅助',
    order: 11,
    parent: 'games', // 归入「游戏」大类，顶部导航不再单独展示
  },
  {
    id: 'spectate',
    type: 'feature',
    name: '观战',
    icon: '👁',
    shortcut: 'V',
    category: '辅助',
    order: 13,
    parent: 'games', // 归入「游戏」大类
  },
  {
    // 每日一题：五子棋残局挑战（独立页 #/puzzle）
    id: 'puzzle',
    type: 'feature',
    name: '每日一题',
    icon: '🧩',
    category: '辅助',
    order: 12.6,
    parent: 'games', // 归入「游戏」大类
  },
  {
    id: 'feedback',
    type: 'feature',
    name: '帮助/反馈',
    icon: '📝',
    shortcut: 'F',
    category: '辅助',
    order: 12,
    parent: 'profile', // 归入「个人资料」大类
  },
  {
    // 肉鸽图鉴 / 养成：不只在消消乐里能看，做成站点级整页入口（#/codex），
    // 大厅 / 任意页面点开都能查池子、花精华
    id: 'codex',
    type: 'feature',
    name: '图鉴',
    icon: '📖',
    category: '辅助',
    order: 12.5,
    parent: 'profile', // 归入「个人资料」大类
  },
  {
    // 刷怪肉鸽 · 图鉴与养成：站点级整页 #/survivor-codex，
    // 天赋 / 强化 / 元素 / 怪物四页合一；大厅侧栏与移动端抽屉可进入，游戏内用模态框查看
    id: 'survivor-codex',
    type: 'feature',
    name: '刷怪图鉴',
    icon: '🌟',
    category: '辅助',
    order: 12.55,
    parent: 'games', // 归入「游戏」大类
  },
  {
    // 消费中心：商城 / 抽奖 / 背包 / 我的装扮，独立导航项，不再挂在个人资料页
    id: 'shop',
    type: 'feature',
    name: '商城',
    icon: '🛒',
    shortcut: 'S',
    category: '辅助',
    order: 14,
    mobileTab: true,
  },
  {
    id: 'profile',
    type: 'feature',
    name: '个人资料',
    icon: '👤',
    shortcut: 'P',
    category: '辅助',
    order: 15,
    mobileTab: true,
    mobileName: '我的', // 底部标签栏用短标签
  },
  {
    id: 'settings',
    type: 'feature',
    name: '设置',
    icon: '⚙️',
    category: '设置',
    order: 19,
  },
  {
    // 后台管理：不在导航栏展示（type 不是 feature），仅用于路由校验；
    // 入口是顶部导航的「后台」按钮 / 设置页入口，且只有管理员可见。
    id: 'admin',
    type: 'admin',
    name: '后台管理',
    icon: '🛠️',
    order: 99,
  },
  {
    id: 'themes',
    type: 'feature',
    name: '主题',
    icon: '🎨',
    shortcut: 'T',
    category: '设置',
    order: 20,
    inProfile: true, // 已迁移进个人资料页，导航栏不再单独展示
  },
  {
    id: 'shortcuts',
    type: 'feature',
    name: '快捷键',
    icon: '⌨',
    shortcut: 'K',
    category: '设置',
    order: 21,
    inProfile: true, // 已迁移进设置页，导航栏不再单独展示
  },
];

/**
 * 游戏元数据（供统一游戏大厅内部使用）
 * 4 个棋种及相关配置，不再作为独立导航项。
 */
export const GAME_META = [
  { id: 'gobang', name: '五子棋', icon: '🔴', boardSize: 15 },
  { id: 'go', name: '围棋', icon: '⚪', boardSize: 19 },
  { id: 'chinese-chess', name: '象棋', icon: '🟥', boardSize: { rows: 10, cols: 9 } },
  { id: 'snake', name: '贪吃蛇', icon: '🐍' },
];

/** 派生：全部游戏（兼容旧代码，指向统一大厅） */
export const GAMES = GAME_META;

/** 派生：全部功能（按 order 排序） */
export const FEATURES = NAV_ITEMS.filter((i) => i.type === 'feature').sort((a, b) => a.order - b.order);

/** 侧边栏（全局抽屉）入口分组：设置页开关与抽屉渲染共用同一份清单（固定入口见 getDrawerFixedItems） */
export const DRAWER_ITEM_GROUPS = [
  { title: '游戏', items: ['games', 'gobang', 'go', 'chinese-chess', 'snake', 'match3', 'train3d', 'survivors', 'doudizhu'] },
  { title: '社交', items: ['announcements', 'friends', 'chat'] },
  { title: '辅助', items: ['leaderboard', 'spectate', 'puzzle', 'achievements', 'feedback', 'codex', 'survivor-codex'] },
  { title: '账号与消费', items: ['shop', 'profile'] },
  { title: '设置', items: ['themes', 'shortcuts'] },
];

/** 游戏入口补充元数据（棋种没有独立 NAV_ITEMS，从 GAME_META 取不到统一展示名） */
const GAME_ENTRY_META = {
  gobang: { icon: '⚫', name: '五子棋' },
  go: { icon: '⚪', name: '围棋' },
  'chinese-chess': { icon: '♟', name: '中国象棋' },
  snake: { icon: '🐍', name: '贪吃蛇' },
};

/**
 * 侧边栏（全局抽屉）全部可选入口（按分组排序）
 * @param {{includeAdmin?: boolean}} [opts] - 是否包含管理员专属入口
 * @returns {Array<{id:string, icon:string, name:string, group:string}>}
 */
export function getDrawerItems({ includeAdmin = false } = {}) {
  const result = [];
  DRAWER_ITEM_GROUPS.forEach((group) => {
    group.items.forEach((id) => {
      const navMeta = findItem(id);
      const gameMeta = GAME_ENTRY_META[id]
        || (GAME_META.find((g) => g.id === id) || null);
      const icon = gameMeta?.icon || navMeta?.icon || '•';
      const name = gameMeta?.name || navMeta?.name || id;
      result.push({ id, icon, name, group: group.title });
    });
  });
  return result;
}

/**
 * 侧边栏底部固定入口（不随列表滚动，也不可隐藏）
 * @param {{includeAdmin?: boolean}} [opts]
 * @returns {Array<{id:string, icon:string, name:string}>}
 */
export function getDrawerFixedItems({ includeAdmin = false } = {}) {
  const items = [
    { id: 'settings', icon: '⚙️', name: '设置' },
    { id: 'tutorial', icon: '🎓', name: '教程中心' },
  ];
  if (includeAdmin) items.push({ id: 'admin', icon: '🛠️', name: '后台管理' });
  return items;
}

/**
 * 按 id 查找导航项
 * @param {string} id
 * @returns {Object|undefined}
 */
export function findItem(id) {
  return NAV_ITEMS.find((i) => i.id === id);
}

/**
 * 旧路由 → 统一入口的映射
 * - 游戏路由 → 统一游戏大厅（联机匹配/AI对战）
 * - 已迁移模块 → 个人资料页对应 Tab
 */
export const ROUTE_ALIASES = {
  'gobang': { mode: 'online', game: 'gobang' },
  'go': { mode: 'online', game: 'go' },
  'chinese-chess': { mode: 'online', game: 'chinese-chess' },
  'snake': { mode: 'online', game: 'snake' },
  'ai-battle': { mode: 'ai' },
  'lobby': { mode: 'online' },
  'achievements': { tab: 'achievements' },
  'themes': { tab: 'themes' },
  'shortcuts': { settingsTab: 'shortcuts' },
};
