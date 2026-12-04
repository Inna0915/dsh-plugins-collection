"""Thin CLI wrapper for the project-package global skill.

Reuses dsh-project-package/engine (PackageTool 1.6.1 core) and
%LOCALAPPDATA%/PackageTool/config.json with zero duplicated business logic.
Progress logs stream to stderr; final structured JSON writes to stdout.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
import threading
import time
from collections import deque
from dataclasses import asdict
from datetime import datetime
from pathlib import Path
from typing import Any
from urllib.parse import urlparse


def find_engine_dir(explicit: str | None = None) -> Path:
    """Locate dsh-project-package/engine from env, relative repo path, or fallback."""
    candidates: list[Path] = []
    if explicit:
        candidates.append(Path(explicit))
    env_dir = os.environ.get("DSH_PACKAGE_ENGINE_DIR", "").strip()
    if env_dir:
        candidates.append(Path(env_dir))
    resolved_self = Path(__file__).resolve()
    # D:/dev/github/dsh-plugins-collection/skills/project-package/scripts/package_cli.py
    if len(resolved_self.parents) >= 4:
        candidates.append(resolved_self.parents[3] / "plugins" / "dsh-project-package" / "engine")
    candidates.append(Path("D:/dev/github/dsh-plugins-collection/plugins/dsh-project-package/engine"))

    for candidate in candidates:
        if (candidate / "discovery.py").is_file() and (candidate / "core" / "maven_build.py").is_file():
            return candidate.resolve()
    tried = ", ".join(str(p) for p in candidates)
    raise FileNotFoundError(f"未找到 dsh-project-package/engine 目录（已尝试：{tried}）")


def ensure_engine(engine_dir: str | None = None) -> Path:
    path = find_engine_dir(engine_dir)
    path_str = str(path)
    if path_str not in sys.path:
        sys.path.insert(0, path_str)
    return path


def setup_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


def install_job_object() -> None:
    if os.name != "nt":
        return
    try:
        from process_job import own_process_tree, install_owned_subprocesses

        own_process_tree()
        install_owned_subprocesses()
    except Exception:
        # Best effort: never block packaging if nested job assignment is restricted.
        pass


def emit_log(text: str, *, quiet: bool = False) -> None:
    if not quiet:
        print(text, file=sys.stderr, flush=True)


def emit_json(payload: dict[str, Any]) -> None:
    print(json.dumps(payload, ensure_ascii=False, indent=2, default=str), flush=True)


def valid_http_url(value: str) -> bool:
    parsed = urlparse((value or "").strip())
    return parsed.scheme in ("http", "https") and bool(parsed.netloc)


def resolve_project(path_arg: str | None) -> dict[str, Any]:
    """Resolve a directory (project root, child module, or parent workspace) to business project(s)."""
    from discovery import discover, key, pom_info, project_info

    raw = Path(path_arg or os.getcwd()).expanduser().resolve()
    if not raw.is_dir():
        raise ValueError(f"目录不存在：{raw}")

    # 1. If path (or an ancestor up to Git root) is already a business project, use it directly.
    candidate = raw
    for parent in list(raw.parents)[:5]:
        if (candidate / ".git").exists():
            break
        parent_pom = pom_info(parent)
        if parent_pom:
            try:
                agg = project_info(parent)
                if key(raw) in {key(p) for p in agg["modulePaths"]}: 
                    candidate = parent
            except (OSError, ValueError):
                pass
        if (parent / ".git").exists():
            break

    if pom_info(candidate):
        try:
            info = project_info(candidate)
            if info.get("businessProject"):
                return {
                    "inputPath": str(raw),
                    "project": info,
                    "candidates": [info],
                    "warnings": [],
                }
        except (OSError, ValueError):
            pass

    # 2. Scan downwards (depth <= 3) for business projects inside a multi-repo workspace.
    scanned = discover([{"path": str(raw), "title": "当前工作区"}], recent=[], max_depth=3)
    projects = scanned.get("projects", [])
    warnings = list(scanned.get("warnings", []))
    if len(projects) == 1:
        return {
            "inputPath": str(raw),
            "project": projects[0],
            "candidates": projects,
            "warnings": warnings,
        }
    if len(projects) > 1:
        return {
            "inputPath": str(raw),
            "project": None,
            "candidates": projects,
            "warnings": warnings,
        }

    # 3. Fallback: non-standard Maven project explicitly pointed at by the user.
    if pom_info(raw):
        info = project_info(raw)
        warnings.append("目录未匹配标准业务项目配对规则（*-module / *-starter），已按普通 Maven 工程解析。")
        return {
            "inputPath": str(raw),
            "project": info,
            "candidates": [info],
            "warnings": warnings,
        }

    return {
        "inputPath": str(raw),
        "project": None,
        "candidates": [],
        "warnings": warnings,
    }


def resolve_target(info: dict[str, Any], target_arg: str | None) -> tuple[dict[str, Any] | None, bool]:
    """Select WAR/starter target module. Returns (selected_target, needs_selection)."""
    from discovery import key

    targets = info.get("targets") or []
    if not targets:
        raise ValueError("当前项目未找到可用的产物模块")

    if target_arg:
        needle = target_arg.strip()
        needle_lower = needle.lower()
        matched: list[dict[str, Any]] = []
        for item in targets:
            item_path = Path(item["path"])
            if (
                item.get("artifact", "").lower() == needle_lower
                or item_path.name.lower() == needle_lower
            ):
                matched.append(item)
                continue
            try:
                cand_path = Path(needle)
                if not cand_path.is_absolute():
                    cand_path = (Path(info["path"]) / cand_path).resolve()
                else:
                    cand_path = cand_path.resolve()
                if key(cand_path) == key(item_path):
                    matched.append(item)
            except OSError:
                pass
        if len(matched) == 1:
            return matched[0], False
        available = ", ".join(f"{t['artifact']} ({Path(t['path']).name})" for t in targets)
        if len(matched) > 1:
            raise ValueError(f"--target '{needle}' 匹配到多个模块，请指定更精确的名称或路径：{available}")
        raise ValueError(f"未找到产物模块 '{needle}'，可选模块：{available}")

    if len(targets) == 1:
        return targets[0], False
    return None, True


def safe_git_info(project_path: str) -> dict[str, Any]:
    from git_status import inspect_repository

    try:
        repo = asdict(inspect_repository(project_path))
        repo["root"] = str(repo["root"])
        repo["dirty"] = repo["changed_count"] > 0
        repo["error"] = ""
        return repo
    except Exception as exc:
        return {"error": str(exc)}


def public_config(config: Any) -> dict[str, Any]:
    from core.app_config import default_config_path

    data = config.to_dict()
    return {
        "configPath": str(default_config_path()),
        "shell": data.get("shell", {}),
        "release": data.get("release", {}),
    }


def environment_info() -> dict[str, Any]:
    return {
        "git": bool(shutil.which("git")),
        "mvn": bool(shutil.which("mvn")),
        "java": bool(shutil.which("java")),
        "python": sys.executable,
    }


def compact_candidates(candidates: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [
        {
            "path": item["path"],
            "artifact": item.get("artifact", ""),
            "version": item.get("version", ""),
            "businessProject": bool(item.get("businessProject")),
            "targets": [t.get("artifact", Path(t["path"]).name) for t in item.get("targets", [])],
        }
        for item in candidates
    ]


def summarize_dependencies(result: dict[str, Any]) -> dict[str, Any]:
    rows = result.get("rows") or []
    included = sum(1 for r in rows if r.get("state") == "已包含远端制品")
    different = sum(1 for r in rows if r.get("different"))
    pending = len(rows) - included - different
    compact_rows = [
        {
            "artifact": r.get("artifact", ""),
            "version": r.get("version", ""),
            "job": r.get("job", ""),
            "jenkinsStatus": (r.get("jenkins") or {}).get("status", ""),
            "jenkinsNumber": (r.get("jenkins") or {}).get("number"),
            "state": r.get("state", ""),
            "different": bool(r.get("different")),
        }
        for r in rows
    ]
    return {
        "total": len(rows),
        "included": included,
        "different": different,
        "pending": pending,
        "rows": compact_rows,
        "unassociated": result.get("unassociated", []),
    }


def should_stream_mvn_line(line: str, verbose: bool) -> bool:
    if verbose:
        return True
    stripped = line.strip()
    if not stripped:
        return False
    if stripped.startswith(("[ERROR]", "BUILD ", "Total time:", "Finished at:")):
        return True
    markers = (
        "[INFO] Building ",
        "[INFO] Reactor Summary",
        "[INFO] BUILD ",
        "[INFO] --- ",
        "[INFO] Packaging webapp",
        "[INFO] Building war:",
        "[INFO] Installing ",
        "[INFO] Maven 进程",
        "[INFO] Maven 结束",
        "[INFO] 普通 Maven 构建",
    )
    return stripped.startswith(markers)


def extract_version_header(markdown: str) -> dict[str, str]:
    versions: dict[str, str] = {}
    in_section = False
    for line in (markdown or "").splitlines():
        s = line.strip()
        if s == "## 版本信息":
            in_section = True
            continue
        if in_section and s.startswith("## "):
            break
        if in_section and s.startswith("- **[") and "]**" in s:
            end = s.index("]**")
            mod = s[5:end].strip()
            ver = s[end + 3 :].strip()
            if mod:
                versions[mod] = ver
    return versions


def cmd_inspect(args: argparse.Namespace) -> int:
    from core.app_config import load_config
    from core.project_layout import set_target
    from core.shell_deploy import find_war
    from maven_preflight import running_maven

    resolved = resolve_project(args.path)
    project = resolved["project"]
    candidates = resolved["candidates"]
    warnings = resolved["warnings"]
    config = load_config()
    env = environment_info()
    mvn_procs = running_maven()
    blockers: list[str] = []
    advisories: list[str] = []

    if not env["git"]:
        blockers.append("未检测到 git 命令")
    if not env["mvn"]:
        blockers.append("未检测到 mvn 命令")
    if mvn_procs:
        detail = "; ".join(f"PID {p['pid']} ({p['project'] or '目录未知'})" for p in mvn_procs)
        blockers.append(f"检测到正在运行的 Maven 进程：{detail}")

    selected_target = None
    needs_target = False
    git_info = None
    existing_war = None

    if project is None:
        status = "multiple_projects" if len(candidates) > 1 else "not_found"
        if status == "multiple_projects":
            blockers.append(f"工作区包含 {len(candidates)} 个业务项目，请指定具体项目目录")
        else:
            blockers.append("当前目录及子目录（深度≤3）未识别到业务 Maven 项目")
    else:
        selected_target, needs_target = resolve_target(project, args.target)
        git_info = safe_git_info(project["path"])
        if needs_target:
            status = "multiple_targets"
            blockers.append(f"项目包含 {len(project['targets'])} 个产物模块，请通过 --target 指定")
        else:
            status = "ready"
            assert selected_target is not None
            set_target(project["path"], selected_target["path"])
            war = find_war(project["path"])
            if war is not None:
                existing_war = {
                    "path": str(war),
                    "sizeBytes": war.stat().st_size,
                    "modifiedAt": datetime.fromtimestamp(war.stat().st_mtime).isoformat(timespec="seconds"),
                }
        if git_info and not git_info.get("error"):
            if git_info.get("dirty"):
                advisories.append(f"Git 工作区有 {git_info['changed_count']} 处未提交改动")
            if git_info.get("behind", 0) > 0:
                advisories.append(f"当前分支落后远端 {git_info['behind']} 个提交")
        if config.shell.get("enabled") and config.shell.get("auto_shell"):
            advisories.append("默认配置已启用构建后自动加壳（会上传至共享目录并触发远端加壳服务）")

    payload = {
        "ok": True,
        "status": status,
        "inputPath": resolved["inputPath"],
        "warnings": warnings,
        "blockers": blockers,
        "advisories": advisories,
        "environment": env,
        "runningMaven": mvn_procs,
        "config": public_config(config),
        "candidates": compact_candidates(candidates),
        "project": (
            {
                "path": project["path"],
                "artifact": project["artifact"],
                "version": project["version"],
                "businessProject": bool(project.get("businessProject")),
                "buildPaths": project.get("buildPaths", [project["path"]]),
                "targets": project.get("targets", []),
                "selectedTarget": selected_target,
                "needsTargetSelection": needs_target,
            }
            if project
            else None
        ),
        "git": git_info,
        "existingWar": existing_war,
    }
    emit_json(payload)
    return 0


def _run_shell_blocking(
    war_path: Path,
    shell_cfg: dict[str, Any],
    artifact: str,
    clean_version: str,
    test_version: bool,
    packaged_stem: str,
    timeout_seconds: int,
    quiet: bool,
) -> Path:
    from core.shell_deploy import run_shell

    done = threading.Event()
    outcome: dict[str, Any] = {"code": -1, "path": None}

    def on_log(line: str) -> None:
        emit_log(f"[SHELL] {line}", quiet=quiet)

    def on_finish(code: int, out_path: str | None) -> None:
        outcome["code"] = code
        outcome["path"] = out_path
        done.set()

    run_shell(
        str(war_path),
        shell_cfg["upload_dir"],
        shell_cfg["trigger_url"],
        shell_cfg["finish_dir"],
        on_log=on_log,
        on_finish=on_finish,
        name=artifact,
        version=clean_version,
        test_version=test_version,
        packaged_stem=packaged_stem,
    )
    if not done.wait(timeout=timeout_seconds):
        raise TimeoutError(f"加壳操作超过 {timeout_seconds} 秒，已停止本地等待（远端任务可能仍在继续）")
    if outcome["code"] != 0 or not outcome["path"]:
        raise RuntimeError("加壳失败，请查看上方 [SHELL] 日志")
    return Path(outcome["path"])


def cmd_package(args: argparse.Namespace) -> int:
    from core.app_config import load_config, remember_project, save_config
    from core.dependency_inventory import context_id
    from core.dependency_monitor import DependencyMonitor, load_options
    from core.git_log import generate_version_md
    from core.maven_build import BuildCancelled, run_build
    from core.maven_repository import settings_paths
    from core.pom_reader import read_root_pom, strip_snapshot
    from core.project_layout import set_target
    from core.release_notes import generate_project_releases
    from core.shell_deploy import build_packaged_name, find_war
    from core.version_notes import build_version_notes, write_version_notes
    from maven_preflight import running_maven

    started = time.monotonic()
    quiet = args.json_only
    phase = "preflight"
    error_tail: list[str] = []
    artifacts: dict[str, str] = {}
    dep_summary: dict[str, Any] | None = None
    dep_warning = ""
    project_path = ""
    target_path = ""
    git_info: dict[str, Any] = {}
    packaged_stem = ""
    versions_map: dict[str, str] = {}

    try:
        # 1. Preflight: concurrent Maven check
        existing_mvn = running_maven()
        if existing_mvn:
            detail = "; ".join(f"PID {item['pid']} ({item['project'] or '目录未知'})" for item in existing_mvn)
            raise RuntimeError(f"发现已有 Maven 构建运行中，本次打包已中止：{detail}")

        resolved = resolve_project(args.path)
        project = resolved["project"]
        if project is None:
            if len(resolved["candidates"]) > 1:
                names = ", ".join(f"{c['artifact']} ({c['path']})" for c in resolved["candidates"])
                raise ValueError(f"工作区包含多个业务项目，请明确指定项目目录：{names}")
            raise ValueError(f"未在 {resolved['inputPath']} 下识别到可打包的 Maven 项目")

        selected_target, needs_target = resolve_target(project, args.target)
        if needs_target or selected_target is None:
            choices = ", ".join(f"{t['artifact']} ({Path(t['path']).name})" for t in project["targets"])
            raise ValueError(f"项目存在多个产物模块，请通过 --target 指定：{choices}")

        project_path = project["path"]
        target_path = selected_target["path"]
        git_info = safe_git_info(project_path)
        config = load_config()
        options = load_options()

        if args.shell is True:
            do_shell = True
        elif args.shell is False:
            do_shell = False
        else:
            do_shell = bool(config.shell.get("enabled") and config.shell.get("auto_shell"))

        if args.test_version is True:
            test_version = True
        elif args.test_version is False:
            test_version = False
        else:
            test_version = bool(config.shell.get("test_version"))

        if do_shell:
            missing = [k for k in ("upload_dir", "finish_dir", "trigger_url") if not config.shell.get(k)]
            if missing:
                raise ValueError(f"已启用加壳，但 %LOCALAPPDATA%/PackageTool/config.json 缺少配置：{', '.join(missing)}")
            if not valid_http_url(config.shell["trigger_url"]):
                raise ValueError(f"加壳触发地址无效：{config.shell['trigger_url']}")

        install_job_object()
        set_target(project_path, target_path)

        emit_log(
            f"[PHASE] 预检通过：{project['artifact']} ({project['version']}) -> 模块 {selected_target['artifact']} | 加壳={'开' if do_shell else '关'} | 测试前缀={'开' if test_version else '关'}",
            quiet=quiet,
        )
        if git_info.get("dirty"):
            emit_log(f"[WARN] Git 工作区存在 {git_info['changed_count']} 处未提交改动（分支：{git_info.get('branch', '')}）", quiet=quiet)

        try:
            build_context = context_id(project_path, settings_paths(project_path))
        except Exception:
            build_context = None

        # 2. Generate version resources
        phase = "prepare_versions"
        emit_log("[PHASE] 1/5 生成项目版本资源（project.md / project-version.md / project-releases.md）", quiet=quiet)
        legacy, _project_md_path, _project_ver_path, project_version = generate_version_md(project_path)
        releases = ""
        if not args.skip_release_service:
            releases, _rel_path, _rel_logs = generate_project_releases(
                project_path,
                config.release["url"],
                config.release["count"],
                on_log=lambda text: emit_log(f"[RELEASE] {text}", quiet=quiet),
            )
        else:
            emit_log("[INFO] 已跳过版本服务登记（--skip-release-service）", quiet=quiet)

        # 3. Maven build
        phase = "maven_build"
        build_paths = project.get("buildPaths") or [project_path]
        emit_log(f"[PHASE] 2/5 执行 Maven 构建（共 {len(build_paths)} 个构建目录）", quiet=quiet)
        cancel = threading.Event()
        deadline = time.monotonic() + args.build_timeout

        for idx, build_path in enumerate(build_paths, 1):
            emit_log(f"[INFO] 构建目录 ({idx}/{len(build_paths)})：{build_path}", quiet=quiet)
            done = threading.Event()
            code_holder: list[int] = []
            ring: deque[str] = deque(maxlen=120)

            def on_line(line: str) -> None:
                ring.append(line)
                if should_stream_mvn_line(line, args.verbose):
                    emit_log(f"[MVN] {line}", quiet=quiet)

            def on_finish(code: int) -> None:
                code_holder.append(code)
                done.set()

            stop_build = run_build(build_path, on_line, on_finish, cancel_event=cancel)
            timed_out = False
            try:
                while not done.wait(0.2):
                    if time.monotonic() >= deadline:
                        timed_out = True
                        stop_build()
            except KeyboardInterrupt:
                cancel.set()
                stop_build()
                done.wait(timeout=5)
                raise BuildCancelled("用户中断构建")

            if timed_out:
                error_tail = list(ring)[-60:]
                raise TimeoutError(f"Maven 构建超过 {args.build_timeout} 秒，已终止进程树")
            if not code_holder or code_holder[0] != 0:
                error_tail = list(ring)[-60:]
                if not args.verbose:
                    emit_log("[ERROR] Maven 构建失败，最后 40 行原始日志：", quiet=quiet)
                    for tail_line in error_tail[-40:]:
                        emit_log(f"  {tail_line}", quiet=quiet)
                raise RuntimeError(f"Maven 构建失败（目录：{build_path}，返回码：{code_holder[0] if code_holder else -1}）")

        # 4. Version notes & artifact collection
        phase = "version_notes"
        emit_log("[PHASE] 3/5 整理产品版本说明与产物命名", quiet=quiet)
        combined, note_logs = build_version_notes(project_path, legacy, project_version, releases)
        for line in note_logs:
            emit_log(f"[NOTES] {line}", quiet=quiet)
        versions_map = extract_version_header(combined)

        war = find_war(project_path)
        artifact, version = read_root_pom(project_path)
        clean_version = strip_snapshot(version)
        ts = project_version.rsplit("-", 1)[-1] if project_version else datetime.now().strftime("%Y%m%d%H%M")
        packaged_stem = build_packaged_name(
            war.stem if war else artifact,
            artifact,
            clean_version,
            ts,
            test_version,
        )
        out_dir = war.parent if war else Path(target_path) / "target"
        out_dir.mkdir(parents=True, exist_ok=True)
        notes_path = write_version_notes(out_dir, combined, packaged_stem + ".md")
        artifacts["notes"] = str(notes_path)
        if war is not None:
            artifacts["war"] = str(war)
        else:
            jars = sorted(out_dir.glob("*.jar"), key=lambda p: p.stat().st_mtime, reverse=True)
            if jars:
                artifacts["jar"] = str(jars[0])

        # 5. Post-build dependency verification
        if war is not None and not args.skip_deps and build_context:
            phase = "verify_deps"
            emit_log("[PHASE] 4/5 核验包内依赖", quiet=quiet)
            try:
                current_ctx = context_id(project_path, settings_paths(project_path))
                if current_ctx != build_context:
                    raise ValueError("构建期间项目配置发生变化，本次产物未更新核验基线")
                monitor = DependencyMonitor(project_path, options)
                dep_raw = monitor.poll(threading.Event(), force=True, war=str(war))
                dep_summary = summarize_dependencies(dep_raw)
                emit_log(
                    f"[DEPS] 共 {dep_summary['total']} 项追踪依赖：已包含 {dep_summary['included']}，有差异 {dep_summary['different']}，待核验 {dep_summary['pending']}",
                    quiet=quiet,
                )
            except Exception as exc:
                dep_warning = str(exc)
                emit_log(f"[WARN] 依赖核验未完成（不影响产物）：{dep_warning}", quiet=quiet)
        else:
            emit_log("[PHASE] 4/5 跳过包内依赖核验", quiet=quiet)

        # 6. Shell encryption
        if war is not None and do_shell:
            phase = "shell"
            emit_log("[PHASE] 5/5 执行自动加壳（上传共享目录 -> 远端加密 -> 取回 .protect.war）", quiet=quiet)
            protected_path = _run_shell_blocking(
                war_path=war,
                shell_cfg=config.shell,
                artifact=artifact,
                clean_version=clean_version,
                test_version=test_version,
                packaged_stem=packaged_stem,
                timeout_seconds=args.shell_timeout,
                quiet=quiet,
            )
            artifacts["protected"] = str(protected_path)
        else:
            emit_log("[PHASE] 5/5 未启用加壳，打包流程结束", quiet=quiet)

        # 7. Sync recent project history (non-fatal)
        if not args.no_remember:
            try:
                config.recent_projects = remember_project(config.recent_projects, project_path)
                save_config(config)
            except Exception:
                pass

        phase = "done"
        emit_json(
            {
                "ok": True,
                "phase": phase,
                "project": project_path,
                "artifact": artifact,
                "version": version,
                "target": target_path,
                "branch": git_info.get("branch", ""),
                "gitDirty": bool(git_info.get("dirty")),
                "packagedStem": packaged_stem,
                "shellExecuted": bool("protected" in artifacts),
                "testVersion": test_version,
                "artifacts": artifacts,
                "versions": versions_map,
                "dependencyCheck": dep_summary,
                "dependencyWarning": dep_warning,
                "durationSeconds": round(time.monotonic() - started, 1),
            }
        )
        return 0

    except Exception as exc:
        emit_json(
            {
                "ok": False,
                "phase": phase,
                "project": project_path,
                "target": target_path,
                "branch": git_info.get("branch", ""),
                "packagedStem": packaged_stem,
                "artifacts": artifacts,
                "error": str(exc),
                "errorTail": error_tail,
                "durationSeconds": round(time.monotonic() - started, 1),
            }
        )
        return 1


def cmd_shell(args: argparse.Namespace) -> int:
    from core.app_config import load_config
    from core.pom_reader import read_root_pom, strip_snapshot
    from core.project_layout import set_target
    from core.shell_deploy import build_packaged_name, find_war

    started = time.monotonic()
    quiet = args.json_only
    try:
        resolved = resolve_project(args.path)
        project = resolved["project"]
        if project is None:
            raise ValueError(f"未在 {resolved['inputPath']} 下识别到唯一业务项目")
        selected_target, needs_target = resolve_target(project, args.target)
        if needs_target or selected_target is None:
            choices = ", ".join(f"{t['artifact']} ({Path(t['path']).name})" for t in project["targets"])
            raise ValueError(f"项目存在多个产物模块，请通过 --target 指定：{choices}")

        project_path = project["path"]
        target_path = selected_target["path"]
        install_job_object()
        set_target(project_path, target_path)

        war = find_war(project_path)
        if war is None:
            raise ValueError("未找到已有 WAR 产物，请先执行打包构建")

        config = load_config()
        missing = [k for k in ("upload_dir", "finish_dir", "trigger_url") if not config.shell.get(k)]
        if missing:
            raise ValueError(f"加壳配置不完整，缺少：{', '.join(missing)}")
        if not valid_http_url(config.shell["trigger_url"]):
            raise ValueError(f"加壳触发地址无效：{config.shell['trigger_url']}")

        if args.test_version is True:
            test_version = True
        elif args.test_version is False:
            test_version = False
        else:
            test_version = bool(config.shell.get("test_version"))

        artifact, version = read_root_pom(project_path)
        clean_version = strip_snapshot(version)
        ts = datetime.now().strftime("%Y%m%d%H%M")
        packaged_stem = (args.stem or "").strip() or build_packaged_name(
            war.stem, artifact, clean_version, ts, test_version
        )

        emit_log(f"[PHASE] 对已有 WAR 执行加壳：{war.name} -> {packaged_stem}.protect.war", quiet=quiet)
        protected_path = _run_shell_blocking(
            war_path=war,
            shell_cfg=config.shell,
            artifact=artifact,
            clean_version=clean_version,
            test_version=test_version,
            packaged_stem=packaged_stem,
            timeout_seconds=args.shell_timeout,
            quiet=quiet,
        )
        emit_json(
            {
                "ok": True,
                "project": project_path,
                "target": target_path,
                "packagedStem": packaged_stem,
                "testVersion": test_version,
                "artifacts": {"war": str(war), "protected": str(protected_path)},
                "durationSeconds": round(time.monotonic() - started, 1),
            }
        )
        return 0
    except Exception as exc:
        emit_json({"ok": False, "error": str(exc), "durationSeconds": round(time.monotonic() - started, 1)})
        return 1


def cmd_deps(args: argparse.Namespace) -> int:
    from core.dependency_monitor import DependencyMonitor, load_options
    from core.project_layout import set_target
    from core.shell_deploy import find_war

    try:
        resolved = resolve_project(args.path)
        project = resolved["project"]
        if project is None:
            raise ValueError(f"未在 {resolved['inputPath']} 下识别到唯一业务项目")
        selected_target, needs_target = resolve_target(project, args.target)
        if needs_target or selected_target is None:
            choices = ", ".join(f"{t['artifact']} ({Path(t['path']).name})" for t in project["targets"])
            raise ValueError(f"项目存在多个产物模块，请通过 --target 指定：{choices}")

        project_path = project["path"]
        set_target(project_path, selected_target["path"])
        war = find_war(project_path)
        options = load_options()
        monitor = DependencyMonitor(project_path, options)
        result = monitor.poll(
            threading.Event(),
            force=True,
            resolve=bool(args.resolve),
            war=str(war) if (war and args.from_war) else None,
        )
        emit_json(
            {
                "ok": True,
                "project": project_path,
                "target": selected_target["path"],
                "war": str(war) if war else "",
                "dependencyCheck": summarize_dependencies(result),
            }
        )
        return 0
    except Exception as exc:
        emit_json({"ok": False, "error": str(exc)})
        return 1


def cmd_jenkins(args: argparse.Namespace) -> int:
    from core.dependency_monitor import load_options
    from jenkins_live import read_builds

    try:
        options = load_options()
        data = read_builds(options, limit=args.limit)
        emit_json({"ok": True, **data})
        return 0
    except Exception as exc:
        emit_json({"ok": False, "error": str(exc)})
        return 1


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="package_cli.py",
        description="业务 Maven 项目标准打包 CLI（复用 dsh-project-package/engine）",
    )
    parser.add_argument("--engine-dir", default=None, help="覆盖 dsh-project-package/engine 目录路径")
    sub = parser.add_subparsers(dest="command", required=True)

    p_inspect = sub.add_parser("inspect", help="只读预检：项目识别、Git 状态、Maven 并发检查与配置摘要")
    p_inspect.add_argument("path", nargs="?", default=None, help="项目或工作区目录（默认当前目录）")
    p_inspect.add_argument("--target", default=None, help="显式指定产物模块名或路径")
    p_inspect.add_argument("--json-only", action="store_true", help="静默 stderr 进度日志")
    p_inspect.set_defaults(func=cmd_inspect)

    p_pkg = sub.add_parser("package", help="执行完整打包流程（版本说明 + Maven + 产物说明 + 依赖核验 + 可选加壳）")
    p_pkg.add_argument("path", nargs="?", default=None, help="项目或工作区目录（默认当前目录）")
    p_pkg.add_argument("--target", default=None, help="显式指定产物模块名或路径")
    g_shell = p_pkg.add_mutually_exclusive_group()
    g_shell.add_argument("--shell", dest="shell", action="store_true", default=None, help="强制启用构建后加壳")
    g_shell.add_argument("--no-shell", dest="shell", action="store_false", help="跳过加壳，仅产出 WAR 与版本说明")
    g_test = p_pkg.add_mutually_exclusive_group()
    g_test.add_argument("--test-version", dest="test_version", action="store_true", default=None, help="产物名添加 test- 前缀")
    g_test.add_argument("--no-test-version", dest="test_version", action="store_false", help="强制不加 test- 前缀")
    p_pkg.add_argument("--skip-deps", action="store_true", help="跳过构建后包内依赖核验")
    p_pkg.add_argument("--skip-release-service", action="store_true", help="跳过远端版本说明服务登记")
    p_pkg.add_argument("--build-timeout", type=int, default=3600, help="Maven 构建超时秒数（默认 3600）")
    p_pkg.add_argument("--shell-timeout", type=int, default=720, help="加壳等待超时秒数（默认 720）")
    p_pkg.add_argument("--verbose", action="store_true", help="输出全部原始 Maven 日志到 stderr")
    p_pkg.add_argument("--no-remember", action="store_true", help="不写入 PackageTool 最近项目历史")
    p_pkg.add_argument("--json-only", action="store_true", help="静默 stderr 进度日志")
    p_pkg.set_defaults(func=cmd_package)

    p_shell = sub.add_parser("shell", help="对已有 WAR 产物单独执行加壳")
    p_shell.add_argument("path", nargs="?", default=None, help="项目或工作区目录（默认当前目录）")
    p_shell.add_argument("--target", default=None, help="显式指定产物模块名或路径")
    g_stest = p_shell.add_mutually_exclusive_group()
    g_stest.add_argument("--test-version", dest="test_version", action="store_true", default=None, help="产物名添加 test- 前缀")
    g_stest.add_argument("--no-test-version", dest="test_version", action="store_false", help="强制不加 test- 前缀")
    p_shell.add_argument("--stem", default=None, help="显式指定加壳基础文件名（不含扩展名）")
    p_shell.add_argument("--shell-timeout", type=int, default=720, help="加壳等待超时秒数（默认 720）")
    p_shell.add_argument("--json-only", action="store_true", help="静默 stderr 进度日志")
    p_shell.set_defaults(func=cmd_shell)

    p_deps = sub.add_parser("deps", help="单次核验项目追踪依赖与 Jenkins/远端制品一致性")
    p_deps.add_argument("path", nargs="?", default=None, help="项目或工作区目录（默认当前目录）")
    p_deps.add_argument("--target", default=None, help="显式指定产物模块名或路径")
    p_deps.add_argument("--resolve", action="store_true", help="强制重新解析 Maven 依赖树")
    p_deps.add_argument("--from-war", action="store_true", help="同时扫描当前最新 WAR 更新包内核验基线")
    p_deps.add_argument("--json-only", action="store_true", help="静默 stderr 进度日志")
    p_deps.set_defaults(func=cmd_deps)

    p_jk = sub.add_parser("jenkins", help="读取一次 Jenkins 全部任务最新构建快照")
    p_jk.add_argument("--limit", type=int, default=12, help="最多返回条数（默认 12）")
    p_jk.add_argument("--json-only", action="store_true", help="静默 stderr 进度日志")
    p_jk.set_defaults(func=cmd_jenkins)

    return parser


def main(argv: list[str] | None = None) -> int:
    setup_stdio()
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        ensure_engine(args.engine_dir)
    except Exception as exc:
        emit_json({"ok": False, "error": str(exc)})
        return 2
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
