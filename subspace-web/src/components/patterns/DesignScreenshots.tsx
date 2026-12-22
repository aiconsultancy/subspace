import { useState } from "react";

import { NativeSelect } from "@/components/ui/input.tsx";
import { useDesigns } from "@/integrations/issues/queries.ts";
import { unlessGone } from "@/lib/api/errors.ts";

import { Callout } from "./Callout.tsx";
import { DesignRound } from "./DesignRound.tsx";
import { Panel } from "./Panel.tsx";
import { RefreshNotice } from "./RefreshNotice.tsx";

import type { ApprovalTarget } from "@/integrations/decisions/types.ts";

interface DesignScreenshotsProps {
  readonly issueId: string;
  readonly issueKey?: string;
  readonly target?: ApprovalTarget;
}

interface Selection {
  readonly id: string;
  readonly revision: number | null;
}

/** A decision pins the document by ID. An issue starts on the most recently updated active design. */
export function DesignScreenshots({
  issueId,
  issueKey,
  target,
}: DesignScreenshotsProps) {
  const designs = useDesigns(issueId);
  const [picked, setPicked] = useState<Selection | null>(null);
  const data = unlessGone(designs.data, designs.error);

  const wanted = target?.documentId ?? picked?.id;
  const revision = target?.documentRevision ?? picked?.revision;

  const choices = (data?.items ?? [])
    .filter((item) => item.issueId === issueId && item.type === "design")
    .toSorted(
      (a, b) =>
        Number(a.archived) - Number(b.archived) ||
        b.updatedAt.localeCompare(a.updatedAt),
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
