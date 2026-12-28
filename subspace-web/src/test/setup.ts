import "@testing-library/jest-dom/vitest";

import { cleanup, configure } from "@testing-library/react";
import { toHaveNoViolations } from "jest-axe";
import { toast } from "sonner";
import { afterAll, afterEach, beforeAll, expect } from "vitest";

import { resetMockState } from "@/mocks/state.ts";

import { installDialogPolyfill } from "./dialog.ts";
import { server } from "./msw-server.ts";

expect.extend(toHaveNoViolations);

installDialogPolyfill();

/*
 * How long `findBy*` and `waitFor` wait. A page's first render takes longer
 * than Testing Library's own 1,000 ms when other work loads the machine.
 * `testTimeout` in `vite.config.ts` stays well above it, so that a missing
 * element fails with Testing Library's message, not a bare test timeout.
 */
configure({ asyncUtilTimeout: 5000 });

beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
});

afterEach(() => {
  cleanup();
  // Messages outlast the page, and would show in the next test.
  toast.dismiss();
  server.resetHandlers();
  resetMockState();
  globalThis.localStorage.clear();
  globalThis.sessionStorage.clear();
});

afterAll(() => {
  server.close();
});
