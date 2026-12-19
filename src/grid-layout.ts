export interface TileLayoutInput {
  /** Available width for the tile grid in CSS pixels. */
  containerWidth: number;
  /** Available height for the tile grid in CSS pixels. */
  containerHeight: number;
  /** Number of tiles to lay out. */
  count: number;
  /** Gap between tiles in CSS pixels. */
  gap?: number;
  /** Target width / height aspect ratio of each tile (default 4 / 3). */
  aspectRatio?: number;
  /** Minimum readable tile width before falling back to scrolling. */
  minTileWidth?: number;
  /** Minimum readable tile height before falling back to scrolling. */
  minTileHeight?: number;
  /** Maximum tile width cap (prevents a single tile from over-stretching). */
  maxTileWidth?: number;
  /** Maximum tile height cap. */
  maxTileHeight?: number;
}

export interface TileLayoutResult {
  columns: number;
  rows: number;
  tileWidth: number;
  tileHeight: number;
  gap: number;
  /** True when every tile fits inside containerHeight without scrolling. */
  fitsWithoutScroll: boolean;
}

export interface StageLayoutInput {
  /** Inner content width of `.speaker-stage` (excluding horizontal padding). */
  stageWidth: number;
  /** Inner content height of `.speaker-stage` (excluding vertical padding). */
  stageHeight: number;
  /** Total number of participant tiles in `.speaker-grid`. */
  tileCount: number;
  /** Whether the spotlight video/screen-share panel is currently visible. */
  hasSpotlight: boolean;
  /** Extra vertical space consumed by non-grid elements (hint, minimized bar, switcher). */
  reservedChromeHeight?: number;
}

export interface StageLayoutResult extends TileLayoutResult {
  /** Recommended max-height for `.spotlight-frame` when spotlight is visible, else 0. */
  spotlightMaxHeight: number;
}

const DEFAULT_ASPECT_RATIO = 4 / 3;

/**
 * Computes the optimal `(columns, rows, tileWidth, tileHeight)` for a grid of
 * participant tiles so they grow as large as possible to fill available space
 * in parallel, while shrinking gracefully when available space is reduced
 * (e.g. when spotlighting a speaker) and falling back to vertical scrolling if
 * there are too many tiles to fit at a readable minimum size.
 */
export function computeTileLayout(input: TileLayoutInput): TileLayoutResult {
  const count = Math.max(0, Math.floor(input.count));
  const width = Math.max(0, input.containerWidth);
  const height = Math.max(0, input.containerHeight);
  const gap = Math.max(0, Math.round(input.gap ?? (width < 480 ? 10 : 14)));
  const aspectRatio =
    input.aspectRatio && input.aspectRatio > 0
      ? input.aspectRatio
      : DEFAULT_ASPECT_RATIO;

  const defaultMinW = width < 480 ? 124 : 148;
  const defaultMinH = width < 480 ? 96 : 112;
  const minTileWidth = Math.max(
    64,
    Math.min(input.minTileWidth ?? defaultMinW, width || defaultMinW)
  );
  const minTileHeight = Math.max(56, input.minTileHeight ?? defaultMinH);
  const maxTileWidth = Math.max(minTileWidth, input.maxTileWidth ?? 760);
  const maxTileHeight = Math.max(minTileHeight, input.maxTileHeight ?? 570);

  if (count === 0) {
    return {
      columns: 1,
      rows: 0,
      tileWidth: Math.round(minTileWidth),
      tileHeight: Math.round(minTileHeight),
      gap,
      fitsWithoutScroll: true,
    };
  }

  // If the container hasn't been laid out yet (e.g. hidden view), return sensible defaults.
  if (width < 64 || height < 56) {
    return {
      columns: Math.min(count, 2),
      rows: Math.ceil(count / Math.min(count, 2)),
      tileWidth: Math.round(minTileWidth),
      tileHeight: Math.round(minTileHeight),
      gap,
      fitsWithoutScroll: true,
    };
  }

  const preferHorizontal = width >= height;

  let best: {
    columns: number;
    rows: number;
    tileWidth: number;
    tileHeight: number;
    area: number;
    emptySlots: number;
  } | null = null;

  for (let cols = 1; cols <= count; cols++) {
    const rows = Math.ceil(count / cols);
    const availW = (width - gap * (cols - 1)) / cols;
    const availH = (height - gap * (rows - 1)) / rows;
    if (availW <= 0 || availH <= 0) continue;

    // Fit the largest aspect-ratio-preserving tile inside (availW, availH),
    // clamped by maxTileWidth / maxTileHeight.
    let tileW = Math.min(availW, availH * aspectRatio, maxTileWidth);
    let tileH = tileW / aspectRatio;
    if (tileH > maxTileHeight) {
      tileH = maxTileHeight;
      tileW = tileH * aspectRatio;
    }

    tileW = Math.floor(tileW);
    tileH = Math.floor(tileH);

    if (tileW < minTileWidth || tileH < minTileHeight) {
      continue;
    }

    const area = tileW * tileH;
    const emptySlots = cols * rows - count;

    if (!best) {
      best = { columns: cols, rows, tileWidth: tileW, tileHeight: tileH, area, emptySlots };
      continue;
    }

    // Prefer strictly larger tile area; on ties (e.g. hitting maxTileWidth/Height),
    // prefer fewer empty cells, then alignment matching container orientation.
    const areaDiff = area - best.area;
    const isBetter =
      areaDiff > 0 ||
      (areaDiff === 0 && emptySlots < best.emptySlots) ||
      (areaDiff === 0 &&
        emptySlots === best.emptySlots &&
        (preferHorizontal ? cols > best.columns : cols < best.columns));

    if (isBetter) {
      best = { columns: cols, rows, tileWidth: tileW, tileHeight: tileH, area, emptySlots };
    }
  }

  if (best) {
    return {
      columns: best.columns,
      rows: best.rows,
      tileWidth: best.tileWidth,
      tileHeight: best.tileHeight,
      gap,
      fitsWithoutScroll: true,
    };
  }

  // Fallback: too many tiles to fit within containerHeight at minimum readable size.
  // Pick the maximum columns that fit comfortably across width and let the grid scroll.
  const maxColsByWidth = Math.max(
    1,
    Math.floor((width + gap) / (minTileWidth + gap))
  );
  const columns = Math.min(count, maxColsByWidth);
  const rows = Math.ceil(count / columns);
  const rawW = Math.floor((width - gap * (columns - 1)) / columns);
  const tileWidth = Math.min(maxTileWidth, Math.max(minTileWidth, rawW));
  const tileHeight = Math.min(
    maxTileHeight,
    Math.max(minTileHeight, Math.floor(tileWidth / aspectRatio))
  );

  return {
    columns,
    rows,
    tileWidth,
    tileHeight,
    gap,
    fitsWithoutScroll: false,
  };
}

/**
 * Computes both the spotlight frame height budget and the speaker grid tile
 * layout from the available `.speaker-stage` dimensions.
 */
export function computeStageLayout(input: StageLayoutInput): StageLayoutResult {
  const stageWidth = Math.max(0, input.stageWidth);
  const stageHeight = Math.max(0, input.stageHeight);
  const tileCount = Math.max(0, Math.floor(input.tileCount));
  const compact = stageWidth < 480;
  const stageGap = compact ? 10 : 14;
  const reservedChrome = Math.max(0, input.reservedChromeHeight ?? 0);

  if (!input.hasSpotlight) {
    const gridHeight = Math.max(0, stageHeight - reservedChrome);
    const layout = computeTileLayout({
      containerWidth: stageWidth,
      containerHeight: gridHeight,
      count: tileCount,
      gap: compact ? 10 : 14,
      aspectRatio: DEFAULT_ASPECT_RATIO,
      minTileWidth: compact ? 124 : 148,
      minTileHeight: compact ? 100 : 114,
      maxTileWidth: 780,
      maxTileHeight: 585,
    });
    return {
      ...layout,
      spotlightMaxHeight: 0,
    };
  }

  // Spotlight active: allocate primary vertical budget to the spotlight frame
  // while reserving space for the speaker tiles to shrink cleanly underneath.
  const minSpotlightTileHeight = compact ? 92 : 102;
  const minSpotlightTileWidth = compact ? 112 : 122;
  const spotlightMaxWidth = Math.min(stageWidth, 1180);
  const natural16x9Height = Math.floor((spotlightMaxWidth * 9) / 16);

  // Reserve at least one row of compact speaker tiles + gap + chrome.
  const maxAllowedSpotlightH = Math.max(
    140,
    stageHeight - minSpotlightTileHeight - stageGap - reservedChrome
  );
  const targetRatioCap = Math.floor(stageHeight * (stageWidth >= stageHeight ? 0.66 : 0.48));
  const spotlightMaxHeight = Math.max(
    140,
    Math.min(maxAllowedSpotlightH, Math.max(180, targetRatioCap))
  );
  const effectiveSpotlightHeight = Math.min(
    spotlightMaxHeight,
    natural16x9Height
  );

  const remainingHeight = Math.max(
    minSpotlightTileHeight,
    stageHeight - effectiveSpotlightHeight - stageGap - reservedChrome
  );

  const layout = computeTileLayout({
    containerWidth: stageWidth,
    containerHeight: remainingHeight,
    count: tileCount,
    gap: compact ? 8 : 12,
    aspectRatio: DEFAULT_ASPECT_RATIO,
    minTileWidth: minSpotlightTileWidth,
    minTileHeight: minSpotlightTileHeight,
    // Keep spotlight-companion tiles appropriately subordinate to the spotlight.
    maxTileWidth: compact ? 220 : 280,
    maxTileHeight: compact ? 165 : 210,
  });

  return {
    ...layout,
    spotlightMaxHeight,
  };
}
