/** Using the document templates of a project or the organisation in tests, as a person does. */
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect } from "vitest";

import { call } from "./mock-requests.ts";
import { renderApp } from "./render.tsx";

import type { DocumentTemplate } from "@/integrations/documents/types.ts";
import type { Persona } from "@/mocks/state.ts";

/** Opens a page and finds its templates once they show. */
async function openPanel(address: string, persona: Persona = "admin") {
  const app = await renderApp(address, { persona });

  const panel = within(
    await screen.findByRole("region", { name: "Document templates" }),
  );

  await waitFor(() => {
    expect(panel.queryByText("Loading the document templates")).toBeNull();
  });

  return { ...app, panel, user: userEvent.setup() };
}

export const openProject = async (key = "WEB", persona?: Persona) =>
  openPanel(`/projects/${key}/settings`, persona);

export const openOrganisation = async () => openPanel("/admin/document-types");

type Opened = Awaited<ReturnType<typeof openPanel>>;

type Panel = Opened["panel"];

/** Each row of a list as its text reads. */
export const rows = (panel: Panel, list = "Document templates") =>
  within(panel.getByRole("list", { name: list }))
    .getAllByRole("listitem")
    .map((row) => row.textContent);

export const drawer = async (name: string) =>
  within(await screen.findByRole("dialog", { name }));

/** Opens a template to edit once its text shows. */
export async function edit(user: Opened["user"], panel: Panel, title: string) {
  await user.click(await panel.findByRole("button", { name: `Edit ${title}` }));

  const form = await drawer("Edit template");

  await form.findByLabelText("Title");

  return form;
}

/** A template as the API has it. */
export const savedTemplate = async (id: string) =>
  (await call<DocumentTemplate>(`/document-templates/${id}`)).body;
