import { createEvent, fireEvent } from "@testing-library/react";
import { beforeEach, describe, expect, it, onTestFinished } from "vitest";

import { refuseStrayFiles } from "./stray-files.ts";

const file = ["Files"];

/** What Chrome lists for a picture dragged from a page. */
const picture = ["text/uri-list", "text/html", "Files"];

function show(html: string) {
  document.body.innerHTML = html;

  return document.body.firstElementChild ?? document.body;
}

describe("files dropped where nothing takes them", () => {
  beforeEach(() => {
    onTestFinished(refuseStrayFiles(document));
    onTestFinished(() => {
      document.body.replaceChildren();
    });
  });

  it.each(["dragEnter", "dragOver", "drop"] as const)(
    "are refused on %s",
    (moment) => {
      const dataTransfer = { types: file, dropEffect: "copy" };
      const event = createEvent[moment](show("<p>Text</p>"), { dataTransfer });

      fireEvent(document.body, event);
      expect(event.defaultPrevented).toBe(true);
      expect(dataTransfer.dropEffect).toBe("none");
    },
  );

  it.each([
    { what: "a file on a field", types: file, html: "<textarea></textarea>" },
    { what: "a picture on text", types: picture, html: "<p>Text</p>" },
    {
      what: "a picture on a field that is read-only",
      types: picture,
      html: "<textarea readonly></textarea>",
    },
  ])("refuses $what", ({ types, html }) => {
    expect(fireEvent.drop(show(html), { dataTransfer: { types } })).toBe(false);
  });

  it.each([
    {
      what: "a picture on a field",
      types: picture,
      html: "<textarea></textarea>",
    },
    {
      what: "a picture on an editor",
      types: picture,
      html: '<div contenteditable="true"></div>',
    },
    { what: "text", types: ["text/plain"], html: "<p>Text</p>" },
  ])("leaves $what to the browser", ({ types, html }) => {
    expect(fireEvent.drop(show(html), { dataTransfer: { types } })).toBe(true);
  });
});
