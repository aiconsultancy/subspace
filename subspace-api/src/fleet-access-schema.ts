import { BlockList } from "node:net";
import { Schema } from "effect";
import { openCodeOfficer, validateOpenCodeRoster } from "./opencode-pairing-roster";
import { Uuid } from "./validation";

/** The roles that command a fleet: they may message its officers and hold its opt-ins. */
export const commandRoles = ["admiral", "fleetAdmin"] as const;
export const FleetRole = Schema.Literals(["observer", ...commandRoles]);
export type FleetRole = typeof FleetRole.Type;
export const FleetSubject = Schema.Union([Schema.Literal("all"), Uuid]);
export const FleetReadService = Schema.Literals(["stargate", "agentsview"]);
export type FleetReadService = typeof FleetReadService.Type;

function parseHttpsOrigin(value: string) {
  const url = URL.parse(value);
  return url?.protocol === "https:" && url.origin === value ? url : undefined;
}

const httpsOrigin = Schema.String.check(
  Schema.makeFilter((value) => parseHttpsOrigin(value) !== undefined, {
    description: "A canonical HTTPS origin",
  }),
);

const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addAddress("0.0.0.0", "ipv4");
loopback.addAddress("::1", "ipv6");
loopback.addAddress("::", "ipv6");

export const StargateReadOrigin = Schema.String.check(
  Schema.makeFilter(
    (value) => {
      const url = parseHttpsOrigin(value);
      if (!url) return false;
      const host = url.hostname.replace(/\.$/u, "");
      if (host === "localhost" || host.endsWith(".localhost")) return false;
      return host.startsWith("[")
        ? !loopback.check(host.slice(1, -1), "ipv6")
        : !loopback.check(host, "ipv4");
    },
    { description: "A canonical HTTPS origin outside loopback" },
  ),
);

export const StargateServiceSpec = Schema.Struct({ stargate: StargateReadOrigin });

export const FleetServicesSpec = Schema.Struct({
  stargate: Schema.optional(httpsOrigin),
  agentsview: Schema.optional(httpsOrigin),
  officerCode: Schema.optional(Schema.Boolean),
  providers: Schema.optional(Schema.Boolean),
  openCodeRoster: Schema.optional(Schema.Array(openCodeOfficer).check(Schema.isMaxLength(32))),
});
export type FleetServicesSpec = typeof FleetServicesSpec.Type;

const bootstrapGrant = {
  role: FleetRole,
  pairing: Schema.optional(Schema.Boolean),
  officerCode: Schema.optional(Schema.Boolean),
  providers: Schema.optional(Schema.Boolean),
};

export const InitialFleetGrants = Schema.Struct({
  allMembersObserver: Schema.optional(Schema.Boolean),
  grants: Schema.optional(
    Schema.Array(Schema.Struct({ subject: Uuid, ...bootstrapGrant })).check(
      Schema.isMaxLength(200),
    ),
  ),
});
export type InitialFleetGrants = typeof InitialFleetGrants.Type;

export const FleetAccessSpec = Schema.Struct({
  ...InitialFleetGrants.fields,
  bootstrapOwner: Schema.optional(Schema.Struct(bootstrapGrant)),
  services: Schema.optional(FleetServicesSpec),
});
export type FleetAccessSpec = typeof FleetAccessSpec.Type;

export type Capabilities = {
  readonly role: FleetRole | null;
  readonly pairing: boolean;
  readonly officerCode: boolean;
  readonly providers: boolean;
};

export const roleOrder = { observer: 1, admiral: 2, fleetAdmin: 3 } as const;

export const hasAdmiralAccess = (authority: Pick<Capabilities, "role">) =>
  commandRoles.some((role) => role === authority.role);

/** Only a person may command a fleet, and only someone who does may hold an opt-in. */
export function validGrant(subject: string, grant: Capabilities) {
  if (hasAdmiralAccess(grant)) return subject !== "all";
  return !grant.pairing && !grant.providers && !grant.officerCode;
}

export function validateFleetServices(services: FleetServicesSpec) {
  const roster = services.openCodeRoster ?? [];
  if (roster.length && !services.officerCode) {
    throw new Error("An OpenCode roster requires OfficerCode.");
  }
  validateOpenCodeRoster(roster);
}
