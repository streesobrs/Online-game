/**
 * 五子棋 AI 在线学习闭环测试
 * 运行：node --test server/tests/ai-learning.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 隔离数据目录，避免污染项目 data/
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'gobang-ai-learn-'));
process.env.STORAGE_ROOT = TMP_ROOT;

const config = require('../config');
const AIManager = require('../modules/AIManager');
const AILearningManager = require('../modules/AILearningManager');
const GobangModel = require('../modules/ai/GobangModel');

const modelPath = path.join(config.paths.data, 'ai_models', 'gobang.json');

function makeBoard() {
  return Array.from({ length: 15 }, () => Array(15).fill(0));
}

/** 构造一局包含多个 AI 决策点的合法落子序列 */
function makeMoves(offset = 0) {
  const coords = [
    [7, 7], [7, 8], [8, 7], [8, 8], [6, 7], [6, 8],
    [7, 9], [9, 7], [7, 6], [5, 7], [8, 9], [9, 8],
  ];
  return coords.map(([r, c], i) => ({
    color: i % 2 === 0 ? 1 : 2,
    position: { r: Math.min(14, r + (offset % 2)), c: Math.min(14, c) },
    timestamp: Date.now() + i,
  }));
}

test('基线模型：normalizeModel 裁剪越界倍率与非法统计，通用权重直接兼容', () => {
  const model = GobangModel.normalizeModel({
    version: GobangModel.MODEL_VERSION,
    multipliers: { patOpenThree: 99, candDefense: -5, unknown: 3 },
    openingStats: { '7,7|7,8|8,7': { '7,9': { w: 2, l: 1, d: 0 } } },
    positionStats: { 'e:000000000': { w: 1, l: 0, d: 0 } },
  }, config.aiLearning);
  assert.ok(model.multipliers.patOpenThree <= GobangModel.MULTIPLIER_SPECS.patOpenThree.max);
  assert.ok(model.multipliers.candDefense >= GobangModel.MULTIPLIER_SPECS.candDefense.min);
  assert.equal(model.multipliers.attackScale, 1);
  assert.equal(model.multipliers.unknown, undefined);
  assert.deepEqual(model.openingStats['7,7|7,8|8,7']['7,9'], { w: 2, l: 1, d: 0 });

  // 历史模型（无 streak 字段）直接沿用全部样本、倍率与统计键
  const legacy = GobangModel.normalizeModel({
    version: 1, samples: 7, losses: 7, multipliers: { posScale: 0.94 },
    openingStats: { '9,9|9,10|10,9': { '9,8': { w: 1, l: 2, d: 0 } } },
  }, config.aiLearning);
  assert.equal(legacy.samples, 7);
  assert.equal(legacy.losses, 7);
  assert.equal(legacy.multipliers.posScale, 0.94);
  assert.equal(legacy.streak, 0);
  assert.deepEqual(legacy.openingStats['9,9|9,10|10,9']['9,8'], { w: 1, l: 2, d: 0 });

  // 仅版本号不同但结构一致的模型同样直接兼容
  const otherTag = GobangModel.normalizeModel({ version: 2, samples: 3, multipliers: { posScale: 0.98 } });
  assert.equal(otherTag.version, GobangModel.MODEL_VERSION);
  assert.equal(otherTag.samples, 3);
  assert.equal(otherTag.multipliers.posScale, 0.98);
});

test('难度隔离：easy/medium 与其它棋种不产生学习样本', async () => {
  const manager = new AILearningManager({ modelPath });
  const moves = makeMoves();
  const cases = [
    { gameType: 'gobang', difficulty: 'easy', result: 'loss' },
    { gameType: 'gobang', difficulty: 'medium', result: 'loss' },
    { gameType: 'chinese-chess', difficulty: 'hard', result: 'loss' },
    { gameType: 'gobang', difficulty: 'hard', result: 'loss', moves: moves.slice(0, 3) },
  ];
  for (const c of cases) {
    const res = await manager.recordGame({ ...c, moves: c.moves || moves });
    assert.equal(res.learned, false, `应忽略: ${JSON.stringify(c)}`);
  }
  assert.equal(manager.getModel().samples, 0);
  assert.equal(fs.existsSync(modelPath), false);
});

test('学习闭环：hard/evolve 结算会更新权重、开局库与局面统计并落盘', async () => {
  const manager = new AILearningManager({ modelPath });
  const cfg = { ...config.aiLearning, minGamesForStats: 1 };
  const before = JSON.parse(JSON.stringify(manager.getModel().multipliers));

  // 多局 AI 获胜样本，触发正向权重变化
  for (let i = 0; i < 6; i++) {
    const res = await manager.recordGame({
      gameType: 'gobang',
      difficulty: i % 2 === 0 ? 'hard' : 'evolve',
      result: 'loss', // 玩家负 = AI 胜
      moves: makeMoves(i),
    });
    assert.equal(res.learned, true);
  }

  const stats = manager.getStats();
  assert.equal(stats.samples, 6);
  assert.equal(stats.wins, 6);
  assert.ok(stats.openingKeys > 0);
  assert.ok(stats.positionKeys > 0);
  assert.notDeepEqual(manager.getModel().multipliers, before);
  assert.equal(fs.existsSync(modelPath), true);

  // AIManager 读取落盘模型后，评估分数确实随学习倍率变化
  const ai = new AIManager();
  const model = ai.getGobangModel();
  assert.ok(model && model.samples === 6);

  const board = makeBoard();
  board[7][7] = 1; board[7][8] = 1; board[7][9] = 1;
  board[8][7] = 2; board[8][8] = 2;
  const baselineScore = ai.evaluateBoardAdvanced(board, 2);
  ai._activeGobangModel = GobangModel.normalizeModel({
    ...model,
    multipliers: { ...model.multipliers, attackScale: GobangModel.MULTIPLIER_SPECS.attackScale.max },
  }, cfg);
  const learnedScore = ai.evaluateBoardAdvanced(board, 2);
  ai._activeGobangModel = null;
  assert.notEqual(baselineScore, learnedScore);
});

test('决策合法性：easy/medium/hard/evolve 均可产出合法落子（含 worker 路径）', async () => {
  const ai = new AIManager();
  const board = makeBoard();
  board[7][7] = 1; board[8][8] = 1; board[7][8] = 2;
  const free = (m) => m && Number.isInteger(m.r) && Number.isInteger(m.c) && board[m.r][m.c] === 0;

  for (const difficulty of ['easy', 'medium', 'hard', 'evolve']) {
    const move = ai.getAIMove('gobang', board, difficulty, 2);
    assert.ok(free(move), `${difficulty} 同步落子非法: ${JSON.stringify(move)}`);
    const asyncMove = await ai.getAIMoveAsync('gobang', board, difficulty, 2);
    assert.ok(free(asyncMove), `${difficulty} worker 落子非法: ${JSON.stringify(asyncMove)}`);
  }
  // worker 线程退出，避免测试进程挂起
  await ai._worker?.terminate();
});

test('重置：reset 恢复基线模型', async () => {
  const manager = new AILearningManager({ modelPath });
  assert.ok(manager.getModel().samples > 0);
  const stats = await manager.reset();
  assert.equal(stats.samples, 0);
  assert.equal(manager.getModel().multipliers.attackScale, 1);
});

test('相对优势信用分配：漏防输棋提升防守权重，而非压低全部权重', () => {
  const model = GobangModel.createDefaultModel();
  const board = makeBoard();
  board[7][7] = 1; board[7][8] = 1; board[7][9] = 1; // 玩家活三，(7,6)/(7,10) 可挡
  board[9][9] = 2; board[9][10] = 2;
  const chosen = { r: 12, c: 12 }; // AI 漏防
  const candidates = GobangModel.buildCandidateSet(board, 2, chosen, 12);
  assert.ok(candidates.length >= 2);
  for (const c of candidates) c.features = GobangModel.extractMoveFeatures(board, c.move, 2).features;
  const idx = candidates.findIndex((c) => c.move.r === chosen.r && c.move.c === chosen.c);
  const adv = GobangModel.relativeAdvantage(candidates, idx, config.aiLearning.advantageTemperature);
  assert.ok(adv.defenseScale < 0, '漏防落点的防守特征应低于基线策略期望');

  const before = model.multipliers.defenseScale;
  GobangModel.applyGameOutcome(model, [{ board, move: chosen, ply: 5 }], -1, config.aiLearning);
  assert.ok(model.multipliers.defenseScale > before,
    `漏防输棋应提高防守权重，实际 ${model.multipliers.defenseScale} <= ${before}`);
});

test('连败阻尼：连续败局不会把所有非负特征整齐下调', async () => {
  const streakPath = path.join(path.dirname(modelPath), 'gobang-streak.json');
  const manager = new AILearningManager({ modelPath: streakPath });
  for (let i = 0; i < 10; i++) {
    const res = await manager.recordGame({
      gameType: 'gobang', difficulty: 'evolve', result: 'win', moves: makeMoves(i),
    });
    assert.equal(res.learned, true);
  }
  const m = manager.getModel();
  assert.equal(m.samples, 10);
  assert.equal(m.streak, -10);
  const nonNegativeKeys = [
    'attackScale', 'defenseScale', 'posScale', 'oppPosScale',
    'candAttack', 'candDefense', 'posOpenFour', 'posRushFour',
    'posOpenThree', 'posSleepThree', 'posOpenTwo',
  ];
  const below = nonNegativeKeys.filter((k) => m.multipliers[k] < 1);
  assert.ok(below.length < nonNegativeKeys.length,
    `不应全部非负特征同向下调: ${JSON.stringify(below)}`);
  fs.rmSync(streakPath, { force: true });
});

test('通用权重：已有模型文件直接续训，不清空历史样本', async () => {
  const legacyPath = path.join(path.dirname(modelPath), 'gobang-history.json');
  fs.writeFileSync(legacyPath, JSON.stringify({
    version: 1,
    gameType: 'gobang',
    multipliers: { ...GobangModel.createDefaultModel().multipliers, posScale: 0.95, defenseScale: 0.96 },
    openingStats: { '9,9|9,10|10,9': { '9,8': { w: 0, l: 1, d: 0 } } },
    positionStats: { 'e:000000002': { w: 0, l: 1, d: 0 } },
    samples: 7, wins: 0, losses: 7, draws: 0, updatedAt: Date.now(), revision: 7,
  }, null, 2), 'utf8');

  const manager = new AILearningManager({ modelPath: legacyPath });
  assert.equal(manager.getModel().samples, 7);
  assert.equal(manager.getModel().multipliers.posScale, 0.95);
  assert.ok(manager.getModel().openingStats['9,9|9,10|10,9']);

  const res = await manager.recordGame({
    gameType: 'gobang', difficulty: 'evolve', result: 'loss', moves: makeMoves(3),
  });
  assert.equal(res.learned, true);
  assert.equal(manager.getModel().samples, 8);
  const saved = JSON.parse(fs.readFileSync(legacyPath, 'utf8'));
  assert.equal(saved.samples, 8);
  assert.equal(saved.revision, 8);
  fs.rmSync(legacyPath, { force: true });
});

test.after(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});
