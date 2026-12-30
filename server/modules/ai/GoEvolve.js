/**
 * 围棋「进化」档引擎（兼容层）
 *
 * 围棋四档 AI 已统一由 GoAI 提供：easy/medium 为启发式随机，hard 为 2 层搜索，
 * evolve 为迭代加深搜索 + 学习倍率 + 开局库/局面统计加分。
 * 本模块保留旧导出供测试与旧调用点使用。
 */
const GoAI = require('./GoAI');
const GoRules = require('../go/GoRules');

class SearchTimeout extends Error {
  constructor() {
    super('go evolve search timeout');
    this.code = 'TIMEOUT';
  }
}

/** 进化档入口：返回 { r, c } / { pass: true } */
function chooseMove(ai, rawBoard, player, options = {}) {
  return GoAI.chooseMove(ai, rawBoard, player, {
    difficulty: 'evolve',
    weights: options.weights || options.mul || {},
    statsModel: options.statsModel || null,
    ko: options.ko || null,
    config: options.config || {},
  });
}

/** 单点根评分（兼容旧测试与调试）：先验分 × 学习倍率 + 统计加分 */
function scoreRootMove(ai, board, cell, player, mul, statsModel) {
  const weights = GoAI.normalizeWeights(mul || {});
  const probe = GoAI.probeMove(board, cell.r, cell.c, player, weights);
  if (!probe) return -1e9;
  let score = probe.score;
  if (statsModel && statsModel.samples > 0) {
    const GoModel = require('./GoModel');
    score += GoModel.getStatsBonus(statsModel, ai, board, cell, player, {});
  }
  return score;
}

/** 兼容导出：棋块与气数 */
function groupAndLiberties(board, r, c) {
  const g = GoRules.getGroup(board, r, c);
  return { stones: g.stones, liberties: g.liberties };
}

/** 兼容导出：落子（真实规则） */
function playMove(board, r, c, player) {
  const res = GoRules.applyMove(board, r, c, player, null);
  if (!res.ok) return { captured: 0, suicide: res.reason === 'suicide' };
  return { captured: res.captured.length, suicide: false };
}

/** 兼容导出：静态评估（AI 视角目数差） */
function evaluate(ai, board, player, mul) {
  return GoAI.evaluateBoard(board, player, GoAI.normalizeWeights(mul || {}));
}

module.exports = {
  chooseMove,
  scoreRootMove,
  evaluate,
  groupAndLiberties,
  playMove,
  SearchTimeout,
};
