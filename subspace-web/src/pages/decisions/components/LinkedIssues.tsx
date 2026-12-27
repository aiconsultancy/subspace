import { Link } from "@tanstack/react-router";

import { RefText } from "@/components/content";

import type { DecisionDetail } from "@/integrations/decisions/types.ts";

/**
 * The decision's linked issues, and how many more the person cannot see. An
 * issue's key is its row's link, stretched over the row, so the tiles in its
 * title stay links of their own.
 */
export function LinkedIssues({
  decision,
}: {
  readonly decision: DecisionDetail;
}) {
  const { items, count } = decision.issues;
  const hidden = count - items.length;

  return (
    <div className="mt-5">
      <h3 className="mb-2 text-[13px] font-semibold text-strong">
        Linked issues
      </h3>
      {items.length === 0 && hidden <= 0 ? (
        <p className="text-[13px] text-muted-foreground">None.</p>
      ) : null}
      {items.length > 0 ? (
        <ul className="text-[13px]">
          {items.map((issue) => (
            <li
              key={issue.id}
              className="group relative flex items-start gap-2 border-t border-line py-1.5 first:border-t-0"
            >
              <span
                aria-hidden="true"
                className="mt-0.5 size-4 shrink-0 rounded-full border-2 border-muted-foreground/50"
              />
              <p className="min-w-0 group-hover:underline">
                <Link
                  to="/issues/$issueKey"
                  params={{ issueKey: issue.identifier }}
                  aria-label={`${issue.identifier}: ${issue.title}`}
                  className="font-semibold text-strong outline-none after:absolute after:inset-0 after:rounded-sm focus-visible:after:outline-2 focus-visible:after:outline-offset-1 focus-visible:after:outline-solid focus-visible:after:outline-ring"
                >
                  {issue.identifier}
                </Link>{" "}
                <span className="[&_a]:relative [&_a]:z-1">
                  <RefText text={issue.title} />
                </span>
              </p>
            </li>
          ))}
        </ul>
      ) : null}
      {hidden > 0 ? (
        <p className="mt-1 text-[13px] text-muted-foreground">
          {`And ${String(hidden)} more you can’t see.`}
        </p>
      ) : null}
    </div>
  );
}
