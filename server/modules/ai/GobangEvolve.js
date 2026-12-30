/**
 * 五子棋「进化」档专用强化引擎
 *
 * 与困难档（AIManager.getGobangHardMove）完全解耦：hard 的行为与配置保持不变，
 * 本模块只在 difficulty === 'evolve' 时启用。保留并复用既有在线学习权重与统计加分
 * （通过 ai.evaluateBoardAdvanced / ai.evaluateCandidatePositionEnhanced / ai.evaluatePosition），
 * 在此之上补齐真正决定棋力的搜索能力：
 *
 * 1. 即时战术：一步连五、封堵对手连五、活四/双四/四三/双活三必胜点；
 * 2. VCF 威胁空间搜索：连续冲四/活四逼胜，同时识别对手的 VCF 并优先封堵起点；
 * 3. 迭代加深 Alpha-Beta：带时间预算、PV 着法排序与胜负立即截断，
 *    把思考时间换成实际搜索深度，而不是固定的 4–6 层。
 */

const DIRS = [[0, 1], [1, 0], [1, 1], [1, -1]];
const WIN_SCORE = 1e9;
const TIMEOUT = Symbol('evolve-timeout');

class SearchTimeout extends Error {
  constructor() {
    super('evolve search timeout');
    this.code = 'TIMEOUT';
  }
}

function inBoard(board, r, c) {
  return r >= 0 && r < board.length && c >= 0 && c < board[0].length;
}

/** 距任意已有棋子 radius 格内的空位集合（去重） */
function nearbyEmpty(board, radius = 2) {
  const seen = new Set();
  const cells = [];
  for (let r = 0; r < board.length; r++) {
    for (let c = 0; c < board[0].length; c++) {
      if (board[r][c] === 0) continue;
      for (let dr = -radius; dr <= radius; dr++) {
        for (let dc = -radius; dc <= radius; dc++) {
          const nr = r + dr;
          const nc = c + dc;
          const key = nr * 32 + nc;
          if (!inBoard(board, nr, nc) || board[nr][nc] !== 0 || seen.has(key)) continue;
          seen.add(key);
          cells.push({ r: nr, c: nc });
        }
      }
    }
  }
  return cells;
}

/** 以最后落点为中心检查是否形成五连（O(1)） */
function isFiveAt(board, r, c, player) {
  for (const [dr, dc] of DIRS) {
    let count = 1;
    for (let i = 1; i < 5; i++) {
      const nr = r + dr * i;
      const nc = c + dc * i;
      if (!inBoard(board, nr, nc) || board[nr][nc] !== player) break;
      count++;
    }
    for (let i = 1; i < 5; i++) {
      const nr = r - dr * i;
      const nc = c - dc * i;
      if (!inBoard(board, nr, nc) || board[nr][nc] !== player) break;
      count++;
    }
    if (count >= 5) return true;
  }
  return false;
}

/** 所有能一步连五的空位 */
function winningPoints(board, player, cells) {
  const pool = cells || nearbyEmpty(board, 1);
  const points = [];
  for (const cell of pool) {
    board[cell.r][cell.c] = player;
    const win = isFiveAt(board, cell.r, cell.c, player);
    board[cell.r][cell.c] = 0;
    if (win) points.push(cell);
  }
  return points;
}

/**
 * 一步能形成「冲四或活四」（即落子后至少产生一个成五点）的落点。
 * 活四会产生两个成五点，冲四产生一个。
 */
function fourPoints(board, player, cells, deadline) {
  const pool = cells || nearbyEmpty(board, 2);
  const points = [];
  for (let i = 0; i < pool.length; i++) {
    if (deadline && (i & 7) === 0 && Date.now() > deadline) break;
    const cell = pool[i];
    board[cell.r][cell.c] = player;
    const threats = winningPoints(board, player, nearbyEmpty(board, 1));
    board[cell.r][cell.c] = 0;
    if (threats.length > 0) points.push({ ...cell, threats: threats.length });
  }
  points.sort((a, b) => b.threats - a.threats);
  return points;
}

/** 根层必胜战术：落子后形成活四 / 双冲四 / 四三 / 双活三 */
function findDecisiveMove(ai, board, player, cells, deadline) {
  const beforeLiveThree = ai.countLiveThree(board, player);
  const beforeRushFour = ai.hasRushFour(board, player) ? 1 : 0;
  let best = null;
  let bestScore = 0;

  for (let i = 0; i < cells.length; i++) {
    if (deadline && (i & 7) === 0 && Date.now() > deadline) break;
    const cell = cells[i];
    board[cell.r][cell.c] = player;
    const fives = winningPoints(board, player, nearbyEmpty(board, 1)).length;
    const rushFour = ai.hasRushFour(board, player) ? 1 : 0;
    const liveThree = ai.countLiveThree(board, player);
    board[cell.r][cell.c] = 0;

    const newRushFour = rushFour - beforeRushFour;
    const newLiveThree = liveThree - beforeLiveThree;
    let score = 0;
    // 活四 / 双冲四：产生两个以上成五点，对手无法同时封堵
    if (fives >= 2) score = 4;
    // 四三 / 双活三：强制胜势
    else if ((newRushFour >= 1 && newLiveThree >= 1) || newLiveThree >= 2) score = 3;

    if (score > bestScore) {
      bestScore = score;
      best = { r: cell.r, c: cell.c };
    }
  }
  return bestScore >= 3 ? best : null;
}

/**
 * VCF（Victory by Continuous Fours）：连续冲四 / 活四逼胜。
 * 返回攻击方的必胜首着，找不到返回 null。
 */
function vcfSearch(board, attacker, defender, depth, deadline, branchLimit = 4) {
  if (depth <= 0) return null;
  if (Date.now() > deadline) throw new SearchTimeout();

  const wins = winningPoints(board, attacker);
  if (wins.length > 0) return wins[0];

  const fours = fourPoints(board, attacker, nearbyEmpty(board, 2), deadline);
  for (let i = 0; i < Math.min(branchLimit, fours.length); i++) {
    const move = fours[i];
    board[move.r][move.c] = attacker;

    // 若防守方自己能一步连五，则此冲四不具强制性
    const defenderWins = winningPoints(board, defender, nearbyEmpty(board, 1));
    let success = false;
    if (defenderWins.length === 0) {
      const threats = winningPoints(board, attacker, nearbyEmpty(board, 1));
      if (threats.length >= 2) {
        // 活四或双冲四，防守方堵不完
        success = true;
      } else if (threats.length === 1) {
        // 防守方唯一应手，继续逼胜
        const reply = threats[0];
        board[reply.r][reply.c] = defender;
        try {
          success = Boolean(vcfSearch(board, attacker, defender, depth - 1, deadline, branchLimit));
        } finally {
          board[reply.r][reply.c] = 0;
        }
      }
    }
    board[move.r][move.c] = 0;
    if (success) return { r: move.r, c: move.c };
  }
  return null;
}

/** 快速着法排序分（内部节点使用，含学习倍率，不重复做全盘统计加分） */
function quickMoveScore(ai, board, r, c, player) {
  const opponent = player === 1 ? 2 : 1;
  let score = 0;
  board[r][c] = player;
  score += ai.evaluatePosition(board, r, c, player) * 2.5;
  board[r][c] = 0;
  board[r][c] = opponent;
  score += ai.evaluatePosition(board, r, c, opponent) * 1.2;
  board[r][c] = 0;
  return score;
}

/** 内部节点候选生成与排序 */
function orderedMoves(ai, board, player, limit, pvMove) {
  const cells = nearbyEmpty(board, 2);
  const scored = cells.map((cell) => ({
    r: cell.r,
    c: cell.c,
    score: quickMoveScore(ai, board, cell.r, cell.c, player),
  }));
  scored.sort((a, b) => b.score - a.score);
  const moves = scored.slice(0, limit);
  if (pvMove) {
    const idx = moves.findIndex((m) => m.r === pvMove.r && m.c === pvMove.c);
    if (idx > 0) {
      const [pv] = moves.splice(idx, 1);
      moves.unshift(pv);
    }
  }
  return moves;
}

/**
 * 迭代加深 Alpha-Beta 搜索。
 * 评估沿用 AIManager.evaluateBoardAdvanced，因此学习倍率全程生效。
 */
function iterativeDeepening(ai, board, player, options) {
  const { deadline, maxDepth, candidateLimit, rootMoves } = options;
  const opponent = player === 1 ? 2 : 1;
  let bestMove = rootMoves[0] || null;
  let bestScore = -Infinity;
  let nodes = 0;

  function checkTime() {
    if ((++nodes & 255) === 0 && Date.now() > deadline) throw new SearchTimeout();
  }

  function alphaBeta(depth, alpha, beta, maximizing, ply, pvMove) {
    checkTime();
    if (depth <= 0 || board.every((row) => row.every((v) => v !== 0))) {
      return { score: ai.evaluateBoardAdvanced(board, player), move: null };
    }

    const side = maximizing ? player : opponent;
    const moves = orderedMoves(ai, board, side, depth >= 3 ? 8 : 6, pvMove);
    if (moves.length === 0) {
      return { score: ai.evaluateBoardAdvanced(board, player), move: null };
    }

    let best = maximizing ? -Infinity : Infinity;
    let bestChild = null;

    for (const cell of moves) {
      board[cell.r][cell.c] = side;
      // 立即判定连五，避免把已终局局面交给静态评估
      const won = isFiveAt(board, cell.r, cell.c, side);
      let score;
      if (won) {
        score = maximizing ? WIN_SCORE - ply : -(WIN_SCORE - ply);
      } else {
        score = alphaBeta(depth - 1, alpha, beta, !maximizing, ply + 1, null).score;
      }
      board[cell.r][cell.c] = 0;

      if (maximizing) {
        if (score > best) { best = score; bestChild = { r: cell.r, c: cell.c }; }
        alpha = Math.max(alpha, best);
      } else {
        if (score < best) { best = score; bestChild = { r: cell.r, c: cell.c }; }
        beta = Math.min(beta, best);
      }
      if (beta <= alpha) break;
    }
    return { score: best, move: bestChild };
  }

  let completedDepth = 0;
  for (let depth = 2; depth <= maxDepth; depth++) {
    if (Date.now() > deadline) break;
    try {
      let alpha = -Infinity;
      const scoredRoot = [];
      for (const cell of rootMoves) {
        board[cell.r][cell.c] = player;
        const won = isFiveAt(board, cell.r, cell.c, player);
        let score;
        if (won) {
          score = WIN_SCORE - 1;
        } else {
          try {
            score = alphaBeta(depth - 1, alpha, Infinity, false, 1, null).score;
          } catch (err) {
            board[cell.r][cell.c] = 0;
            throw err;
          }
        }
        board[cell.r][cell.c] = 0;
        scoredRoot.push({ ...cell, score });
        alpha = Math.max(alpha, score);
      }
      scoredRoot.sort((a, b) => b.score - a.score);
      rootMoves.length = 0;
      rootMoves.push(...scoredRoot);
      bestMove = { r: rootMoves[0].r, c: rootMoves[0].c };
      bestScore = rootMoves[0].score;
      completedDepth = depth;
      if (bestScore >= WIN_SCORE - 100) break;
      if (Date.now() > deadline) break;
    } catch (err) {
      if (err.code === 'TIMEOUT') break;
      throw err;
    }
  }
  return { move: bestMove, score: bestScore, depth: completedDepth, nodes };
}

/**
 * 进化档入口：返回 { r, c } 落点。
 * 所有启发式评估都经由 ai 实例执行，因此在线学习倍率与开局/局面统计全程生效。
 */
function chooseMove(ai, rawBoard, player, options = {}) {
  // 在副本上搜索：超时或异常中断时绝不污染调用方的棋盘对象
  const board = rawBoard.map((row) => row.slice());
  const opponent = player === 1 ? 2 : 1;
  const cfg = options.config || {};
  const timeBudgetMs = Math.max(50, Number(cfg.timeBudgetMs) || 450);
  const maxDepth = Math.max(2, Math.min(12, Number(cfg.maxDepth) || 8));
  const candidateLimit = Math.max(6, Math.min(30, Number(cfg.candidateLimit) || 16));
  const vcfMaxDepth = Math.max(2, Math.min(12, Number(cfg.vcfMaxDepth) || 8));
  const vcfBranchLimit = Math.max(1, Math.min(8, Number(cfg.vcfBranchLimit) || 4));
  const deadline = Date.now() + timeBudgetMs;
  const cells = nearbyEmpty(board, 2);
  if (cells.length === 0) {
    return { r: Math.floor(board.length / 2), c: Math.floor(board[0].length / 2) };
  }

  // 1) 一步连五 / 封堵对手一步连五
  const myWins = winningPoints(board, player, cells);
  if (myWins.length > 0) return { r: myWins[0].r, c: myWins[0].c };
  const oppWins = winningPoints(board, opponent, cells);
  if (oppWins.length === 1) return { r: oppWins[0].r, c: oppWins[0].c };

  // 2) 必胜战术（活四 / 四三 / 双活三）
  const tacticDeadline = Math.min(deadline, Date.now() + Math.floor(timeBudgetMs * 0.25));
  const decisive = findDecisiveMove(ai, board, player, cells, tacticDeadline);
  if (decisive) return decisive;

  // 3) VCF 逼胜：先算自己，再防对手
  const vcfDeadline = Math.min(deadline, Date.now() + Math.floor(timeBudgetMs * 0.5));
  try {
    const myVcf = vcfSearch(board, player, opponent, vcfMaxDepth, vcfDeadline, vcfBranchLimit);
    if (myVcf) return myVcf;
    const oppVcf = vcfSearch(board, opponent, player, vcfMaxDepth, vcfDeadline, vcfBranchLimit);
    if (oppVcf) return { r: oppVcf.r, c: oppVcf.c };
  } catch (err) {
    if (err.code !== 'TIMEOUT') throw err;
  }

  // 4) 迭代加深 Alpha-Beta：根层候选叠加学习权重与统计加分
  const scored = cells.map((cell) => ({
    r: cell.r,
    c: cell.c,
    score: ai.evaluateCandidatePositionEnhanced(board, cell.r, cell.c, player),
  }));
  scored.sort((a, b) => b.score - a.score);
  const rootMoves = scored.slice(0, candidateLimit);
  // 对手多处连五点已无法全堵，把生机点纳入候选，交由搜索权衡反击
  for (const w of oppWins) {
    if (!rootMoves.some((m) => m.r === w.r && m.c === w.c)) rootMoves.push({ r: w.r, c: w.c, score: 0 });
  }
  if (rootMoves.length === 0) return { r: cells[0].r, c: cells[0].c };

  const result = iterativeDeepening(ai, board, player, {
    deadline,
    maxDepth,
    candidateLimit,
    rootMoves,
  });
  return result.move || { r: rootMoves[0].r, c: rootMoves[0].c };
}

module.exports = {
  chooseMove,
  iterativeDeepening,
  orderedMoves,
  vcfSearch,
  winningPoints,
  fourPoints,
  nearbyEmpty,
  isFiveAt,
  SearchTimeout,
};
