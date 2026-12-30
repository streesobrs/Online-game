/**
 * AI 在线学习管理器（主线程）
 *
 * 三款联机棋种（五子棋 / 中国象棋 / 围棋）各自拥有独立权重文件：
 *   data/ai_models/gobang.json / chinese-chess.json / go.json
 * 仅接收「困难 / 进化」难度对局作为样本；easy/medium 不产生样本。
 * 采用相对优势信用分配，权重与统计格式通用稳定，历史样本直接续训；
 * AIWorker 通过文件 mtime 自动热加载对应棋种模型。
 */
const fs = require('fs');
const path = require('path');
const config = require('../config');
const logger = require('../utils/logger');
const GobangModel = require('./ai/GobangModel');
const ChessModel = require('./ai/ChessModel');
const GoModel = require('./ai/GoModel');

const GAME_MODELS = {
  gobang: GobangModel,
  'chinese-chess': ChessModel,
  go: GoModel,
};

class AILearningManager {
  constructor(options = {}) {
    this.config = config.aiLearning || {};
    this.games = (options.games || this.config.games || ['gobang']).filter((g) => GAME_MODELS[g]);
    const modelDir = options.modelDir || path.join(config.paths.data, 'ai_models');
    this.modelPaths = {};
    for (const game of this.games) {
      this.modelPaths[game] = game === 'gobang' && options.modelPath
        ? options.modelPath
        : path.join(modelDir, `${game}.json`);
    }
    this._aiManager = options.aiManager || null;
    this._queue = Promise.resolve();
    this.models = {};
    for (const game of this.games) {
      this.models[game] = this._loadSync(game);
    }
    logger.info('AI 在线学习模型已加载', {
      games: this.games.map((g) => ({ game: g, samples: this.models[g].samples, revision: this.models[g].revision })),
    });
  }

  /** 按需获取规则实例（用于象棋/围棋走法回放与特征提取，不触发 worker） */
  _rules() {
    if (!this._aiManager) {
      const AIManager = require('./AIManager');
      this._aiManager = new AIManager();
    }
    return this._aiManager;
  }

  _loadSync(gameType) {
    const modelPath = this.modelPaths[gameType] || path.join(config.paths.data, 'ai_models', `${gameType}.json`);
    try {
      if (fs.existsSync(modelPath)) {
        const raw = JSON.parse(fs.readFileSync(modelPath, 'utf8'));
        return GAME_MODELS[gameType].normalizeModel(raw, this.config);
      }
    } catch (err) {
      logger.warn('AI 学习模型读取失败，使用基线模型', { gameType, error: err.message });
    }
    return GAME_MODELS[gameType].createDefaultModel();
  }

  /** 供 AIManager / AIWorker 读取指定棋种模型快照（只读使用） */
  getModel(gameType = 'gobang') {
    return this.models[gameType] || null;
  }

  /** 供后台 / 调试接口查看单个棋种的学习状态（不含敏感数据） */
  getStats(gameType = 'gobang') {
    const model = GAME_MODELS[gameType];
    const m = this.models[gameType];
    if (!model || !m) return null;
    const total = m.wins + m.losses + m.draws;
    const drift = {};
    for (const [key, value] of Object.entries(m.multipliers)) {
      drift[key] = Math.round((value - 1) * 1000) / 1000;
    }
    return {
      enabled: this.config.enabled !== false,
      gameType,
      difficulties: this.config.difficulties || ['hard', 'evolve'],
      minGamesForStats: this.config.minGamesForStats || 8,
      modelPath: this.modelPaths[gameType],
      version: m.version,
      revision: m.revision,
      samples: m.samples,
      wins: m.wins,
      losses: m.losses,
      draws: m.draws,
      aiWinRate: total > 0 ? Math.round((m.wins / total) * 1000) / 1000 : null,
      streak: m.streak || 0,
      openingKeys: Object.keys(m.openingStats).length,
      positionKeys: Object.keys(m.positionStats).length,
      multiplierDrift: drift,
      updatedAt: m.updatedAt,
    };
  }

  /** 汇总所有棋种的学习状态 */
  getAllStats() {
    const out = {};
    for (const game of this.games) out[game] = this.getStats(game);
    return out;
  }

  /** 原子落盘（兼容 Windows 目标文件已存在的情况） */
  async _save(gameType, model) {
    const modelPath = this.modelPaths[gameType] || path.join(config.paths.data, 'ai_models', `${gameType}.json`);
    const dir = path.dirname(modelPath);
    await fs.promises.mkdir(dir, { recursive: true });
    const tmp = `${modelPath}.tmp-${process.pid}-${Date.now()}`;
    const content = JSON.stringify(model, null, 2);
    await fs.promises.writeFile(tmp, content, 'utf8');
    try {
      await fs.promises.rename(tmp, modelPath);
    } catch (err) {
      await fs.promises.copyFile(tmp, modelPath);
      await fs.promises.unlink(tmp).catch(() => { });
    }
  }

  /** 按棋种回放落子序列，产出 AI（color=2）的决策点 */
  _replayDecisions(gameType, moves) {
    if (gameType === 'gobang') {
      return GobangModel.replayDecisions(moves, config.game.boardSizes.gobang);
    }
    if (gameType === 'chinese-chess') {
      return ChessModel.replayDecisions(moves);
    }
    if (gameType === 'go') {
      return GoModel.replayDecisions(moves, config.game.boardSizes.go);
    }
    return [];
  }

  /**
   * 记录一局 AI 对战结果并在线微调对应棋种模型
   * @param {{ gameType:string, difficulty:string, moves:Array, result:string }} payload
   *        result 为玩家视角：'win' 玩家胜(AI负) / 'loss' 玩家负(AI胜) / 'draw' 平局
   */
  recordGame(payload) {
    const task = async () => {
      const cfg = this.config;
      if (cfg.enabled === false) return { learned: false, reason: 'disabled' };
      const gameType = payload?.gameType;
      const difficulty = payload?.difficulty;
      const gameModel = GAME_MODELS[gameType];
      if (!gameModel || !(this.games || ['gobang']).includes(gameType)) {
        return { learned: false, reason: 'game-not-supported' };
      }
      if (!(cfg.difficulties || ['hard', 'evolve']).includes(difficulty)) {
        return { learned: false, reason: 'difficulty-not-supported' };
      }

      const moves = payload?.moves;
      if (!Array.isArray(moves) || moves.length < (cfg.minMoves || 6)) {
        return { learned: false, reason: 'too-short' };
      }

      let aiOutcome;
      if (payload.result === 'loss' || payload.result === 'ai_win') aiOutcome = 1;
      else if (payload.result === 'win') aiOutcome = -1;
      else if (payload.result === 'draw') aiOutcome = 0;
      else return { learned: false, reason: 'invalid-result' };

      const decisions = this._replayDecisions(gameType, moves);
      if (decisions.length < 2) return { learned: false, reason: 'no-ai-decisions' };

      const options = {
        learningRate: cfg.learningRate,
        regularization: cfg.regularization,
        weight: cfg.difficultyWeight?.[difficulty] ?? 1,
        temperature: cfg.advantageTemperature,
        candidateLimit: cfg.advantageCandidates,
        streakDamping: cfg.streakDamping,
        maxOpeningEntries: cfg.maxOpeningEntries,
        maxPositionEntries: cfg.maxPositionEntries,
      };
      if (gameType !== 'gobang') options.ai = this._rules();

      // 在副本上更新，落盘成功后再切换内存模型，避免写失败造成状态不一致
      const current = this.models[gameType];
      const candidate = gameModel.normalizeModel(JSON.parse(JSON.stringify(current)), cfg);
      const summary = gameModel.applyGameOutcome(candidate, decisions, aiOutcome, options);
      await this._save(gameType, candidate);
      this.models[gameType] = candidate;
      logger.debug('AI 学习样本已入库', {
        gameType, difficulty, result: payload.result,
        outcome: summary.outcome, samples: summary.samples, total: candidate.samples,
      });
      return { learned: true, samples: summary.samples, outcome: summary.outcome };
    };

    const run = this._queue.then(task, task);
    this._queue = run.catch((err) => {
      logger.error('AI 学习样本处理失败', { error: err.message });
    });
    return run;
  }

  /** 重置指定棋种（或 'all' 全部）为基线模型（后台调试 / 回滚用） */
  async reset(gameType = 'gobang') {
    const task = async () => {
      const targets = gameType === 'all' ? this.games : [gameType];
      const stats = {};
      for (const game of targets) {
        const model = GAME_MODELS[game];
        if (!model || !this.models[game]) continue;
        const fresh = model.createDefaultModel();
        fresh.updatedAt = Date.now();
        await this._save(game, fresh);
        this.models[game] = fresh;
        stats[game] = this.getStats(game);
      }
      logger.info('AI 学习模型已重置为基线', { games: targets });
      return gameType === 'all' ? stats : stats[gameType] || null;
    };
    const run = this._queue.then(task, task);
    this._queue = run.catch(() => { });
    return run;
  }
}

module.exports = AILearningManager;
