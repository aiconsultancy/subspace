"""One host setup's result archive (HostResults) and uploaded options (HostInputs)."""

import io
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time

from agent_files import private_file, write_private
import setup_inputs
from setup_inputs import Refused

HOST_INPUTS = "host-inputs"
# The result naming each artifact setup could not gather for the host, one per line.
ARTIFACT_ERRORS = "artifact-errors.txt"
# The receiver starts at "none"; setup advances to "running", then "applying" before changing the firewall.
# An unfinished apply never returns to "none". Only a known ID (with its deadline if pending) can be confirmed.
RECEIPT, RUNNING, APPLYING, NO_LOCKDOWN, STOPPED = "lockdown-confirmation", "running", "applying", "none", "stopped"
# The rollback window setup asks lockdown.sh apply for (--timeout): the host must confirm within it over fresh SSH.
LOCKDOWN_ROLLBACK_SECONDS = 180
# Two fresh connections (receipt and confirm-id), each bounded to 35 seconds on Windows, plus ten seconds' margin.
CONFIRMATION_SECONDS = 80
# The watchdog that enforces it: it kills the group at the deadline, an absolute time.time() value, unless the pipe
# from setup closes first (setup exited). Each line setup writes replaces the deadline.
WATCHDOG = ("import os, select, signal, sys, tempfile, time\n"
            "pipe, group, deadline, pending = int(sys.argv[1]), int(sys.argv[2]), float(sys.argv[3]), b''\n"
            "while True:\n"
            "    left = deadline - time.time()\n"
            "    if left <= 0 or not select.select([pipe], [], [], left)[0]:\n"
            "        marker = None\n"
            "        try:\n"
            "            with tempfile.NamedTemporaryFile(dir=sys.argv[4], delete=False) as staged:\n"
            "                marker = staged.name\n"
            "        finally:\n"
            "            try:\n"
            "                os.killpg(group, signal.SIGKILL)\n"
            "            except ProcessLookupError:\n"
            "                pass\n"
            "        if marker is not None:\n"
            "            os.replace(marker, os.path.join(sys.argv[4], 'setup-stopped'))\n"
            "        break\n"
            "    data = os.read(pipe, 256)\n"
            "    if not data:\n"
            "        break\n"
            "    *lines, pending = (pending + data).split(b'\\n')\n"
            "    for line in lines:\n"
            "        deadline = float(line)\n")
# The options a host may give a file from its upload (HostInputs.import_): None for a run-only input, which setup
# reads where the host put it, on this run only, so removing the upload removes it however setup ends; otherwise the
# saved answer, as a path of keys, that names the persistent copy. irc_ca and database_ca_file are public CA
# certificates, not credentials.
UPLOAD_OPTIONS = {
    "irc_operator_password_file": None,
    "irc_operator_account_password_file": None,
    "api_enrolment_token_file": None,
    "irc_ca": ("ircCa",),
    "database_url_file": ("databaseUrlFile",),
    "database_ca_file": ("databaseCaFile",),
    "agentsview_database_url_file": ("agentsviewDatabaseUrlFile",),
    "agentsview_reader_url_file": ("agentsviewReaderUrlFile",),
    "preview_cloudflare_credentials_file": ("mockupPreviews", "cloudflareCredentialsFile"),
}


def require(condition, message):
    if not condition:
        raise Refused(message)


def summary_text(values):
    """summary.env's text for its values, as setup writes it and the host reads it."""
    return "".join(f"{key}={value}\n" for key, value in values.items())


def saved_answer(answers, path):
    """The saved answer at path, a tuple of keys, or None."""
    *parents, key = path
    holder = answers
    for parent in parents:
        holder = holder.get(parent) if isinstance(holder, dict) else None
    return holder.get(key) if isinstance(holder, dict) else None


def saved_files(answers):
    """Each file the saved answers keep for an upload option (UPLOAD_OPTIONS), resolved."""
    return {Path(value).resolve() for path in filter(None, UPLOAD_OPTIONS.values())
            if isinstance(value := saved_answer(answers, path), str) and value}


def answer_strings(value):
    """Every string in saved answers, at any depth."""
    if isinstance(value, dict):
        value = list(value.values())
    if isinstance(value, list):
        for item in value:
            yield from answer_strings(item)
    elif isinstance(value, str):
        yield value


def arm_deadline(deadline, upload):
    """Start the WATCHDOG for this process group at deadline, a time.time() value, and return the descriptor whose
    close stops it. The pipe is not inheritable, so only this process holds its write end, and the watchdog runs in
    its own session, which the kill does not reach."""
    read, write = os.pipe()
    try:
        subprocess.Popen([sys.executable, "-c", WATCHDOG, str(read), str(os.getpgrp()), repr(deadline), str(upload)], pass_fds=(read,),
                         start_new_session=True, stdin=subprocess.DEVNULL)
    except BaseException:
        os.close(write)
        raise
    finally:
        os.close(read)
    return write


class HostResults:
    """One admitted host upload's receipt and results, under the setup lock."""

    def __init__(self, upload, owner):
        self.upload, self.owner = upload, owner
        self.results, self.errors, self.deadline = {}, [], None
        self.check()
        self.receipt(RUNNING)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()

    def close(self):
        """Record that setup ended, distinguishing no apply from an unfinished apply."""
        try:
            if self.outcome == RUNNING:
                self.receipt(NO_LOCKDOWN)
            elif self.outcome == APPLYING:
                self.receipt(STOPPED)
        finally:
            self.end_deadline()

    def receipt(self, value):
        write_private(self.upload / RECEIPT, f"{value}\n".encode("ascii"))
        self.outcome = value

    @classmethod
    def from_environment(cls, owner, live, inputs):
        value = os.environ.pop("SUBSPACE_SETUP_UPLOAD", None)
        upload = None if value is None else Path(value)
        staged = HostInputs(upload, owner, live, inputs)
        return (NoHost() if upload is None else cls(upload, owner)), staged

    def check(self):
        """Use the upload only once the launcher and setup lock have admitted this run, and only root's own private
        folder."""
        require(setup_inputs.INHERITED_LOCK is not None, "Uploaded inputs require the inherited setup lock.")
        try:
            info = self.upload.lstat()
            require(self.upload.is_absolute() and self.upload.resolve() == self.upload and stat.S_ISDIR(info.st_mode)
                    and info.st_uid == self.owner and stat.S_IMODE(info.st_mode) == 0o700,
                    "Invalid setup upload directory.")
        except OSError:
            raise Refused("Cannot open the setup upload directory.") from None

    def add(self, name, text):
        """A result file for the host."""
        self.results[name] = text

    def applying(self):
        """Call just before lockdown.sh apply, which may start its rollback timer: from then on this process group is
        killed CONFIRMATION_SECONDS before the window can end, unless setup exits first. The
        deadline is provisional until confirmation() gives the one the lockdown reported, which is no earlier."""
        self.deadline = arm_deadline(time.time() + LOCKDOWN_ROLLBACK_SECONDS - CONFIRMATION_SECONDS, self.upload)
        self.receipt(APPLYING)

    def confirmation(self, lockdown_id, rollback=None):
        """Publish the applied ID with its rollback deadline (rollback, a time.time() value, or None when no rollback
        is pending) before any result work can fail, or explicitly record that lockdown was off. The rest of the run
        then ends CONFIRMATION_SECONDS before that deadline, or this process group is killed: the host still reads
        the receipt and confirms in time."""
        self.check()
        require(lockdown_id is None or re.fullmatch(r"[0-9a-f]{16}", lockdown_id), "Invalid applied lockdown ID.")
        require(rollback is None or lockdown_id is not None and isinstance(rollback, int) and rollback > 0,
                "Invalid lockdown rollback deadline.")
        if rollback is not None:
            os.write(self.deadline, f"{rollback - CONFIRMATION_SECONDS}\n".encode("ascii"))
        else:
            self.end_deadline()
        self.receipt("off" if lockdown_id is None else lockdown_id if rollback is None else f"{lockdown_id} {rollback}")

    def end_deadline(self):
        if self.deadline is not None:
            os.close(self.deadline)
            self.deadline = None

    def apply_lockdown(self, command, run):
        self.applying()
        run(*command, "--timeout", str(LOCKDOWN_ROLLBACK_SECONDS))
        reported = (run(Path(__file__).with_name("lockdown.sh"), "applied-id", capture=True) or "").split()
        require(len(reported) in (1, 2) and re.fullmatch(r"[0-9a-f]{16}", reported[0])
                and all(re.fullmatch(r"[1-9][0-9]{0,11}", value) for value in reported[1:]),
                "lockdown.sh reported an invalid applied change.")
        self.confirmation(reported[0], int(reported[1]) if len(reported) == 2 else None)
        return reported[0]

    def privacy_audit(self, warning, say):
        audit = subprocess.run([str(Path(__file__).with_name("audit.sh"))], check=False, text=True, errors="replace",
                               stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        sys.stdout.write(audit.stdout)
        sys.stdout.flush()
        if audit.returncode:
            say(warning)
        self.add("audit.txt", audit.stdout)
        self.add("audit.exit", f"{audit.returncode}\n")

    def artifact(self, name, produce):
        """A result file the host finishes with, from produce(), which runs only for a run with an upload. One that
        cannot be made is carried as an error in the results instead, so the host still confirms the lockdown first,
        then reports it."""
        try:
            self.add(name, produce())
        except Exception as error:  # Any failure: the host must still read the bundle and confirm the lockdown.
            self.errors.append(f"{name}: {error}")

    def finish(self, values):
        """Publish the archive last; setup's exit path ends any remaining deadline."""
        self.check()
        files = {"summary.env": summary_text(values), **self.results}
        if self.errors:
            files[ARTIFACT_ERRORS] = "".join(f"{error}\n" for error in self.errors)
        self._write(files)

    def _write(self, files):
        """Publish a private archive of the results as the upload's result.tgz, only once every member is in it."""
        with tempfile.NamedTemporaryFile(dir=self.upload, delete=False) as output:
            path = Path(output.name)
            try:
                with tarfile.open(fileobj=output, mode="w:gz") as archive:
                    for name, text in files.items():
                        data = text.encode("utf-8")
                        member = tarfile.TarInfo(name)
                        member.size, member.mode = len(data), 0o600
                        archive.addfile(member, io.BytesIO(data))
                output.close()
                path.replace(self.upload / "result.tgz")
            finally:
                path.unlink(missing_ok=True)


class NoHost:
    """A VM-local run has no upload, result files or host confirmation budget."""

    def __enter__(self):
        return self

    def __exit__(self, *_):
        pass

    def ignore(self, *_):
        pass

    applying = confirmation = add = artifact = finish = ignore
    # VM-local setup still applies and audits its firewall; only host reporting is a no-op.
    apply_lockdown = HostResults.apply_lockdown
    privacy_audit = HostResults.privacy_audit


class HostInputs:
    """Import uploaded inputs, relocate their saved paths, and prune unreferenced live copies."""

    def __init__(self, upload, owner, live, inputs):
        self.owner = owner
        self.uploads = (upload,) if upload else ()
        self.live = live
        self.staged = inputs / HOST_INPUTS
        self.locations = {}  # Each persistent staged copy: where publication puts it.
        require(not any(live.resolve().is_relative_to(folder.resolve()) for folder in self.uploads),
                "The fleet inputs cannot be inside the upload.")

    def import_(self, args):
        """Check only this invocation's uploaded files, import each persistent one into the copy of the inputs and
        point args at it. A run-only input stays where it is, in the upload (root's, 0700, checked and used under the
        setup lock), so the host's removal of the upload removes it however setup ends."""
        persistent_dir, run_only = None, set()
        for key, value in vars(args).items():
            if not isinstance(value, str) or not value or (source := Path(value)).parent not in self.uploads:
                continue  # An explicit VM-local path that was not uploaded on this run.
            require(key in UPLOAD_OPTIONS, f"--{key.replace('_', '-')} does not take a file from the host upload.")
            try:
                require(source.lstat().st_uid == self.owner, f"The uploaded input {source.name} is not owned by root.")
                data = private_file(source)
            except (OSError, ValueError):
                raise Refused(f"Cannot read private uploaded input {source.name}.") from None
            if UPLOAD_OPTIONS[key] is None:
                run_only.add(key)
                continue
            if persistent_dir is None:
                self.staged.mkdir(mode=0o700, parents=True, exist_ok=True)
                persistent_dir = Path(tempfile.mkdtemp(prefix="run-", dir=self.staged))
            target = persistent_dir / key
            write_private(target, data)
            setattr(args, key, str(target))
            self.locations[str(target)] = str(self.live / target.relative_to(self.staged.parent))
        for key, value in vars(args).items():
            for item in value if isinstance(value, (tuple, list)) else (value,):
                if key not in run_only and isinstance(item, (str, Path)) and Path(item).is_absolute():
                    path = Path(item)
                    require(not any(path.is_relative_to(folder) or path.resolve().is_relative_to(folder) for folder in self.uploads),
                            "An option still names a path in the host upload that could not be imported.")

    def relocate(self, answers):
        """answers with each staged copy (UPLOAD_OPTIONS) where publication puts it. No answer may still name a
        staged copy."""
        result = json.loads(json.dumps(answers))
        for path in filter(None, UPLOAD_OPTIONS.values()):
            *parents, key = path
            holder = saved_answer(result, parents) if parents else result
            if isinstance(holder, dict) and holder.get(key) in self.locations:
                holder[key] = self.locations[holder[key]]
        require(not any(Path(value).is_relative_to(folder) for value in answer_strings(result)
                        for folder in (self.staged, *self.uploads)),
                "A saved answer still names a file in this run's scratch copy of the inputs or its upload.")
        return result

    def prune(self, answers):
        """Once the run's install is active, under the same setup lock: remove each uploaded copy under the live
        host-inputs that answers, the installed ones, no longer keep for an upload option, then each run-* folder left
        empty. Files are compared, not spellings: both sides resolved. Until then a service the run has not yet
        replaced, such as the preview publisher, may still load a superseded copy."""
        root = self.live / HOST_INPUTS
        named = saved_files(answers)
        for folder in root.glob("run-*"):
            if folder.is_symlink() or not folder.is_dir():
                continue
            for path in folder.iterdir():
                if path.resolve() in named:
                    continue
                if path.is_dir() and not path.is_symlink():
                    shutil.rmtree(path)
                else:
                    path.unlink()
            if not any(folder.iterdir()):
                folder.rmdir()
