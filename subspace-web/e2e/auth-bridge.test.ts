import { expect, test } from "@playwright/test";

/**
 * Opens `/auth/callback` in a hidden frame with an answer from Microsoft,
 * as MSAL's silent renewal does, and waits on MSAL's channel for the page
 * to hand the answer back. Text, because the end-to-end tests compile
 * without the DOM library.
 */
const relayThroughFrame = `new Promise((resolve, reject) => {
  const id = "00000000-0000-4000-8000-000000000009";
  const state = btoa(JSON.stringify({ id, meta: { interactionType: "silent" } }))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
  const channel = new BroadcastChannel(id);
  const timer = setTimeout(() => {
    channel.close();
    reject(new Error("The callback page did not hand the answer back."));
  }, 10000);
  channel.onmessage = (event) => {
    clearTimeout(timer);
    channel.close();
    resolve({ version: event.data.v, payload: event.data.payload, state });
  };
  const frame = document.createElement("iframe");
  frame.hidden = true;
  frame.src = "/auth/callback#code=EXAMPLE&state=" + state;
  document.body.append(frame);
})`;

test("the callback page hands MSAL's silent renewal answer back", async ({
  page,
}) => {
  await page.goto("/sign-in?latency=0");
  await expect(
    page.getByRole("button", { name: "Sign in", exact: true }),
  ).toBeVisible();

  const answer = (await page.evaluate(relayThroughFrame)) as {
    version: number;
    payload: string;
    state: string;
  };

  expect(answer).toStrictEqual({
    version: 1,
    payload: `code=EXAMPLE&state=${answer.state}`,
    state: answer.state,
  });
});
