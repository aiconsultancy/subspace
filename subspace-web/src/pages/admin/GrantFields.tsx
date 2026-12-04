import { Callout } from "@/components/patterns/Callout.tsx";
import {
  membershipRoles,
  roleHelp,
  roleLabels,
} from "@/integrations/admin/roster.ts";

import { selectClass } from "./styles.ts";

import type { GrantForm, GrantPerson } from "./use-grant-form.ts";
import type { AdminInitiative } from "@/integrations/admin/api.ts";

export interface GrantFieldsProps {
  readonly formId: string;
  readonly form: GrantForm;
  /** Offered when no person is fixed. */
  readonly people: readonly GrantPerson[] | null;
  /** Offered when no initiative is fixed. */
  readonly initiatives: readonly AdminInitiative[] | null;
}

function personLabel(person: GrantPerson) {
  const username = person.username ?? "";

  return username === ""
    ? person.displayName
    : `${person.displayName} (${username})`;
}

/** The Give access form's fields: person, initiative, role. */
export function GrantFields({
  formId,
  form,
  people,
  initiatives,
}: GrantFieldsProps) {
  return (
    <form
      id={formId}
      noValidate
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        void form.submit();
      }}
    >
      {form.message === null ? null : (
        <Callout tone={form.message.tone}>{form.message.text}</Callout>
      )}

      {people === null ? null : (
        <div className="flex flex-col gap-1.5">
          <label htmlFor="grant-person" className="font-medium">
            Person
          </label>
          <select
            id="grant-person"
            className={selectClass}
            value={form.personId}
            aria-invalid={form.field === "person"}
            onChange={(event) => {
              form.choosePerson(event.target.value);
            }}
          >
            <option value="">Choose a person</option>
            {people.map((item) => (
              <option key={item.id} value={item.id}>
                {personLabel(item)}
              </option>
            ))}
          </select>
        </div>
      )}

      {initiatives === null ? null : (
        <div className="flex flex-col gap-1.5">
          <label htmlFor="grant-initiative" className="font-medium">
            Initiative
          </label>
          <select
            id="grant-initiative"
            className={selectClass}
            value={form.initiativeId}
            aria-invalid={form.field === "initiative"}
            onChange={(event) => {
              form.chooseInitiative(event.target.value);
            }}
          >
            <option value="">Choose an initiative</option>
            {initiatives.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </div>
      )}

      <fieldset
        className="flex flex-col gap-2.5"
        aria-describedby={
          form.roleError === null ? undefined : "grant-role-error"
        }
      >
        <legend className="mb-1.5 font-medium">Role</legend>
        {membershipRoles.map((option) => (
          <div key={option} className="flex items-start gap-2.5">
            <input
              id={`grant-role-${option}`}
              type="radio"
              name="grant-role"
              value={option}
              checked={form.role === option}
              aria-describedby={`grant-role-${option}-help`}
              className="mt-1 accent-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring"
              onChange={() => {
                form.chooseRole(option);
              }}
            />
            <div className="flex flex-col">
              <label htmlFor={`grant-role-${option}`} className="font-semibold">
                {roleLabels[option]}
              </label>
              <p
                id={`grant-role-${option}-help`}
                className="text-xs text-muted-foreground"
              >
                {roleHelp[option]}
              </p>
            </div>
          </div>
        ))}
        {form.roleError === null ? null : (
          <p id="grant-role-error" className="text-xs text-danger">
            {form.roleError}
          </p>
        )}
      </fieldset>

      <p className="text-xs text-muted-foreground">
        Administrators are set outside this app and can’t be chosen here.
      </p>
    </form>
  );
}
