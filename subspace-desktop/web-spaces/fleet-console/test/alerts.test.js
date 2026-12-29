import assert from "node:assert/strict";
import { test } from "node:test";
import { alertSnapshot, createAlertWatcher, createNotifier, createWatcherSet, diffAlerts, mergeAlerts, MAX_VANISHED, NOTIFY_SPACING_MS } from "../src/alerts.js";
import { badgeText } from "../src/model.js";
import { loadedState } from "./fixtures.js";

function withMember(state, shipId, memberId, change) {
  const ships = structuredClone(state.ships);
  change(ships[shipId].crewMembers.find((member) => member.id === memberId));
  return ships;
}

test("the badge counts uncertain crew and unavailable ships, null when none", async () => {
  const state = await loadedState();
  assert.equal(badgeText(state.fleet, state.ships), "2");
  const ships = withMember(state, "galactica", "helo", (member) => (member.activity = "idle"));
  const fleet = structuredClone(state.fleet);
  fleet.ships.find((ship) => ship.id === "resolute").available = true;
  ships.resolute.available = true;
  assert.equal(badgeText(fleet, ships), null);
  assert.equal(badgeText(null, {}), null);
});

test("alerts fire when a crew task turns uncertain or a ship becomes unavailable", async () => {
  const state = await loadedState();
  const before = alertSnapshot(state.fleet, state.ships);
  const ships = withMember(state, "pegasus", "fisk", (member) => (member.activity = "uncertain"));
  const fleet = structuredClone(state.fleet);
  fleet.ships.find((ship) => ship.id === "defiant").available = false;
  fleet.ships.find((ship) => ship.id === "defiant").error = "Backend timed out.";
  const alerts = diffAlerts(before, alertSnapshot(fleet, ships));
  assert.deepEqual(alerts.map((alert) => alert.title), ["Defiant is unavailable", "Fisk has no confirmed outcome"]);
  assert.match(alerts[0].body, /Backend timed out/);
  assert.match(alerts[1].body, /Pegasus: “Record idle-since in the crew journal”/);
  assert.deepEqual(diffAlerts(before, before), []);
});

test("alerts name the crew and merge in the fleet universe's words", async () => {
  const state = await loadedState();
  const before = alertSnapshot(state.fleet, state.ships);
  const fleet = structuredClone(state.fleet);
  fleet.ships.find((ship) => ship.id === "defiant").available = false;
  const after = alertSnapshot(fleet, state.ships);
  assert.equal(diffAlerts(before, after)[0].body, "Fleet Console cannot read its crew.");
  assert.equal(diffAlerts(before, after, "movies")[0].body, "Fleet Console cannot read its runners.");
  assert.equal(diffAlerts(before, after, "business")[0].body, "Fleet Console cannot read its engineers.");
  const two = [{ title: "A", body: "" }, { title: "B", body: "" }];
  assert.equal(mergeAlerts(two).title, "2 fleet alerts");
  assert.equal(mergeAlerts(two, "movies").title, "2 production alerts");
  assert.equal(mergeAlerts(two, "business").title, "2 engineering group alerts");
});

test("the first snapshot is a silent baseline", async () => {
  const state = await loadedState();
  const pushed = [];
  const watcher = createAlertWatcher({ push: (alerts) => pushed.push(...alerts) });
  assert.deepEqual(watcher.observe(state.fleet, state.ships), []);
  const ships = withMember(state, "galactica", "gaeta", (member) => (member.activity = "uncertain"));
  assert.equal(watcher.observe(state.fleet, ships).length, 1);
  assert.equal(watcher.observe(state.fleet, ships).length, 0, "no repeat while it stays uncertain");
  assert.equal(pushed.length, 1);
});

test("notifications respect the five-second limit and merge what queues up", async () => {
  const sent = [];
  const timers = [];
  let clock = 0;
  const notifier = createNotifier({ send: async (message) => sent.push(message), now: () => clock, setTimer: (fn, ms) => timers.push({ fn, at: clock + ms }) });
  const alert = (n) => ({ key: `k${n}`, title: `Alert ${n}`, body: `Body ${n}` });
  notifier.push([alert(1)]);
  assert.equal(timers[0].at, 0);
  timers.shift().fn();
  await Promise.resolve();
  notifier.push([alert(2)]);
  notifier.push([alert(3)]);
  assert.equal(timers.length, 1, "one pending send");
  assert.equal(timers[0].at, NOTIFY_SPACING_MS);
  clock = NOTIFY_SPACING_MS;
  timers.shift().fn();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(sent.map((message) => message.title), ["Alert 1", "2 fleet alerts"]);
  assert.equal(sent[1].body, "Alert 2 · Alert 3");
});

test("merged notifications stay within the bridge limits", () => {
  const long = mergeAlerts([{ title: "x".repeat(300), body: "y".repeat(900) }]);
  assert.ok(long.title.length <= 100 && long.body.length <= 500);
});

test("a watcher forgets the oldest vanished keys beyond a limit", () => {
  const pushed = [];
  const watcher = createAlertWatcher({ push: (alerts) => pushed.push(...alerts) });
  const fleetOf = (ids) => ({ ships: ids.map((id) => ({ id, name: id, available: true, crew: { busy: 0, people: 0 } })) });
  watcher.observe(fleetOf(["s0"]), {});
  for (let i = 1; i <= MAX_VANISHED + 50; i += 1) watcher.observe(fleetOf([`s${i}`]), {});
  assert.ok(watcher.size <= MAX_VANISHED + 1, `baseline stays bounded: ${watcher.size}`);
});

test("watchers are kept per fleet and address, and pruned with the fleets", () => {
  const made = [];
  const watchers = createWatcherSet((fleet) => {
    const watcher = { fleet: fleet.id, endpoint: fleet.entry.endpoint };
    made.push(watcher);
    return watcher;
  });
  const lab = { id: "lab", entry: { endpoint: "https://lab.example.com" } };
  assert.equal(watchers.for(lab), watchers.for(lab));
  const moved = { id: "lab", entry: { endpoint: "https://lab2.example.com" } };
  assert.notEqual(watchers.for(moved), made[0], "a new address starts a new baseline");
  watchers.retain([moved]);
  assert.equal(watchers.size, 1);
  watchers.retain([]);
  assert.equal(watchers.size, 0);
});

test("switching accounts on the same fleet and endpoint starts a silent baseline", async () => {
  const state = await loadedState();
  const watchers = createWatcherSet(() => createAlertWatcher({ push: () => assert.fail("unexpected alert") }));
  const fleet = (scopeRevision) => ({ id: "lab", entry: { endpoint: "https://lab.example.com", scopeRevision } });
  const first = watchers.for(fleet(1));
  assert.equal(first, watchers.for(fleet(1)));
  first.observe(state.fleet, state.ships);
  watchers.retain([fleet(2)]);
  assert.equal(watchers.size, 0);
  const next = watchers.for(fleet(2));
  assert.notEqual(first, next);
  const ships = withMember(state, "galactica", "gaeta", (member) => (member.activity = "uncertain"));
  assert.deepEqual(next.observe(state.fleet, ships), []);
});

test("pending notifications drop retired watchers and keep current fleets", async () => {
  const timers = [];
  const sent = [];
  const notifier = createNotifier({ send: (message) => sent.push(message.title), setTimer: (fn) => timers.push(fn) });
  const watchers = createWatcherSet((fleet, current) => ({
    queue: (title) => notifier.push([{ title, body: fleet.id }], current),
  }));
  const first = { id: "lab", entry: { scopeRevision: "a" } };
  const next = { id: "lab", entry: { scopeRevision: "b" } };
  const other = { id: "other", entry: { scopeRevision: "c" } };
  watchers.for(first).queue("old");
  watchers.for(other).queue("unaffected");
  let finish;
  const refresh = notifier.holdUntil(new Promise((resolve) => { finish = resolve; }));
  timers.shift()();
  assert.deepEqual(sent, []);
  watchers.retain([next, other]);
  finish();
  await refresh;
  timers.shift()();
  assert.deepEqual(sent, ["unaffected"]);
  watchers.for(next).queue("before logout");
  watchers.clear();
  watchers.for(next);
  timers.shift()();
  assert.deepEqual(sent, ["unaffected"]);
});
