import { Link } from "@tanstack/react-router";

import {
  inTextLinkClass,
  valueLinkClass,
} from "@/components/patterns/classes.ts";

export interface DecisionLinkProps {
  readonly identifier: string;
  /** Inside a sentence: underlined, in the text's colour. */
  readonly inText?: boolean;
}

/** A link to another decision by its ID. */
export function DecisionLink({
  identifier,
  inText = false,
}: DecisionLinkProps) {
  return (
    <Link
      to="/decisions/$decisionId"
      params={{ decisionId: identifier }}
      search={(previous) => previous}
      className={inText ? inTextLinkClass : valueLinkClass}
    >
      {identifier}
    </Link>
  );
}
