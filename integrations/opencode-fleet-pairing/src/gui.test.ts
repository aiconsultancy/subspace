import { expect, mock, spyOn, test } from "bun:test";

test("a locked keyring preserves server identities and unlock refreshes the inventory", async () => {
  let locked = true;
  const pairingId = "1b7b7ef8-64ec-42b2-82e5-0ebf23e9c801";
  const key = "https://api.example.test/fleet";
  const officer = {
    id: "officer-code-aster",
    name: "Aster",
    origin: "https://aster.fleet.example.test",
    password: `sp1.${pairingId.replaceAll("-", "")}.${"x".repeat(43)}`,
  };
  const fleet = { key, pairingId, expiresAt: new Date(Date.now() + 60_000).toISOString(), servers: [officer] };
  const inventory = { sealed: "c2VhbGVk", officers: [{ id: `${key}:${officer.id}`, name: officer.name }] };
  const write = mock(() => {});
  const changed = mock(() => {});
  mock.module("electron", () => ({ safeStorage: {
    isEncryptionAvailable: () => !locked,
    getSelectedStorageBackend: () => "gnome_libsecret",
    decryptString: () => JSON.stringify([fleet]),
    encryptString: (value: string) => Buffer.from(value),
  } }));

  const { default: plugin } = await import("./gui");
  type Main = NonNullable<typeof plugin.main>;
  type State = { officers: typeof inventory.officers; fleets: (typeof fleet)[] | null };
  let provider!: { state(): State; unlock(): boolean; pair(link: string): Promise<number> };
  const fixture = {
    id: "subspace-fleet-opencode-pairing",
    storage: { store: () => ({ value: inventory, set: write }) },
    provide: (_contract: unknown, handlers: typeof provider) => {
      provider = handlers;
      return { changed };
    },
  };
  await plugin.main!(fixture as unknown as Parameters<Main>[0]);

  expect(provider.state()).toEqual({ officers: inventory.officers, fleets: null });
  expect(provider.unlock()).toBe(false);
  await expect(provider.pair("fixture")).rejects.toThrow("Unlock your system credential store");
  expect(write).not.toHaveBeenCalled();
  expect(changed).not.toHaveBeenCalled();

  locked = false;
  expect(provider.unlock()).toBe(true);
  expect(provider.state()).toEqual({ officers: inventory.officers, fleets: [fleet] });
  expect(changed).toHaveBeenCalledTimes(1);
  expect(write).not.toHaveBeenCalled();

  const secondId = "8a4d49ce-b996-44d2-8b2c-d958bc47274e";
  const servers = ["birch", "cedar", "dune", "elm", "fir"].map((name, index) => ({
    id: `officer-code-${name}`, name, origin: `https://${name}.fleet.example.test`,
    password: `sp1.${secondId.replaceAll("-", "")}.${String(index).repeat(43)}`,
  }));
  const fetchFleet = spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({ pairingId: secondId, expiresAt: fleet.expiresAt, servers }),
  );
  try {
    const newLink = `https://api.example.test/api/v1/fleets/${secondId}/opencode-pairings/redeem#${"y".repeat(43)}`;
    expect(await provider.pair(newLink)).toBe(5);
    expect(fetchFleet).toHaveBeenCalledTimes(1);
    expect(provider.state().fleets?.map(({ servers }) => servers.length)).toEqual([1, 5]);
  } finally {
    fetchFleet.mockRestore();
  }
});

test.each(["@aiconsultancy/subspace-fleet", "subspace-fleet-opencode-pairing"])(
  "both processes use the installed plugin ID %s for pairing",
  async (id) => {
    mock.module("electron", () => ({ safeStorage: {} }));
    const { default: plugin } = await import("./gui");
    const provide = mock(() => ({ changed() {} }));
    const use = mock(() => () => ({ status: "inactive" }));
    const main = { id, storage: { store: () => ({ value: { sealed: "", officers: [] } }) }, provide };
    const window = { id, app: { platform: "desktop" }, use, add() {} };

    await plugin.main!(main as unknown as Parameters<NonNullable<typeof plugin.main>>[0]);
    plugin.setup!(window as unknown as Parameters<NonNullable<typeof plugin.setup>>[0]);

    expect(provide).toHaveBeenCalledWith(expect.objectContaining({ id }), expect.anything());
    expect(use).toHaveBeenCalledWith(expect.objectContaining({ id }));
  },
);
