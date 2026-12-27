import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { people } from "@/mocks/fixtures/people.ts";
import { changeAnswer } from "@/test/msw-server.ts";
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
      /Ada KimNot answered yet.*Rui BarrosApproved.*Jane AdeyemiApproved/u,
    );
  });

  it("marks no one as waiting when any one approval is enough", async () => {
    await expect(
      peopleUnder("Any can approve", "/decisions/D-00021-WEB"),
    ).resolves.toHaveTextContent(/^JAJane AdeyemiJSJoe Santos$/u);
  });

  it("marks only the person whose approval was enough", async () => {
    const path = "/decisions/D-00021-WEB";

    await changeAnswer<{ approvalProgress: object }>(
      path,
      ({ approvalProgress }) => ({
        status: "accepted",
        approvalProgress: { ...approvalProgress, approvedBy: [people.jane.id] },
      }),
    );

    await expect(
      peopleUnder("Any can approve", path),
    ).resolves.toHaveTextContent(/^JAJane AdeyemiApprovedJSJoe Santos$/u);
  });
});
