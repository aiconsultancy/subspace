"""A host installer's upload to one subspace-setup run: the results archive the host reads back (HostResults), and
for guided setup the files it gives setup's options and where the saved answers keep them (HostUpload)."""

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

from agent_files import private_file, write_private
import setup_inputs
from setup_inputs import Refused

HOST_INPUTS = "host-inputs"
# The result naming each artifact setup could not gather for the host (HostUpload.artifact), one per line.
ARTIFACT_ERRORS = "artifact-errors.txt"
# The lockdown receipt the host reads before anything else, whatever setup's exit: NO_LOCKDOWN until a lockdown is
# applied (setup failed or stopped before it, so the host only reports the failure), then its ID, or "off".
RECEIPT, NO_LOCKDOWN = "lockdown-confirmation", "none"
# lockdown.sh apply's rollback window (its default timeout): the host must confirm within it over a fresh connection.
LOCKDOWN_ROLLBACK_SECONDS = 180
# Everything setup does once the receipt names an applied lockdown (privacy audit, summary, results archive) must end
# within this, or its whole process group is killed, so the host is left the rest of the rollback window, at least
# 90 seconds, to read the receipt and confirm over fresh SSH (three connections of at most 20 seconds each).
POST_RECEIPT_SECONDS = 90
# The watchdog that enforces it: it kills the group unless the pipe from setup closes first (setup ended or finished).
WATCHDOG = ("import os, select, signal, sys\n"
            "pipe, group, seconds = int(sys.argv[1]), int(sys.argv[2]), float(sys.argv[3])\n"
            "if not select.select([pipe], [], [], seconds)[0]:\n"
            "    os.killpg(group, signal.SIGKILL)\n")
# The options a host may give a file from its upload (HostUpload.import_): None for a run-only input, which setup
# reads on this run and never saves; otherwise the saved answer, as a path of keys, that names the persistent copy.
# irc_ca and database_ca_file are public CA certificates, not credentials.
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


def arm_deadline(seconds):
    """Start the WATCHDOG for this process group and return the descriptor whose close stops it. The pipe is not
    inheritable, so only this process holds its write end, and the watchdog runs in its own session, which the kill
    does not reach."""
    read, write = os.pipe()
    try:
        subprocess.Popen([sys.executable, "-c", WATCHDOG, str(read), str(os.getpgrp()), str(seconds)], pass_fds=(read,),
                         start_new_session=True, stdin=subprocess.DEVNULL)
    except BaseException:
        os.close(write)
        raise
    finally:
        os.close(read)
    return write


class HostResults:
    """One run's results for its host, in its upload folder (None for a run without one, which gathers no
    artifact and writes nothing): collected (add, artifact), then written back in the upload (finish)."""

    def __init__(self, upload, owner):
        self.upload, self.owner = upload, owner
        self.results, self.errors, self.deadline = {}, [], None
        if upload is not None:
            self.check()
            self.receipt(NO_LOCKDOWN)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()

    def close(self):
        """End the post-receipt deadline, if armed: the run has finished or stopped."""
        if self.deadline is not None:
            os.close(self.deadline)
            self.deadline = None

    def receipt(self, value):
        write_private(self.upload / RECEIPT, f"{value}\n".encode("ascii"))

    @classmethod
    def from_environment(cls, owner, *args):
        upload = os.environ.pop("SUBSPACE_SETUP_UPLOAD", None)
        return cls(Path(upload) if upload is not None else None, owner, *args)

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

    def confirmation(self, lockdown_id, seconds=None):
        """Publish the applied ID before any result work can fail, or explicitly record that lockdown was off. With an
        applied lockdown, the rest of the run must end within seconds (POST_RECEIPT_SECONDS) or this process group is
        killed: the host then reads the receipt and confirms in time all the same."""
        if self.upload is None:
            return
        self.check()
        require(lockdown_id is None or re.fullmatch(r"[0-9a-f]{16}", lockdown_id), "Invalid applied lockdown ID.")
        if lockdown_id is not None and self.deadline is None:
            self.deadline = arm_deadline(POST_RECEIPT_SECONDS if seconds is None else seconds)
        self.receipt(lockdown_id or "off")

    def artifact(self, name, produce):
        """A result file the host finishes with, from produce(), which runs only for a run with an upload. One that
        cannot be made is carried as an error in the results instead, so the host still confirms the lockdown first,
        then reports it."""
        if self.upload is None:
            return
        try:
            self.add(name, produce())
        except Exception as error:  # Any failure: the host must still read the bundle and confirm the lockdown.
            self.errors.append(f"{name}: {error}")

    def finish(self, values):
        """Write the host's results from a run that set up, with its summary values, in its upload: nothing for a run
        without one, or a dry run (no values)."""
        if self.upload is None or values is None:
            return
        self.check()
        files = {"summary.env": summary_text(values), **self.results}
        if self.errors:
            files[ARTIFACT_ERRORS] = "".join(f"{error}\n" for error in self.errors)
        self._write(files)
        self.close()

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


class HostUpload(HostResults):
    """Guided setup's HostResults, with the live inputs and the run's scratch copy of them (inputs). The uploaded
    files are imported into the copy (import_), the saved answers name where publication puts them (relocate), and
    the copies no answer names go once the run's install is active (prune)."""

    def __init__(self, upload, owner, live, inputs):
        super().__init__(upload, owner)
        self.live = live
        self.staged = (inputs / HOST_INPUTS, inputs.parent / "run-only")
        self.locations = {}  # Each persistent staged copy: where publication puts it.
        require(upload is None or not live.resolve().is_relative_to(upload.resolve()),
                "The fleet inputs cannot be inside the upload.")

    def import_(self, args):
        """Import only this invocation's uploaded files and point args at the imported copies."""
        if self.upload is None:
            return
        self.check()
        host_inputs, run_only = self.staged
        persistent_dir = None
        for key, value in vars(args).items():
            if not isinstance(value, str) or not value or (source := Path(value)).parent != self.upload:
                continue  # An explicit VM-local path that was not uploaded on this run.
            require(key in UPLOAD_OPTIONS, f"--{key.replace('_', '-')} does not take a file from the host upload.")
            if UPLOAD_OPTIONS[key] is None:
                target = run_only / key
            else:
                if persistent_dir is None:
                    host_inputs.mkdir(mode=0o700, parents=True, exist_ok=True)
                    persistent_dir = Path(tempfile.mkdtemp(prefix="run-", dir=host_inputs))
                target = persistent_dir / key
            try:
                require(source.lstat().st_uid == self.owner, f"The uploaded input {source.name} is not owned by root.")
                data = private_file(source)
            except (OSError, ValueError):
                raise Refused(f"Cannot read private uploaded input {source.name}.") from None
            target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            write_private(target, data)
            setattr(args, key, str(target))
            if UPLOAD_OPTIONS[key] is not None:
                self.locations[str(target)] = str(self.live / target.relative_to(host_inputs.parent))
        for value in vars(args).values():
            for item in value if isinstance(value, (tuple, list)) else (value,):
                if isinstance(item, (str, Path)) and Path(item).is_absolute():
                    path = Path(item)
                    require(not (path.is_relative_to(self.upload) or path.resolve().is_relative_to(self.upload)),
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
                        for folder in self.staged),
                "A saved answer still names a file in this run's scratch copy of the inputs.")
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
