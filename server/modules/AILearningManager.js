/**
 * AI 在线学习管理器（主线程）
 *
 * 仅接收「困难 / 进化」难度的五子棋对局结算作为训练样本；
 * easy/medium 以及其它棋种一律忽略，保证既有 AI 行为不变。
 * 采用相对优势信用分配，权重与统计格式保持通用稳定，历史样本直接续训；
 * 模型落盘于 data/ai_models/gobang.json，AIWorker 通过文件 mtime 自动热加载。
 */
const fs = require('fs');
const path = require('path');
const config = require('../config');
const logger = require('../utils/logger');
const {
  createDefaultModel,
  normalizeModel,
  replayDecisions,
  applyGameOutcome,
} = require('./ai/GobangModel');

class AILearningManager {
  constructor(options = {}) {
    this.config = config.aiLearning || {};
    this.modelPath = options.modelPath || path.join(config.paths.data, 'ai_models', 'gobang.json');
    this._queue = Promise.resolve();
    this.model = this._loadSync();
    logger.info('AI 学习模型已加载', {
      path: this.modelPath,
      samples: this.model.samples,
      revision: this.model.revision,
    });
  }

  _loadSync() {
    try {
      if (fs.existsSync(this.modelPath)) {
        const raw = JSON.parse(fs.readFileSync(this.modelPath, 'utf8'));
        return normalizeModel(raw, this.config);
      }
    } catch (err) {
      logger.warn('AI 学习模型读取失败，使用基线模型', { error: err.message });
    }
    return createDefaultModel();
  }

  /** 供 AIManager / AIWorker 读取当前模型快照（只读使用） */
  getModel() {
    return this.model;
  }

  /** 供后台 / 调试接口查看学习状态（不含敏感数据） */
  getStats() {
    const m = this.model;
    const total = m.wins + m.losses + m.draws;
    const drift = {};
    for (const [key, value] of Object.entries(m.multipliers)) {
      drift[key] = Math.round((value - 1) * 1000) / 1000;
    }
    return {
      enabled: this.config.enabled !== false,
      gameType: 'gobang',
      difficulties: this.config.difficulties || ['hard', 'evolve'],
      minGamesForStats: this.config.minGamesForStats || 8,
      modelPath: this.modelPath,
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

  /** 原子落盘（兼容 Windows 目标文件已存在的情况） */
  async _save(model) {
    const dir = path.dirname(this.modelPath);
    await fs.promises.mkdir(dir, { recursive: true });
    const tmp = `${this.modelPath}.tmp-${process.pid}-${Date.now()}`;
    const content = JSON.stringify(model, null, 2);
    await fs.promises.writeFile(tmp, content, 'utf8');
    try {
      await fs.promises.rename(tmp, this.modelPath);
    } catch (err) {
      await fs.promises.copyFile(tmp, this.modelPath);
      await fs.promises.unlink(tmp).catch(() => { });
    }
  }

  /**
   * 记录一局 AI 对战结果并在线微调模型
   * @param {{ gameType:string, difficulty:string, moves:Array, result:string }} payload
   *        result 为玩家视角：'win' 玩家胜(AI负) / 'loss' 玩家负(AI胜) / 'draw' 平局
   * @returns {Promise<{learned:boolean, reason?:string, samples?:number}>}
   */
  recordGame(payload) {
    const task = async () => {
      const cfg = this.config;
      if (cfg.enabled === false) return { learned: false, reason: 'disabled' };
      const gameType = payload?.gameType;
      const difficulty = payload?.difficulty;
      if (!(cfg.games || ['gobang']).includes(gameType)) return { learned: false, reason: 'game-not-supported' };
      if (!(cfg.difficulties || ['hard', 'evolve']).includes(difficulty)) return { learned: false, reason: 'difficulty-not-supported' };

      const moves = payload?.moves;
      if (!Array.isArray(moves) || moves.length < (cfg.minMoves || 6)) {
        return { learned: false, reason: 'too-short' };
      }

      let aiOutcome;
      if (payload.result === 'loss' || payload.result === 'ai_win') aiOutcome = 1;
      else if (payload.result === 'win') aiOutcome = -1;
      else if (payload.result === 'draw') aiOutcome = 0;
      else return { learned: false, reason: 'invalid-result' };

      const decisions = replayDecisions(moves, config.game.boardSizes.gobang);
      if (decisions.length < 2) return { learned: false, reason: 'no-ai-decisions' };

      // 在副本上更新，落盘成功后再切换内存模型，避免写失败造成状态不一致
      const candidate = normalizeModel(JSON.parse(JSON.stringify(this.model)), cfg);
      const summary = applyGameOutcome(candidate, decisions, aiOutcome, {
        learningRate: cfg.learningRate,
        regularization: cfg.regularization,
        weight: cfg.difficultyWeight?.[difficulty] ?? 1,
        temperature: cfg.advantageTemperature,
        candidateLimit: cfg.advantageCandidates,
        streakDamping: cfg.streakDamping,
        maxOpeningEntries: cfg.maxOpeningEntries,
        maxPositionEntries: cfg.maxPositionEntries,
      });
      await this._save(candidate);
      this.model = candidate;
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

  /** 重置为基线模型（后台调试 / 回滚用） */
  async reset() {
    const task = async () => {
      const fresh = createDefaultModel();
      fresh.updatedAt = Date.now();
      await this._save(fresh);
      this.model = fresh;
      logger.info('AI 学习模型已重置为基线');
      return this.getStats();
    };
    const run = this._queue.then(task, task);
    this._queue = run.catch(() => { });
    return run;
  }
}

module.exports = AILearningManager;
