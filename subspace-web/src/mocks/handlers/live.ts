/**
 * `GET /updates`: the live stream. It checks the watched projects as the
 * API does, sends `ready`, then whatever `emitLive` sends, with a keepalive
 * every 15 s, and ends after three minutes like the real server.
 */
import { HttpResponse, http } from "msw";

import { mockRoute, problem } from "@/mocks/http.ts";
import { accessMode, canReadProject } from "@/mocks/scope.ts";
import { onLive } from "@/mocks/state.ts";

import type { MockLiveEvent } from "@/mocks/state.ts";

const keepaliveMs = 15_000;
const lifetimeMs = 180_000;
const maxProjects = 64;

function frame(event: string, data: unknown) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function stream(keys: readonly string[], signal: AbortSignal) {
  const encoder = new TextEncoder();
  const cleanups: (() => void)[] = [];

  function stop() {
    for (const cleanup of cleanups.splice(0)) cleanup();
  }

  return new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (text: string) => {
        controller.enqueue(encoder.encode(text));
      };

      const forward = (event: MockLiveEvent) => {
        const key = event.data["projectKey"];

        if (
          event.event !== "accessChanged" &&
          typeof key === "string" &&
          !keys.includes(key)
        )
          return;

        if (
          event.trackerProjectKey !== undefined &&
          !canReadProject(event.trackerProjectKey)
        )
          return;

        send(frame(event.event, event.data));
      };

      const keepalive = setInterval(() => {
        send(": keepalive\n\n");
      }, keepaliveMs);

      const end = setTimeout(() => {
        stop();
        controller.close();
      }, lifetimeMs);

      cleanups.push(
        onLive(forward),
        () => {
          clearInterval(keepalive);
        },
        () => {
          clearTimeout(end);
        },
      );
      signal.addEventListener("abort", stop, { once: true });
      send(frame("ready", { projects: keys }));
    },
    cancel() {
      stop();
    },
  });
}

export const handlers = [
  http.get(
    "*/api/v1/updates",
    mockRoute(({ request }) => {
      const url = new URL(request.url);

      const keys = url.searchParams
        .getAll("project")
        .map((key) => key.toUpperCase());

      if (keys.length > maxProjects)
        return problem(400, `Watch at most ${maxProjects} projects.`);

      if (
        keys.length === 0 &&
        accessMode() !== "scoped" &&
        !url.searchParams.has("badges")
      )
        return problem(400, "Name at least one project to watch.");

      if (keys.some((key) => !canReadProject(key)))
        return problem(404, "A watched project is archived or not readable.");

      return new HttpResponse(stream(keys, request.signal), {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-store",
        },
      });
    }),
  ),
];
