import { roleNames } from "@/integrations/identity/identity.ts";

import type {
  AdminInitiative,
  MembershipRole,
  PersonRow,
} from "@/integrations/admin/types.ts";

/** Match the server's nearest grant, checking ownership before membership at each level. */
function inheritedRole(person: PersonRow, chain: readonly AdminInitiative[]) {
  for (const initiative of chain) {
    if (initiative.ownerId === person.id)
      return `Contributor via ${initiative.name} (owner)`;

    const member = person.initiativeMemberships?.find(
      ({ initiativeId }) => initiativeId === initiative.id,
    );

    if (member) return `${roleNames[member.role]} via ${initiative.name}`;
  }

  return null;
}

/** One active person's project role and the grant visible after a direct role is removed. */
export function projectAccess(
  person: PersonRow,
  grant: MembershipRole | undefined,
  chain: readonly AdminInitiative[],
  scoped: boolean,
) {
  const direct = grant ? `${roleNames[grant]} · Direct project role` : null;

  const inherited = inheritedRole(person, chain);
  const admin = person.isAdmin === true;
  const universal = admin && person.isAdminForAllSignIns !== false;

  if (!scoped || universal)
    return {
      role: universal ? "Administrator" : "Organisation access",
      note: [direct, inherited].filter(Boolean).join(" · "),
    };

  if (chain.length === 0 && direct)
    return {
      role: "No scoped membership",
      note: admin ? `${direct} · Administrator with Entra sign-in` : direct,
    };

  const role = direct ?? inherited;

  if (!role && !admin) return null;

  return {
    role: role ?? "No membership",
    note: [
      direct ? `After removal · ${inherited ?? "No membership"}` : null,
      admin ? "Administrator with Entra sign-in" : null,
    ]
      .filter(Boolean)
      .join(" · "),
  };
}

export type ProjectAccess = NonNullable<ReturnType<typeof projectAccess>>;
