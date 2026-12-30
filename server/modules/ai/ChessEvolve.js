/**
 * 中国象棋「进化」档专用强化引擎
 *
 * 与困难档（AIManager.chessAIHard，固定 2–4 层 + 走法限制）解耦：
 * 本模块只在 difficulty === 'evolve' 时启用，用时间预算驱动迭代加深 Alpha-Beta，
 * 并将在线学习倍率与开局/局面统计注入评估与根层排序。
 */
const ChessModel = require('./ChessModel');

const MATE_SCORE = 1e8;
const TIMEOUT = Symbol('chess-evolve-timeout');

class SearchTimeout extends Error {
  constructor() {
    super('chess evolve search timeout');
    this.code = 'TIMEOUT';
  }
}

function mulValue(mul, key) {
  const v = mul && mul[key];
  return Number.isFinite(v) ? v : 1;
}

/** 将帅周围 8 格己方护卫数 */
function kingGuards(board, col, ai) {
  const king = col === 'r' ? 'r-shuai' : 'b-jiang';
  for (let r = 0; r < 10; r++) {
    for (let c = 0; c < 9; c++) {
      if (board[r][c] !== king) continue;
      let guards = 0;
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          if (dr === 0 && dc === 0) continue;
          const nr = r + dr;
          const nc = c + dc;
          if (nr < 0 || nr >= 10 || nc < 0 || nc >= 9) continue;
          if (ai.chessColor(board[nr][nc]) === col) guards++;
        }
      }
      return guards;
    }
  }
  return 0;
}

/** 静态评估：学习倍率作用于子力、位置、将军、机动性与将帅安全 */
function evaluate(ai, board, aiCol, mul) {
  const opCol = aiCol === 'r' ? 'b' : 'r';
  let score = 0;
  let aiVal = 0;
  let opVal = 0;
  const isR = aiCol === 'r';

  for (const p of ai.chessPieces(board, aiCol)) {
    const tp = ai.chessType(board[p.r][p.c]);
    aiVal += ai.chessPieceValue(tp);
    score += ai.chessPosBonus(tp, p.r, p.c, isR) * mulValue(mul, 'posBonus');
  }
  for (const p of ai.chessPieces(board, opCol)) {
    const tp = ai.chessType(board[p.r][p.c]);
    opVal += ai.chessPieceValue(tp);
    score -= ai.chessPosBonus(tp, p.r, p.c, !isR) * mulValue(mul, 'posBonus');
  }
  score += (aiVal - opVal) * 10 * mulValue(mul, 'pieceValue');

  const checkWeight = 200 * mulValue(mul, 'checkBonus');
  if (ai.chessCheck(board, opCol)) score += checkWeight;
  if (ai.chessCheck(board, aiCol)) score -= checkWeight;

  // 机动性与将帅护卫较贵，仅叶子节点计算
  const aiMobility = ai.chessAllLegal(board, aiCol).length;
  const opMobility = ai.chessAllLegal(board, opCol).length;
  score += (aiMobility - opMobility) * 1.5 * mulValue(mul, 'mobility');
  score += (kingGuards(board, aiCol, ai) - kingGuards(board, opCol, ai)) * 12 * mulValue(mul, 'kingSafety');
  return score;
}

/** 根层着法排序：基线分 + 学习倍率修正 + 统计加分 */
function scoreRootMove(ai, board, mv, aiCol, opCol, mul, statsModel) {
  const base = ai.chessScoreMove(board, mv.fromR, mv.fromC, mv.toR, mv.toC, aiCol, opCol);
  const captured = board[mv.toR][mv.toC];
  const movingVal = ai.chessPieceValue(ai.chessType(board[mv.fromR][mv.fromC]));
  const capturedVal = captured ? ai.chessPieceValue(ai.chessType(captured)) : 0;
  let adjusted = base;
  if (captured) adjusted += capturedVal * 10 * (mulValue(mul, 'captureOrder') - 1);
  if (ai.chessMoveWillBeCaptured(board, mv.fromR, mv.fromC, mv.toR, mv.toC, opCol)) {
    adjusted += (captured ? Math.max(0, capturedVal - movingVal) : movingVal) * 8 * (mulValue(mul, 'threatPenalty') - 1);
  }
  if (statsModel && statsModel.samples > 0) {
    adjusted += ChessModel.getStatsBonus(statsModel, ai, board, mv, aiCol, {});
  }
  return adjusted;
}

function orderedRootMoves(ai, board, aiCol, limit, mul, statsModel) {
  const opCol = aiCol === 'r' ? 'b' : 'r';
  const all = ai.chessOrderedMoves(board, aiCol);
  const scored = all.map((mv) => ({
    ...mv,
    score: scoreRootMove(ai, board, mv, aiCol, opCol, mul, statsModel),
  }));
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, Math.max(1, limit));
}

/** 迭代加深 Alpha-Beta；将死立即截断 */
function iterativeDeepening(ai, board, aiCol, options) {
  const { deadline, maxDepth, rootMoves, moveLimit, mul } = options;
  const opCol = aiCol === 'r' ? 'b' : 'r';
  let bestMove = rootMoves[0] || null;
  let bestScore = -Infinity;
  let nodes = 0;

  function checkTime() {
    if ((++nodes & 15) === 0 && Date.now() > deadline) throw new SearchTimeout();
  }

  function alphaBeta(depth, alpha, beta, maximizing, ply) {
    checkTime();
    const col = maximizing ? aiCol : opCol;
    const moves = ai.chessOrderedMoves(board, col, depth >= 3 ? Math.min(10, moveLimit) : moveLimit);
    if (moves.length === 0) {
      if (ai.chessCheck(board, col)) return maximizing ? -(MATE_SCORE - ply) : MATE_SCORE - ply;
      return evaluate(ai, board, aiCol, mul);
    }
    if (depth <= 0) return evaluate(ai, board, aiCol, mul);

    let best = maximizing ? -Infinity : Infinity;
    for (const mv of moves) {
      const captured = ai.chessDoMove(board, mv.fromR, mv.fromC, mv.toR, mv.toC);
      let score;
      try {
        // 若一步将死，无需继续加深
        if (!ai.chessAllLegal(board, maximizing ? opCol : aiCol).length &&
            ai.chessCheck(board, maximizing ? opCol : aiCol)) {
          score = maximizing ? MATE_SCORE - ply - 1 : -(MATE_SCORE - ply - 1);
        } else {
          score = alphaBeta(depth - 1, alpha, beta, !maximizing, ply + 1);
        }
      } finally {
        ai.chessUndoMove(board, mv.fromR, mv.fromC, mv.toR, mv.toC, captured);
      }
      if (maximizing) {
        if (score > best) best = score;
        alpha = Math.max(alpha, best);
      } else {
        if (score < best) best = score;
        beta = Math.min(beta, best);
      }
      if (beta <= alpha) break;
    }
    return best;
  }

  let completedDepth = 0;
  for (let depth = 2; depth <= maxDepth; depth++) {
    if (Date.now() > deadline) break;
    try {
      let alpha = -Infinity;
      for (const mv of rootMoves) {
        const captured = ai.chessDoMove(board, mv.fromR, mv.fromC, mv.toR, mv.toC);
        let score;
        try {
          if (!ai.chessAllLegal(board, opCol).length && ai.chessCheck(board, opCol)) {
            score = MATE_SCORE - 1;
          } else {
            score = alphaBeta(depth - 1, alpha, Infinity, false, 1);
          }
        } finally {
          ai.chessUndoMove(board, mv.fromR, mv.fromC, mv.toR, mv.toC, captured);
        }
        mv.score = score;
        alpha = Math.max(alpha, score);
      }
      rootMoves.sort((a, b) => b.score - a.score);
      bestMove = { fromR: rootMoves[0].fromR, fromC: rootMoves[0].fromC, toR: rootMoves[0].toR, toC: rootMoves[0].toC };
      bestScore = rootMoves[0].score;
      completedDepth = depth;
      if (bestScore >= MATE_SCORE - 100 || Date.now() > deadline) break;
    } catch (err) {
      if (err.code === 'TIMEOUT') break;
      throw err;
    }
  }
  return { move: bestMove, score: bestScore, depth: completedDepth, nodes };
}

/**
 * 进化档入口：返回 { fromR, fromC, toR, toC }。
 * mul / statsModel 由 AIManager 注入，保证在线学习权重在评估与排序中生效。
 */
function chooseMove(ai, rawBoard, aiCol, options = {}) {
  const board = rawBoard.map((row) => row.slice());
  const cfg = options.config || {};
  const mul = options.mul || {};
  const statsModel = options.statsModel || null;
  const timeBudgetMs = Math.max(50, Number(cfg.timeBudgetMs) || 380);
  const maxDepth = Math.max(2, Math.min(6, Number(cfg.maxDepth) || 4));
  const candidateLimit = Math.max(6, Math.min(24, Number(cfg.candidateLimit) || 14));
  const moveLimit = Math.max(8, Math.min(24, Number(cfg.moveLimit) || 14));
  const deadline = Date.now() + timeBudgetMs;
  const opCol = aiCol === 'r' ? 'b' : 'r';

  const rootMoves = orderedRootMoves(ai, board, aiCol, candidateLimit, mul, statsModel);
  if (rootMoves.length === 0) return ai.chessAIMedium(board, aiCol);

  // 一步将死直接落子
  for (const mv of rootMoves.slice(0, 4)) {
    if (mv.score >= MATE_SCORE - 100) {
      return { fromR: mv.fromR, fromC: mv.fromC, toR: mv.toR, toC: mv.toC };
    }
  }

  const result = iterativeDeepening(ai, board, aiCol, {
    deadline,
    maxDepth,
    moveLimit,
    mul,
    rootMoves,
  });
  return result.move || { fromR: rootMoves[0].fromR, fromC: rootMoves[0].fromC, toR: rootMoves[0].toR, toC: rootMoves[0].toC };
}

module.exports = { chooseMove, iterativeDeepening, evaluate, orderedRootMoves, SearchTimeout };
