import { useState } from "react";

import { NativeSelect } from "@/components/ui/input.tsx";
import {
  useDesignProposals,
  useDesigns,
} from "@/integrations/issues/queries.ts";
import { isApiError, unlessGone } from "@/lib/api/errors.ts";

import { Callout } from "./Callout.tsx";
import { DesignWarning } from "./DesignWarning.tsx";
import { DesignRound } from "./DesignRound.tsx";
import { Panel } from "./Panel.tsx";
import { RefreshNotice } from "./RefreshNotice.tsx";

import type { ApprovalTarget } from "@/integrations/decisions/types.ts";

interface DesignScreenshotsProps {
  readonly issueId: string;
  readonly issueKey?: string;
  readonly target?: ApprovalTarget | undefined;
  readonly pending?: boolean;
}

interface Selection {
  readonly id: string;
  readonly revision: number | null;
}

function useDesignContext(issueId: string, onIssue: boolean) {
  const designs = useDesigns(issueId);

  const data = isApiError(designs.error, "issueNotFound")
    ? undefined
    : unlessGone(designs.data, designs.error);

  const choices = (data?.items ?? [])
    .filter((item) => item.issueId === issueId && item.type === "design")
    .toSorted(
      (a, b) =>
        Number(a.archived) - Number(b.archived) ||
        Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
    );

  // Only an issue checks for other pending decisions. A decision knows its own pin.
  const checkApprovals = onIssue && choices.length > 0;
  const proposals = useDesignProposals(issueId, checkApprovals);

  const dataForIssue =
    checkApprovals && !isApiError(proposals.error, "issueNotFound")
      ? unlessGone(proposals.data, proposals.error)
      : undefined;

  const incomplete =
    checkApprovals && (proposals.isError || dataForIssue?.incomplete);

  return {
    designs,
    data,
    choices,
    incomplete,
    approvals: dataForIssue?.approvals,
  };
}

/** Design approvals pin a revision. Other views start on the latest active design. */
export function DesignScreenshots({
  issueId,
  issueKey,
  target,
  pending = false,
}: DesignScreenshotsProps) {
  const [picked, setPicked] = useState<Selection | null>(null);

  const wanted = target?.documentId ?? picked?.id;
  const revision = target?.documentRevision ?? picked?.revision;

  const { designs, data, choices, incomplete, approvals } = useDesignContext(
    issueId,
    issueKey !== undefined,
  );

  // Without a selection, hide the gallery when designs are absent or unavailable.
  if (!wanted && !data?.more && choices.length === 0) return null;

  // Never substitute another design for a pin or an explicit selection.
  const design =
    wanted === undefined
      ? choices[0]
      : choices.find((item) => item.id === wanted);

  const showPicker = !target && choices.some((item) => item.id !== design?.id);

  return (
    <Panel title="Design screenshots">
      <RefreshNotice failed={data !== undefined && designs.isRefetchError} />
      {data?.more ? (
        <Callout tone="warning">Only some designs could be listed.</Callout>
      ) : null}
      {target ? (
        <DesignWarning designs={choices} target={target} pending={pending} />
      ) : null}
      {incomplete ? (
        <Callout tone="warning">
          Some design approvals could not be checked.
        </Callout>
      ) : null}
      {approvals?.map(({ identifier, target: approval }) => (
        <DesignWarning
          key={identifier}
          designs={choices}
          target={approval}
          pending
          decision={identifier}
        />
      ))}
      {showPicker ? (
        <NativeSelect
          aria-label="Design document"
          value={design?.id ?? ""}
          onChange={(event) => {
            setPicked({ id: event.target.value, revision: null });
          }}
        >
          {design ? null : (
            <option value="" disabled>
              Design unavailable
            </option>
          )}
          {choices.map((item) => (
            <option key={item.id} value={item.id}>
              {item.reference} · {item.title}
              {item.archived ? " (archived)" : ""}
            </option>
          ))}
        </NativeSelect>
      ) : null}
      {design ? (
        <DesignRound
          key={design.id}
          design={design}
          issueKey={issueKey ?? issueId}
          revision={revision ?? design.revision}
          onPick={
            target
              ? undefined
              : (number) => {
                  setPicked({ id: design.id, revision: number });
                }
          }
        />
      ) : null}
      {!design && designs.isPending ? <p>Loading design…</p> : null}
      {!design && !designs.isPending ? (
        <Callout tone="warning">
          {revision
            ? `The design for revision ${String(revision)} is unavailable.`
            : "The design could not be read."}
        </Callout>
      ) : null}
    </Panel>
  );
}
