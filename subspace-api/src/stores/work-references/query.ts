import { and, type Column, eq, inArray, type SQL, type SQLWrapper } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import type { Member } from "../../identity";
import type { InitiativePolicy } from "../initiative-access/policy";
import type { WorkReferenceStore } from "./contract";

type Select<A> = (where: SQL | undefined) => Effect.Effect<readonly A[], EffectDrizzleQueryError>;

interface ReferenceSource {
  readonly organisationId: Column;
  readonly id: Column;
  readonly projectId: Column;
  readonly select: Select<{ id: string }>;
}

interface WorkReferenceSources {
  readonly projects: ReferenceSource;
  readonly documents: ReferenceSource & { readonly issueId: Column };
  readonly decisions: ReferenceSource;
  readonly states: ReferenceSource;
  readonly cycles: ReferenceSource;
  readonly milestones: ReferenceSource;
  readonly repositories: {
    readonly organisationId: Column;
    readonly repository: Column;
    readonly projectId: Column;
    readonly select: Select<{ name: string; projectId: string }>;
  };
}

type Scope = (
  member: Pick<Member, "organisationId">,
  policy: InitiativePolicy,
) => { readonly projects: SQLWrapper; readonly issues: SQLWrapper };

/** Define the access checks once, with selectors bound to the caller's native read or transaction. */
export function workReferenceStore(
  sources: WorkReferenceSources,
  scope: Scope,
): WorkReferenceStore {
  return {
    visible: (member, policy, request) => {
      const org = member.organisationId;
      const ids = scope(member, policy);
      const visibleIds = (source: ReferenceSource, requested: readonly string[], extra?: SQL) =>
        requested.length
          ? source
              .select(
                and(
                  eq(source.organisationId, org),
                  inArray(source.id, requested),
                  inArray(source.projectId, ids.projects),
                  extra,
                ),
              )
              .pipe(Effect.map((rows) => rows.map(({ id }) => id)))
          : Effect.succeed([]);
      const { documents, repositories } = sources;
      return Effect.all({
        projects: visibleIds(sources.projects, request.projects),
        documents: visibleIds(documents, request.documents, inArray(documents.issueId, ids.issues)),
        decisions: visibleIds(sources.decisions, request.decisions),
        states: visibleIds(sources.states, request.states),
        cycles: visibleIds(sources.cycles, request.cycles),
        milestones: visibleIds(sources.milestones, request.milestones),
        repositories:
          request.repositories.length && request.eventProjects.length
            ? repositories.select(
                and(
                  eq(repositories.organisationId, org),
                  inArray(repositories.repository, [...request.repositories]),
                  inArray(repositories.projectId, request.eventProjects),
                ),
              )
            : Effect.succeed([]),
      });
    },
  };
}
