// AchievementManager.js - 成就管理模块
const config = require('../config');
const logger = require('../utils/logger');
const dataStore = require('../utils/dataStore');
const { normalizeAchievementId, normalizeAchievementList } = require('./achievementIds');

// 成就奖励补发邮件标识（用于幂等去重）
const COMPENSATION_MAIL_KIND = 'achievement_reward_adjustment';

// 历史成就奖励表（本次统一调价前的已发放标准），键为语义化字符串 ID
const LEGACY_ACHIEVEMENT_EXP = (() => {
  const raw = {
    1: 100, 2: 200, 3: 400, 4: 800, 5: 2000, 6: 3500, 7: 10000,
    10: 200, 11: 1000, 12: 2000, 13: 4000,
    20: 200, 21: 1000, 22: 2000, 23: 5000,
    24: 200, 25: 1000, 26: 2000, 27: 4000, 28: 500, 29: 1500,
    30: 200, 31: 1000, 32: 2000, 33: 5000,
    40: 400, 41: 1000, 42: 1500, 43: 2000, 44: 3000, 45: 3500, 46: 10000,
    50: 300, 51: 500, 52: 600, 53: 1000, 54: 2000, 55: 5000,
    60: 300, 61: 400, 62: 200, 63: 600,
    70: 100, 71: 500, 72: 1000, 73: 2000, 74: 3500, 75: 10000,
    100: 200, 101: 300, 102: 300, 103: 600, 104: 400, 105: 800, 106: 500, 107: 1000,
    108: 100, 109: 300, 110: 300, 111: 200, 114: 1000, 115: 2000, 118: 1000, 119: 2000,
    120: 1000, 121: 2000, 122: 4000, 125: 500, 127: 1000, 128: 200, 129: 200,
    130: 600, 131: 300, 132: 1000,
    140: 100, 141: 200, 142: 200, 143: 800, 144: 1000, 145: 1000, 146: 1500, 147: 2000,
    148: 1200, 149: 2500, 150: 4000, 151: 1500, 152: 3000, 153: 800, 154: 2000, 155: 4000,
    156: 800, 157: 300, 158: 1500, 159: 3000, 160: 1200, 161: 800, 162: 5000,
    163: 1000, 164: 2000, 165: 4000, 166: 6000, 167: 10000, 168: 20000,
    169: 2000, 170: 2000, 171: 2000, 172: 15000, 173: 2000, 174: 2000, 175: 2000, 176: 2000,
    177: 3000, 178: 3000, 179: 3000, 180: 3000, 181: 3000, 182: 3000, 183: 3000, 184: 8000,
    190: 100, 191: 300, 192: 500, 193: 500, 194: 500, 195: 500, 196: 600, 197: 1000, 198: 1500,
    200: 1200, 201: 800, 202: 500, 203: 700, 204: 600, 205: 300, 206: 1800, 207: 600,
    208: 800, 209: 1200, 210: 1200, 211: 1200, 212: 1000, 213: 1000, 214: 3000,
    220: 100, 221: 400, 222: 1500, 223: 300, 224: 1200, 225: 3000, 226: 1000, 227: 2500,
    228: 1500, 229: 800, 230: 2500, 231: 1200, 232: 1000, 233: 800, 234: 1000
  };
  const map = {};
  for (const [numericId, exp] of Object.entries(raw)) {
    const id = normalizeAchievementId(numericId);
    if (id) map[id] = exp;
  }
  return map;
})();

class AchievementManager {
  constructor(accountManager = null, userManager = null) {
    this.accountManager = accountManager;
    this.userManager = userManager;
    this.operationLogger = null;
    this.achievements = this.loadAchievements();
    // 语义化字符串 ID -> 成就定义，O(1) 查找并保证 ID 唯一
    this.achievementMap = new Map();
    for (const achievement of this.achievements) {
      if (typeof achievement.id !== 'string' || !achievement.id) {
        throw new Error('成就配置缺少字符串 id');
      }
      if (this.achievementMap.has(achievement.id)) {
        throw new Error(`成就 id 重复: ${achievement.id}`);
      }
      this.achievementMap.set(achievement.id, achievement);
    }
  }

  // 加载成就配置
  loadAchievements() {
    return [
      // 新手成就
      {
        id: 'first_win',
        name: '初露锋芒',
        description: '获得第一场胜利',
        type: 'game',
        condition: { wins: 1 },
        reward: { exp: 100, badge: 'first_win' }
      },
      {
        id: 'five_wins',
        name: '渐入佳境',
        description: '获得五场胜利',
        type: 'game',
        condition: { wins: 5 },
        reward: { exp: 300, badge: 'five_wins' }
      },
      {
        id: 'ten_wins',
        name: '常胜将军',
        description: '获得十场胜利',
        type: 'game',
        condition: { wins: 10 },
        reward: { exp: 600, badge: 'ten_wins' }
      },
      {
        id: 'twenty_wins',
        name: '百战百胜',
        description: '获得二十场胜利',
        type: 'game',
        condition: { wins: 20 },
        reward: { exp: 1200, badge: 'twenty_wins' }
      },
      {
        id: 'fifty_wins',
        name: '棋坛宗师',
        description: '获得五十场胜利',
        type: 'game',
        condition: { wins: 50 },
        reward: { exp: 3000, badge: 'fifty_wins' }
      },
      {
        id: 'hundred_wins',
        name: '一代棋圣',
        description: '获得一百场胜利',
        type: 'game',
        condition: { wins: 100 },
        reward: { exp: 6000, badge: 'hundred_wins' }
      },
      {
        id: 'thousand_wins',
        name: '千场不败',
        description: '获得两百场胜利',
        type: 'game',
        condition: { wins: 200 },
        reward: { exp: 12000, badge: 'thousand_wins' }
      },
      // 游戏类型成就
      {
        id: 'gobang_beginner',
        name: '五子棋新手',
        description: '在五子棋中获得5场胜利',
        type: 'game_type',
        condition: { gameType: 'gobang', wins: 5 },
        reward: { exp: 300, badge: 'gobang_beginner' }
      },
      {
        id: 'gobang_expert',
        name: '五子棋大师',
        description: '在五子棋中获得20场胜利',
        type: 'game_type',
        condition: { gameType: 'gobang', wins: 20 },
        reward: { exp: 1200, badge: 'gobang_expert' }
      },
      {
        id: 'gobang_master',
        name: '五子棋宗师',
        description: '在五子棋中获得50场胜利',
        type: 'game_type',
        condition: { gameType: 'gobang', wins: 50 },
        reward: { exp: 3000, badge: 'gobang_master' }
      },
      {
        id: 'gobang_legend',
        name: '五子棋传奇',
        description: '在五子棋中获得100场胜利',
        type: 'game_type',
        condition: { gameType: 'gobang', wins: 100 },
        reward: { exp: 6000, badge: 'gobang_legend' }
      },
      {
        id: 'chess_beginner',
        name: '象棋新手',
        description: '在象棋中获得5场胜利',
        type: 'game_type',
        condition: { gameType: 'chinese-chess', wins: 5 },
        reward: { exp: 300, badge: 'chess_beginner' }
      },
      {
        id: 'chess_expert',
        name: '象棋大师',
        description: '在象棋中获得20场胜利',
        type: 'game_type',
        condition: { gameType: 'chinese-chess', wins: 20 },
        reward: { exp: 1200, badge: 'chess_expert' }
      },
      {
        id: 'chess_master',
        name: '象棋宗师',
        description: '在象棋中获得50场胜利',
        type: 'game_type',
        condition: { gameType: 'chinese-chess', wins: 50 },
        reward: { exp: 3000, badge: 'chess_master' }
      },
      {
        id: 'chess_legend',
        name: '象棋传奇',
        description: '在象棋中获得100场胜利',
        type: 'game_type',
        condition: { gameType: 'chinese-chess', wins: 100 },
        reward: { exp: 6000, badge: 'chess_legend' }
      },
      // 贪吃蛇成就
      {
        id: 'snake_beginner',
        name: '贪吃蛇新手',
        description: '在贪吃蛇中获得5场胜利',
        type: 'game_type',
        condition: { gameType: 'snake', wins: 5 },
        reward: { exp: 300, badge: 'snake_beginner' }
      },
      {
        id: 'snake_expert',
        name: '贪吃蛇高手',
        description: '在贪吃蛇中获得20场胜利',
        type: 'game_type',
        condition: { gameType: 'snake', wins: 20 },
        reward: { exp: 1200, badge: 'snake_expert' }
      },
      {
        id: 'snake_master',
        name: '贪吃蛇大师',
        description: '在贪吃蛇中获得50场胜利',
        type: 'game_type',
        condition: { gameType: 'snake', wins: 50 },
        reward: { exp: 3000, badge: 'snake_master' }
      },
      {
        id: 'snake_legend',
        name: '贪吃蛇传奇',
        description: '在贪吃蛇中获得100场胜利',
        type: 'game_type',
        condition: { gameType: 'snake', wins: 100 },
        reward: { exp: 6000, badge: 'snake_legend' }
      },
      {
        id: 'snake_king',
        name: '蛇王',
        description: '贪吃蛇最高分达到200分',
        type: 'game_type',
        condition: { gameType: 'snake', highScore: 200 },
        reward: { exp: 800, badge: 'snake_king' }
      },
      {
        id: 'snake_god',
        name: '蛇神',
        description: '贪吃蛇最高分达到500分',
        type: 'game_type',
        condition: { gameType: 'snake', highScore: 500 },
        reward: { exp: 2500, badge: 'snake_god' }
      },
      {
        id: 'go_beginner',
        name: '围棋新手',
        description: '在围棋中获得5场胜利',
        type: 'game_type',
        condition: { gameType: 'go', wins: 5 },
        reward: { exp: 300, badge: 'go_beginner' }
      },
      {
        id: 'go_expert',
        name: '围棋大师',
        description: '在围棋中获得20场胜利',
        type: 'game_type',
        condition: { gameType: 'go', wins: 20 },
        reward: { exp: 1200, badge: 'go_expert' }
      },
      {
        id: 'go_master',
        name: '围棋宗师',
        description: '在围棋中获得50场胜利',
        type: 'game_type',
        condition: { gameType: 'go', wins: 50 },
        reward: { exp: 3000, badge: 'go_master' }
      },
      {
        id: 'go_legend',
        name: '围棋传奇',
        description: '在围棋中获得100场胜利',
        type: 'game_type',
        condition: { gameType: 'go', wins: 100 },
        reward: { exp: 6000, badge: 'go_legend' }
      },
      // 等级成就
      {
        id: 'level_5',
        name: '入门新手',
        description: '达到5级',
        type: 'level',
        condition: { level: 5 },
        reward: { exp: 300, badge: 'level_5' }
      },
      {
        id: 'level_10',
        name: '登堂入室',
        description: '达到10级',
        type: 'level',
        condition: { level: 10 },
        reward: { exp: 800, badge: 'level_10' }
      },
      {
        id: 'level_15',
        name: '炉火纯青',
        description: '达到15级',
        type: 'level',
        condition: { level: 15 },
        reward: { exp: 1500, badge: 'level_15' }
      },
      {
        id: 'level_20',
        name: '一代宗师',
        description: '达到20级',
        type: 'level',
        condition: { level: 20 },
        reward: { exp: 2200, badge: 'level_20' }
      },
      {
        id: 'level_25',
        name: '棋坛泰斗',
        description: '达到25级',
        type: 'level',
        condition: { level: 25 },
        reward: { exp: 3000, badge: 'level_25' }
      },
      {
        id: 'level_30',
        name: '传奇棋圣',
        description: '达到30级',
        type: 'level',
        condition: { level: 30 },
        reward: { exp: 4000, badge: 'level_30' }
      },
      {
        id: 'level_50',
        name: '神话传说',
        description: '达到50级',
        type: 'level',
        condition: { level: 50 },
        reward: { exp: 12000, badge: 'level_50' }
      },
      // 连胜成就
      {
        id: 'streak_3',
        name: '势如破竹',
        description: '获得3连胜',
        type: 'streak',
        condition: { streak: 3 },
        reward: { exp: 300, badge: 'streak_3' }
      },
      {
        id: 'streak_5',
        name: '势不可挡',
        description: '获得5连胜',
        type: 'streak',
        condition: { streak: 5 },
        reward: { exp: 600, badge: 'streak_5' }
      },
      {
        id: 'streak_10',
        name: '无人能敌',
        description: '获得10连胜',
        type: 'streak',
        condition: { streak: 10 },
        reward: { exp: 1200, badge: 'streak_10' }
      },
      {
        id: 'streak_15',
        name: '传奇连胜',
        description: '获得15连胜',
        type: 'streak',
        condition: { streak: 15 },
        reward: { exp: 2000, badge: 'streak_15' }
      },
      {
        id: 'streak_20',
        name: '不败神话',
        description: '获得20连胜',
        type: 'streak',
        condition: { streak: 20 },
        reward: { exp: 3000, badge: 'streak_20' }
      },
      {
        id: 'streak_50',
        name: '永恒传奇',
        description: '获得30连胜',
        type: 'streak',
        condition: { streak: 30 },
        reward: { exp: 8000, badge: 'streak_50' }
      },
      // 特殊成就
      {
        id: 'perfect_win',
        name: '完美胜利',
        description: '在10步内获得胜利',
        type: 'game',
        condition: { maxMoves: 10, result: 'win' },
        reward: { exp: 500, badge: 'perfect_win' }
      },
      {
        id: 'comeback_win',
        name: '逆转乾坤',
        description: '在落后情况下获得胜利',
        type: 'game',
        condition: { comeback: true, result: 'win' },
        reward: { exp: 600, badge: 'comeback_win' }
      },
      {
        id: 'first_draw',
        name: '握手言和',
        description: '获得第一场平局',
        type: 'game',
        condition: { draws: 1 },
        reward: { exp: 200, badge: 'first_draw' }
      },
      {
        id: 'hundred_draws',
        name: '百场平局',
        description: '获得十场平局',
        type: 'game',
        condition: { draws: 10 },
        reward: { exp: 800, badge: 'hundred_draws' }
      },
      // AI 相关成就
      {
        id: 'beat_ai_easy',
        name: '战胜简单AI',
        description: '在人机对战中战胜简单难度AI',
        type: 'ai',
        condition: { difficulty: 'easy', result: 'win' },
        reward: { exp: 100, badge: 'beat_ai_easy' }
      },
      {
        id: 'beat_ai_medium',
        name: '战胜中等AI',
        description: '在人机对战中战胜中等难度AI',
        type: 'ai',
        condition: { difficulty: 'medium', result: 'win' },
        reward: { exp: 500, badge: 'beat_ai_medium' }
      },
      {
        id: 'beat_ai_hard',
        name: '战胜困难AI',
        description: '在人机对战中战胜困难难度AI',
        type: 'ai',
        condition: { difficulty: 'hard', result: 'win' },
        reward: { exp: 1500, badge: 'beat_ai_hard' }
      },
      {
        id: 'ai_killer',
        name: 'AI杀手',
        description: '在人机对战中获得10场胜利',
        type: 'ai',
        condition: { wins: 10 },
        reward: { exp: 2500, badge: 'ai_killer' }
      },
      {
        id: 'ai_master',
        name: 'AI大师',
        description: '在人机对战中获得20场胜利',
        type: 'ai',
        condition: { wins: 20 },
        reward: { exp: 5000, badge: 'ai_master' }
      },
      {
        id: 'ai_terminator',
        name: 'AI终结者',
        description: '在人机对战中获得50场胜利',
        type: 'ai',
        condition: { wins: 50 },
        reward: { exp: 15000, badge: 'ai_terminator' }
      },
      // 创意成就
      {
        id: 'first_move',
        name: '第一步',
        description: '进行第一场游戏',
        type: 'creative',
        condition: { firstGame: true },
        reward: { exp: 200, badge: 'first_move' }
      },
      {
        id: 'night_owl',
        name: '夜猫子',
        description: '在凌晨2点到6点之间进行游戏',
        type: 'creative',
        condition: { nightGame: true },
        reward: { exp: 300, badge: 'night_owl' }
      },
      {
        id: 'weekend_warrior',
        name: '周末战士',
        description: '在周末进行游戏',
        type: 'creative',
        condition: { weekendGame: true },
        reward: { exp: 300, badge: 'weekend_warrior' }
      },
      {
        id: 'chatty_cathy',
        name: '话痨',
        description: '发送50条聊天消息',
        type: 'creative',
        condition: { chatMessages: 50 },
        reward: { exp: 500, badge: 'chatty_cathy' }
      },
      {
        id: 'silent_killer',
        name: '沉默杀手',
        description: '在游戏中不发送任何消息并获得胜利',
        type: 'creative',
        condition: { silentWin: true },
        reward: { exp: 500, badge: 'silent_killer' }
      },
      {
        id: 'comeback_kid',
        name: '逆袭之王',
        description: '连续3场在落后情况下获得胜利',
        type: 'creative',
        condition: { comebackStreak: 3 },
        reward: { exp: 800, badge: 'comeback_kid' }
      },
      {
        id: 'jack_of_all_trades',
        name: '全能选手',
        description: '在所有棋种中至少获得1场胜利',
        type: 'creative',
        condition: { allGameTypes: true },
        reward: { exp: 1200, badge: 'jack_of_all_trades' }
      },
      {
        id: 'specialist',
        name: '专精选手',
        description: '只玩一种棋种并获得20场胜利',
        type: 'creative',
        condition: { singleGameType: true },
        reward: { exp: 400, badge: 'specialist' }
      },
      {
        id: 'quick_draw',
        name: '快枪手',
        description: '在5分钟内完成一场游戏',
        type: 'creative',
        condition: { quickGame: true },
        reward: { exp: 150, badge: 'quick_draw' }
      },
      {
        id: 'slow_play',
        name: '慢玩家',
        description: '完成一场超过15分钟的游戏',
        type: 'creative',
        condition: { slowGame: true },
        reward: { exp: 300, badge: 'slow_play' }
      },
      {
        id: 'lucky_star',
        name: '幸运星',
        description: '在游戏中获得一次幸运胜利',
        type: 'creative',
        condition: { luckyWin: true },
        reward: { exp: 300, badge: 'lucky_star' }
      },
      {
        id: 'unlucky',
        name: '倒霉蛋',
        description: '在游戏中获得一次不幸失败',
        type: 'creative',
        condition: { unluckyLoss: true },
        reward: { exp: 200, badge: 'unlucky' }
      },
      {
        id: 'achievement_hunter',
        name: '成就猎人',
        description: '解锁10个成就',
        type: 'creative',
        condition: { achievements: 10 },
        reward: { exp: 1500, badge: 'achievement_hunter' }
      },
      {
        id: 'achievement_master',
        name: '成就大师',
        description: '解锁所有成就',
        type: 'creative',
        condition: { allAchievements: true },
        reward: { exp: 50000, badge: 'achievement_master' }
      },
      {
        id: 'badge_collector',
        name: '收藏家',
        description: '收集10个徽章',
        type: 'creative',
        condition: { badges: 10 },
        reward: { exp: 1200, badge: 'badge_collector' }
      },
      {
        id: 'badge_master',
        name: '徽章大师',
        description: '收集所有徽章',
        type: 'creative',
        condition: { allBadges: true },
        reward: { exp: 30000, badge: 'badge_master' }
      },
      {
        id: 'game_maniac',
        name: '游戏狂人',
        description: '一天内进行10场游戏',
        type: 'creative',
        condition: { dailyGames: 10 },
        reward: { exp: 800, badge: 'game_maniac' }
      },
      {
        id: 'game_daily',
        name: '游戏达人',
        description: '一周内进行30场游戏',
        type: 'creative',
        condition: { weeklyGames: 30 },
        reward: { exp: 2000, badge: 'game_daily' }
      },
      {
        id: 'game_monthly',
        name: '游戏宗师',
        description: '一个月内进行100场游戏',
        type: 'creative',
        condition: { monthlyGames: 100 },
        reward: { exp: 5000, badge: 'game_monthly' }
      },
      {
        id: 'chat_king',
        name: '聊天之王',
        description: '发送200条聊天消息',
        type: 'creative',
        condition: { chatMessages: 200 },
        reward: { exp: 1200, badge: 'chat_king' }
      },
      {
        id: 'comeback_king',
        name: '逆转之王',
        description: '连续5场在落后情况下获得胜利',
        type: 'creative',
        condition: { comebackStreak: 5 },
        reward: { exp: 1800, badge: 'comeback_king' }
      },
      {
        id: 'perfect_king',
        name: '完美之王',
        description: '在8步内获得胜利',
        type: 'creative',
        condition: { maxMoves: 8, result: 'win' },
        reward: { exp: 600, badge: 'perfect_king' }
      },
      {
        id: 'long_game_king',
        name: '持久战之王',
        description: '完成一场超过30分钟的游戏',
        type: 'creative',
        condition: { slowGame: true, minDuration: 30 },
        reward: { exp: 600, badge: 'long_game_king' }
      },
      {
        id: 'newbie_protection',
        name: '新手保护',
        description: '在10级以下获得10场胜利',
        type: 'creative',
        condition: { lowLevelWins: 10 },
        reward: { exp: 600, badge: 'newbie_protection' }
      },
      {
        id: 'return_player',
        name: '老手回归',
        description: '7天未登录后回归游戏',
        type: 'creative',
        condition: { returnPlayer: true },
        reward: { exp: 300, badge: 'return_player' }
      },
      {
        id: 'long_return_player',
        name: '长期离线',
        description: '30天未登录后回归游戏',
        type: 'creative',
        condition: { longReturnPlayer: true },
        reward: { exp: 1000, badge: 'long_return_player' }
      },
      // 消消乐成就
      {
        id: 'match3_first_clear',
        name: '首消',
        description: '首次通关任一关卡',
        type: 'game_type',
        condition: { gameType: 'match3', maxLevel: 1 },
        reward: { exp: 100, badge: 'match3_first_clear' }
      },
      {
        id: 'match3_first_3star',
        name: '三星初现',
        description: '首次在关卡中拿到3星',
        type: 'game_type',
        condition: { gameType: 'match3', stars: 3 },
        reward: { exp: 200, badge: 'match3_first_3star' }
      },
      {
        id: 'match3_combo_5',
        name: '连锁新手',
        description: '单局最高连锁达到5',
        type: 'game_type',
        condition: { gameType: 'match3', maxCombo: 5 },
        reward: { exp: 300, badge: 'match3_combo_5' }
      },
      {
        id: 'match3_combo_10',
        name: '连锁大师',
        description: '单局最高连锁达到10',
        type: 'game_type',
        condition: { gameType: 'match3', maxCombo: 10 },
        reward: { exp: 800, badge: 'match3_combo_10' }
      },
      {
        id: 'match3_score_60000',
        name: '消除达人',
        description: '无尽模式单局分数达到60000',
        type: 'game_type',
        condition: { gameType: 'match3', highScore: 60000 },
        reward: { exp: 1200, badge: 'match3_score_60000' }
      },
      {
        id: 'match3_level_10',
        name: '闯关十关',
        description: '通关第10关',
        type: 'game_type',
        condition: { gameType: 'match3', maxLevel: 10 },
        reward: { exp: 1200, badge: 'match3_level_10' }
      },
      {
        id: 'match3_all_star_chapter',
        name: '星辉初现',
        description: '累计获得30颗星',
        type: 'game_type',
        condition: { gameType: 'match3', totalStars: 30 },
        reward: { exp: 1800, badge: 'match3_all_star_chapter' }
      },
      {
        id: 'match3_king',
        name: '无尽好手',
        description: '无尽模式最高分达到150000',
        type: 'game_type',
        condition: { gameType: 'match3', highScore: 150000 },
        reward: { exp: 2500, badge: 'match3_king' }
      },
      {
        id: 'match3_level_20',
        name: '闯关二十关',
        description: '通关第20关',
        type: 'game_type',
        condition: { gameType: 'match3', maxLevel: 20 },
        reward: { exp: 2500, badge: 'match3_level_20' }
      },
      {
        id: 'match3_stars_60',
        name: '星辉渐盛',
        description: '累计获得60颗星',
        type: 'game_type',
        condition: { gameType: 'match3', totalStars: 60 },
        reward: { exp: 3500, badge: 'match3_stars_60' }
      },
      {
        id: 'match3_all_3star',
        name: '星海巡游',
        description: '累计获得90颗星',
        type: 'game_type',
        condition: { gameType: 'match3', totalStars: 90 },
        reward: { exp: 6000, badge: 'match3_all_3star' }
      },
      {
        id: 'match3_combo_15',
        name: '连锁狂人',
        description: '单局最高连锁达到15',
        type: 'game_type',
        condition: { gameType: 'match3', maxCombo: 15 },
        reward: { exp: 2000, badge: 'match3_combo_15' }
      },
      {
        id: 'match3_score_300000',
        name: '无尽高手',
        description: '无尽模式最高分达到300000',
        type: 'game_type',
        condition: { gameType: 'match3', highScore: 300000 },
        reward: { exp: 4000, badge: 'match3_score_300000' }
      },
      // 娱乐玩法（三色爽局 / 肉鸽试炼）的成绩与标准无尽隔离，各自的里程碑单独定义
      {
        id: 'match3_three_300000',
        name: '三色入门',
        description: '三色爽局单局分数达到300000',
        type: 'game_type',
        condition: { gameType: 'match3', highScore3: 300000 },
        reward: { exp: 1000, badge: 'match3_three_300000' }
      },
      {
        id: 'match3_three_1000000',
        name: '三色狂潮',
        description: '三色爽局单局分数达到1000000',
        type: 'game_type',
        condition: { gameType: 'match3', highScore3: 1000000 },
        reward: { exp: 3000, badge: 'match3_three_1000000' }
      },
      {
        id: 'match3_three_king',
        name: '三色巨浪',
        description: '三色爽局单局分数达到3000000',
        type: 'game_type',
        condition: { gameType: 'match3', highScore3: 3000000 },
        reward: { exp: 6000, badge: 'match3_three_king' }
      },
      {
        id: 'match3_combo3_10',
        name: '爽局连锁',
        description: '三色爽局单局最高连锁达到10',
        type: 'game_type',
        condition: { gameType: 'match3', maxCombo3: 10 },
        reward: { exp: 800, badge: 'match3_combo3_10' }
      },
      {
        id: 'match3_rogue_floor_5',
        name: '肉鸽新兵',
        description: '肉鸽试炼到达第5层',
        type: 'game_type',
        condition: { gameType: 'match3', rogueMaxFloor: 5 },
        reward: { exp: 300, badge: 'match3_rogue_floor_5' }
      },
      {
        id: 'match3_rogue_floor_15',
        name: '肉鸽老手',
        description: '肉鸽试炼到达第15层',
        type: 'game_type',
        condition: { gameType: 'match3', rogueMaxFloor: 15 },
        reward: { exp: 1800, badge: 'match3_rogue_floor_15' }
      },
      {
        id: 'match3_rogue_floor_30',
        name: '肉鸽达人',
        description: '肉鸽试炼到达第30层',
        type: 'game_type',
        condition: { gameType: 'match3', rogueMaxFloor: 30 },
        reward: { exp: 4500, badge: 'match3_rogue_floor_30' }
      },
      {
        id: 'match3_rogue_score_500000',
        name: '肉鸽金库',
        description: '肉鸽试炼单轮分数达到500000',
        type: 'game_type',
        condition: { gameType: 'match3', rogueHighScore: 500000 },
        reward: { exp: 1800, badge: 'match3_rogue_score_500000' }
      },
      {
        id: 'match3_games_50',
        name: '消消乐常客',
        description: '累计游玩50局消消乐（含各玩法）',
        type: 'game_type',
        condition: { gameType: 'match3', totalGames: 50 },
        reward: { exp: 1200, badge: 'match3_games_50' }
      },
      {
        // 开发方案 3.3 胜利闭环：击败第 30 层熔核巨神、通关本轮肉鸽（rogueWin 由结算上报，rogue meta.stats.wins 兜底）
        id: 'match3_rogue_win',
        name: '肉鸽通关',
        description: '通关肉鸽试炼（击败全部3个Boss）',
        type: 'game_type',
        condition: { gameType: 'match3', rogueWin: true },
        reward: { exp: 6000, badge: 'match3_rogue_win' }
      },
      // 肉鸽长尾成就（开发方案 4.5）：Boss 击败数 / 进阶通关 / 角色通关 / 硬核通关，
      // 条件字段与 buildGameTypeStats 的统计一一对应，数据来自 rogue 养成存档（服务端权威）
      {
        id: 'match3_rogue_boss_1',
        name: '初破强敌',
        description: '在肉鸽试炼中击败第1个Boss',
        type: 'game_type',
        condition: { gameType: 'match3', rogueBossKills: 1 },
        reward: { exp: 1200, badge: 'match3_rogue_boss_1' }
      },
      {
        id: 'match3_rogue_boss_2',
        name: '再破强敌',
        description: '在肉鸽试炼中累计击败2个Boss',
        type: 'game_type',
        condition: { gameType: 'match3', rogueBossKills: 2 },
        reward: { exp: 2500, badge: 'match3_rogue_boss_2' }
      },
      {
        id: 'match3_rogue_boss_3',
        name: '三王全灭',
        description: '在肉鸽试炼中击败全部3个Boss',
        type: 'game_type',
        condition: { gameType: 'match3', rogueBossKills: 3 },
        reward: { exp: 5000, badge: 'match3_rogue_boss_3' }
      },
      {
        id: 'match3_rogue_asc_3',
        name: '进阶挑战者',
        description: '通关肉鸽试炼进阶3',
        type: 'game_type',
        condition: { gameType: 'match3', rogueAscension: 3 },
        reward: { exp: 8000, badge: 'match3_rogue_asc_3' }
      },
      {
        id: 'match3_rogue_asc_5',
        name: '进阶征服者',
        description: '通关肉鸽试炼进阶5',
        type: 'game_type',
        condition: { gameType: 'match3', rogueAscension: 5 },
        reward: { exp: 12000, badge: 'match3_rogue_asc_5' }
      },
      {
        id: 'match3_rogue_asc_10',
        name: '进阶传奇',
        description: '通关肉鸽试炼最高进阶10',
        type: 'game_type',
        condition: { gameType: 'match3', rogueAscension: 10 },
        reward: { exp: 25000, badge: 'match3_rogue_asc_10' }
      },
      {
        id: 'match3_rogue_char_sorcerer',
        name: '连锁术士通关',
        description: '使用连锁术士通关肉鸽试炼',
        type: 'game_type',
        condition: { gameType: 'match3', rogueCharacter: 'sorcerer' },
        reward: { exp: 4000, badge: 'match3_rogue_char_sorcerer' }
      },
      {
        id: 'match3_rogue_char_guardian',
        name: '壁垒守卫通关',
        description: '使用壁垒守卫通关肉鸽试炼',
        type: 'game_type',
        condition: { gameType: 'match3', rogueCharacter: 'guardian' },
        reward: { exp: 4000, badge: 'match3_rogue_char_guardian' }
      },
      {
        id: 'match3_rogue_char_palette',
        name: '调色术士通关',
        description: '使用调色术士通关肉鸽试炼',
        type: 'game_type',
        condition: { gameType: 'match3', rogueCharacter: 'palette' },
        reward: { exp: 4000, badge: 'match3_rogue_char_palette' }
      },
      {
        id: 'match3_rogue_hardcore',
        name: '硬核通关',
        description: '在硬核模式（禁用全部局外加成）下通关肉鸽试炼',
        type: 'game_type',
        condition: { gameType: 'match3', hardcoreWin: true },
        reward: { exp: 20000, badge: 'match3_rogue_hardcore' }
      },
      // 角色扩展（开发方案 3.8 扩展）：4 个新角色的通关徽章 + 7 个角色的「出战 15 轮」熟练徽章 + 全角色通关
      // 数据来自 rogue 养成存档的 charStats（服务端权威），口径与 buildGameTypeStats 的 CharWins / CharRuns 一一对应
      {
        id: 'match3_rogue_char_bounty',
        name: '赏金猎人通关',
        description: '使用赏金猎人通关肉鸽试炼',
        type: 'game_type',
        condition: { gameType: 'match3', rogueCharacter: 'bounty' },
        reward: { exp: 4000, badge: 'match3_rogue_char_bounty' }
      },
      {
        id: 'match3_rogue_char_bomber',
        name: '爆破专家通关',
        description: '使用爆破专家通关肉鸽试炼',
        type: 'game_type',
        condition: { gameType: 'match3', rogueCharacter: 'bomber' },
        reward: { exp: 4000, badge: 'match3_rogue_char_bomber' }
      },
      {
        id: 'match3_rogue_char_gambler',
        name: '幸运儿通关',
        description: '使用幸运儿通关肉鸽试炼',
        type: 'game_type',
        condition: { gameType: 'match3', rogueCharacter: 'gambler' },
        reward: { exp: 4000, badge: 'match3_rogue_char_gambler' }
      },
      {
        id: 'match3_rogue_char_prism',
        name: '棱镜师通关',
        description: '使用棱镜师通关肉鸽试炼',
        type: 'game_type',
        condition: { gameType: 'match3', rogueCharacter: 'prism' },
        reward: { exp: 4000, badge: 'match3_rogue_char_prism' }
      },
      {
        id: 'match3_rogue_master_sorcerer',
        name: '连锁术士·宗师',
        description: '使用连锁术士累计出战15轮',
        type: 'game_type',
        condition: { gameType: 'match3', rogueCharacterRuns: 15, rogueCharacterId: 'sorcerer' },
        reward: { exp: 5000, badge: 'match3_rogue_master_sorcerer' }
      },
      {
        id: 'match3_rogue_master_guardian',
        name: '壁垒守卫·宗师',
        description: '使用壁垒守卫累计出战15轮',
        type: 'game_type',
        condition: { gameType: 'match3', rogueCharacterRuns: 15, rogueCharacterId: 'guardian' },
        reward: { exp: 5000, badge: 'match3_rogue_master_guardian' }
      },
      {
        id: 'match3_rogue_master_palette',
        name: '调色术士·宗师',
        description: '使用调色术士累计出战15轮',
        type: 'game_type',
        condition: { gameType: 'match3', rogueCharacterRuns: 15, rogueCharacterId: 'palette' },
        reward: { exp: 5000, badge: 'match3_rogue_master_palette' }
      },
      {
        id: 'match3_rogue_master_bounty',
        name: '赏金猎人·宗师',
        description: '使用赏金猎人累计出战15轮',
        type: 'game_type',
        condition: { gameType: 'match3', rogueCharacterRuns: 15, rogueCharacterId: 'bounty' },
        reward: { exp: 5000, badge: 'match3_rogue_master_bounty' }
      },
      {
        id: 'match3_rogue_master_bomber',
        name: '爆破专家·宗师',
        description: '使用爆破专家累计出战15轮',
        type: 'game_type',
        condition: { gameType: 'match3', rogueCharacterRuns: 15, rogueCharacterId: 'bomber' },
        reward: { exp: 5000, badge: 'match3_rogue_master_bomber' }
      },
      {
        id: 'match3_rogue_master_gambler',
        name: '幸运儿·宗师',
        description: '使用幸运儿累计出战15轮',
        type: 'game_type',
        condition: { gameType: 'match3', rogueCharacterRuns: 15, rogueCharacterId: 'gambler' },
        reward: { exp: 5000, badge: 'match3_rogue_master_gambler' }
      },
      {
        id: 'match3_rogue_master_prism',
        name: '棱镜师·宗师',
        description: '使用棱镜师累计出战15轮',
        type: 'game_type',
        condition: { gameType: 'match3', rogueCharacterRuns: 15, rogueCharacterId: 'prism' },
        reward: { exp: 5000, badge: 'match3_rogue_master_prism' }
      },
      {
        id: 'match3_rogue_all_chars',
        name: '群英荟萃',
        description: '用全部7个角色各通关一次肉鸽试炼',
        type: 'game_type',
        condition: { gameType: 'match3', rogueAllChars: 7 },
        reward: { exp: 15000, badge: 'match3_rogue_all_chars' }
      },
      // 斗地主成就
      {
        id: 'ddz_first_win',
        name: '斗地主初胜',
        description: '在斗地主中获得1场胜利',
        type: 'game_type',
        condition: { gameType: 'doudizhu', wins: 1 },
        reward: { exp: 100, badge: 'ddz_first_win' }
      },
      {
        id: 'ddz_10_games',
        name: '牌桌常客',
        description: '累计进行10局斗地主',
        type: 'game_type',
        condition: { gameType: 'doudizhu', totalGames: 10 },
        reward: { exp: 300, badge: 'ddz_10_games' }
      },
      {
        id: 'ddz_landlord_5',
        name: '地主高手',
        description: '作为地主获得5场胜利',
        type: 'game_type',
        condition: { gameType: 'doudizhu', landlordWins: 5 },
        reward: { exp: 600, badge: 'ddz_landlord_5' }
      },
      {
        id: 'ddz_farmer_5',
        name: '农民好手',
        description: '作为农民获得5场胜利',
        type: 'game_type',
        condition: { gameType: 'doudizhu', farmerWins: 5 },
        reward: { exp: 600, badge: 'ddz_farmer_5' }
      },
      {
        id: 'ddz_spring',
        name: '春天',
        description: '在斗地主中打出1次春天',
        type: 'game_type',
        condition: { gameType: 'doudizhu', springs: 1 },
        reward: { exp: 800, badge: 'ddz_spring' }
      },
      {
        id: 'ddz_anti_spring',
        name: '反春',
        description: '在斗地主中打出1次反春',
        type: 'game_type',
        condition: { gameType: 'doudizhu', antiSprings: 1 },
        reward: { exp: 800, badge: 'ddz_anti_spring' }
      },
      {
        id: 'ddz_bomb_10',
        name: '炸弹专家',
        description: '在斗地主中累计打出10个炸弹或王炸',
        type: 'game_type',
        condition: { gameType: 'doudizhu', bombs: 10 },
        reward: { exp: 1000, badge: 'ddz_bomb_10' }
      },
      {
        id: 'ddz_multiplier_16',
        name: '高倍牌局',
        description: '斗地主单局最高倍数达到16倍',
        type: 'game_type',
        condition: { gameType: 'doudizhu', maxMultiplier: 16 },
        reward: { exp: 1800, badge: 'ddz_multiplier_16' }
      },
      {
        id: 'ddz_wins_20',
        name: '斗地主大师',
        description: '在斗地主中获得20场胜利',
        type: 'game_type',
        condition: { gameType: 'doudizhu', wins: 20 },
        reward: { exp: 3000, badge: 'ddz_wins_20' }
      },
      // 斗地主 · 异想天开系列
      {
        id: 'ddz_rocket_5',
        name: '王炸收藏家',
        description: '累计打出 5 个王炸，火箭发射基地实锤了',
        type: 'game_type',
        condition: { gameType: 'doudizhu', rockets: 5 },
        reward: { exp: 3500, badge: 'ddz_rocket_5' }
      },
      {
        id: 'ddz_losses_20',
        name: '慈善赌王',
        description: '斗地主累计输掉 20 局，牌桌因你而温暖',
        type: 'game_type',
        condition: { gameType: 'doudizhu', losses: 20 },
        reward: { exp: 1200, badge: 'ddz_losses_20' }
      },
      {
        id: 'ddz_trustee_win',
        name: '躺赢大师',
        description: '托管状态下赢下 1 局，运气也是实力的一部分',
        type: 'game_type',
        condition: { gameType: 'doudizhu', trusteeWins: 1 },
        reward: { exp: 400, badge: 'ddz_trustee_win' }
      },
      {
        id: 'ddz_fast_3',
        name: '闪电战',
        description: '2 分钟内赢下 3 局斗地主，上班摸鱼都没这么快',
        type: 'game_type',
        condition: { gameType: 'doudizhu', fastWins: 3 },
        reward: { exp: 900, badge: 'ddz_fast_3' }
      },
      {
        id: 'ddz_clean_win',
        name: '和平主义者',
        description: '全场无人出炸弹/王炸的情况下赢 1 局，以和为贵',
        type: 'game_type',
        condition: { gameType: 'doudizhu', cleanWins: 1 },
        reward: { exp: 600, badge: 'ddz_clean_win' }
      },
      {
        id: 'ddz_springed',
        name: '我也算参与了春天',
        description: '被春天或反春击败 1 次，至少见证了历史',
        type: 'game_type',
        condition: { gameType: 'doudizhu', springed: 1 },
        reward: { exp: 800, badge: 'ddz_springed' }
      },
      {
        id: 'ddz_win_mult_32',
        name: '赌神附体',
        description: '获胜单局倍数达到 ×32，这一把够吹一年',
        type: 'game_type',
        condition: { gameType: 'doudizhu', maxWinMultiplier: 32 },
        reward: { exp: 4000, badge: 'ddz_win_mult_32' }
      },
      {
        id: 'ddz_bid3_10',
        name: '叫分狂魔',
        description: '累计叫 3 分 10 次，气势上绝不能输',
        type: 'game_type',
        condition: { gameType: 'doudizhu', bid3s: 10 },
        reward: { exp: 800, badge: 'ddz_bid3_10' }
      },
      {
        id: 'ddz_bid3_win_3',
        name: '三分归元气',
        description: '叫 3 分并获胜 3 次，叫得响也要打得赢',
        type: 'game_type',
        condition: { gameType: 'doudizhu', bid3Wins: 3 },
        reward: { exp: 1500, badge: 'ddz_bid3_win_3' }
      },
      {
        id: 'ddz_bomb_30',
        name: '爆破鬼才',
        description: '累计打出 30 个炸弹或王炸，牌桌拆迁队队长',
        type: 'game_type',
        condition: { gameType: 'doudizhu', bombs: 30 },
        reward: { exp: 2500, badge: 'ddz_bomb_30' }
      },
      {
        id: 'ddz_landlord_15',
        name: '地主豪门',
        description: '作为地主赢下 15 场，底牌永远向你微笑',
        type: 'game_type',
        condition: { gameType: 'doudizhu', landlordWins: 15 },
        reward: { exp: 2000, badge: 'ddz_landlord_15' }
      },
      {
        id: 'ddz_farmer_15',
        name: '农民起义军',
        description: '作为农民赢下 15 场，团结就是力量',
        type: 'game_type',
        condition: { gameType: 'doudizhu', farmerWins: 15 },
        reward: { exp: 2000, badge: 'ddz_farmer_15' }
      },
      {
        id: 'ddz_streak_5',
        name: '五连绝世',
        description: '斗地主最高连胜达到 5 场，牌运来了挡都挡不住',
        type: 'game_type',
        condition: { gameType: 'doudizhu', gameMaxStreak: 5 },
        reward: { exp: 1500, badge: 'ddz_streak_5' }
      },
      {
        id: 'ddz_50_games',
        name: '牌桌钉子户',
        description: '累计进行 50 局斗地主，凳子都快被你坐穿了',
        type: 'game_type',
        condition: { gameType: 'doudizhu', totalGames: 50 },
        reward: { exp: 2000, badge: 'ddz_50_games' }
      },
      {
        id: 'ddz_wins_50',
        name: '斗地主传说',
        description: '斗地主累计获胜 50 场，附近牌友已闻风丧胆',
        type: 'game_type',
        condition: { gameType: 'doudizhu', wins: 50 },
        reward: { exp: 5000, badge: 'ddz_wins_50' }
      },
      // 刷怪肉鸽 · 异想天开系列
      {
        id: 'sv_first_run',
        name: '肉鸽启程',
        description: '完成 1 局刷怪肉鸽，踏上割草不归路',
        type: 'game_type',
        condition: { gameType: 'survivors', survivorRuns: 1 },
        reward: { exp: 100, badge: 'sv_first_run' }
      },
      {
        id: 'sv_kills_500',
        name: '小小割草机',
        description: '累计击杀 500 只怪物，草已经开始害怕你了',
        type: 'game_type',
        condition: { gameType: 'survivors', survivorKills: 500 },
        reward: { exp: 500, badge: 'sv_kills_500' }
      },
      {
        id: 'sv_kills_5000',
        name: '人形割草机',
        description: '累计击杀 5000 只怪物，怪潮见你都得绕道',
        type: 'game_type',
        condition: { gameType: 'survivors', survivorKills: 5000 },
        reward: { exp: 2000, badge: 'sv_kills_5000' }
      },
      {
        id: 'sv_boss_1',
        name: 'Boss 初体验',
        description: '累计击败 1 个 Boss，原来大块头也会倒',
        type: 'game_type',
        condition: { gameType: 'survivors', survivorBossKills: 1 },
        reward: { exp: 300, badge: 'sv_boss_1' }
      },
      {
        id: 'sv_boss_10',
        name: 'Boss 猎人',
        description: '累计击败 10 个 Boss，Boss 刷新倒计时成了你的闹钟',
        type: 'game_type',
        condition: { gameType: 'survivors', survivorBossKills: 10 },
        reward: { exp: 1800, badge: 'sv_boss_10' }
      },
      {
        id: 'sv_boss_50',
        name: 'Boss 终结者',
        description: '累计击败 50 个 Boss，Boss 们已经联名投诉你了',
        type: 'game_type',
        condition: { gameType: 'survivors', survivorBossKills: 50 },
        reward: { exp: 5000, badge: 'sv_boss_50' }
      },
      {
        id: 'sv_time_10m',
        name: '十分钟俱乐部',
        description: '单局存活达到 10 分钟，怪潮开始怀疑人生',
        type: 'game_type',
        condition: { gameType: 'survivors', survivorBestTime: 600 },
        reward: { exp: 1500, badge: 'sv_time_10m' }
      },
      {
        id: 'sv_time_20m',
        name: '二十分钟真男人',
        description: '单局存活达到 20 分钟，屏幕都快装不下你的气场',
        type: 'game_type',
        condition: { gameType: 'survivors', survivorBestTime: 1200 },
        reward: { exp: 6000, badge: 'sv_time_20m' }
      },
      {
        id: 'sv_best_kills_1000',
        name: '千军万马',
        description: '单局击杀 1000 只怪物，经验条都被你薅秃了',
        type: 'game_type',
        condition: { gameType: 'survivors', survivorBestKills: 1000 },
        reward: { exp: 3000, badge: 'sv_best_kills_1000' }
      },
      {
        id: 'sv_total_time_1h',
        name: '时间管理大师',
        description: '累计存活 1 小时，现实里的时间都去哪了',
        type: 'game_type',
        condition: { gameType: 'survivors', survivorTotalTime: 3600 },
        reward: { exp: 1000, badge: 'sv_total_time_1h' }
      },
      {
        id: 'sv_total_time_5h',
        name: '肝到天亮',
        description: '累计存活 5 小时，肝帝的称号实至名归',
        type: 'game_type',
        condition: { gameType: 'survivors', survivorTotalTime: 18000 },
        reward: { exp: 5000, badge: 'sv_total_time_5h' }
      },
      {
        id: 'sv_runs_50',
        name: '再来亿局',
        description: '累计进行 50 局刷怪肉鸽，下一局真的最后一局',
        type: 'game_type',
        condition: { gameType: 'survivors', survivorRuns: 50 },
        reward: { exp: 2500, badge: 'sv_runs_50' }
      },
      {
        id: 'sv_level_20',
        name: '越战越勇',
        description: '单局最高等级达到 20 级，升级三选一选到眼花',
        type: 'game_type',
        condition: { gameType: 'survivors', survivorBestLevel: 20 },
        reward: { exp: 3000, badge: 'sv_level_20' }
      },
      {
        id: 'sv_talent_10',
        name: '天赋树园丁',
        description: '累计点亮 10 级局外天赋，把天赋树修成了盆栽',
        type: 'game_type',
        condition: { gameType: 'survivors', survivorTalentLevels: 10 },
        reward: { exp: 1200, badge: 'sv_talent_10' }
      },
      {
        id: 'sv_talent_earned_100',
        name: '天赋异禀',
        description: '累计获得 100 点局外天赋点，每一局都没有白死',
        type: 'game_type',
        condition: { gameType: 'survivors', survivorTalentEarned: 100 },
        reward: { exp: 2500, badge: 'sv_talent_earned_100' }
      }
    ];
  }

  // 将成就数据统一为语义化字符串 ID 数组（兼容历史数字 ID / 数字字符串 / [{id, unlockedAt}]）
  _normalizeAchievements(achievements) {
    return normalizeAchievementList(achievements);
  }

  /** 启动迁移：把账号里历史的数字成就 ID 规范化为字符串 ID */
  async migrateLegacyAchievementIds() {
    try {
      const accounts = await dataStore.find('accounts', {});
      let migrated = 0;
      for (const account of accounts) {
        const acctId = account.account?.id;
        if (!acctId) continue;
        const raw = account.achievements || [];
        const normalized = this._normalizeAchievements(raw);
        const same = Array.isArray(raw)
          && raw.length === normalized.length
          && raw.every((item, index) => item === normalized[index]);
        if (!same) {
          await dataStore.update('accounts', { 'account.id': acctId }, { achievements: normalized });
          migrated += 1;
        }
      }
      logger.info('成就 ID 规范化迁移完成', { migrated });
      return migrated;
    } catch (err) {
      logger.error('成就 ID 规范化迁移失败', err);
      return 0;
    }
  }

  // 检查成就
  async checkAchievements(id, stats) {
    const account = await this.accountManager.getAccount(id);
    if (!account) {
      return [];
    }

    const unlockedAchievements = [];
    // 兼容新旧格式，统一为语义化字符串 ID 数组
    const currentAchievements = this._normalizeAchievements(account.achievements || []);
    const ownedSet = new Set(currentAchievements);
    // 已发放奖励记录统一为字符串 ID 键（兼容旧数字键）
    const achievementRewards = {};
    for (const [key, value] of Object.entries(account.achievementRewards || {})) {
      const id = normalizeAchievementId(key);
      if (!id) continue;
      const exp = Number(value) || 0;
      achievementRewards[id] = Math.max(achievementRewards[id] || 0, exp);
    }

    // 添加成就数量到统计数据
    stats.achievementCount = currentAchievements.length;

    // 检查每个成就
    for (const achievement of this.achievements) {
      // 已经解锁的成就跳过
      if (ownedSet.has(achievement.id)) {
        continue;
      }

      // 检查成就条件
      if (this.checkCondition(achievement, stats)) {
        // 解锁成就
        currentAchievements.push(achievement.id);
        ownedSet.add(achievement.id);
        unlockedAchievements.push(achievement);

        // 给予奖励并记录实际发放标准，后续调价时可精确补差
        if (achievement.reward) {
          achievementRewards[achievement.id] = achievement.reward.exp || 0;
          await this.giveReward(id, achievement.reward);
        }
      }
    }

    // 保存成就
    if (unlockedAchievements.length > 0) {
      await dataStore.update('accounts', id, {
        achievements: currentAchievements,
        achievementRewards
      });
      logger.info('成就解锁', { id, achievements: unlockedAchievements.map(a => a.id) });

      // 记录操作日志
      if (this.operationLogger) {
        const account = await this.accountManager.getAccount(id);
        const username = account?.account?.nickname || account?.account?.username || '';
        for (const achievement of unlockedAchievements) {
          this.operationLogger.getAchievementUnlock(id, username, achievement.id, achievement.name);
        }
      }
    }

    // 重新计算徽章数量并更新勋章列表
    if (unlockedAchievements.length > 0) {
      const updatedAccount = await this.accountManager.getAccount(id);
      if (updatedAccount && updatedAccount.achievements) {
        // 获取已有勋章列表
        const existingBadges = updatedAccount.badges || [];
        const newBadges = [];

        let badgeCount = 0;
        const ownedIds = this._normalizeAchievements(updatedAccount.achievements || []);
        for (const aid of ownedIds) {
          const achievement = this.getAchievement(aid);
          if (achievement && achievement.reward && achievement.reward.badge) {
            // 如果勋章不在已有列表中，添加到新列表
            if (!existingBadges.includes(achievement.reward.badge)) {
              newBadges.push(achievement.reward.badge);
            }
            badgeCount += 1;
          }
        }

        const allBadges = [...new Set([...existingBadges, ...newBadges])];
        await dataStore.update('accounts', { 'account.id': id }, {
          badges: allBadges,
          'stats.badges': badgeCount
        });
      }
    }

    return unlockedAchievements;
  }

  /** 取 Asia/Shanghai 当前小时（0-23）与是否周末，避免受服务器进程时区影响 */
  getShanghaiTimeParts() {
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Shanghai',
        hour: '2-digit',
        hourCycle: 'h23',
        weekday: 'short',
      }).formatToParts(new Date());
      const hour = Number(parts.find((p) => p.type === 'hour')?.value || 0);
      const weekday = parts.find((p) => p.type === 'weekday')?.value || '';
      return { hour, isWeekend: weekday === 'Sat' || weekday === 'Sun' };
    } catch (e) {
      const d = new Date();
      return { hour: d.getHours(), isWeekend: d.getDay() === 0 || d.getDay() === 6 };
    }
  }

  // 检查成就条件
  checkCondition(achievement, stats) {
    switch (achievement.type) {
      case 'game':
        if (achievement.condition.wins !== undefined) {
          return stats.wins >= achievement.condition.wins;
        }
        if (achievement.condition.draws !== undefined) {
          return stats.draws >= achievement.condition.draws;
        }
        if (achievement.condition.maxMoves !== undefined && achievement.condition.result) {
          return stats.result === achievement.condition.result && Number(stats.maxMoves) <= achievement.condition.maxMoves;
        }
        if (achievement.condition.comeback !== undefined && achievement.condition.result) {
          return Boolean(stats.comeback) && stats.result === achievement.condition.result;
        }
        return false;
      case 'level':
        return stats.level >= achievement.condition.level;
      case 'streak':
        return stats.streak >= achievement.condition.streak || stats.maxStreak >= achievement.condition.streak;
      case 'game_type':
        if (achievement.condition.wins !== undefined) {
          return stats.gameTypeWins &&
            stats.gameTypeWins[achievement.condition.gameType] >= achievement.condition.wins;
        }
        if (achievement.condition.highScore !== undefined) {
          return stats.gameTypeHighScores &&
            stats.gameTypeHighScores[achievement.condition.gameType] >= achievement.condition.highScore;
        }
        // 消消乐：闯关进度 / 单局连锁 / 累计星数 / 单局星数
        if (achievement.condition.maxLevel !== undefined) {
          return (stats.gameTypeMaxLevel?.[achievement.condition.gameType] || 0) >= achievement.condition.maxLevel;
        }
        if (achievement.condition.maxCombo !== undefined) {
          return (stats.gameTypeMaxCombo?.[achievement.condition.gameType] || 0) >= achievement.condition.maxCombo;
        }
        if (achievement.condition.totalStars !== undefined) {
          return (stats.gameTypeStars?.[achievement.condition.gameType] || 0) >= achievement.condition.totalStars;
        }
        if (achievement.condition.stars !== undefined) {
          return (stats.stars || 0) >= achievement.condition.stars;
        }
        // 消消乐娱乐玩法：三色爽局 / 肉鸽试炼的成绩与标准无尽隔离，各读各的字段（见 5.5 / 5.6）
        if (achievement.condition.highScore3 !== undefined) {
          return (stats.gameTypeHighScores3?.[achievement.condition.gameType] || 0) >= achievement.condition.highScore3;
        }
        if (achievement.condition.maxCombo3 !== undefined) {
          return (stats.gameTypeMaxCombo3?.[achievement.condition.gameType] || 0) >= achievement.condition.maxCombo3;
        }
        if (achievement.condition.rogueMaxFloor !== undefined) {
          return (stats.gameTypeRogueFloor?.[achievement.condition.gameType] || 0) >= achievement.condition.rogueMaxFloor;
        }
        if (achievement.condition.rogueHighScore !== undefined) {
          return (stats.gameTypeRogueScore?.[achievement.condition.gameType] || 0) >= achievement.condition.rogueHighScore;
        }
        // 肉鸽通关（开发方案 3.3）：本局结算上报 rogueWin，或历史累计已有通关（rogue meta.stats.wins）
        if (achievement.condition.rogueWin !== undefined) {
          return Boolean(stats.rogueWin) || (stats.gameTypeRogueWins?.[achievement.condition.gameType] || 0) >= 1;
        }
        // 肉鸽扩展成就（开发方案 4.5）：Boss 击败数 / 通关的最高进阶 / 指定角色通关 / 硬核通关，
        // 数据全部来自 rogue 养成存档（结算后已回写），口径与 buildGameTypeStats 一一对应
        if (achievement.condition.rogueBossKills !== undefined) {
          return (stats.gameTypeRogueBossKills?.[achievement.condition.gameType] || 0) >= achievement.condition.rogueBossKills;
        }
        if (achievement.condition.rogueAscension !== undefined) {
          return (stats.gameTypeRogueAscension?.[achievement.condition.gameType] || 0) >= achievement.condition.rogueAscension;
        }
        if (achievement.condition.rogueCharacter !== undefined) {
          return (stats.gameTypeRogueCharWins?.[achievement.condition.gameType]?.[achievement.condition.rogueCharacter] || 0) >= 1;
        }
        // 角色熟练度（开发方案 3.8 扩展）：按该角色累计出战轮数达标；全角色通关 = 各角色 wins≥1 的数量达标
        if (achievement.condition.rogueCharacterRuns !== undefined) {
          const runs = stats.gameTypeRogueCharRuns?.[achievement.condition.gameType]?.[achievement.condition.rogueCharacterId] || 0;
          return runs >= achievement.condition.rogueCharacterRuns;
        }
        if (achievement.condition.rogueAllChars !== undefined) {
          const charWins = stats.gameTypeRogueCharWins?.[achievement.condition.gameType] || {};
          const cleared = Object.values(charWins).filter((n) => n >= 1).length;
          return cleared >= achievement.condition.rogueAllChars;
        }
        if (achievement.condition.hardcoreWin !== undefined) {
          return (stats.gameTypeRogueHardcoreWins?.[achievement.condition.gameType] || 0) >= 1;
        }
        // 累计局数：不分玩法，读 games.match3.totalGames
        if (achievement.condition.totalGames !== undefined) {
          return (stats.gameTypeGames?.[achievement.condition.gameType] || 0) >= achievement.condition.totalGames;
        }
        // 斗地主专属条件
        if (achievement.condition.landlordWins !== undefined) {
          return (stats.gameTypeLandlordWins?.[achievement.condition.gameType] || 0) >= achievement.condition.landlordWins;
        }
        if (achievement.condition.farmerWins !== undefined) {
          return (stats.gameTypeFarmerWins?.[achievement.condition.gameType] || 0) >= achievement.condition.farmerWins;
        }
        if (achievement.condition.springs !== undefined) {
          return (stats.gameTypeSprings?.[achievement.condition.gameType] || 0) >= achievement.condition.springs;
        }
        if (achievement.condition.antiSprings !== undefined) {
          return (stats.gameTypeAntiSprings?.[achievement.condition.gameType] || 0) >= achievement.condition.antiSprings;
        }
        if (achievement.condition.bombs !== undefined) {
          return (stats.gameTypeBombs?.[achievement.condition.gameType] || 0) >= achievement.condition.bombs;
        }
        if (achievement.condition.maxMultiplier !== undefined) {
          return (stats.gameTypeMaxMultiplier?.[achievement.condition.gameType] || 0) >= achievement.condition.maxMultiplier;
        }
        // 斗地主趣味成就条件
        if (achievement.condition.rockets !== undefined) {
          return (stats.gameTypeRockets?.[achievement.condition.gameType] || 0) >= achievement.condition.rockets;
        }
        if (achievement.condition.losses !== undefined) {
          return (stats.gameTypeLosses?.[achievement.condition.gameType] || 0) >= achievement.condition.losses;
        }
        if (achievement.condition.trusteeWins !== undefined) {
          return (stats.gameTypeTrusteeWins?.[achievement.condition.gameType] || 0) >= achievement.condition.trusteeWins;
        }
        if (achievement.condition.fastWins !== undefined) {
          return (stats.gameTypeFastWins?.[achievement.condition.gameType] || 0) >= achievement.condition.fastWins;
        }
        if (achievement.condition.cleanWins !== undefined) {
          return (stats.gameTypeCleanWins?.[achievement.condition.gameType] || 0) >= achievement.condition.cleanWins;
        }
        if (achievement.condition.springed !== undefined) {
          return (stats.gameTypeSpringed?.[achievement.condition.gameType] || 0) >= achievement.condition.springed;
        }
        if (achievement.condition.maxWinMultiplier !== undefined) {
          return (stats.gameTypeMaxWinMultiplier?.[achievement.condition.gameType] || 0) >= achievement.condition.maxWinMultiplier;
        }
        if (achievement.condition.bid3s !== undefined) {
          return (stats.gameTypeBid3?.[achievement.condition.gameType] || 0) >= achievement.condition.bid3s;
        }
        if (achievement.condition.bid3Wins !== undefined) {
          return (stats.gameTypeBid3Wins?.[achievement.condition.gameType] || 0) >= achievement.condition.bid3Wins;
        }
        if (achievement.condition.gameMaxStreak !== undefined) {
          return (stats.gameTypeMaxStreaks?.[achievement.condition.gameType] || 0) >= achievement.condition.gameMaxStreak;
        }
        // 刷怪肉鸽条件
        if (achievement.condition.survivorRuns !== undefined) {
          return (stats.gameTypeSurvivorRuns?.[achievement.condition.gameType] || 0) >= achievement.condition.survivorRuns;
        }
        if (achievement.condition.survivorKills !== undefined) {
          return (stats.gameTypeSurvivorKills?.[achievement.condition.gameType] || 0) >= achievement.condition.survivorKills;
        }
        if (achievement.condition.survivorBossKills !== undefined) {
          return (stats.gameTypeSurvivorBossKills?.[achievement.condition.gameType] || 0) >= achievement.condition.survivorBossKills;
        }
        if (achievement.condition.survivorBestTime !== undefined) {
          return (stats.gameTypeSurvivorBestTime?.[achievement.condition.gameType] || 0) >= achievement.condition.survivorBestTime;
        }
        if (achievement.condition.survivorBestKills !== undefined) {
          return (stats.gameTypeSurvivorBestKills?.[achievement.condition.gameType] || 0) >= achievement.condition.survivorBestKills;
        }
        if (achievement.condition.survivorBestLevel !== undefined) {
          return (stats.gameTypeSurvivorBestLevel?.[achievement.condition.gameType] || 0) >= achievement.condition.survivorBestLevel;
        }
        if (achievement.condition.survivorTotalTime !== undefined) {
          return (stats.gameTypeSurvivorTotalTime?.[achievement.condition.gameType] || 0) >= achievement.condition.survivorTotalTime;
        }
        if (achievement.condition.survivorTalentLevels !== undefined) {
          return (stats.gameTypeSurvivorTalentLevels?.[achievement.condition.gameType] || 0) >= achievement.condition.survivorTalentLevels;
        }
        if (achievement.condition.survivorTalentEarned !== undefined) {
          return (stats.gameTypeSurvivorTalentEarned?.[achievement.condition.gameType] || 0) >= achievement.condition.survivorTalentEarned;
        }
        return false;
      case 'ai':
        if (achievement.condition.wins !== undefined) {
          return stats.aiWins >= achievement.condition.wins;
        }
        if (achievement.condition.difficulty && achievement.condition.result) {
          // 只检查当前游戏的AI对战结果；进化档(evolve)视为困难以上，兼容「击败困难AI」成就
          const difficultyMatched = stats.aiDifficulty === achievement.condition.difficulty ||
            (achievement.condition.difficulty === 'hard' && stats.aiDifficulty === 'evolve');
          return difficultyMatched &&
            stats.aiResult === achievement.condition.result &&
            stats.result === achievement.condition.result;
        }
        return false;
      case 'creative':
        const condition = achievement.condition;
        if (condition.firstGame !== undefined) return stats.firstGame;
        // 时间类成就必须按「当前结算时刻」判定，且固定使用 Asia/Shanghai 时区：
        // 1. 不能读取 account.stats.flags 里的持久标志（历史夜间/周末游玩过一次就会永远为 true）；
        // 2. 不能用服务器本地时间（服务器若运行在 UTC，中国白天 10-14 点会被误判成凌晨 2-6 点）
        // 仅游戏结算场景才判定，避免凌晨/周末登录、聊天时误触发「夜猫子 / 周末战士」
        if (condition.nightGame !== undefined) {
          if (!stats.inGame) return false;
          const { hour } = this.getShanghaiTimeParts();
          return hour >= 2 && hour <= 6;
        }
        if (condition.weekendGame !== undefined) {
          if (!stats.inGame) return false;
          return this.getShanghaiTimeParts().isWeekend;
        }
        if (condition.chatMessages !== undefined) return stats.chatMessages >= condition.chatMessages;
        if (condition.silentWin !== undefined) return stats.silentWin && stats.result === 'win';
        if (condition.comebackStreak !== undefined) return stats.comebackStreak >= condition.comebackStreak;
        // 全能选手 / 专精选手：按三种棋类（五子棋 / 中国象棋 / 围棋）的胜负场判定
        if (condition.allGameTypes !== undefined) {
          const games = stats.games;
          if (games && typeof games === 'object') {
            return ['gobang', 'chinese-chess', 'go'].every((k) => (games[k]?.wins || 0) >= 1);
          }
          return stats.allGameTypes;
        }
        if (condition.singleGameType !== undefined) {
          const games = stats.games;
          if (games && typeof games === 'object') {
            const played = ['gobang', 'chinese-chess', 'go'].filter((k) => (games[k]?.totalGames || 0) > 0);
            return played.length === 1 && (games[played[0]]?.wins || 0) >= 20;
          }
          return stats.singleGameType;
        }
        if (condition.quickGame !== undefined) return Boolean(stats.quickGame);
        if (condition.slowGame !== undefined) {
          // 支持 minDuration（分钟）阈值，如持久战之王需要 30 分钟
          if (condition.minDuration) {
            return Boolean(stats.slowGame) && Number(stats.gameDuration || 0) >= condition.minDuration;
          }
          return Boolean(stats.slowGame);
        }
        if (condition.maxMoves !== undefined && condition.result) {
          return stats.result === condition.result && Number.isFinite(Number(stats.maxMoves))
            && Number(stats.maxMoves) <= condition.maxMoves;
        }
        if (condition.luckyWin !== undefined) return stats.luckyWin && stats.result === 'win';
        if (condition.unluckyLoss !== undefined) return stats.unluckyLoss && stats.result === 'loss';
        if (condition.friends !== undefined) return stats.friends >= condition.friends;
        if (condition.lonerWin !== undefined) return stats.lonerWin && stats.result === 'win';
        if (condition.signInStreak !== undefined) return stats.signInStreak >= condition.signInStreak;
        if (condition.badges !== undefined) return stats.badges >= condition.badges;
        if (condition.dailyGames !== undefined) return stats.dailyGames >= condition.dailyGames;
        if (condition.weeklyGames !== undefined) return stats.weeklyGames >= condition.weeklyGames;
        if (condition.monthlyGames !== undefined) return stats.monthlyGames >= condition.monthlyGames;
        if (condition.lowLevelWins !== undefined) return stats.lowLevelWins >= condition.lowLevelWins;
        if (condition.returnPlayer !== undefined) return stats.returnPlayer;
        if (condition.longReturnPlayer !== undefined) return stats.longReturnPlayer;
        if (condition.invites !== undefined) return stats.invites >= condition.invites;
        if (condition.achievements !== undefined) {
          return stats.achievementCount >= condition.achievements;
        }
        if (condition.allAchievements !== undefined) {
          return stats.achievementCount >= this.achievements.length;
        }
        if (condition.allBadges !== undefined) {
          return stats.badges >= this.achievements.filter(a => a.reward && a.reward.badge).length;
        }
        return false;
      default:
        return false;
    }
  }

  // 给予奖励
  async giveReward(id, reward) {
    if (reward.exp) {
      const result = await this.accountManager.addExp(id, reward.exp, false, 'achievement');

      // 通知客户端经验值更新
      if (result.success && this.userManager) {
        const userSession = this.userManager.getUserByAccountId(id);
        if (userSession && userSession.socket) {
          // 获取更新后的账号信息
          const updatedAccount = await this.accountManager.getAccount(id);
          userSession.socket.emit('account_updated', { account: updatedAccount });
          // 同步会话中的账号缓存，保证在线列表等级为最新
          userSession.accountData = updatedAccount;
        }
      }
    }

    if (reward.badge) {
      // 可以在这里添加徽章系统
    }
  }

  // 获取用户成就
  async getUserAchievements(id) {
    const account = await this.accountManager.getAccount(id);
    if (!account) {
      return [];
    }

    const userAchievements = new Set(this._normalizeAchievements(account.achievements || []));
    return this.achievements.filter(a => userAchievements.has(a.id));
  }

  // 获取所有成就
  getAllAchievements() {
    return this.achievements;
  }

  // 获取成就定义映射（只读）
  getAchievementMap() {
    return this.achievementMap;
  }

  // 获取单个成就定义（自动兼容历史数字 ID）
  getAchievement(id) {
    const key = normalizeAchievementId(id);
    return key ? this.achievementMap.get(key) : undefined;
  }

  // 计算成就进度
  calculateAchievementProgress(achievement, stats) {
    switch (achievement.type) {
      case 'game':
        if (achievement.condition.wins !== undefined) {
          return {
            current: stats.wins || 0,
            target: achievement.condition.wins,
            percent: Math.min(100, Math.round(((stats.wins || 0) / achievement.condition.wins) * 100))
          };
        }
        if (achievement.condition.draws !== undefined) {
          return {
            current: stats.draws || 0,
            target: achievement.condition.draws,
            percent: Math.min(100, Math.round(((stats.draws || 0) / achievement.condition.draws) * 100))
          };
        }
        break;
      case 'level':
        return {
          current: stats.level || 1,
          target: achievement.condition.level,
          percent: Math.min(100, Math.round(((stats.level || 1) / achievement.condition.level) * 100))
        };
      case 'streak':
        return {
          current: stats.maxStreak || 0,
          target: achievement.condition.streak,
          percent: Math.min(100, Math.round(((stats.maxStreak || 0) / achievement.condition.streak) * 100))
        };
      case 'game_type':
        if (achievement.condition.wins !== undefined) {
          return {
            current: stats.gameTypeWins?.[achievement.condition.gameType] || 0,
            target: achievement.condition.wins,
            percent: Math.min(100, Math.round(((stats.gameTypeWins?.[achievement.condition.gameType] || 0) / achievement.condition.wins) * 100))
          };
        }
        if (achievement.condition.highScore !== undefined) {
          return {
            current: stats.gameTypeHighScores?.[achievement.condition.gameType] || 0,
            target: achievement.condition.highScore,
            percent: Math.min(100, Math.round(((stats.gameTypeHighScores?.[achievement.condition.gameType] || 0) / achievement.condition.highScore) * 100))
          };
        }
        // 消消乐：闯关进度 / 各类最高分与连锁 / 肉鸽层数 / 累计局数，
        // 条件字段与统计字段一一对应，取数口径同 checkCondition（标准无尽、三色爽局、肉鸽互不串味）
        // 肉鸽通关是布尔成就：本局通关或历史已有通关即 1/1
        if (achievement.condition.rogueWin !== undefined) {
          const done = Boolean(stats.rogueWin)
            || (stats.gameTypeRogueWins?.[achievement.condition.gameType] || 0) >= 1;
          return {
            current: done ? 1 : 0,
            target: 1,
            percent: done ? 100 : 0,
          };
        }
        // 肉鸽扩展成就的布尔进度（开发方案 4.5）：指定角色通关 / 硬核通关，达到即 1/1
        if (achievement.condition.rogueCharacter !== undefined) {
          const done = (stats.gameTypeRogueCharWins?.[achievement.condition.gameType]?.[achievement.condition.rogueCharacter] || 0) >= 1;
          return { current: done ? 1 : 0, target: 1, percent: done ? 100 : 0 };
        }
        // 角色熟练度（开发方案 3.8 扩展）：出战轮数进度 / 全角色通关数量进度
        if (achievement.condition.rogueCharacterRuns !== undefined) {
          const target = achievement.condition.rogueCharacterRuns;
          const current = stats.gameTypeRogueCharRuns?.[achievement.condition.gameType]?.[achievement.condition.rogueCharacterId] || 0;
          return { current, target, percent: Math.min(100, Math.round((current / target) * 100)) };
        }
        if (achievement.condition.rogueAllChars !== undefined) {
          const target = achievement.condition.rogueAllChars;
          const charWins = stats.gameTypeRogueCharWins?.[achievement.condition.gameType] || {};
          const current = Object.values(charWins).filter((n) => n >= 1).length;
          return { current, target, percent: Math.min(100, Math.round((current / target) * 100)) };
        }
        if (achievement.condition.hardcoreWin !== undefined) {
          const done = (stats.gameTypeRogueHardcoreWins?.[achievement.condition.gameType] || 0) >= 1;
          return { current: done ? 1 : 0, target: 1, percent: done ? 100 : 0 };
        }
        const gameTypeProgressFields = [
          ['maxLevel', 'gameTypeMaxLevel'],
          ['maxCombo', 'gameTypeMaxCombo'],
          ['totalStars', 'gameTypeStars'],
          ['highScore3', 'gameTypeHighScores3'],
          ['maxCombo3', 'gameTypeMaxCombo3'],
          ['rogueMaxFloor', 'gameTypeRogueFloor'],
          ['rogueHighScore', 'gameTypeRogueScore'],
          ['rogueBossKills', 'gameTypeRogueBossKills'],
          ['rogueAscension', 'gameTypeRogueAscension'],
          ['totalGames', 'gameTypeGames'],
          ['landlordWins', 'gameTypeLandlordWins'],
          ['farmerWins', 'gameTypeFarmerWins'],
          ['springs', 'gameTypeSprings'],
          ['antiSprings', 'gameTypeAntiSprings'],
          ['bombs', 'gameTypeBombs'],
          ['maxMultiplier', 'gameTypeMaxMultiplier'],
          ['rockets', 'gameTypeRockets'],
          ['losses', 'gameTypeLosses'],
          ['trusteeWins', 'gameTypeTrusteeWins'],
          ['fastWins', 'gameTypeFastWins'],
          ['cleanWins', 'gameTypeCleanWins'],
          ['springed', 'gameTypeSpringed'],
          ['maxWinMultiplier', 'gameTypeMaxWinMultiplier'],
          ['bid3s', 'gameTypeBid3'],
          ['bid3Wins', 'gameTypeBid3Wins'],
          ['gameMaxStreak', 'gameTypeMaxStreaks'],
          ['survivorRuns', 'gameTypeSurvivorRuns'],
          ['survivorKills', 'gameTypeSurvivorKills'],
          ['survivorBossKills', 'gameTypeSurvivorBossKills'],
          ['survivorBestTime', 'gameTypeSurvivorBestTime'],
          ['survivorBestKills', 'gameTypeSurvivorBestKills'],
          ['survivorBestLevel', 'gameTypeSurvivorBestLevel'],
          ['survivorTotalTime', 'gameTypeSurvivorTotalTime'],
          ['survivorTalentLevels', 'gameTypeSurvivorTalentLevels'],
          ['survivorTalentEarned', 'gameTypeSurvivorTalentEarned']
        ];
        for (const [condKey, statsKey] of gameTypeProgressFields) {
          const target = achievement.condition[condKey];
          if (target === undefined) continue;
          const current = stats[statsKey]?.[achievement.condition.gameType] || 0;
          return {
            current,
            target,
            percent: Math.min(100, Math.round((current / target) * 100))
          };
        }
        break;
      case 'ai':
        if (achievement.condition.wins !== undefined) {
          return {
            current: stats.aiWins || 0,
            target: achievement.condition.wins,
            percent: Math.min(100, Math.round(((stats.aiWins || 0) / achievement.condition.wins) * 100))
          };
        }
        break;
      case 'creative':
        const condition = achievement.condition;
        if (condition.chatMessages !== undefined) {
          return {
            current: stats.chatMessages || 0,
            target: condition.chatMessages,
            percent: Math.min(100, Math.round(((stats.chatMessages || 0) / condition.chatMessages) * 100))
          };
        }
        if (condition.friends !== undefined) {
          return {
            current: stats.friends || 0,
            target: condition.friends,
            percent: Math.min(100, Math.round(((stats.friends || 0) / condition.friends) * 100))
          };
        }
        if (condition.signInStreak !== undefined) {
          return {
            current: stats.signInStreak || 0,
            target: condition.signInStreak,
            percent: Math.min(100, Math.round(((stats.signInStreak || 0) / condition.signInStreak) * 100))
          };
        }
        if (condition.dailyGames !== undefined) {
          return {
            current: stats.dailyGames || 0,
            target: condition.dailyGames,
            percent: Math.min(100, Math.round(((stats.dailyGames || 0) / condition.dailyGames) * 100))
          };
        }
        if (condition.weeklyGames !== undefined) {
          return {
            current: stats.weeklyGames || 0,
            target: condition.weeklyGames,
            percent: Math.min(100, Math.round(((stats.weeklyGames || 0) / condition.weeklyGames) * 100))
          };
        }
        if (condition.monthlyGames !== undefined) {
          return {
            current: stats.monthlyGames || 0,
            target: condition.monthlyGames,
            percent: Math.min(100, Math.round(((stats.monthlyGames || 0) / condition.monthlyGames) * 100))
          };
        }
        if (condition.achievements !== undefined) {
          return {
            current: stats.achievementCount || 0,
            target: condition.achievements,
            percent: Math.min(100, Math.round(((stats.achievementCount || 0) / condition.achievements) * 100))
          };
        }
        break;
    }
    return null;
  }

  // 获取分类的成就列表
  getAchievementsByCategory(stats = {}) {
    const categories = {
      game: { name: '🏆 胜利成就', achievements: [] },
      game_type: { name: '🎯 棋种成就', achievements: [] },
      level: { name: '📈 等级成就', achievements: [] },
      streak: { name: '🔥 连胜成就', achievements: [] },
      ai: { name: '🤖 AI对战', achievements: [] },
      creative: { name: '✨ 特殊成就', achievements: [] }
    };

    this.achievements.forEach(achievement => {
      const progress = this.calculateAchievementProgress(achievement, stats);
      const achievementWithProgress = {
        ...achievement,
        progress: progress
      };
      if (categories[achievement.type]) {
        categories[achievement.type].achievements.push(achievementWithProgress);
      }
    });

    return categories;
  }

  // 获取勋章定义列表
  getBadgeDefinitions() {
    const badgeDefs = {};
    this.achievements.forEach(achievement => {
      if (achievement.reward && achievement.reward.badge) {
        badgeDefs[achievement.reward.badge] = {
          name: achievement.name,
          description: achievement.description,
          icon: `/assets/badges/${achievement.reward.badge}.svg`
        };
      }
    });
    return badgeDefs;
  }

  // 根据勋章ID获取图标
  getBadgeIcon(badgeId) {
    const iconMap = {
      // 胜利系列
      first_win: '🏆',
      five_wins: '⭐',
      ten_wins: '',
      twenty_wins: '💫',
      fifty_wins: '✨',
      hundred_wins: '💯',
      thousand_wins: '👑',
      // 五子棋系列
      gobang_beginner: '🔴',
      gobang_expert: '🔴',
      gobang_master: '🔴',
      gobang_legend: '',
      // 象棋系列
      chess_beginner: '♟️',
      chess_expert: '♟️',
      chess_master: '♟️',
      chess_legend: '♟️',
      // 围棋系列
      go_beginner: '⚫',
      go_expert: '⚫',
      go_master: '⚫',
      go_legend: '⚫',
      // 贪吃蛇系列
      snake_beginner: '🐍',
      snake_expert: '🐍',
      snake_master: '🐍',
      snake_legend: '🐍',
      snake_king: '👑',
      snake_god: '💎',
      // 消消乐系列
      match3_first_clear: '🍬',
      match3_first_3star: '⭐',
      match3_combo_5: '🔥',
      match3_combo_10: '🔥',
      match3_score_60000: '💯',
      match3_level_10: '🔟',
      match3_all_star_chapter: '🌟',
      match3_king: '👑',
      // 消消乐闯关 / 无尽进阶
      match3_level_20: '🚩',
      match3_stars_60: '⭐',
      match3_all_3star: '🌟',
      match3_combo_15: '🔥',
      match3_score_300000: '💎',
      // 消消乐三色爽局
      match3_three_300000: '🌈',
      match3_three_1000000: '⚡',
      match3_three_king: '👑',
      match3_combo3_10: '✨',
      // 消消乐肉鸽试炼
      match3_rogue_floor_5: '🚪',
      match3_rogue_floor_15: '🗺️',
      match3_rogue_floor_30: '🏰',
      match3_rogue_score_500000: '💰',
      match3_rogue_win: '🏆',
      // 消消乐累计局数
      match3_games_50: '🎮',
      // 等级系列
      level_5: '5️',
      level_10: '🔟',
      level_15: '🎯',
      level_20: '🎖️',
      level_25: '🏆',
      level_30: '👑',
      level_50: '💎',
      // 连胜系列
      streak_3: '🔥',
      streak_5: '🔥',
      streak_10: '🔥',
      streak_15: '🔥',
      streak_20: '🔥',
      streak_50: '🔥',
      // 特殊系列
      perfect_win: '💯',
      comeback_win: '💪',
      first_draw: '🤝',
      hundred_draws: '🤝',
      beat_ai_easy: '🤖',
      beat_ai_medium: '🤖',
      beat_ai_hard: '🤖',
      ai_killer: '🤖',
      ai_master: '',
      ai_terminator: '🤖',
      first_move: '',
      night_owl: '',
      weekend_warrior: '🎮',
      chatty_cathy: '💬',
      silent_killer: '',
      comeback_kid: '💪',
      jack_of_all_trades: '🌟',
      specialist: '🎯',
      // 斗地主系列
      ddz_first_win: '🃏',
      ddz_10_games: '🃏',
      ddz_landlord_5: '👑',
      ddz_farmer_5: '🌾',
      ddz_spring: '🌸',
      ddz_anti_spring: '🍃',
      ddz_bomb_10: '💥',
      ddz_multiplier_16: '✖️',
      ddz_wins_20: '🏆',
      // 斗地主趣味系列
      ddz_rocket_5: '🚀',
      ddz_losses_20: '🤲',
      ddz_trustee_win: '🛋️',
      ddz_fast_3: '⚡',
      ddz_clean_win: '🕊️',
      ddz_springed: '🌸',
      ddz_win_mult_32: '🎰',
      ddz_bid3_10: '📢',
      ddz_bid3_win_3: '🔥',
      ddz_bomb_30: '🧨',
      ddz_landlord_15: '👑',
      ddz_farmer_15: '🌾',
      ddz_streak_5: '🎯',
      ddz_50_games: '🪑',
      ddz_wins_50: '🏆',
      // 刷怪肉鸽系列
      sv_first_run: '⚔️',
      sv_kills_500: '🌿',
      sv_kills_5000: '🚜',
      sv_boss_1: '👹',
      sv_boss_10: '🏹',
      sv_boss_50: '☠️',
      sv_time_10m: '⏱️',
      sv_time_20m: '🕰️',
      sv_best_kills_1000: '💀',
      sv_total_time_1h: '⏳',
      sv_total_time_5h: '🌙',
      sv_runs_50: '🔁',
      sv_level_20: '⭐',
      sv_talent_10: '🌱',
      sv_talent_earned_100: '💎'
    };
    return iconMap[badgeId] || '🏅';
  }

  // 同步所有账号的勋章列表（迁移用）
  /**
   * 成就奖励统一调价后，为已解锁老账号补发差额
   * 通过「重要邮件」发放：正文列出每个成就调整前 → 调整后，经验作为邮件附件领取。
   * 重要邮件永久有效、不占邮箱上限、不可删除；重复执行不会重复发信。
   */
  async redistributeAchievementRewards() {
    try {
      const accounts = await dataStore.find('accounts', {});
      let updatedAccounts = 0;
      let mailedAccounts = 0;
      let totalTopUp = 0;

      for (const account of accounts) {
        const acctId = account.account?.id;
        if (!acctId) continue;
        const ids = this._normalizeAchievements(account.achievements || []);
        if (ids.length === 0) continue;

        const rewardMap = {};
        for (const [key, value] of Object.entries(account.achievementRewards || {})) {
          const id = normalizeAchievementId(key);
          if (!id) continue;
          const exp = Number(value) || 0;
          rewardMap[id] = Math.max(rewardMap[id] || 0, exp);
        }
        const adjustments = [];
        let dirty = false;

        for (const aid of ids) {
          const def = this.getAchievement(aid);
          if (!def || !def.reward) continue;
          const target = Number(def.reward.exp) || 0;
          let recorded = rewardMap[aid];
          if (recorded === undefined || recorded === null || !Number.isFinite(Number(recorded))) {
            // 老账号没有发放记录：按历史奖励表计算已发放额度
            recorded = LEGACY_ACHIEVEMENT_EXP[aid] ?? 0;
            rewardMap[aid] = recorded;
            dirty = true;
          }
          recorded = Number(recorded) || 0;
          if (recorded < target) {
            adjustments.push({
              id: aid,
              name: def.name || `成就 #${aid}`,
              from: recorded,
              to: target,
              diff: target - recorded
            });
          }
        }

        if (adjustments.length > 0) {
          const topUp = adjustments.reduce((sum, item) => sum + item.diff, 0);
          const key = adjustments.map(a => `${a.id}:${a.from}>${a.to}`).join('|');

          // 幂等保护：已发过同一批补发邮件则不再重复发送
          let alreadyMailed = false;
          try {
            const mailRes = await this.accountManager.getMails(acctId, { includeInactive: true });
            alreadyMailed = (mailRes.mails || []).some(
              m => m.meta?.kind === COMPENSATION_MAIL_KIND && m.meta?.key === key
            );
          } catch (e) {
            alreadyMailed = false;
          }

          let sentOk = alreadyMailed;
          if (!alreadyMailed) {
            const lines = adjustments.map(
              a => `・${a.name}：${a.from} → ${a.to} 经验（+${a.diff}）`
            );
            const content = [
              '亲爱的玩家：',
              '',
              '成就奖励已统一调整。以下是本次需要补发给你的已解锁成就奖励差额：',
              '',
              ...lines,
              '',
              `合计补发：${topUp} 经验（已作为本邮件附件发放，请点击「领取」）`,
              '',
              '说明：本邮件为重要邮件，永久有效，不占用邮箱数量上限。'
            ].join('\n');
            const result = await this.accountManager.sendMail(acctId, {
              title: '🏆 成就奖励调整补发',
              content,
              exp: topUp,
              from: '系统',
              important: true,
              meta: {
                kind: COMPENSATION_MAIL_KIND,
                key,
                topUp
              }
            });
            sentOk = !!result?.success;
            if (!sentOk) {
              logger.warn('成就补发邮件发送失败，下次启动重试', { acctId, error: result?.message });
            }
          }

          if (sentOk) {
            for (const adj of adjustments) rewardMap[adj.id] = adj.to;
            await dataStore.update('accounts', { 'account.id': acctId }, {
              achievementRewards: rewardMap,
              achievementRewardCompensationAt: Date.now()
            });
            updatedAccounts += 1;
            if (!alreadyMailed) mailedAccounts += 1;
            totalTopUp += topUp;
          }
        } else if (dirty) {
          await dataStore.update('accounts', { 'account.id': acctId }, { achievementRewards: rewardMap });
          updatedAccounts += 1;
        }
      }

      logger.info('成就奖励补发处理完成', { accounts: updatedAccounts, mails: mailedAccounts, exp: totalTopUp });
      return { accounts: updatedAccounts, mails: mailedAccounts, exp: totalTopUp };
    } catch (err) {
      logger.error('成就奖励补发失败', err);
      return { accounts: 0, mails: 0, exp: 0 };
    }
  }

  async syncAllBadges() {
    try {
      const accounts = await dataStore.find('accounts', {});
      let syncedCount = 0;

      for (const account of accounts) {
        const acctId = account.account?.id;
        if (!acctId) continue;

        const achievements = this._normalizeAchievements(account.achievements || []);
        const existingBadges = account.badges || [];

        // 如果已经有勋章列表且不为空，跳过
        if (existingBadges.length > 0) continue;

        // 计算应该有哪些勋章
        const newBadges = [];
        for (const aid of achievements) {
          const achievement = this.getAchievement(aid);
          if (achievement && achievement.reward && achievement.reward.badge) {
            if (!newBadges.includes(achievement.reward.badge)) {
              newBadges.push(achievement.reward.badge);
            }
          }
        }

        // 如果有勋章需要添加
        if (newBadges.length > 0) {
          await dataStore.update('accounts', { 'account.id': acctId }, {
            badges: newBadges,
            'stats.badges': newBadges.length
          });
          syncedCount++;
          logger.info(`同步勋章: ${acctId} badges=${newBadges.length}`);
        }
      }

      if (syncedCount > 0) {
        logger.info(`勋章数据同步完成，共处理 ${syncedCount} 个账号`);
      } else {
        logger.info('勋章数据同步完成，无需更新的账号');
      }
    } catch (err) {
      logger.error('勋章数据同步失败', err);
    }
  }
}

module.exports = AchievementManager;