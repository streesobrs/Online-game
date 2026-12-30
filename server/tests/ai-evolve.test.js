const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const AIManager = require('../modules/AIManager');
const GobangEvolve = require('../modules/ai/GobangEvolve');

const BASELINE = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'gobang-hard-baseline.json'), 'utf8')
);

function makeBoard(stones) {
  const board = Array.from({ length: 15 }, () => Array(15).fill(0));
  for (const [r, c, v] of stones) board[r][c] = v;
  return board;
}

function baselineAI() {
  const ai = new AIManager();
  ai.getGobangModel = () => null; // 固定基线权重，确保测试可复现
  return ai;
}

test('困难档行为与基线完全一致（evolve 强化不影响 hard）', () => {
  const ai = baselineAI();
  for (const item of BASELINE) {
    const board = makeBoard(item.stones);
    const move = ai.getGobangAIMove(board, 'hard', 2);
    assert.deepEqual(move, item.hardMove, `hard 行为变化: ${item.name}`);
  }
});

test('进化档：一步连五必胜、对手一步连五必堵', () => {
  const ai = baselineAI();
  const win = makeBoard([[7, 5, 2], [7, 6, 2], [7, 7, 2], [7, 8, 2], [3, 3, 1]]);
  const winMove = ai.getGobangAIMove(win, 'evolve', 2);
  assert.ok(winMove && (winMove.r === 7) && (winMove.c === 4 || winMove.c === 9));

  const block = makeBoard([[7, 5, 1], [7, 6, 1], [7, 7, 1], [7, 8, 1], [3, 3, 2]]);
  const blockMove = ai.getGobangAIMove(block, 'evolve', 2);
  assert.ok(blockMove && blockMove.r === 7 && (blockMove.c === 4 || blockMove.c === 9));
});

test('VCF 连续冲四逼胜：识别必胜序列并封堵对手的 VCF', () => {
  const ai = baselineAI();
  // AI(2) 先横冲四 (7,5) 逼堵 (7,4)，再竖落 (7,10) 成活四，形成强制胜
  const vcfBoard = makeBoard([
    [7, 6, 2], [7, 7, 2], [7, 8, 2], [7, 9, 1],
    [5, 10, 2], [6, 10, 2], [8, 10, 2],
    [3, 3, 1], [9, 9, 1],
  ]);
  const first = GobangEvolve.vcfSearch(vcfBoard, 2, 1, 8, Date.now() + 1000);
  assert.ok(first, '应找到 VCF 必胜首着');
  assert.equal(vcfBoard[first.r][first.c], 0);

  // 角色互换：玩家(1) 具备同一 VCF，evolve 应抢占其关键点
  const defendBoard = makeBoard([
    [7, 6, 1], [7, 7, 1], [7, 8, 1], [7, 9, 2],
    [5, 10, 1], [6, 10, 1], [8, 10, 1],
    [3, 3, 2], [9, 9, 2],
  ]);
  const threat = GobangEvolve.vcfSearch(defendBoard, 1, 2, 8, Date.now() + 1000);
  assert.ok(threat, '对手 VCF 应被检出');
  const move = ai.getGobangAIMove(defendBoard, 'evolve', 2);
  assert.ok(move && (move.r === threat.r || move.r === 7), '进化档应优先封堵对手杀点');
  assert.equal(defendBoard[move.r][move.c], 0);
});

test('进化档在时间预算内返回合法落子且不污染棋盘', () => {
  const ai = baselineAI();
  for (const item of BASELINE) {
    const board = makeBoard(item.stones);
    const snapshot = JSON.stringify(board);
    const t0 = Date.now();
    const move = ai.getGobangAIMove(board, 'evolve', 2);
    const elapsed = Date.now() - t0;
    assert.ok(move, `应产出落子: ${item.name}`);
    assert.equal(board[move.r][move.c], 0, '落点必须为空');
    assert.equal(JSON.stringify(board), snapshot, '搜索不得修改原始棋盘');
    assert.ok(elapsed < 1500, `耗时应在预算附近: ${elapsed}ms`);
  }
});

test('难度隔离：easy/medium 不加载学习模型，仅 hard/evolve 使用', () => {
  const ai = baselineAI();
  let modelReads = 0;
  ai.getGobangModel = () => { modelReads++; return null; };
  const board = makeBoard([[7, 7, 1], [7, 8, 1], [8, 7, 2], [8, 8, 2]]);
  ai.getGobangAIMove(board, 'easy', 2);
  ai.getGobangAIMove(board, 'medium', 2);
  assert.equal(modelReads, 0);
  ai.getGobangAIMove(board, 'hard', 2);
  ai.getGobangAIMove(board, 'evolve', 2);
  assert.equal(modelReads, 2);
});

test('进化档评估全程携带学习模型，空盘也能返回中心', () => {
  const ai = baselineAI();
  const model = { version: 1, multipliers: {}, openingStats: {}, positionStats: {}, samples: 0 };
  ai.getGobangModel = () => model;
  let evaluatedWithModel = 0;
  const original = ai.evaluateBoardAdvanced.bind(ai);
  ai.evaluateBoardAdvanced = (...args) => {
    if (ai._activeGobangModel === model) evaluatedWithModel++;
    return original(...args);
  };
  const board = makeBoard([[7, 7, 1], [7, 8, 1], [8, 7, 2], [8, 8, 2]]);
  ai.getGobangAIMove(board, 'evolve', 2);
  assert.ok(evaluatedWithModel > 0, '搜索评估应读取学习权重');
  assert.equal(ai._activeGobangModel, null, '走子结束后应清理模型上下文');

  const empty = makeBoard([]);
  assert.deepEqual(ai.getGobangAIMove(empty, 'evolve', 2), { r: 7, c: 7 });
});

test('worker 异步路径可运行进化档并返回合法落子', async () => {
  const ai = baselineAI();
  try {
    const board = makeBoard([[7, 7, 1], [7, 8, 1], [8, 7, 2], [8, 8, 2]]);
    const move = await ai.getAIMoveAsync('gobang', board, 'evolve', 2);
    assert.ok(move && typeof move.r === 'number' && typeof move.c === 'number');
    assert.equal(board[move.r][move.c], 0);
  } finally {
    if (ai._worker) await ai._worker.terminate();
  }
});
