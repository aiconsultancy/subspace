import { Link } from "@tanstack/react-router";

import { approvalOf } from "@/pages/decisions/answering.ts";
import {
  linkedPrimaryIssue,
  primaryIssueMissing,
} from "@/pages/decisions/lifecycle.ts";
import { DateText, PersonChip, StatusLozenge } from "@/pages/decisions/kit.ts";

import { DecisionLink } from "./DecisionLink.tsx";
import { EvidenceValue } from "./EvidenceValue.tsx";
import { PropertyRow } from "./PropertyRow.tsx";

import type {
  DecisionDetail,
  DecisionMember,
} from "@/integrations/decisions/types.ts";

import { linkClass } from "@/pages/decisions/field-styles.ts";

function chip(person: DecisionMember | null | undefined) {
  return person
    ? {
        name: person.displayName,
        kind: person.kind === "agent" ? ("agent" as const) : ("human" as const),
        former: !person.available,
      }
    : null;
}

const ranks = {
  rearAdmiral: "Rear admiral",
  captain: "Captain",
  crew: "Crew",
} as const;

function agentLine(decision: DecisionDetail) {
  const rank = decision.madeByAgentRank;

  const parts = [
    rank === null ? null : ranks[rank],
    decision.madeByAgentModel,
  ].filter(
    (part): part is string => typeof part === "string" && part.trim() !== "",
  );

  return parts.length === 0 ? undefined : parts.join(" · ");
}

/** The decision's properties, as a definition list. */
export function PropertyList({
  decision,
  lifecycle,
}: {
  readonly decision: DecisionDetail;
  readonly lifecycle: boolean;
}) {
  const proposed = decision.status === "proposed";
  const assigned = decision.requiredApprover ?? decision.assignee ?? null;

  // An answered decision shows an assignee only if it had one.
  const showsAssignee =
    ("assigneeId" in decision &&
      (proposed || (decision.assigneeId ?? null) !== null)) ||
    (decision.requiredApprover ?? null) !== null;

  // Only a proposed, ordinary proposal has a primary issue row.
  const primaryRow = lifecycle && proposed && approvalOf(decision) === null;

  const primary = linkedPrimaryIssue(decision);
  const agent = decision.madeByType === "agent";

  return (
    <dl className="grid grid-cols-[110px_minmax(0,1fr)] gap-x-3 gap-y-2.5 text-[13px]">
      <PropertyRow term="Status">
        <StatusLozenge kind="decision" value={decision.status} />
      </PropertyRow>
      <PropertyRow term={proposed ? "Proposed on" : "Decided on"}>
        <DateText value={decision.decidedOn} />
      </PropertyRow>
      <PropertyRow term="Proposed by">
        <PersonChip
          person={chip(decision.madeBy)}
          emptyLabel="Unknown"
          details={agent ? agentLine(decision) : undefined}
        />
      </PropertyRow>
      <PropertyRow term="Recorded by">
        <PersonChip person={chip(decision.recordedBy)} emptyLabel="Unknown" />
      </PropertyRow>
      {showsAssignee ? (
        <PropertyRow term="Assigned to">
          <PersonChip
            person={chip(assigned)}
            emptyLabel={
              (decision.assigneeId ?? null) === null
                ? "Open to eligible people"
                : "Unavailable"
            }
          />
        </PropertyRow>
      ) : null}
      {primaryRow && primary !== null ? (
        <PropertyRow term="Primary issue">
          <Link
            to="/issues/$issueKey"
            params={{ issueKey: primary.identifier }}
            className={linkClass}
          >
            {primary.identifier}
          </Link>
        </PropertyRow>
      ) : null}
      {primaryRow && primary === null && primaryIssueMissing(decision) ? (
        <PropertyRow term="Primary issue">
          <StatusLozenge
            kind="decision"
            value="noPrimaryIssue"
            label="No primary issue"
            tone="warning"
          />
        </PropertyRow>
      ) : null}
      {decision.evidenceKind || decision.evidenceReference ? (
        <PropertyRow term="Evidence">
          <EvidenceValue decision={decision} />
        </PropertyRow>
      ) : null}
      <PropertyRow term="Project">
        <Link
          to="/projects/$projectKey"
          params={{ projectKey: decision.projectKey }}
          className={linkClass}
        >
          {decision.project.name
            ? `${decision.projectKey} · ${decision.project.name}`
            : decision.projectKey}
        </Link>
      </PropertyRow>
      {decision.tags.length > 0 ? (
        <PropertyRow term="Tags">
          <ul className="flex flex-wrap gap-1.5">
            {decision.tags.map((tag) => (
              <li
                key={tag}
                className="inline-flex items-center gap-1.5 rounded-full border border-line px-2 py-0.5 text-xs"
              >
                <span
                  aria-hidden="true"
                  className="size-1.5 rounded-full bg-muted-foreground"
                />
                {tag}
              </li>
            ))}
          </ul>
        </PropertyRow>
      ) : null}
      <PropertyRow term="Revision">{decision.revisionNumber}</PropertyRow>
      {decision.supersedes ? (
        <PropertyRow term="Replaces">
          <DecisionLink identifier={decision.supersedes.identifier} />
        </PropertyRow>
      ) : null}
      {decision.supersededBy ? (
        <PropertyRow term="Replaced by">
          <DecisionLink identifier={decision.supersededBy.identifier} />
        </PropertyRow>
      ) : null}
    </dl>
  );
}
