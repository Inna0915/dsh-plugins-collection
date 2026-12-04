"""Offline unit tests for skills/project-package/scripts/package_cli.py."""
from __future__ import annotations

import io
import json
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

SCRIPTS_DIR = Path(__file__).resolve().parents[1]
ENGINE_DIR = Path(__file__).resolve().parents[4] / "plugins" / "dsh-project-package" / "engine"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))
if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

import package_cli  # noqa: E402


def _write_pom(directory: Path, artifact: str, version: str = "1.0.0-SNAPSHOT", packaging: str = "pom", modules: list[str] | None = None) -> None:
    directory.mkdir(parents=True, exist_ok=True)
    mod_xml = ""
    if modules:
        items = "".join(f"<module>{m}</module>" for m in modules)
        mod_xml = f"<modules>{items}</modules>"
    xml = (
        "<project>"
        "<modelVersion>4.0.0</modelVersion>"
        "<groupId>com.example</groupId>"
        f"<artifactId>{artifact}</artifactId>"
        f"<version>{version}</version>"
        f"<packaging>{packaging}</packaging>"
        f"{mod_xml}"
        "</project>"
    )
    (directory / "pom.xml").write_text(xml, encoding="utf-8")


def _make_business_project(root: Path, prefix: str = "wms-p277", extra_starter: str | None = None) -> Path:
    modules = [f"{prefix}-module", f"{prefix}-starter"]
    if extra_starter:
        modules.append(extra_starter)
    _write_pom(root, prefix, "2.3.0-SNAPSHOT", "pom", modules)
    _write_pom(root / f"{prefix}-module", f"{prefix}-module", "2.3.0-SNAPSHOT", "jar")
    _write_pom(root / f"{prefix}-starter", f"{prefix}-starter", "2.3.0-SNAPSHOT", "war")
    if extra_starter:
        _write_pom(root / extra_starter, extra_starter, "2.3.0-SNAPSHOT", "war")
    return root


class PackageCliTests(unittest.TestCase):
    def test_find_engine_dir(self) -> None:
        found = package_cli.find_engine_dir()
        self.assertEqual(found, ENGINE_DIR.resolve())

    def test_resolve_project_from_root_child_and_parent_workspace(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Path(tmp)
            proj = _make_business_project(ws / "wms-p277", "wms-p277")

            # From project root
            r1 = package_cli.resolve_project(str(proj))
            self.assertEqual(Path(r1["project"]["path"]), proj.resolve())

            # From child starter directory
            r2 = package_cli.resolve_project(str(proj / "wms-p277-starter"))
            self.assertEqual(Path(r2["project"]["path"]), proj.resolve())

            # From parent workspace directory
            r3 = package_cli.resolve_project(str(ws))
            self.assertEqual(Path(r3["project"]["path"]), proj.resolve())

    def test_resolve_multiple_projects_reports_candidates(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = Path(tmp)
            _make_business_project(ws / "wms-p100", "wms-p100")
            _make_business_project(ws / "wms-p200", "wms-p200")
            res = package_cli.resolve_project(str(ws))
            self.assertIsNone(res["project"])
            self.assertEqual(len(res["candidates"]), 2)

    def test_resolve_target_single_and_multi(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            proj = _make_business_project(Path(tmp) / "wms-p277", "wms-p277", extra_starter="wms-p277-admin")
            info = package_cli.resolve_project(str(proj))["project"]
            selected, needs = package_cli.resolve_target(info, None)
            self.assertIsNone(selected)
            self.assertTrue(needs)

            selected2, needs2 = package_cli.resolve_target(info, "wms-p277-admin")
            self.assertFalse(needs2)
            self.assertEqual(selected2["artifact"], "wms-p277-admin")

    def test_inspect_command_outputs_valid_json(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            proj = _make_business_project(Path(tmp) / "wms-p277", "wms-p277")
            buf = io.StringIO()
            with mock.patch("maven_preflight.running_maven", return_value=[]):
                with redirect_stdout(buf):
                    rc = package_cli.main(["inspect", str(proj), "--json-only"])
            self.assertEqual(rc, 0)
            data = json.loads(buf.getvalue())
            self.assertTrue(data["ok"])
            self.assertEqual(data["status"], "ready")
            self.assertEqual(data["project"]["artifact"], "wms-p277")
            self.assertEqual(data["project"]["selectedTarget"]["artifact"], "wms-p277-starter")

    def test_package_aborts_when_maven_running(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            proj = _make_business_project(Path(tmp) / "wms-p277", "wms-p277")
            buf = io.StringIO()
            with mock.patch("maven_preflight.running_maven", return_value=[{"pid": 9999, "project": "D:/other"}]):
                with redirect_stdout(buf):
                    rc = package_cli.main(["package", str(proj), "--json-only", "--no-shell"])
            self.assertEqual(rc, 1)
            data = json.loads(buf.getvalue())
            self.assertFalse(data["ok"])
            self.assertEqual(data["phase"], "preflight")
            self.assertIn("9999", data["error"])

    def test_package_end_to_end_mocked(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            proj = _make_business_project(Path(tmp) / "wms-p277", "wms-p277")
            war_dir = proj / "wms-p277-starter" / "target"
            war_dir.mkdir(parents=True, exist_ok=True)
            war_file = war_dir / "wms-p277-starter.war"
            war_file.write_bytes(b"fake-war")

            def fake_run_build(build_path, on_line, on_finish, cancel_event=None):
                on_line("[INFO] Building wms-p277 2.3.0-SNAPSHOT")
                on_line("[INFO] BUILD SUCCESS")
                on_finish(0)
                return lambda: None

            buf = io.StringIO()
            with (
                mock.patch("maven_preflight.running_maven", return_value=[]),
                mock.patch("core.git_log.generate_version_md", return_value=("2026-11-24\n  feat: test\n", proj / "a", proj / "b", "2.3.0-202611242330")),
                mock.patch("core.release_notes.generate_project_releases", return_value=("", proj / "c", [])),
                mock.patch("core.maven_build.run_build", side_effect=fake_run_build),
                mock.patch("core.version_notes.build_version_notes", return_value=("# 版本说明\n\n## 版本信息\n\n- **[project]** 2.3.0-202611242330\n", [])),
            ):
                with redirect_stdout(buf):
                    rc = package_cli.main([
                        "package",
                        str(proj),
                        "--no-shell",
                        "--skip-deps",
                        "--test-version",
                        "--no-remember",
                        "--json-only",
                    ])
            self.assertEqual(rc, 0)
            data = json.loads(buf.getvalue())
            self.assertTrue(data["ok"])
            self.assertEqual(data["packagedStem"], "test-wms-p277-2.3.0-202611242330")
            self.assertTrue(Path(data["artifacts"]["notes"]).is_file())
            self.assertEqual(Path(data["artifacts"]["war"]).resolve(), war_file.resolve())
            self.assertEqual(data["versions"], {"project": "2.3.0-202611242330"})


if __name__ == "__main__":
    unittest.main()
