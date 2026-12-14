# DSH 插件与 Skill 合集

DSH Desktop 定制插件和配套 agent skill 的唯一源码仓库。

## 目录

| 目录 | 内容 | 原位置（现为指向本仓库的 junction） |
|---|---|---|
| `plugins/jira-flow` | 任务看板 dsh-jira-flow，含 jira-* skill | `D:/dev/vscode/jira-flow` |
| `plugins/confluence-flow` | Confluence 运行层（CLI / MCP）与 confluence-* skill；DSH 插件部分已于 2026-11-20 移除 | `D:/dev/vscode/confluence-flow` |
| `plugins/dsh-project-package` | 项目打包 | `~/Documents/助手/dsh-project-package` |
| `plugins/dsh-sidebar-recents` | 最近会话与工作区折叠 | `~/Documents/助手/dsh-sidebar-recents` |
| `plugins/codex-monitor` | 会话看板 | `~/.dsh/local-plugins/20260930/codex-monitor` |
| `plugins/meal-panel` | 饭否午晚 | `~/.dsh/local-plugins/meal-panel` |
| `plugins/dsh-vibe-reader` | 闲庭：间隙读、背古诗文（右侧栏） | 无，新建于本仓库 |
| `plugins/worker-dispatch` | Antigravity 2.0 统一多引擎派单插件壳 | `~/.gemini/config/plugins/worker-dispatch` |
| `skills/jira-create` | 本地定制版（默认 Story，禁止 Task；创建后默认待办） | `~/.agents/skills/jira-create` |
| `skills/jira-personal-report` | 个人周报/月报 | `~/.agents/skills/jira-personal-report` |
| `skills/codex-worker` | 委派 Codex CLI（Claude & AGY 通用） | `~/.claude/skills/codex-worker`、`plugins/worker-dispatch/skills/codex-worker` |
| `skills/dsh-worker` | 委派 DSH CLI（Claude & AGY 通用） | `~/.claude/skills/dsh-worker`、`plugins/worker-dispatch/skills/dsh-worker` |
| `skills/worker-orchestrator` | 多引擎总控编排（AGY 子代理 / Codex / DSH） | `~/.claude/skills/worker-orchestrator`、`plugins/worker-dispatch/skills/worker-orchestrator` |
| `skills/kimi-worker` | 委派 Kimi Code CLI | `~/.claude/skills/kimi-worker` |
| `skills/bitbucket-pr` | 内网自建 Bitbucket Server PR 命令行操作 | `~/.gemini/config/skills/bitbucket-pr`、`~/.claude/skills/bitbucket-pr`、`~/.agents/skills/bitbucket-pr`、`~/.codex/skills/bitbucket-pr` |

jira-flow、confluence-flow 保留了迁入前的 git 历史（subtree 合并）。

## 链接

DSH profile、MCP 注册、`~/.jira-flow/installation.json` 等仍使用原路径，原路径是指向本仓库的 junction，所以宿主配置无需改动。
`~/.claude/skills`、`~/.codex/skills`、`~/.agents/skills` 下的 skill junction 直接指向本仓库。

完整映射见 `scripts/links.json`。检查或补建链接：

```powershell
pwsh -NoProfile -File scripts/Sync-Links.ps1          # 只检查
pwsh -NoProfile -File scripts/Sync-Links.ps1 -Apply   # 修正指向错误或缺失的 junction
```

脚本只创建或重建 junction，遇到同名真实目录会报告冲突并跳过，不会删除任何内容。

## 安装方式

- jira-flow、codex-monitor、meal-panel：DSH 直接从本仓库工作区加载，改动 dist 或源码会影响正在运行的宿主。
- confluence-flow：不再是 DSH 插件。Claude / Codex 的 MCP 和 `~/.confluence-flow/installation.json` 经 `D:/dev/vscode/confluence-flow` 运行 `dist/cli.js`，改动 dist 会影响正在运行的 MCP；DSH 会话经 `~/.agents/skills` 使用三个 confluence-* skill。
- dsh-vibe-reader：Desktop 插件管理以本地目录（`link:`）安装 `plugins/dsh-vibe-reader`，改源码即影响正在运行的宿主。
- dsh-project-package、dsh-sidebar-recents：通过各自的 `scripts/install-local.ps1` 复制到 `~/.dsh/local-plugins` 安装，改源码后需重新安装。

构建和测试按各插件目录内的 README / AGENTS.md 执行。

## Desktop 升级兼容检查

2026-12-14 已适配 Desktop **0.3.0-rc.2**：第一轮修复底部 action slot 在 `[data-slot-item]` 包装下的横向挤压、最近会话和闲庭读取 `uiSession.sessionStatus` 的注入访问错误；第二轮将项目打包 **0.2.0**、会话看板 **0.7.0**、闲庭信步 **0.2.0** 的主入口迁入原生 `sidebar.panellist`，饭否午晚 **1.0.1**、最近会话 **0.1.12** 改用共享构建期注册助手和本地状态点，任务看板的主入口也已迁入 `sidebar.panellist`。六个插件补齐或校准了 `engines.dsh`，主面板不再注册自定义页脚入口；`shared/sidebar-entry.js` 是构建期共享源。两个复制安装的插件已在本地同步。详见 [0.3.0-rc.2 兼容记录](docs/compatibility-2026-12-14.md)。

2026-11-19 已适配 Desktop **0.2.2-rc.5** 并放宽版本限制：最近会话升级至 **0.1.11**（放宽 `engines.dsh` 为 `>=0.2.1-rc.3`，并新增 `workspace.picker.directoryFlow` 按需兼容垫片以恢复 `@iroha1145/dsh-modern-ui <= 0.1.22` 下缺失的「添加工作区」入口）、项目打包升级至 **0.1.9**（`>=0.2.1-rc.3`），小说阅读升级至 **0.1.1**（`>=0.2.2-rc.1`），见 [rc.5 兼容记录](docs/compatibility-2026-11-19.md)。

2026-11-14 已适配 Desktop **0.2.2-rc.3**：项目打包升级至 **0.1.8**，最近会话升级至 **0.1.9**，见 [rc.3 兼容记录](docs/compatibility-2026-11-14.md)。rc.3 起官方包为压缩产物，检查脚本的接口特征比对已改为忽略空白与引号风格。

2026-11-05 已适配 Desktop **0.2.2-rc.1**：项目打包升级至 **0.1.7**，最近会话升级至 **0.1.8**，修复旧版本声明导致宿主跳过加载的问题。六个插件的核查及验收结果见 [兼容验证记录](docs/compatibility-2026-11-05.md)。

```powershell
pwsh -NoProfile -File scripts/Check-DshCompatibility.ps1
```

兼容检查命令在 30 秒进程树时限内读取实际安装的 Desktop ASAR，调用官方版本准入检查并核对插件依赖的接口特征，不启动插件、不使用版本豁免。它会在版本声明或接口特征不匹配时失败，不能代替界面和业务测试。测试会话看板时使用 Desktop 自带的 Node 24；系统 Node 20 缺少 `node:sqlite`。

统一执行共享源码检查、六个插件的 Node 测试、构建、接口特征和本地 profile 安装副本一致性检查：

```powershell
pwsh -NoProfile -File scripts/Verify-LocalPlugins.ps1
```

该脚本默认运行各插件的 Node 测试与构建；耗时的 Python 引擎套件仍由插件自带的 `verify.ps1` 运行。可用 `-SkipBuild`、`-SkipCompatibility`、`-SkipInstallCheck` 单独跳过相应步骤。

启动时已被跳过的插件，修复安装后可能需要重新启动 DSH 才会加载；安装成功不等于当前宿主已经激活。可核对安装目录的 `runtime-status.json` 中版本、当前宿主 PID 和 `active`，再验收界面。
