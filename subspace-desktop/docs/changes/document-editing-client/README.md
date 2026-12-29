# Desktop document editing client

The Projects Space can use the API client to edit documents, read and restore
revisions, archive documents and load the projects and issues that use them.
On Subspace, these operations require the `documents` feature. The older
project document routes still serve the operations that were available there.

A save or restore sends the version the editor read. After a conflict the
client reloads the document and returns newer text for comparison. Before an
archive or unarchive the client checks the version it read. On Subspace it
also sends that version for the service to check in the write transaction.
On a service without that check a save can still arrive between the read and
the action. The archive response can ask what to do with active children
on servers that support page nesting.

A draft session belongs to one document, account, organisation and server. Open
it with a current document and the project used to open it. The service keeps
one draft of a document for a person, and the project in the address only
decides who may write. So the client asks for the draft through the home
project, where anyone who may edit the document can write. If the home is not a
project, it uses the project used to open it. Read the on-device copy with
`retained_draft` before refreshing with `read`. With no draft to resume, start
from the published text with `DocumentDraft::new`. Retain each edit to disk and
use the returned draft for the next call. Retaining sends nothing. An open
editor calls `read` once typing rests, which delivers the draft and reports a
refusal, including after sign-in or a restart. `deliver_in_background` goes on
for an editor that has gone: it tries at once and then with backoff, until the
draft gets through, is refused or is changed by anybody else. Every stored
change makes earlier copies of the draft out of date. A second window that
still shows one gets `DraftChanged` and has to take up the stored draft with
`follow` before it can write. If the draft has ended there, `follow` returns
the same text without a stored draft, and retaining it starts another.

Without a project, or on a service without the draft routes, the text and its
base stay on the device. Such a draft publishes from the device and does not
return to the server. The client knows a missing route by a 404 without a
problem body.

A 404 with a problem body is the service's refusal of a document that cannot
be edited now. The draft stays where it is, on both sides, and the caller gets
`Archived` with the current document, or the service's own words if it is not
archived. Publishing and discarding are refused in the same way and work again
once the document can be edited.

A draft with nothing unsent follows the server: reading it returns what was
last saved on any device, or nothing once it is published or discarded. When
unsent edits meet a changed server draft, `OtherDraft` returns its title and text. The
editor can use that copy or keep the local text by supplying the draft it
showed to the person. The server token limits replacement to that copy. The
choice is kept through a lost connection, and a copy that has not been
replaced yet is never discarded with the local one.

Discard asks the service first, for any server copy that belongs to the draft,
and clears the local copy once the answer is there. If the service refuses, or
asks for a new sign-in, the draft stays as it is. If the service cannot be
reached, the local copy goes all the same and the failure is reported. Text
that another window stores meanwhile stays, and the caller gets `DraftChanged`.
Quitting during the request can at worst bring a draft back, which the person
can discard again. With the local copy cleared first, text could be lost.

Text the person chose other text over goes in the draft's `set_aside`. It is
only in the draft's file on this computer, so either choice can be undone, and
it goes when the draft is published or discarded.

A newer published revision returns the current document so the editor can
rebase while keeping its text. `rebase`, `keep_local` and `use_other` only
write to disk, and `read` then delivers. They wait for a delivery in progress,
so call them off the UI thread, like every call except `retained_draft`,
`follow` and `retain`. If the rebase needs a new server draft, the replacement
can resume from disk after an interruption. Lock the editor while publishing.
Publication first retains the supplied text, updates the caller's draft to that
copy, and can recover a lost reply when the current revision contains that
text. After a failure the caller has the copy that is stored, with what was
delivered before it. The draft's file notes when its text is sent to be
published, and `maybe_published` stays true until an answer says that it was
not published or the text changes. Reading the same draft again is no such
answer. With that note, a newer revision with the same text is the draft
itself, whatever it has set aside. Device drafts use the current metadata
version and keep document type changes.

The client tests exercise shared routes against both backends, older API
compatibility, private draft delivery and local fallback, and retention
through lost connections and account switches.
