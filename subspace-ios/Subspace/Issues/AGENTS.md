# Issues

Own issue models and workflows for listing, searching, filtering, viewing,
creating and editing issues, plus comments and update handling. This area
implements REQ-06.

Do not place API transport implementation, IRC behaviour or view navigation
in this subsystem. Keep permissions and server-provided state authoritative;
never report a write as successful before the service confirms it.

On a stale-version conflict, reload the issue while preserving the user's
unsent title, description or comment text. Do not overwrite their draft with
the refreshed server value. Cover filtering, edits and conflict recovery in
Unit tests; avoid dependence on a live account.
