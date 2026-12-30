/**
 * 跨棋种 AI 学习 + 进化引擎回归测试
 * 覆盖：hard 基线冻结、三模型独立学习闭环、难度隔离、学习权重生效、
 *       evolve 战术、worker 异步路径与批量/单游戏重置。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const AIManager = require('../modules/AIManager');
const AILearningManager = require('../modules/AILearningManager');
const ChessModel = require('../modules/ai/ChessModel');
const GoModel = require('../modules/ai/GoModel');
const ChessEvolve = require('../modules/ai/ChessEvolve');
const GoEvolve = require('../modules/ai/GoEvolve');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-cross-game-'));
const AI_INSTANCES = [];

function newTestAI() {
  const ai = new AIManager();
  AI_INSTANCES.push(ai);
  return ai;
}

function makeManager(ai) {
  const modelDir = fs.mkdtempSync(path.join(TMP_ROOT, 'models-'));
  return new AILearningManager({
    aiManager: ai,
    modelDir,
    games: ['gobang', 'chinese-chess', 'go'],
  });
}

function sameMove(a, b) {
  if (!a || !b) return false;
  if (a.fromR !== undefined) {
    return a.fromR === b.fromR && a.fromC === b.fromC && a.toR === b.toR && a.toC === b.toC;
  }
  return a.r === b.r && a.c === b.c;
}

test('困难档基线：象棋 hard 冻结不变，围棋 hard 按新规则/AI 冻结基线', () => {
  const ai = newTestAI();
  ai.getChessModel = () => null;
  ai.getGoModel = () => null;
  const chessBase = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/chess-hard-baseline.json'), 'utf8'));
  for (const c of chessBase) {
    assert.deepEqual(ai.getChessAIMove(c.board, 'hard', 2), c.hardMove, `chess hard ${c.name}`);
  }
  const goBase = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/go-hard-baseline.json'), 'utf8'));
  for (const g of goBase) {
    assert.deepEqual(ai.getGoAIMove(g.board, 'hard', 2), g.hardMove, `go hard ${g.name}`);
  }
});

const CHESS_MOVES = [
  { color: 1, position: { fromR: 6, fromC: 4, toR: 5, toC: 4 } },
  { color: 2, position: { fromR: 3, fromC: 4, toR: 4, toC: 4 } },
  { color: 1, position: { fromR: 7, fromC: 1, toR: 7, toC: 4 } },
  { color: 2, position: { fromR: 0, fromC: 1, toR: 2, toC: 2 } },
  { color: 1, position: { fromR: 9, fromC: 1, toR: 7, toC: 2 } },
  { color: 2, position: { fromR: 0, fromC: 0, toR: 1, toC: 0 } },
];

const GO_MOVES = [9, 9, 10, 10, 8, 8].map((r, i) => ({
  color: i % 2 === 0 ? 1 : 2,
  position: { r, c: i % 2 === 0 ? 9 : 10 },
}));

const GOBANG_MOVES = [8, 8, 9, 9, 8, 9].map((r, i) => ({
  color: i % 2 === 0 ? 1 : 2,
  position: { r, c: i % 2 === 0 ? 8 : 9 },
}));

test('难度隔离与模型独立：easy/medium 不产生样本，三棋种各自累计', async () => {
  const ai = newTestAI();
  ai.getGobangModel = () => null;
  ai.getChessModel = () => null;
  ai.getGoModel = () => null;
  const manager = makeManager(ai);

  for (const gameType of ['gobang', 'chinese-chess', 'go']) {
    assert.equal((await manager.recordGame({ gameType, difficulty: 'easy', moves: CHESS_MOVES, result: 'win' })).learned, false);
    assert.equal((await manager.recordGame({ gameType, difficulty: 'medium', moves: CHESS_MOVES, result: 'win' })).learned, false);
    assert.equal(manager.getModel(gameType).samples, 0);
  }

  const cases = [
    { gameType: 'gobang', moves: GOBANG_MOVES, difficulty: 'hard' },
    { gameType: 'chinese-chess', moves: CHESS_MOVES, difficulty: 'evolve' },
    { gameType: 'go', moves: GO_MOVES, difficulty: 'hard' },
  ];
  for (const c of cases) {
    const r = await manager.recordGame({ ...c, result: 'loss' });
    assert.equal(r.learned, true, `${c.gameType} should learn`);
    assert.ok(r.samples >= 2);
  }

  for (const gameType of ['gobang', 'chinese-chess', 'go']) {
    assert.equal(manager.getModel(gameType).samples, 1, `${gameType} samples`);
    assert.equal(manager.getModel(gameType).wins, 1, 'result=loss (player) means AI win');
    assert.equal(fs.existsSync(manager.modelPaths[gameType]), true, `${gameType} file`);
    const saved = JSON.parse(fs.readFileSync(manager.modelPaths[gameType], 'utf8'));
    assert.equal(saved.gameType, gameType);
    assert.equal(saved.samples, 1);
  }
  assert.equal(Object.keys(manager.getAllStats()).length, 3);
  assert.equal(manager.getStats('chinese-chess').samples, 1);
});

test('学习权重生效：倍率变化会改变象棋评估与围棋候选评分', () => {
  const ai = newTestAI();
  const board = ChessModel.createInitialBoard();
  board[9][0] = 0; // 移除红车，制造子力差
  const high = ChessModel.createDefaultModel();
  high.multipliers.pieceValue = 1.5;
  const low = ChessModel.createDefaultModel();
  low.multipliers.pieceValue = 0.6;
  ai._activeChessModel = high;
  const sHigh = ai.chessEvaluateBoard(board, 'b');
  ai._activeChessModel = low;
  const sLow = ai.chessEvaluateBoard(board, 'b');
  ai._activeChessModel = null;
  assert.notEqual(sHigh, sLow);

  const g = GoModel.createEmptyBoard();
  g[9][9] = 1; g[8][9] = 2; g[10][9] = 2; g[9][8] = 2;
  const cell = { r: 9, c: 10 };
  const capHigh = GoEvolve.scoreRootMove(ai, g, cell, 2, { captureScale: 2.0 }, null);
  const capLow = GoEvolve.scoreRootMove(ai, g, cell, 2, { captureScale: 0.4 }, null);
  assert.ok(capHigh > capLow, 'captureScale should influence capture scoring');
});

test('进化战术：围棋一步提子与禁止自杀、象棋吃子合法', () => {
  const ai = newTestAI();
  const g = GoModel.createEmptyBoard();
  g[9][9] = 1; g[8][9] = 2; g[10][9] = 2; g[9][8] = 2; g[10][10] = 2;
  const capture = GoEvolve.chooseMove(ai, g, 2, { config: { timeBudgetMs: 120 } });
  assert.deepEqual(capture, { r: 9, c: 10 }, 'should capture the atari white stone');
  assert.equal(g[9][9], 1, 'input board must not be mutated');

  // 被白子完全包围的空点禁止自杀
  const suicide = GoModel.createEmptyBoard();
  suicide[9][9] = 0;
  for (const [r, c] of [[8, 9], [10, 9], [9, 8], [9, 10]]) suicide[r][c] = 1;
  suicide[8][8] = 2;
  const safe = GoEvolve.chooseMove(ai, suicide, 2, { config: { timeBudgetMs: 120 } });
  assert.notDeepEqual(safe, { r: 9, c: 9 }, 'should not play suicide');

  // 象棋：黑车可直吃红车时给出合法着法且不污染棋盘
  const cb = ChessModel.createInitialBoard();
  cb[2][4] = 'b-ju';
  cb[5][4] = 'r-ju';
  const cm = ChessEvolve.chooseMove(ai, cb, 'b', { config: { timeBudgetMs: 150, maxDepth: 3 } });
  assert.ok(ai.chessIn(cm.toR, cm.toC));
  assert.equal(ai.chessColor(cb[cm.fromR][cm.fromC]), 'b');
  assert.equal(cb[5][4], 'r-ju', 'input board must not be mutated');
});

test('worker 异步路径：三棋种进化档均可产出合法着法', async () => {
  const ai = newTestAI();
  const chess = ai.getChessAIMove(ChessModel.createInitialBoard(), 'evolve', 2);
  assert.ok(chess && ai.chessIn(chess.toR, chess.toC) && ai.chessColor(ChessModel.createInitialBoard()[chess.fromR][chess.fromC]) === 'b');

  const g = GoModel.createEmptyBoard();
  g[9][9] = 1;
  const go = ai.getGoAIMove(g, 'evolve', 2);
  assert.ok(go && g[go.r][go.c] === 0);

  const asyncChess = await ai.getAIMoveAsync('chinese-chess', ChessModel.createInitialBoard(), 'evolve', 2);
  assert.ok(asyncChess && ai.chessIn(asyncChess.toR, asyncChess.toC));
  const asyncGo = await ai.getAIMoveAsync('go', g, 'evolve', 2);
  assert.ok(asyncGo && g[asyncGo.r][asyncGo.c] === 0);
});

test('重置：可按单个棋种重置或一次性重置全部', async () => {
  const ai = newTestAI();
  ai.getGobangModel = () => null;
  ai.getChessModel = () => null;
  ai.getGoModel = () => null;
  const manager = makeManager(ai);
  await manager.recordGame({ gameType: 'chinese-chess', difficulty: 'hard', moves: CHESS_MOVES, result: 'win' });
  await manager.recordGame({ gameType: 'go', difficulty: 'evolve', moves: GO_MOVES, result: 'win' });

  await manager.reset('chinese-chess');
  assert.equal(manager.getModel('chinese-chess').samples, 0);
  assert.equal(manager.getModel('go').samples, 1, 'other game must stay untouched');

  await manager.reset('all');
  for (const gameType of ['gobang', 'chinese-chess', 'go']) {
    assert.equal(manager.getModel(gameType).samples, 0);
  }
});

test.after(async () => {
  for (const ai of AI_INSTANCES) {
    if (ai._worker) await ai._worker.terminate().catch(() => {});
  }
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});
