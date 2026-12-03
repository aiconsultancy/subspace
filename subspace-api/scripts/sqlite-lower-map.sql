-- Run with psql -Atf against a fresh database in the pinned Alpine image.
WITH codepoints(n, c) AS MATERIALIZED (
  SELECT n, chr(n)
  FROM generate_series(1, 1114111) AS g(n)
  WHERE n NOT BETWEEN 55296 AND 57343
)
SELECT to_hex(n) || '=' || encode(convert_to(lower(c), 'UTF8'), 'hex')
FROM codepoints
WHERE c COLLATE "C" <> lower(c) COLLATE "C"
ORDER BY n;
