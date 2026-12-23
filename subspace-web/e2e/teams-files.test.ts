import { expect, test } from "@playwright/test";
import { expectNoViolations, expectTheme, settled } from "./helpers.ts";
import type { Page } from "@playwright/test";

const projectFile = {
  reference: "ATT-AAAAAAAAQACAAAAAAAsAAQ",
  fileName: "Launch checklist.md",
  contentType: "text/markdown",
  sizeBytes: 4050,
  createdAt: "2026-03-19T13:42:00Z",
};

const fixtures = [
  {
    ...projectFile,
    reference: "ATT-AAAAAAAAQACAAAAAAAsAAg",
    fileName: "Navigation concepts.pdf",
    contentType: "application/pdf",
    sizeBytes: 1_940_300,
  },
  {
    ...projectFile,
    reference: "ATT-AAAAAAAAQACAAAAAAAsAAw",
    fileName: "Release timeline.xlsx",
    contentType:
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    sizeBytes: 63_188,
  },
  {
    ...projectFile,
    reference: "ATT-AAAAAAAAQACAAAAAAAsABA",
    fileName: "Welcome screen.png",
    contentType: "image/png",
    sizeBytes: 582_793,
  },
];

// Supply an offline host to the real tab renderer. The fixture never reaches a Teams service.
async function host(page: Page) {
  await page.route("**/teams-files.html*", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      body: (await response.text()).replace(
        "/src/teams-files.tsx",
        "/host-fixture.js",
      ),
    });
  });
  await page.route("**/host-fixture.js", async (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: `
 import {renderTab} from "/src/pages/teams-files/render-tab.tsx";
 const context={app:{host:{name:"TeamsModern"},theme:"default"},user:{id:"example"},chat:{id:"19:example@thread.v2"}};
 let save;
 let count=0;
 const host={
  app:{initialize:async()=>{},getContext:async()=>context,registerOnThemeChangeHandler:handler=>window.addEventListener("dark-theme",()=>handler("dark"))},
  authentication:{getAuthToken:async()=>"example-"+(++count)},
  pages:{config:{
   registerOnSaveHandler:handler=>{save=handler;},
   setConfig:async config=>{document.title=config.entityId+" "+config.contentUrl;},
   setValidityState:valid=>{if(valid) save({notifySuccess:()=>document.title+=" saved"});}
  }}
 };
 window.addEventListener("changed-chat",()=>context.chat.id="other");
 await renderTab(host);
 `,
    }),
  );
}

test("Teams config saves a stable tab without query parameters", async ({
  page,
}) => {
  await host(page);
  await page.goto("/teams-files.html?configure=true");
  await expect(
    page.getByRole("heading", { name: "Add Project files" }),
  ).toBeVisible();
  await expect(page).toHaveTitle(
    /^project-files http:\/\/localhost:\d+\/teams-files\.html saved$/u,
  );
});

test("Teams host, upload confirmation and identity changes", async ({
  page,
}) => {
  await host(page);
  const requests: string[] = [];
  const items = [...fixtures];
  await page.route("**/api/v1/teams/project-files?*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    expect(url.searchParams.get("chatId")).toBe("19:example@thread.v2");
    requests.push(request.method());
    expect(request.headers()["authorization"]).toBe(
      `Bearer example-${requests.length}`,
    );

    if (request.method() === "POST") {
      expect(request.postData()).toContain(
        'name="file"; filename="Launch checklist.md"',
      );
      expect(request.postData()).toContain("Content-Type: text/markdown");
      items.unshift(projectFile);
      await route.fulfill({ status: 201, json: projectFile });

      return;
    }

    await route.fulfill({ json: { project: "NAV", items, nextCursor: null } });
  });
  await page.setViewportSize({ width: 900, height: 550 });
  await page.goto("/teams-files.html?chatId=ignored");
  await expect(page.getByRole("heading", { name: "My uploads" })).toBeVisible();
  const input = page.getByLabel("Project attachment");
  await input.setInputFiles({
    name: "Launch checklist.md",
    mimeType: "text/plain",
    buffer: Buffer.alloc(projectFile.sizeBytes, 65),
  });
  const upload = page.getByRole("button", { name: "Upload to project" });
  await expect(upload).toBeEnabled();
  await expectTheme(page, "light");
  await expectNoViolations(page);
  await page.locator("html").dispatchEvent("dark-theme");
  await expectTheme(page, "dark");
  await settled(page.getByRole("main"));
  await expectNoViolations(page);
  await upload.click();
  await expect(
    page.getByRole("button", {
      name: "Copy reference for Launch checklist.md",
    }),
  ).toBeVisible();
  await page.setViewportSize({ width: 360, height: 720 });

  const width = await page
    .locator("html")
    .evaluate((root: { scrollWidth: number }) => root.scrollWidth);

  expect(width).toBe(360);
  await page.locator("html").dispatchEvent("changed-chat");
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByRole("alert")).toContainText("Signed out");
  expect(requests).toStrictEqual(["GET", "POST", "GET"]);
});
