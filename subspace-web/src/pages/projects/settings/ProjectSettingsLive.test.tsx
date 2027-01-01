import { act, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { renderLive } from "@/test/live-transport.ts";
import { send } from "@/test/mock-requests.ts";

const nameInput = () => screen.findByRole("textbox", { name: "Project name" });

describe("open project settings", () => {
  it("become read-only when somebody archives the project elsewhere", async () => {
    const { live } = await renderLive("/projects/PLAT/settings");

    await expect(nameInput()).resolves.toBeEnabled();
    await send("POST", "/projects/PLAT/archive", { version: 1 });
    act(live.directoryChanged);
    await screen.findByRole("button", { name: "Restore project" });
    await expect(nameInput()).resolves.toBeDisabled();
  });
});
