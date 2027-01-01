import { expect, onTestFinished, vi } from "vitest";

import { keepSharedReads } from "@/app/shared-reads.ts";
import { dropRefreshes } from "@/integrations/live/refresh.ts";

import { liveTestTransport } from "./live-transport.ts";
import { createPageServices } from "./services.ts";

/** A session whose stream is open and shared reads are kept, with the reads that `show` puts on screen. */
export async function openSession(projects: readonly string[] = ["PLAT"]) {
  const live = liveTestTransport();
  const services = await createPageServices({ transport: live.transport });

  const stops = [
    keepSharedReads(services),
    services.live.start(),
    services.live.watch(projects),
  ];

  onTestFinished(() => {
    for (const stop of stops) stop();

    dropRefreshes(services.queryClient);
  });
  await vi.waitFor(() => {
    expect(services.live.getStatus()).toBe("live");
    expect(live.watched()).toStrictEqual(projects);
  });

  return {
    ...services,
    stream: live,
    show: (observer: {
      readonly subscribe: (listener: () => void) => () => void;
    }) => {
      stops.push(observer.subscribe(() => {}));
    },
  };
}
