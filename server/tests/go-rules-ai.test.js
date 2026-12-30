/**
 * 围棋规则内核与四档 AI 回归测试
 * 覆盖：提子（单子/整块）、禁自杀、简化打劫、悔棋还原、中国规则数子、
 *       四档 AI 合法性、提子/避自杀/不填眼/布局星位、无合法手停一手。
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const GoRules = require('../modules/go/GoRules');
const GoAI = require('../modules/ai/GoAI');
const AIManager = require('../modules/AIManager');

const { EMPTY, BLACK, WHITE } = GoRules;

function emptyBoard(size = 21) {
  return Array.from({ length: size }, () => Array(size).fill(EMPTY));
}

function cloneBoard(board) {
  return board.map((row) => row.slice());
}

test('GoRules：单子提子、整块提子与打劫点生成', () => {
  // 单子提子：黑 (9,9) 被白三面围住，白下 (9,10) 提掉黑子
  const b1 = emptyBoard();
  b1[9][9] = BLACK;
  b1[8][9] = WHITE;
  b1[10][9] = WHITE;
  b1[9][8] = WHITE;
  const r1 = GoRules.applyMove(b1, 9, 10, WHITE, null);
  assert.equal(r1.ok, true);
  assert.equal(r1.captured.length, 1);
  assert.deepEqual(r1.captured[0], { r: 9, c: 9 });
  assert.equal(b1[9][9], EMPTY);
  assert.deepEqual(r1.ko, { r: 9, c: 9, color: BLACK }, '单子提子应生成劫点（被提方禁一手）');
  assert.equal(GoRules.isLegalMove(b1, 9, 9, BLACK, r1.ko).reason, 'ko', '劫点对黑方应立即禁着');

  // 整块提子：白 (0,1)(0,2) 两子仅剩 (1,2) 一气，黑下 (1,2) 整块提走
  const b2 = emptyBoard();
  b2[0][1] = WHITE;
  b2[0][2] = WHITE;
  b2[0][0] = BLACK;
  b2[0][3] = BLACK;
  b2[1][1] = BLACK;
  const r2 = GoRules.applyMove(b2, 1, 2, BLACK, null);
  assert.equal(r2.ok, true);
  assert.equal(r2.captured.length, 2);
  assert.equal(b2[0][1], EMPTY);
  assert.equal(b2[0][2], EMPTY);
  assert.equal(r2.ko, null, '多子提子不产生劫');
});

test('GoRules：禁止自杀，但能提子时落子合法', () => {
  // 黑子围住 (9,9)，白方落入无气且无提子 → 自杀
  const b = emptyBoard();
  b[8][9] = BLACK;
  b[10][9] = BLACK;
  b[9][8] = BLACK;
  b[9][10] = BLACK;
  assert.equal(GoRules.isLegalMove(b, 9, 9, WHITE, null).ok, false);
  assert.equal(GoRules.isLegalMove(b, 9, 9, WHITE, null).reason, 'suicide');
  const r = GoRules.applyMove(b, 9, 9, WHITE, null);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'suicide');
  assert.equal(b[9][9], EMPTY, '非法落子不应污染棋盘');

  // 同一空点对黑方是合法（连接己方块，有四气）
  assert.equal(GoRules.isLegalMove(b, 9, 9, BLACK, null).ok, true);
});

test('GoRules：undoMove 还原落子与被提子', () => {
  const b = emptyBoard();
  b[9][9] = BLACK;
  b[8][9] = WHITE;
  b[10][9] = WHITE;
  b[9][8] = WHITE;
  const r = GoRules.applyMove(b, 9, 10, WHITE, null);
  assert.equal(r.ok, true);
  GoRules.undoMove(b, 9, 10, WHITE, r.captured);
  assert.equal(b[9][10], EMPTY);
  assert.equal(b[9][9], BLACK);
});

test('GoRules：中国规则数子（子 + 空域归属 + 贴目）', () => {
  // 3×3 小盘：1 颗黑子 + 1 颗白子，空域边界混合 → 无领地
  const b = emptyBoard(3);
  b[0][0] = BLACK;
  b[2][2] = WHITE;
  const s1 = GoRules.countScore(b, 7.5);
  assert.equal(s1.black, 2 - 1, '黑 1 子，无空域');
  assert.equal(s1.white, 1 + 7.5, '白 1 子 + 贴目 7.5');
  assert.equal(s1.winner, 'white');
  assert.equal(s1.diff, 7.5);
  assert.equal(s1.komi, 7.5);

  // 3×3 小盘：黑子包围中心空点 → 中心归黑
  const b2 = emptyBoard(3);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      if (r === 1 && c === 1) continue;
      b2[r][c] = BLACK;
    }
  }
  const s2 = GoRules.countScore(b2, 7.5);
  assert.equal(s2.blackStones, 8);
  assert.equal(s2.black, 9, '8 子 + 1 目领地');
  assert.equal(s2.white, 7.5);
  assert.equal(s2.winner, 'black');
  assert.equal(s2.diff, 1.5);
});

test('GoRules：无合法手检测', () => {
  // 全盘白子仅剩一个眼位空点：白方填入即自杀（无子可提），无合法手
  const full = emptyBoard(21);
  for (let r = 0; r < 21; r++) for (let c = 0; c < 21; c++) full[r][c] = WHITE;
  full[10][10] = EMPTY;
  assert.equal(GoRules.hasLegalMove(full, WHITE, null), false);
  // 黑方落入该点会提掉整块白棋，因此仍有合法手
  assert.equal(GoRules.hasLegalMove(full, BLACK, null), true);
});

test('GoAI：空盘走天元，第二手选择星位/大场', () => {
  const empty = emptyBoard();
  const first = GoAI.chooseMove(null, empty, WHITE, { difficulty: 'hard' });
  assert.deepEqual(first, { r: 10, c: 10 }, '空盘白方应走天元');

  const b = emptyBoard();
  b[10][10] = BLACK;
  const second = GoAI.chooseMove(null, b, WHITE, { difficulty: 'hard' });
  assert.ok(second && second.r != null, '应返回落子');
  assert.ok(GoAI.isStarPoint(second.r, second.c, 21), `第二手应走星位，实际 (${second.r},${second.c})`);
});

test('GoAI：能提子、不自杀、不填自己的眼', () => {
  // 一步提子：黑 (9,9) 仅剩一口气 (9,10)，白 (10,10) 接应
  const cap = emptyBoard();
  cap[9][9] = BLACK;
  cap[8][9] = WHITE;
  cap[10][9] = WHITE;
  cap[9][8] = WHITE;
  cap[10][10] = WHITE;
  for (const difficulty of ['easy', 'medium', 'hard', 'evolve']) {
    const mv = GoAI.chooseMove(null, cap, WHITE, {
      difficulty,
      config: { timeBudgetMs: 80, maxDepth: 2 },
    });
    // easy 有 20% 概率随手，其余档位必须提子
    if (difficulty !== 'easy') {
      assert.deepEqual(mv, { r: 9, c: 10 }, `${difficulty} 应提掉叫吃的黑子`);
    } else if (mv && mv.r != null) {
      assert.equal(GoRules.isLegalMove(cap, mv.r, mv.c, WHITE, null).ok, true);
    }
  }

  // 禁自杀：被黑子完全包围的空点
  const suicide = emptyBoard();
  suicide[8][9] = BLACK;
  suicide[10][9] = BLACK;
  suicide[9][8] = BLACK;
  suicide[9][10] = BLACK;
  suicide[8][8] = WHITE;
  suicide[10][10] = WHITE;
  for (const difficulty of ['easy', 'medium', 'hard', 'evolve']) {
    const mv = GoAI.chooseMove(null, suicide, WHITE, { difficulty, config: { timeBudgetMs: 80, maxDepth: 2 } });
    if (mv && mv.r != null) {
      assert.notDeepEqual(mv, { r: 9, c: 9 }, `${difficulty} 不应自杀`);
      assert.equal(GoRules.isLegalMove(suicide, mv.r, mv.c, WHITE, null).ok, true);
    }
  }

  // 不填自己的眼：白棋角部 (0,0) 真眼，白方不应主动填入
  const eye = emptyBoard();
  eye[0][1] = WHITE;
  eye[1][0] = WHITE;
  eye[1][1] = WHITE;
  eye[5][5] = BLACK;
  const mv = GoAI.chooseMove(null, eye, WHITE, { difficulty: 'hard', config: { timeBudgetMs: 80 } });
  assert.notDeepEqual(mv, { r: 0, c: 0 }, '不应填自己的真眼');
});

test('GoAI：四档均产出合法着法（或停一手）且不修改输入棋盘', () => {
  const b = emptyBoard();
  const setup = [
    [10, 10, BLACK], [9, 10, WHITE], [10, 9, BLACK], [11, 10, WHITE],
    [9, 9, BLACK], [10, 11, WHITE], [3, 3, BLACK], [15, 15, WHITE],
    [3, 15, BLACK], [15, 3, WHITE],
  ];
  for (const [r, c, v] of setup) b[r][c] = v;
  const snapshot = JSON.stringify(b);

  for (const difficulty of ['easy', 'medium', 'hard', 'evolve']) {
    const mv = GoAI.chooseMove(null, b, WHITE, {
      difficulty,
      config: { timeBudgetMs: 120, maxDepth: 2 },
    });
    assert.ok(mv, `${difficulty} 应返回结果`);
    if (mv.pass) continue;
    assert.equal(GoRules.isLegalMove(b, mv.r, mv.c, WHITE, null).ok, true, `${difficulty} 落子应合法`);
  }
  assert.equal(JSON.stringify(b), snapshot, 'chooseMove 不应修改输入棋盘');
});

test('GoAI：无合法落子时停一手（Pass）', () => {
  const b = emptyBoard(5);
  for (let r = 0; r < 5; r++) for (let c = 0; c < 5; c++) b[r][c] = WHITE;
  b[2][2] = EMPTY; // 唯一空点是白方自己的眼，填入即自杀
  const mv = GoAI.chooseMove(null, b, WHITE, { difficulty: 'hard' });
  assert.deepEqual(mv, { pass: true });
});

test('GoModel.replayDecisions：跳过停一手并按真实规则回放提子', () => {
  const GoModel = require('../modules/ai/GoModel');
  const moves = [
    { color: 1, position: { r: 9, c: 9 } },
    { color: 2, position: { r: 8, c: 9 } },
    { color: 1, position: { r: 0, c: 0 } },
    { color: 2, position: { r: 10, c: 9 } },
    { color: 1, position: { r: 0, c: 1 } },
    { color: 2, position: { r: 9, c: 8 } },
    { color: 1, pass: true, position: null },
    { color: 2, position: { r: 9, c: 10 } },
    { color: 1, pass: true, position: null },
    { color: 2, position: { r: 2, c: 2 } },
  ];
  const decisions = GoModel.replayDecisions(moves);
  assert.equal(decisions.length, 5, '白方应有 5 个决策点');
  // 提子决策点：落子前黑子仍在
  assert.equal(decisions[3].board[9][9], BLACK);
  // 提子后的下一决策点：黑子已被提走
  assert.equal(decisions[4].board[9][9], EMPTY, '回放时应已提掉被吃的黑子');
  assert.equal(decisions[4].board[9][10], WHITE);
  assert.deepEqual(decisions[4].move, { r: 2, c: 2 });
});

test('AIManager：围棋四档入口（含劫点透传）', () => {
  const ai = new AIManager();
  const b = emptyBoard();
  b[10][10] = BLACK;
  b[9][10] = WHITE;
  b[10][9] = BLACK;
  // 构造劫点后，AI 不应落在劫点
  const ko = { r: 9, c: 9, color: WHITE };
  for (const difficulty of ['easy', 'medium', 'hard', 'evolve']) {
    const mv = ai.getGoAIMove(cloneBoard(b), difficulty, WHITE, { ko });
    if (mv && mv.r != null) {
      assert.notDeepEqual(mv, { r: 9, c: 9 }, `${difficulty} 不应走劫点`);
      assert.equal(GoRules.isLegalMove(b, mv.r, mv.c, WHITE, ko).ok, true, `${difficulty} 落子应合法`);
    }
  }
  if (ai._worker) ai._worker.terminate();
});
