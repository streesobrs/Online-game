/**
 * 围棋规则内核（服务端权威规则，主线程 / AI Worker 共用）
 *
 * 棋盘 21×21：0 空 / 1 黑 / 2 白，黑先。
 * 规则与前端 client-v2/src/games/go/rules.js 保持一致：
 *   1. 落子后提走相邻无气的对方整块；
 *   2. 自杀禁止（落子后己方整块无气则非法）；
 *   3. 简化打劫：一手只提一子时，被提点下一手禁止对方立即回提；
 *   4. 终局按中国规则数子（子 + 空域归属），白贴 7.5 目。
 * 所有函数不依赖服务端状态，便于 AI 搜索复用。
 */

const EMPTY = 0;
const BLACK = 1;
const WHITE = 2;
const BOARD_SIZE = 21;
const KOMI = 7.5;
const DIRS = [[-1, 0], [1, 0], [0, -1], [0, 1]];

function inBounds(board, r, c) {
  return r >= 0 && r < board.length && c >= 0 && c < (board[0] ? board[0].length : 0);
}

/** 4 邻点坐标（不分配额外对象） */
function forEachNeighbor(board, r, c, fn) {
  for (let i = 0; i < 4; i++) {
    const nr = r + DIRS[i][0];
    const nc = c + DIRS[i][1];
    if (nr >= 0 && nr < board.length && nc >= 0 && nc < board[0].length) fn(nr, nc);
  }
}

/**
 * 获取 (r,c) 所在棋块：棋子坐标、气数、气点坐标
 * @returns {{ stones: {r:number,c:number}[], liberties: number, libertyPoints: {r:number,c:number}[] }}
 */
function getGroup(board, r, c) {
  const color = board[r] && board[r][c];
  if (color !== EMPTY && color !== BLACK && color !== WHITE) {
    return { stones: [], liberties: 0, libertyPoints: [] };
  }
  if (color === EMPTY) return { stones: [], liberties: 0, libertyPoints: [] };

  const rows = board.length;
  const cols = board[0].length;
  const seen = new Set();
  const libSeen = new Set();
  const stones = [];
  const libertyPoints = [];
  const stack = [[r, c]];
  seen.add(r * cols + c);

  while (stack.length > 0) {
    const [cr, cc] = stack.pop();
    stones.push({ r: cr, c: cc });
    for (let i = 0; i < 4; i++) {
      const nr = cr + DIRS[i][0];
      const nc = cc + DIRS[i][1];
      if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) continue;
      const v = board[nr][nc];
      if (v === EMPTY) {
        const key = nr * cols + nc;
        if (!libSeen.has(key)) {
          libSeen.add(key);
          libertyPoints.push({ r: nr, c: nc });
        }
      } else if (v === color) {
        const key = nr * cols + nc;
        if (!seen.has(key)) {
          seen.add(key);
          stack.push([nr, nc]);
        }
      }
    }
  }
  return { stones, liberties: libertyPoints.length, libertyPoints };
}

/** 判断落子是否合法（不修改棋盘），返回 { ok, reason } */
function isLegalMove(board, r, c, color, ko = null) {
  if (!inBounds(board, r, c)) return { ok: false, reason: 'out' };
  if (board[r][c] !== EMPTY) return { ok: false, reason: 'occupied' };
  if (ko && ko.r === r && ko.c === c && ko.color === color) return { ok: false, reason: 'ko' };

  const opp = color === BLACK ? WHITE : BLACK;
  board[r][c] = color;

  let legal = false;
  // 能提掉任一相邻敌块即合法（提子后己方必然有气）
  const seenOpp = new Set();
  for (let i = 0; i < 4 && !legal; i++) {
    const nr = r + DIRS[i][0];
    const nc = c + DIRS[i][1];
    if (nr < 0 || nr >= board.length || nc < 0 || nc >= board[0].length) continue;
    if (board[nr][nc] !== opp) continue;
    const cols = board[0].length;
    const key = nr * cols + nc;
    if (seenOpp.has(key)) continue;
    const g = getGroup(board, nr, nc);
    for (const s of g.stones) seenOpp.add(s.r * cols + s.c);
    if (g.liberties === 0) legal = true;
  }
  if (!legal) {
    const own = getGroup(board, r, c);
    legal = own.liberties > 0;
  }
  board[r][c] = EMPTY;

  return legal ? { ok: true } : { ok: false, reason: 'suicide' };
}

/**
 * 在棋盘上执行一手棋（原地修改）：落子 → 提子 → 自杀校验 → 生成新劫点
 * @returns {{ ok: boolean, reason?: string, captured: {r:number,c:number}[], ko: {r:number,c:number,color:number}|null }}
 */
function applyMove(board, r, c, color, ko = null) {
  if (!inBounds(board, r, c)) return { ok: false, reason: 'out', captured: [], ko: null };
  if (board[r][c] !== EMPTY) return { ok: false, reason: 'occupied', captured: [], ko: null };
  if (ko && ko.r === r && ko.c === c && ko.color === color) {
    return { ok: false, reason: 'ko', captured: [], ko: null };
  }

  const rows = board.length;
  const cols = board[0].length;
  const opp = color === BLACK ? WHITE : BLACK;
  board[r][c] = color;

  const captured = [];
  const seen = new Set();
  for (let i = 0; i < 4; i++) {
    const nr = r + DIRS[i][0];
    const nc = c + DIRS[i][1];
    if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) continue;
    if (board[nr][nc] !== opp) continue;
    const key = nr * cols + nc;
    if (seen.has(key)) continue;
    const g = getGroup(board, nr, nc);
    for (const s of g.stones) seen.add(s.r * cols + s.c);
    if (g.liberties === 0) {
      for (const s of g.stones) {
        board[s.r][s.c] = EMPTY;
        captured.push(s);
      }
    }
  }

  if (captured.length === 0) {
    const own = getGroup(board, r, c);
    if (own.liberties === 0) {
      board[r][c] = EMPTY;
      return { ok: false, reason: 'suicide', captured: [], ko: null };
    }
  }

  // 简化打劫（与前端一致）：单手提一子时，被提点对对方禁一手
  const nextKo = captured.length === 1
    ? { r: captured[0].r, c: captured[0].c, color: opp }
    : null;

  return { ok: true, captured, ko: nextKo };
}

/** 撤销 applyMove 的结果（恢复被提子并清掉落点） */
function undoMove(board, r, c, color, captured = []) {
  const opp = color === BLACK ? WHITE : BLACK;
  board[r][c] = EMPTY;
  for (const s of captured) board[s.r][s.c] = opp;
}

/** 空点区域归属（边界只接触单色则归该色） */
function getTerritory(board, startR, startC, visited) {
  const rows = board.length;
  const cols = board[0].length;
  let emptyCount = 0;
  let blackBorder = false;
  let whiteBorder = false;
  const stack = [[startR, startC]];

  while (stack.length > 0) {
    const [r, c] = stack.pop();
    const key = r * cols + c;
    if (visited.has(key)) continue;
    visited.add(key);
    emptyCount++;
    for (let i = 0; i < 4; i++) {
      const nr = r + DIRS[i][0];
      const nc = c + DIRS[i][1];
      if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) continue;
      const v = board[nr][nc];
      if (v === EMPTY) stack.push([nr, nc]);
      else if (v === BLACK) blackBorder = true;
      else if (v === WHITE) whiteBorder = true;
    }
  }
  return { emptyCount, blackBorder, whiteBorder };
}

/**
 * 中国规则数子（子 + 空域归属，白贴 komi）
 * @returns {{ black:number, white:number, blackStones:number, whiteStones:number, winner:'black'|'white'|'draw', diff:number, komi:number }}
 */
function countScore(board, komi = KOMI) {
  const rows = board.length;
  const cols = board[0].length;
  let black = 0;
  let white = 0;
  let blackStones = 0;
  let whiteStones = 0;

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      if (board[r][c] === BLACK) { black++; blackStones++; }
      else if (board[r][c] === WHITE) { white++; whiteStones++; }
    }
  }

  const visited = new Set();
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      if (board[r][c] !== EMPTY || visited.has(r * cols + c)) continue;
      const t = getTerritory(board, r, c, visited);
      if (t.blackBorder && !t.whiteBorder) black += t.emptyCount;
      else if (t.whiteBorder && !t.blackBorder) white += t.emptyCount;
    }
  }

  white += komi;
  const diff = black - white;
  const winner = diff > 0 ? 'black' : (diff < 0 ? 'white' : 'draw');
  return {
    black,
    white,
    blackStones,
    whiteStones,
    winner,
    diff: Math.abs(Math.round(diff * 100) / 100),
    komi,
  };
}

/** 某一方是否还有合法落子（终局兜底判定，开销较大，仅在残局调用） */
function hasLegalMove(board, color, ko = null) {
  for (let r = 0; r < board.length; r++) {
    for (let c = 0; c < board[0].length; c++) {
      if (board[r][c] !== EMPTY) continue;
      if (isLegalMove(board, r, c, color, ko).ok) return true;
    }
  }
  return false;
}

/** 当前盘面棋子数 */
function countStones(board) {
  let n = 0;
  for (let r = 0; r < board.length; r++) {
    const row = board[r];
    for (let c = 0; c < row.length; c++) if (row[c] !== EMPTY) n++;
  }
  return n;
}

module.exports = {
  EMPTY,
  BLACK,
  WHITE,
  BOARD_SIZE,
  KOMI,
  DIRS,
  inBounds,
  forEachNeighbor,
  getGroup,
  isLegalMove,
  applyMove,
  undoMove,
  countScore,
  hasLegalMove,
  countStones,
};
