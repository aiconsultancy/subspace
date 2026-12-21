import { problem } from "../../problems";

export const serviceIdentitiesDisabled = () =>
  problem(409, "Service identities are unavailable in this release.");

export const serviceIdentityDeactivated = () =>
  problem(
    403,
    "This service identity is deactivated. Reactivation is unavailable in this release.",
  );
