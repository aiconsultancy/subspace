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

/** Never substitute the first result for a pinned or previously selected design. */
function resolveDesign<T extends { readonly id: string }>(
  choices: readonly T[],
  target: ApprovalTarget | undefined,
  picked: string | null,
) {
  const wanted = target?.documentId ?? picked;

  const design =
    wanted === null ? choices[0] : choices.find((item) => item.id === wanted);

  return {
    design,
    showPicker: !target && choices.some((item) => item.id !== design?.id),
  };
}

/** A decision pins the document by ID. An issue starts on the most recently updated active design. */
export function DesignScreenshots({
  issueId,
  issueKey,
  target,
}: DesignScreenshotsProps) {
  const designs = useDesigns(issueId);
  const [picked, setPicked] = useState<string | null>(null);
  const data = unlessGone(designs.data, designs.error);

  if (designs.isPending && !target) return null;

  const choices = (data?.items ?? [])
    .filter((item) => item.issueId === issueId && item.type === "design")
    .toSorted(
      (a, b) =>
        Number(a.archived) - Number(b.archived) ||
        b.updatedAt.localeCompare(a.updatedAt),
    );

  if (!target && !picked && data && !data.more && choices.length === 0)
    return null;

  const { design, showPicker } = resolveDesign(choices, target, picked);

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
            setPicked(event.target.value);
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
          pinned={target?.documentRevision ?? null}
          onPick={setPicked}
        />
      ) : null}
      {!design && designs.isPending ? <p>Loading design…</p> : null}
      {!design && !designs.isPending ? (
        <Callout tone="warning">
          {target
            ? `The design for revision ${String(target.documentRevision)} is unavailable.`
            : "The design could not be read."}
        </Callout>
      ) : null}
    </Panel>
  );
}
