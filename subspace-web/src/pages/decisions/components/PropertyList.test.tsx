import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { renderApp } from "@/test/render.tsx";

/** The people under a term of the decision's properties. */
async function peopleUnder(term: string, path: string) {
  await renderApp(path);

  const { nextElementSibling } = await screen.findByText(term);

  return nextElementSibling;
}

describe("the approvers of a decision", () => {
  it("says who has approved when everyone named must", async () => {
    await expect(
      peopleUnder("All must approve", "/decisions/D-00023-WEB"),
    ).resolves.toHaveTextContent(
      /Ada KimNot approved yet.*Rui BarrosApproved.*Jane AdeyemiApproved/u,
    );
  });

  it("gives the names alone when any one approval is enough", async () => {
    await expect(
      peopleUnder("Any can approve", "/decisions/D-00021-WEB"),
    ).resolves.toHaveTextContent(/^JAJane AdeyemiJSJoe Santos$/u);
  });
});
