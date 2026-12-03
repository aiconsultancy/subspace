import { sqliteComparisonKey } from "./sqlite-lowercase";

// Write helpers pair a ship name with its comparison key. Insert helpers require the name. The
// sparse update helper returns undefined for an omitted name, which drizzle leaves unchanged. Every
// SQLite ship write must use them, including agent registration and enrolment when those move over.

export function shipNameValues(ship: { readonly name: string }) {
  return { name: ship.name, nameKey: sqliteComparisonKey(ship.name) };
}

export function shipNameChanges(changes: { readonly name?: string }) {
  return {
    name: changes.name,
    nameKey: changes.name === undefined ? undefined : sqliteComparisonKey(changes.name),
  };
}
