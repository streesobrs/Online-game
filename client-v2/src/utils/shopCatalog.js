/**
 * 商城领域工具（新版商城 / 背包 / 装扮 / 抽奖共用）
 * 分类、稀有度、价格格式化、拥有状态、倒计时格式化。
 */

export const RARITY_ORDER = ['common', 'uncommon', 'rare', 'epic', 'legendary'];

export const RARITY_LABELS = {
  common: '普通',
  uncommon: '精良',
  rare: '稀有',
  epic: '史诗',
  legendary: '传说',
};

export function rarityLabel(rarity) {
  return RARITY_LABELS[rarity] || rarity || '';
}

/** 稀有度 → CSS 变量（颜色统一走 --shop-rarity-*） */
export function rarityColor(rarity) {
  return `var(--shop-rarity-${RARITY_LABELS[rarity] ? rarity : 'common'})`;
}

export function rarityRank(rarity) {
  const idx = RARITY_ORDER.indexOf(rarity);
  return idx < 0 ? 0 : idx;
}

export const SECTION_META = {
  items: { name: '道具铺', icon: '🧩' },
  cosmetics: { name: '衣装阁', icon: '🎨' },
  packs: { name: '礼包铺', icon: '🎁' },
  vip: { name: '会员阁', icon: '👑' },
  flash: { name: '限时特惠', icon: '⏰' },
  lottery: { name: '抽奖屋', icon: '🎰' },
};

export const PERIOD_LABELS = {
  monthly: '本月',
  weekly: '本周',
  daily: '今日',
  total: '累计',
};

/** 当前用户 ID（与现有接口一致） */
export function currentUserId() {
  return localStorage.getItem('currentAccountId') || '';
}

/** 价格信息 → 展示文本 */
export function formatPrice(priceInfo, fallback = 0) {
  if (!priceInfo) return `💎 ${fallback}`;
  return `💎 ${priceInfo.final ?? priceInfo.base ?? fallback}`;
}

/** 倒计时格式化：02:14:33 */
export function formatCountdown(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return [h, m, s].map((n) => String(n).padStart(2, '0')).join(':');
}

/** 倒计时格式化（短）：12天 / 5小时 / 3分钟 */
export function formatRemaining(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total >= 86400) return `${Math.floor(total / 86400)}天`;
  if (total >= 3600) return `${Math.floor(total / 3600)}小时`;
  if (total >= 60) return `${Math.floor(total / 60)}分钟`;
  return `${total}秒`;
}

/** 当前会员是否可使用某件 VIP 限定商品 */
export function vipCanUse(item, vip) {
  if (!item?.vipOnly) return true;
  if (!vip?.isActive) return false;
  if (item.vipTier === 'vip_year') return vip.type === 'vip_year';
  if (item.vipTier === 'vip_season') return ['vip_season', 'vip_year'].includes(vip.type);
  return true;
}

/** 限购信息文案（无则返回空字符串） */
export function limitText(limit) {
  if (!limit || !limit.max) return '';
  const label = PERIOD_LABELS[limit.period] || limit.period;
  return `${label}已购 ${Math.min(limit.purchased || 0, limit.max)}/${limit.max}`;
}

/** 是否已达限购上限 */
export function isLimitReached(limit) {
  return Boolean(limit && limit.max && (limit.purchased || 0) >= limit.max);
}

/** 商品最严格的限购信息（自身限购 + 活动限购） */
export function effectiveLimit(item) {
  const a = item?.limit;
  const b = item?.dealLimit;
  if (!a) return b || null;
  if (!b) return a;
  const remainA = (a.max || 0) - (a.purchased || 0);
  const remainB = (b.max || 0) - (b.purchased || 0);
  return remainA <= remainB ? a : b;
}

/** 背包分组标签 */
export const INVENTORY_GROUPS = [
  { key: 'all', name: '全部', icon: '🎒' },
  { key: 'consumable', name: '消耗品', icon: '🧪' },
  { key: 'pack', name: '礼包', icon: '🎁' },
  { key: 'permanent', name: '永久', icon: '♾️' },
  { key: 'other', name: '其他', icon: '📦' },
];
