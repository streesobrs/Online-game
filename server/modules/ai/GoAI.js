/**
 * 围棋 AI 引擎（easy / medium / hard / evolve 四档，主线程与 AI Worker 共用）
 *
 * 设计目标：让围棋 AI 真的按围棋逻辑下棋——
 *   1. 所有落子都经真实规则校验（占位 / 自杀 / 打劫），搜索时按真实提子模拟；
 *   2. 着法先验覆盖围棋核心要素：提子、打吃、救子（长气/连接）、避免自紧气、
 *      不填自己的眼、连接与分断、气数、星位/三四线布局大场；
 *   3. hard / evolve 在真实规则下做 Alpha-Beta 搜索（局面评估 = 子 + 距离势力），
 *      残局无明显增益且无战术时停一手（Pass）；
 *   4. hard / evolve 的评分乘入在线学习倍率，evolve 额外叠加开局库/局面统计加分。
 *
 * 难度差异：
 *   easy   —— 合法着法中按先验做高随机度挑选（保留初学者式随手，但不会自杀/乱填眼）
 *   medium —— 先验 top 候选按 softmax 随机挑选，基本战术（提子/救子）很少漏
 *   hard   —— 2 层 Alpha-Beta（我走 + 对手最佳应手），时间预算约 180ms
 *   evolve —— 迭代加深 2~4 层 + 更大根候选池 + 学习权重/统计加分，预算约 420ms
 */
const GoRules = require('../go/GoRules');

const { EMPTY, BLACK, WHITE } = GoRules;

const DEFAULT_WEIGHTS = {
  captureScale: 1,    // 提子
  atariScale: 1,      // 打吃
  saveScale: 1,       // 救子（己方块被打吃）
  libertyScale: 1,    // 气数
  connectionScale: 1, // 连接己方棋块
  cutScale: 1,        // 贴近/分断对方
  openingScale: 1,    // 布局大场（星位 / 三四线）
  safetyScale: 1,     // 避免自紧气与自填眼
  influenceScale: 1,  // 邻域影响力 / 局面势力评估
};

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

function weightOf(weights, key) {
  const v = weights && weights[key];
  return Number.isFinite(v) && v > 0 ? v : 1;
}

function normalizeWeights(weights) {
  const out = {};
  for (const key of Object.keys(DEFAULT_WEIGHTS)) {
    const v = weights && Number(weights[key]);
    out[key] = Number.isFinite(v) && v > 0 ? v : 1;
  }
  return out;
}

function starLines(size) {
  if (size === 21 || size === 19) return [3, 9, 15];
  const edge = Math.max(2, Math.round(size * 0.16));
  return [edge, Math.floor(size / 2), size - 1 - edge];
}

function starPointsFor(size) {
  const lines = starLines(size);
  const pts = [];
  for (const r of lines) {
    for (const c of lines) {
      if (r >= 0 && r < size && c >= 0 && c < size) pts.push({ r, c });
    }
  }
  return pts;
}

function isStarPoint(r, c, size) {
  const lines = starLines(size);
  return lines.includes(r) && lines.includes(c);
}

/** 布局/位置感评分：偏好三四线与星位，早期避免一线/二线过低位置 */
function positionScore(r, c, size, totalStones) {
  const line = Math.min(r, c, size - 1 - r, size - 1 - c);
  const early = Math.max(0, 1 - totalStones / 60);
  let s = 0;
  if (line === 0) s -= 16 + early * 16;
  else if (line === 1) s -= 4 + early * 12;
  else if (line === 2) s += 2 + early * 4;
  else if (line === 3) s += 5 + early * 12;
  else if (line === 4) s += 4 + early * 8;
  else if (line === 5) s += 1 + early * 2;
  else s -= early * 3;
  if (isStarPoint(r, c, size)) s += 4 + early * 22;
  return s;
}

/** 己方真眼近似：四邻全是己方（边界算己方），四个斜角至少三个是己方或边界 */
function isOwnEye(board, r, c, player) {
  const size = board.length;
  for (let i = 0; i < 4; i++) {
    const nr = r + GoRules.DIRS[i][0];
    const nc = c + GoRules.DIRS[i][1];
    if (nr < 0 || nr >= size || nc < 0 || nc >= size) continue;
    if (board[nr][nc] !== player) return false;
  }
  let diagOwn = 0;
  for (const [dr, dc] of [[-1, -1], [-1, 1], [1, -1], [1, 1]]) {
    const nr = r + dr;
    const nc = c + dc;
    if (nr < 0 || nr >= size || nc < 0 || nc >= size) diagOwn++;
    else if (board[nr][nc] === player) diagOwn++;
  }
  return diagOwn >= 3;
}

/** 候选点集合：已有棋子 2 格范围内的空点；开局少量子时把星位也纳入 */
function collectCells(board) {
  const size = board.length;
  const stones = GoRules.countStones(board);
  if (stones === 0) {
    const center = size >> 1;
    return [{ r: center, c: center }, ...starPointsFor(size)];
  }
  const seen = new Set();
  const cells = [];
  const add = (r, c) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    if (board[r][c] !== 0) return;
    const k = r * size + c;
    if (seen.has(k)) return;
    seen.add(k);
    cells.push({ r, c });
  };
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (board[r][c] === 0) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          if (Math.abs(dr) + Math.abs(dc) > 3) continue;
          add(r + dr, c + dc);
        }
      }
    }
  }
  if (stones <= 10) {
    for (const p of starPointsFor(size)) add(p.r, p.c);
  }
  if (cells.length === 0) {
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (board[r][c] === 0) cells.push({ r, c });
      }
    }
  }
  return cells;
}

/**
 * 落点试探（会临时修改 board 并完整还原，调用方传副本或只读使用均可）
 * 返回 null 表示非法落子（占位 / 自杀）。
 */
function probeMove(board, r, c, player, weights, totalStones) {
  const size = board.length;
  if (r < 0 || r >= size || c < 0 || c >= size || board[r][c] !== EMPTY) return null;
  const w = weights || DEFAULT_WEIGHTS;
  const stones = totalStones == null ? GoRules.countStones(board) : totalStones;
  const opp = player === BLACK ? WHITE : BLACK;

  // 1) 落子前收集相邻敌我棋块（去重）
  const seenOwn = new Set();
  const seenOpp = new Set();
  let connectGroups = 0;
  let cutGroups = 0;
  let captured = 0;
  let atariThreat = 0;
  const adjacentOwn = [];
  const adjacentOpp = [];
  for (let i = 0; i < 4; i++) {
    const nr = r + GoRules.DIRS[i][0];
    const nc = c + GoRules.DIRS[i][1];
    if (nr < 0 || nr >= size || nc < 0 || nc >= size) continue;
    const v = board[nr][nc];
    if (v === player) {
      const key = nr * size + nc;
      if (seenOwn.has(key)) continue;
      const g = GoRules.getGroup(board, nr, nc);
      for (const s of g.stones) seenOwn.add(s.r * size + s.c);
      adjacentOwn.push(g);
      connectGroups++;
    } else if (v === opp) {
      const key = nr * size + nc;
      if (seenOpp.has(key)) continue;
      const g = GoRules.getGroup(board, nr, nc);
      for (const s of g.stones) seenOpp.add(s.r * size + s.c);
      adjacentOpp.push(g);
      cutGroups++;
      if (g.liberties === 1) captured += g.stones.length;
      else if (g.liberties === 2) atariThreat += g.stones.length;
    }
  }

  // 2) 眼形判断与局部气（落子前该点四邻空点数）
  const eye = isOwnEye(board, r, c, player);
  let localEmpty = 0;
  for (let i = 0; i < 4; i++) {
    const nr = r + GoRules.DIRS[i][0];
    const nc = c + GoRules.DIRS[i][1];
    if (nr >= 0 && nr < size && nc >= 0 && nc < size && board[nr][nc] === EMPTY) localEmpty++;
  }

  // 3) 落子并模拟提子
  board[r][c] = player;
  const capturedList = [];
  for (const g of adjacentOpp) {
    if (g.liberties === 1) {
      for (const s of g.stones) {
        board[s.r][s.c] = EMPTY;
        capturedList.push(s);
      }
    }
  }

  const own = GoRules.getGroup(board, r, c);
  const illegal = own.liberties === 0;
  if (illegal) {
    for (const s of capturedList) board[s.r][s.c] = opp;
    board[r][c] = EMPTY;
    return null;
  }

  const ownLiberties = own.liberties;
  const ownSize = own.stones.length;
  const selfAtari = captured === 0 && ownLiberties === 1;
  // 自紧气时"打吃对方"是假威胁（对方先提掉自己），不计入打吃收益；同时给打吃规模设上限避免巨块虚高
  const effectiveAtari = selfAtari ? 0 : Math.min(atariThreat, 8);

  // 4) 救子：落子前只剩 1 气的相邻己方块，落子后合并成 >=2 气
  let saved = 0;
  for (const g of adjacentOwn) {
    if (g.liberties === 1 && ownLiberties >= 2) saved += g.stones.length;
  }

  // 5) 周围 8 邻点统计（还原前，排除被提子后的空点误差可忽略）
  let ownNbr = 0;
  let oppNbr = 0;
  let emptyNbr = 0;
  for (let dr = -1; dr <= 1; dr++) {
    for (let dc = -1; dc <= 1; dc++) {
      if (dr === 0 && dc === 0) continue;
      const nr = r + dr;
      const nc = c + dc;
      if (nr < 0 || nr >= size || nc < 0 || nc >= size) continue;
      const v = board[nr][nc];
      if (v === player) ownNbr++;
      else if (v === opp) oppNbr++;
      else emptyNbr++;
    }
  }

  // 6) 还原棋盘
  for (const s of capturedList) board[s.r][s.c] = opp;
  board[r][c] = EMPTY;

  const posScore = positionScore(r, c, size, stones);
  const proximityFactor = stones < 10 ? 0.5 : 1;

  const features = {
    captureScale: Math.min(3, captured / 2),
    atariScale: Math.min(3, effectiveAtari / 3),
    saveScale: Math.min(3, saved / 3),
    libertyScale: clamp((localEmpty - 2) / 2 + (ownLiberties >= 2 ? 0.5 : 0), -1, 2),
    connectionScale: clamp((connectGroups - 1) / 2, 0, 2),
    cutScale: clamp(cutGroups / 3, 0, 2),
    openingScale: clamp(posScore / 15, -2, 2.5),
    safetyScale: eye ? -1 : (selfAtari ? -0.8 : 0.4),
    influenceScale: clamp((ownNbr - oppNbr) / 4, -1.5, 2),
  };

  let score = 0;
  score += captured * 1000 * weightOf(w, 'captureScale');
  score += effectiveAtari * 85 * weightOf(w, 'atariScale');
  score += saved * 380 * weightOf(w, 'saveScale');
  if (eye) score -= 900 * weightOf(w, 'safetyScale');
  if (selfAtari) score -= (150 + ownSize * 45) * weightOf(w, 'safetyScale');
  score += (localEmpty * 20 + Math.min(ownLiberties, 4) * 8) * weightOf(w, 'libertyScale');
  score += Math.min(connectGroups - 1, 3) * 38 * weightOf(w, 'connectionScale');
  score += Math.min(cutGroups, 4) * 20 * weightOf(w, 'cutScale');
  score += posScore * weightOf(w, 'openingScale');
  score += (ownNbr * 10 + oppNbr * 8 + emptyNbr * 2) * weightOf(w, 'influenceScale') * proximityFactor;

  return {
    score,
    features,
    capturedStones: captured,
    captured: capturedList,
    saved,
    atariThreat,
    selfAtari,
    eye,
    ownLiberties,
    ownSize,
    connectGroups,
    cutGroups,
    tactical: captured > 0 || saved > 0 || effectiveAtari > 0,
  };
}

/**
 * 静态局面评估（子 + 距离势力）：
 * 对每个空点按到最近黑/白子的曼哈顿距离差分配势力，返回 `player` 视角的目数差（含贴目）。
 * 用两次多源 BFS 完成，复杂度 O(n)，适合搜索叶节点。
 */
function evaluateBoard(board, player, weights) {
  const size = board.length;
  const n = size * size;
  const dB = new Int16Array(n).fill(30000);
  const dW = new Int16Array(n).fill(30000);
  const queue = new Int32Array(n);

  const bfs = (color, dist) => {
    let head = 0;
    let tail = 0;
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (board[r][c] === color) {
          const idx = r * size + c;
          dist[idx] = 0;
          queue[tail++] = idx;
        }
      }
    }
    while (head < tail) {
      const idx = queue[head++];
      const d = dist[idx] + 1;
      const r = (idx / size) | 0;
      const c = idx % size;
      if (r > 0) {
        const ni = idx - size;
        if (dist[ni] > d) { dist[ni] = d; queue[tail++] = ni; }
      }
      if (r < size - 1) {
        const ni = idx + size;
        if (dist[ni] > d) { dist[ni] = d; queue[tail++] = ni; }
      }
      if (c > 0) {
        const ni = idx - 1;
        if (dist[ni] > d) { dist[ni] = d; queue[tail++] = ni; }
      }
      if (c < size - 1) {
        const ni = idx + 1;
        if (dist[ni] > d) { dist[ni] = d; queue[tail++] = ni; }
      }
    }
  };
  bfs(BLACK, dB);
  bfs(WHITE, dW);

  const influence = weightOf(weights, 'influenceScale');
  // 势力只在局部生效（半径 R 之外视为中立），避免一枚棋子"辐射全盘"导致评估失真
  const R = 4;
  let black = 0;
  let white = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      const v = board[r][c];
      if (v === BLACK) { black += 1; continue; }
      if (v === WHITE) { white += 1; continue; }
      const idx = r * size + c;
      const db = Math.min(dB[idx], R);
      const dw = Math.min(dW[idx], R);
      if (db === R && dw === R) continue;
      if (db < dw) black += ((dw - db) / (dw + db)) * 0.35 * influence;
      else if (dw < db) white += ((db - dw) / (db + dw)) * 0.35 * influence;
    }
  }
  const diff = black - white - GoRules.KOMI;
  return player === BLACK ? diff : -diff;
}

const PRIOR_WEIGHT = 0.10;

function quickScore(board, r, c, color) {
  const size = board.length;
  const opp = color === BLACK ? WHITE : BLACK;
  let s = 0;
  for (let dr = -1; dr <= 1; dr++) {
    for (let dc = -1; dc <= 1; dc++) {
      if (dr === 0 && dc === 0) continue;
      const nr = r + dr;
      const nc = c + dc;
      if (nr < 0 || nr >= size || nc < 0 || nc >= size) continue;
      const v = board[nr][nc];
      if (v === color) s += 3;
      else if (v === opp) s += 2;
      else s += 0.2;
    }
  }
  return s;
}

/** 搜索内层候选：最后一手附近 2 格空点 + 附近棋块的 1~2 气要点（提子/逃子/打吃） */
function localMoveList(board, lastMove, color, limit) {
  const size = board.length;
  const seen = new Set();
  const cells = [];
  const add = (r, c) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    if (board[r][c] !== EMPTY) return;
    const k = r * size + c;
    if (seen.has(k)) return;
    seen.add(k);
    cells.push({ r, c });
  };
  if (lastMove) {
    for (let dr = -2; dr <= 2; dr++) {
      for (let dc = -2; dc <= 2; dc++) {
        if (Math.abs(dr) + Math.abs(dc) > 3) continue;
        add(lastMove.r + dr, lastMove.c + dc);
      }
    }
    const around = [[lastMove.r, lastMove.c]];
    for (const [dr, dc] of GoRules.DIRS) around.push([lastMove.r + dr, lastMove.c + dc]);
    for (const [ar, ac] of around) {
      if (ar < 0 || ar >= size || ac < 0 || ac >= size) continue;
      if (board[ar][ac] === EMPTY) continue;
      const g = GoRules.getGroup(board, ar, ac);
      if (g.liberties <= 2) {
        for (const p of g.libertyPoints) add(p.r, p.c);
      }
    }
  }
  const scored = cells.map((p) => ({ r: p.r, c: p.c, q: quickScore(board, p.r, p.c, color) }));
  scored.sort((a, b) => b.q - a.q);
  return scored.slice(0, limit);
}

function negamax(board, color, depth, alpha, beta, ctx, lastMove) {
  if ((++ctx.nodes & 15) === 0 && Date.now() > ctx.deadline) throw ctx.timeout;
  if (depth <= 0) return evaluateBoard(board, color, ctx.weights);
  const limit = depth >= 3 ? 6 : 5;
  const moves = localMoveList(board, lastMove, color, limit);
  if (moves.length === 0) return evaluateBoard(board, color, ctx.weights);

  let best = -Infinity;
  for (const m of moves) {
    const res = GoRules.applyMove(board, m.r, m.c, color, null);
    if (!res.ok) continue;
    let score;
    try {
      score = -negamax(board, color === BLACK ? WHITE : BLACK, depth - 1, -beta, -alpha, ctx, m);
    } finally {
      GoRules.undoMove(board, m.r, m.c, color, res.captured);
    }
    if (score > best) best = score;
    if (best > alpha) alpha = best;
    if (alpha >= beta) break;
  }
  return best === -Infinity ? evaluateBoard(board, color, ctx.weights) : best;
}

/** 根层搜索：对每个根候选做一次完整应手搜索，返回带分数的根候选（按分数排序） */
function searchRoot(board, player, roots, depth, ctx) {
  let alpha = -Infinity;
  const scored = [];
  for (const mv of roots) {
    const res = GoRules.applyMove(board, mv.r, mv.c, player, null);
    if (!res.ok) continue;
    let evalScore;
    try {
      evalScore = depth <= 1
        ? evaluateBoard(board, player, ctx.weights)
        : -negamax(board, player === BLACK ? WHITE : BLACK, depth - 1, -Infinity, alpha === -Infinity ? Infinity : -alpha, ctx, mv);
    } finally {
      GoRules.undoMove(board, mv.r, mv.c, player, res.captured);
    }
    // 搜索分与先验分融合：先验作为轻量正则，避免搜索被不完整局面评估带偏（如开局贴子）
    const score = evalScore + (Number.isFinite(mv.prior) ? mv.prior : 0) * PRIOR_WEIGHT;
    scored.push({ ...mv, evalScore, score });
    if (score > alpha) alpha = score;
  }
  scored.sort((a, b) => b.score - a.score || b.prior - a.prior);
  if (process.env.GO_AI_DEBUG) {
    console.log('[searchRoot depth=' + depth + ']', scored.map((m) => `${m.r},${m.c} prior=${Math.round(m.prior)} eval=${Number.isFinite(m.evalScore) ? m.evalScore.toFixed(1) : '-'}`).join(' | '));
  }
  return scored;
}

/** 按先验做 softmax 随机挑选（temperature 越小越贪心） */
function softmaxPick(pool, temperature) {
  if (pool.length === 0) return null;
  const maxPrior = Math.max(...pool.map((m) => m.prior));
  const weights = pool.map((m) => Math.exp(clamp((m.prior - maxPrior) / temperature, -30, 0)));
  const sum = weights.reduce((a, b) => a + b, 0) || 1;
  let roll = Math.random() * sum;
  for (let i = 0; i < pool.length; i++) {
    roll -= weights[i];
    if (roll <= 0) return pool[i];
  }
  return pool[pool.length - 1];
}

/**
 * 主入口：为 player 选择一手
 * @param {Object} ai - AIManager 实例（保留签名兼容）
 * @param {number[][]} rawBoard - 棋盘（不会被修改）
 * @param {number} player - 1 黑 / 2 白
 * @param {Object} options
 *   - difficulty: 'easy' | 'medium' | 'hard' | 'evolve'
 *   - weights / mul: 学习倍率
 *   - ko: 当前劫点 { r, c, color }
 *   - statsModel: 在线学习模型（可空）
 *   - config: { timeBudgetMs, maxDepth, candidateLimit }
 * @returns {{ r: number, c: number } | { pass: true } | null}
 */
function chooseMove(ai, rawBoard, player, options = {}) {
  const cfg = options.config || {};
  const weights = normalizeWeights(options.weights || options.mul || {});
  const difficulty = options.difficulty || 'hard';
  const ko = options.ko || null;
  const statsModel = options.statsModel || null;
  const board = rawBoard.map((row) => row.slice());
  const size = board.length;
  const stones = GoRules.countStones(board);

  if (stones === 0) {
    const center = size >> 1;
    return { r: center, c: center };
  }

  const cells = collectCells(board);
  const candidates = [];
  for (const cell of cells) {
    if (!GoRules.isLegalMove(board, cell.r, cell.c, player, ko).ok) continue;
    const probe = probeMove(board, cell.r, cell.c, player, weights, stones);
    if (!probe) continue;
    let prior = probe.score;
    if (statsModel && statsModel.samples > 0) {
      try {
        // 延迟加载避免与 GoModel 循环依赖
        const GoModel = require('./GoModel');
        prior += GoModel.getStatsBonus(statsModel, ai, board, cell, player, {});
      } catch (err) {
        // 统计加分失败不影响正常选点
      }
    }
    candidates.push({ r: cell.r, c: cell.c, prior, probe });
  }
  if (candidates.length === 0) return { pass: true };
  candidates.sort((a, b) => b.prior - a.prior);

  if (difficulty === 'easy') {
    // 简单档：明显提子基本会走，其余在较宽候选池中随机挑选（可下出缓手/俗手）
    const capture = candidates.find((m) => m.probe.capturedStones > 0);
    if (capture && Math.random() < 0.8) return { r: capture.r, c: capture.c };
    const poolSize = Math.max(8, Math.ceil(candidates.length * 0.4));
    const pick = softmaxPick(candidates.slice(0, Math.min(poolSize, candidates.length)), 140);
    return pick ? { r: pick.r, c: pick.c } : { pass: true };
  }

  if (difficulty === 'medium') {
    // 中等档：先验靠前者按 softmax 随机，提子/救子优先
    const best = candidates[0];
    if (best.probe.capturedStones > 0 && best.probe.capturedStones >= 2) {
      return { r: best.r, c: best.c };
    }
    const pick = softmaxPick(candidates.slice(0, Math.min(5, candidates.length)), 45);
    return pick ? { r: pick.r, c: pick.c } : { pass: true };
  }

  // hard / evolve：搜索
  const rootLimit = difficulty === 'evolve'
    ? Math.max(8, Math.min(24, Number(cfg.candidateLimit) || 16))
    : 10;
  const roots = candidates.slice(0, Math.min(rootLimit, candidates.length));
  const baseEval = evaluateBoard(board, player, weights);
  const budget = Math.max(40, Number(cfg.timeBudgetMs) || (difficulty === 'evolve' ? 420 : 180));
  const maxDepth = difficulty === 'evolve'
    ? Math.max(2, Math.min(4, Number(cfg.maxDepth) || 3))
    : 2;
  const ctx = {
    weights,
    deadline: Date.now() + budget,
    nodes: 0,
    timeout: { code: 'GO_TIMEOUT' },
  };

  let bestResult = null;
  let ordered = roots;
  let completedDepth = 0;
  for (let depth = 2; depth <= maxDepth; depth++) {
    try {
      const scoredRoots = searchRoot(board, player, ordered, depth, ctx);
      if (scoredRoots.length > 0) {
        bestResult = scoredRoots[0];
        ordered = scoredRoots.map(({ r, c, prior, probe }) => ({ r, c, prior, probe }));
        completedDepth = depth;
      }
      if (bestResult && bestResult.probe && bestResult.probe.capturedStones >= 4) break;
    } catch (err) {
      if (err && err.code === 'GO_TIMEOUT') break;
      throw err;
    }
    if (Date.now() > ctx.deadline) break;
  }

  if (process.env.GO_AI_DEBUG) {
    console.log('[GoAI debug]', { difficulty, baseEval, roots: roots.map((m) => ({ r: m.r, c: m.c, prior: Math.round(m.prior), probe: !!m.probe })) });
  }
  if (!bestResult) {
    const pick = roots[0];
    return { r: pick.r, c: pick.c };
  }

  // 停一手（Pass）：进入中后盘后，最佳着法的搜索增益几乎为零、且没有任何提子/救子/打吃战术
  const rawEval = Number.isFinite(bestResult.evalScore) ? bestResult.evalScore : bestResult.score;
  const gain = rawEval - baseEval;
  const tactical = !!bestResult.probe && bestResult.probe.tactical;
  // 停一手：候选整体都很差（自紧气/填自己的眼/送吃），或盘面已无实质增益且只是小棋（大场/官子仍会下）
  const lowPrior = bestResult.prior < 10;
  if (stones >= 30 && completedDepth >= 2 && !tactical && (lowPrior || (gain < 0.35 && bestResult.prior < 55))) {
    return { pass: true };
  }
  return { r: bestResult.r, c: bestResult.c };
}

module.exports = {
  DEFAULT_WEIGHTS,
  normalizeWeights,
  chooseMove,
  probeMove,
  evaluateBoard,
  collectCells,
  positionScore,
  isStarPoint,
  starPointsFor,
  softmaxPick,
};
