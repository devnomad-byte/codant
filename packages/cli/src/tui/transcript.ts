import type { Seg } from "./view.js";

export interface TranscriptAnchor {
  readonly messageId: number | "intro";
  readonly offset: number;
}

export interface TranscriptRow {
  readonly anchor: TranscriptAnchor;
  readonly segments: Seg[];
}

export interface TranscriptViewport {
  readonly rows: readonly TranscriptRow[];
  readonly start: number;
  readonly capacity: number;
}

/** An absolute message anchor survives appended output and width reflow. */
export function scrollTranscript(
  view: TranscriptViewport | undefined,
  delta: number,
): TranscriptAnchor | undefined {
  if (view === undefined) return undefined;
  const bottom = Math.max(0, view.rows.length - view.capacity);
  const start = Math.max(0, Math.min(bottom, view.start + delta));
  return start === bottom ? undefined : view.rows[start]?.anchor;
}

export function anchorIndex(
  rows: readonly TranscriptRow[],
  anchor: TranscriptAnchor | undefined,
): number | undefined {
  if (anchor === undefined) return undefined;
  const matches = rows
    .map((row, index) => ({ row, index }))
    .filter((item) => item.row.anchor.messageId === anchor.messageId);
  return (
    matches.findLast((item) => item.row.anchor.offset <= anchor.offset)?.index ?? matches[0]?.index
  );
}
