---
name: bitbucket-pr
description: >-
  操作内网自建 Bitbucket Server（http://172.18.11.224:7990，REST API 1.0）的 Pull Request：
  自动识别本地 Git 仓库的个人 fork（如 ~wangph/*）与上游主仓（如 prod/*）及分支映射，支持查重创建 PR、
  查看待我评审或我发起的 PR、查看 PR 详情/评论/变更/合入检查、更新 PR、回复评审评论、审批（Approve/Needs Work）以及合并/关闭 PR。
  当用户说“提个 PR”“创建 PR”“发 PR 到主仓”“看看我的 PR”“查看 PR #123”“给 PR 加评审人”“回复 PR 评论”“审批/合并 PR”时使用。
---

# Bitbucket Server PR 操作（bitbucket-pr）

面向自建 Bitbucket Server 8.x（默认 `http://172.18.11.224:7990`）的轻量 PR CLI，使用 Node.js 内置 `fetch`（零第三方依赖），凭证通过 Windows DPAPI 加密存储在 `~/.bitbucket-pr/config.json`。

## 调用入口

先确定本 Skill 目录 `<skill-dir>`（通常为 `~/.gemini/config/skills/bitbucket-pr`、`~/.agents/skills/bitbucket-pr` 或 `skills/bitbucket-pr`）：

```powershell
node "<skill-dir>/scripts/bitbucket-pr.mjs" <command> [args] [options]
```

所有命令均向 `stdout` 输出结构化 JSON（含 `ok: true|false`）。

## 首次鉴权与安全铁律

- **严禁让用户在聊天框中粘贴明文 Token**。
- 当 `auth status` 返回 `authenticated: false` 时，提示用户在自己本机终端运行交互式初始化脚本（隐式输入、自动校验身份并以 Windows DPAPI 加密落盘）：

```powershell
powershell -ExecutionPolicy Bypass -File "<skill-dir>/scripts/setup-auth.ps1"
```

- 在 Bitbucket 网页（`http://172.18.11.224:7990`）右上角头像 → **管理账户** → **HTTP 访问令牌** 创建令牌（至少授予项目/仓库读写权限）。

## 子命令速查

| 子命令 | 用途 | 常用参数 |
| --- | --- | --- |
| `auth status` | 检查服务可达性与当前鉴权身份 | — |
| `inspect [repoPath]` | **只读预检**：解析源/目标项目与仓库、分支、领先提交、关联 Jira 号、默认评审人及已有 Open PR | `--from-branch`、`--to-branch`、`--to-project`、`--to-repo` |
| `list [repoPath]` | 查询仓库 PR 或当前用户全局 PR | `--mine`、`--role AUTHOR\|REVIEWER`、`--state OPEN\|MERGED\|DECLINED\|ALL`、`--limit 25` |
| `view <prId> [repoPath]` | 查看 PR 详情、评论、变更文件、构建与合入预检 | `--comments`、`--changes`、`--merge-check`、`--builds`、`--full` |
| `create [repoPath]` | 创建 PR（内置同源同目标 Open PR 查重，自动合并 Bitbucket 默认评审人） | `--title`、`--description`、`--body-file`、`--to-branch`、`--reviewers u1,u2`、`--no-default-reviewers`、`--draft`、`--dry-run` |
| `update <prId> [repoPath]` | 更新 PR 标题、描述、目标分支或追加/替换评审人 | `--title`、`--description`、`--body-file`、`--add-reviewers u1,u2`、`--reviewers u1,u2`、`--to-branch` |
| `comment <prId> [repoPath]` | 新增 PR 评论或回复指定评论 | `--text "..."`、`--body-file`、`--reply-to <commentId>` |
| `review <prId> [repoPath]` | 提交评审结论 | `--status APPROVED\|NEEDS_WORK\|UNAPPROVED` |
| `merge <prId> [repoPath]` | 合并 PR（合并前自动校验 `canMerge` 与 vetoes） | `--message`、`--strategy no-ff\|squash\|ff` |
| `decline <prId> [repoPath]` | 关闭（拒绝）PR | — |
| `reopen <prId> [repoPath]` | 重新打开已关闭的 PR | — |
| `users [keyword]` | 搜索 Bitbucket 用户名（用于 `--reviewers`） | `--limit 15` |
| `branches [repoPath]` | 查询目标仓库分支列表 | `--filter <keyword>` |

> 显式跨目录或无本地仓库时，所有仓库级命令均支持传 `--project <key> --repo <slug>`（或 `--to-project` / `--to-repo`）。当本地只配了个人 fork（`~user/repo`）且没有 `upstream` remote 时，脚本会自动调用 Bitbucket 仓库接口读取 `origin` 父仓作为默认目标仓库（若需查个人 fork 自身 PR，加 `--self`）。

## 标准执行流程

### 1. 创建 PR 前必须先 `inspect`

```powershell
node "<skill-dir>/scripts/bitbucket-pr.mjs" inspect "<repoPath>"
```

根据返回结果判断：
1. **未鉴权（`authenticated: false`）**：停止并给出 `setup-auth.ps1` 命令，待用户初始化完成后继续。
2. **已有相同 Open PR（`existingOpenPrs` 非空）**：直接汇报已有 PR 编号与链接，询问是更新现有 PR 还是跳过。
3. **本地有未推送提交（`git.aheadOfTracking > 0`）或未提交改动（`git.dirty == true`）**：向用户说明；若用户明确要求顺便推送再提 PR，则先 `git push` 再建单。
4. **整理标题与描述**：结合 `commitsSinceTarget`、`jiraKeys` 和 `diffStat` 生成清晰的 PR 标题（遵循项目提交规范，如有 Jira 号一并带出）与结构化变更说明；多行 Markdown 描述通过临时文件传 `--body-file`（或 `--body-stdin`），避免 PowerShell 转义问题。
5. **创建并汇报**：执行 `create` 后，展示 PR 编号、源 → 目标分支、评审人名单以及可直接点击的 PR 网页链接。

### 2. 合并 / 关闭 PR 的确认保护

- `merge`、`decline` 属于影响共享分支或关闭评审流的高影响操作：**必须先执行 `view <prId> [repoPath] --merge-check`** 核对评审状态、冲突、构建与 vetoes，向用户展示摘要并得到明确确认后再执行。
- 仅当用户本轮指令已明确指定具体 PR 编号并要求执行（如“把 PR #18 合了”）且 `merge-check` 无阻断时，才直接推进。

### 3. 回归与四道文档联动轻核对（按需触发）

仅当目标仓库为 FMS 系列仓库（`fms` / `fms-front` / `fms-p*`）或已接入回归验证与文档同步规范（如仓库 `AGENTS.md` 或 `docs/rules/回归验证与文档同步规范`）时，创建 PR 前按 `fms-regression-ops` 快速完成回归档位判定与「**四道文档联动**」检查，并在 PR 描述的检查项/变更说明中写明已同步项或无需更新理由：
- **回归验证**：结合本次改动与 `py -B -X utf8 fms/test/fms_standard_regression/cli.py impact --since origin/<target>` 按仓库规范判定回归档位并完成对应单测或定向回归（无关小改 0 档免重跑，日常提交无需重刷全量基线报告）。
- **① 接口联动**：自检对外 Controller 或仓内 `doc/*.md` 接口文档变动，必要时跑 `tools/api_inventory.mjs`，核对 `FMS-03` 总览/全量页/分 Controller 页及项目接口页。
- **② Action 清单联动**：若改动涉及 Action 类或 `@FieldInfo` 参数，先跑 `node fms/test/fms_standard_regression/tools/action_catalog.mjs --since origin/<target>` 核对差异，自检平台 `FMS-Action 清单`（Confluence `69928217` 1+7 页）及项目定制 Action 页。
- **③ 用例库与说明联动**：自检《FMS 回归测试用例库》（`130716005` 及对应模块子页）与 `FMS-02` 功能使用说明是否需新增或修订。
- **④ 菜单与按钮权限联动**：若改动涉及 `*MenuInitialService.java`、菜单路由或按钮权限码，先跑 `node fms/test/fms_standard_regression/tools/menu_catalog.mjs --since origin/<target>` 感知变动；若 `hasProductChanges=true`，同步核查更新《FMS-功能菜单》（`47689150`）、《操作手册》（`130717015` 对应叶页）与《FMS-PC 按钮功能权限》（`102209227`），项目菜单归口项目文档不混入产品主表。
