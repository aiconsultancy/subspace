import { labelOf } from "./model.js";

// Each universe's nouns, capitalised as they start a label. One line per
// universe, so renaming a word is a one-line change; the desktop keeps the
// same words in the Framework's FleetUniverse (avatar/universe.rs). `runner`
// is one crew member and `crew` the whole crew, or several of them.
const SPACE = Object.freeze({
  fleet: "Fleet", fleets: "Fleets", ship: "Ship", ships: "Ships", crew: "Crew",
  busy: "Crew busy", runner: "Crew member", captain: "Captain", admiral: "Rear admiral",
});

const MOVIES = Object.freeze({
  fleet: "Production", fleets: "Productions", ship: "Set", ships: "Sets", crew: "Runners",
  busy: "Runners busy", runner: "Runner", captain: "Actor", admiral: "Director",
});

const BUSINESS = Object.freeze({
  fleet: "Engineering group", fleets: "Engineering groups", ship: "Team", ships: "Teams", crew: "Engineers",
  busy: "Engineers busy", runner: "Engineer", captain: "Tech lead", admiral: "Head of engineering",
});

export function wordsFor(universe) {
  if (universe === "movies") return MOVIES;
  return universe === "business" ? BUSINESS : SPACE;
}

export const isSpace = (universe) => wordsFor(universe) === SPACE;

/** A noun as it reads inside a sentence: "Engineering group" -> "engineering group". */
export const lower = (word) => word.charAt(0).toLowerCase() + word.slice(1);

/** A noun with its indefinite article inside a sentence: "a set", "an engineer". */
export const article = (word) => `${/^[aeiou]/i.test(word) ? "an" : "a"} ${lower(word)}`;

/** A count and its noun inside a sentence: "1 set", "3 sets". */
export const counted = (count, one, many) => `${count} ${lower(count === 1 ? one : many)}`;

/** `count` crew members inside a sentence: "1 runner", "3 runners", "1 crew member", "3 crew". */
export const crewCount = (count, universe) => counted(count, wordsFor(universe).runner, wordsFor(universe).crew);

/** `count` ships inside a sentence: "1 ship", "3 teams". */
export const shipCount = (count, universe) => counted(count, wordsFor(universe).ship, wordsFor(universe).ships);
export const universeKey = (universe) => isSpace(universe) ? "space" : universe;

export function roleLabel(role, universe) {
  const words = wordsFor(universe);
  if (role === "rear_admiral") return words.admiral;
  if (role === "captain") return words.captain;
  return "Agent";
}

// A common 24px line drawing for the inspector and the stage.
const movieGlyphs = Object.freeze({
  admiral: [[5, 3, 19, 3, 19, 9, 5, 9, 5, 3], [6, 9, 6, 14], [18, 9, 18, 14], [3, 14, 21, 14], [6, 14, 18, 21], [18, 14, 6, 21]],
  captain: [[12, 2, 15, 8, 22, 9, 17, 14, 18, 21, 12, 18, 6, 21, 7, 14, 2, 9, 9, 8, 12, 2]],
  crew: [[5, 3, 10, 3, 10, 11, 5, 11, 5, 3], [14, 13, 19, 13, 19, 21, 14, 21, 14, 13], [5, 7, 10, 7], [14, 17, 19, 17]],
});

const businessGlyphs = Object.freeze({
  admiral: [[4, 21, 4, 3, 16, 3, 16, 21, 4, 21], [16, 10, 20, 10, 20, 21, 16, 21], [8, 7, 12, 7], [8, 11, 12, 11], [8, 15, 12, 15]],
  captain: [[9, 3, 15, 3, 15, 8, 9, 8, 9, 3], [12, 8, 12, 12, 6, 12, 6, 16], [12, 12, 18, 12, 18, 16], [3, 16, 9, 16, 9, 21, 3, 21, 3, 16], [15, 16, 21, 16, 21, 21, 15, 21, 15, 16]],
  crew: [[8, 6, 2, 12, 8, 18], [16, 6, 22, 12, 16, 18], [14, 4, 10, 20]],
});

export function roleGlyph(universe, role) {
  if (universe === "movies") return movieGlyphs[role];
  if (universe === "business") return businessGlyphs[role];
}

// Status words: what Movies and Business call each crew, officer and ship
// state on the stage, in the status strip and in the inspector. Space keeps
// the model's labels. A Movies lamp is its word in capitals.
const STATUS = Object.freeze({
  movies: Object.freeze({ running: "Rolling", queued: "Standby", idle: "Idle", uncertain: "Uncertain", unreachable: "Unavailable" }),
  business: Object.freeze({ running: "In progress", queued: "Waiting", idle: "Idle", uncertain: "Needs a look", unreachable: "Unavailable" }),
});

/** A state in a universe's words: "Rolling" in Movies, "In progress" in Business, "Running" in Space. */
export const statusWord = (universe, state) => STATUS[universe]?.[state] ?? labelOf(state);

// Words for work in each universe: the inspector's section titles, and the
// words only the Movies and Business boards use. Finished tasks are takes in
// Movies and done work in Business; Dailies and Delivery chart them;
// subagents are stand-ins and helpers.
const SPACE_TERMS = Object.freeze({
  current: "Current task", recent: "Recent outcomes", subagents: "Subagents", subagent: "Subagent", issues: "Issues", queued: "Queued", waiting: "Queued",
  open: "Click to warp in",
});

const MOVIES_TERMS = Object.freeze({
  queued: "Queue", waiting: "Queued", subagent: "Stand-in", open: "Click to open",
  takes: "Takes", today: "Takes today", day: "Takes, 24h", recent: "Recent takes", current: "Current take", now: "Now rolling",
  timeline: "Dailies", scene: "Scene", issues: "Scenes", subagents: "Stand-ins", monitor: "Director's monitor",
  storyboard: "Storyboard", reel: "The reel", log: "Take log",
});

const BUSINESS_TERMS = Object.freeze({
  queued: "Up next", waiting: "Waiting", subagent: "Helper", open: "Click to open",
  takes: "Done", today: "Done today", day: "Done, 24h", recent: "Recent tasks", current: "Current task",
  timeline: "Delivery", scene: "Issue", issues: "Issues", subagents: "Helpers", standup: "Standup",
  worklog: "Worklog", done: "Done", doing: "In progress", next: "Up next", look: "Needs a look",
});

const TERMS = Object.freeze({ space: SPACE_TERMS, movies: MOVIES_TERMS, business: BUSINESS_TERMS });

/** A universe's words for work; only Movies and Business have board words. */
export const termsFor = (universe) => TERMS[universeKey(universe)];
