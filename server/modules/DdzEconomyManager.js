/**
 * 斗地主独立微缩经济系统（筹码）
 *
 * 完全独立于站点金币 / 经验：单独集合 ddzEconomy → data/ddz_economy/<accountId>.json
 * 规则（微缩版）：
 * - 初始赠送 1000 筹码
 * - 每日可领取 200 筹码
 * - 每局底注 10 筹码，按最终倍数（叫分 × 炸弹/王炸 × 春天/反春）结算，倍数上限 32
 * - 地主输赢为 2 倍底注，农民为 1 倍；扣筹码不会扣成负数
 * - 救济：筹码低于 50 时，每天自动补到 200（至少入场无忧）
 */
const logger = require('../utils/logger');
const dataStore = require('../utils/dataStore');

const COLLECTION = 'ddzEconomy';
const INITIAL_BEANS = 1000;
const DAILY_BONUS = 200;
const BASE_STAKE = 10;
const MAX_MULTIPLIER = 32;
const BANKRUPT_LINE = 50;
const BANKRUPT_TARGET = 200;

function todayKey(now = Date.now()) {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

class DdzEconomyManager {
  constructor() {
    this.cache = new Map();      // accountId -> wallet
    this.loading = new Map();    // accountId -> Promise
  }

  createDefaultWallet(accountId, now = Date.now()) {
    return {
      accountId,
      beans: INITIAL_BEANS,
      games: 0,
      wins: 0,
      losses: 0,
      streak: 0,
      bestStreak: 0,
      totalWon: 0,
      totalLost: 0,
      biggestWin: 0,
      lastDailyClaim: '',
      lastSubsidy: '',
      createdAt: now,
      updatedAt: now,
    };
  }

  /** 加载钱包到内存（只加载一次；不存在则按初始钱包初始化） */
  async preload(accountId) {
    if (!accountId) return null;
    if (this.cache.has(accountId)) return this.cache.get(accountId);
    if (this.loading.has(accountId)) return this.loading.get(accountId);

    const task = (async () => {
      let wallet = null;
      try {
        wallet = await dataStore.readOne(COLLECTION, accountId);
      } catch (err) {
        logger.warn?.('读取斗地主钱包失败', { accountId, error: err.message });
      }
      const base = this.createDefaultWallet(accountId);
      wallet = wallet && typeof wallet === 'object'
        ? { ...base, ...wallet, accountId, beans: Math.max(0, Number(wallet.beans) || 0) }
        : base;
      this.cache.set(accountId, wallet);
      return wallet;
    })();

    this.loading.set(accountId, task);
    try {
      return await task;
    } finally {
      this.loading.delete(accountId);
    }
  }

  /** 同步获取内存钱包（未加载则返回初始钱包、不落盘，等待 preload 覆盖） */
  getWallet(accountId) {
    if (!accountId) return null;
    return this.cache.get(accountId) || this.createDefaultWallet(accountId);
  }

  getCachedBeans(accountId) {
    if (!accountId) return null;
    const w = this.cache.get(accountId);
    return w ? w.beans : INITIAL_BEANS;
  }

  /** 对外快照（用于前端展示） */
  getSnapshot(accountId) {
    if (!accountId) return null;
    const w = this.getWallet(accountId);
    const today = todayKey();
    return {
      beans: w.beans,
      games: w.games,
      wins: w.wins,
      losses: w.losses,
      streak: w.streak,
      bestStreak: w.bestStreak,
      totalWon: w.totalWon,
      totalLost: w.totalLost,
      biggestWin: w.biggestWin,
      baseStake: BASE_STAKE,
      maxMultiplier: MAX_MULTIPLIER,
      dailyBonus: DAILY_BONUS,
      dailyAvailable: w.lastDailyClaim !== today,
      bankruptLine: BANKRUPT_LINE,
      bankruptTarget: BANKRUPT_TARGET,
    };
  }

  async save(wallet) {
    if (!wallet?.accountId) return;
    wallet.updatedAt = Date.now();
    const ok = await dataStore.writeOne(COLLECTION, wallet.accountId, wallet);
    if (!ok) {
      logger.warn?.('写入斗地主钱包失败', { accountId: wallet.accountId });
    }
  }

  /** 领取每日筹码 */
  async claimDaily(accountId) {
    if (!accountId) return { success: false, message: '未登录' };
    const wallet = await this.preload(accountId);
    const today = todayKey();
    if (wallet.lastDailyClaim === today) {
      return { success: false, message: '今天的筹码已经领过了', wallet: this.getSnapshot(accountId) };
    }
    wallet.lastDailyClaim = today;
    wallet.beans += DAILY_BONUS;
    await this.save(wallet);
    logger.info?.('斗地主每日筹码领取', { accountId, amount: DAILY_BONUS, beans: wallet.beans });
    return { success: true, amount: DAILY_BONUS, message: `领取成功 +${DAILY_BONUS} 筹码`, wallet: this.getSnapshot(accountId) };
  }

  /**
   * 救济补助：筹码不足入场线时，每天自动补到 BANKRUPT_TARGET。
   * @returns {{amount:number, beans:number}|null}
   */
  ensureSubsidy(accountId) {
    if (!accountId) return null;
    const wallet = this.cache.get(accountId);
    if (!wallet) return null;
    const today = todayKey();
    if (wallet.beans >= BANKRUPT_LINE || wallet.lastSubsidy === today) return null;
    const amount = Math.max(0, BANKRUPT_TARGET - wallet.beans);
    if (amount <= 0) return null;
    wallet.lastSubsidy = today;
    wallet.beans += amount;
    this.save(wallet).catch(() => {});
    logger.info?.('斗地主救济补助发放', { accountId, amount, beans: wallet.beans });
    return { amount, beans: wallet.beans };
  }

  /**
   * 对局结算：同步更新内存钱包并异步落盘。
   * @returns {Object<string, {beansBefore:number, delta:number, beansAfter:number, unit:number, baseStake:number, multiplier:number, rawMultiplier:number, capped:boolean}>}
   */
  settleRoom(room) {
    const results = {};
    if (!room) return results;
    const rawMultiplier = Math.max(1, Number(room.multiplier) || 1);
    const multiplier = Math.min(rawMultiplier, MAX_MULTIPLIER);
    const unit = BASE_STAKE * multiplier;
    const now = Date.now();

    room.seats.forEach((seat, index) => {
      if (!seat || seat.isAI || !seat.accountId) return;
      const wallet = this.getWallet(seat.accountId);
      const isLandlord = index === room.landlordSeat;
      const win = isLandlord === room.landlordWin;
      const before = wallet.beans;
      let delta = win ? (isLandlord ? unit * 2 : unit) : -(isLandlord ? unit * 2 : unit);
      if (delta < 0) delta = -Math.min(-delta, before);

      wallet.beans = Math.max(0, before + delta);
      wallet.games += 1;
      if (win) {
        wallet.wins += 1;
        wallet.streak += 1;
        wallet.bestStreak = Math.max(wallet.bestStreak || 0, wallet.streak);
        wallet.totalWon += delta;
        wallet.biggestWin = Math.max(wallet.biggestWin || 0, delta);
      } else {
        wallet.losses += 1;
        wallet.streak = 0;
        wallet.totalLost += -delta;
      }
      wallet.updatedAt = now;

      results[seat.accountId] = {
        beansBefore: before,
        delta,
        beansAfter: wallet.beans,
        unit,
        baseStake: BASE_STAKE,
        multiplier,
        rawMultiplier,
        capped: rawMultiplier > MAX_MULTIPLIER,
      };

      this.save(wallet).catch(() => {});
    });

    return results;
  }
}

module.exports = new DdzEconomyManager();
