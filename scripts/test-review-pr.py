"""Verify scripts/review-pr.sh --brief guard, header quoting and snapshot offline."""

from __future__ import annotations

import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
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


def extract_snapshot_step(script_text: str) -> tuple[str, str]:
    """Return step 2's media pattern and step 5's Python, as the script runs them."""
    media = re.search(r"^media='([^']*)'$", script_text, re.M)
    step = re.search(r"^python3 -I - [^\n]*\"\$review/tree\"[^\n]*<<'EOF'[^\n]*\n(.*?)^EOF$", script_text, re.M | re.S)
    if not media or not step:
        raise AssertionError(f"the media pattern or the snapshot step was not found in {SCRIPT}")
    return media.group(1), step.group(1)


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


class ReviewPrSnapshot(unittest.TestCase):
    MEDIA_PLACEHOLDER = "(unchanged binary image, PDF or font, not included in the snapshot)"
    LARGE_PLACEHOLDER = "(file larger than 10 MB, not included in the snapshot)"
    PNG = b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR"

    def setUp(self):
        self.media, self.step = extract_snapshot_step(SCRIPT.read_text(encoding="utf-8"))
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        # Nothing from the caller's Git environment (a hook's GIT_DIR, say) leaks in.
        self.env = {"PATH": os.environ["PATH"], "HOME": str(self.tmp),
                    "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1"}
        self.repo = self.tmp / "repo"
        self.repo.mkdir()
        self.git("init", "-q")

    def git(self, *args: str) -> str:
        return subprocess.run(
            ["git", "-C", str(self.repo), "-c", "user.name=Test", "-c", "user.email=test@example.com",
             "-c", "core.symlinks=true", "-c", "commit.gpgsign=false", *args],
            check=True, capture_output=True, text=True, env=self.env).stdout.strip()

    def commit(self, files: dict[str, bytes], links: dict[str, str] | None = None) -> str:
        for rel, data in files.items():
            (self.repo / rel).parent.mkdir(parents=True, exist_ok=True)
            (self.repo / rel).write_bytes(data)
        for rel, target in (links or {}).items():
            os.symlink(target, self.repo / rel)
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "fixture")
        return self.git("rev-parse", "HEAD")

    def snapshot(self, base: str, step: str | None = None) -> tuple[subprocess.CompletedProcess[str], Path]:
        tree = self.tmp / "tree"
        tree.mkdir()
        res = subprocess.run([sys.executable, "-I", "-", "HEAD", base, str(tree), str(self.repo / ".git"), self.media],
                             input=step or self.step, capture_output=True, text=True, env=self.env)
        return res, tree

    def with_cap(self, cap: int) -> str:
        original = "MAX_BLOB, MAX_TOTAL = 10_000_000, 300_000_000"
        self.assertIn(original, self.step)
        return self.step.replace(original, f"MAX_BLOB, MAX_TOTAL = 10_000_000, {cap}")

    def test_unchanged_binary_media_and_large_files_become_placeholders(self):
        base = self.commit({
            "real.png": self.PNG,
            "copy.png": self.PNG,  # the same blob under a second path
            "fonts/mono.TTF": b"\x00\x01\x00\x00font",
            "Code.PNG": b"fn main() {}\n",  # text under a media name stays readable
            "text.pdf": b"%PDF-1.4\nno NUL bytes\n",
            "late.png": b"A" * 8000 + b"\x00",  # Git's test reads only the first 8000 bytes
            "notes.txt": b"hello\n",
            "big.bin": b"\x00" * 10_000_001,
        }, links={"link.png": "real.png"})
        self.commit({"added.png": self.PNG + b"added", "fonts/mono.TTF": b"\x00\x01\x00\x00changed"})
        res, tree = self.snapshot(base)
        self.assertEqual(res.returncode, 0, res.stderr)
        read = lambda rel: (tree / rel).read_bytes()
        self.assertEqual(read("real.png"), self.MEDIA_PLACEHOLDER.encode())
        self.assertEqual(read("copy.png"), self.MEDIA_PLACEHOLDER.encode())
        self.assertEqual(read("big.bin"), self.LARGE_PLACEHOLDER.encode())
        # Media the pull request adds or changes stay as committed.
        self.assertEqual(read("added.png"), self.PNG + b"added")
        self.assertEqual(read("fonts/mono.TTF"), b"\x00\x01\x00\x00changed")
        self.assertEqual(read("Code.PNG"), b"fn main() {}\n")
        self.assertEqual(read("text.pdf"), b"%PDF-1.4\nno NUL bytes\n")
        self.assertEqual(read("late.png"), b"A" * 8000 + b"\x00")
        self.assertEqual(read("notes.txt"), b"hello\n")
        self.assertEqual(read("link.png"), b"symbolic link to: real.png")
        self.assertFalse((tree / "link.png").is_symlink())

    def test_left_out_media_does_not_count_towards_the_cap(self):
        head = self.commit({"a.txt": b"a" * 600, "image.png": b"\x00" * 50_000})
        res, _ = self.snapshot(head, self.with_cap(1_000))
        self.assertEqual(res.returncode, 0, res.stderr)

    def test_written_text_over_the_cap_stops_the_snapshot(self):
        head = self.commit({"a.txt": b"a" * 600, "b.txt": b"b" * 600})
        res, _ = self.snapshot(head, self.with_cap(1_000))
        self.assertEqual(res.returncode, 1)
        self.assertIn("the snapshot would exceed 300 MB", res.stderr)

    def test_the_cap_counts_the_symbolic_link_prefix(self):
        head = self.commit({"a.txt": b"a" * 985}, links={"link": "0123456789"})
        res, _ = self.snapshot(head, self.with_cap(1_000))
        # 995 bytes of content, but 1,013 bytes written.
        self.assertEqual(res.returncode, 1, res.stderr)
        self.assertIn("the snapshot would exceed 300 MB", res.stderr)


if __name__ == "__main__":
    unittest.main()
