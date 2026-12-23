/**
 * 按需加载样式表：路由/游戏首次打开时才请求对应 CSS，避免首屏把所有页面样式都拉下来。
 * 同一路径只会插入一次 <link>，加载失败也不阻塞页面渲染。
 */
const pending = new Map();

export function loadCss(href) {
  if (!href) return Promise.resolve();
  if (pending.has(href)) return pending.get(href);

  const p = new Promise((resolve) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    link.dataset.lazyCss = '1';
    link.onload = () => resolve();
    link.onerror = () => resolve();
    document.head.appendChild(link);
  });
  pending.set(href, p);
  return p;
}

export function loadCssList(list) {
  return Promise.all((list || []).map((href) => loadCss(href)));
}
