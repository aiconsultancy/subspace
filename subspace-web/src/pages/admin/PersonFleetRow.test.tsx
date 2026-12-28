import { screen, waitFor, within } from "@testing-library/react";
import { Suspense } from "react";
import { describe, expect, it, vi } from "vitest";

import { AppProviders } from "@/app/AppProviders.tsx";
import { people } from "@/mocks/fixtures/people.ts";
import { renderWithRouter } from "@/test/router.tsx";
import { createTestServices, signInAs } from "@/test/services.ts";

import { PersonFleetAccess } from "./PersonFleetAccess.tsx";

import type { Persona } from "@/mocks/state.ts";
import type { AccessPerson } from "./PersonAccessLines.tsx";

/** The reader's own role on the Example fleet, which People does not open. */
async function ownRole(persona: Persona, person: AccessPerson) {
  const services = createTestServices();
  await signInAs(services, persona);
  await renderWithRouter(
    <AppProviders services={services}>
      <Suspense>
        <PersonFleetAccess
          person={person}
          panel={{
            onWaiting: vi.fn<() => void>(),
            onSaved: vi.fn<() => void>(),
            isOpen: () => true,
          }}
        />
      </Suspense>
    </AppProviders>,
  );

  return screen.findByRole("combobox", { name: "Example fleet" });
}

describe("the reader's own fleet role", () => {
  it("offers an administrator without a grant nothing for themselves", async () => {
    const role = await ownRole("admin", people.ada);
    expect(within(role).getAllByRole("option")).toHaveLength(1);
    expect(role).toHaveDisplayValue("Observer from All members");
  });

  it("lets a fleet administrator give up a permission, not take another", async () => {
    const role = await ownRole("contributor", people.rui);
    expect(role).toHaveValue("fleetAdmin");
    expect(
      screen.getByRole("checkbox", { name: "Allow pairing" }),
    ).toBeEnabled();
    expect(
      screen.getByRole("checkbox", { name: "Allow provider management" }),
    ).toBeDisabled();
    // The Training fleet is not theirs to manage.
    await waitFor(() => {
      expect(screen.queryByText(/Training fleet/u)).toBeNull();
    });
  });
});
