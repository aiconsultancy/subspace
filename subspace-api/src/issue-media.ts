import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { marked } from "marked";
import { type Database } from "./db";
import { type Member } from "./identity";
import { problem } from "./problems";
import { comments, documentRevisions, issueDocuments, uploads } from "./schema";
import { issueMediaPath, issueMediaQueries, issueMediaRoutes } from "./stores/issue-media/query";
import { isUuid } from "./validation";

type Db = (typeof Database)["Service"];
type Row = typeof uploads.$inferSelect;

export type IssueForMediaRemoval = {
  id: string;
  organisationId: string;
  description: string | null;
  archivedAt: Date | null;
};

const media = issueMediaQueries(
  { uploads, comments, issueDocuments, documentRevisions },
  sql`${uploads.id}::text`,
  (body, target) => sql`position(${target} in lower(${body})) > 0`,
);

export function mediaRemoval(db: Db, issue: IssueForMediaRemoval, ids: readonly string[]) {
  return mediaRemovalWith(issue, ids, (ids) =>
    db
      .select({ id: uploads.id })
      .from(uploads)
      .where(media.linkedUploads(issue, sql`${issue.description}::text`, ids)),
  );
}

export function mediaRemovalWith<E>(
  issue: IssueForMediaRemoval,
  ids: readonly string[],
  linkedMedia: (ids: readonly string[]) => Effect.Effect<readonly { id: string }[], E>,
) {
  return Effect.gen(function* () {
    if (issue.archivedAt) return (_id: string): "archived" => "archived";
    const rows = ids.length ? yield* linkedMedia(ids) : [];
    const linked = new Set(rows.map(({ id }) => id));
    return (id: string): "linked" | "available" => (linked.has(id) ? "linked" : "available");
  });
}

export const mediaUrl = (row: Row) =>
  `${issueMediaPath}${issueMediaRoutes[row.kind === "image" ? "image" : "file"]}${row.id}`;

export function mediaDescriptor(row: Row) {
  return {
    fileName: row.fileName,
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    sha256: row.sha256,
    url: mediaUrl(row),
    mediaId: row.id,
    version: 1,
    kind: row.kind === "image" ? ("image" as const) : ("file" as const),
    expiresAt: null,
    publicFileId: row.id,
  };
}

export function localMedia(
  db: Db,
  member: Member,
  issueId: string,
  body?: string | null,
  lock = false,
) {
  return localMediaWith(
    (ids) => {
      const select = db
        .select()
        .from(uploads)
        .where(media.readyUploads(member.organisationId, issueId, ids))
        .orderBy(uploads.id);
      return lock ? select.for("share") : select;
    },
    body,
    lock,
  );
}

export function localMediaWith<E>(
  readReadyUploads: (ids: readonly string[]) => Effect.Effect<readonly Row[], E>,
  body?: string | null,
  strict = false,
) {
  return Effect.gen(function* () {
    if (!body) return [];
    // Match only the API's managed paths. Absolute external URLs and other
    // links remain ordinary Markdown and are never fetched by this service.
    const found = [
      ...body.matchAll(
        /(?:^|[\s(<])\/api\/v1\/issues\/(media|attachments)\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?=[)\s>]|$)/giu,
      ),
    ].map((match) => ({
      id: match[2]!.toLowerCase(),
      kind: match[1]?.toLowerCase() === "media" ? "image" : "file",
    }));
    marked.walkTokens(marked.lexer(body), (token) => {
      if (
        (token.type !== "image" && token.type !== "link") ||
        !token.href.startsWith("nett-media:")
      )
        return;
      const id = token.href.slice("nett-media:".length);
      if (isUuid(id))
        found.push({ id: id.toLowerCase(), kind: token.type === "image" ? "image" : "" });
    });
    if (!found.length) return [];
    const ids = [...new Set(found.map(({ id }) => id))];
    if (ids.length > 100)
      return yield* Effect.fail(problem(400, "Use at most 100 managed files per message."));
    const rows = yield* readReadyUploads(ids);
    const byId = new Map(rows.map((row) => [row.id, row]));
    const descriptors = found.flatMap((match) => {
      const row = byId.get(match.id);
      if (!row || (match.kind && row.kind !== match.kind)) return [];
      return [mediaDescriptor(row)];
    });
    if (strict && descriptors.length !== found.length) {
      return yield* Effect.fail(
        problem(400, "A referenced file does not belong to this issue or is unavailable."),
      );
    }
    return [...new Map(descriptors.map((media) => [media.mediaId, media])).values()];
  });
}
