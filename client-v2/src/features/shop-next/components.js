/**
 * 新版商城通用组件（无业务状态，只接收数据与回调）
 */
import { el } from '../../utils/dom.js';
import {
  rarityLabel, rarityColor, effectiveLimit, isLimitReached, limitText,
} from '../../utils/shopCatalog.js';

/** 稀有度徽章 */
export function rarityBadge(rarity) {
  return el('span', {
    class: 'shop-next-rarity',
    style: `color:${rarityColor(rarity)};`,
  }, rarityLabel(rarity));
}

/** 价格标签（含原价 / 折后价 / 折扣标签） */
export function priceTag(item, { balance = null, showLabel = true } = {}) {
  const info = item.priceInfo || { base: item.price || 0, final: item.price || 0, discountPercent: 0 };
  const nodes = [];
  if (info.discountPercent > 0) {
    nodes.push(el('span', { class: 'shop-next-price-original' }, `💎 ${info.base}`));
    nodes.push(el('span', { class: 'shop-next-price-final' }, `💎 ${info.final}`));
    if (showLabel && info.discountLabel) {
      nodes.push(el('span', { class: 'shop-next-badge shop-next-badge--deal' }, info.discountLabel));
    }
  } else {
    nodes.push(el('span', { class: 'shop-next-price-final' }, `💎 ${info.final}`));
  }
  const insufficient = balance != null && !item.owned && info.final > balance;
  return el('span', { class: 'shop-next-price' + (insufficient ? ' shop-next-price--insufficient' : '') }, nodes);
}

/** 商品状态徽章集合 */
export function itemBadges(item) {
  const badges = [];
  if (item.deal?.label && item.priceInfo?.discountSource !== 'vip') {
    badges.push(el('span', { class: 'shop-next-badge shop-next-badge--deal' }, item.deal.label));
  }
  if (item.owned) {
    badges.push(el('span', { class: 'shop-next-badge shop-next-badge--owned' }, '✅ 已拥有'));
  }
  if (item.locked) {
    badges.push(el('span', { class: 'shop-next-badge shop-next-badge--vip' }, `🔒 ${item.lockReason || 'VIP 专享'}`));
  }
  if (item.unlockState && !item.unlockState.unlocked) {
    badges.push(el('span', { class: 'shop-next-badge' }, '🔒 未解锁'));
  }
  if (!item.enabled) {
    badges.push(el('span', { class: 'shop-next-badge shop-next-badge--danger' }, '🚫 已下架'));
  }
  const limit = effectiveLimit(item);
  if (limit && limit.max) {
    const reached = isLimitReached(limit);
    badges.push(el('span', {
      class: 'shop-next-badge' + (reached ? ' shop-next-badge--danger' : ''),
    }, `限购 ${Math.min(limit.purchased || 0, limit.max)}/${limit.max}`));
  }
  return badges;
}

/** 主操作按钮（购买 / 开通 VIP / 已拥有 / 限购达上限） */
export function cardActionButton(item, { balance = 0, onBuy, onVip, onOwned } = {}) {
  const isCosmetic = item.section === 'cosmetics';
  const limit = effectiveLimit(item);
  if (item.unlock) {
    const unlocked = item.unlockState?.unlocked;
    return el('button', {
      class: 'shop-next-btn',
      disabled: true,
    }, unlocked ? '🎁 已解锁' : '🔒 达成条件解锁');
  }
  if (item.locked) {
    return el('button', {
      class: 'shop-next-btn',
      onClick: (e) => { e.stopPropagation(); onVip?.(); },
    }, '👑 开通 VIP');
  }
  if (isCosmetic && item.owned) {
    return el('button', {
      class: 'shop-next-btn',
      onClick: (e) => { e.stopPropagation(); onOwned?.(item); },
    }, '✅ 已拥有');
  }
  if (item.priceInfo?.final <= 0) {
    return el('button', { class: 'shop-next-btn', disabled: true }, '免费');
  }
  if (isLimitReached(limit)) {
    return el('button', { class: 'shop-next-btn', disabled: true }, '已达限购上限');
  }
  const insufficient = item.priceInfo.final > balance;
  return el('button', {
    class: 'shop-next-btn primary',
    onClick: (e) => { e.stopPropagation(); onBuy?.(item); },
  }, insufficient ? `💎 ${item.priceInfo.final} · 余额不足` : `💎 ${item.priceInfo.final} · 购买`);
}

/**
 * 商品卡
 * @param {Object} item - 服务端装饰后的商品
 * @param {Object} opts - { balance, onOpen, onBuy, onVip, onOwned }
 */
export function itemCard(item, opts = {}) {
  const { balance = 0, onOpen, onBuy, onVip, onOwned } = opts;
  const rarity = item.rarity || 'common';
  const isItem = item.section === 'items' && item.category === 'item';
  const limit = effectiveLimit(item);
  const ownedText = item.owned
    ? (item.section === 'cosmetics' ? '已拥有' : `背包 ×${item.ownedCount || 0}`)
    : '';

  return el('div', {
    class: 'shop-next-card' + (item.locked ? ' shop-next-card--locked' : ''),
    style: `border-top-color:${rarityColor(rarity)};`,
    onClick: () => onOpen?.(item),
  }, [
    el('div', { class: 'shop-next-card-top' }, [
      el('div', { class: 'shop-next-card-icon' }, item.icon || '🎁'),
      el('div', { class: 'shop-next-card-head' }, [
        el('div', { class: 'shop-next-card-name' }, [
          el('span', {}, item.name),
          rarityBadge(rarity),
        ]),
        el('div', { class: 'shop-next-card-foot' }, [
          item.vipOnly ? el('span', { class: 'shop-next-badge shop-next-badge--vip' }, '👑 会员限定') : null,
          item.deal?.label ? el('span', { class: 'shop-next-badge shop-next-badge--deal' }, item.deal.label) : null,
          limit && limit.max ? el('span', {
            class: 'shop-next-badge' + (isLimitReached(limit) ? ' shop-next-badge--danger' : ''),
          }, limitText(limit)) : null,
        ]),
      ]),
    ]),
    el('div', { class: 'shop-next-card-desc', title: item.description || '' }, item.description || '暂无描述'),
    el('div', { class: 'shop-next-card-foot' }, [
      priceTag(item, { balance }),
      ownedText ? el('span', { class: 'shop-next-count' }, ownedText) : null,
      isItem && item.owned && item.usable
        ? el('span', { class: 'shop-next-badge shop-next-badge--owned' }, '可使用')
        : null,
    ]),
    el('div', { class: 'shop-next-card-actions' }, [
      cardActionButton(item, { balance, onBuy, onVip, onOwned }),
    ]),
  ]);
}

/** 空状态 */
export function emptyState(text, icon = '🛒') {
  return el('div', { class: 'shop-next-empty' }, [
    el('span', { class: 'shop-next-empty-icon' }, icon),
    el('div', {}, text),
  ]);
}

/** 分区标题 */
export function sectionHeader(title, { sub = '', moreText = '', onMore } = {}) {
  return el('div', { class: 'shop-next-section-head' }, [
    el('div', { class: 'shop-next-section-title' }, title),
    sub ? el('span', { class: 'shop-next-section-sub' }, sub) : null,
    onMore ? el('button', { class: 'shop-next-section-more', onClick: onMore }, moreText || '查看全部 →') : null,
  ]);
}
