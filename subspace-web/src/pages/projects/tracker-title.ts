/**
 * A tracker's title on its project's overview, where the project name is
 * already the page title: "Platform API: billing exports" in Platform API
 * becomes "Billing exports". Only a leading prefix of up to five words that
 * starts with the project's name and ends in ": " is dropped.
 */
export function trackerCardTitle(title: string, projectName: string) {
  const name = projectName.trim().toLocaleLowerCase("en-GB");
  const colon = title.indexOf(": ");

  if (name === "" || colon === -1) return title;

  const prefix = title.slice(0, colon);
  const rest = title.slice(colon + 2).trim();

  if (
    rest === "" ||
    !prefix.toLocaleLowerCase("en-GB").startsWith(name) ||
    prefix.trim().split(/\s+/u).length > 5
  )
    return title;

  return `${rest.charAt(0).toLocaleUpperCase("en-GB")}${rest.slice(1)}`;
}
