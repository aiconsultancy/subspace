import { and, eq, inArray } from "drizzle-orm";
import { Effect, Schema } from "effect";
import type { Database } from "./db";
import type { Member } from "./identity";
import { problem } from "./problems";
import { projectDocumentTypes } from "./schema";
import { isUuid, Uuid } from "./validation";

export const DocumentApprovalType = Schema.Union([
  Schema.Literals(["design", "spec", "requirements", "general"]),
  Uuid,
]);

export const HumanApprovalApprovers = Schema.Record(Schema.String, Uuid);

export const RequiredHumanApprovalTypes = Schema.Array(DocumentApprovalType).check(
  Schema.makeFilter(
    (types) => new Set(types.map((type) => type.toLowerCase())).size === types.length,
    {
      expected: "distinct document types",
    },
  ),
);

export function validateHumanApprovalTypes(
  db: (typeof Database)["Service"],
  member: Member,
  input: readonly string[],
  previous: readonly string[] = [],
) {
  return validateHumanApprovalTypesWith(
    (ids) =>
      db
        .select({ id: projectDocumentTypes.id })
        .from(projectDocumentTypes)
        .where(
          and(
            eq(projectDocumentTypes.organisationId, member.organisationId),
            eq(projectDocumentTypes.isActive, true),
            inArray(projectDocumentTypes.id, ids),
          ),
        ),
    input,
    previous,
  );
}

export function validateHumanApprovalTypesWith<E>(
  readActive: (ids: string[]) => Effect.Effect<readonly { id: string }[], E>,
  input: readonly string[],
  previous: readonly string[] = [],
) {
  return Effect.gen(function* () {
    const types = input.map((type) => type.toLowerCase()).sort();
    const additions = types.filter((type) => isUuid(type) && !previous.includes(type));
    if (additions.length) {
      const active = yield* readActive(additions);
      if (active.length !== additions.length)
        return yield* Effect.fail(
          problem(400, "Choose active document types in this organisation."),
        );
    }
    return types;
  });
}

export function approvalType(document: { type: string; documentTypeId: string | null }) {
  return document.documentTypeId ?? document.type;
}
