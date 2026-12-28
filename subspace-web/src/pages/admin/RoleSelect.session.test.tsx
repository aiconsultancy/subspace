import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { AppProviders } from "@/app/AppProviders.tsx";
import { Toaster } from "@/components/patterns/Toaster.tsx";
import { apiErrorFor } from "@/lib/api/errors.ts";
import { laterMessage } from "@/test/person-access.ts";
import { createTestServices } from "@/test/services.ts";

import { RoleSelect } from "./RoleSelect.tsx";
import { roleOptions } from "./roster.ts";

const services = createTestServices();

/** A role that is always refused, while its row is there. */
function page(row: boolean) {
  return (
    <AppProviders services={services}>
      {row ? (
        <RoleSelect
          id="role"
          subject="The role"
          value="viewer"
          stale={false}
          options={roleOptions}
          onSave={async () => apiErrorFor(403, { detail: "Not allowed." })}
          explain={(error) => error.message}
        />
      ) : null}
      <Toaster />
    </AppProviders>
  );
}

async function refuse() {
  const { rerender } = render(page(true));

  await userEvent.selectOptions(screen.getByRole("combobox"), "Contributor");
  await userEvent.click(screen.getByRole("button", { name: "Change" }));
  await screen.findByRole("alert");

  return {
    goes: async () => {
      rerender(page(false));
      await laterMessage();
    },
  };
}

describe("a refused role whose row goes", () => {
  it("is not told to the next person", async () => {
    const { goes } = await refuse();
    services.sessionResets.run();
    await goes();
    expect(screen.queryByText(/^The role was not changed/u)).toBeNull();
  });

  it("is told to the same person", async () => {
    const { goes } = await refuse();
    await goes();
    expect(screen.getByText(/^The role was not changed/u)).toBeInTheDocument();
  });
});
