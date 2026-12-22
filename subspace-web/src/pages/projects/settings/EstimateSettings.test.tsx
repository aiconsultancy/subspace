import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { projectKeys } from "@/integrations/projects/keys.ts";
import { useProject } from "@/integrations/projects/queries.ts";
import { failNext } from "@/mocks/state.ts";
import { call } from "@/test/mock-requests.ts";
import { renderWithProviders } from "@/test/render.tsx";
import { createTestServices, signInAs } from "@/test/services.ts";

import { EstimateSettings } from "./EstimateSettings.tsx";

function Example({ editable }: { readonly editable: boolean }) {
  const { data } = useProject("PLAT");

  return data ? <EstimateSettings project={data} editable={editable} /> : null;
}

async function setup(editable = true) {
  const services = createTestServices();
  await signInAs(services);
  renderWithProviders(<Example editable={editable} />, services);
  await screen.findByRole("region", { name: "Issue estimates" });

  return { user: userEvent.setup(), services };
}

describe("Estimate settings", () => {
  it("previews the mapping and writes only on explicit confirmation", async () => {
    const { user } = await setup();
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Estimate scale" }),
      "exponential",
    );
    await screen.findByText(/3 → 4 \(1 issue\)/u);
    const change = screen.getByRole("button", { name: "Change scale" });
    await user.click(change);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await expect(call("/issues/PLAT-9")).resolves.toMatchObject({
      body: { estimate: 3 },
    });
    await user.click(change);
    await user.click(screen.getByRole("button", { name: "Apply scale" }));
    await screen.findByText(/Issues remapped: 1/u);
    await expect(call("/issues/PLAT-9")).resolves.toMatchObject({
      body: { estimate: 4 },
    });
    expect(change).toBeDisabled();
  });

  it("keeps the selection on conflict without automatically resending", async () => {
    const { user } = await setup();
    await user.selectOptions(screen.getByRole("combobox"), "linear");
    await screen.findByText(/No point values will change/u);
    failNext({ method: "PUT", path: "estimate-scale", status: 409 });
    const change = screen.getByRole("button", { name: "Change scale" });
    await user.click(change);
    await user.click(screen.getByRole("button", { name: "Apply scale" }));
    await waitFor(() => {
      expect(change).toBeEnabled();
    });
    expect(screen.getByRole("combobox")).toHaveValue("linear");
    await expect(call("/projects/PLAT")).resolves.toMatchObject({
      body: { estimateScale: "notUsed", version: 1 },
    });
  });

  it("invalidates a pending confirmation when the project changes", async () => {
    const { user, services } = await setup();
    await user.selectOptions(screen.getByRole("combobox"), "exponential");
    await screen.findByText(/3 → 4/u);
    await user.click(screen.getByRole("button", { name: "Change scale" }));
    expect(screen.getByRole("alertdialog")).toBeVisible();

    await expect(
      call("/projects/PLAT/estimate-scale", {
        method: "PUT",
        body: { version: 1, scale: "linear" },
      }),
    ).resolves.toMatchObject({ status: 200 });
    await act(async () => {
      await services.queryClient.invalidateQueries({
        queryKey: projectKeys.detail("PLAT"),
      });
    });

    await screen.findByText(/Current scale: Linear/u);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByRole("combobox")).toHaveValue("exponential");
    await expect(call("/issues/PLAT-9")).resolves.toMatchObject({
      body: { estimate: 3 },
    });
  });

  it("shows a read-only scale without exposing controls", async () => {
    await setup(false);
    expect(screen.getByText("No estimates")).toBeVisible();
    expect(screen.queryByRole("combobox")).toBeNull();
  });
});
