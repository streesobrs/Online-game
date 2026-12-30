/**
 * Hash 路由
 * 使用 hash 路由（#/path），无需服务端配合，刷新不丢状态。
 * 业务模块通过 registerRoute(id, handler) 注册视图挂载函数。
 *
 * 路由别名：旧的分散游戏路由（gobang/go/chinese-chess/snake/ai-battle/lobby）
 * 均重定向到统一「游戏大厅」，通过 store 传递初始状态。
 */
import { NAV_ITEMS, ROUTE_ALIASES } from '../data/navItems.js';
import { getStartPage } from './prefs.js';
import { store } from './store.js';
import { eventBus } from './eventBus.js';

const ROUTES = new Map();

/** 当前视图返回的 cleanup 函数（路由切换时统一调用，避免计时器/浮钮/监听残留） */
let viewCleanup = null;
/** 路由切换序号：异步懒加载完成后用于判断视图是否已过期 */
let routeSeq = 0;

/** 获取当前路由切换序号 */
export function getRouteSeq() {
  return routeSeq;
}

/** 登记当前视图的 cleanup 函数（懒加载视图在渲染完成后调用） */
export function setViewCleanup(fn) {
  viewCleanup = typeof fn === 'function' ? fn : null;
}

/** 执行并清空上一个视图的 cleanup */
function runViewCleanup() {
  const fn = viewCleanup;
  viewCleanup = null;
  if (typeof fn !== 'function') return;
  try {
    fn();
  } catch (err) {
    console.error('[Router] 视图清理失败:', err);
  }
}

/**
 * 路由守卫（由 main.js 注册）。
 * @param {string} id - 目标路由 ID
 * @returns {string|null} 返回 null/undefined 表示放行；返回路由 ID 表示重定向
 */
let routeGuard = null;

/** 注册路由守卫（全局唯一，用于登录态拦截） */
export function setRouteGuard(guard) {
  routeGuard = guard;
}

/**
 * 注册路由处理器
 * @param {string} id - 视图 ID（须存在于 NAV_ITEMS，或已通过 registerRoute 注册的站点级隐藏路由）
 * @param {Function} handler - 挂载视图的函数
 */
export function registerRoute(id, handler) {
  ROUTES.set(id, handler);
}

/**
 * 路由跳转
 * @param {string} id - 视图 ID
 */
export function go(id) {
  const alias = ROUTE_ALIASES[id];
  if (alias) {
    if (alias.tab) {
      // 已迁移模块：跳转到个人资料页对应 Tab；已在个人资料页时直接切换
      store.set('profile.initTab', alias.tab);
      if (window.location.hash === '#/profile') {
        eventBus.emit('profile:openTab', alias.tab);
        return;
      }
      id = 'profile';
    } else if (alias.settingsTab) {
      // 已迁移到设置页的模块：直接落到对应分类
      store.set('settings.initTab', alias.settingsTab);
      id = 'settings';
    } else {
      if (alias.mode) store.set('games.initMode', alias.mode);
      else store.set('games.initMode', null);
      if (alias.game) store.set('games.initGame', alias.game);
      else store.set('games.initGame', null);
      id = 'games';
    }
  }
  // 导航项或已注册的站点级路由都可以跳转：
  // 像 #/survivor-codex 这类「游戏内外共用」的整页不占顶部导航，但仍需能被 go() 打开
  if (!NAV_ITEMS.find((i) => i.id === id) && !ROUTES.has(id)) {
    console.warn(`[Router] 未知路由: ${id}`);
    return;
  }
  const target = `#/${id}`;
  if (window.location.hash === target) {
    // hash 未变化：如统一大厅内从对局返回大厅时 hash 始终为 #/games，
    // 浏览器不会触发 hashchange，需手动重新挂载视图（含退出当前对局）
    handleHashChange();
    return;
  }
  window.location.hash = target;
}

/** 处理 hash 变化 */
function handleHashChange() {
  routeSeq += 1;
  // 先清理上一个视图（停止游戏对局、隐藏快捷反馈浮钮、注销监听等）
  runViewCleanup();
  // 支持 #/feedback?tab=changelog 这类带查询参数的 hash：路由 id 只取 ? 之前的部分，
  // 查询参数保留在 location.hash 里供页面自行读取（如帮助/反馈页的 Tab 定位）
  const rawHash = window.location.hash.slice(2);
  const hash = rawHash.split('?')[0];
  // 没有 hash（直接打开站点）时走设置页里选的「启动页」
  let id = hash || getStartPage();

  // 路由别名处理：旧路由重定向到统一入口
  const alias = ROUTE_ALIASES[id];
  if (alias) {
    if (alias.tab) {
      // 已迁移模块 → 个人资料页对应 Tab
      store.set('profile.initTab', alias.tab);
      id = 'profile';
      window.location.hash = '#/profile';
      return;
    }
    if (alias.settingsTab) {
      // 已迁移到设置页 → 对应分类
      store.set('settings.initTab', alias.settingsTab);
      id = 'settings';
      window.location.hash = '#/settings';
      return;
    }
    if (alias.mode) store.set('games.initMode', alias.mode);
    if (alias.game) store.set('games.initGame', alias.game);
    id = 'games';
    window.location.hash = '#/games';
    return;
  }

  store.set('currentView', id);

  // 登录守卫：业务页需登录，登录页对已登录用户重定向
  if (routeGuard) {
    const redirect = routeGuard(id);
    if (redirect && redirect !== id) {
      window.location.hash = `#/${redirect}`;
      return;
    }
  }

  const handler = ROUTES.get(id);
  if (handler) {
    const ret = handler();
    if (typeof ret === 'function') setViewCleanup(ret);
    // 同步渲染的视图立即播放入场过渡；异步/懒加载视图返回 Promise，
    // 由视图在渲染完成后自行调用 playViewEnter，避免旧内容先闪一次动画
    if (!ret || typeof ret.then !== 'function') playViewEnter();
  } else {
    console.warn(`[Router] 路由未注册: ${id}`);
  }

  eventBus.emit('route:change', id);
}

/**
 * 重播视图容器的入场过渡（路由切换 / 懒加载视图渲染完成后调用）
 * 通过移除类 + 强制回流，让 CSS 动画重新从起始帧播放。
 */
export function playViewEnter() {
  const root = document.getElementById('view-root');
  if (!root) return;
  root.classList.remove('view-enter');
  // 强制回流，确保移除类之后动画可以重新触发
  void root.offsetWidth;
  root.classList.add('view-enter');
  // 动画结束后移除类，避免 transform 长期占用影响内部 fixed 定位元素
  const onEnd = (e) => {
    if (e.target !== root) return;
    root.removeEventListener('animationend', onEnd);
    root.classList.remove('view-enter');
  };
  root.addEventListener('animationend', onEnd);
}

/**
 * 判断指定视图是否当前激活
 * @param {string} id
 * @returns {boolean}
 */
export function isActive(id) {
  return store.get('currentView') === id;
}

/**
 * 处理导航点击
 * @param {string} id
 */
export function handleNavClick(id) {
  go(id);
}

// 监听 hash 变化
window.addEventListener('hashchange', handleHashChange);

/**
 * 初始化路由
 * 无 hash 时置为 '#/games'；已有 hash 时立即处理一次
 */
export function initRouter() {
  if (!window.location.hash) {
    window.location.hash = '#/';
  } else {
    handleHashChange();
  }
}
