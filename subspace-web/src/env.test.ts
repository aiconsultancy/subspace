import { describe, expect, it } from "vitest";

describe("the build constants", () => {
  // As text, "false" would count as true: see `define` in `vite.config.ts`.
  it.each(["MOCK_API", "DEMO"] as const)(
    "leave %s unset in unit tests, which run as the app itself",
    (name) => {
      expect(import.meta.env[name]).toBeUndefined();
    },
  );
});
