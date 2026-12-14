import { Link } from "@tanstack/react-router";

import { Button } from "@/components/ui/button.tsx";
import { supportsFleetAccess } from "@/integrations/fleets/support.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";

/** Opens Fleet access from People, with a specific recipient when supplied. */
export function PeopleFleetLink({ subject }: { readonly subject?: string }) {
  const { me } = useIdentity();

  if (!supportsFleetAccess(me)) return null;

  return (
    <Button asChild size="sm" variant="outline">
      <Link
        to="/admin/fleet-access"
        search={subject === undefined ? {} : { subject }}
      >
        Fleet access
      </Link>
    </Button>
  );
}
