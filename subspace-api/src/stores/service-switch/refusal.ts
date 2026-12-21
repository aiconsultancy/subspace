import { problem } from "../../problems";

export const serviceIdentitiesDisabled = () =>
  problem(409, "Service identities are unavailable in this release.");
