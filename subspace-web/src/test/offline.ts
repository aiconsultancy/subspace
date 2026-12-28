import { onlineManager } from "@tanstack/react-query";
import { HttpResponse, http } from "msw";
import { onTestFinished } from "vitest";

import { server } from "./msw-server.ts";

/** Takes the network away until the test ends. */
export function goOffline() {
  server.use(http.all("*", () => HttpResponse.error()));
  onlineManager.setOnline(false);
  onTestFinished(() => {
    onlineManager.setOnline(true);
  });
}
