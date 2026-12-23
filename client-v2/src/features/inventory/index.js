/**
 * 背包（#/inventory，新版独立页面）
 * 只负责管理已拥有的物品：查看、使用、开启礼包、查看生效中 buff。
 * 数据来源：GET /api/inventory（背包视图）+ GET /api/currency/balance
 */
import { api } from '../../core/api.js';
import { el } from '../../utils/dom.js';
import { toast } from '../../components/toast.js';
import { modal } from '../../components/modal.js';
import { go } from '../../core/router.js';
import { eventBus } from '../../core/eventBus.js';
import { startInventoryTour } from '../../components/onboarding.js';
import {
  currentUserId, rarityLabel, rarityColor, formatRemaining, INVENTORY_GROUPS,
} from '../../utils/shopCatalog.js';

/** 物品效果文案 */
function effectText(item) {
  const effect = item.effect || {};
  const parts = [];
  if (effect.exp) parts.push(`+${effect.exp} 经验`);
  if (effect.undoCount) parts.push(`+${effect.undoCount} 次悔棋`);
  if (effect.hintCount) parts.push(`+${effect.hintCount} 次提示`);
  if (effect.levelUp) parts.push(`提升 ${effect.levelUp} 级`);
  if (item.meta?.lockedExp) parts.push(`内含 ${item.meta.lockedExp} 经验`);
  if (item.slots) parts.push(`+${item.slots} 个头像槽位`);
  return parts.join(' · ');
}

/**
 * 渲染背包页
 * @param {HTMLElement} container
 * @returns {Function} cleanup
 */
export function renderInventory(container) {
  const userId = currentUserId();
  let view = null;
  let balance = 0;
  let filter = 'all';
  let buffTimer = null;

  const root = el('div', { class: 'shop-next-shell shop-next-inv' });
  const headerEl = el('div', { class: 'shop-next-header' });
  const assetEl = el('div', { class: 'shop-next-asset-bar' });
  const buffEl = el('div', { class: 'shop-next-inv-buffs' });
  const chipsEl = el('div', { class: 'shop-next-chips' });
  const gridEl = el('div', { class: 'shop-next-grid' });

  root.append(headerEl, assetEl, buffEl, chipsEl, gridEl);
  container.innerHTML = '';
  container.append(root);
  gridEl.append(el('div', { class: 'shop-next-empty' }, '⏳ 加载中...'));

  function renderHeader() {
    headerEl.innerHTML = '';
    headerEl.append(
      el('h2', { class: 'shop-next-title' }, '🎒 背包'),
      el('div', { class: 'shop-next-header-actions' }, [
        el('button', { class: 'shop-next-btn', onClick: () => go('shop') }, '🛒 去商城'),
        el('button', { class: 'shop-next-btn', onClick: () => go('wardrobe') }, '👗 我的装扮'),
      ]),
    );
  }

  function renderAssets() {
    assetEl.innerHTML = '';
    const items = view?.items || [];
    const total = items.reduce((sum, it) => sum + (it.count || 0), 0);
    assetEl.append(
      el('span', { class: 'shop-next-asset' }, `💎 ${balance}`),
      el('span', { class: 'shop-next-asset' }, `📦 物品 ${total}`),
      el('span', { class: 'shop-next-asset' }, `↩️ 悔棋 ${view?.undoCount || 0}`),
      el('span', { class: 'shop-next-asset' }, `💡 提示 ${view?.hintCount || 0}`),
    );
  }

  function renderBuffs() {
    buffEl.innerHTML = '';
    const buffs = view?.buffs || [];
    if (buffs.length === 0) {
      buffEl.style.display = 'none';
      return;
    }
    buffEl.style.display = '';
    const now = Date.now();
    buffs.forEach((b) => {
      const remain = Math.max(0, (b.expiresAt || 0) - now);
      buffEl.append(el('div', { class: 'shop-next-inv-buff' }, [
        el('span', {}, `${b.icon || '✨'} ${b.name}`),
        el('span', { class: 'shop-next-countdown' }, formatRemaining(remain)),
      ]));
    });
  }

  function renderChips() {
    chipsEl.innerHTML = '';
    const items = view?.items || [];
    INVENTORY_GROUPS.forEach((g) => {
      const count = g.key === 'all' ? items.length : items.filter((it) => groupOf(it) === g.key).length;
      if (g.key !== 'all' && count === 0) return;
      chipsEl.append(el('button', {
        class: 'shop-next-chip' + (filter === g.key ? ' active' : ''),
        onClick: () => {
          filter = g.key;
          renderChips();
          renderGrid();
        },
      }, `${g.icon} ${g.name}${g.key === 'all' ? '' : ` (${count})`}`));
    });
  }

  function groupOf(item) {
    if (['consumable', 'pack', 'permanent'].includes(item.group)) return item.group;
    return 'other';
  }

  function renderGrid() {
    gridEl.innerHTML = '';
    const all = view?.items || [];
    const items = filter === 'all' ? all : all.filter((it) => groupOf(it) === filter);
    if (items.length === 0) {
      gridEl.append(el('div', { class: 'shop-next-empty' }, [
        el('span', { class: 'shop-next-empty-icon' }, '🎒'),
        el('div', {}, all.length === 0 ? '背包是空的，去商城逛逛吧' : '该分类暂无物品'),
      ]));
      return;
    }
    items.sort((a, b) => {
      if (a.delisted !== b.delisted) return a.delisted ? 1 : -1;
      return String(a.name).localeCompare(String(b.name), 'zh');
    });
    items.forEach((it) => gridEl.append(itemCard(it)));
  }

  function itemCard(it) {
    const rarity = it.rarity || 'common';
    const isPack = it.category === 'pack';
    const canUse = Boolean(it.usable) && !it.delisted ? true : Boolean(it.usable);
    return el('div', {
      class: 'shop-next-card',
      style: `border-top-color:${rarityColor(rarity)};`,
      onClick: () => showDetail(it),
    }, [
      el('div', { class: 'shop-next-card-top' }, [
        el('div', { class: 'shop-next-card-icon' }, it.icon || '📦'),
        el('div', { class: 'shop-next-card-head' }, [
          el('div', { class: 'shop-next-card-name' }, [
            el('span', {}, it.name),
            el('span', { class: 'shop-next-rarity', style: `color:${rarityColor(rarity)};` }, rarityLabel(rarity)),
          ]),
          el('div', { class: 'shop-next-card-foot' }, [
            el('span', { class: 'shop-next-count' }, `持有 ×${it.count}`),
            it.delisted ? el('span', { class: 'shop-next-badge shop-next-badge--danger' }, '🚫 已下架') : null,
          ]),
        ]),
      ]),
      el('div', { class: 'shop-next-card-desc' }, it.description || '暂无描述'),
      el('div', { class: 'shop-next-card-actions' }, [
        canUse
          ? el('button', {
            class: 'shop-next-btn primary',
            onClick: (e) => { e.stopPropagation(); useItem(it); },
          }, isPack ? '🎁 开启' : '✋ 使用')
          : el('button', { class: 'shop-next-btn', disabled: true }, isPack ? '🎁 开启' : '✋ 使用'),
      ]),
    ]);
  }

  function showDetail(it) {
    const rarity = it.rarity || 'common';
    const isPack = it.category === 'pack';
    const eff = effectText(it);
    const canUse = Boolean(it.usable);
    const body = el('div', { class: 'shop-next-detail' }, [
      el('div', { class: 'shop-next-detail-head' }, [
        el('div', { class: 'shop-next-detail-icon' }, it.icon || '📦'),
        el('div', {}, [
          el('div', { class: 'shop-next-detail-name', style: `color:${rarityColor(rarity)};` }, it.name),
          el('div', { class: 'shop-next-detail-badges' }, [
            el('span', { class: 'shop-next-rarity', style: `color:${rarityColor(rarity)};` }, rarityLabel(rarity)),
            el('span', { class: 'shop-next-badge' }, `持有 ×${it.count}`),
            it.delisted ? el('span', { class: 'shop-next-badge shop-next-badge--danger' }, '🚫 已下架') : null,
          ]),
        ]),
      ]),
      el('p', { class: 'shop-next-detail-desc' }, it.description || '暂无描述'),
      eff ? el('div', { class: 'shop-next-detail-note' }, `效果：${eff}`) : null,
      it.delisted ? el('div', { class: 'shop-next-detail-note' }, '该商品已下架，仍可正常使用 / 开启。') : null,
    ]);
    modal.show({
      title: isPack ? '礼包详情' : '物品详情',
      content: body,
      confirmText: canUse ? (isPack ? '🎁 开启' : '✋ 使用') : '关闭',
      cancelText: '关闭',
      showCancel: canUse,
      onConfirm: canUse ? () => useItem(it) : undefined,
    });
  }

  async function useItem(it) {
    if (!userId) { toast.warn('请先登录'); return; }
    try {
      const res = await api.shop.useItem(userId, it.id);
      if (!res.success) { toast.error(res.message || '使用失败'); return; }
      toast.success(res.message || '使用成功！');
      if (Array.isArray(res.rewards) && res.rewards.length > 0) {
        const rewardText = res.rewards.map((r) => `${r.icon || '🎁'} ${r.name}×${r.count}`).join('、');
        toast.success(`获得：${rewardText}`);
      }
      if (typeof res.account?.starCoins === 'number') balance = res.account.starCoins;
      await load(true);
    } catch (err) {
      toast.error(err.message || '使用失败');
    }
  }

  async function load(silent = false) {
    if (!userId) {
      renderHeader();
      gridEl.innerHTML = '';
      gridEl.append(el('div', { class: 'shop-next-empty' }, '请先登录后查看背包'));
      return;
    }
    if (!silent) {
      gridEl.innerHTML = '';
      gridEl.append(el('div', { class: 'shop-next-empty' }, '⏳ 加载中...'));
    }
    try {
      const [viewRes, balRes] = await Promise.all([
        api.shop.getInventoryView(userId),
        api.shop.getBalance(userId),
      ]);
      view = viewRes || { items: [], buffs: [] };
      balance = balRes?.balance ?? balance;
    } catch (err) {
      view = { items: [], buffs: [] };
      toast.error(err.message || '加载背包失败');
    }
    renderHeader();
    renderAssets();
    renderBuffs();
    renderChips();
    renderGrid();
    startInventoryTour();
  }

  load();

  buffTimer = setInterval(() => {
    if (view?.buffs?.length) renderBuffs();
  }, 1000);

  let offRoute = null;
  let disposed = false;
  function cleanup() {
    if (disposed) return;
    disposed = true;
    if (buffTimer) { clearInterval(buffTimer); buffTimer = null; }
    if (offRoute) { offRoute(); offRoute = null; }
    container.innerHTML = '';
  }
  // 路由离开背包页时清理计时器，避免定时器泄漏
  offRoute = eventBus.on('route:change', (id) => {
    if (id !== 'inventory') cleanup();
  });

  return cleanup;
}
