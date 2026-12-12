// Helpers for the board tests: tiers of the sample fleet, outcomes and
// contexts to give its crew, and the words a draw list shows.

import { fleetTier } from "../src/camera.js";
import { loadedState } from "./fixtures.js";

export const production = fleetTier("example");
export const set = { ...production, level: 1, ship: "galactica" };
export const runner = { ...set, level: 2, crew: "starbuck" };

/** An outcome that ended at `finishedAt` after ten minutes' work. */
export const task = (id, status, finishedAt, extra = {}) => ({ id, status, kind: "assignment", summary: `Task ${id}`, finishedAt, startedAt: finishedAt - 10 * 60e3, ...extra });

/** A project context retaining `recent` and counting exactly those. */
export const context = (project, recent, extra = {}) => ({ project, activity: "idle", recent, recentCount: recent.length, current: null, queued: [], queuedCount: 0, git: null, pullRequest: null, ...extra });

/** The sample state with Galactica's crew given these contexts, one list per member in turn; the rest have none. */
export async function withContexts(lists) {
  const state = await loadedState();
  const crew = state.ships.galactica.crewMembers.map((member, i) => (i < lists.length ? { ...member, activity: "idle", contexts: lists[i] } : { ...member, activity: "idle", contexts: [] }));
  return { ...state, ships: { ...state.ships, galactica: { ...state.ships.galactica, crewMembers: crew } } };
}

/** The words a draw list shows: each text and pill, and each run's parts joined by spaces. */
export const texts = (list) => list.items.flatMap((item) => (item.k === "run" ? [item.parts.map((part) => part.s).join(" ")] : item.s === undefined ? [] : [item.s]));
