import { use } from "react";

import { ContentTabIndexContext } from "@/components/content/content-tab-index.ts";
import { RefMark } from "@/components/content/RefMark.tsx";
import { textLinkClass } from "@/components/patterns/classes.ts";
import { useRefPattern } from "@/integrations/refs/queries.ts";
import { findRefs } from "@/lib/refs/ref-pattern.ts";

/** An address in a message; a pull request the reader can see gets its tile. */
export function MessageLink({ address }: { readonly address: string }) {
  const [pullRequest] = findRefs(address, useRefPattern());

  const link = (
    <a
      href={address}
      target="_blank"
      rel="noopener noreferrer"
      tabIndex={use(ContentTabIndexContext)}
      className={textLinkClass}
    >
      {address}
    </a>
  );

  return pullRequest === undefined ? (
    link
  ) : (
    <RefMark
      kind={pullRequest.kind}
      refKey={pullRequest.key}
      label={address}
      revision={null}
      link={link}
    />
  );
}
