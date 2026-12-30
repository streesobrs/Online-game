/**
 * 全局快捷反馈
 *
 * 各游戏通过 registerGameFeedback(provider) 注册上下文采集函数：
 * - 返回当前对局参数、状态快照与操作记录（纯数据，可含嵌套对象）
 * - 注册期间页面右下角显示「反馈」浮钮，离开/卸载时调用返回的注销函数隐藏浮钮
 * - 提交反馈时自动附带 gameType + gameContext（可在弹窗中取消勾选或补充自定义参数）
 */
import { el } from '../utils/dom.js';
import { api } from './api.js';
import { toast } from '../components/toast.js';

const MAX_JSON_LEN = 40000;
const STYLE_ID = 'qf-style';

let styleInjected = false;
let fab = null;
let activeProvider = null;
let activeOwner = null;
let overlay = null;

const STYLE = `
.qf-fab{position:fixed;right:14px;bottom:104px;z-index:9500;display:flex;align-items:center;gap:4px;padding:7px 12px;border:none;border-radius:999px;background:var(--theme-btn-primary-bg,#3b82f6);color:#fff;font-size:13px;font-weight:600;line-height:1;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.28);opacity:.86;transition:transform .15s ease,opacity .15s ease;-webkit-tap-highlight-color:transparent;touch-action:manipulation}
.qf-fab:hover{opacity:1;transform:translateY(-1px)}
.qf-fab:active{transform:scale(.96)}
.qf-overlay{position:fixed;inset:0;z-index:9997;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.5);padding:12px;animation:qf-fade .16s ease}
.qf-modal{width:100%;max-width:460px;max-height:88vh;max-height:88dvh;display:flex;flex-direction:column;background:var(--surface,#fff);color:var(--text,#212529);border-radius:14px;box-shadow:0 14px 44px rgba(0,0,0,.3);overflow:hidden;animation:qf-pop .18s ease}
.qf-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:14px 16px 8px;flex-shrink:0}
.qf-head-title{font-size:16px;font-weight:700;margin:0}
.qf-head-sub{font-size:12px;color:var(--text-muted,#8b95a5);margin-top:3px;word-break:break-all}
.qf-close{border:none;background:none;font-size:22px;line-height:1;color:var(--text-muted,#8b95a5);cursor:pointer;padding:0 2px}
.qf-body{padding:6px 16px 12px;overflow-y:auto;display:flex;flex-direction:column;gap:9px;flex:1;min-height:0}
.qf-row{display:flex;gap:8px}
.qf-select,.qf-input,.qf-textarea{width:100%;box-sizing:border-box;border:1px solid var(--border-color,#d9dee6);border-radius:8px;background:var(--surface,#fff);color:var(--text,#212529);font-size:14px;padding:9px 10px;outline:none;font-family:inherit}
.qf-select{flex:0 0 108px;width:108px}
.qf-textarea{resize:vertical;min-height:84px;line-height:1.5}
.qf-textarea--extra{min-height:54px;font-size:12px}
.qf-select:focus,.qf-input:focus,.qf-textarea:focus{border-color:var(--theme-btn-primary-bg,#3b82f6);box-shadow:0 0 0 2px rgba(59,130,246,.16)}
.qf-check{display:flex;align-items:center;gap:6px;font-size:13px;color:var(--text-secondary,#495057);cursor:pointer;user-select:none}
.qf-check input{margin:0;width:15px;height:15px}
.qf-details{border:1px solid var(--border-color,#d9dee6);border-radius:8px;padding:6px 9px;background:var(--surface-hover,#f6f8fb)}
.qf-details summary{cursor:pointer;font-size:12px;color:var(--text-secondary,#495057);display:flex;align-items:center;justify-content:space-between;gap:8px;list-style:none;user-select:none}
.qf-details summary::-webkit-details-marker{display:none}
.qf-copy{border:none;background:none;color:var(--theme-btn-primary-bg,#3b82f6);font-size:12px;cursor:pointer;padding:0;flex-shrink:0}
.qf-pre{margin:7px 0 2px;max-height:150px;overflow:auto;font-size:11px;line-height:1.45;white-space:pre-wrap;word-break:break-all;color:var(--text-secondary,#495057);font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
.qf-foot{display:flex;justify-content:flex-end;gap:8px;padding:0 16px 14px;flex-shrink:0}
.qf-btn{border:none;border-radius:8px;padding:9px 16px;font-size:14px;font-weight:600;cursor:pointer;min-height:38px}
.qf-btn--ghost{background:var(--surface-hover,#eef1f5);color:var(--text,#495057)}
.qf-btn--primary{background:var(--theme-btn-primary-bg,#3b82f6);color:#fff}
.qf-btn:disabled{opacity:.55;cursor:not-allowed}
@media(max-width:560px){
  .qf-fab{right:10px;bottom:88px;padding:7px 10px;font-size:12px}
  .qf-modal{max-height:92vh;max-height:92dvh;border-radius:14px}
  .qf-foot .qf-btn{flex:1;min-height:42px}
}
@keyframes qf-fade{from{opacity:0}to{opacity:1}}
@keyframes qf-pop{from{transform:scale(.96);opacity:0}to{transform:scale(1);opacity:1}}
.qf-overlay.is-closing{animation:qf-fade-out .16s ease forwards;pointer-events:none}
.qf-overlay.is-closing .qf-modal{animation:qf-pop-out .16s ease forwards}
@keyframes qf-fade-out{to{opacity:0}}
@keyframes qf-pop-out{to{transform:scale(.96);opacity:0}}
`;

function ensureStyle() {
  if (styleInjected) return;
  if (document.getElementById(STYLE_ID)) {
    styleInjected = true;
    return;
  }
  styleInjected = true;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = STYLE;
  document.head.appendChild(style);
}

function currentAccountId() {
  return localStorage.getItem('currentAccountId') || '';
}

function currentNickname() {
  return localStorage.getItem('nickname') || '玩家';
}

/** 把上下文转成可安全 JSON 序列化的纯数据（去函数/循环引用，限制长度） */
function toPlain(data) {
  const seen = new WeakSet();
  let json;
  try {
    json = JSON.stringify(data, (key, value) => {
      if (typeof value === 'function') return undefined;
      if (typeof value === 'string' && value.length > 4000) return `${value.slice(0, 4000)}…`;
      if (value && typeof value === 'object') {
        if (seen.has(value)) return '[循环引用]';
        seen.add(value);
      }
      return value;
    });
  } catch (err) {
    return { serializeError: String(err?.message || err) };
  }
  if (!json) return null;
  if (json.length > MAX_JSON_LEN) {
    return { truncated: true, preview: json.slice(0, MAX_JSON_LEN) };
  }
  try {
    return JSON.parse(json);
  } catch {
    return { raw: json.slice(0, MAX_JSON_LEN) };
  }
}

/** 采集当前对局上下文 */
export function captureGameFeedback() {
  let raw = {};
  try {
    raw = typeof activeProvider === 'function' ? activeProvider() : {};
  } catch (err) {
    raw = { captureError: String(err?.message || err) };
  }
  const plain = toPlain(raw) || {};
  const gameType = String(plain.gameType || 'unknown');
  return {
    ...plain,
    gameType,
    gameName: plain.gameName || gameType,
    capturedAt: new Date().toISOString(),
    route: location.hash || '',
  };
}

/** 初始化全局浮钮（应用启动时调用一次） */
export function initQuickFeedback() {
  ensureStyle();
  if (fab) return fab;
  fab = el('button', {
    class: 'qf-fab',
    type: 'button',
    title: '快捷反馈：自动附带当前对局参数与行动记录',
    onClick: (e) => {
      e.stopPropagation();
      openModal();
    },
  }, '📝 反馈');
  fab.style.display = 'none';
  document.body.appendChild(fab);
  updateFab();
  return fab;
}

function updateFab() {
  if (!fab) return;
  fab.style.display = activeProvider ? '' : 'none';
}

/**
 * 注册当前游戏的上下文提供者
 * @param {() => Object} provider - 返回 { gameType, gameName, ...参数/状态/actions }
 * @returns {() => void} 注销函数（在游戏 cleanup 中调用）
 */
export function registerGameFeedback(provider) {
  initQuickFeedback();
  if (typeof provider !== 'function') return () => {};
  const owner = Symbol('game-feedback');
  activeOwner = owner;
  activeProvider = provider;
  updateFab();
  return () => {
    if (activeOwner !== owner) return;
    activeOwner = null;
    activeProvider = null;
    updateFab();
    closeModal();
  };
}

export function closeModal() {
  if (!overlay) return;
  const el = overlay;
  overlay = null;
  // 播完退场动画再移除（期间不拦截点击）
  el.classList.add('is-closing');
  let removed = false;
  const remove = () => {
    if (removed) return;
    removed = true;
    el.remove();
  };
  el.addEventListener('animationend', (e) => {
    if (e.target === el || e.target === el.querySelector('.qf-modal')) remove();
  });
  setTimeout(remove, 240);
}

function openModal() {
  closeModal();
  if (!activeProvider) return;

  const ctx = captureGameFeedback();
  const previewJson = JSON.stringify(ctx, null, 2) || '{}';

  const typeSelect = el('select', { class: 'qf-select', title: '反馈类型' },
    el('option', { value: 'bug' }, '🐛 缺陷'),
    el('option', { value: 'feature' }, '💡 建议'),
    el('option', { value: 'question' }, '❓ 疑问'),
    el('option', { value: 'other' }, '📝 其他'),
  );
  const titleInput = el('input', {
    class: 'qf-input',
    type: 'text',
    maxlength: '50',
    placeholder: '一句话概括问题（选填）',
  });
  const contentInput = el('textarea', {
    class: 'qf-textarea',
    placeholder: '详细描述问题或建议，例如：AI 在什么局面下了哪张牌/走了哪一步，期望是什么',
  });
  const extraInput = el('textarea', {
    class: 'qf-textarea qf-textarea--extra',
    placeholder: '补充参数（选填，每行 key=value，或直接写备注）',
  });
  const includeCheck = el('input', { type: 'checkbox' });
  includeCheck.checked = true;
  const pre = el('pre', { class: 'qf-pre' }, previewJson);
  const copyBtn = el('button', { class: 'qf-copy', type: 'button' }, '复制数据');
  const details = el('details', { class: 'qf-details' }, [
    el('summary', {}, [el('span', {}, `附带对局数据（${ctx.gameName} · ${previewJson.length} 字符）`), copyBtn]),
    pre,
  ]);
  extraInput.disabled = false;

  includeCheck.addEventListener('change', () => {
    details.style.display = includeCheck.checked ? '' : 'none';
    extraInput.style.display = includeCheck.checked ? '' : 'none';
  });

  copyBtn.addEventListener('click', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(previewJson);
      toast.success('对局数据已复制');
    } catch {
      toast.warn('复制失败，请手动展开复制');
    }
  });

  const submitBtn = el('button', { class: 'qf-btn qf-btn--primary', type: 'button' }, '提交反馈');
  const cancelBtn = el('button', { class: 'qf-btn qf-btn--ghost', type: 'button' }, '取消');
  const closeBtn = el('button', { class: 'qf-close', type: 'button', title: '关闭' }, '×');

  const box = el('div', { class: 'qf-modal', role: 'dialog', 'aria-modal': 'true' }, [
    el('div', { class: 'qf-head' }, [
      el('div', {}, [
        el('h3', { class: 'qf-head-title' }, '📝 快捷反馈'),
        el('div', { class: 'qf-head-sub' }, `当前游戏：${ctx.gameName} · 提交时自动附带参数、状态与操作记录`),
      ]),
      closeBtn,
    ]),
    el('div', { class: 'qf-body' }, [
      el('div', { class: 'qf-row' }, [typeSelect, titleInput]),
      contentInput,
      el('label', { class: 'qf-check' }, [includeCheck, '附带当前对局参数、状态与行动记录']),
      details,
      extraInput,
    ]),
    el('div', { class: 'qf-foot' }, [cancelBtn, submitBtn]),
  ]);

  overlay = el('div', { class: 'qf-overlay' }, [box]);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeModal();
  });
  // 阻止键盘/指针事件冒泡到游戏（避免输入时触发贪吃蛇方向、火车挡位等游戏快捷键）
  ['keydown', 'keyup', 'keypress', 'pointerdown', 'pointerup', 'touchstart', 'touchend'].forEach((type) => {
    overlay.addEventListener(type, (e) => {
      e.stopPropagation();
      if (type === 'keydown' && e.key === 'Escape') closeModal();
    }, true);
  });
  closeBtn.addEventListener('click', closeModal);
  cancelBtn.addEventListener('click', closeModal);

  submitBtn.addEventListener('click', async () => {
    const content = contentInput.value.trim();
    if (!content) {
      toast.warn('请填写反馈内容');
      contentInput.focus();
      return;
    }
    const accountId = currentAccountId();
    if (!accountId) {
      toast.warn('请先登录后再提交反馈');
      return;
    }
    const title = titleInput.value.trim() || content.slice(0, 30);
    let gameContext = null;
    if (includeCheck.checked) {
      gameContext = { ...ctx };
      const extraText = extraInput.value.trim();
      if (extraText) {
        const custom = {};
        let allPairs = true;
        extraText.split(/\r?\n/).forEach((line) => {
          const idx = line.indexOf('=');
          if (idx <= 0) {
            allPairs = false;
            return;
          }
          custom[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
        });
        gameContext.customParams = allPairs ? custom : extraText;
      }
    }
    submitBtn.disabled = true;
    submitBtn.textContent = '提交中…';
    try {
      const res = await api.gameFeedback.submit({
        accountId,
        nickname: currentNickname(),
        type: typeSelect.value,
        title,
        content,
        gameType: ctx.gameType,
        gameContext,
      });
      if (res && res.success) {
        toast.success(includeCheck.checked ? `反馈已提交（已附带 ${ctx.gameName} 对局数据）` : '反馈已提交');
        closeModal();
      } else {
        toast.error((res && res.message) || '提交失败');
      }
    } catch (err) {
      toast.error(err?.message || '提交失败，请重试');
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = '提交反馈';
    }
  });

  document.body.appendChild(overlay);
  contentInput.focus();
}
