import { Link } from "@tanstack/react-router";

import { RefText } from "@/pages/decisions/kit.ts";

import type { DecisionDetail } from "@/integrations/decisions/types.ts";

/** The decision's linked issues, and how many more the person cannot see. */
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
              className="border-t border-line first:border-t-0"
            >
              <Link
                to="/issues/$issueKey"
                params={{ issueKey: issue.identifier }}
                className="group flex items-start gap-2 rounded-sm py-1.5 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-solid focus-visible:outline-ring"
              >
                <span
                  aria-hidden="true"
                  className="mt-0.5 size-4 shrink-0 rounded-full border-2 border-muted-foreground/50"
                />
                <span className="min-w-0 group-hover:underline">
                  <strong className="font-semibold text-strong">
                    {issue.identifier}
                  </strong>{" "}
                  <RefText text={issue.title} />
                </span>
              </Link>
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
