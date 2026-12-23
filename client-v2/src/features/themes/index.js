/**
 * 主题切换功能
 * 机制与 v1 一致：body[data-theme="xxx"] 触发 CSS 变量作用域换肤 + 动态加载主题 CSS。
 * 主题元数据与 CSS 统一由服务端提供（GET /api/themes → server/config/themes/*.json|*.css），
 * v1/v2 共用同一份主题，新增/修改主题只需维护服务端，不再两边各存一份。
 * 持久化 key：selectedTheme（与 v1 完全一致，v1/v2 切换共享主题选择）。
 */
import { el } from '../../utils/dom.js';
import { toast } from '../../components/toast.js';
import { api } from '../../core/api.js';

const THEME_KEY = 'selectedTheme';

/** 默认主题：无独立 CSS，变量定义在 variables.css */
const DEFAULT_THEME = {
  id: 'default',
  name: '默认',
  icon: '🌞',
  description: '明亮简洁，经典蓝调',
  preview: '#3498db',
  cssUrl: '',
};

/** 卡片图标是 v2 展示用的装饰，服务端主题元数据不包含该字段 */
const THEME_ICONS = { cyberpunk: '🌃', forest: '🌲', ocean: '🌊' };

let themes = [DEFAULT_THEME];
let currentThemeId = 'default';
let loadingPromise = null;
const cssCache = new Map(); // cssUrl → css 文本缓存

function getTheme(id) {
  return themes.find((t) => t.id === id);
}

/** 把服务端主题元数据转换成卡片所需的展示字段 */
function normalizeTheme(meta, fallbackId) {
  const id = meta.id || fallbackId;
  return {
    id,
    name: meta.name || id,
    icon: THEME_ICONS[id] || '🎨',
    description: meta.description || '',
    preview: meta.primaryColor || '#3498db',
    cssUrl: meta.cssUrl || '',
  };
}

/** 拉取服务端主题列表（失败时保留默认主题，页面仍可正常使用） */
async function loadThemes() {
  try {
    const res = await api.get('/api/themes');
    const data = res?.data || {};
    const list = Object.entries(data)
      .map(([id, meta]) => normalizeTheme(meta || {}, id))
      .filter((t) => t.id !== 'default');
    themes = [DEFAULT_THEME, ...list];
  } catch (err) {
    console.warn('[Themes] 获取主题列表失败，仅使用默认主题', err?.message || err);
  }
  return themes;
}

/** 主题列表只拉一次，多处调用共享同一个 Promise */
function ensureThemes() {
  if (!loadingPromise) loadingPromise = loadThemes();
  return loadingPromise;
}

/** 确保主题列表已从服务端加载（供抽屉等外部模块等待后重绘） */
export function ensureThemesLoaded() {
  return ensureThemes();
}

/** 当前主题 ID */
export function getCurrentTheme() {
  return currentThemeId;
}

/** 主题列表（副本） */
export function getThemeList() {
  return themes.map((t) => ({ ...t }));
}

/** 读取主题 CSS 文本（带缓存） */
async function fetchThemeCss(cssUrl) {
  if (!cssUrl) return '';
  if (cssCache.has(cssUrl)) return cssCache.get(cssUrl);
  const res = await fetch(cssUrl);
  const cssText = await res.text();
  cssCache.set(cssUrl, cssText);
  return cssText;
}

/**
 * 同步替换页面里的主题样式节点。
 * 传入空字符串时移除动态样式（默认主题）。
 */
function applyThemeStyle(cssText) {
  let style = document.getElementById('theme-dynamic-css');
  if (!cssText) {
    if (style) style.remove();
    return;
  }
  if (!style) {
    style = document.createElement('style');
    style.id = 'theme-dynamic-css';
    document.head.appendChild(style);
  }
  style.textContent = cssText;
}

/**
 * 加载并应用主题 CSS（初始化时用）。
 * 先取到文本再一次性替换旧样式，避免出现「旧样式已删、新样式未到」的空窗。
 */
async function loadThemeCss(cssUrl) {
  if (!cssUrl) {
    applyThemeStyle('');
    return;
  }
  try {
    const cssText = await fetchThemeCss(cssUrl);
    applyThemeStyle(cssText);
  } catch (err) {
    console.warn('[Themes] 主题 CSS 加载失败', cssUrl, err.message);
    toast.error('主题样式加载失败');
  }
}

/** 同步面板按钮高亮 */
function syncPanel() {
  document.querySelectorAll('[data-theme-btn]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.themeBtn === currentThemeId);
  });
}

/**
 * 应用主题
 * 首次切换时主题 CSS 还没进缓存：先把 CSS 取回来，再在同一帧里切换 data-theme 与样式，
 * 避免旧主题样式已被移除、新主题样式还在路上导致整页闪烁。
 * @param {string} id - 主题 ID
 */
export async function applyTheme(id) {
  await ensureThemes();
  const theme = getTheme(id);
  if (!theme) {
    console.warn('[Themes] 未知主题:', id);
    return;
  }

  let cssText = '';
  if (theme.cssUrl) {
    try {
      cssText = await fetchThemeCss(theme.cssUrl);
    } catch (err) {
      console.warn('[Themes] 主题 CSS 加载失败', theme.cssUrl, err.message);
      toast.error('主题样式加载失败');
      return; // 加载失败就不切换，保持当前主题完整可用
    }
  }

  currentThemeId = theme.id;
  document.body.dataset.theme = theme.id;      // 触发 CSS 变量换肤
  applyThemeStyle(cssText);                    // 与 data-theme 同帧替换样式
  localStorage.setItem(THEME_KEY, theme.id);   // 持久化（与 v1 一致）
  syncPanel();
  toast.success(`已切换主题：${theme.name}`);
}

/**
 * 初始化：应用本地保存的主题（v1/v2 共享 selectedTheme）
 * 先同步设置 data-theme 避免闪烁，待服务端主题列表就绪后再加载对应 CSS。
 */
export async function initThemes() {
  const saved = localStorage.getItem(THEME_KEY) || 'default';
  document.body.dataset.theme = saved;
  await ensureThemes();
  const theme = getTheme(saved);
  currentThemeId = theme ? theme.id : 'default';
  document.body.dataset.theme = currentThemeId;
  // 只加载当前主题 CSS；其余主题等用户真正切换时再按需请求（applyTheme 会先取回再换肤）
  if (theme?.cssUrl) loadThemeCss(theme.cssUrl);
}

/**
 * 渲染主题选择面板（卡片式，当前主题高亮）
 * @param {HTMLElement} container - 挂载容器
 * @returns {Promise<HTMLElement>} 面板元素
 */
export async function renderThemePanel(container) {
  await ensureThemes();
  const panel = el('div', { class: 'theme-container panel' }, [
    el('h2', { class: 'panel-title' }, '🎨 主题设置'),
    el('div', { class: 'theme-grid' },
      themes.map((theme) => {
        const active = theme.id === currentThemeId;
        return el('div', {
          class: 'theme-card' + (active ? ' active' : ''),
          'data-theme-btn': theme.id,
          onClick: () => applyTheme(theme.id),
        }, [
          el('div', { class: 'theme-card-preview', style: `background:linear-gradient(135deg, ${theme.preview}, ${theme.preview}88);` },
            el('span', { class: 'theme-card-icon' }, theme.icon)),
          el('div', { class: 'theme-card-body' }, [
            el('div', { class: 'theme-card-name' }, [
              theme.name,
              active ? el('span', { class: 'theme-card-badge' }, '使用中') : null,
            ]),
            el('div', { class: 'theme-card-desc' }, theme.description),
          ]),
        ]);
      })
    ),
    el('p', { class: 'text-muted', style: 'margin-top: 12px' },
      '选择主题后立即生效，刷新后保持（与 v1 共享选择）。'),
  ]);

  container.innerHTML = '';
  container.appendChild(panel);
  syncPanel();
  return panel;
}
