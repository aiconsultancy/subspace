import { and, eq, inArray } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import { uploadRowFilter } from "../uploads/query";
import type { MediaFilter } from "./contract";

type Uploads = typeof postgres.uploads | typeof sqlite.uploads;
type Users = typeof postgres.users | typeof sqlite.users;

export const uploaderJoin = (uploads: Uploads, users: Users) =>
  and(eq(users.organisationId, uploads.organisationId), eq(users.id, uploads.uploadedById));

export const issueMediaFilter = (
  uploads: Uploads,
  organisationId: string,
  issueId: string,
  { kind, state }: MediaFilter,
) =>
  and(
    eq(uploads.organisationId, organisationId),
    eq(uploads.issueId, issueId),
    kind === "all" ? undefined : eq(uploads.kind, kind),
    eq(uploads.state, state),
  );

export const readyMediaFilter = (
  uploads: Uploads,
  organisationId: string,
  id: string,
  kind?: "image" | "file",
) =>
  and(
    uploadRowFilter(uploads, { organisationId, id, kind }),
    kind === undefined ? inArray(uploads.kind, ["image", "file"]) : undefined,
    eq(uploads.state, "ready"),
  );
