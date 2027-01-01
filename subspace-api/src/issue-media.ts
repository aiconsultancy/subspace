import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { marked } from "marked";
import { type Database } from "./db";
import { postgresReferenceIds } from "./db/reference-ids";
import { type Member } from "./identity";
import { problem } from "./problems";
import { comments, documentRevisions, documents, uploads } from "./schema";
import {
  issueMediaPath,
  issueMediaQueries,
  issueMediaRoutes,
  issueMediaReferencePrefix,
  legacyIssueMediaReferencePrefix,
} from "./stores/issue-media/query";
import { isUuid } from "./validation";

type Db = (typeof Database)["Service"];
type Row = typeof uploads.$inferSelect;

export type IssueForMediaRemoval = {
  id: string;
  organisationId: string;
  description: string | null;
  archivedAt: Date | null;
  projectArchived?: boolean;
};

const media = issueMediaQueries(
  { uploads, comments, documents, documentRevisions },
  sql`${uploads.id}::text`,
  (body, target) => sql`position(${target} in lower(${body})) > 0`,
  postgresReferenceIds,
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
    if (issue.archivedAt || issue.projectArchived) return (_id: string): "archived" => "archived";
    const rows = ids.length ? yield* linkedMedia(ids) : [];
    const linked = new Set(rows.map(({ id }) => id));
    return (id: string): "linked" | "available" => (linked.has(id) ? "linked" : "available");
  });
}

export const mediaUrl = (row: Row) =>
  `${issueMediaPath}${issueMediaRoutes[row.kind === "image" ? "image" : "file"]}${row.id}`;

const mediaReferencePrefixes = [issueMediaReferencePrefix, legacyIssueMediaReferencePrefix];
const imageReferencePrefixes = [
  ...mediaReferencePrefixes,
  `${issueMediaPath}${issueMediaRoutes.image}`,
];

export const issueMediaReference = (id: string) => `${issueMediaReferencePrefix}${id}`;

/** Find the ID in an image reference, including legacy Markdown and API paths. */
export function issueImageId(href: string) {
  const prefix = imageReferencePrefixes.find((prefix) => href.startsWith(prefix));
  if (!prefix) return null;
  const id = href.slice(prefix.length);
  return isUuid(id) && id === id.toLowerCase() ? id : null;
}

export function mediaDescriptor(row: Row) {
  return {
    fileName: row.fileName,
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    sha256: row.sha256,
    url: mediaUrl(row),
    mediaId: row.id,
    ...(row.relayedCrew && { relayedCrew: row.relayedCrew }),
    markdownReference: issueMediaReference(row.id),
    version: 1,
    kind: row.kind === "image" ? ("image" as const) : ("file" as const),
    expiresAt: null,
    publicFileId: row.id,
  };
}

/** The managed files each body of one issue links to, in the order of the bodies. */
export function localMediaByBody(
  db: Db,
  member: Member,
  issueId: string,
  bodies: readonly (string | null | undefined)[],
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
    bodies,
    lock,
  );
}

export const localMedia = (
  db: Db,
  member: Member,
  issueId: string,
  body?: string | null,
  lock = false,
) => Effect.map(localMediaByBody(db, member, issueId, [body], lock), ([files]) => files!);

/** The managed files a body names, in order and with repeats. */
function managedFiles(body: string | null | undefined) {
  if (!body) return [];
  // Retain support for existing API paths. Tags are parsed only as Markdown destinations.
  const found = [
    ...body.matchAll(
      /(?:^|[\s(<])\/api\/v1\/issues\/(media|attachments)\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?=[)\s>]|$)/giu,
    ),
  ].map((match) => ({
    id: match[2]!.toLowerCase(),
    kind: match[1]?.toLowerCase() === "media" ? "image" : "",
  }));
  marked.walkTokens(marked.lexer(body), (token) => {
    if (token.type !== "image" && token.type !== "link") return;
    const prefix = mediaReferencePrefixes.find((prefix) => token.href.startsWith(prefix));
    if (!prefix) return;
    const id = token.href.slice(prefix.length);
    const canonical = id.toLowerCase();
    if (isUuid(id) && (prefix !== issueMediaReferencePrefix || id === canonical)) {
      found.push({ id: canonical, kind: token.type === "image" ? "image" : "" });
    }
  });
  return found;
}

/** Reads the uploads of every body at once, so a page of comments costs one statement. */
export function localMediaWith<E>(
  readReadyUploads: (ids: readonly string[]) => Effect.Effect<readonly Row[], E>,
  bodies: readonly (string | null | undefined)[],
  strict = false,
) {
  return Effect.gen(function* () {
    const linked = bodies.map(managedFiles);
    if (linked.some((found) => new Set(found.map(({ id }) => id)).size > 100))
      return yield* Effect.fail(problem(400, "Use at most 100 managed files per message."));
    const ids = [...new Set(linked.flat().map(({ id }) => id))];
    const rows = ids.length ? yield* readReadyUploads(ids) : [];
    const byId = new Map(rows.map((row) => [row.id, row]));
    const files = linked.map((found) =>
      found.flatMap((match) => {
        const row = byId.get(match.id);
        return row && (!match.kind || row.kind === match.kind) ? [mediaDescriptor(row)] : [];
      }),
    );
    if (strict && files.some((descriptors, index) => descriptors.length !== linked[index]!.length))
      return yield* Effect.fail(
        problem(400, "A referenced file does not belong to this issue or is unavailable."),
      );
    return files.map((descriptors) => [
      ...new Map(descriptors.map((media) => [media.mediaId, media])).values(),
    ]);
  });
}
