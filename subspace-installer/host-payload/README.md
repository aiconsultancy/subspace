# Payload lists

`roots`, `excludes`, `required`, `executables` and `../lib/payload.list`
are UTF-8 without a byte-order mark. Lines end with LF, with one optional
trailing CR; the last LF may be omitted. Other control characters, including
tabs, are invalid, even in comments. Ignore empty lines and lines beginning
with `#` in column zero. There are no inline comments.

- `roots` and `required` name literal, repository-relative paths; `excludes`
  names tar exclusion patterns. Whitespace is not stripped from these paths.
  A slash at the end of a `required` path denotes a non-empty directory.
- `executables` names the repository-relative files a Windows host's archive
  marks executable, one per line. The VM receiver does not read it: it checks
  the execute bit only on the scripts the VM runs by path.
- `payload.list` uses ASCII spaces between the source, installed path, mode
  and optional `optional` keyword. The source is relative to the installer
  directory. Use `- -` for a file the installer reads in place, or an
  installed path and mode `0644` or `0755`.

The host shell packager and VM receiver use `iconv` to validate UTF-8. VM
publication happens before setup can install Python, so the receiver checks
the same row grammar as the installer's Python reader without invoking it.
