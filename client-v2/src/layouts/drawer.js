/**
 * 全局抽屉布局（界面形态：drawer）
 * 右侧贴边把手（半露头像，可上下拖动并记忆位置）→ 点开滑出面板。
 * 面板内容 = 账号信息 + 导航快捷入口，用来替代右上角的悬浮账号条（传统导航栏保留）。
 */
import { getDrawerItems, getDrawerFixedItems } from '../data/navItems.js';
import { handleNavClick, isActive, go } from '../core/router.js';
import { registerScopeHandler } from '../core/shortcuts.js';
import { store } from '../core/store.js';
import { getUiPrefs } from '../core/prefs.js';
import { isAdminAccount as sharedIsAdmin } from './shared.js';
import { el } from '../utils/dom.js';
import { api } from '../core/api.js';
import * as auth from '../core/auth.js';
import * as login from '../features/auth/login.js';
import { avatarNode } from '../utils/avatar.js';
import {
  getCurrentTheme, getThemeList, applyTheme, ensureThemesLoaded,
} from '../features/themes/index.js';

/** 把手纵向位置（px）的存储键 */
const HANDLE_TOP_KEY = 'navDrawerHandleTop';

/** 把手距视口上/下边缘的最小间距 */
const EDGE = 12;

/** 位移超过这么多像素才算拖动（否则当成点击） */
const DRAG_TOLERANCE = 6;

/** 默认纵向位置：视口高度的 38% 处 */
const DEFAULT_TOP_RATIO = 0.38;

/** 当前挂载的抽屉开关函数（供新手引导等外部打开/收起侧边栏） */
let activeSetOpen = null;

/**
 * 打开或收起当前侧边栏（未启用侧边栏时无效果）
 * @param {boolean} open
 */
export function setNavDrawerOpen(open) {
  if (typeof activeSetOpen === 'function') activeSetOpen(!!open);
}

/**
 * 渲染全局抽屉
 * @param {HTMLElement} container - 挂载容器（#drawer-root，position: fixed 覆盖全屏）
 * @returns {Function} cleanup 函数
 */
export function renderNavDrawer(container) {
  const root = el('div', { class: 'nav-drawer' });
  const scrim = el('div', { class: 'nav-drawer-scrim' });
  const handle = el('button', { class: 'nav-drawer-handle', type: 'button', title: '打开菜单' });
  const panel = el('aside', { class: 'nav-drawer-panel' });

  /** 是否展开 */
  let open = false;
  /** 是否已销毁（异步回调里避免重绘已移除的面板） */
  let destroyed = false;

  const setOpen = (v) => {
    open = typeof v === 'boolean' ? v : !open;
    root.classList.toggle('open', open);
    handle.setAttribute('title', open ? '收起菜单' : '打开菜单');
  };
  activeSetOpen = setOpen;

  /** 当前登录用户 id（与账号条取法保持一致） */
  function currentUserId() {
    const user = store.get('user');
    return user?.account?.account?.id || localStorage.getItem('currentAccountId') || null;
  }

  /** 当前登录账号是否为管理员（与顶部导航、底部标签栏共用同一判断） */
  const isAdminAccount = sharedIsAdmin;

  // ---- 把手 ----
  function renderHandle() {
    const userId = currentUserId();
    handle.innerHTML = '';
    handle.append(
      avatarNode(userId, 28),
      el('span', { class: 'nav-drawer-handle__chevron' }, '‹'),
    );
  }

  // ---- 面板：账号区 ----
  // 账号概览数据按用户缓存：切换主题/开关设置会重绘抽屉面板，不应每次都请求一次 profile 接口
  let accountCache = null; // { userId, data }

  function applyAccountStats(levelEl, expEl, coinEl, d) {
    levelEl.textContent = `Lv.${d?.profile?.level ?? 1}`;
    expEl.textContent = `${d?.profile?.exp ?? 0} EXP`;
    coinEl.textContent = `💎 ${d?.currency ?? 0}`;
  }

  function buildAccount(userId) {
    if (!userId) {
      return el('div', { class: 'nav-drawer-account guest' }, [
        el('div', { class: 'nav-drawer-guest-text' }, '登录后可使用好友、聊天、排行榜等功能'),
        el('div', { class: 'nav-drawer-actions' }, [
          el('button', { class: 'account-btn account-btn--primary', onClick: () => { setOpen(false); login.showLoginModal(); } }, '登录'),
          el('button', { class: 'account-btn account-btn--success', onClick: () => { setOpen(false); login.showRegisterModal(); } }, '注册'),
        ]),
      ]);
    }

    const inner = store.get('user')?.account?.account || null;
    const nickname = inner?.nickname || inner?.username || '玩家';
    const levelEl = el('span', { class: 'account-level' }, 'Lv…');
    const expEl = el('span', { class: 'account-exp' }, '… EXP');
    const coinEl = el('span', { class: 'account-starcoins' }, '💎 …');

    if (accountCache && accountCache.userId === userId) {
      // 已有缓存：直接填数据，不再发请求
      applyAccountStats(levelEl, expEl, coinEl, accountCache.data);
    } else {
      const requestUserId = userId;
      api.profile.get(requestUserId)
        .then((res) => {
          const d = res?.data;
          if (!d) return;
          accountCache = { userId: requestUserId, data: d };
          applyAccountStats(levelEl, expEl, coinEl, d);
        })
        .catch(() => { });
    }

    return el('div', { class: 'nav-drawer-account' }, [
      el('div', { class: 'nav-drawer-user' }, [
        avatarNode(userId, 44),
        el('div', { class: 'nav-drawer-user-info' }, [
          el('div', { class: 'account-nickname', title: nickname }, nickname),
          el('div', { class: 'account-stats' }, [levelEl, expEl, coinEl]),
        ]),
      ]),
      el('div', { class: 'nav-drawer-actions' }, [
        el('button', { class: 'account-btn account-btn--info', onClick: () => { setOpen(false); go('profile'); } }, '👤 个人资料'),
        el('button', { class: 'account-btn account-btn--danger', onClick: () => { setOpen(false); auth.logout(); } }, '退出登录'),
      ]),
    ]);
  }

  // ---- 面板：快捷切换主题 ----
  function buildThemeSwitcher() {
    const currentId = getCurrentTheme();
    const list = getThemeList();
    const active = list.find((t) => t.id === currentId);
    return el('div', { class: 'nav-drawer-theme' }, [
      el('span', { class: 'nav-drawer-theme-label', title: active?.name ? `当前主题：${active.name}` : '主题' }, '🎨 主题'),
      el('div', { class: 'nav-drawer-theme-list' }, list.map((theme) => el('button', {
        class: 'nav-drawer-theme-btn' + (theme.id === currentId ? ' active' : ''),
        type: 'button',
        title: theme.name,
        'aria-label': `切换到主题：${theme.name}`,
        'data-theme-id': theme.id,
        style: `--swatch:${theme.preview || '#3498db'};`,
        onClick: async () => {
          if (theme.id === getCurrentTheme()) return;
          await applyTheme(theme.id);
          renderPanel();
        },
      }, theme.icon || '🎨'))),
    ]);
  }

  // ---- 面板：主导航 ----
  function buildNav() {
    // 侧边栏显示哪些入口由设置页「侧边栏菜单」决定（ui-drawer-hidden 记录被隐藏的 id）
    const hidden = new Set(getUiPrefs().drawerHidden);
    const items = getDrawerItems({ includeAdmin: isAdminAccount() })
      .filter((i) => !hidden.has(i.id));
    return items.map((item) => el('button', {
      class: `nav-drawer-item${isActive(item.id) ? ' active' : ''}`,
      'data-nav': item.id,
      type: 'button',
      onClick: () => {
        setOpen(false);
        if (item.id === 'admin') go('admin');
        else handleNavClick(item.id);
      },
    }, [
      el('span', { class: 'nav-drawer-item__icon' }, item.icon),
      el('span', { class: 'nav-drawer-item__name' }, item.name),
      // 好友申请红点：数量由 store.friendRequestCount 驱动
      item.id === 'friends' ? el('span', { class: 'nav-drawer-item__badge hidden' }) : null,
    ]));
  }

  /** 底部固定入口：设置（+ 管理员的后台管理），不随导航列表滚动 */
  function buildFixedNav() {
    return getDrawerFixedItems({ includeAdmin: isAdminAccount() }).map((item) => el('button', {
      class: `nav-drawer-item nav-drawer-item--fixed${isActive(item.id) ? ' active' : ''}`,
      'data-nav': item.id,
      type: 'button',
      onClick: () => {
        setOpen(false);
        handleNavClick(item.id);
      },
    }, [
      el('span', { class: 'nav-drawer-item__icon' }, item.icon),
      el('span', { class: 'nav-drawer-item__name' }, item.name),
    ]));
  }

  /** 好友申请红点：有待处理申请时亮起 */
  function updateFriendBadge(count) {
    const badge = panel.querySelector('[data-nav="friends"] .nav-drawer-item__badge');
    if (!badge) return;
    const n = Number(count) || 0;
    badge.textContent = n > 9 ? '9+' : String(n);
    badge.classList.toggle('hidden', n <= 0);
  }

  /** 主题列表可能还没从服务端拉完：拉完后重绘一次，避免只显示默认主题 */
  let themesSynced = false;

  /** 整体重渲染面板 */
  function renderPanel() {
    panel.innerHTML = '';
    panel.append(
      el('div', { class: 'nav-drawer-head' }, [
        el('span', { class: 'nav-drawer-title' }, '菜单'),
        el('button', { class: 'nav-drawer-close', type: 'button', title: '收起', onClick: () => setOpen(false) }, '✕'),
      ]),
      buildAccount(currentUserId()),
      buildThemeSwitcher(),
      el('div', { class: 'nav-drawer-section' }, [
        el('div', { class: 'nav-drawer-section-title' }, '导航'),
        el('div', { class: 'nav-drawer-list' }, buildNav()),
      ]),
      el('div', { class: 'nav-drawer-fixed' }, buildFixedNav()),
      el('a', { class: 'nav-drawer-legacy', href: '/', title: '切换回旧版客户端' }, '🕰️ 返回旧版客户端'),
    );
    // 导航项是重建的，重建后按当前申请数补齐红点
    updateFriendBadge(store.get('friendRequestCount'));

    if (getThemeList().length <= 1 && !themesSynced) {
      themesSynced = true;
      ensureThemesLoaded().then(() => {
        if (!destroyed) renderPanel();
      });
    }
  }

  // ---- 把手拖动：沿右边缘上下移动，位置记忆 ----
  let top = 0;
  let drag = null;
  let moved = false;

  const clampTop = (v) => {
    const h = handle.offsetHeight || 64;
    return Math.min(Math.max(EDGE, v), Math.max(EDGE, window.innerHeight - h - EDGE));
  };

  const applyTop = () => { handle.style.top = `${top}px`; };

  /** 恢复上次位置（首次进入默认落在视口中部偏上） */
  function initTop() {
    const saved = Number(localStorage.getItem(HANDLE_TOP_KEY));
    top = Number.isFinite(saved) && saved > 0 ? saved : Math.round(window.innerHeight * DEFAULT_TOP_RATIO);
    top = clampTop(top);
    applyTop();
  }

  const onPointerDown = (e) => {
    if (e.button !== 0) return;
    drag = { id: e.pointerId, y: e.clientY, start: top };
    moved = false;
    try { handle.setPointerCapture(e.pointerId); } catch { /* 捕获失败也不影响拖动 */ }
  };

  const onPointerMove = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dy = e.clientY - drag.y;
    if (!moved && Math.abs(dy) < DRAG_TOLERANCE) return;
    moved = true;
    handle.classList.add('dragging');
    top = clampTop(drag.start + dy);
    applyTop();
  };

  const onPointerUp = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    drag = null;
    if (moved) {
      handle.classList.remove('dragging');
      try { localStorage.setItem(HANDLE_TOP_KEY, String(Math.round(top))); } catch { /* 隐私模式忽略 */ }
    } else {
      setOpen(); // 没移动 = 点击，展开/收起
    }
  };

  const onPointerCancel = () => {
    if (!drag) return;
    drag = null;
    handle.classList.remove('dragging');
  };

  // 把手里的头像是 <img>，禁用浏览器原生图片拖拽，否则会拖出虚影并掐断指针事件
  const onDragStart = (e) => e.preventDefault();

  const onResize = () => {
    top = clampTop(top);
    applyTop();
  };

  scrim.addEventListener('click', () => setOpen(false));

  // 全局快捷键（默认 Tab）：开关侧边栏，键位可在「设置 → 快捷键」修改
  const offGlobalShortcut = registerScopeHandler('global', (op) => {
    if (op && op.type === 'toggleDrawer') setOpen();
  });

  handle.addEventListener('pointerdown', onPointerDown);
  handle.addEventListener('pointermove', onPointerMove);
  handle.addEventListener('pointerup', onPointerUp);
  handle.addEventListener('pointercancel', onPointerCancel);
  handle.addEventListener('dragstart', onDragStart);
  window.addEventListener('resize', onResize);

  renderHandle();
  renderPanel();
  root.append(scrim, panel, handle);
  container.append(root);
  // 挂到 DOM 之后才量得到尺寸，用它校正并记住位置
  initTop();

  const unsubscribeUser = store.subscribe('user', () => {
    // 登录态变化（切换账号/退出/提权）时清空账号缓存
    accountCache = null;
    renderHandle();
    renderPanel();
  });

  const unsubscribeView = store.subscribe('currentView', (view) => {
    panel.querySelectorAll('[data-nav]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.nav === view);
    });
  });

  // 好友申请红点：有待处理申请时亮起，处理完自动消失
  const unsubscribeBadge = store.subscribe('friendRequestCount', updateFriendBadge);

  // 设置页调整「侧边栏菜单」后即时重建（prefs.js 统一广播 ui:prefs-changed）
  const onPrefsChanged = () => renderPanel();
  window.addEventListener('ui:prefs-changed', onPrefsChanged);

  return () => {
    destroyed = true;
    if (activeSetOpen === setOpen) activeSetOpen = null;
    unsubscribeUser();
    unsubscribeView();
    unsubscribeBadge();
    window.removeEventListener('ui:prefs-changed', onPrefsChanged);
    offGlobalShortcut();
    handle.removeEventListener('pointerdown', onPointerDown);
    handle.removeEventListener('pointermove', onPointerMove);
    handle.removeEventListener('pointerup', onPointerUp);
    handle.removeEventListener('pointercancel', onPointerCancel);
    handle.removeEventListener('dragstart', onDragStart);
    window.removeEventListener('resize', onResize);
    root.remove();
  };
}
