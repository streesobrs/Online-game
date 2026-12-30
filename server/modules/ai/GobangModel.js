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

const OnlineModel = require('./OnlineModel');

const MODEL_VERSION = OnlineModel.MODEL_VERSION;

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

const core = OnlineModel.createCore({
  gameType: 'gobang',
  multiplierSpecs: MULTIPLIER_SPECS,
  featureKeys: FEATURE_KEYS,
});

const clamp = OnlineModel.clamp;
const createDefaultModel = core.createDefaultModel;
const normalizeModel = core.normalizeModel;
const getMultiplier = core.getMultiplier;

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

const relativeAdvantage = core.relativeAdvantage;
const sigmoid = OnlineModel.sigmoid;

/** 五子棋模型引擎：向通用核心提供候选集、特征提取与统计键实现 */
const GOBANG_ENGINE = {
  aiPlayer: 2,
  sameMove: (a, b) => a.r === b.r && a.c === b.c,
  buildCandidateSet,
  extractMoveFeatures,
  openingKey,
  positionKey,
  moveKey: (move) => `${move.r},${move.c}`,
};

/**
 * 用一局 hard/evolve 的结果更新模型（相对优势信用分配）
 * @param {Object} model - normalizeModel 产出的模型对象（原地更新）
 * @param {Array} decisions - replayDecisions 产出的决策点列表
 * @param {number} aiOutcome - +1 AI 胜 / -1 AI 负 / 0 平
 * @param {Object} options - { learningRate, regularization, weight, temperature, streakDamping, ... }
 * @returns {Object} 本局统计摘要
 */
function applyGameOutcome(model, decisions, aiOutcome, options = {}) {
  return core.applyGameOutcome(model, decisions, aiOutcome, {
    ...options,
    engine: GOBANG_ENGINE,
    aiPlayer: 2,
  });
}

/** 统计表给出的候选落点加分（样本不足时返回 0，避免噪声误导） */
function getStatsBonus(model, board, move, player, options = {}) {
  return core.getStatsBonus(model, GOBANG_ENGINE, board, move, player, options);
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
