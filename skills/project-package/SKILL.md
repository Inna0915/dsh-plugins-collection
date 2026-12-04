---
name: project-package
description: >-
  业务 Maven 项目标准发布打包（复用 dsh-project-package/engine 与 PackageTool 配置）：
  自动识别业务项目与 WAR 模块、生成三份版本资源（project.md / project-version.md / project-releases.md）、
  执行 mvn -B -U clean install -Dmaven.test.skip=true、合并产品 JAR 版本说明、核验包内依赖并按配置自动加壳产出 .protect.war。
  当用户在业务项目工作区说“打包”“打个包”“打测试包”“不加壳打包”“补跑加壳”“查包内依赖”“查 Jenkins 构建状态”时使用；
  不要用于纯底层多模块拓扑编译（那是 maven-build）。
---

# 业务项目标准打包（project-package）

本 Skill 复用 `dsh-project-package/engine`（PackageTool 1.6.1 核心引擎）及 `%LOCALAPPDATA%/PackageTool/` 下的现有配置与凭据，以无界面 CLI 完成与「项目打包看板」完全一致的标准发布打包流程。

## 调用入口

Windows 下统一使用 `py -B`（不要使用可能指向 WindowsApps 占位符的 `python`）：

```powershell
py -B "D:/dev/github/dsh-plugins-collection/skills/project-package/scripts/package_cli.py" <subcommand> [path] [options]
```

- 省略 `[path]` 时默认扫描当前工作区（支持项目根目录、子模块目录、或包含单个业务项目的上层工作区目录）。
- 进度日志输出到 `stderr`，最终结构化 JSON 结果输出到 `stdout`。

## 子命令速查

| 子命令 | 用途 | 常用参数 |
| --- | --- | --- |
| `inspect [path]` | **只读预检**：识别项目/WAR 模块、Git 分支与脏改动、并发 Maven 冲突、当前配置与已有 WAR | `--target <模块>` |
| `package [path]` | **完整 5 步打包**：版本资源 → Maven 构建 → 产品说明合并 → 包内依赖核验 → 自动加壳 | `--target <模块>`、`--shell` / `--no-shell`、`--test-version` / `--no-test-version`、`--skip-deps`、`--skip-release-service`、`--verbose` |
| `shell [path]` | 对已有 WAR 产物单独补跑加壳 | `--target <模块>`、`--test-version`、`--stem <基础名>` |
| `deps [path]` | 单次核验追踪依赖与 Jenkins / 远端 SNAPSHOT 一致性 | `--target <模块>`、`--resolve`、`--from-war` |
| `jenkins` | 查看一次 Jenkins 全部任务最新构建快照 | `--limit <N>`（默认 12） |

## 标准执行流程

### 1. 打包前必须先做只读预检

```powershell
py -B "D:/dev/github/dsh-plugins-collection/skills/project-package/scripts/package_cli.py" inspect
```

根据返回的 `status`、`blockers`、`git` 和 `config` 决定下一步：

- **存在阻断项（`blockers` 非空）→ 先停下来向用户确认/选择**：
  - `runningMaven` 非空：报告正在运行的 Maven PID 与目录，等用户处理后再打；
  - `status == "multiple_projects"`：列出 `candidates` 让用户选择项目目录；
  - `status == "multiple_targets"`：列出 `project.targets` 让用户选择 WAR 模块（后续传 `--target`）；
  - `status == "not_found"`：请用户提供具体项目根目录。
- **Git 提示项**：若 `git.dirty == true`（存在未提交改动）或 `git.behind > 0`（落后远端），简要告知分支、未提交文件数与领先/落后状态，确认按当前工作区直接打还是先提交/拉取；若用户指令已明确“直接按当前改动打包”，则跳过确认。
- **无阻断且工作区干净 → 直接开跑**：无需多余追问，按用户语义映射参数后立即启动打包：
  - 只说“打包 / 打个包”：不传覆盖参数，完全沿用 `config.json` 默认项（通常含自动加壳）；
  - 说“打测试包”：传 `--test-version`；
  - 说“只打包不加壳 / 先不加壳”：传 `--no-shell`；
  - 说“顺便加壳 / 强制加壳”：传 `--shell`。

### 2. 执行打包（长耗时异步运行）

```powershell
py -B "D:/dev/github/dsh-plugins-collection/skills/project-package/scripts/package_cli.py" package [path] [options]
```

- Maven 构建（最长 60 分钟）与远端加壳（最长 12 分钟）耗时较长，必须允许命令转入后台运行并等待完成通知，**禁止循环轮询或因短暂无输出而中途强杀**。
- 若用户明确要求中止，结束该 CLI 进程即可（Windows Job Object 会自动回收 Maven 进程树）；但若已进入远端加壳阶段，远端服务器上的加密任务可能继续执行。

### 3. 结果汇报与后续动作

完成后读取 `stdout` 的 JSON 结果并简洁汇报：

- **成功（`ok: true`）**：
  - 展示项目名、分支、耗时与产物路径：优先高亮 `artifacts.protected`（若已加壳），同时给出 `artifacts.war` 与同包名版本说明 `artifacts.notes`；
  - 简要列出 `versions`（项目及产品模块版本号）；
  - 汇报 `dependencyCheck` 汇总（`已包含 / 有差异 / 待核验`）；若 `different > 0`，逐条列出有差异的依赖与状态，提醒用户核对。
- **失败（`ok: false`）**：
  - 明确给出失败阶段（`phase`）、错误原因（`error`）和关键 Maven 尾日志（`errorTail`），不要省略报错信息。
- **按需快捷操作**（仅在用户要求时执行）：
  - 打开产物目录并选中文件：`explorer.exe /select,"<产物路径>"`
  - 复制产物与版本说明到剪贴板：`Set-Clipboard -Path "<war或protect.war>","<notes.md>"`

## 配置与职责边界

- 加壳共享目录、触发 URL、版本服务地址沿用 `%LOCALAPPDATA%/PackageTool/config.json`，Jenkins/Maven 凭据与关联规则沿用 `%LOCALAPPDATA%/PackageTool/monitor/config.json`。本 Skill 不修改凭据或插件源码；需修改设置时请在 DSH「项目打包看板」中调整。
- 仅需按 POM 拓扑顺序纯本地 `mvn clean install`（不生成版本说明、不加壳）时，应使用 `maven-build` 而非本 Skill。
