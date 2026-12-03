import { sqliteComparisonKey } from "./sqlite-lowercase";

// Write helpers pair an agent's display name with its comparison key, as sqlite-ship-name does for
// ships. Every SQLite write that sets an agent's display name or rank must use them. A person's row
// takes neither, and the users CHECK refuses an agent without a key or a person with one.

export function agentNameValues(agent: { readonly name: string }) {
  return { displayName: agent.name, agentNameKey: sqliteComparisonKey(agent.name) };
}
