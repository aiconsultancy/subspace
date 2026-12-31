import { expect } from "bun:test";
import { Effect } from "effect";
import {
  type Scenario,
  type Snapshot,
  agentNamed,
  runScenarios,
  shipNamed,
  specFor,
  withCaptains,
} from "./fleet-provisioning-harness";

/** Fleet provisioning's roster: officers left out, ships renamed and vacated, and the owner's username. */
const scenarios: Scenario[] = [
  [
    "reports whom a run deactivated by name, including a captain setup never listed",
    (a) =>
      Effect.gen(function* () {
        const externalId = a.organisation();
        const full = withCaptains(specFor(externalId), [
          ["vireo", "Vireo"],
          ["ouzel", "Ouzel"],
        ]);
        const first = yield* a.provision(full);
        expect(first.deactivated).toEqual([]);
        // Registered by an administrator, not by setup; it sorts before ouzel.
        yield* a.addCaptain(first, "example-avocet", "Avocet");
        const short = withCaptains(specFor(externalId), [["vireo", "Vireo"]]);
        // Without the boolean, nobody is deactivated and nobody is reported.
        expect((yield* a.provision(short)).deactivated).toEqual([]);
        const retired = yield* a.provision({ ...short, deactivateMissing: true });
        expect(retired.deactivated).toEqual(["example-avocet", "example-ouzel"]);
        const after = yield* a.snapshot(externalId);
        expect(agentNamed(after, "example-avocet").active).toBe(false);
        // No one left to deactivate.
        expect((yield* a.provision({ ...short, deactivateMissing: true })).deactivated).toEqual([]);
      }),
  ],
  [
    "clears a leaver's duplicate ship, and keeps a listed officer named in another case",
    (a) =>
      Effect.gen(function* () {
        const externalId = a.organisation();
        const spec = withCaptains(specFor(externalId), [
          ["vireo", "Vireo"],
          ["ouzel", "Ouzel Two"],
        ]);
        const first = yield* a.provision(spec);
        // The duplicate an earlier rename left: the old "Ouzel", with ouzel's channel.
        yield* a.addShip(first, "Ouzel", "#example-ouzel");
        const before = yield* a.snapshot(externalId);
        const vireo = withCaptains(specFor(externalId), [["vireo", "Vireo"]]);
        yield* a.provision({
          ...vireo,
          captains: vireo.captains.map((c) => ({ ...c, name: "Example-Vireo" })),
          deactivateMissing: true,
        });
        const after = yield* a.snapshot(externalId);
        expect(shipNamed(after, "Ouzel Two").channel).toBeNull();
        expect(shipNamed(after, "Ouzel").channel).toBeNull();
        expect(shipNamed(after, "Vireo")).toEqual(shipNamed(before, "Vireo"));
        const listed = after.agents.find(
          (agent) => agent.id === agentNamed(before, "example-vireo").id,
        )!;
        expect(listed).toMatchObject({ displayName: "Example-Vireo", active: true });
        expect(agentNamed(after, "example-ouzel").active).toBe(false);
      }),
  ],
  [
    "never renames a ship an omitted active officer also holds, unless deactivateMissing retires it",
    (a) =>
      Effect.gen(function* () {
        for (const deactivateMissing of [false, true]) {
          const externalId = a.organisation();
          const spec = specFor(externalId);
          yield* a.provision(withCaptains(spec, [["vireo", "Vireo"]]));
          // Kestrel replaces vireo on Vireo, and vireo stays active there.
          yield* a.provision(withCaptains(spec, [["kestrel", "Vireo"]]));
          const before = yield* a.snapshot(externalId);
          yield* a.provision({ ...withCaptains(spec, [["kestrel", "Heron"]]), deactivateMissing });
          const after = yield* a.snapshot(externalId);
          const kestrel = agentNamed(after, "example-kestrel");
          if (deactivateMissing) {
            expect(kestrel.agentShipId).toBe(shipNamed(before, "Vireo").id);
            expect(shipNamed(after, "Heron").id).toBe(shipNamed(before, "Vireo").id);
            expect(agentNamed(after, "example-vireo").active).toBe(false);
          } else {
            expect(shipNamed(after, "Vireo").id).toBe(shipNamed(before, "Vireo").id);
            expect(kestrel.agentShipId).toBe(shipNamed(after, "Heron").id);
            expect(kestrel.agentShipId).not.toBe(shipNamed(before, "Vireo").id);
            expect(agentNamed(after, "example-vireo").active).toBe(true);
          }
        }
      }),
  ],
  [
    "clears a duplicate's listed channel with deactivateMissing, and leaves other captainless ships alone",
    (a) =>
      Effect.gen(function* () {
        const externalId = a.organisation();
        const spec = withCaptains(specFor(externalId), [["vireo", "Vireo"]]);
        const first = yield* a.provision(spec);
        yield* a.addShip(first, "Vireo Old", "#example-vireo");
        yield* a.addShip(first, "Spare", "#example-spare");
        yield* a.provision(spec);
        const kept = yield* a.snapshot(externalId);
        expect(shipNamed(kept, "Vireo Old").channel).toBe("#example-vireo");
        yield* a.provision({ ...spec, deactivateMissing: true });
        const after = yield* a.snapshot(externalId);
        expect(shipNamed(after, "Vireo Old").channel).toBeNull();
        expect(shipNamed(after, "Spare")).toEqual(shipNamed(kept, "Spare"));
        expect(shipNamed(after, "Vireo")).toEqual(shipNamed(kept, "Vireo"));

        // Vireo takes a new channel that a captainless ship already has: only Vireo keeps it.
        yield* a.addShip(first, "Old Watch", "#example-watch");
        const moved = yield* a.provision({
          ...spec,
          captains: spec.captains.map((c) => ({ ...c, channel: "#example-watch" })),
          deactivateMissing: true,
        });
        expect(moved.officers.map((o) => o.name)).toEqual(["example-atlas", "example-vireo"]);
        const watched = yield* a.snapshot(externalId);
        expect(shipNamed(watched, "Old Watch").channel).toBeNull();
        expect(shipNamed(watched, "Vireo").channel).toBe("#example-watch");
        expect(watched.ships.filter((ship) => ship.channel === "#example-watch").length).toBe(1);
      }),
  ],
  [
    "rolls back a deactivateMissing run that fails after its deactivations",
    (a) =>
      Effect.gen(function* () {
        const externalId = a.organisation();
        const spec = withCaptains(specFor(externalId), [
          ["vireo", "Vireo"],
          ["ouzel", "Ouzel"],
        ]);
        yield* a.provision(spec);
        const other = yield* a.provision(
          withCaptains(specFor(externalId, "other"), [["wren", "Wren"]]),
        );
        const before = yield* a.snapshot(externalId);
        // Ouzel is deactivated and its ship cleared before the initiative is refused.
        const refusal = yield* Effect.flip(
          a.provision({
            ...withCaptains(spec, [["vireo", "Vireo"]]),
            deactivateMissing: true,
            initiative: { id: other.initiativeId },
          }),
        );
        expect((refusal as Error).message).toBe(
          "This initiative is assigned to another fleet. Explicitly adopt it to join it.",
        );
        expect(yield* a.snapshot(externalId)).toEqual(before);
      }),
  ],
  [
    "deactivates the officers the roster leaves out only when asked, and never another fleet's",
    (a) =>
      Effect.gen(function* () {
        const externalId = a.organisation();
        const full = withCaptains(specFor(externalId), [
          ["vireo", "Vireo"],
          ["ouzel", "Ouzel"],
        ]);
        const first = yield* a.provision(full);
        yield* a.provision(withCaptains(specFor(externalId, "other"), [["kestrel", "Kestrel"]]));
        const before = yield* a.snapshot(externalId);
        const short = withCaptains(specFor(externalId), [["vireo", "Vireo"]]);

        // Without the boolean, omission deactivates nothing, as before.
        const kept = yield* a.provision(short);
        expect(kept.officers.map((o) => o.name)).toEqual(["example-atlas", "example-vireo"]);
        const unchanged = yield* a.snapshot(externalId);
        expect(unchanged.agents).toEqual(before.agents);
        expect(unchanged.ships).toEqual(before.ships);

        const retired = yield* a.provision({ ...short, deactivateMissing: true });
        expect(retired.grant.maxUses).toBe(2);
        const after = yield* a.snapshot(externalId);
        const ouzel = agentNamed(after, "example-ouzel");
        expect(ouzel.active).toBe(false);
        expect(shipNamed(after, "Ouzel").channel).toBeNull();
        for (const agent of after.agents)
          if (agent.displayName !== "example-ouzel")
            expect(agent).toEqual(before.agents.find((row) => row.id === agent.id)!);
        expect(after.ships.filter((ship) => ship.name !== "Ouzel")).toEqual(
          before.ships.filter((ship) => ship.name !== "Ouzel"),
        );
        const added = after.auditRows.filter(
          (row) => !unchanged.auditRows.some((old) => old.id === row.id),
        );
        expect(added.map((row) => row.action).toSorted()).toEqual([
          "agentDeactivated",
          "enrolmentTokenCreated",
          "shipUpdated",
        ]);
        expect(added.find((row) => row.action === "agentDeactivated")).toMatchObject({
          entityId: ouzel.id,
          changes: { fleetId: first.fleetId, rank: "captain", active: false },
        });

        // Run again: nothing more changes.
        yield* a.provision({ ...short, deactivateMissing: true });
        const again = yield* a.snapshot(externalId);
        expect(again.agents).toEqual(after.agents);
        expect(again.ships).toEqual(after.ships);
      }),
  ],
  [
    "refuses an officer who returns after deactivateMissing, leaving every table as it was",
    (a) =>
      Effect.gen(function* () {
        const externalId = a.organisation();
        const full = withCaptains(specFor(externalId), [
          ["vireo", "Vireo"],
          ["ouzel", "Ouzel"],
        ]);
        yield* a.provision(full);
        yield* a.provision({
          ...withCaptains(specFor(externalId), [["vireo", "Vireo"]]),
          deactivateMissing: true,
        });
        const before = yield* a.snapshot(externalId);
        const refusal = yield* Effect.flip(a.provision({ ...full, deactivateMissing: true }));
        expect(refusal).toMatchObject({
          status: 409,
          detail: "Agent 'example-ouzel' is deactivated. Ask an administrator to reactivate it.",
        });
        expect(yield* a.snapshot(externalId)).toEqual(before);
      }),
  ],
  [
    "reports the owner's allocated username",
    (a) =>
      Effect.gen(function* () {
        const externalId = a.organisation();
        const result = yield* a.provision(specFor(externalId));
        const state = yield* a.snapshot(externalId);
        expect(typeof result.ownerUsername).toBe("string");
        expect(result.ownerUsername).toBe(state.ownerUsername);
        expect((yield* a.provision(specFor(externalId))).ownerUsername).toBe(state.ownerUsername);
      }),
  ],
  [
    "renames a captain's ship in place, and swaps ships for captains who swap names",
    (a) =>
      Effect.gen(function* () {
        const externalId = a.organisation();
        const spec = specFor(externalId);
        yield* a.provision(
          withCaptains(spec, [
            ["vireo", "Vireo"],
            ["ouzel", "Ouzel"],
          ]),
        );
        const before = yield* a.snapshot(externalId);
        yield* a.provision(
          withCaptains(spec, [
            ["vireo", "Vireo Two"],
            ["ouzel", "Ouzel"],
          ]),
        );
        const renamed = yield* a.snapshot(externalId);
        expect(renamed.ships.length).toBe(2);
        expect(shipNamed(renamed, "Vireo Two").id).toBe(shipNamed(before, "Vireo").id);
        expect(agentNamed(renamed, "example-vireo")).toMatchObject({
          agentShip: "Vireo Two",
          agentShipId: shipNamed(before, "Vireo").id,
        });

        yield* a.provision(
          withCaptains(spec, [
            ["vireo", "Ouzel"],
            ["ouzel", "Vireo Two"],
          ]),
        );
        const swapped = yield* a.snapshot(externalId);
        expect(swapped.ships.map(({ id, name }) => ({ id, name }))).toEqual(
          renamed.ships.map(({ id, name }) => ({ id, name })),
        );
        expect(agentNamed(swapped, "example-vireo").agentShipId).toBe(
          shipNamed(renamed, "Ouzel").id,
        );
        expect(agentNamed(swapped, "example-ouzel").agentShipId).toBe(
          shipNamed(renamed, "Vireo Two").id,
        );
        expect(shipNamed(swapped, "Ouzel").channel).toBe("#example-vireo");
      }),
  ],
  [
    "renames a captain's ship only when no listed captain names it, and creates one otherwise",
    (a) =>
      Effect.gen(function* () {
        const ids = (state: Snapshot) => ({
          Vireo: shipNamed(state, "Vireo").id,
          Ouzel: state.ships.find((ship) => ship.name === "Ouzel")?.id ?? "",
        });
        const shipOf = (state: Snapshot, name: string) =>
          state.ships.find((ship) => ship.id === agentNamed(state, `example-${name}`).agentShipId)!;

        // A name reused: vireo moves to a new ship, and ouzel takes vireo's old one.
        const reused = a.organisation();
        yield* a.provision(withCaptains(specFor(reused), [["vireo", "Vireo"]]));
        const one = ids(yield* a.snapshot(reused));
        yield* a.provision(
          withCaptains(specFor(reused), [
            ["vireo", "Gamma"],
            ["ouzel", "Vireo"],
          ]),
        );
        const reusedState = yield* a.snapshot(reused);
        expect(shipOf(reusedState, "ouzel").id).toBe(one.Vireo);
        expect(shipOf(reusedState, "vireo").name).toBe("Gamma");
        expect(shipOf(reusedState, "vireo").id).not.toBe(one.Vireo);

        // A chain: vireo takes ouzel's ship by its name, so ouzel gets a new one.
        const chain = a.organisation();
        const spec = specFor(chain);
        yield* a.provision(
          withCaptains(spec, [
            ["vireo", "Vireo"],
            ["ouzel", "Ouzel"],
          ]),
        );
        const two = ids(yield* a.snapshot(chain));
        yield* a.provision(
          withCaptains(spec, [
            ["vireo", "Ouzel"],
            ["ouzel", "Gamma"],
          ]),
        );
        const chained = yield* a.snapshot(chain);
        expect(shipOf(chained, "vireo").id).toBe(two.Ouzel);
        expect(shipOf(chained, "ouzel").name).toBe("Gamma");
        expect(shipNamed(chained, "Vireo").id).toBe(two.Vireo);

        // Two captains on one ship: the one that keeps its name keeps it, the other gets a new ship.
        const shared = a.organisation();
        const sharedSpec = specFor(shared);
        yield* a.provision(
          withCaptains(sharedSpec, [
            ["vireo", "Vireo"],
            ["ouzel", "Ouzel"],
          ]),
        );
        const start = yield* a.snapshot(shared);
        yield* a.moveAgent(
          agentNamed(start, "example-ouzel").id,
          shipNamed(start, "Vireo").id,
          "Vireo",
        );
        yield* a.provision(
          withCaptains(sharedSpec, [
            ["vireo", "Vireo"],
            ["ouzel", "Kestrel"],
          ]),
        );
        const split = yield* a.snapshot(shared);
        expect(shipOf(split, "vireo").id).toBe(shipNamed(start, "Vireo").id);
        expect(shipOf(split, "ouzel").name).toBe("Kestrel");
        // Neither keeps the shared ship's name: the first renames it, the second gets a new one.
        yield* a.moveAgent(
          agentNamed(split, "example-ouzel").id,
          shipNamed(start, "Vireo").id,
          "Vireo",
        );
        yield* a.provision(
          withCaptains(sharedSpec, [
            ["vireo", "Heron"],
            ["ouzel", "Wren"],
          ]),
        );
        const both = yield* a.snapshot(shared);
        expect(shipOf(both, "vireo")).toMatchObject({
          id: shipNamed(start, "Vireo").id,
          name: "Heron",
        });
        expect(shipOf(both, "ouzel").name).toBe("Wren");
        expect(shipOf(both, "ouzel").id).not.toBe(shipNamed(start, "Vireo").id);
      }),
  ],
  [
    "clears the channel of every ship the roster vacates, and lets a new captain take a leaver's ship",
    (a) =>
      Effect.gen(function* () {
        const externalId = a.organisation();
        const spec = specFor(externalId);
        yield* a.provision(
          withCaptains(spec, [
            ["vireo", "Vireo"],
            ["ouzel", "Ouzel"],
          ]),
        );
        const before = yield* a.snapshot(externalId);
        // Ouzel leaves and vireo moves onto its ship: vireo's old ship is vacated.
        yield* a.provision({
          ...withCaptains(spec, [["vireo", "Ouzel"]]),
          deactivateMissing: true,
        });
        const moved = yield* a.snapshot(externalId);
        expect(shipNamed(moved, "Vireo").channel).toBeNull();
        expect(shipNamed(moved, "Ouzel")).toMatchObject({
          id: shipNamed(before, "Ouzel").id,
          channel: "#example-vireo",
        });
        expect(agentNamed(moved, "example-ouzel").active).toBe(false);

        // A new captain takes the ship of one who leaves: it keeps its channel, the new one's.
        const other = a.organisation();
        const otherSpec = specFor(other);
        yield* a.provision(
          withCaptains(otherSpec, [
            ["vireo", "Vireo"],
            ["ouzel", "Ouzel"],
          ]),
        );
        const start = yield* a.snapshot(other);
        yield* a.provision({
          ...withCaptains(otherSpec, [
            ["vireo", "Vireo"],
            ["kestrel", "Ouzel"],
          ]),
          deactivateMissing: true,
        });
        const replaced = yield* a.snapshot(other);
        expect(shipNamed(replaced, "Ouzel")).toMatchObject({
          id: shipNamed(start, "Ouzel").id,
          channel: "#example-kestrel",
        });
        expect(agentNamed(replaced, "example-ouzel").active).toBe(false);
      }),
  ],
  [
    "deactivates only this fleet's officers, crew and service identities untouched, and a replaced rear admiral",
    (a) =>
      Effect.gen(function* () {
        const externalId = a.organisation();
        const spec = withCaptains(specFor(externalId), [["vireo", "Vireo"]]);
        const first = yield* a.provision(spec);
        yield* a.addCrew(first, "example-crew", false);
        yield* a.addCrew(first, "example-service", true);
        const before = yield* a.snapshot(externalId);
        yield* a.provision({
          ...spec,
          rearAdmiral: { name: "example-lyra", ircNick: "example-lyra", model: "example-model" },
          deactivateMissing: true,
        });
        const after = yield* a.snapshot(externalId);
        for (const name of ["example-crew", "example-service", "example-vireo"])
          expect(agentNamed(after, name)).toEqual(agentNamed(before, name));
        expect(agentNamed(after, "example-lyra").active).toBe(true);
        const old = agentNamed(after, "example-atlas");
        expect(old).toMatchObject({ active: false, deactivatedById: null });
        expect(typeof old.deactivatedAt).toBe("number");
      }),
  ],
];

runScenarios("fleet provisioning's roster", "fleet_provisioning_roster", scenarios);
