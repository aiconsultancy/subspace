#!/usr/bin/env python3
from pathlib import Path
import subprocess
import tempfile

script = Path(__file__).with_name("check-layout.py")
with tempfile.TemporaryDirectory() as temporary:
    root = Path(temporary)
    (root / "Subspace").mkdir()
    (root / "Subspace" / "Loose.swift").write_text("struct Loose {}\n")
    result = subprocess.run(
        ["python3", str(script), "--root", str(root)],
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode == 0 or "outside a subsystem folder" not in result.stderr:
        raise SystemExit("layout checker did not reject a Swift file at the subsystem root")
print("Layout checker self-test passed")
