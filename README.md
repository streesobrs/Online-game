# 多棋种联机大厅

## 项目简介

多棋种联机大厅是一个基于 Node.js、Express 和 Socket.io 的在线游戏服务器，支持多种棋类 / 益智 / 单机游戏的实时联机对战，配套账号与安全、商城与抽奖、成就、社交、后台管理、自动更新等完整系统。前端采用原生 HTML / JavaScript（无构建步骤），`client` 为旧版多页客户端（已冻结），`client-v2` 为模块化新版 SPA（主要开发方向）。

**当前版本**：v1.7.0（Build 952）
**README 更新时间**：2026-12-30

## 功能特性

### 游戏与玩法
- **联机棋类 / 休闲对战**：五子棋、围棋、中国象棋、贪吃蛇（服务端 `GameManager` 维护棋盘与胜负判定）
- **斗地主**：3 人房间制联机 + AI 补位，叫分 / 出牌 / 不出 / 托管 / 记牌器，独立 `ddz_*` 事件与欢乐豆经济（`DdzEconomyManager`）
- **消消乐**：闯关、无尽、无尽三色、肉鸽试炼（限步冲层、层间祝福、局内任务、Boss、角色与熟练度），配套精华 / 祝福解锁升级 / 共鸣树等局外养成与图鉴
- **刷怪肉鸽（幸存者 like）**：Canvas 2D 单机玩法，自动索敌射击、升级三选一、元素反应（超载 / 融化 / 超导 / 冻结 / 碎冰）、天赋与怪物 / 强化图鉴、云存档
- **3D 火车驾驶**：基于本地 Three.js 的单机驾驶玩法，含物理引擎、自动驾驶、音效系统

### 实时对战与对局体验
- 在线匹配、好友挑战、AI 对战（简单 / 中等 / 困难 / 进化四档，worker_threads 独立线程计算）、观战与观战弹幕、断线重连与进行中对局快照恢复
- **AI 在线学习（五子棋 / 中国象棋 / 围棋）**：仅困难与进化档参与，三棋种各自拥有独立权重文件 `data/ai_models/{gobang,chinese-chess,go}.json`，按「相对优势信用分配」比较实际着法与同局面备选着法，结合对局胜负在线微调评估权重（带特征中心化与连败阻尼），并积累开局库 / 局面统计；`GET /api/ai/model`（可按 `?gameType=` 筛选）查看进化状态，`POST /api/ai/model/reset`（可传 `gameType` 或 `all`）重置为基线
- **进化档强化引擎**：`ai/GobangEvolve.js`（必胜战术、VCF 连续冲四逼胜 + 迭代加深 Alpha-Beta）、`ai/ChessEvolve.js`（将杀识别 + 时间预算迭代加深 Alpha-Beta）；围棋统一由 `modules/go/GoRules.js`（服务端权威规则：提子 / 禁自杀 / 简化打劫 / 中国规则数子，白贴 7.5 目）与 `ai/GoAI.js` 承担四档 AI（提子、打吃、救子、气、连接/分断、星位三四线布局、势力评估 + hard 两层 / evolve 迭代加深 2~4 层 Alpha-Beta、残局停一手 Pass），`ai/GoEvolve.js` 作为进化档兼容层并复用在线学习权重；五子棋与象棋困难档保持原搜索算法不变
- 悔棋 / 提示 / 重置投票、道具使用、对局活跃续期心跳、每日一题（五子棋 / 中国象棋残局）、游戏全屏与对局快捷键
- 游戏内快捷反馈：各游戏注册对局上下文，提交时附带调试数据，后台可查看与处理

### 账号与安全
- 注册 / 登录 / 游客登录、JWT 会话 Token、会话失效统一处理、登录失败限流、登录 IP 与登录设备管理（设备级踢出）
- 二级密码、密码找回与改密、VIP 会员、账号等级与经验、经验倍率日历（节假日加成）、隐私设置与个人主页
- 自定义头像（含 FFmpeg GIF 压缩）、头像框、皮肤 / 背景 / 称号与界面自定义

### 经济、商城与社交
- 星钻货币与交易流水、动态价格商店、经验道具、背包礼包、兑换码、签到与每周 / 每日任务
- 商城新旧共存：`features/shop` 已冻结保留，新版消费中心（`features/shop-next`、背包 `inventory`、装扮 `wardrobe`、抽奖 `lottery`）并行开发，可在设置中切换
- 抽奖系统（奖池、抽奖券、兑换、记录）、全局 / 游戏 / 私聊、好友上线提醒、邮件（含重要邮件与定时邮件）、公告与全局公告弹窗、用户反馈（投票 / 评论 / 楼中楼）

### 成就、排行与运维
- 成就徽章与进度、对局结算弹窗、多游戏排行榜与消消乐多玩法细分排行、战绩与回放
- 管理后台（独立 `/admin` 命名空间）：仪表盘、对局 / 账号 / 聊天 / 反馈 / 邮件 / 成就管理、操作日志、维护模式、版本与更新管理
- 主题系统（服务端 JSON + CSS 驱动）、版本号管理、更新包上传 / 校验 / 回滚、Git 一键自动更新、独立更新进程（`updater/`）、在线更新日志与客户端更新差异弹窗、新手引导教程中心

## 版本更新日志

> 完整逐条更新日志由 git 提交记录自动生成（`npm run changelog`），产物为 `client-v2/src/config/changelog.js`，由前端直接 import。遵循 [提交规范](.trae/rules/git-commit-message.md)。

### v1.7.0（Build 790 ~ 952，2026-09-27 ~ 2026-12-23）
- **Build 952**：新增登录设备管理与设备级会话踢出、新手引导教程中心、逆转胜成就判定、统一 `Asia/Shanghai` 成就时区
- **Build 950**：开发新版商城独立系统（商业街首页、商品目录 / 详情、背包视图、抽奖并发锁、货架热更新、新旧商城切换）
- **Build 948 / 944**：样式按需加载（`lazyCss`）、断线重连与挂机踢出区分恢复、侧边栏分组与主题切换、多模块移动端适配（含斗地主）
- **Build 943 / 942 / 929**：DataStore 单条缓存与操作日志索引重构、后台快照缓存与排行榜短 TTL 缓存、异步密码哈希；修复登录态失效误判与会话竞态，统一 `session_expired` 处理
- **Build 941 / 931 / 928**：游戏内快捷反馈系统与斗地主独立经济模块、客户端更新差异弹窗、全局公告弹窗与重要邮件
- **Build 923 / 920 / 918 / 915**：斗地主与斗地主 / 刷怪肉鸽成就和战绩、元素反应与怪物 / buff 图鉴详情、属性派生体系与伤害乘区、游戏音效 / 对局快捷键 / 排行榜搜索
- **Build 910 / 907 / 905 / 903**：主题系统重构为服务端驱动、肉鸽同层任务链与定向调配、刷怪肉鸽云存档、独立更新进程
- **Build 899 / 891 / 886 / 878 / 872 / 865**：刷怪肉鸽局外天赋与图鉴、斗地主与刷怪肉鸽上线、每日一题与每周任务、公告功能、观战弹幕与好友上线提醒、GitHub 加速代理
- **Build 862 ~ 790**：兑换码与抽奖、Git 自动更新、3D 火车驾驶、贪吃蛇单机模式、肉鸽角色扩展（3→7）与进阶 / 硬核玩法、每日任务改为每周任务、会话令牌安全重构

### v1.6.1
- **Build 789**：重构肉鸽养成系统，图鉴界面改为 5 个分页（养成 / 里程 / 祝福 / 遗物 / 任务），新增共鸣树左右分栏与红点提醒
- **Build 783**：新增经验倍率日历与 `/api/multiplier-calendar` 接口，多年份节假日缓存
- **Build 779**：新增自定义快捷键（个人资料页改键、冲突检测与重置）
- **Build 770 / 760 / 753**：消消乐肉鸽玩法、局外养成、成套成就与排行榜、对局活跃续期心跳
- **Build 745 / 737 / 728**：消消乐玩法、全局抽屉布局与界面自定义、账号条与更新日志页重构

### v1.6.0
- 排行榜系统重构，新增文件 diff 查看功能；后台增加仪表盘最近游戏数据接口；Myers diff 改为迭代并替换为第三方 `diff` 库

### v1.5.0
- 系统维护、自动更新与管理员更新面板；对局管理后台、操作日志、观战系统

### v1.4.0
- 成就徽章、邮件、背包礼包、贪吃蛇、自定义头像与头像框、VIP、断线重连、象棋 AI 重构、动态价格商店与经验道具

### v1.3.0（2026-03-22）
- 主题配置迁移到 JSON 并新增 `ThemeManager`；账号认证优化（前端仅保存 token，修复「幽灵游客账号」）；pkg 打包配置与 `.gitignore` 优化

### v1.2.0（2026-03-16）
- 初始版本发布：五子棋、围棋、象棋联机对战，账号 / 聊天 / 成就 / 管理员功能

## 技术栈

- **后端**：Node.js 18+, Express 4, Socket.io 4, `worker_threads`（AI 计算）、JSON 文件持久化（`DataStore`）
- **前端**：原生 HTML / CSS / JavaScript（ES Modules，无打包器）；`client-v2` 采用 hash 路由 + 视图 / 样式懒加载、集中 Store + EventBus，Socket 接收事件统一转发为 EventBus 事件；Three.js 本地化引入
- **运行时依赖**（见 `package.json`）：
  - `compression` ^1.8.2、`cors` ^2.8.5、`diff` ^9.0.0、`express` ^4.22.3
  - `helmet` ^7.1.0、`jsonwebtoken` ^9.0.3、`socket.io` ^4.8.4、`yauzl` ^3.4.0
- **开发 / 打包依赖**：`nodemon` ^3.0.1、`pkg` ^5.8.1

## 安装和运行

### 前提条件

- Node.js 18.x 或更高版本
- git（运行 `npm start` / `npm run dev` 时会自动从提交记录生成前端更新日志）
- 可选：FFmpeg（用于 GIF 头像压缩）

### 安装步骤

```bash
git clone https://github.com/streesobrs/Online-game.git
cd Online-game
npm install
npm start          # 生产模式（prestart 自动生成更新日志）
npm run dev        # 开发模式（nodemon 自动重启）
```

默认端口 8080，可用 `PORT` 环境变量覆盖；数据存储根目录可用 `STORAGE_ROOT` 覆盖。访问路径：

| 路径 | 说明 |
|------|------|
| `http://localhost:8080/` | v1 旧版客户端（已冻结） |
| `http://localhost:8080/beta` | v2 新版客户端（主开发入口） |
| `http://localhost:8080/preview` | v2 预览入口（同 `client-v2`） |
| `http://localhost:8080/admin` | 管理后台 |
| `http://localhost:8080/docs` | 服务端接口文档页 |
| `http://localhost:8080/health` | 健康检查 |

Windows 下也可直接运行 `start.bat` / `start.ps1`。

## 目录结构

```
├── server/                      # 服务端
│   ├── server.js                # 服务端入口：Express 路由、Socket.io 主命名空间与 /admin 命名空间
│   ├── config.js                # 全局配置（端口、鉴权、经验/奖励、商城、肉鸽养成、超时、更新等）
│   ├── version.json             # 版本号唯一数据源（major/minor/patch/build）
│   ├── admin.html / docs.html   # 管理后台 / 接口文档页
│   ├── update-whitelist.json    # 在线更新白名单
│   ├── modules/                 # 业务模块
│   │   ├── GameManager.js             # 1v1 对局、匹配、悔棋、观战、结算
│   │   ├── DouDiZhuManager.js / DdzEconomyManager.js  # 斗地主房间与经济
│   │   ├── AIManager.js / AIWorker.js # AI 算法与 worker_threads 计算线程
│   │   ├── AILearningManager.js / ai/OnlineModel.js # 多棋种在线学习管理与通用学习核心
│   │   ├── ai/GobangModel.js / ChessModel.js / GoModel.js  # 三棋种可学习权重与统计模型
│   │   ├── ai/GoAI.js                  # 围棋四档 AI（先验评估 + Alpha-Beta 搜索 + 停一手）
│   │   ├── go/GoRules.js               # 围棋服务端权威规则（提子 / 禁自杀 / 打劫 / 数子）
│   │   ├── ai/GobangEvolve.js / ChessEvolve.js / GoEvolve.js # 进化档强化引擎（GoEvolve 为 GoAI 兼容层）
│   │   ├── AccountManager.js          # 账号、会话、设备、邮件、背包、商城逻辑
│   │   ├── AchievementManager.js / achievementIds.js  # 成就定义与判定
│   │   ├── ShopManager.js / LotteryManager.js          # 商城与抽奖
│   │   ├── UserManager.js / FriendsManager.js / ChatManager.js
│   │   ├── AdminManager.js / OperationLogger.js / runtimeConfig.js
│   │   ├── AnnouncementManager.js / FeedbackManager.js / GameFeedbackManager.js
│   │   ├── ThemeManager.js / VersionManager.js
│   │   ├── UpdateManager.js / GitUpdateManager.js
│   ├── config/                  # 配置资源
│   │   ├── themes/              # 主题 JSON + CSS
│   │   ├── shop/                # 商城 / 道具 / 外观 / 礼包 / VIP / 抽奖配置
│   │   ├── levelExp.json / holidayCache.json / redeemCodes.json
│   ├── utils/                   # dataStore、logger、sessionToken、clientIp、deviceInfo 等
│   ├── scripts/gen-changelog.js # 从 git 提交生成前端更新日志
│   ├── workers/update-worker.js # 独立更新进程
│   ├── assets/                  # 服务端静态资源（徽章等）
│   └── logs/                    # 服务端日志
├── client/                      # v1 旧版前端（/ 访问，已冻结）
├── client-v2/                   # v2 模块化前端（/beta、/preview 访问）
│   ├── index.html               # 入口：importmap（本地 Three.js）、常驻样式、modulepreload
│   ├── src/
│   │   ├── main.js              # 前端入口：初始化顺序、路由注册与视图懒加载
│   │   ├── core/                # socket、api、router、store、auth、eventBus、shortcuts、lazyCss 等
│   │   ├── data/navItems.js     # 导航 / 快捷键 / 抽屉 / 路由别名的元数据单一来源
│   │   ├── games/               # gobang、go、chinese-chess、snake、doudizhu、match3、survivors、train3d
│   │   ├── features/            # games（统一大厅）、auth、lobby、shop / shop-next、lottery、chat、
│   │   │                        # friends、leaderboard、spectate、profile、admin、tutorial 等
│   │   ├── components/          # modal、toast、userCard、onboarding、shortcutEditor 等
│   │   ├── layouts/             # 全局抽屉与顶部导航布局
│   │   ├── config/changelog.js  # 自动生成的更新日志（勿手动编辑）
│   │   ├── styles/ / utils/
│   │   └── tests/               # 消消乐 / 3D 驾驶的引擎与数值测试
│   ├── themes/                  # 前端主题资源
│   └── vendor/three/            # 本地 Three.js 模块（离线可用）
├── updater/updater.js           # 独立更新器
├── update/                      # 更新包目录（backup / temp / uploads，运行时产生）
├── data/                        # 运行时 JSON 数据（账号、对局、邮件、背包、各类存档，不纳入版本库）
├── logs/                        # 运行日志（不纳入版本库）
├── docs/                        # 设计 / 开发方案与审查文档
├── package.json / package-lock.json
├── start.bat / start.ps1        # Windows 启动脚本
├── build-exe.bat                # 构建 EXE
└── package.bat / migrate-data.bat / migrate-data.ps1  # 打包发布与数据迁移脚本
```

## 版本号与更新日志

- 版本号保存在 `server/version.json`（`major.minor.patch` + 自增 `build`），由 `VersionManager` 与 `server/config.js` 管理。
- 更新日志由 git 提交记录生成，遵循 [提交规范](.trae/rules/git-commit-message.md)：

```bash
npm run changelog                 # 全量生成
npm run changelog -- --limit=50   # 只取最近 50 条
```

产物为 `client-v2/src/config/changelog.js`，由前端直接 import；`npm start` / `npm run dev` 会通过 `prestart` / `predev` 自动执行。

## 主题系统

项目采用服务端驱动的 JSON 主题配置，主题文件位于 `server/config/themes/`（每个主题对应一个 `.json` 和可选 `.css`）。

### 添加新主题

1. 在 `server/config/themes/` 下创建新的 JSON 文件，例如 `mytheme.json` 与 `mytheme.css`
2. 按以下格式配置主题：

```json
{
  "id": "mytheme",
  "name": "我的主题",
  "description": "主题描述",
  "background": "背景样式",
  "primaryColor": "#主色调",
  "secondaryColor": "#次要颜色",
  "effects": {
    "global": { },
    "board": { },
    "pieces": { },
    "cells": { }
  },
  "boardBackground": { },
  "pieceColor": { },
  "uiColors": { }
}
```

3. 重启服务器或调用 `/api/themes/reload` 重新加载主题

### 主题 API

- `GET /api/themes` — 获取所有主题列表
- `GET /api/themes/:id` — 获取指定主题详情
- `POST /api/themes` — 添加新主题
- `PUT /api/themes/:id` — 更新主题
- `DELETE /api/themes/:id` — 删除主题
- `POST /api/themes/reload` — 重新加载主题

## 主要接口概览

- **HTTP API**：更新系统 `/api/update/*`、Git 更新 `/api/update/git/*`、商店与抽奖 `/api/shop/*`、账号安全 `/api/account/secondary-password` 与 `/api/account/devices`、排行榜 `/api/leaderboard*`、主题 `/api/themes*`、邮件 `/api/mails/*`、好友 `/api/friends/*`、反馈 `/api/feedbacks` 与 `/api/game-feedbacks`、公告 `/api/announcements`、对局历史与回放 `/api/games/*`、刷怪肉鸽云存档 `/api/survivors/*`、管理后台 `/api/admin/*` 与 `/api/system/*`。
- **Socket.io 主命名空间**：登录与账号（`client_connect`、`account_login`、`guest_login`）、匹配走子（`match_request`、`move`、`game_result`、`undo_*`）、AI 对战（`ai_game_*`）、贪吃蛇（`snake_*`）、消消乐（`match3_*`）、观战（`spectate_*`）、聊天（`chat_*`）、斗地主（`ddz_*`）。完整清单见 `server/server.js` 与 `docs/client-v2-开发文档.md` 附录。
- **Socket.io `/admin` 命名空间**：后台登录、踢人 / 禁言、系统配置、邮件与成就下发、日志订阅、更新包管理等。

## 构建与打包

```bash
npm run pkg        # 打包为 Windows 可执行文件，产物位于 dist/game-server.exe
package.bat        # 生成发布压缩包（供在线更新使用）
```

更多说明见 `docs/打包说明.md`。`docs/` 目录还包含各玩法开发方案、平衡性调整记录与成就审查等设计文档。

## 如何贡献

1. Fork 项目
2. 创建特性分支（`git checkout -b feature/AmazingFeature`）
3. 按 [提交规范](.trae/rules/git-commit-message.md) 提交更改（更新日志由提交信息生成）
4. 推送到分支并打开 Pull Request

## 许可证

本项目采用 MIT 许可证 - 详情请参阅 LICENSE 文件

## 联系方式

- 项目链接：https://github.com/streesobrs/Online-game
