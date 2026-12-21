/**
 * 斗地主客户端牌型识别（仅用于选牌时实时展示牌型与按钮可用性）。
 * 规则需与服务端 server/modules/DouDiZhuManager.js 的 classify 保持一致。
 */
export const TYPE_LABEL = {
  single: '单张', pair: '对子', triple: '三张', triple1: '三带一', triple2: '三带二',
  four2: '四带二', four2pairs: '四带两对', straight: '顺子', pairs: '连对',
  plane: '飞机', plane1: '飞机带单', plane2: '飞机带对', bomb: '炸弹', rocket: '王炸',
};

export function classify(cards) {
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

  if (n === 6 && distinct >= 2) {
    const four = entries.find((e) => e[1] === 4);
    if (four) {
      const rest = cards.filter((c) => c.rank !== four[0]);
      const rocketWing = rest.length === 2
        && rest.some((c) => c.rank === 16) && rest.some((c) => c.rank === 17);
      if (!rocketWing) return { type: 'four2', len: 6, rank: four[0] };
    }
  }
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
        if (leftover.some((e) => e[0] === 16) && leftover.some((e) => e[0] === 17)) continue;
      }
      return { type: wingMode === 1 ? 'plane1' : 'plane2', len: n, rank: seq[seq.length - 1][0] };
    }
  }

  return null;
}
