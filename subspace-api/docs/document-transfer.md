# Move Markdown documents between repositories and Subspace

A project lead, initiative owner or organisation administrator can import files into an active home they manage. Anyone who can read a document can export a published revision. The API reads only the text supplied by the caller. It never opens a repository or fetches a link.

## Import a repository guide and its linked pages

Choose a stable name for the repository. Keep the same name and repository-relative paths on each import. Use an immutable source revision such as a Git commit ID. A path is case sensitive and uses forward slashes, with no leading slash, empty directory, `.` or `..` component.

From the repository root, this example prepares an import of two tracked files at the same commit. Set `PROJECT_ID` to the destination project UUID. Adjust the list of files and titles first. The command writes the JSON request to standard output so you can check what will be shared.

```sh
python3 - <<'PY'
import json, os, subprocess

def git(*args):
    return subprocess.check_output(["git", *args]).decode("utf-8")

revision = git("rev-parse", "HEAD").strip()
pages = [("docs/index.md", "Handbook"), ("docs/setup.md", "Set up")]
print(json.dumps({
    "home": {"kind": "project", "projectId": os.environ["PROJECT_ID"]},
    "files": [
        {
            "source": {"system": "example-handbook", "path": path, "revision": revision},
            "title": title,
            "content": git("show", revision + ":" + path),
        }
        for path, title in pages
    ],
}, indent=2))
PY
```

Pass the object to `subspace_import_documents` or send it as JSON in an authenticated `POST /api/v1/documents/imports`. The MCP request including its JSON-RPC envelope must fit in 256,000 bytes. Use REST for a larger batch. For an initiative, use `{"kind":"initiative","initiativeId":"<uuid>"}` as the home.

- Send 1–50 files per request. A title can have up to 200 characters on one line. The Markdown body can have up to 200,000 characters, including after link resolution. The system, path and revision limits are 100, 320 and 128 characters.
- Include linked files in the same request, in any order. Relative Markdown links such as `[Setup](setup.md#install)` resolve to `/documents/<uuid>#install` for files in the same system and home. You can also link to a file imported earlier. Unknown targets, images, external links and code samples stay in place. Earlier pages are not edited when a missing target arrives.
- The response has an `items` array in input order. Each entry gives the source `path`, destination `documentId`, published `revisionNumber`, optional draft number (`null` when absent) and `outcome`. A failed request rolls back every file in that request.

## Repeat or update an import

The organisation, destination home, source system and path identify a document. Changing the path creates a separate document. A first import publishes revision one with outcome `created`, even when the home requires review.

Replaying a previously processed source revision returns `unchanged` without reverting newer saves. Reusing the revision for different text causes a conflict. An unseen revision with the same text and type advances the source metadata without another document revision. Revision strings are opaque. Submit new commits in order.

Changed text normally creates a revision with outcome `updated`. In a home requiring review, the outcome is `drafted`. For a new draft, submit the returned `draftNumber` to `POST /api/v1/documents/<uuid>/review-requests`. Readers continue to see the last published revision until approval. Change the type separately in these homes. A retry returns a draft number only while that same draft is current and awaiting submission or a decision. Resolve a pending import before reverting its text to the published version.

If different text would replace a draft awaiting review or another person's draft, the entire batch is refused with HTTP 409. Finish that review or ask the author to resolve the draft before retrying. Replaying a retired source revision never opens a new request. To propose its content again, use a new source revision.

If someone edited the published text locally, reconcile the source with the published text before importing further changes. An archived or moved target also stops the import. Omitting a file from a later request leaves its document alone.

## Export and restore a bundle

Call `subspace_export_document` with `{"document":"<uuid>"}` or request `GET /api/v1/documents/<uuid>/export`. To select a published revision, pass `revisionNumber` as a tool argument or query parameter. No draft text is exported.

The returned `markdown-v1` JSON object contains the Markdown in `content`, plus the title, document UUID, revision number, current home and type, and source system, path and revision. For an imported revision, links to other imported pages in the same home and source system become relative again. A locally authored revision gets a `subspace` source, a `<uuid>.md` path and its published revision number as a string.

To restore, place each object directly in `files` and choose the destination `home`. The source home and UUID are descriptive. A named type is matched by exact name. For a different mapping, include a local `documentTypeId` on the file, or set it to `null` to clear the type. Transfers cover Markdown and its metadata. They omit comments, review history, permissions, attachments and page hierarchy.
