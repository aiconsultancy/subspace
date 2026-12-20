# Payload lists

`roots`, `excludes`, `required`, `executables` and `../lib/payload.list`
are UTF-8 without a byte-order mark. Lines end with LF, with one optional
trailing CR; the last LF may be omitted. Other control characters, including
tabs, are invalid, even in comments. Ignore empty lines and lines beginning
with `#` in column zero. There are no inline comments.

- `roots` and `required` name literal, repository-relative paths; `excludes`
  names tar exclusion patterns. Whitespace is not stripped from these paths.
- `executables` names repository-relative executable files, one per line.
  All must be present and executable unless the line ends in ` optional`,
  which permits absence but still requires an executable if present.
- `payload.list` uses ASCII spaces between the source, installed path, mode
  and optional `optional` keyword. The source is relative to the installer
  directory. Use `- -` for a file the installer reads in place, or an
  installed path and mode `0644` or `0755`.

The host shell packager and VM receiver use `iconv` to validate UTF-8. VM
publication happens before setup can install Python, so the receiver checks
the same row grammar as the installer's Python reader without invoking it.
