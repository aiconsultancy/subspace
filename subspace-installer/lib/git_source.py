"""A Git remote's identities, which the installer and the Chief Engineer share; the patterns a Git source must match
are fleet_validate's (HTTPS_GIT_URL, COMMIT_SHA). This module ships in the installer payload ahead of the Engineer
credential wiring change."""

import re
from urllib.parse import unquote, urlsplit, urlunsplit

from fleet_validate import plain_absolute
from github_policy import github_repository_key

# Git's scp-style SSH prefix, before its repository path (git@github.com:owner/name.git, for example): any colon
# before the first slash, without ://, with or without a user.
SCP = re.compile(r"^(?:(?P<user>[^/@:]+)@)?(?P<host>[^/:]+):")


def remote_key(url):
    """Key GitHub scp (git@github.com:), GitHub SSH (ssh://git@github.com, default or port 22, no password), and
    GitHub HTTPS (default or port 443) by a valid, lower-case owner/name, dropping .git and accepted trailing
    slashes. Other HTTPS hosts are keyed by lower-case host, non-default port and exact path, ignoring userinfo.
    A plain absolute local path is literal, or decoded once for file:// with no authority. Everything else is
    unknown, including other scp/SSH remotes and URLs with any query or fragment, even empty."""
    if not isinstance(url, str) or not url.strip():
        return None
    if plain_absolute(url):
        return url  # A bare path's characters are literal; it is not passed to a URL parser.
    if ord(url[0]) <= 0x20 or any(char in url for char in "\r\n\t"):
        return None  # urlsplit would silently drop these characters, possibly naming a different repository.
    if "://" not in url:
        if found := SCP.match(url):
            if found["user"] != "git" or found["host"].lower() != "github.com":
                return None
            path = url[found.end():]
            name = github_repository_key(f"https://github.com/{path}") if not any(mark in path for mark in "?#") \
                else None
            return f"https://github.com/{name}" if name else None
        return None
    if any(mark in url for mark in "?#"):
        return None  # A query or fragment, for every scheme: urlsplit reports a bare ? or # as no query at all.
    try:
        parts = urlsplit(url)
        if parts.scheme == "file":
            if parts.netloc:
                return None
            path = unquote(parts.path, errors="strict")
            return path if plain_absolute(path) else None
        if parts.scheme == "ssh":
            standard = (parts.hostname == "github.com" and parts.username == "git" and parts.port in (None, 22)
                        and not parts.password)
            name = github_repository_key(f"https://github.com{parts.path}") if standard else None
            return f"https://github.com/{name}" if name else None
        if parts.scheme != "https":
            return None
        host, port = parts.hostname, parts.port
    except ValueError:
        return None
    if not host:
        return None
    path = parts.path
    if host == "github.com":
        # GitHub's own host names one repository at a valid owner/name, and nothing else (https://github.com/acme).
        name = github_repository_key(f"https://github.com{path.rstrip('/')}") if port in (None, 443) else None
        return f"https://github.com/{name}" if name else None
    host = f"[{host}]" if ":" in host else host
    authority = f"{host}:{port}" if port not in (None, 443) else host
    return f"https://{authority}{path}"


# What a report shows for a URL-like value that cannot be parsed, which could hide credentials anywhere.
UNREADABLE_URL = "<unreadable URL>"


def display_url(url):
    """Display a remote without query or fragment. Reject ambiguous input whole, before parsing can discard any
    part of it: an @ can delimit credentials even after a ? or #. Only the exact GitHub scp form is exempt."""
    if not isinstance(url, str):
        return url
    if (url and ord(url[0]) <= 0x20) or any(ord(char) < 0x20 or ord(char) == 0x7f for char in url):
        return UNREADABLE_URL
    if "@" in url or "%40" in url:
        return url if url.startswith("git@github.com:") and remote_key(url) is not None else UNREADABLE_URL
    try:
        parts = urlsplit(url)
        _ = parts.port  # urlsplit alone accepts invalid port text and out-of-range values.
    except ValueError:
        return UNREADABLE_URL
    if not parts.scheme:
        return UNREADABLE_URL if "://" in url else url.split("?", 1)[0].split("#", 1)[0]
    path = unquote(parts.path)
    if "://" in path or "@" in path:
        return UNREADABLE_URL
    authority = parts.netloc
    if (authority and not parts.hostname) or (not authority and parts.scheme != "file"):
        return UNREADABLE_URL
    return urlunsplit((parts.scheme, authority, parts.path, "", ""))


def redact_urls(text):
    """Defence in depth for incidental URLs in local diagnostics, not a way to report transport output."""
    if "://" not in text:
        return text
    return re.sub(r"(?<![a-zA-Z0-9+.-])[a-zA-Z0-9+.-]+://\S*", lambda found: display_url(found.group()), text)


def proof_key(url):
    """What a remote's proof of a commit is kept under: for GitHub's own HTTPS authority (github.com, no port or
    userinfo) the repository's identity, as GitHub serves one repository at each spelling (case, .git, a trailing
    slash); any other remote's exact URL, a port included, as two URLs remote_key() equates can be different servers."""
    try:
        standard = isinstance(url, str) and urlsplit(url).netloc.lower() == "github.com"
    except ValueError:
        standard = False
    name = github_repository_key(url) if standard else None
    return f"https://github.com/{name}" if name else url
