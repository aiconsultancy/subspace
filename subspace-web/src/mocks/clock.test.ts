import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { sampleTime, startClock, startSampleClock } from "./clock.ts";

const RealDate = globalThis.Date;
const realNow = RealDate.now;
const day = 86_400_000;

describe("the sample clock", () => {
  let elapsed = 0;

  beforeEach(() => {
    elapsed = 1000;
    RealDate.now = () => elapsed;
  });

  afterEach(() => {
    globalThis.Date = RealDate;
    RealDate.now = realNow;
  });

  it("starts at the given moment and runs on", () => {
    startClock(sampleTime);

    expect(new Date().toISOString()).toBe(sampleTime);

    elapsed += day;

    expect(new Date().toISOString()).toBe("2026-12-04T17:45:00.000Z");
    expect(Date.now()).toBe(Date.parse(sampleTime) + day);
  });

  it("leaves every other use of Date as it was", () => {
    startClock(sampleTime);

    const given = new Date("2020-01-02T03:04:05.000Z");

    expect(given.toISOString()).toBe("2020-01-02T03:04:05.000Z");
    expect(given).toBeInstanceOf(Date);
    expect(new Date(2020, 0, 2).getDate()).toBe(2);
    expect(Date.UTC(1970, 0, 2)).toBe(day);
  });

  it("keeps a class that extends Date working", () => {
    class Deadline extends Date {}

    startClock(sampleTime);

    class LateDeadline extends Date {}

    expect(new Deadline()).toBeInstanceOf(Deadline);
    expect(new LateDeadline()).toBeInstanceOf(LateDeadline);
    expect(new LateDeadline().toISOString()).toBe(sampleTime);
  });

  it("keeps the real time when the address asks for it", () => {
    startSampleClock(new URLSearchParams("now=real"));

    expect(Date.now()).toBe(1000);
  });
});
