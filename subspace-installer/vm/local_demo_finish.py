"""Finish the local demo in one launcher-guarded invocation; stdout is the host's private receipt."""

import argparse
import json
from pathlib import Path
import subprocess
import sys


def main(argv):
    parser = argparse.ArgumentParser()
    parser.add_argument("port")
    parser.add_argument("desktop_key", choices=("yes", "no"))
    parser.add_argument("owner_invite", choices=("yes", "no"))
    args = parser.parse_args(argv)
    script = Path(__file__).with_name("local-demo-network.sh")
    subprocess.run([script, "install", args.port], stdout=sys.stderr, check=True)
    result = {
        "address": subprocess.check_output([script, "address", args.port], text=True).strip(),
        "controlCA": Path("/etc/subspace-local-network/control.crt").read_text(),
        "fleetCA": Path("/root/fleet/fleet.secrets/local-demo-ca.crt").read_text(),
    }
    for action, requested in (("desktop-key", args.desktop_key), ("owner-invite", args.owner_invite)):
        if requested == "yes":
            result[action] = subprocess.check_output([script, action, args.port], text=True)
    print(json.dumps(result))


if __name__ == "__main__":
    main(sys.argv[1:])
