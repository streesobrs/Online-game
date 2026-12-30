/**
 * 通用 AI 在线学习核心（纯计算，主线程 / AI Worker 共用）
 *
 * 所有棋种共用同一套：
 *   - 通用模型结构（multipliers / openingStats / positionStats / 胜负样本与连胜阻尼）
 *   - 相对优势信用分配（adv = φ(实际着法) − E_π0[φ(备选着法)]）
 *   - 特征中心化、局末意外度加权、连胜/连败阻尼、基线回归与安全边界裁剪
 *   - 开局库 / 局面局部统计的置信度加分与容量淘汰
 *
 * 各游戏只需提供：可学习倍率表、特征维度、决策回放、候选集枚举、特征提取与统计键。
 * 权重格式保持稳定：算法调优不换版本、不清空历史样本。
 */

const MODEL_VERSION = 1;

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function sigmoid(v) {
  return 1 / (1 + Math.exp(-clamp(v, -10, 10)));
}

function sanitizeOutcomeBucket(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const w = Number.isFinite(+raw.w) ? Math.max(0, Math.floor(+raw.w)) : 0;
  const l = Number.isFinite(+raw.l) ? Math.max(0, Math.floor(+raw.l)) : 0;
  const d = Number.isFinite(+raw.d) ? Math.max(0, Math.floor(+raw.d)) : 0;
  if (w + l + d <= 0) return null;
  return { w, l, d };
}

function pruneMap(obj, maxEntries) {
  const keys = Object.keys(obj);
  if (keys.length <= maxEntries) return obj;
  keys.sort((a, b) => {
    const score = (k) => {
      const v = obj[k];
      if (v && typeof v.w === 'number') return v.w + v.l + v.d;
      let sum = 0;
      for (const item of Object.values(v || {})) sum += (item.w || 0) + (item.l || 0) + (item.d || 0);
      return sum;
    };
    return score(a) - score(b);
  });
  for (const k of keys.slice(0, keys.length - maxEntries)) delete obj[k];
  return obj;
}

function updateOutcomeBucket(bucket, outcome) {
  if (outcome > 0) bucket.w++;
  else if (outcome < 0) bucket.l++;
  else bucket.d++;
}

/**
 * 创建某个棋种的学习核心
 * @param {Object} spec
 * @param {string} spec.gameType
 * @param {Object} spec.multiplierSpecs - { key: { base, min, max } }
 * @param {string[]} spec.featureKeys - 参与策略梯度的维度（通常是 multiplierSpecs 去掉两个加分强度开关）
 */
function createCore(spec) {
  const {
    gameType,
    multiplierSpecs,
    featureKeys = Object.keys(multiplierSpecs),
    openingBonusScale = 40,
    statsBonusScale = 20,
    minGamesForStats = 8,
    maxOpeningMoves = 25,
  } = spec;

  function defaultMultipliers() {
    const out = {};
    for (const [key, s] of Object.entries(multiplierSpecs)) out[key] = s.base;
    return out;
  }

  function createDefaultModel() {
    return {
      version: MODEL_VERSION,
      gameType,
      multipliers: defaultMultipliers(),
      openingStats: {},
      positionStats: {},
      samples: 0,
      wins: 0,
      losses: 0,
      draws: 0,
      streak: 0,
      updatedAt: 0,
      revision: 0,
    };
  }

  /** 校验并裁剪外部模型数据；只按字段结构兼容，不因 version 数字不同丢弃历史 */
  function normalizeModel(raw, limits = {}) {
    const data = raw;
    const model = createDefaultModel();
    if (!data || typeof data !== 'object') return model;

    if (data.multipliers && typeof data.multipliers === 'object') {
      for (const [key, s] of Object.entries(multiplierSpecs)) {
        const v = Number(data.multipliers[key]);
        model.multipliers[key] = Number.isFinite(v) ? clamp(v, s.min, s.max) : s.base;
      }
    }

    const maxOpening = limits.maxOpeningEntries || 300;
    const maxPosition = limits.maxPositionEntries || 800;

    if (data.openingStats && typeof data.openingStats === 'object') {
      for (const [key, moves] of Object.entries(data.openingStats).slice(0, maxOpening)) {
        if (!moves || typeof moves !== 'object') continue;
        const clean = {};
        for (const [moveKey, bucket] of Object.entries(moves)) {
          if (!/^[\d,-]{3,24}$/.test(moveKey)) continue;
          const sanitized = sanitizeOutcomeBucket(bucket);
          if (sanitized) clean[moveKey] = sanitized;
        }
        if (Object.keys(clean).length > 0) model.openingStats[key] = clean;
      }
    }

    if (data.positionStats && typeof data.positionStats === 'object') {
      for (const [key, bucket] of Object.entries(data.positionStats).slice(0, maxPosition)) {
        const sanitized = sanitizeOutcomeBucket(bucket);
        if (sanitized) model.positionStats[key] = sanitized;
      }
    }

    model.samples = Math.max(0, Math.floor(Number(data.samples) || 0));
    model.wins = Math.max(0, Math.floor(Number(data.wins) || 0));
    model.losses = Math.max(0, Math.floor(Number(data.losses) || 0));
    model.draws = Math.max(0, Math.floor(Number(data.draws) || 0));
    model.streak = clamp(Math.floor(Number(data.streak) || 0), -100, 100);
    model.updatedAt = Math.max(0, Math.floor(Number(data.updatedAt) || 0));
    model.revision = Math.max(0, Math.floor(Number(data.revision) || 0));
    return model;
  }

  function getMultiplier(model, key) {
    const s = multiplierSpecs[key];
    if (!s) return 1;
    const v = model && model.multipliers ? Number(model.multipliers[key]) : NaN;
    return Number.isFinite(v) ? clamp(v, s.min, s.max) : s.base;
  }

  /** 基线策略 π0 下的特征期望与实际着法的相对优势 */
  function relativeAdvantage(candidates, chosenIndex, temperature = 50) {
    const tau = Math.max(5, Number(temperature) || 50);
    const maxScore = Math.max(...candidates.map((c) => c.score));
    const weights = candidates.map((c) => Math.exp(clamp((c.score - maxScore) / tau, -20, 0)));
    const sum = weights.reduce((a, b) => a + b, 0) || 1;
    const probs = weights.map((w) => w / sum);

    const adv = {};
    for (const key of featureKeys) {
      let expected = 0;
      for (let i = 0; i < candidates.length; i++) {
        expected += probs[i] * (candidates[i].features[key] || 0);
      }
      adv[key] = (candidates[chosenIndex].features[key] || 0) - expected;
    }
    return adv;
  }

  /**
   * 用一局 hard/evolve 的结果更新模型（相对优势信用分配）
   * @param {Object} model - normalizeModel 产出的模型（原地更新）
   * @param {Array} decisions - 游戏侧 replayDecisions 产出的决策点
   * @param {number} aiOutcome - +1 AI 胜 / -1 AI 负 / 0 平
   * @param {Object} options - 学习参数 + engine { buildCandidateSet, extractMoveFeatures, aiPlayer, ... }
   */
  function applyGameOutcome(model, decisions, aiOutcome, options = {}) {
    const engine = options.engine || {};
    const lr = Number.isFinite(+options.learningRate) ? +options.learningRate : 0.02;
    const reg = Number.isFinite(+options.regularization) ? +options.regularization : 0.01;
    const weight = Number.isFinite(+options.weight) ? +options.weight : 1;
    const temperature = options.temperature;
    const streakDamping = Number.isFinite(+options.streakDamping) ? +options.streakDamping : 0.2;
    const maxDecisions = options.maxDecisions || 16;
    const candidateLimit = options.candidateLimit || 12;
    const regretScale = options.regretScale || 200;
    const aiPlayer = options.aiPlayer ?? engine.aiPlayer ?? 2;
    const buildCandidateSet = options.buildCandidateSet || engine.buildCandidateSet;
    const extractMoveFeatures = options.extractMoveFeatures || engine.extractMoveFeatures;
    if (typeof buildCandidateSet !== 'function' || typeof extractMoveFeatures !== 'function') {
      return { samples: 0, outcome: aiOutcome, td: 0, damp: 1, expectedOutcome: 0.4, reason: 'no-engine' };
    }

    const target = (aiOutcome + 1) / 2;
    const analyses = [];
    const statEntries = [];
    for (const d of decisions.slice(0, maxDecisions)) {
      const candidates = buildCandidateSet(d.board, aiPlayer, d.move, candidateLimit);
      if (!Array.isArray(candidates) || candidates.length < 2) continue;
      const chosenIndex = candidates.findIndex((c) => engine.sameMove(c.move, d.move));
      if (chosenIndex < 0) continue;

      const chosenMeta = extractMoveFeatures(d.board, d.move, aiPlayer);
      for (let i = 0; i < candidates.length; i++) {
        candidates[i].features = engine.sameMove(candidates[i].move, d.move)
          ? chosenMeta.features
          : extractMoveFeatures(d.board, candidates[i].move, aiPlayer).features;
      }
      const adv = relativeAdvantage(candidates, chosenIndex, temperature);
      const bestScore = Math.max(...candidates.map((c) => c.score));
      const regret = clamp((candidates[chosenIndex].score - bestScore) / regretScale, -1, 0);
      analyses.push({ adv, regret });
      statEntries.push(chosenMeta);
    }

    const avgRegret = analyses.length > 0
      ? analyses.reduce((sum, a) => sum + a.regret, 0) / analyses.length
      : 0;
    const expectedOutcome = clamp(0.4 + avgRegret * 0.25, 0.15, 0.4);
    const td = target - expectedOutcome;
    const extraStreak = Math.max(0, Math.abs(model.streak || 0) - 2);
    const damp = 1 / (1 + streakDamping * extraStreak);

    if (analyses.length > 0 && weight > 0) {
      for (const [key, s] of Object.entries(multiplierSpecs)) {
        if (!featureKeys.includes(key)) continue;
        let sum = 0;
        for (const a of analyses) sum += td * (a.adv[key] || 0);
        const grad = sum / analyses.length;
        const delta = clamp(lr * weight * damp * grad - reg * weight * (model.multipliers[key] - 1), -0.02, 0.02);
        model.multipliers[key] = clamp(model.multipliers[key] + delta, s.min, s.max);
        model.multipliers[key] = Math.round(model.multipliers[key] * 100000) / 100000;
      }
    }

    for (const s of statEntries) {
      if (s.openingKey) {
        if (!model.openingStats[s.openingKey]) model.openingStats[s.openingKey] = {};
        if (!model.openingStats[s.openingKey][s.moveKey]) {
          model.openingStats[s.openingKey][s.moveKey] = { w: 0, l: 0, d: 0 };
        }
        updateOutcomeBucket(model.openingStats[s.openingKey][s.moveKey], aiOutcome);
      }
      if (!model.positionStats[s.positionKey]) model.positionStats[s.positionKey] = { w: 0, l: 0, d: 0 };
      updateOutcomeBucket(model.positionStats[s.positionKey], aiOutcome);
    }

    model.samples++;
    if (aiOutcome > 0) {
      model.wins++;
      model.streak = model.streak > 0 ? model.streak + 1 : 1;
    } else if (aiOutcome < 0) {
      model.losses++;
      model.streak = model.streak < 0 ? model.streak - 1 : -1;
    } else {
      model.draws++;
      model.streak = 0;
    }
    model.revision++;
    model.updatedAt = Date.now();

    pruneMap(model.positionStats, options.maxPositionEntries || 800);
    pruneMap(model.openingStats, options.maxOpeningEntries || 300);
    for (const key of Object.keys(model.openingStats)) pruneMap(model.openingStats[key], maxOpeningMoves);

    return { samples: analyses.length, outcome: aiOutcome, td, damp, expectedOutcome };
  }

  /** 统计表给出的候选着法加分（样本不足时返回 0，避免噪声误导） */
  function getStatsBonus(model, engine, board, move, player, options = {}) {
    const minGames = options.minGamesForStats ?? minGamesForStats;
    if (!model || model.samples < minGames) return 0;
    const oScale = getMultiplier(model, 'openingBonusScale');
    const sScale = getMultiplier(model, 'statsBonusScale');
    if (oScale <= 0 && sScale <= 0) return 0;

    let bonus = 0;
    if (oScale > 0 && typeof engine.openingKey === 'function') {
      const key = engine.openingKey(board);
      const bucket = model.openingStats[key]?.[engine.moveKey(move)];
      if (bucket) {
        const n = bucket.w + bucket.l + bucket.d;
        const confidence = n / (n + 8);
        const winRate = (bucket.w + bucket.d * 0.5) / n;
        bonus += (winRate - 0.5) * 2 * confidence * openingBonusScale * oScale;
      }
    }
    if (sScale > 0 && typeof engine.positionKey === 'function') {
      const bucket = model.positionStats[engine.positionKey(board, move, player)];
      if (bucket) {
        const n = bucket.w + bucket.l + bucket.d;
        const confidence = n / (n + 12);
        const winRate = (bucket.w + bucket.d * 0.5) / n;
        bonus += (winRate - 0.5) * 2 * confidence * statsBonusScale * sScale;
      }
    }
    return bonus;
  }

  return {
    MODEL_VERSION,
    MULTIPLIER_SPECS: multiplierSpecs,
    FEATURE_KEYS: featureKeys,
    createDefaultModel,
    normalizeModel,
    getMultiplier,
    relativeAdvantage,
    applyGameOutcome,
    getStatsBonus,
    clamp,
    sigmoid,
  };
}

module.exports = { createCore, MODEL_VERSION, clamp, sigmoid };
