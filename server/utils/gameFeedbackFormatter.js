/**
 * 游戏内反馈调试数据的压缩与格式化
 *
 * 目的：让落盘的单条反馈 JSON 更短、更易读，同时不丢调试信息。
 * - 牌对象 { id, rank, suit, label, color, joker } → 紧凑字符串（如 "♣K" / "小王"）
 * - 丢弃只影响前端提示、对调试无意义的 hintPlays
 * - 限制嵌套深度 / 超长字符串
 * - formatCompactJson：短对象/数组单行输出，长结构才换行缩进
 */

const CARD_KEYS = new Set(['id', 'rank', 'suit', 'label', 'color', 'joker']);
const RANK_LABEL = { 11: 'J', 12: 'Q', 13: 'K', 14: 'A', 15: '2', 16: '小王', 17: '大王' };
const MAX_STRING = 4000;
const MAX_DEPTH = 7;

function isCardLike(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (!keys.length) return false;
  if (!keys.every((k) => CARD_KEYS.has(k))) return false;
  return 'rank' in value || 'id' in value || 'label' in value;
}

function cardText(card) {
  if (card == null) return card;
  if (typeof card !== 'object') return card;
  if (card.joker) return card.label || (Number(card.rank) === 17 ? '大王' : '小王');
  const label = card.label != null ? String(card.label) : (RANK_LABEL[card.rank] ?? String(card.rank ?? '?'));
  const suit = card.suit ? String(card.suit) : '';
  // 大小王等 label 自带文字的牌不再拼花色
  if (label === '小王' || label === '大王') return label;
  return `${suit}${label}`;
}

function compactGameContext(input) {
  if (input == null) return null;
  const seen = new WeakSet();

  function walk(value, key, depth) {
    if (value == null) return value;
    if (typeof value === 'string') {
      return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
    }
    if (typeof value !== 'object') return value;

    if (seen.has(value)) return '[循环引用]';
    seen.add(value);

    if (Array.isArray(value)) {
      if (!value.length) return [];
      // 牌数组整体转成紧凑字符串数组
      if (value.every((item) => item == null || typeof item !== 'object' || isCardLike(item))) {
        return value.map((item) => (item && typeof item === 'object' ? cardText(item) : item));
      }
      if (depth >= MAX_DEPTH) return `[数组过长，已省略 ${value.length} 项]`;
      return value.map((item) => walk(item, key, depth + 1));
    }

    if (isCardLike(value)) return cardText(value);

    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      // 前端提示数据体积大且对复盘无意义
      if (k === 'hintPlays') continue;
      if (depth >= MAX_DEPTH) continue;
      const walked = walk(v, k, depth + 1);
      if (walked !== undefined) out[k] = walked;
    }
    return out;
  }

  return walk(input, 'root', 0);
}

/** 短结构单行，长结构才换行缩进 */
function formatCompactJson(value, depth = 0) {
  const pad = '  '.repeat(depth);
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  const inline = JSON.stringify(value);
  if (inline === undefined) return 'null';
  if (inline.length <= 180 || depth >= 5) return inline;

  if (Array.isArray(value)) {
    if (!value.length) return '[]';
    const childPad = '  '.repeat(depth + 1);
    return `[\n${value.map((item) => childPad + formatCompactJson(item, depth + 1)).join(',\n')}\n${pad}]`;
  }

  const entries = Object.entries(value);
  if (!entries.length) return '{}';
  const childPad = '  '.repeat(depth + 1);
  return `{\n${entries.map(([k, v]) => `${childPad}${JSON.stringify(k)}: ${formatCompactJson(v, depth + 1)}`).join(',\n')}\n${pad}}`;
}

module.exports = { compactGameContext, formatCompactJson, cardText, isCardLike };
