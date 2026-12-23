/**
 * 引导引擎（v2）
 * 遮罩高亮 + 气泡讲解，支持多套引导：
 * - 主引导（startOnboardingIfNeeded）：首次登录后的大厅 → 各功能页旅程
 * - 场景引导（startTour）：首次进入对局 / 商城 / 邮件 / 资产 / 观战时的小引导
 *
 * 步骤目标支持：
 * - selector：CSS 选择器
 * - find：函数返回目标元素（如按按钮文本查找）
 * - view：进入该步骤前自动跳转到对应路由
 * - before：同视图内渲染前执行的钩子（如切换 Tab）
 * - extra：气泡内额外渲染的交互区（返回节点），用于引导内联开关
 * - text：字符串或函数（函数在渲染时求值，便于随状态变化）
 */
import { el } from '../utils/dom.js';
import { getNavPrefs } from '../layouts/mode.js';
import { setNavDrawerOpen } from '../layouts/drawer.js';
import { buildNavPrefsPanel } from './navPrefs.js';
import { loadCss } from '../core/lazyCss.js';

const DONE_KEY = 'v2_onboarding_done';

/* ===== 主引导步骤（首次登录 → 大厅/好友/排行榜/资料） ===== */
const MAIN_STEPS = [
  {
    view: 'games',
    selector: '.games-card',
    icon: '🎮',
    title: '选择游戏',
    text: '全部游戏平铺在这里，卡片右上角标注支持的玩法（联机 / AI / 单机）。点任一卡片即可选中，高亮表示当前选择。',
  },
  {
    view: 'games',
    selector: '.games-mode-grid',
    icon: '🚀',
    title: '选择玩法',
    text: '选中游戏后，下方并列展示它支持的全部玩法入口：联机匹配实时匹配真人玩家，AI 对战可以直接和电脑练手，单机游戏则进入独立页面。',
  },
  {
    view: 'games',
    icon: '🧩',
    title: '界面自定义',
    text: '两个开关随你组合，拨动即时生效；以后可在导航栏「设置」页里随时改。',
    extra: (refresh) => buildNavPrefsPanel(refresh),
  },
  {
    view: 'games',
    find: () => document.querySelector('.nav-drawer-handle') || document.querySelector('.account-bar'),
    icon: '👤',
    title: '账号入口',
    text: () => (getNavPrefs().account === 'drawer'
      ? '账号信息收在右侧这条贴边把手：点一下滑出抽屉，里面有头像 / 昵称 / 等级 / 星钻和导航快捷入口，点空白处收起。把手还能上下拖动，位置会记住。'
      : '这个悬浮胶囊显示你的头像、昵称、等级和经验。点一下展开成卡片（资料 / 游戏 / 退出），按住可以拖到屏幕任意角落。'),
  },
  {
    view: 'games',
    selector: '.float-dock-btn',
    icon: '💬',
    title: '聊天悬浮坞',
    text: '悬浮聊天入口，点开面板：① 频道聊天畅聊；② 私信支持离线好友（上线可查）；③ 在线玩家可加好友、挑战；④ 点头像可看对方主页。',
  },
  {
    view: 'friends',
    selector: '.friends-box',
    icon: '💛',
    title: '好友系统',
    text: '上方是「好友申请」区，别人加你就在这里，点「同意 / 拒绝」处理；下方「我的好友」可一键私信、挑战或删除。离线好友也能私信，上线后可查看。',
  },
  {
    view: 'leaderboard',
    selector: '.leaderboard-controls',
    icon: '🏆',
    title: '排行榜',
    text: '这里切换排行类型（总分 / 胜场 / 连胜等）。列表展示全服排名与胜率，「我的排名」卡片实时显示你的名次和战绩。',
  },
  {
    view: 'profile',
    selector: '.profile-page',
    icon: '📄',
    title: '个人资料',
    text: '这是你的个人主页：左侧是账号信息（头像 / 昵称 / 等级 / 经验 / 资产）；右侧 Tab 可查看资料概览、头像装扮、对战历史、邮箱、资产明细、等级奖励、成就、商城、主题。点右上角「资料」按钮也能进来。快捷键自定义已挪到「设置 → ⌨ 快捷键」。',
  },
  {
    view: 'settings',
    selector: '.settings-page',
    icon: '⚙️',
    title: '设置与教程中心',
    text: '设置页集中管理外观、通知、账号安全（密码 / 二级密码 / 登录设备 / 隐私）与高级选项；「入口」和「客户端与引导」里可以打开教程中心，随时重看任意引导。',
  },
  {
    icon: '🎓',
    title: '教程中心',
    // 分支：启用了侧边栏（全局抽屉）→ 高亮侧边栏底部快捷入口
    when: () => getNavPrefs().account === 'drawer',
    before: () => setNavDrawerOpen(true),
    find: () => {
      const btn = document.querySelector('.nav-drawer-fixed [data-nav="tutorial"]');
      if (!btn) return null;
      const rect = btn.getBoundingClientRect();
      // 等抽屉滑入视口后再高亮，避免气泡按收起状态的位置定位
      return rect.width > 0 && rect.left >= 0 && rect.right <= window.innerWidth + 1 ? btn : null;
    },
    text: '侧边栏底部新增了「🎓 教程中心」快捷入口，点开可随时重看新手引导与各功能引导。',
  },
  {
    icon: '🎓',
    title: '教程中心',
    // 分支：未启用侧边栏（悬浮头像）→ 引导到设置页的教程入口
    when: () => getNavPrefs().account !== 'drawer',
    view: 'settings',
    viewWait: '.settings-nav',
    before: () => clickSettingsCategory('advanced'),
    find: () => [...document.querySelectorAll('.settings-link')].find((b) => b.textContent.includes('打开教程中心')),
    text: '当前未启用侧边栏，可在「设置 → 高级 → 引导与客户端」里找到「🎓 打开教程中心」，随时重看任意引导。',
  },
];

/* ===== 场景引导步骤 ===== */

/** 首次进入对局：落子 / 悔棋提示 / 认输退出 */
const GAME_TOUR_STEPS = [
  {
    icon: '🖱️',
    title: '棋盘对战',
    find: () => document.querySelector('.games-play-area'),
    text: '这就是对局区。点棋盘交叉点落子（象棋拖拽或点击走子），双方轮流；轮到你时回合提示会高亮。',
  },
  {
    icon: '⏪',
    title: '悔棋与提示',
    find: () => findBtn('悔棋'),
    text: '「⏪ 悔棋」撤销上一步：联机需对方同意，AI 对局直接生效；「💡 提示」为你推荐一步好棋（消耗提示次数）。',
  },
  {
    icon: '🏳️',
    title: '认输与退出',
    find: () => findBtn('认输', '退出'),
    text: '「🏳️ 认输」结束本局并按规则结算；也可以「退出」返回大厅。对局结束记得查看结果与经验奖励。',
  },
];

/** 首次进入贪吃蛇单机：分数 / 方向 / 道具与重开 */
const SNAKE_TOUR_STEPS = [
  {
    icon: '🐍',
    title: '单机对局',
    find: () => document.querySelector('.snake-hud'),
    text: '上方显示分数、历史最高分和当前移动速度。吃食物加分，速度会随分数逐渐变快。',
  },
  {
    icon: '🕹️',
    title: '方向控制',
    // PC 上虚拟按键隐藏，改为高亮棋盘；移动端高亮虚拟按键
    find: () => {
      const controls = document.querySelector('.snake-virtual-controls');
      if (controls && controls.offsetParent !== null) return controls;
      return document.querySelector('.snake-canvas');
    },
    text: '用方向键 / WASD（手机用屏幕按键或滑动棋盘）控制方向，不能 180° 掉头；撞墙或撞到自己本局就结束。',
  },
  {
    icon: '🎒',
    title: '道具与重开',
    find: () => document.querySelector('.snake-solo-actions'),
    text: '对局开始后会出现道具栏，双击道具即可使用；「重新开始」随时重开一局，左上角「返回大厅」离开对局。',
  },
];

/** 首次进入邮件 Tab：列表 / 领取 */
const MAIL_TOUR_STEPS = [
  {
    icon: '📬',
    title: '邮件列表',
    find: () => document.querySelector('.profile-mail-layout'),
    text: '左侧是邮件列表（支持未读 / 全部筛选），未读邮件有高亮标识；点任意邮件在右侧查看详情。',
  },
  {
    icon: '🎁',
    title: '领取奖励',
    find: () => document.querySelector('.profile-mail-btn.primary, .profile-mail-action'),
    text: '带奖励的邮件点「领取」即可入账（星钻 / 经验 / 道具）；顶部「一键领取」可批量收件，领取后可在资产明细查到记录。',
  },
];

/** 首次进入商城 Tab：余额 / 分类 / 购买 */
const SHOP_TOUR_STEPS = [
  {
    icon: '💎',
    title: '星钻余额',
    find: () => document.querySelector('.shop-balance'),
    text: '顶部显示你的星钻余额。星钻通过对战胜利、邮件奖励、成就等获得，可在商城消费。',
  },
  {
    icon: '🛍️',
    title: '商品分类',
    find: () => document.querySelector('.shop-tabs'),
    text: '这里是商品分类（道具 / 皮肤 / 主题 / 会员等），切换分类浏览对应商品。',
  },
  {
    icon: '🛒',
    title: '购买商品',
    find: () => document.querySelector('.shop-card'),
    text: '商品卡展示价格与说明，点卡片可查看完整详情（礼包内容 / 会员特权 / 价格曲线等）；点「购买」消耗星钻入账，道具可在背包中查看使用。',
  },
];

/** 首次进入资产明细 Tab：记录 / 来源 */
const ASSETS_TOUR_STEPS = [
  {
    icon: '📊',
    title: '资产记录',
    find: () => document.querySelector('.profile-tx-layout'),
    text: '左侧为资产记录列表（星钻 / 经验可切换），右侧显示详情。每条都标注来源（邮箱 / 对局 / 成就 / 系统等）。',
  },
  {
    icon: '🔍',
    title: '查看来源',
    find: () => document.querySelector('.profile-tx-side-item'),
    text: '点任意记录查看完整详情：来源、数量与发生时间。所有星钻 / 经验变动都能追溯，不怕对不上账。',
  },
];

/** 首次进入观战页：列表 / 进入观战 */
const SPECTATE_TOUR_STEPS = [
  {
    icon: '👁️',
    title: '观战列表',
    find: () => document.querySelector('.spectate-list'),
    text: '这里列出当前正在进行的对局：游戏类型、玩家与实时观看人数。',
  },
  {
    icon: '🔴',
    title: '进入观战',
    find: () => document.querySelector('.spectate-card'),
    text: '点任意对局卡片即可实时观战，观看高手对弈、学习棋路与战术。',
  },
];

/** 首次进入新版商城（商业街） */
const SHOP_NEXT_TOUR_STEPS = [
  {
    icon: '💎',
    title: '资产条',
    find: () => document.querySelector('.shop-next-asset-bar'),
    text: '顶部显示星钻、抽奖券、外观碎片与 VIP 状态；右侧按钮可直达背包与我的装扮。',
  },
  {
    icon: '🎪',
    title: '主推活动',
    find: () => document.querySelector('.shop-next-banners'),
    text: '这里轮播当前主推内容（会员、限时活动等），点指示点或按钮可切换与直达。',
  },
  {
    icon: '🏪',
    title: '店铺入口',
    find: () => document.querySelector('.shop-next-entries'),
    text: '道具铺 / 衣装阁 / 礼包铺 / 会员阁 / 抽奖屋 / 限时特惠，点任意招牌进入对应货架。',
  },
  {
    icon: '⭐',
    title: '今日精选与特惠',
    find: () => document.querySelector('.shop-next-block, .shop-next-rail'),
    text: '今日精选、限时特惠与每日特惠都在这里，带倒计时；每日特惠每天刷新，限时特惠过期下架。',
  },
  {
    icon: '🛒',
    title: '商品详情与购买',
    find: () => document.querySelector('.shop-next-card'),
    text: '点商品卡打开详情抽屉：查看描述、价格曲线与试穿效果，确认后消耗星钻购买；会员可享专属折扣。',
  },
];

/** 首次进入独立背包 */
const INVENTORY_TOUR_STEPS = [
  {
    icon: '🎒',
    title: '资产与数量',
    find: () => document.querySelector('.shop-next-asset-bar'),
    text: '顶部显示星钻、物品总数与悔棋/提示次数；右上角可直达商城与我的装扮。',
  },
  {
    icon: '⏳',
    title: '生效中的 buff',
    find: () => document.querySelector('.shop-next-inv-buffs:not(:empty)') || document.querySelector('.shop-next-chips'),
    text: '使用后有持续时间的道具会显示在这里，并带剩余时间倒计时。',
  },
  {
    icon: '🗂️',
    title: '分类筛选',
    find: () => document.querySelector('.shop-next-chips'),
    text: '按全部 / 消耗品 / 礼包 / 永久 / 其他快速筛选背包物品。',
  },
  {
    icon: '✋',
    title: '使用与开启',
    find: () => document.querySelector('.shop-next-grid'),
    text: '点物品卡上的「使用 / 开启」即可生效或开出礼包内容；已下架物品仍可正常使用。',
  },
];

/** 首次进入我的装扮 */
const WARDROBE_TOUR_STEPS = [
  {
    icon: '👗',
    title: '当前形象预览',
    find: () => document.querySelector('.shop-next-wardrobe-preview-info') || document.querySelector('.shop-next-wardrobe-body'),
    text: '顶部预览当前头像、头像框、称号、背景与皮肤的组合效果。',
  },
  {
    icon: '🎨',
    title: '已拥有外观',
    find: () => document.querySelector('.shop-next-wardrobe-grid') || document.querySelector('.shop-next-section-head'),
    text: '这里只展示已拥有的外观，点击卡片即可装备或卸下；未拥有的可点「获取更多」去衣装阁。',
  },
  {
    icon: '🖼️',
    title: '自定义头像',
    find: () => findBtn('上传新头像') || document.querySelector('.shop-next-wardrobe-grid'),
    text: '头像分组里可上传、替换、改名或删除自定义头像，上传后点击即可装备。',
  },
];

/** 首次进入抽奖屋（按是否已开放、是否有抽奖券走不同分支） */
const LOTTERY_TOUR_STEPS = [
  {
    icon: '🎰',
    title: '抽奖屋',
    viewWait: '.shop-next-lottery',
    before: () => clickLotteryTab('🎰 抽奖'),
    find: () => {
      const hero = document.querySelector('.shop-next-lottery-hero');
      if (hero) return hero;
      const body = document.querySelector('.shop-next-lottery-body');
      return body && body.querySelector('.shop-next-panel') ? body : null;
    },
    text: '用星钻兑换抽奖券后抽取外观碎片、消耗道具、限定称号与外观，重复奖励自动转为碎片。',
  },
  {
    icon: '🎫',
    title: '资产与保底',
    when: () => !!document.querySelector('.shop-next-lottery-tabs'),
    before: () => clickLotteryTab('🎰 抽奖'),
    find: () => document.querySelector('.shop-next-lottery-stats'),
    text: '查看抽奖券、外观碎片与史诗保底进度；保底计数跨抽继承。',
  },
  {
    icon: '🚧',
    title: '暂未开放',
    when: () => !document.querySelector('.shop-next-lottery-tabs'),
    find: () => document.querySelector('.shop-next-lottery-body'),
    text: '抽奖屋当前暂未开放（可在设置 → 高级 → 实验功能里开启测试功能预览）。开放后这里会显示抽奖、碎片兑换与抽奖记录。',
  },
  {
    icon: '🎯',
    title: '史诗保底',
    when: () => !!document.querySelector('.shop-next-lottery-tabs'),
    before: () => clickLotteryTab('🎰 抽奖'),
    selector: '.shop-next-lottery-pity',
    text: '进度条显示距离史诗保底还差多少抽；十连抽必出非碎片奖励，保底与扣券均在服务端结算。',
  },
  {
    icon: '🎲',
    title: '开始抽奖',
    // 分支：有可用抽奖券 → 引导单抽 / 十连抽
    when: () => !!document.querySelector('.shop-next-lottery-tabs') && lotteryTicketCount() >= 1,
    before: () => clickLotteryTab('🎰 抽奖'),
    find: () => document.querySelector('.shop-next-lottery-actions'),
    text: '单抽消耗 1 张抽奖券，十连抽消耗 10 张且必出 1 件非碎片奖励。',
  },
  {
    icon: '🎫',
    title: '先兑换抽奖券',
    // 分支：抽奖券不足 → 引导先用星钻兑换抽奖券
    when: () => !!document.querySelector('.shop-next-lottery-tabs') && lotteryTicketCount() < 1,
    before: () => clickLotteryTab('🎰 抽奖'),
    find: () => document.querySelector('.shop-next-lottery-ticket-bar'),
    text: '当前抽奖券不足，先用星钻在这里兑换抽奖券（抽奖只消耗票券，不直接扣星钻）。',
  },
  {
    icon: '🧩',
    title: '碎片兑换',
    when: () => !!document.querySelector('.shop-next-lottery-tabs'),
    before: () => clickLotteryTab('🧩 碎片兑换'),
    find: () => document.querySelector('.shop-next-lottery-exchange-card') || document.querySelector('.shop-next-lottery-tab-body'),
    text: '重复外观转化的碎片可在这里指定兑换奖池外观，按头像框 / 头像 / 皮肤 / 背景分类。',
  },
  {
    icon: '📜',
    title: '抽奖记录',
    when: () => !!document.querySelector('.shop-next-lottery-tabs'),
    before: () => clickLotteryTab('📜 抽奖记录'),
    find: () => document.querySelector('.shop-next-lottery-records') || document.querySelector('.shop-next-lottery-tab-body'),
    text: '最近抽奖记录会保留在这里，可查看每次抽取的结果与消耗。',
  },
  {
    icon: '🎰',
    title: '切换页签',
    when: () => !!document.querySelector('.shop-next-lottery-tabs'),
    before: () => clickLotteryTab('🎰 抽奖'),
    selector: '.shop-next-lottery-hero',
    text: '在「抽奖 / 碎片兑换 / 抽奖记录」三个页签之间切换，随时查看抽奖与兑换记录。',
  },
];

/** 首次进入设置页 */
const SETTINGS_TOUR_STEPS = [
  {
    icon: '🔍',
    title: '搜索设置',
    find: () => document.querySelector('.settings-search'),
    text: '直接输入关键词即可定位到对应设置项。',
  },
  {
    icon: '🗂️',
    title: '分类导航',
    find: () => document.querySelector('.settings-nav'),
    text: '外观 / 界面 / 通知 / 游戏 / 快捷键 / 账号 / 入口 / 高级，点击切换分类。',
  },
  {
    icon: '⚙️',
    title: '设置内容',
    find: () => document.querySelector('.settings-content'),
    text: '账号分类下可管理密码、二级密码、登录设备与隐私；高级分类可重放引导或打开教程中心。',
  },
];

/** 首次进入斗地主 */
const DOUDIZHU_TOUR_STEPS = [
  {
    icon: '🃏',
    title: '斗地主大厅',
    find: () => document.querySelector('.ddz-topbar'),
    text: '顶部可返回大厅、切换全屏与查看独立筹码；匹配从游戏大厅发起，支持 AI 补位。',
  },
  {
    icon: '🪙',
    title: '独立筹码',
    find: () => document.querySelector('.ddz-wallet'),
    text: '斗地主使用独立筹码（底注 10），不影响站点星钻与金币，筹码不足可点「领筹码」。',
  },
  {
    icon: '🎮',
    title: '开始对局',
    find: () => document.querySelector('.ddz-stage, .ddz-idle'),
    text: '在游戏大厅选择斗地主并发起匹配，匹配成功后自动进入牌桌。',
  },
];

/** 首次进入消消乐 */
const MATCH3_TOUR_STEPS = [
  {
    icon: '🍬',
    title: '消消乐',
    find: () => document.querySelector('.m3-head'),
    text: '经典三消玩法：交换相邻糖果，凑成 3 个及以上即可消除得分。',
  },
  {
    icon: '🎮',
    title: '选择玩法',
    find: () => document.querySelector('.m3-menu'),
    text: '闯关（关卡目标与三星评价）、无尽（冲高分与三色爽局）、娱乐（肉鸽试炼等）。',
  },
  {
    icon: '🍭',
    title: '闯关模式',
    find: () => document.querySelector('.m3-menu-card'),
    text: '点「闯关」进入关卡，通关可获得星星与奖励；也可以在娱乐里体验肉鸽构筑。',
  },
];

/** 首次进入刷怪肉鸽 */
const SURVIVORS_TOUR_STEPS = [
  {
    icon: '⚔️',
    title: '刷怪肉鸽',
    find: () => document.querySelector('.sv-head'),
    text: '幸存者 like 玩法：武器自动索敌攻击，专注走位与构筑。',
  },
  {
    icon: '🕹️',
    title: '开始游戏',
    find: () => document.querySelector('.sv-panel'),
    text: 'WASD / 方向键或按住画面拖拽移动；击杀怪物升级后三选一强化，定时出现 Boss。',
  },
  {
    icon: '💡',
    title: '操作提示',
    find: () => document.querySelector('.sv-foot'),
    text: 'Esc 暂停；图鉴里可查看武器、天赋与怪物信息。',
  },
];

/** 首次打开聊天面板 */
const CHAT_TOUR_STEPS = [
  {
    icon: '💬',
    title: '聊天面板',
    find: () => document.querySelector('.chat-panel'),
    text: '这里查看大厅频道消息，支持快捷短语与表情。',
  },
  {
    icon: '🔀',
    title: '切换频道',
    find: () => document.querySelector('.chat-channel-selector'),
    text: '在全局频道与局内频道之间切换。',
  },
  {
    icon: '✏️',
    title: '发送消息',
    find: () => document.querySelector('.chat-input-container'),
    text: '输入消息后回车或点发送；快捷短语可一键发送。',
  },
  {
    icon: '👥',
    title: '私信与玩家',
    find: () => document.querySelector('.chat-sidebar'),
    text: '可搜索玩家、私信离线好友，点头像查看主页或加好友（移动端可能收起）。',
  },
];

/** 首次进入游戏大厅 */
const GAMES_TOUR_STEPS = [
  {
    icon: '🎮',
    title: '游戏大厅',
    selector: '.games-hero',
    text: '大厅顶部是标题与二级入口：排行榜、观战和每日一题都在右上角。',
  },
  {
    icon: '🃏',
    title: '选择游戏',
    selector: '.games-pick',
    text: '全部游戏平铺在这里，卡片标注支持的玩法；点任意卡片即可选中并查看详情。',
  },
  {
    icon: '🚀',
    title: '玩法入口',
    selector: '.games-main',
    text: '选中游戏后，这里展示联机匹配、AI 对战或单机入口，以及游戏简介与战绩。',
  },
  {
    icon: '📊',
    title: '侧边信息',
    find: () => document.querySelector('.games-side') || document.querySelector('.games-detail-main'),
    text: '侧边展示当前游戏的相关战绩、天赋或图鉴入口，方便开局前了解进度。',
  },
];

/** 首次进入好友页 */
const FRIENDS_TOUR_STEPS = [
  {
    icon: '💛',
    title: '好友页',
    selector: '.friends-page-head',
    text: '好友页集中管理好友申请与好友列表；右上角可开关好友上线提醒。',
  },
  {
    icon: '📨',
    title: '申请与好友列表',
    selector: '.friends-box',
    text: '上方「好友申请」可同意或拒绝；下方「我的好友」支持私信、挑战、观战与删除，离线好友也能私信。',
  },
  {
    icon: '🔔',
    title: '上线提醒',
    selector: '.friends-notify-toggle',
    text: '开启后好友上线会提醒你，点一下即可切换开关。',
  },
];

/** 首次进入排行榜 */
const LEADERBOARD_TOUR_STEPS = [
  {
    icon: '🏆',
    title: '排行榜',
    selector: '.leaderboard-head',
    text: '这里展示全服玩家的排名与战绩，左上角可返回游戏大厅。',
  },
  {
    icon: '🎮',
    title: '切换榜单',
    selector: '.leaderboard-controls',
    text: '按游戏类型筛选榜单（全部 / 五子棋 / 围棋 / 象棋 / 贪吃蛇 / 消消乐）；选中消消乐后还会出现玩法二级筛选。',
  },
  {
    icon: '🔍',
    title: '搜索玩家',
    selector: '.leaderboard-toolbar',
    text: '查看参与人数，或按昵称搜索指定玩家。',
  },
  {
    icon: '📋',
    title: '榜单与我的排名',
    selector: '.leaderboard-list',
    text: '列表展示排名、昵称与胜率；底部「我的排名」卡片实时显示自己的名次和战绩。',
  },
];

/** 首次进入每日一题 */
const PUZZLE_TOUR_STEPS = [
  {
    icon: '🧩',
    title: '每日一题',
    selector: '.puzzle-card',
    text: '每天一道五子棋或中国象棋残局，有的要连走几步、有的要先防守再反杀。',
  },
  {
    icon: '♟️',
    title: '残局棋盘',
    selector: '.puzzle-board-wrap',
    text: '在棋盘上走出关键一手：五子棋点交叉点落子，象棋点选并拖动或点击走子，走对后自动应招。',
  },
  {
    icon: '🎁',
    title: '奖励说明',
    selector: '.puzzle-meta',
    text: '上方显示题目、奖励与当前状态；每日仅首次通关发放奖励，奖励通过邮件发放。',
  },
];

/** 首次进入帮助/反馈 */
const FEEDBACK_TOUR_STEPS = [
  {
    icon: '🗂️',
    title: '帮助 / 反馈 / 更新日志',
    selector: '.fb-tabs',
    text: '这里分三个标签：帮助查看快捷键与使用说明，反馈提交问题与建议，更新日志查看版本改动。',
  },
  {
    icon: '❓',
    title: '帮助与快捷键',
    selector: '.fb-help',
    before: () => clickFbTab('help'),
    text: '帮助页列出全局快捷键与基础使用说明，忘记按键时可以随时回来查看。',
  },
  {
    icon: '📝',
    title: '提交反馈',
    find: () => document.querySelector('.fb-submit-card') || document.querySelector('.fb-login-tip'),
    before: () => clickFbTab('feedback'),
    text: '选择类型、填写标题与详细描述后提交；下方可查看全部反馈并评论、点赞或回复。',
  },
];

/** 首次进入公告中心 */
const ANNOUNCEMENTS_TOUR_STEPS = [
  {
    icon: '📢',
    title: '公告中心',
    selector: '.announcements-head',
    text: '游戏更新、活动与维护安排都会在这里发布。',
  },
  {
    icon: '🔖',
    title: '按类型筛选',
    selector: '.announcements-tabs',
    text: '可按全部 / 公告 / 更新 / 活动 / 维护筛选公告。',
  },
  {
    icon: '📄',
    title: '公告列表',
    selector: '.announcements-list',
    text: '置顶公告优先展示；内容较长时可点「展开全文」查看完整说明。',
  },
];

/** 首次进入 3D 驾驶 */
const TRAIN3D_TOUR_STEPS = [
  {
    icon: '🚇',
    title: '驾驶 HUD',
    selector: '#hud',
    text: '上方显示当前速度与牵引/制动挡位；按 W / S 调挡，空格回中，G 可切换自动驾驶。',
  },
  {
    icon: '🎛️',
    title: '操作说明',
    selector: '#help',
    text: '这里列出全部按键：倒车、切换视角、昼夜、静音以及鼠标环顾与缩放。',
  },
  {
    icon: '⬅️',
    title: '返回大厅',
    selector: '.train3d-back',
    text: '点左下角「返回游戏大厅」随时离开；右上角设置可调整画质与世界生成参数。',
  },
];

/** 首次进入消消乐图鉴 */
const CODEX_TOUR_STEPS = [
  {
    icon: '📖',
    title: '图鉴与养成',
    selector: '.m3-codex-page-head',
    text: '这里是消消乐肉鸽图鉴与养成整页，左上角可返回上一页。',
  },
  {
    icon: '🗂️',
    title: '图鉴分页',
    selector: '.m3-codex-tabs',
    text: '在天赋、强化、元素、怪物等分页之间切换查看。',
  },
  {
    icon: '✨',
    title: '图鉴内容',
    selector: '.m3-codex',
    text: '点卡片查看详情与数值；天赋页可用天赋点升级，下一局开局生效。',
  },
];

/** 首次进入刷怪肉鸽图鉴 */
const SURVIVOR_CODEX_TOUR_STEPS = [
  {
    icon: '📖',
    title: '图鉴与养成',
    selector: '.m3-codex-page-head',
    text: '这里是刷怪肉鸽的天赋与图鉴整页，左上角可返回上一页。',
  },
  {
    icon: '🗂️',
    title: '分页切换',
    selector: '.m3-codex-tabs',
    text: '在天赋、强化、元素、怪物分页之间切换。',
  },
  {
    icon: '🌟',
    title: '天赋养成',
    find: () => document.querySelector('.m3-codex-top') || document.querySelector('.m3-codex'),
    text: '顶部总览天赋点与养成度；天赋点每局结算发放，升级立即保存、下一局生效。',
  },
];

/** 首次进入个人资料页 */
const PROFILE_TOUR_STEPS = [
  {
    icon: '👤',
    title: '个人信息栏',
    find: () => (document.querySelector('.profile-tab.active') ? document.querySelector('.profile-aside') : null),
    text: '左侧常驻显示头像、昵称、等级、经验与资产概览，所有标签下都能看到。',
  },
  {
    icon: '🗂️',
    title: '标签导航',
    selector: '.profile-tabs',
    text: '右侧标签可切换资料概览、对战历史、邮箱、资产、等级奖励、成就与主题等。',
  },
  {
    icon: '🏆',
    title: '我的成就',
    selector: '.achievements-page',
    before: () => clickProfileTab('我的成就'),
    text: '这里查看已解锁与未解锁的成就、完成进度和奖励。',
  },
  {
    icon: '🎨',
    title: '主题',
    selector: '.theme-grid',
    before: () => clickProfileTab('主题'),
    text: '已拥有的主题可在此切换，也可前往商城获取更多外观。',
  },
  {
    icon: '🎁',
    title: '等级奖励',
    selector: '.profile-reward-ladder',
    before: () => clickProfileTab('等级奖励'),
    text: '达到对应等级即可领取奖励，有可领取奖励时标签上会出现小红点。',
  },
  {
    icon: '📜',
    title: '对战历史',
    selector: '.profile-history-list',
    before: () => clickProfileTab('对战历史'),
    text: '这里按时间查看历史对局记录与结果。',
  },
  {
    icon: '📄',
    title: '资料概览',
    selector: '.profile-content',
    before: () => clickProfileTab('资料概览'),
    text: '点任意标签即可切换，资料概览展示账号信息与各棋种战绩统计。',
  },
];

/** 他人主页（场景触发，无固定路由参数） */
const PLAYER_TOUR_STEPS = [
  {
    icon: '👤',
    title: '玩家信息',
    selector: '.profile-aside',
    text: '这里展示对方的公开资料：头像、昵称、等级、个性签名与资产等。',
  },
  {
    icon: '📊',
    title: '战绩与成就',
    selector: '.profile-main',
    text: '右侧可查看对方的战绩统计、成就与近期对局，不会展示账号密码等敏感信息。',
  },
];

/** 按按钮文本查找元素（对局工具栏等无统一 class 的场景） */
function findBtn(...texts) {
  return [...document.querySelectorAll('button')].find((b) => texts.some((t) => b.textContent.includes(t)));
}

/** 点击个人资料页中指定文本的 Tab（用于从教程中心重看邮件/资产引导） */
function clickProfileTab(label) {
  const tab = [...document.querySelectorAll('.profile-tab')].find((b) => b.textContent.includes(label));
  // 已在该 Tab 时不重复点击，避免重建内容导致当前步骤目标丢失
  if (tab && !tab.classList.contains('active')) tab.click();
}

/** 点击帮助/反馈页中指定 data-tab 的标签（教程重看时用） */
function clickFbTab(tabId) {
  const btn = document.querySelector(`.fb-tab[data-tab="${tabId}"]`);
  if (btn && !btn.classList.contains('active')) btn.click();
}

/** 切换设置页左侧分类（未启用侧边栏时引导到设置页教程入口） */
function clickSettingsCategory(catId) {
  const btn = document.querySelector(`.settings-nav-item[data-settings-cat="${catId}"]`);
  if (btn && !btn.classList.contains('active')) btn.click();
}

/** 切换抽奖屋页签（按完整标签文本匹配，避免「抽奖」误匹配「抽奖记录」） */
function clickLotteryTab(label) {
  const btn = [...document.querySelectorAll('.shop-next-lottery-tabs .shop-next-chip')]
    .find((b) => b.textContent.includes(label));
  if (btn && !btn.classList.contains('active')) btn.click();
}

/** 从抽奖屋资产条读取当前抽奖券数量（用于分支判断，切页签后依然可读） */
function lotteryTicketCount() {
  const node = [...document.querySelectorAll('.shop-next-asset-bar .shop-next-asset')]
    .find((n) => n.textContent.includes('🎫'));
  if (!node) return 0;
  const m = node.textContent.match(/\d+/);
  return m ? Number(m[0]) : 0;
}

/* ===== 引擎状态 ===== */
let active = false;
let mask = null;
let pop = null;
let targetEl = null;
let stepIndex = 0;
let resizeHandler = null;
let keyHandler = null;
let currentSteps = [];
let onFinish = null;
let onGuideEnd = null;

/* ===== 公共 API ===== */

/** 是否已完成主引导 */
export function isOnboardingDone() {
  return localStorage.getItem(DONE_KEY) === '1';
}

/** 标记主引导完成 */
export function markOnboardingDone() {
  localStorage.setItem(DONE_KEY, '1');
}

/** 重置主引导完成标记（用于手动重看） */
export function resetOnboarding() {
  localStorage.removeItem(DONE_KEY);
}

/** 首次登录自动触发主引导（目标元素存在才启动） */
export function startOnboardingIfNeeded() {
  if (active || isOnboardingDone()) return;
  const first = document.querySelector(MAIN_STEPS[0].selector);
  if (!first) return;
  startOnboarding();
}

/** 强制开始主引导 */
export function startOnboarding() {
  startGuide(MAIN_STEPS, () => {
    markOnboardingDone();
    setNavDrawerOpen(false);
    // 完成/跳过主引导后回到游戏大厅
    if (window.location.hash && window.location.hash !== '#/games') {
      window.location.hash = '#/games';
    }
  });
}

/**
 * 场景引导：首次触发后记录标记（v2_tour_<key>），之后不再打扰。
 * 若已有其他引导在运行则本次不触发（也不标记，下次进入仍可触发）。
 */
export function startTour(key, steps, options = {}) {
  if (active) return;
  const flag = `v2_tour_${key}`;
  if (!options.force && localStorage.getItem(flag) === '1') return;
  localStorage.setItem(flag, '1');
  startGuide(steps, options.onFinish || null, options.onStart, options.onEnd);
}

/** 当前是否有引导弹窗打开（供游戏循环暂停用） */
export function isOnboardingActive() { return active; }

/** 给步骤统一补上所属路由（用于从教程中心重看时自动跳转） */
function pageSteps(steps, view) {
  return steps.map((s) => ({ ...s, view: s.view || view }));
}

/** 邮件/资产：先跳到个人资料页并切到对应 Tab，再高亮步骤 */
function withProfileTab(steps, tabLabel) {
  return steps.map((s, i) => (i === 0
    ? { ...s, view: 'profile', viewWait: '.profile-tab', before: () => clickProfileTab(tabLabel) }
    : { ...s, view: 'profile' }));
}

/**
 * 全部教程注册表（教程中心与首次触发共用）
 * kind: 'main' 新手主引导 | 'page' 常驻页面引导（可随时重看） | 'scene' 场景内引导（进入场景时触发）
 */
const TOUR_REGISTRY = [
  {
    id: 'main', kind: 'main', name: '新手主引导', icon: '🧭',
    desc: '从游戏大厅出发，快速认识选游戏、玩法、界面自定义、好友、排行榜、个人资料、设置与教程中心入口（按是否启用侧边栏分支引导）。',
    steps: MAIN_STEPS,
  },
  {
    id: 'shopNext', kind: 'page', name: '新版商城 · 商业街', icon: '🛒', view: 'shop-next',
    desc: '资产条、主推活动、店铺入口、今日精选与商品详情购买。',
    steps: pageSteps(SHOP_NEXT_TOUR_STEPS, 'shop-next'),
  },
  {
    id: 'inventory', kind: 'page', name: '背包', icon: '🎒', view: 'inventory',
    desc: '资产统计、生效中 buff、分类筛选与物品使用/开启。',
    steps: pageSteps(INVENTORY_TOUR_STEPS, 'inventory'),
  },
  {
    id: 'wardrobe', kind: 'page', name: '我的装扮', icon: '👗', view: 'wardrobe',
    desc: '当前形象预览、已拥有外观装备与自定义头像。',
    steps: pageSteps(WARDROBE_TOUR_STEPS, 'wardrobe'),
  },
  {
    id: 'lottery', kind: 'page', name: '抽奖屋', icon: '🎰', view: 'lottery',
    desc: '抽奖说明、保底与抽奖/兑换/记录页签（按是否开放、是否有抽奖券分支引导）。',
    steps: pageSteps(LOTTERY_TOUR_STEPS, 'lottery'),
  },
  {
    id: 'shop', kind: 'page', name: '旧版商城', icon: '🛍️', view: 'shop-legacy',
    desc: '星钻余额、商品分类与购买流程。',
    steps: pageSteps(SHOP_TOUR_STEPS, 'shop-legacy'),
  },
  {
    id: 'mail', kind: 'page', name: '邮箱', icon: '📬', view: 'profile',
    desc: '邮件列表、详情查看与领取奖励。',
    steps: withProfileTab(MAIL_TOUR_STEPS, '邮箱'),
  },
  {
    id: 'assets', kind: 'page', name: '资产明细', icon: '📊', view: 'profile',
    desc: '星钻 / 经验变动记录与来源追溯。',
    steps: withProfileTab(ASSETS_TOUR_STEPS, '资产'),
  },
  {
    id: 'settings', kind: 'page', name: '设置页', icon: '⚙️', view: 'settings',
    desc: '搜索设置、分类导航与账号安全设置。',
    steps: pageSteps(SETTINGS_TOUR_STEPS, 'settings'),
  },
  {
    id: 'match3', kind: 'page', name: '消消乐', icon: '🍬', view: 'match3',
    desc: '玩法选择与闯关入口。',
    steps: pageSteps(MATCH3_TOUR_STEPS, 'match3'),
  },
  {
    id: 'survivors', kind: 'page', name: '刷怪肉鸽', icon: '⚔️', view: 'survivors',
    desc: '开始面板与操作提示。',
    steps: pageSteps(SURVIVORS_TOUR_STEPS, 'survivors'),
  },
  {
    id: 'doudizhu', kind: 'page', name: '斗地主', icon: '🃏', view: 'doudizhu',
    desc: '独立筹码、顶栏工具与匹配入口。',
    steps: pageSteps(DOUDIZHU_TOUR_STEPS, 'doudizhu'),
  },
  {
    id: 'spectate', kind: 'page', name: '观战', icon: '👁️', view: 'spectate',
    desc: '观战列表与进入实时观战。',
    steps: pageSteps(SPECTATE_TOUR_STEPS, 'spectate'),
  },
  {
    id: 'games', kind: 'page', name: '游戏大厅', icon: '🎮', view: 'games',
    desc: '大厅入口、选择游戏、玩法入口与侧边信息。',
    steps: pageSteps(GAMES_TOUR_STEPS, 'games'),
  },
  {
    id: 'friends', kind: 'page', name: '好友', icon: '💛', view: 'friends',
    desc: '好友申请、好友列表操作与上线提醒开关。',
    steps: pageSteps(FRIENDS_TOUR_STEPS, 'friends'),
  },
  {
    id: 'leaderboard', kind: 'page', name: '排行榜', icon: '🏆', view: 'leaderboard',
    desc: '榜单切换、搜索玩家与我的排名。',
    steps: pageSteps(LEADERBOARD_TOUR_STEPS, 'leaderboard'),
  },
  {
    id: 'puzzle', kind: 'page', name: '每日一题', icon: '🧩', view: 'puzzle',
    desc: '残局棋盘操作与奖励说明。',
    steps: pageSteps(PUZZLE_TOUR_STEPS, 'puzzle'),
  },
  {
    id: 'feedback', kind: 'page', name: '帮助与反馈', icon: '📝', view: 'feedback',
    desc: '帮助快捷键、反馈提交与更新日志标签。',
    steps: pageSteps(FEEDBACK_TOUR_STEPS, 'feedback'),
  },
  {
    id: 'announcements', kind: 'page', name: '公告中心', icon: '📢', view: 'announcements',
    desc: '公告类型筛选与列表展开。',
    steps: pageSteps(ANNOUNCEMENTS_TOUR_STEPS, 'announcements'),
  },
  {
    id: 'train3d', kind: 'page', name: '3D 驾驶', icon: '🚇', view: 'train3d',
    desc: '驾驶 HUD、操作说明与返回大厅。',
    steps: pageSteps(TRAIN3D_TOUR_STEPS, 'train3d'),
  },
  {
    id: 'codex', kind: 'page', name: '消消乐图鉴', icon: '📖', view: 'codex',
    desc: '图鉴分页与天赋养成内容。',
    steps: pageSteps(CODEX_TOUR_STEPS, 'codex'),
  },
  {
    id: 'survivorCodex', kind: 'page', name: '刷怪图鉴', icon: '📖', view: 'survivor-codex',
    desc: '天赋与图鉴分页、天赋养成总览。',
    steps: pageSteps(SURVIVOR_CODEX_TOUR_STEPS, 'survivor-codex'),
  },
  {
    id: 'profile', kind: 'page', name: '个人资料页', icon: '📄', view: 'profile',
    desc: '信息栏、标签导航、成就、主题、等级奖励与对战历史。',
    steps: pageSteps(PROFILE_TOUR_STEPS, 'profile'),
  },
  {
    id: 'game', kind: 'scene', name: '棋类对局内', icon: '🖱️',
    desc: '棋盘操作、悔棋提示与认输退出（进入棋类对局时自动触发）。',
    steps: GAME_TOUR_STEPS,
  },
  {
    id: 'snake', kind: 'scene', name: '贪吃蛇对局内', icon: '🐍',
    desc: '分数速度、方向控制与道具重开（进入贪吃蛇对局时自动触发）。',
    steps: SNAKE_TOUR_STEPS,
  },
  {
    id: 'chat', kind: 'scene', name: '聊天面板', icon: '💬',
    desc: '频道切换、发送消息与私信玩家（首次打开聊天面板时触发）。',
    steps: CHAT_TOUR_STEPS,
  },
  {
    id: 'player', kind: 'scene', name: '玩家主页', icon: '👤',
    desc: '他人主页的公开资料与战绩成就（打开玩家主页时触发）。',
    steps: PLAYER_TOUR_STEPS,
  },
];

/** 场景引导标记用的 key（与下方 startXxxTour 一一对应） */
const TOUR_KEYS = TOUR_REGISTRY.filter((t) => t.kind !== 'main').map((t) => t.id);

/** 某个教程是否已完成 */
export function isTourDone(id) {
  if (id === 'main') return isOnboardingDone();
  return localStorage.getItem(`v2_tour_${id}`) === '1';
}

/** 教程中心列表（含完成状态） */
export function getTours() {
  return TOUR_REGISTRY.map((t) => ({
    id: t.id,
    kind: t.kind,
    name: t.name,
    icon: t.icon,
    desc: t.desc,
    view: t.view || '',
    done: isTourDone(t.id),
  }));
}

/** 按注册表 ID 启动教程（force=true 时忽略完成标记，用于重看） */
export function startTourById(id, options = {}) {
  const tour = TOUR_REGISTRY.find((t) => t.id === id);
  if (!tour) return false;
  if (tour.kind === 'main') {
    startOnboarding();
    return true;
  }
  if (options.force) localStorage.removeItem(`v2_tour_${id}`);
  startTour(id, tour.steps, {
    force: !!options.force,
    onFinish: options.onFinish,
    onStart: options.onStart,
    onEnd: options.onEnd,
  });
  return true;
}

/** 重置某个教程的完成状态（下次进入场景会重新触发） */
export function resetTour(id) {
  if (id === 'main') {
    resetOnboarding();
    return;
  }
  localStorage.removeItem(`v2_tour_${id}`);
}

/** 重置全部教程（主引导 + 所有场景引导） */
export function resetAllTutorials() {
  resetOnboarding();
  TOUR_KEYS.forEach((key) => localStorage.removeItem(`v2_tour_${key}`));
}

/** 首次进入对局触发 */
export function startGameTour() { startTour('game', GAME_TOUR_STEPS); }

/** 首次进入贪吃蛇单机触发 */
export function startSnakeTour(options) { startTour('snake', SNAKE_TOUR_STEPS, options); }

/** 首次进入邮件 Tab 触发 */
export function startMailTour() { startTour('mail', withProfileTab(MAIL_TOUR_STEPS, '邮箱')); }

/** 首次进入旧版商城触发 */
export function startShopTour() { startTour('shop', pageSteps(SHOP_TOUR_STEPS, 'shop-legacy')); }

/** 首次进入新版商城触发 */
export function startShopNextTour() { startTour('shopNext', pageSteps(SHOP_NEXT_TOUR_STEPS, 'shop-next')); }

/** 首次进入背包触发 */
export function startInventoryTour() { startTour('inventory', pageSteps(INVENTORY_TOUR_STEPS, 'inventory')); }

/** 首次进入我的装扮触发 */
export function startWardrobeTour() { startTour('wardrobe', pageSteps(WARDROBE_TOUR_STEPS, 'wardrobe')); }

/** 首次进入抽奖屋触发 */
export function startLotteryTour() { startTour('lottery', pageSteps(LOTTERY_TOUR_STEPS, 'lottery')); }

/** 首次进入设置页触发 */
export function startSettingsTour() { startTour('settings', pageSteps(SETTINGS_TOUR_STEPS, 'settings')); }

/** 首次进入斗地主触发 */
export function startDouDiZhuTour() { startTour('doudizhu', pageSteps(DOUDIZHU_TOUR_STEPS, 'doudizhu')); }

/** 首次进入消消乐触发 */
export function startMatch3Tour() { startTour('match3', pageSteps(MATCH3_TOUR_STEPS, 'match3')); }

/** 首次进入刷怪肉鸽触发 */
export function startSurvivorsTour() { startTour('survivors', pageSteps(SURVIVORS_TOUR_STEPS, 'survivors')); }

/** 首次打开聊天面板触发 */
export function startChatTour() { startTour('chat', CHAT_TOUR_STEPS); }

/** 首次进入资产明细 Tab 触发 */
export function startAssetsTour() { startTour('assets', withProfileTab(ASSETS_TOUR_STEPS, '资产')); }

/** 首次进入观战页触发 */
export function startSpectateTour() { startTour('spectate', pageSteps(SPECTATE_TOUR_STEPS, 'spectate')); }

/** 首次进入游戏大厅触发（主引导未完成时让主引导优先，避免抢占） */
export function startGamesTour() {
  if (!isOnboardingDone()) return;
  startTour('games', pageSteps(GAMES_TOUR_STEPS, 'games'));
}

/** 首次进入好友页触发 */
export function startFriendsTour() { startTour('friends', pageSteps(FRIENDS_TOUR_STEPS, 'friends')); }

/** 首次进入排行榜触发 */
export function startLeaderboardTour() { startTour('leaderboard', pageSteps(LEADERBOARD_TOUR_STEPS, 'leaderboard')); }

/** 首次进入每日一题触发 */
export function startPuzzleTour() { startTour('puzzle', pageSteps(PUZZLE_TOUR_STEPS, 'puzzle')); }

/** 首次进入帮助/反馈页触发 */
export function startFeedbackTour() { startTour('feedback', pageSteps(FEEDBACK_TOUR_STEPS, 'feedback')); }

/** 首次进入公告中心触发 */
export function startAnnouncementsTour() { startTour('announcements', pageSteps(ANNOUNCEMENTS_TOUR_STEPS, 'announcements')); }

/** 首次进入 3D 驾驶触发 */
export function startTrain3dTour() { startTour('train3d', pageSteps(TRAIN3D_TOUR_STEPS, 'train3d')); }

/** 首次进入消消乐图鉴触发 */
export function startCodexTour() { startTour('codex', pageSteps(CODEX_TOUR_STEPS, 'codex')); }

/** 首次进入刷怪肉鸽图鉴触发 */
export function startSurvivorCodexTour() { startTour('survivorCodex', pageSteps(SURVIVOR_CODEX_TOUR_STEPS, 'survivor-codex')); }

/** 首次进入个人资料页触发 */
export function startProfileTour() { startTour('profile', pageSteps(PROFILE_TOUR_STEPS, 'profile')); }

/** 首次进入玩家主页触发 */
export function startPlayerTour() { startTour('player', PLAYER_TOUR_STEPS); }

/** 清掉全部场景引导标记（重看引导时用；下次进入对应页面会重新触发） */
export function resetAllTours() {
  TOUR_KEYS.forEach((key) => localStorage.removeItem(`v2_tour_${key}`));
}

/* ===== 引擎实现 ===== */

/** 启动一套引导 */
function startGuide(steps, finishCb, onStartCb, onEndCb) {
  if (active) return;
  // 真正要展示引导时才加载引导样式（已完成引导的用户不再请求）
  loadCss('./src/components/onboarding.css');
  active = true;
  currentSteps = steps;
  onFinish = finishCb;
  onGuideEnd = onEndCb || null;
  stepIndex = 0;
  if (typeof onStartCb === 'function') onStartCb();

  mask = el('div', { class: 'onboarding-mask' });
  pop = el('div', { class: 'onboarding-pop' });
  document.body.append(mask, pop);

  mask.addEventListener('click', (e) => {
    if (e.target === mask) finish();
  });

  resizeHandler = () => showStep(stepIndex);
  window.addEventListener('resize', resizeHandler);

  // 键盘操作：← 上一步，→ / Enter 下一步，Esc 跳过
  keyHandler = (e) => {
    const el = document.activeElement;
    const tag = el && el.tagName ? el.tagName : '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (el && el.isContentEditable)) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      finish();
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      next();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      if (stepIndex > 0) showStep(stepIndex - 1, -1);
    } else if (e.key === 'Enter' && tag !== 'BUTTON') {
      e.preventDefault();
      next();
    }
  };
  window.addEventListener('keydown', keyHandler);

  showStep(0);
}

/** 解析步骤目标元素（selector 或 find） */
function resolveTarget(step) {
  if (step.find) return step.find();
  if (step.selector) return document.querySelector(step.selector);
  return null;
}

/** 步骤条件：when 返回 false 时跳过该步骤（用于分支引导） */
function isStepEnabled(step) {
  if (!step) return false;
  if (step.when === undefined) return true;
  try {
    return typeof step.when === 'function' ? !!step.when() : !!step.when;
  } catch (err) {
    console.warn('[Onboarding] when 求值失败:', err);
    return false;
  }
}

/** 当前满足条件的步骤列表（附带原始下标），用于气泡计数与圆点 */
function getVisibleSteps() {
  return currentSteps
    .map((step, idx) => ({ step, idx }))
    .filter(({ step }) => isStepEnabled(step));
}

/** 渲染当前步骤（若需要跳转视图，先跳转再渲染）；dir 为跳过禁用步骤时的方向 */
function showStep(i, dir = 1) {
  let idx = i;
  if (idx < 0) return;
  if (idx >= currentSteps.length) {
    if (dir > 0) finish();
    return;
  }
  // 分支步骤条件不满足：沿当前方向找下一个可用步骤
  if (!isStepEnabled(currentSteps[idx])) {
    let found = -1;
    for (let j = idx + dir; j >= 0 && j < currentSteps.length; j += dir) {
      if (isStepEnabled(currentSteps[j])) { found = j; break; }
    }
    if (found === -1) {
      if (dir > 0) finish();
      return;
    }
    idx = found;
  }
  const step = currentSteps[idx];
  stepIndex = idx;

  clearHighlight();

  // 需要跳转到其他视图时，等目标出现后再高亮（兼容懒加载路由）
  const currentView = (window.location.hash || '').split('?')[0];
  if (step.view && currentView !== `#/${step.view}`) {
    window.location.hash = `#/${step.view}`;
    if (step.before) {
      // 先等页面渲染（或指定元素出现），执行 before 动作（如切换到指定 Tab），再等目标出现
      waitFor({ selector: step.viewWait || '.profile-tab' }, () => {
        if (!active) return;
        step.before();
        waitFor(step, () => { if (active) renderStep(step); });
      });
      return;
    }
    if (step.selector || step.find) {
      waitFor(step, () => { if (active) renderStep(step); });
    } else {
      setTimeout(() => { if (active) renderStep(step); }, 300);
    }
    return;
  }
  // 已在目标视图：有 before 则先执行（如同视图内切换 Tab），等目标出现再渲染
  if (step.before) {
    step.before();
    if (step.selector || step.find) {
      waitFor(step, () => { if (active) renderStep(step); });
    } else if (active) {
      renderStep(step);
    }
    return;
  }
  renderStep(step);
}

/** 轮询等待步骤目标出现（最多 2s），超时仍渲染（renderStep 会自行跳过缺失目标） */
function waitFor(step, cb, tries = 10) {
  if (resolveTarget(step)) { cb(); return; }
  if (tries <= 0) { cb(); return; }
  setTimeout(() => waitFor(step, cb, tries - 1), 200);
}

/** 高亮目标 + 渲染气泡 */
function renderStep(step) {
  // 高亮目标（只把 static 提升为 relative 以建立层叠上下文；
  // fixed/sticky/absolute 本身已定位，强行改为 relative 会打乱原有位置）
  if (step.selector || step.find) {
    targetEl = resolveTarget(step);
    if (!targetEl) {
      // 目标缺失（如对应模式无该按钮）：跳过该步骤
      next();
      return;
    }
    // 已在视口内的元素不滚动：抽屉把手等绝对定位元素在 fixed 容器里，
    // 触发 scrollIntoView 会让文档跟着滚一段
    const rect = targetEl.getBoundingClientRect();
    const inView = rect.top >= 0 && rect.left >= 0
      && rect.bottom <= window.innerHeight && rect.right <= window.innerWidth;
    if (!inView) targetEl.scrollIntoView({ block: 'center', behavior: 'smooth' });
    if (getComputedStyle(targetEl).position === 'static') {
      targetEl._onbPos = 'static';
      targetEl.style.position = 'relative';
    }
    targetEl.classList.add('onboarding-target');
  }

  // 气泡内容（原生 append 会把 null 变成文本 "null"，无 extra 时不能塞进数组）
  pop.innerHTML = '';
  const text = typeof step.text === 'function' ? step.text() : step.text;
  const extra = typeof step.extra === 'function' ? step.extra(() => showStep(stepIndex)) : null;
  // 分支引导：只把当前满足条件的步骤计入总数与圆点
  const visibleSteps = getVisibleSteps();
  const pos = Math.max(0, visibleSteps.findIndex((v) => v.idx === stepIndex));
  const total = visibleSteps.length || 1;
  const hasPrev = visibleSteps.some((v) => v.idx < stepIndex);
  const hasNext = visibleSteps.some((v) => v.idx > stepIndex);
  const nodes = [
    el('div', { class: 'onboarding-pop-head' }, [
      el('span', { class: 'onboarding-pop-icon' }, step.icon),
      el('div', { class: 'onboarding-pop-title' }, `${pos + 1}/${total} ${step.title}`),
    ]),
    el('div', { class: 'onboarding-pop-text' }, text),
  ];
  if (extra) nodes.push(el('div', { class: 'onboarding-pop-extra' }, extra));
  if (total > 1) {
    nodes.push(el('div', { class: 'onboarding-pop-dots' }, visibleSteps.map((v, vi) => el('button', {
      type: 'button',
      class: 'onboarding-pop-dot' + (v.idx === stepIndex ? ' active' : ''),
      title: `${vi + 1}. ${v.step.title || ''}`,
      'aria-label': `第 ${vi + 1} 步`,
      onClick: () => showStep(v.idx, v.idx > stepIndex ? 1 : -1),
    }))));
  }
  nodes.push(el('div', { class: 'onboarding-pop-hint' }, '← → 切换 · Esc 跳过'));
  nodes.push(el('div', { class: 'onboarding-pop-actions' }, [
    el('button', { class: 'onboarding-pop-skip', onClick: finish }, '跳过'),
    el('div', { class: 'onboarding-pop-nav' }, [
      hasPrev ? el('button', { class: 'onboarding-pop-btn ghost', onClick: () => showStep(stepIndex - 1, -1) }, '上一步') : null,
      el('button', {
        class: 'onboarding-pop-btn',
        onClick: () => (hasNext ? next() : finish()),
      }, hasNext ? '下一步' : '完成'),
    ]),
  ]));
  pop.append(...nodes);

  positionPop();
}

/** 气泡定位：有目标时跟随目标下方/上方（带指向箭头），无目标时居中 */
function positionPop() {
  if (!pop) return;
  const pw = 320;
  const ph = pop.offsetHeight || 190;
  pop.classList.remove('arrow-up', 'arrow-down');

  if (!targetEl) {
    pop.style.top = `${Math.max(12, (window.innerHeight - ph) / 2)}px`;
    pop.style.left = `${Math.max(12, (window.innerWidth - pw) / 2)}px`;
    return;
  }

  const rect = targetEl.getBoundingClientRect();
  let top = rect.bottom + 16;
  let below = true;
  if (top + ph > window.innerHeight - 12) {
    top = Math.max(12, rect.top - ph - 16);
    below = false;
  }
  const left = Math.min(Math.max(12, rect.left + rect.width / 2 - pw / 2), window.innerWidth - pw - 12);
  pop.style.top = `${Math.max(12, top)}px`;
  pop.style.left = `${left}px`;
  pop.classList.add(below ? 'arrow-up' : 'arrow-down');
}

/** 进入下一步（自动跳过条件不满足的分支步骤） */
function next() {
  showStep(stepIndex + 1, 1);
}

/** 清理高亮 */
function clearHighlight() {
  if (targetEl) {
    // 离开侧边栏内的步骤时收起抽屉，避免遮挡后续步骤
    if (targetEl.closest && targetEl.closest('.nav-drawer')) setNavDrawerOpen(false);
    targetEl.classList.remove('onboarding-target');
    if (targetEl._onbPos) {
      targetEl.style.position = targetEl._onbPos;
      delete targetEl._onbPos;
    }
    targetEl = null;
  }
}

/** 结束引导 */
function finish() {
  if (!active) return;
  active = false;
  clearHighlight();
  if (mask) mask.remove();
  if (pop) pop.remove();
  mask = null;
  pop = null;
  if (resizeHandler) {
    window.removeEventListener('resize', resizeHandler);
    resizeHandler = null;
  }
  if (keyHandler) {
    window.removeEventListener('keydown', keyHandler);
    keyHandler = null;
  }
  const cb = onFinish;
  const endCb = onGuideEnd;
  onFinish = null;
  onGuideEnd = null;
  currentSteps = [];
  if (endCb) endCb();
  if (cb) cb();
}
