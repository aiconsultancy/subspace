import { Link } from "@tanstack/react-router";

import { inTextLinkClass, linkClass } from "@/pages/decisions/field-styles.ts";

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
      className={inText ? inTextLinkClass : linkClass}
    >
      {identifier}
    </Link>
  );
}
