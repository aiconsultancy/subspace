/** Identity types, picked from the generated API schema. */
import type { components, operations } from "@/lib/api/generated/schema.d.ts";

/** The capability for reading and moving archived issue threads. */
export const issueThreadArchiveFeature = "issueThreadArchive";

/** `GET /api/v1/me`. */
export type Me =
  operations["identity.me"]["responses"][200]["content"]["application/json"];

/** One entry of `GET /api/v1/me/initiatives`. */
export type MemberInitiative = components["schemas"]["MemberInitiative"];

/** What the signed-in person may do in one initiative. */
export type InitiativeAccess = NonNullable<MemberInitiative["access"]>;

export type InitiativeRole = NonNullable<InitiativeAccess["role"]>;
