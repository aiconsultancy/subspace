import { NativeSelect } from "@/components/ui/native-select.tsx";
import { useState } from "react";

import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import {
  useMemberChange,
  useRosterReset,
} from "@/integrations/admin/mutations.ts";
import { useRosters } from "@/integrations/admin/queries.ts";
import {
  describeRosterChange,
  describeRosterReadProblem,
  initiativeChain,
  initiativeTree,
  membershipRoles,
  ownedAbove,
  planRoleChange,
  replacedRole,
  roleLabels,
  treeOrder,
} from "@/integrations/admin/roster.ts";
import { toApiError } from "@/lib/api/errors.ts";

import { rosterWriteProblem } from "./roster-problem.ts";

import type { AdminInitiative } from "@/integrations/admin/api.ts";
import type {
  AncestorRoster,
  InheritedRole,
  InitiativeName,
  InitiativeNode,
  Roster,
} from "@/integrations/admin/roster.ts";
import type { MembershipRole } from "@/integrations/admin/types.ts";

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
  initiatives: readonly AdminInitiative[],
  reads: ReadonlyMap<string, RosterRead>,
  userId: string,
): LineState {
  const chain = initiativeChain(initiative.id, initiatives);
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

function without(record: Readonly<Record<string, string>>, key: string) {
  return Object.fromEntries(
    Object.entries(record).filter(([name]) => name !== key),
  );
}

function inheritedLabel(inherited: InheritedRole) {
  return `${roleLabels[inherited.role]} from ${inherited.from.name}`;
}

export interface PersonAccessLinesProps {
  readonly person: AccessPerson;
  readonly initiatives: readonly AdminInitiative[];
  readonly onSaving: () => void;
  readonly onSaved: (message: string) => void;
}

/**
 * One person's line for every initiative, sub-initiatives nested under
 * their parent. The rosters are read when it mounts (the drawer opens).
 */
export function PersonAccessLines({
  person,
  initiatives,
  onSaving,
  onSaved,
}: PersonAccessLinesProps) {
  const tree = initiativeTree(initiatives);
  const ordered = treeOrder(tree);
  const queries = useRosters(ordered.map((item) => item.id));
  const change = useMemberChange();
  const resetRoster = useRosterReset();
  const [saving, setSaving] = useState<Readonly<Record<string, string>>>({});
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});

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

    if (plan.kind === "none" || plan.kind === "owner") return;

    setSaving((current) => ({ ...current, [initiative.id]: value }));
    setErrors((current) => without(current, initiative.id));
    onSaving();

    try {
      await change.mutateAsync({
        initiativeId: initiative.id,
        userId: person.id,
        role,
        version: state.roster.version,
      });
      onSaved(
        describeRosterChange(
          person.displayName,
          initiative.name,
          plan,
          state.inherited,
        ),
      );
    } catch (error) {
      setErrors((current) => ({
        ...current,
        [initiative.id]: rosterWriteProblem(toApiError(error)),
      }));
      // Read it again so the line shows what is saved, with the reason.
      resetRoster(initiative.id);
    }

    setSaving((current) => without(current, initiative.id));
  }

  function line(initiative: AdminInitiative) {
    const state = lineState(initiative, initiatives, reads, person.id);
    const error = errors[initiative.id];
    const selectId = `role-${initiative.id}`;
    const describedBy = `replaces-${initiative.id}`;

    return (
      <div className="grid grid-cols-1 items-center gap-x-3 gap-y-1.5 border-t border-line py-3 min-[481px]:grid-cols-[minmax(0,1fr)_220px]">
        {state.kind === "choose" ? (
          <>
            <label htmlFor={selectId} className="font-semibold">
              {initiative.name}
            </label>
            <NativeSelect
              id={selectId}
              value={saving[initiative.id] ?? state.direct ?? ""}
              disabled={saving[initiative.id] !== undefined}
              aria-describedby={
                state.direct !== null && state.inherited !== null
                  ? describedBy
                  : undefined
              }
              onChange={(event) => {
                void choose(initiative, state, event.target.value);
              }}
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
            </NativeSelect>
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
        {error === undefined ? null : (
          <p role="alert" className="col-span-full text-xs text-danger">
            {error}
          </p>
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
