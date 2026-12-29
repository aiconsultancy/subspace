import { cn } from "cn";

import { Icon } from "@/components/patterns/Icon.tsx";
import { useInitiativeScope } from "@/lib/hooks/use-initiative-scope.ts";
import { railHeadingClass, railLinkClass } from "./rail-classes.ts";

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
