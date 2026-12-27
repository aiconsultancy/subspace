/**
 * The app's clock in mock mode and in the demo. The sample data is written
 * around one moment, so the clock starts there and runs on: "today",
 * overdue marks and the timeline then agree with the data on any day.
 */

/** The moment the sample data is written around. */
export const sampleTime = "2026-12-03T17:45:00.000Z";

/** What `new Date` takes: nothing, one value, or the parts of a local time. */
type DateValues =
  | []
  | [value: number | string | Date]
  | [year: number, month: number, ...rest: number[]];

/**
 * Sets the page's `Date` to `start`, from where it runs on. Only the current
 * time changes: `new Date(value)`, `Date.parse` and `instanceof` work as
 * before. Timers and `performance.now()` are left alone.
 */
export function startClock(start: string) {
  const RealDate = globalThis.Date;
  const realNow = RealDate.now;
  const offset = RealDate.parse(start) - realNow();

  RealDate.now = () => realNow() + offset;

  globalThis.Date = new Proxy(RealDate, {
    construct: (Target, values: DateValues, NewTarget) =>
      // oxlint-disable-next-line typescript/no-unsafe-return -- `Reflect.construct` is untyped for a class with several constructors; it makes a Date.
      Reflect.construct(
        Target,
        values.length === 0 ? [Target.now()] : values,
        NewTarget,
      ),
    apply: (Target) => new Target(Target.now()).toString(),
  });
}

/** Starts the sample clock, unless the address asks for `?now=real`. */
export function startSampleClock(search: URLSearchParams) {
  if (search.get("now") !== "real") startClock(sampleTime);
}
