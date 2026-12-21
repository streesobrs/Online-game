/**
 * 游戏内反馈 · 调试面板
 *
 * 按游戏类型渲染可读的调试视图：
 * - 棋盘类：棋盘可视化 + 落子时间线
 * - 斗地主：座位/手牌/最近出牌 + 叫分与出牌时间线
 * - 消消乐：棋盘还原 + 分数/步数
 * - 贪吃蛇/幸存者/火车/每日一题：关键状态卡片 + 行动时间线
 * - 所有游戏统一提供：行动时间线、参数摘要、复制/下载调试包、原始 JSON
 */
import { el } from '../../utils/dom.js';
import { toast } from '../../components/toast.js';

const SUMMARY_FIELDS = [
  ['mode', '模式'], ['difficulty', '难度'], ['gameId', '对局ID'], ['roomId', '房间ID'],
  ['matchId', '对局ID'], ['myColor', '我方'], ['turn', '回合'], ['myTurn', '我方回合'],
  ['gameOver', '已结束'], ['paused', '暂停'], ['finished', '已结束'], ['score', '分数'],
  ['highScore', '最高分'], ['wave', '波次'], ['kills', '击杀'], ['time', '时间(秒)'],
  ['elapsedSec', '已进行(秒)'], ['seat', '座位'], ['phase', '阶段'], ['landlordSeat', '地主座位'],
  ['currentSeat', '当前座位'], ['multiplier', '倍数'], ['speed', '速度(km/h)'], ['notch', '挡位'],
  ['currentStation', '当前站点'], ['seed', '世界种子'], ['screen', '界面'], ['ascension', '进阶'],
  ['floor', '层数'], ['coins', '金币'], ['characterId', '角色'], ['victory', '通关'], ['endReason', '结束原因'],
  ['submitting', '提交中'],
];

const HIDDEN_SUMMARY_KEYS = new Set(['gameType', 'gameName', 'capturedAt', 'route']);

function formatClock(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

function cardLabel(card) {
  if (card == null) return '';
  if (typeof card !== 'object') return String(card);
  if (card.label) return String(card.label);
  const rankMap = { 11: 'J', 12: 'Q', 13: 'K', 14: 'A', 15: '2', 16: '小王', 17: '大王' };
  const rank = card.rank != null ? (rankMap[card.rank] || card.rank) : '';
  return `${card.suit || ''}${rank}`;
}

function sideName(gameType, color) {
  if (gameType === 'chinese-chess') return Number(color) === 1 || color === 'red' ? '红方' : '黑方';
  if (gameType === 'gobang' || gameType === 'go') {
    if (color === 'black' || color === 1) return '黑棋';
    if (color === 'white' || color === 2) return '白棋';
  }
  return color == null ? '' : String(color);
}

const DIR_LABEL = { up: '↑ 上', down: '↓ 下', left: '← 左', right: '→ 右' };

function truncate(text, max = 260) {
  const str = String(text ?? '');
  return str.length > max ? `${str.slice(0, max)}…` : str;
}

function addChip(parent, label, value) {
  parent.append(el('span', { class: 'gf-chip' }, [
    el('span', { class: 'gf-chip__label' }, label),
    el('span', { class: 'gf-chip__value' }, String(value)),
  ]));
}

function renderSummary(ctx) {
  const box = el('div', { class: 'gf-summary' });
  SUMMARY_FIELDS.forEach(([key, label]) => {
    if (!(key in ctx)) return;
    const value = ctx[key];
    if (value == null || typeof value === 'object') return;
    addChip(box, label, value);
  });
  const used = new Set([...SUMMARY_FIELDS.map(([k]) => k), ...HIDDEN_SUMMARY_KEYS]);
  Object.entries(ctx).forEach(([key, value]) => {
    if (used.has(key)) return;
    if (value == null || typeof value === 'object') return;
    addChip(box, key, value);
  });
  return box.children.length ? box : null;
}

/* ==================== 棋盘类 ==================== */

function normalizePieceCell(value, gameType) {
  if (value == null || value === 0 || value === '' || value === '.' || value === '0') {
    return { empty: true };
  }
  if (typeof value === 'object') {
    const text = value.name || value.label || value.char || value.piece || value.type || '?';
    const rawColor = value.color ?? value.side ?? value.camp ?? '';
    let kind = 'black';
    if (rawColor === 'red' || rawColor === 1 || rawColor === 'r' || rawColor === 'RED') kind = 'red';
    else if (rawColor === 'white' || rawColor === 2 || rawColor === 'w' || rawColor === 'WHITE') kind = 'white';
    return { empty: false, text: String(text), kind };
  }
  if (typeof value === 'string') {
    return { empty: false, text: value, kind: gameType === 'chinese-chess' ? 'red' : 'black' };
  }
  // 数值棋盘
  if (gameType === 'chinese-chess') {
    return { empty: false, text: String(value), kind: Number(value) === 1 ? 'red' : 'black' };
  }
  return { empty: false, kind: Number(value) === 1 ? 'black' : 'white' };
}

function renderBoardMatrix(raw, gameType, lastMove) {
  if (!Array.isArray(raw) || !raw.length) return null;
  let matrix = raw;
  if (!Array.isArray(raw[0])) return null;
  const rows = matrix.length;
  const cols = matrix[0]?.length || 0;
  if (!cols) return null;

  const cellPx = gameType === 'chinese-chess' ? 26 : (cols > 16 ? 15 : 18);
  const grid = el('div', {
    class: `gf-board gf-board--${gameType}`,
    style: {
      gridTemplateColumns: `repeat(${cols}, ${cellPx}px)`,
      gridAutoRows: `${cellPx}px`,
    },
  });
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const cell = normalizePieceCell(matrix[r][c], gameType);
      const isLast = lastMove && lastMove.r === r && lastMove.c === c;
      const node = el('div', {
        class: 'gf-board__cell'
          + (cell.empty ? '' : ` gf-board__cell--${cell.kind || 'black'}`)
          + (gameType === 'chinese-chess' && cell.empty ? ' gf-board__cell--chess-empty' : '')
          + (isLast ? ' gf-board__cell--last' : ''),
        title: `(${r + 1}, ${c + 1})`,
      }, cell.empty ? '' : (gameType === 'chinese-chess' ? cell.text : ''));
      grid.append(node);
    }
  }
  return grid;
}

function lastBoardMove(gameType, actions) {
  if (!Array.isArray(actions) || !actions.length) return null;
  for (let i = actions.length - 1; i >= 0; i -= 1) {
    const a = actions[i];
    if (!a || typeof a !== 'object') continue;
    if (gameType === 'chinese-chess' && a.toR != null) return { r: a.toR, c: a.toC };
    if (a.r != null && a.c != null) return { r: a.r, c: a.c };
  }
  return null;
}

function renderBoardGamePanel(ctx, gameType, actions) {
  const rawBoard = ctx.board || (gameType === 'chinese-chess' ? ctx.chessBoard : null) || ctx.gobangBoard;
  const boardNode = renderBoardMatrix(rawBoard, gameType, lastBoardMove(gameType, actions));
  if (!boardNode) return null;
  const box = el('div', { class: 'gf-section' }, [
    el('div', { class: 'gf-section__title' }, [
      '棋盘快照',
      el('span', { class: 'gf-section__hint' }, gameType === 'chinese-chess' ? '上方红方 / 下方黑方（行,列 1 起）' : '坐标从 1 开始'),
    ]),
    boardNode,
  ]);
  if (ctx.koPosition) {
    box.append(el('div', { class: 'gf-note' }, `打劫位置：(${ctx.koPosition.r + 1}, ${ctx.koPosition.c + 1})，禁落子方：${sideName(gameType, ctx.koColor)}`));
  }
  if (ctx.selected) {
    const sel = ctx.selected;
    box.append(el('div', { class: 'gf-note' }, `当前选中：(${(sel.r ?? 0) + 1}, ${(sel.c ?? 0) + 1})`));
  }
  return box;
}

/* ==================== 斗地主 ==================== */

function renderDoudizhuPanel(ctx) {
  const table = ctx.table || {};
  const box = el('div', { class: 'gf-section' });
  const info = el('div', { class: 'gf-summary' });
  addChip(info, '阶段', table.phase || ctx.view || '-');
  if (table.seat != null) addChip(info, '我的座位', table.seat);
  if (table.currentSeat != null) addChip(info, '当前座位', table.currentSeat);
  if (table.landlordSeat != null) addChip(info, '地主座位', table.landlordSeat >= 0 ? table.landlordSeat : '未定');
  if (table.multiplier != null) addChip(info, '倍数', table.multiplier);
  if (ctx.rematching) addChip(info, '重匹配中', '是');
  box.append(el('div', { class: 'gf-section__title' }, '牌桌状态'), info);

  const players = Array.isArray(table.players) ? table.players
    : (Array.isArray(table.seats) ? table.seats : []);
  if (players.length) {
    const rows = players.map((p, idx) => {
      if (!p || typeof p !== 'object') return el('div', { class: 'gf-player-row' }, `座位${idx}: ${String(p)}`);
      const seat = p.seat ?? idx;
      const handCount = Array.isArray(p.hand) ? p.hand.length
        : (p.handCount ?? p.cardCount ?? p.remaining ?? (Array.isArray(p.cards) ? p.cards.length : '-'));
      const tags = [];
      if (seat === table.landlordSeat) tags.push('地主');
      if (p.isAI || p.ai || p.isBot) tags.push('AI');
      if (p.aiDifficulty) tags.push(`AI难度:${p.aiDifficulty}`);
      if (p.trustee || p.selfTrustee || p.autoPlay) tags.push('托管');
      if (seat === table.seat) tags.push('我');
      return el('div', { class: 'gf-player-row' }, [
        el('span', { class: 'gf-player-name' }, `座位${seat} ${p.name || p.nickname || p.accountId || '玩家'}`),
        el('span', { class: 'gf-player-tags' }, tags.join(' · ')),
        el('span', { class: 'gf-player-count' }, `剩 ${handCount} 张`),
      ]);
    });
    box.append(el('div', { class: 'gf-subtitle' }, '玩家座位'), el('div', { class: 'gf-players' }, rows));
  }

  const hand = table.hand || table.myHand || table.cards || (table.seat != null && players[table.seat]?.hand);
  if (Array.isArray(hand) && hand.length) {
    box.append(el('div', { class: 'gf-subtitle' }, `我的手牌（${hand.length} 张）`),
      el('div', { class: 'gf-cards' }, hand.map((c) => el('span', { class: 'gf-card' }, cardLabel(c)))));
  }

  const lastPlay = table.lastPlay;
  if (lastPlay && Array.isArray(lastPlay.cards) && lastPlay.cards.length) {
    box.append(el('div', { class: 'gf-subtitle' }, `最近出牌（座位${lastPlay.seat}${lastPlay.type ? ` · ${lastPlay.type}` : ''}）`),
      el('div', { class: 'gf-cards' }, lastPlay.cards.map((c) => el('span', { class: 'gf-card' }, cardLabel(c)))));
  }

  if (table.bids && Array.isArray(table.bids) && table.bids.length) {
    box.append(el('div', { class: 'gf-note' }, `叫分记录：${table.bids.map((b) => {
      if (b && typeof b === 'object') {
        const score = b.pass ? 0 : (b.score ?? b.bid ?? 0);
        return `座位${b.seat ?? '?'}:${!score ? '不叫' : `${score}分`}`;
      }
      return String(b);
    }).join(' / ')}`));
  }

  const plays = ctx.plays;
  if (plays && typeof plays === 'object') {
    const entries = Object.entries(plays);
    if (entries.length) {
      const lines = entries.map(([seat, p]) => {
        if (!p) return null;
        if (p.passed) return `座位${seat}：不出`;
        const cards = Array.isArray(p.cards) ? p.cards.map(cardLabel).join(' ') : '';
        return `座位${seat}：${cards || p.type || '已出牌'}`;
      }).filter(Boolean);
      if (lines.length) box.append(el('div', { class: 'gf-note' }, `桌面最新出牌：${lines.join('；')}`));
    }
  }

  if (table.bottom && Array.isArray(table.bottom) && table.bottom.length) {
    box.append(el('div', { class: 'gf-note' }, `底牌：${table.bottom.map(cardLabel).join(' ')}`));
  }
  return box;
}

/* ==================== 消消乐 ==================== */

const M3_PALETTE = ['#ef4444', '#3b82f6', '#22c55e', '#eab308', '#a855f7', '#f97316', '#06b6d4', '#ec4899', '#84cc16', '#64748b'];

function renderMatch3Panel(ctx) {
  const snap = ctx.boardSnapshot || null;
  const state = ctx.board || {};
  const box = el('div', { class: 'gf-section' });
  const stats = el('div', { class: 'gf-summary' });
  addChip(stats, '玩法', ctx.mode || '-');
  if (ctx.level && typeof ctx.level === 'object') {
    addChip(stats, '关卡', `第${ctx.level.id}关 ${ctx.level.name || ''}`);
    addChip(stats, '棋盘', `${ctx.level.rows}×${ctx.level.cols}`);
    addChip(stats, '初始步数', ctx.level.moves);
  }
  if (state.score != null) addChip(stats, '分数', state.score);
  if (state.movesLeft != null) addChip(stats, '剩余步数', state.movesLeft);
  if (state.moves != null) addChip(stats, '已走步数', state.moves);
  if (state.maxCascade != null) addChip(stats, '最高连锁', state.maxCascade);
  if (state.cleared != null) addChip(stats, '消除数', state.cleared);
  if (state.colors != null) addChip(stats, '颜色数', state.colors);
  box.append(el('div', { class: 'gf-section__title' }, '对局状态'), stats);

  if (snap && Array.isArray(snap.cells) && snap.cells.length) {
    const cols = ctx.level?.cols || 8;
    const rows = Math.ceil(snap.cells.length / cols);
    const grid = el('div', {
      class: 'gf-m3-board',
      style: { gridTemplateColumns: `repeat(${cols}, 22px)`, gridAutoRows: '22px' },
    });
    snap.cells.forEach((cell, idx) => {
      const colorIdx = cell ? Number(cell.color) || 0 : 0;
      const bg = cell ? M3_PALETTE[Math.abs(colorIdx) % M3_PALETTE.length] : 'transparent';
      const node = el('div', {
        class: 'gf-m3-cell' + (cell?.special ? ' gf-m3-cell--special' : '') + (cell?.blocker ? ' gf-m3-cell--blocker' : '') + (!cell ? ' gf-m3-cell--empty' : ''),
        style: { background: bg },
        title: `(${Math.floor(idx / cols) + 1}, ${(idx % cols) + 1})${cell ? ` 颜色${cell.color ?? '?'}${cell.special ? ` 特殊:${cell.special}` : ''}${cell.blocker ? ' 障碍' : ''}` : ' 空'}`,
      }, cell?.special ? '★' : (cell?.blocker ? '■' : ''));
      grid.append(node);
    });
    box.append(el('div', { class: 'gf-subtitle' }, `棋盘快照（${rows}×${cols}）`), grid);
  }
  if (Array.isArray(ctx.goals) && ctx.goals.length) {
    box.append(el('div', { class: 'gf-note' }, `本层目标：${JSON.stringify(ctx.goals)}`));
  }
  if (Array.isArray(ctx.relics) && ctx.relics.length) {
    box.append(el('div', { class: 'gf-note' }, `遗物：${ctx.relics.join(' / ')}`));
  }
  return box;
}

/* ==================== 贪吃蛇 ==================== */

function renderSnakePanel(ctx) {
  const box = el('div', { class: 'gf-section' });
  const stats = el('div', { class: 'gf-summary' });
  addChip(stats, '模式', ctx.mode || '-');
  addChip(stats, '分数', ctx.score ?? 0);
  if (ctx.opponentScore != null) addChip(stats, '对手分数', ctx.opponentScore);
  if (ctx.gameTimeLeft != null) addChip(stats, '剩余时间(秒)', ctx.gameTimeLeft);
  if (ctx.direction) addChip(stats, '当前方向', DIR_LABEL[ctx.direction] || ctx.direction);
  if (ctx.nextDirection) addChip(stats, '下一方向', DIR_LABEL[ctx.nextDirection] || ctx.nextDirection);
  if (Array.isArray(ctx.snake)) addChip(stats, '蛇长', ctx.snake.length);
  if (Array.isArray(ctx.snake2)) addChip(stats, '对手蛇长', ctx.snake2.length);
  if (Array.isArray(ctx.foods)) addChip(stats, '食物数', ctx.foods.length);
  if (ctx.speed != null) addChip(stats, '速度(ms)', ctx.speed);
  if (ctx.maxLength != null) addChip(stats, '最大长度', ctx.maxLength);
  if (ctx.foodEaten != null) addChip(stats, '吃到食物', ctx.foodEaten);
  if (ctx.running != null) addChip(stats, '进行中', String(ctx.running));
  if (ctx.ended != null) addChip(stats, '已结束', String(ctx.ended));
  if (ctx.gameOver != null) addChip(stats, '游戏结束', String(ctx.gameOver));
  box.append(el('div', { class: 'gf-section__title' }, '蛇状态'), stats);
  return box;
}

/* ==================== 幸存者 ==================== */

function renderSurvivorsPanel(ctx) {
  const box = el('div', { class: 'gf-section' });
  const stats = el('div', { class: 'gf-summary' });
  const p = ctx.player && typeof ctx.player === 'object' ? ctx.player : {};
  addChip(stats, '模式', ctx.mode || '-');
  if (ctx.paused != null) addChip(stats, '暂停', String(ctx.paused));
  if (ctx.time != null) addChip(stats, '存活(秒)', ctx.time);
  if (ctx.wave != null) addChip(stats, '波次', ctx.wave);
  if (ctx.level != null) addChip(stats, '等级', ctx.level);
  if (ctx.kills != null) addChip(stats, '击杀', ctx.kills);
  if (p.hp != null) addChip(stats, '生命', `${Math.round(p.hp)}/${Math.round(p.maxHp ?? p.hp)}`);
  if (ctx.bossKills != null) addChip(stats, 'BOSS击杀', `${ctx.bossKills}/${ctx.bossCount ?? '-'}`);
  if (ctx.xp != null) addChip(stats, '经验', `${ctx.xp}/${ctx.xpNeeded ?? '-'}`);
  if (ctx.enemiesCount != null) addChip(stats, '场上敌人', ctx.enemiesCount);
  if (ctx.fps != null) addChip(stats, 'FPS', ctx.fps);
  box.append(el('div', { class: 'gf-section__title' }, '局内状态'), stats);

  const playerScalars = Object.entries(p).filter(([k, v]) => !['base', 'weapons', 'skills'].includes(k) && v != null && typeof v !== 'object');
  if (playerScalars.length) {
    const playerStats = el('div', { class: 'gf-summary' });
    playerScalars.slice(0, 24).forEach(([k, v]) => addChip(playerStats, k, typeof v === 'number' ? Math.round(v * 100) / 100 : v));
    box.append(el('div', { class: 'gf-subtitle' }, '玩家属性'), playerStats);
  }
  const stacks = ctx.upgradeStacks && typeof ctx.upgradeStacks === 'object' ? Object.entries(ctx.upgradeStacks) : [];
  if (stacks.length) {
    box.append(el('div', { class: 'gf-subtitle' }, '已选强化'),
      el('div', { class: 'gf-note' }, stacks.map(([k, v]) => `${k}×${v}`).join('  ')));
  }
  if (Array.isArray(ctx.recentRecords) && ctx.recentRecords.length) {
    box.append(el('div', { class: 'gf-subtitle' }, `最近录制采样（${ctx.recentRecords.length} 条）`),
      el('pre', { class: 'gf-pre gf-pre--inline' }, truncate(JSON.stringify(ctx.recentRecords, null, 2), 4000)));
  }
  return box;
}

/* ==================== 3D 火车 ==================== */

function renderTrainPanel(ctx) {
  const box = el('div', { class: 'gf-section' });
  const stats = el('div', { class: 'gf-summary' });
  addChip(stats, '模式', ctx.mode === 'auto' ? '自动驾驶' : '手动驾驶');
  addChip(stats, '速度', `${ctx.speed ?? 0} km/h`);
  addChip(stats, '挡位', ctx.notch ?? 0);
  if (ctx.currentStation) addChip(stats, '当前目标站', ctx.currentStation);
  addChip(stats, '里程', ctx.travel ?? 0);
  addChip(stats, '倒车', ctx.reversing ? '是' : '否');
  addChip(stats, '停稳', ctx.isStopped ? '是' : '否');
  if (ctx.autoThrottle != null) addChip(stats, '自动牵引', ctx.autoThrottle);
  if (ctx.trackLength != null) addChip(stats, '轨道长度', ctx.trackLength);
  if (ctx.seed) addChip(stats, '世界种子', ctx.seed);
  if (Array.isArray(ctx.stations)) addChip(stats, '站点', ctx.stations.join(' / '));
  box.append(el('div', { class: 'gf-section__title' }, '驾驶状态'), stats);
  if (ctx.autoInfo) {
    box.append(el('div', { class: 'gf-subtitle' }, '自动驾驶控制器输出'),
      el('pre', { class: 'gf-pre gf-pre--inline' }, truncate(JSON.stringify(ctx.autoInfo, null, 2), 2000)));
  }
  return box;
}

/* ==================== 行动时间线 ==================== */

function normalizeAction(a, index, gameType) {
  if (a == null) return { idx: index + 1, t: '', actor: '', text: String(a) };
  if (typeof a !== 'object') {
    return { idx: index + 1, t: '', actor: '', text: String(a) };
  }
  if (Array.isArray(a)) {
    // 贪吃蛇单机紧凑记录：['init', ts, direction, snake, foodCount, ..., score]
    if (a[0] === 'init' && a[1]) {
      return { idx: index + 1, t: formatClock(a[1]), actor: '开局', text: truncate(JSON.stringify(a), 220) };
    }
    return { idx: index + 1, t: '', actor: '', text: truncate(JSON.stringify(a), 220) };
  }
  // 棋类落子 / 走子
  if (a.seq != null && (a.r != null || a.fromR != null)) {
    const actor = `${a.isSelf ? '我方' : '对方'}${a.color != null ? `(${sideName(gameType, a.color)})` : ''}`;
    let text;
    if (gameType === 'chinese-chess' || a.fromR != null) {
      text = `${a.piece || '棋子'} (${a.fromR + 1},${a.fromC + 1}) → (${a.toR + 1},${a.toC + 1})`;
    } else {
      text = `落子 (${a.r + 1}, ${a.c + 1})`;
    }
    return { idx: a.seq || index + 1, t: formatClock(a.ts), actor, text };
  }
  // 蛇方向输入
  if (a.dir && gameType === 'snake') {
    return { idx: index + 1, t: formatClock(a.t), actor: '方向输入', text: DIR_LABEL[a.dir] || String(a.dir) };
  }
  // 斗地主叫分
  if (a.phase === 'bid') {
    const b = a.bid;
    const score = b && typeof b === 'object' ? (b.pass ? 0 : (b.score ?? b.bid ?? b.value ?? 0)) : b;
    const desc = (!score || score === '0') ? '不叫' : `叫 ${score} 分`;
    return { idx: index + 1, t: formatClock(a.t), actor: a.seat != null ? `座位${a.seat}` : '叫分', text: desc };
  }
  // 斗地主出牌 / 不出
  if (a.pass != null && a.seat != null) {
    const cards = Array.isArray(a.cards) ? a.cards.map(cardLabel).join(' ') : '';
    return {
      idx: index + 1,
      t: formatClock(a.t),
      actor: `座位${a.seat}`,
      text: a.pass ? '不出' : `出牌：${cards}${a.type ? `（${a.type}）` : ''}`,
    };
  }
  // 通用对象
  const text = a.text || a.label || a.description || a.action || a.message || truncate(JSON.stringify(a), 220);
  return {
    idx: index + 1,
    t: formatClock(a.t ?? a.ts ?? a.time),
    actor: a.actor || a.who || (a.seat != null ? `座位${a.seat}` : ''),
    text: String(text),
  };
}

function buildTimeline(ctx, gameType) {
  const source = Array.isArray(ctx.actions) ? ctx.actions
    : (Array.isArray(ctx.moveHistory) ? ctx.moveHistory : []);
  return source.map((a, i) => normalizeAction(a, i, gameType));
}

function renderTimeline(entries) {
  const box = el('div', { class: 'gf-section' });
  const title = el('div', { class: 'gf-section__title' }, [
    '行动时间线',
    el('span', { class: 'gf-section__hint' }, entries.length ? `共 ${entries.length} 步` : ''),
  ]);
  box.append(title);
  if (!entries.length) {
    box.append(el('div', { class: 'gf-empty-note' }, '该反馈没有附带逐步行动记录，以下为状态快照。'));
    return box;
  }
  const list = el('div', { class: 'gf-timeline' });
  entries.forEach((entry) => {
    list.append(el('div', { class: 'gf-timeline__item' }, [
      el('span', { class: 'gf-timeline__idx' }, `#${entry.idx}`),
      el('span', { class: 'gf-timeline__time' }, entry.t || ''),
      entry.actor ? el('span', { class: 'gf-timeline__actor' }, entry.actor) : null,
      el('span', { class: 'gf-timeline__text' }, entry.text),
    ]));
  });
  box.append(list);
  return box;
}

function timelineToText(entries) {
  return entries.map((e) => `#${e.idx}${e.t ? ` [${e.t}]` : ''} ${e.actor ? `${e.actor} ` : ''}${e.text}`).join('\n');
}

/* ==================== 主入口 ==================== */

export function renderGameFeedbackDebug(fb) {
  const ctx = fb.gameContext && typeof fb.gameContext === 'object' ? fb.gameContext : {};
  const gameType = fb.gameType || ctx.gameType || 'unknown';
  const gameName = ctx.gameName || gameType;
  const root = el('div', { class: 'gf-debug' });

  const timelineEntries = buildTimeline(ctx, gameType);
  const exportPayload = {
    exportedAt: new Date().toISOString(),
    feedback: {
      id: fb.id,
      gameType,
      type: fb.type,
      title: fb.title,
      content: fb.content,
      accountId: fb.accountId,
      nickname: fb.nickname,
      status: fb.status,
      note: fb.note || '',
      createdAt: fb.createdAt,
      handledAt: fb.handledAt || null,
    },
    gameContext: fb.gameContext ?? null,
  };
  const exportJson = JSON.stringify(exportPayload, null, 2);

  const copyBtn = el('button', {
    class: 'admin-btn admin-btn--sm',
    type: 'button',
    onClick: async () => {
      try {
        await navigator.clipboard.writeText(exportJson);
        toast.success('调试包已复制');
      } catch {
        toast.warn('复制失败，请展开原始 JSON 手动复制');
      }
    },
  }, '📋 复制调试包');

  const downloadBtn = el('button', {
    class: 'admin-btn admin-btn--sm',
    type: 'button',
    onClick: () => {
      try {
        const blob = new Blob([exportJson], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `game-feedback-${fb.id || Date.now()}.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        toast.success('调试包已开始下载');
      } catch {
        toast.error('下载失败');
      }
    },
  }, '⬇️ 下载调试包');

  const copyTimelineBtn = el('button', {
    class: 'admin-btn admin-btn--sm',
    type: 'button',
    onClick: async () => {
      if (!timelineEntries.length) {
        toast.warn('没有行动时间线可复制');
        return;
      }
      try {
        await navigator.clipboard.writeText(
          `反馈：${fb.title || fb.id}（${gameName}）\n${fb.content || ''}\n\n${timelineToText(timelineEntries)}`,
        );
        toast.success('时间线已复制');
      } catch {
        toast.warn('复制失败');
      }
    },
  }, '📝 复制时间线');

  root.append(el('div', { class: 'gf-toolbar' }, [
    el('span', { class: 'gf-toolbar__label' }, `🎮 ${gameName} 调试面板`),
    el('div', { class: 'gf-toolbar__actions' }, [copyBtn, copyTimelineBtn, downloadBtn]),
  ]));

  // 游戏定制面板
  let customPanel = null;
  if (gameType === 'gobang' || gameType === 'go' || gameType === 'chinese-chess') {
    customPanel = renderBoardGamePanel(ctx, gameType, ctx.actions);
  } else if (gameType === 'doudizhu') {
    customPanel = renderDoudizhuPanel(ctx);
  } else if (gameType === 'match3') {
    customPanel = renderMatch3Panel(ctx);
  } else if (gameType === 'snake') {
    customPanel = renderSnakePanel(ctx);
  } else if (gameType === 'survivors') {
    customPanel = renderSurvivorsPanel(ctx);
  } else if (gameType === 'train3d') {
    customPanel = renderTrainPanel(ctx);
  } else if (gameType === 'puzzle') {
    const puzzleBoard = renderBoardMatrix(ctx.gobangBoard || ctx.chessBoard, ctx.mode === 'chinese-chess' ? 'chinese-chess' : 'gobang', null);
    customPanel = puzzleBoard ? el('div', { class: 'gf-section' }, [
      el('div', { class: 'gf-section__title' }, '残局棋盘'),
      puzzleBoard,
    ]) : null;
  }

  if (customPanel) root.append(customPanel);

  // 通用参数摘要
  const summary = renderSummary(ctx);
  if (summary) {
    root.append(el('div', { class: 'gf-section' }, [
      el('div', { class: 'gf-section__title' }, '关键参数'),
      summary,
    ]));
  }

  // 行动时间线（主视图）
  root.append(renderTimeline(timelineEntries));

  // 原始调试数据
  const rawJson = JSON.stringify(ctx, null, 2) || '{}';
  root.append(el('details', { class: 'gf-raw' }, [
    el('summary', { class: 'gf-raw__summary' }, `原始对局数据（${rawJson.length} 字符，点击展开）`),
    el('pre', { class: 'gf-raw__pre' }, rawJson),
  ]));

  return root;
}
