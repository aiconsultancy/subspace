"""A host installer's upload to one subspace-setup run: the files it gives setup's options, where the saved answers
keep them, and the results archive the host reads back."""

import json
from pathlib import Path
import shutil
import stat
import tempfile

from agent_files import private_file, write_private
import setup_inputs
from setup_inputs import Refused

HOST_INPUTS = "host-inputs"
# The result naming each artifact setup could not gather for the host (HostUpload.artifact), one per line.
ARTIFACT_ERRORS = "artifact-errors.txt"
# The options a host may give a file from its upload (HostUpload.import_): None for a run-only input, which setup
# reads on this run and never saves; otherwise the saved answer, as a path of keys, that names the persistent copy.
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


def answer_strings(value):
    """Every string in saved answers, at any depth."""
    if isinstance(value, dict):
        value = list(value.values())
    if isinstance(value, list):
        for item in value:
            yield from answer_strings(item)
    elif isinstance(value, str):
        yield value


class HostUpload:
    """One run's upload folder (None for a run without one) and, for guided setup, the live inputs and the run's
    scratch copy of them (inputs). The uploaded files are imported into the copy (import_), the saved answers name
    where publication puts them (relocate), the copies no answer names go once the run's install is active (prune),
    and the host's results are collected (add, artifact) and go back in the upload (finish)."""

    def __init__(self, upload, owner, live=None, inputs=None):
        self.upload, self.live, self.owner = upload, live, owner
        self.staged = (inputs / HOST_INPUTS, inputs.parent / "run-only") if inputs is not None else ()
        self.locations = {}  # Each persistent staged copy: where publication puts it.
        self.results, self.errors = {}, []
        require(upload is None or live is None or not live.resolve().is_relative_to(upload.resolve()),
                "The fleet inputs cannot be inside the upload.")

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
            holder = result
            for parent in parents:
                holder = holder.get(parent) if isinstance(holder, dict) else None
            if isinstance(holder, dict) and holder.get(key) in self.locations:
                holder[key] = self.locations[holder[key]]
        require(not any(Path(value).is_relative_to(folder) for value in answer_strings(result)
                        for folder in self.staged),
                "A saved answer still names a file in this run's scratch copy of the inputs.")
        return result

    def prune(self, answers):
        """Once the run's install is active, under the same setup lock: remove each uploaded copy under the live
        host-inputs that answers, the installed ones, no longer name, then each run-* folder left empty. Until then a
        service the run has not yet replaced, such as the preview publisher, may still load a superseded copy."""
        root = self.live / HOST_INPUTS
        named = {Path(value) for value in answer_strings(answers)}
        for folder in root.glob("run-*"):
            if folder.is_symlink() or not folder.is_dir():
                continue
            for path in folder.iterdir():
                if path in named:
                    continue
                if path.is_dir() and not path.is_symlink():
                    shutil.rmtree(path)
                else:
                    path.unlink()
            if not any(folder.iterdir()):
                folder.rmdir()

    def add(self, name, text):
        """A result file for the host."""
        self.results[name] = text

    def artifact(self, name, produce):
        """A result file the host's desktop needs, from produce(). One that cannot be made is carried as an error in
        the results instead, so the host still confirms the lockdown first, then reports it."""
        try:
            self.add(name, produce())
        except Exception as error:  # Any failure: the host must still read the bundle and confirm the lockdown.
            self.errors.append(f"{name}: {error}")

    def finish(self, values):
        """Write the host's results from a run that set the fleet up, with its summary values, in its upload: nothing
        for a run without one, or a dry run (no values)."""
        if self.upload is None or values is None:
            return
        self.check()
        files = {"summary.env": summary_text(values), **self.results}
        if self.errors:
            files[ARTIFACT_ERRORS] = "".join(f"{error}\n" for error in self.errors)
        setup_inputs.write_results(self.upload, files)
