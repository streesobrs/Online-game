/**
 * AI 对局控制器（任务 4.4.2）
 * 从 AI 对战入口进入后开始对局：
 * - 玩家始终 color 1（五子棋/围棋黑方、象棋红方）先行
 * - 玩家落子 emit('ai_move') → 服务端先回执（含当前玩家回显），AI 思考后回执落子
 * - 结束：本地检测到胜负主动 emit('ai_game_result')；服务端判定后回发 ai_game_end
 *
 * 协议与 v1 一致（见开发文档附录 A）：
 * - 发起：emit('ai_game_start', {gameType, difficulty})
 * - 落子：gobang/go emit('ai_move', {position:{r,c}})；
 *         chinese-chess emit('ai_move', {position:{fromR,fromC,toR,toC,piece}})
 * - 回执：ai_move_result → {position, color, currentPlayer, board?}（象棋始终带 board）
 * - 结束：emit('ai_game_result', {result, gameType, difficulty, duration})；ai_game_end → {result,...}
 */
import { createBoard, BLACK, WHITE } from '../../games/gobang/board.js';
import { createBoard as createGoBoard } from '../../games/go/board.js';
import { tryPlace as tryPlaceGo } from '../../games/go/rules.js';
import { createChessBoard } from '../../games/chinese-chess/board.js';
import { checkWin } from '../../games/gobang/rules.js';
import { getChessMoves, isValidMove, isCheckmate } from '../../games/chinese-chess/rules.js';
import { requestUndo, requestHint, clearHintMarkers, showHintMarker } from '../../games/board-actions.js';
import { emit } from '../../core/socket.js';
import { eventBus } from '../../core/eventBus.js';
import { el } from '../../utils/dom.js';
import { toast } from '../../components/toast.js';
import { modal } from '../../components/modal.js';
import { go } from '../../core/router.js';
import { sfx } from '../../core/sfx.js';
import { showRules } from '../../games/rules-dialog.js';
import { bindGameKeys } from '../../games/game-keys.js';
import { createMoveLog, exportGameData } from '../../games/move-log.js';
import { registerGameFeedback } from '../../core/quickFeedback.js';
import {
  createInfoTags, createLatencyProbe, createStatsPanel, createPauseController,
} from '../../games/game-hud.js';

let activeBattle = null;

/** 当前是否有进行中的 AI 对局 */
export function isBattleActive() {
  return !!activeBattle;
}

/** 后端象棋棋子类型 → 中文名（红黑双方用字不同：相/象、仕/士、帅/将、兵/卒） */
const CHESS_TYPE_MAP = {
  red: {
    ju: '车', ma: '马', xiang: '相', shi: '仕', shuai: '帅', pao: '炮', bing: '兵',
  },
  black: {
    ju: '车', ma: '马', xiang: '象', shi: '士', jiang: '将', pao: '炮', zu: '卒',
  },
};

/** 后端象棋棋盘（字符串 'r-ju'/'b-jiang'）→ v2 对象格式 {name, color} */
function convertBackendBoardToFrontend(board) {
  if (!board) return null;
  const out = Array.from({ length: 10 }, () => Array(9).fill(null));
  for (let r = 0; r < 10; r++) {
    for (let c = 0; c < 9; c++) {
      const cell = board[r] && board[r][c];
      if (cell && cell !== 0 && typeof cell === 'string') {
        const color = cell.startsWith('r-') ? 'red' : 'black';
        const type = cell.substring(2);
        const name = CHESS_TYPE_MAP[color][type] || type;
        out[r][c] = { name, color };
      }
    }
  }
  return out;
}

const DIFF_LABEL = { easy: '简单', medium: '中等', hard: '困难', evolve: '进化' };

/**
 * 开始 AI 对局
 * @param {HTMLElement} container - 内容容器（#view-root）
 * @param {{ gameType: string, difficulty: 'easy'|'medium'|'hard'|'evolve', snapshot?: Object }} opts
 *        snapshot 为重连快照（战局内刷新后恢复）：提供时不再向服务端创建新对局，
 *        直接用快照重建棋盘与回合状态。
 */
export function startAIBattle(container, { gameType, difficulty, snapshot }) {
  cleanupBattle(); // 清理旧对局

  const me = 1; // 玩家始终 color 1
  let myTurn = true;
  let gameOver = false;
  let resultSent = false;
  let startTime = Date.now();
  let timerHandle = null;
  let selected = null; // 象棋选子
  let myLastMove = null; // 我方最近一步落点（绿色标记）
  let aiLastMove = null; // AI 最近一步落点（红色标记）
  let goKo = null; // 围棋劫点 { r, c, color }：color 为被禁落子方（与服务器同步）
  let goPassCount = 0; // 围棋连续停手次数
  // 阶段 A：暂停 / 记录 / 重做
  let paused = false;
  let lastOwnMove = null;
  let lastUndoMove = null;
  let lastWinnerText = '';

  // ---- 信息栏 ----
  const turnEl = el('span', { class: 'ai-info-tag' });
  const timerEl = el('span', { class: 'ai-info-tag' });
  const diffEl = el('span', { class: 'ai-info-tag' });
  const { moveCountEl, latencyEl } = createInfoTags('ai-info-tag');
  const undoBtn = el('button', { class: 'btn btn-secondary' }, '⏪ 悔棋');
  const hintBtn = el('button', { class: 'btn btn-secondary' }, '💡 提示');
  const passBtn = el('button', { class: 'btn btn-secondary', title: '停一手（双方连续停手后数子终局）' }, '⏭ 停一手');
  const rulesBtn = el('button', { class: 'btn btn-secondary', title: '规则（T）' }, '📜 规则');
  const statsBtn = el('button', { class: 'btn btn-secondary' }, '📈 统计');
  const exportBtn = el('button', { class: 'btn btn-secondary' }, '📤 导出');
  const backBtn = el('button', { class: 'btn btn-secondary' }, '返回AI入口');

  // ---- 阶段 A：落子记录 / 高级统计 ----
  const moveLog = createMoveLog({
    gameType,
    me,
    opponentName: 'AI',
  });
  const statsPanel = createStatsPanel({
    gameType,
    getBoard: () => (board ? board.board : null),
    getEntries: () => moveLog.getEntries(),
  });

  function updateMoveCount() {
    moveCountEl.textContent = `🖐 手数：${moveLog.size()}`;
  }

  function updateTurn() {
    if (gameOver) return;
    turnEl.textContent = myTurn ? '● 你的回合' : '🤖 AI思考中…';
    turnEl.style.color = myTurn ? 'var(--theme-accent, #3b82f6)' : 'inherit';
  }

  function updateTimer() {
    const s = Math.floor((Date.now() - startTime - (pauseCtrl ? pauseCtrl.getPausedMs() : 0)) / 1000);
    timerEl.textContent = `⏱ ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  diffEl.textContent = `🎮 难度：${DIFF_LABEL[difficulty] || difficulty}`;

  // ---- 棋盘 ----
  const boardEl = document.createElement('div');
  let board = null;

  if (gameType === 'gobang') {
    board = createBoard(boardEl, {
      onPlace: (r, c) => {
        if (gameOver || paused) return;
        if (!myTurn) { toast.warn('还没轮到你落子'); sfx.play('error'); return; }
        clearHintMarkers(boardEl); // 落子后清除提示标记
        board.place(r, c, me);
        myTurn = false;
        updateTurn();
        lastOwnMove = { r, c };
        lastUndoMove = null;
        moveLog.add({ color: me, isSelf: true, r, c });
        updateMoveCount();
        statsPanel.refresh();
        sfx.play('place');
        emit('ai_move', { position: { r, c } });
        // 本地即时提示（正式结果以服务端 ai_game_end 为准）
        if (checkWin(board.board, r, c, me)) {
          toast.success('五连！等待结果确认…');
        }
      },
    });
    board.turn = BLACK; // 玩家黑先
  } else if (gameType === 'go') {
    board = createGoBoard(boardEl, {
      onPlace: (r, c) => {
        if (gameOver || paused) return;
        if (!myTurn) { toast.warn('还没轮到你落子'); sfx.play('error'); return; }
        // 本地规则预检：打劫 → tryPlace（占用 / 提子 / 自杀）
        if (goKo && goKo.r === r && goKo.c === c && goKo.color === me) {
          toast.warn('❌ 打劫，不能立即回提'); sfx.play('error'); return;
        }
        const res = tryPlaceGo(board.board, r, c, me);
        if (!res.ok) {
          toast.warn('❌ 此处不能落子（自杀或已有棋子）'); sfx.play('error'); return;
        }
        clearHintMarkers(boardEl); // 落子后清除提示标记
        board.place(r, c, me);
        res.captured.forEach((s) => board.removeStone(s.r, s.c));
        // 简化打劫：单手提一子时被提点对白方禁一手（服务端回执会再次校准）
        goKo = res.captured.length === 1
          ? { r: res.captured[0].r, c: res.captured[0].c, color: 3 - me }
          : null;
        goPassCount = 0;
        myTurn = false;
        updateTurn();
        lastOwnMove = { r, c };
        lastUndoMove = null;
        moveLog.add({ color: me, isSelf: true, r, c });
        updateMoveCount();
        statsPanel.refresh();
        sfx.play(res.captured.length > 0 ? 'capture' : 'place');
        if (res.captured.length > 0) toast.info(`提子 ${res.captured.length} 颗`);
        emit('ai_move', { position: { r, c } });
      },
    });
    board.turn = BLACK;
  } else if (gameType === 'chinese-chess') {
    board = createChessBoard(boardEl, {
      onCellClick: (r, c) => {
        if (gameOver || paused || !myTurn) return;
        const piece = board.get(r, c);
        // 已有选中棋子：尝试走子
        if (selected) {
          if (piece && piece.color === 'red') {
            // 改选己方棋子
            board.select(r, c);
            board.setValidMoves(getChessMoves(board.board, r, c));
            selected = { r, c };
            return;
          }
          if (isValidMove(board.board, selected.r, selected.c, r, c)) {
            const fromR = selected.r, fromC = selected.c;
            const pieceName = board.get(fromR, fromC).name;
            const captured = board.get(r, c);
            clearHintMarkers(boardEl); // 走子后清除提示标记
            board.movePiece(fromR, fromC, r, c);
            myLastMove = { r, c };
            refreshLastMoves();
            board.clearSelection();
            selected = null;
            myTurn = false;
            updateTurn();
            lastOwnMove = { fromR, fromC, toR: r, toC: c };
            lastUndoMove = null;
            moveLog.add({ color: me, isSelf: true, fromR, fromC, toR: r, toC: c, piece: pieceName });
            updateMoveCount();
            statsPanel.refresh();
            sfx.play(captured ? 'capture' : 'place');
            emit('ai_move', {
              position: { fromR, fromC, toR: r, toC: c, piece: pieceName },
            });
            // 本地先判定将死黑方（含困毙）：赢了就主动上报结果，
            // 避免服务端判定或回包异常时「赢了但统计/成就都没更新」
            if (isCheckmate(board.board, 'black')) {
              finishGame('win');
            }
          }
          return;
        }
        // 选中己方红棋
        if (piece && piece.color === 'red') {
          board.select(r, c);
          board.setValidMoves(getChessMoves(board.board, r, c));
          selected = { r, c };
        }
      },
    });
  }

  /** 重绘双方最后一步：AI 红色、我方绿色；服务端重建棋盘后也能恢复 */
  function refreshLastMoves() {
    if (gameType !== 'chinese-chess' || !board) return;
    board.clearLastMoves();
    if (aiLastMove) board.addLastMove(aiLastMove.r, aiLastMove.c);
    if (myLastMove) board.addLastMove(myLastMove.r, myLastMove.c, true);
  }

  const boardContainer = el('div', { class: 'game-board-container' }, [boardEl]);
  const sidePanels = el('div', { class: 'game-side-panels' }, [moveLog.el, statsPanel.el]);

  container.innerHTML = '';
  container.append(
    el('div', { class: 'game-stage game-stage--panels' }, [
      el('div', { class: 'game-status-bar' }, [
        el('div', { class: 'game-status-group' }, [turnEl, diffEl, timerEl, moveCountEl, latencyEl]),
        el('div', { class: 'game-status-spacer' }),
        backBtn,
      ]),
      boardContainer,
      el('div', { class: 'game-tools-bar' }, [
        undoBtn,
        hintBtn,
        ...(gameType === 'go' ? [passBtn] : []),
        rulesBtn,
        statsBtn,
        exportBtn,
      ]),
      sidePanels,
    ])
  );

  // ---- 阶段 A：暂停 / 延迟 / 记录 ----
  const pauseCtrl = createPauseController({
    boardContainer,
    onChange: (v) => {
      paused = v;
      updateTimer();
    },
  });

  const latencyProbe = createLatencyProbe({
    isPaused: () => paused,
    onChange: (ms) => {
      latencyEl.textContent = ms == null ? '📶 --ms' : `📶 ${ms}ms`;
    },
  });
  latencyProbe.start();
  updateMoveCount();
  statsPanel.refresh();

  // 自适应棋盘尺寸 (根据游戏类型动态计算)：以棋盘容器实际可用空间为准
  const fitBoardSize = () => {
    const stage = container.querySelector('.game-stage');
    const boardContainer = container.querySelector('.game-board-container');
    if (!stage || !boardContainer) return;
    const board = boardContainer.querySelector('.gobang-board, .go-board, .chess-board');
    if (!board) return;

    // 清除 board.js 中 fitBoard() 可能设置的 zoom
    board.style.zoom = '';

    const availableWidth = boardContainer.clientWidth || stage.clientWidth || container.clientWidth;
    const availableHeight = boardContainer.clientHeight || stage.clientHeight || container.clientHeight;
    if (availableWidth <= 0) return;

    // 棋盘尺寸公式：
    //   五子棋: 19*cell + cell(两侧半格padding) + 8(边框) = 20*cell + 8
    //   围棋:  21*cell + cell + 8 = 22*cell + 8
    //   象棋:  8*cell + 48 / 9*cell + 48 (padding 40 + border 8)，border-box
    //   （9 列 x 10 个交叉点 = 8 x 9 个格距）
    let cols = 20, rows = 20, padding = 8;
    if (gameType === 'gobang') { cols = 20; rows = 20; padding = 8; }
    else if (gameType === 'go') { cols = 22; rows = 22; padding = 8; }
    else if (gameType === 'chinese-chess') { cols = 8; rows = 9; padding = 48; }

    const cellByWidth = Math.floor((availableWidth - padding) / cols);
    const cellByHeight = Math.floor((availableHeight - padding) / rows);
    let cellSize = Math.min(cellByWidth, cellByHeight);

    cellSize = Math.max(10, Math.min(cellSize, 42));
    board.style.setProperty('--board-cell-size', cellSize + 'px');
    // 显式设置棋盘总尺寸（border-box）
    board.style.width = `calc(${cols} * ${cellSize}px + ${padding}px)`;
    board.style.height = `calc(${rows} * ${cellSize}px + ${padding}px)`;
  };

  // 初始计算 + 双重延迟计算（确保布局完成后再测量）
  fitBoardSize();
  requestAnimationFrame(() => { fitBoardSize(); });
  requestAnimationFrame(() => { requestAnimationFrame(fitBoardSize); });
  window.addEventListener('resize', fitBoardSize);
  const resizeObserver = new ResizeObserver(fitBoardSize);
  const stageEl = container.querySelector('.game-stage');
  if (stageEl) resizeObserver.observe(stageEl);
  const boardContainerEl = container.querySelector('.game-board-container');
  if (boardContainerEl) resizeObserver.observe(boardContainerEl);

  // 恢复后同步最新对局状态（get_current_game 返回服务端实时快照）
  let stateSyncOff = null;
  let stateSyncTimer = null;

  if (snapshot && snapshot.board) {
    // 重连恢复：服务端对局仍在，直接重建棋盘与回合，不再创建新对局
    if (gameType === 'chinese-chess') {
      const layout = convertBackendBoardToFrontend(snapshot.board);
      if (layout) board.init(layout);
    } else {
      board.restore(snapshot.board, snapshot.currentPlayer);
      if (gameType === 'go') {
        goKo = snapshot.ko || null;
        goPassCount = snapshot.goPassCount || 0;
      }
    }
    myTurn = (snapshot.currentPlayer === me);
    updateTurn();
    // 快照可能在重连窗口内过期：主动向服务端确认最新棋盘与回合，用权威状态校正
    syncLatestState();
  } else {
    // 通知服务端开始 AI 对战
    emit('ai_game_start', { gameType, difficulty });
  }

  function syncLatestState() {
    if (stateSyncOff) return; // 已在同步中
    stateSyncOff = eventBus.on('game:currentGame', (data) => {
      if (!data || data.gameType !== gameType) return;
      if (data.board && Array.isArray(data.board)) {
        if (gameType === 'chinese-chess') {
          const layout = convertBackendBoardToFrontend(data.board);
          if (layout) board.init(layout);
        } else {
          board.restore(data.board, data.currentPlayer);
          if (gameType === 'go') {
            goKo = data.ko || null;
            goPassCount = data.goPassCount || 0;
          }
        }
      }
      if (data.currentPlayer) {
        myTurn = data.currentPlayer === me;
        updateTurn();
      }
      if (stateSyncTimer) clearTimeout(stateSyncTimer);
      stateSyncTimer = null;
      if (stateSyncOff) { stateSyncOff(); stateSyncOff = null; }
    });
    emit('get_current_game');
    // 兜底：响应超时则移除监听，避免残留
    stateSyncTimer = setTimeout(() => {
      if (stateSyncOff) { stateSyncOff(); stateSyncOff = null; }
      stateSyncTimer = null;
    }, 3000);
  }

  // ---- socket 事件 ----
  const offs = [];

  // 服务端开局回执（含棋盘，象棋需转换）
  offs.push(eventBus.on('ai:gameStart', (data) => {
    if (data.gameType && data.gameType !== gameType) return;
    if (gameType === 'chinese-chess' && data.board) {
      const layout = convertBackendBoardToFrontend(data.board);
      if (layout) board.init(layout);
      myLastMove = null;
      aiLastMove = null;
    } else if (data.currentPlayer) {
      board.turn = data.currentPlayer;
    }
    myTurn = data.currentPlayer === me;
    updateTurn();
  }));

  // AI 移动结果
  offs.push(eventBus.on('ai:moveResult', (data) => {
    if (gameOver || resultSent) return;
    const { position, color, currentPlayer } = data;

    // 服务端回传错误（如 AI 思考失败）：交还回合并提示
    if (data.error) {
      toast.warn(data.error);
      myTurn = true;
      updateTurn();
      return;
    }

    // 围棋：以服务端权威棋盘为准（含提子），同步劫点与停一手
    if (gameType === 'go') {
      if (Array.isArray(data.board)) {
        board.restore(data.board, currentPlayer, data.pass ? null : position);
      }
      goKo = data.ko || null;
      const isMine = color === me;

      // 停一手（Pass）：玩家或 AI 都可能停手
      if (data.pass) {
        goPassCount += 1;
        moveLog.add({ color, isSelf: isMine, pass: true });
        updateMoveCount();
        if (!isMine) {
          toast.info('🤖 AI 停一手');
          sfx.play('click');
        }
        myTurn = currentPlayer === me;
        updateTurn();
        return;
      }

      // AI 落子
      if (!isMine && position && position.r != null && position.c != null) {
        goPassCount = 0;
        const capCount = Array.isArray(data.captured) ? data.captured.length : 0;
        moveLog.add({ color, isSelf: false, r: position.r, c: position.c });
        updateMoveCount();
        statsPanel.refresh();
        sfx.play(capCount > 0 ? 'capture' : 'place');
        if (capCount > 0) toast.info(`🤖 AI 提子 ${capCount} 颗`);
      } else if (isMine) {
        goPassCount = 0;
      }

      myTurn = currentPlayer === me;
      updateTurn();
      return;
    }

    // 象棋：直接用服务端完整棋盘重建（含自己回显）
    if (gameType === 'chinese-chess' && data.board) {
      const layout = convertBackendBoardToFrontend(data.board);
      if (layout) board.init(layout);
    }

    if (color === me) {
      // 自己的落子回执：只切回合
      if (data.board && gameType === 'chinese-chess') {
        // 已重建棋盘，清除本地选子
        board.clearSelection();
        selected = null;
        // 重建会清掉标记，重新绘制双方轨迹
        refreshLastMoves();
      }
      myTurn = currentPlayer === me;
      updateTurn();
      return;
    }

    // AI 落子
    if (gameType === 'gobang') {
      if (position && position.r != null && position.c != null) {
        board.place(position.r, position.c, color);
        board.turn = BLACK;
        moveLog.add({ color, isSelf: false, r: position.r, c: position.c });
        updateMoveCount();
        statsPanel.refresh();
        sfx.play('place');
      }
    } else if (gameType === 'chinese-chess' && position && position.toR != null) {
      aiLastMove = { r: position.toR, c: position.toC };
      refreshLastMoves();
      board.clearSelection();
      selected = null;
      moveLog.add({
        color: 2,
        isSelf: false,
        fromR: position.fromR,
        fromC: position.fromC,
        toR: position.toR,
        toC: position.toC,
        piece: position.piece || null,
      });
      updateMoveCount();
      statsPanel.refresh();
      sfx.play('place');
      // 本地检测将死（服务端也判定，双保险）
      if (isCheckmate(board.board, 'red')) {
        finishGame('loss');
        return;
      }
    }

    // 本地检测 AI 五连 → 玩家输
    if (gameType === 'gobang' && position && checkWin(board.board, position.r, position.c, color)) {
      finishGame('loss');
      return;
    }

    myTurn = currentPlayer === me;
    updateTurn();
  }));

  // 游戏结束（服务端权威判定）
  offs.push(eventBus.on('ai:gameEnd', (data) => {
    if (gameOver || resultSent) return;
    if (gameType === 'go' && Array.isArray(data.board)) board.restore(data.board);
    const result = data.result === 'win' ? 'win' : data.result === 'draw' ? 'draw' : 'loss';
    finishGame(result, { score: data.score, reason: data.reason });
  }));

  // ---- 阶段 A：对局操作函数（按钮与快捷键共用）----
  // ---- 悔棋（对齐 v1：AI 对局由服务端直接执行悔棋，无需对手确认）----
  function doUndo() {
    sfx.play('click');
    if (gameOver) { toast.warn('游戏已结束，无法悔棋'); return; }
    if (!myTurn) { toast.warn('AI 思考中，暂时无法悔棋'); sfx.play('error'); return; }
    requestUndo(() => {
      emit('undo_request');
      toast.info('⏪ 悔棋请求已发送…');
    });
  }

  /** 重做：重发被撤销的己方着法（服务端无 redo 协议） */
  function doRedo() {
    if (gameOver) { toast.warn('游戏已结束，无法重做'); sfx.play('error'); return; }
    if (!lastUndoMove) { toast.info('暂无可重做的着法'); sfx.play('error'); return; }
    if (!myTurn) { toast.warn('AI 思考中，请稍候'); sfx.play('error'); return; }
    const mv = lastUndoMove;
    lastUndoMove = null;

    if (gameType === 'chinese-chess') {
      const piece = board.get(mv.fromR, mv.fromC);
      if (!piece) { toast.warn('无法重做：起点已无棋子'); return; }
      const target = board.get(mv.toR, mv.toC);
      board.movePiece(mv.fromR, mv.fromC, mv.toR, mv.toC);
      myLastMove = { r: mv.toR, c: mv.toC };
      refreshLastMoves();
      board.clearSelection();
      selected = null;
      myTurn = false;
      updateTurn();
      lastOwnMove = mv;
      moveLog.add({ color: 1, isSelf: true, fromR: mv.fromR, fromC: mv.fromC, toR: mv.toR, toC: mv.toC, piece: piece.name });
      updateMoveCount();
      statsPanel.refresh();
      sfx.play(target ? 'capture' : 'place');
      emit('ai_move', { position: { fromR: mv.fromR, fromC: mv.fromC, toR: mv.toR, toC: mv.toC, piece: piece.name } });
    } else if (gameType === 'go') {
      if (goKo && goKo.r === mv.r && goKo.c === mv.c && goKo.color === me) {
        toast.warn('无法重做：打劫位置暂不能落子'); return;
      }
      const res = tryPlaceGo(board.board, mv.r, mv.c, me);
      if (!res.ok) { toast.warn('无法重做：此处不能落子'); return; }
      board.place(mv.r, mv.c, me);
      res.captured.forEach((s) => board.removeStone(s.r, s.c));
      goKo = res.captured.length === 1
        ? { r: res.captured[0].r, c: res.captured[0].c, color: 3 - me }
        : null;
      goPassCount = 0;
      myTurn = false;
      updateTurn();
      lastOwnMove = { r: mv.r, c: mv.c };
      moveLog.add({ color: me, isSelf: true, r: mv.r, c: mv.c });
      updateMoveCount();
      statsPanel.refresh();
      sfx.play(res.captured.length > 0 ? 'capture' : 'place');
      emit('ai_move', { position: { r: mv.r, c: mv.c } });
    } else {
      if (board.board[mv.r]?.[mv.c] !== 0) { toast.warn('无法重做：该位置已有棋子'); return; }
      board.place(mv.r, mv.c, me);
      myTurn = false;
      updateTurn();
      lastOwnMove = { r: mv.r, c: mv.c };
      moveLog.add({ color: me, isSelf: true, r: mv.r, c: mv.c });
      updateMoveCount();
      statsPanel.refresh();
      sfx.play('place');
      emit('ai_move', { position: { r: mv.r, c: mv.c } });
    }
    toast.success('↪️ 已重做上一步');
  }

  function doResign() {
    sfx.play('click');
    if (gameOver) { toast.warn('游戏已结束'); return; }
    modal.show({
      title: '认输',
      content: '确定要认输吗？',
      confirmText: '认输',
      showCancel: true,
      onConfirm: () => finishGame('loss'),
    });
  }

  function doRestart() {
    sfx.play('click');
    modal.show({
      title: '新对局',
      content: '将结束当前对局并重新开始，确定继续？',
      confirmText: '重新开始',
      showCancel: true,
      onConfirm: () => {
        cleanupBattle();
        startAIBattle(container, { gameType, difficulty });
      },
    });
  }

  function doStats() {
    sfx.play('click');
    const shown = statsPanel.toggle();
    statsBtn.textContent = shown ? '📈 收起统计' : '📈 统计';
    if (shown) statsPanel.refresh();
  }

  function doExport() {
    sfx.play('click');
    const data = exportGameData({
      gameType,
      me,
      opponentId: 'AI',
      entries: moveLog.getEntries(),
      durationSec: (Date.now() - startTime - pauseCtrl.getPausedMs()) / 1000,
      winner: lastWinnerText,
      maxChain: null,
    });
    if (!data) {
      toast.warn('暂无可导出的着法');
      sfx.play('error');
      return;
    }
    toast.success('📤 已导出对局数据');
  }

  function doBack() {
    sfx.play('click');
    if (gameOver) { go('ai-battle'); return; }
    modal.show({
      title: '返回AI对战',
      content: '确定要退出当前对局吗？',
      confirmText: '退出',
      showCancel: true,
      onConfirm: () => {
        emit('return_lobby');
        go('ai-battle');
      },
    });
  }

  /** 围棋：停一手（Pass），双方连续停手后服务端数子终局 */
  function doPass() {
    sfx.play('click');
    if (gameType !== 'go') return;
    if (gameOver) { toast.warn('游戏已结束'); return; }
    if (!myTurn) { toast.warn('AI 思考中，请稍候'); sfx.play('error'); return; }
    modal.show({
      title: '停一手',
      content: '确定停一手吗？双方连续停手后按中国规则数子终局（白贴 7.5 目）。',
      confirmText: '停一手',
      showCancel: true,
      onConfirm: () => {
        myTurn = false;
        updateTurn();
        emit('ai_move', { pass: true });
      },
    });
  }

  undoBtn.addEventListener('click', doUndo);
  passBtn.addEventListener('click', doPass);

  // 悔棋成功：用服务端棋盘恢复（撤销玩家与 AI 各一步）
  offs.push(eventBus.on('game:undoAccepted', (data) => {
    if (data.isAI === false) return; // 只处理 AI 对局的悔棋回执
    if (!data.board) return;
    // 记录被撤销的己方着法，供 Shift+Z 重做（服务端无 redo 协议）
    lastUndoMove = lastOwnMove;
    lastOwnMove = null;
    if (gameType === 'chinese-chess') {
      const layout = convertBackendBoardToFrontend(data.board);
      if (layout) board.init(layout);
      board.clearSelection();
      selected = null;
      // 悔棋后最后一步已不存在，清空双方轨迹
      myLastMove = null;
      aiLastMove = null;
      refreshLastMoves();
    } else {
      board.restore(data.board, data.currentPlayer);
    }
    if (gameType === 'go') {
      // 服务端悔棋后重置劫点与连续停手计数（以服务端棋盘为准）
      goKo = null;
      goPassCount = 0;
    }
    gameOver = false;
    myTurn = true; // 悔棋后轮到玩家
    updateTurn();
    moveLog.clear('棋盘已同步，记录重新开始');
    updateMoveCount();
    statsPanel.refresh();
    sfx.play('click');
    toast.success('✅ 悔棋成功，轮到你了');
  }));

  // ---- 提示（对齐 v1：request_hint → hint_result 高亮推荐位置）----
  hintBtn.addEventListener('click', () => {
    sfx.play('click');
    if (gameOver) { toast.warn('游戏已结束'); return; }
    if (!myTurn) { toast.warn('AI 思考中，暂时无法提示'); sfx.play('error'); return; }
    requestHint(() => {
      emit('request_hint');
      toast.info('💡 正在计算最佳位置...');
    });
  });

  // 提示结果：高亮推荐位置（gobang/go 落子点 / 象棋起点+目标）
  offs.push(eventBus.on('game:hintResult', (data) => {
    if (data.gameType && data.gameType !== gameType) return;
    showHintMarker(boardEl, data.move);
    toast.info(data.reason || '💡 建议位置');
  }));

  // 提示次数不足
  offs.push(eventBus.on('game:hintDeduct', (data) => {
    if (data && data.success === false && data.message) toast.warn(data.message);
  }));

  // ---- 结束流程 ----
  function finishGame(result, meta = {}) {
    if (gameOver) return;
    gameOver = true;
    resultSent = true;
    if (timerHandle) clearInterval(timerHandle);
    updateTurn();
    lastWinnerText = result === 'win' ? 'me' : result === 'draw' ? 'draw' : 'opponent';
    moveLog.setWinner(lastWinnerText);
    statsPanel.setWinner(lastWinnerText);
    sfx.play(result === 'win' ? 'win' : result === 'draw' ? 'click' : 'error');
    turnEl.textContent = result === 'win' ? '🎉 胜利' : result === 'draw' ? '🤝 和棋' : '😢 失败';

    // 上报结果（服务端 endAIGame 有 finished 幂等保护，重复发送安全）
    emit('ai_game_result', {
      result,
      gameType,
      difficulty,
      duration: Date.now() - startTime,
    });

    const msg = result === 'win' ? '🎉 你战胜了AI！' : result === 'draw' ? '🤝 和棋！' : '😢 你输给了AI！';
    let content = msg;
    if (meta && meta.score) {
      const s = meta.score;
      const winnerText = s.winner === 'black'
        ? `黑胜 ${s.diff} 子`
        : s.winner === 'white' ? `白胜 ${s.diff} 子` : '和棋';
      content = el('div', {}, [
        el('div', {}, msg),
        el('div', { style: 'margin-top:10px;font-size:13px;line-height:1.8;' }, [
          el('div', {}, '⚫ 黑（你）'),
          el('div', {}, `子数 ${s.blackStones} + 空 ${s.black - s.blackStones} = ${s.black} 子`),
          el('div', { style: 'margin-top:4px;' }, '⚪ 白（AI）'),
          el('div', {}, `子数 ${s.whiteStones} + 空 ${Math.round((s.white - s.komi - s.whiteStones) * 100) / 100} + 贴目 ${s.komi} = ${s.white} 子`),
          el('div', { style: 'margin-top:8px;font-weight:600;' }, `中国规则数子：${winnerText}`),
        ]),
      ]);
    }
    modal.show({
      title: '游戏结束',
      content,
      confirmText: '返回AI对战',
      showCancel: false,
      onConfirm: () => {
        emit('return_lobby'); // 释放服务端 playing 状态
        go('ai-battle');
      },
    });
  }

  // 返回按钮 + 阶段 A 工具栏 / 快捷键
  rulesBtn.addEventListener('click', () => showRules(gameType));
  statsBtn.addEventListener('click', doStats);
  exportBtn.addEventListener('click', doExport);
  backBtn.addEventListener('click', doBack);

  const gameKeys = bindGameKeys({
    isPaused: () => paused,
    setPaused: (v) => {
      if (gameOver) return;
      pauseCtrl.setPaused(v);
      toast.info(v ? '⏸ 已暂停，按 P 继续' : '▶ 已继续');
    },
    handlers: {
      undo: doUndo,
      redo: doRedo,
      resign: doResign,
      newGame: doRestart,
      rematch: doRestart,
      back: doBack,
      rules: () => showRules(gameType),
    },
  });

  // 计时器
  updateTurn();
  updateTimer();
  timerHandle = setInterval(updateTimer, 1000);

  const GAME_NAME = { gobang: '五子棋', go: '围棋', 'chinese-chess': '中国象棋' };
  const disposeFeedback = registerGameFeedback(() => ({
    gameType,
    gameName: `${GAME_NAME[gameType] || gameType}（AI 对战）`,
    mode: 'ai',
    difficulty,
    myTurn,
    gameOver,
    resultSent,
    paused,
    elapsedSec: Math.floor((Date.now() - startTime - (pauseCtrl ? pauseCtrl.getPausedMs() : 0)) / 1000),
    myLastMove,
    aiLastMove,
    selected,
    board: board ? board.board : null,
    actions: moveLog.getEntries(),
    lastOwnMove,
    lastUndoMove,
  }));

  activeBattle = {
    container,
    gameType,
    cleanup() {
      disposeFeedback();
      if (stateSyncOff) { stateSyncOff(); stateSyncOff = null; }
      if (stateSyncTimer) clearTimeout(stateSyncTimer);
      offs.forEach((off) => off());
      if (timerHandle) clearInterval(timerHandle);
      try { gameKeys.destroy(); } catch { /* noop */ }
      try { latencyProbe.destroy(); } catch { /* noop */ }
      try { pauseCtrl.destroy(); } catch { /* noop */ }
      try { statsPanel.destroy(); } catch { /* noop */ }
      if (board && typeof board.destroy === 'function') board.destroy();
      container.innerHTML = '';
    },
  };

  return activeBattle;
}

/** 清理当前 AI 对局（切换视图/重新开始时） */
export function cleanupBattle() {
  if (activeBattle) {
    activeBattle.cleanup();
    activeBattle = null;
  }
}
