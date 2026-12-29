import { Schema } from "effect";
import { Paragraph, passageContextLength } from "../validation";

/** A quote from a particular text, disambiguated by its neighbours. */
export const Passage = Schema.Struct({
  quote: Schema.String,
  before: Schema.String,
  after: Schema.String,
});
const context = Schema.optionalKey(Paragraph(passageContextLength));
export const PassageInput = Schema.Struct({
  quote: Paragraph(10_000).check(
    Schema.isPattern(/\S/u),
    Schema.makeFilter((value) => value.isWellFormed(), { expected: "whole characters" }),
  ),
  before: context,
  after: context,
});
