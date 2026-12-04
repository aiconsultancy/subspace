import { describe, expect, it } from "vitest";

import { formatGeneral, roundDecimal } from "./decimal.ts";
import { splitSections, tokeniseSection } from "./format-code.ts";
import {
  BUILT_IN_FORMATS,
  builtInFormat,
  formatExcelNumber,
  isDateFormat,
} from "./number-format.ts";
import { isoToSerial, serialToCalendar } from "./serial-date.ts";

describe("roundDecimal", () => {
  it.each([
    [1.005, 2, "1", "01"],
    [2.5, 0, "3", ""],
    [0.5, 0, "1", ""],
    [0.001, 2, "0", "00"],
    [9.995, 2, "10", "00"],
    [1.23e-7, 3, "0", "000"],
    [123_456_789, 0, "123456789", ""],
    [1e21, 1, "1000000000000000000000", "0"],
  ])("rounds %d to %d places as %s.%s", (value, places, whole, fraction) => {
    expect(roundDecimal(value, places)).toStrictEqual({ whole, fraction });
  });
});

describe("formatGeneral", () => {
  it.each([
    [0, "0"],
    [1, "1"],
    [-1.5, "-1.5"],
    [0.1 + 0.2, "0.3"],
    [1234.5678912345, "1234.5678912"],
    [123_456_789_012, "1.23457E+11"],
    [0.0000000005, "5E-10"],
    [-98_765_432_109_876, "-9.87654E+13"],
  ])("shows %d as %s", (value, text) => {
    expect(formatGeneral(value)).toBe(text);
  });
});

describe("splitSections", () => {
  it("splits at semicolons outside quotes, brackets and escapes", () => {
    expect(splitSections('0;"a;b"\\;[<0;1];x;y;z')).toStrictEqual([
      "0",
      '"a;b"\\;[<0;1]',
      "x",
      "y",
    ]);
  });

  it("marks conditions and unknown letters unsupported", () => {
    expect(tokeniseSection("[>100]0").supported).toBe(false);
    expect(tokeniseSection("0 B").supported).toBe(false);
    expect(tokeniseSection("[Red]0").supported).toBe(true);
  });
});

describe("formatExcelNumber with numbers", () => {
  it.each([
    [1234.5, "General", "1234.5"],
    [1234.5, "0", "1235"],
    [1234.5, "0.00", "1234.50"],
    [1_234_567.891, "#,##0", "1,234,568"],
    [1_234_567.891, "#,##0.00", "1,234,567.89"],
    [0, "#,##0.00", "0.00"],
    [999, "#,##0", "999"],
    [0.5, "#.00", ".50"],
    [0, "#,###", ""],
    [5, "000", "005"],
    [5, "??0", "  5"],
    [1.5, "0.0#", "1.5"],
    [1.25, "0.0#", "1.25"],
    [1, "0.##", "1."],
    [1.5, "0.0?", "1.5 "],
    [1_234_567, "#,##0,", "1,235"],
    [1_234_567_890, '#,##0.0,,"M"', "1,234.6M"],
    [1_234_567, "0.0,,", "1.2"],
  ])("shows %d with %s as %s", (value, code, text) => {
    expect(formatExcelNumber(value, code)).toBe(text);
  });

  it.each([
    [0.256, "0%", "26%"],
    [0.256, "0.0%", "25.6%"],
    [1, "0%", "100%"],
    [0.0005, "0.00%", "0.05%"],
  ])("shows %d with %s as a percentage %s", (value, code, text) => {
    expect(formatExcelNumber(value, code)).toBe(text);
  });

  it.each([
    [12_345, "0.00E+00", "1.23E+04"],
    [0.000123, "0.00E+00", "1.23E-04"],
    [0.000123, "0.00E-00", "1.23E-04"],
    [12_345, "0.00E-00", "1.23E04"],
    [0, "0.00E+00", "0.00E+00"],
    [9.999, "0.00E+00", "1.00E+01"],
    [12_345, "##0.0E+0", "12.3E+3"],
    [1_234_567, "##0.0E+0", "1.2E+6"],
  ])("shows %d with %s in scientific notation as %s", (value, code, text) => {
    expect(formatExcelNumber(value, code)).toBe(text);
  });

  it.each([
    [1234.5, "[$£-809]#,##0.00", "£1,234.50"],
    [-1234.5, "[$£-809]#,##0.00;[Red]-[$£-809]#,##0.00", "-£1,234.50"],
    [1234.5, '#,##0.00 "EUR"', "1,234.50 EUR"],
    [12.5, "\\$0.00", "$12.50"],
    [12.5, "[$-409]0.0", "12.5"],
    [12.5, "0.0_);(0.0)", "12.5 "],
    [-12.5, "0.0_);(0.0)", "(12.5)"],
    [12.5, "*-0.0", "12.5"],
  ])("shows %d with %s as currency or text %s", (value, code, text) => {
    expect(formatExcelNumber(value, code)).toBe(text);
  });

  it.each([
    [-5, "0", "-5"],
    [-5, "0;(0)", "(5)"],
    [0, '0;(0);"nil"', "nil"],
    [0, "0;(0);", ""],
    [-0.4, "0", "-0"],
    [-5, "0;", ""],
    [5, "0;;;@", "5"],
  ])("uses the sections for %d with %s: %s", (value, code, text) => {
    expect(formatExcelNumber(value, code)).toBe(text);
  });

  it.each([
    [5_551_234, "000-0000", "555-1234"],
    [12, "000-000", "000-012"],
    [1_234_567_890, "000-000", "1234567-890"],
  ])("places literals among the digits for %d with %s", (value, code, text) => {
    expect(formatExcelNumber(value, code)).toBe(text);
  });

  it.each([
    [1.5, "# ?/?"],
    [1.5, "[>100]0;0"],
    [1.5, "0 B"],
    [1.5, "0.0.0"],
    [1.5, "0/"],
    [1.5, "[DBNum1]0"],
    [1.5, "0.0 0"],
  ])("falls back to General for %d with the unsupported %s", (value, code) => {
    expect(formatExcelNumber(value, code)).toBe("1.5");
  });

  it("shows General, @ and text-only sections", () => {
    expect(formatExcelNumber(3.25, "@")).toBe("3.25");
    expect(formatExcelNumber(3.25, 'General" kg"')).toBe("3.25 kg");
    expect(formatExcelNumber(3, '"Total"')).toBe("Total");
    expect(formatExcelNumber(Number.NaN, "0")).toBe("NaN");
  });
});

describe("formatExcelNumber with dates", () => {
  it.each([
    [45_658, "dd/mm/yyyy", "01/01/2025"],
    [45_658, "d-mmm-yy", "1-Jan-25"],
    [45_658, "d-mmm", "1-Jan"],
    [45_658, "mmm-yy", "Jan-25"],
    [45_658, "dddd d mmmm yyyy", "Wednesday 1 January 2025"],
    [45_658, "ddd mmmmm", "Wed J"],
    [45_658, "yyyy-mm-dd", "2025-01-01"],
    [45_658, "m/d/yy", "1/1/25"],
  ])("shows serial %d with %s as %s", (serial, code, text) => {
    expect(formatExcelNumber(serial, code)).toBe(text);
  });

  it.each([
    [0.75, "h:mm", "18:00"],
    [0.75, "h:mm AM/PM", "6:00 PM"],
    [0.25, "hh:mm am/pm", "06:00 am"],
    [0.5, "h A/P", "12 P"],
    [0, "h:mm AM/PM", "12:00 AM"],
    [0.512345, "hh:mm:ss", "12:17:47"],
    [0.512345, "mm:ss.00", "17:46.61"],
    [0.512345, "h:mm:ss.000", "12:17:46.608"],
    [1.5, "[h]:mm:ss", "36:00:00"],
    [0.042, "[mm]:ss", "60:29"],
    [0.042, "[ss]", "3629"],
    [45_658.5, "dd/mm/yyyy hh:mm", "01/01/2025 12:00"],
  ])("shows time %d with %s as %s", (serial, code, text) => {
    expect(formatExcelNumber(serial, code)).toBe(text);
  });

  it("tells minutes from months", () => {
    expect(formatExcelNumber(45_658.5104, "m/d h:m")).toBe("1/1 12:14");
    expect(formatExcelNumber(45_658.5104, "mm:ss")).toBe("14:59");
  });

  it("rounds a time up into the next day", () => {
    expect(formatExcelNumber(45_658.9999999, "dd/mm/yyyy hh:mm:ss")).toBe(
      "02/01/2025 00:00:00",
    );
  });

  it("keeps Excel's 1900 leap-year day", () => {
    expect(formatExcelNumber(59, "d mmmm yyyy")).toBe("28 February 1900");
    expect(formatExcelNumber(60, "d mmmm yyyy")).toBe("29 February 1900");
    expect(formatExcelNumber(61, "dddd d mmmm yyyy")).toBe(
      "Thursday 1 March 1900",
    );
    expect(formatExcelNumber(1, "dddd d/m/yyyy")).toBe("Sunday 1/1/1900");
    expect(formatExcelNumber(0, "d/m/yyyy")).toBe("0/1/1900");
  });

  it("reads the 1904 date system", () => {
    expect(formatExcelNumber(0, "dddd dd/mm/yyyy", true)).toBe(
      "Friday 01/01/1904",
    );
    expect(formatExcelNumber(44_196, "dd/mm/yyyy", true)).toBe("01/01/2025");
  });

  it("shows impossible dates as General", () => {
    expect(formatExcelNumber(-1, "dd/mm/yyyy")).toBe("-1");
    expect(formatExcelNumber(3_000_000, "dd/mm/yyyy")).toBe("3000000");
    expect(formatExcelNumber(2_958_465, "dd/mm/yyyy")).toBe("31/12/9999");
  });

  it("knows date formats", () => {
    expect(isDateFormat("dd/mm/yyyy")).toBe(true);
    expect(isDateFormat("[h]:mm")).toBe(true);
    expect(isDateFormat("#,##0")).toBe(false);
    expect(isDateFormat('"date"0')).toBe(false);
  });
});

describe("built-in formats", () => {
  it("gives British short dates and General for unknown IDs", () => {
    expect(builtInFormat(14)).toBe("dd/mm/yyyy");
    expect(builtInFormat(22)).toBe("dd/mm/yyyy hh:mm");
    expect(builtInFormat(164)).toBe("General");
    expect(Object.keys(BUILT_IN_FORMATS)).toContain("49");
  });

  it.each([
    [3, 1234.5, "1,235"],
    [10, 0.1234, "12.34%"],
    [11, 1234.5, "1.23E+03"],
    [37, -1234, "(1,234)"],
    [12, 1.5, "1.5"],
    [47, 0.0005, "00:43.2"],
  ])("formats built-in %d", (id, value, text) => {
    expect(formatExcelNumber(value, builtInFormat(id))).toBe(text);
  });
});

describe("serial dates", () => {
  it("converts serials to calendar days", () => {
    expect(serialToCalendar(45_658, false)).toStrictEqual({
      year: 2025,
      month: 1,
      day: 1,
      weekday: 3,
    });
    expect(serialToCalendar(59, false).day).toBe(28);
  });

  it("reads ISO dates in both systems", () => {
    expect(isoToSerial("2025-01-01", false)).toBe(45_658);
    expect(isoToSerial("2025-01-01T12:00:00", false)).toBe(45_658.5);
    expect(isoToSerial("1900-01-01", false)).toBe(1);
    expect(isoToSerial("2025-01-01", true)).toBe(44_196);
    expect(isoToSerial("not a date", false)).toBeNull();
  });
});
