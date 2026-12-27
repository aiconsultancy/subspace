import { describe, expect, it } from "vitest";

import { savedOnce } from "@/mocks/fixtures/document-seeds.ts";
import { projects } from "@/mocks/fixtures/projects.ts";

import { documentPath } from "./use-document-path.ts";

import type { ProjectDocument } from "@/integrations/documents/types.ts";

const document: ProjectDocument = {
  ...savedOnce,
  id: "sum",
  title: "How the sum is worked out",
  content: "",
  childCount: 0,
  home: null,
  path: [{ id: "guide", title: "A guide for support" }],
};

const mobile = { kind: "project", id: "mobile", name: "Mobile app" } as const;

const launch = {
  kind: "initiative",
  id: "launch",
  name: "Platform launch",
} as const;

const mobileHome = {
  project: projects.find(({ key }) => key === "MOB"),
  label: "MOB · Mobile app",
};

const launchHome = { project: undefined, label: "Platform launch initiative" };
const noHome = { project: undefined, label: null };

describe("a document's path", () => {
  it("starts at the project that is its home, whichever project it was opened in", () => {
    expect(
      documentPath({ ...document, home: mobile }, mobileHome, {}, "WEB"),
    ).toMatchObject([
      { label: "MOB · Mobile app", to: "/projects/MOB" },
      { label: "A guide for support", to: "/projects/MOB/documents/guide" },
      { label: "How the sum is worked out" },
    ]);
  });

  it("starts at the initiative that is its home", () => {
    expect(
      documentPath({ ...document, home: launch }, launchHome, {}, "WEB"),
    ).toMatchObject([
      {
        label: "Platform launch initiative",
        to: "/projects",
        search: { initiative: "launch" },
      },
      { label: "A guide for support", to: "/projects/WEB/documents/guide" },
      { label: "How the sum is worked out" },
    ]);
  });

  it("opens the pages above it by their ID when it is read without a project", () => {
    expect(
      documentPath({ ...document, home: launch }, launchHome, {}),
    ).toMatchObject([
      { label: "Platform launch initiative" },
      { label: "A guide for support", to: "/documents/guide" },
      { label: "How the sum is worked out" },
    ]);
    expect(documentPath(document, noHome, {})[0]).toMatchObject({
      label: "A guide for support",
    });
  });

  it("only names a home that the person can't open", () => {
    const home = { project: undefined, label: "Payments" };

    expect(
      documentPath({ ...document, home: mobile }, home, {}, "WEB")[0],
    ).toStrictEqual({ label: "Payments" });
  });

  it("starts at the project it was opened in when it has no home", () => {
    expect(documentPath(document, noHome, {}, "WEB")[0]).toStrictEqual({
      label: "WEB",
      to: "/projects/WEB",
    });
  });
});
