import { useState } from "react";

import { NativeSelect } from "@/components/ui/input.tsx";
import {
  useDesignProposals,
  useDesigns,
} from "@/integrations/issues/queries.ts";
import { isApiError, unlessGone } from "@/lib/api/errors.ts";

import { Callout } from "./Callout.tsx";
import { DesignRound } from "./DesignRound.tsx";
import { DesignWarning } from "./DesignWarning.tsx";
import { Panel } from "./Panel.tsx";
import { RefreshNotice } from "./RefreshNotice.tsx";

import type { ApprovalTarget } from "@/integrations/decisions/types.ts";

type DesignScreenshotsProps = { readonly issueId: string } & (
  | {
      readonly mode: "issue";
      readonly issueKey: string;
      readonly approval?: never;
    }
  | {
      readonly mode: "decision";
      readonly issueKey?: never;
      readonly approval?:
        | { readonly target: ApprovalTarget; readonly pending: boolean }
        | undefined;
    }
);

interface Selection {
  readonly id: string;
  readonly revision: number | null;
}

function useDesignChoices(issueId: string) {
  const designs = useDesigns(issueId);

  const designList = isApiError(designs.error, "issueNotFound")
    ? undefined
    : unlessGone(designs.data, designs.error);

  const choices = (designList?.items ?? [])
    .filter((item) => item.issueId === issueId && item.type === "design")
    .toSorted(
      (a, b) =>
        Number(a.archived) - Number(b.archived) ||
        Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
    );

  return { designs, designList, choices };
}

function usePendingApprovals(issueId: string, enabled: boolean) {
  const { data, isError } = useDesignProposals(issueId, enabled);

  if (!enabled) return { approvals: undefined, incomplete: false };

  // A check that fails, even with a refusal, says nothing about one proposal, so
  // the last good warnings stay. An access reset is what forgets them.
  return {
    approvals: data?.approvals,
    incomplete: isError || data?.incomplete === true,
  };
}

/** Design approvals pin a revision. Other views start on the latest active design. */
export function DesignScreenshots({
  issueId,
  issueKey,
  mode,
  approval,
}: DesignScreenshotsProps) {
  const [picked, setPicked] = useState<Selection | null>(null);

  const target = approval?.target;
  const wanted = target?.documentId ?? picked?.id;
  const revision = target?.documentRevision ?? picked?.revision;

  const { designs, designList, choices } = useDesignChoices(issueId);

  const { approvals, incomplete } = usePendingApprovals(
    issueId,
    mode === "issue" && choices.length > 0,
  );

  // Without a selection, hide the gallery when designs are absent or unavailable.
  if (!wanted && !designList?.more && choices.length === 0) return null;

  // Never substitute another design for a pin or an explicit selection.
  const design =
    wanted === undefined
      ? choices[0]
      : choices.find((item) => item.id === wanted);

  const showPicker = !target && choices.some((item) => item.id !== design?.id);

  return (
    <Panel title="Design screenshots">
      <RefreshNotice
        failed={designList !== undefined && designs.isRefetchError}
      />
      {designList?.more ? (
        <Callout tone="warning">Only some designs could be listed.</Callout>
      ) : null}
      {approval ? (
        <DesignWarning
          designs={choices}
          target={approval.target}
          pending={approval.pending}
        />
      ) : null}
      {incomplete ? (
        <Callout tone="warning">
          Some design approvals could not be checked.
        </Callout>
      ) : null}
      {approvals?.map(({ identifier, target: proposal }) => (
        <DesignWarning
          key={identifier}
          designs={choices}
          target={proposal}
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
