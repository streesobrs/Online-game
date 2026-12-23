/**
 * 新版商城（#/shop-next 或 #/shop?ui=new，商业街形态）
 * - 首页：资产条 / Banner 轮播 / 店铺入口 / 今日精选 / 限时特惠 / 每日特惠 / 会员横幅
 * - 分区：道具铺 / 衣装阁 / 礼包铺 / 会员阁（排序、筛选）
 * - 详情抽屉：描述 / 价格曲线 / 礼包内容 / 会员特权 / 外观试穿 / 购买
 * 数据来源：/api/shop/storefront、/api/shop/catalog、/api/shop/item/:id（服务端统一算价）
 */
import { api } from '../../core/api.js';
import { el } from '../../utils/dom.js';
import { toast } from '../../components/toast.js';
import { modal } from '../../components/modal.js';
import { go } from '../../core/router.js';
import { eventBus } from '../../core/eventBus.js';
import { getUiPrefs } from '../../core/prefs.js';
import { avatarEl } from '../../utils/avatar.js';
import { titleBadge, applyCosmetics } from '../../utils/cosmetics.js';
import { isTestMode } from '../../utils/features.js';
import { startShopNextTour } from '../../components/onboarding.js';
import {
  currentUserId, SECTION_META, formatCountdown, rarityRank, effectiveLimit,
  limitText, isLimitReached,
} from '../../utils/shopCatalog.js';
import {
  itemCard, itemBadges, priceTag, rarityBadge, emptyState, sectionHeader,
} from './components.js';

const SECTION_VIEWS = ['items', 'cosmetics', 'packs', 'vip'];
const ALL_VIEWS = ['street', 'items', 'cosmetics', 'packs', 'vip', 'flash'];
const SORT_OPTIONS = [
  { value: 'default', label: '推荐排序' },
  { value: 'priceAsc', label: '价格升序' },
  { value: 'priceDesc', label: '价格降序' },
  { value: 'rarity', label: '稀有度优先' },
];
const FILTER_OPTIONS = [
  { value: 'none', label: '全部' },
  { value: 'unowned', label: '未拥有' },
  { value: 'deal', label: '仅折扣' },
  { value: 'buyable', label: '仅可购买' },
];

function parseHashQuery() {
  const raw = String(window.location.hash || '').slice(2);
  const idx = raw.indexOf('?');
  return new URLSearchParams(idx >= 0 ? raw.slice(idx + 1) : '');
}

function cssVar(name, fallback) {
  try {
    const v = getComputedStyle(document.body).getPropertyValue(name).trim();
    return v || fallback;
  } catch (e) {
    return fallback;
  }
}

/** 动态价格道具价格曲线（与旧版一致，颜色改走 token） */
function drawPriceChart(canvas, item, discount = 0) {
  const table = item.priceTable || [];
  if (!canvas || table.length === 0) return;
  const ctx = canvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth || 320;
  const H = canvas.clientHeight || 160;
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  ctx.scale(dpr, dpr);

  const padL = 44;
  const padR = 10;
  const padT = 12;
  const padB = 24;
  const cw = Math.max(1, W - padL - padR);
  const ch = Math.max(1, H - padT - padB);

  const minLevel = table[0].level;
  const maxLevel = table[table.length - 1].level;
  const maxPrice = Math.max(...table.map((r) => r.price)) || 1;
  const lvSpan = Math.max(1, maxLevel - minLevel);
  const toX = (lv) => padL + ((lv - minLevel) / lvSpan) * cw;
  const toY = (p) => padT + (1 - p / maxPrice) * ch;

  const gridColor = cssVar('--shop-border', '#e2e8f0');
  const mutedColor = cssVar('--shop-text-muted', '#94a3b8');
  const priceColor = cssVar('--shop-price', '#d69e2e');
  const successColor = cssVar('--shop-success', '#38a169');
  const accentColor = cssVar('--shop-accent', '#3182ce');

  ctx.font = '11px Arial, sans-serif';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (let i = 0; i <= 4; i++) {
    const gy = padT + (ch * i) / 4;
    ctx.strokeStyle = gridColor;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padL, gy);
    ctx.lineTo(padL + cw, gy);
    ctx.stroke();
    ctx.fillStyle = mutedColor;
    ctx.fillText(String(Math.round(maxPrice * (1 - i / 4))), padL - 6, gy);
  }

  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.fillStyle = mutedColor;
  const step = Math.max(1, Math.ceil(lvSpan / 5));
  for (let lv = minLevel; lv <= maxLevel; lv += step) {
    ctx.fillText(`${lv}级`, toX(lv), padT + ch + 6);
  }

  if (discount > 0) {
    ctx.beginPath();
    ctx.strokeStyle = successColor;
    ctx.lineWidth = 2;
    table.forEach((r, i) => {
      const px = toX(r.level);
      const py = toY(Math.floor(r.price * (100 - discount) / 100));
      if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    });
    ctx.stroke();
  }

  const points = table.map((r) => ({ x: toX(r.level), y: toY(r.price), level: r.level }));
  ctx.beginPath();
  ctx.moveTo(points[0].x, padT + ch);
  points.forEach((p) => ctx.lineTo(p.x, p.y));
  ctx.lineTo(points[points.length - 1].x, padT + ch);
  ctx.closePath();
  const gradient = ctx.createLinearGradient(0, padT, 0, padT + ch);
  gradient.addColorStop(0, 'rgba(214, 158, 46, 0.22)');
  gradient.addColorStop(1, 'rgba(214, 158, 46, 0.02)');
  ctx.fillStyle = gradient;
  ctx.fill();

  ctx.beginPath();
  points.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
  ctx.strokeStyle = priceColor;
  ctx.lineWidth = 2;
  ctx.stroke();

  const current = points.find((p) => p.level === item.currentLevel);
  if (current) {
    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = accentColor;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(current.x, padT);
    ctx.lineTo(current.x, padT + ch);
    ctx.stroke();
    ctx.restore();
    ctx.fillStyle = accentColor;
    ctx.beginPath();
    ctx.arc(current.x, current.y, 3.5, 0, Math.PI * 2);
    ctx.fill();
  }
}

/**
 * 渲染新版商城
 * @param {HTMLElement} container
 * @returns {Function} cleanup
 */
export function renderShopNext(container) {
  const userId = currentUserId();
  const params = parseHashQuery();
  const initialSection = params.get('section') || 'street';
  let view = ALL_VIEWS.includes(initialSection) ? initialSection : 'street';
  let sub = params.get('sub') || 'all';
  let sort = 'default';
  let filter = 'none';

  let storefront = null;
  let catalog = null;
  let flashSale = null;
  let wallet = { starCoins: 0, tickets: 0, shards: 0 };
  let vip = { isActive: false, remainingDays: 0, discountPercent: 0 };
  let lotteryEnabled = false;

  let cosmeticState = null;
  let cosmeticStatePromise = null;
  let bannerIndex = 0;
  let bannerTimer = null;
  let countdownTimer = null;
  let countdownNodes = [];
  let viewToken = 0;

  // 抽屉
  let drawerMask = null;
  let drawerEl = null;
  let drawerBody = null;
  let escHandler = null;

  const root = el('div', { class: 'shop-next-shell shop-next' });
  const headerEl = el('div', { class: 'shop-next-header' });
  const contentEl = el('div', { class: 'shop-next-content' });
  const drawerHost = el('div', { class: 'shop-next-drawer-host' });
  root.append(headerEl, contentEl, drawerHost);
  container.innerHTML = '';
  container.append(root);

  // ===================== 工具 =====================
  function clearTimers() {
    if (bannerTimer) { clearInterval(bannerTimer); bannerTimer = null; }
    if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }
    countdownNodes = [];
  }

  function addCountdown(endsAt) {
    const node = el('span', { class: 'shop-next-countdown' }, formatCountdown(endsAt - Date.now()));
    countdownNodes.push({ node, endsAt });
    return node;
  }

  function startCountdownTimer() {
    if (countdownTimer) clearInterval(countdownTimer);
    if (countdownNodes.length === 0) return;
    countdownTimer = setInterval(() => {
      const now = Date.now();
      countdownNodes.forEach(({ node, endsAt }) => { node.textContent = formatCountdown(endsAt - now); });
    }, 1000);
  }

  function applyStorefront(sf) {
    if (!sf) return;
    storefront = sf;
    wallet = sf.wallet || wallet;
    vip = sf.vip || vip;
    lotteryEnabled = Boolean(sf.lotteryEnabled);
    flashSale = sf.flashSale || null;
  }

  function lotteryAvailable() {
    return lotteryEnabled || isTestMode();
  }

  function cardOpts() {
    return {
      balance: wallet.starCoins,
      onOpen: openDetail,
      onBuy: openBuyDialog,
      onVip: () => switchView('vip'),
      onOwned: () => { window.location.hash = '#/wardrobe'; },
    };
  }

  function handleEntryClick(e) {
    if (e.section === 'lottery') {
      if (lotteryAvailable()) { go('lottery'); return; }
      toast.info('抽奖屋即将开放，敬请期待');
      return;
    }
    if (e.section === 'flash') {
      if (!flashSale) { toast.info('当前没有进行中的限时特惠'); return; }
      switchView('flash');
      return;
    }
    if (SECTION_VIEWS.includes(e.section)) switchView(e.section);
  }

  function switchView(next, subKey = 'all') {
    view = ALL_VIEWS.includes(next) ? next : 'street';
    sub = subKey || 'all';
    sort = 'default';
    filter = 'none';
    loadView();
  }

  // ===================== 头部 =====================
  function renderHeader() {
    headerEl.innerHTML = '';
    const titleMap = {
      street: ['🛒 商城', '发现好物 · 一站购齐'],
      items: ['🧩 道具铺', '对局道具与增益'],
      cosmetics: ['🎨 衣装阁', '头像 / 头像框 / 皮肤 / 背景'],
      packs: ['🎁 礼包铺', '超值组合礼包'],
      vip: ['👑 会员阁', '会员特权与限定'],
      flash: ['⏰ 限时特惠', '限时折扣中'],
    };
    const [title, subtitle] = titleMap[view] || titleMap.street;
    const actions = [];
    if (view !== 'street') {
      actions.push(el('button', { class: 'shop-next-btn', onClick: () => switchView('street') }, '← 返回商业街'));
    }
    actions.push(
      el('button', { class: 'shop-next-btn', onClick: () => { window.location.hash = '#/inventory'; } }, '🎒 背包'),
      el('button', { class: 'shop-next-btn', onClick: () => { window.location.hash = '#/wardrobe'; } }, '👗 装扮'),
      el('button', { class: 'shop-next-btn ghost', onClick: () => { window.location.hash = '#/shop-legacy'; } }, '← 返回旧版'),
    );
    headerEl.append(
      el('div', { class: 'shop-next-header-main' }, [
        el('h2', { class: 'shop-next-title' }, title),
        el('span', { class: 'shop-next-subtitle' }, subtitle),
      ]),
      el('div', { class: 'shop-next-header-actions' }, actions),
    );
    const assetBar = el('div', { class: 'shop-next-asset-bar' }, [
      el('span', { class: 'shop-next-asset' }, `💎 ${wallet.starCoins}`),
      el('span', { class: 'shop-next-asset' }, `🎫 ${wallet.tickets}`),
      el('span', { class: 'shop-next-asset' }, `🧩 ${wallet.shards}`),
      vip.isActive
        ? el('span', { class: 'shop-next-asset shop-next-asset--vip shop-next-asset--btn', onClick: () => switchView('vip') },
          `👑 VIP ${vip.remainingDays}天${vip.discountPercent ? ` · ${(100 - vip.discountPercent) / 10}折` : ''}`)
        : el('span', { class: 'shop-next-asset shop-next-asset--btn', onClick: () => switchView('vip') }, '👑 未开通 VIP'),
    ]);
    headerEl.append(assetBar);
  }

  // ===================== 数据加载 =====================
  async function loadView() {
    const token = ++viewToken;
    clearTimers();
    closeDrawer();
    renderHeader();
    if (!userId) {
      contentEl.innerHTML = '';
      contentEl.append(emptyState('请先登录后进入商城', '🔒'));
      return;
    }
    contentEl.innerHTML = '';
    contentEl.append(emptyState('⏳ 加载中...', '🛒'));

    if (view === 'street' || view === 'flash') {
      try {
        const res = await api.shop.getStorefront(userId);
        if (token !== viewToken) return;
        applyStorefront(res);
      } catch (err) {
        if (token !== viewToken) return;
        contentEl.innerHTML = '';
        contentEl.append(emptyState(err.message || '加载商城失败，请稍后重试', '⚠️'));
        return;
      }
      renderHeader();
      if (view === 'street') renderStreet(); else renderFlashView();
      if (view === 'street') startShopNextTour();
      return;
    }

    // 分区视图：目录 + （首次）补拉首页数据以获得钱包 / VIP / 限时活动
    try {
      const tasks = [api.shop.getCatalog(userId, view)];
      if (!storefront) tasks.push(api.shop.getStorefront(userId).catch(() => null));
      const [catRes, sfRes] = await Promise.all(tasks);
      if (token !== viewToken) return;
      catalog = catRes;
      if (sfRes) applyStorefront(sfRes);
      if (sub !== 'all' && !(catalog.subCategories || []).some((c) => c.key === sub)) sub = 'all';
    } catch (err) {
      if (token !== viewToken) return;
      contentEl.innerHTML = '';
      contentEl.append(emptyState(err.message || '加载商品失败，请稍后重试', '⚠️'));
      return;
    }
    renderHeader();
    renderSection();
  }

  function rerenderCurrent() {
    clearTimers();
    renderHeader();
    if (view === 'street') renderStreet();
    else if (view === 'flash') renderFlashView();
    else renderSection();
  }

  // ===================== 商业街首页 =====================
  function renderBanners() {
    const banners = storefront?.banners || [];
    if (!banners.length) return null;
    bannerIndex = Math.min(bannerIndex, banners.length - 1);
    const wrap = el('div', { class: 'shop-next-banners' });
    const stage = el('div', { class: 'shop-next-banner' });
    const dots = el('div', { class: 'shop-next-banner-dots' });

    const paint = () => {
      const b = banners[bannerIndex];
      stage.className = `shop-next-banner shop-next-banner--${b.tone || 'blue'}`;
      stage.innerHTML = '';
      stage.append(
        el('div', { class: 'shop-next-banner-icon' }, b.icon || '🛒'),
        el('div', { class: 'shop-next-banner-text' }, [
          el('div', { class: 'shop-next-banner-title' }, b.title || ''),
          el('div', { class: 'shop-next-banner-sub' }, b.subtitle || ''),
        ]),
        el('button', {
          class: 'shop-next-btn primary',
          onClick: (e) => { e.stopPropagation(); handleBannerAction(b); },
        }, '去看看'),
      );
      dots.innerHTML = '';
      banners.forEach((_, i) => dots.append(el('button', {
        class: 'shop-next-banner-dot' + (i === bannerIndex ? ' active' : ''),
        'aria-label': `第${i + 1}张`,
        onClick: () => { bannerIndex = i; paint(); },
      })));
    };
    paint();

    if (banners.length > 1) {
      wrap.append(
        el('button', {
          class: 'shop-next-banner-arrow prev', 'aria-label': '上一张',
          onClick: () => { bannerIndex = (bannerIndex - 1 + banners.length) % banners.length; paint(); },
        }, '‹'),
        el('button', {
          class: 'shop-next-banner-arrow next', 'aria-label': '下一张',
          onClick: () => { bannerIndex = (bannerIndex + 1) % banners.length; paint(); },
        }, '›'),
      );
      if (getUiPrefs().animEnabled !== false) {
        bannerTimer = setInterval(() => {
          if (document.hidden) return;
          bannerIndex = (bannerIndex + 1) % banners.length;
          paint();
        }, 5000);
      }
    }
    wrap.append(stage, dots);
    return wrap;
  }

  function handleBannerAction(b) {
    const action = b.action || {};
    const target = action.target;
    if (target === 'lottery') {
      if (lotteryAvailable()) go('lottery');
      else toast.info('抽奖屋即将开放，敬请期待');
      return;
    }
    if (target === 'flash') {
      if (flashSale) switchView('flash');
      else toast.info('当前没有进行中的限时特惠');
      return;
    }
    if (SECTION_VIEWS.includes(target)) switchView(target);
  }

  function renderEntries() {
    const entries = storefront?.entries || [];
    if (!entries.length) return null;
    return el('div', { class: 'shop-next-entries' }, entries.map((e) => {
      const isLottery = e.section === 'lottery';
      const available = isLottery ? lotteryAvailable() : e.available !== false;
      const badge = isLottery ? (lotteryAvailable() ? '开放中' : '敬请期待') : e.badge;
      return el('button', {
        class: 'shop-next-entry' + (available ? '' : ' disabled'),
        onClick: () => handleEntryClick(e),
      }, [
        el('div', { class: 'shop-next-entry-icon' }, e.icon || '🏪'),
        el('div', { class: 'shop-next-entry-name' }, e.name),
        el('div', { class: 'shop-next-entry-desc' }, e.desc || ''),
        badge ? el('span', { class: 'shop-next-entry-badge' }, badge) : null,
      ]);
    }));
  }

  function renderRail(items) {
    return el('div', { class: 'shop-next-rail' }, items.map((it) => itemCard(it, cardOpts())));
  }

  function renderVipBanner() {
    const active = Boolean(vip?.isActive);
    const discountText = vip?.discountPercent ? `全场 ${(100 - vip.discountPercent) / 10} 折` : '全场折扣';
    return el('div', { class: 'shop-next-vip-banner' + (active ? ' active' : '') }, [
      el('div', { class: 'shop-next-vip-banner-text' }, [
        el('strong', {}, active ? `👑 VIP 生效中 · 剩余 ${vip.remainingDays} 天` : '👑 开通 VIP 会员'),
        el('span', { class: 'shop-next-subtitle' }, active
          ? `${discountText} · 每日邮件礼包 · 会员限定商店`
          : `${discountText} + 每日礼包 + 专属外观 + 会员限定商店`),
      ]),
      el('button', { class: 'shop-next-btn primary', onClick: () => switchView('vip') }, active ? '续费 / 查看会员阁' : '去开通'),
    ]);
  }

  function renderStreet() {
    clearTimers();
    contentEl.innerHTML = '';

    const bannersEl = renderBanners();
    if (bannersEl) contentEl.append(bannersEl);

    const entriesEl = renderEntries();
    if (entriesEl) {
      contentEl.append(el('section', { class: 'shop-next-block' }, [
        sectionHeader('🏪 店铺入口'),
        entriesEl,
      ]));
    }

    const featured = storefront?.featured;
    if (featured?.items?.length) {
      contentEl.append(el('section', { class: 'shop-next-block' }, [
        sectionHeader(`⭐ ${featured.title || '今日精选'}`, {
          moreText: '去逛逛 →',
          onMore: () => switchView('cosmetics'),
        }),
        renderRail(featured.items),
      ]));
    }

    if (flashSale && flashSale.items?.length) {
      contentEl.append(el('section', { class: 'shop-next-block' }, [
        sectionHeader(`⏰ ${flashSale.title}`, {
          sub: `限时 -${flashSale.discountPercent}%`,
          moreText: '查看全部 →',
          onMore: () => switchView('flash'),
        }),
        el('div', { class: 'shop-next-countdown-row' }, [
          el('span', { class: 'shop-next-subtitle' }, '距结束'),
          addCountdown(flashSale.endsAt),
        ]),
        renderRail(flashSale.items),
      ]));
    }

    const daily = storefront?.dailyDeals;
    if (daily?.items?.length) {
      contentEl.append(el('section', { class: 'shop-next-block' }, [
        sectionHeader('🔥 今日特惠', { sub: `${daily.date} · 每日 0 点刷新` }),
        el('div', { class: 'shop-next-countdown-row' }, [
          el('span', { class: 'shop-next-subtitle' }, '距刷新'),
          addCountdown(daily.endsAt),
        ]),
        renderRail(daily.items),
      ]));
    }

    contentEl.append(renderVipBanner());
    startCountdownTimer();
  }

  function renderFlashView() {
    clearTimers();
    contentEl.innerHTML = '';
    if (!flashSale || !flashSale.items?.length) {
      contentEl.append(emptyState('当前没有进行中的限时特惠', '⏰'));
      return;
    }
    contentEl.append(
      el('div', { class: 'shop-next-section-head' }, [
        el('div', { class: 'shop-next-section-title' }, `⏰ ${flashSale.title}`),
        el('span', { class: 'shop-next-badge shop-next-badge--deal' }, `限时 -${flashSale.discountPercent}%`),
        el('span', { class: 'shop-next-section-sub' }, '距结束'),
        addCountdown(flashSale.endsAt),
      ]),
      el('div', { class: 'shop-next-grid' }, flashSale.items.map((it) => itemCard(it, cardOpts()))),
    );
    startCountdownTimer();
  }

  // ===================== 分区商品页 =====================
  function filteredSortedItems(items) {
    let list = items.slice();
    if (sub !== 'all') list = list.filter((it) => it.subCategory === sub);
    if (filter === 'unowned') list = list.filter((it) => !it.owned);
    else if (filter === 'deal') list = list.filter((it) => (it.priceInfo?.discountPercent || 0) > 0);
    else if (filter === 'buyable') {
      list = list.filter((it) => !it.locked
        && !isLimitReached(effectiveLimit(it))
        && (it.priceInfo?.final || 0) <= wallet.starCoins
        && !(it.section === 'cosmetics' && it.owned));
    }
    if (sort === 'priceAsc') list.sort((a, b) => (a.priceInfo?.final || 0) - (b.priceInfo?.final || 0));
    else if (sort === 'priceDesc') list.sort((a, b) => (b.priceInfo?.final || 0) - (a.priceInfo?.final || 0));
    else if (sort === 'rarity') {
      list.sort((a, b) => {
        const diff = rarityRank(b.rarity) - rarityRank(a.rarity);
        return diff !== 0 ? diff : (a.priceInfo?.final || 0) - (b.priceInfo?.final || 0);
      });
    }
    return list;
  }

  function renderSectionToolbar() {
    const sortSelect = el('select', { class: 'shop-next-select', 'aria-label': '排序方式' },
      SORT_OPTIONS.map((o) => el('option', { value: o.value }, o.label)));
    sortSelect.value = sort;
    sortSelect.addEventListener('change', () => { sort = sortSelect.value; renderSection(); });

    const filterChips = FILTER_OPTIONS.map((o) => el('button', {
      class: 'shop-next-chip' + (filter === o.value ? ' active' : ''),
      onClick: () => { filter = o.value; renderSection(); },
    }, o.label));

    return el('div', { class: 'shop-next-toolbar' }, [
      el('div', { class: 'shop-next-toolbar-filters' }, filterChips),
      el('div', { class: 'shop-next-toolbar-sort' }, [
        el('span', { class: 'shop-next-subtitle' }, '排序'),
        sortSelect,
      ]),
    ]);
  }

  function renderVipCompare(tiers) {
    const order = ['vip_week', 'vip_month', 'vip_season', 'vip_year'];
    const shortMap = { vip_week: '周卡', vip_month: '月卡', vip_season: '季卡', vip_year: '年卡' };
    const byId = {};
    tiers.forEach((t) => { byId[t.id] = t; });
    const cols = [{ id: null, name: '无会员', icon: '🚫' }]
      .concat(order.filter((id) => byId[id]).map((id) => ({ ...byId[id], short: shortMap[id] || byId[id].name })));

    const rowDefs = [
      { label: '💎 价格', values: cols.map((c) => (c.id ? `💎 ${c.priceInfo?.final ?? c.price}` : '免费')) },
      { label: '⏳ 有效期', values: cols.map((c) => (c.id ? `${c.days} 天` : '-')) },
      { label: '⚡ 经验加成', values: cols.map((c) => (c.id ? `×${c.expBonus || 1}` : '×1')) },
      { label: '🛒 购物折扣', values: cols.map((c) => (c.discountPercent ? `${(100 - c.discountPercent) / 10} 折` : '原价')) },
      { label: '💎 每日星钻', values: cols.map((c) => (c.dailyReward?.starCoins ? `+${c.dailyReward.starCoins}` : '-')) },
      { label: '📈 每日经验', values: cols.map((c) => (c.dailyReward?.exp ? `+${c.dailyReward.exp}` : '-')) },
      {
        label: '🎁 每日物品',
        values: cols.map((c) => {
          const items = c.dailyReward?.items || [];
          if (!items.length) return '-';
          return items.map((it) => `📦×${it.count}`).join(' ');
        }),
      },
      { label: '🎨 专属头像框', values: cols.map((c) => (c.id ? '✅' : '❌')) },
      { label: '👑 专属称号', values: cols.map((c) => (c.id ? (c.id === 'vip_year' ? '✅ 年度尊享' : '✅ 尊贵会员') : '❌')) },
      { label: '🛍️ 限定商店', values: cols.map((c) => (c.id ? '✅ 解锁' : '❌')) },
      { label: '🏅 排行榜高亮', values: cols.map((c) => (c.id ? '🌟 金色' : '❌')) },
    ];

    return el('div', { class: 'shop-next-vip-compare' }, [
      el('div', { class: 'shop-next-section-title' }, '📊 会员特权横向对比'),
      el('div', { class: 'shop-next-vip-table' }, [
        el('div', { class: 'shop-next-vip-row header' }, [
          el('div', { class: 'shop-next-vip-cell label' }, '特权'),
          ...cols.map((c) => el('div', { class: 'shop-next-vip-cell' }, c.id ? `${c.icon || '⭐'} ${c.short || c.name}` : `${c.icon} ${c.name}`)),
        ]),
        ...rowDefs.map((rd) => el('div', { class: 'shop-next-vip-row' }, [
          el('div', { class: 'shop-next-vip-cell label' }, rd.label),
          ...rd.values.map((v) => el('div', { class: 'shop-next-vip-cell' }, v)),
        ])),
      ]),
    ]);
  }

  function renderSection() {
    clearTimers();
    contentEl.innerHTML = '';
    if (!catalog) return;

    const subDefs = catalog.subCategories || [];
    if (subDefs.length > 0) {
      contentEl.append(el('div', { class: 'shop-next-chips' }, subDefs.map((s) => el('button', {
        class: 'shop-next-chip' + (sub === s.key ? ' active' : ''),
        onClick: () => { sub = s.key; renderSection(); },
      }, `${s.icon || ''} ${s.name}`))));
    }

    if (view === 'vip') {
      const tiers = catalog.items || [];
      contentEl.append(
        el('div', { class: 'shop-next-grid shop-next-vip-grid' }, tiers.map((it) => itemCard(it, cardOpts()))),
        el('div', { class: 'shop-next-panel' }, [renderVipCompare(tiers)]),
      );
      const vipItems = catalog.vipItems || [];
      contentEl.append(el('section', { class: 'shop-next-block' }, [
        sectionHeader('👑 会员限定', { sub: '开通对应档位会员后可购买' }),
        vipItems.length
          ? el('div', { class: 'shop-next-grid' }, vipItems.map((it) => itemCard(it, cardOpts())))
          : emptyState('暂无会员限定商品', '👑'),
      ]));
      return;
    }

    contentEl.append(renderSectionToolbar());
    const list = filteredSortedItems(catalog.items || []);
    if (list.length === 0) {
      contentEl.append(emptyState('该分类暂无符合条件的商品', SECTION_META[view]?.icon || '🛒'));
      return;
    }
    contentEl.append(el('div', { class: 'shop-next-grid' }, list.map((it) => itemCard(it, cardOpts()))));
  }

  // ===================== 外观试穿 =====================
  async function ensureCosmeticState() {
    if (cosmeticState) return cosmeticState;
    if (!cosmeticStatePromise) {
      cosmeticStatePromise = Promise.all([
        api.shop.getCosmetics(userId).catch(() => null),
        api.shop.getCosmeticsConfig().catch(() => null),
      ]).then(([cosRes, cfgRes]) => {
        cosmeticState = {
          cosmetics: cosRes?.cosmetics || null,
          config: cfgRes?.cosmetics || null,
        };
        return cosmeticState;
      });
    }
    return cosmeticStatePromise;
  }

  function buildTryCosmetics(item) {
    const base = cosmeticState?.cosmetics;
    if (!base) return null;
    const copy = {
      ...base,
      owned: { ...(base.owned || {}) },
      equipped: { ...(base.equipped || {}) },
    };
    if (item.category === 'avatar') {
      copy.equipped.avatar = item.id;
      copy.equipped.avatarCustom = null;
    } else if (item.category === 'frame') {
      copy.equipped.frame = item.id;
    } else if (['skin', 'background', 'title'].includes(item.category)) {
      copy.equipped[item.category] = item.id;
    }
    return copy;
  }

  function renderTryOn(item) {
    const state = cosmeticState;
    if (!state?.cosmetics || !state?.config) return null;
    const tryCosmetics = buildTryCosmetics(item);
    if (!tryCosmetics) return null;

    const stage = (cos, label, isTry) => {
      const box = el('div', { class: 'shop-next-preview-stage' + (isTry ? ' try' : '') });
      applyCosmetics(box, cos, state.config);
      box.append(
        el('div', { class: 'shop-next-preview-avatar' }, [
          avatarEl(cos, state.config, 64),
          titleBadge(cos, state.config),
        ]),
        el('div', { class: 'shop-next-preview-label' }, label),
      );
      return box;
    };

    return el('div', { class: 'shop-next-detail-section' }, [
      el('div', { class: 'shop-next-detail-section-title' }, '👗 试穿预览（仅预览，不影响全局外观）'),
      el('div', { class: 'shop-next-preview-grid' }, [
        stage(state.cosmetics, '当前形象', false),
        stage(tryCosmetics, '试穿效果', true),
      ]),
    ]);
  }

  // ===================== 详情抽屉 =====================
  function openDrawerShell() {
    closeDrawer();
    drawerMask = el('div', { class: 'shop-next-drawer-mask', onClick: closeDrawer });
    drawerBody = el('div', { class: 'shop-next-drawer-body' });
    drawerEl = el('aside', { class: 'shop-next-drawer', role: 'dialog', 'aria-modal': 'true', 'aria-label': '商品详情' }, [
      el('div', { class: 'shop-next-drawer-head' }, [
        el('div', { class: 'shop-next-drawer-title' }, '商品详情'),
        el('button', { class: 'shop-next-btn shop-next-btn--sm ghost', 'aria-label': '关闭', onClick: closeDrawer }, '✕'),
      ]),
      drawerBody,
    ]);
    drawerHost.append(drawerMask, drawerEl);
    escHandler = (e) => { if (e.key === 'Escape') closeDrawer(); };
    document.addEventListener('keydown', escHandler);
  }

  function closeDrawer() {
    if (escHandler) {
      document.removeEventListener('keydown', escHandler);
      escHandler = null;
    }
    if (drawerHost) drawerHost.innerHTML = '';
    drawerMask = null;
    drawerEl = null;
    drawerBody = null;
  }

  async function openDetail(item) {
    if (!userId) return;
    openDrawerShell();
    drawerBody.append(emptyState('⏳ 加载中...', '🛒'));
    try {
      const res = await api.shop.getItemDetail(userId, item.id);
      if (!drawerBody) return;
      if (!res?.success || !res.item) {
        drawerBody.innerHTML = '';
        drawerBody.append(emptyState(res?.message || '商品不存在', '⚠️'));
        return;
      }
      if (res.item.section === 'cosmetics') await ensureCosmeticState();
      if (!drawerBody) return;
      renderDetail(res.item);
    } catch (err) {
      if (!drawerBody) return;
      drawerBody.innerHTML = '';
      drawerBody.append(emptyState(err.message || '加载失败', '⚠️'));
    }
  }

  function detailRow(label, value) {
    return el('div', { class: 'shop-next-detail-row' }, [
      el('span', {}, label),
      el('span', { class: 'shop-next-detail-row-value' }, value),
    ]);
  }

  function renderDetail(item) {
    drawerBody.innerHTML = '';
    const rarity = item.rarity || 'common';
    const detail = el('div', { class: 'shop-next-detail' });

    detail.append(el('div', { class: 'shop-next-detail-head' }, [
      el('div', { class: 'shop-next-detail-icon' }, item.icon || '🎁'),
      el('div', {}, [
        el('div', { class: 'shop-next-detail-name' }, item.name),
        el('div', { class: 'shop-next-detail-badges' }, [
          rarityBadge(rarity),
          ...itemBadges(item),
        ]),
      ]),
    ]));

    detail.append(el('p', { class: 'shop-next-detail-desc' }, item.description || '暂无描述'));

    // 外观试穿
    if (item.section === 'cosmetics') {
      const tryOn = renderTryOn(item);
      if (tryOn) detail.append(tryOn);
    }

    // 动态价格说明 + 曲线 + 完整价格表
    if (item.dynamic) {
      detail.append(el('div', { class: 'shop-next-detail-note' }, [
        el('div', {}, `⏳ 动态价格道具 · 当前等级 ${item.currentLevel} 级`),
        el('div', {}, `· 使用后可获得：+${item.lockedExp || 0} 经验`),
        el('div', {}, '· 购买时锁定经验值，等级提升后价格会变化'),
      ]));
      if (Array.isArray(item.priceTable) && item.priceTable.length > 0) {
        const canvas = el('canvas', { class: 'shop-next-detail-chart' });
        const discount = item.priceInfo?.discountPercent || 0;
        const tableEl = el('div', { class: 'shop-next-detail-price-table' },
          item.priceTable.map((row) => el('div', {
            class: 'shop-next-detail-price-row' + (row.level === item.currentLevel ? ' current' : ''),
          }, [
            el('span', {}, `${row.level} 级`),
            el('span', {}, `💎${row.price}`),
          ])));
        detail.append(el('div', { class: 'shop-next-detail-section' }, [
          el('div', { class: 'shop-next-detail-section-title' }, '📊 价格曲线'),
          el('div', { class: 'shop-next-detail-chart-wrap' }, canvas),
          tableEl,
        ]));
        requestAnimationFrame(() => drawPriceChart(canvas, item, discount));
      }
    }

    // 解锁条件（称号等）
    if (item.unlock) {
      const u = item.unlockState;
      detail.append(el('div', { class: 'shop-next-detail-note' }, [
        el('div', {}, u?.unlocked ? '✅ 条件已达成，已免费获得' : `🔒 进度 ${Math.min(u?.progress || 0, u?.target || 0)} / ${u?.target || 0}`),
        el('div', {}, `· ${item.unlock.label || ''}`),
        el('div', {}, '· 达成条件后自动发放，无需购买'),
      ]));
    }

    // 礼包内容
    if (Array.isArray(item.contentInfo) && item.contentInfo.length > 0) {
      detail.append(el('div', { class: 'shop-next-detail-section' }, [
        el('div', { class: 'shop-next-detail-section-title' }, '🎁 礼包内容'),
        ...item.contentInfo.map((c) => detailRow(`${c.icon} ${c.name}`, `×${c.count}`)),
      ]));
    }

    // 会员特权 + 每日礼包
    if (item.category === 'vip') {
      if (Array.isArray(item.benefits) && item.benefits.length > 0) {
        detail.append(el('div', { class: 'shop-next-detail-section' }, [
          el('div', { class: 'shop-next-detail-section-title' }, '✨ 会员特权'),
          ...item.benefits.map((text) => el('div', { class: 'shop-next-detail-row' }, [el('span', {}, '✓'), el('span', { class: 'shop-next-detail-row-value' }, text)])),
        ]));
      }
      const daily = item.dailyReward;
      if (daily) {
        const rows = [];
        if (daily.starCoins) rows.push(detailRow('💎 星钻', `+${daily.starCoins}/天`));
        if (daily.exp) rows.push(detailRow('📈 经验', `+${daily.exp}/天`));
        (daily.items || []).forEach((it) => rows.push(detailRow(`${it.icon || '📦'} ${it.name || it.id}`, `×${it.count}/天`)));
        if (rows.length) {
          detail.append(el('div', { class: 'shop-next-detail-section' }, [
            el('div', { class: 'shop-next-detail-section-title' }, '📬 每日邮件礼包'),
            ...rows,
          ]));
        }
      }
    }

    // 标签
    if (Array.isArray(item.tags) && item.tags.length > 0) {
      detail.append(el('div', { class: 'shop-next-detail-section' }, [
        el('div', { class: 'shop-next-detail-section-title' }, '🏷️ 标签'),
        el('div', { class: 'shop-next-detail-tags' }, item.tags.map((t) => el('span', { class: 'shop-next-badge' }, t))),
      ]));
    }

    // 信息
    const limit = effectiveLimit(item);
    const infoRows = [
      detailRow('分区', SECTION_META[item.section]?.name || item.section || '-'),
      detailRow('可交易', item.tradable ? '✅ 可交易' : '❌ 不可交易'),
    ];
    if (item.maxStack) infoRows.push(detailRow('最大堆叠', String(item.maxStack)));
    if (item.days) infoRows.push(detailRow('有效期', `${item.days} 天`));
    if (item.expBonus) infoRows.push(detailRow('经验加成', `×${item.expBonus}`));
    if (item.discountPercent) infoRows.push(detailRow('购物折扣', `${(100 - item.discountPercent) / 10} 折`));
    if (limit && limit.max) infoRows.push(detailRow('限购', `${limitText(limit)}（上限 ${limit.max}）`));
    if (item.owned) infoRows.push(detailRow('持有状态', item.section === 'cosmetics' ? '✅ 已拥有' : `背包 ×${item.ownedCount || 0}`));
    detail.append(el('div', { class: 'shop-next-detail-section' }, [
      el('div', { class: 'shop-next-detail-section-title' }, '📊 信息'),
      ...infoRows,
    ]));

    // 底部价格 + 操作
    const info = item.priceInfo || { base: item.price || 0, final: item.price || 0, discountPercent: 0 };
    const actions = [];
    if (item.locked) {
      actions.push(el('button', {
        class: 'shop-next-btn primary',
        onClick: () => { closeDrawer(); switchView('vip'); },
      }, `👑 开通 VIP（${item.lockReason || '会员专享'}）`));
    } else if (item.unlock) {
      if (item.unlockState?.unlocked) {
        actions.push(el('button', {
          class: 'shop-next-btn primary',
          onClick: () => { window.location.hash = '#/wardrobe'; },
        }, '👗 去装扮使用'));
      }
    } else if (item.section === 'cosmetics' && item.owned) {
      actions.push(el('button', {
        class: 'shop-next-btn primary',
        onClick: () => { window.location.hash = '#/wardrobe'; },
      }, '👗 去装扮装备'));
    } else if (info.final > 0 && !isLimitReached(effectiveLimit(item))) {
      actions.push(el('button', {
        class: 'shop-next-btn primary',
        onClick: () => { closeDrawer(); openBuyDialog(item); },
      }, `💎 ${info.final} · 购买`));
    }
    if (item.owned && item.section === 'items' && item.usable) {
      actions.push(el('button', {
        class: 'shop-next-btn',
        onClick: () => { window.location.hash = '#/inventory'; },
      }, '🎒 去背包使用'));
    }

    detail.append(el('div', { class: 'shop-next-detail-foot' }, [
      el('div', { class: 'shop-next-detail-foot-price' }, [
        priceTag(item, { balance: wallet.starCoins }),
        item.owned && item.section !== 'cosmetics'
          ? el('span', { class: 'shop-next-count' }, `背包 ×${item.ownedCount || 0}`)
          : null,
        el('span', { class: 'shop-next-subtitle' }, `余额 💎 ${wallet.starCoins}`),
      ]),
      el('div', { class: 'shop-next-detail-actions' }, actions),
    ]));

    drawerBody.append(detail);
  }

  // ===================== 购买 =====================
  function openBuyDialog(item) {
    const info = item.priceInfo || { base: item.price || 0, final: item.price || 0, discountPercent: 0 };
    const canStack = item.section === 'items' && item.category === 'item';
    const maxQty = Math.min(99, Number(item.maxStack) || 99);
    let qty = 1;

    const qtyInput = canStack
      ? el('input', { type: 'number', class: 'shop-next-input', value: 1, min: 1, max: maxQty, 'aria-label': '购买数量' })
      : null;
    const summaryEl = el('div', { class: 'shop-next-detail-note' });
    const limit = effectiveLimit(item);

    const updateSummary = () => {
      if (canStack && qtyInput) {
        qty = Math.max(1, Math.min(maxQty, Math.round(Number(qtyInput.value)) || 1));
      } else {
        qty = 1;
      }
      const total = info.final * qty;
      const diff = total - wallet.starCoins;
      const remain = limit && limit.max ? ` · 剩余可购 ${Math.max(0, limit.max - (limit.purchased || 0))} 个` : '';
      if (diff > 0) {
        summaryEl.textContent = `💎 单价 ${info.final} × ${qty} = ${total}，当前余额 ${wallet.starCoins}，还差 ${diff} 💎（可通过对局 / 等级奖励 / 邮件获取星钻）${remain}`;
      } else {
        summaryEl.textContent = `💎 单价 ${info.final} × ${qty} = ${total}，当前余额 ${wallet.starCoins}，购买后剩余 ${wallet.starCoins - total}${remain}`;
      }
      return diff;
    };

    const initialDiff = updateSummary();
    if (canStack && qtyInput) {
      qtyInput.addEventListener('input', updateSummary);
    }

    const body = el('div', { class: 'shop-next-buy-modal' }, [
      el('div', { class: 'shop-next-detail-head' }, [
        el('div', { class: 'shop-next-detail-icon' }, item.icon || '🎁'),
        el('div', {}, [
          el('div', { class: 'shop-next-detail-name' }, item.name),
          el('div', { class: 'shop-next-detail-badges' }, [
            info.discountPercent > 0
              ? el('span', { class: 'shop-next-badge shop-next-badge--deal' }, info.discountLabel || `-${info.discountPercent}%`)
              : null,
            limit && limit.max
              ? el('span', { class: 'shop-next-badge' }, limitText(limit))
              : null,
          ]),
        ]),
      ]),
      canStack ? el('div', { class: 'shop-next-buy-row' }, [
        el('label', {}, '购买数量'),
        qtyInput,
      ]) : null,
      summaryEl,
    ]);

    if (initialDiff > 0) {
      modal.show({
        title: `购买 ${item.name}`,
        content: body,
        confirmText: '知道了',
        showCancel: false,
      });
      return;
    }

    modal.show({
      title: `购买 ${item.name}`,
      content: body,
      confirmText: '确认购买',
      showCancel: true,
      onConfirm: () => {
        doBuy(item, qty);
      },
    });
  }

  function patchAfterBuy(itemId, qty, res) {
    const lists = [];
    if (catalog) {
      if (catalog.items) lists.push(catalog.items);
      if (catalog.vipItems) lists.push(catalog.vipItems);
    }
    if (storefront) {
      if (storefront.featured?.items) lists.push(storefront.featured.items);
      if (storefront.dailyDeals?.items) lists.push(storefront.dailyDeals.items);
      if (storefront.flashSale?.items) lists.push(storefront.flashSale.items);
    }
    lists.forEach((list) => list.forEach((it) => {
      if (it.id !== itemId) return;
      if (res.owned) {
        const bucket = Object.keys(res.owned)[0];
        if (bucket) {
          it.owned = (res.owned[bucket] || []).includes(itemId);
          it.ownedCount = it.owned ? 1 : 0;
        }
      }
      if (res.inventoryDelta && res.inventoryDelta.itemId === itemId) {
        it.ownedCount = res.inventoryDelta.count;
        it.owned = it.ownedCount > 0;
      }
      if (it.limit) it.limit.purchased = (it.limit.purchased || 0) + qty;
      if (it.dealLimit) it.dealLimit.purchased = (it.dealLimit.purchased || 0) + qty;
    }));
  }

  async function doBuy(item, qty) {
    if (!userId) { toast.warn('请先登录'); return; }
    try {
      const res = await api.shop.buy(userId, item.id, qty);
      if (!res.success) {
        toast.error(res.message || '购买失败');
        return;
      }
      toast.success(res.message || '购买成功！');
      if (typeof res.balance === 'number') wallet.starCoins = res.balance;
      closeDrawer();
      if (item.category === 'vip') {
        // 会员状态变化：重新拉取数据刷新折扣与横幅
        storefront = null;
        await loadView();
        return;
      }
      patchAfterBuy(item.id, qty, res);
      rerenderCurrent();
    } catch (err) {
      toast.error(err.message || '购买失败');
    }
  }

  // ===================== 启动 =====================
  loadView();

  let offRoute = null;
  let disposed = false;
  function cleanup() {
    if (disposed) return;
    disposed = true;
    viewToken++;
    clearTimers();
    closeDrawer();
    if (offRoute) { offRoute(); offRoute = null; }
    container.innerHTML = '';
  }
  // 路由离开新版商城时清理轮播 / 倒计时 / 抽屉
  offRoute = eventBus.on('route:change', (id) => {
    if (id !== 'shop' && id !== 'shop-next') cleanup();
  });

  return cleanup;
}
