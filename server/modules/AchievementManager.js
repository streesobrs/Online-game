// AchievementManager.js - 成就管理模块
const config = require('../config');
const logger = require('../utils/logger');
const dataStore = require('../utils/dataStore');

class AchievementManager {
  constructor(accountManager = null, userManager = null) {
    this.accountManager = accountManager;
    this.userManager = userManager;
    this.operationLogger = null;
    this.achievements = this.loadAchievements();
  }

  // 加载成就配置
  loadAchievements() {
    return [
      // 新手成就
      {
        id: 1,
        name: '初露锋芒',
        description: '获得第一场胜利',
        type: 'game',
        condition: { wins: 1 },
        reward: { exp: 100, badge: 'first_win' }
      },
      {
        id: 2,
        name: '渐入佳境',
        description: '获得五场胜利',
        type: 'game',
        condition: { wins: 5 },
        reward: { exp: 200, badge: 'five_wins' }
      },
      {
        id: 3,
        name: '常胜将军',
        description: '获得十场胜利',
        type: 'game',
        condition: { wins: 10 },
        reward: { exp: 400, badge: 'ten_wins' }
      },
      {
        id: 4,
        name: '百战百胜',
        description: '获得二十场胜利',
        type: 'game',
        condition: { wins: 20 },
        reward: { exp: 800, badge: 'twenty_wins' }
      },
      {
        id: 5,
        name: '棋坛宗师',
        description: '获得五十场胜利',
        type: 'game',
        condition: { wins: 50 },
        reward: { exp: 2000, badge: 'fifty_wins' }
      },
      {
        id: 6,
        name: '一代棋圣',
        description: '获得一百场胜利',
        type: 'game',
        condition: { wins: 100 },
        reward: { exp: 3500, badge: 'hundred_wins' }
      },
      {
        id: 7,
        name: '千场不败',
        description: '获得两百场胜利',
        type: 'game',
        condition: { wins: 200 },
        reward: { exp: 10000, badge: 'thousand_wins' }
      },
      // 游戏类型成就
      {
        id: 10,
        name: '五子棋新手',
        description: '在五子棋中获得5场胜利',
        type: 'game_type',
        condition: { gameType: 'gobang', wins: 5 },
        reward: { exp: 200, badge: 'gobang_beginner' }
      },
      {
        id: 11,
        name: '五子棋大师',
        description: '在五子棋中获得20场胜利',
        type: 'game_type',
        condition: { gameType: 'gobang', wins: 20 },
        reward: { exp: 1000, badge: 'gobang_expert' }
      },
      {
        id: 12,
        name: '五子棋宗师',
        description: '在五子棋中获得50场胜利',
        type: 'game_type',
        condition: { gameType: 'gobang', wins: 50 },
        reward: { exp: 2000, badge: 'gobang_master' }
      },
      {
        id: 13,
        name: '五子棋传奇',
        description: '在五子棋中获得100场胜利',
        type: 'game_type',
        condition: { gameType: 'gobang', wins: 100 },
        reward: { exp: 4000, badge: 'gobang_legend' }
      },
      {
        id: 20,
        name: '象棋新手',
        description: '在象棋中获得5场胜利',
        type: 'game_type',
        condition: { gameType: 'chinese-chess', wins: 5 },
        reward: { exp: 200, badge: 'chess_beginner' }
      },
      {
        id: 21,
        name: '象棋大师',
        description: '在象棋中获得20场胜利',
        type: 'game_type',
        condition: { gameType: 'chinese-chess', wins: 20 },
        reward: { exp: 1000, badge: 'chess_expert' }
      },
      {
        id: 22,
        name: '象棋宗师',
        description: '在象棋中获得50场胜利',
        type: 'game_type',
        condition: { gameType: 'chinese-chess', wins: 50 },
        reward: { exp: 2000, badge: 'chess_master' }
      },
      {
        id: 23,
        name: '象棋传奇',
        description: '在象棋中获得100场胜利',
        type: 'game_type',
        condition: { gameType: 'chinese-chess', wins: 100 },
        reward: { exp: 5000, badge: 'chess_legend' }
      },
      // 贪吃蛇成就
      {
        id: 24,
        name: '贪吃蛇新手',
        description: '在贪吃蛇中获得5场胜利',
        type: 'game_type',
        condition: { gameType: 'snake', wins: 5 },
        reward: { exp: 200, badge: 'snake_beginner' }
      },
      {
        id: 25,
        name: '贪吃蛇高手',
        description: '在贪吃蛇中获得20场胜利',
        type: 'game_type',
        condition: { gameType: 'snake', wins: 20 },
        reward: { exp: 1000, badge: 'snake_expert' }
      },
      {
        id: 26,
        name: '贪吃蛇大师',
        description: '在贪吃蛇中获得50场胜利',
        type: 'game_type',
        condition: { gameType: 'snake', wins: 50 },
        reward: { exp: 2000, badge: 'snake_master' }
      },
      {
        id: 27,
        name: '贪吃蛇传奇',
        description: '在贪吃蛇中获得100场胜利',
        type: 'game_type',
        condition: { gameType: 'snake', wins: 100 },
        reward: { exp: 4000, badge: 'snake_legend' }
      },
      {
        id: 28,
        name: '蛇王',
        description: '贪吃蛇最高分达到200分',
        type: 'game_type',
        condition: { gameType: 'snake', highScore: 200 },
        reward: { exp: 500, badge: 'snake_king' }
      },
      {
        id: 29,
        name: '蛇神',
        description: '贪吃蛇最高分达到500分',
        type: 'game_type',
        condition: { gameType: 'snake', highScore: 500 },
        reward: { exp: 1500, badge: 'snake_god' }
      },
      {
        id: 30,
        name: '围棋新手',
        description: '在围棋中获得5场胜利',
        type: 'game_type',
        condition: { gameType: 'go', wins: 5 },
        reward: { exp: 200, badge: 'go_beginner' }
      },
      {
        id: 31,
        name: '围棋大师',
        description: '在围棋中获得20场胜利',
        type: 'game_type',
        condition: { gameType: 'go', wins: 20 },
        reward: { exp: 1000, badge: 'go_expert' }
      },
      {
        id: 32,
        name: '围棋宗师',
        description: '在围棋中获得50场胜利',
        type: 'game_type',
        condition: { gameType: 'go', wins: 50 },
        reward: { exp: 2000, badge: 'go_master' }
      },
      {
        id: 33,
        name: '围棋传奇',
        description: '在围棋中获得100场胜利',
        type: 'game_type',
        condition: { gameType: 'go', wins: 100 },
        reward: { exp: 5000, badge: 'go_legend' }
      },
      // 等级成就
      {
        id: 40,
        name: '入门新手',
        description: '达到5级',
        type: 'level',
        condition: { level: 5 },
        reward: { exp: 400, badge: 'level_5' }
      },
      {
        id: 41,
        name: '登堂入室',
        description: '达到10级',
        type: 'level',
        condition: { level: 10 },
        reward: { exp: 1000, badge: 'level_10' }
      },
      {
        id: 42,
        name: '炉火纯青',
        description: '达到15级',
        type: 'level',
        condition: { level: 15 },
        reward: { exp: 1500, badge: 'level_15' }
      },
      {
        id: 43,
        name: '一代宗师',
        description: '达到20级',
        type: 'level',
        condition: { level: 20 },
        reward: { exp: 2000, badge: 'level_20' }
      },
      {
        id: 44,
        name: '棋坛泰斗',
        description: '达到25级',
        type: 'level',
        condition: { level: 25 },
        reward: { exp: 3000, badge: 'level_25' }
      },
      {
        id: 45,
        name: '传奇棋圣',
        description: '达到30级',
        type: 'level',
        condition: { level: 30 },
        reward: { exp: 3500, badge: 'level_30' }
      },
      {
        id: 46,
        name: '神话传说',
        description: '达到50级',
        type: 'level',
        condition: { level: 50 },
        reward: { exp: 10000, badge: 'level_50' }
      },
      // 连胜成就
      {
        id: 50,
        name: '势如破竹',
        description: '获得3连胜',
        type: 'streak',
        condition: { streak: 3 },
        reward: { exp: 300, badge: 'streak_3' }
      },
      {
        id: 51,
        name: '势不可挡',
        description: '获得5连胜',
        type: 'streak',
        condition: { streak: 5 },
        reward: { exp: 500, badge: 'streak_5' }
      },
      {
        id: 52,
        name: '无人能敌',
        description: '获得10连胜',
        type: 'streak',
        condition: { streak: 10 },
        reward: { exp: 600, badge: 'streak_10' }
      },
      {
        id: 53,
        name: '传奇连胜',
        description: '获得15连胜',
        type: 'streak',
        condition: { streak: 15 },
        reward: { exp: 1000, badge: 'streak_15' }
      },
      {
        id: 54,
        name: '不败神话',
        description: '获得20连胜',
        type: 'streak',
        condition: { streak: 20 },
        reward: { exp: 2000, badge: 'streak_20' }
      },
      {
        id: 55,
        name: '永恒传奇',
        description: '获得30连胜',
        type: 'streak',
        condition: { streak: 30 },
        reward: { exp: 5000, badge: 'streak_50' }
      },
      // 特殊成就
      {
        id: 60,
        name: '完美胜利',
        description: '在10步内获得胜利',
        type: 'game',
        condition: { maxMoves: 10, result: 'win' },
        reward: { exp: 300, badge: 'perfect_win' }
      },
      {
        id: 61,
        name: '逆转乾坤',
        description: '在落后情况下获得胜利',
        type: 'game',
        condition: { comeback: true, result: 'win' },
        reward: { exp: 400, badge: 'comeback_win' }
      },
      {
        id: 62,
        name: '握手言和',
        description: '获得第一场平局',
        type: 'game',
        condition: { draws: 1 },
        reward: { exp: 200, badge: 'first_draw' }
      },
      {
        id: 63,
        name: '百场平局',
        description: '获得十场平局',
        type: 'game',
        condition: { draws: 10 },
        reward: { exp: 600, badge: 'hundred_draws' }
      },
      // AI 相关成就
      {
        id: 70,
        name: '战胜简单AI',
        description: '在人机对战中战胜简单难度AI',
        type: 'ai',
        condition: { difficulty: 'easy', result: 'win' },
        reward: { exp: 100, badge: 'beat_ai_easy' }
      },
      {
        id: 71,
        name: '战胜中等AI',
        description: '在人机对战中战胜中等难度AI',
        type: 'ai',
        condition: { difficulty: 'medium', result: 'win' },
        reward: { exp: 500, badge: 'beat_ai_medium' }
      },
      {
        id: 72,
        name: '战胜困难AI',
        description: '在人机对战中战胜困难难度AI',
        type: 'ai',
        condition: { difficulty: 'hard', result: 'win' },
        reward: { exp: 1000, badge: 'beat_ai_hard' }
      },
      {
        id: 73,
        name: 'AI杀手',
        description: '在人机对战中获得10场胜利',
        type: 'ai',
        condition: { wins: 10 },
        reward: { exp: 2000, badge: 'ai_killer' }
      },
      {
        id: 74,
        name: 'AI大师',
        description: '在人机对战中获得20场胜利',
        type: 'ai',
        condition: { wins: 20 },
        reward: { exp: 3500, badge: 'ai_master' }
      },
      {
        id: 75,
        name: 'AI终结者',
        description: '在人机对战中获得50场胜利',
        type: 'ai',
        condition: { wins: 50 },
        reward: { exp: 10000, badge: 'ai_terminator' }
      },
      // 创意成就
      {
        id: 100,
        name: '第一步',
        description: '进行第一场游戏',
        type: 'creative',
        condition: { firstGame: true },
        reward: { exp: 200, badge: 'first_move' }
      },
      {
        id: 101,
        name: '夜猫子',
        description: '在凌晨2点到6点之间进行游戏',
        type: 'creative',
        condition: { nightGame: true },
        reward: { exp: 300, badge: 'night_owl' }
      },
      {
        id: 102,
        name: '周末战士',
        description: '在周末进行游戏',
        type: 'creative',
        condition: { weekendGame: true },
        reward: { exp: 300, badge: 'weekend_warrior' }
      },
      {
        id: 103,
        name: '话痨',
        description: '发送50条聊天消息',
        type: 'creative',
        condition: { chatMessages: 50 },
        reward: { exp: 600, badge: 'chatty_cathy' }
      },
      {
        id: 104,
        name: '沉默杀手',
        description: '在游戏中不发送任何消息并获得胜利',
        type: 'creative',
        condition: { silentWin: true },
        reward: { exp: 400, badge: 'silent_killer' }
      },
      {
        id: 105,
        name: '逆袭之王',
        description: '连续3场在落后情况下获得胜利',
        type: 'creative',
        condition: { comebackStreak: 3 },
        reward: { exp: 800, badge: 'comeback_kid' }
      },
      {
        id: 106,
        name: '全能选手',
        description: '在所有棋种中至少获得1场胜利',
        type: 'creative',
        condition: { allGameTypes: true },
        reward: { exp: 500, badge: 'jack_of_all_trades' }
      },
      {
        id: 107,
        name: '专精选手',
        description: '只玩一种棋种并获得20场胜利',
        type: 'creative',
        condition: { singleGameType: true },
        reward: { exp: 1000, badge: 'specialist' }
      },
      {
        id: 108,
        name: '快枪手',
        description: '在5分钟内完成一场游戏',
        type: 'creative',
        condition: { quickGame: true },
        reward: { exp: 100, badge: 'quick_draw' }
      },
      {
        id: 109,
        name: '慢玩家',
        description: '完成一场超过15分钟的游戏',
        type: 'creative',
        condition: { slowGame: true },
        reward: { exp: 300, badge: 'slow_play' }
      },
      {
        id: 110,
        name: '幸运星',
        description: '在游戏中获得一次幸运胜利',
        type: 'creative',
        condition: { luckyWin: true },
        reward: { exp: 300, badge: 'lucky_star' }
      },
      {
        id: 111,
        name: '倒霉蛋',
        description: '在游戏中获得一次不幸失败',
        type: 'creative',
        condition: { unluckyLoss: true },
        reward: { exp: 200, badge: 'unlucky' }
      },
      {
        id: 114,
        name: '成就猎人',
        description: '解锁10个成就',
        type: 'creative',
        condition: { achievements: 10 },
        reward: { exp: 1000, badge: 'achievement_hunter' }
      },
      {
        id: 115,
        name: '成就大师',
        description: '解锁所有成就',
        type: 'creative',
        condition: { allAchievements: true },
        reward: { exp: 2000, badge: 'achievement_master' }
      },
      {
        id: 118,
        name: '收藏家',
        description: '收集10个徽章',
        type: 'creative',
        condition: { badges: 10 },
        reward: { exp: 1000, badge: 'badge_collector' }
      },
      {
        id: 119,
        name: '徽章大师',
        description: '收集所有徽章',
        type: 'creative',
        condition: { allBadges: true },
        reward: { exp: 2000, badge: 'badge_master' }
      },
      {
        id: 120,
        name: '游戏狂人',
        description: '一天内进行10场游戏',
        type: 'creative',
        condition: { dailyGames: 10 },
        reward: { exp: 1000, badge: 'game_maniac' }
      },
      {
        id: 121,
        name: '游戏达人',
        description: '一周内进行30场游戏',
        type: 'creative',
        condition: { weeklyGames: 30 },
        reward: { exp: 2000, badge: 'game_daily' }
      },
      {
        id: 122,
        name: '游戏宗师',
        description: '一个月内进行100场游戏',
        type: 'creative',
        condition: { monthlyGames: 100 },
        reward: { exp: 4000, badge: 'game_monthly' }
      },
      {
        id: 125,
        name: '聊天之王',
        description: '发送200条聊天消息',
        type: 'creative',
        condition: { chatMessages: 200 },
        reward: { exp: 500, badge: 'chat_king' }
      },
      {
        id: 127,
        name: '逆转之王',
        description: '连续5场在落后情况下获得胜利',
        type: 'creative',
        condition: { comebackStreak: 5 },
        reward: { exp: 1000, badge: 'comeback_king' }
      },
      {
        id: 128,
        name: '完美之王',
        description: '在8步内获得胜利',
        type: 'creative',
        condition: { maxMoves: 8, result: 'win' },
        reward: { exp: 200, badge: 'perfect_king' }
      },
      {
        id: 129,
        name: '持久战之王',
        description: '完成一场超过30分钟的游戏',
        type: 'creative',
        condition: { slowGame: true, minDuration: 30 },
        reward: { exp: 200, badge: 'long_game_king' }
      },
      {
        id: 130,
        name: '新手保护',
        description: '在10级以下获得10场胜利',
        type: 'creative',
        condition: { lowLevelWins: 10 },
        reward: { exp: 600, badge: 'newbie_protection' }
      },
      {
        id: 131,
        name: '老手回归',
        description: '7天未登录后回归游戏',
        type: 'creative',
        condition: { returnPlayer: true },
        reward: { exp: 300, badge: 'return_player' }
      },
      {
        id: 132,
        name: '长期离线',
        description: '30天未登录后回归游戏',
        type: 'creative',
        condition: { longReturnPlayer: true },
        reward: { exp: 1000, badge: 'long_return_player' }
      },
      // 消消乐成就
      {
        id: 140,
        name: '首消',
        description: '首次通关任一关卡',
        type: 'game_type',
        condition: { gameType: 'match3', maxLevel: 1 },
        reward: { exp: 100, badge: 'match3_first_clear' }
      },
      {
        id: 141,
        name: '三星初现',
        description: '首次在关卡中拿到3星',
        type: 'game_type',
        condition: { gameType: 'match3', stars: 3 },
        reward: { exp: 200, badge: 'match3_first_3star' }
      },
      {
        id: 142,
        name: '连锁新手',
        description: '单局最高连锁达到5',
        type: 'game_type',
        condition: { gameType: 'match3', maxCombo: 5 },
        reward: { exp: 200, badge: 'match3_combo_5' }
      },
      {
        id: 143,
        name: '连锁大师',
        description: '单局最高连锁达到10',
        type: 'game_type',
        condition: { gameType: 'match3', maxCombo: 10 },
        reward: { exp: 800, badge: 'match3_combo_10' }
      },
      {
        id: 144,
        name: '消除达人',
        description: '无尽模式单局分数达到60000',
        type: 'game_type',
        condition: { gameType: 'match3', highScore: 60000 },
        reward: { exp: 1000, badge: 'match3_score_60000' }
      },
      {
        id: 145,
        name: '闯关十关',
        description: '通关第10关',
        type: 'game_type',
        condition: { gameType: 'match3', maxLevel: 10 },
        reward: { exp: 1000, badge: 'match3_level_10' }
      },
      {
        id: 146,
        name: '星辉初现',
        description: '累计获得30颗星',
        type: 'game_type',
        condition: { gameType: 'match3', totalStars: 30 },
        reward: { exp: 1500, badge: 'match3_all_star_chapter' }
      },
      {
        id: 147,
        name: '无尽好手',
        description: '无尽模式最高分达到150000',
        type: 'game_type',
        condition: { gameType: 'match3', highScore: 150000 },
        reward: { exp: 2000, badge: 'match3_king' }
      },
      {
        id: 148,
        name: '闯关二十关',
        description: '通关第20关',
        type: 'game_type',
        condition: { gameType: 'match3', maxLevel: 20 },
        reward: { exp: 1200, badge: 'match3_level_20' }
      },
      {
        id: 149,
        name: '星辉渐盛',
        description: '累计获得60颗星',
        type: 'game_type',
        condition: { gameType: 'match3', totalStars: 60 },
        reward: { exp: 2500, badge: 'match3_stars_60' }
      },
      {
        id: 150,
        name: '星海巡游',
        description: '累计获得90颗星',
        type: 'game_type',
        condition: { gameType: 'match3', totalStars: 90 },
        reward: { exp: 4000, badge: 'match3_all_3star' }
      },
      {
        id: 151,
        name: '连锁狂人',
        description: '单局最高连锁达到15',
        type: 'game_type',
        condition: { gameType: 'match3', maxCombo: 15 },
        reward: { exp: 1500, badge: 'match3_combo_15' }
      },
      {
        id: 152,
        name: '无尽高手',
        description: '无尽模式最高分达到300000',
        type: 'game_type',
        condition: { gameType: 'match3', highScore: 300000 },
        reward: { exp: 3000, badge: 'match3_score_300000' }
      },
      // 娱乐玩法（三色爽局 / 肉鸽试炼）的成绩与标准无尽隔离，各自的里程碑单独定义
      {
        id: 153,
        name: '三色入门',
        description: '三色爽局单局分数达到300000',
        type: 'game_type',
        condition: { gameType: 'match3', highScore3: 300000 },
        reward: { exp: 800, badge: 'match3_three_300000' }
      },
      {
        id: 154,
        name: '三色狂潮',
        description: '三色爽局单局分数达到1000000',
        type: 'game_type',
        condition: { gameType: 'match3', highScore3: 1000000 },
        reward: { exp: 2000, badge: 'match3_three_1000000' }
      },
      {
        id: 155,
        name: '三色巨浪',
        description: '三色爽局单局分数达到3000000',
        type: 'game_type',
        condition: { gameType: 'match3', highScore3: 3000000 },
        reward: { exp: 4000, badge: 'match3_three_king' }
      },
      {
        id: 156,
        name: '爽局连锁',
        description: '三色爽局单局最高连锁达到10',
        type: 'game_type',
        condition: { gameType: 'match3', maxCombo3: 10 },
        reward: { exp: 800, badge: 'match3_combo3_10' }
      },
      {
        id: 157,
        name: '肉鸽新兵',
        description: '肉鸽试炼到达第5层',
        type: 'game_type',
        condition: { gameType: 'match3', rogueMaxFloor: 5 },
        reward: { exp: 300, badge: 'match3_rogue_floor_5' }
      },
      {
        id: 158,
        name: '肉鸽老手',
        description: '肉鸽试炼到达第15层',
        type: 'game_type',
        condition: { gameType: 'match3', rogueMaxFloor: 15 },
        reward: { exp: 1500, badge: 'match3_rogue_floor_15' }
      },
      {
        id: 159,
        name: '肉鸽达人',
        description: '肉鸽试炼到达第30层',
        type: 'game_type',
        condition: { gameType: 'match3', rogueMaxFloor: 30 },
        reward: { exp: 3000, badge: 'match3_rogue_floor_30' }
      },
      {
        id: 160,
        name: '肉鸽金库',
        description: '肉鸽试炼单轮分数达到500000',
        type: 'game_type',
        condition: { gameType: 'match3', rogueHighScore: 500000 },
        reward: { exp: 1200, badge: 'match3_rogue_score_500000' }
      },
      {
        id: 161,
        name: '消消乐常客',
        description: '累计游玩50局消消乐（含各玩法）',
        type: 'game_type',
        condition: { gameType: 'match3', totalGames: 50 },
        reward: { exp: 800, badge: 'match3_games_50' }
      },
      {
        // 开发方案 3.3 胜利闭环：击败第 30 层熔核巨神、通关本轮肉鸽（rogueWin 由结算上报，rogue meta.stats.wins 兜底）
        id: 162,
        name: '肉鸽通关',
        description: '通关肉鸽试炼（击败全部3个Boss）',
        type: 'game_type',
        condition: { gameType: 'match3', rogueWin: true },
        reward: { exp: 5000, badge: 'match3_rogue_win' }
      },
      // 肉鸽长尾成就（开发方案 4.5）：Boss 击败数 / 进阶通关 / 角色通关 / 硬核通关，
      // 条件字段与 buildGameTypeStats 的统计一一对应，数据来自 rogue 养成存档（服务端权威）
      {
        id: 163,
        name: '初破强敌',
        description: '在肉鸽试炼中击败第1个Boss',
        type: 'game_type',
        condition: { gameType: 'match3', rogueBossKills: 1 },
        reward: { exp: 1000, badge: 'match3_rogue_boss_1' }
      },
      {
        id: 164,
        name: '再破强敌',
        description: '在肉鸽试炼中累计击败2个Boss',
        type: 'game_type',
        condition: { gameType: 'match3', rogueBossKills: 2 },
        reward: { exp: 2000, badge: 'match3_rogue_boss_2' }
      },
      {
        id: 165,
        name: '三王全灭',
        description: '在肉鸽试炼中击败全部3个Boss',
        type: 'game_type',
        condition: { gameType: 'match3', rogueBossKills: 3 },
        reward: { exp: 4000, badge: 'match3_rogue_boss_3' }
      },
      {
        id: 166,
        name: '进阶挑战者',
        description: '通关肉鸽试炼进阶3',
        type: 'game_type',
        condition: { gameType: 'match3', rogueAscension: 3 },
        reward: { exp: 6000, badge: 'match3_rogue_asc_3' }
      },
      {
        id: 167,
        name: '进阶征服者',
        description: '通关肉鸽试炼进阶5',
        type: 'game_type',
        condition: { gameType: 'match3', rogueAscension: 5 },
        reward: { exp: 10000, badge: 'match3_rogue_asc_5' }
      },
      {
        id: 168,
        name: '进阶传奇',
        description: '通关肉鸽试炼最高进阶10',
        type: 'game_type',
        condition: { gameType: 'match3', rogueAscension: 10 },
        reward: { exp: 20000, badge: 'match3_rogue_asc_10' }
      },
      {
        id: 169,
        name: '连锁术士通关',
        description: '使用连锁术士通关肉鸽试炼',
        type: 'game_type',
        condition: { gameType: 'match3', rogueCharacter: 'sorcerer' },
        reward: { exp: 2000, badge: 'match3_rogue_char_sorcerer' }
      },
      {
        id: 170,
        name: '壁垒守卫通关',
        description: '使用壁垒守卫通关肉鸽试炼',
        type: 'game_type',
        condition: { gameType: 'match3', rogueCharacter: 'guardian' },
        reward: { exp: 2000, badge: 'match3_rogue_char_guardian' }
      },
      {
        id: 171,
        name: '调色术士通关',
        description: '使用调色术士通关肉鸽试炼',
        type: 'game_type',
        condition: { gameType: 'match3', rogueCharacter: 'palette' },
        reward: { exp: 2000, badge: 'match3_rogue_char_palette' }
      },
      {
        id: 172,
        name: '硬核通关',
        description: '在硬核模式（禁用全部局外加成）下通关肉鸽试炼',
        type: 'game_type',
        condition: { gameType: 'match3', hardcoreWin: true },
        reward: { exp: 15000, badge: 'match3_rogue_hardcore' }
      },
      // 角色扩展（开发方案 3.8 扩展）：4 个新角色的通关徽章 + 7 个角色的「出战 15 轮」熟练徽章 + 全角色通关
      // 数据来自 rogue 养成存档的 charStats（服务端权威），口径与 buildGameTypeStats 的 CharWins / CharRuns 一一对应
      {
        id: 173,
        name: '赏金猎人通关',
        description: '使用赏金猎人通关肉鸽试炼',
        type: 'game_type',
        condition: { gameType: 'match3', rogueCharacter: 'bounty' },
        reward: { exp: 2000, badge: 'match3_rogue_char_bounty' }
      },
      {
        id: 174,
        name: '爆破专家通关',
        description: '使用爆破专家通关肉鸽试炼',
        type: 'game_type',
        condition: { gameType: 'match3', rogueCharacter: 'bomber' },
        reward: { exp: 2000, badge: 'match3_rogue_char_bomber' }
      },
      {
        id: 175,
        name: '幸运儿通关',
        description: '使用幸运儿通关肉鸽试炼',
        type: 'game_type',
        condition: { gameType: 'match3', rogueCharacter: 'gambler' },
        reward: { exp: 2000, badge: 'match3_rogue_char_gambler' }
      },
      {
        id: 176,
        name: '棱镜师通关',
        description: '使用棱镜师通关肉鸽试炼',
        type: 'game_type',
        condition: { gameType: 'match3', rogueCharacter: 'prism' },
        reward: { exp: 2000, badge: 'match3_rogue_char_prism' }
      },
      {
        id: 177,
        name: '连锁术士·宗师',
        description: '使用连锁术士累计出战15轮',
        type: 'game_type',
        condition: { gameType: 'match3', rogueCharacterRuns: 15, rogueCharacterId: 'sorcerer' },
        reward: { exp: 3000, badge: 'match3_rogue_master_sorcerer' }
      },
      {
        id: 178,
        name: '壁垒守卫·宗师',
        description: '使用壁垒守卫累计出战15轮',
        type: 'game_type',
        condition: { gameType: 'match3', rogueCharacterRuns: 15, rogueCharacterId: 'guardian' },
        reward: { exp: 3000, badge: 'match3_rogue_master_guardian' }
      },
      {
        id: 179,
        name: '调色术士·宗师',
        description: '使用调色术士累计出战15轮',
        type: 'game_type',
        condition: { gameType: 'match3', rogueCharacterRuns: 15, rogueCharacterId: 'palette' },
        reward: { exp: 3000, badge: 'match3_rogue_master_palette' }
      },
      {
        id: 180,
        name: '赏金猎人·宗师',
        description: '使用赏金猎人累计出战15轮',
        type: 'game_type',
        condition: { gameType: 'match3', rogueCharacterRuns: 15, rogueCharacterId: 'bounty' },
        reward: { exp: 3000, badge: 'match3_rogue_master_bounty' }
      },
      {
        id: 181,
        name: '爆破专家·宗师',
        description: '使用爆破专家累计出战15轮',
        type: 'game_type',
        condition: { gameType: 'match3', rogueCharacterRuns: 15, rogueCharacterId: 'bomber' },
        reward: { exp: 3000, badge: 'match3_rogue_master_bomber' }
      },
      {
        id: 182,
        name: '幸运儿·宗师',
        description: '使用幸运儿累计出战15轮',
        type: 'game_type',
        condition: { gameType: 'match3', rogueCharacterRuns: 15, rogueCharacterId: 'gambler' },
        reward: { exp: 3000, badge: 'match3_rogue_master_gambler' }
      },
      {
        id: 183,
        name: '棱镜师·宗师',
        description: '使用棱镜师累计出战15轮',
        type: 'game_type',
        condition: { gameType: 'match3', rogueCharacterRuns: 15, rogueCharacterId: 'prism' },
        reward: { exp: 3000, badge: 'match3_rogue_master_prism' }
      },
      {
        id: 184,
        name: '群英荟萃',
        description: '用全部7个角色各通关一次肉鸽试炼',
        type: 'game_type',
        condition: { gameType: 'match3', rogueAllChars: 7 },
        reward: { exp: 8000, badge: 'match3_rogue_all_chars' }
      },
      // 斗地主成就
      {
        id: 190,
        name: '斗地主初胜',
        description: '在斗地主中获得1场胜利',
        type: 'game_type',
        condition: { gameType: 'doudizhu', wins: 1 },
        reward: { exp: 100, badge: 'ddz_first_win' }
      },
      {
        id: 191,
        name: '牌桌常客',
        description: '累计进行10局斗地主',
        type: 'game_type',
        condition: { gameType: 'doudizhu', totalGames: 10 },
        reward: { exp: 300, badge: 'ddz_10_games' }
      },
      {
        id: 192,
        name: '地主高手',
        description: '作为地主获得5场胜利',
        type: 'game_type',
        condition: { gameType: 'doudizhu', landlordWins: 5 },
        reward: { exp: 500, badge: 'ddz_landlord_5' }
      },
      {
        id: 193,
        name: '农民好手',
        description: '作为农民获得5场胜利',
        type: 'game_type',
        condition: { gameType: 'doudizhu', farmerWins: 5 },
        reward: { exp: 500, badge: 'ddz_farmer_5' }
      },
      {
        id: 194,
        name: '春天',
        description: '在斗地主中打出1次春天',
        type: 'game_type',
        condition: { gameType: 'doudizhu', springs: 1 },
        reward: { exp: 500, badge: 'ddz_spring' }
      },
      {
        id: 195,
        name: '反春',
        description: '在斗地主中打出1次反春',
        type: 'game_type',
        condition: { gameType: 'doudizhu', antiSprings: 1 },
        reward: { exp: 500, badge: 'ddz_anti_spring' }
      },
      {
        id: 196,
        name: '炸弹专家',
        description: '在斗地主中累计打出10个炸弹或王炸',
        type: 'game_type',
        condition: { gameType: 'doudizhu', bombs: 10 },
        reward: { exp: 600, badge: 'ddz_bomb_10' }
      },
      {
        id: 197,
        name: '高倍牌局',
        description: '斗地主单局最高倍数达到16倍',
        type: 'game_type',
        condition: { gameType: 'doudizhu', maxMultiplier: 16 },
        reward: { exp: 1000, badge: 'ddz_multiplier_16' }
      },
      {
        id: 198,
        name: '斗地主大师',
        description: '在斗地主中获得20场胜利',
        type: 'game_type',
        condition: { gameType: 'doudizhu', wins: 20 },
        reward: { exp: 1500, badge: 'ddz_wins_20' }
      }
    ];
  }

  // 将成就数据统一转为纯ID数组（兼容旧格式 [{id, unlockedAt}]）
  _normalizeAchievements(achievements) {
    if (!achievements || achievements.length === 0) return [];
    if (typeof achievements[0] === 'number' || typeof achievements[0] === 'string') {
      return achievements.slice();
    }
    return achievements.map(a => a.id);
  }

  // 检查成就
  async checkAchievements(id, stats) {
    const account = await this.accountManager.getAccount(id);
    if (!account) {
      return [];
    }

    const unlockedAchievements = [];
    // 兼容新旧格式
    const currentAchievements = this._normalizeAchievements(account.achievements || []);

    // 添加成就数量到统计数据
    stats.achievementCount = currentAchievements.length;

    // 检查每个成就
    for (const achievement of this.achievements) {
      // 已经解锁的成就跳过
      if (currentAchievements.includes(achievement.id)) {
        continue;
      }

      // 检查成就条件
      if (this.checkCondition(achievement, stats)) {
        // 解锁成就
        currentAchievements.push(achievement.id);
        unlockedAchievements.push(achievement);

        // 给予奖励
        if (achievement.reward) {
          await this.giveReward(id, achievement.reward);
        }
      }
    }

    // 保存成就
    if (unlockedAchievements.length > 0) {
      await dataStore.update('accounts', id, { achievements: currentAchievements });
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

        const badgeCount = updatedAccount.achievements.filter(aid => {
          const achievement = this.achievements.find(a => a.id === aid);
          if (achievement && achievement.reward && achievement.reward.badge) {
            // 如果勋章不在已有列表中，添加到新列表
            if (!existingBadges.includes(achievement.reward.badge)) {
              newBadges.push(achievement.reward.badge);
            }
            return true;
          }
          return false;
        }).length;

        const allBadges = [...new Set([...existingBadges, ...newBadges])];
        await dataStore.update('accounts', { 'account.id': id }, {
          badges: allBadges,
          'stats.badges': badgeCount
        });
      }
    }

    return unlockedAchievements;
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
          return stats.result === achievement.condition.result && stats.maxMoves <= achievement.condition.maxMoves;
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
        return false;
      case 'ai':
        if (achievement.condition.wins !== undefined) {
          return stats.aiWins >= achievement.condition.wins;
        }
        if (achievement.condition.difficulty && achievement.condition.result) {
          // 只检查当前游戏的AI对战结果
          return stats.aiDifficulty === achievement.condition.difficulty &&
            stats.aiResult === achievement.condition.result &&
            stats.result === achievement.condition.result;
        }
        return false;
      case 'creative':
        const condition = achievement.condition;
        if (condition.firstGame !== undefined) return stats.firstGame;
        if (condition.nightGame !== undefined) return stats.nightGame;
        if (condition.weekendGame !== undefined) return stats.weekendGame;
        if (condition.chatMessages !== undefined) return stats.chatMessages >= condition.chatMessages;
        if (condition.silentWin !== undefined) return stats.silentWin && stats.result === 'win';
        if (condition.comebackStreak !== undefined) return stats.comebackStreak >= condition.comebackStreak;
        if (condition.allGameTypes !== undefined) return stats.allGameTypes;
        if (condition.singleGameType !== undefined) return stats.singleGameType;
        if (condition.quickGame !== undefined) return stats.quickGame;
        if (condition.slowGame !== undefined) {
          // 支持 minDuration（分钟）阈值，如持久战之王需要 180 分钟
          if (condition.minDuration && stats.gameDuration) {
            return stats.slowGame && stats.gameDuration >= condition.minDuration;
          }
          return stats.slowGame;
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

    const userAchievements = this._normalizeAchievements(account.achievements || []);
    return this.achievements.filter(a => userAchievements.includes(a.id));
  }

  // 获取所有成就
  getAllAchievements() {
    return this.achievements;
  }

  // 获取单个成就定义
  getAchievement(id) {
    return this.achievements.find(a => a.id === id || a.id === Number(id));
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
          ['maxMultiplier', 'gameTypeMaxMultiplier']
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
      ddz_wins_20: '🏆'
    };
    return iconMap[badgeId] || '🏅';
  }

  // 同步所有账号的勋章列表（迁移用）
  async syncAllBadges() {
    try {
      const accounts = await dataStore.find('accounts', {});
      let syncedCount = 0;

      for (const account of accounts) {
        const acctId = account.account?.id;
        if (!acctId) continue;

        const achievements = account.achievements || [];
        const existingBadges = account.badges || [];

        // 如果已经有勋章列表且不为空，跳过
        if (existingBadges.length > 0) continue;

        // 计算应该有哪些勋章
        const newBadges = [];
        for (const aid of achievements) {
          const achievement = this.achievements.find(a => a.id === aid);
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