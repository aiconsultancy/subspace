import { useLocation, useNavigate, useSearch } from "@tanstack/react-router";
import { cn } from "cn";

import { Icon } from "@/components/patterns/Icon.tsx";
import { allProjects } from "@/integrations/projects/selection.ts";
import { useInitiativeScope } from "@/lib/hooks/use-initiative-scope.ts";
import { RailItem } from "./RailItem.tsx";
import { railHeadingClass, railLinkClass } from "./rail-classes.ts";

const standaloneLists = new Set([
  "/issues",
  "/issues/mine",
  "/trackers",
  "/documents",
  "/project-evidence",
  "/decisions",
]);

interface InitiativeScopeProps {
  readonly collapsed: boolean;
  readonly onNavigate: () => void;
}

/** Change the work shown on the current page without opening an overview. */
export function InitiativeScope({
  collapsed,
  onNavigate,
}: InitiativeScopeProps) {
  const scope = useInitiativeScope();
  const search = useSearch({ strict: false });
  const pathname = useLocation({ select: (location) => location.pathname });
  const navigate = useNavigate();

  const choices = [
    { id: null, name: "All initiatives" },
    ...scope.allInitiatives,
  ];

  return (
    <>
      <p id="rail-initiatives" className={railHeadingClass(collapsed)}>
        Your initiatives
      </p>
      <ul aria-labelledby="rail-initiatives" className="flex flex-col gap-0.5">
        {choices.map(({ id, name }) => {
          const active = id === scope.initiativeId;

          return (
            <li key={id ?? "all"}>
              <button
                type="button"
                aria-pressed={active}
                title={name}
                aria-label={name}
                className={cn(
                  railLinkClass,
                  "h-8 w-full text-left",
                  active &&
                    "bg-select font-semibold text-strong hover:bg-select",
                  collapsed && "justify-center",
                )}
                onClick={() => {
                  // A scope change starts a fresh project filter on standalone lists.
                  if (
                    id !== scope.initiativeId &&
                    standaloneLists.has(pathname.replace(/\/$/u, "")) &&
                    search.project &&
                    search.project !== allProjects
                  )
                    void navigate({
                      to: pathname,
                      replace: true,
                      search: {
                        ...search,
                        project: undefined,
                        cursor: undefined,
                      },
                    });
                  scope.selectInitiative(id);
                  onNavigate();
                }}
              >
                {collapsed ? (
                  <span className="text-xs">
                    {id === null ? "All" : name.slice(0, 2)}
                  </span>
                ) : (
                  <>
                    <Icon name="initiative" className="shrink-0" />
                    <span className="min-w-0 flex-1 truncate">{name}</span>
                    {active ? <Icon name="check" className="shrink-0" /> : null}
                  </>
                )}
              </button>
            </li>
          );
        })}
        {scope.selected ? (
          <RailItem
            to={`/initiatives/${scope.selected.id}`}
            label="Open overview"
            icon="initiative"
            active={false}
            collapsed={collapsed}
            onNavigate={onNavigate}
          />
        ) : null}
        {scope.error || scope.refreshFailed ? (
          <li>
            <button
              type="button"
              title="Retry loading initiatives"
              className={cn(railLinkClass, "text-xs")}
              onClick={() => {
                void scope.retry();
              }}
            >
              {collapsed ? "Retry" : "Initiative unavailable. Retry"}
            </button>
          </li>
        ) : null}
      </ul>
    </>
  );
}
