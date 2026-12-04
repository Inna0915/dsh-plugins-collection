---
name: fms-remote-deploy
description: >-
  针对 Windows 内网 FMS/Tomcat 部署服务器（经 SMB 445 + WMI/CIM DCOM 135）执行零硬编码、
  可移植的自动化 WAR 换包、备份、停服、重启、多维验活与失败自动回滚。
  采用每机本地 %LOCALAPPDATA%\fms-remote-deploy\ 档案与 Windows DPAPI 加密凭据，
  内置防企业透明加密（effsoft）写加密的 Python 原始直传与禁碰兄弟服务（如 WCS 30010）硬保护。
  当用户说“把包发到 74”“替换远程 FMS 包”“更新测试服务器”“重启远端 FMS”“回滚远端 FMS”
  “配置远程部署目标”或“打包完直接更新到测试机”时使用。
---

# FMS 远程换包更新与重启（fms-remote-deploy）

面向内网 Windows + Tomcat/fmscat 展开目录部署模式的可移植远程发版 Skill。Skill 目录内**零硬编码 IP、路径或密码**，可整目录直接复制到其他 Windows 开发机使用。

## 目录与配置边界

- **Skill 脚本目录**（可移植，可进 Git）：
  - `scripts/setup-target.ps1`：目标服务器档案与 Windows DPAPI 凭据管理向导
  - `scripts/deploy-war.ps1`：通用预检、换包、重启、回滚主脚本（纯 ASCII，兼容 PowerShell 5.1）
  - `scripts/upload_war_raw.py`：Python `shutil.copy2` 原始 ZIP 上传与 SHA-256 核验器
  - `references/troubleshooting.md`：排障与移植清单（按需查阅）
- **本机运行配置**（每机独立，绝不提交 Git）：
  - `%LOCALAPPDATA%\fms-remote-deploy\targets.json`：多服务器目标档案
  - `%LOCALAPPDATA%\fms-remote-deploy\creds\<target>.cred.xml`：Windows DPAPI 加密凭据

> **安全红线**：严禁将服务器明文密码写入任何脚本、Markdown、记忆文件或 Git 仓库；严禁在聊天框诱导用户粘贴明文密码——新机器首次配置应让用户在本地终端运行 `setup-target.ps1` 隐式输入。

---

## 常用子命令

先确定本 Skill 目录 `<skill-dir>`（通常为 `~/.gemini/config/skills/fms-remote-deploy` 或 `D:/dev/github/dsh-plugins-collection/skills/fms-remote-deploy`）：

| 用途 | 命令 |
|---|---|
| 查看已配置目标机 | `powershell -NoProfile -ExecutionPolicy Bypass -File "<skill-dir>/scripts/deploy-war.ps1" -ListTargets` |
| 交互式新增/更新目标机 | `powershell -NoProfile -ExecutionPolicy Bypass -File "<skill-dir>/scripts/setup-target.ps1" -Name "<别名>" -HostIp "<IP>" -Port 30030 -ContextPath "/fms" -AppRoot "D:\master\launcher\fms" -ForbiddenPatterns "wcs","30010" -VerifyUntouchedPorts 30010 -SetDefault -TestConnection` |
| 只读预检（零写入/不重启） | `powershell -NoProfile -ExecutionPolicy Bypass -File "<skill-dir>/scripts/deploy-war.ps1" -Target "<别名>" -DryRun` |
| 自动取最新 `.protect.war` 完整替换重启 | `powershell -NoProfile -ExecutionPolicy Bypass -File "<skill-dir>/scripts/deploy-war.ps1" -Target "<别名>"` |
| 指定 WAR 路径完整替换重启 | `powershell -NoProfile -ExecutionPolicy Bypass -File "<skill-dir>/scripts/deploy-war.ps1" -Target "<别名>" -WarPath "<绝对路径>"` |
| 仅干净重启目标服务 | `powershell -NoProfile -ExecutionPolicy Bypass -File "<skill-dir>/scripts/deploy-war.ps1" -Target "<别名>" -RestartOnly` |
| 回滚至最近一次备份 | `powershell -NoProfile -ExecutionPolicy Bypass -File "<skill-dir>/scripts/deploy-war.ps1" -Target "<别名>" -Rollback` |

---

## 标准执行流程

1. **检查目标档案**：先执行 `-ListTargets` 确认目标别名存在且 `credReady: true`。若目标未配置，提示用户在本地终端执行 `setup-target.ps1` 完成档案与 DPAPI 凭据初始化（切勿向用户索要明文密码）。
2. **定位 WAR（按需配合 `project-package`）**：若用户要求“打包完直接更新”，先按 `project-package` 产出 `.protect.war`，再把 `artifacts.protected` 传给 `-WarPath`（或省略 `-WarPath` 自动抓取最新 `.protect.war`）。
3. **先 `-DryRun` 预检（首次发版或换新机器必做）**：核验本地 WAR 合法性、远端磁盘剩余空间（≥ 5 GB）、当前 PID/版本、HTTP 现状及受保护端口（如 WCS `30010`）。
4. **执行完整 6 步发版**（脚本内置全自动防线，无需人工干预）：
   - `[1/6]` 通过 `py -B upload_war_raw.py` 原始直传并核验远端 `CIM_DataFile.FileSize` 与 SHA-256（停服前完成，绝不触碰受控写加密进程 `Copy-Item`）；
   - `[2/6]` 在远端本地磁盘调用 `jdk17\bin\jar.exe -xf` 预解压并校验 `META-INF` 与 `project-version.md`（失败自动中止，线上零停机）；
   - `[3/6]` 按 `Win32_Process` 签名 + 端口监听双核查，通过 `shutdown.bat` 优雅停服，超时自动 `CIM Terminate` + `taskkill /F` 清理残留并确认端口完全释放（严格跳过 `forbiddenPatterns` 保护的兄弟服务）；
   - `[4/6]` 原子备份旧展开目录至 `bakRoot`、切入新目录并清理 Tomcat `cat\work` / `cat\temp`（绝不覆盖外部 `application.yml`、`fms-config`、`fms-log`、`tool`、`jdk17`）；
   - `[5/6]` 启动 `cat-console-run.bat`，强校验 **全新 PID（`newPid != oldPid`）** 真实监听业务端口 + HTTP `/<ctx>`/`/<ctx>/` 健康响应 + `project-version.md` 版本精确匹配；若任一校验失败则自动回滚旧备份并重启恢复；
   - `[6/6]` 清理临时 staging 目录、按 `keepBackups`（默认 5）滚动清理旧备份，并输出结构化 JSON 结果（含 `previousVersion`、`newVersion`、`newPid`、`backupPath`、`untouchedPortPids`）。
5. **汇报结果**：清晰汇总新旧版本号、全新 PID、备份路径、HTTP 验活码以及受保护兄弟端口（如 WCS `30010`）未受影响证明。

---

## 移植到其他 Windows 机器

- **通过技能仓同步**：在新机器拉取 `dsh-plugins-collection`，运行仓库链接脚本或将 `skills/fms-remote-deploy` 软链/复制到 `~/.gemini/config/skills/fms-remote-deploy`（及按需 `~/.agents/skills/`）。
- **单目录直接拷贝**：将 `fms-remote-deploy/` 整目录拷贝至新机器 `~/.gemini/config/skills/` 即可直接被 Antigravity 发现。
- 在新机器上运行一次 `setup-target.ps1` 录入本机 DPAPI 凭据后即可执行 `-DryRun` 与一键换包。排查连通/权限问题请查阅 [references/troubleshooting.md](./references/troubleshooting.md)。
