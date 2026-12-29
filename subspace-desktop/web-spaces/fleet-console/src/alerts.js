// Notifications for changes worth interrupting someone for: a crew task that
// becomes uncertain, and a ship that becomes unavailable. The first snapshot
// only sets the baseline, so opening the Space never notifies. Subspace accepts
// one notification every five seconds; alerts that arrive faster are merged.

import { allCrew } from "./model.js";
import { lower, universeOf } from "./universe.js";

export const NOTIFY_SPACING_MS = 5200;
/** Keys that left the fleet and are remembered, so a returning ship still alerts; the oldest go first. */
export const MAX_VANISHED = 500;

/** What alerts compare: uncertain crew and unavailable ships, by key. */
export function alertSnapshot(fleet, ships) {
  const snapshot = new Map();
  if (!fleet) return snapshot;
  for (const ship of fleet.ships) {
    snapshot.set(`ship:${ship.id}`, { available: ship.available, name: ship.name, error: ship.error ?? null });
  }
  for (const { ship, member, view } of allCrew(fleet, ships)) {
    snapshot.set(`crew:${ship.id}:${member.id}`, {
      uncertain: view.state === "uncertain",
      name: member.name,
      ship: ship.name,
      task: view.task?.summary ?? view.lastOutcome?.summary ?? null,
    });
  }
  return snapshot;
}

/** Alerts for keys that turned bad between two snapshots, in `universe`'s words. */
export function diffAlerts(previous, next, universe = "space") {
  const crew = lower(universeOf(universe).words.crew);
  const alerts = [];
  for (const [key, now] of next) {
    const before = previous.get(key);
    if (!before) continue;
    if (key.startsWith("ship:") && before.available && !now.available) {
      alerts.push({
        key,
        title: `${now.name} is unavailable`,
        body: now.error ? `Fleet Console cannot read its ${crew}: ${now.error}` : `Fleet Console cannot read its ${crew}.`,
      });
    } else if (key.startsWith("crew:") && !before.uncertain && now.uncertain) {
      alerts.push({
        key,
        title: `${now.name} has no confirmed outcome`,
        body: `${now.ship}${now.task ? `: “${now.task}”` : ""}. Stored state does not prove the task is still running.`,
      });
    }
  }
  return alerts;
}

const clip = (text, max) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/** Merge several alerts into one notification, in `universe`'s words. */
export function mergeAlerts(alerts, universe = "space") {
  if (alerts.length === 1) return { title: clip(alerts[0].title, 100), body: clip(alerts[0].body, 500) };
  return {
    title: clip(`${alerts.length} ${lower(universeOf(universe).words.fleet)} alerts`, 100),
    body: clip(alerts.map((alert) => alert.title).join(" · "), 500),
  };
}

/**
 * Sends merged alerts no faster than one per NOTIFY_SPACING_MS.
 * `send({title, body})` returns a promise; failures are dropped quietly.
 * `universe()` names the fleet universe whose words a merged title uses.
 */
export function createNotifier({ send, now = Date.now, setTimer = setTimeout, universe = () => "space" }) {
  let pending = [];
  let refreshing = null;
  let lastSent = -Infinity;
  let timer = null;

  function schedule() {
    if (!pending.length || timer !== null || refreshing) return;
    timer = setTimer(flush, Math.max(0, lastSent + NOTIFY_SPACING_MS - now()));
  }

  function flush() {
    timer = null;
    if (refreshing) return;
    const alerts = pending.flatMap((batch) => batch.current() ? batch.alerts : []);
    pending = [];
    if (!alerts.length) return;
    lastSent = now();
    try {
      Promise.resolve(send(mergeAlerts(alerts, universe()))).catch(() => {});
    } catch {
      // A closing bridge may reject a notification synchronously.
    }
  }

  return {
    // A changed directory may retire an account before its new list arrives.
    async holdUntil(refresh) {
      refreshing = refresh;
      try {
        await refresh;
      } catch {
        if (refreshing === refresh) pending = [];
      } finally {
        if (refreshing === refresh) {
          refreshing = null;
          schedule();
        }
      }
    },
    push(alerts, current = () => true) {
      if (!alerts.length) return;
      pending.push({ alerts, current });
      schedule();
    },
  };
}

/** Holds the baseline and turns state changes into notifier pushes, in the words of `universe()`. */
export function createAlertWatcher(notifier, universe = () => "space") {
  let baseline = null;
  return {
    /** Call with each new state once the first full snapshot has arrived. */
    observe(fleet, ships) {
      const snapshot = alertSnapshot(fleet, ships);
      if (baseline === null) {
        baseline = snapshot;
        return [];
      }
      const alerts = diffAlerts(baseline, snapshot, universe());
      // Keep keys that vanished, so a ship that disappears and returns broken still alerts,
      // but only the most recent MAX_VANISHED of them.
      const vanished = [...baseline].filter(([key]) => !snapshot.has(key)).slice(-MAX_VANISHED);
      baseline = new Map([...vanished, ...snapshot]);
      notifier.push(alerts);
      return alerts;
    },
    reset() {
      baseline = null;
    },
    get size() {
      return baseline?.size ?? 0;
    },
  };
}

/**
 * One watcher per account, fleet and address, made by `make(fleet, current)`: a fleet whose
 * address changed starts a new baseline, and `retain(fleets)` forgets
 * fleets that are gone.
 */
export function createWatcherSet(make) {
  const watchers = new Map();
  const keyOf = (fleet) => `${fleet.id}\n${fleet.entry?.endpoint ?? ""}\n${fleet.entry?.scopeRevision ?? ""}`;
  return {
    for(fleet) {
      const key = keyOf(fleet);
      let watcher = watchers.get(key);
      if (!watcher) {
        watcher = make(fleet, () => watchers.get(key) === watcher);
        watchers.set(key, watcher);
      }
      return watcher;
    },
    retain(fleets) {
      const keep = new Set(fleets.map(keyOf));
      for (const key of watchers.keys()) if (!keep.has(key)) watchers.delete(key);
    },
    clear() {
      watchers.clear();
    },
    get size() {
      return watchers.size;
    },
  };
}
