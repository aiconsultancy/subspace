import { evidenceLabel } from "@/pages/decisions/log-decision.ts";

import type { DecisionDetail } from "@/integrations/decisions/types.ts";

function isWebLink(reference: string) {
  try {
    const url = new URL(reference);

    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

/** Where the decision was made, a link or reference to check it, and the excerpt. */
export function EvidenceValue({
  decision,
}: {
  readonly decision: DecisionDetail;
}) {
  const kind = evidenceLabel(decision.evidenceKind);
  const reference = decision.evidenceReference?.trim() ?? "";
  const excerpt = decision.evidenceExcerpt?.trim() ?? "";

  return (
    <>
      {kind}
      {reference !== "" && isWebLink(reference) ? (
        <>
          {kind === null ? null : " · "}
          <a
            href={reference}
            target="_blank"
            rel="noopener noreferrer"
            className="rounded-sm text-primary underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-solid focus-visible:outline-ring"
          >
            Open
          </a>
        </>
      ) : null}
      {reference !== "" && !isWebLink(reference)
        ? `${kind === null ? "" : " · "}${reference}`
        : null}
      {excerpt === "" ? null : (
        <blockquote className="mt-1.5 border-l-2 border-line pl-2.5 whitespace-pre-wrap text-muted-foreground">
          {excerpt}
        </blockquote>
      )}
    </>
  );
}
