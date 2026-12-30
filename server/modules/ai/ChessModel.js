/**
 * 中国象棋 AI 学习模型（纯计算，复用 OnlineModel 通用核心）
 *
 * AI 固定执黑（color=2 / 'b'），玩家执红（color=1 / 'r'）。
 * 可学习倍率与 AIManager 中象棋评估/走法排序的评分项一一对应，
 * easy/medium 永远使用固定基线；hard/evolve 使用当前倍率。
 */
const OnlineModel = require('./OnlineModel');

const MULTIPLIER_SPECS = {
  pieceValue:      { base: 1, min: 0.60, max: 1.50 },  // 子力价值差
  posBonus:        { base: 1, min: 0.50, max: 1.80 },  // 位置加成
  checkBonus:      { base: 1, min: 0.40, max: 1.80 },  // 将军 / 解将
  mobility:        { base: 1, min: 0.40, max: 1.80 },  // 合法着法数（机动性）
  kingSafety:      { base: 1, min: 0.40, max: 1.80 },  // 将帅护卫
  captureOrder:    { base: 1, min: 0.50, max: 1.80 },  // 走法排序中的吃子价值
  threatPenalty:   { base: 1, min: 0.50, max: 1.80 },  // 送子 / 被吃惩罚
  advanceBonus:    { base: 1, min: 0.40, max: 1.80 },  // 推进 / 过河
  openingBonusScale: { base: 1, min: 0, max: 2.0 },
  statsBonusScale:   { base: 1, min: 0, max: 2.0 },
};

const FEATURE_KEYS = [
  'pieceValue', 'posBonus', 'checkBonus', 'mobility',
  'kingSafety', 'captureOrder', 'threatPenalty', 'advanceBonus',
];

const core = OnlineModel.createCore({
  gameType: 'chinese-chess',
  multiplierSpecs: MULTIPLIER_SPECS,
  featureKeys: FEATURE_KEYS,
});

const clamp = OnlineModel.clamp;
const ROWS = 10;
const COLS = 9;

function createInitialBoard() {
  const board = Array.from({ length: ROWS }, () => Array(COLS).fill(0));
  const red = [
    ['ju', 9, 0], ['ma', 9, 1], ['xiang', 9, 2], ['shi', 9, 3], ['shuai', 9, 4],
    ['shi', 9, 5], ['xiang', 9, 6], ['ma', 9, 7], ['ju', 9, 8],
    ['pao', 7, 1], ['pao', 7, 7],
    ['bing', 6, 0], ['bing', 6, 2], ['bing', 6, 4], ['bing', 6, 6], ['bing', 6, 8],
  ];
  const black = [
    ['ju', 0, 0], ['ma', 0, 1], ['xiang', 0, 2], ['shi', 0, 3], ['jiang', 0, 4],
    ['shi', 0, 5], ['xiang', 0, 6], ['ma', 0, 7], ['ju', 0, 8],
    ['pao', 2, 1], ['pao', 2, 7],
    ['zu', 3, 0], ['zu', 3, 2], ['zu', 3, 4], ['zu', 3, 6], ['zu', 3, 8],
  ];
  for (const [tp, r, c] of red) board[r][c] = `r-${tp}`;
  for (const [tp, r, c] of black) board[r][c] = `b-${tp}`;
  return board;
}

/** 从服务端权威落子序列还原 AI（color=2 / 黑方）的决策点快照 */
function replayDecisions(moves) {
  if (!Array.isArray(moves)) return [];
  const board = createInitialBoard();
  const decisions = [];
  let ply = 0;

  for (const item of moves) {
    if (!item || typeof item !== 'object') continue;
    const pos = item.position;
    if (!pos) continue;
    const { fromR, fromC, toR, toC } = pos;
    if (![fromR, fromC, toR, toC].every(Number.isInteger)) continue;
    if (fromR < 0 || fromR >= ROWS || fromC < 0 || fromC >= COLS ||
        toR < 0 || toR >= ROWS || toC < 0 || toC >= COLS) continue;
    const color = Number(item.color);
    if (color !== 1 && color !== 2) continue;
    const piece = board[fromR][fromC];
    const expected = color === 1 ? 'r-' : 'b-';
    if (!piece || !String(piece).startsWith(expected)) continue;
    const target = board[toR][toC];
    if (target && String(target).startsWith(expected)) continue;

    if (color === 2) {
      decisions.push({
        board: board.map((row) => row.slice()),
        move: { fromR, fromC, toR, toC },
        ply,
      });
    }
    board[toR][toC] = board[fromR][fromC];
    board[fromR][fromC] = 0;
    ply++;
  }
  return decisions;
}

function sameMove(a, b) {
  return a && b && a.fromR === b.fromR && a.fromC === b.fromC && a.toR === b.toR && a.toC === b.toC;
}

function moveKey(move) {
  return `${move.fromR},${move.fromC}-${move.toR},${move.toC}`;
}

function colorOf(col) {
  return col === 'r' ? 1 : 2;
}

function kingSafety(board, col, ai) {
  const king = col === 'r' ? 'r-shuai' : 'b-jiang';
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      if (board[r][c] !== king) continue;
      let guards = 0;
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          if (dr === 0 && dc === 0) continue;
          const nr = r + dr;
          const nc = c + dc;
          if (nr < 0 || nr >= ROWS || nc < 0 || nc >= COLS) continue;
          if (ai.chessColor(board[nr][nc]) === col) guards++;
        }
      }
      return guards;
    }
  }
  return 0;
}

/** 提取某一步着法对应的可学习特征（各项与 AIManager 象棋评分项对应） */
function extractMoveFeatures(ai, board, move, aiCol = 'b') {
  const opCol = aiCol === 'r' ? 'b' : 'r';
  const moving = board[move.fromR][move.fromC];
  const tp = ai.chessType(moving);
  const captured = board[move.toR][move.toC];
  const capturedVal = captured ? ai.chessPieceValue(ai.chessType(captured)) : 0;
  const movingVal = ai.chessPieceValue(tp);
  const isR = aiCol === 'r';

  const sim = ai.chessSimMove(board, move.fromR, move.fromC, move.toR, move.toC);
  const beforeVal = ai.chessTotalValue(board, aiCol) - ai.chessTotalValue(board, opCol);
  const afterVal = ai.chessTotalValue(sim, aiCol) - ai.chessTotalValue(sim, opCol);

  let posScore = 0;
  for (const p of ai.chessPieces(sim, aiCol)) {
    posScore += ai.chessPosBonus(ai.chessType(sim[p.r][p.c]), p.r, p.c, isR);
  }
  for (const p of ai.chessPieces(sim, opCol)) {
    posScore -= ai.chessPosBonus(ai.chessType(sim[p.r][p.c]), p.r, p.c, !isR);
  }

  const checkDiff = (ai.chessCheck(sim, opCol) ? 1 : 0) - (ai.chessCheck(sim, aiCol) ? 1 : 0);
  const mobility = (ai.chessAllLegal(sim, aiCol).length - ai.chessAllLegal(sim, opCol).length) / 30;
  const safety = (kingSafety(sim, aiCol, ai) - kingSafety(sim, opCol, ai)) / 4;
  const hanging = ai.chessMoveWillBeCaptured(board, move.fromR, move.fromC, move.toR, move.toC, opCol)
    ? -(captured ? Math.max(0, capturedVal - movingVal) : movingVal) / 900
    : 0;

  const forward = isR ? (move.fromR - move.toR) : (move.toR - move.fromR);
  const crossed = (tp === 'bing' && isR && move.toR <= 4) || (tp === 'zu' && !isR && move.toR >= 5);
  const advance = clamp((forward * 4 + (crossed ? 30 : 0)) / 100, 0, 1);

  const features = {
    pieceValue: (afterVal - beforeVal) / 900 + clamp((afterVal - beforeVal) / 3000, -1, 1),
    posBonus: posScore / 100,
    checkBonus: checkDiff,
    mobility,
    kingSafety: safety,
    captureOrder: capturedVal / 900,
    threatPenalty: hanging,
    advanceBonus: advance,
  };
  for (const key of FEATURE_KEYS) features[key] = clamp(features[key] || 0, -3, 3);

  return {
    features,
    openingKey: openingKey(board),
    moveKey: moveKey(move),
    positionKey: positionKey(board, move, aiCol),
  };
}

/** 枚举同一局面下的备选着法（与 chessOrderedMoves 同口径），始终包含实际着法 */
function buildCandidateSet(ai, board, aiCol, chosenMove, limit = 12) {
  const opCol = aiCol === 'r' ? 'b' : 'r';
  const pieces = ai.chessPieces(board, aiCol);
  const all = [];
  for (const p of pieces) {
    for (const m of ai.chessLegal(board, p.r, p.c)) {
      all.push({
        move: { fromR: p.r, fromC: p.c, toR: m.r, toC: m.c },
        score: ai.chessScoreMove(board, p.r, p.c, m.r, m.c, aiCol, opCol),
      });
    }
  }
  all.sort((a, b) => b.score - a.score);
  const top = all.slice(0, Math.max(1, limit));
  if (!top.some((c) => sameMove(c.move, chosenMove))) {
    top.push({
      move: { fromR: chosenMove.fromR, fromC: chosenMove.fromC, toR: chosenMove.toR, toC: chosenMove.toC },
      score: ai.chessScoreMove(board, chosenMove.fromR, chosenMove.fromC, chosenMove.toR, chosenMove.toC, aiCol, opCol),
    });
  }
  return top;
}

/** 前 8 手内最早 4 枚棋子的坐标签名（与训练/推理一致，仅依赖棋盘） */
function openingKey(board) {
  const stones = [];
  let total = 0;
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      if (board[r][c] !== 0) {
        total++;
        if (stones.length < 4) stones.push(`${r},${c}`);
      }
    }
  }
  if (total > 10 || stones.length < 2) return '';
  return stones.join('|');
}

/** 落点周围 3×3 棋子分布 + 子数阶段 */
function positionKey(board, move, aiCol) {
  const ownPrefix = aiCol === 'r' ? 'r-' : 'b-';
  let pattern = '';
  for (let dr = -1; dr <= 1; dr++) {
    for (let dc = -1; dc <= 1; dc++) {
      if (dr === 0 && dc === 0) { pattern += '0'; continue; }
      const nr = move.toR + dr;
      const nc = move.toC + dc;
      if (nr < 0 || nr >= ROWS || nc < 0 || nc >= COLS) { pattern += '2'; continue; }
      const v = board[nr][nc];
      pattern += v === 0 ? '0' : (String(v).startsWith(ownPrefix) ? '1' : '2');
    }
  }
  let stones = 0;
  for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) if (board[r][c] !== 0) stones++;
  const phase = stones <= 16 ? 'e' : stones <= 24 ? 'm' : 'l';
  return `${phase}:${pattern}`;
}

const {
  createDefaultModel, normalizeModel, getMultiplier, applyGameOutcome: coreApply,
} = core;

function createEngine(ai) {
  return {
    aiPlayer: 'b',
    sameMove,
    openingKey,
    positionKey,
    moveKey,
    buildCandidateSet: (board, aiCol, chosenMove, limit) => buildCandidateSet(ai, board, aiCol, chosenMove, limit),
    extractMoveFeatures: (board, move, aiCol) => extractMoveFeatures(ai, board, move, aiCol),
  };
}

function getStatsBonus(model, ai, board, move, aiCol, options = {}) {
  return core.getStatsBonus(model, {
    openingKey,
    positionKey: (b, m, col) => positionKey(b, m, col),
    moveKey,
  }, board, move, aiCol, options);
}

function applyGameOutcome(model, decisions, aiOutcome, options = {}) {
  const ai = options.ai;
  if (!ai) return { samples: 0, outcome: aiOutcome, td: 0, damp: 1, expectedOutcome: 0.4, reason: 'no-rules' };
  return coreApply(model, decisions, aiOutcome, {
    ...options,
    aiPlayer: 'b',
    engine: createEngine(ai),
    regretScale: 1500, // 象棋走法评分量级远大于五子棋
  });
}

module.exports = {
  MODEL_VERSION: core.MODEL_VERSION,
  MULTIPLIER_SPECS,
  FEATURE_KEYS,
  createInitialBoard,
  replayDecisions,
  sameMove,
  moveKey,
  openingKey,
  positionKey,
  extractMoveFeatures,
  buildCandidateSet,
  createEngine,
  getStatsBonus,
  applyGameOutcome,
  createDefaultModel,
  normalizeModel,
  getMultiplier,
  colorOf,
};
