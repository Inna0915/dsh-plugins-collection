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
