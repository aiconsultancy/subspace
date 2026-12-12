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
