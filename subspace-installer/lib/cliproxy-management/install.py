"""Prepare a fleet's Nginx include without printing the management key."""
import argparse
from pathlib import Path
import os
import re
import stat
import tempfile
from urllib.parse import urlsplit
from uuid import UUID


def origin(value: str) -> str:
    try:
        url = urlsplit(value)
        port = url.port
    except ValueError:
        raise argparse.ArgumentTypeError("Use an HTTPS origin with a DNS name.") from None
    if (url.scheme != "https" or not re.fullmatch(r"[a-zA-Z0-9.-]+(?::[0-9]+)?", url.netloc)
            or not url.hostname or port == 0 or url.path not in ("", "/") or url.query or url.fragment):
        raise argparse.ArgumentTypeError("Use an HTTPS origin with a DNS name.")
    suffix = f":{port}" if port not in (None, 443) else ""
    return f"https://{url.hostname}{suffix}"


def absolute_path(value: str) -> Path:
    if not re.fullmatch(r"/[A-Za-z0-9./_-]+", value):
        raise argparse.ArgumentTypeError("Use an absolute path without spaces or special characters.")
    return Path(value)


def write(path: Path, content: str, mode: int) -> None:
    with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", delete=False) as temporary:
        try:
            temporary.write(content)
            temporary.flush()
            os.fchmod(temporary.fileno(), mode)
            os.fsync(temporary.fileno())
            os.replace(temporary.name, path)
        finally:
            Path(temporary.name).unlink(missing_ok=True)


def main() -> None:
    options = argparse.ArgumentParser(description=__doc__)
    options.add_argument("--fleet", required=True, type=UUID)
    options.add_argument("--api", required=True, type=origin)
    options.add_argument("--panel", required=True, type=origin)
    options.add_argument("--key-file", required=True, type=Path)
    options.add_argument("--output", required=True, type=absolute_path)
    options.add_argument("--api-ca", type=absolute_path, default=Path("/etc/ssl/certs/ca-certificates.crt"))
    options.add_argument("--upstream-port", type=int, default=8317)
    args = options.parse_args()
    if not 1 <= args.upstream_port <= 65535:
        options.error("Use a valid loopback CLIProxyAPI port.")
    try:
        fd = os.open(args.key_file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, encoding="utf-8") as secret:
            info = os.fstat(secret.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
                options.error("The management key must be an owner-only file.")
            key = secret.read(1024).strip()
    except (OSError, UnicodeError):
        options.error("The management key file could not be read.")
    if not re.fullmatch(r"[A-Za-z0-9_~.+/=-]{16,512}", key):
        options.error("The management key is not in a supported format.")
    source = Path(__file__).resolve().parent
    args.output.mkdir(parents=True, exist_ok=True)
    template = (source / "gateway.conf.in").read_text(encoding="utf-8")
    bootstrap = args.output / "bootstrap.js"
    for name, value in {
        "API": args.api,
        "FLEET": args.fleet,
        "PANEL": args.panel,
        "KEY": key,
        "CA": args.api_ca,
        "SCRIPT": bootstrap,
        "PORT": args.upstream_port,
    }.items():
        template = template.replace(f"@{name}@", str(value))
    write(bootstrap, (source / "bootstrap.js").read_text(encoding="utf-8"), 0o644)
    write(args.output / "gateway.conf", template, 0o600)


if __name__ == "__main__":
    main()
