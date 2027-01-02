import { describe, expect, it } from "vitest";

import { setPersona } from "@/mocks/state.ts";
import { call, send } from "@/test/mock-requests.ts";

const path = "/projects/WEB/code-reviews";
const review = { name: "defect-review", models: ["opus"], instructions: null };

const put = async (reviews: unknown, version = 1) =>
  send("PUT", path, { version, reviews });

describe("mock code reviews", () => {
  it("saves a list at the project's version", async () => {
    await expect(put([review])).resolves.toMatchObject({ status: 200 });
    await expect(call(path)).resolves.toMatchObject({
      body: { project: "WEB", version: 2, reviews: [review] },
    });
    await expect(put([])).resolves.toMatchObject({ status: 409 });
    await expect(call("/projects/NONE/code-reviews")).resolves.toMatchObject({
      status: 404,
    });
  });

  it.each([
    ["a ready-made name that is a path", [{ ...review, name: ".env" }]],
    ["a model it cannot run", [{ ...review, models: ["fable"] }]],
    ["the same model twice", [{ ...review, models: ["sol", "sol"] }]],
    ["blank words", [{ ...review, instructions: " " }]],
    ["the same name twice", [review, review]],
  ])("refuses %s", async (_why, reviews) => {
    await expect(put(reviews)).resolves.toMatchObject({ status: 400 });
  });

  it("lets a contributor read and not write", async () => {
    setPersona("contributor");
    await expect(call(path)).resolves.toMatchObject({ status: 200 });
    await expect(put([review])).resolves.toMatchObject({ status: 403 });
  });
});
