# Desktop 0.3.0-rc.2 本地插件兼容修复

日期：2026-12-14。实际安装 Desktop 的 Host Runtime 为 `0.3.0-rc.2`。

## 问题与原因

- 左下角「项目打包 / 会话看板 / 任务看板 / 闲庭信步 / 饭否午晚」入口被压成一行，标签只剩一个字加省略号。DSH 从 0.2.3-alpha.2 起给 list slot 的每个注册项包了一层 `[data-slot-item]`；共用样式的 `[data-slot="sidebar.footer.action"]:has(> .dshx-entry)` 不再匹配，0.3 官方 `.footerActions` 又是横向 flex，于是所有按钮被平分宽度并截断。
- 「最近会话」客户端注册存在但渲染时被 Slot 错误边界摘除。DSH 0.3 把会话状态表拆成了独立的 `uiSession.sessionStatus` 服务；组件里读取 `ctx.get('uiSession').sessionStatus` 时，Cordis 报 `cannot get property "uiSession.sessionStatus" without inject`。
- 「闲庭」宿主端和客户端 bundle 都在、资源路由也返回 200，但客户端从未注册任何 Slot。它在 `apply` 一开始就读取 `ctx.uiSession?.sessionStatus`，遇到同一个无注入访问错误，插件应用中断，后续入口注册全部没有执行。
- 0.3 的版本准入同时拒绝了 `@iroha1145/dsh-modern-ui@0.1.25`、`dshmarket@1.86.0`、`dsh-config-manager@0.10.0`（以及已禁用的 `ds-harness-remote@0.6.4`）；这属于宿主按版本范围的正常拒载，不是本次本地源码修复范围内的问题。

## 修改

- `shared/sidebar.css`：底部入口选择器同时匹配旧直接子元素和 DSH 0.2.3-alpha.2+ 的 `[data-slot-item]` 包装；用 `scripts/sync-sidebar-style.mjs` 同步到 6 个插件。
- `dsh-sidebar-recents`：通过 `ctx.get('uiSession.sessionStatus')` 读取状态服务，保留旧版 `uiSession.sessionStatus` 属性作为回退；工作区 chrome 适配器兼容 `[data-slot-item]` 根并保持 portal 与原生工作区并列；补了一项包装结构回归测试。
- `dsh-vibe-reader`：在 `apply` 中用 `ctx.get('uiSession.sessionStatus')` 读取状态服务，不再直接访问受注入保护的服务属性；补充回归测试。
- `scripts/check-dsh-compatibility.cjs`：跳过没有 `package.json` 的 `worker-dispatch` 目录；把会话状态接口检查迁到 `dsh-client-ui-session-status`（该包以 `super(ctx,` 加服务名 `uiSession.sessionStatus` 注册），其余 0.3 接口检查保持。
- 更新 `dsh-project-package` 与 `dsh-sidebar-recents` 在 `~/.dsh/local-plugins` 下的 `dist/client.js` 副本；其余插件经 junction 直接指向本仓库源码。

## 验证

- 运行中页面（HMR 后）实时 Slot 树：`sidebar.footer.action` 的 5 个本地入口均 active；`sidebar-recents`、`vibe-reader` 的 footer 注册均 active；`dsh-vibe-reader` 同时出现在 `main`、`conversation.session.header.utilities` 和 `sidebar.right.pane.tab`。
- 实时 DOM：底部入口区为 `flex-direction: column`，5 个入口均为 248px 宽 × 38px 高，`项目打包 / 会话看板 / 任务看板 / 闲庭信步 / 饭否午晚` 标签完整；最近会话的 `.dsr-lower`、工作区折叠按钮和最近列表都已渲染。
- 修复后未在探针捕获到新的客户端 `console.error` / 未处理 rejection；调试探针已从源码和安装文件移除（页面刷新前，旧实例的内存钩子可能仍在）。
- 测试：sidebar-recents 25/25（含新增 wrapper 用例）、check-dist 通过；project-package 12/12、构建通过；jira-flow 59/59、TypeScript 检查与构建通过；vibe-reader 87/87；codex-monitor 91/91（使用 Desktop 自带 Node 24，系统 Node 20 缺少 `node:sqlite` 会导致已有用例失败）；meal-panel 与各修改客户端通过 `node --check`。
- `scripts/Check-DshCompatibility.ps1`：运行时 `0.3.0-rc.2`，仓库 6 个本地插件均 compatible，7 组客户端与 6 组宿主接口特征通过，`exemptionsUsed: false`。

本次没有修改官方安装包，也没有启用版本豁免。页面刷新后调试探针残留的内存钩子会一并清除；插件本身已通过 HMR 生效。

## 同日第二轮：入口与依赖收敛（当前状态）

第一轮修复之后，继续在本地完成了入口与依赖收敛。以下内容取代上一节中关于六个插件共用样式消费者和入口位置的描述；上一节保留为历史记录。

### 入口与共享源码

- 四个全局主面板改由 DSH 0.3 原生 `sidebar.panellist` 承载：`dsh-project-package`（order 20）、`codex-monitor`（30）、`jira-flow`（40）、`dsh-vibe-reader`（50）。宿主负责导航行、图标尺寸、标签和选中态，插件只提供图标组件和面板本体。四者不再注册 `sidebar.footer.action`，消除了自绘入口在 `[data-slot-item]` 包装和宽窄侧栏下的布局维护。
- 页脚 action 中本地插件只保留饭否午晚（可见摘要栏）和最近会话（不可见生命周期挂载）；其余为官方 `cordis-panel`。
- 新增 `shared/sidebar-entry.js` + `shared/sidebar-entry.d.ts`，统一 `main` / `sidebar.panellist` / 页脚 action 的注册。构建型插件在构建时直接 import；三个手写单文件客户端由 `scripts/sync-sidebar-entry.mjs` 在标记处内联。共享源码没有变成运行期依赖。共享样式消费者缩减为 `meal-panel` 和 `dsh-sidebar-recents`，`scripts/sync-sidebar-style.mjs` 同步更新。
- 会话看板、闲庭信步、最近会话移除对 `@deepseek-ai/dsh-client-ui-primitives` 的直接依赖：看板和闲庭改用本地 SVG/按钮，最近会话状态点改为本地 `.dsr-state-dot`（保留 reduced-motion 处理）；相关测试、构建 external 清单和 dist 检查桩同步清理。

### 服务与 DOM 兼容

- 最近会话优先使用 0.3 的 `useSessionStatus` 标准 prop，旧宿主回退到 `ctx.get('uiSession.sessionStatus')` / `uiSession.sessionStatus`。
- 闲庭保留 `ctx.get` 状态读取，并用 `ctx.inject(['uiSession.sessionStatus'], ...)` 在服务晚激活时重新绑定 tracker；`createTracker` 增加 `setSource`。右侧栏 `mounted` 快照缺失时跳过会话跟随，不再抛错。
- 任务看板新增 `src/client/host.ts` 兼容层，集中处理 Session binding 与右侧栏：`mounted` 缺失时回退当前 Session key，`openTabs` 缺失时按新标签打开；`openTab` 缺失时在切换主面板前给出明确错误。`composer.ts` 也通过 `currentBinding` 读取绑定。
- 最近会话的 DOM chrome 优先查找 `data-sidebar-workspace-header`、`data-sidebar-list-area`，并优先匹配 `*_sectionLabel` / `*_searchSlot`；旧结构（`.root`、首个子元素、首个 span/div）以及 `[data-slot-item]` 包装仍作为回退。测试 fixture 同时覆盖稳定的 data-* 结构和旧结构。

### 版本、清单与验证

- `engines.dsh`：项目打包、闲庭改为 `>=0.3.0-rc.2`；会话看板、任务看板、饭否午晚补齐 `>=0.3.0-rc.2`；最近会话保留 `>=0.2.1-rc.3`，因为它的状态 prop 和 DOM 数据都有旧宿主回退。`dsh.manifestVersion: 1` 一并补齐。
- 版本：项目打包 0.2.0、会话看板 0.7.0、闲庭信步 0.2.0、饭否午晚 1.0.1、最近会话 0.1.12。任务看板客户端入口已迁移，但本工作区仍有未提交的版本功能开发（CLI、Host、MCP 等），其版本号保持 0.1.8，没有改动这些既有文件中的发布字符串。因此 `docs/installation/latest.json` 等安装回执仍保留为上一次正式安装记录；本次是本地源码同步，没有重写 profile 包清单或安装记录。
- `scripts/check-dsh-compatibility.cjs` 增加 `sidebar.panellist` 接口特征和 `>=0.3.0-rc.2` 准入断言，并保留最近会话旧宿主范围检查。
- 新增 `scripts/Verify-LocalPlugins.ps1`：统一执行共享源同步检查、构建、六个插件的 Node 测试、0.3 兼容检查，以及 profile 中六个插件安装副本与源码的一致性比对。2026-12-14 实跑全部通过；项目打包 12/12、会话看板 93/93、任务看板 63/63（含新增入口注册测试）、闲庭 88/88、最近会话 25/25、饭否三个测试脚本通过。Python 引擎套件仍由各插件自带的 `verify.ps1` 单独执行，不在默认脚本内。
- 饭否午晚浮层由底栏行宽（复用 12px 基础字号）改为独立可读面板：宽度在底栏宽度之上抬到 600–680px，并按视口收敛；标题/日期/餐次/按钮/日期胶囊/批量区同步放大，定位改为纯函数并补了布局测试。刷新客户端加载新 bundle 后，Windows UI Automation 读到浮层对话框为 600 CSS px 宽（150% 缩放下 900 物理像素），此前只能复用约 337 CSS px 的底栏宽度；会话视图已恢复，浮层保持展开。该调整仍属于 1.0.1 本地未提交批次，没有再次提升版本号。
- 运行中页面（HMR 后）的实时 Slot 树：`sidebar.panellist` 全部 active，顺序为 plugins(0)、schedules(10)、dsh-project-package(20)、codex-monitor(30)、jira-flow(40)、dsh-vibe-reader(50)；`sidebar.footer.action` 本地只剩 sidebar-recents(20)、meal-panel(50)，与官方 cordis-panel 并列；`main` 中项目打包、会话看板、任务看板、闲庭信步四项均 active。
- 用 Windows UI Automation 只读读取实际窗口：原生导航中可见「插件 / 项目打包 / 会话看板 / 任务看板 / 闲庭信步」五个条目，项目打包的旧自绘按钮「打开项目打包看板」已消失；底部只剩饭否午晚等页脚内容，工作区和最近会话列表正常渲染。
- 项目打包、最近会话两个复制安装插件的 `package.json`、README 和 dist 已同步到 `~/.dsh/local-plugins`；`Verify-LocalPlugins.ps1` 的安装副本比对通过。其余插件经 junction 直接使用仓库源码。`Check-DshCompatibility.ps1` 在运行时 `0.3.0-rc.2` 下显示 6 个插件 compatible，7 组客户端 / 6 组宿主接口特征通过，`exemptionsUsed: false`。
