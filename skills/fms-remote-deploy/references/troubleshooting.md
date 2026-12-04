# FMS 远程换包更新排障与移植指南

## 1. 新机器快速移植清单（Windows）

1. **获取 Skill**：
   - 方式 A（推荐）：`git pull` 团队的 `dsh-plugins-collection` 仓库，并将 `skills/fms-remote-deploy` 软链或复制到目标工具的 Skills 目录（Antigravity：`~/.gemini/config/skills/fms-remote-deploy`；Claude Code：`~/.claude/skills/`；Codex / Agent：`~/.agents/skills/`）。
   - 方式 B（零 Git 拷贝）：直接拷贝整个 `fms-remote-deploy/` 文件夹到新机器的全局 Skills 目录即可，无第三方依赖（仅需 Windows PowerShell 5.1 + Python 3 `py` 命令）。
2. **首次初始化目标服务器（每台机器只需做 1 次）**：
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File "<skill-dir>/scripts/setup-target.ps1" `
     -Name "74-fms" -HostIp "<服务器IP>" -Port 30030 -ContextPath "/fms" `
     -AppRoot "D:\master\launcher\fms" -ForbiddenPatterns "wcs","30010" `
     -VerifyUntouchedPorts 30010 -SetDefault -TestConnection
   ```
   密码在本地终端通过 `Read-Host -AsSecureString` 隐式输入，经 Windows DPAPI 加密写入 `%LOCALAPPDATA%\fms-remote-deploy\creds\<name>.cred.xml`（绑定当前 Windows 用户与机器，绝不可跨机复制 `.cred.xml`）。

---

## 2. 实战避坑记录（已固化进脚本）

| 现象 | 根因 | 脚本内固化防线 |
|---|---|---|
| 远端 `jar.exe -xf` 报 `ZipException: zip END header not found`，远端文件大精确 `4096` 字节 | 本机企业透明加密（`effsoft`）将 `powershell.exe` 列为受控写进程，`Copy-Item` 写出明文 `.protect.war` 时自动加了 `+4096B` 头，且同进程 `Get-FileHash` 透明解密掩盖了问题 | Step 1 改由非受控写进程 `py -B upload_war_raw.py`（`shutil.copy2`）上传，在停服前核验原始 ZIP 合法性、SHA-256 及远端 `CIM_DataFile.FileSize` 精确字节一致 |
| 停服后旧 JVM 仍占着端口，新实例启动冲突，脚本却误报健康通过 | 仅靠 `MSFT_NetTCPConnection` + `SilentlyContinue` 在偶发 DCOM 抖动时返回空，且验活未排除旧 PID | 以 `Win32_Process` 命令行签名发现为主、`MSFT_NetTCPConnection` 3 次重试为辅；验活强要求 `newPid -notin oldPids` 且真实监听业务端口 |
| `shutdown.bat` 关闭了 HTTP 端口但 JVM 进程仍未退出，且 `Invoke-CimMethod Terminate` 没生效 | Tomcat 后台非守护线程阻塞 JVM 退出；且 `Invoke-CimMethod` 漏传 `-CimSession` 时不会发往远端主机 | `Invoke-CimMethod -CimSession $cim -InputObject $pObj -MethodName Terminate` + 失败自动兜底远端 `taskkill.exe /F /PID`（仅限签名通过且通过 `Assert-NotForbidden` 校验的 PID） |
| WMI 执行 `shutdown.bat` 报环境变量缺失 | Session 0 非交互 `cmd.exe` 未加载用户态 `JAVA_HOME` / `CATALINA_HOME` | 停服命令显式注入 `set JAVA_HOME=...&& set JRE_HOME=...&& set CATALINA_HOME=...` |
| PowerShell 5.1 报语法解析乱码错误 | 无 BOM UTF-8 中文标点在 CP936 控制台下触发解析异常 | `setup-target.ps1` 与 `deploy-war.ps1` 保持 100% 纯 ASCII |

---

## 3. 远端 Windows 前置连通条件

- 本机与目标机之间 **SMB `445`**（管理共享 `D$` / 对应盘符）与 **WMI/CIM DCOM `135`**（及动态 RPC 端口）可达；
- 凭据账号属于目标机本地 `Administrators` 组（可访问管理共享与创建/终止 `Win32_Process`）；
- 若开启了 UAC 远程限制（非域环境本地管理员默认可能触发），需目标机 `LocalAccountTokenFilterPolicy = 1`（或域管理员账号）。
