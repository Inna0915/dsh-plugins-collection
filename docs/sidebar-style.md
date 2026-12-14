# 左栏样式与入口约定

本仓库的插件往 DSH 左栏放东西时，共用两类只在构建期使用的源码：

- **`shared/sidebar.css`**：页脚 action 入口样式，以及最近会话使用的左栏几何变量。
- **`shared/sidebar-entry.js`**（附 `sidebar-entry.d.ts`）：`main`、`sidebar.panellist` 和页脚 action 的注册助手。

DSH 0.3 起，项目打包、会话看板、任务看板、闲庭信步的主入口由原生 `sidebar.panellist` 绘制，宿主负责按钮、图标尺寸、标签和选中态；插件只注册面板本体与图标，不再自绘入口，也不再读取 `usePanelInfo` 来设置 `aria-current`。本仓库的页脚入口现在只剩饭否午晚，以及最近会话的不可见生命周期注册。

## 怎么改、怎么同步

1. 只改共享源，不在生成的副本里手改。
2. 样式：运行 `node scripts/sync-sidebar-style.mjs`。它把 `shared/sidebar.css`（去注释、压成一行）写进插件源码里的 `/* @sidebar-style */ "…" /* @sidebar-style-end */` 处。
3. 入口助手：构建型插件（dsh-project-package、jira-flow、dsh-sidebar-recents）直接 import `shared/sidebar-entry.js`；三个单文件手写客户端（codex-monitor、dsh-vibe-reader、meal-panel）由 `node scripts/sync-sidebar-entry.mjs` 内联到 `/* @sidebar-entry */` 标记之间。
4. 需要构建的插件重新构建；复制安装的 dsh-project-package、dsh-sidebar-recents 把 `dist` 和 `package.json` 同步到 `~/.dsh/local-plugins/<插件>/`。其余插件由 junction 直接加载本仓库源码。
5. `node scripts/sync-sidebar-style.mjs --check` 与 `node scripts/sync-sidebar-entry.mjs --check` 检查共享源是否同步；`pwsh -NoProfile -File scripts/Verify-LocalPlugins.ps1` 会统一执行这些检查和安装副本比对。

样式消费者（`scripts/sync-sidebar-style.mjs` 的 `CONSUMERS`）：meal-panel、dsh-sidebar-recents。入口助手的消费者共六个：构建型三插件直接 import，手写三插件由 `scripts/sync-sidebar-entry.mjs` 的 `CONSUMERS` 内联。两份共享源码都只在构建期使用，不产生运行期插件间依赖。

## 对齐谁

2026-12-14 当前 Desktop 为 `0.3.0-rc.2`，`@iroha1145/dsh-modern-ui@0.1.25` 因版本范围不包含 0.3 而被宿主拒载，左栏现在由官方 `dsh-client-ui-sidebar` 绘制。样式仍沿用 modern-ui 时期的几何数值，但颜色与圆角全部使用官方 `--dsw-*` 变量的回退，例如：

```css
color: var(--ink-2, var(--dsw-alias-label-secondary));
```

0.3 的底部入口容器是横向 flex，且 list slot 自 0.2.3-alpha.2 起用 `[data-slot-item]` 包住每个注册项。`shared/sidebar.css` 的底部入口规则同时匹配 `> .dshx-entry` 和 `> [data-slot-item] > .dshx-entry`，饭否午晚仍依赖这条规则，不要再退回到只匹配直接子元素。原生 `sidebar.panellist` 行使用宿主自己的布局与选中态，不需要、也不应该由插件补齐样式。

若以后安装的 modern-ui 发布了支持 0.3 的版本，需要重新核对它的侧栏变量与几何：`scripts/check-dsh-compatibility.cjs` 仍会在其文件存在时检查这些值。modern-ui 与官方左栏二选一时，以实际正在渲染的宿主结构为准。

## 几何（内容区左缘记为 0）

| 位置 | 数值 | 变量 |
|---|---|---|
| 分组标题文字（全局面板、工作区、最近） | +10 | `--dshx-label-inset` |
| 行内容：图标框，或没有图标的文字（最近会话标题、展开更多） | +12 | `--dshx-row-inset` |
| 底部入口区自带的内边距（入口的左右内边距 = 12 − 2） | 2 | `--dshx-footer-inset` |
| 图标框（内放 16px 线性 SVG） | 18px | `--dshx-icon-box` |
| 图标与文字的间距（文字因此在 +40） | 10px | `--dshx-icon-gap` |
| 行高 | 38px | `--dshx-row-height` |
| 收起成图标条时的入口 | 36×36 | `--dshx-rail-size` |

## 类

- `.dshx-entry`：页脚入口，等同宿主的导航行。14px、500 字重、`--ink-2`；悬停 `--hover` 底、`--ink` 字。当前由饭否午晚的 `.mb-bar` 复用基础样式；若以后仍有页脚 action 表示主面板，可继续用 `aria-current="page"` 获得 `--accent-tint` / `--primary`。
- `.dshx-entry-icon`：18px 图标框，里面放 16px、描边 1.5～1.6、`currentColor` 的 SVG；不要用文字符号作图标。
- `.dshx-entry-label`：名称，超长省略。入口名称统一四个字（项目打包、会话看板、任务看板、闲庭信步、饭否午晚）。

主面板入口由原生 `sidebar.panellist` 负责，不要再注册 `sidebar.footer.action` 自绘主入口。只有在面板入口本身不适用（例如饭否的摘要栏或最近会话的生命周期挂载）时才使用页脚 action。

## 文字色

| 级别 | 变量 | 后备 | 浅色参考 | 用在 |
|---|---|---|---|---|
| 主 | `--ink` | `--dsw-alias-label-primary` | #171717 | 悬停、聚焦时的文字 |
| 次 | `--ink-2` | `--dsw-alias-label-secondary` | #5b5b5b | 导航行、入口、会话行的常态文字 |
| 辅 | `--ink-3` | `--dsw-alias-label-tertiary` | #6a6a6a | 分组标题、时间、计数、「展开更多」、图钉 |
| 强调 | `--primary` | `--dsw-alias-state-business-primary` | #1f5fae | 当前会话、当前面板 |

## 不在这页范围

右侧栏、各插件的主页面（会话看板、任务看板、闲庭信步阅读等）、中间对话区，暂不统一。
