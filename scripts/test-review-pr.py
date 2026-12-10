"""Verify scripts/review-pr.sh --brief guard offline without invoking models."""

import os
from pathlib import Path
import stat
import subprocess
import tempfile
import unittest


SCRIPT = Path(__file__).with_name("review-pr.sh")


class ReviewPrBriefGuard(unittest.TestCase):
    def run_brief(self, brief_path: str, cwd: Path | None = None) -> subprocess.CompletedProcess[str]:
        # Restrict PATH to standard utilities so a passing brief fails fast at
        # the tool check (never touching git, gh, codex or claude).
        env = {
            "PATH": "/usr/bin:/bin",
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
            "# Thermo-nuclear review\n",
            "## Required thermo-nuclear review\n",
            "   ### **Thermo-Nuclear Review:**\n",
            "#### Pre-merge thermo-nuclear review checklist\n",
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
                "Mentions reviews and thermo-nuclear review in prose, not as headings.\n\n"
                "## Validation\n\nTests pass.\n",
                encoding="utf-8",
            )
            res = self.run_brief(str(brief))
            self.assertNotIn("--brief must omit", res.stderr)
            self.assertEqual(res.returncode, 2, res.stderr)
            self.assertIn("is not installed", res.stderr)


if __name__ == "__main__":
    unittest.main()
