/**
 * 游戏内快捷反馈管理
 *
 * 与站内常规反馈（FeedbackManager / data/feedbacks/feedbacks.json）完全独立：
 * - 独立数据集合 gameFeedbacks → data/game_feedbacks/gameFeedbacks.json
 * - 独立接口 /api/game-feedbacks（提交 / 列表 / 状态与处理备注）
 * - 独立处理流转：pending(待处理) → processing(处理中) → resolved(已处理) / ignored(已忽略)，支持处理备注 note
 */
const logger = require('../utils/logger');
const dataStore = require('../utils/dataStore');
const config = require('../config');
const { compactGameContext, formatCompactJson } = require('../utils/gameFeedbackFormatter');

const VALID_STATUS = ['pending', 'processing', 'resolved', 'ignored'];
const VALID_TYPES = ['bug', 'feature', 'question', 'other'];
const COLLECTION = 'gameFeedbacks';
const MAX_CONTEXT_CHARS = 60000;

class GameFeedbackManager {
  constructor() {
    this.operationLogger = null;
    this.accountManager = null;
  }

  /** 提交游戏内反馈 */
  async submitFeedback(accountId, nickname, data = {}) {
    try {
      const gameType = typeof data.gameType === 'string'
        ? (data.gameType.trim().slice(0, 32) || 'unknown')
        : 'unknown';
      const type = VALID_TYPES.includes(data.type) ? data.type : 'bug';
      const title = String(data.title ?? '').trim().slice(0, 100);
      const content = String(data.content ?? '').trim().slice(0, 5000);
      if (!title) return { success: false, message: '标题不能为空' };
      if (!content) return { success: false, message: '反馈内容不能为空' };

      let gameContext = null;
      if (data.gameContext != null) {
        try {
          const raw = JSON.stringify(data.gameContext);
          if (raw && raw.length <= MAX_CONTEXT_CHARS) {
            // 压缩牌对象、去掉提示冗余，避免单条反馈文件过长
            gameContext = compactGameContext(data.gameContext);
          } else if (raw) {
            gameContext = { truncated: true, preview: raw.slice(0, MAX_CONTEXT_CHARS) };
          }
        } catch (err) {
          gameContext = null;
        }
      }

      const now = Date.now();
      const feedback = {
        id: `gf_${now.toString(36)}${Math.random().toString(36).slice(2, 7)}`,
        accountId,
        nickname,
        gameType,
        type,
        title,
        content,
        gameContext,
        status: 'pending',
        note: '',
        createdAt: now,
        updatedAt: now,
      };

      await dataStore.writeOne(COLLECTION, feedback.id, feedback, formatCompactJson);
      logger.info('游戏内反馈已提交', { feedbackId: feedback.id, accountId, gameType, type, title });

      if (this.operationLogger) {
        this.operationLogger.log({
          userId: accountId,
          username: nickname || '',
          action: 'game_feedback_submit',
          category: 'game_feedback',
          targetId: feedback.id,
          targetName: title,
          details: { gameType, type },
        });
      }

      return { success: true, feedback };
    } catch (err) {
      logger.error('提交游戏内反馈失败', { accountId, error: err.message });
      return { success: false, message: '提交失败' };
    }
  }

  /** 获取游戏内反馈列表（按提交时间倒序） */
  async getFeedbackList() {
    try {
      const feedbacks = await dataStore.read(COLLECTION);
      await this.enrichNicknames(feedbacks);
      return feedbacks.sort((a, b) => b.createdAt - a.createdAt);
    } catch (err) {
      logger.error('获取游戏内反馈列表失败', { error: err.message });
      return [];
    }
  }

  /** 动态填充当前昵称 */
  async enrichNicknames(feedbacks) {
    if (!this.accountManager) return;
    const cache = {};
    for (const fb of feedbacks) {
      if (!fb.accountId) continue;
      if (!cache[fb.accountId]) {
        const account = await this.accountManager.getAccount(fb.accountId);
        cache[fb.accountId] = account?.account?.nickname
          || account?.account?.username
          || fb.accountId.slice(0, config.display.nicknameTruncateLength)
          || '未知';
      }
      fb.nickname = cache[fb.accountId];
    }
  }

  /** 更新处理状态 / 处理备注 */
  async updateFeedbackStatus(feedbackId, status, note) {
    try {
      if (status === undefined && note === undefined) {
        return { success: false, message: '缺少需要更新的字段' };
      }
      if (status !== undefined && !VALID_STATUS.includes(status)) {
        return { success: false, message: '无效的状态值' };
      }

      const feedbacks = await dataStore.read(COLLECTION);
      const index = feedbacks.findIndex((f) => f.id === feedbackId);
      if (index === -1) {
        return { success: false, message: '反馈不存在' };
      }

      const feedback = feedbacks[index];
      if (status !== undefined) {
        feedback.status = status;
        feedback.handledAt = Date.now();
      }
      if (note !== undefined) {
        feedback.note = String(note ?? '').slice(0, 1000);
      }
      feedback.updatedAt = Date.now();
      feedbacks[index] = feedback;
      await dataStore.writeOne(COLLECTION, feedback.id, feedback, formatCompactJson);

      logger.info('游戏内反馈已处理', { feedbackId, status: status ?? feedback.status, hasNote: note !== undefined });

      if (this.operationLogger) {
        this.operationLogger.log({
          userId: 'admin',
          username: '管理员',
          action: 'game_feedback_handle',
          category: 'game_feedback',
          targetId: feedbackId,
          targetName: feedback.title || feedbackId,
          details: { status: feedback.status, note: feedback.note || '' },
        });
      }

      return { success: true, feedback };
    } catch (err) {
      logger.error('更新游戏内反馈失败', { feedbackId, error: err.message });
      return { success: false, message: '更新失败' };
    }
  }
}

module.exports = new GameFeedbackManager();
