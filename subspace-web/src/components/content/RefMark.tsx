import { useResolvedRef } from "@/integrations/refs/queries.ts";

import { showsAsTile } from "./ref-card-content.ts";
import { RefTile } from "./RefTile.tsx";

import type { RefKind } from "@/lib/refs/ref-pattern.ts";

export interface RefMarkProps {
  readonly kind: RefKind;
  /** The key to look up. */
  readonly refKey: string;
  /** The text as written, revision included. */
  readonly label: string;
  readonly revision: number | null;
}

/**
 * A key in text: its tile once it resolves, else the label as plain text.
 * Loading, missing, forbidden and failed keys all look the same.
 */
export function RefMark({ kind, refKey, label, revision }: RefMarkProps) {
  const target = useResolvedRef({ kind, key: refKey });

  if (target === undefined || target === null || !showsAsTile(target, revision))
    return label;

  return <RefTile target={target} label={label} revision={revision} />;
}
