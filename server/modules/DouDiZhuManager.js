/**
 * 斗地主（3 人联机 + AI 补位）
 *
 * 设计：独立于 GameManager 的 1v1 对局体系，自带匹配队列与房间状态，
 * 通过 socket 事件 `ddz_*` 与客户端交互，避免影响现有棋类/贪吃蛇对局。
 *
 * 规则：
 * - 54 张牌，每人 17 张，底牌 3 张
 * - 叫地主：按随机起始座位依次叫分（0 不叫 / 1~3 分），叫分最高者当地主并拿底牌；
 *   三家都不叫则重新发牌，连续流局时兜底指定地主
 * - 牌型：单张、对子、三张、三带一、三带二、四带二、四带两对、顺子(≥5)、
 *   连对(≥3)、飞机(纯三顺，≥2)、飞机带单、飞机带对、炸弹、王炸
 * - 倍数：叫分 × 炸弹/王炸翻倍 × 春天/反春翻倍
 * - 先出完手牌的一方获胜；地主赢或两个农民任意一人出完则农民赢
 * - 真人不足 3 人时，等待一段时间后由 AI 补位；真人回合超时自动不出/出最小牌
 * - 玩家掉线后座位保留并由 AI 代打，重连可恢复；支持手动托管/取消托管
 */
const dataStore = require('../utils/dataStore');
const DdzEconomyManager = require('./DdzEconomyManager');

const AI_FILL_DELAY = 6000; // 匹配等待 6 秒后 AI 补位
const AI_BID_DELAY = 1200;  // AI 叫分思考时间
const AI_PLAY_DELAY = 1900; // AI 出牌思考时间（放慢节奏，方便玩家看清上一手）
const AI_JITTER = 400;      // 随机浮动，避免节奏机械
const AI_DIFFICULTIES = ['easy', 'normal', 'hard'];
const ROOM_KEEP_MS = 30000; // 结算后房间保留时间
const BID_TIMEOUT = 15000;  // 叫分超时
const PLAY_TIMEOUT = 25000; // 出牌超时

const RANK_LABEL = {
  3: '3', 4: '4', 5: '5', 6: '6', 7: '7', 8: '8', 9: '9', 10: '10',
  11: 'J', 12: 'Q', 13: 'K', 14: 'A', 15: '2', 16: '小王', 17: '大王',
};

const SUITS = [
  { id: 'S', symbol: '♠', color: 'black' },
  { id: 'H', symbol: '♥', color: 'red' },
  { id: 'C', symbol: '♣', color: 'black' },
  { id: 'D', symbol: '♦', color: 'red' },
];

const AI_NAMES = ['小智', '小美', '小刚'];

function randomAIDifficulty() {
  return AI_DIFFICULTIES[Math.floor(Math.random() * AI_DIFFICULTIES.length)];
}

function getSeatDifficulty(room, seat) {
  const info = room.seats[seat];
  return info && info.difficulty ? info.difficulty : 'normal';
}

function aiBidWant(hand, highestBid, difficulty) {
  const strength = aiBidScore(hand);
  const thresholds = difficulty === 'easy' ? [2.5, 4.5, 6.5]
    : difficulty === 'hard' ? [3.5, 5.5, 7.5] : [3, 5, 7];
  let want = 0;
  if (strength >= thresholds[2]) want = 3;
  else if (strength >= thresholds[1]) want = 2;
  else if (strength >= thresholds[0]) want = 1;
  if (want <= highestBid) want = 0;
  return want;
}

function createDeck() {
  const cards = [];
  for (let rank = 3; rank <= 15; rank += 1) {
    for (const suit of SUITS) {
      cards.push({
        id: `${suit.id}${rank}`,
        rank,
        label: RANK_LABEL[rank],
        suit: suit.symbol,
        color: suit.color,
        joker: false,
      });
    }
  }
  cards.push({ id: 'JOKER_S', rank: 16, label: '小王', suit: '🃏', color: 'black', joker: true });
  cards.push({ id: 'JOKER_B', rank: 17, label: '大王', suit: '🃏', color: 'red', joker: true });
  return cards;
}

function shuffle(list) {
  for (let i = list.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

function sortDesc(cards) {
  return cards.slice().sort((a, b) => b.rank - a.rank || a.id.localeCompare(b.id));
}

/**
 * 识别牌型
 * @param {Array<{rank:number}>} cards
 * @returns {{type:string,len:number,rank:number}|null}
 */
function classify(cards) {
  if (!Array.isArray(cards) || cards.length === 0) return null;
  const ranks = cards.map((c) => c.rank).sort((a, b) => a - b);
  const n = ranks.length;
  const maxRank = ranks[n - 1];

  const counts = new Map();
  ranks.forEach((r) => counts.set(r, (counts.get(r) || 0) + 1));
  const entries = [...counts.entries()].sort((a, b) => a[0] - b[0]);
  const distinct = entries.length;

  if (n === 2 && ranks[0] === 16 && ranks[1] === 17) return { type: 'rocket', len: 2, rank: 100 };
  if (n === 4 && distinct === 1) return { type: 'bomb', len: 4, rank: ranks[0] };
  if (n === 1) return { type: 'single', len: 1, rank: ranks[0] };
  if (n === 2 && distinct === 1) return { type: 'pair', len: 2, rank: ranks[0] };
  if (n === 3 && distinct === 1) return { type: 'triple', len: 3, rank: ranks[0] };

  if (n === 4 && distinct === 2) {
    const triple = entries.find((e) => e[1] === 3);
    if (triple) return { type: 'triple1', len: 4, rank: triple[0] };
  }
  if (n === 5 && distinct === 2) {
    const triple = entries.find((e) => e[1] === 3);
    const pair = entries.find((e) => e[1] === 2);
    if (triple && pair) return { type: 'triple2', len: 5, rank: triple[0] };
  }

  // 四带二：四张 + 两张单牌（允许一对，不能带王炸）
  if (n === 6 && distinct >= 2) {
    const four = entries.find((e) => e[1] === 4);
    if (four) {
      const rest = cards.filter((c) => c.rank !== four[0]);
      const rocketWing = rest.length === 2
        && rest.some((c) => c.rank === 16) && rest.some((c) => c.rank === 17);
      if (!rocketWing) return { type: 'four2', len: 6, rank: four[0] };
    }
  }

  // 四带两对：四张 + 两个对子
  if (n === 8 && distinct === 3) {
    const four = entries.find((e) => e[1] === 4);
    if (four && entries.filter((e) => e[0] !== four[0]).every((e) => e[1] === 2)) {
      return { type: 'four2pairs', len: 8, rank: four[0] };
    }
  }

  const consecutive = (list) => {
    for (let i = 1; i < list.length; i += 1) {
      if (list[i][0] !== list[i - 1][0] + 1) return false;
    }
    return true;
  };

  if (n >= 5 && distinct === n && maxRank <= 14 && consecutive(entries)) {
    return { type: 'straight', len: n, rank: maxRank };
  }
  if (n >= 6 && n % 2 === 0 && distinct === n / 2 && maxRank <= 14
    && entries.every((e) => e[1] === 2) && consecutive(entries)) {
    return { type: 'pairs', len: n, rank: maxRank };
  }
  if (n >= 6 && n % 3 === 0 && distinct === n / 3 && maxRank <= 14
    && entries.every((e) => e[1] === 3) && consecutive(entries)) {
    return { type: 'plane', len: n, rank: maxRank };
  }

  // 飞机带翅膀：连续 k 个纯三张（2/王不可入飞机）+ k 张单牌 或 k 个对子
  for (const wingMode of [1, 2]) {
    const unit = wingMode === 1 ? 4 : 5;
    if (n % unit !== 0) continue;
    const k = n / unit;
    if (k < 2) continue;
    const triples = entries.filter((e) => e[0] <= 14 && e[1] === 3);
    for (let i = 0; i + k <= triples.length; i += 1) {
      const seq = triples.slice(i, i + k);
      if (!consecutive(seq)) continue;
      const seqRanks = new Set(seq.map((e) => e[0]));
      const leftover = entries.filter((e) => !seqRanks.has(e[0]));
      if (wingMode === 2) {
        if (leftover.length !== k || !leftover.every((e) => e[1] === 2)) continue;
      } else {
        const wingCount = leftover.reduce((sum, e) => sum + e[1], 0);
        if (wingCount !== k) continue;
        // 翅膀不能同时是大小王（王炸不能拆开带）
        if (leftover.some((e) => e[0] === 16) && leftover.some((e) => e[0] === 17)) continue;
      }
      return { type: wingMode === 1 ? 'plane1' : 'plane2', len: n, rank: seq[seq.length - 1][0] };
    }
  }

  return null;
}

/** a 能否压过 b（b 为空表示自由出牌） */
function beats(a, b) {
  if (!a) return false;
  if (!b) return true;
  if (a.type === 'rocket') return true;
  if (b.type === 'rocket') return false;
  if (a.type === 'bomb' && b.type !== 'bomb') return true;
  if (b.type === 'bomb' && a.type !== 'bomb') return false;
  if (a.type !== b.type || a.len !== b.len) return false;
  return a.rank > b.rank;
}

function nextSeat(seat) {
  return (seat + 1) % 3;
}

/** 枚举所有可出的牌型组合 */
function generatePlays(hand) {
  const byRank = new Map();
  hand.forEach((c) => {
    if (!byRank.has(c.rank)) byRank.set(c.rank, []);
    byRank.get(c.rank).push(c);
  });
  const ranks = [...byRank.keys()].sort((a, b) => a - b);
  const plays = [];
  const seen = new Set();
  const push = (cards) => {
    const key = cards.map((c) => c.id).sort().join(',');
    if (seen.has(key)) return;
    const combo = classify(cards);
    if (!combo) return;
    seen.add(key);
    plays.push({ cards, combo });
  };

  for (const rank of ranks) {
    const list = byRank.get(rank);
    push([list[0]]);
    if (list.length >= 2) push(list.slice(0, 2));
    if (list.length >= 3) push(list.slice(0, 3));
    if (list.length >= 4) push(list.slice(0, 4));
  }

  if (byRank.has(16) && byRank.has(17)) push([byRank.get(16)[0], byRank.get(17)[0]]);

  // 三带一 / 三带二
  for (const rank of ranks) {
    const triple = byRank.get(rank);
    if (!triple || triple.length < 3) continue;
    for (const other of ranks) {
      if (other === rank) continue;
      const list = byRank.get(other);
      push([...triple.slice(0, 3), list[0]]);
      if (list.length >= 2) push([...triple.slice(0, 3), ...list.slice(0, 2)]);
    }
  }

  // 四带二 / 四带两对
  for (const rank of ranks) {
    const four = byRank.get(rank);
    if (!four || four.length < 4) continue;
    const rest = hand
      .filter((c) => c.rank !== rank)
      .sort((a, b) => a.rank - b.rank);
    if (rest.length >= 2) {
      const wings = rest.slice(0, 2);
      const rocketWing = wings.some((c) => c.rank === 16) && wings.some((c) => c.rank === 17);
      if (!rocketWing) push([...four.slice(0, 4), ...wings]);
    }
    const pairRanks = ranks.filter((r) => r !== rank && byRank.get(r).length >= 2);
    if (pairRanks.length >= 2) {
      push([
        ...four.slice(0, 4),
        ...byRank.get(pairRanks[0]).slice(0, 2),
        ...byRank.get(pairRanks[1]).slice(0, 2),
      ]);
    }
  }

  // 顺子（3~A，长度 ≥5）
  for (let start = 3; start <= 10; start += 1) {
    for (let len = 5; start + len - 1 <= 14; len += 1) {
      const cards = [];
      for (let r = start; r < start + len; r += 1) {
        const list = byRank.get(r);
        if (!list) { cards.length = 0; break; }
        cards.push(list[0]);
      }
      if (cards.length === len) push(cards);
    }
  }

  // 连对（长度 ≥3 对）
  for (let start = 3; start <= 12; start += 1) {
    for (let len = 3; start + len - 1 <= 14; len += 1) {
      const cards = [];
      for (let r = start; r < start + len; r += 1) {
        const list = byRank.get(r);
        if (!list || list.length < 2) { cards.length = 0; break; }
        cards.push(list[0], list[1]);
      }
      if (cards.length === len * 2) push(cards);
    }
  }

  // 飞机（纯三顺，长度 ≥2）
  for (let start = 3; start <= 13; start += 1) {
    for (let len = 2; start + len - 1 <= 14; len += 1) {
      const cards = [];
      for (let r = start; r < start + len; r += 1) {
        const list = byRank.get(r);
        if (!list || list.length < 3) { cards.length = 0; break; }
        cards.push(list[0], list[1], list[2]);
      }
      if (cards.length === len * 3) push(cards);
    }
  }

  // 飞机带翅膀（AI 只取最小翅膀，避免组合爆炸；用于跟牌与一手走完）
  for (let start = 3; start <= 13; start += 1) {
    for (let len = 2; start + len - 1 <= 14; len += 1) {
      const seqRanks = [];
      let ok = true;
      for (let r = start; r < start + len; r += 1) {
        const list = byRank.get(r);
        if (!list || list.length !== 3) { ok = false; break; }
        seqRanks.push(r);
      }
      if (!ok) continue;
      const seqCards = [];
      seqRanks.forEach((r) => seqCards.push(...byRank.get(r).slice(0, 3)));
      const rest = hand
        .filter((c) => !seqRanks.includes(c.rank))
        .sort((a, b) => a.rank - b.rank);

      // 带单
      if (rest.length >= len) {
        const wings = rest.slice(0, len);
        const rocketWing = wings.some((c) => c.rank === 16) && wings.some((c) => c.rank === 17);
        if (!rocketWing) push([...seqCards, ...wings]);
      }
      // 带对
      const pairGroups = ranks
        .filter((r) => !seqRanks.includes(r) && byRank.get(r).length >= 2)
        .map((r) => byRank.get(r).slice(0, 2));
      if (pairGroups.length >= len) {
        push([...seqCards, ...pairGroups.slice(0, len).flat()]);
      }
    }
  }

  return plays;
}

/** 把牌按点数计数（rank -> 张数） */
function cardsByRank(cards) {
  const counts = new Map();
  (cards || []).forEach((c) => {
    counts.set(c.rank, (counts.get(c.rank) || 0) + 1);
  });
  return counts;
}

/** 估算手牌控制力：大牌、炸弹、王炸越多越强 */
function computeControls(hand) {
  const counts = cardsByRank(hand);
  let controls = 0;
  controls += (counts.get(17) || 0) * 1.4;
  controls += (counts.get(16) || 0) * 1.1;
  controls += (counts.get(15) || 0) * 0.9;
  controls += (counts.get(14) || 0) * 0.35;
  controls += (counts.get(13) || 0) * 0.15;
  for (let r = 3; r <= 15; r += 1) {
    if ((counts.get(r) || 0) >= 4) controls += 1.6;
  }
  if ((counts.get(16) || 0) > 0 && (counts.get(17) || 0) > 0) controls += 0.8;
  return controls;
}

/** 在 3~A 中找出满足条件的最大连续段（用于飞机/连对/顺子拆牌） */
function findMaximalRuns(counts, minCount, minLen) {
  const runs = [];
  let start = null;
  for (let r = 3; r <= 15; r += 1) {
    const ok = r <= 14 && (counts.get(r) || 0) >= minCount;
    if (ok) {
      if (start === null) start = r;
    } else if (start !== null) {
      const len = r - start;
      if (len >= minLen) runs.push({ start, len });
      start = null;
    }
  }
  return runs;
}

/** 按指定顺序贪心拆牌，返回最少需要几手才能打完（估算手牌结构） */
function decomposeCounts(baseCounts, order) {
  const counts = new Map(baseCounts);
  let planes = 0;
  let pairChains = 0;
  let straights = 0;
  let wingSlots = 0;

  const consume = (run, perRank) => {
    for (let r = run.start; r < run.start + run.len; r += 1) {
      counts.set(r, (counts.get(r) || 0) - perRank);
    }
  };

  order.forEach((kind) => {
    if (kind === 'plane') {
      findMaximalRuns(counts, 3, 2).forEach((run) => {
        consume(run, 3);
        planes += 1;
        wingSlots += run.len;
      });
    } else if (kind === 'pairChain') {
      findMaximalRuns(counts, 2, 3).forEach((run) => {
        consume(run, 2);
        pairChains += 1;
      });
    } else if (kind === 'straight') {
      findMaximalRuns(counts, 1, 5).forEach((run) => {
        consume(run, 1);
        straights += 1;
      });
    }
  });

  let triples = 0;
  let pairs = 0;
  let singles = 0;
  for (let r = 3; r <= 17; r += 1) {
    let c = counts.get(r) || 0;
    while (c >= 3) {
      triples += 1;
      wingSlots += 1;
      c -= 3;
    }
    while (c >= 2) {
      pairs += 1;
      c -= 2;
    }
    if (c === 1) singles += 1;
  }
  // 三张 / 飞机可以带掉单张或对子当翅膀，不额外增加手数
  const attached = Math.min(wingSlots, singles + pairs);
  return {
    moves: planes + pairChains + straights + triples + (singles + pairs - attached),
    planes,
    pairChains,
    straights,
    triples,
    pairs,
    singles,
  };
}

const DECOMPOSE_ORDERS = [
  ['plane', 'pairChain', 'straight'],
  ['plane', 'straight', 'pairChain'],
  ['pairChain', 'plane', 'straight'],
  ['straight', 'pairChain', 'plane'],
];

/**
 * 手牌结构分析
 * @returns {{moves:number, controls:number, bombs:number, rocket:boolean}}
 */
function analyzeHand(hand) {
  if (!hand || !hand.length) {
    return { moves: 0, controls: 0, bombs: 0, rocket: false };
  }
  const counts = cardsByRank(hand);
  const rocket = (counts.get(16) || 0) > 0 && (counts.get(17) || 0) > 0;
  if (rocket) {
    counts.set(16, (counts.get(16) || 0) - 1);
    counts.set(17, (counts.get(17) || 0) - 1);
  }
  let bombs = 0;
  for (let r = 3; r <= 15; r += 1) {
    if ((counts.get(r) || 0) >= 4) {
      bombs += 1;
      counts.set(r, (counts.get(r) || 0) - 4);
    }
  }
  let best = null;
  DECOMPOSE_ORDERS.forEach((order) => {
    const result = decomposeCounts(counts, order);
    if (!best || result.moves < best.moves) best = result;
  });
  return {
    moves: bombs + (rocket ? 1 : 0) + best.moves,
    controls: computeControls(hand),
    bombs,
    rocket,
  };
}

/** 统计场上还未出现的牌（自己手牌 + 已出牌之外的所有牌） */
function getUnseenCounts(room, seat) {
  const counts = new Map();
  for (let r = 3; r <= 15; r += 1) counts.set(r, 4);
  counts.set(16, 1);
  counts.set(17, 1);
  const remove = (cards) => {
    (cards || []).forEach((c) => {
      if (counts.has(c.rank)) counts.set(c.rank, Math.max(0, counts.get(c.rank) - 1));
    });
  };
  remove(room.hands?.[seat]);
  remove(room.playedCards);
  return counts;
}

function countHigherUnseen(unseen, rank) {
  let total = 0;
  for (let r = rank + 1; r <= 17; r += 1) total += unseen.get(r) || 0;
  return total;
}

function isBombPlay(combo) {
  return !!combo && (combo.type === 'bomb' || combo.type === 'rocket');
}

function remainingHand(hand, play) {
  const ids = new Set(play.cards.map((c) => c.id));
  return hand.filter((c) => !ids.has(c.id));
}

/** 出牌是否拆掉了手里的炸弹 / 王炸 */
function breaksBomb(hand, play) {
  const before = cardsByRank(hand);
  const used = cardsByRank(play.cards);
  for (const [rank, count] of used) {
    if ((before.get(rank) || 0) === 4 && count < 4) return true;
  }
  return false;
}

function breaksRocket(hand, play) {
  const before = cardsByRank(hand);
  if (!((before.get(16) || 0) > 0 && (before.get(17) || 0) > 0)) return false;
  const used = cardsByRank(play.cards);
  const used16 = used.get(16) || 0;
  const used17 = used.get(17) || 0;
  return (used16 > 0 || used17 > 0) && !(used16 > 0 && used17 > 0);
}

/** 炸弹/王炸是否确定无人能压（王炸必然最大；炸弹需看未出现的更大炸弹与王炸） */
function isUnbeatableBomb(combo, unseen) {
  if (!combo) return false;
  if (combo.type === 'rocket') return true;
  if (combo.type !== 'bomb') return false;
  for (let r = combo.rank + 1; r <= 15; r += 1) {
    if ((unseen.get(r) || 0) >= 4) return false;
  }
  if ((unseen.get(16) || 0) > 0 && (unseen.get(17) || 0) > 0) return false;
  return true;
}

/**
 * 对手只剩 2 张时，对方能否用这两张直接压过当前牌型并走完：
 * - 对手持有王炸：可压任何非王炸牌型
 * - 牌型为对子：对手持有更大的对子
 */
function opponentCanFinishWithTwoCards(combo, unseen) {
  if (!combo) return false;
  if (combo.type === 'rocket') return false;
  const unseenRocket = (unseen.get(16) || 0) > 0 && (unseen.get(17) || 0) > 0;
  if (unseenRocket) return true;
  if (combo.type === 'pair') {
    for (let r = combo.rank + 1; r <= 15; r += 1) {
      if ((unseen.get(r) || 0) >= 2) return true;
    }
  }
  return false;
}

function getOpponentSeats(room, seat) {
  if (seat === room.landlordSeat) {
    return [0, 1, 2].filter((i) => i !== seat);
  }
  return room.landlordSeat >= 0 ? [room.landlordSeat] : [];
}

function getTeammateSeat(room, seat) {
  if (seat === room.landlordSeat) return null;
  return [0, 1, 2].find((i) => i !== seat && i !== room.landlordSeat);
}

function aiBidScore(hand) {
  const info = analyzeHand(hand);
  const counts = cardsByRank(hand);
  let score = 0;
  if ((counts.get(17) || 0) > 0) score += 4;
  if ((counts.get(16) || 0) > 0) score += 3;
  score += (counts.get(15) || 0) * 1.5;
  score += (counts.get(14) || 0) * 0.6;
  score += info.bombs * 3;
  // 手牌结构越整齐（估算手数越少）越值得叫分
  score += Math.max(0, 8 - info.moves) * 0.7;
  score -= Math.max(0, info.moves - 9) * 0.4;
  return score;
}

/** 先手出牌评分 */
function scoreLead(room, seat, hand, play, before, difficulty, ctx) {
  const { unseen, minOppCards, teammate } = ctx;
  const remaining = remainingHand(hand, play);
  const after = analyzeHand(remaining);

  let score = -after.moves * 12;
  score -= Math.max(0, before.controls - after.controls) * 2.5;
  score += play.cards.length * 0.4;
  if (!isBombPlay(play.combo)) score -= play.combo.rank * 0.15;
  if (breaksBomb(hand, play)) score -= 9;
  if (breaksRocket(hand, play)) score -= 9;
  // 出完这手后只剩一手牌：若这手是确定无人能压的炸弹/王炸，先甩出去保住牌权，
  // 下一手直接把剩下的一手牌走完（稳赢），不应因为“留着炸弹”而扣分。
  const unbeatableBombFinish = after.moves <= 1
    && isBombPlay(play.combo)
    && isUnbeatableBomb(play.combo, unseen);
  if (unbeatableBombFinish) {
    score += 36;
  } else if (isBombPlay(play.combo)) {
    // 先手不轻易交炸弹/王炸，除非对手快走完
    score -= minOppCards <= 2 ? 4 : 26;
  }

  // 对手只剩 1 张：避免出小单张送对手走完；必须出单张时优先出最大的
  if (minOppCards === 1) {
    if (play.combo.type === 'single') {
      if (countHigherUnseen(unseen, play.combo.rank) > 0) {
        score += -12 + play.combo.rank * 0.75;
      } else {
        score += 4;
      }
    } else {
      score += 2;
    }
  } else if (minOppCards === 2) {
    // 对手只剩 2 张时，出对子/能被王炸或更大对子压的牌会直接送对手走完
    if (opponentCanFinishWithTwoCards(play.combo, unseen)) score -= 30;
  }

  // 队友只剩 1 张且下家就是队友：优先出小单张给队友喂牌
  if (teammate !== null && (room.hands[teammate] || []).length === 1) {
    if (nextSeat(seat) === teammate && play.combo.type === 'single') {
      score += (15 - play.combo.rank) * 0.6;
    }
  }

  // 困难 AI：会记牌，单张已无更大牌可压时更适合先手；出完后还能留住控制牌也更优
  if (difficulty === 'hard') {
    if (play.combo.type === 'single' && countHigherUnseen(unseen, play.combo.rank) === 0) {
      score += 3;
    }
    if (after.moves <= 1 && after.controls >= 0.8) score += 3;
  }
  return score;
}

/** 跟牌候选评分（越高越优） */
function evaluateBeater(room, seat, hand, play, before) {
  const remaining = remainingHand(hand, play);
  const after = analyzeHand(remaining);
  const progress = before.moves - after.moves;
  const controlLoss = Math.max(0, before.controls - after.controls);
  let score = progress * 14 - controlLoss * 5;
  score -= play.combo.rank * 0.18;
  if (breaksBomb(hand, play)) score -= 11;
  if (breaksRocket(hand, play)) score -= 11;
  if (after.moves <= 1 && controlLoss <= 0.5) score += 2;
  return { play, after, progress, controlLoss, score };
}

/** 先手决策 */
function chooseLead(room, seat, hand, plays, difficulty) {
  const normal = plays.filter((p) => !isBombPlay(p.combo));
  if (!normal.length) {
    const pick = plays.slice().sort((a, b) => a.combo.rank - b.combo.rank)[0];
    return pick ? pick.cards : [hand[0]];
  }
  if (difficulty === 'easy') {
    // 简单 AI：偏爱先甩小牌，随机性大
    const small = normal.filter((p) => p.cards.length <= 2);
    const pool = small.length ? small : normal;
    return pool[Math.floor(Math.random() * pool.length)].cards;
  }
  const before = analyzeHand(hand);
  const opponents = getOpponentSeats(room, seat);
  const minOppCards = opponents.length
    ? Math.min(...opponents.map((i) => (room.hands[i] || []).length))
    : 99;
  const ctx = {
    unseen: getUnseenCounts(room, seat),
    minOppCards,
    teammate: getTeammateSeat(room, seat),
  };
  let best = null;
  plays.forEach((play) => {
    const score = scoreLead(room, seat, hand, play, before, difficulty, ctx);
    if (!best || score > best.score) best = { play, score };
  });
  return best ? best.play.cards : normal[0].cards;
}

/**
 * 接牌是否不影响自己后续出牌：不增加手数、不拆炸弹/王炸。
 * 控制牌损失只影响候选排序（evaluateBeater 已扣分），不再作为一票否决：
 * 例如手里 2 2 A A A，接单牌打出 2 后仍剩 三带一（手数不变），应当接牌拿回出牌权。
 */
function isSafeFollow(hand, option, before) {
  return option.after.moves <= before.moves
    && !breaksBomb(hand, option.play)
    && !breaksRocket(hand, option.play);
}

/** 队友出牌时的跟牌决策：不影响自己后续出牌就接，避免刻意过牌 */
function chooseTeammateFollow(room, seat, hand, normalBeaters, before, difficulty) {
  if (!normalBeaters.length) return null;
  if (difficulty === 'easy' && Math.random() < 0.25) return null;
  const landlordCards = (room.hands[room.landlordSeat] || []).length;
  const urgent = landlordCards <= 2 || hand.length <= 2;
  const options = normalBeaters
    .map((play) => evaluateBeater(room, seat, hand, play, before))
    .sort((a, b) => b.score - a.score);
  if (urgent) return options[0] ? options[0].play.cards : null;
  const safe = options.find((o) => isSafeFollow(hand, o, before));
  return safe ? safe.play.cards : null;
}

/** 只剩炸弹/王炸可压时的决策 */
function chooseBombFollow(room, seat, hand, last, bombBeaters, difficulty, opponentThreat) {
  if (!bombBeaters.length) return null;
  if (difficulty === 'easy' && Math.random() < 0.4) return null;
  const options = bombBeaters.map((play) => ({
    play,
    after: analyzeHand(remainingHand(hand, play)),
  })).sort((a, b) => {
    const rankDiff = a.after.moves - b.after.moves;
    if (rankDiff !== 0) return rankDiff;
    const aRocket = a.play.combo.type === 'rocket' ? 1 : 0;
    const bRocket = b.play.combo.type === 'rocket' ? 1 : 0;
    return aRocket - bRocket || a.play.combo.rank - b.play.combo.rank;
  });
  const best = options[0];
  const lastWasBomb = last.combo.type === 'bomb' || last.combo.type === 'rocket';
  const selfCanFinishSoon = best.after.moves <= 1;
  const shouldUse = opponentThreat || selfCanFinishSoon || hand.length <= 4
    || (lastWasBomb && hand.length <= 6);
  if (!shouldUse) return null;
  return best.play.cards;
}

/**
 * AI 出牌决策（同时用于 AI 座位与玩家托管）
 * @returns {Array<Object>|null} 要出的牌，null 表示不出
 */
function aiChoosePlay(room, seat) {
  const hand = room.hands[seat] || [];
  if (!hand.length) return null;
  const plays = generatePlays(hand);
  const last = room.lastPlay;
  const difficulty = getSeatDifficulty(room, seat);

  // 能一手走完直接走（地主先出完或任一农民先出完都直接获胜）
  const finish = plays.find((p) => p.cards.length === hand.length
    && (!last || beats(p.combo, last.combo)));
  if (finish) return finish.cards;

  if (!last) return chooseLead(room, seat, hand, plays, difficulty);

  const iAmFarmer = seat !== room.landlordSeat;
  const lastIsFarmer = last.seat !== room.landlordSeat;
  const isTeammate = iAmFarmer && lastIsFarmer;
  const opponents = getOpponentSeats(room, seat);
  const minOppCards = opponents.length
    ? Math.min(...opponents.map((i) => (room.hands[i] || []).length))
    : 99;
  const opponentThreat = minOppCards <= 2;
  const before = analyzeHand(hand);

  const beaters = plays.filter((p) => beats(p.combo, last.combo));
  if (!beaters.length) return null;
  const normalBeaters = beaters.filter((p) => !isBombPlay(p.combo));
  const bombBeaters = beaters.filter((p) => isBombPlay(p.combo));

  if (isTeammate) {
    return chooseTeammateFollow(room, seat, hand, normalBeaters, before, difficulty);
  }

  if (normalBeaters.length) {
    if (difficulty === 'easy') {
      if (Math.random() < 0.3) return null;
      const sorted = normalBeaters.slice().sort((a, b) => a.combo.rank - b.combo.rank
        || a.cards.length - b.cards.length);
      const pool = sorted.slice(0, Math.min(3, sorted.length));
      return pool[Math.floor(Math.random() * pool.length)].cards;
    }
    const options = normalBeaters
      .map((play) => evaluateBeater(room, seat, hand, play, before))
      .sort((a, b) => b.score - a.score);
    if (!options.length) return null;
    if (opponentThreat) return options[0].play.cards;
    // 优先选不影响自己后续出牌的接法；没有无损接法时只在能推进手数时接
    const safe = options.find((o) => isSafeFollow(hand, o, before));
    if (safe) return safe.play.cards;
    const best = options[0];
    if (best.progress > 0) return best.play.cards;
    // 普通接法都不合适时，再评估炸弹/王炸（如 王炸+单牌 压单牌后只剩一手，稳赢）
    if (bombBeaters.length) {
      return chooseBombFollow(room, seat, hand, last, bombBeaters, difficulty, opponentThreat);
    }
    return null;
  }

  // 只剩炸弹/王炸：不炸队友，仅在关键局面使用
  return chooseBombFollow(room, seat, hand, last, bombBeaters, difficulty, opponentThreat);
}

/** 给当前玩家生成候选提示（由小到大，优先非炸弹） */
function computeHints(room, seat) {
  const hand = room.hands[seat] || [];
  const plays = generatePlays(hand);
  const last = room.lastPlay;
  let candidates;
  if (last) {
    candidates = plays.filter((p) => beats(p.combo, last.combo));
    candidates.sort((a, b) => {
      const aBomb = a.combo.type === 'bomb' || a.combo.type === 'rocket' ? 1 : 0;
      const bBomb = b.combo.type === 'bomb' || b.combo.type === 'rocket' ? 1 : 0;
      return aBomb - bBomb || a.combo.rank - b.combo.rank || a.cards.length - b.cards.length;
    });
  } else {
    candidates = plays.filter((p) => p.combo.type !== 'bomb' && p.combo.type !== 'rocket');
    candidates.sort((a, b) => a.combo.rank - b.combo.rank || a.cards.length - b.cards.length);
  }
  const seen = new Set();
  const hints = [];
  for (const p of candidates) {
    const key = `${p.combo.type}:${p.cards.map((c) => c.id).sort().join(',')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    hints.push(p.cards.map((c) => c.id));
    if (hints.length >= 8) break;
  }
  // 先手时至少提示一张最小单牌
  if (!hints.length && !last && hand.length) {
    const lowest = sortDesc(hand)[hand.length - 1];
    hints.push([lowest.id]);
  }
  return hints;
}

class DouDiZhuManager {
  constructor({ userManager, logger, accountManager, gameManager, achievementManager } = {}) {
    this.userManager = userManager;
    this.logger = logger || console;
    this.accountManager = accountManager || null;
    this.gameManager = gameManager || null;
    this.achievementManager = achievementManager || null;
    this.queue = [];
    this.rooms = new Map();
    this.accountRoom = new Map();
    this.socketAccount = new Map();
    this.roomSeq = 0;
    this.economy = DdzEconomyManager;

    this.timer = setInterval(() => this.tick(), 1000);
    if (this.timer.unref) this.timer.unref();
  }

  /** 在 socket 连接时挂载斗地主事件 */
  attachSocket(socket) {
    socket.on('ddz_match_request', () => this.handleMatchRequest(socket));
    socket.on('ddz_start_early', () => this.handleStartEarly(socket));
    socket.on('ddz_cancel_match', () => this.handleCancelMatch(socket));
    socket.on('ddz_state_request', () => this.handleStateRequest(socket));
    socket.on('ddz_bid', (data) => this.handleBid(socket, data));
    socket.on('ddz_play', (data) => this.handlePlay(socket, data));
    socket.on('ddz_pass', () => this.handlePass(socket));
    socket.on('ddz_set_trustee', (data) => this.handleSetTrustee(socket, data));
    socket.on('ddz_economy_request', () => this.handleEconomyRequest(socket));
    socket.on('ddz_economy_claim', () => this.handleEconomyClaim(socket));
    socket.on('ddz_leave', () => this.handleLeave(socket));
    socket.on('disconnect', () => this.handleSocketClose(socket));
  }

  resolveAccount(socket) {
    const session = this.userManager.getUserBySocketId(socket.id);
    if (session && session.accountId) {
      this.socketAccount.set(socket.id, session.accountId);
      return { accountId: session.accountId, nickname: session.nickname || '玩家' };
    }
    return null;
  }

  getSocket(accountId) {
    if (!accountId || !this.userManager.getSocketByAccountId) return null;
    return this.userManager.getSocketByAccountId(accountId);
  }

  send(socket, event, payload) {
    try {
      socket.emit(event, payload);
    } catch (e) {
      // 连接已断开的场景忽略
    }
  }

  fail(socket, message) {
    this.send(socket, 'ddz_error', { message });
  }

  getRoomByAccount(accountId) {
    const roomId = this.accountRoom.get(accountId);
    return roomId ? this.rooms.get(roomId) : null;
  }

  /** 仍有进行中的房间：直接把玩家送回牌桌（重新匹配 / 提前开始 / 断线重连） */
  rejoinRoom(socket, room, accountId) {
    const seat = room.seats.findIndex((s) => s.accountId === accountId);
    if (seat < 0) return false;
    const player = room.seats[seat];
    if (player.offline) {
      player.offline = false;
      room.turnToken += 1;
      this.touchTurn(room);
      this.emitState(room);
      this.scheduleAI(room);
    }
    this.send(socket, 'ddz_match_success', { roomId: room.id, seat });
    this.sendSocketState(socket, room, seat);
    return true;
  }

  // ==================== 匹配 ====================

  async handleMatchRequest(socket) {
    const user = this.resolveAccount(socket);
    if (!user) {
      this.fail(socket, '请先登录');
      return;
    }
    await this.economy.preload(user.accountId);
    const subsidy = this.economy.ensureSubsidy(user.accountId);
    if (subsidy) {
      this.sendEconomy(socket, user.accountId, { message: `余额不足，已发放救济补助 +${subsidy.amount} 筹码` });
    }

    const existing = this.getRoomByAccount(user.accountId);
    if (existing) {
      // 已结算的房间不再恢复，直接清掉重新匹配
      if (existing.phase !== 'ended' && this.rejoinRoom(socket, existing, user.accountId)) return;
      this.removeRoom(existing);
    }

    const queued = this.queue.find((q) => q.accountId === user.accountId);
    if (queued) {
      queued.socketId = socket.id;
      this.send(socket, 'ddz_queued', this.queueInfo(user.accountId));
      return;
    }

    this.queue.push({
      accountId: user.accountId,
      nickname: user.nickname,
      socketId: socket.id,
      joinedAt: Date.now(),
    });
    this.send(socket, 'ddz_queued', this.queueInfo(user.accountId));
    this.broadcastQueue();
    this.tryStartRoom();
  }

  /**
   * 提前开始：队列中只有自己时，立即创建「1 真人 + 2 AI」房间开局。
   * 正常流程要等 6 秒由 AI 补位，这里只是给玩家一个可选的加速入口。
   */
  async handleStartEarly(socket) {
    const user = this.resolveAccount(socket);
    if (!user) {
      this.fail(socket, '请先登录');
      return;
    }
    await this.economy.preload(user.accountId);
    const subsidy = this.economy.ensureSubsidy(user.accountId);
    if (subsidy) {
      this.sendEconomy(socket, user.accountId, { message: `余额不足，已发放救济补助 +${subsidy.amount} 筹码` });
    }

    const existing = this.getRoomByAccount(user.accountId);
    if (existing) {
      if (existing.phase !== 'ended' && this.rejoinRoom(socket, existing, user.accountId)) return;
      this.removeRoom(existing);
    }

    const index = this.queue.findIndex((q) => q.accountId === user.accountId);
    if (index < 0) {
      this.fail(socket, '你不在匹配队列中，请重新匹配');
      return;
    }
    if (this.queue.length > 1) {
      // 还有其他真人在等待：不越过正常匹配直接开 AI 局，仅提示并刷新队列
      this.send(socket, 'ddz_error', { message: '还有其他玩家在匹配，请稍候', fatal: false });
      this.send(socket, 'ddz_queued', this.queueInfo(user.accountId));
      return;
    }

    const [me] = this.queue.splice(index, 1);
    const room = this.createRoom([me]);
    this.broadcastQueue();
    this.startRoom(room);
    this.logger.info?.('斗地主提前开始（AI 补位）', { accountId: user.accountId, roomId: room.id });
  }

  queueInfo(accountId) {
    const index = this.queue.findIndex((q) => q.accountId === accountId);
    return {
      position: index >= 0 ? index + 1 : 0,
      queueSize: this.queue.length,
      aiInMs: Math.max(0, AI_FILL_DELAY - (Date.now() - (this.queue[index]?.joinedAt || Date.now()))),
    };
  }

  broadcastQueue() {
    this.queue.forEach((q) => {
      const socket = this.getSocket(q.accountId);
      if (socket) this.send(socket, 'ddz_queued', this.queueInfo(q.accountId));
    });
  }

  handleCancelMatch(socket) {
    const user = this.resolveAccount(socket);
    if (!user) return;
    const before = this.queue.length;
    this.queue = this.queue.filter((q) => q.accountId !== user.accountId);
    if (this.queue.length !== before) {
      this.broadcastQueue();
    }
    this.send(socket, 'ddz_cancelled', {});
  }

  // ==================== 独立经济（筹码） ====================

  sendEconomy(socket, accountId, extra = {}) {
    if (!socket || !accountId) return;
    this.send(socket, 'ddz_economy', {
      success: true,
      wallet: this.economy.getSnapshot(accountId),
      ...extra,
    });
  }

  async handleEconomyRequest(socket) {
    const user = this.resolveAccount(socket);
    if (!user) return;
    await this.economy.preload(user.accountId);
    this.sendEconomy(socket, user.accountId);
  }

  async handleEconomyClaim(socket) {
    const user = this.resolveAccount(socket);
    if (!user) return;
    const result = await this.economy.claimDaily(user.accountId);
    this.send(socket, 'ddz_economy', {
      success: !!result.success,
      message: result.message || '',
      amount: result.amount || 0,
      wallet: result.wallet || this.economy.getSnapshot(user.accountId),
    });
  }

  touchTurn(room) {
    if (!room) return;
    room.lastActionAt = Date.now();
    if (room.phase === 'ended') {
      room.turnDeadline = 0;
      return;
    }
    room.turnDeadline = Date.now() + (room.phase === 'bid' ? BID_TIMEOUT : PLAY_TIMEOUT);
  }

  isAutoSeat(seat) {
    return !!seat && (seat.isAI || seat.offline || seat.trustee);
  }

  tick() {
    for (const room of [...this.rooms.values()]) {
      this.checkTurnTimeout(room);
    }
    if (!this.queue.length) return;
    const oldest = this.queue[0];
    if (Date.now() - oldest.joinedAt >= AI_FILL_DELAY) {
      const humans = this.queue.splice(0, Math.min(3, this.queue.length));
      const room = this.createRoom(humans);
      this.broadcastQueue();
      this.startRoom(room);
      return;
    }
    this.tryStartRoom();
  }

  /** 真人回合超时：叫分自动不叫，出牌能过则过，否则打最小单张 */
  checkTurnTimeout(room) {
    if (!room || room.phase === 'ended' || !room.turnDeadline) return;
    if (Date.now() < room.turnDeadline) return;
    const seat = room.seats[room.currentSeat];
    if (!seat) return;
    if (this.isAutoSeat(seat)) {
      // AI / 离线 / 托管由 scheduleAI 负责，这里只做卡死兜底
      this.aiAct(room);
      return;
    }
    if (room.phase === 'bid') {
      this.applyBid(room, room.currentSeat, 0);
    } else if (room.phase === 'play') {
      const canPass = room.lastPlay && room.lastPlay.seat !== room.currentSeat;
      if (canPass) {
        this.applyPass(room, room.currentSeat);
      } else {
        const hand = sortDesc(room.hands[room.currentSeat]);
        const card = hand[hand.length - 1];
        this.applyPlay(room, room.currentSeat, [card], classify([card]));
      }
    }
    this.emitState(room);
    this.scheduleAI(room);
  }

  tryStartRoom() {
    while (this.queue.length >= 3) {
      const humans = this.queue.splice(0, 3);
      const room = this.createRoom(humans);
      this.broadcastQueue();
      this.startRoom(room);
    }
  }

  createRoom(humans) {
    this.roomSeq += 1;
    const roomId = `ddz_${Date.now().toString(36)}_${this.roomSeq}`;
    const seats = humans.map((h, index) => ({
      accountId: h.accountId,
      nickname: h.nickname || `玩家${index + 1}`,
      isAI: false,
      offline: false,
      trustee: false,
      seat: index,
    }));
    while (seats.length < 3) {
      const index = seats.length;
      seats.push({
        accountId: null,
        nickname: `AI ${AI_NAMES[index % AI_NAMES.length]}`,
        isAI: true,
        difficulty: randomAIDifficulty(),
        offline: false,
        trustee: false,
        seat: index,
      });
    }

    const deck = shuffle(createDeck());
    const hands = [[], [], []];
    for (let i = 0; i < 51; i += 1) hands[i % 3].push(deck[i]);
    const bottom = deck.slice(51, 54);

    const room = {
      id: roomId,
      seats,
      hands: hands.map(sortDesc),
      bottom: sortDesc(bottom),
      phase: 'bid', // bid | play | ended
      landlordSeat: -1,
      currentSeat: Math.floor(Math.random() * 3),
      bids: [],
      highestBid: 0,
      highestBidSeat: -1,
      bidScore: 0,
      multiplier: 1,
      redealCount: 0,
      playedCards: [],
      playCounts: [0, 0, 0],
      playerBombs: [0, 0, 0],
      playerRockets: [0, 0, 0],
      usedTrustee: [false, false, false],
      totalBombs: 0,
      lastAction: null,
      lastPlay: null,
      passCount: 0,
      turnToken: 0,
      winnerSeat: -1,
      landlordWin: false,
      spring: false,
      antiSpring: false,
      createdAt: Date.now(),
      lastActionAt: Date.now(),
      turnDeadline: 0,
    };
    this.touchTurn(room);

    this.rooms.set(roomId, room);
    seats.forEach((s) => {
      if (s.accountId) this.accountRoom.set(s.accountId, roomId);
    });
    return room;
  }

  startRoom(room) {
    room.seats.forEach((seat, index) => {
      if (seat.isAI) return;
      const socket = this.getSocket(seat.accountId);
      if (socket) {
        this.send(socket, 'ddz_match_success', { roomId: room.id, seat: index });
      }
    });
    this.emitState(room);
    this.scheduleAI(room);
    this.logger.info?.('斗地主房间创建', {
      roomId: room.id,
      seats: room.seats.map((s) => (s.isAI ? 'AI' : s.nickname)),
    });
  }

  // ==================== 状态同步 ====================

  async handleStateRequest(socket) {
    const user = this.resolveAccount(socket);
    if (!user) return;
    await this.economy.preload(user.accountId);
    const room = this.getRoomByAccount(user.accountId);
    if (room) {
      const seat = room.seats.findIndex((s) => s.accountId === user.accountId);
      if (seat >= 0) {
        const player = room.seats[seat];
        // 断线重连：恢复在线状态并交还操作权（手动托管则保持托管）
        if (player.offline) {
          player.offline = false;
          room.turnToken += 1;
          this.touchTurn(room);
          this.emitState(room);
          this.scheduleAI(room);
        }
        this.sendSocketState(socket, room, seat);
      } else {
        this.send(socket, 'ddz_no_room', {});
      }
    } else {
      this.send(socket, 'ddz_no_room', {});
    }
  }

  personalState(room, seat) {
    const players = room.seats.map((s, index) => ({
      seat: index,
      name: s.nickname,
      isAI: s.isAI,
      aiDifficulty: s.isAI ? (s.difficulty || 'normal') : null,
      offline: !!s.offline,
      trustee: !!s.trustee,
      cards: room.hands[index].length,
      landlord: index === room.landlordSeat,
      beans: s.isAI ? null : this.economy.getCachedBeans(s.accountId),
    }));
    const yourTurn = room.phase !== 'ended' && room.currentSeat === seat;
    const selfSeat = room.seats[seat];
    return {
      roomId: room.id,
      seat,
      phase: room.phase,
      currentSeat: room.currentSeat,
      landlordSeat: room.landlordSeat,
      hand: sortDesc(room.hands[seat]),
      bottom: room.landlordSeat >= 0 ? room.bottom : null,
      players,
      bids: room.bids.slice(),
      highestBid: room.highestBid,
      bidScore: room.bidScore,
      multiplier: room.multiplier,
      redealCount: room.redealCount,
      spring: !!room.spring,
      antiSpring: !!room.antiSpring,
      playedCards: room.playedCards,
      selfTrustee: !!selfSeat?.trustee,
      lastPlay: room.lastPlay
        ? {
          seat: room.lastPlay.seat,
          playerName: room.seats[room.lastPlay.seat].nickname,
          cards: room.lastPlay.cards,
          type: room.lastPlay.combo.type,
        }
        : null,
      lastAction: room.lastAction ? { ...room.lastAction } : null,
      yourTurn,
      canPass: room.phase === 'play' && !!room.lastPlay && room.lastPlay.seat !== seat,
      hintPlays: yourTurn && room.phase === 'play' ? computeHints(room, seat) : [],
      turnRemainingMs: room.turnDeadline ? Math.max(0, room.turnDeadline - Date.now()) : 0,
      winnerSeat: room.winnerSeat,
      landlordWin: room.landlordWin,
      economy: selfSeat && !selfSeat.isAI ? this.economy.getSnapshot(selfSeat.accountId) : null,
    };
  }

  sendSocketState(socket, room, seat) {
    this.send(socket, 'ddz_state', this.personalState(room, seat));
  }

  emitState(room) {
    room.seats.forEach((s, index) => {
      if (s.isAI) return;
      const socket = this.getSocket(s.accountId);
      if (socket) this.sendSocketState(socket, room, index);
    });
  }

  // ==================== 叫分 / 地主 ====================

  handleBid(socket, data) {
    const user = this.resolveAccount(socket);
    if (!user) return;
    const room = this.getRoomByAccount(user.accountId);
    if (!room) return this.fail(socket, '当前不在对局中');
    const seat = room.seats.findIndex((s) => s.accountId === user.accountId);
    if (room.phase !== 'bid') return this.fail(socket, '现在不能叫地主');
    if (room.currentSeat !== seat) return this.fail(socket, '还没轮到你');

    const raw = data?.score !== undefined ? Number(data.score) : (data?.call ? 1 : 0);
    const score = Number.isInteger(raw) ? raw : -1;
    if (score < 0 || score > 3) return this.fail(socket, '叫分无效');
    if (score > 0 && score <= room.highestBid) {
      return this.fail(socket, `叫分必须高于当前的 ${room.highestBid} 分`);
    }

    this.applyBid(room, seat, score);
    this.emitState(room);
    this.scheduleAI(room);
  }

  applyBid(room, seat, score) {
    const safeScore = Math.max(0, Math.min(3, Number(score) || 0));
    room.bids.push({ seat, score: safeScore });
    room.lastActionAt = Date.now();
    if (safeScore > room.highestBid) {
      room.highestBid = safeScore;
      room.highestBidSeat = seat;
    }

    if (safeScore === 3) {
      this.assignLandlord(room, seat, 3);
      return;
    }
    if (room.bids.length >= 3) {
      if (room.highestBidSeat >= 0) {
        this.assignLandlord(room, room.highestBidSeat, room.highestBid);
      } else {
        this.redealRoom(room);
      }
      return;
    }
    room.currentSeat = nextSeat(seat);
    room.turnToken += 1;
    this.touchTurn(room);
  }

  /** 三家都不叫：重新洗牌发牌；连续流局时兜底指定地主，避免无限循环 */
  redealRoom(room) {
    const deck = shuffle(createDeck());
    const hands = [[], [], []];
    for (let i = 0; i < 51; i += 1) hands[i % 3].push(deck[i]);
    room.hands = hands.map(sortDesc);
    room.bottom = sortDesc(deck.slice(51, 54));
    room.bids = [];
    room.highestBid = 0;
    room.highestBidSeat = -1;
    room.landlordSeat = -1;
    room.bidScore = 0;
    room.multiplier = 1;
    room.playedCards = [];
    room.playCounts = [0, 0, 0];
    room.playerBombs = [0, 0, 0];
    room.playerRockets = [0, 0, 0];
    room.usedTrustee = [false, false, false];
    room.totalBombs = 0;
    room.lastAction = null;
    room.lastPlay = null;
    room.passCount = 0;
    room.redealCount = (room.redealCount || 0) + 1;
    room.turnToken += 1;
    room.lastActionAt = Date.now();

    if (room.redealCount >= 3) {
      const seat = Math.floor(Math.random() * 3);
      this.assignLandlord(room, seat, 1);
      return;
    }
    room.currentSeat = Math.floor(Math.random() * 3);
    this.touchTurn(room);
  }

  assignLandlord(room, seat, bidScore = 1) {
    room.landlordSeat = seat;
    room.bidScore = bidScore;
    room.multiplier = bidScore || 1;
    room.hands[seat] = sortDesc([...room.hands[seat], ...room.bottom]);
    room.phase = 'play';
    room.currentSeat = seat;
    room.lastPlay = null;
    room.lastAction = null;
    room.passCount = 0;
    room.turnToken += 1;
    this.touchTurn(room);
  }

  // ==================== 出牌 ====================

  handlePlay(socket, data) {
    const user = this.resolveAccount(socket);
    if (!user) return;
    const room = this.getRoomByAccount(user.accountId);
    if (!room) return this.fail(socket, '当前不在对局中');
    const seat = room.seats.findIndex((s) => s.accountId === user.accountId);
    if (room.phase !== 'play') return this.fail(socket, '现在不能出牌');
    if (room.currentSeat !== seat) return this.fail(socket, '还没轮到你');

    const ids = Array.isArray(data?.cards) ? data.cards : [];
    if (!ids.length) return this.fail(socket, '请选择要出的牌');
    const unique = new Set(ids);
    if (unique.size !== ids.length) return this.fail(socket, '选牌重复');

    const hand = room.hands[seat];
    const cards = ids.map((id) => hand.find((c) => c.id === id));
    if (cards.some((c) => !c)) return this.fail(socket, '手牌中没有这些牌');

    const combo = classify(cards);
    if (!combo) return this.fail(socket, '牌型不合法');
    if (room.lastPlay && !beats(combo, room.lastPlay.combo)) {
      return this.fail(socket, '管不上上家的牌');
    }

    this.applyPlay(room, seat, cards, combo);
    this.emitState(room);
    this.scheduleAI(room);
  }

  applyPlay(room, seat, cards, combo) {
    const ids = new Set(cards.map((c) => c.id));
    room.hands[seat] = room.hands[seat].filter((c) => !ids.has(c.id));
    room.lastPlay = { seat, cards: sortDesc(cards), combo };
    room.lastAction = { seat, pass: false };
    room.playedCards.push(...cards);
    room.playCounts[seat] = (room.playCounts[seat] || 0) + 1;
    if (combo.type === 'bomb' || combo.type === 'rocket') {
      room.multiplier *= 2;
      room.playerBombs[seat] = (room.playerBombs[seat] || 0) + 1;
      room.totalBombs = (room.totalBombs || 0) + 1;
      if (combo.type === 'rocket') {
        room.playerRockets[seat] = (room.playerRockets[seat] || 0) + 1;
      }
    }
    room.passCount = 0;
    room.lastActionAt = Date.now();

    if (room.hands[seat].length === 0) {
      this.finishRoom(room, seat);
      return;
    }
    room.currentSeat = nextSeat(seat);
    room.turnToken += 1;
    this.touchTurn(room);
  }

  handlePass(socket) {
    const user = this.resolveAccount(socket);
    if (!user) return;
    const room = this.getRoomByAccount(user.accountId);
    if (!room) return this.fail(socket, '当前不在对局中');
    const seat = room.seats.findIndex((s) => s.accountId === user.accountId);
    if (room.phase !== 'play') return this.fail(socket, '现在不能过牌');
    if (room.currentSeat !== seat) return this.fail(socket, '还没轮到你');
    if (!room.lastPlay || room.lastPlay.seat === seat) {
      return this.fail(socket, '你是本轮先手，必须出牌');
    }

    this.applyPass(room, seat);
    this.emitState(room);
    this.scheduleAI(room);
  }

  applyPass(room, seat) {
    room.passCount += 1;
    room.lastAction = { seat, pass: true };
    if (room.passCount >= 2) {
      room.lastPlay = null;
      room.passCount = 0;
    }
    room.currentSeat = nextSeat(seat);
    room.turnToken += 1;
    this.touchTurn(room);
  }

  // ==================== AI ====================

  scheduleAI(room) {
    if (!room || room.phase === 'ended') return;
    const seat = room.seats[room.currentSeat];
    if (!seat || !this.isAutoSeat(seat)) return;
    const token = room.turnToken;
    const difficulty = seat.difficulty || 'normal';
    const factor = difficulty === 'easy' ? 0.8 : difficulty === 'hard' ? 1.15 : 1;
    const base = room.phase === 'bid' ? AI_BID_DELAY : AI_PLAY_DELAY;
    const delay = Math.round(base * factor) + Math.floor(Math.random() * AI_JITTER);
    setTimeout(() => {
      if (room.phase === 'ended' || room.turnToken !== token) return;
      this.aiAct(room);
    }, delay);
  }

  aiAct(room) {
    const seat = room.currentSeat;
    if (room.phase === 'bid') {
      const hand = room.hands[seat];
      let want = aiBidWant(hand, room.highestBid, getSeatDifficulty(room, seat));
      // 前两家都不叫时，最后一家 AI 保底叫 1 分，减少无效流局
      if (want === 0 && room.bids.length === 2 && room.highestBid === 0) want = 1;
      this.applyBid(room, seat, want);
    } else if (room.phase === 'play') {
      const cards = aiChoosePlay(room, seat);
      if (cards) {
        const combo = classify(cards);
        this.applyPlay(room, seat, cards, combo);
      } else {
        this.applyPass(room, seat);
      }
    }
    this.emitState(room);
    this.scheduleAI(room);
  }

  // ==================== 结算 / 房间清理 ====================

  finishRoom(room, winnerSeat) {
    room.phase = 'ended';
    room.winnerSeat = winnerSeat;
    room.landlordWin = winnerSeat === room.landlordSeat;
    room.lastActionAt = Date.now();
    room.turnToken += 1;
    room.turnDeadline = 0;

    const farmers = [0, 1, 2].filter((i) => i !== room.landlordSeat);
    room.spring = room.landlordWin && farmers.every((i) => (room.playCounts[i] || 0) === 0);
    room.antiSpring = !room.landlordWin && (room.playCounts[room.landlordSeat] || 0) <= 1;
    if (room.spring || room.antiSpring) room.multiplier *= 2;

    // 先结算独立经济（筹码），结果随 ddz_game_over 下发给对应真人玩家
    const economyResults = this.economy.settleRoom(room);

    const payload = {
      roomId: room.id,
      winnerSeat,
      winnerName: room.seats[winnerSeat].nickname,
      landlordSeat: room.landlordSeat,
      landlordWin: room.landlordWin,
      multiplier: room.multiplier,
      bidScore: room.bidScore,
      spring: room.spring,
      antiSpring: room.antiSpring,
      bottom: room.bottom,
      hands: room.hands,
      players: room.seats.map((p, index) => ({
        seat: index,
        name: p.nickname,
        isAI: p.isAI,
        aiDifficulty: p.isAI ? (p.difficulty || 'normal') : null,
        landlord: index === room.landlordSeat,
      })),
    };
    room.seats.forEach((s, index) => {
      if (s.isAI) return;
      const socket = this.getSocket(s.accountId);
      if (!socket) return;
      this.send(socket, 'ddz_game_over', {
        ...payload,
        seat: index,
        economy: economyResults[s.accountId] || null,
        economyWallet: this.economy.getSnapshot(s.accountId),
      });
    });
    this.logger.info?.('斗地主对局结束', {
      roomId: room.id,
      winnerSeat,
      landlordWin: room.landlordWin,
    });

    // 落库放到结算广播之后，失败不影响对局本身
    this.persistResult(room).catch((err) => {
      this.logger.warn?.('斗地主对局落库失败', { roomId: room.id, error: err.message });
    });

    const timer = setTimeout(() => this.removeRoom(room), ROOM_KEEP_MS);
    if (timer.unref) timer.unref();
  }

  /**
   * 结算持久化：每个真人座位写一条对局明细到 games 集合，并累计账号 doudizhu 胜负。
   * 同一房间只写一次（room.persisted 去重）。
   */
  async persistResult(room) {
    if (room.persisted) return;
    room.persisted = true;

    const endTime = Date.now();
    const duration = endTime - (room.createdAt || endTime);
    const humans = room.seats
      .map((seat, index) => ({ seat, index }))
      .filter(({ seat }) => !seat.isAI && seat.accountId);

    await Promise.all(humans.map(async ({ seat, index }) => {
      const isLandlord = index === room.landlordSeat;
      const win = isLandlord === room.landlordWin;

      const record = {
        gameId: `ddz_${room.id}_${seat.accountId}`,
        gameType: 'doudizhu',
        mode: 'ddz',
        gameMode: 'ddz',
        roomId: room.id,
        player: { id: seat.accountId, accountId: seat.accountId, nickname: seat.nickname },
        players: room.seats.map((s, i) => ({
          id: s.accountId || null,
          accountId: s.accountId || null,
          nickname: s.nickname,
          isAI: !!s.isAI,
          seat: i,
        })),
        landlordSeat: room.landlordSeat,
        winnerSeat: room.winnerSeat,
        winner: room.seats[room.winnerSeat]?.accountId || null,
        landlordWin: room.landlordWin,
        isLandlord,
        win,
        result: win ? 'win' : 'loss',
        bidScore: room.bidScore,
        multiplier: room.multiplier,
        spring: !!room.spring,
        antiSpring: !!room.antiSpring,
        bombsPlayed: room.playerBombs?.[index] || 0,
        startTime: room.createdAt,
        endTime,
        duration,
        savedAt: endTime,
      };

      const bid3 = (room.bids || []).some((b) => b.seat === index && b.score === 3);
      const extra = {
        isLandlord,
        spring: isLandlord && !!room.spring,
        antiSpring: !isLandlord && !!room.antiSpring,
        bombCount: room.playerBombs?.[index] || 0,
        multiplier: room.multiplier || 1,
        rocketCount: room.playerRockets?.[index] || 0,
        bid3,
        bid3Win: bid3 && win,
        fastWin: win && duration <= 2 * 60 * 1000,
        trusteeWin: win && !!room.usedTrustee?.[index],
        cleanWin: win && (room.totalBombs || 0) === 0,
        springed: (isLandlord && !!room.antiSpring) || (!isLandlord && !!room.spring),
        winMultiplier: win ? (room.multiplier || 1) : 0,
      };

      await dataStore.add('games', record);
      if (this.accountManager?.updateGameStats) {
        await this.accountManager.updateGameStats(
          seat.accountId, win ? 'win' : 'loss', 'doudizhu', false, null, duration, extra,
        );
      }
      await this.checkDdzAchievements(seat.accountId, win ? 'win' : 'loss', duration);
    }));
  }

  /** 斗地主结算后检查成就（通用成就 + 斗地主专属成就） */
  async checkDdzAchievements(accountId, result, duration) {
    if (!this.achievementManager?.checkAchievements || !this.accountManager?.getAccount) return;
    try {
      const account = await this.accountManager.getAccount(accountId);
      if (!account) return;
      const games = account.games || {};
      const mapFields = {
        wins: 'gameTypeWins',
        losses: 'gameTypeLosses',
        totalGames: 'gameTypeGames',
        landlordWins: 'gameTypeLandlordWins',
        farmerWins: 'gameTypeFarmerWins',
        springCount: 'gameTypeSprings',
        antiSpringCount: 'gameTypeAntiSprings',
        bombCount: 'gameTypeBombs',
        maxMultiplier: 'gameTypeMaxMultiplier',
        rocketCount: 'gameTypeRockets',
        bid3Count: 'gameTypeBid3',
        bid3WinCount: 'gameTypeBid3Wins',
        fastWinCount: 'gameTypeFastWins',
        trusteeWins: 'gameTypeTrusteeWins',
        cleanWinCount: 'gameTypeCleanWins',
        springedCount: 'gameTypeSpringed',
        maxWinMultiplier: 'gameTypeMaxWinMultiplier',
        maxStreak: 'gameTypeMaxStreaks',
      };
      const stats = {};
      Object.values(mapFields).forEach((bucket) => { stats[bucket] = {}; });
      let bestStreak = 0;
      let bestMaxStreak = 0;
      for (const [key, g] of Object.entries(games)) {
        bestStreak = Math.max(bestStreak, g.streak || 0);
        bestMaxStreak = Math.max(bestMaxStreak, g.maxStreak || 0);
        for (const [field, bucket] of Object.entries(mapFields)) {
          stats[bucket][key] = g[field] || 0;
        }
      }

      let level = account.account?.profile?.level || 1;
      if (account.account?.profile?.exp !== undefined
        && this.accountManager.getExpForLevel && this.accountManager.getMaxLevel) {
        let exp = account.account.profile.exp;
        level = 1;
        while (level < this.accountManager.getMaxLevel() && exp >= this.accountManager.getExpForLevel(level + 1)) {
          exp -= this.accountManager.getExpForLevel(level + 1);
          level += 1;
        }
      }

      const now = new Date();
      const hour = now.getHours();
      const day = now.getDay();
      const durationMs = Number(duration) || 0;
      const stat = account.stats || {};
      const payload = {
        ...stat,
        ...(stat.flags || {}),
        ...(account.account?.activity || {}),
        ...stats,
        games,
        nightGame: hour >= 2 && hour <= 6,
        weekendGame: day === 0 || day === 6,
        level,
        streak: bestStreak,
        maxStreak: bestMaxStreak,
        inGame: true,
        result,
        maxMoves: 9999,
        quickGame: durationMs > 0 && durationMs <= 5 * 60 * 1000,
        slowGame: durationMs >= 15 * 60 * 1000,
        gameDuration: durationMs / 60000,
        allGameTypes: Object.keys(games).filter((k) => (games[k].totalGames || 0) > 0).length >= 3,
        singleGameType: Object.keys(games).filter((k) => (games[k].totalGames || 0) > 0).length === 1
          && (stat.totalGames || 0) > 1,
        wins: stat.totalWins || 0,
        losses: stat.totalLosses || 0,
        draws: stat.totalDraws || 0,
        silentWin: false,
        lonerWin: false,
      };
      const unlocked = await this.achievementManager.checkAchievements(accountId, payload);
      if (unlocked.length > 0) {
        const socket = this.getSocket(accountId);
        if (socket) this.send(socket, 'achievements_unlocked', { achievements: unlocked });
      }
    } catch (err) {
      this.logger.warn?.('斗地主成就检查失败', { accountId, error: err.message });
    }
  }

  removeRoom(room) {
    if (!this.rooms.has(room.id)) return;
    this.rooms.delete(room.id);
    room.seats.forEach((s) => {
      if (s.accountId && this.accountRoom.get(s.accountId) === room.id) {
        this.accountRoom.delete(s.accountId);
      }
    });
  }

  // ==================== 离开 / 断线 / 托管 ====================

  handleSetTrustee(socket, data) {
    const user = this.resolveAccount(socket);
    if (!user) return;
    const room = this.getRoomByAccount(user.accountId);
    if (!room) return this.fail(socket, '当前不在对局中');
    if (room.phase === 'ended') return this.fail(socket, '对局已结束');
    const seat = room.seats.findIndex((s) => s.accountId === user.accountId);
    if (seat < 0) return this.fail(socket, '当前不在对局中');

    const want = data?.trustee !== false;
    room.seats[seat].trustee = want;
    if (want) room.usedTrustee[seat] = true;
    if (room.currentSeat === seat) {
      room.turnToken += 1;
      this.touchTurn(room);
      this.scheduleAI(room);
    }
    this.emitState(room);
  }

  handleLeave(socket) {
    const user = this.resolveAccount(socket);
    if (!user) return;
    this.queue = this.queue.filter((q) => q.accountId !== user.accountId);
    const room = this.getRoomByAccount(user.accountId);
    if (!room) {
      this.send(socket, 'ddz_left', {});
      return;
    }
    if (room.phase === 'ended') {
      // 已结束的房间直接清理解绑，避免「再来一局」时又恢复旧结算
      this.removeRoom(room);
    } else {
      this.replaceWithAI(room, user.accountId);
    }
    this.send(socket, 'ddz_left', {});
  }

  handleSocketClose(socket) {
    const accountId = this.socketAccount.get(socket.id);
    this.socketAccount.delete(socket.id);
    if (!accountId) return;
    this.queue = this.queue.filter((q) => q.accountId !== accountId);

    const room = this.getRoomByAccount(accountId);
    if (room && room.phase !== 'ended') {
      const seatIndex = room.seats.findIndex((s) => s.accountId === accountId);
      if (seatIndex < 0) return;
      const seat = room.seats[seatIndex];
      // 断线不解除座位绑定：保留重连入口，期间由 AI 代打
      seat.offline = true;
      if (room.currentSeat === seatIndex) {
        room.turnToken += 1;
        this.touchTurn(room);
        this.scheduleAI(room);
      }
      this.emitState(room);
    }
  }

  /** 玩家主动离开后由 AI 接管，保证另外两家能继续打完 */
  replaceWithAI(room, accountId) {
    const seat = room.seats.findIndex((s) => s.accountId === accountId);
    if (seat < 0) return;
    if (this.accountRoom.get(accountId) === room.id) {
      this.accountRoom.delete(accountId);
    }
    room.seats[seat] = {
      accountId: null,
      nickname: `${room.seats[seat].nickname}（托管）`,
      isAI: true,
      difficulty: 'normal',
      offline: false,
      trustee: false,
      seat,
    };
    // 如果正好轮到该玩家，立刻交给 AI 行动
    if (room.currentSeat === seat && room.phase !== 'ended') {
      room.turnToken += 1;
      this.touchTurn(room);
      this.scheduleAI(room);
    }
    this.emitState(room);
  }
}

module.exports = {
  DouDiZhuManager,
  createDeck,
  classify,
  beats,
  generatePlays,
  computeHints,
  aiChoosePlay,
  aiBidScore,
};
