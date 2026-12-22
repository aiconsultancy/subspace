import { Link } from "@tanstack/react-router";
import { useState } from "react";

import { NativeSelect } from "@/components/ui/input.tsx";
import { useRevision, useRevisions } from "@/integrations/documents/queries.ts";
import { unlessGone } from "@/lib/api/errors.ts";

import { Callout } from "./Callout.tsx";
import { RefreshNotice } from "./RefreshNotice.tsx";
import { RoundImages } from "./RoundImages.tsx";
import { textLinkClass } from "./classes.ts";

import type { IssueDesign } from "@/integrations/issues/types.ts";

interface DesignRoundProps {
  readonly design: IssueDesign;
  readonly issueKey: string;
  readonly pinned: number | null;
  readonly onPick: (id: string) => void;
}

/** Read one snapshot, even for the current round. Never replace a missing snapshot with today's design. */
export function DesignRound({
  design,
  issueKey,
  pinned,
  onPick,
}: DesignRoundProps) {
  const [picked, setPicked] = useState<number | null>(null);
  const revision = pinned ?? picked ?? design.revision;
  const history = useRevisions(design.id, pinned === null);
  const versions = unlessGone(history.data, history.error);
  const snapshot = useRevision(design.id, revision);
  const record = unlessGone(snapshot.data, snapshot.error);

  const options = [
    ...new Set([
      design.revision,
      revision,
      ...(versions ?? []).map((item) => item.number),
    ]),
  ].toSorted((a, b) => b - a);

  const valid = record?.number === revision;

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Link
          to="/documents/$reference"
          params={{ reference: design.reference }}
          search={{ revision }}
          className={textLinkClass}
        >
          {design.reference} · Revision {revision}
        </Link>
        {pinned === null ? (
          <NativeSelect
            aria-label="Design round"
            value={revision}
            onChange={(event) => {
              onPick(design.id);
              setPicked(Number(event.target.value));
            }}
          >
            {options.map((number) => (
              <option key={number} value={number}>
                Revision {number}
                {number === design.revision ? " (latest)" : ""}
              </option>
            ))}
          </NativeSelect>
        ) : null}
      </div>
      {design.archived ? (
        <Callout tone="warning">This design is archived.</Callout>
      ) : null}
      {revision < design.revision ? (
        <Callout tone="warning" role="note">
          Showing revision {revision}. A newer design exists at revision{" "}
          {design.revision}.
        </Callout>
      ) : null}
      {pinned === null &&
      (history.isError || (versions && versions.length < design.revision)) ? (
        <Callout tone="warning">
          Some design rounds could not be listed.
        </Callout>
      ) : null}
      <RefreshNotice failed={valid && snapshot.isRefetchError} />
      {valid ? (
        <RoundImages
          issueId={design.issueId}
          issueKey={issueKey}
          content={record.content}
        />
      ) : null}
      {snapshot.isPending ? <p>Loading screenshots…</p> : null}
      {!valid && !snapshot.isPending ? (
        <Callout tone="warning">
          Screenshots for revision {revision} are unavailable.
        </Callout>
      ) : null}
    </>
  );
}
