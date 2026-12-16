import { Button } from "@/components/ui/button.tsx";

import { PeopleFleetLink } from "./PeopleFleetLink.tsx";

/** The People page's links and export action. */
export function PeopleActions({
  canExport,
  onExport,
}: {
  readonly canExport: boolean;
  readonly onExport: () => void;
}) {
  return (
    <>
      <PeopleFleetLink />
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={!canExport}
        onClick={onExport}
      >
        Export
      </Button>
    </>
  );
}
