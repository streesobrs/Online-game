/**
 * 斗地主（3 人联机 + AI 补位）
 *
 * 与现有棋类大厅的关系：斗地主是 3 人房间制，走独立的 ddz_* 事件，
 * 不经过 GameManager 的 1v1 匹配，因此这里直接用 socket 监听。
 *
 * 流程：
 * 1. 进入页面 → 点「开始匹配」 → ddz_match_request
 * 2. 服务端凑满 3 人立即开局；等待 6 秒仍不足则由 AI 补位
 * 3. 叫分（1~3 分/不叫）→ 出牌/不出 → 一方出完手牌结算
 */
import { viewRoot, el } from '../../utils/dom.js';
import { socket, emit, ensureConnected } from '../../core/socket.js';
import { toast } from '../../components/toast.js';
import { go } from '../../core/router.js';
import { eventBus } from '../../core/eventBus.js';
import { startGameActivity, stopGameActivity } from '../../core/activity.js';
import { createFullscreen } from '../../utils/fullscreen.js';
import { sfx } from '../../core/sfx.js';
import { classify, TYPE_LABEL } from './rules.js';
import { registerGameFeedback } from '../../core/quickFeedback.js';
import { startDouDiZhuTour } from '../../components/onboarding.js';

let activeCleanup = null;

const SORT_KEY = 'ddz_sort_mode';
const SUIT_ORDER = { '♠': 0, '♥': 1, '♣': 2, '♦': 3, '🃏': 4 };
const AI_DIFF_LABEL = { easy: '简单', normal: '普通', hard: '困难' };

const COUNTER_RANKS = [
  { rank: 3, label: '3' }, { rank: 4, label: '4' }, { rank: 5, label: '5' },
  { rank: 6, label: '6' }, { rank: 7, label: '7' }, { rank: 8, label: '8' },
  { rank: 9, label: '9' }, { rank: 10, label: '10' }, { rank: 11, label: 'J' },
  { rank: 12, label: 'Q' }, { rank: 13, label: 'K' }, { rank: 14, label: 'A' },
  { rank: 15, label: '2' }, { rank: 16, label: '小王' }, { rank: 17, label: '大王' },
];

const DDZ_EVENTS = [
  'ddz_queued', 'ddz_cancelled', 'ddz_no_room', 'ddz_match_success', 'ddz_state',
  'ddz_error', 'ddz_game_over', 'ddz_left', 'ddz_economy',
];

function loadSortMode() {
  try {
    return localStorage.getItem(SORT_KEY) === 'suit' ? 'suit' : 'rank';
  } catch (e) {
    return 'rank';
  }
}

function saveSortMode(mode) {
  try {
    localStorage.setItem(SORT_KEY, mode);
  } catch (e) {
    // 本地存储不可用时忽略
  }
}

function sortHandForView(hand, mode) {
  if (mode !== 'suit') return hand;
  return hand.slice().sort((a, b) => {
    const sa = SUIT_ORDER[a.suit] ?? 9;
    const sb = SUIT_ORDER[b.suit] ?? 9;
    return sa - sb || b.rank - a.rank || String(a.id).localeCompare(String(b.id));
  });
}

function cardEl(card, selectable, selected, onClick) {
  const node = el('button', {
    class: `ddz-card ${card.color === 'red' ? 'is-red' : ''} ${card.joker ? 'is-joker' : ''} ${selected ? 'is-selected' : ''}`,
    type: 'button',
    title: card.label,
  });
  node.innerHTML = `<span class="ddz-card-rank">${card.label}</span><span class="ddz-card-suit">${card.suit}</span>`;
  if (selectable) {
    node.addEventListener('click', () => onClick(card.id));
  } else {
    node.disabled = true;
  }
  return node;
}

function backCard() {
  const node = el('span', { class: 'ddz-card-back' });
  return node;
}

function cardText(card) {
  return `${card.label}${card.suit}`;
}

function buildReportText(info) {
  const iAmLandlord = info.seat === info.landlordSeat;
  const iWin = iAmLandlord ? !!info.landlordWin : !info.landlordWin;
  const lines = [
    '🃏 斗地主战报',
    `结果：${iWin ? '胜利 🏆' : '失败 💤'}（我是${iAmLandlord ? '地主' : '农民'}）`,
  ];
  const tags = [`倍数 ×${info.multiplier || 1}`];
  if (info.bidScore) tags.push(`叫分 ${info.bidScore}`);
  if (info.spring) tags.push('春天');
  if (info.antiSpring) tags.push('反春');
  lines.push(tags.join(' · '));
  if (Array.isArray(info.bottom) && info.bottom.length) {
    lines.push(`底牌：${info.bottom.map(cardText).join(' ')}`);
  }
  if (Array.isArray(info.hands) && Array.isArray(info.players)) {
    lines.push('手牌：');
    info.players.forEach((p) => {
      const cards = info.hands[p.seat] || [];
      const mark = p.landlord ? '地主' : '农民';
      const ai = p.isAI && p.aiDifficulty ? ` AI-${AI_DIFF_LABEL[p.aiDifficulty] || ''}` : '';
      lines.push(`- ${p.name}（${mark}${ai}）${cards.length
        ? `剩 ${cards.length} 张：${cards.map(cardText).join(' ')}`
        : '已出完'}`);
    });
  }
  if (info.economy && typeof info.economy.delta === 'number') {
    const e = info.economy;
    const sign = e.delta >= 0 ? '+' : '';
    lines.push(`筹码：${sign}${e.delta}（余额 ${e.beansAfter}，底注 ${e.baseStake} × 倍数 ${e.multiplier}）`);
  }
  if (info.roomId) lines.push(`房间：${info.roomId}`);
  return lines.join('\n');
}

async function copyReport(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (e) {
    // 降级到 execCommand
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch (e) {
    return false;
  }
}

export function renderDouDiZhu(container = viewRoot()) {
  // 同页重新挂载（如路由重复进入）时只释放旧视图，不通知服务端离开，
  // 否则会把刚创建的新房间交给 AI 托管，新页面只能收到 ddz_no_room
  if (typeof activeCleanup === 'function') activeCleanup({ remount: true });
  startGameActivity();

  const wrap = el('section', { class: 'ddz-view' });
  const topbar = el('div', { class: 'ddz-topbar' });
  const backBtn = el('button', { class: 'ddz-back', type: 'button' }, '← 返回大厅');
  const title = el('div', { class: 'ddz-title' }, '🃏 斗地主');
  const tag = el('span', { class: 'ddz-tag' }, '3 人 · 支持 AI 补位');
  const soundBtn = el('button', { class: 'ddz-fs-btn ddz-sound-btn', type: 'button' }, '🔊 音效');
  const counterBtn = el('button', { class: 'ddz-fs-btn ddz-counter-btn', type: 'button' }, '记牌器');
  const fsBtn = el('button', { class: 'ddz-fs-btn', type: 'button' }, '⤢ 全屏');
  const walletBox = el('div', { class: 'ddz-wallet', title: '筹码：斗地主独立货币，底注 10 筹码，不影响站点金币' });
  const walletBeans = el('span', { class: 'ddz-wallet-beans' }, '🪙 --');
  const walletClaimBtn = el('button', { class: 'ddz-wallet-claim', type: 'button' }, '领筹码');
  walletBox.append(walletBeans, walletClaimBtn);
  const topTools = el('div', { class: 'ddz-topbar-tools' });
  const refreshSoundBtn = () => {
    const on = sfx.isEnabled();
    soundBtn.textContent = on ? '🔊 音效' : '🔇 音效';
    soundBtn.classList.toggle('is-active', on);
    soundBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
  };
  refreshSoundBtn();
  soundBtn.addEventListener('click', () => {
    const next = !sfx.isEnabled();
    sfx.setEnabled(next);
    refreshSoundBtn();
    toast.info(next ? '已开启斗地主音效' : '已关闭斗地主音效');
  });
  topTools.append(soundBtn, counterBtn, fsBtn);
  // 斗地主保持竖屏牌桌（手牌纵向更顺手），全屏只做沉浸式铺满，不锁定方向
  const fsCtrl = createFullscreen(wrap, (active) => {
    fsBtn.textContent = active ? '⤢ 退出全屏' : '⤢ 全屏';
    fsBtn.classList.toggle('is-active', active);
  });
  fsBtn.addEventListener('click', () => fsCtrl.toggle());
  topbar.append(backBtn, title, tag, walletBox, topTools);

  const stage = el('div', { class: 'ddz-stage' });
  wrap.append(topbar, stage);
  container.replaceChildren(wrap);
  startDouDiZhuTour();

  const state = {
    view: 'idle', // idle | playing | ended
    table: null,
    selected: new Set(),
    gameOver: null,
    plays: {}, // 每家最近一次出的牌 seat -> lastPlay / { passed: true }
    hintIndex: 0,
    turnSig: '',
    sortMode: loadSortMode(),
    showCounter: false,
    rematching: false,
    rematchQueue: null,
    rematchEarlyPending: false,
    animatedPlays: new Set(),
    actionSig: '',
    turnChimeSig: '',
    deadlineAt: 0,
    actionLog: [],      // 行动流水（叫分/出牌/不出），供快捷反馈调试时间线
    actionLogSig: '',
    bidLogLen: 0,
    economy: null,      // 筹码钱包快照（斗地主独立经济）
  };
  let disposed = false;
  let countdownEl = null;
  let countdownTimer = null;

  const disposeFeedback = registerGameFeedback(() => ({
    gameType: 'doudizhu',
    gameName: '斗地主',
    mode: state.rematching ? 'rematching' : (state.table ? 'playing' : 'idle'),
    view: state.view,
    rematching: state.rematching,
    roomId: state.table?.roomId || state.rematchQueue?.roomId || null,
    selected: [...state.selected].map((c) => (c && typeof c === 'object' ? { id: c.id, rank: c.rank, suit: c.suit } : c)),
    plays: state.plays,
    actions: state.actionLog,
    gameOver: state.gameOver,
    deadlineAt: state.deadlineAt,
    table: state.table,
  }));

  function ensureCountdownTimer() {
    if (countdownTimer) return;
    countdownTimer = setInterval(() => {
      if (!countdownEl || !countdownEl.isConnected) return;
      if (state.view === 'ended' || !state.deadlineAt) {
        countdownEl.textContent = '';
        countdownEl.classList.remove('is-danger');
        return;
      }
      const remain = Math.max(0, state.deadlineAt - Date.now());
      countdownEl.textContent = `${Math.ceil(remain / 1000)}s`;
      countdownEl.classList.toggle('is-danger', remain <= 5000);
    }, 250);
  }

  // ==================== 空闲（未在牌桌上） ====================

  function renderIdle(message) {
    state.view = 'idle';
    state.table = null;
    state.gameOver = null;
    state.plays = {};
    state.selected.clear();
    state.rematching = false;
    state.rematchQueue = null;
    state.rematchEarlyPending = false;
    state.animatedPlays = new Set();
    state.deadlineAt = 0;
    countdownEl = null;
    counterBtn.classList.toggle('is-active', state.showCounter);

    const box = el('div', { class: 'ddz-idle' });
    box.append(el('div', { class: 'ddz-idle-icon' }, '🃏'));
    box.append(el('h2', {}, '斗地主 · 三人对局'));
    box.append(el('p', { class: 'ddz-idle-desc' },
      '54 张牌，叫分抢地主、拿底牌先出，先出完手牌的一方获胜。真人不足 3 人时，等待 6 秒自动补 AI。'));
    const eco = state.economy;
    const ecoLine = eco
      ? `🪙 筹码 ${eco.beans} · 底注 ${eco.baseStake}（× 最终倍数）· 地主输赢 2 倍 · 每日可领 ${eco.dailyBonus} 筹码 · 救济线 ${eco.bankruptLine}（不足自动补到 ${eco.bankruptTarget}）${eco.dailyAvailable ? ' · 今日筹码可领取' : ''}`
      : '🪙 筹码是斗地主独立货币，不影响站点金币；每日可领一次，余额过低自动发放救济补助';
    box.append(el('p', { class: 'ddz-idle-tip ddz-idle-economy' }, ecoLine));
    box.append(el('p', { class: 'ddz-idle-tip' }, '匹配在游戏大厅发起，匹配成功后会自动进入牌桌'));
    if (message) box.append(el('p', { class: 'ddz-idle-tip' }, message));
    const back = el('button', { class: 'ddz-btn ddz-btn-primary ddz-start', type: 'button' }, '← 返回游戏大厅');
    back.addEventListener('click', () => go('games'));
    box.append(back);
    stage.replaceChildren(box);
  }

  function renderRematching() {
    state.view = 'idle';
    state.table = null;
    state.gameOver = null;
    state.plays = {};
    state.selected.clear();
    state.deadlineAt = 0;
    countdownEl = null;

    const box = el('div', { class: 'ddz-idle' });
    box.append(el('div', { class: 'ddz-idle-icon' }, '⏳'));
    box.append(el('h2', {}, '正在重新匹配…'));
    const q = state.rematchQueue;
    box.append(el('p', { class: 'ddz-idle-desc' },
      q
        ? `当前队列 ${q.queueSize || 1} 人，你在第 ${q.position || 1} 位；等待 6 秒后自动由 AI 补位。`
        : '等待其他玩家加入，6 秒后自动由 AI 补位。'));

    const actions = el('div', { class: 'ddz-result-actions' });
    if (!q || (q.queueSize || 1) <= 1) {
      const early = el('button', {
        class: 'ddz-btn ddz-btn-primary',
        type: 'button',
        disabled: state.rematchEarlyPending ? 'true' : null,
      }, state.rematchEarlyPending ? '🤖 正在分配 AI 对手…' : '⚡ 提前开始（AI 对手）');
      early.addEventListener('click', () => {
        if (state.rematchEarlyPending) return;
        state.rematchEarlyPending = true;
        renderRematching();
        if (!emit('ddz_start_early')) {
          state.rematchEarlyPending = false;
          renderRematching();
          ensureConnected();
          toast.warn('连接已断开，正在重新连接，请稍后重试');
        }
      });
      actions.append(early);
    }
    const cancel = el('button', { class: 'ddz-btn', type: 'button' }, '取消匹配');
    cancel.addEventListener('click', () => {
      state.rematching = false;
      state.rematchEarlyPending = false;
      emit('ddz_cancel_match');
      renderIdle('已取消匹配');
    });
    actions.append(cancel);
    box.append(actions);
    stage.replaceChildren(box);
  }

  // ==================== 牌桌 ====================

  function seatPanel(player, pos) {
    const panel = el('div', {
      class: `ddz-seat ddz-seat-${pos} ${player.landlord ? 'is-landlord' : ''} ${player.isAI ? 'is-ai' : ''} ${player.offline ? 'is-offline' : ''}`,
    });
    const avatar = el('div', { class: 'ddz-avatar' }, player.isAI ? '🤖' : '👤');
    const aiTag = player.isAI && player.aiDifficulty
      ? `（${AI_DIFF_LABEL[player.aiDifficulty] || '普通'}）`
      : '';
    const name = el('div', { class: 'ddz-seat-name' }, `${player.name}${aiTag}`);
    const stack = el('div', { class: 'ddz-seat-stack' });
    const shown = Math.min(player.cards, 6);
    for (let i = 0; i < shown; i += 1) stack.append(backCard());
    const role = player.landlord ? '👑 地主' : (pos === 'left' ? '上家' : '下家');
    const status = player.offline ? ' · 离线' : (player.trustee ? ' · 托管' : '');
    const count = el('div', { class: 'ddz-seat-count' }, `${role} · ${player.cards} 张${status}`);
    panel.append(avatar, name, stack, count);
    if (!player.isAI && typeof player.beans === 'number') {
      panel.append(el('div', { class: 'ddz-seat-beans' }, `🪙 ${player.beans}`));
    }
    return panel;
  }

  /** 每家的出牌区：贴在自己的座位旁，方便看清是谁出的 */
  function playZone(play, pos) {
    let isNew = false;
    if (play && !play.passed && play.cards && play.cards.length) {
      const key = `${play.seat}:${play.cards.map((c) => c.id).join(',')}`;
      if (!state.animatedPlays.has(key)) {
        state.animatedPlays.add(key);
        isNew = true;
      }
    }
    const zone = el('div', {
      class: `ddz-play-zone ddz-play-zone-${pos} ${isNew ? 'is-new' : ''}`,
    });
    if (!play) return zone;
    if (play.passed) {
      zone.append(el('div', { class: 'ddz-play-label ddz-pass-bubble' },
        `${play.playerName || ''} · 不出`));
      return zone;
    }
    if (!play.cards || !play.cards.length) return zone;
    zone.append(el('div', { class: 'ddz-play-label' },
      `${play.playerName || ''} · ${TYPE_LABEL[play.type] || ''}`));
    const row = el('div', { class: 'ddz-card-row' });
    play.cards.forEach((c) => row.append(cardEl(c, false)));
    zone.append(row);
    return zone;
  }

  function counterPanel(s) {
    const remain = new Map();
    COUNTER_RANKS.forEach(({ rank }) => remain.set(rank, rank >= 16 ? 1 : 4));
    const dec = (cards) => {
      if (!Array.isArray(cards)) return;
      cards.forEach((c) => {
        if (remain.has(c.rank)) remain.set(c.rank, Math.max(0, remain.get(c.rank) - 1));
      });
    };
    dec(s.hand);
    dec(s.playedCards);
    // 底牌对所有人已知；农民手里没有底牌，需扣掉「尚未打出」的底牌（已打出的已在 playedCards 中扣过）
    if (s.landlordSeat >= 0 && s.landlordSeat !== s.seat && s.bottom) {
      const playedIds = new Set((s.playedCards || []).map((c) => c.id));
      dec(s.bottom.filter((c) => !playedIds.has(c.id)));
    }

    const panel = el('div', { class: 'ddz-counter' });
    panel.append(el('div', { class: 'ddz-counter-title' }, '记牌器 · 其余玩家剩余'));
    const grid = el('div', { class: 'ddz-counter-grid' });
    COUNTER_RANKS.forEach(({ rank, label }) => {
      const count = remain.get(rank) || 0;
      grid.append(el('span', {
        class: `ddz-counter-item ${count === 0 ? 'is-zero' : ''}`,
        title: label,
      }, `${label}×${count}`));
    });
    panel.append(grid);
    return panel;
  }

  function renderTable() {
    const s = state.table;
    if (!s) return;
    if (state.view !== 'ended') state.view = 'playing';

    const table = el('div', { class: 'ddz-table' });

    // 对手座位：seat 相对自己左右分布
    const selfSeat = s.seat;
    const others = s.players.filter((p) => p.seat !== selfSeat);
    const rel = (p) => (p.seat - selfSeat + 3) % 3; // 1 = 下家(右), 2 = 上家(左)
    const right = others.find((p) => rel(p) === 1) || others[0];
    const left = others.find((p) => rel(p) === 2) || others[1];

    const leftWrap = el('div', { class: 'ddz-side ddz-side-left' });
    const leftPanel = left ? seatPanel(left, 'left') : null;
    if (leftPanel) leftWrap.append(leftPanel);
    if (left) leftWrap.append(playZone(state.plays[left.seat], 'left'));
    const rightWrap = el('div', { class: 'ddz-side ddz-side-right' });
    const rightPanel = right ? seatPanel(right, 'right') : null;
    if (rightPanel) rightWrap.append(rightPanel);
    if (right) rightWrap.append(playZone(state.plays[right.seat], 'right'));

    const center = el('div', { class: 'ddz-center' });

    // 底牌
    const bottomRow = el('div', { class: 'ddz-bottom-row' });
    bottomRow.append(el('span', { class: 'ddz-bottom-label' }, '底牌'));
    if (s.bottom) {
      s.bottom.forEach((c) => bottomRow.append(cardEl(c, false)));
    } else {
      bottomRow.append(backCard(), backCard(), backCard());
    }
    center.append(bottomRow);

    // 中央提示 + 倒计时
    const statusRow = el('div', { class: 'ddz-status-row' });
    const hint = el('div', { class: 'ddz-hint' });
    if (s.phase === 'bid') {
      hint.textContent = s.yourTurn ? '轮到你叫分' : '等待其他玩家叫分…';
    } else if (s.phase === 'play') {
      if (s.yourTurn) hint.textContent = s.selfTrustee ? '托管中 · AI 代打' : '轮到你出牌';
      else hint.textContent = '等待其他玩家出牌…';
    } else {
      hint.textContent = '对局结束';
    }
    statusRow.append(hint);
    countdownEl = null;
    if (s.phase === 'bid' || s.phase === 'play') {
      countdownEl = el('span', { class: 'ddz-timer' }, '');
      statusRow.append(countdownEl);
    }
    center.append(statusRow);

    if (s.phase === 'play' || s.phase === 'ended') {
      center.append(el('div', { class: 'ddz-multiplier' },
        `叫分 ${s.bidScore || 1} · 倍数 ×${s.multiplier || 1}`));
    }

    if (s.phase === 'bid') {
      const bidInfo = el('div', { class: 'ddz-bid-info' });
      const bids = s.bids || [];
      if (bids.length) {
        bidInfo.textContent = bids
          .map((b) => `${s.players[b.seat]?.name || ''}:${b.score > 0 ? `${b.score}分` : '不叫'}`)
          .join('  ');
      } else if (s.redealCount > 0) {
        bidInfo.textContent = '三家都不叫，已重新发牌';
      }
      center.append(bidInfo);
    }

    // 自己出的牌：贴在自己手牌上方
    center.append(playZone(state.plays[selfSeat], 'self'));

    if (state.showCounter && s.landlordSeat >= 0) {
      center.append(counterPanel(s));
    }

    // 自己区域
    const self = s.players[selfSeat];
    const selfBox = el('div', { class: 'ddz-self' });
    const hand = sortHandForView(s.hand, state.sortMode);
    const selectedCards = s.hand.filter((c) => state.selected.has(c.id));
    const selectedCombo = classify(selectedCards);

    const handRow = el('div', { class: 'ddz-hand' });
    hand.forEach((c) => {
      handRow.append(cardEl(c, true, state.selected.has(c.id), (id) => {
        if (state.view === 'ended') return;
        if (state.selected.has(id)) state.selected.delete(id);
        else state.selected.add(id);
        renderTable();
      }));
    });

    // 操作区
    const locked = !!s.selfTrustee || s.phase === 'ended';
    const actions = el('div', { class: 'ddz-actions' });
    if (s.phase === 'bid') {
      if (s.yourTurn && !locked) {
        const highest = Number(s.highestBid) || 0;
        const noBtn = el('button', { class: 'ddz-btn', type: 'button' }, '不叫');
        noBtn.addEventListener('click', () => {
          state.selected.clear();
          emit('ddz_bid', { score: 0 });
        });
        actions.append(noBtn);
        [1, 2, 3].forEach((score) => {
          const btn = el('button', {
            class: `ddz-btn ${score === 3 ? 'ddz-btn-primary' : ''}`,
            type: 'button',
            disabled: score <= highest ? 'true' : null,
          }, `${score} 分`);
          btn.addEventListener('click', () => emit('ddz_bid', { score }));
          actions.append(btn);
        });
      } else {
        actions.append(el('span', { class: 'ddz-wait' },
          s.selfTrustee ? '托管中，AI 正在代叫…' : '等待其他玩家叫分…'));
      }
    } else if (s.phase === 'play') {
      const hints = s.hintPlays || [];
      const passBtn = el('button', {
        class: 'ddz-btn', type: 'button',
        disabled: (!s.yourTurn || !s.canPass || locked) ? 'true' : null,
      }, '不出');
      passBtn.addEventListener('click', () => {
        emit('ddz_pass');
      });

      const hintBtn = el('button', {
        class: 'ddz-btn', type: 'button',
        disabled: (!s.yourTurn || locked || !hints.length) ? 'true' : null,
      }, '提示');
      hintBtn.addEventListener('click', () => {
        if (!hints.length) {
          toast.info('没有可以管上的牌');
          return;
        }
        if (state.hintIndex >= hints.length) state.hintIndex = 0;
        state.selected = new Set(hints[state.hintIndex]);
        state.hintIndex = (state.hintIndex + 1) % hints.length;
        renderTable();
      });

      const clearBtn = el('button', {
        class: 'ddz-btn', type: 'button',
        disabled: (!state.selected.size) ? 'true' : null,
      }, '清空');
      clearBtn.addEventListener('click', () => {
        state.selected.clear();
        state.hintIndex = 0;
        renderTable();
      });

      const playBtn = el('button', {
        class: 'ddz-btn ddz-btn-primary', type: 'button',
        disabled: (!s.yourTurn || locked || !state.selected.size || !selectedCombo) ? 'true' : null,
      }, '出牌');
      playBtn.addEventListener('click', () => {
        if (!s.yourTurn || locked || !state.selected.size || !selectedCombo) return;
        emit('ddz_play', { cards: [...state.selected] });
      });
      actions.append(passBtn, hintBtn, clearBtn, playBtn);
      if (!s.yourTurn) actions.append(el('span', { class: 'ddz-wait' }, '等待其他玩家…'));
    }

    const selectInfo = el('div', { class: 'ddz-select-info' });
    if (s.phase === 'play') {
      if (state.selected.size) {
        selectInfo.textContent = selectedCombo
          ? `已选 ${state.selected.size} 张 · ${TYPE_LABEL[selectedCombo.type] || ''}`
          : `已选 ${state.selected.size} 张 · 牌型不合法`;
        selectInfo.classList.toggle('is-invalid', !selectedCombo);
      } else {
        selectInfo.textContent = '点击手牌选择，可用「提示」自动选牌';
      }
    }

    const selfHead = el('div', { class: 'ddz-self-head' });
    const me = el('div', { class: 'ddz-me' });
    me.append(el('span', { class: 'ddz-avatar is-me' }, '👤'));
    me.append(el('span', { class: 'ddz-seat-name' },
      `${self && self.landlord ? '👑 ' : ''}${self ? self.name : '我'}`));
    me.append(el('span', { class: 'ddz-seat-count' }, `${s.hand.length} 张`));
    if (s.selfTrustee) me.append(el('span', { class: 'ddz-badge' }, '托管中'));
    selfHead.append(me);

    const selfTools = el('div', { class: 'ddz-self-tools' });
    const sortBtn = el('button', { class: 'ddz-mini', type: 'button' },
      `排序：${state.sortMode === 'suit' ? '花色' : '点数'}`);
    sortBtn.addEventListener('click', () => {
      state.sortMode = state.sortMode === 'suit' ? 'rank' : 'suit';
      saveSortMode(state.sortMode);
      renderTable();
    });
    selfTools.append(sortBtn);
    if (s.phase === 'play' || s.phase === 'bid') {
      const trusteeBtn = el('button', {
        class: `ddz-mini ${s.selfTrustee ? 'is-active' : ''}`,
        type: 'button',
      }, s.selfTrustee ? '取消托管' : '托管');
      trusteeBtn.addEventListener('click', () => emit('ddz_set_trustee', { trustee: !s.selfTrustee }));
      selfTools.append(trusteeBtn);
    }
    selfHead.append(selfTools);

    selfBox.append(selfHead, actions, selectInfo, handRow);

    table.append(leftWrap, center, rightWrap, selfBox);
    stage.replaceChildren(table);

    // 高亮当前行动玩家
    const turnSeat = s.currentSeat;
    if (turnSeat === selfSeat) selfBox.classList.add('is-turn');
    else if (left && left.seat === turnSeat && leftPanel) leftPanel.classList.add('is-turn');
    else if (right && right.seat === turnSeat && rightPanel) rightPanel.classList.add('is-turn');

    // 结算覆盖层
    if (s.phase === 'ended' && s.winnerSeat >= 0 && state.view !== 'ended') {
      showResult({
        winnerSeat: s.winnerSeat,
        winnerName: s.players[s.winnerSeat]?.name || '',
        landlordSeat: s.landlordSeat,
        landlordWin: s.landlordWin,
        seat: selfSeat,
        multiplier: s.multiplier,
        bidScore: s.bidScore,
        spring: s.spring,
        antiSpring: s.antiSpring,
        players: s.players,
      });
    }
  }

  /** 根据状态同步桌面上每家的最新出牌/不出气泡（含结算后的最终状态） */
  function applyPlaysFromState(payload) {
    if (payload.phase === 'bid') {
      state.plays = {};
      return;
    }
    if (payload.phase !== 'play' && payload.phase !== 'ended') return;
    if (!payload.lastPlay) {
      state.plays = {};
    } else {
      state.plays[payload.lastPlay.seat] = payload.lastPlay;
    }
    if (payload.lastAction) {
      const actionSeat = payload.lastAction.seat;
      if (payload.lastAction.pass) {
        if (!payload.lastPlay || payload.lastPlay.seat !== actionSeat) {
          state.plays[actionSeat] = {
            passed: true,
            seat: actionSeat,
            playerName: payload.players?.[actionSeat]?.name || '',
          };
        }
      } else {
        Object.keys(state.plays).forEach((k) => {
          if (state.plays[k] && state.plays[k].passed) delete state.plays[k];
        });
      }
    }
  }

  // ==================== 结算 ====================

  function buildResultBox(info) {
    const iAmLandlord = info.seat === info.landlordSeat;
    const iWin = iAmLandlord ? !!info.landlordWin : !info.landlordWin;
    const box = el('div', { class: `ddz-result ddz-result--inline ${iWin ? 'is-win' : 'is-lose'}` });
    box.append(el('div', { class: 'ddz-result-icon' }, iWin ? '🏆' : '💤'));
    box.append(el('h2', {}, iWin ? '你赢了' : '你输了'));
    box.append(el('p', {}, info.landlordWin ? '地主先出完了手牌' : '农民方先出完了手牌'));

    const detail = el('div', { class: 'ddz-result-detail' });
    const tags = [`倍数 ×${info.multiplier || 1}`];
    if (info.bidScore) tags.push(`叫分 ${info.bidScore}`);
    if (info.spring) tags.push('春天');
    if (info.antiSpring) tags.push('反春');
    detail.append(el('div', { class: 'ddz-result-tags' }, tags.join(' · ')));

    if (info.economy && typeof info.economy.delta === 'number') {
      const e = info.economy;
      const sign = e.delta >= 0 ? '+' : '';
      detail.append(el('div', {
        class: `ddz-result-economy ${e.delta >= 0 ? 'is-gain' : 'is-loss'}`,
      }, `🪙 筹码 ${sign}${e.delta} · 余额 ${e.beansAfter}（${e.baseStake}底注 × ${e.multiplier}倍${e.capped ? '，倍数已封顶' : ''}）`));
    }

    const renderCardList = (cards) => {
      const row = el('span', { class: 'ddz-result-cards' });
      if (!cards || !cards.length) {
        row.append(el('span', { class: 'ddz-result-empty' }, '已出完'));
        return row;
      }
      cards.forEach((c) => row.append(el('span', {
        class: `ddz-result-card ${c.color === 'red' ? 'is-red' : ''}`,
      }, cardText(c))));
      return row;
    };

    // 最后一手：结算面板里也明确展示赢家打出的牌，避免被面板遮挡后看不到
    const winningPlay = info.winnerSeat >= 0 ? state.plays?.[info.winnerSeat] : null;
    if (winningPlay && !winningPlay.passed && winningPlay.cards && winningPlay.cards.length) {
      const lastRow = el('div', { class: 'ddz-result-row' });
      lastRow.append(el('span', { class: 'ddz-result-row-label' }, '最后一手'));
      lastRow.append(renderCardList(winningPlay.cards));
      detail.append(lastRow);
    }

    if (Array.isArray(info.bottom) && info.bottom.length) {
      const bottomRow = el('div', { class: 'ddz-result-row' });
      bottomRow.append(el('span', { class: 'ddz-result-row-label' }, '底牌'));
      bottomRow.append(renderCardList(info.bottom));
      detail.append(bottomRow);
    }

    if (Array.isArray(info.hands) && Array.isArray(info.players)) {
      const handsBox = el('div', { class: 'ddz-result-hands' });
      info.players.forEach((p) => {
        const row = el('div', { class: 'ddz-result-row' });
        row.append(el('span', { class: 'ddz-result-row-label' },
          `${p.landlord ? '👑 ' : ''}${p.name}${p.seat === info.seat ? '（我）' : ''}`));
        row.append(renderCardList(info.hands[p.seat]));
        handsBox.append(row);
      });
      detail.append(handsBox);
    }
    box.append(detail);

    const again = el('button', { class: 'ddz-btn ddz-btn-primary', type: 'button' }, '再来一局');
    again.addEventListener('click', () => startRematch());

    const reportBtn = el('button', { class: 'ddz-btn', type: 'button' }, '📋 复制战报');
    reportBtn.addEventListener('click', async () => {
      const ok = await copyReport(buildReportText(info));
      if (ok) toast.success('战报已复制，可粘贴分享');
      else toast.warn('复制失败，请手动截图');
    });

    const shareBtn = el('button', { class: 'ddz-btn', type: 'button' }, '🔗 分享');
    shareBtn.addEventListener('click', async () => {
      const text = buildReportText(info);
      if (navigator.share) {
        try {
          await navigator.share({ title: '斗地主战报', text });
          return;
        } catch (e) {
          if (e && e.name === 'AbortError') return;
        }
      }
      const ok = await copyReport(text);
      if (ok) toast.success('战报已复制，可粘贴分享');
      else toast.warn('当前环境不支持分享');
    });

    const back = el('button', { class: 'ddz-btn', type: 'button' }, '返回大厅');
    back.addEventListener('click', () => {
      emit('ddz_leave');
      go('games');
    });
    box.append(el('div', { class: 'ddz-result-actions' }));
    box.lastChild.append(again, reportBtn, shareBtn, back);
    return box;
  }

  /** 结算直接显示在牌桌中央区域内，保留左右座位和自己的手牌可见 */
  function mountResultBox(box) {
    const centerHost = stage.querySelector('.ddz-center');
    if (centerHost) {
      centerHost.replaceChildren(box);
      centerHost.classList.add('is-result');
    } else {
      const overlay = el('div', { class: 'ddz-overlay' });
      overlay.append(box);
      stage.append(overlay);
    }
  }

  function refreshResult() {
    if (!state.gameOver) return;
    mountResultBox(buildResultBox(state.gameOver));
  }

  function showResult(info) {
    if (state.view === 'ended') {
      // 已有结算：用更完整的数据刷新结算面板
      state.gameOver = { ...state.gameOver, ...info };
      refreshResult();
      return;
    }
    state.view = 'ended';
    state.gameOver = info;
    state.deadlineAt = 0;
    if (countdownEl) {
      countdownEl.textContent = '';
      countdownEl.classList.remove('is-danger');
    }
    const iAmLandlord = info.seat === info.landlordSeat;
    const iWin = iAmLandlord ? !!info.landlordWin : !info.landlordWin;
    sfx.play(iWin ? 'ddzWin' : 'ddzLose');
    refreshResult();
  }

  function startRematch() {
    state.rematching = true;
    state.rematchQueue = null;
    emit('ddz_leave');
    renderRematching();
    emit('ddz_match_request');
  }

  // ==================== socket 事件 ====================

  const handlers = {
    ddz_queued: (info) => {
      if (!state.rematching) return;
      state.rematchQueue = info || {};
      renderRematching();
    },
    ddz_cancelled: () => {
      if (!state.rematching) return;
      state.rematching = false;
      state.rematchQueue = null;
      state.rematchEarlyPending = false;
      renderIdle('已取消匹配');
    },
    ddz_match_success: (info) => {
      state.rematching = false;
      state.rematchQueue = null;
      state.rematchEarlyPending = false;
      toast.success('匹配成功，准备开始！');
      state.selected.clear();
      state.plays = {};
      state.hintIndex = 0;
      state.turnSig = '';
      if (info && info.roomId) emit('ddz_state_request');
    },
    ddz_economy: (payload) => {
      if (!payload) return;
      if (payload.wallet) applyWallet(payload.wallet);
      if (payload.message) {
        if (payload.success) toast.success(payload.message);
        else toast.info(payload.message);
      }
    },
    ddz_state: (payload) => {
      if (!payload || !payload.roomId) return;
      if (payload.economy) applyWallet(payload.economy);
      if (payload.phase === 'ended' && state.view === 'ended') {
        // 结算先到、结束状态后到：用最终状态刷新牌桌背景，再把结算面板挂回中央
        if (!state.endedStateSynced && state.table && state.table.roomId === payload.roomId) {
          state.endedStateSynced = true;
          applyPlaysFromState(payload);
          state.table = payload;
          renderTable();
          refreshResult();
        }
        return;
      }
      const isNewRoom = !state.table || state.table.roomId !== payload.roomId;
      if (isNewRoom) {
        state.selected.clear();
        state.plays = {};
        state.gameOver = null;
        state.endedStateSynced = false;
        state.view = 'playing';
        state.hintIndex = 0;
        state.turnSig = '';
        state.rematching = false;
        state.rematchQueue = null;
        state.rematchEarlyPending = false;
        state.animatedPlays = new Set();
        state.actionLog = [];
        state.actionLogSig = '';
        state.bidLogLen = 0;
      }
      applyPlaysFromState(payload);
      // 记录行动流水（叫分 / 出牌 / 不出），供快捷反馈调试时间线使用
      if (Array.isArray(payload.bids) && payload.bids.length > state.bidLogLen) {
        payload.bids.slice(state.bidLogLen).forEach((bid) => {
          state.actionLog.push({ t: Date.now(), phase: 'bid', seat: bid?.seat ?? null, bid });
        });
        state.bidLogLen = payload.bids.length;
        if (state.actionLog.length > 120) state.actionLog.splice(0, state.actionLog.length - 120);
      }
      if (payload.lastAction) {
        const actSig = `${payload.roomId}:${payload.phase}:${payload.lastAction.seat}:${payload.lastAction.pass ? 'p' : 'l'}:${(payload.lastPlay?.cards || []).map((c) => c.id).join(',')}`;
        if (actSig !== state.actionLogSig) {
          state.actionLogSig = actSig;
          const passed = !!payload.lastAction.pass;
          state.actionLog.push({
            t: Date.now(),
            phase: payload.phase,
            seat: payload.lastAction.seat,
            pass: passed,
            type: passed ? null : (payload.lastPlay?.type || null),
            cards: passed ? [] : (payload.lastPlay?.cards || []).map((c) => ({ id: c.id, rank: c.rank, suit: c.suit, label: c.label || null })),
          });
          if (state.actionLog.length > 120) state.actionLog.shift();
        }
      }
      const sig = `${payload.roomId}|${payload.phase}|${payload.currentSeat}|${(payload.bids || []).length}|${payload.lastPlay?.seat ?? ''}|${(payload.lastPlay?.cards || []).map((c) => c.id).join(',')}`;
      if (sig !== state.turnSig) {
        state.turnSig = sig;
        state.hintIndex = 0;
        if (!payload.yourTurn || payload.lastAction?.seat === payload.seat) {
          state.selected.clear();
        }
      }

      // 出牌/不出/炸弹音效：按动作签名去重，避免选牌重绘或重连补状态时重复播放
      const actionSeat = payload.lastAction?.seat;
      const actionKey = payload.lastAction
        ? `${payload.roomId}:${payload.currentSeat}:${actionSeat}:${payload.lastAction.pass ? 'p' : 'l'}:${(payload.lastPlay?.cards || []).map((c) => c.id).join(',')}`
        : '';
      if (payload.phase === 'play' && payload.lastAction && actionKey !== state.actionSig) {
        state.actionSig = actionKey;
        if (payload.lastAction.pass) {
          sfx.play('ddzPass');
        } else if (payload.lastPlay && (payload.lastPlay.type === 'bomb' || payload.lastPlay.type === 'rocket')) {
          sfx.play('ddzBomb');
        } else {
          sfx.play('ddzPlay');
        }
      }
      const turnKey = `${payload.roomId}:${payload.phase}:${payload.currentSeat}:${(payload.bids || []).length}:${payload.redealCount || 0}:${(payload.lastPlay?.cards || []).map((c) => c.id).join(',')}`;
      if (payload.yourTurn && !payload.selfTrustee && turnKey !== state.turnChimeSig) {
        state.turnChimeSig = turnKey;
        if (payload.phase === 'play' || payload.phase === 'bid') sfx.play('ddzTurn');
      }

      state.deadlineAt = payload.turnRemainingMs > 0 ? Date.now() + payload.turnRemainingMs : 0;
      state.table = payload;
      renderTable();
    },
    ddz_no_room: () => {
      if (state.view === 'playing' && !state.rematching) renderIdle('对局已结束');
    },
    ddz_error: (payload) => {
      toast.warn(payload?.message || '操作失败');
      if (state.rematching) {
        // 非致命（例如队列中还有其他玩家，不能提前开始）：留在匹配界面继续等待
        if (payload?.fatal === false) {
          state.rematchEarlyPending = false;
          renderRematching();
          return;
        }
        state.rematching = false;
        state.rematchQueue = null;
        state.rematchEarlyPending = false;
        renderIdle(payload?.message || '匹配失败');
        return;
      }
      if (state.table) emit('ddz_state_request');
    },
    ddz_game_over: (payload) => {
      if (!payload) return;
      if (payload.economyWallet) applyWallet(payload.economyWallet);
      showResult({ ...payload, seat: payload.seat });
    },
    ddz_left: () => {
      // 主动离开，无需额外处理
    },
  };

  DDZ_EVENTS.forEach((evt) => {
    if (handlers[evt]) socket.on(evt, handlers[evt]);
  });

  counterBtn.addEventListener('click', () => {
    state.showCounter = !state.showCounter;
    counterBtn.classList.toggle('is-active', state.showCounter);
    if (state.table) renderTable();
  });

  const offRoute = eventBus.on('route:change', (id) => {
    if (id !== 'doudizhu') cleanup();
  });

  const onReconnect = () => {
    if (state.view === 'playing') emit('ddz_state_request');
    else if (state.rematching) emit('ddz_match_request');
  };
  const offReconnect = eventBus.on('socket:reconnect', onReconnect);
  const offConnect = eventBus.on('socket:connect', onReconnect);

  function cleanup({ remount = false } = {}) {
    if (disposed) return;
    disposed = true;
    disposeFeedback();
    DDZ_EVENTS.forEach((evt) => {
      if (handlers[evt]) socket.off(evt, handlers[evt]);
    });
    offRoute();
    offReconnect();
    offConnect();
    if (countdownTimer) {
      clearInterval(countdownTimer);
      countdownTimer = null;
    }
    countdownEl = null;
    fsCtrl.destroy();
    if (stage.isConnected && wrap.isConnected && container.contains(wrap)) {
      // 仍在牌桌/结算中就直接退出页面：通知服务端离开，由 AI 托管
      if (!remount) {
        if (state.view === 'playing' || state.view === 'ended') emit('ddz_leave');
        else if (state.rematching) emit('ddz_cancel_match');
      }
      container.replaceChildren();
    }
    stopGameActivity();
    if (activeCleanup === cleanup) activeCleanup = null;
  }

  activeCleanup = cleanup;

  backBtn.addEventListener('click', () => {
    if (state.view === 'playing' || state.view === 'ended') emit('ddz_leave');
    else if (state.rematching) emit('ddz_cancel_match');
    go('games');
  });

  function applyWallet(wallet) {
    if (!wallet) return;
    state.economy = wallet;
    walletBeans.textContent = `🪙 ${wallet.beans}`;
    walletClaimBtn.hidden = !wallet.dailyAvailable;
    walletClaimBtn.disabled = !wallet.dailyAvailable;
    if (state.view === 'idle' && !state.rematching) {
      const tip = stage.querySelector('.ddz-idle-economy');
      if (tip) {
        tip.textContent = `🪙 筹码 ${wallet.beans} · 底注 ${wallet.baseStake}（× 最终倍数）· 地主输赢 2 倍 · 每日可领 ${wallet.dailyBonus} 筹码 · 救济线 ${wallet.bankruptLine}（不足自动补到 ${wallet.bankruptTarget}）${wallet.dailyAvailable ? ' · 今日筹码可领取' : ''}`;
      }
    }
  }

  walletClaimBtn.addEventListener('click', () => {
    if (walletClaimBtn.disabled) return;
    if (!emit('ddz_economy_claim')) toast.error('未连接服务器');
  });

  // 页内先询问服务端是否有进行中的房间（刷新/重连恢复）
  ensureCountdownTimer();
  renderIdle();
  emit('ddz_economy_request');
  emit('ddz_state_request');

  return cleanup;
}
