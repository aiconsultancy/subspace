import { setupWorker } from "msw/browser";

import { fixtureEmailDomain, mockBuildMarker } from "./markers.ts";

/** Starts the in-browser mock API (`pnpm dev:mock`). */
export async function startMockApi() {
  const worker = setupWorker();

  await worker.start({ onUnhandledRequest: "bypass", quiet: true });
  document.documentElement.dataset["mockApi"] = mockBuildMarker;
  console.info(`Mock API running; fixture people use @${fixtureEmailDomain}.`);
}
