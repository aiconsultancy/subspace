import { useId, useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { reloadIdentity } from "@/integrations/identity/queries.ts";

import { personaLabels } from "./fixtures/people.ts";
import {
  apiModes,
  mockState,
  personas,
  readApiMode,
  readPersona,
  setApiMode,
  setPersona,
} from "./state.ts";

import type { ApiMode, Persona } from "./state.ts";

const apiLabels: Readonly<Record<ApiMode, string>> = {
  accessContract: "Access contract (scoped)",
  organisation: "Access contract, organisation mode",
};

const demo = import.meta.env.DEMO;

/** The demo offers the roles a visitor knows; the others serve tests. */
const offered: readonly Persona[] = demo
  ? ["admin", "contributor", "viewer"]
  : personas;

export interface MockToolsProps {
  /** Signed in: a change acts like a real access change at once. */
  readonly signedIn: boolean;
}

const selectClass =
  "h-8 w-full rounded-md border border-input bg-background px-2 text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-solid focus-visible:outline-ring";

/**
 * The mock build's tools, in the account menu and on the sign-in page:
 * who to be and which API to imitate. The demo offers only the former.
 */
export function MockTools({ signedIn }: MockToolsProps) {
  const { api, live, queryClient } = useServices();
  const [state, setState] = useState(mockState);
  const personaId = useId();
  const apiId = useId();

  const changed = async () => {
    setState(mockState());

    if (!signedIn) return;

    await reloadIdentity(queryClient, api);
    live.announceAccessChanged();
  };

  return (
    <fieldset className="flex flex-col gap-2 rounded-lg border border-dashed border-line bg-accent p-3 text-accent-foreground">
      <legend className="px-1 text-xs font-semibold tracking-wider uppercase">
        {demo ? "Demo" : "Mock mode"}
      </legend>
      <label htmlFor={personaId} className="text-[13px]">
        View as
      </label>
      <select
        id={personaId}
        value={state.persona}
        onChange={(event) => {
          const persona = readPersona(event.target.value);

          if (persona) setPersona(persona);

          void changed();
        }}
        className={selectClass}
      >
        {offered.map((persona) => (
          <option key={persona} value={persona}>
            {personaLabels[persona]}
          </option>
        ))}
      </select>
      {demo ? null : (
        <>
          <label htmlFor={apiId} className="text-[13px]">
            API
          </label>
          <select
            id={apiId}
            value={state.api}
            onChange={(event) => {
              const mode = readApiMode(event.target.value);

              if (mode) setApiMode(mode);

              void changed();
            }}
            className={selectClass}
          >
            {apiModes.map((mode) => (
              <option key={mode} value={mode}>
                {apiLabels[mode]}
              </option>
            ))}
          </select>
        </>
      )}
      <p className="text-xs">Sample data. Nothing is saved.</p>
    </fieldset>
  );
}
