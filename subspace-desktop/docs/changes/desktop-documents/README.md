# Desktop documents

Issue details lists the selected issue's versioned Markdown documents above
Attachments. The reader shows the title, content and revision. Bare Subspace
references open the current revision. An explicit revision opens that historical
body. Issues, Decisions and Channels use the same reference syntax. Links in
code and existing Markdown links keep their original treatment.

Document references also show a live tile in issue descriptions and comments,
decision text, and Channels messages and threads. The tile shows the document
number, title and a short excerpt of its opening paragraph. Hover to see more
of that excerpt, or select the tile to open the same revision in the reader.

The Documents tab in Projects lists shared, organisation-owned documents
linked to the selected project. Project writers can create a document or
attach an existing one. The versioned project reference updates follow the
project's permissions. The document type selector uses the organisation's
active types. Settings → Projects exposes the catalogue and its administration.

The [Subspace OpenAPI definition](../../../../subspace-api/openapi.json)
describes the project reference and type routes. The NETT client maps the same
flows onto its document reference routes. The type selector becomes available
when the server exposes its document type catalogue.

## Attachment recovery and project overview

The issue's Attachments section has one row per uploaded file, with a
thumbnail for a supported image. When an attachment also appears in the
Images response, the attachment row owns its thumbnail. Documents remain
independent versioned records. A matching filename can describe different
content.

Subspace API retains standalone attachments on removal. The app offers Undo
for the latest confirmed removal and Restore under Removed attachments.
The file retains its ID when it returns. The removal notice uses the server's
eligibility result, and recovery controls appear when the server exposes the
recovery endpoint. NETT continues to use its versioned file operations.
Reversible removal uses a dedicated API operation. Draft cleanup still uses
permanent deletion. Older Subspace servers display an explicit permanent
delete action, and a failed reversible request leaves the file in place.

Project Overview shows the ten latest edited document revisions from the
project's references. Subspace API supplies the current revision timestamp.
NETT supplies its last-saved ordering and timestamp. Opening a document uses
the existing project reader with a return to the overview, and See all
documents selects the existing Documents tab.

The milestone hover preview keeps its position while loading and uses the
shared disclosure transition to fit the linked issues as they arrive.
The transition respects the platform's reduced-motion setting.

## Board checklist

Applies to the changed Projects, Issues, Decisions and Channels Spaces.

| Area | Implementation |
| --- | --- |
| Identity and registration | Existing board IDs, descriptors, icons and registrations cover all four Spaces. The Projects description now mentions documents. The change starts no board-owned process. |
| Layout and controls | Projects uses its existing navigator, toolbar strip, inspector and reading edge. Issues uses the existing detail sections and a Workspace reader with a toolbar strip and shared reading width. Controls use the app's GPUI Kit actions, fields and anchored select. Existing dock preferences, status, palette and key bindings remain applicable. Document actions need no separate shortcut or quit warning. |
| Settings | Projects uses its settings editor for explicit catalogue actions. The selected account and backend supply the catalogue and control write authority. |
| Caching and refresh | Requests run in the background and resolve against the selected account and project. The forms read active types on opening. Tiles and hover previews share an account-scoped memory cache and recheck an answer after 30 seconds on interaction or redraw. Retry and reload are available for failed reader requests. |
| Search, chat, tools and notifications | Existing Space capabilities cover the surrounding pages. This change adds direct document navigation and REST operations. It adds no index, tool, notification, badge or chat attachment. |
| Links and contracts | Decisions and Channels route document references through the Issues Space's existing scoped navigation contract. Issues resolves the current or named revision through the authenticated API and uses the existing return path. External links use the shared link policy. |
| Help, diagnostics and tests | The Issues and Projects help pages describe document actions. Existing client errors surface without including document content. API integration, parser and headless issue navigation tests cover the changed paths, with the captures below. |

## Fixture captures

- [Issue details before the change](evidence/issue-before.png)
- [Issue details with its Documents section](evidence/issue-documents.png)
- [Issue attachments on the base branch](evidence/issue-attachments-before.png)
- [Standalone image in Attachments](evidence/issue-attachment-preview.png)
- [Attachment removed with Undo available](evidence/issue-attachment-removed.png)
- [Document tile and hover preview](evidence/document-tile-hover.png)
- [Issue document reader](evidence/document-reader.png)
- [Project Documents tab](evidence/project-documents.png)
- [Project overview and milestone preview on the base branch](evidence/project-overview-before.png)
- [Recent documents on Project Overview](evidence/project-recent-documents.png)
- [Milestone hover preview](evidence/project-milestone-hover.png)
- [API-fed type picker in the new document form](evidence/create-document.png)
- [Document type catalogue in Projects settings](evidence/document-types.png)
