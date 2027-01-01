import { RefTile } from "@/components/content/RefTile.tsx";
import { useLiveRefs, useResolvedRef } from "@/integrations/refs/queries.ts";
import { wholeRef } from "@/lib/refs/whole-ref.ts";

import type { ActivityLine } from "@/pages/issues/activity.ts";

export interface DecisionTextProps {
  readonly decision: NonNullable<ActivityLine["decision"]>;
  /** The same in general words, for a decision that does not resolve. */
  readonly text: string;
}

/** What happened to a decision, with its tile once its card has resolved. */
export function DecisionText({
  decision: { id, action },
  text,
}: DecisionTextProps) {
  const target = useResolvedRef({ kind: "decision", key: id });
  const ref = wholeRef(target?.key ?? "");

  useLiveRefs(ref ? [ref] : []);

  return target ? (
    <>
      {action} <RefTile target={target} label={target.key} revision={null} />
    </>
  ) : (
    text
  );
}
