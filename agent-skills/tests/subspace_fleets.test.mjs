import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { initiativeFleets, serversFor } from "../bin/subspace_fleets.mjs";

const IRC = { host: "irc.example.com", port: 6697, tls: true };
const OTHER_IRC = { ...IRC, host: "irc2.example.com" };
const first = { id: "f1", slug: "first", name: "First", starbaseChannel: "#bridge", commandChannel: "#officers",
  ships: [{ id: "s1", name: "Ouzel", channel: "#ouzel-ship" }],
  agents: [{ rank: "rearAdmiral", ircNick: "first-atlas", shipId: null, available: true },
    { rank: "captain", ircNick: "first-ouzel", shipId: "s1", available: true }], irc: IRC };
// As the API records a fleet that enrolled through it: no channels.
const second = { id: "f2", slug: "second", name: "Second", starbaseChannel: null, commandChannel: null,
  ships: [{ id: "s2", name: "Wren", channel: null }, { id: "s3", name: "Uncrewed", channel: null }],
  agents: [{ rank: "captain", ircNick: "second-former", shipId: "s2", available: false },
    { rank: "captain", ircNick: "second-wren", shipId: "s2", available: true },
    { rank: "crew", ircNick: "second-crew", shipId: "s2", available: true },
    { rank: "crew", ircNick: "second-hand", shipId: "s3", available: true }], irc: OTHER_IRC };

async function resolve(initiatives, records = { f1: first, f2: second }) {
  const reads = [];
  const entries = await initiativeFleets(initiatives, async id => {
    reads.push(id);
    return records[id];
  });
  return { entries, reads, channels: entries.map(({ channels }) => channels.map(({ name }) => name)) };
}

describe("Subspace initiative fleets", () => {
  test("resolves every effective fleet once and reads only those not embedded", async () => {
    const { entries, reads } = await resolve([
      { fleet: null, effectiveFleetIds: ["f2", "f1"] },
      { fleet: first, effectiveFleetIds: ["f1", "f2"] },
      { fleet: null, effectiveFleetIds: [] },
    ]);
    assert.deepEqual(entries.map(({ fleet }) => fleet.id), ["f2", "f1"]);
    assert.deepEqual(entries.map(({ server }) => server), [OTHER_IRC, IRC]);
    assert.deepEqual(reads, ["f2"]);
  });

  test("takes the embedded fleets of an older API without effectiveFleetIds", async () => {
    const { entries, reads } = await resolve([{ fleet: first }, { fleet: null }, { fleet: second }]);
    assert.deepEqual(entries.map(({ fleet }) => fleet.id), ["f1", "f2"]);
    assert.deepEqual(reads, []);
  });

  test("fails when a fleet cannot be read", async () => {
    await assert.rejects(initiativeFleets([{ fleet: first, effectiveFleetIds: ["f1", "f2"] }],
      async () => { throw new Error("fixture refusal"); }), /fixture refusal/);
  });

  test("lets the API resolve an embedded UUID-shaped slug before checking its effective fleet", async () => {
    const uuid = "00000000-0000-4000-8000-0000000000aa";
    const legacy = { ...second, slug: uuid };
    const initiatives = [{ fleet: legacy }];
    const matchingId = { ...first, id: uuid };
    assert.deepEqual(await initiativeFleets(initiatives, async reference => {
      assert.equal(reference, uuid);
      return matchingId;
    }, uuid), []);

    const readSlug = async reference => reference === uuid ? legacy : null;
    assert.deepEqual((await initiativeFleets(initiatives, readSlug, uuid)).map(({ fleet }) => fleet), [legacy]);
    assert.deepEqual(await initiativeFleets(initiatives, readSlug, uuid.toUpperCase()), []);
  });

  test("requires an exact record ID for an explicit effective fleet ID", async () => {
    const id = "00000000-0000-4000-8000-0000000000aa";
    const collision = { ...first, slug: id };
    const initiatives = [{ fleet: collision, effectiveFleetIds: [first.id, id] }];
    assert.deepEqual(await initiativeFleets(initiatives, async reference => {
      assert.equal(reference, id);
      return collision;
    }, id.toUpperCase()), []);
  });

  test("describes recorded channels, with standard names where the record has none", async () => {
    const { entries } = await resolve([{ fleet: first }, { fleet: second }]);
    assert.deepEqual(entries.map(({ channels }) => channels), [[
      { name: "#bridge", about: "Starbase: people and the rear admiral, first-atlas, who answers every message" },
      { name: "#officers", about: "Fleet command: officers coordinate; an officer answers only when named" },
      { name: "#ouzel-ship", about: "Ship Ouzel: captain first-ouzel answers every message" },
    ], [
      { name: "#second-starbase", about: "Starbase: people and the rear admiral who answers every message" },
      { name: "#second-command", about: "Fleet command: officers coordinate; an officer answers only when named" },
      { name: "#second-wren",
        about: "Ship Wren: captain second-wren answers every message (inactive: second-former)" },
    ]]);
  });

  test("never describes an inactive captain listed last as a responder", async () => {
    const fleet = { ...second, agents: [...second.agents].reverse() };
    const { entries } = await resolve([{ fleet }]);
    assert.equal(entries[0].channels[2].about,
      "Ship Wren: captain second-wren answers every message (inactive: second-former)");
  });

  test("routes each active captain's fallback channel unless the ship records a channel", async () => {
    const fleet = { ...second, agents: [...second.agents,
      { rank: "captain", ircNick: "second-swift", shipId: "s2", available: true }] };
    const { channels, entries } = await resolve([{ fleet: first }, { fleet }]);
    assert.deepEqual(channels[1], ["#second-starbase", "#second-command", "#second-wren", "#second-swift"]);
    assert.deepEqual(entries[1].channels.slice(2), [
      { name: "#second-wren", about: "Ship Wren: captain second-wren answers every message (inactive: second-former)" },
      { name: "#second-swift", about: "Ship Wren: captain second-swift answers every message (inactive: second-former)" },
    ]);
    assert.deepEqual(serversFor(entries, "#second-swift"), [OTHER_IRC]);

    fleet.ships = [{ ...fleet.ships[0], channel: "#wren-ship" }, fleet.ships[1]];
    const recorded = await resolve([{ fleet }]);
    assert.deepEqual(recorded.channels[0], ["#second-starbase", "#second-command", "#wren-ship"]);
    assert.deepEqual(recorded.entries[0].channels[2], { name: "#wren-ship",
      about: "Ship Wren: captain second-wren, captain second-swift answer every message (inactive: second-former)" });
  });

  test("routes the channels of active captains without a matching ship", async () => {
    const fleet = { ...second, agents: [...second.agents,
      { rank: "captain", ircNick: "second-swift", shipId: null, available: true },
      { rank: "captain", ircNick: "second-robin", shipId: "absent", available: true },
      { rank: "captain", ircNick: "second-tern", shipId: null, available: true, shipChannel: "#tern-ship" },
      { rank: "captain", ircNick: "second-swan", shipId: null, available: false }] };
    const { channels, entries } = await resolve([{ fleet: first }, { fleet }]);
    assert.deepEqual(channels[1], ["#second-starbase", "#second-command", "#second-wren", "#second-swift",
      "#second-robin", "#tern-ship"]);
    for (const channel of ["#second-swift", "#second-robin", "#tern-ship"]) {
      assert.deepEqual(serversFor(entries, channel), [OTHER_IRC]);
    }
  });

  test("gives an initiative's own channels to its embedded fleet alone, each once", async () => {
    const { channels } = await resolve([
      { channels: "#notes, #Bridge", fleet: first, effectiveFleetIds: ["f1", "f2"] },
      { channels: "#NOTES #plans", fleet: first, effectiveFleetIds: ["f1"] },
      { channels: "#planning", fleet: null, effectiveFleetIds: ["f2", "f1"] },
    ]);
    assert.deepEqual(channels, [["#bridge", "#officers", "#ouzel-ship", "#notes", "#plans"],
      ["#second-starbase", "#second-command", "#second-wren"]]);
  });

  test("offers the servers of the fleets that list a channel, else of every fleet", async () => {
    const both = [
      { channels: "#notes", fleet: first, effectiveFleetIds: ["f1", "f2"] },
      { channels: "#planning", fleet: null, effectiveFleetIds: ["f2", "f1"] },
    ];
    const { entries } = await resolve(both);
    for (const name of ["#second-starbase", "#second-command", "#Second-Wren"]) {
      assert.deepEqual(serversFor(entries, name), [OTHER_IRC], name);
    }
    assert.deepEqual(serversFor(entries, "#notes"), [IRC]);
    assert.deepEqual(serversFor(entries, "#planning"), [IRC, OTHER_IRC]);
    const shared = await resolve(both, { f2: { ...second, irc: { ...IRC, host: "IRC.example.com" } } });
    assert.equal(serversFor(shared.entries, "#planning").length, 1);
    assert.deepEqual(serversFor([{ ...entries[0], server: null }], "#notes"), []);
  });
});
