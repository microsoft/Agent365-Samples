# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""Build standalone distributions without consulting a developer's local secrets."""

import shutil
import subprocess
import sys
import tarfile
import unittest
import uuid
import zipfile
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
RUNTIME_FILES = {
    "agent.py",
    "agent_interface.py",
    "host_agent_server.py",
    "local_authentication_options.py",
    "mcp_tool_registration_service.py",
    "observability_config.py",
    "start_with_generic_host.py",
    "turn_context_utils.py",
    "observability/__init__.py",
    "observability/app_token_resolver.py",
    "ToolingManifest.json",
}
SOURCE_FILES = RUNTIME_FILES | {"pyproject.toml", "README.md", ".env.template"}


class PackagingTests(unittest.TestCase):
    def test_standalone_wheel_and_sdist_only_ship_allowlisted_files(self):
        project = ROOT / f".packaging-test-{uuid.uuid4().hex}"
        marker = b"synthetic-packaging-secret-must-not-ship"
        project.mkdir()
        try:
            # Stop Hatch's upward VCS-ignore search at this standalone fixture.
            (project / ".git").mkdir()
            for name in SOURCE_FILES:
                target = project / name
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(ROOT / name, target)
            for name in (
                ".env", ".env.local", ".env.production", ".env.backup", ".env.template.bak",
                "a365.config.json", "a365.generated.config.json", "credentials.json",
                "log.txt", "agent.log", "logs/server.log", "config/secrets.json",
                "observability/.env", "observability/.env.production",
                "observability/config.json", "observability/debug.log",
                "observability/credentials.py", "tests/test_unshipped.py",
                ".venv/site-packages/vendor.py",
            ):
                target = project / name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(marker)
            result = subprocess.run(
                [sys.executable, "-m", "hatchling", "build", "-t", "wheel", "-t", "sdist"],
                cwd=project, capture_output=True, text=True, timeout=120,
            )
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            wheel, = (project / "dist").glob("*.whl")
            source, = (project / "dist").glob("*.tar.gz")
            with zipfile.ZipFile(wheel) as archive:
                contents = {
                    name: archive.read(name) for name in archive.namelist()
                    if not name.endswith("/")
                }
            self.assertEqual(
                {name for name in contents if ".dist-info/" not in name}, RUNTIME_FILES
            )
            for name, data in contents.items():
                with self.subTest(archive="wheel", name=name):
                    self.assertNotIn(marker, data)
            with tarfile.open(source) as archive:
                contents = {}
                for member in archive.getmembers():
                    if member.isfile():
                        with archive.extractfile(member) as stream:
                            contents[member.name.split("/", 1)[1]] = stream.read()
            self.assertEqual(set(contents), SOURCE_FILES | {"PKG-INFO"})
            for name, data in contents.items():
                with self.subTest(archive="sdist", name=name):
                    self.assertNotIn(marker, data)
        finally:
            shutil.rmtree(project)


if __name__ == "__main__":
    unittest.main()
