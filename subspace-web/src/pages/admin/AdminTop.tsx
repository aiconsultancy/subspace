import { AdminNote } from "./AdminNote.tsx";
import { StatusNotice } from "./StatusNotice.tsx";

import type { Notice } from "./StatusNotice.tsx";
import type { Ref } from "react";

export interface AdminTopProps {
  /** The result of the last change, if any. */
  readonly notice: Notice | null;
  readonly noticeRef: Ref<HTMLOutputElement>;
}

/** The top of an administration page: the sign-in note, then the last result. */
export function AdminTop({ notice, noticeRef }: AdminTopProps) {
  return (
    <div className="flex flex-col gap-4">
      <AdminNote />
      {notice === null ? null : (
        <StatusNotice ref={noticeRef} notice={notice} />
      )}
    </div>
  );
}
