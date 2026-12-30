/**
 * 围棋 AI 学习模型（纯计算，复用 OnlineModel 通用核心）
 *
 * 棋盘 21×21，AI 固定执白（color=2），玩家执黑（color=1）。
 * 可学习维度与 GoAI 的先验特征一一对应：
 *   提子 capture / 打吃 atari / 救子 save / 气数 liberty / 连接 connection /
 *   分断 cut / 布局 opening / 安全 safety / 影响力 influence
 * 学习样本来自真实对局回放（按真实围棋规则提子还原棋盘），
 * 仅 hard / evolve 参与学习并在搜索评估中使用学习倍率。
 */
const OnlineModel = require('./OnlineModel');
const GoAI = require('./GoAI');
const GoRules = require('../go/GoRules');

const MULTIPLIER_SPECS = {
  captureScale:    { base: 1, min: 0.40, max: 2.20 },  // 提子价值
  atariScale:      { base: 1, min: 0.40, max: 2.20 },  // 打吃威胁
  saveScale:       { base: 1, min: 0.40, max: 2.20 },  // 救自己被吃棋块
  libertyScale:    { base: 1, min: 0.40, max: 2.00 },  // 气数
  connectionScale: { base: 1, min: 0.40, max: 2.00 },  // 连接
  cutScale:        { base: 1, min: 0.40, max: 2.00 },  // 分断 / 贴靠
  openingScale:    { base: 1, min: 0.40, max: 2.00 },  // 布局大场（星位 / 三四线）
  safetyScale:     { base: 1, min: 0.30, max: 2.00 },  // 避免自紧气与自填眼
  influenceScale:  { base: 1, min: 0.40, max: 2.00 },  // 邻域影响 / 势力评估
  openingBonusScale: { base: 1, min: 0, max: 2.0 },    // 开局库加分强度
  statsBonusScale:   { base: 1, min: 0, max: 2.0 },    // 局面统计加分强度
};

const FEATURE_KEYS = [
  'captureScale', 'atariScale', 'saveScale', 'libertyScale', 'connectionScale',
  'cutScale', 'openingScale', 'safetyScale', 'influenceScale',
];

const core = OnlineModel.createCore({
  gameType: 'go',
  multiplierSpecs: MULTIPLIER_SPECS,
  featureKeys: FEATURE_KEYS,
  openingBonusScale: 30,
  statsBonusScale: 15,
});

const clamp = OnlineModel.clamp;
const BOARD_SIZE = GoRules.BOARD_SIZE;

function createEmptyBoard(size = BOARD_SIZE) {
  return Array.from({ length: size }, () => Array(size).fill(0));
}

/**
 * 从服务端权威落子序列还原 AI（color=2）决策点快照。
 * 按真实规则重放（落子 / 提子），跳过停一手。
 */
function replayDecisions(moves, boardSize = BOARD_SIZE) {
  if (!Array.isArray(moves)) return [];
  const board = createEmptyBoard(boardSize);
  const decisions = [];
  let ply = 0;

  for (const item of moves) {
    if (!item || typeof item !== 'object') continue;
    if (item.pass) { ply++; continue; }
    const pos = item.position;
    if (!pos || !Number.isInteger(pos.r) || !Number.isInteger(pos.c)) continue;
    if (pos.r < 0 || pos.r >= boardSize || pos.c < 0 || pos.c >= boardSize) continue;
    if (board[pos.r][pos.c] !== 0) continue;
    const color = Number(item.color);
    if (color !== 1 && color !== 2) continue;

    if (color === 2) {
      decisions.push({
        board: board.map((row) => row.slice()),
        move: { r: pos.r, c: pos.c },
        ply,
      });
    }
    GoRules.applyMove(board, pos.r, pos.c, color, null);
    ply++;
  }
  return decisions;
}

function sameMove(a, b) {
  return a && b && a.r === b.r && a.c === b.c;
}

function moveKey(move) {
  return `${move.r},${move.c}`;
}

/** 与 GoAI 基线完全一致的落点先验分（不含学习倍率） */
function evaluateMoveBaseline(ai, board, move, player = 2) {
  const probe = GoAI.probeMove(board, move.r, move.c, player, GoAI.DEFAULT_WEIGHTS);
  return probe ? probe.score : -1e9;
}

/** 候选落点集：邻近空点中先验最高的若干着法，并始终包含实际落点 */
function buildCandidateSet(ai, board, player, chosenMove, limit = 12) {
  const cells = GoAI.collectCells(board);
  const candidates = [];
  for (const cell of cells) {
    const probe = GoAI.probeMove(board, cell.r, cell.c, player, GoAI.DEFAULT_WEIGHTS);
    if (!probe) continue;
    candidates.push({ move: { r: cell.r, c: cell.c }, score: probe.score });
  }
  candidates.sort((a, b) => b.score - a.score);
  const top = candidates.slice(0, Math.max(1, limit));
  if (chosenMove && !top.some((c) => sameMove(c.move, chosenMove))) {
    const probe = GoAI.probeMove(board, chosenMove.r, chosenMove.c, player, GoAI.DEFAULT_WEIGHTS);
    if (probe) top.push({ move: { r: chosenMove.r, c: chosenMove.c }, score: probe.score });
  }
  return top;
}

/** 提取某个候选落点的可学习特征与统计键 */
function extractMoveFeatures(ai, board, move, player = 2) {
  const probe = GoAI.probeMove(board, move.r, move.c, player, GoAI.DEFAULT_WEIGHTS);
  const features = {};
  for (const key of FEATURE_KEYS) {
    const raw = probe && probe.features ? probe.features[key] : 0;
    features[key] = clamp(Number.isFinite(raw) ? raw : 0, -3, 3);
  }
  return {
    features,
    openingKey: openingKey(board),
    moveKey: moveKey(move),
    positionKey: positionKey(board, move, player),
  };
}

/** 前 8 手内最早 3 枚棋子的坐标签名 */
function openingKey(board) {
  const stones = [];
  let total = 0;
  for (let r = 0; r < board.length; r++) {
    for (let c = 0; c < board[0].length; c++) {
      if (board[r][c] !== 0) {
        total++;
        if (stones.length < 3) stones.push(`${r},${c}`);
      }
    }
  }
  if (total > 8 || stones.length < 2) return '';
  return stones.join('|');
}

/** 3×3 邻域 + 子数阶段 */
function positionKey(board, move, player) {
  const opponent = player === 1 ? 2 : 1;
  let pattern = '';
  for (let dr = -1; dr <= 1; dr++) {
    for (let dc = -1; dc <= 1; dc++) {
      if (dr === 0 && dc === 0) { pattern += '0'; continue; }
      const nr = move.r + dr;
      const nc = move.c + dc;
      const v = nr >= 0 && nr < board.length && nc >= 0 && nc < board[0].length ? board[nr][nc] : opponent;
      pattern += v === player ? '1' : v === 0 ? '0' : '2';
    }
  }
  const stones = GoRules.countStones(board);
  const phase = stones < 20 ? 'e' : stones < 60 ? 'm' : 'l';
  return `${phase}:${pattern}`;
}

const {
  createDefaultModel, normalizeModel, getMultiplier, applyGameOutcome: coreApply,
} = core;

function createEngine(ai) {
  return {
    aiPlayer: 2,
    sameMove,
    openingKey,
    positionKey,
    moveKey,
    buildCandidateSet: (board, player, chosenMove, limit) => buildCandidateSet(ai, board, player, chosenMove, limit),
    extractMoveFeatures: (board, move, player) => extractMoveFeatures(ai, board, move, player),
  };
}

function getStatsBonus(model, ai, board, move, player, options = {}) {
  return core.getStatsBonus(model, { openingKey, positionKey, moveKey }, board, move, player, options);
}

function applyGameOutcome(model, decisions, aiOutcome, options = {}) {
  const ai = options.ai;
  if (!ai) return { samples: 0, outcome: aiOutcome, td: 0, damp: 1, expectedOutcome: 0.4, reason: 'no-rules' };
  return coreApply(model, decisions, aiOutcome, {
    ...options,
    aiPlayer: 2,
    engine: createEngine(ai),
    regretScale: 400,
  });
}

module.exports = {
  MODEL_VERSION: core.MODEL_VERSION,
  MULTIPLIER_SPECS,
  FEATURE_KEYS,
  BOARD_SIZE,
  createEmptyBoard,
  replayDecisions,
  sameMove,
  moveKey,
  openingKey,
  positionKey,
  evaluateMoveBaseline,
  buildCandidateSet,
  extractMoveFeatures,
  createEngine,
  getStatsBonus,
  applyGameOutcome,
  createDefaultModel,
  normalizeModel,
  getMultiplier,
};
