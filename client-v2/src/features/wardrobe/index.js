/**
 * 我的装扮（#/wardrobe，新版独立页面）
 * 只负责已拥有外观的装备 / 卸下、当前形象预览、自定义头像管理、称号解锁进度。
 * 数据来源：GET /api/shop/cosmetics + GET /api/shop/cosmetics/config
 */
import { api } from '../../core/api.js';
import { el } from '../../utils/dom.js';
import { toast } from '../../components/toast.js';
import { modal } from '../../components/modal.js';
import { avatarEl } from '../../utils/avatar.js';
import { titleBadge, applyGlobalAppearance } from '../../utils/cosmetics.js';
import { currentUserId, rarityLabel, rarityColor } from '../../utils/shopCatalog.js';
import { startWardrobeTour } from '../../components/onboarding.js';

const COSMETIC_GROUPS = [
  { bucket: 'avatars', equipCat: 'avatar', title: '😀 头像', icon: '😀' },
  { bucket: 'frames', equipCat: 'frame', title: '⭕ 头像框', icon: '⭕' },
  { bucket: 'skins', equipCat: 'skin', title: '🎨 皮肤', icon: '🎨' },
  { bucket: 'backgrounds', equipCat: 'background', title: '🖼 背景', icon: '🖼' },
  { bucket: 'titles', equipCat: 'title', title: '🏷 称号', icon: '🏷' },
];

/**
 * 渲染我的装扮页
 * @param {HTMLElement} container
 * @returns {Function} cleanup
 */
export function renderWardrobe(container) {
  const userId = currentUserId();
  let cosmetics = null;
  let unlocks = {};
  let config = null;

  const root = el('div', { class: 'shop-next-shell shop-next-wardrobe' });
  const headerEl = el('div', { class: 'shop-next-header' });
  const bodyEl = el('div', { class: 'shop-next-wardrobe-body' });

  root.append(headerEl, bodyEl);
  container.innerHTML = '';
  container.append(root);
  bodyEl.append(el('div', { class: 'shop-next-empty' }, '⏳ 加载中...'));

  /** 跳到新版商城指定分区 / 子分类 */
  function openShopSection(section, sub = '') {
    const q = [`section=${encodeURIComponent(section)}`];
    if (sub) q.push(`sub=${encodeURIComponent(sub)}`);
    window.location.hash = `#/shop-next?${q.join('&')}`;
  }

  function renderHeader() {
    headerEl.innerHTML = '';
    headerEl.append(
      el('h2', { class: 'shop-next-title' }, '👗 我的装扮'),
      el('div', { class: 'shop-next-header-actions' }, [
        el('button', { class: 'shop-next-btn', onClick: () => window.location.hash = '#/shop-legacy' }, '← 旧版商城'),
        el('button', { class: 'shop-next-btn', onClick: () => openShopSection('cosmetics') }, '🎨 去衣装阁 →'),
        el('button', { class: 'shop-next-btn', onClick: () => window.location.hash = '#/inventory' }, '🎒 背包'),
      ]),
    );
  }

  async function load() {
    if (!userId) {
      renderHeader();
      bodyEl.innerHTML = '';
      bodyEl.append(el('div', { class: 'shop-next-empty' }, '请先登录后管理装扮'));
      return;
    }
    try {
      const [cosRes, cfgRes] = await Promise.all([
        api.shop.getCosmetics(userId),
        api.shop.getCosmeticsConfig(),
      ]);
      cosmetics = cosRes?.cosmetics || null;
      unlocks = cosRes?.unlocks || {};
      config = cfgRes?.cosmetics || null;
    } catch (err) {
      toast.error(err.message || '加载装扮失败');
    }
    applyGlobalAppearance(cosmetics, config);
    renderHeader();
    renderBody();
    startWardrobeTour();
  }

  async function refreshCosmetics() {
    try {
      const cosRes = await api.shop.getCosmetics(userId);
      cosmetics = cosRes?.cosmetics || cosmetics;
      unlocks = cosRes?.unlocks || unlocks;
    } catch (err) {
      toast.error(err.message || '刷新失败');
    }
    applyGlobalAppearance(cosmetics, config);
    renderBody();
  }

  function renderBody() {
    bodyEl.innerHTML = '';
    const owned = cosmetics?.owned || {};
    const equipped = cosmetics?.equipped || {};
    const skinCfg = config?.skins?.[equipped.skin];
    const bgCfg = config?.backgrounds?.[equipped.background];

    // 当前形象预览
    bodyEl.append(el('div', { class: 'shop-next-panel shop-next-wardrobe-preview' }, [
      avatarEl(cosmetics, config, 88),
      el('div', { class: 'shop-next-wardrobe-preview-info' }, [
        el('div', { class: 'shop-next-wardrobe-preview-title' }, [
          '当前形象',
          titleBadge(cosmetics, config),
        ]),
        el('div', { class: 'shop-next-subtitle' },
          `皮肤：${skinCfg?.name || '默认'} · 背景：${bgCfg?.name || '默认'}`),
        el('div', { class: 'shop-next-subtitle' },
          `自定义头像：${(owned.customAvatars || []).length} 个`),
      ]),
    ]));

    COSMETIC_GROUPS.forEach((group) => {
      const cfg = config?.[group.bucket] || {};
      const ownedIds = owned[group.bucket] || [];
      const cards = [];

      // 皮肤 / 背景 / 称号支持「不使用」
      if (['skin', 'background', 'title'].includes(group.equipCat)) {
        cards.push(el('div', {
          class: 'shop-next-wardrobe-card' + (!equipped[group.equipCat] ? ' equipped' : ''),
        }, [
          el('div', { class: 'shop-next-wardrobe-card-icon' }, '🚫'),
          el('div', { class: 'shop-next-wardrobe-card-name' }, '不使用'),
          el('button', {
            class: 'shop-next-btn shop-next-btn--sm' + (!equipped[group.equipCat] ? ' primary' : ''),
            disabled: !equipped[group.equipCat],
            onClick: () => equipItem(group.equipCat, null),
          }, !equipped[group.equipCat] ? '✔ 使用中' : '使用'),
        ]));
      }

      if (group.bucket === 'titles') {
        // 称号：全部展示（已解锁可装备，未解锁显示条件与进度）
        Object.values(cfg).filter((it) => it.enabled !== false).forEach((it) => {
          cards.push(cosmeticCard(it, group, ownedIds, equipped, true));
        });
      } else {
        // 其余外观：只展示已拥有的
        Object.values(cfg)
          .filter((it) => it.enabled !== false)
          .filter((it) => ownedIds.includes(it.id)
            || (group.bucket === 'avatars' && it.id === 'avatar_default')
            || (group.bucket === 'frames' && it.id === 'frame_default'))
          .forEach((it) => cards.push(cosmeticCard(it, group, ownedIds, equipped, false)));
      }

      if (group.bucket === 'avatars') {
        cards.push(...customAvatarCards(equipped));
      }

      const isTitles = group.bucket === 'titles';
      const section = el('div', { class: 'shop-next-panel shop-next-wardrobe-section' }, [
        el('div', { class: 'shop-next-section-head' }, [
          el('div', { class: 'shop-next-section-title' }, group.title),
          el('button', {
            class: 'shop-next-section-more',
            onClick: () => openShopSection('cosmetics', group.bucket),
          }, isTitles ? '获取称号 →' : '获取更多 →'),
        ]),
        cards.length
          ? el('div', { class: 'shop-next-wardrobe-grid' }, cards)
          : el('div', { class: 'shop-next-empty' }, isTitles ? '暂无可展示称号' : '还没有拥有该分类外观，去衣装阁看看吧'),
      ]);
      bodyEl.append(section);
    });
  }

  /** 单个外观卡片 */
  function cosmeticCard(item, group, ownedIds, equipped, showLocked) {
    const isOwned = ownedIds.includes(item.id)
      || (group.bucket === 'avatars' && item.id === 'avatar_default')
      || (group.bucket === 'frames' && item.id === 'frame_default');
    const isEquipped = equipped[group.equipCat] === item.id;
    const unlock = group.bucket === 'titles' ? unlocks?.[item.id] : null;
    const unlockLocked = Boolean(unlock && !unlock.unlocked);
    const vipLocked = item.vipOnly === true && !isOwned;

    if (showLocked && !isOwned && !unlockLocked && !vipLocked) {
      // 既无解锁条件又未拥有（理论上不出现），直接跳过
      return el('div');
    }

    let previewEl;
    if (group.bucket === 'backgrounds' && item.background) {
      previewEl = el('div', {
        class: 'shop-next-wardrobe-card-icon',
        style: `background:${item.background};color:${item.textColor || '#fff'};`,
      }, item.icon || '🖼');
    } else if (group.bucket === 'skins' && item.skin?.['--theme-primary']) {
      previewEl = el('div', {
        class: 'shop-next-wardrobe-card-icon',
        style: `background:${item.skin['--theme-primary']};`,
      }, item.icon || '🎨');
    } else {
      previewEl = el('div', {
        class: 'shop-next-wardrobe-card-icon',
        style: item.titleColor ? `color:${item.titleColor};` : (item.color ? `color:${item.color};` : ''),
      }, item.icon || (group.bucket === 'titles' ? '🏷' : '🎨'));
    }

    const rarity = item.rarity || 'common';
    const effectText = group.bucket === 'titles'
      ? (unlock
        ? (unlockLocked
          ? `🔒 ${unlock.label || '未达成条件'}（${Math.min(unlock.progress || 0, unlock.target || 0)}/${unlock.target || 0}）`
          : `✅ ${unlock.label || '条件已达成'}`)
        : (item.titleText || item.name))
      : (item.description || '');

    let actionBtn;
    if (unlockLocked) {
      actionBtn = el('button', { class: 'shop-next-btn shop-next-btn--sm', disabled: true }, '🔒 未达成');
    } else if (vipLocked) {
      actionBtn = el('button', {
        class: 'shop-next-btn shop-next-btn--sm',
        onClick: () => openShopSection('vip'),
      }, '👑 VIP专享');
    } else if (isOwned) {
      actionBtn = el('button', {
        class: 'shop-next-btn shop-next-btn--sm' + (isEquipped ? ' primary' : ''),
        disabled: isEquipped,
        onClick: () => equipItem(group.equipCat, item.id),
      }, isEquipped ? '✔ 使用中' : '使用');
    } else {
      actionBtn = el('button', {
        class: 'shop-next-btn shop-next-btn--sm',
        onClick: () => openShopSection('cosmetics', group.bucket),
      }, '去获取');
    }

    return el('div', {
      class: 'shop-next-wardrobe-card'
        + (isEquipped ? ' equipped' : '')
        + (unlockLocked || vipLocked ? ' locked' : ''),
      style: `border-top-color:${rarityColor(rarity)};`,
    }, [
      previewEl,
      el('div', { class: 'shop-next-wardrobe-card-name' }, item.name),
      el('div', { class: 'shop-next-wardrobe-card-rarity', style: `color:${rarityColor(rarity)};` }, rarityLabel(rarity)),
      el('div', { class: 'shop-next-wardrobe-card-desc' }, effectText),
      actionBtn,
    ]);
  }

  /** 自定义头像卡片（上传 / 替换 / 改名 / 删除） */
  function customAvatarCards(equipped) {
    const customAvatars = cosmetics?.owned?.customAvatars || [];
    const uploadCard = el('div', {
      class: 'shop-next-wardrobe-card upload',
      onClick: () => pickUpload(-1),
    }, [
      el('div', { class: 'shop-next-wardrobe-card-icon' }, '➕'),
      el('div', { class: 'shop-next-wardrobe-card-name' }, '上传新头像'),
      el('div', { class: 'shop-next-wardrobe-card-desc' }, '支持 JPG / PNG / GIF'),
    ]);
    const items = customAvatars.map((c, idx) => {
      const isEquipped = equipped.avatarCustom === `${userId}/${c.file}`;
      return el('div', { class: 'shop-next-wardrobe-card custom' + (isEquipped ? ' equipped' : '') }, [
        el('div', { class: 'shop-next-wardrobe-card-icon' },
          el('img', {
            class: 'shop-next-wardrobe-custom-img',
            src: `/data/cosmetics/avatars/${userId}/${c.file}`,
            alt: c.name || c.file,
          })),
        el('div', { class: 'shop-next-wardrobe-card-name' }, c.name || c.file),
        el('div', { class: 'shop-next-wardrobe-custom-actions' }, [
          el('button', {
            class: 'shop-next-btn shop-next-btn--sm' + (isEquipped ? ' primary' : ''),
            disabled: isEquipped,
            onClick: () => equipCustom(c.file),
          }, isEquipped ? '✔ 使用中' : '使用'),
          el('button', { class: 'shop-next-btn shop-next-btn--sm ghost', title: '替换', onClick: () => pickUpload(idx) }, '📷'),
          el('button', { class: 'shop-next-btn shop-next-btn--sm ghost', title: '改名', onClick: () => renameAvatar(c) }, '✏️'),
          el('button', { class: 'shop-next-btn shop-next-btn--sm danger', title: '删除', onClick: () => removeAvatar(c) }, '🗑️'),
        ]),
      ]);
    });
    return [uploadCard, ...items];
  }

  // ---- 操作 ----
  async function equipItem(category, cosmeticId) {
    if (!userId) { toast.warn('请先登录'); return; }
    try {
      const res = await api.shop.equipCosmetic(userId, category, cosmeticId);
      if (!res.success) { toast.error(res.message || '装备失败'); return; }
      toast.success(res.message || '装备成功！');
      await refreshCosmetics();
    } catch (err) {
      toast.error(err.message || '装备失败');
    }
  }

  async function equipCustom(file) {
    if (!userId) { toast.warn('请先登录'); return; }
    try {
      const res = await api.shop.equipCosmetic(userId, 'avatarCustom', file);
      if (!res.success) { toast.error(res.message || '装备失败'); return; }
      toast.success(res.message || '装备成功！');
      await refreshCosmetics();
    } catch (err) {
      toast.error(err.message || '装备失败');
    }
  }

  function pickUpload(replaceIndex) {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.onchange = () => {
      const file = input.files?.[0];
      if (file) handleUpload(file, replaceIndex);
    };
    input.click();
  }

  async function handleUpload(file, replaceIndex) {
    const MAX_RAW = 10 * 1024 * 1024;
    if (file.size > MAX_RAW) { toast.error('图片过大（>10MB）'); return; }
    try {
      let dataUrl;
      if (file.type === 'image/gif' || file.size <= 2 * 1024 * 1024) {
        dataUrl = await readAsDataURL(file);
      } else {
        dataUrl = await compressImage(file, 2000);
      }
      const res = await api.avatar.upload(userId, dataUrl, replaceIndex >= 0 ? replaceIndex : undefined);
      if (!res.success) { toast.error(res.message || '上传失败'); return; }
      toast.success(res.message || '上传成功！');
      await refreshCosmetics();
    } catch (err) {
      toast.error(err.message || '上传失败');
    }
  }

  function renameAvatar(item) {
    const nameInput = el('input', {
      type: 'text',
      class: 'shop-next-input',
      value: item.name || item.file,
      maxlength: 30,
    });
    modal.show({
      title: '重命名头像',
      content: el('div', {}, [
        el('div', {}, `为「${item.name || item.file}」输入新名称`),
        nameInput,
      ]),
      confirmText: '保存',
      showCancel: true,
      onConfirm: async () => {
        const name = nameInput.value.trim();
        if (!name) { toast.warn('名称不能为空'); return; }
        try {
          const res = await api.avatar.rename(userId, item.file, name);
          if (!res.success) { toast.error(res.message || '改名失败'); return; }
          toast.success('改名成功');
          await refreshCosmetics();
        } catch (err) {
          toast.error(err.message || '改名失败');
        }
      },
    });
  }

  function removeAvatar(item) {
    modal.show({
      title: '删除头像',
      content: `确定删除自定义头像「${item.name || item.file}」吗？`,
      confirmText: '删除',
      showCancel: true,
      onConfirm: async () => {
        try {
          const res = await api.avatar.remove(userId, item.file);
          if (!res.success) { toast.error(res.message || '删除失败'); return; }
          toast.success('删除成功');
          await refreshCosmetics();
        } catch (err) {
          toast.error(err.message || '删除失败');
        }
      },
    });
  }

  function readAsDataURL(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  function compressImage(file, maxSide) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        let { width, height } = img;
        const scale = Math.min(1, maxSide / Math.max(width, height));
        width = Math.max(1, Math.round(width * scale));
        height = Math.max(1, Math.round(height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        canvas.getContext('2d').drawImage(img, 0, 0, width, height);
        resolve(canvas.toDataURL('image/jpeg', 0.85));
      };
      img.onerror = () => reject(new Error('图片解析失败'));
      img.src = URL.createObjectURL(file);
    });
  }

  load();

  return () => {
    container.innerHTML = '';
  };
}
