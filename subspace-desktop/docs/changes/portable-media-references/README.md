# Portable media references

Saved issue and document Markdown can use `subspace-media:<uuid>` for an
attachment. Image syntax embeds an image, and link syntax references the
attachment without embedding it. The backend still authorizes each request.

Subspace Desktop resolves the reference from the issue's attachment
descriptors. Existing Subspace API paths and `nett-media:` destinations
also resolve through those descriptors. Desktop selects the shared tag when
the upload response advertises it. Older APIs use the legacy tag, including
the current NETT endpoint that claims uploads from a draft.

The change uses the existing Issues Space and file viewer. It adds no
components, board interfaces or persistence. Existing approved document
revisions stay readable. Tests cover new and old references, rendering
with the same viewer, and filtering document evidence to managed images.
