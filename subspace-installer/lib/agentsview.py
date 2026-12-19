"""AgentsView database settings and officer archive paths."""

import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import tempfile
from urllib.parse import parse_qs, unquote, urlsplit

from fleet_validate import Invalid

MCP = "session_history"
SKILL = "fleet-session-history"
MANAGED_PORT = 5432
MANAGED_HOST = "127.0.0.1"
READER_PORT = 8086
URL_TEXT = re.compile(r"[A-Za-z0-9._~:/?\[\]@!$&()*+,;=%-]{1,4096}")
VIEW_FLAGS = "--host 127.0.0.1 --no-browser --no-update-check"


def postgres_url(value, *, allow_managed=False):
    """Validate a dedicated database URL without including its contents in errors."""
    message = "Use an AgentsView PostgreSQL URL with a dedicated login, database agentsview and sslmode=verify-full."
    if not isinstance(value, str) or not URL_TEXT.fullmatch(value):
        raise Invalid(message)
    try:
        parts = urlsplit(value)
        port = parts.port
        options = parse_qs(parts.query, keep_blank_values=True, strict_parsing=True)
    except ValueError:
        raise Invalid(message) from None
    if (parts.scheme not in {"postgres", "postgresql"} or not parts.hostname
            or not parts.username or not parts.password or not re.fullmatch(r"/agentsview(?:_[a-z0-9_]{1,48})?", parts.path)
            or unquote(parts.username) in {"ergo", "subspace", "postgres"}
            or port == 0 or parts.fragment
            or options.keys() - {"sslmode", "sslrootcert", "connect_timeout"}
            or any(len(values) != 1 for values in options.values())):
        raise Invalid(message)
    if options.get("sslrootcert", ["system"]) != ["system"]:
        raise Invalid("Put the AgentsView PostgreSQL CA in the VM's system certificate trust store.")
    if options.get("sslmode") != ["verify-full"] and not (allow_managed and managed_postgres(value)):
        raise Invalid(message)
    return value


def managed_postgres(value):
    return bool(value and re.fullmatch(
        rf"postgresql://agentsview(?:_reader)?:[0-9a-f]{{48}}@{re.escape(MANAGED_HOST)}:{MANAGED_PORT}/agentsview\?sslmode=disable",
        value,
    ))


def managed_url(password, reader=False):
    if not re.fullmatch(r"[0-9a-f]{48}", password):
        raise Invalid("Unexpected managed AgentsView password format.")
    role = "agentsview_reader" if reader else "agentsview"
    return f"postgresql://{role}:{password}@{MANAGED_HOST}:{MANAGED_PORT}/agentsview?sslmode=disable"


def postgres_urls(writer, reader, *, allow_managed=False):
    for url in (writer, reader):
        postgres_url(url, allow_managed=allow_managed)
    write_parts, read_parts = urlsplit(writer), urlsplit(reader)
    if ((write_parts.hostname, write_parts.port or 5432, write_parts.path)
            != (read_parts.hostname, read_parts.port or 5432, read_parts.path)
            or unquote(write_parts.username) == unquote(read_parts.username)):
        raise Invalid("AgentsView needs distinct PostgreSQL logins on the same server and database.")
    return writer, reader


def source_config(provider, roots):
    return f"[agents.{provider}]\ndirs = {json.dumps([str(path) for path in roots])}\n"


def claude_roots(home):
    """Stargate creates a private Claude home per transport registration."""
    gateway = home / "gateway"
    directories = {*gateway.glob("*/*/claude"), *gateway.glob("*/claude"), gateway / "claude"}
    return sorted(path / "projects" for path in directories if path.is_dir())


def mirror_claude(home, destination):
    """Run as the officer and put its archived JSONL in the fleet collector's read-only source tree."""
    os.umask(0o027)  # Keep the collector group on newly copied directories and files.
    for root in claude_roots(home):
        namespace = hashlib.sha256(str(root.relative_to(home)).encode()).hexdigest()[:16]
        for source in root.rglob("*.jsonl"):
            if source.is_symlink() or not source.is_file():
                continue
            relative = source.relative_to(root)
            if len(relative.parts) < 2:
                continue
            project, *parts = relative.parts
            target = destination.joinpath(f"{namespace}-{project}", *parts)
            try:
                mirror_transcript(source, target)
            except FileNotFoundError:
                continue  # An active Claude session may move or retire a file during collection.


def mirror_transcript(source, target):
    info = source.stat()
    if target.is_file() and not target.is_symlink():
        previous = target.stat()
        if previous.st_size > info.st_size:
            return  # Keep the archived turns if a live file is truncated.
        if (previous.st_mtime_ns, previous.st_size) == (info.st_mtime_ns, info.st_size):
            return
    target.parent.mkdir(parents=True, exist_ok=True, mode=0o750)
    with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as copy:
        staged = Path(copy.name)
        try:
            os.fchmod(copy.fileno(), 0o640)
            with source.open("rb") as stream:
                shutil.copyfileobj(stream, copy)
                copied = os.fstat(stream.fileno())
            if (copied.st_ino, copied.st_mtime_ns, copied.st_size) != (info.st_ino, info.st_mtime_ns, info.st_size):
                return  # Retry a changing source on the next collection pass.
            copy.close()
            os.utime(staged, ns=(info.st_atime_ns, info.st_mtime_ns))
            os.replace(staged, target)
        finally:
            staged.unlink(missing_ok=True)


def read_only_url(url):
    # pgx sends this at connection startup. This also covers functions with PUBLIC
    # EXECUTE on managed servers where the database owner cannot change system ACLs.
    return f"{url}&default_transaction_read_only=on"


def check_reader(url, *, archive=False):
    from postgres_check import Connection, DatabaseError

    try:
        connection = Connection(url)
        try:
            rows = connection.query("""
                SELECT coalesce(has_schema_privilege(to_regnamespace('agentsview'), 'USAGE'), false),
                       NOT (
                    rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls
                    OR has_database_privilege(current_database(), 'CREATE,TEMP')
                    OR EXISTS (SELECT FROM pg_roles WHERE rolname <> current_user AND pg_has_role(oid, 'MEMBER'))
                    OR EXISTS (SELECT FROM pg_namespace WHERE has_schema_privilege(oid, 'CREATE'))
                    OR EXISTS (
                        SELECT FROM pg_class WHERE CASE WHEN relkind = 'S'
                            THEN has_sequence_privilege(oid, 'USAGE,UPDATE') ELSE false END
                    )
                    OR EXISTS (
                        SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                        WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
                        AND n.nspname NOT IN ('pg_catalog', 'information_schema')
                        AND (has_table_privilege(c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                             OR has_any_column_privilege(c.oid, 'INSERT,UPDATE,REFERENCES'))
                    )
                ) FROM pg_roles WHERE rolname = current_user
            """)
            if rows != [["t", "t"]]:
                if rows == [["f", "t"]]:
                    raise Invalid("The AgentsView reader needs USAGE on the agentsview schema.")
                raise Invalid("The AgentsView reader has PostgreSQL write or role privileges. Grant it only CONNECT, USAGE and SELECT.")
            if connection.query("""
                SELECT EXISTS (
                    SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                    WHERE n.nspname = 'agentsview' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
                      AND NOT has_table_privilege(c.oid, 'SELECT')
                )
            """) == [["t"]]:
                raise Invalid("The AgentsView reader needs SELECT on every archive table.")
            if managed_postgres(url) and connection.query("""
                SELECT has_function_privilege('pg_catalog.lo_create(oid)', 'EXECUTE')
                    OR has_function_privilege('pg_catalog.lo_creat(integer)', 'EXECUTE')
                    OR has_function_privilege('pg_catalog.lo_from_bytea(oid, bytea)', 'EXECUTE')
            """) == [["t"]]:
                raise Invalid("Revoke large-object creation from the bundled AgentsView reader.")
            if archive:
                try:
                    connection.query("SELECT 1 FROM agentsview.sessions LIMIT 0")
                except DatabaseError:
                    raise Invalid("The AgentsView reader cannot read sessions. Check the first push and the reader's default SELECT grants.") from None
        finally:
            connection.close()
    except (DatabaseError, OSError):
        raise Invalid("Cannot verify the AgentsView reader's PostgreSQL connection. Check its URL and TLS trust.") from None


def check_writer(url):
    from postgres_check import Connection, DatabaseError

    try:
        connection = Connection(url)
        try:
            rows = connection.query("""
                SELECT has_schema_privilege(oid, 'CREATE') AND has_schema_privilege(oid, 'USAGE')
                   AND NOT EXISTS (
                     SELECT FROM pg_class c WHERE c.relnamespace = n.oid AND c.relkind IN ('r', 'p')
                       AND NOT pg_has_role(c.relowner, 'USAGE')
                   )
                FROM pg_namespace n WHERE nspname = 'agentsview'
            """)
        finally:
            connection.close()
    except (DatabaseError, OSError):
        raise Invalid("Cannot verify the AgentsView publisher's PostgreSQL connection. Check its URL and TLS trust.") from None
    if rows != [["t"]]:
        raise Invalid("The AgentsView publisher needs USAGE, CREATE and ownership of existing archive tables.")
