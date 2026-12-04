import { beforeEach, describe, expect, it, vi } from "vitest";

import { memoryPairingStore } from "@/lib/pairing/store.ts";
import { sampleInvite } from "@/mocks/pairing-state.ts";
import { setAuthMode, setPersona } from "@/mocks/state.ts";
import { pairedIn } from "@/test/pairing.ts";

import { AuthenticationRequiredError } from "./adapter.ts";
import { createPairingAdapter } from "./pairing-adapter.ts";

function adapterWith(store = memoryPairingStore()) {
  const openPairingPage = vi.fn<() => void>();

  return {
    store,
    openPairingPage,
    adapter: createPairingAdapter({ store, openPairingPage }),
  };
}

describe("the pairing adapter", () => {
  beforeEach(() => {
    setAuthMode("pairing");
    setPersona("contributor");
  });

  it("opens the pairing page to sign in without an invite", async () => {
    const { adapter, openPairingPage } = adapterWith();

    void adapter.signIn();
    await Promise.resolve();

    expect(openPairingPage).toHaveBeenCalledTimes(1);
  });

  it("pairs, then restores the account and signs tokens", async () => {
    const { adapter, store } = adapterWith();

    await expect(adapter.initialise()).resolves.toBeNull();
    await expect(
      adapter.signIn({ invite: sampleInvite, label: "Desk laptop" }),
    ).resolves.toMatchObject({ name: expect.any(String) });

    const again = adapterWith(store).adapter;

    await expect(again.initialise()).resolves.toMatchObject({
      name: expect.any(String),
    });
    await expect(again.getAccessToken()).resolves.toMatch(
      /^[\w-]+\.[\w-]+\.[\w-]+$/u,
    );
  });

  it("forgets the key on a 401 and says the browser was unpaired", async () => {
    const { adapter, store } = adapterWith();

    await adapter.signIn({ invite: sampleInvite, label: null });
    await adapter.getAccessToken();
    adapter.onUnauthorised();

    expect(adapter.unauthorisedNotice?.()).toBe("unpaired");
    await vi.waitFor(async () => {
      await expect(pairedIn(store)).resolves.toBeNull();
    });
  });

  it("keeps the key when it asked for sign-in itself", async () => {
    const { adapter, store } = adapterWith();

    await adapter.signIn({ invite: sampleInvite, label: null });
    setAuthMode("dev");

    const fresh = adapterWith(store).adapter;

    await fresh.initialise();
    await expect(fresh.getAccessToken()).rejects.toBeInstanceOf(
      AuthenticationRequiredError,
    );
    fresh.onUnauthorised();

    expect(fresh.unauthorisedNotice?.()).toBe("expired");
    await expect(pairedIn(store)).resolves.not.toBeNull();
  });

  it("asks for sign-in when nothing is paired", async () => {
    const { adapter } = adapterWith();

    await expect(adapter.getAccessToken()).rejects.toBeInstanceOf(
      AuthenticationRequiredError,
    );
    adapter.onUnauthorised();

    expect(adapter.unauthorisedNotice?.()).toBe("expired");
  });

  it("forgets the key on sign-out", async () => {
    const { adapter, store } = adapterWith();

    await adapter.signIn({ invite: sampleInvite, label: null });
    await adapter.signOut();

    await expect(pairedIn(store)).resolves.toBeNull();
  });
});
