"""AgentsView database settings and officer archive paths."""

import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
from urllib.parse import parse_qs, unquote, urlsplit

from toolchains import Invalid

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
        if not root.is_dir():
            continue
        namespace = hashlib.sha256(str(root.relative_to(home)).encode()).hexdigest()[:16]
        for project in sorted(root.iterdir()):
            if project.is_symlink() or not project.is_dir():
                continue
            # Keep each transport's project and subagent layout. Never overwrite another namespace's files.
            archive = destination / f"{namespace}-{project.name}"
            subprocess.run(["rsync", "-rt", "--omit-dir-times", "--chmod=Du=rwx,Dg=rx,Do=,Fu=rw,Fg=r,Fo=",
                            "--include=*/", "--include=*.jsonl", "--exclude=*",
                            f"{project}/", str(archive)], check=True)


def check_reader(url):
    from postgres_check import Connection, DatabaseError

    ca = parse_qs(urlsplit(url).query).get("sslrootcert", ["system"])[0]
    try:
        connection = Connection(url, None if ca == "system" else ca)
        try:
            rows = connection.query("""
                SELECT NOT (
                    rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls
                    OR has_database_privilege(current_database(), 'CREATE,TEMP')
                    OR EXISTS (SELECT FROM pg_roles WHERE rolname <> current_user AND pg_has_role(oid, 'MEMBER'))
                    OR EXISTS (SELECT FROM pg_namespace WHERE has_schema_privilege(oid, 'CREATE'))
                    OR EXISTS (
                        SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                        WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
                        AND n.nspname NOT IN ('pg_catalog', 'information_schema')
                        AND (has_table_privilege(c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                             OR has_any_column_privilege(c.oid, 'INSERT,UPDATE,REFERENCES'))
                    )
                ) FROM pg_roles WHERE rolname = current_user
            """)
        finally:
            connection.close()
    except (DatabaseError, OSError):
        raise Invalid("Cannot verify the AgentsView reader's PostgreSQL connection. Check its URL and TLS trust.") from None
    if rows != [["t"]]:
        raise Invalid("The AgentsView reader has PostgreSQL write or role privileges. Grant it only CONNECT, USAGE and SELECT.")
