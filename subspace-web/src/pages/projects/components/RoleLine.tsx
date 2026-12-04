import { roleName, roleSource } from "@/pages/projects/initiative-view.ts";

import type { Initiative } from "@/integrations/initiatives/types.ts";

export interface RoleLineProps {
  readonly initiative: Initiative;
  /** A readable initiative's name by ID. */
  readonly nameOf: (id: string) => string | undefined;
}

/** "Your role here: Contributor, set here." Nothing without a role. */
export function RoleLine({ initiative, nameOf }: RoleLineProps) {
  const role = roleName(initiative.access);

  if (role === null) return null;

  const source = roleSource(initiative.access, initiative.id, nameOf);

  return (
    <p className="mb-4 text-[13px] text-muted-foreground">
      Your role here: <b className="font-semibold text-foreground">{role}</b>
      {source === null ? "." : `, ${source}.`}
    </p>
  );
}
