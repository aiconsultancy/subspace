import { and, eq } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect, Schema } from "effect";
import type { Database } from "./db";
import { recordAudit, type AuditFields } from "./audit";
import type { Member } from "./identity";
import { type CodeReview, projectReviewRequirements, reviewReasoning } from "./schema";
import { Line, Paragraph } from "./validation";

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

export const CodeReviews = Schema.Array(
  Schema.Struct({
    name: Line(60),
    models: Schema.Array(
      Line(100).check(Schema.isPattern(/^(?:opus|sol|[A-Za-z0-9][\w.-]*\/[^\s,]+)$/u)),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(5), Schema.isUnique()),
    instructions: Schema.NullOr(Paragraph(10_000).check(Schema.isPattern(/\S/u))),
  }).check(
    // The command that runs the reviews looks this name up on each person's own computer, so it
    // must never read as a path.
    Schema.makeFilter(({ name, instructions }) =>
      instructions !== null || /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name)
        ? undefined
        : "Name a ready-made review in lower case with hyphens.",
    ),
  ),
).check(
  Schema.isMaxLength(20),
  Schema.makeFilter((reviews) =>
    new Set(reviews.map(({ name }) => name)).size === reviews.length
      ? undefined
      : "Give each review its own name.",
  ),
);

type Db = (typeof Database)["Service"];
export type StoredReviewRequirements = typeof projectReviewRequirements.$inferSelect.kinds;

export const emptyReviewRequirements = (): StoredReviewRequirements => ({
  spec: [],
  requirements: [],
  design: [],
  general: [],
});

export function readReviewRequirements(db: Db, organisationId: string, projectId: string) {
  return Effect.map(
    db
      .select({ kinds: projectReviewRequirements.kinds })
      .from(projectReviewRequirements)
      .where(
        and(
          eq(projectReviewRequirements.organisationId, organisationId),
          eq(projectReviewRequirements.projectId, projectId),
        ),
      ),
    ([row]) => row?.kinds ?? emptyReviewRequirements(),
  );
}

export function writeReviewRequirements(
  db: Db,
  member: Member,
  projectId: string,
  version: number,
  input: typeof ReviewRequirementsInput.Type,
) {
  return writeReviewRequirementsWith(
    (kinds) =>
      db
        .insert(projectReviewRequirements)
        .values({ organisationId: member.organisationId, projectId, kinds })
        .onConflictDoUpdate({
          target: [projectReviewRequirements.organisationId, projectReviewRequirements.projectId],
          set: { kinds },
        }),
    (fields) => recordAudit(db, member, fields),
    projectId,
    version,
    input,
  );
}

export function writeReviewRequirementsWith(
  save: (kinds: StoredReviewRequirements) => Effect.Effect<unknown, EffectDrizzleQueryError>,
  audit: (fields: AuditFields) => Effect.Effect<unknown, EffectDrizzleQueryError>,
  projectId: string,
  version: number,
  input: typeof ReviewRequirementsInput.Type,
) {
  return Effect.gen(function* () {
    const kinds = emptyReviewRequirements();
    for (const kind of ["spec", "requirements", "design", "general"] as const)
      kinds[kind] =
        input[kind]?.map(({ model, reasoning }) => ({ model, reasoning: reasoning ?? null })) ?? [];
    yield* save(kinds);
    yield* audit({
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

export function readCodeReviews(db: Db, organisationId: string, projectId: string) {
  return Effect.map(
    db
      .select({ codeReviews: projectReviewRequirements.codeReviews })
      .from(projectReviewRequirements)
      .where(
        and(
          eq(projectReviewRequirements.organisationId, organisationId),
          eq(projectReviewRequirements.projectId, projectId),
        ),
      ),
    ([row]) => row?.codeReviews ?? [],
  );
}

export function writeCodeReviews(
  db: Db,
  member: Member,
  projectId: string,
  version: number,
  codeReviews: readonly CodeReview[],
) {
  return Effect.andThen(
    db
      .insert(projectReviewRequirements)
      .values({
        organisationId: member.organisationId,
        projectId,
        kinds: emptyReviewRequirements(),
        codeReviews,
      })
      .onConflictDoUpdate({
        target: [projectReviewRequirements.organisationId, projectReviewRequirements.projectId],
        set: { codeReviews },
      }),
    recordAudit(db, member, codeReviewsAudit(projectId, version)),
  );
}

export const codeReviewsAudit = (projectId: string, version: number): AuditFields => ({
  action: "projectCodeReviewsUpdated",
  projectId,
  entityType: "Project",
  entityId: projectId,
  summary: "Changed project code reviews.",
  changes: { version },
});
