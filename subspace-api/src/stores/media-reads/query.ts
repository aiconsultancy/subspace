import { and, eq, inArray } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import type { InitiativePolicy } from "../initiative-access/policy";
import { visibleProjectFilter } from "../initiative-access/query";
import { projectIdScope } from "../project-lookup/query";
import { attachmentKinds, uploadRowFilter } from "../uploads/query";
import type { MediaFilter, ProjectMediaFilter } from "./contract";

type Uploads = typeof postgres.uploads | typeof sqlite.uploads;

type Users = typeof postgres.users | typeof sqlite.users;

export const mediaProjectVisibilityFilter = (
  projects: typeof postgres.projects | typeof sqlite.projects,
  organisationId: string,
  projectId: string,
  policy: InitiativePolicy,
) =>
  and(
    projectIdScope(projects, organisationId, projectId),
    visibleProjectFilter(policy, projects.id, projects.initiativeId),
  );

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
    // "all" is an issue's images and files. Evidence screenshots are never attachments.
    kind === "all" ? inArray(uploads.kind, attachmentKinds) : eq(uploads.kind, kind),
    eq(uploads.state, state),
  );

/** A project's own ready files. An issue's files in the project are never among them. */
export const projectMediaFilter = (
  uploads: Uploads,
  organisationId: string,
  projectId: string,
  { uploadedById }: ProjectMediaFilter,
) =>
  and(
    eq(uploads.organisationId, organisationId),
    eq(uploads.projectId, projectId),
    eq(uploads.kind, "project"),
    eq(uploads.state, "ready"),
    uploadedById === undefined ? undefined : eq(uploads.uploadedById, uploadedById),
  );

/** One ready project file by its ID, whichever project owns it. */
export const projectFileFilter = (uploads: Uploads, organisationId: string, id: string) =>
  and(
    uploadRowFilter(uploads, { organisationId, id, kind: "project" }),
    eq(uploads.state, "ready"),
  );

export const readyMediaFilter = (
  uploads: Uploads,
  organisationId: string,
  id: string,
  kind?: "image" | "file",
) =>
  and(
    uploadRowFilter(uploads, { organisationId, id, kind }),
    kind === undefined ? inArray(uploads.kind, attachmentKinds) : undefined,
    eq(uploads.state, "ready"),
  );
