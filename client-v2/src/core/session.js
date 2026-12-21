/**
 * 登录态失效统一处理
 * 统一收口 HTTP 401、socket 恢复失败、账号接口未登录等场景：
 * 清理本地登录态、给出明确提示并自动跳转登录页，避免用户手动退出重登。
 */
import { store } from './store.js';
import { toast } from '../components/toast.js';

const TOKEN_KEY = 'userToken';
const ACCOUNT_ID_KEY = 'currentAccountId';
const NICKNAME_KEY = 'nickname';
const LOGIN_STATUS_KEY = 'loginStatus';

let handling = false;

/**
 * 处理登录态失效
 * @param {string} [message] - 服务端返回的提示文案
 * @returns {boolean} 是否执行了失效处理
 */
export function handleSessionExpired(message) {
  if (handling) return false;

  const hasToken = !!localStorage.getItem(TOKEN_KEY);
  const hasUser = !!store.get('user');
  // 本来就没有登录态（例如首次进入登录页时的匿名请求），不提示、不跳转
  if (!hasToken && !hasUser) return false;

  handling = true;

  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(ACCOUNT_ID_KEY);
  localStorage.removeItem(NICKNAME_KEY);
  localStorage.removeItem(LOGIN_STATUS_KEY);
  store.set('token', null);
  store.set('user', null);

  const raw = typeof message === 'string' ? message.trim() : '';
  const text = raw && !/^HTTP\s*401$/i.test(raw) ? raw : '登录状态已失效，请重新登录';
  toast.error(text);

  if (!window.location.hash.startsWith('#/login')) {
    window.location.hash = '#/login';
  }

  setTimeout(() => { handling = false; }, 800);
  return true;
}
