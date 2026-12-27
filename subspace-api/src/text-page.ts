import { Effect, Schema } from "effect";
import { readAnyDocument, readAnyDocumentRevision } from "./documents";
import { type Member } from "./identity";
import { Version } from "./initiative-contract";
import { mediaTextRange, textRange } from "./media";
import type { uploads } from "./schema";
import { problem } from "./problems";
import { isUuid, Ref } from "./validation";

export const TextPageInput = Schema.Struct({
  kind: Schema.Literals(["document", "attachment", "chatUpload"]),
  reference: Ref,
  offset: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  revision: Schema.optional(Version),
});

// Even entirely newline-filled pages fit within a 2,000-line tool output budget.
const pageBytes = 1536;

export function textPage(bytes: Uint8Array, size: number, offset: number, revision: number | null) {
  let length = Math.min(bytes.length, pageBytes);
  while (length > 0 && length < bytes.length && (bytes[length]! & 0xc0) === 0x80) length--;
  return Effect.try({
    try: () => ({
      text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        bytes.subarray(0, length),
      ),
      offset,
      nextOffset: offset + length < size ? offset + length : null,
      revision,
    }),
    catch: () => problem(400, "Use a UTF-8 character boundary from nextOffset."),
  });
}

type TextRange = Effect.Success<ReturnType<typeof textRange>>;

/** A page of a file's text, saying when the extracted text was cut short. */
function filePage({ bytes, size, truncated }: TextRange, offset: number) {
  return Effect.map(textPage(bytes, size, offset, null), (page) =>
    truncated === undefined ? page : { ...page, truncated },
  );
}

/** A page of a stored file's text from a UTF-8 byte offset, as `subspace_read_text_page` reads it. */
export const storedFilePage = (row: typeof uploads.$inferSelect, offset: number) =>
  Effect.flatMap(textRange(row, offset, pageBytes + 1), (range) => filePage(range, offset));

/** The Markdown of an issue, project or initiative document at a revision, by default its current one. */
function documentText(member: Member, reference: string, revision?: number) {
  return Effect.gen(function* () {
    if (revision !== undefined) {
      const { content } = yield* readAnyDocumentRevision(member, reference, revision);
      return { content, revision };
    }
    const found = yield* readAnyDocument(member, reference);
    return {
      content: found.content,
      revision: "revisionNumber" in found ? found.revisionNumber : found.revision,
    };
  });
}

export function readTextPage(member: Member, input: typeof TextPageInput.Type) {
  return Effect.gen(function* () {
    const { kind, reference, revision, offset = 0 } = input;
    if (kind === "document") {
      if (offset && revision === undefined)
        return yield* Effect.fail(
          problem(400, "Use the document revision returned on the first page."),
        );
      const text = yield* documentText(member, reference, revision);
      const bytes = new TextEncoder().encode(text.content);
      if (offset > bytes.length)
        return yield* Effect.fail(problem(400, "The offset is beyond the end of the text."));
      return yield* textPage(
        bytes.subarray(offset, offset + pageBytes + 1),
        bytes.length,
        offset,
        text.revision,
      );
    }
    if (revision !== undefined)
      return yield* Effect.fail(problem(400, "Only documents take a revision."));
    if (kind === "attachment" && !isUuid(reference))
      return yield* Effect.fail(problem(400, "Use an attachment media UUID."));
    const range = yield* mediaTextRange(member, reference, kind, offset, pageBytes + 1);
    return yield* filePage(range, offset);
  });
}
