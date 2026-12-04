import "@testing-library/jest-dom/vitest";

import { cleanup } from "@testing-library/react";
import { toHaveNoViolations } from "jest-axe";
import { afterAll, afterEach, beforeAll, expect } from "vitest";

import { resetMockState } from "@/mocks/state.ts";

import { installDialogPolyfill } from "./dialog.ts";
import { server } from "./msw-server.ts";

expect.extend(toHaveNoViolations);

installDialogPolyfill();

beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
});

afterEach(() => {
  cleanup();
  server.resetHandlers();
  resetMockState();
  globalThis.localStorage.clear();
  globalThis.sessionStorage.clear();
});

afterAll(() => {
  server.close();
});
