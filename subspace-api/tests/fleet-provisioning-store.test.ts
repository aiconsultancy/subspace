import { expect } from "bun:test";
import { Effect } from "effect";
import { BootstrapRefused } from "../src/pairing-owner";
import { type Scenario, runScenarios, specFor } from "./fleet-provisioning-harness";

/** Fleet provisioning's owner, fleet, access, initiative and refusal scenarios, each in its own organisation. */
const scenarios: Scenario[] = [
  [
    "provisions a fresh fleet, and a rerun reuses every record without new fleet, ship or officer rows",
    (a) =>
      Effect.gen(function* () {
        const externalId = a.organisation();
        const spec = specFor(externalId);
        const start = Date.now();
        const first = yield* a.provision(spec);
        const lifetime = Date.parse(first.grant.expiresAt) - start;
        expect(lifetime).toBeGreaterThan(3_600_000 - 60_000);
        expect(lifetime).toBeLessThanOrEqual(3_600_000 + 60_000);
        expect(first.ownerCreated).toBe(true);
        expect(first.grant.maxUses).toBe(2);
        expect(first.officers.map((officer) => officer.name)).toEqual([
          spec.rearAdmiral.name,
          spec.captains[0]!.name,
        ]);
        const afterFirst = yield* a.snapshot(externalId);
        expect(afterFirst.audits).toEqual([
          "agentRegistered",
          "agentRegistered",
          "enrolmentTokenCreated",
          "fleetCreated",
          "fleetInitiativeCreated",
          "initiative.memberAdded",
          "memberRegistered",
          "shipCreated",
        ]);
        for (const row of afterFirst.auditRows.filter(
          (row) => row.action !== "initiative.memberAdded",
        )) {
          expect(row).toMatchObject({
            organisationId: first.organisationId,
            actorType: "integration",
            actorId: null,
            actorDisplayName: "Fleet provisioning",
            actorRank: null,
            source: "cli",
            projectId: null,
          });
        }
        expect(afterFirst.auditRows.find((row) => row.action === "fleetCreated")).toMatchObject({
          entityType: "Fleet",
          entityId: first.fleetId,
          summary: "Reconciled the fleet on the API host.",
          changes: { slug: spec.fleet.slug, version: 1 },
        });
        expect(
          afterFirst.auditRows.find((row) => row.action === "enrolmentTokenCreated"),
        ).toMatchObject({
          entityType: "EnrolmentToken",
          entityId: first.grant.id,
          summary: "Issued a fleet enrolment grant on the API host.",
          changes: {
            fleetId: first.fleetId,
            expiresAt: first.grant.expiresAt,
            maxUses: first.grant.maxUses,
          },
        });

        const rerun = yield* a.provision({ ...spec, owner: undefined });
        expect(rerun).toMatchObject({
          ownerCreated: false,
          organisationId: first.organisationId,
          fleetId: first.fleetId,
          initiativeId: first.initiativeId,
          officers: first.officers,
        });
        expect(rerun.grant.id).not.toBe(first.grant.id);
        const afterRerun = yield* a.snapshot(externalId);
        expect(afterRerun.grants).toBe(afterFirst.grants + 1);
        expect({ ...afterRerun, audits: [], auditRows: [], grants: 0 }).toEqual({
          ...afterFirst,
          audits: [],
          auditRows: [],
          grants: 0,
        });
        expect(afterRerun.audits).toEqual(
          [...afterFirst.audits, "enrolmentTokenCreated"].toSorted(),
        );
      }),
  ],
  [
    "bootstraps explicit owner access once and reconciles trusted services independently",
    (a) =>
      Effect.gen(function* () {
        const externalId = a.organisation();
        const spec = {
          ...specFor(externalId),
          fleetAccess: {
            bootstrapOwner: {
              role: "fleetAdmin" as const,
              pairing: true,
              providers: false,
              officerCode: true,
            },
            services: { stargate: "https://stargate.example.com", officerCode: true },
          },
        };
        const first = yield* a.provision(spec);
        expect(yield* a.access(first)).toMatchObject({
          role: "fleetAdmin",
          pairing: true,
          officerCode: true,
          providers: false,
          services: { stargate: "https://stargate.example.com", officerCode: true },
        });
        const legacy = yield* a.access(first, { role: "admiral" });
        expect(legacy).toMatchObject({
          officerCode: true,
          grants: [{ officerCode: true, pairing: false }],
        });
        const disabled = yield* a.access(first, { role: "admiral", officerCode: false });
        expect(disabled).toMatchObject({
          officerCode: false,
          version: legacy.version + 1,
          services: { officerCode: true },
          grants: [{ officerCode: false }],
        });
        expect(
          yield* a.access(first, { role: "admiral", officerCode: true }).pipe(Effect.flip),
        ).toMatchObject({ status: 403 });
        expect(
          yield* a.access(first, { role: "observer", officerCode: true }).pipe(Effect.flip),
        ).toMatchObject({ status: 400 });
        const revoked = yield* a.access(first, { role: null });
        expect(revoked).toMatchObject({
          role: "fleetAdmin",
          pairing: false,
          canManage: true,
          grants: [],
        });
        yield* a.provision(spec);
        expect(yield* a.access(first)).toEqual(revoked);
        yield* a.services(first);
        expect(yield* a.access(first)).toMatchObject({
          version: revoked.version + 1,
          role: "fleetAdmin",
          grants: [],
          services: { stargate: null, officerCode: false },
        });
        const snapshot = yield* a.snapshot(externalId);
        expect(snapshot.auditRows).toContainEqual(
          expect.objectContaining({
            action: "fleetAccessChanged",
            changes: expect.objectContaining({ officerCode: true, role: "fleetAdmin" }),
          }),
        );
        expect(
          snapshot.auditRows.filter((row) => row.action === "fleetServicesChanged"),
        ).toHaveLength(2);
        expect(snapshot.auditRows).toContainEqual(
          expect.objectContaining({
            action: "fleetServicesChanged",
            source: "cli",
            actorType: "integration",
            actorId: null,
          }),
        );
      }),
  ],
  [
    "defaults Stargate only from an explicit canonical HTTPS origin and keeps the first registration",
    (a) =>
      Effect.gen(function* () {
        const externalId = a.organisation();
        const spec = specFor(externalId);
        const provision = (fleetApiUrl: string) =>
          a.provision({ ...spec, fleet: { ...spec.fleet, fleetApiUrl } });
        const result = yield* a.provision(spec);
        yield* a.setDesktopUrl(result.fleetId);
        yield* a.provision(spec);
        expect((yield* a.access(result)).services.stargate).toBeNull();
        for (const address of [
          "http://127.0.0.1:8484",
          "https://127.1.2.3",
          "https://[::ffff:7f00:1]",
          "https://local.localhost.",
          "https://stargate.example.com/",
          "https://stargate.example.com/api/v1",
        ]) {
          yield* provision(address);
          expect((yield* a.access(result)).services.stargate).toBeNull();
        }
        const origin = "https://stargate.example.com:8443";
        yield* provision(origin);
        const registered = yield* a.access(result);
        expect(registered.services.stargate).toBe(origin);
        yield* provision("https://other.example.com");
        expect(yield* a.access(result)).toEqual(registered);
      }),
  ],
  [
    "honours an explicit service catalogue and never promotes the stored desktop URL",
    (a) =>
      Effect.gen(function* () {
        const externalId = a.organisation();
        const spec = specFor(externalId);
        const services = { agentsview: "https://agentsview.example.com" };
        const result = yield* a.provision({
          ...spec,
          fleet: { ...spec.fleet, fleetApiUrl: "https://legacy.example.com" },
          fleetAccess: { services },
        });
        const access = yield* a.access(result);
        expect(access.services).toMatchObject({ ...services, stargate: null });
        yield* a.provision(spec);
        yield* a.provision({
          ...spec,
          fleet: { ...spec.fleet, fleetApiUrl: "https://gateway.example.com" },
        });
        expect(yield* a.access(result)).toEqual(access);
      }),
  ],
  [
    "allows one explicit host import for an existing single-owner fleet, even if services are registered",
    (a) =>
      Effect.gen(function* () {
        const externalId = a.organisation();
        const existing = yield* a.provision(specFor(externalId));
        yield* a.services(existing);
        expect(yield* a.access(existing)).toMatchObject({
          role: "fleetAdmin",
          canManage: true,
          grants: [],
        });
        yield* a.bootstrap(existing);
        expect(yield* a.access(existing)).toMatchObject({
          role: "fleetAdmin",
          officerCode: false,
          pairing: false,
          providers: false,
        });
        expect(yield* a.access(existing, { role: null })).toMatchObject({
          role: "fleetAdmin",
          grants: [],
        });
        expect(yield* a.bootstrap(existing).pipe(Effect.flip)).toMatchObject({ status: 409 });
        expect(yield* a.access(existing)).toMatchObject({ role: "fleetAdmin", grants: [] });
        const snapshot = yield* a.snapshot(externalId);
        expect(snapshot.auditRows).toContainEqual(
          expect.objectContaining({
            action: "fleetAccessChanged",
            source: "cli",
            actorType: "integration",
            actorId: null,
          }),
        );
      }),
  ],
  [
    "reconciles drift in the fleet, a ship and an officer, bumping each version once",
    (a) =>
      Effect.gen(function* () {
        const externalId = a.organisation();
        const spec = specFor(externalId);
        const first = yield* a.provision(spec);
        const captain = spec.captains[0]!;
        const changed = yield* a.provision({
          ...spec,
          owner: undefined,
          fleet: { ...spec.fleet, ircHost: "new-irc.example.com" },
          captains: [{ ...captain, model: "new-example-model", channel: "#example-vireo-2" }],
        });
        expect(changed).toMatchObject({
          fleetId: first.fleetId,
          initiativeId: first.initiativeId,
          officers: first.officers,
        });
        const state = yield* a.snapshot(externalId);
        expect(state.fleets).toEqual([
          expect.objectContaining({
            id: first.fleetId,
            ircHost: "new-irc.example.com",
            version: 2,
          }),
        ]);
        expect(state.ships).toEqual([
          expect.objectContaining({ name: "Vireo", channel: "#example-vireo-2", version: 2 }),
        ]);
        expect(state.agents.find((agent) => agent.id === first.officers[1]!.id)).toMatchObject({
          agentModel: "new-example-model",
          version: 2,
        });
        expect(state.audits).toContain("fleetUpdated");
        expect(state.audits).toContain("shipUpdated");
        expect(state.audits).toContain("agentUpdated");
      }),
  ],
  [
    "refuses an inactive owner and leaves every table as it was",
    (a) =>
      Effect.gen(function* () {
        const externalId = a.organisation();
        const spec = specFor(externalId);
        yield* a.provision(spec);
        yield* a.deactivateOwner(externalId);
        const before = yield* a.snapshot(externalId);
        const refusal = yield* Effect.flip(a.provision({ ...spec, owner: undefined }));
        expect(refusal).toBeInstanceOf(BootstrapRefused);
        expect((refusal as Error).message).toContain("is deactivated");
        expect(yield* a.snapshot(externalId)).toEqual(before);
      }),
  ],
  [
    "rolls back a late refusal to adopt another fleet's initiative, then adopts it explicitly",
    (a) =>
      Effect.gen(function* () {
        const externalId = a.organisation();
        const first = yield* a.provision(specFor(externalId, "first"));
        const second = specFor(externalId, "second");
        const before = yield* a.snapshot(externalId);
        const refusal = yield* Effect.flip(
          a.provision({ ...second, initiative: { id: first.initiativeId } }),
        );
        expect((refusal as Error).message).toBe(
          "This initiative is assigned to another fleet. Explicitly adopt it to join it.",
        );
        expect(yield* a.snapshot(externalId)).toEqual(before);

        const adopted = yield* a.provision({
          ...second,
          initiative: { id: first.initiativeId, adopt: true },
        });
        expect(adopted.initiativeId).toBe(first.initiativeId);
        const state = yield* a.snapshot(externalId);
        expect(state.initiatives.find((row) => row.id === first.initiativeId)?.fleetId).toBe(
          first.fleetId,
        );
        expect(state.audits).toContain("initiativeFleetAssigned");
      }),
  ],
];

runScenarios("fleet provisioning", "fleet_provisioning_store", scenarios);
