# Reading office and PDF attachments

## Intent

Officers can read common work documents and attach the original file to an
issue.

## Specification

`subspace_read_text_page` reads DOCX paragraphs, XLSX sheet names and stored
cell values, and PDF page text through the existing file permissions. Each
continuation uses the UTF-8 byte offset of the returned text. A scanned PDF
needs OCR. The file download remains available in its original format.

`subspace_attach_chat_upload` copies an authorised Subspace chat upload onto
an issue the caller can edit. It returns an attachment UUID. A retry by the
same caller reuses the attachment for the same issue, filename and bytes.

## Delivery

The local API image includes the PDF reader by default. Fleet installation and
setup give the guidance to captains, crew and rear admirals through the role
instructions and tracker skill. For a hosted API, use a server version that
advertises the tools.

## Verification

The API tests cover each document format, UTF-8 pagination, original file
bytes, retries and denied access from a separate organisation. The installer
render tests cover the generated instructions.
