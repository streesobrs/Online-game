/**
 * 设置页（#/settings）
 *
 * 布局：左侧分类导航 + 右侧只渲染当前分类，避免所有设置项堆成一长条。
 * 分类（每个分类内部按小类分组）：
 * - 🎨 外观：主题/装扮入口、动效（动画开关/速率）、布局（界面密度）
 * - 🧭 界面：导航形态（顶部导航/账号入口）、侧边栏菜单、启动页、悬浮组件
 * - 🔔 通知：提示条（位置/方向/时长/预览）、好友提醒、系统提醒（版本更新弹窗）
 * - 🎮 游戏：棋盘辅助（最后一步标记）、声音（游戏音效）、游戏内设置入口说明
 * - ⌨ 快捷键：全部快捷键与自定义键位
 * - 👤 账号：账号概览、安全（密码/管理员）、隐私设置（分组）、退出登录
 * - 🧭 入口：站内所有功能页面的完整快捷入口
 * - ⚙️ 高级：版本与更新、实验功能（测试功能）、引导与客户端、重置
 *
 * 页面本身无状态：所有开关都直接读写 localStorage（layouts/mode.js + core/prefs.js），
 * 改动即时生效，重新进入页面也能读回当前值。
 */
import { el } from '../../utils/dom.js';
import { toast } from '../../components/toast.js';
import { modal } from '../../components/modal.js';
import { go } from '../../core/router.js';
import * as auth from '../../core/auth.js';
import { api } from '../../core/api.js';
import { switchRow, selectRow } from '../../components/navPrefs.js';
import { buildPrivacyRows, mergePrivacy } from '../../components/privacyPanel.js';
import { PRIVACY_OPTIONS } from '../../data/privacyOptions.js';
import { buildShortcutEditor } from '../../components/shortcutEditor.js';
import { SHORTCUT_DEFS } from '../../data/shortcutDefs.js';
import { isCustomized } from '../../core/shortcuts.js';
import { getDrawerItems, getDrawerFixedItems } from '../../data/navItems.js';
import { isTestMode, setTestMode } from '../../utils/features.js';
import { getShopUi, setShopUi } from '../../utils/shopUi.js';
import { startSettingsTour } from '../../components/onboarding.js';
import { getNavPrefs, setNavPrefs } from '../../layouts/mode.js';
import { store } from '../../core/store.js';
import { eventBus } from '../../core/eventBus.js';
import { getCurrentTheme, getThemeList } from '../themes/index.js';
import { avatarEl, fetchAvatarData } from '../../utils/avatar.js';
import { titleBadge } from '../../utils/cosmetics.js';
import { requireSecondaryPassword, openSecondaryPasswordModal } from '../../utils/secondaryPassword.js';
import {
  START_PAGE_OPTIONS, ANIM_SPEED_OPTIONS, DENSITY_OPTIONS,
  TOAST_POSITION_OPTIONS, TOAST_DIRECTION_OPTIONS, TOAST_DURATION_OPTIONS,
  getUiPrefs, setUiPrefs, resetUiPrefs,
} from '../../core/prefs.js';
import { startOnboarding, resetOnboarding, resetAllTours } from '../../components/onboarding.js';
import { sfx } from '../../core/sfx.js';

/** 旧分类 id 兼容（历史链接 / store 里可能还存着旧值） */
const TAB_ALIASES = { game: 'gameplay', more: 'advanced' };

/** 记住上次停留的设置分类 */
const SETTINGS_TAB_KEY = 'ui-settings-tab';

/** 设置项搜索：分类标签 + 关键词 */
function matchesCategory(cat, query) {
  const terms = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return true;
  const hay = `${cat.label} ${cat.keywords || ''}`.toLowerCase();
  return terms.every((term) => hay.includes(term));
}

/** 隐私设置按小类分组 */
const PRIVACY_BASIC_KEYS = ['bio', 'stats', 'achievements', 'isAdmin'];
const PRIVACY_TIME_KEYS = ['createdAt', 'loginCount', 'lastLogin', 'lastSeen'];

/** 分区外壳 */
function section(title, hint, children) {
  return el('section', { class: 'settings-section panel' }, [
    el('h2', { class: 'panel-title' }, title),
    hint ? el('p', { class: 'settings-hint' }, hint) : null,
    ...children,
  ]);
}

/** 分区内的小类分组 */
function subgroup(title, children) {
  return el('div', { class: 'settings-subgroup' }, [
    el('h3', { class: 'settings-subtitle' }, title),
    ...children,
  ]);
}

/** 启动页单选卡片 */
function choiceCard({ icon, name, active, onSelect }) {
  return el('button', {
    class: 'settings-choice' + (active ? ' active' : ''),
    onClick: onSelect,
  }, [
    el('span', { class: 'settings-choice-icon' }, icon),
    el('span', { class: 'settings-choice-name' }, name),
    el('span', { class: 'settings-choice-check' }, active ? '✓' : ''),
  ]);
}

/** 跳转类入口按钮 */
function linkButton(icon, label, onClick) {
  return el('button', { class: 'settings-link', onClick }, [
    el('span', { class: 'settings-link-icon' }, icon),
    el('span', { class: 'settings-link-label' }, label),
    el('span', { class: 'settings-link-arrow' }, '›'),
  ]);
}

/** 恢复本分类默认按钮 */
function resetCategoryButton(onClick, label = '恢复本分类默认') {
  return el('div', { class: 'settings-reset-row' }, [
    el('button', { class: 'settings-reset-btn', type: 'button', onClick }, label),
  ]);
}

/** 功能入口磁贴（入口页网格用） */
function entryTile({ icon, name, hint, onClick }) {
  return el('button', { class: 'settings-entry', type: 'button', title: name, onClick }, [
    el('span', { class: 'settings-entry-icon' }, icon),
    el('span', { class: 'settings-entry-text' }, [
      el('span', { class: 'settings-entry-name' }, name),
      hint ? el('span', { class: 'settings-entry-hint' }, hint) : null,
    ]),
  ]);
}

/**
 * 设置页「入口」分类的完整功能清单。
 * 覆盖全部已注册的用户可访问路由（含大厅内游戏、已并入个人资料/设置页的别名路由），
 * 新增功能时同步在这里补一条即可。
 */
const HUB_SECTIONS = [
  {
    title: '🎮 游戏',
    hint: '直接打开对应游戏，或进入游戏大厅选择联机 / AI 模式。',
    items: [
      { id: 'games', icon: '🎮', name: '游戏大厅', hint: '全部游戏与模式' },
      { id: 'gobang', icon: '⚫', name: '五子棋', hint: '15×15 联机 / AI' },
      { id: 'go', icon: '⚪', name: '围棋', hint: '19 路联机 / AI' },
      { id: 'chinese-chess', icon: '♟', name: '中国象棋', hint: '联机 / AI 对战' },
      { id: 'snake', icon: '🐍', name: '贪吃蛇', hint: '多人同屏竞技' },
      { id: 'match3', icon: '🍬', name: '消消乐', hint: '单机三消闯关' },
      { id: 'train3d', icon: '🚆', name: '3D驾驶', hint: '列车驾驶模拟' },
      { id: 'survivors', icon: '⚔️', name: '刷怪肉鸽', hint: '俯视角割草肉鸽' },
      { id: 'doudizhu', icon: '🃏', name: '斗地主', hint: '3 人联机房间' },
    ],
  },
  {
    title: '👥 社交',
    hint: '公告、好友与聊天。',
    items: [
      { id: 'announcements', icon: '📢', name: '公告', hint: '站点与活动公告' },
      { id: 'friends', icon: '💛', name: '好友', hint: '好友列表与申请' },
      { id: 'chat', icon: '💬', name: '聊天', hint: '大厅聊天与私聊' },
    ],
  },
  {
    title: '🏆 竞技与辅助',
    hint: '榜单、观战、每日一题、成就与帮助。',
    items: [
      { id: 'leaderboard', icon: '📊', name: '排行榜', hint: '各游戏榜单' },
      { id: 'spectate', icon: '👁', name: '观战', hint: '观看进行中的对局' },
      { id: 'puzzle', icon: '🧩', name: '每日一题', hint: '五子棋残局挑战' },
      { id: 'achievements', icon: '🏆', name: '成就', hint: '成就进度与奖励' },
      { id: 'feedback', icon: '📝', name: '帮助/反馈', hint: '帮助、反馈与更新日志' },
    ],
  },
  {
    title: '📖 图鉴与成长',
    hint: '收集与养成内容。',
    items: [
      { id: 'codex', icon: '📖', name: '图鉴', hint: '消消乐图鉴与养成' },
      { id: 'survivor-codex', icon: '🌟', name: '刷怪图鉴', hint: '天赋 / 强化 / 怪物' },
    ],
  },
  {
    title: '👤 账号与消费',
    hint: '个人资料、商城、主题与设置。',
    items: [
      { id: 'profile', icon: '👤', name: '个人资料', hint: '资料 / 战绩 / 成就' },
      { id: 'shop', icon: '🛒', name: '商城', hint: '装扮 / 道具 / 抽奖' },
      { id: 'themes', icon: '🎨', name: '主题', hint: '切换界面主题' },
      { id: 'shortcuts', icon: '⌨', name: '快捷键', hint: '查看与自定义键位' },
      { id: 'admin', icon: '🛠️', name: '后台管理', hint: '仅管理员可见', adminOnly: true },
    ],
  },
  {
    title: '🕰️ 客户端与引导',
    hint: '切换旧版界面、打开教程中心或重新查看新手指引。',
    items: [
      { id: 'tutorial', icon: '🎓', name: '教程中心', hint: '查看并重看全部引导' },
      { id: '__legacy', icon: '🕰️', name: '旧版客户端', hint: '切回旧版界面' },
      { id: '__tour', icon: '🧭', name: '重放新手指引', hint: '重新查看引导气泡' },
    ],
  },
];

/** 当前主题名称（主题选择仍保留在个人资料页） */
function currentThemeName() {
  const id = getCurrentTheme() || localStorage.getItem('selectedTheme') || 'default';
  const found = getThemeList().find((t) => t.id === id);
  if (found) return found.name;
  return id === 'default' ? '默认' : id;
}

/** 等级计算（与服务端 / 个人资料页同算法，仅用于概览显示） */
function calcLevel(totalExp, expMap = {}, maxLevel = 50) {
  const getExp = (lv) => expMap[lv] || Math.max(100, (lv - 1) * 100);
  let level = 1;
  let exp = totalExp || 0;
  while (level < maxLevel) {
    const need = getExp(level);
    if (exp < need) break;
    exp -= need;
    level += 1;
  }
  return level;
}

/** 修改 / 设置密码弹窗（与个人资料页行为一致） */
async function openPasswordModal() {
  const userId = localStorage.getItem('currentAccountId') || '';
  let hasPassword = false;
  try {
    const res = await api.profile.get(userId);
    hasPassword = !!res?.account?.hasPassword;
  } catch (err) {
    toast.error('读取账号信息失败');
    return;
  }

  const oldEl = el('input', { type: 'password', class: 'input', placeholder: '当前密码' });
  const newEl = el('input', { type: 'password', class: 'input', placeholder: '新密码（至少6位）' });
  const new2El = el('input', { type: 'password', class: 'input', placeholder: '再次输入新密码' });
  const inputs = hasPassword ? [oldEl, newEl, new2El] : [newEl, new2El];
  inputs.forEach((i) => { i.style.width = '100%'; i.style.marginBottom = '10px'; });

  const show = () => modal.show({
    title: hasPassword ? '🔑 修改密码' : '🔑 设置密码',
    content: el('div', { style: 'padding:4px 0;' }, inputs),
    confirmText: '确认',
    showCancel: true,
    cancelText: '取消',
    onConfirm: () => {
      if (hasPassword && !oldEl.value.trim()) { toast.warn('请输入当前密码'); show(); return; }
      const p = newEl.value;
      if (p.length < 6) { toast.warn('新密码至少6位'); show(); return; }
      if (p !== new2El.value) { toast.warn('两次密码输入不一致'); show(); return; }
      if (hasPassword) auth.changePassword(oldEl.value, p);
      else auth.setPassword(p);
      toast.info('正在提交...');
    },
  });
  show();
}

/** 管理员提权弹窗（凭升级密钥，仅非管理员显示入口） */
function openAdminUpgradeModal() {
  const user = store.get('user');
  const accountId = localStorage.getItem('currentAccountId')
    || user?.account?.account?.id
    || user?.account?.id;
  if (!accountId) { toast.warn('请先登录账号'); return; }

  const keyEl = el('input', { type: 'password', class: 'input', placeholder: '请输入管理员升级密钥' });
  keyEl.style.width = '100%';

  const show = () => modal.show({
    title: '👑 升级为管理员',
    content: el('div', { style: 'padding:4px 0;' }, [
      el('p', { style: 'margin:0 0 10px;font-size:12px;line-height:1.6;color:#718096;' },
        '升级后可访问后台管理系统（用户 / 游戏管理等），请妥善保管管理员权限。'),
      keyEl,
    ]),
    confirmText: '确认升级',
    showCancel: true,
    cancelText: '取消',
    onConfirm: () => {
      const key = keyEl.value.trim();
      if (!key) { toast.warn('请输入管理员升级密钥'); show(); return; }
      toast.info('正在升级...');
      auth.upgradeToAdmin(accountId, key);
    },
  });
  show();
  setTimeout(() => keyEl.focus(), 50);
}

/** 当前登录账号是否为管理员（后台入口只对管理员显示） */
function isAdminAccount() {
  const user = store.get('user');
  const inner = user?.account?.account || user?.account || null;
  return !!inner?.isAdmin;
}

/**
 * 账号概览卡：先用本地缓存同步渲染出完整卡片（固定高度），
 * 异步数据回来只更新文字/头像，不重建结构，避免切换分类时高度跳变导致抖动。
 */
function buildAccountOverviewSection() {
  const user = store.get('user');
  const inner = user?.account?.account || user?.account || {};
  const userId = localStorage.getItem('currentAccountId') || inner.id || '';
  const initialName = inner.nickname || inner.username
    || localStorage.getItem('nickname') || '未命名';
  const initialType = inner.type === 'guest'
    ? '游客账号'
    : (inner.isAdmin ? '管理员' : '正式账号');

  const avatarHost = el('div', { class: 'settings-account-avatar' }, avatarEl(null, null, 48));
  const nameEl = el('span', { class: 'settings-account-nick' }, initialName);
  const nameWrap = el('div', { class: 'settings-account-name', title: initialName }, [nameEl]);
  const tagEl = el('span', { class: 'settings-account-tag' }, initialType);
  const levelEl = el('span', { class: 'settings-account-level' }, 'Lv.…');
  let idEl = inner.id ? el('span', { class: 'settings-account-id' }, `ID ${inner.id}`) : null;
  const metaEl = el('div', { class: 'settings-account-meta' }, [tagEl, levelEl, idEl]);
  const host = el('div', { class: 'settings-account-card' }, [
    avatarHost,
    el('div', { class: 'settings-account-info' }, [nameWrap, metaEl]),
    el('button', {
      class: 'settings-account-btn',
      type: 'button',
      onClick: () => go('profile'),
    }, '个人资料 ›'),
  ]);

  (async () => {
    let data = null;
    let expMap = {};
    let avatarData = null;
    try {
      const [proRes, expRes, av] = await Promise.all([
        api.profile.get(userId),
        api.profile.levelExp(),
        fetchAvatarData(userId).catch(() => null),
      ]);
      data = proRes?.data || null;
      expMap = expRes?.data || {};
      avatarData = av;
    } catch (err) { /* 失败时保留本地缓存渲染 */ }

    const account = data?.account || inner;
    const nickname = account.nickname || account.username
      || localStorage.getItem('nickname') || initialName;
    const typeTag = account.type === 'guest'
      ? '游客账号'
      : (account.isAdmin ? '管理员' : '正式账号');
    const exp = data?.profile?.exp ?? user?.account?.profile?.exp ?? 0;
    const level = calcLevel(exp, expMap);
    const cosmetics = avatarData?.cosmetics || data?.cosmetics || null;
    const cosmeticConfig = avatarData?.cosmeticConfig || null;

    // 只更新已有节点内容，卡片高度保持不变
    nameEl.textContent = nickname;
    nameWrap.title = nickname;
    nameWrap.querySelectorAll('.cosmetic-title-badge').forEach((n) => n.remove());
    const badge = titleBadge(cosmetics, cosmeticConfig);
    if (badge) nameWrap.append(badge);
    tagEl.textContent = typeTag;
    levelEl.textContent = `Lv.${level}`;
    if (account.id) {
      if (!idEl) {
        idEl = el('span', { class: 'settings-account-id' });
        metaEl.append(idEl);
      }
      idEl.textContent = `ID ${account.id}`;
    }
    avatarHost.innerHTML = '';
    avatarHost.append(avatarEl(cosmetics, cosmeticConfig, 48));
  })();
  return section('👤 账号概览', null, [host]);
}

/** 相对时间文案（登录设备最近活跃） */
function formatDeviceTime(ts) {
  const t = Number(ts) || 0;
  if (!t) return '未知';
  const diff = Date.now() - t;
  if (diff < 60 * 1000) return '刚刚';
  if (diff < 60 * 60 * 1000) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff < 24 * 60 * 60 * 1000) return `${Math.floor(diff / 3600000)} 小时前`;
  if (diff < 30 * 24 * 60 * 60 * 1000) return `${Math.floor(diff / 86400000)} 天前`;
  try {
    return new Date(t).toLocaleDateString('zh-CN');
  } catch (e) {
    return '较早';
  }
}

/**
 * 登录设备管理：展示当前账号登录过的设备（当前设备置顶标记），
 * 支持下线单台设备或一键下线其他设备（被移除设备的 Token 将失效）。
 */
function buildDeviceSection() {
  const userId = localStorage.getItem('currentAccountId') || '';
  const listHost = el('div', { class: 'settings-device-list' }, [
    el('div', { class: 'settings-device-empty' }, '⏳ 正在读取登录设备…'),
  ]);
  let devices = [];
  let revokeAllBtn = null;

  const renderList = () => {
    listHost.innerHTML = '';
    if (!devices.length) {
      listHost.append(el('div', { class: 'settings-device-empty' }, '暂无登录设备记录'));
      if (revokeAllBtn) revokeAllBtn.disabled = true;
      return;
    }
    devices.forEach((d) => {
      const isPc = /Windows|macOS|Linux/i.test(d.name || '');
      const metaParts = [];
      if (d.ip) metaParts.push(`IP ${d.ip}`);
      metaParts.push(`最近活跃：${formatDeviceTime(d.lastActiveAt || d.lastLoginAt)}`);
      const row = el('div', { class: 'settings-device-item' + (d.isCurrent ? ' current' : '') }, [
        el('span', { class: 'settings-device-icon' }, isPc ? '💻' : '📱'),
        el('div', { class: 'settings-device-info' }, [
          el('div', { class: 'settings-device-name-row' }, [
            el('span', { class: 'settings-device-name', title: d.name || '未知设备' }, d.name || '未知设备'),
            d.isCurrent ? el('span', { class: 'settings-device-tag' }, '当前设备') : null,
          ]),
          el('div', { class: 'settings-device-meta' }, metaParts.join(' · ')),
        ]),
        d.isCurrent ? null : el('button', {
          class: 'settings-device-btn',
          type: 'button',
          onClick: async () => {
            const secondaryPassword = await requireSecondaryPassword({
              reason: `下线「${d.name || '未知设备'}」`,
            });
            if (!secondaryPassword) return;
            try {
              const res = await api.account.revokeDevice(userId, d.deviceId, secondaryPassword);
              devices = res?.devices || devices.filter((x) => x.deviceId !== d.deviceId);
              renderList();
              toast.success(res?.message || '已下线该设备');
            } catch (err) {
              toast.error(err.message || '下线失败');
            }
          },
        }, '下线'),
      ]);
      listHost.append(row);
    });
    if (revokeAllBtn) {
      revokeAllBtn.disabled = devices.filter((d) => !d.isCurrent).length === 0;
    }
  };

  const load = async () => {
    if (!userId) {
      devices = [];
      renderList();
      return;
    }
    try {
      const res = await api.account.getDevices(userId);
      devices = Array.isArray(res?.devices) ? res.devices : [];
    } catch (err) {
      devices = [];
      toast.error(err.message || '读取登录设备失败');
    }
    renderList();
  };

  revokeAllBtn = el('button', {
    class: 'settings-device-all-btn',
    type: 'button',
    onClick: async () => {
      const others = devices.filter((d) => !d.isCurrent).length;
      if (!others) return;
      const secondaryPassword = await requireSecondaryPassword({
        reason: `下线除当前设备外的 ${others} 台设备`,
      });
      if (!secondaryPassword) return;
      try {
        const res = await api.account.revokeOtherDevices(userId, secondaryPassword);
        devices = res?.devices || devices.filter((d) => d.isCurrent);
        renderList();
        toast.success(res?.message || '已下线其他设备');
      } catch (err) {
        toast.error(err.message || '操作失败');
      }
    },
  }, '下线其他设备');

  load();

  const host = el('div', { class: 'settings-devices' }, [
    el('p', { class: 'settings-hint' }, '这里列出最近登录过该账号的设备；下线或移除设备需要验证二级密码，移除后该设备需重新登录。'),
    listHost,
    el('div', { class: 'settings-actions' }, [
      revokeAllBtn,
      el('button', {
        class: 'settings-reset-btn',
        type: 'button',
        onClick: () => load(),
      }, '刷新列表'),
    ]),
  ]);

  return section('📱 登录设备', null, [host]);
}

/**
 * 隐私设置：先用默认值同步渲染完整列表（高度固定），
 * 服务端数据回来只同步开关值（行数/结构不变），避免加载完成时页面高度突变。
 */
function buildPrivacySection() {
  const userId = localStorage.getItem('currentAccountId') || '';
  const toggles = mergePrivacy({});
  const basicHost = el('div', { class: 'privacy-rows' });
  const timeHost = el('div', { class: 'privacy-rows' });
  const renderRows = () => {
    basicHost.innerHTML = '';
    timeHost.innerHTML = '';
    basicHost.append(...buildPrivacyRows(toggles,
      PRIVACY_OPTIONS.filter((o) => PRIVACY_BASIC_KEYS.includes(o.key))));
    timeHost.append(...buildPrivacyRows(toggles,
      PRIVACY_OPTIONS.filter((o) => PRIVACY_TIME_KEYS.includes(o.key))));
  };
  renderRows();

  let touched = false;
  const host = el('div', { class: 'settings-privacy' }, [
    el('p', { class: 'settings-hint' },
      '关闭后，其他用户查看你的主页 / 资料卡时看不到对应信息。'),
    subgroup('基本资料展示', [basicHost]),
    subgroup('时间与登录信息', [timeHost]),
    el('div', { class: 'settings-actions' }, [
      el('button', {
        class: 'btn-primary settings-save',
        onClick: () => {
          auth.updateProfile({ privacy: { ...toggles } });
          toast.info('隐私设置已保存');
        },
      }, '保存隐私设置'),
      el('button', {
        class: 'settings-reset-btn',
        type: 'button',
        onClick: () => {
          PRIVACY_OPTIONS.forEach((opt) => { toggles[opt.key] = opt.default; });
          renderRows();
          toast.info('已还原为默认值，点击保存后生效');
        },
      }, '恢复默认隐私设置'),
    ]),
  ]);
  host.addEventListener('change', () => { touched = true; });

  // 服务端值回来前用户已经手动改过，就不再覆盖
  (async () => {
    try {
      const res = await api.profile.get(userId);
      if (touched) return;
      const merged = mergePrivacy(res?.privacy || {});
      Object.keys(merged).forEach((k) => { toggles[k] = merged[k]; });
      renderRows();
    } catch (err) { /* 保留默认值，至少能改 */ }
  })();

  return section('🛡️ 隐私设置', null, [host]);
}

/**
 * 侧边栏（全局抽屉）菜单项开关
 * 勾选 = 在右侧抽屉里显示；关闭即从抽屉移除，顶部导航不受影响
 */
function buildDrawerNavPanel() {
  const hidden = new Set(getUiPrefs().drawerHidden);
  const items = getDrawerItems({ includeAdmin: isAdminAccount() });
  const fixedItems = getDrawerFixedItems({ includeAdmin: isAdminAccount() });
  const toggle = (id, visible) => {
    const next = new Set(getUiPrefs().drawerHidden);
    if (visible) next.delete(id);
    else next.add(id);
    setUiPrefs({ drawerHidden: [...next] });
  };

  // 按分组渲染：游戏 / 社交 / 辅助 / 账号与消费 / 设置
  const groups = [];
  items.forEach((item) => {
    let group = groups.find((g) => g.title === item.group);
    if (!group) {
      group = { title: item.group, items: [] };
      groups.push(group);
    }
    group.items.push(item);
  });

  return el('div', { class: 'nav-prefs settings-drawer-prefs' }, [
    ...groups.flatMap((group) => [
      el('div', { class: 'settings-drawer-group-title' }, group.title),
      ...group.items.map((item) => switchRow({
        name: `${item.icon} ${item.name}`,
        checked: !hidden.has(item.id),
        onChange: (v) => toggle(item.id, v),
      })),
    ]),
    // 底部固定入口：不随列表滚动，也不可隐藏
    el('div', { class: 'settings-drawer-group-title' }, '固定入口（底部）'),
    ...fixedItems.map((item) => switchRow({
      name: `${item.icon} ${item.name}`,
      hint: '固定在侧边栏底部，不随列表滚动',
      checked: true,
      disabled: true,
      onChange: () => { /* 固定项，不响应 */ },
    })),
  ]);
}

/** 当前版本信息行（异步读取 /version） */
function buildVersionRow() {
  const valueEl = el('span', { class: 'settings-version-value' }, '读取中...');
  fetch('/version', { cache: 'no-store' })
    .then((res) => (res.ok ? res.json() : null))
    .then((data) => {
      const build = Number(data?.build);
      if (Number.isInteger(build) && build > 0) {
        valueEl.textContent = data.version
          ? `v${data.version} · Build ${build}`
          : `Build ${build}`;
      } else {
        valueEl.textContent = '未知';
      }
    })
    .catch(() => { valueEl.textContent = '未知'; });
  return el('div', { class: 'settings-version-row' }, [
    el('span', { class: 'settings-version-label' }, '当前版本'),
    valueEl,
  ]);
}

/** 统计某个分类里改动过的设置项数量（用于分类导航角标） */
function countCategoryChanges(id) {
  const p = getUiPrefs();
  const nav = getNavPrefs();
  switch (id) {
    case 'appearance':
      return (p.animEnabled !== true ? 1 : 0)
        + (p.animSpeed !== 1 ? 1 : 0)
        + (p.density !== 'standard' ? 1 : 0);
    case 'interface':
      return (nav.topbar !== true ? 1 : 0)
        + (nav.account !== 'drawer' ? 1 : 0)
        + (p.startPage !== 'games' ? 1 : 0)
        + (p.floatChat !== true ? 1 : 0)
        + (p.drawerHidden.length > 0 ? 1 : 0);
    case 'notifications':
      return (p.toastPosition !== 'top-right' ? 1 : 0)
        + (p.toastDirection !== 'auto' ? 1 : 0)
        + (p.toastDuration !== 3000 ? 1 : 0)
        + (p.friendBadge !== true ? 1 : 0)
        + (p.friendToast !== true ? 1 : 0)
        + (p.friendOnline !== true ? 1 : 0)
        + (p.updatePopup !== true ? 1 : 0);
    case 'gameplay':
      return (p.lastMove !== true ? 1 : 0)
        + (p.sfxEnabled !== true ? 1 : 0);
    case 'shortcuts':
      return SHORTCUT_DEFS.filter((d) => isCustomized(d.id)).length;
    case 'advanced':
      return isTestMode() ? 1 : 0;
    default:
      return 0;
  }
}

/**
 * 渲染设置页
 * @param {HTMLElement} container - #view-root
 */
export function renderSettings(container) {
  // 当前分类：优先旧路由 #/shortcuts 指定的分类，其次上次停留的分类，默认「外观」
  let activeTab = 'appearance';
  const initTab = store.get('settings.initTab');
  if (initTab) {
    activeTab = TAB_ALIASES[initTab] || initTab;
    store.set('settings.initTab', null); // 已消费，避免下次进入仍停在该分类
  } else {
    try {
      const savedTab = localStorage.getItem(SETTINGS_TAB_KEY);
      if (savedTab) activeTab = TAB_ALIASES[savedTab] || savedTab;
    } catch (err) { /* 隐私模式忽略 */ }
  }
  // 快捷键采集监听：切换分类时必须解绑，否则会拦下全站按键
  let editorCleanup = null;

  // 提权成功：刷新当前分类（「升级为管理员」消失，「入口」里的后台入口变为可见），并询问是否前往
  const offAdminUpgrade = eventBus.on('user:adminUpgradeResult', (data) => {
    if (!data?.success) return;
    render();
    setTimeout(() => {
      modal.show({
        title: '🎉 升级成功',
        content: '您现在可以访问后台管理系统了，是否立即前往？',
        confirmText: '前往后台',
        cancelText: '稍后',
        onConfirm: () => go('admin'),
      });
    }, 300);
  });

  /** 分类定义：每个分类返回自己的 section 列表 */
  const categories = [
    {
      id: 'appearance',
      icon: '🎨',
      label: '外观',
      keywords: '主题 装扮 皮肤 动画 动效 速率 密度 紧凑 外观 特效',
      build: (prefs) => [
        section('🎨 主题与装扮', '主题与外观装扮仍在个人资料 / 商城中管理，这里提供快捷入口。', [
          el('div', { class: 'settings-links' }, [
            linkButton('🎨', `主题设置（当前：${currentThemeName()}）`, () => go('themes')),
            linkButton('✨', '我的装扮', () => {
              store.set('shop.initView', 'cosmetics');
              go('shop');
            }),
          ]),
        ]),
        section('✨ 动效', '动画总开关与播放速率，改动立即生效。', [
          el('div', { class: 'nav-prefs' }, [
            switchRow({
              name: '启用动画',
              hint: '关闭后所有过渡与循环动画立即停止（低配设备更省电）',
              checked: prefs.animEnabled,
              onChange: (v) => {
                setUiPrefs({ animEnabled: v });
                toast.success(v ? '已启用动画' : '已关闭动画');
              },
            }),
            selectRow({
              name: '动画速率',
              hint: '过渡与动画的播放速度：2x 更快，0.5x 更慢',
              options: ANIM_SPEED_OPTIONS,
              value: String(prefs.animSpeed),
              onChange: (v) => setUiPrefs({ animSpeed: parseFloat(v) }),
            }),
          ]),
        ]),
        section('📐 布局', '控制面板与列表的紧凑程度。', [
          el('div', { class: 'nav-prefs' }, [
            selectRow({
              name: '界面密度',
              hint: '紧凑会缩小面板内边距，一屏显示更多内容',
              options: DENSITY_OPTIONS,
              value: prefs.density,
              onChange: (v) => setUiPrefs({ density: v }),
            }),
          ]),
        ]),
        resetCategoryButton(() => {
          resetUiPrefs(['animEnabled', 'animSpeed', 'density']);
          render();
          toast.success('已恢复外观默认设置');
        }),
      ],
    },
    {
      id: 'interface',
      icon: '🧭',
      label: '界面',
      keywords: '顶部导航 导航栏 账号入口 抽屉 悬浮头像 侧边栏 菜单 启动页 默认页 悬浮聊天坞 悬浮窗 导航',
      build: (prefs) => {
        const nav = getNavPrefs();
        return [
          section('🧭 导航形态', '导航栏与账号入口的显示方式，改动即时生效。', [
            el('div', { class: 'nav-prefs' }, [
              switchRow({
                name: '顶部导航栏',
                hint: '游戏 / 好友 / 聊天 / 商城等大类按钮',
                checked: nav.topbar,
                onChange: (v) => { setNavPrefs({ topbar: v }); },
              }),
              selectRow({
                name: '账号入口',
                hint: '账号信息收进右侧贴边把手，或显示在右上角悬浮头像',
                options: [
                  { id: 'drawer', name: '全局抽屉（右侧把手）' },
                  { id: 'float', name: '悬浮头像（右上角）' },
                ],
                value: nav.account,
                onChange: (v) => { setNavPrefs({ account: v }); },
              }),
            ]),
          ]),
          section('🧭 侧边栏菜单', '右侧抽屉里显示哪些入口；关闭后仍可从对应页面进入。', [
            buildDrawerNavPanel(),
          ]),
          section('🚪 启动与默认', '直接打开站点（没有 #/xxx）时落在哪一页。', [
            el('div', { class: 'settings-choices' },
              START_PAGE_OPTIONS.map((opt) => choiceCard({
                icon: opt.icon,
                name: opt.name,
                active: prefs.startPage === opt.id,
                onSelect: () => {
                  setUiPrefs({ startPage: opt.id });
                  render();
                  toast.success(`启动页已设为「${opt.name}」`);
                },
              }))),
          ]),
          section('💬 悬浮组件', '页面角落的常驻组件，按需保留。', [
            el('div', { class: 'nav-prefs' }, [
              switchRow({
                name: '悬浮聊天坞',
                hint: '右下角的聊天 / 在线按钮；关闭后仍可从导航栏「聊天」进入',
                checked: prefs.floatChat,
                onChange: (v) => setUiPrefs({ floatChat: v }),
              }),
            ]),
          ]),
          resetCategoryButton(() => {
            setNavPrefs({ topbar: true, account: 'drawer' });
            resetUiPrefs(['startPage', 'floatChat', 'drawerHidden']);
            render();
            toast.success('已恢复界面默认设置');
          }),
        ];
      },
    },
    {
      id: 'notifications',
      icon: '🔔',
      label: '通知',
      keywords: '提示条 toast 位置 方向 时长 预览 好友 申请 红点 弹窗 上线 更新 版本 通知',
      build: (prefs) => [
        section('💬 提示条', '界面上浮动提示（保存成功、奖励到账等）的位置、方向与时长。', [
          el('div', { class: 'nav-prefs' }, [
            selectRow({
              name: '显示位置',
              hint: '提示条从屏幕的哪个角 / 边出现',
              options: TOAST_POSITION_OPTIONS,
              value: prefs.toastPosition,
              onChange: (v) => {
                setUiPrefs({ toastPosition: v });
                toast.info('提示条位置已更新');
              },
            }),
            selectRow({
              name: '弹出方向',
              hint: '自动 = 从所在的边滑入（顶部向下、底部向上）',
              options: TOAST_DIRECTION_OPTIONS,
              value: prefs.toastDirection,
              onChange: (v) => {
                setUiPrefs({ toastDirection: v });
                toast.info('提示条弹出方向已更新');
              },
            }),
            selectRow({
              name: '停留时长',
              hint: '每条提示自动消失前停留多久',
              options: TOAST_DURATION_OPTIONS,
              value: String(prefs.toastDuration),
              onChange: (v) => setUiPrefs({ toastDuration: parseInt(v, 10) }),
            }),
          ]),
          el('button', {
            class: 'btn-primary settings-save',
            type: 'button',
            onClick: () => toast.info('这是一条提示预览，位置与时长按当前设置显示'),
          }, '预览提示效果'),
        ]),
        section('👥 好友提醒', '好友申请与上线时的提示方式。', [
          el('div', { class: 'nav-prefs' }, [
            switchRow({
              name: '好友申请红点',
              hint: '导航栏「好友」上的待处理申请数字角标',
              checked: prefs.friendBadge,
              onChange: (v) => setUiPrefs({ friendBadge: v }),
            }),
            switchRow({
              name: '好友申请弹窗提示',
              hint: '收到好友申请时在右下角弹出提示条',
              checked: prefs.friendToast,
              onChange: (v) => setUiPrefs({ friendToast: v }),
            }),
            switchRow({
              name: '好友上线提醒',
              hint: '好友上线时弹出提示；也可在好友页顶部按钮开关',
              checked: prefs.friendOnline,
              onChange: (v) => setUiPrefs({ friendOnline: v }),
            }),
          ]),
        ]),
        section('🆕 系统提醒', '版本更新等系统级提示。', [
          el('div', { class: 'nav-prefs' }, [
            switchRow({
              name: '版本更新弹窗',
              hint: '检测到新版本时自动弹出更新内容；关闭后仍可在「高级与关于」查看更新日志',
              checked: prefs.updatePopup,
              onChange: (v) => setUiPrefs({ updatePopup: v }),
            }),
          ]),
        ]),
        resetCategoryButton(() => {
          resetUiPrefs([
            'toastPosition', 'toastDirection', 'toastDuration',
            'friendBadge', 'friendToast', 'friendOnline', 'updatePopup',
          ]);
          render();
          toast.success('已恢复通知默认设置');
        }),
      ],
    },
    {
      id: 'gameplay',
      icon: '🎮',
      label: '游戏',
      keywords: '棋盘 最后一步 标记 音效 声音 游戏 斗地主 刷怪 3D 画质 震动 牌面 排序',
      build: (prefs) => [
        section('🎯 棋盘辅助', '棋盘上的辅助标记，关闭不影响走子规则。', [
          switchRow({
            name: '最后一步标记',
            hint: '在上一手落点显示标记（五子棋 / 围棋 / 象棋）',
            checked: prefs.lastMove,
            onChange: (v) => {
              setUiPrefs({ lastMove: v });
              toast.success(v ? '已显示最后一步标记' : '已隐藏最后一步标记');
            },
          }),
        ]),
        section('🔊 声音', '对局过程中的合成音效，不需要任何音频资源。', [
          switchRow({
            name: '游戏音效',
            hint: '落子 / 吃子 / 斗地主出牌 / 胜利 / 错误提示音',
            checked: prefs.sfxEnabled,
            onChange: (v) => {
              sfx.setEnabled(v);
              toast.success(v ? '已开启游戏音效' : '已关闭游戏音效');
            },
          }),
        ]),
        section('🎛️ 游戏内设置', '画质、震动、牌面排序等专属设置保留在各游戏内调整，点击可直接进入对应游戏。', [
          el('div', { class: 'settings-links' }, [
            linkButton('🃏', '斗地主：牌面排序 / 音效（游戏内右上角）', () => go('doudizhu')),
            linkButton('⚔️', '刷怪肉鸽：画质预设 / 粒子 / 震动（游戏内「画质设置」）', () => go('survivors')),
            linkButton('🚆', '3D驾驶：分辨率 / 阴影 / 植被 / 音效（游戏内设置）', () => go('train3d')),
          ]),
        ]),
        resetCategoryButton(() => {
          resetUiPrefs(['lastMove', 'sfxEnabled']);
          sfx.setEnabled(getUiPrefs().sfxEnabled);
          render();
          toast.success('已恢复游戏默认设置');
        }),
      ],
    },
    {
      id: 'shortcuts',
      icon: '⌨',
      label: '快捷键',
      keywords: '快捷键 键位 改键 重置 键盘',
      build: () => {
        const editor = buildShortcutEditor();
        editorCleanup = editor.destroy;
        return [
          section('⌨ 快捷键', '全部快捷键与自定义键位，改动会随账号同步。', [editor.el]),
        ];
      },
    },
    {
      id: 'account',
      icon: '👤',
      label: '账号',
      keywords: '账号 头像 昵称 等级 密码 安全 管理员 隐私 签名 战绩 成就 注册 登录 退出 资料 登录设备 设备管理 下线',
      build: () => [
        buildAccountOverviewSection(),
        section('🔐 安全', '账号密码与管理员权限。', [
          el('div', { class: 'settings-links' }, [
            linkButton('🔑', '修改 / 设置密码', () => { openPasswordModal(); }),
            linkButton('🔐', '设置 / 修改二级密码', () => { openSecondaryPasswordModal(); }),
            // 仅非管理员显示：凭升级密钥自助提权
            isAdminAccount()
              ? null
              : linkButton('👑', '升级为管理员', openAdminUpgradeModal),
          ]),
        ]),
        buildDeviceSection(),
        buildPrivacySection(),
        section('🚪 会话', '退出当前账号。', [
          el('div', { class: 'settings-links' }, [
            el('button', {
              class: 'settings-link danger',
              onClick: () => {
                modal.show({
                  title: '退出登录',
                  content: '退出后需要重新输入账号密码或游客登录。',
                  confirmText: '退出登录',
                  onConfirm: () => auth.logout(),
                });
              },
            }, [
              el('span', { class: 'settings-link-icon' }, '🚪'),
              el('span', { class: 'settings-link-label' }, '退出登录'),
              el('span', { class: 'settings-link-arrow' }, '›'),
            ]),
          ]),
        ]),
      ],
    },
    {
      id: 'hub',
      icon: '🧭',
      label: '入口',
      keywords: '入口 导航 页面 快捷 游戏 社交 辅助 图鉴 商城 资料 旧版 首页',
      build: () => {
        const handleEntry = (item) => {
          if (item.id === '__legacy') { window.location.href = '/'; return; }
          if (item.id === '__tour') {
            resetOnboarding();
            resetAllTours();
            go('games');
            setTimeout(() => startOnboarding(), 500);
            return;
          }
          go(item.id);
        };
        const sections = HUB_SECTIONS.map((group) => {
          const items = group.items.filter((item) => !item.adminOnly || isAdminAccount());
          if (!items.length) return null;
          return section(group.title, group.hint, [
            el('div', { class: 'settings-entry-grid' },
              items.map((item) => entryTile({
                icon: item.icon,
                name: item.name,
                hint: item.hint,
                onClick: () => handleEntry(item),
              }))),
          ]);
        }).filter(Boolean);
        return [
          el('p', { class: 'settings-hub-tip' },
            '站内全部功能入口都在这里；想调整右侧抽屉显示哪些入口，可到「界面 → 侧边栏菜单」开关。'),
          ...sections,
        ];
      },
    },
    {
      id: 'advanced',
      icon: '⚙️',
      label: '高级',
      keywords: '版本 更新 日志 测试 实验 指引 旧版 重置 恢复 默认 关于 检查',
      build: () => [
        section('ℹ️ 版本与更新', '当前客户端版本与更新记录。', [
          el('div', { class: 'nav-prefs' }, [buildVersionRow()]),
          el('div', { class: 'settings-links', style: 'margin-top:10px;' }, [
            linkButton('📰', '查看更新日志', () => go('feedback')),
          ]),
        ]),
        section('🧪 实验功能', '开启后显示尚未正式开放的入口，仅保存在本机浏览器。', [
          el('div', { class: 'nav-prefs' }, [
            switchRow({
              name: '启用测试功能',
              hint: '商城显示抽奖入口，个人资料显示「每日」签到与任务',
              checked: isTestMode(),
              onChange: (v) => {
                setTestMode(v);
                toast.success(v ? '测试功能已开启' : '测试功能已关闭');
              },
            }),
            switchRow({
              name: '新版商城（测试）',
              hint: '开启后 #/shop 默认进入新版商业街；关闭则回到旧版商城（也可用 #/shop-next / #/shop-legacy 强制切换）',
              checked: getShopUi() === 'new',
              onChange: (v) => {
                setShopUi(v ? 'new' : 'old');
                toast.success(v ? '已切换到新版商城' : '已切换回旧版商城');
              },
            }),
          ]),
        ]),
        section('🕰️ 引导与客户端', '打开教程中心重看任意引导，或切换回旧版界面。', [
          el('div', { class: 'settings-links' }, [
            linkButton('🎓', '打开教程中心', () => { go('tutorial'); }),
            linkButton('🧭', '重放新手指引', () => {
              resetOnboarding();
              resetAllTours();
              go('games');
              setTimeout(() => startOnboarding(), 500);
            }),
            linkButton('🕰️', '切换旧版客户端', () => { window.location.href = '/'; }),
          ]),
        ]),
        section('♻️ 重置', '恢复本分类或全部本地设置，不会影响账号数据、隐私、快捷键与主题。', [
          el('div', { class: 'settings-links' }, [
            linkButton('♻️', '恢复全部设置', () => {
              modal.show({
                title: '♻️ 恢复全部设置',
                content: '将重置「外观 / 界面 / 通知 / 游戏 / 测试功能」为默认值；账号数据、隐私设置、快捷键与主题不受影响。',
                confirmText: '恢复默认',
                onConfirm: () => {
                  // 导航：顶部导航栏开启、账号入口 = 全局抽屉（mode.js 默认值）
                  setNavPrefs({ topbar: true, account: 'drawer' });
                  resetUiPrefs();
                  setTestMode(false);
                  setShopUi('old');
                  sfx.setEnabled(getUiPrefs().sfxEnabled);
                  render();
                  toast.success('已恢复全部默认设置');
                },
              });
            }),
          ]),
          resetCategoryButton(() => {
            setTestMode(false);
            setShopUi('old');
            render();
            toast.success('已恢复高级默认设置');
          }),
        ]),
      ],
    },
  ];

  // 兼容历史分类 id / 无效值
  if (!categories.some((c) => c.id === activeTab)) activeTab = 'appearance';

  const persistTab = (id) => {
    try { localStorage.setItem(SETTINGS_TAB_KEY, id); } catch (err) { /* 隐私模式忽略 */ }
  };

  let searchQuery = '';
  const searchInput = el('input', {
    class: 'settings-search-input',
    type: 'search',
    placeholder: '搜索设置项，例如：提示条、动画、隐私、快捷键',
    'aria-label': '搜索设置项',
  });
  searchInput.addEventListener('input', () => {
    searchQuery = searchInput.value.trim().toLowerCase();
    if (searchQuery) {
      const matched = categories.filter((c) => matchesCategory(c, searchQuery));
      if (matched.length && !matched.some((c) => c.id === activeTab)) {
        activeTab = matched[0].id;
        persistTab(activeTab);
      }
    }
    render();
  });
  const searchWrap = el('div', { class: 'settings-search' }, [searchInput]);

  const nav = el('nav', { class: 'settings-nav' });
  const content = el('div', { class: 'settings-content' });
  const body = el('div', { class: 'settings-layout' }, [nav, content]);

  function render() {
    const prefs = getUiPrefs();
    const visibleCategories = searchQuery
      ? categories.filter((c) => matchesCategory(c, searchQuery))
      : categories;
    let current = categories.find((c) => c.id === activeTab) || categories[0];
    if (searchQuery && visibleCategories.length
      && !visibleCategories.some((c) => c.id === current.id)) {
      activeTab = visibleCategories[0].id;
      current = visibleCategories[0];
      persistTab(activeTab);
    }

    nav.innerHTML = '';
    if (!visibleCategories.length) {
      nav.appendChild(el('div', { class: 'settings-search-empty' }, '没有匹配的设置项'));
    }
    visibleCategories.forEach((cat) => {
      const changed = countCategoryChanges(cat.id);
      nav.appendChild(el('button', {
        class: 'settings-nav-item' + (cat.id === current.id ? ' active' : ''),
        'data-settings-cat': cat.id,
        onClick: () => {
          activeTab = cat.id;
          persistTab(cat.id);
          render();
        },
      }, [
        el('span', { class: 'settings-nav-icon' }, cat.icon),
        el('span', { class: 'settings-nav-label' }, cat.label),
        changed > 0
          ? el('span', { class: 'settings-nav-badge', title: `已改动 ${changed} 项` }, String(changed))
          : null,
      ]));
    });

    content.innerHTML = '';
    // 上一个分类可能是快捷键编辑器：先解绑采集监听
    if (editorCleanup) {
      editorCleanup();
      editorCleanup = null;
    }
    content.append(...current.build(prefs));
  }

  render();
  container.innerHTML = '';
  container.appendChild(el('div', { class: 'settings-page' }, [searchWrap, body]));
  startSettingsTour();
  return () => {
    // 离开设置页时同样要解绑快捷键采集与提权结果监听
    if (editorCleanup) { editorCleanup(); editorCleanup = null; }
    offAdminUpgrade();
    body.innerHTML = '';
  };
}
