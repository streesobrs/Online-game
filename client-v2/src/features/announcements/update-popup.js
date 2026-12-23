/**
 * 客户端更新差异弹窗
 * - 启动时读取 /version 的 build，与本地记录的上次已见 build 比较
 * - build 增加时，从本地 CHANGELOG 筛选出新增的更新条目并自动弹出
 * - 首次访问只记录版本不弹；每个版本只弹一次
 * - 与全局公告弹窗共用单实例 modal，被占用时排队等待
 */
import { el } from '../../utils/dom.js';
import { modal } from '../../components/modal.js';
import { go } from '../../core/router.js';
import { getUiPrefs } from '../../core/prefs.js';
import { loadCss } from '../../core/lazyCss.js';

const STORAGE_KEY = 'v2_lastSeenBuild';
const RETRY_DELAY = 300;

let started = false;
let pendingTimer = null;

function readSeenBuild() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === null || raw === '') return null;
    const n = Number(raw);
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch (e) {
    return null;
  }
}

function writeSeenBuild(build) {
  try {
    localStorage.setItem(STORAGE_KEY, String(build));
  } catch (e) {
    // 隐私模式等场景写入失败时忽略，不影响本次弹窗
  }
}

function parseBuildTag(tag) {
  const m = /^Build\s+(\d+)$/.exec(String(tag || '').trim());
  return m ? Number(m[1]) : null;
}

function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
}

async function fetchCurrentBuild() {
  const res = await fetch('/version', { cache: 'no-store' });
  if (!res.ok) return null;
  const data = await res.json();
  const build = Number(data?.build);
  return Number.isInteger(build) && build > 0 ? build : null;
}

function renderEntry(item, mdToHtml) {
  const date = fmtDate(item.publishedAt);
  return el('article', { class: 'update-popup__item' }, [
    el('div', { class: 'update-popup__item-head' }, [
      el('h4', { class: 'update-popup__title' }, item.name || '未命名更新'),
      item.type
        ? el('span', { class: 'update-popup__type' }, item.scope ? `${item.type}(${item.scope})` : item.type)
        : null,
    ]),
    el('div', { class: 'update-popup__meta' }, [
      item.tag ? el('span', { class: 'update-popup__tag' }, item.tag) : null,
      date ? el('span', {}, `📅 ${date}`) : null,
    ]),
    el('div', {
      class: 'update-popup__md markdown-body',
      html: mdToHtml(item.body) || '<em>（无详细说明）</em>',
    }),
  ]);
}

function buildContent(entries, seenBuild, currentBuild, mdToHtml) {
  const list = el('div', { class: 'update-popup__list' }, entries.map((item) => renderEntry(item, mdToHtml)));
  return el('div', { class: 'update-popup' }, [
    el('div', { class: 'update-popup__summary' }, [
      el('div', { class: 'update-popup__versions' }, [
        el('span', { class: 'update-popup__version update-popup__version--old' }, `Build ${seenBuild}`),
        el('span', { class: 'update-popup__arrow' }, '→'),
        el('span', { class: 'update-popup__version update-popup__version--new' }, `Build ${currentBuild}`),
      ]),
      el('div', { class: 'update-popup__subtitle' }, `自上次访问以来共 ${entries.length} 条更新`),
    ]),
    list,
    el('div', { class: 'update-popup__more' }, [
      el('button', {
        class: 'update-popup__link',
        type: 'button',
        onClick: () => {
          modal.close();
          go('feedback');
        },
      }, '查看完整更新日志 →'),
    ]),
  ]);
}

function showWhenModalFree(entries, seenBuild, currentBuild, mdToHtml) {
  if (modal.isOpen()) {
    pendingTimer = setTimeout(() => showWhenModalFree(entries, seenBuild, currentBuild, mdToHtml), RETRY_DELAY);
    return;
  }
  pendingTimer = null;
  writeSeenBuild(currentBuild);
  modal.show({
    title: '🆕 更新内容',
    content: buildContent(entries, seenBuild, currentBuild, mdToHtml),
    confirmText: '我知道了',
    showCancel: false,
  });
}

async function checkForUpdate() {
  if (started) return;
  started = true;

  let currentBuild;
  try {
    currentBuild = await fetchCurrentBuild();
  } catch (e) {
    // 网络失败不记录版本，下次启动再检查
    return;
  }
  if (!currentBuild) return;

  // 设置里关闭了「版本更新弹窗」：只同步已见版本，不弹窗
  if (!getUiPrefs().updatePopup) {
    writeSeenBuild(currentBuild);
    return;
  }

  const seenBuild = readSeenBuild();
  // 首次访问仅记录当前版本，避免把全部历史更新一次性弹出来
  if (seenBuild === null) {
    writeSeenBuild(currentBuild);
    return;
  }
  if (currentBuild <= seenBuild) {
    // 版本回退时同步本地记录，避免下次更新重复弹旧内容
    if (currentBuild < seenBuild) writeSeenBuild(currentBuild);
    return;
  }

  // 更新日志（~140KB）与 markdown 渲染只在确实要弹更新内容时才按需加载
  let CHANGELOG;
  let mdToHtml;
  try {
    const [changelogMod, mdMod] = await Promise.all([
      import('../../config/changelog.js'),
      import('../../utils/md.js'),
      loadCss('./src/features/announcements/styles.css'),
    ]);
    CHANGELOG = changelogMod.CHANGELOG;
    mdToHtml = mdMod.mdToHtml;
  } catch (e) {
    return;
  }

  const entries = CHANGELOG.filter((item) => {
    const build = parseBuildTag(item.tag);
    return build !== null && build > seenBuild && build <= currentBuild;
  });
  if (!entries.length) {
    writeSeenBuild(currentBuild);
    return;
  }

  showWhenModalFree(entries, seenBuild, currentBuild, mdToHtml);
}

/**
 * 初始化客户端更新差异弹窗（应用启动时调用一次）
 */
export function initUpdatePopup() {
  checkForUpdate();
}
