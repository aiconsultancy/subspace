import { Link } from "@tanstack/react-router";
import { Icon } from "@/components/patterns/Icon.tsx";
import type { Initiative } from "@/integrations/initiatives/types.ts";
import type { InitiativeNode } from "@/pages/admin/roster.ts";

export function InitiativeBranch({
  nodes,
}: {
  readonly nodes: readonly InitiativeNode<Initiative>[];
}) {
  return (
    <ul className="divide-y divide-line">
      {nodes.map(({ initiative, children }) => (
        <li key={initiative.id}>
          <Link
            to="/initiatives/$id"
            params={{ id: initiative.id }}
            className="flex items-center gap-3 px-3 py-3 text-foreground no-underline hover:bg-foreground/5"
          >
            <Icon name="initiative" />
            <span className="min-w-0 flex-1 break-words font-semibold">
              {initiative.name}
            </span>
            <span className="max-w-1/3 truncate text-sm text-muted-foreground">
              {initiative.ownerName}
            </span>
            <span className="text-sm capitalize">{initiative.status}</span>
          </Link>
          {children.length > 0 ? (
            <div className="ml-3 border-l border-line sm:ml-5">
              <InitiativeBranch nodes={children} />
            </div>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
