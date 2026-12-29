import { Button } from "@/components/ui/button.tsx";
import { useInitiativeScope } from "@/lib/hooks/use-initiative-scope.ts";

/** Direct links open normally. Only this explicit action changes the saved filter. */
export function OutsideInitiative({
  initiativeId,
}: {
  readonly initiativeId: string | null | undefined;
}) {
  const scope = useInitiativeScope();

  if (
    initiativeId === undefined ||
    !scope.selected ||
    scope.initiatives.some((item) => item.id === initiativeId)
  )
    return null;
  const target = scope.allInitiatives.find((item) => item.id === initiativeId);

  return (
    <div className="mb-3 flex flex-wrap items-center gap-2 rounded-md border border-line p-2 text-sm">
      Outside {scope.selected.name}.
      {target ? (
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            scope.selectInitiative(target.id);
          }}
        >
          Switch to {target.name}
        </Button>
      ) : null}
    </div>
  );
}
