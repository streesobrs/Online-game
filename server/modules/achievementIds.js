/**
 * 成就 ID 规范化工具（共享）
 * - 新数据统一使用语义化字符串 ID（与勋章 key 一致）
 * - 兼容历史数字 ID（含数字字符串）与旧对象格式 { id, unlockedAt }
 */
const LEGACY_NUMERIC_ID_MAP = {
  1: 'first_win',
  2: 'five_wins',
  3: 'ten_wins',
  4: 'twenty_wins',
  5: 'fifty_wins',
  6: 'hundred_wins',
  7: 'thousand_wins',
  10: 'gobang_beginner',
  11: 'gobang_expert',
  12: 'gobang_master',
  13: 'gobang_legend',
  20: 'chess_beginner',
  21: 'chess_expert',
  22: 'chess_master',
  23: 'chess_legend',
  24: 'snake_beginner',
  25: 'snake_expert',
  26: 'snake_master',
  27: 'snake_legend',
  28: 'snake_king',
  29: 'snake_god',
  30: 'go_beginner',
  31: 'go_expert',
  32: 'go_master',
  33: 'go_legend',
  40: 'level_5',
  41: 'level_10',
  42: 'level_15',
  43: 'level_20',
  44: 'level_25',
  45: 'level_30',
  46: 'level_50',
  50: 'streak_3',
  51: 'streak_5',
  52: 'streak_10',
  53: 'streak_15',
  54: 'streak_20',
  55: 'streak_50',
  60: 'perfect_win',
  61: 'comeback_win',
  62: 'first_draw',
  63: 'hundred_draws',
  70: 'beat_ai_easy',
  71: 'beat_ai_medium',
  72: 'beat_ai_hard',
  73: 'ai_killer',
  74: 'ai_master',
  75: 'ai_terminator',
  100: 'first_move',
  101: 'night_owl',
  102: 'weekend_warrior',
  103: 'chatty_cathy',
  104: 'silent_killer',
  105: 'comeback_kid',
  106: 'jack_of_all_trades',
  107: 'specialist',
  108: 'quick_draw',
  109: 'slow_play',
  110: 'lucky_star',
  111: 'unlucky',
  114: 'achievement_hunter',
  115: 'achievement_master',
  118: 'badge_collector',
  119: 'badge_master',
  120: 'game_maniac',
  121: 'game_daily',
  122: 'game_monthly',
  125: 'chat_king',
  127: 'comeback_king',
  128: 'perfect_king',
  129: 'long_game_king',
  130: 'newbie_protection',
  131: 'return_player',
  132: 'long_return_player',
  140: 'match3_first_clear',
  141: 'match3_first_3star',
  142: 'match3_combo_5',
  143: 'match3_combo_10',
  144: 'match3_score_60000',
  145: 'match3_level_10',
  146: 'match3_all_star_chapter',
  147: 'match3_king',
  148: 'match3_level_20',
  149: 'match3_stars_60',
  150: 'match3_all_3star',
  151: 'match3_combo_15',
  152: 'match3_score_300000',
  153: 'match3_three_300000',
  154: 'match3_three_1000000',
  155: 'match3_three_king',
  156: 'match3_combo3_10',
  157: 'match3_rogue_floor_5',
  158: 'match3_rogue_floor_15',
  159: 'match3_rogue_floor_30',
  160: 'match3_rogue_score_500000',
  161: 'match3_games_50',
  162: 'match3_rogue_win',
  163: 'match3_rogue_boss_1',
  164: 'match3_rogue_boss_2',
  165: 'match3_rogue_boss_3',
  166: 'match3_rogue_asc_3',
  167: 'match3_rogue_asc_5',
  168: 'match3_rogue_asc_10',
  169: 'match3_rogue_char_sorcerer',
  170: 'match3_rogue_char_guardian',
  171: 'match3_rogue_char_palette',
  172: 'match3_rogue_hardcore',
  173: 'match3_rogue_char_bounty',
  174: 'match3_rogue_char_bomber',
  175: 'match3_rogue_char_gambler',
  176: 'match3_rogue_char_prism',
  177: 'match3_rogue_master_sorcerer',
  178: 'match3_rogue_master_guardian',
  179: 'match3_rogue_master_palette',
  180: 'match3_rogue_master_bounty',
  181: 'match3_rogue_master_bomber',
  182: 'match3_rogue_master_gambler',
  183: 'match3_rogue_master_prism',
  184: 'match3_rogue_all_chars',
  190: 'ddz_first_win',
  191: 'ddz_10_games',
  192: 'ddz_landlord_5',
  193: 'ddz_farmer_5',
  194: 'ddz_spring',
  195: 'ddz_anti_spring',
  196: 'ddz_bomb_10',
  197: 'ddz_multiplier_16',
  198: 'ddz_wins_20',
  200: 'ddz_rocket_5',
  201: 'ddz_losses_20',
  202: 'ddz_trustee_win',
  203: 'ddz_fast_3',
  204: 'ddz_clean_win',
  205: 'ddz_springed',
  206: 'ddz_win_mult_32',
  207: 'ddz_bid3_10',
  208: 'ddz_bid3_win_3',
  209: 'ddz_bomb_30',
  210: 'ddz_landlord_15',
  211: 'ddz_farmer_15',
  212: 'ddz_streak_5',
  213: 'ddz_50_games',
  214: 'ddz_wins_50',
  220: 'sv_first_run',
  221: 'sv_kills_500',
  222: 'sv_kills_5000',
  223: 'sv_boss_1',
  224: 'sv_boss_10',
  225: 'sv_boss_50',
  226: 'sv_time_10m',
  227: 'sv_time_20m',
  228: 'sv_best_kills_1000',
  229: 'sv_total_time_1h',
  230: 'sv_total_time_5h',
  231: 'sv_runs_50',
  232: 'sv_level_20',
  233: 'sv_talent_10',
  234: 'sv_talent_earned_100'
};

/** 将任意历史/新格式成就标识转为规范字符串 ID；无效返回空字符串 */
function normalizeAchievementId(raw) {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'number') {
    const mapped = LEGACY_NUMERIC_ID_MAP[String(raw)];
    return mapped || String(raw);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return '';
    if (/^\d+$/.test(trimmed)) return LEGACY_NUMERIC_ID_MAP[trimmed] || trimmed;
    return trimmed;
  }
  if (typeof raw === 'object' && raw.id !== undefined) {
    return normalizeAchievementId(raw.id);
  }
  return '';
}

/** 规范化成就列表：去重、过滤无效项，输出字符串 ID 数组（保留原顺序） */
function normalizeAchievementList(list) {
  if (!Array.isArray(list) || list.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const id = normalizeAchievementId(item);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

module.exports = { LEGACY_NUMERIC_ID_MAP, normalizeAchievementId, normalizeAchievementList };
