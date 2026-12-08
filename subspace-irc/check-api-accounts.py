"""Verify that existing HQ accounts have no local Ergo credentials."""

import json
import sys
from pathlib import Path


def commands(database):
    # Ergo 2.19.1 uses BuntDB 1.3.2, whose append log stores RESP arrays.
    # Lengths keep JSON and embedded whitespace out of command parsing.
    with database.open("rb") as stream:
        while prefix := stream.read(1):
            if prefix == b"\0":
                continue
            if prefix != b"*":
                raise ValueError
            parts = []
            for _ in range(int(stream.readline())):
                length = stream.readline()
                if not length.startswith(b"$") or not length.endswith(b"\r\n"):
                    raise ValueError
                size = int(length[1:-2])
                if size < 0:
                    raise ValueError
                part = stream.read(size + 2)
                if len(part) != size + 2 or not part.endswith(b"\r\n"):
                    raise ValueError
                parts.append(part[:-2])
            yield parts


def local_credentials(database, accounts, *, candidate=False):
    keys = {b"account.credentials " + name.encode(): name for name in accounts}
    credentials = {}
    for parts in commands(database):
        if not parts:
            continue
        verb, *arguments = parts
        match (verb.lower(), len(arguments)):
            case (b"flushdb", 0):
                credentials.clear()
            case (b"set", 2 | 4):
                key, value, *_ = arguments
                if key in keys:
                    if len(arguments) != 2:
                        raise ValueError
                    credentials[key] = value
            case (b"del", 1):
                credentials.pop(arguments[0], None)
            case _:
                raise ValueError
    local = []
    for key, name in keys.items():
        raw = credentials.get(key)
        if raw is None and candidate:
            continue
        if raw is None:
            raise ValueError
        entry = json.loads(raw)
        if not isinstance(entry, dict) or entry.get("Version") != 1 or not {"PassphraseHash", "Certfps"} <= entry.keys():
            raise ValueError
        if entry["PassphraseHash"] not in (None, "") or entry["Certfps"] not in (None, []):
            local.append(name)
    return local


if __name__ == "__main__":
    database, names, *flags = sys.argv[1:]
    try:
        report = flags == ["--list-collisions"]
        candidate = report or flags == ["--candidate"]
        accounts = json.loads(names) if candidate else Path(names).read_text(encoding="utf-8").splitlines()
        local = local_credentials(Path(database), accounts, candidate=candidate)
        if report:
            print(json.dumps(local))
        elif local:
            sys.exit(f"IRC account {local[0]} has local credentials and cannot be granted API administrator HQ access")
    except (OSError, ValueError):
        sys.exit("Could not verify existing IRC account credentials for the HQ roster")
