import { use } from "react";

import { useResolvedRef } from "@/integrations/refs/queries.ts";

import { LinkTabIndexContext } from "./link-tab-index.ts";
import { showsAsTile } from "./ref-card-content.ts";
import { RefTile } from "./RefTile.tsx";

import type { ReactNode } from "react";
import type { RefKind } from "@/lib/refs/ref-pattern.ts";

export interface RefMarkProps {
  readonly kind: RefKind;
  /** The key to look up. */
  readonly refKey: string;
  /** The text as written, revision included. */
  readonly label: string;
  readonly revision: number | null;
  /** The text's own link to it, which stays until the key resolves. */
  readonly link?: ReactNode;
}

/**
 * A key in text: its tile once it resolves, else the text as written.
 * Loading, missing, forbidden and failed keys all look the same. A pull
 * request's tile shows its short key, also where the text has its address.
 */
export function RefMark({
  kind,
  refKey,
  label,
  revision,
  link = label,
}: RefMarkProps): ReactNode {
  const target = useResolvedRef({ kind, key: refKey });
  const tabIndex = use(LinkTabIndexContext);

  if (target === undefined || target === null || !showsAsTile(target, revision))
    return link;

  return (
    <RefTile
      target={target}
      label={kind === "pullRequest" ? refKey : label}
      revision={revision}
      tabIndex={tabIndex}
    />
  );
}
