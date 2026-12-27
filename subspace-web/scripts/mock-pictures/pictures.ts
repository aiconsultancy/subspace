/** Every picture `make.ts` draws, and the frame around each page. */
export interface Picture {
  /** The page in `pages/` and the file in `src/mocks/assets/`. */
  readonly name: string;
  readonly format: "png" | "webp";
  readonly width: number;
  readonly height: number;
  /** Device pixels for each CSS pixel. */
  readonly scale: number;
  readonly shell?: "phone-canvas" | "phone-shell" | "shell";
  /** The side bar entry to mark as current. */
  readonly section?: string;
}

function desktop(
  name: string,
  section: string,
  height: number,
  format: Picture["format"] = "webp",
): Picture {
  return {
    name,
    format,
    section,
    shell: "shell",
    width: 1180,
    height,
    scale: format === "png" ? 1 : 1.25,
  };
}

function phone(name: string, height = 760): Picture {
  return {
    name,
    format: "webp",
    shell: "phone-shell",
    width: 390,
    height,
    scale: 1.75,
  };
}

/** A phone on a wide canvas, so a document shows it at a phone's size. */
function phoneOnCanvas(name: string, height: number): Picture {
  return {
    name,
    format: "webp",
    shell: "phone-canvas",
    width: 980,
    height,
    scale: 1.5,
  };
}

export const pictures: readonly Picture[] = [
  desktop("invoices-before", "Billing", 520),
  desktop("invoices-after", "Billing", 680),
  phone("invoices-mobile"),
  desktop("change-plan-wide-r2", "Billing", 600),
  desktop("change-plan-wide-r3", "Billing", 560),
  phoneOnCanvas("change-plan-narrow-r2", 900),
  phoneOnCanvas("change-plan-narrow-r3", 780),
  {
    name: "receipt-email",
    format: "webp",
    width: 760,
    height: 700,
    scale: 1.5,
  },
  desktop("receipt-settings", "Billing", 560),
  desktop("usage-before", "Usage", 640),
  desktop("usage-after", "Usage", 640),
  {
    name: "usage-timings",
    format: "webp",
    width: 900,
    height: 400,
    scale: 1.5,
  },
  desktop("sessions-draft", "Security", 520, "png"),
  desktop("sessions", "Security", 520, "png"),
  desktop("session-detail", "Security", 520, "png"),
  desktop("board-before", "Boards", 520, "png"),
  desktop("board-after", "Boards", 520, "png"),
  { name: "update-stream", format: "png", width: 860, height: 360, scale: 1 },
  desktop("overview", "Overview", 520, "png"),
  phone("phone-offline"),
  phone("phone-passkey"),
  {
    name: "store-listing",
    format: "png",
    width: 1024,
    height: 500,
    scale: 1,
  },
];
