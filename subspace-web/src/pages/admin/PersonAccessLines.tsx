import { useMemo } from "react";

import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import {
  useMemberChange,
  useRosterRefresh,
} from "@/integrations/admin/mutations.ts";
import { useRosters } from "@/integrations/admin/queries.ts";
import {
  buildInitiativeIndex,
  describeRosterChange,
  describeRosterReadProblem,
  membershipRoles,
  ownedAbove,
  planRoleChange,
  replacedRole,
  roleLabels,
  rosterWriteProblem,
} from "./roster.ts";
import { toApiError } from "@/lib/api/errors.ts";

import { RoleSelect } from "./RoleSelect.tsx";

import type {
  AdminInitiative,
  InitiativeName,
  MembershipRole,
  Roster,
} from "@/integrations/admin/types.ts";
import type { RolePanel } from "./RoleSelect.tsx";
import type {
  AncestorRoster,
  InheritedRole,
  InitiativeIndex,
  InitiativeNode,
} from "./roster.ts";

export interface AccessPerson {
  readonly id: string;
  readonly displayName: string;
}

/** How one initiative reads for the person, once its rosters are read. */
type LineState =
  | { readonly kind: "loading" }
  | { readonly kind: "failed"; readonly reason: string }
  | {
      readonly kind: "owner";
      readonly from: InitiativeName | null;
      readonly ignored: MembershipRole | null;
    }
  | {
      readonly kind: "choose";
      readonly roster: Roster;
      readonly direct: MembershipRole | null;
      readonly inherited: InheritedRole | null;
    };

interface RosterRead {
  readonly data: Roster | undefined;
  readonly error: unknown;
}

function lineState(
  initiative: AdminInitiative,
  index: InitiativeIndex<AdminInitiative>,
  reads: ReadonlyMap<string, RosterRead>,
  userId: string,
): LineState {
  const chain = index.chainOf(initiative.id);
  const roster = reads.get(initiative.id)?.data;

  if (
    roster === undefined ||
    chain.some((item) => reads.get(item.id)?.data === undefined)
  ) {
    const failed = chain
      .map((item) => reads.get(item.id))
      .find(
        (read) =>
          read !== undefined &&
          read.data === undefined &&
          read.error !== null &&
          read.error !== undefined,
      );

    return failed === undefined
      ? { kind: "loading" }
      : {
          kind: "failed",
          reason: describeRosterReadProblem(toApiError(failed.error)),
        };
  }

  const ancestors: AncestorRoster[] = chain.slice(1).flatMap((item) => {
    const above = reads.get(item.id)?.data;

    return above === undefined ? [] : [{ initiative: item, roster: above }];
  });

  const direct =
    roster.members.find((member) => member.userId === userId)?.role ?? null;

  const ownerAbove = ownedAbove(userId, ancestors);

  if (roster.ownerId === userId || ownerAbove !== null)
    return {
      kind: "owner",
      from: roster.ownerId === userId ? null : ownerAbove,
      ignored: direct,
    };

  return {
    kind: "choose",
    roster,
    direct,
    inherited: replacedRole(userId, ancestors),
  };
}

function inheritedLabel(inherited: InheritedRole) {
  return `${roleLabels[inherited.role]} from ${inherited.from.name}`;
}

export interface PersonAccessLinesProps {
  readonly person: AccessPerson;
  readonly initiatives: readonly AdminInitiative[];
  readonly panel: RolePanel;
}

/**
 * One person's line for every initiative, sub-initiatives nested under
 * their parent. The rosters are read when it mounts (the drawer opens).
 */
export function PersonAccessLines({
  person,
  initiatives,
  panel,
}: PersonAccessLinesProps) {
  const initiativeIndex = useMemo(
    () => buildInitiativeIndex(initiatives),
    [initiatives],
  );

  const { tree, order: ordered } = initiativeIndex;
  const queries = useRosters(ordered.map((item) => item.id));
  const change = useMemberChange();
  const refreshRoster = useRosterRefresh();

  const reads = new Map(
    ordered.map((item, index) => {
      const query = queries[index];

      return [item.id, { data: query?.data, error: query?.error }] as const;
    }),
  );

  async function choose(
    initiative: AdminInitiative,
    state: Extract<LineState, { kind: "choose" }>,
    value: string,
  ) {
    const role = membershipRoles.find((item) => item === value) ?? null;
    const plan = planRoleChange(state.roster, person.id, role);

    if (plan.kind === "none" || plan.kind === "owner") return null;

    try {
      await change.mutateAsync({
        initiativeId: initiative.id,
        userId: person.id,
        role,
        version: state.roster.version,
      });
      panel.onSaved(
        describeRosterChange(
          person.displayName,
          initiative.name,
          plan,
          state.inherited,
        ),
      );

      return null;
    } catch (error) {
      // Read it again so the line shows what is saved, with the reason.
      refreshRoster(initiative.id);

      return rosterWriteProblem(toApiError(error));
    }
  }

  function line(initiative: AdminInitiative) {
    const state = lineState(initiative, initiativeIndex, reads, person.id);
    const selectId = `role-${initiative.id}`;
    const describedBy = `replaces-${initiative.id}`;

    return (
      <div className="grid grid-cols-1 items-center gap-x-3 gap-y-1.5 border-t border-line py-3 min-[481px]:grid-cols-[minmax(0,1fr)_220px]">
        {state.kind === "choose" ? (
          <>
            <label htmlFor={selectId} className="font-semibold">
              {initiative.name}
            </label>
            <RoleSelect
              id={selectId}
              subject={`${person.displayName}’s role in ${initiative.name}`}
              value={state.direct ?? ""}
              aria-describedby={
                state.direct !== null && state.inherited !== null
                  ? describedBy
                  : undefined
              }
              onSave={async (value) => choose(initiative, state, value)}
              panel={panel}
            >
              <option value="">
                {state.inherited === null
                  ? "No access"
                  : inheritedLabel(state.inherited)}
              </option>
              {membershipRoles.map((role) => (
                <option key={role} value={role}>
                  {roleLabels[role]}
                </option>
              ))}
            </RoleSelect>
            {state.direct !== null && state.inherited !== null ? (
              <p
                id={describedBy}
                className="col-span-full text-xs text-muted-foreground"
              >
                Set here. Replaces {inheritedLabel(state.inherited)}.
              </p>
            ) : null}
          </>
        ) : (
          <>
            <span className="font-semibold">{initiative.name}</span>
            {state.kind === "owner" ? (
              <>
                <span>Contributor</span>
                <p className="col-span-full text-xs text-muted-foreground">
                  {state.from === null
                    ? "As its owner."
                    : `As owner of ${state.from.name}.`}{" "}
                  Can’t be changed here.
                  {state.ignored === null
                    ? null
                    : ` ${roleLabels[state.ignored]} set here doesn’t apply.`}
                </p>
              </>
            ) : null}
            {state.kind === "failed" ? (
              <>
                <span className="text-muted-foreground">Not loaded</span>
                <p role="alert" className="col-span-full text-xs text-danger">
                  {state.reason}
                </p>
              </>
            ) : null}
            {state.kind === "loading" ? (
              <Skeleton variant="text" count={1} label="Loading" />
            ) : null}
          </>
        )}
      </div>
    );
  }

  function branch(nodes: readonly InitiativeNode<AdminInitiative>[]) {
    return nodes.map((node) => (
      <li key={node.initiative.id}>
        {line(node.initiative)}
        {node.children.length > 0 ? (
          <ul
            aria-label={`Sub-initiatives of ${node.initiative.name}`}
            className="pl-5"
          >
            {branch(node.children)}
          </ul>
        ) : null}
      </li>
    ));
  }

  return (
    <ul
      aria-label="Initiatives"
      className="[&>li:first-child>div]:border-t-0 [&>li:first-child>div]:pt-0"
    >
      {branch(tree)}
    </ul>
  );
}
