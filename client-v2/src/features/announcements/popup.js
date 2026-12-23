/**
 * 全局公告弹窗
 * - 登录后在任意页面访问时触发（不再局限于游戏大厅）
 * - 本次页面访问只检查/弹出一次，切换路由不会重复弹
 */
import { el } from '../../utils/dom.js';
import { modal } from '../../components/modal.js';
import { api } from '../../core/api.js';
import { store } from '../../core/store.js';
import { eventBus } from '../../core/eventBus.js';
import { go } from '../../core/router.js';
import { loadCss } from '../../core/lazyCss.js';

// 公告弹窗确实要弹出时才动态加载 markdown 渲染与公告样式
let mdToHtml = null;

let status = 'idle'; // idle | loading | done
let queued = false;
let pendingPopupList = null;

// 与其他全局弹窗（如更新差异弹窗）共用单实例 modal，被占用时排队等待
function showPendingPopup() {
  if (!pendingPopupList) return;
  if (modal.isOpen()) {
    setTimeout(showPendingPopup, 300);
    return;
  }
  const list = pendingPopupList;
  pendingPopupList = null;
  showPopup(list);
}

function showPopup(popupList) {
  // 关闭弹窗时记录已读，一次性 / 周期弹窗据此控制下次访问是否再弹
  const ackAll = () => {
    popupList.forEach((item) => {
      api.announcements.ack(item.id).catch(() => {});
    });
  };

  const renderBody = (item) => {
    const body = el('div', { class: 'announcement-popup__content markdown-body' });
    body.innerHTML = mdToHtml(item.content || '');
    return body;
  };

  const renderItem = (item) => el('article', { class: 'announcement-popup__item' }, [
    el('h4', { class: 'announcement-popup__title' }, [
      item.pinned ? el('span', { class: 'announcement-popup__pin' }, '📌 ') : null,
      item.title || '（无标题）',
    ]),
    renderBody(item),
  ]);

  // 多条公告时分页展示，一页一条
  const total = popupList.length;
  let currentIndex = 0;
  const pageWrap = el('div', { class: 'announcement-popup__page' });
  const counter = el('span', { class: 'announcement-popup__counter' });
  const prevBtn = el('button', {
    type: 'button',
    class: 'announcement-popup__pager-btn',
  }, '上一页');
  const nextBtn = el('button', {
    type: 'button',
    class: 'announcement-popup__pager-btn',
  }, '下一页');

  const updatePage = (index) => {
    currentIndex = Math.max(0, Math.min(total - 1, index));
    pageWrap.replaceChildren(renderItem(popupList[currentIndex]));
    counter.textContent = `${currentIndex + 1} / ${total}`;
    prevBtn.disabled = currentIndex === 0;
    nextBtn.disabled = currentIndex === total - 1;
  };
  prevBtn.addEventListener('click', () => updatePage(currentIndex - 1));
  nextBtn.addEventListener('click', () => updatePage(currentIndex + 1));
  updatePage(0);

  const content = el('div', { class: 'announcement-popup' }, [
    pageWrap,
    total > 1
      ? el('div', { class: 'announcement-popup__pager' }, [prevBtn, counter, nextBtn])
      : null,
    el('div', { class: 'announcement-popup__more' }, [
      el('button', {
        class: 'announcement-popup__link',
        type: 'button',
        onClick: () => {
          ackAll();
          modal.close();
          go('announcements');
        },
      }, '查看全部公告 →'),
    ]),
  ]);

  modal.show({
    title: '📢 公告',
    content,
    confirmText: '我知道了',
    showCancel: false,
    onConfirm: ackAll,
    onCancel: ackAll,
  });
}

async function tryShowPopup() {
  if (status !== 'idle') return;
  if (!store.get('token')) return;
  status = 'loading';
  try {
    const res = await api.announcements.popup();
    const popupList = Array.isArray(res?.data) ? res.data : [];
    // 无论有没有需要弹的公告，本次访问都只检查一次
    status = 'done';
    if (popupList.length) {
      const [mdMod] = await Promise.all([
        import('../../utils/md.js'),
        loadCss('./src/features/announcements/styles.css'),
      ]);
      mdToHtml = mdMod.mdToHtml;
      pendingPopupList = popupList;
      showPendingPopup();
    }
  } catch (e) {
    // 本次访问不再反复请求，避免路由切换时重复报错/弹窗
    status = 'done';
  }
}

function queueCheck() {
  if (queued) return;
  queued = true;
  // 延后一拍，确保登录时 store 里的 token 已写入
  setTimeout(() => {
    queued = false;
    tryShowPopup();
  }, 0);
}

/**
 * 初始化全局公告弹窗监听（应用启动时调用一次）
 */
export function initAnnouncementPopup() {
  // 登录 / 自动登录 / 切换账号后尝试
  store.subscribe('user', (user) => {
    if (user) queueCheck();
  });
  eventBus.on('user:accountChanged', queueCheck);
  // 任意页面跳转都可触发（已弹过则直接跳过）
  eventBus.on('route:change', queueCheck);
  // 首次加载兜底
  queueCheck();
}
