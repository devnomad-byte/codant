import type { DraftImage } from "./image-draft.js";
import type { ScreenProps } from "./view.js";
import { exitBannerLines } from "./conversation-view.js";
import { ellipsize, sanitize } from "./screen-text.js";
import stringWidth from "string-width";

/** Bounded rows preserve the count on small screens and the actual attachment detail. */
export function imageDraftLines(props: ScreenProps): string[] {
  const images: readonly DraftImage[] | undefined = props.pendingImages;
  const width = props.layout.usableColumns;
  const marker = props.ascii ? "~" : "…";
  const maxRows = Math.max(1, props.layout.maxFrameRows - 4 - exitBannerLines(props).length);
  if (!images?.length || maxRows <= 0) return [];
  const rows = [
    ellipsize(
      props.ascii
        ? `Draft images ${images.length}/4 | Ctrl+D remove last`
        : `待发图片 ${images.length}/4 · Ctrl+D 移除末张`,
      width,
      marker,
    ),
  ];
  const visible = Math.min(images.length, Math.max(0, maxRows - 1));
  for (const [i, image] of images.slice(0, visible).entries()) {
    const size =
      image.sizeBytes ??
      Math.floor(image.dataB64.length / 4) * 3 -
        (image.dataB64.endsWith("==") ? 2 : image.dataB64.endsWith("=") ? 1 : 0);
    const kib = size / 1024;
    const kibLabel = Number.isInteger(kib) ? `${kib}KiB` : `~${kib.toFixed(1)}KiB`;
    const sizeLabel = size < 1024 ? `${size}B` : kibLabel;
    const suffix = ` ${sizeLabel} ${image.detail ?? "auto"}`;
    const asciiLabel = props.ascii ? image.asciiLabel : undefined;
    const name = ellipsize(
      sanitize(asciiLabel ?? image.name ?? image.label),
      Math.max(1, width - stringWidth(suffix) - 2),
      marker,
    );
    rows.push(ellipsize(`${i + 1} ${name}${suffix}`, width, marker));
  }
  if (visible < images.length)
    rows[0] = ellipsize(
      props.ascii
        ? `Draft images ${images.length}/4 | ${images.length - visible} more | /image remove`
        : `待发图片 ${images.length}/4 · 另${images.length - visible}张 · /image remove`,
      width,
      marker,
    );
  return rows;
}
