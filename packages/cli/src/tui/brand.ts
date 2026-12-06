// 品牌字符数据。算法忠实移植自已确认的原型（codant-cli-startup.html，2026-09-20），
// 在模块加载时预计算为静态字符数据：大蚂蚁四个原地踏步姿态、小蚂蚁姿态、
// codant 字标（35/70 列两档）。ASCII 模式用 `#` 代替块字符，保留品牌文字。
// 本模块只生成字符行，不涉及颜色、终端能力或浏览器绘制。

export const ANT_WIDTH = 34;
const ANT_HEIGHT = 22;
export const POSE_COUNT = 4;

// 与原型一致的六个 5×7 字母位图（c o d a n t）。
const LETTERS: readonly (readonly string[])[] = [
  ["00000", "00000", "01111", "10000", "10000", "10000", "01111"],
  ["00000", "00000", "01110", "10001", "10001", "10001", "01110"],
  ["00001", "00001", "01111", "10001", "10001", "10001", "01111"],
  ["00000", "00000", "01110", "00001", "01111", "10001", "01111"],
  ["00000", "00000", "11110", "10001", "10001", "10001", "10001"],
  ["00100", "00100", "11111", "00100", "00100", "00101", "00010"],
];

function buildAntBitmap(phase: number): boolean[][] {
  const grid: boolean[][] = Array.from({ length: ANT_HEIGHT }, () =>
    Array.from({ length: ANT_WIDTH }, () => false),
  );
  const dot = (x: number, y: number, value = true): void => {
    const row = grid[y];
    if (row !== undefined && y >= 0 && y < ANT_HEIGHT && x >= 0 && x < ANT_WIDTH) row[x] = value;
  };
  const line = (x: number, y: number, endX: number, endY: number): void => {
    const dx = Math.abs(endX - x);
    const sx = x < endX ? 1 : -1;
    const dy = -Math.abs(endY - y);
    const sy = y < endY ? 1 : -1;
    let error = dx + dy;
    let cursorX = x;
    let cursorY = y;
    for (;;) {
      dot(cursorX, cursorY);
      if (cursorX === endX && cursorY === endY) break;
      const next = 2 * error;
      if (next >= dy) {
        error += dy;
        cursorX += sx;
      }
      if (next <= dx) {
        error += dx;
        cursorY += sy;
      }
    }
  };
  const ellipse = (cx: number, cy: number, rx: number, ry: number): void => {
    for (let y = cy - ry; y <= cy + ry; y++) {
      for (let x = cx - rx; x <= cx + rx; x++) {
        if (((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1) dot(x, y);
      }
    }
  };
  // 六足：小腿随 phase 原地踏步（步进方向公式与原型逐字一致）。
  for (let pair = 0; pair < 3; pair++) {
    const baseX = 12 + pair * 3;
    for (const side of [-1, 1]) {
      const step = (phase + pair + (side === -1 ? 1 : 0)) % 4 < 2 ? -1 : 1;
      const kneeX = baseX + (pair - 1) * 2;
      line(baseX, 10 + side, kneeX, 10 + side * 5);
      line(kneeX, 10 + side * 5, kneeX + (pair - 1) * 4 + step, 10 + side * 8);
    }
  }
  line(3, 8, 1, 5);
  line(1, 5, 0, 5);
  line(3, 12, 1, 15);
  line(1, 15, 0, 15);
  line(7, 10, 25, 10);
  ellipse(5, 10, 4, 3);
  ellipse(14, 10, 3, 2);
  ellipse(26, 10, 6, 4);
  dot(4, 9, false);
  dot(4, 11, false);
  return grid;
}

function renderHalfRows(bitmap: readonly boolean[][], ascii: boolean): string[] {
  const rows: string[] = [];
  for (let y = 0; y < bitmap.length; y += 2) {
    const upperRow = bitmap[y];
    if (upperRow === undefined) break;
    let row = "";
    for (let x = 0; x < upperRow.length; x++) {
      const upper = upperRow[x] ?? false;
      const lower = bitmap[y + 1]?.[x] ?? false;
      if (ascii) row += upper || lower ? "#" : " ";
      else row += upper ? (lower ? "█" : "▀") : lower ? "▄" : " ";
    }
    rows.push(row);
  }
  return rows;
}

function bigAntPose(phase: number, ascii: boolean): string[] {
  return renderHalfRows(buildAntBitmap(phase), ascii);
}

function smallAntPose(phase: number, ascii: boolean): string[] {
  const grid = buildAntBitmap(phase);
  const at = (y: number, x: number): boolean => grid[y]?.[x] ?? false;
  const bitmap: boolean[][] = Array.from({ length: 11 }, (_, y) =>
    Array.from({ length: 17 }, (_, x) => at(y * 2, x * 2) || at(y * 2 + 1, x * 2)),
  );
  return renderHalfRows(bitmap, ascii);
}

export const BIG_ANT_POSES: readonly string[][] = Array.from({ length: POSE_COUNT }, (_, p) =>
  bigAntPose(p, false),
);
export const BIG_ANT_POSES_ASCII: readonly string[][] = Array.from({ length: POSE_COUNT }, (_, p) =>
  bigAntPose(p, true),
);
export const SMALL_ANT_POSES: readonly string[][] = Array.from({ length: POSE_COUNT }, (_, p) =>
  smallAntPose(p, false),
);
export const SMALL_ANT_POSES_ASCII: readonly string[][] = Array.from(
  { length: POSE_COUNT },
  (_, p) => smallAntPose(p, true),
);

export function wordmark(wide: boolean, ascii: boolean): string[] {
  const scale = wide ? 2 : 1;
  const pixel = ascii ? "#" : "█";
  const template = LETTERS[0] ?? [];
  return template.map((_, row) =>
    LETTERS.map((letter) =>
      [...(letter[row] ?? "")].map((cell) => (cell === "1" ? pixel : " ").repeat(scale)).join(""),
    ).join(" ".repeat(scale)),
  );
}

export const WORDMARK_WIDE_COLUMNS = 70;
export const WORDMARK_BASE_COLUMNS = 35;
const SMALL_ANT_COLUMNS = 17;
const SMALL_ANT_GAP = 2;

export interface ColonyArt {
  readonly rows: readonly string[];
  readonly followers: number;
}

// 蚁群组合：大蚂蚁带领至多 3 只小蚂蚁（跟随者按相位错开踏步）。
// 列数不足 34 时领队降为小蚂蚁；高度预算不足时布局层也可显式要求小蚂蚁领队。
export function antColony(
  pose: number,
  columns: number,
  ascii: boolean,
  options?: { readonly smallLeader?: boolean },
): ColonyArt {
  const bigPoses = ascii ? BIG_ANT_POSES_ASCII : BIG_ANT_POSES;
  const smallPoses = ascii ? SMALL_ANT_POSES_ASCII : SMALL_ANT_POSES;
  const smallRows = 6;
  const pick = (poses: readonly string[][], index: number): readonly string[] =>
    poses[index % POSE_COUNT] ?? [];
  const leaderIsSmall = options?.smallLeader === true || columns < ANT_WIDTH;
  const leader = leaderIsSmall ? pick(smallPoses, pose) : pick(bigPoses, pose);
  const followers = leaderIsSmall
    ? Math.max(
        0,
        Math.min(
          3,
          Math.floor((columns - SMALL_ANT_COLUMNS) / (SMALL_ANT_GAP + SMALL_ANT_COLUMNS)),
        ),
      )
    : Math.max(
        0,
        Math.min(3, Math.floor((columns - ANT_WIDTH) / (SMALL_ANT_GAP + SMALL_ANT_COLUMNS))),
      );
  const smalls = Array.from({ length: followers }, (_, i) => pick(smallPoses, pose + i + 1));
  const offset = Math.floor((leader.length - smallRows) / 2);
  const rows = leader.map((row, y) => {
    let combined = row;
    for (const small of smalls) {
      const slice = y - offset;
      combined +=
        " ".repeat(SMALL_ANT_GAP) +
        (slice >= 0 && slice < small.length ? small[slice] : " ".repeat(SMALL_ANT_COLUMNS));
    }
    return combined;
  });
  return { rows, followers };
}

export function toAscii(rows: readonly string[]): string[] {
  return rows.map((row) => row.replace(/[▀▄█]/g, "#"));
}
