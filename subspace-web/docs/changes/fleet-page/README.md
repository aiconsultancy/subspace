# One page per fleet

Under **Admin → Fleets**, **Fleet access** and **Fleet activity** now read as
two tabs of one page. The fleet you choose is in the same place on both.

- **Services** take one line, which lists those configured for the fleet.
  They had five, where "Unavailable" meant not configured. The API does not
  report whether a service is up, so the line does not say.
- **Your effective access** takes the full width, with its five permissions
  side by side.
- **Failures first.** The **Fleet activity** tab opens on failed activity and
  says so. **All activity** is the button beside it, and the other outcomes
  follow. They replace the Outcome list. A link to the page without an
  outcome still shows everything, and so does **Clear filters**.
- **On a phone** the event type and repository fold behind one **Filters**
  button, [as on other pages](../phone-filters/README.md). The outcomes stay
  in sight.

Only administrators can open Fleet activity, as before.

The captures are from mock mode in Chromium.
