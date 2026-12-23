/**
 * 抽奖屋（#/lottery，新版独立页面）
 * 从旧版商城抽奖视图拆出：抽奖 / 碎片兑换 / 抽奖记录 三页签与结果弹窗保留。
 * 开关：服务端 lottery.json enabled（测试模式 isTestMode() 作为开发兜底）。
 */
import { api } from '../../core/api.js';
import { el } from '../../utils/dom.js';
import { toast } from '../../components/toast.js';
import { modal } from '../../components/modal.js';
import { applyGlobalAppearance } from '../../utils/cosmetics.js';
import { eventBus } from '../../core/eventBus.js';
import { isTestMode } from '../../utils/features.js';
import { startLotteryTour } from '../../components/onboarding.js';
import {
  currentUserId, rarityLabel, rarityColor, RARITY_ORDER,
} from '../../utils/shopCatalog.js';

/**
 * 渲染抽奖屋
 * @param {HTMLElement} container
 * @returns {Function} cleanup
 */
export function renderLottery(container) {
  const userId = currentUserId();
  let info = null;
  let lotteryTab = 'draw';
  let cosmeticConfig = null;

  const root = el('div', { class: 'shop-next-shell shop-next-lottery' });
  const headerEl = el('div', { class: 'shop-next-header' });
  const assetEl = el('div', { class: 'shop-next-asset-bar' });
  const bodyEl = el('div', { class: 'shop-next-lottery-body' });

  root.append(headerEl, assetEl, bodyEl);
  container.innerHTML = '';
  container.append(root);
  bodyEl.append(el('div', { class: 'shop-next-empty' }, '⏳ 加载中...'));

  function renderHeader() {
    headerEl.innerHTML = '';
    headerEl.append(
      el('h2', { class: 'shop-next-title' }, '🎰 抽奖屋'),
      el('div', { class: 'shop-next-header-actions' }, [
        el('button', { class: 'shop-next-btn', onClick: () => { window.location.hash = '#/shop-next'; } }, '← 返回商城'),
        el('button', { class: 'shop-next-btn', onClick: () => { window.location.hash = '#/inventory'; } }, '🎒 背包'),
        el('button', { class: 'shop-next-btn', onClick: () => { window.location.hash = '#/wardrobe'; } }, '👗 装扮'),
      ]),
    );
  }

  function renderAssets() {
    assetEl.innerHTML = '';
    if (!info) return;
    const tickets = Number(info.tickets) || 0;
    const shards = Number(info.shards) || 0;
    const starCoins = typeof info.balance === 'number' ? info.balance : 0;
    assetEl.append(
      el('span', { class: 'shop-next-asset' }, `💎 ${starCoins}`),
      el('span', { class: 'shop-next-asset' }, `🎫 ${tickets}`),
      el('span', { class: 'shop-next-asset' }, `🧩 ${shards}`),
    );
  }

  async function load() {
    if (!userId) {
      renderHeader();
      bodyEl.innerHTML = '';
      bodyEl.append(el('div', { class: 'shop-next-empty' }, '请先登录'));
      return;
    }
    try {
      const [lotteryRes, cfgRes] = await Promise.all([
        api.shop.getLotteryInfo(userId),
        api.shop.getCosmeticsConfig().catch(() => null),
      ]);
      info = lotteryRes;
      if (cfgRes?.cosmetics) cosmeticConfig = cfgRes.cosmetics;
    } catch (err) {
      info = null;
    }
    renderHeader();
    renderAssets();
    renderBody();
    startLotteryTour();
  }

  async function refreshCosmetics() {
    if (!cosmeticConfig) return;
    try {
      const cosRes = await api.shop.getCosmetics(userId);
      if (cosRes?.cosmetics) applyGlobalAppearance(cosRes.cosmetics, cosmeticConfig);
    } catch (err) { /* 忽略 */ }
  }

  function renderBody() {
    bodyEl.innerHTML = '';
    if (!info || info.success === false) {
      bodyEl.append(el('div', { class: 'shop-next-panel' },
        el('div', { class: 'shop-next-empty' }, [
          el('span', { class: 'shop-next-empty-icon' }, '🎰'),
          el('div', {}, '抽奖暂不可用，请稍后再试'),
        ])));
      return;
    }
    if (info.enabled === false && !isTestMode()) {
      bodyEl.append(el('div', { class: 'shop-next-panel' }, [
        el('div', { class: 'shop-next-empty' }, [
          el('span', { class: 'shop-next-empty-icon' }, '🎰'),
          el('div', {}, '抽奖屋即将开放，敬请期待'),
        ]),
        el('div', { style: 'text-align:center;' }, [
          el('button', { class: 'shop-next-btn', onClick: () => { window.location.hash = '#/shop-next'; } }, '← 返回商城'),
        ]),
      ]));
      return;
    }

    const pityTarget = Number(info.pity?.epic) || 80;
    const pityCurrent = Math.min(Number(info.pity?.current) || 0, pityTarget);
    const categoryWeights = info.categoryWeights || {};
    const shardAmounts = info.shardAmounts || [];
    const duplicateShards = info.duplicateShards || {};
    const exchangeCost = info.exchangeCost || {};
    const cost = info.cost || { single: 1, ten: 10 };
    const ticketPrice = info.ticketPrice || { single: 60, ten: 540 };
    const tickets = Number(info.tickets) || 0;
    const starCoins = typeof info.balance === 'number' ? info.balance : 0;

    const stat = (label, value, hint) => el('div', { class: 'shop-next-lottery-stat' }, [
      el('div', { class: 'shop-next-lottery-stat-label' }, label),
      el('div', { class: 'shop-next-lottery-stat-value' }, value),
      hint ? el('div', { class: 'shop-next-lottery-stat-hint' }, hint) : null,
    ]);

    const hero = el('div', { class: 'shop-next-lottery-hero' }, [
      el('div', { class: 'shop-next-lottery-hero-icon' }, '🎰'),
      el('div', {}, [
        el('div', { class: 'shop-next-lottery-hero-title' }, '星钻抽奖'),
        el('div', { class: 'shop-next-lottery-hero-desc' }, '用星钻兑换抽奖券后抽取：外观碎片、消耗道具、限定称号与外观，重复自动转为碎片'),
      ]),
    ]);

    const stats = el('div', { class: 'shop-next-lottery-stats' }, [
      stat('🎫 抽奖券', String(tickets), '抽奖只消耗票券'),
      stat('🧩 外观碎片', String(info.shards ?? 0), '重复外观自动转化'),
      stat('🎯 史诗保底', `${pityCurrent}/${pityTarget}`, `每 ${pityTarget} 抽必出史诗+`),
    ]);

    const pityBar = el('div', { class: 'shop-next-lottery-pity' }, [
      el('div', { class: 'shop-next-lottery-pity-text' }, `距离史诗保底还需 ${Math.max(0, pityTarget - pityCurrent)} 抽`),
      el('div', { class: 'shop-next-lottery-pity-track' },
        el('div', { class: 'shop-next-lottery-pity-fill', style: `width:${Math.min(100, (pityCurrent / pityTarget) * 100)}%;` })),
    ]);

    const actions = el('div', { class: 'shop-next-lottery-actions' }, [
      el('button', {
        class: 'shop-next-btn primary shop-next-lottery-draw-btn',
        disabled: tickets < cost.single,
        onClick: () => drawLottery(1),
      }, [
        el('span', { class: 'shop-next-lottery-draw-title' }, '🎲 单抽'),
        el('span', { class: 'shop-next-lottery-draw-cost' }, `🎫 ${cost.single} 张`),
      ]),
      el('button', {
        class: 'shop-next-btn primary shop-next-lottery-draw-btn ten',
        disabled: tickets < cost.ten,
        onClick: () => drawLottery(10),
      }, [
        el('span', { class: 'shop-next-lottery-draw-title' }, '🎁 十连抽'),
        el('span', { class: 'shop-next-lottery-draw-cost' }, `🎫 ${cost.ten} 张 · 必出非碎片`),
      ]),
    ]);

    const ticketBar = el('div', { class: 'shop-next-lottery-ticket-bar' }, [
      el('div', {}, [
        el('div', { class: 'shop-next-lottery-ticket-title' }, '🎫 兑换抽奖券'),
        el('div', { class: 'shop-next-subtitle' }, `当前 ${tickets} 张 · 抽奖只消耗票券`),
      ]),
      el('div', { class: 'shop-next-lottery-ticket-actions' }, [
        el('button', {
          class: 'shop-next-btn',
          disabled: starCoins < ticketPrice.single,
          onClick: () => buyLotteryTickets(1),
        }, `💎 ${ticketPrice.single} → 1 张`),
        el('button', {
          class: 'shop-next-btn primary',
          disabled: starCoins < ticketPrice.ten,
          onClick: () => buyLotteryTickets(10),
        }, `💎 ${ticketPrice.ten} → 10 张`),
      ]),
    ]);

    const categoryRows = [
      ['🧩 外观碎片', categoryWeights.shards, '重复外观/称号自动转碎片'],
      ['🎁 消耗道具', categoryWeights.item, '直接进入背包'],
      ['🏷 限定称号', categoryWeights.title, '抽奖限定，不可购买'],
      ['✨ 外观', categoryWeights.cosmetic, '头像 / 头像框 / 皮肤 / 背景'],
    ].map(([label, weight, hint]) => el('div', { class: 'shop-next-lottery-prob-row' }, [
      el('span', {}, label),
      el('span', { class: 'shop-next-lottery-prob-rate' }, `${weight || 0}%`),
      el('span', { class: 'shop-next-subtitle' }, hint),
    ]));

    const shardTiers = el('div', { class: 'shop-next-lottery-shard-tiers' }, [
      el('span', { class: 'shop-next-subtitle' }, '碎片档位'),
      ...shardAmounts.map((a) => el('span', { class: 'shop-next-lottery-shard-tier' }, `🧩 ${a.amount} · ${a.weight}%`)),
    ]);

    const probability = el('div', { class: 'shop-next-panel shop-next-lottery-panel' }, [
      el('div', { class: 'shop-next-lottery-section-title' }, '📊 概率公示'),
      el('div', { class: 'shop-next-lottery-prob-grid' }, categoryRows),
      shardTiers,
      el('div', { class: 'shop-next-lottery-note' },
        `· 重复外观 / 称号转化为碎片：${RARITY_ORDER.map((r) => `${rarityLabel(r)} ${duplicateShards[r] || 0}`).join(' / ')}`),
      el('div', { class: 'shop-next-lottery-note' },
        `· 十连必出 1 件非碎片奖励；每 ${pityTarget} 抽必出史诗及以上外观（计数跨抽继承）`),
      el('div', { class: 'shop-next-lottery-note' },
        '· 抽奖结果由服务端生成，概率、保底与扣券均在服务端结算'),
    ]);

    const contents = {
      draw: [el('div', { class: 'shop-next-panel shop-next-lottery-panel main' }, [hero, stats, pityBar, actions, ticketBar]), probability],
      exchange: renderExchange(exchangeCost),
      records: renderRecords(),
    };
    const tabDefs = [
      ['draw', '🎰 抽奖'],
      ['exchange', '🧩 碎片兑换'],
      ['records', '📜 抽奖记录'],
    ];
    const currentTab = contents[lotteryTab] ? lotteryTab : 'draw';

    bodyEl.append(el('div', { class: 'shop-next-chips shop-next-lottery-tabs' }, tabDefs.map(([key, label]) => el('button', {
      class: 'shop-next-chip' + (key === currentTab ? ' active' : ''),
      onClick: () => { lotteryTab = key; renderBody(); },
    }, label))));
    bodyEl.append(el('div', { class: 'shop-next-lottery-tab-body' }, contents[currentTab]));
  }

  /** 碎片兑换区（按外观类别分组） */
  function renderExchange(exchangeCost) {
    const pool = info?.pool || [];
    const shards = Number(info?.shards) || 0;
    const groups = [
      ['frame', '⭕ 头像框'],
      ['avatar', '😀 头像'],
      ['skin', '🎨 皮肤'],
      ['background', '🖼 背景'],
    ];

    const card = (item) => {
      const cost = exchangeCost[item.rarity] || 0;
      return el('div', {
        class: 'shop-next-lottery-exchange-card' + (item.owned ? ' owned' : ''),
        style: `border-top-color:${rarityColor(item.rarity)};`,
      }, [
        el('div', { class: 'shop-next-lottery-exchange-icon' }, item.icon || '🎁'),
        el('div', { class: 'shop-next-lottery-exchange-name' }, item.name),
        el('div', { class: 'shop-next-rarity', style: `color:${rarityColor(item.rarity)};` }, rarityLabel(item.rarity)),
        item.owned
          ? el('div', { class: 'shop-next-badge shop-next-badge--owned' }, '✅ 已拥有')
          : el('button', {
            class: 'shop-next-btn shop-next-btn--sm',
            disabled: shards < cost,
            onClick: () => exchangeLottery(item),
          }, `🧩 ${cost}`),
      ]);
    };

    const sections = groups.map(([key, label]) => {
      const items = pool
        .filter((item) => item.category === key)
        .sort((a, b) => {
          const rank = RARITY_ORDER.indexOf(b.rarity) - RARITY_ORDER.indexOf(a.rarity);
          return rank !== 0 ? rank : String(a.name).localeCompare(String(b.name), 'zh');
        });
      if (!items.length) return null;
      return el('div', { class: 'shop-next-lottery-exchange-group' }, [
        el('div', { class: 'shop-next-lottery-exchange-group-title' }, `${label} · ${items.length} 件`),
        el('div', { class: 'shop-next-lottery-exchange-grid' }, items.map(card)),
      ]);
    }).filter(Boolean);

    return el('div', { class: 'shop-next-panel shop-next-lottery-panel' }, [
      el('div', { class: 'shop-next-lottery-section-title' }, '🧩 碎片兑换'),
      el('div', { class: 'shop-next-subtitle', style: 'margin-bottom:10px;' }, '用重复外观转化的碎片指定兑换奖池外观'),
      sections.length
        ? el('div', {}, sections)
        : el('div', { class: 'shop-next-empty' }, '暂无可兑换外观'),
    ]);
  }

  /** 最近抽奖记录 */
  function renderRecords() {
    const records = info?.records || [];
    const list = records.slice(0, 10).map((rec) => el('div', { class: 'shop-next-lottery-record' }, [
      el('div', { class: 'shop-next-lottery-record-head' }, [
        el('span', {}, `${new Date(rec.at).toLocaleString('zh-CN', { hour12: false })} · ${rec.count} 抽`),
        el('span', { class: 'shop-next-lottery-record-cost' }, `-${rec.cost}${rec.unit === 'ticket' ? '🎫' : '💎'}`),
      ]),
      el('div', { class: 'shop-next-lottery-record-items' },
        summarizeResults(rec.results).map((r) => el('span', {
          class: 'shop-next-lottery-record-item',
          style: `color:${rarityColor(r.rarity)};`,
        }, recordText(r)))),
    ]));

    return el('div', { class: 'shop-next-panel shop-next-lottery-panel' }, [
      el('div', { class: 'shop-next-lottery-section-title' }, '📜 抽奖记录'),
      list.length
        ? el('div', { class: 'shop-next-lottery-records' }, list)
        : el('div', { class: 'shop-next-empty' }, '暂无抽奖记录'),
    ]);
  }

  // 十连/多次抽奖结果聚合：碎片合计、道具按 id 合并，外观与称号单独展示
  function summarizeResults(results) {
    let shardTotal = 0;
    let shardCount = 0;
    const items = new Map();
    const others = [];

    (results || []).forEach((r) => {
      const type = r.type || 'cosmetic';
      if (type === 'shard') {
        shardTotal += Number(r.amount) || 0;
        shardCount += 1;
        return;
      }
      if (type === 'item') {
        const cur = items.get(r.id) || { ...r, type: 'item', quantity: 0, count: 0 };
        cur.quantity += Number(r.quantity) || 1;
        cur.count += 1;
        items.set(r.id, cur);
        return;
      }
      others.push({ ...r, type });
    });

    const summary = [];
    if (shardTotal > 0) {
      summary.push({ type: 'shard', name: '外观碎片', icon: '🧩', amount: shardTotal, count: shardCount, rarity: 'rare' });
    }
    summary.push(...items.values());
    summary.push(...others);
    return summary;
  }

  function resultIcon(r) {
    return r.type === 'shard' ? '🧩' : (r.icon || '🎁');
  }

  function resultTitle(r) {
    if (r.type === 'shard') return `外观碎片 ×${r.amount}`;
    if (r.type === 'item') return `${r.name} ×${r.quantity || 1}`;
    return r.name;
  }

  function resultTag(r) {
    if (r.type === 'shard') return r.count > 1 ? `共 ${r.count} 次 · 已入账` : '碎片 · 已入账';
    if (r.type === 'item') return `道具 ×${r.quantity || 1} · 已入背包`;
    if (r.type === 'title') return r.duplicate ? `重复称号 · +${r.shards}🧩` : '限定称号 · 新获得';
    return r.duplicate ? `重复外观 · +${r.shards}🧩` : `${rarityLabel(r.rarity)} · 新外观`;
  }

  function recordText(r) {
    if (r.type === 'shard') return `🧩 ×${r.amount}`;
    if (r.type === 'item') return `${r.icon || '🎁'} ${r.name}×${r.quantity || 1}`;
    return `${r.icon || '🎁'} ${r.name}${r.duplicate ? `（+${r.shards}🧩）` : ''}`;
  }

  async function buyLotteryTickets(count) {
    if (!userId) { toast.warn('请先登录'); return; }
    try {
      const res = await api.shop.buyLotteryTickets(userId, count);
      if (!res.success) { toast.error(res.message || '兑换失败'); return; }
      toast.success(res.message || '兑换成功');
      await load();
    } catch (err) {
      toast.error(err.message || '兑换失败');
    }
  }

  async function drawLottery(count) {
    if (!userId) { toast.warn('请先登录'); return; }
    const need = count === 10 ? (Number(info?.cost?.ten) || 10) : (Number(info?.cost?.single) || 1);
    if ((Number(info?.tickets) || 0) < need) {
      toast.warn(`抽奖券不足，需要 ${need} 张，请先兑换`);
      return;
    }
    try {
      const res = await api.shop.drawLottery(userId, count);
      if (!res.success) { toast.error(res.message || '抽奖失败'); return; }
      showResult(res);
      await Promise.all([load(), refreshCosmetics()]);
    } catch (err) {
      toast.error(err.message || '抽奖失败');
    }
  }

  function showResult(res) {
    const pityTarget = Number(info?.pity?.epic) || 80;
    const cards = summarizeResults(res.results).map((r) => el('div', {
      class: 'shop-next-lottery-result-card' + (r.duplicate ? ' duplicate' : ''),
      style: `border-color:${rarityColor(r.rarity)};`,
    }, [
      el('div', { class: 'shop-next-lottery-result-icon' }, resultIcon(r)),
      el('div', { class: 'shop-next-lottery-result-name', style: `color:${rarityColor(r.rarity)};` }, resultTitle(r)),
      el('div', { class: 'shop-next-lottery-result-tag' }, resultTag(r)),
    ]));

    modal.show({
      title: `🎰 抽奖结果（${res.results?.length || 0} 抽）`,
      content: el('div', {}, [
        el('div', { class: 'shop-next-lottery-result-grid' }, cards),
        el('div', { class: 'shop-next-lottery-result-foot' },
          `🎫 剩余 ${res.tickets} 张 · 💎 余额 ${res.balance} · 🧩 碎片 ${res.shards} · 史诗保底 ${res.pityEpic}/${pityTarget}`),
      ]),
      confirmText: '知道了',
      showCancel: false,
    });
  }

  function exchangeLottery(item) {
    const cost = Number(info?.exchangeCost?.[item.rarity]) || 0;
    const shards = Number(info?.shards) || 0;
    if (cost <= 0) { toast.warn('该外观暂不可兑换'); return; }
    if (shards < cost) { toast.warn(`外观碎片不足，需要 ${cost} 个，当前 ${shards} 个`); return; }
    modal.show({
      title: '碎片兑换',
      content: `确定用 ${cost} 个外观碎片兑换「${item.icon || '🎁'} ${item.name}」吗？\n\n当前碎片：${shards} → ${shards - cost}`,
      confirmText: '确认兑换',
      showCancel: true,
      onConfirm: async () => {
        try {
          const res = await api.shop.exchangeLottery(userId, item.id);
          if (!res.success) { toast.error(res.message || '兑换失败'); return; }
          toast.success(res.message || '兑换成功！');
          await Promise.all([load(), refreshCosmetics()]);
        } catch (err) {
          toast.error(err.message || '兑换失败');
        }
      },
    });
  }

  load();

  let offRoute = null;
  let disposed = false;
  function cleanup() {
    if (disposed) return;
    disposed = true;
    if (offRoute) { offRoute(); offRoute = null; }
    container.innerHTML = '';
  }
  offRoute = eventBus.on('route:change', (id) => {
    if (id !== 'lottery') cleanup();
  });

  return cleanup;
}
