import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { UploadList } from "./UploadList.tsx";

describe("upload list", () => {
  it("offers Cancel for waiting and active attachments", async () => {
    const cancel = vi.fn<(id: number) => void>();
    const user = userEvent.setup();

    render(
      <UploadList
        label="Files being added"
        cancellable
        onDismiss={cancel}
        entries={[
          { id: 1, name: "one.md", size: 8, state: "sending", percent: 20 },
          { id: 2, name: "two.md", size: 9, state: "queued" },
        ]}
      />,
    );
    expect(screen.getByText("Queued")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Cancel two.md" }));
    await user.click(screen.getByRole("button", { name: "Cancel one.md" }));
    expect(cancel.mock.calls).toStrictEqual([[2], [1]]);
  });
});
