"""Verify scripts/review-pr.sh --brief guard and header quoting offline."""

from __future__ import annotations

import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import tempfile
import unittest


SCRIPT = Path(__file__).with_name("review-pr.sh")


def make_stub_path(root: Path, tools: tuple[str, ...]) -> str:
    """Create a minimal PATH containing only symlinks to the named host tools."""
    bin_dir = root / "stub-bin"
    bin_dir.mkdir(exist_ok=True)
    for tool in tools:
        resolved = shutil.which(tool, path="/usr/bin:/bin")
        if resolved is None:
            raise RuntimeError(f"required system tool not found in /usr/bin:/bin: {tool}")
        link = bin_dir / tool
        if not link.exists():
            link.symlink_to(resolved)
    return str(bin_dir)


def extract_bash_function(script_text: str, name: str) -> str:
    match = re.search(rf"^{re.escape(name)}\(\)\s*\{{.*?^\}}", script_text, re.M | re.S)
    if not match:
        raise AssertionError(f"function {name}() not found in {SCRIPT}")
    return match.group(0)


class ReviewPrBriefGuard(unittest.TestCase):
    def run_brief(self, brief_path: str, cwd: Path | None = None) -> subprocess.CompletedProcess[str]:
        with tempfile.TemporaryDirectory() as stub_root:
            # Expose only grep so the brief guard runs, while a clean brief
            # deterministically stops at the tool check (`git is not installed`)
            # regardless of what else exists in /usr/bin or /bin.
            stub_path = make_stub_path(Path(stub_root), ("grep",))
            env = {
                "PATH": stub_path,
                "HOME": os.environ.get("HOME", "/tmp"),
            }
            return subprocess.run(
                ["/bin/bash", str(SCRIPT), "--local", "HEAD", "--brief", brief_path],
                cwd=cwd,
                env=env,
                capture_output=True,
                text=True,
            )

    def test_blocks_reviews_and_thermo_nuclear_headings(self):
        blocked_cases = [
            "# Reviews\n",
            "## Reviews\n",
            "### Reviews:\n",
            "   ###### **Reviews:** ##\n",
            "## **Reviews**\n",
            "## reviews\n",
            "## Reviews (round 1)\n",
            "### **Reviews** — final pass\n",
            "**Reviews**\n",
            "   **Reviews:**\n",
            "**Reviews (round 1)**\n",
            "# Thermo-nuclear review\n",
            "## Required thermo-nuclear review\n",
            "## Thermonuclear review\n",
            "   ### **Thermo-Nuclear Review:**\n",
            "#### Pre-merge thermonuclear review checklist\n",
            "**Thermo-nuclear review**\n",
            "**Thermonuclear review:**\n",
        ]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for idx, heading in enumerate(blocked_cases):
                brief = root / f"blocked-{idx}.md"
                brief.write_text(f"## Summary\n\nBody.\n\n{heading}\nContent.\n", encoding="utf-8")
                res = self.run_brief(str(brief))
                self.assertEqual(res.returncode, 1, f"expected block for {heading!r}: {res.stderr}")
                self.assertIn("--brief must omit the Reviews and Thermo-nuclear review sections", res.stderr)

    def test_blocks_dash_prefixed_brief_filename(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            brief = root / "-brief.md"
            brief.write_text("## Summary\n\n## Reviews\n", encoding="utf-8")
            res = self.run_brief("-brief.md", cwd=root)
            self.assertEqual(res.returncode, 1, res.stderr)
            self.assertIn("--brief must omit the Reviews and Thermo-nuclear review sections", res.stderr)

    def test_rejects_missing_or_unreadable_brief(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            missing = self.run_brief(str(root / "does-not-exist.md"))
            self.assertEqual(missing.returncode, 2)
            self.assertIn("--brief file not found or not readable", missing.stderr)

            unreadable = root / "secret.md"
            unreadable.write_text("## Summary\n", encoding="utf-8")
            unreadable.chmod(0)
            try:
                if os.geteuid() != 0:
                    res = self.run_brief(str(unreadable))
                    self.assertEqual(res.returncode, 2)
                    self.assertIn("--brief file not found or not readable", res.stderr)
            finally:
                unreadable.chmod(stat.S_IRUSR | stat.S_IWUSR)

    def test_allows_clean_brief_with_body_mentions(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            brief = root / "clean.md"
            brief.write_text(
                "## Summary\n\n"
                "Mentions reviews, thermonuclear review and thermo-nuclear review in prose.\n"
                "**Reviews** are helpful when independent.\n\n"
                "## Validation\n\nTests pass.\n",
                encoding="utf-8",
            )
            res = self.run_brief(str(brief))
            self.assertNotIn("--brief must omit", res.stderr)
            self.assertEqual(res.returncode, 2, res.stderr)
            self.assertIn("git is not installed", res.stderr)

    def test_untrusted_header_quotes_brief_including_dash_filename(self):
        script_text = SCRIPT.read_text(encoding="utf-8")
        untrusted_header_fn = extract_bash_function(script_text, "untrusted_header")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # Use system /usr/bin/sed directly so BSD sed incompatibilities fail here.
            stub_path = make_stub_path(root, ("sed",))
            for filename in ("clean.md", "-brief.md"):
                brief = root / filename
                brief.write_text("## Summary\n\nLine two.\n", encoding="utf-8")
                driver = (
                    "set -Eeuo pipefail\n"
                    "range='abc..def'\n"
                    "pr=''\n"
                    "repo=''\n"
                    "pr_url=''\n"
                    "title='Test title'\n"
                    "binaries=''\n"
                    f"extra='{filename}'\n"
                    f"{untrusted_header_fn}\n"
                    "untrusted_header\n"
                )
                res = subprocess.run(
                    ["/bin/bash", "-c", driver],
                    cwd=root,
                    env={"PATH": stub_path, "HOME": os.environ.get("HOME", "/tmp")},
                    capture_output=True,
                    text=True,
                )
                self.assertEqual(res.returncode, 0, f"untrusted_header failed for {filename}: {res.stderr}")
                self.assertIn("> ## Summary\n>\n> Line two.\n", res.stdout.replace("> \n", ">\n"))


if __name__ == "__main__":
    unittest.main()
