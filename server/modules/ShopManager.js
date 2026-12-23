const fs = require('fs');
const path = require('path');
const appConfig = require('../config');
const dataStore = require('../utils/dataStore');

const SHOP_CONFIG_FILES = ['config.json', 'items.json', 'cosmetics.json', 'packs.json', 'vip.json', 'storefront.json', 'lottery.json'];

class ShopManager {
  constructor() {
    this.operationLogger = null;
    this.dataDir = path.join(__dirname, '../config/shop');
    this.config = null;
    this.items = {};
    this.cosmetics = {};
    this.packs = {};
    this.vip = {};
    this.storefront = null;
    this.lottery = null;
    this.lastModified = {};
    this.lastCheck = 0;
    this.init();
  }

  // 初始化
  init() {
    this.loadAllConfig();
    console.log('[商店] 初始化完成，版本:', this.config.version);
  }

  // 加载所有配置
  loadAllConfig() {
    try {
      SHOP_CONFIG_FILES.forEach(file => {
        const filePath = path.join(this.dataDir, file);
        if (!fs.existsSync(filePath)) return;
        const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));

        if (file === 'config.json') {
          this.config = data;
        } else if (file === 'items.json') {
          this.items = data;
        } else if (file === 'cosmetics.json') {
          this.cosmetics = data;
        } else if (file === 'packs.json') {
          this.packs = data;
        } else if (file === 'vip.json') {
          this.vip = data;
        } else if (file === 'storefront.json') {
          this.storefront = data;
        } else if (file === 'lottery.json') {
          this.lottery = data;
        }

        this.lastModified[file] = fs.statSync(filePath).mtimeMs;
      });
      if (!this.storefront) this.storefront = this.getDefaultStorefront();
    } catch (e) {
      console.error('[商店] 加载配置失败:', e);
      this.config = this.getDefaultConfig();
    }
  }

  // 检查更新（热更新）
  checkUpdate() {
    const now = Date.now();
    const checkInterval = this.config?.hotUpdate?.checkInterval || appConfig.shop.configCheckInterval;

    if (now - this.lastCheck < checkInterval) {
      return false;
    }
    this.lastCheck = now;

    try {
      let hasUpdate = false;

      SHOP_CONFIG_FILES.forEach(file => {
        const filePath = path.join(this.dataDir, file);
        if (!fs.existsSync(filePath)) return;
        const stat = fs.statSync(filePath);

        if (stat.mtimeMs > (this.lastModified[file] || 0)) {
          hasUpdate = true;
        }
      });

      if (hasUpdate) {
        console.log('[商店] 检测到更新，重新加载...');
        const oldVersion = this.config.version;
        this.loadAllConfig();
        console.log(`[商店] 更新完成: ${oldVersion} -> ${this.config.version}`);
        return true;
      }
    } catch (e) {
      console.error('[商店] 检查更新失败:', e);
    }
    return false;
  }

  // 获取商店数据（支持灰度，支持动态价格）
  async getShopData(userId = null, accountManager = null) {
    this.checkUpdate();

    const result = {
      version: this.config.version,
      items: {},
      avatars: {},
      frames: {},
      skins: {},
      backgrounds: {},
      titles: {},
      packs: {},
      vip: {}
    };

    // 查询用户等级，用于动态价格商品的算价
    let userLevel = 1;
    if (userId && accountManager) {
      try {
        const acc = await accountManager._getAccount(userId);
        userLevel = acc?.account?.profile?.level || 1;
      } catch (e) { /* 取默认值 */ }
    }

    // 处理道具（动态价格商品：用当前等级算实时价格）
    // 注意：所有道具（包括 enabled:false 的）都返回基础信息，以便背包中展示已下架但玩家持有的道具
    Object.values(this.items || {}).forEach(item => {
      const canBuy = this.filterItem(item, userId);
      if (canBuy) {
        if (item.dynamic && accountManager) {
          const unitPrice = accountManager.getDynamicPrice(item, userLevel);
          const nextLvExp = accountManager.getExpForLevel(userLevel + 1);
          const maxLevel = accountManager.getMaxLevel();
          const priceTable = [];
          const showLevels = [];
          for (let l = 1; l <= maxLevel; l++) showLevels.push(l);
          for (const l of showLevels) {
            const p = accountManager.getDynamicPrice(item, l);
            const e = accountManager.getExpForLevel(l + 1);
            priceTable.push({ level: l, exp: e, price: p });
          }
          result.items[item.id] = { ...item, price: unitPrice, currentLevel: userLevel, lockedExp: nextLvExp, priceTable, maxLevel };
        } else {
          result.items[item.id] = item;
        }
      } else {
        result.items[item.id] = item;
      }
    });

    // 处理外观
    ['avatars', 'frames', 'skins', 'backgrounds', 'titles'].forEach(category => {
      Object.values(this.cosmetics[category] || {}).forEach(item => {
        if (this.filterItem(item, userId)) {
          result[category][item.id] = item;
        }
      });
    });

    // 处理礼包（包括 enabled:false 的，以便背包显示）
    Object.values(this.packs || {}).forEach(item => {
      result.packs[item.id] = item;
    });

    // 处理会员
    Object.values(this.vip || {}).forEach(item => {
      if (this.filterItem(item, userId)) {
        result.vip[item.id] = item;
      }
    });

    return result;
  }

  // 过滤商品（灰度发布）
  filterItem(item, userId) {
    // 对于enabled: false但名称包含"开发中"或"敬请期待"的占位商品，仍然返回（用于UI显示）
    if (!item.enabled) {
      if (item.name && (item.name.includes('开发中') || item.name.includes('敬请期待'))) {
        return true;
      }
      return false;
    }
    if (!userId) return true;

    if (item.rollout < 100) {
      const userHash = this.getUserHash(userId);
      if (userHash > item.rollout) return false;
    }
    return true;
  }

  // 检查限购（按 itemId 统计，兼容旧记录 reason 回退）
  async checkPurchaseLimit(userId, item, accountManager) {
    const limit = item.purchaseLimit;
    if (!limit || !limit.period || !limit.max) {
      return { allowed: true };
    }

    try {
      const records = await accountManager.getTransactionRecords(userId);
      const transactions = records.transactions || [];
      const periodStart = this._periodStart(limit.period, Date.now());
      if (periodStart == null) return { allowed: true };

      const purchaseCount = this._countItemPurchases(transactions, item, periodStart);

      if (purchaseCount >= limit.max) {
        const periodMap = { monthly: '本月', weekly: '本周', daily: '今日', total: '累计' };
        const periodLabel = periodMap[limit.period] || limit.period;
        return {
          allowed: false,
          message: `${item.name}${periodLabel}限购${limit.max}个，已达到购买上限`
        };
      }

      return { allowed: true };
    } catch (e) {
      console.error('[商店] 限购检查失败:', e.message);
      return { allowed: true };
    }
  }

  // 查找商品
  findItem(itemId) {
    const allItems = [
      ...Object.values(this.items || {}),
      ...Object.values(this.cosmetics.frames || {}),
      ...Object.values(this.cosmetics.avatars || {}),
      ...Object.values(this.cosmetics.skins || {}),
      ...Object.values(this.cosmetics.backgrounds || {}),
      ...Object.values(this.cosmetics.titles || {}),
      ...Object.values(this.packs || {}),
      ...Object.values(this.vip || {})
    ];
    return allItems.find(item => item.id === itemId);
  }

  // VIP折扣（百分比）
  getVipDiscountPercent() {
    return this.config?.vipDiscount || appConfig.shop.vipDiscountPercent; // 默认9折
  }

  // ===================== 新商城：统一算价 / 运营货架 / 目录 / 详情 =====================

  /** 抽奖是否正式开放（服务端开关，客户端仍保留测试模式兜底） */
  isLotteryEnabled() {
    return this.lottery?.enabled === true;
  }

  /** 商品所属分区 */
  getItemSection(item) {
    if (!item) return 'items';
    if (item.category === 'pack') return 'packs';
    if (item.category === 'vip') return 'vip';
    if (['frame', 'avatar', 'skin', 'background', 'title'].includes(item.category)) return 'cosmetics';
    return 'items';
  }

  /** 外观所属 bucket（非外观返回 null） */
  getItemBucket(item) {
    const map = { frame: 'frames', avatar: 'avatars', skin: 'skins', background: 'backgrounds', title: 'titles' };
    return map[item?.category] || null;
  }

  _itemSubCategory(item) {
    if (item.category === 'slot' || item.type === 'permanent') return 'permanent';
    if (String(item.id).startsWith('item_snake')) return 'game';
    if (item.type === 'buff') return 'buffs';
    if (item.type === 'consumable') return 'consumables';
    return 'growth';
  }

  _packSubCategory(item) {
    if (item.vipOnly) return 'vip';
    const price = Number(item.price) || 0;
    if (price < 500) return 'newbie';
    if (price < 2000) return 'growth';
    return 'luxury';
  }

  /** 会员是否可用某件 VIP 限定商品（含档位限制） */
  vipCanUse(item, vip) {
    if (!item?.vipOnly) return true;
    if (!vip?.isActive) return false;
    if (item.vipTier === 'vip_year') return vip.type === 'vip_year';
    if (item.vipTier === 'vip_season') return ['vip_season', 'vip_year'].includes(vip.type);
    return true;
  }

  vipLockReason(item, vip) {
    if (!item?.vipOnly || this.vipCanUse(item, vip)) return null;
    if (item.vipTier === 'vip_year') return '仅限年卡会员';
    if (item.vipTier === 'vip_season') return '仅限季卡及以上会员';
    return 'VIP 专享';
  }

  _hashString(str) {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
      hash = ((hash << 5) - hash) + str.charCodeAt(i);
      hash |= 0;
    }
    return Math.abs(hash) >>> 0;
  }

  _pickNStable(list, n, seed) {
    const arr = list.slice();
    let s = (seed >>> 0) || 1;
    const rand = () => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 4294967296;
    };
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      const tmp = arr[i];
      arr[i] = arr[j];
      arr[j] = tmp;
    }
    return arr.slice(0, Math.max(0, n));
  }

  /** 以配置时区格式化 YYYY-MM-DD（每日特惠种子） */
  _formatDate(now = Date.now()) {
    const tz = appConfig.shop.dailyDealTimeZone || 'Asia/Shanghai';
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit'
      }).formatToParts(new Date(now));
      const get = (type) => parts.find((p) => p.type === type)?.value || '';
      return `${get('year')}-${get('month')}-${get('day')}`;
    } catch (e) {
      const d = new Date(now);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }
  }

  /** 下一个自然日 0 点（按每日特惠时区） */
  _nextDayStart(now = Date.now()) {
    const tz = appConfig.shop.dailyDealTimeZone || 'Asia/Shanghai';
    if (tz === 'Asia/Shanghai') {
      const dateKey = this._formatDate(now);
      return new Date(`${dateKey}T00:00:00+08:00`).getTime() + 24 * 3600 * 1000;
    }
    const d = new Date(now);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
  }

  _periodStart(period, now = Date.now()) {
    const d = new Date(now);
    switch (period) {
      case 'monthly':
        return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
      case 'weekly': {
        const dayOfWeek = d.getDay();
        const diff = d.getDate() - dayOfWeek + (dayOfWeek === 0 ? -6 : 1);
        return new Date(d.getFullYear(), d.getMonth(), diff).getTime();
      }
      case 'daily':
        return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
      case 'total':
        return 0;
      default:
        return null;
    }
  }

  /** 统计某商品周期内购买次数（新记录按 itemId，旧记录回退 reason） */
  _countItemPurchases(transactions, item, periodStart) {
    return (transactions || []).filter(tx => {
      if (tx.type !== 'spend' || tx.timestamp < periodStart) return false;
      if (tx.itemId) return tx.itemId === item.id;
      return Boolean(tx.reason && tx.reason.includes(`购买${item.name}`));
    }).length;
  }

  _countDealPurchases(transactions, itemId, dealKey) {
    return (transactions || []).filter(tx => tx.type === 'spend' && tx.itemId === itemId && tx.dealKey === dealKey).length;
  }

  /** 今日每日特惠（同一天全服稳定一致） */
  getDailyDeals(now = Date.now()) {
    const cfg = this.storefront?.dailyDeals;
    if (!cfg || cfg.enabled === false) return [];
    const dateKey = this._formatDate(now);
    const seed = this._hashString('daily-deal:' + dateKey);
    const pool = (cfg.pool || []).filter(id => {
      const item = this.findItem(id);
      if (!item || item.enabled === false || item.unlock || item.vipOnly) return false;
      return Number(item.price) > 0;
    });
    const picked = this._pickNStable(pool, Number(cfg.count) || 3, seed);
    const discounts = Array.isArray(cfg.discounts) && cfg.discounts.length ? cfg.discounts : [10, 20, 30];
    return picked.map((id, i) => ({
      itemId: id,
      discountPercent: Number(discounts[i % discounts.length]) || 10,
      limitPerUser: Number(cfg.limitPerUser) || 1,
      dateKey,
    }));
  }

  /** 生效中的限时特惠活动 */
  getActiveFlashSales(now = Date.now()) {
    const list = this.storefront?.flashSales || [];
    return list.filter(fs => {
      if (!fs || fs.enabled === false) return false;
      const start = Date.parse(fs.startAt);
      const end = Date.parse(fs.endAt);
      if (Number.isNaN(start) || Number.isNaN(end)) return false;
      return now >= start && now <= end;
    });
  }

  /** 某商品当前可用的最优运营活动（每日特惠 / 限时特惠） */
  _findBestDeal(itemId, now = Date.now()) {
    let best = null;
    const dateKey = this._formatDate(now);
    const daily = this.getDailyDeals(now).find(d => d.itemId === itemId);
    if (daily) {
      best = {
        itemId,
        percent: daily.discountPercent,
        source: 'dailyDeal',
        label: `今日特惠 -${daily.discountPercent}%`,
        dealKey: `daily:${dateKey}`,
        limitPerUser: daily.limitPerUser || 1,
        dateKey,
      };
    }
    this.getActiveFlashSales(now).forEach(fs => {
      if (!(fs.items || []).includes(itemId)) return;
      const p = Number(fs.discountPercent) || 0;
      if (p <= 0) return;
      if (best && best.percent >= p) return;
      best = {
        itemId,
        percent: p,
        source: 'flashSale',
        label: `限时特惠 -${p}%`,
        dealKey: `flash:${fs.id}`,
        limitPerUser: Number(fs.limitPerUser) || 1,
        dateKey,
      };
    });
    return best;
  }

  /** 会员折扣与活动折扣取更优者，不叠加 */
  pickBestDiscount(item, { vip = null, deal = null, base = 0 } = {}) {
    if (item?.category === 'vip' || !(Number(base) > 0)) {
      return { percent: 0, source: null, label: '' };
    }
    const list = [];
    const vipPct = vip?.isActive ? (Number(vip.discountPercent) || 0) : 0;
    if (vipPct > 0) list.push({ percent: vipPct, source: 'vip', label: `VIP -${vipPct}%` });
    if (deal && Number(deal.percent) > 0) {
      list.push({ percent: Number(deal.percent), source: deal.source, label: deal.label || `特惠 -${deal.percent}%` });
    }
    // 折扣相同时优先展示活动特惠（而非 VIP 折扣），便于识别活动货架
    list.sort((a, b) => (b.percent - a.percent) || ((a.source === 'vip' ? 1 : 0) - (b.source === 'vip' ? 1 : 0)));
    return list[0] || { percent: 0, source: null, label: '' };
  }

  /** 统一算价（服务端权威：展示价 = 实付价） */
  computePrice(item, { accountManager = null, userLevel = 1, vip = null, deal = null } = {}) {
    const base = item.dynamic && accountManager
      ? accountManager.getDynamicPrice(item, userLevel)
      : (Number(item.price) || 0);
    const best = this.pickBestDiscount(item, { vip, deal, base });
    const maxPercent = Number(appConfig.shop.maxDiscountPercent ?? 50);
    const percent = Math.max(0, Math.min(best.percent || 0, maxPercent));
    const final = base <= 0 ? 0 : Math.max(1, Math.floor(base * (100 - percent) / 100));
    return {
      base,
      final,
      discountPercent: percent,
      discountSource: percent > 0 ? best.source : null,
      discountLabel: percent > 0 ? (best.label || '') : '',
    };
  }

  /** 汇总用户上下文（等级 / 会员 / 拥有 / 背包 / 交易记录 / 活动） */
  async _buildCtx(userId, accountManager, now = Date.now()) {
    const ctx = {
      userId,
      accountManager,
      now,
      userLevel: 1,
      account: null,
      vip: null,
      owned: {},
      unlocks: {},
      inventory: {},
      starCoins: 0,
      tickets: 0,
      shards: 0,
      transactions: [],
      dealByItem: {},
    };
    if (userId && accountManager) {
      try {
        const account = await accountManager._getAccount(userId);
        ctx.account = account;
        ctx.userLevel = account?.account?.profile?.level || 1;
        ctx.starCoins = account?.currency?.starCoins || 0;
        ctx.tickets = Number(account?.lottery?.tickets) || 0;
        ctx.shards = Number(account?.lottery?.shards) || 0;
      } catch (e) { /* 忽略 */ }
      try {
        const vipRes = await accountManager.getVip(userId);
        ctx.vip = vipRes?.vip || null;
      } catch (e) { ctx.vip = null; }
      try {
        const cosRes = await accountManager.getCosmetics(userId);
        ctx.owned = cosRes?.cosmetics?.owned || {};
        ctx.unlocks = cosRes?.unlocks || {};
      } catch (e) { /* 忽略 */ }
      try {
        const invRes = await accountManager.getInventory(userId);
        ctx.inventory = invRes?.inventory?.items || {};
      } catch (e) { /* 忽略 */ }
      try {
        const rec = await accountManager.getTransactionRecords(userId);
        ctx.transactions = rec?.transactions || [];
      } catch (e) { ctx.transactions = []; }
    }

    const dateKey = this._formatDate(now);
    this.getDailyDeals(now).forEach(d => {
      ctx.dealByItem[d.itemId] = {
        itemId: d.itemId,
        percent: d.discountPercent,
        source: 'dailyDeal',
        label: `今日特惠 -${d.discountPercent}%`,
        dealKey: `daily:${d.dateKey}`,
        limitPerUser: d.limitPerUser || 1,
        dateKey: d.dateKey,
      };
    });
    this.getActiveFlashSales(now).forEach(fs => {
      const p = Number(fs.discountPercent) || 0;
      if (p <= 0) return;
      (fs.items || []).forEach(id => {
        const prev = ctx.dealByItem[id];
        if (prev && prev.percent >= p) return;
        ctx.dealByItem[id] = {
          itemId: id,
          percent: p,
          source: 'flashSale',
          label: `限时特惠 -${p}%`,
          dealKey: `flash:${fs.id}`,
          limitPerUser: Number(fs.limitPerUser) || 1,
          dateKey,
        };
      });
    });
    return ctx;
  }

  _limitInfo(item, ctx) {
    const limit = item.purchaseLimit;
    if (!limit?.period || !limit?.max) return null;
    const start = this._periodStart(limit.period, ctx.now);
    if (start == null) return null;
    return {
      period: limit.period,
      max: limit.max,
      purchased: this._countItemPurchases(ctx.transactions, item, start),
    };
  }

  /** 商品装饰（目录 / 首页 / 详情共用同一算价与状态口径） */
  _decorateItem(item, ctx) {
    const section = this.getItemSection(item);
    const bucket = this.getItemBucket(item);
    const deal = ctx.dealByItem[item.id] || null;
    const priceInfo = this.computePrice(item, {
      accountManager: ctx.accountManager,
      userLevel: ctx.userLevel,
      vip: ctx.vip,
      deal,
    });
    const ownedList = bucket ? (ctx.owned?.[bucket] || []) : [];
    const isCosmetic = Boolean(bucket);
    const ownedCount = isCosmetic
      ? (ownedList.includes(item.id) ? 1 : 0)
      : (Number(ctx.inventory[item.id]) || 0);
    const locked = item.vipOnly === true && !this.vipCanUse(item, ctx.vip);
    const limit = this._limitInfo(item, ctx);
    const dealLimit = deal && deal.limitPerUser > 0
      ? {
        period: 'daily',
        max: deal.limitPerUser,
        purchased: this._countDealPurchases(ctx.transactions, item.id, deal.dealKey),
      }
      : null;

    const subCategory = bucket
      || (section === 'items' ? this._itemSubCategory(item) : section === 'packs' ? this._packSubCategory(item) : null);

    return {
      id: item.id,
      name: item.name,
      description: item.description || '',
      icon: item.icon || '🎁',
      category: item.category,
      subCategory,
      section,
      rarity: item.rarity || 'common',
      enabled: item.enabled !== false,
      vipOnly: item.vipOnly === true,
      vipTier: item.vipTier || null,
      usable: item.usable === true,
      dynamic: item.dynamic === true,
      days: item.days || 0,
      expBonus: item.expBonus || 0,
      discountPercent: item.discountPercent || 0,
      price: priceInfo.final,
      priceInfo,
      owned: ownedCount > 0,
      ownedCount,
      locked,
      lockReason: locked ? this.vipLockReason(item, ctx.vip) : null,
      limit,
      dealLimit,
      deal: deal ? { source: deal.source, discountPercent: deal.percent, label: deal.label } : null,
      tags: Array.isArray(item.tags) ? item.tags : [],
      unlock: item.unlock || null,
      unlockState: item.unlock ? (ctx.unlocks?.[item.id] || null) : null,
      slots: item.slots || 0,
      maxStack: item.maxStack || 0,
      tradable: item.tradable !== false,
      recommend: item.recommend === true,
      savePercent: item.savePercent || 0,
      dailyPrice: item.dailyPrice || 0,
      benefits: Array.isArray(item.benefits) ? item.benefits : [],
      dailyReward: item.dailyReward || null,
      ...(item.dynamic && ctx.accountManager
        ? {
          currentLevel: ctx.userLevel,
          lockedExp: ctx.accountManager.getExpForLevel(ctx.userLevel + 1),
        }
        : {}),
    };
  }

  /** 商业街首页聚合数据 */
  async getStorefront(userId, accountManager) {
    this.checkUpdate();
    const now = Date.now();
    const ctx = await this._buildCtx(userId, accountManager, now);
    const sf = this.storefront || this.getDefaultStorefront();
    const vip = ctx.vip || {};

    const banners = (sf.banners || [])
      .filter(b => b && b.enabled !== false)
      .sort((a, b) => (a.order || 0) - (b.order || 0))
      .map(b => ({
        id: b.id,
        title: b.title || '',
        subtitle: b.subtitle || '',
        icon: b.icon || '🛒',
        tone: b.tone || 'blue',
        action: b.action || { type: 'section', target: 'items' },
      }));

    const flashes = this.getActiveFlashSales(now);
    let flashSale = null;
    if (flashes.length > 0) {
      const fs = flashes[0];
      const items = (fs.items || [])
        .map(id => this.findItem(id))
        .filter(it => it && it.enabled !== false && !it.unlock && !it.vipOnly && this.filterItem(it, userId))
        .map(it => this._decorateItem(it, ctx));
      flashSale = {
        id: fs.id,
        title: fs.title || '限时特惠',
        discountPercent: Number(fs.discountPercent) || 0,
        endsAt: Date.parse(fs.endAt),
        limitPerUser: Number(fs.limitPerUser) || 1,
        items,
      };
    }

    const entries = (sf.entries || [])
      .filter(e => e && e.enabled !== false)
      .sort((a, b) => (a.order || 0) - (b.order || 0))
      .map(e => {
        let badge = '';
        let available = true;
        if (e.section === 'lottery') {
          available = this.isLotteryEnabled();
          badge = available ? '开放中' : '敬请期待';
        } else if (e.section === 'flash') {
          available = Boolean(flashSale);
          badge = flashSale ? `-${flashSale.discountPercent}%` : '暂无';
        }
        return {
          id: e.id,
          name: e.name,
          icon: e.icon || '🏪',
          desc: e.desc || '',
          section: e.section,
          badge,
          available,
        };
      });

    const featuredItems = ((sf.featured?.items) || [])
      .map(id => this.findItem(id))
      .filter(it => it && it.enabled !== false && !it.unlock && this.filterItem(it, userId))
      .map(it => this._decorateItem(it, ctx));

    const dailyDealItems = this.getDailyDeals(now)
      .map(d => {
        const it = this.findItem(d.itemId);
        if (!it) return null;
        return this._decorateItem(it, ctx);
      })
      .filter(Boolean);

    return {
      success: true,
      version: sf.version || '1.0.0',
      wallet: { starCoins: ctx.starCoins, tickets: ctx.tickets, shards: ctx.shards },
      vip: {
        isActive: Boolean(vip.isActive),
        type: vip.type || null,
        remainingDays: vip.remainingDays || 0,
        discountPercent: vip.isActive ? (Number(vip.discountPercent) || 0) : 0,
        expireAt: vip.expireAt || 0,
      },
      lotteryEnabled: this.isLotteryEnabled(),
      banners,
      entries,
      featured: { title: sf.featured?.title || '今日精选', items: featuredItems },
      flashSale,
      dailyDeals: {
        date: this._formatDate(now),
        endsAt: this._nextDayStart(now),
        items: dailyDealItems,
      },
    };
  }

  /** 分区商品目录 */
  async getCatalog(section, userId, accountManager) {
    this.checkUpdate();
    const now = Date.now();
    const ctx = await this._buildCtx(userId, accountManager, now);
    const sec = ['items', 'cosmetics', 'packs', 'vip'].includes(section) ? section : 'items';

    const subDefs = {
      items: [
        { key: 'all', name: '全部', icon: '🧩' },
        { key: 'consumables', name: '消耗品', icon: '📜' },
        { key: 'buffs', name: '增益', icon: '✨' },
        { key: 'game', name: '游戏道具', icon: '🎮' },
        { key: 'growth', name: '成长', icon: '📈' },
        { key: 'permanent', name: '永久', icon: '♾️' },
      ],
      cosmetics: [
        { key: 'all', name: '全部', icon: '🎨' },
        { key: 'avatars', name: '头像', icon: '😀' },
        { key: 'frames', name: '头像框', icon: '⭕' },
        { key: 'skins', name: '皮肤', icon: '🎨' },
        { key: 'backgrounds', name: '背景', icon: '🖼' },
      ],
      packs: [
        { key: 'all', name: '全部', icon: '🎁' },
        { key: 'newbie', name: '新手', icon: '🌱' },
        { key: 'growth', name: '成长', icon: '📈' },
        { key: 'luxury', name: '豪华', icon: '💎' },
        { key: 'vip', name: '会员限定', icon: '👑' },
      ],
      vip: [],
    };

    const raw = [];
    if (sec === 'items') {
      Object.values(this.items || {}).forEach(it => {
        if (it.enabled !== false && it.category !== 'pack' && it.category !== 'vip' && this.filterItem(it, userId)) raw.push(it);
      });
    } else if (sec === 'cosmetics') {
      // 称号（含条件解锁称号）已移出商店，仅在「我的装扮」展示
      ['avatars', 'frames', 'skins', 'backgrounds'].forEach(bucket => {
        Object.values(this.cosmetics?.[bucket] || {}).forEach(it => {
          if (it.enabled !== false && !it.unlock && this.filterItem(it, userId)) raw.push(it);
        });
      });
    } else if (sec === 'packs') {
      Object.values(this.packs || {}).forEach(it => {
        if (it.enabled !== false && this.filterItem(it, userId)) raw.push(it);
      });
    } else if (sec === 'vip') {
      Object.values(this.vip || {}).forEach(it => {
        if (it.enabled !== false && this.filterItem(it, userId)) raw.push(it);
      });
    }

    const result = {
      success: true,
      section: sec,
      subCategories: subDefs[sec] || [],
      items: raw.map(it => this._decorateItem(it, ctx)),
    };

    // 会员阁：附带「会员限定」聚合货架（各分类 vipOnly 商品，含档位锁定态）
    if (sec === 'vip') {
      const vipOnlyRaw = [
        ...Object.values(this.items || {}),
        ...Object.values(this.cosmetics?.avatars || {}),
        ...Object.values(this.cosmetics?.frames || {}),
        ...Object.values(this.cosmetics?.skins || {}),
        ...Object.values(this.cosmetics?.backgrounds || {}),
        ...Object.values(this.packs || {}),
      ].filter(it => it && it.vipOnly === true && it.enabled !== false && !it.unlock && this.filterItem(it, userId));
      result.vipItems = vipOnlyRaw.map(it => this._decorateItem(it, ctx));
    }

    return result;
  }

  /** 商品详情 */
  async getItemDetail(itemId, userId, accountManager) {
    this.checkUpdate();
    const item = this.findItem(itemId);
    if (!item) return { success: false, message: '商品不存在' };

    const now = Date.now();
    const ctx = await this._buildCtx(userId, accountManager, now);
    const decorated = this._decorateItem(item, ctx);
    const detail = { ...item, ...decorated, description: item.description || '' };

    if (item.dynamic && accountManager) {
      const maxLevel = accountManager.getMaxLevel();
      const priceTable = [];
      for (let l = 1; l <= maxLevel; l++) {
        priceTable.push({
          level: l,
          exp: accountManager.getExpForLevel(l + 1),
          price: accountManager.getDynamicPrice(item, l),
        });
      }
      detail.priceTable = priceTable;
      detail.maxLevel = maxLevel;
      detail.currentLevel = ctx.userLevel;
      detail.lockedExp = accountManager.getExpForLevel(ctx.userLevel + 1);
    }

    if (item.content && typeof item.content === 'object') {
      detail.content = item.content;
      detail.contentInfo = Object.entries(item.content).map(([cid, count]) => {
        const ci = this.findItem(cid) || {};
        return {
          id: cid,
          name: ci.name || cid,
          icon: ci.icon || '📦',
          rarity: ci.rarity || 'common',
          count,
        };
      });
    }

    if (item.dailyReward && Array.isArray(item.dailyReward.items) && item.dailyReward.items.length > 0) {
      detail.dailyReward = {
        ...item.dailyReward,
        items: item.dailyReward.items.map(it => {
          const ci = this.findItem(it.id) || {};
          return { ...it, name: ci.name || it.id, icon: ci.icon || '📦' };
        }),
      };
    }

    return { success: true, item: detail };
  }

  // 购买商品（支持批量数量）
  async purchaseItem(userId, itemId, quantity = 1, accountManager) {
    this.checkUpdate();
    const release = await dataStore.acquireLock(`shop:${userId}`);
    try {
      return await this._purchaseItemLocked(userId, itemId, quantity, accountManager);
    } finally {
      release();
    }
  }

  async _purchaseItemLocked(userId, itemId, quantity, accountManager) {
    const item = this.findItem(itemId);
    if (!item) {
      return { success: false, message: '商品不存在' };
    }
    if (!item.enabled) {
      return { success: false, message: '该商品暂未上线' };
    }
    // 条件解锁类商品（如称号）：达成条件后自动免费获得，不支持购买
    if (item.unlock) {
      return { success: false, message: `「${item.name}」需达成条件后免费获得，无法购买` };
    }

    const now = Date.now();
    const ctx = await this._buildCtx(userId, accountManager, now);

    // VIP 限定商品：仅生效中的会员可购买
    if (item.vipOnly) {
      const vip = ctx.vip;
      if (!vip?.isActive) {
        return { success: false, message: '该商品为 VIP 专享，请先开通会员' };
      }
      if (item.vipTier === 'vip_year' && vip.type !== 'vip_year') {
        return { success: false, message: '该商品仅限年卡会员购买' };
      }
      if (item.vipTier === 'vip_season' && !['vip_season', 'vip_year'].includes(vip.type)) {
        return { success: false, message: '该商品仅限季卡及以上会员购买' };
      }
    }

    // 动态价格商品：根据用户当前等级算价
    let lockedExp = 0;
    let currentLv = ctx.userLevel;
    if (item.dynamic) {
      lockedExp = accountManager.getExpForLevel(currentLv + 1);
    }

    const deal = this._findBestDeal(itemId, now);
    const priceInfo = this.computePrice(item, {
      accountManager,
      userLevel: ctx.userLevel,
      vip: ctx.vip,
      deal,
    });
    const unitPrice = priceInfo.base;
    const discount = priceInfo.discountPercent;
    const discountedPrice = priceInfo.final;
    const totalPrice = discountedPrice * quantity;
    const savedAmount = (unitPrice - discountedPrice) * quantity;

    // 检查商品自身限购
    if (item.purchaseLimit) {
      const limitCheck = await this.checkPurchaseLimit(userId, item, accountManager);
      if (!limitCheck.allowed) {
        return { success: false, message: limitCheck.message };
      }
    }
    // 检查活动限购（每日特惠 / 限时特惠）
    if (deal && deal.limitPerUser > 0) {
      const bought = this._countDealPurchases(ctx.transactions, item.id, deal.dealKey);
      if (bought + quantity > deal.limitPerUser) {
        return { success: false, message: `「${item.name}」活动限购 ${deal.limitPerUser} 个，已达上限` };
      }
    }

    const balance = ctx.starCoins;
    if (balance < totalPrice) {
      return { success: false, message: `星钻不足，需要${totalPrice}💎，当前${balance}💎` };
    }

    const meta = {
      itemId: item.id,
      source: 'shop',
      ...(deal ? { dealKey: deal.dealKey, dealDate: deal.dateKey, dealSource: deal.source } : {}),
    };
    const payResult = await accountManager.useCurrency(userId, totalPrice, `购买${item.name}×${quantity}`, meta);
    if (!payResult?.success) {
      return { success: false, message: payResult?.message || '扣费失败' };
    }

    // 给动态价格商品准备 meta（锁定的经验 + 购买时等级）
    const itemMeta = item.dynamic ? { lockedExp, purchasedLevel: currentLv, purchasedAt: Date.now() } : null;
    for (let i = 0; i < quantity; i++) {
      await this.deliverItem(userId, item, accountManager, itemMeta);
    }

    // 记录操作日志
    if (this.operationLogger) {
      const account = await accountManager.getAccount(userId);
      const username = account?.account?.nickname || account?.account?.username || '';
      this.operationLogger.getItemPurchase(userId, username, item.id, item.name, quantity, totalPrice, { discount, unitPrice });
    }

    // 购买后快照：余额 / 拥有 / 背包变化（供新版商城原地更新）
    const bucket = this.getItemBucket(item);
    let owned = null;
    if (bucket) {
      try {
        const after = await accountManager._getAccount(userId);
        owned = { [bucket]: after?.cosmetics?.owned?.[bucket] || [] };
      } catch (e) { owned = null; }
    }
    let inventoryDelta = null;
    if (['item', 'pack', 'slot'].includes(item.category)) {
      try {
        const invAfter = await accountManager.getInventory(userId);
        inventoryDelta = { itemId: item.id, count: invAfter?.inventory?.items?.[item.id] || 0 };
      } catch (e) { inventoryDelta = null; }
    }

    return {
      success: true,
      message: discount > 0
        ? `购买成功！${priceInfo.discountLabel} 省${savedAmount}💎，实付${totalPrice}💎`
        : `购买成功 ×${quantity}，共${totalPrice}💎`,
      item,
      quantity,
      unitPrice,
      totalPrice,
      discount,
      priceInfo,
      balance: payResult.balance,
      owned,
      inventoryDelta,
    };
  }

  // 发放商品
  async deliverItem(userId, item, accountManager, meta = null) {
    switch (item.category) {
      case 'item':
        await accountManager.addItem(userId, item.id, 1, meta, this);
        break;
      case 'frame':
      case 'avatar':
      case 'skin':
      case 'background':
      case 'title':
        await accountManager.addCosmetic(userId, item.category, item.id);
        break;
      case 'pack':
        await accountManager.addItem(userId, item.id, 1);
        break;
      case 'vip':
        await accountManager.addVip(userId, item.days, item.expBonus);
        break;
      case 'slot':
        await accountManager.addAvatarSlots(userId, item.slots || 1);
        break;
    }
  }

  // 开启礼包
  async openPack(userId, packId, accountManager) {
    const pack = this.findItem(packId);
    if (!pack || pack.category !== 'pack') {
      return { success: false, message: '礼包不存在' };
    }

    const rewards = [];
    for (const [contentId, count] of Object.entries(pack.content || {})) {
      const contentItem = this.findItem(contentId);
      if (contentItem) {
        for (let i = 0; i < count; i++) {
          await this.deliverItem(userId, contentItem, accountManager);
        }
        rewards.push({ id: contentId, name: contentItem.name, icon: contentItem.icon, count });
      }
    }

    // 记录操作日志
    if (this.operationLogger) {
      const account = await accountManager.getAccount(userId);
      const username = account?.account?.nickname || account?.account?.username || '';
      this.operationLogger.getPackOpen(userId, username, pack.id, pack.name, rewards);
    }

    return { success: true, rewards, message: `开启${pack.name}成功！` };
  }

  // 用户灰度哈希
  getUserHash(userId) {
    let hash = 0;
    for (let i = 0; i < userId.length; i++) {
      hash = ((hash << 5) - hash) + userId.charCodeAt(i);
      hash |= 0;
    }
    return Math.abs(hash % appConfig.shop.userGrayMod) + 1;
  }

  // 默认配置
  getDefaultConfig() {
    return {
      version: '1.0.0',
      hotUpdate: { enabled: true, checkInterval: appConfig.shop.defaultHotUpdateInterval }
    };
  }

  getDefaultStorefront() {
    return {
      version: '1.0.0',
      banners: [],
      entries: [],
      featured: { title: '今日精选', items: [] },
      dailyDeals: { enabled: false, count: 0, discounts: [], limitPerUser: 1, pool: [] },
      flashSales: [],
    };
  }
}

module.exports = ShopManager;
