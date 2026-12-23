/**
 * 商城新旧版本共存开关
 * 优先级：显式路由（#/shop-next、#/shop-legacy）→ 查询参数（?ui=new|old）→ 本地开关 → 默认旧版。
 * 测试期默认旧版；P5 统一切换时把 DEFAULT_SHOP_UI 改为 'new'。
 */
const SHOP_UI_KEY = 'yg.shopUi';
const DEFAULT_SHOP_UI = 'old';

/** 读取本地保存的商城界面偏好（'new' | 'old'） */
export function getShopUi() {
  try {
    const v = localStorage.getItem(SHOP_UI_KEY);
    return v === 'new' ? 'new' : 'old';
  } catch (err) {
    return 'old';
  }
}

/** 保存商城界面偏好（'new' | 'old'） */
export function setShopUi(ui) {
  try {
    if (ui === 'new') localStorage.setItem(SHOP_UI_KEY, 'new');
    else localStorage.removeItem(SHOP_UI_KEY);
  } catch (err) {
    /* 隐私模式下可能不可写，忽略 */
  }
}

/** 解析当前应渲染的商城版本：'next' | 'legacy' */
export function resolveShopUi() {
  const raw = String(window.location.hash || '').slice(2);
  const [id, query = ''] = raw.split('?');
  if (id === 'shop-legacy') return 'legacy';
  if (id === 'shop-next') return 'next';
  const ui = new URLSearchParams(query).get('ui');
  if (ui === 'new') return 'next';
  if (ui === 'old' || ui === 'legacy') return 'legacy';
  const stored = getShopUi();
  if (stored === 'new') return 'next';
  return DEFAULT_SHOP_UI === 'new' ? 'next' : 'legacy';
}
