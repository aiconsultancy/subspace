import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import { problem } from "../../problems";

type Failure = EffectDrizzleQueryError | ReturnType<typeof problem<404>>;
type Query<A> = Effect.Effect<A, Failure>;

export type ApprovalAccessMode = "organisation" | "scoped";
export type ApprovalPerson = { readonly id: string; readonly displayName: string };
export type ApprovalPlacement = {
  readonly archived: boolean;
  readonly ancestorIds: readonly string[];
};
export type ApprovalCandidate = { readonly userId: string; readonly displayName: string };

/** The reads candidate eligibility makes, in the caller's transaction or read snapshot. */
export type ApprovalCandidateReads<P extends ApprovalPerson> = {
  readonly placement: (initiativeId: string) => Query<ApprovalPlacement | undefined>;
  readonly mode: () => Query<ApprovalAccessMode>;
  /** Active human members who own, belong to or stake the initiative branch, in name order. */
  readonly people: (scope: {
    readonly initiativeId: string | null;
    readonly administratorsOnly?: boolean;
    readonly ancestorIds: readonly string[];
    readonly onlyUserId?: string;
  }) => Query<readonly P[]>;
  /** The people with contributor access to the initiative under scoped access. */
  readonly writable: (
    initiativeId: string,
    people: readonly P[],
    projectId?: string,
  ) => Query<ReadonlySet<string>>;
};

export type CachedApprovalCandidateReads<P extends ApprovalPerson> = ApprovalCandidateReads<P> & {
  readonly preloadPlacements: (initiativeIds: readonly string[]) => Query<void>;
};

export function approvalCandidatesWith<P extends ApprovalPerson>(
  reads: ApprovalCandidateReads<P>,
  initiativeId: string | null,
  onlyUserId?: string,
  projectId?: string,
) {
  return Effect.gen(function* () {
    const mode = yield* reads.mode();
    if (!initiativeId) {
      const people = yield* reads.people({
        initiativeId: null,
        ancestorIds: [],
        onlyUserId,
        administratorsOnly: mode === "scoped",
      });
      return people.map(({ id, displayName }): ApprovalCandidate => ({ userId: id, displayName }));
    }
    const placement = yield* reads.placement(initiativeId);
    if (!placement || placement.archived) return [];
    const people = yield* reads.people({
      initiativeId,
      ancestorIds: mode === "scoped" ? placement.ancestorIds : [initiativeId],
      onlyUserId,
    });
    const writable =
      mode === "organisation" ? undefined : yield* reads.writable(initiativeId, people, projectId);
    const eligible = writable ? people.filter(({ id }) => writable.has(id)) : people;
    return eligible.map(({ id, displayName }): ApprovalCandidate => ({ userId: id, displayName }));
  });
}

export function validateApprovalApproversWith<P extends ApprovalPerson>(
  reads: ApprovalCandidateReads<P>,
  initiativeId: string | null,
  input: Readonly<Record<string, string>>,
  enabled: ReadonlySet<string>,
  projectId?: string,
) {
  return Effect.gen(function* () {
    const entries = Object.entries(input).map(
      ([type, id]) => [type.toLowerCase(), id.toLowerCase()] as const,
    );
    if (
      new Set(entries.map(([type]) => type)).size !== entries.length ||
      entries.some(([type]) => !enabled.has(type))
    )
      return yield* Effect.fail(
        problem(400, "Choose approvers for distinct, enabled human approval types."),
      );
    if (entries.length) {
      const candidates = new Set(
        (yield* approvalCandidatesWith(reads, initiativeId, undefined, projectId)).map(
          ({ userId }) => userId,
        ),
      );
      if (entries.some(([, id]) => !candidates.has(id)))
        return yield* Effect.fail(
          problem(400, "Choose an active human who can contribute to the project."),
        );
    }
    return Object.fromEntries(entries);
  });
}
