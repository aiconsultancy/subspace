import { Effect, Schema } from "effect";
import type { Database } from "./db";
import { recordAudit } from "./audit";
import type { Member } from "./identity";
import { projectReviewRequirements, reviewReasoning } from "./schema";
import { Line } from "./validation";

export const Reasoning = Schema.Literals(reviewReasoning);
export const Model = Line(100).check(Schema.isPattern(/[\p{L}\p{N}]/u));
export const ReviewRequirement = Schema.Struct({
  model: Model,
  reasoning: Schema.NullOr(Reasoning),
});
const Requirements = Schema.Array(ReviewRequirement).check(Schema.isMaxLength(10));
export const ReviewRequirements = Schema.Struct({
  spec: Requirements,
  requirements: Requirements,
  design: Requirements,
  general: Requirements,
});
const InputRows = Schema.Array(
  Schema.Struct({
    model: Model,
    reasoning: Schema.optional(Schema.NullOr(Reasoning)),
  }),
).check(Schema.isMaxLength(10));
export const ReviewRequirementsInput = Schema.Struct({
  spec: Schema.optional(InputRows),
  requirements: Schema.optional(InputRows),
  design: Schema.optional(InputRows),
  general: Schema.optional(InputRows),
});

export function writeReviewRequirements(
  db: (typeof Database)["Service"],
  member: Member,
  projectId: string,
  version: number,
  input: typeof ReviewRequirementsInput.Type,
) {
  return Effect.gen(function* () {
    const kinds: typeof projectReviewRequirements.$inferSelect.kinds = {
      spec: [],
      requirements: [],
      design: [],
      general: [],
    };
    for (const kind of ["spec", "requirements", "design", "general"] as const)
      kinds[kind] =
        input[kind]?.map(({ model, reasoning }) => ({ model, reasoning: reasoning ?? null })) ?? [];
    yield* db
      .insert(projectReviewRequirements)
      .values({ organisationId: member.organisationId, projectId, kinds })
      .onConflictDoUpdate({
        target: [projectReviewRequirements.organisationId, projectReviewRequirements.projectId],
        set: { kinds },
      });
    yield* recordAudit(db, member, {
      action: "projectReviewRequirementsUpdated",
      projectId,
      entityType: "Project",
      entityId: projectId,
      summary: "Changed project review requirements.",
      changes: { version },
    });
    return kinds;
  });
}
