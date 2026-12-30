/**
 * 五子棋 AI 学习模型（纯计算模块，无 I/O，主线程 / AI Worker 共用）
 *
 * 设计要点（v2：相对优势信用分配）：
 * 1. 策略权重以「相对基线的倍率（multipliers）」存储，基线与硬编码战术逻辑仍留在 AIManager，
 *    保证 easy/medium 完全不受影响，hard/evolve 也永远不会把关键战术权重学成 0。
 * 2. 学习信号不再把「整局胜负」无差别地打到每个决策点上，而是在每个 AI 决策点枚举
 *    同一局面的备选落点，用基线策略（softmax）计算期望特征，得到相对优势
 *    adv = φ(实际落点) - E_{π0}[φ(备选落点)]，再与局末结果的优势信号相乘做策略梯度更新。
 *    - 特征按候选集中心化，避免「非负特征在连败时整齐下调」的单向漂移；
 *    - 只奖励/惩罚「选得比备选好/差」的维度，例如因漏防而输会提升防守权重而非压低所有权重；
 *    - 叠加连胜/连败阻尼与基线回归正则，抑制少量样本下的正反馈跑偏。
 * 3. 同时积累「开局库」与「局面统计」（同一开局/邻域下不同落点的胜平负），
 *    样本数达到阈值后才作为候选落点的小幅加分生效，置信度低时不干预搜索。
 * 4. 立即胜负 / 冲四 / 活四等必杀战术不参与学习，永远保持确定性，避免「学退步」。
 * 5. 权重与统计格式保持通用稳定：学习算法升级不换版本、不清空历史数据，
 *    历史样本继续累计；只有权重语义或统计结构发生不兼容变更时才递增 MODEL_VERSION。
 */

const MODEL_VERSION = 1;

/** 可学习倍率的基线值与安全区间（min/max 为相对基线的倍率） */
const MULTIPLIER_SPECS = {
  // 连子棋型权重（evaluateLinesAdvanced）
  patFive:        { base: 1, min: 0.90, max: 1.10 },
  patOpenFour:    { base: 1, min: 0.80, max: 1.30 },
  patRushFour:    { base: 1, min: 0.80, max: 1.30 },
  patOpenThree:   { base: 1, min: 0.70, max: 1.40 },
  patSleepThree:  { base: 1, min: 0.65, max: 1.45 },
  patOpenTwo:     { base: 1, min: 0.60, max: 1.50 },
  patSleepTwo:    { base: 1, min: 0.60, max: 1.50 },
  // 攻防与局面权重（evaluateBoardAdvanced）
  attackScale:    { base: 1, min: 0.60, max: 1.60 },
  defenseScale:   { base: 1, min: 0.70, max: 1.70 },
  posScale:       { base: 1, min: 0.60, max: 1.50 },
  oppPosScale:    { base: 1, min: 0.70, max: 1.60 },
  // 候选点权重（evaluateCandidatePositionEnhanced / evaluatePosition）
  candAttack:     { base: 1, min: 0.70, max: 1.50 },
  candDefense:    { base: 1, min: 0.70, max: 1.50 },
  // evaluatePosition 中的棋型分
  posOpenFour:    { base: 1, min: 0.80, max: 1.30 },
  posRushFour:    { base: 1, min: 0.80, max: 1.30 },
  posOpenThree:   { base: 1, min: 0.70, max: 1.40 },
  posSleepThree:  { base: 1, min: 0.65, max: 1.45 },
  posOpenTwo:     { base: 1, min: 0.60, max: 1.50 },
  // 开局库 / 局面统计加分强度
  openingBonusScale: { base: 1, min: 0, max: 2.0 },
  statsBonusScale:   { base: 1, min: 0, max: 2.0 },
};

const FEATURE_KEYS = [
  'patFive', 'patOpenFour', 'patRushFour', 'patOpenThree', 'patSleepThree', 'patOpenTwo', 'patSleepTwo',
  'attackScale', 'defenseScale', 'posScale', 'oppPosScale', 'candAttack', 'candDefense',
  'posOpenFour', 'posRushFour', 'posOpenThree', 'posSleepThree', 'posOpenTwo',
];

const DIRECTIONS = [[0, 1], [1, 0], [1, 1], [1, -1]];

// 与 AIManager.evaluateLinesAdvanced 相对一致的棋型权重（按 600 归一化）
const LINE_WEIGHTS = {
  five: 1000, openFour: 100, rushFour: 10,
  openThree: 2500 / 600, sleepThree: 1, openTwo: 250 / 600, sleepTwo: 0.1,
};

// 与 AIManager.evaluatePosition 相对一致的落点棋型分
const POSITION_SCORES = {
  five: 10000, openFour: 1000, rushFour: 100,
  openThree: 50, sleepThree: 10, openTwo: 5,
};

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function defaultMultipliers() {
  const out = {};
  for (const [key, spec] of Object.entries(MULTIPLIER_SPECS)) out[key] = spec.base;
  return out;
}

function createDefaultModel() {
  return {
    version: MODEL_VERSION,
    gameType: 'gobang',
    multipliers: defaultMultipliers(),
    openingStats: {},   // openingKey -> { "r,c": { w, l, d } }
    positionStats: {},  // phase:patternKey -> { w, l, d }
    samples: 0,         // 已学习的对局数
    wins: 0,            // AI 胜（玩家输）
    losses: 0,          // AI 负（玩家胜）
    draws: 0,
    streak: 0,          // AI 视角连胜(+) / 连败(-) 计数，用于学习率阻尼
    updatedAt: 0,
    revision: 0,
  };
}

function sanitizeOutcomeBucket(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const w = Number.isFinite(+raw.w) ? Math.max(0, Math.floor(+raw.w)) : 0;
  const l = Number.isFinite(+raw.l) ? Math.max(0, Math.floor(+raw.l)) : 0;
  const d = Number.isFinite(+raw.d) ? Math.max(0, Math.floor(+raw.d)) : 0;
  if (w + l + d <= 0) return null;
  return { w, l, d };
}

/** 校验并裁剪外部模型数据，防止损坏文件 / 越界倍率影响线上 AI */
function normalizeModel(raw, limits = {}) {
  const data = raw;
  const model = createDefaultModel();
  // 权重与统计结构通用：不因 version 数字不同丢弃历史数据，只按字段结构校验
  if (!data || typeof data !== 'object') return model;

  if (data.multipliers && typeof data.multipliers === 'object') {
    for (const [key, spec] of Object.entries(MULTIPLIER_SPECS)) {
      const v = Number(data.multipliers[key]);
      model.multipliers[key] = Number.isFinite(v) ? clamp(v, spec.min, spec.max) : spec.base;
    }
  }

  const maxOpening = limits.maxOpeningEntries || 300;
  const maxPosition = limits.maxPositionEntries || 800;

  if (data.openingStats && typeof data.openingStats === 'object') {
    for (const [key, moves] of Object.entries(data.openingStats).slice(0, maxOpening)) {
      if (!moves || typeof moves !== 'object') continue;
      const clean = {};
      for (const [moveKey, bucket] of Object.entries(moves)) {
        if (!/^\d{1,2},\d{1,2}$/.test(moveKey)) continue;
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
  const spec = MULTIPLIER_SPECS[key];
  if (!spec) return 1;
  const v = model && model.multipliers ? Number(model.multipliers[key]) : NaN;
  return Number.isFinite(v) ? clamp(v, spec.min, spec.max) : spec.base;
}

/** 统计棋盘上某一方各类棋型数量（与 AIManager.evaluateLinesAdvanced 口径一致） */
function countLinePatterns(board, player) {
  const counts = {
    five: 0, openFour: 0, rushFour: 0, openThree: 0,
    sleepThree: 0, openTwo: 0, sleepTwo: 0,
  };
  const rows = board.length;
  const cols = board[0] ? board[0].length : 0;
  if (!rows || !cols) return counts;

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      if (board[r][c] !== player) continue;
      for (const [dr, dc] of DIRECTIONS) {
        let count = 1;
        let emptyEnds = 0;

        for (let i = 1; i < 5; i++) {
          const nr = r + dr * i;
          const nc = c + dc * i;
          if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) break;
          if (board[nr][nc] === player) count++;
          else if (board[nr][nc] === 0) { emptyEnds++; break; }
          else break;
        }
        for (let i = 1; i < 5; i++) {
          const nr = r - dr * i;
          const nc = c - dc * i;
          if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) break;
          if (board[nr][nc] === player) count++;
          else if (board[nr][nc] === 0) { emptyEnds++; break; }
          else break;
        }

        if (count >= 5) counts.five++;
        else if (count === 4 && emptyEnds === 2) counts.openFour++;
        else if (count === 4 && emptyEnds === 1) counts.rushFour++;
        else if (count === 3 && emptyEnds === 2) counts.openThree++;
        else if (count === 3 && emptyEnds === 1) counts.sleepThree++;
        else if (count === 2 && emptyEnds === 2) counts.openTwo++;
        else if (count === 2 && emptyEnds === 1) counts.sleepTwo++;
      }
    }
  }
  return counts;
}

function lineStrength(counts) {
  let score = 0;
  for (const [pattern, weight] of Object.entries(LINE_WEIGHTS)) score += (counts[pattern] || 0) * weight;
  return score;
}

/** 与 AIManager.evaluatePosition 一致的基线版本（不含学习倍率） */
function evaluatePositionBaseline(board, r, c, player) {
  let score = 0;
  const rows = board.length;
  const cols = board[0] ? board[0].length : 0;

  for (const [dr, dc] of DIRECTIONS) {
    let count = 1;
    let emptyEnds = 0;
    for (let i = 1; i < 5; i++) {
      const nr = r + dr * i;
      const nc = c + dc * i;
      if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) break;
      if (board[nr][nc] === player) count++;
      else if (board[nr][nc] === 0) { emptyEnds++; break; }
      else break;
    }
    for (let i = 1; i < 5; i++) {
      const nr = r - dr * i;
      const nc = c - dc * i;
      if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) break;
      if (board[nr][nc] === player) count++;
      else if (board[nr][nc] === 0) { emptyEnds++; break; }
      else break;
    }

    if (count >= 5) score += POSITION_SCORES.five;
    else if (count === 4 && emptyEnds === 2) score += POSITION_SCORES.openFour;
    else if (count === 4 && emptyEnds === 1) score += POSITION_SCORES.rushFour;
    else if (count === 3 && emptyEnds === 2) score += POSITION_SCORES.openThree;
    else if (count === 3 && emptyEnds === 1) score += POSITION_SCORES.sleepThree;
    else if (count === 2 && emptyEnds === 2) score += POSITION_SCORES.openTwo;
  }
  return score;
}

/** 落点在某一方视角下形成的局部棋型分（evaluatePosition 的分项） */
function localPositionPatterns(board, r, c, player) {
  const counts = { openFour: 0, rushFour: 0, openThree: 0, sleepThree: 0, openTwo: 0 };
  const rows = board.length;
  const cols = board[0] ? board[0].length : 0;

  for (const [dr, dc] of DIRECTIONS) {
    let count = 1;
    let emptyEnds = 0;
    for (let i = 1; i < 5; i++) {
      const nr = r + dr * i;
      const nc = c + dc * i;
      if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) break;
      if (board[nr][nc] === player) count++;
      else if (board[nr][nc] === 0) { emptyEnds++; break; }
      else break;
    }
    for (let i = 1; i < 5; i++) {
      const nr = r - dr * i;
      const nc = c - dc * i;
      if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) break;
      if (board[nr][nc] === player) count++;
      else if (board[nr][nc] === 0) { emptyEnds++; break; }
      else break;
    }
    if (count === 4 && emptyEnds === 2) counts.openFour++;
    else if (count === 4 && emptyEnds === 1) counts.rushFour++;
    else if (count === 3 && emptyEnds === 2) counts.openThree++;
    else if (count === 3 && emptyEnds === 1) counts.sleepThree++;
    else if (count === 2 && emptyEnds === 2) counts.openTwo++;
  }
  return counts;
}

/** 基线落点质量（与 AIManager.evaluateCandidatePositionEnhanced 同口径，不叠加学习项） */
function evaluateMoveBaseline(board, move, player) {
  const opponent = player === 1 ? 2 : 1;
  const b2 = board.map((row) => row.slice());
  b2[move.r][move.c] = player;
  const attack = evaluatePositionBaseline(b2, move.r, move.c, player);
  b2[move.r][move.c] = opponent;
  const defense = evaluatePositionBaseline(b2, move.r, move.c, opponent);
  return attack * 2.5 + defense * 0.8;
}

/** 枚举同一局面下的备选落点（基线策略 π0 的支持集），并始终包含实际落点 */
function buildCandidateSet(board, player, chosenMove, limit = 12) {
  const visited = new Set();
  const candidates = [];
  const rows = board.length;
  const cols = board[0] ? board[0].length : 0;

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      if (board[r][c] === 0) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const nr = r + dr;
          const nc = c + dc;
          const key = `${nr},${nc}`;
          if (nr < 0 || nr >= rows || nc < 0 || nc >= cols || board[nr][nc] !== 0 || visited.has(key)) continue;
          visited.add(key);
          const move = { r: nr, c: nc };
          const score = evaluateMoveBaseline(board, move, player);
          if (score > 0) candidates.push({ move, score });
        }
      }
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  const chosenKey = `${chosenMove.r},${chosenMove.c}`;
  const top = candidates.slice(0, Math.max(1, limit));
  if (!top.some((c) => `${c.move.r},${c.move.c}` === chosenKey)) {
    top.push({ move: { r: chosenMove.r, c: chosenMove.c }, score: evaluateMoveBaseline(board, chosenMove, player) });
  }
  return top;
}

/** 8 邻域 + 阶段构成局面键，控制统计表规模同时保留局部棋型信息 */
function positionKey(board, r, c, player) {
  const opponent = player === 1 ? 2 : 1;
  let pattern = '';
  for (let dr = -1; dr <= 1; dr++) {
    for (let dc = -1; dc <= 1; dc++) {
      if (dr === 0 && dc === 0) { pattern += '0'; continue; }
      const nr = r + dr;
      const nc = c + dc;
      const v = nr >= 0 && nr < board.length && nc >= 0 && nc < board[0].length ? board[nr][nc] : opponent;
      pattern += v === player ? '1' : v === 0 ? '0' : '2';
    }
  }
  let stones = 0;
  for (let i = 0; i < board.length; i++) {
    for (let j = 0; j < board[i].length; j++) if (board[i][j] !== 0) stones++;
  }
  const phase = stones < 12 ? 'e' : stones < 32 ? 'm' : 'l';
  return `${phase}:${pattern}`;
}

/**
 * 用棋盘上最早阶段的棋子分布生成开局键（按坐标排序，训练与推理都只依赖当前棋盘）。
 * 仅在前 6 手内生效，中残局返回空串表示开局库不适用。
 */
function openingKey(board) {
  const stones = [];
  for (let r = 0; r < board.length; r++) {
    for (let c = 0; c < board[0].length; c++) {
      if (board[r][c] !== 0) stones.push(`${r},${c}`);
      if (stones.length > 6) return '';
    }
  }
  if (stones.length < 2) return '';
  return stones.slice(0, 3).join('|');
}

/** 从服务端记录的落子序列还原 AI（color 2）决策点快照 */
function replayDecisions(moves, boardSize = 15) {
  if (!Array.isArray(moves)) return [];
  const board = Array.from({ length: boardSize }, () => Array(boardSize).fill(0));
  const history = [];
  const decisions = [];

  for (const move of moves) {
    if (!move || typeof move !== 'object') continue;
    const pos = move.position;
    if (!pos || !Number.isInteger(pos.r) || !Number.isInteger(pos.c)) continue;
    if (pos.r < 0 || pos.r >= boardSize || pos.c < 0 || pos.c >= boardSize) continue;
    if (board[pos.r][pos.c] !== 0) continue;
    const color = Number(move.color);
    if (color !== 1 && color !== 2) continue;

    if (color === 2) {
      // 复制决策前棋盘快照，供特征提取
      decisions.push({
        board: board.map((row) => row.slice()),
        move: { r: pos.r, c: pos.c },
        history: history.slice(),
        ply: history.length,
      });
    }
    board[pos.r][pos.c] = color;
    history.push({ r: pos.r, c: pos.c });
  }
  return decisions;
}

/**
 * 提取「某个候选落点」的可学习特征（各特征与 AIManager 中被倍率相乘的评分项一一对应）。
 * 与旧版只依赖决策前棋盘不同，这里基于落子后的棋盘计算，因此不同候选点可区分。
 */
function extractMoveFeatures(board, move, player) {
  const opponent = player === 1 ? 2 : 1;
  const b2 = board.map((row) => row.slice());
  b2[move.r][move.c] = player;
  const own = countLinePatterns(b2, player);
  const opp = countLinePatterns(b2, opponent);
  const features = {};

  const patternMap = {
    five: 'patFive', openFour: 'patOpenFour', rushFour: 'patRushFour',
    openThree: 'patOpenThree', sleepThree: 'patSleepThree',
    openTwo: 'patOpenTwo', sleepTwo: 'patSleepTwo',
  };
  for (const [pattern, key] of Object.entries(patternMap)) {
    const diff = own[pattern] - opp[pattern];
    const scale = pattern === 'five' || pattern === 'openFour' ? 0.25 : 0.5;
    features[key] = diff * scale;
  }

  const ownStrength = lineStrength(own) / 600;
  const oppStrength = lineStrength(opp) / 600;
  const centerR = Math.floor(board.length / 2);
  const centerC = Math.floor(board[0].length / 2);
  const centerScore = Math.max(0, 20 - (Math.abs(move.r - centerR) + Math.abs(move.c - centerC))) / 20;

  features.attackScale = ownStrength;
  features.defenseScale = -oppStrength;
  features.posScale = centerScore;
  features.oppPosScale = -oppStrength * 0.5;

  const attack = evaluatePositionBaseline(b2, move.r, move.c, player);
  b2[move.r][move.c] = opponent;
  const defense = evaluatePositionBaseline(b2, move.r, move.c, opponent);
  features.candAttack = attack / 100;
  features.candDefense = defense / 100;

  b2[move.r][move.c] = player;
  const local = localPositionPatterns(b2, move.r, move.c, player);
  features.posOpenFour = local.openFour;
  features.posRushFour = local.rushFour;
  features.posOpenThree = local.openThree * 0.7;
  features.posSleepThree = local.sleepThree * 0.3;
  features.posOpenTwo = local.openTwo * 0.15;

  for (const key of FEATURE_KEYS) features[key] = clamp(features[key] || 0, -3, 3);

  return {
    features,
    openingKey: openingKey(board),
    moveKey: `${move.r},${move.c}`,
    // 与 getStatsBonus 推理时一致：均基于落子前的棋盘计算邻域键
    positionKey: positionKey(board, move.r, move.c, player),
  };
}

/** 基线策略 π0 下的特征期望与实际落点的相对优势 */
function relativeAdvantage(candidates, chosenIndex, temperature = 50) {
  const tau = Math.max(5, Number(temperature) || 50);
  const maxScore = Math.max(...candidates.map((c) => c.score));
  const weights = candidates.map((c) => Math.exp(clamp((c.score - maxScore) / tau, -20, 0)));
  const sum = weights.reduce((a, b) => a + b, 0) || 1;
  const probs = weights.map((w) => w / sum);

  const adv = {};
  for (const key of FEATURE_KEYS) {
    let expected = 0;
    for (let i = 0; i < candidates.length; i++) {
      expected += probs[i] * (candidates[i].features[key] || 0);
    }
    adv[key] = (candidates[chosenIndex].features[key] || 0) - expected;
  }
  return adv;
}

function sigmoid(v) {
  return 1 / (1 + Math.exp(-clamp(v, -10, 10)));
}

function updateOutcomeBucket(bucket, outcome) {
  if (outcome > 0) bucket.w++;
  else if (outcome < 0) bucket.l++;
  else bucket.d++;
}

function pruneMap(obj, maxEntries) {
  const keys = Object.keys(obj);
  if (keys.length <= maxEntries) return obj;
  // 按样本量从少到多淘汰，保留高置信度条目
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

/**
 * 用一局 hard/evolve 的结果更新模型（相对优势信用分配）
 * @param {Object} model - normalizeModel 产出的模型对象（原地更新）
 * @param {Array} decisions - replayDecisions 产出的决策点列表
 * @param {number} aiOutcome - +1 AI 胜 / -1 AI 负 / 0 平
 * @param {Object} options - { learningRate, regularization, weight, temperature, streakDamping, ... }
 * @returns {Object} 本局统计摘要
 */
function applyGameOutcome(model, decisions, aiOutcome, options = {}) {
  const lr = Number.isFinite(+options.learningRate) ? +options.learningRate : 0.02;
  const reg = Number.isFinite(+options.regularization) ? +options.regularization : 0.01;
  const weight = Number.isFinite(+options.weight) ? +options.weight : 1;
  const temperature = options.temperature;
  const streakDamping = Number.isFinite(+options.streakDamping) ? +options.streakDamping : 0.2;
  const maxDecisions = options.maxDecisions || 16;
  const candidateLimit = options.candidateLimit || 12;
  const target = (aiOutcome + 1) / 2; // +1 → 1, -1 → 0, 0 → 0.5

  // 1) 逐决策点构造基线候选集与相对优势
  const analyses = [];
  const statEntries = [];
  for (const d of decisions.slice(0, maxDecisions)) {
    const candidates = buildCandidateSet(d.board, 2, d.move, candidateLimit);
    if (candidates.length < 2) continue;
    const chosenIndex = candidates.findIndex((c) => c.move.r === d.move.r && c.move.c === d.move.c);
    if (chosenIndex < 0) continue;

    const chosenMeta = extractMoveFeatures(d.board, d.move, 2);
    for (const c of candidates) {
      c.features = `${c.move.r},${c.move.c}` === chosenMeta.moveKey
        ? chosenMeta.features
        : extractMoveFeatures(d.board, c.move, 2).features;
    }
    const adv = relativeAdvantage(candidates, chosenIndex, temperature);
    const bestScore = Math.max(...candidates.map((c) => c.score));
    const regret = clamp((candidates[chosenIndex].score - bestScore) / 200, -1, 0);
    analyses.push({ adv, regret });
    statEntries.push(chosenMeta);
  }

  // 2) 局末结果的「意外度」作为标量优势：全按最优走仍输说明评估偏差更大，应多学；
  //    明显走错导致的失利则降低幅度，避免把一次失误放大成全局风格变化。
  const avgRegret = analyses.length > 0
    ? analyses.reduce((sum, a) => sum + a.regret, 0) / analyses.length
    : 0;
  const expectedOutcome = clamp(0.4 + avgRegret * 0.25, 0.15, 0.4);
  const td = target - expectedOutcome;

  // 3) 连胜 / 连败阻尼：连续超过 2 局单向结果时逐步减小步长，避免正反馈漂移
  const extraStreak = Math.max(0, Math.abs(model.streak || 0) - 2);
  const damp = 1 / (1 + streakDamping * extraStreak);

  if (analyses.length > 0 && weight > 0) {
    for (const [key, spec] of Object.entries(MULTIPLIER_SPECS)) {
      let sum = 0;
      for (const a of analyses) sum += td * (a.adv[key] || 0);
      const grad = sum / analyses.length;
      const delta = clamp(lr * weight * damp * grad - reg * weight * (model.multipliers[key] - 1), -0.02, 0.02);
      model.multipliers[key] = clamp(model.multipliers[key] + delta, spec.min, spec.max);
      model.multipliers[key] = Math.round(model.multipliers[key] * 100000) / 100000;
    }
  }

  // 4) 开局库 / 局面统计：记录每个落点在该上下文下的真实胜负平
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
  for (const key of Object.keys(model.openingStats)) {
    pruneMap(model.openingStats[key], 25);
  }

  return { samples: analyses.length, outcome: aiOutcome, td, damp, expectedOutcome };
}

/** 统计表给出的候选落点加分（样本不足时返回 0，避免噪声误导） */
function getStatsBonus(model, board, move, player, options = {}) {
  const minGames = options.minGamesForStats || 8;
  if (!model || model.samples < minGames) return 0;
  const openingScale = getMultiplier(model, 'openingBonusScale');
  const statsScale = getMultiplier(model, 'statsBonusScale');
  if (openingScale <= 0 && statsScale <= 0) return 0;

  let bonus = 0;
  if (openingScale > 0) {
    const key = openingKey(board);
    const bucket = model.openingStats[key]?.[`${move.r},${move.c}`];
    if (bucket) {
      const n = bucket.w + bucket.l + bucket.d;
      const confidence = n / (n + 8);
      const winRate = (bucket.w + bucket.d * 0.5) / n;
      bonus += (winRate - 0.5) * 2 * confidence * 40 * openingScale;
    }
  }
  if (statsScale > 0) {
    const bucket = model.positionStats[positionKey(board, move.r, move.c, player)];
    if (bucket) {
      const n = bucket.w + bucket.l + bucket.d;
      const confidence = n / (n + 12);
      const winRate = (bucket.w + bucket.d * 0.5) / n;
      bonus += (winRate - 0.5) * 2 * confidence * 20 * statsScale;
    }
  }
  return bonus;
}

module.exports = {
  MODEL_VERSION,
  MULTIPLIER_SPECS,
  createDefaultModel,
  normalizeModel,
  getMultiplier,
  countLinePatterns,
  evaluatePositionBaseline,
  evaluateMoveBaseline,
  buildCandidateSet,
  positionKey,
  openingKey,
  replayDecisions,
  extractMoveFeatures,
  relativeAdvantage,
  applyGameOutcome,
  getStatsBonus,
};
