"use client";

/** Browser print trigger for the report card (no PDF service in the MVP). */
export function PrintButton() {
  return (
    <button className="btn print-hide" type="button" onClick={() => window.print()}>
      Print / Save as PDF
    </button>
  );
}
