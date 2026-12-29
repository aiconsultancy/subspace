"""The Chief Engineer's recovery store (SUB-175 to-do 67, first step): it writes the files of one recovery point for a
quiesce entry and proves them when read. It stores and proves files, and decides nothing about what they are. It is
unwired: nothing calls it outside tests, and nothing uses STORE, its one default location, yet.

    write(entry, sources, *, store=STORE) -> Point    or StoreError (Refused: the caller's input or a conflict)
    read(entry, *, store=STORE) -> Reading            exactly one of VERIFIED, NONE, DAMAGED and UNKNOWN

Later changes, not here: what goes in a point (content selection), the Stargate generation pin, database copies, the
capture port, retention (guard.retain), cleanup and deletion of points, the space check before a pause, and reading
an item back for a restore.

The caller's lock. A write must hold the installation lease (both installer locks: engineer_reapplier.Lease, as the
root broker gives it), so no other writer changes the store meanwhile; the store takes no lock of its own and runs
as root. A read needs no lock: a write in progress shows as its stage, which reads as UNKNOWN, never as NONE.

Layout, under the store directory: p-<entry>, a point, holding manifest, one file per item (00, 01, ...) and an empty
prepared.json; and .stage-<entry>, the point being written. Nothing else is read or written there. prepared.json is
the same in every point and in no manifest or ID: it lets a later step pin the running Stargate build with the
point's directory as the pin's stage, which stargate_source.pin_entries, in every installer version, counts as live
only while <stage>/prepared.json is a file. It is never a pin itself; nothing here pins, retains or cleans up.

Writing. Every source is checked first (labels from LABEL, one each, at most MAX_ITEMS, a well-formed SHA-256 when
given, and a file that can be rewound). The stage is made with mode 0700 and each item is written into it from bytes
or an open binary file, read from its beginning, CHUNK bytes at a time, never more than its limit, hashed on the way
and compared with the SHA-256 the caller gave, then flushed (fsync). Then prepared.json, empty and flushed; the
manifest is written last and flushed, then the stage directory, then the stage is renamed to the point and the store
directory flushed. A crash before the rename leaves a stage (UNKNOWN) or nothing (NONE), after it a whole point; the
next write removes a stage it finds (only this store's own files in it) and starts again. Writing an entry that
already has a verified point with the same items (labels, sizes and digests, in order) gives the same Point and
writes nothing; different items, or a point that is not verified, are refused (never merged or replaced). A refused
or failed write removes its stage. The point is read back before write returns it.

Trust. engineer_trust's rules: the store is walked from / without following links (engineer_trust.walk, its parent
writable by its owner only, not even sticky), and every entry is checked on its own descriptor or lstat with
engineer_trust.refusal against engineer_trust.INSTALLER_OWNERS. Beyond those, a directory must have mode 0700 and a
file mode 0600 with one link (a hard link from outside is refused). Everything is opened relative to a directory
descriptor with O_NOFOLLOW (and O_NONBLOCK for files, so a FIFO never blocks), and the name is checked again for the
same file after use. No error, ID or manifest holds a path, a label beyond the fixed set, or any content.

Reading, and how its answers map to the executor's capture port (engineer_deploy_executor.Capture.observe):
- VERIFIED: the point is there, trusted, its manifest exactly as this module writes it and every item file of the
  recorded size and SHA-256, unchanged while read. The port builds its Recovery from it (handle, the item IDs as
  artefacts) with verified True.
- NONE: the store is trusted and readable and holds neither a point nor a stage for the entry: Absent.NONE.
- DAMAGED: the point is there and trusted, but its manifest is missing, malformed or not this module's, an item file
  or prepared.json is missing, an item of another size or digest or prepared.json not empty, or a file is there that
  the layout does not name: a Recovery with verified False.
- UNKNOWN: anything else, an absent, unreadable or untrusted store, point or file, a link, FIFO or device, a wrong
  owner or mode, a hard link, a leftover stage, an I/O error or a change while reading: the port raises or gives
  something that is not a Recovery. UNKNOWN is never reported as NONE or DAMAGED.

IDs. The handle (rp-) and each item's ID (ri-) are digests of the entry and the items' labels, sizes and digests:
fixed length, within the executor's STORE_ID rule, giving no path, name, host or setting. The same entry with the
same items always gives the same IDs.
"""

from contextlib import suppress
from dataclasses import dataclass
from enum import Enum
import errno
import hashlib
import json
import os
from pathlib import Path
import re
import stat

import durable_file
from engineer_model import STATE
import engineer_trust

# The one default location; nothing uses it yet. Not under STATE/engineer, which belongs to the Engineer's own user:
# the store's parent must be root's alone (engineer_trust.walk with require_parent refuses any other), so it sits in
# STATE beside its other root-only directories. Only write creates it.
STORE = STATE / "recovery"
ENTRY = re.compile(r"[0-9a-f]{16}")  # A quiesce entry, as the executor's ENTRY (the tests pin the two together).
SHA256 = re.compile(r"[0-9a-f]{64}")
# The kinds of item a point may hold (to-do 64 and 67); one of each, or numbered 01 to 16 when a kind has several.
KINDS = ("payload", "payload-list", "payload-manifest", "configuration", "stargate", "release", "toolchains", "data")
LABEL = re.compile(rf"(?:{'|'.join(KINDS)})(?:-(?:0[1-9]|1[0-6]))?")
MANIFEST = "manifest"
# Every point's one empty file, part of the layout (no item): an installer's stargate_source.pin_entries counts a pin
# whose stage is the point's directory as live only while <stage>/prepared.json is a file, so it goes with the point.
PREPARED = "prepared.json"
ITEM_FILE = re.compile(r"[0-9]{2}")
POINT, STAGE = "p-", ".stage-"
FORMAT = 1
DIRECTORY_MODE, FILE_MODE = 0o700, 0o600
CHUNK = 1 << 20  # Bytes read, written or hashed at a time: an item can be hundreds of MB.
MAX_ITEMS = 16  # One artefact ID each, and the executor's ARTEFACTS allows 16.
MAX_ITEM_BYTES = 1 << 30  # The largest file expected is a release binary or archive (Bun's is capped at 256 MiB).
MAX_TOTAL_BYTES = 4 << 30  # One point's disk use, bounded until the space check exists.
MAX_MANIFEST = 16 << 10  # The largest manifest, sixteen items, is about 3.2 KB: four times that, rounded up.


class StoreError(Exception):
    """The store could not do it now. Its argument is a fixed code, never a path or content."""


class Refused(StoreError):
    """The caller's input, or an entry whose existing point it does not match, is refused; nothing was written."""


class State(Enum):
    VERIFIED = "verified"
    NONE = "none"
    DAMAGED = "damaged"
    UNKNOWN = "unknown"


@dataclass(frozen=True)
class Source:
    """One item to write: its label (LABEL), its contents as bytes or a binary file open for reading, and its
    SHA-256 when the caller knows it. A file is read from its beginning on every pass, wherever the caller or an
    earlier call left it (a failed write, a retry, a point that exists already), so it must be seekable; one that is
    not is refused before anything is written."""
    label: str
    data: object
    sha256: str | None = None


@dataclass(frozen=True)
class Item:
    label: str
    id: str
    size: int
    sha256: str


@dataclass(frozen=True)
class Point:
    entry: str
    handle: str
    items: tuple  # of Item, in the order written


@dataclass(frozen=True)
class Reading:
    state: State
    point: Point | None = None  # only when VERIFIED
    reason: str | None = None  # a fixed code for DAMAGED and UNKNOWN


class _Answer(Exception):
    def __init__(self, state, reason):
        super().__init__(reason)
        self.state, self.reason = state, reason


def _unknown(reason):
    return _Answer(State.UNKNOWN, reason)


def _damaged(reason):
    return _Answer(State.DAMAGED, reason)


def plain(value, pattern):
    return type(value) is str and pattern.fullmatch(value) is not None


def digest_id(prefix, *parts):
    """A fixed-length ID: prefix and 61 hexadecimal digits of the parts' digest."""
    return prefix + hashlib.sha256("\0".join(("subspace-recovery", prefix, *parts)).encode()).hexdigest()[:61]


def item_id(entry, label, size, sha256):
    return digest_id("ri-", entry, label, str(size), sha256)


def handle_of(entry, items):
    return digest_id("rp-", entry, json.dumps([[item.label, item.size, item.sha256] for item in items]))


def encoded(point):
    """The manifest's exact bytes for point: the only form read accepts."""
    record = {"format": FORMAT, "entry": point.entry, "handle": point.handle,
              "items": [{"label": item.label, "id": item.id, "size": item.size, "sha256": item.sha256}
                        for item in point.items]}
    return json.dumps(record, sort_keys=True, separators=(",", ":")).encode()


def owned(info, kind):
    """Whether info (an lstat or fstat) is one of the store's own entries: a directory of mode 0700, or a regular
    file of mode 0600 with one link, that engineer_trust.refusal accepts for the installer's owners."""
    if kind == engineer_trust.DIRECTORY:
        shape = stat.S_ISDIR(info.st_mode) and stat.S_IMODE(info.st_mode) == DIRECTORY_MODE
    else:
        shape = stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode) == FILE_MODE and info.st_nlink == 1
    return shape and engineer_trust.refusal("", info, engineer_trust.INSTALLER_OWNERS, False) is None


def identity(info):
    return info.st_dev, info.st_ino


def stamp(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_uid, info.st_nlink, info.st_size, info.st_mtime_ns,
            info.st_ctime_ns)


def lstat(directory, name):
    """name's lstat under directory, or None if it is absent."""
    try:
        return os.stat(name, dir_fd=directory, follow_symlinks=False)
    except FileNotFoundError:
        return None


def open_store(store, *, create=False):
    """A descriptor (O_RDONLY) of the trusted store directory; with create, made first under a trusted parent if
    absent. _Answer UNKNOWN ("store") if it is absent or refused."""
    store = Path(store)
    handle, why = engineer_trust.walk(store, engineer_trust.INSTALLER_OWNERS, engineer_trust.DIRECTORY,
                                      require_parent=True)
    if handle is None and why is None and create:
        parent, why = engineer_trust.walk(store.parent, engineer_trust.INSTALLER_OWNERS, engineer_trust.DIRECTORY,
                                          require_parent=True)
        if parent is None:
            raise _unknown("store")
        try:
            with suppress(FileExistsError):
                os.mkdir(store.name, DIRECTORY_MODE, dir_fd=parent)
            durable_file.sync_directory(".", dir_fd=parent)
        finally:
            os.close(parent)
        handle, why = engineer_trust.walk(store, engineer_trust.INSTALLER_OWNERS, engineer_trust.DIRECTORY,
                                          require_parent=True)
    if handle is None:
        raise _unknown("store")
    try:
        directory = os.open(".", os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC, dir_fd=handle)
        if identity(os.fstat(directory)) != identity(os.fstat(handle)) or not owned(os.fstat(directory),
                                                                                    engineer_trust.DIRECTORY):
            os.close(directory)
            raise _unknown("store")
        return directory
    finally:
        os.close(handle)


def open_directory(parent, name):
    """A descriptor of the store's own directory name under parent, or None if absent; UNKNOWN if it is not one."""
    info = lstat(parent, name)
    if info is None:
        return None
    if not owned(info, engineer_trust.DIRECTORY):
        raise _unknown("untrusted")
    try:
        directory = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=parent)
    except OSError as error:
        if error.errno in (errno.ENOENT, errno.ELOOP, errno.ENOTDIR):
            raise _unknown("changed") from None
        raise
    if stamp(os.fstat(directory)) != stamp(info):
        os.close(directory)
        raise _unknown("changed")
    return directory


def still(parent, name, directory):
    """Whether name under parent still is the directory open as directory."""
    info = lstat(parent, name)
    return info is not None and stat.S_ISDIR(info.st_mode) and identity(info) == identity(os.fstat(directory))


def contents(directory, name, info, limit):
    """Yield the chunks of the store's own file name under directory, as info showed it, reading at most limit bytes;
    UNKNOWN if it is not that file or it changes while read."""
    try:
        descriptor = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=directory)
    except OSError as error:
        if error.errno in (errno.ENOENT, errno.ELOOP, errno.ENXIO):
            raise _unknown("changed") from None
        raise
    try:
        before = os.fstat(descriptor)
        if stamp(before) != stamp(info) or not owned(before, engineer_trust.FILE):
            raise _unknown("changed")
        total = 0
        while chunk := os.read(descriptor, min(CHUNK, limit + 1 - total)):
            total += len(chunk)
            if total > min(info.st_size, limit):
                raise _unknown("changed")
            yield chunk
        if total != info.st_size or stamp(os.fstat(descriptor)) != stamp(before):
            raise _unknown("changed")
    finally:
        os.close(descriptor)


def manifest_point(data, entry):
    """The Point a manifest's bytes record for entry, or DAMAGED unless they are exactly what write gives."""
    try:
        record = json.loads(data.decode("utf-8"))
        items = record["items"]
        if (not isinstance(record, dict) or set(record) != {"format", "entry", "handle", "items"}
                or record["format"] != FORMAT or record["entry"] != entry or type(items) is not list
                or not 0 < len(items) <= MAX_ITEMS):
            raise ValueError
        parsed = tuple(Item(item["label"], item["id"], item["size"], item["sha256"]) for item in items)
        point = Point(entry, handle_of(entry, parsed), parsed)
        checked(point)
    except (ValueError, TypeError, KeyError, RecursionError):
        raise _damaged("manifest") from None
    if encoded(point) != data:
        raise _damaged("manifest")
    return point


def checked(point):
    """ValueError unless every item of point is well formed and within the limits, with its own ID."""
    labels = [item.label for item in point.items]
    if len(set(labels)) != len(labels) or sum(item.size for item in point.items) > MAX_TOTAL_BYTES:
        raise ValueError
    for item in point.items:
        if (not plain(item.label, LABEL) or type(item.size) is not int or not 0 <= item.size <= MAX_ITEM_BYTES
                or not plain(item.sha256, SHA256) or item.id != item_id(point.entry, item.label, item.size,
                                                                        item.sha256)):
            raise ValueError


def verify(directory, entry):
    """The Point the open point directory proves, or _Answer DAMAGED or UNKNOWN (module docstring)."""
    names = sorted(os.listdir(directory))
    infos = {}
    for name in names:
        info = lstat(directory, name)
        if info is None:
            raise _unknown("changed")
        if not owned(info, engineer_trust.FILE):
            raise _unknown("untrusted")
        infos[name] = info
    if MANIFEST not in infos:
        raise _damaged("manifest")
    if infos[MANIFEST].st_size > MAX_MANIFEST:
        raise _damaged("manifest")
    point = manifest_point(b"".join(contents(directory, MANIFEST, infos[MANIFEST], MAX_MANIFEST)), entry)
    files = [f"{index:02d}" for index in range(len(point.items))]
    if set(names) - {MANIFEST, PREPARED, *files}:
        raise _damaged("extra")
    if PREPARED not in infos:
        raise _damaged("missing")
    if infos[PREPARED].st_size != 0:
        raise _damaged("mismatch")
    b"".join(contents(directory, PREPARED, infos[PREPARED], 0))  # The store's own file, still empty: else UNKNOWN.
    for name, item in zip(files, point.items):
        if name not in infos:
            raise _damaged("missing")
        if infos[name].st_size != item.size:
            raise _damaged("mismatch")
        digest = hashlib.sha256()
        for chunk in contents(directory, name, infos[name], MAX_ITEM_BYTES):
            digest.update(chunk)
        if digest.hexdigest() != item.sha256:
            raise _damaged("mismatch")
    if sorted(os.listdir(directory)) != names:
        raise _unknown("changed")
    return point


def read(entry, *, store=STORE):
    """Exactly one Reading of entry's point (module docstring). Refused for an entry that is not one."""
    if not plain(entry, ENTRY):
        raise Refused("entry")
    try:
        return Reading(State.VERIFIED, _read(entry, store))
    except _Answer as answer:
        return Reading(answer.state, reason=answer.reason)
    except Exception:  # noqa: BLE001 - an I/O error or anything unforeseen is unknown, never none or damaged
        return Reading(State.UNKNOWN, reason="io")


def _read(entry, store):
    """The verified Point, or _Answer NONE, DAMAGED or UNKNOWN."""
    root = open_store(store)
    try:
        if lstat(root, STAGE + entry) is not None:
            raise _unknown("stage")
        directory = open_directory(root, POINT + entry)
        if directory is None:
            if lstat(root, STAGE + entry) is not None or lstat(root, POINT + entry) is not None:
                raise _unknown("changed")
            settled(root, store)
            raise _Answer(State.NONE, None)
        try:
            point = verify(directory, entry)
            if not still(root, POINT + entry, directory) or lstat(root, STAGE + entry) is not None:
                raise _unknown("changed")
        finally:
            os.close(directory)
        settled(root, store)
        return point
    finally:
        os.close(root)


def settled(root, store):
    """UNKNOWN unless the store's path still names the directory open as root."""
    again = open_store(store)
    try:
        if identity(os.fstat(again)) != identity(os.fstat(root)):
            raise _unknown("changed")
    finally:
        os.close(again)


def chunks(data, limit):
    """Yield data (bytes or a binary file open for reading) CHUNK bytes at a time; Refused ("limit") once it passes
    limit, having read at most CHUNK bytes beyond it."""
    if isinstance(data, (bytes, bytearray, memoryview)):
        view = memoryview(data).cast("B")
        if len(view) > limit:
            raise Refused("limit")
        for start in range(0, len(view), CHUNK):
            yield view[start:start + CHUNK]
        return
    read_chunk = rewound(data)
    total = 0
    while True:
        chunk = read_chunk(CHUNK)
        if not isinstance(chunk, bytes) or len(chunk) > CHUNK:
            raise Refused("source")
        if not chunk:
            return
        total += len(chunk)
        if total > limit:
            raise Refused("limit")
        yield chunk


def rewound(data):
    """data's read, with data rewound to its beginning; Refused ("source") for a file that cannot be rewound."""
    read_chunk, seek, seekable = (getattr(data, name, None) for name in ("read", "seek", "seekable"))
    try:
        if not (callable(read_chunk) and callable(seek) and callable(seekable) and seekable() is True
                and seek(0) == 0):
            raise Refused("source")
    except (OSError, ValueError):  # A closed file, or one that refuses to seek.
        raise Refused("source") from None
    return read_chunk


def sources_checked(entry, sources):
    """The sources as a tuple, Refused unless the entry and every source are well formed (module docstring)."""
    if not plain(entry, ENTRY):
        raise Refused("entry")
    sources = tuple(sources) if isinstance(sources, (list, tuple)) else None
    if not sources or len(sources) > MAX_ITEMS:
        raise Refused("items")
    for source in sources:
        if type(source) is not Source or not plain(source.label, LABEL):
            raise Refused("label")
        if source.sha256 is not None and not plain(source.sha256, SHA256):
            raise Refused("digest")
        if not isinstance(source.data, (bytes, bytearray, memoryview)):
            rewound(source.data)  # Before anything is created: a file that cannot be read again is refused.
    if len({source.label for source in sources}) != len(sources):
        raise Refused("duplicate")
    return sources


def write_file(directory, name, data, limit):
    """Write data as the new file name (mode 0600) under directory, flushed; (size, SHA-256)."""
    descriptor = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, FILE_MODE,
                         dir_fd=directory)
    try:
        os.fchmod(descriptor, FILE_MODE)
        digest, size = hashlib.sha256(), 0
        for chunk in chunks(data, limit):
            digest.update(chunk)
            size += len(chunk)
            while chunk:
                chunk = chunk[os.write(descriptor, chunk):]
        os.fsync(descriptor)
    finally:
        os.close(descriptor)
    return size, digest.hexdigest()


def hashed(sources):
    """The (label, size, SHA-256) of each source, read within the limits, writing nothing."""
    total, seen = 0, []
    for source in sources:
        digest, size = hashlib.sha256(), 0
        for chunk in chunks(source.data, min(MAX_ITEM_BYTES, MAX_TOTAL_BYTES - total)):
            digest.update(chunk)
            size += len(chunk)
        total += size
        seen.append((source.label, size, digest.hexdigest()))
    return seen


def remove_stage(root, entry):
    """Remove entry's stage, which holds only this store's own files (a crash leaves one); StoreError ("stage") for
    anything else there, which is never removed."""
    info = lstat(root, STAGE + entry)
    if info is None:
        return
    if not stat.S_ISDIR(info.st_mode) or engineer_trust.refusal("", info, engineer_trust.INSTALLER_OWNERS, False):
        raise StoreError("stage")
    stage = os.open(STAGE + entry, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=root)
    try:
        if identity(os.fstat(stage)) != identity(info):
            raise StoreError("stage")
        for name in os.listdir(stage):
            found = lstat(stage, name)
            if (name not in (MANIFEST, PREPARED) and not ITEM_FILE.fullmatch(name) or found is None
                    or not stat.S_ISREG(found.st_mode) or found.st_uid not in engineer_trust.INSTALLER_OWNERS):
                raise StoreError("stage")
            os.unlink(name, dir_fd=stage)
    finally:
        os.close(stage)
    os.rmdir(STAGE + entry, dir_fd=root)
    durable_file.sync_directory(".", dir_fd=root)


def write(entry, sources, *, store=STORE):
    """Write entry's point from sources and return it, read back verified (module docstring). Refused for the
    caller's input or a conflicting point, StoreError when the store cannot do it now. The caller holds the
    installation lease."""
    sources = sources_checked(entry, sources)
    try:
        return _write(entry, sources, store)
    except StoreError:
        raise
    except _Answer as answer:
        raise StoreError(answer.reason or "store") from None
    except (OSError, ValueError):
        raise StoreError("io") from None


def _write(entry, sources, store):
    root = open_store(store, create=True)
    try:
        if lstat(root, POINT + entry) is not None:
            return existing(entry, sources, store, root)
        remove_stage(root, entry)
        os.mkdir(STAGE + entry, DIRECTORY_MODE, dir_fd=root)
        try:
            staged(root, entry, sources)
        except Exception:
            try:
                remove_stage(root, entry)
            except (StoreError, OSError):
                pass  # A stage left behind reads as UNKNOWN, and the next write removes it.
            raise
    finally:
        os.close(root)
    reading = read(entry, store=store)
    if reading.state is not State.VERIFIED:
        raise StoreError("unproved")
    return reading.point


def existing(entry, sources, store, root):
    """The verified point already written for entry, if sources give exactly its items; else Refused."""
    reading = read(entry, store=store)
    if reading.state is not State.VERIFIED:
        raise Refused("existing")
    if [(item.label, item.size, item.sha256) for item in reading.point.items] != hashed(sources):
        raise Refused("conflict")
    durable_file.sync_directory(".", dir_fd=root)  # A crash may have come between the rename and its flush.
    return reading.point


def staged(root, entry, sources):
    """Write the items and manifest into entry's new stage, flushed, then rename it to the point and flush the
    store."""
    stage = os.open(STAGE + entry, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=root)
    try:
        os.fchmod(stage, DIRECTORY_MODE)
        if not owned(os.fstat(stage), engineer_trust.DIRECTORY):
            raise StoreError("stage")
        items, total = [], 0
        for index, source in enumerate(sources):
            size, digest = write_file(stage, f"{index:02d}", source.data, min(MAX_ITEM_BYTES, MAX_TOTAL_BYTES - total))
            if source.sha256 is not None and digest != source.sha256:
                raise Refused("digest")
            total += size
            items.append(Item(source.label, item_id(entry, source.label, size, digest), size, digest))
        write_file(stage, PREPARED, b"", 0)
        point = Point(entry, handle_of(entry, items), tuple(items))
        manifest = encoded(point)
        if len(manifest) > MAX_MANIFEST:
            raise Refused("items")
        write_file(stage, MANIFEST, manifest, MAX_MANIFEST)
        durable_file.sync_directory(".", dir_fd=stage)
        if not still(root, STAGE + entry, stage) or lstat(root, POINT + entry) is not None:
            raise StoreError("changed")
        os.rename(STAGE + entry, POINT + entry, src_dir_fd=root, dst_dir_fd=root)
        if not still(root, POINT + entry, stage):
            raise StoreError("changed")
        durable_file.sync_directory(".", dir_fd=root)
    finally:
        os.close(stage)
