import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { webDocumentIds } from "@/mocks/fixtures/web/ids.ts";
import { box, openComments } from "@/test/document-comments.ts";
import { holdNextRequest } from "@/test/hold-request.ts";

import { documentPlaceQuery } from "./queries.ts";

const { brief } = webDocumentIds;

describe("writing a comment on a document", () => {
  it("does not stop the inbox from opening the document", async () => {
    const { services } = await openComments();
    const sent = holdNextRequest(`*/api/v1/documents/${brief}/comments`);

    await userEvent.type(box(), "On its way");
    await userEvent.click(screen.getByRole("button", { name: "Comment" }));

    const read = holdNextRequest(`*/api/v1/documents/${brief}`, "get");

    // As a notification does before it leaves the inbox.
    const opened = services.queryClient.query(
      documentPlaceQuery(services.api, brief),
    );

    sent.release();
    await waitFor(() => {
      expect(box()).toHaveValue("");
    });
    read.release();
    await expect(opened).resolves.toHaveProperty("document.id", brief);
  });
});
