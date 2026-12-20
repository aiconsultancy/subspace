"""Fixture-only service, process, and lock observations for acceptance dry runs."""

import contextlib
import json
from pathlib import Path
import sqlite3
import subprocess

import engineer_acceptance as acceptance
from engineer_fakes import GATEWAY, FleetVM, Inbox


def done(code=0, stdout="", stderr=""):
    return subprocess.CompletedProcess([], code, stdout, stderr)


class FakeVM(FleetVM):
    def __init__(self, test):
        super().__init__(test.db.parent)
        self.test, self.gateway_up, self.blocked = test, True, False
        self.nft_batches = []
        self.nft_table = self.owned_unit = None
        self.owned_status = 0
        self.start_rc = self.list_units_rc = self.nft_delete_rc = self.nft_install_rc = 0
        self.getent_rc = self.sudo_list_rc = 0
        self.config = json.loads(test.config_path.read_text())
        self.gateway_data = test.gateway_data
        self.unit_properties[acceptance.ENGINEER_UNIT] = "ActiveState=active\nUnitFileState=enabled\nSubState=running\n"
        self.inbox = Inbox()
        self.journal = {}
        self.journal_rc = self.loginctl_rc = 0
        self.sessions = ""
        self.gateway_enablement = "enabled"
        self.can_read_settings = True

    def settings_broken(self):
        return not (self.test.settings.stat().st_mode & 0o040)

    def fix_gateway_settings(self):
        self.test.settings.chmod(0o640)

    def start_unit(self, unit):
        if unit != GATEWAY:
            return super().start_unit(unit)
        code = self.start_rc or int(self.settings_broken())
        self.gateway_up = not code
        return code

    @property
    def command_lines(self):
        return [" ".join(args) for args in self.commands]

    def run(self, *args, **kwargs):
        self.settings = json.loads(self.test.fleet.read_text())
        self.gateway_setting_broken = self.settings_broken()
        self.files[str(self.test.settings)] = self.test.settings.read_text()
        result = super().run(*map(str, args), **kwargs)
        if not self.gateway_setting_broken and self.settings_broken():
            self.fix_gateway_settings()
        return result

    def engineer(self):
        self.inbox.up = not self.blocked
        config = acceptance.engineer.load_config(self.test.config_path)
        fleet = acceptance.engineer.Fleet(config, run=self.run, irc_probe=lambda _: not self.blocked,
                                          clock=self.test.clock, sleep=lambda _: None, spawn=self.spawn)
        with contextlib.closing(sqlite3.connect(self.test.db)) as db:
            job = acceptance.engineer.Engineer(db, fleet, config, self.inbox.connect, self.test.clock)
            job.check()

    def __call__(self, *args, **kwargs):
        args = tuple(map(str, args))
        if Path(args[0]).name == "runuser":
            self.commands.append(args)
            if args[1:4] == ("-u", acceptance.GATEWAY_ACCOUNT, "--"):
                assert args[4:] == ("/usr/bin/test", "-r", str(self.test.settings))
                return done(int(not self.can_read_settings or self.settings_broken()))
            assert args[1:4] == ("-u", acceptance.ENGINEER_ACCOUNT, "--")
            return self.run(*args[4:], **kwargs)
        result = self.harness_command(args, **kwargs)
        if result is not None:
            self.commands.append(args)
            return result
        # Only the harness itself runs as root. The shared fixture checks Engineer commands and officer probes.
        if args[:2] != acceptance.engineer.SUDO:
            args = (*acceptance.engineer.SUDO, *args)
        return self.run(*args, **kwargs)

    def harness_command(self, args, **kwargs):
        name = Path(args[0]).name
        if name == "systemd-run" and "--no-block" in args:
            self.owned_unit = next(arg.removeprefix("--unit=") for arg in args if arg.startswith("--unit="))
            self.owned_status = 75 if self.reapply_contended else self.reapply_refusal or 0
            if not self.owned_status:
                self.fix_gateway_settings()
            return done()
        if name == "systemctl":
            if args[-1] == self.owned_unit:
                if args[1] == "show":
                    result = "exit-code" if self.owned_status else "success"
                    return done(0, f"LoadState=loaded\nActiveState=active\nSubState=exited\nJob=0\n"
                                   f"Result={result}\nExecMainCode=1\nExecMainStatus={self.owned_status}\n")
                if args[1] in ("stop", "reset-failed"):
                    return done()
            if args[1] == "stop":
                self.gateway_up = False
                return done()
            if args[1] == "start":
                assert args[2:] == ("--", GATEWAY)
                return done(self.start_unit(args[-1]))
            if args[1] == "is-active":
                return done(0 if self.gateway_up else 3)
            if args[1] == "list-unit-files":
                return done(self.list_units_rc, f"{GATEWAY} {self.gateway_enablement} enabled\n"
                            "subspace-fleet-engineer.service enabled enabled\n")
            if args[1:3] == ("show", "--property=User"):
                return done(0, f"User={acceptance.GATEWAY_ACCOUNT}\n")
        if name == "loginctl":
            return done(self.loginctl_rc, self.sessions)
        if name == "journalctl":
            match = next((key for key in self.journal if key in args), None)
            entries = self.journal.get(match, [])
            return done(self.journal_rc, "\n".join(json.dumps({"__MONOTONIC_TIMESTAMP": str(at)}) for at in entries))
        if name == "nft":
            if args[1] == "delete":
                assert args[-1] == self.nft_table
                code = self.nft_delete_rc or int(not self.blocked)
                if not code:
                    self.blocked = False
                return done(code)
            if args[1:] == ("list", "tables"):
                return done(0, f"table inet {self.nft_table}\n" if self.blocked else "")
            if args[1:] == ("-f", "-"):
                rules = kwargs["input"]
                self.nft_batches.append(rules)
                self.nft_table = rules.splitlines()[0].split()[-1]
                code = self.nft_install_rc
                self.blocked = not code
                return done(code)
            raise AssertionError(f"unexpected nft call: {args}")
        if name == "getent":
            return done(self.getent_rc, "root:x:0:\nss-fleet-repos:x:990:ss-atlas\n")
        if args[:6] == ("/usr/bin/env", "LC_ALL=C", *acceptance.engineer.SUDO, "-l", "-U"):
            if self.sudo_list_rc == 1:
                return done(1, stderr=f"User {args[-1]} is not allowed to run sudo on fixture.example.com.\n")
            return done(self.sudo_list_rc, f"User {args[-1]} may run: nothing\n")
