import { expect, mock, test } from "bun:test";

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
