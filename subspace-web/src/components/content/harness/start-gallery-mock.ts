import { setupWorker } from "msw/browser";

import { signInForMock } from "@/mocks/browser.ts";
import { handlers } from "@/mocks/handlers.ts";
import { mockBuildMarker } from "@/mocks/markers.ts";
import { applyMockParams } from "@/mocks/state.ts";

import { galleryHandlers } from "./harness-handlers.ts";

import type { Services } from "@/app/services.ts";

/** Starts the app's mock API with the gallery's routes, and signs in as `?as=`. */
export async function startGalleryMock(services: Services) {
  const persona = applyMockParams(
    new URLSearchParams(globalThis.location.search),
  );

  const worker = setupWorker(...galleryHandlers, ...handlers);

  await worker.start({ onUnhandledRequest: "bypass", quiet: true });
  document.documentElement.dataset["mockApi"] = mockBuildMarker;

  if (persona) await signInForMock(services.auth);
}
