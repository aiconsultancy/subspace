import { Link } from "@tanstack/react-router";

import { Button } from "@/components/ui/button.tsx";

import type { InitiativeRepository } from "@/integrations/initiatives/types.ts";
import type { Project } from "@/integrations/projects/types.ts";

interface RepositoryRowProps {
  readonly item: InitiativeRepository;
  readonly linked: readonly Project[] | undefined;
  readonly busy: boolean;
  readonly cannotRemove: boolean;
  readonly onCheckout: (enabled: boolean) => void;
  readonly onRemove: () => void;
}

export function RepositoryRow({
  item,
  linked,
  busy,
  cannotRemove,
  onCheckout,
  onRemove,
}: RepositoryRowProps) {
  return (
    <li className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
      <div className="min-w-0 flex-1">
        <span className="break-all">{item.repository}</span>
        {linked ? (
          <div className="text-xs text-muted-foreground">
            Unlink from projects to remove
            <ul className="inline" aria-label="Linked projects">
              {linked.map((project) => (
                <li key={project.id} className="ml-2 inline">
                  <Link
                    className="underline underline-offset-2"
                    to="/projects/$projectKey/settings"
                    params={{ projectKey: project.key }}
                    hash="repositories"
                  >
                    {project.name}
                  </Link>
                  {project.archived ? " (archived)" : null}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
      <div className="flex items-center gap-3">
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            aria-label={`Fleet checkout for ${item.repository}`}
            checked={item.fleetCheckoutEnabled}
            disabled={busy}
            onChange={(event) => {
              onCheckout(event.target.checked);
            }}
          />
          Fleet checkout
        </label>
        <Button
          type="button"
          size="sm"
          variant="outline"
          aria-label={`Remove ${item.repository}`}
          disabled={cannotRemove || Boolean(linked)}
          onClick={onRemove}
        >
          Remove
        </Button>
      </div>
    </li>
  );
}
