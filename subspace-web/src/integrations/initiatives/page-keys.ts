import { initiativeReads } from "./read-keys.ts";

export const initiativeListKey = [...initiativeReads, "list"] as const;

export const initiativeArchiveKey = [
  ...initiativeReads,
  "including-archived",
] as const;

export const initiativeDailyUpdatesKey = (id: string) =>
  [...initiativeReads, id, "daily-updates"] as const;
