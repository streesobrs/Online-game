/**
 * 应用入口（v2 客户端）
 * 初始化顺序：eventBus → store → socket → api → auth → theme → router(含视图注册) → shortcut → layout → 登录检测。
 *
 * 统一游戏大厅：五子棋/围棋/象棋/贪吃蛇/AI对战/联机匹配已整合为单一「游戏」入口。
 */
import { eventBus } from './core/eventBus.js';
import { store } from './core/store.js';
import { el } from './utils/dom.js';
import { toast } from './components/toast.js';
import { modal } from './components/modal.js';
import { api } from './core/api.js';
import { socket } from './core/socket.js';
import * as auth from './core/auth.js';
import { initSystemEvents } from './core/system.js';
import { initRouter, registerRoute, go, isActive, setRouteGuard, getRouteSeq, setViewCleanup, playViewEnter } from './core/router.js';
import { initShortcuts } from './utils/shortcut.js';
import * as shortcutManager from './core/shortcuts.js';
import { NAV_ITEMS, GAMES, FEATURES, findItem } from './data/navItems.js';
import * as themes from './features/themes/index.js';
import { initAppearance } from './core/appearance.js';
import { applyNavMode, getNavPrefs, setNavPrefs } from './layouts/mode.js';
import { applyUiPrefs } from './core/prefs.js';
import { viewRoot } from './utils/dom.js';
import * as login from './features/auth/login.js';
import { renderChat, initFloatingChat } from './features/chat/index.js';
import { initAnnouncementPopup } from './features/announcements/popup.js';
import { initUpdatePopup } from './features/announcements/update-popup.js';
import { initQuickFeedback } from './core/quickFeedback.js';
import { loadCssList } from './core/lazyCss.js';
import { resolveShopUi } from './utils/shopUi.js';
// 成就模块顶层注册了「成就解锁弹窗」的常驻监听：任何对局结算都可能触发，
// 不能等打开个人中心的成就 Tab 才加载（否则弹窗永远不出现）
import './features/achievements/index.js';

console.log('[v2] main.js 已加载');

// 调试辅助：暴露核心对象到全局，方便浏览器控制台验证
window.eventBus = eventBus;
window.store = store;
window.el = el;
window.toast = toast;
window.modal = modal;
window.api = api;
window.socket = socket;
window.auth = auth;
window.go = go;
window.isActive = isActive;
window.registerRoute = registerRoute;
window.shortcuts = { initShortcuts, manager: shortcutManager };
window.navItems = { NAV_ITEMS, GAMES, FEATURES, findItem };
window.themes = themes;
window.navPrefs = { getNavPrefs, setNavPrefs, applyNavMode };
window.login = login;

// 1. 初始化登录态（恢复 token、订阅登录事件、socket 连接后自动登录）
auth.initAuth();

// 2. 初始化主题（应用 v1/v2 共享的 selectedTheme）
themes.initThemes();

// 2.05 应用已装备的皮肤 / 背景（与主题同级，全站生效）
initAppearance();

// 2.0 应用界面偏好（减少动效等，需在首屏渲染前落到 body 上）
applyUiPrefs();

// 2.1 注册全局系统事件监听（维护横幅/版本检查/管理消息/警告，补齐 v1 行为）
initSystemEvents();

/**
 * 路由对应的按需样式表：首次进入该视图时才请求，未打开的页面不再首屏全量加载。
 * （常驻全局样式仍保留在 index.html：聊天悬浮坞、成就弹窗、公告弹窗、头像、登录页）
 */
const ROUTE_CSS = {
  // 游戏大厅只加载大厅自身样式；AI 对战 / 棋盘面板 / 新手引导样式在真正用到时再加载
  games: ['./src/features/games/styles.css'],
  friends: ['./src/features/friends/styles.css'],
  match3: ['./src/games/match3/styles.css'],
  train3d: ['./src/games/train3d/styles.css'],
  survivors: ['./src/games/match3/styles.css', './src/games/survivors/styles.css'],
  'survivor-codex': ['./src/games/match3/styles.css', './src/games/survivors/styles.css'],
  doudizhu: ['./src/games/doudizhu/styles.css'],
  codex: ['./src/games/match3/styles.css'],
  leaderboard: ['./src/features/leaderboard/styles.css'],
  // 观战与每日一题都会用 board.js 渲染棋盘，需加载对应棋种样式
  spectate: [
    './src/features/spectate/styles.css',
    './src/games/gobang/styles.css',
    './src/games/go/styles.css',
    './src/games/chinese-chess/styles.css',
  ],
  puzzle: [
    './src/features/puzzle/styles.css',
    './src/games/gobang/styles.css',
    './src/games/chinese-chess/styles.css',
  ],
  feedback: ['./src/features/feedback/styles.css'],
  announcements: ['./src/features/announcements/styles.css'],
  profile: [
    './src/features/profile/styles.css',
    './src/features/themes/styles.css',
    './src/features/achievements/styles.css',
  ],
  // 旧版商城的「我的装扮」复用了 profile 的 .profile-cosmetic-* 样式，单独进入时需一并加载
  shop: ['./src/features/shop/styles.css', './src/features/profile/styles.css'],
  shopLegacy: ['./src/features/shop/styles.css', './src/features/profile/styles.css'],
  shopNext: ['./src/styles/shop-shared.css', './src/features/shop-next/styles.css'],
  inventory: ['./src/styles/shop-shared.css', './src/features/inventory/styles.css'],
  wardrobe: ['./src/styles/shop-shared.css', './src/features/wardrobe/styles.css'],
  lottery: ['./src/styles/shop-shared.css', './src/features/lottery/styles.css'],
  settings: ['./src/features/settings/styles.css'],
  tutorial: ['./src/features/tutorial/styles.css'],
  admin: ['./src/features/admin/styles.css'],
  // 他人主页复用个人资料页的 .profile-* 样式类，单独进入时需一并加载
  player: ['./src/features/player/styles.css', './src/features/profile/styles.css'],
  login: ['./src/features/auth/styles.css'],
};

/**
 * 路由懒加载（5.2.1 首屏优化）
 * 首次进入视图时才动态 import 对应模块并加载对应样式，失败时不阻断路由切换
 */
function lazyView(path, exportName, css = []) {
  return async () => {
    const seq = getRouteSeq();
    try {
      const [mod] = await Promise.all([import(path), loadCssList(css)]);
      // 加载期间已切换到其他路由：放弃渲染过期视图
      if (seq !== getRouteSeq()) return;
      const render = mod[exportName];
      if (typeof render === 'function') {
        const cleanup = render(viewRoot());
        playViewEnter();
        if (typeof cleanup === 'function') setViewCleanup(cleanup);
      }
    } catch (err) {
      console.error('[v2] 视图懒加载失败:', path, err);
    }
  };
}

/**
 * 旧入口兼容：资料页 / 设置页 / 大厅通过 store('shop.initView') 指定初始视图。
 * 分发到新版时映射为独立路由；分发到旧版时仍由旧版自行读取。
 */
function redirectShopInitView() {
  const initView = store.get('shop.initView');
  if (!initView) return false;
  store.set('shop.initView', null);
  const map = { cosmetics: 'wardrobe', inventory: 'inventory', lottery: 'lottery' };
  const target = map[initView];
  if (!target) return false;
  go(target);
  return true;
}

/** 新版商城入口（含独立页面跳转映射） */
async function renderShopNext() {
  if (redirectShopInitView()) return;
  const seq = getRouteSeq();
  try {
    const [, mod] = await Promise.all([
      loadCssList(ROUTE_CSS.shopNext),
      import('./features/shop-next/index.js'),
    ]);
    if (seq !== getRouteSeq()) return;
    const cleanup = mod.renderShopNext(viewRoot());
    playViewEnter();
    if (typeof cleanup === 'function') setViewCleanup(cleanup);
  } catch (err) {
    console.error('[v2] 新版商城加载失败:', err);
  }
}

/** #/shop 分发：按 resolveShopUi() 渲染旧版或新版 */
async function renderShopEntry() {
  if (resolveShopUi() === 'next') {
    await renderShopNext();
    return;
  }
  const seq = getRouteSeq();
  await loadCssList(ROUTE_CSS.shopLegacy);
  if (seq !== getRouteSeq()) return;
  try {
    const mod = await import('./features/shop/index.js');
    if (seq !== getRouteSeq()) return;
    const cleanup = mod.renderShop(viewRoot());
    playViewEnter();
    if (typeof cleanup === 'function') setViewCleanup(cleanup);
  } catch (err) {
    console.error('[v2] 旧版商城加载失败:', err);
  }
}

// 3. 注册业务视图路由
// 统一游戏大厅（整合联机匹配 + AI对战 + 4 棋种）
registerRoute('games', lazyView('./features/games/index.js', 'renderGames', ROUTE_CSS.games));
registerRoute('chat', () => renderChat(viewRoot()));

// 其余视图按需懒加载
// 已迁移模块（成就/商城/主题）不再注册独立路由，旧路由经 ROUTE_ALIASES 重定向到个人资料页对应 Tab
// 快捷键已迁到设置页，旧路由 #/shortcuts 重定向到设置页的「快捷键」分类
registerRoute('friends', lazyView('./features/friends/index.js', 'renderFriends', ROUTE_CSS.friends));
registerRoute('match3', lazyView('./games/match3/index.js', 'renderMatch3', ROUTE_CSS.match3));
// 3D 火车驾驶（单机游戏，入口在统一游戏大厅「单机游戏」Tab）
registerRoute('train3d', lazyView('./games/train3d/index.js', 'renderTrain3d', ROUTE_CSS.train3d));
// 刷怪肉鸽（单机测试版 Demo，入口在统一游戏大厅）
registerRoute('survivors', lazyView('./games/survivors/index.js', 'renderSurvivors', ROUTE_CSS.survivors));
// 刷怪肉鸽 · 图鉴与养成（局外天赋 + 强化 / 元素 / 怪物图鉴）：站点级整页，游戏内则走图鉴模态框
registerRoute('survivor-codex', lazyView('./games/survivors/codex-page.js', 'renderSurvivorCodexPage', ROUTE_CSS['survivor-codex']));
// 斗地主（3 人联机 + AI 补位，入口在统一游戏大厅）
registerRoute('doudizhu', lazyView('./games/doudizhu/index.js', 'renderDouDiZhu', ROUTE_CSS.doudizhu));
// 肉鸽图鉴 / 养成：站点级整页入口（大厅 / 任意页面都能开），复用消消乐同一条整页外壳
registerRoute('codex', lazyView('./games/match3/codex-page.js', 'renderCodexPageView', ROUTE_CSS.codex));
registerRoute('leaderboard', lazyView('./features/leaderboard/index.js', 'renderLeaderboard', ROUTE_CSS.leaderboard));
registerRoute('spectate', lazyView('./features/spectate/index.js', 'renderSpectate', ROUTE_CSS.spectate));
registerRoute('puzzle', lazyView('./features/puzzle/index.js', 'renderPuzzle', ROUTE_CSS.puzzle));
registerRoute('feedback', lazyView('./features/feedback/index.js', 'renderFeedback', ROUTE_CSS.feedback));
registerRoute('announcements', lazyView('./features/announcements/index.js', 'renderAnnouncements', ROUTE_CSS.announcements));
registerRoute('profile', lazyView('./features/profile/index.js', 'renderProfile', ROUTE_CSS.profile));
// 商城新旧共存：旧版 features/shop 冻结保留，新版 features/shop-next 并行开发
registerRoute('shop', renderShopEntry);
registerRoute('shop-legacy', () => lazyView('./features/shop/index.js', 'renderShop', ROUTE_CSS.shopLegacy)());
registerRoute('shop-next', renderShopNext);
registerRoute('inventory', () => lazyView('./features/inventory/index.js', 'renderInventory', ROUTE_CSS.inventory)());
registerRoute('wardrobe', () => lazyView('./features/wardrobe/index.js', 'renderWardrobe', ROUTE_CSS.wardrobe)());
registerRoute('lottery', () => lazyView('./features/lottery/index.js', 'renderLottery', ROUTE_CSS.lottery)());
registerRoute('settings', lazyView('./features/settings/index.js', 'renderSettings', ROUTE_CSS.settings));
registerRoute('tutorial', lazyView('./features/tutorial/index.js', 'renderTutorial', ROUTE_CSS.tutorial));
registerRoute('admin', lazyView('./features/admin/index.js', 'renderAdmin', ROUTE_CSS.admin));
registerRoute('player', lazyView('./features/player/index.js', 'renderPlayerProfile', ROUTE_CSS.player));
registerRoute('login', lazyView('./features/auth/login-page.js', 'renderLoginPage', ROUTE_CSS.login));

// 3.1 登录守卫：业务路由需登录；已登录访问登录页重定向回大厅
setRouteGuard((id) => {
  const hasUser = !!store.get('user');
  if (id === 'login') return hasUser ? 'games' : null;
  if (!hasUser && !auth.getToken()) return 'login';
  return null;
});

// 4. 初始化路由（hashchange 监听 + 处理当前 hash）
initRouter();

// 4.0 全局公告弹窗：任意页面访问只弹一次，切换路由不重复
initAnnouncementPopup();
// 4.05 客户端更新差异弹窗：版本更新后自动弹出新增的更新日志
initUpdatePopup();

// 4.1 新手引导：进入游戏大厅且已登录时自动触发（覆盖登录页登录 / 自动登录 / 刷新重进）
store.subscribe('currentView', (id) => {
  if (id === 'games' && store.get('user')) {
    setTimeout(async () => {
      const mod = await import('./components/onboarding.js');
      mod.startOnboardingIfNeeded();
    }, 600);
  }
});

// 5. 初始化快捷键（元数据驱动）
initShortcuts();

// 6. 渲染导航界面（读取本地保存的界面形态：全局抽屉 / 悬浮头像，默认抽屉）
applyNavMode();

// 7. 初始化常驻悬浮坞（合并聊天 + 在线玩家）
initFloatingChat();

// 7.1 初始化全局快捷反馈浮钮（各游戏注册上下文后显示）
initQuickFeedback();

// 8. 自动登录检测
login.initLoginCheck();

// 校验挂载点
const app = document.getElementById('app');
if (!app) {
  console.error('[v2] 未找到 #app 挂载点');
}
