import { beforeEach, describe, expect, it } from "vitest";

import { memoryPairingStore } from "@/lib/pairing/store.ts";
import { mintSampleInvite, sampleInvite } from "@/mocks/pairing-state.ts";
import { setAuthMode, setPersona } from "@/mocks/state.ts";
import { server } from "@/test/msw-server.ts";
import {
  mockHttp,
  pairedIn,
  probeWith,
  revokeSigner,
  whileOnline,
} from "@/test/pairing.ts";

import { AuthenticationRequiredError } from "./adapter.ts";
import { createPairingAdapter } from "./pairing-adapter.ts";

function adapterWith(store = memoryPairingStore()) {
  return { store, adapter: createPairingAdapter({ store }) };
}

describe("the pairing adapter", () => {
  beforeEach(() => {
    setAuthMode("pairing");
    setPersona("contributor");
  });

  it("needs an invite to pair", async () => {
    const { adapter } = adapterWith();

    await expect(adapter.signIn()).rejects.toThrow(TypeError);
  });

  it("pairs, then restores the account and signs tokens", async () => {
    const { adapter, store } = adapterWith();

    await expect(adapter.initialise()).resolves.toBeNull();
    await expect(
      adapter.signIn({
        kind: "pairing",
        invite: sampleInvite,
        label: "Desk laptop",
      }),
    ).resolves.toMatchObject({ name: expect.any(String) });

    const again = adapterWith(store).adapter;

    await expect(again.initialise()).resolves.toMatchObject({
      name: expect.any(String),
    });
    await expect(again.getAccessToken()).resolves.toMatch(
      /^[\w-]+\.[\w-]+\.[\w-]+$/u,
    );
  });

  it("forgets its own key, and only that, when another tab signs out", async () => {
    const { adapter, store } = adapterWith();

    await adapter.signIn({
      kind: "pairing",
      invite: sampleInvite,
      label: null,
    });
    await adapter.forgetLocally();

    await expect(pairedIn(store)).resolves.toBeNull();
    await expect(adapter.getAccessToken()).rejects.toBeInstanceOf(
      AuthenticationRequiredError,
    );

    const otherTab = adapterWith(store).adapter;

    await otherTab.signIn({
      kind: "pairing",
      invite: mintSampleInvite(),
      label: null,
    });
    await adapter.forgetLocally();

    await expect(pairedIn(store)).resolves.not.toBeNull();
  });

  it("finds out when another tab signed out and forgot the key", async () => {
    const { adapter, store } = adapterWith();

    await adapter.signIn({
      kind: "pairing",
      invite: sampleInvite,
      label: null,
    });

    const otherTab = adapterWith(store).adapter;

    await otherTab.initialise();

    await expect(otherTab.stillSignedIn?.()).resolves.toBe(true);

    await adapter.signOut();

    await expect(otherTab.stillSignedIn?.()).resolves.toBe(false);
  });

  describe("after the API refused a token", () => {
    async function paired(fetch = mockHttp().fetch) {
      const store = memoryPairingStore();
      const adapter = createPairingAdapter({ store, fetch });

      await adapter.signIn({
        kind: "pairing",
        invite: sampleInvite,
        label: null,
      });
      await adapter.getAccessToken();

      return { adapter, store };
    }

    it("forgets the key when a fresh /me is refused too", async () => {
      const { adapter, store } = await paired();

      revokeSigner(await adapter.getAccessToken());

      await expect(adapter.onUnauthorised()).resolves.toBe("unpaired");
      await expect(pairedIn(store)).resolves.toBeNull();
    });

    it("keeps the session when a fresh /me works", async () => {
      const { adapter, store } = await paired();

      await expect(adapter.onUnauthorised()).resolves.toBeNull();
      await expect(pairedIn(store)).resolves.not.toBeNull();
    });

    it("keeps the key when the API stopped pairing", async () => {
      const { adapter, store } = await paired();

      setAuthMode("dev");

      await expect(adapter.onUnauthorised()).resolves.toBe("pairingChanged");
      await expect(pairedIn(store)).resolves.not.toBeNull();
    });

    it("keeps the key when the API expects another audience", async () => {
      const { adapter, store } = await paired();

      server.use(probeWith({ audience: "https://other.example.com" }));

      await expect(adapter.onUnauthorised()).resolves.toBe("pairingChanged");
      await expect(pairedIn(store)).resolves.not.toBeNull();
    });

    it("keeps the key when /me gives no answer", async () => {
      let online = true;
      const layer = mockHttp(whileOnline(() => online));
      const { adapter, store } = await paired(layer.fetch);

      online = false;

      await expect(adapter.onUnauthorised()).resolves.toBe("expired");
      await expect(pairedIn(store)).resolves.not.toBeNull();
    });
  });

  it("asks for sign-in, keeping the key, when the API stopped pairing", async () => {
    const { adapter, store } = adapterWith();

    await adapter.signIn({
      kind: "pairing",
      invite: sampleInvite,
      label: null,
    });
    setAuthMode("dev");

    const fresh = adapterWith(store).adapter;

    await fresh.initialise();

    const error: unknown = await (async () => {
      try {
        await fresh.getAccessToken();
      } catch (caught) {
        return caught;
      }

      return null;
    })();

    expect(error).toBeInstanceOf(AuthenticationRequiredError);
    expect(error).toHaveProperty("notice", "pairingChanged");
    await expect(pairedIn(store)).resolves.not.toBeNull();
  });

  it("asks for sign-in when nothing is paired", async () => {
    const { adapter } = adapterWith();

    await expect(adapter.getAccessToken()).rejects.toBeInstanceOf(
      AuthenticationRequiredError,
    );
  });

  it("forgets the key on sign-out", async () => {
    const { adapter, store } = adapterWith();

    await adapter.signIn({
      kind: "pairing",
      invite: sampleInvite,
      label: null,
    });
    await adapter.signOut();

    await expect(pairedIn(store)).resolves.toBeNull();
  });
});
