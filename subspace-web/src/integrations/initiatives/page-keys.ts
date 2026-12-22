import { initiativeKeys } from "./keys.ts";

export const initiativeListKey = [...initiativeKeys.all, "list"] as const;

export const initiativeArchiveKey = [
  ...initiativeKeys.all,
  "including-archived",
] as const;

export const initiativeDailyUpdatesKey = (id: string) =>
  [...initiativeKeys.all, id, "daily-updates"] as const;
