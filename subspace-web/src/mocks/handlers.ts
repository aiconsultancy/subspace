/**
 * Every mock handler, collected from `src/mocks/handlers/<area>.ts`. Each
 * area file exports `handlers`; add a file to add an area, without editing
 * this one or another area's file.
 */
import type { RequestHandler } from "msw";

interface HandlerModule {
  readonly handlers: readonly RequestHandler[];
}

const modules = import.meta.glob<HandlerModule>(
  ["./handlers/*.ts", "!./handlers/*.test.ts"],
  { eager: true },
);

export const handlers: readonly RequestHandler[] = Object.keys(modules)
  .toSorted()
  .flatMap((path) => modules[path]?.handlers ?? []);
