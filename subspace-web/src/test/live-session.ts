import { expect, onTestFinished, vi } from "vitest";

import { keepSharedReads } from "@/app/shared-reads.ts";

import { liveTestTransport } from "./live-transport.ts";
import { createTestServices, signInAs } from "./services.ts";

/** A session whose stream is open and shared reads are kept, with the reads that `show` puts on screen. */
export async function openSession() {
  const live = liveTestTransport();
  const services = createTestServices({ transport: live.transport });

  await signInAs(services);

  const stops = [
    keepSharedReads(services),
    services.live.start(),
    services.live.watch(["PLAT"]),
  ];

  onTestFinished(() => {
    for (const stop of stops) stop();
  });
  await vi.waitFor(() => {
    expect(live.watched()).toContain("PLAT");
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
