"""A POSIX-runnable copy of install.ps1 for tests. Standard library only."""

from pathlib import Path
import re
import shutil


def posix_install_ps1(source, dest):
    """Copy install.ps1 from source to dest with only its Windows ACL helper, Protect-File, stubbed out, as nothing
    else on the tested paths needs Windows. Returns dest."""
    script = re.sub(r"(?ms)^function Protect-File\b.*?^}\n", "function Protect-File([string]$Path) { }\n",
                    Path(source).read_text(), count=1)
    Path(dest).write_text(script)
    packager = Path(dest).parent / "subspace-installer/pack-payload.ps1"
    if not packager.exists():
        packager.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(Path(source).parent / "subspace-installer/pack-payload.ps1", packager)
    return Path(dest)
