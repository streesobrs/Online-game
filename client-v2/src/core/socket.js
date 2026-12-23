/**
 * Socket.io 客户端封装
 * socket.io 通过 <script src="/socket.io/socket.io.js"> 全局引入（挂到 window.io）。
 * 职责：
 * 1. 建立连接并监听连接状态（更新 store + 转发 eventBus）
 * 2. 将 socket 接收事件统一转为 eventBus 事件（业务模块不直接接触 socket）
 * 3. 提供 emit() 统一发送方法（事件名与 v1 一致）
 *
 * 事件映射依据：开发文档附录 A（v1 完整 Socket 事件清单）。
 */
import { eventBus } from './eventBus.js';
import { store } from './store.js';
import { handleSessionExpired } from './session.js';
import { getDevicePayload } from '../utils/device.js';

const io = window.io;

// 连接配置与 v1 一致（不传 token 到 query，token 通过 client_connect 事件发送）
// 不限制自动重连次数：手机锁屏 / 网络切换后回来时仍能恢复连接并自动恢复登录
export const socket = io({
  transports: ['websocket', 'polling'],
  autoConnect: true,
  reconnection: true,
  reconnectionAttempts: Infinity,
  reconnectionDelay: 1000,
  reconnectionDelayMax: 10000,
  timeout: 20000,
});

// ===== 连接状态 =====
// 客户端版本号：与 v1 一致从 /version（服务端 version.json）动态获取（主版本必须与服务端一致）
let clientVersion = '1.6.0';
fetch('/version')
  .then((r) => r.json())
  .then((d) => {
    if (d && d.version) clientVersion = d.version;
  })
  .catch(() => { });

// 服务端踢人（管理员踢出 / 封禁 / 长时间未活动）会先下发 kicked 再断开。
// - 管理/封禁类踢出：不应自动重连，否则等于把被踢用户又拉回来
// - 长时间未活动踢出：不是封禁，允许自动重连并通过 token 恢复登录
let kickedByServer = false;
let idleKicked = false;
socket.on('kicked', (data) => {
  const reason = data?.reason || '';
  const idle = data?.code === 'inactive' || /长时间未活动/.test(reason);
  if (idle) {
    kickedByServer = false;
    idleKicked = true;
  } else {
    kickedByServer = true;
  }
});

// 本次 client_connect 携带的 token：用于识别“连接建立后才完成登录”导致的过期旧响应
let connectTokenSent = null;

// 登录态失效：服务端明确通知，或连接恢复后未绑定账号（旧版服务端无 session_expired 事件时兜底）
socket.on('session_expired', (data) => {
  const currentToken = localStorage.getItem('userToken');
  // 服务端针对旧 token 下发的失效通知，用户已经换成新 token 时忽略（避免刚登录成功就被旧响应踢掉）
  if (data?.token && currentToken && data.token !== currentToken) return;
  handleSessionExpired(data?.message || '登录状态已失效，请重新登录');
});
socket.on('user_connected', (data) => {
  if (!data || data.accountId) return;
  const currentToken = localStorage.getItem('userToken');
  if (!currentToken) return;
  // 只有本次连接本来就携带了当前 token、且仍未绑定账号，才认定登录态失效；
  // 若连接时还没登录（token=none）或期间已经换了新 token，说明这是登录前的旧连接响应，忽略。
  if (connectTokenSent && connectTokenSent !== 'none' && connectTokenSent === currentToken) {
    handleSessionExpired('登录状态已失效，请重新登录');
  }
});
socket.on('error', (data) => {
  if (data && data.message === '用户未登录') {
    handleSessionExpired('登录状态已失效，请重新登录');
  }
});
socket.on('account_action_result', (data) => {
  if (data && !data.success && data.message === '用户未登录') {
    handleSessionExpired('登录状态已失效，请重新登录');
  }
});

socket.on('connect', () => {
  store.set('socketConnected', true);
  kickedByServer = false;
  idleKicked = false;
  console.log('[Socket] 已连接');
  // 对齐 v1：发送 client_connect（含版本号与 token），
  // 服务端 handleUserConnection 据此绑定账号并置 status='online'，
  // 已登录则回发 login_result（自动登录），这是匹配等操作的前置条件。
  connectTokenSent = localStorage.getItem('userToken') || 'none';
  socket.emit('client_connect', {
    clientVersion,
    clientType: 'v2',
    token: connectTokenSent,
    ...getDevicePayload(),
  });
  // 连接建立前调用 emit() 暂存的事件（成就/历史等初始化请求）在这里补发
  flushPendingEmits();
  eventBus.emit('socket:connect');
});

socket.on('disconnect', (reason) => {
  store.set('socketConnected', false);
  console.warn('[Socket] 连接断开', reason);
  // io server disconnect：socket.io 不会自动重连，不手动恢复会导致后续事件被静默丢弃
  // （对局结算上报丢失、界面显示「正在自动重连」却永远连不上）
  if (reason === 'io server disconnect' && !kickedByServer) {
    // 挂机踢出且页面在后台时不立即重连，等用户回到页面 / 再次操作时再恢复，避免后台反复空转重连
    if (!(idleKicked && document.visibilityState === 'hidden')) {
      setTimeout(() => {
        attemptReconnect();
      }, 500);
    }
  }
  eventBus.emit('socket:disconnect', reason);
});

socket.on('reconnect', () => {
  console.log('[Socket] 重连成功');
  eventBus.emit('socket:reconnect');
});

socket.on('reconnect_attempt', (attemptNumber) => {
  eventBus.emit('socket:reconnectAttempt', attemptNumber);
});

socket.on('reconnect_failed', () => {
  console.warn('[Socket] 重连失败');
  eventBus.emit('socket:reconnectFailed');
});

// ===== 断线恢复 =====
// 手机锁屏 / 切后台 / 网络切换回来时，主动检查并恢复连接（socket.io 的定时重连在后台可能被浏览器节流）
let lastReconnectTry = 0;
function attemptReconnect() {
  if (socket.connected || kickedByServer) return;
  // socket.active 为 true 表示 socket.io 正在自动重连或已连接，无需干预；
  // 为 false 说明已停止重连（服务端断开 / 重连次数耗尽），需要手动 connect
  if (socket.active) return;
  const now = Date.now();
  if (now - lastReconnectTry < 1000) return;
  lastReconnectTry = now;
  socket.connect();
}

window.addEventListener('online', attemptReconnect);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') attemptReconnect();
});
// 用户回到页面后的首次点击 / 按键也尝试恢复连接（覆盖挂机踢出后直接操作的情况）
window.addEventListener('pointerdown', attemptReconnect, { capture: true, passive: true });
window.addEventListener('keydown', attemptReconnect, { capture: true, passive: true });

/**
 * 交互前检查连接：未连接时立即尝试重连，并返回当前是否已连接。
 * 供各功能在「未连接服务器」提示前调用，避免只能刷新页面才能恢复。
 */
export function ensureConnected() {
  if (socket.connected) return true;
  attemptReconnect();
  return false;
}

// ===== 在线保活 =====
// 页面在前台时定时上报活跃，避免只是挂着页面没操作就被服务端判「长时间未活动」踢下线；
// 页面隐藏 / 锁屏后暂停心跳，交给服务端正常回收，回来后由上面的断线恢复重新登录。
const KEEPALIVE_INTERVAL = 5 * 60 * 1000;
setInterval(() => {
  if (!socket.connected) return;
  if (document.visibilityState === 'hidden') return;
  if (!localStorage.getItem('userToken')) return;
  socket.emit('user_activity');
}, KEEPALIVE_INTERVAL);

// ===== 业务事件分发（socket.on → eventBus.emit）=====
const EVENT_MAP = {
  // 版本
  version_check: 'system:versionCheck',

  // 用户与账号
  user_connected: 'user:connected',
  online_users: 'user:onlineUsers',
  user_status: 'user:status',
  account_info: 'user:accountInfo',
  account_action_result: 'user:accountActionResult',
  admin_upgrade_result: 'user:adminUpgradeResult',
  account_updated: 'user:accountUpdated',
  login_result: 'user:loginResult',
  exp_gained: 'user:expGained',
  mail_received: 'user:mailReceived',

  // 大厅与匹配
  match_success: 'lobby:matchSuccess',
  match_timeout: 'lobby:matchTimeout',
  return_lobby: 'lobby:return',
  opponent_left: 'lobby:opponentLeft',
  challenge_received: 'lobby:challengeReceived',
  challenge_sent: 'lobby:challengeSent',
  challenge_accepted: 'lobby:challengeAccepted',
  challenge_rejected: 'lobby:challengeRejected',

  // 游戏对战（棋类）
  move: 'game:move',
  game_ended: 'game:ended',
  reset: 'game:reset',
  reset_accepted: 'game:resetAccepted',
  reset_rejected: 'game:resetRejected',
  reset_request: 'game:resetRequest',
  reset_request_timeout: 'game:resetRequestTimeout',
  game_reset: 'game:resetDone',
  game_message: 'game:message',
  game_warning: 'game:warning',
  game_replay: 'game:replay',
  inactive_warning: 'game:inactiveWarning',
  undo_request: 'game:undoRequest',
  undo_request_sent: 'game:undoRequestSent',
  undo_accepted: 'game:undoAccepted',
  undo_rejected: 'game:undoRejected',
  undo_deduct: 'game:undoDeduct',
  game_item_used: 'game:itemUsed',
  hint_result: 'game:hintResult',
  hint_deduct: 'game:hintDeduct',
  // 对局重连与放弃（战局内刷新后的恢复机制）
  current_game: 'game:currentGame',
  discard_game_result: 'game:discardResult',

  // 贪吃蛇专属
  snake_match_found: 'snake:matchFound',
  snake_match_cancelled: 'snake:matchCancelled',
  snake_opponent_update: 'snake:opponentUpdate',
  snake_game_over: 'snake:gameOver',
  snake_food_sync: 'snake:foodSync',
  snake_full_state_sync: 'snake:fullStateSync',

  // 消消乐专属
  match3_progress: 'match3:progress',
  match3_result: 'match3:result',
  match3_rogue_meta: 'match3:rogueMeta',

  // AI 对战
  ai_game_start: 'ai:gameStart',
  ai_move_result: 'ai:moveResult',
  ai_game_end: 'ai:gameEnd',

  // 聊天
  chat_message: 'chat:message',
  chat_error: 'chat:error',
  chat_history: 'chat:history',
  private_message: 'chat:privateMessage',
  private_message_sent: 'chat:privateMessageSent',
  private_history: 'chat:privateHistory',
  private_conversations: 'chat:privateConversations',
  message_recalled: 'chat:messageRecalled',
  spectate_message: 'spectate:message',

  // 好友
  friend_request_received: 'friend:request',
  friend_request_accepted: 'friend:accepted',

  // 成就与排行
  achievements_unlocked: 'achievement:unlocked',
  achievements_list: 'achievement:list',
  leaderboard: 'leaderboard:update',
  my_rank: 'leaderboard:myRank',
  game_history: 'history:update',

  // 观战
  spectate_list: 'spectate:list',
  spectate_joined: 'spectate:joined',

  // 帮助/反馈（提交/投票/评论等操作后服务端会广播 feedbacks_list）
  feedbacks_list: 'feedback:list',
  feedback_submitted: 'feedback:submitted',
  feedback_voted: 'feedback:voted',
  comment_added: 'feedback:commentAdded',

  // 公告（管理员发布/编辑/删除后服务端广播最新列表）
  announcements_updated: 'announcements:updated',

  // 系统与维护
  error: 'system:error',
  kicked: 'system:kicked',
  system_broadcast: 'system:broadcast',
  admin_message: 'system:adminMessage',
  maintenance_notice: 'system:maintenanceNotice',
  maintenance_scheduled: 'system:maintenanceScheduled',
  maintenance_countdown: 'system:maintenanceCountdown',
  maintenance_blocked: 'system:maintenanceBlocked',
  maintenance_kick: 'system:maintenanceKick',
};

Object.entries(EVENT_MAP).forEach(([socketEvent, busEvent]) => {
  socket.on(socketEvent, (data) => {
    eventBus.emit(busEvent, data);
  });
});

// 对局重连快照：战局内刷新后服务端下发，暂存到 store 供游戏大厅恢复。
// 游戏大厅是懒加载模块，事件可能在它挂载前到达，直接监听会丢失。
socket.on('game_reconnected', (data) => {
  store.set('reconnectGame', data);
  eventBus.emit('game:reconnected', data);
});

// AI 对战重连快照：与 game_reconnected 同理（服务端重连时通过 ai_game_start 下发）
socket.on('ai_game_start', (data) => {
  if (data && data.reconnected) {
    store.set('reconnectGame', data);
    eventBus.emit('game:reconnected', data);
  }
});

// 未连接时暂存的事件：socket 连接（含重连）后自动补发。
// socket.io 本身也会缓存 emit，但这里统一走 emit() 封装，需要自己保证不丢。
const pendingEmits = [];
const MAX_PENDING_EMITS = 100;
// 同一事件只提示一次，避免刷屏
const queuedEventWarned = new Set();

/** 连接建立后按顺序补发暂存事件（client_connect 先发，保证会话已绑定） */
function flushPendingEmits() {
  while (pendingEmits.length && socket.connected) {
    const [event, data] = pendingEmits.shift();
    socket.emit(event, data);
  }
}

/**
 * 主动发送 socket 事件
 * 未连接时先暂存，连接/重连后自动补发（与 v1 直接 socket.emit 的行为一致）。
 * @param {string} event - 事件名（与 v1 一致，见附录 A）
 * @param {*} [data] - 数据
 * @returns {boolean} 是否已发出或已进入待发队列
 */
export function emit(event, data) {
  if (socket.connected) {
    socket.emit(event, data);
    return true;
  }
  if (pendingEmits.length >= MAX_PENDING_EMITS) pendingEmits.shift();
  pendingEmits.push([event, data]);
  if (!queuedEventWarned.has(event)) {
    queuedEventWarned.add(event);
    // 首屏渲染早于 socket 连接属于正常时序，用 debug 级别避免刷 Warning
    console.debug(`[Socket] 未连接，事件已暂存，连接后自动补发: ${event}`);
  }
  return true;
}
