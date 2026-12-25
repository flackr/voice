import type { LayoutMode } from './settings.ts';

export interface TileLayoutInput {
  /** Available width for the tile grid in CSS pixels. */
  containerWidth: number;
  /** Available height for the tile grid in CSS pixels. */
  containerHeight: number;
  /** Number of tiles to lay out. */
  count: number;
  /** Gap between tiles in CSS pixels. */
  gap?: number;
  /** Explicit fixed width / height aspect ratio of each tile (omitted = device-adaptive). */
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
  /** Whether the spotlight video/speaker panel is currently visible. */
  hasSpotlight: boolean;
  /** Extra vertical space consumed by non-grid elements (hint, minimized bar, switcher). */
  reservedChromeHeight?: number;
}

export type SpotlightTilesPlacement = 'bottom' | 'right';

export interface StageLayoutResult extends TileLayoutResult {
  /** Recommended width for `.spotlight-frame` when spotlight is visible, else 0. */
  spotlightWidth: number;
  /** Recommended height for `.spotlight-frame` when spotlight is visible, else 0. */
  spotlightHeight: number;
  /** Alias for spotlightHeight for callers reading the vertical spotlight budget. */
  spotlightMaxHeight: number;
  /** Placement of companion tiles relative to the spotlight ('bottom' or 'right'). */
  spotlightTilesPlacement: SpotlightTilesPlacement;
  /** Width reserved for the companion tile rail when placed on the right, else 0. */
  railWidth: number;
}

export interface SpotlightCandidate {
  id: string;
  kind: 'screen' | 'participant';
  isLocal?: boolean;
  speaking?: boolean;
  hasVideo?: boolean;
}

export interface SpotlightResolutionInput {
  layoutMode: LayoutMode;
  candidates: SpotlightCandidate[];
  pinnedId: string | null;
  tempFocusedId: string | null;
  lastActiveSpeakerId: string | null;
  tiledSpotlightMinimized: boolean;
}

export interface SpotlightResolutionResult {
  targetId: string | null;
  isPinned: boolean;
  isTempFocused: boolean;
  nextLastActiveSpeakerId: string | null;
}

const MIN_TILE_ASPECT = 0.68;
const MAX_TILE_ASPECT = 16 / 9;
const MAX_SPOTLIGHT_ASPECT = 21 / 9;

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

/**
 * Picks a device/viewport-friendly target tile aspect ratio based on the
 * container's orientation so portrait phones get taller tiles and widescreen
 * desktops get wider tiles.
 */
export function computeDeviceOptimalAspectRatio(
  containerWidth: number,
  containerHeight: number
): number {
  if (containerWidth <= 0 || containerHeight <= 0) {
    return 4 / 3;
  }
  const containerAspect = containerWidth / containerHeight;
  if (containerAspect < 1) {
    // Portrait phone/tablet: stay portrait-leaning so tiles fill vertical space well.
    return clamp(containerAspect * 1.15, MIN_TILE_ASPECT, 1.05);
  }
  // Landscape desktop/tablet: lean toward 4:3 .. 16:9 matching the viewport.
  return clamp(containerAspect * 0.85, 1.15, MAX_TILE_ASPECT);
}

/**
 * Resolves which candidate (screen share or participant) should occupy the
 * large spotlight view, honoring hard-pin, temporary focus, screen shares,
 * and sticky active-speaker selection.
 */
export function resolveSpotlightTarget(
  input: SpotlightResolutionInput
): SpotlightResolutionResult {
  const byId = new Map<string, SpotlightCandidate>();
  for (const c of input.candidates) {
    byId.set(c.id, c);
  }

  // Track sticky active speaker among remote participants first.
  const speakingRemote = input.candidates.find(
    (c) => c.kind === 'participant' && !c.isLocal && c.speaking
  );
  let nextLastActiveSpeakerId: string | null = null;
  if (speakingRemote) {
    nextLastActiveSpeakerId = speakingRemote.id;
  } else if (
    input.lastActiveSpeakerId &&
    byId.has(input.lastActiveSpeakerId)
  ) {
    nextLastActiveSpeakerId = input.lastActiveSpeakerId;
  }

  if (input.layoutMode === 'tiled') {
    if (input.tiledSpotlightMinimized) {
      return {
        targetId: null,
        isPinned: false,
        isTempFocused: false,
        nextLastActiveSpeakerId,
      };
    }
    if (input.pinnedId && byId.has(input.pinnedId)) {
      return {
        targetId: input.pinnedId,
        isPinned: true,
        isTempFocused: false,
        nextLastActiveSpeakerId,
      };
    }
    const screen = input.candidates.find((c) => c.kind === 'screen');
    if (screen) {
      return {
        targetId: screen.id,
        isPinned: false,
        isTempFocused: false,
        nextLastActiveSpeakerId,
      };
    }
    return {
      targetId: null,
      isPinned: false,
      isTempFocused: false,
      nextLastActiveSpeakerId,
    };
  }

  // Spotlight layout mode:
  // 1. Hard-pinned target stays locked even when clicking other tiles or someone else speaks.
  if (input.pinnedId && byId.has(input.pinnedId)) {
    return {
      targetId: input.pinnedId,
      isPinned: true,
      isTempFocused: false,
      nextLastActiveSpeakerId,
    };
  }

  // 2. Temporarily focused target (set when tapping/clicking any tile in spotlight mode).
  if (input.tempFocusedId && byId.has(input.tempFocusedId)) {
    return {
      targetId: input.tempFocusedId,
      isPinned: false,
      isTempFocused: true,
      nextLastActiveSpeakerId,
    };
  }

  // 3. Active screen share takes priority in auto spotlight.
  const screen = input.candidates.find((c) => c.kind === 'screen');
  if (screen) {
    return {
      targetId: screen.id,
      isPinned: false,
      isTempFocused: false,
      nextLastActiveSpeakerId,
    };
  }

  // 4. Current / sticky active remote speaker.
  if (nextLastActiveSpeakerId && byId.has(nextLastActiveSpeakerId)) {
    return {
      targetId: nextLastActiveSpeakerId,
      isPinned: false,
      isTempFocused: false,
      nextLastActiveSpeakerId,
    };
  }

  // 5. Fallback: remote participant with video -> first remote participant -> local participant.
  const remoteVideo = input.candidates.find(
    (c) => c.kind === 'participant' && !c.isLocal && c.hasVideo
  );
  if (remoteVideo) {
    return {
      targetId: remoteVideo.id,
      isPinned: false,
      isTempFocused: false,
      nextLastActiveSpeakerId,
    };
  }

  const firstRemote = input.candidates.find(
    (c) => c.kind === 'participant' && !c.isLocal
  );
  if (firstRemote) {
    return {
      targetId: firstRemote.id,
      isPinned: false,
      isTempFocused: false,
      nextLastActiveSpeakerId,
    };
  }

  const fallback = input.candidates[0] ?? null;
  return {
    targetId: fallback ? fallback.id : null,
    isPinned: false,
    isTempFocused: false,
    nextLastActiveSpeakerId,
  };
}

/**
 * Computes the optimal `(columns, rows, tileWidth, tileHeight)` for a grid of
 * participant tiles so they grow as large as possible to fill available space
 * in parallel with device-appropriate aspect ratios, while shrinking gracefully
 * when space is reduced and falling back to scrolling if too many tiles join.
 */
export function computeTileLayout(input: TileLayoutInput): TileLayoutResult {
  const count = Math.max(0, Math.floor(input.count));
  const width = Math.max(0, input.containerWidth);
  const height = Math.max(0, input.containerHeight);
  const gap = Math.max(0, Math.round(input.gap ?? (width < 480 ? 10 : 14)));
  const fixedAspect =
    input.aspectRatio && input.aspectRatio > 0 ? input.aspectRatio : null;
  const targetAspect =
    fixedAspect ?? computeDeviceOptimalAspectRatio(width, height);

  const defaultMinW = width < 480 ? 116 : 148;
  const defaultMinH = width < 480 ? 92 : 112;
  const minTileWidth = Math.max(
    64,
    Math.min(input.minTileWidth ?? defaultMinW, width || defaultMinW)
  );
  const minTileHeight = Math.max(56, input.minTileHeight ?? defaultMinH);
  const maxTileWidth = Math.max(
    minTileWidth,
    input.maxTileWidth ?? Math.max(960, Math.floor(width))
  );
  const maxTileHeight = Math.max(
    minTileHeight,
    input.maxTileHeight ?? Math.max(680, Math.floor(height))
  );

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
  // Allow adaptive tiles to flex within a pleasant aspect range biased toward
  // the viewport orientation so tiles fill available space cleanly on both
  // portrait phones and widescreen desktops.
  const minAspect = fixedAspect ?? Math.max(MIN_TILE_ASPECT, targetAspect * 0.72);
  const maxAspect = fixedAspect ?? Math.min(MAX_TILE_ASPECT, Math.max(1.38, targetAspect * 1.25));

  let best: {
    columns: number;
    rows: number;
    tileWidth: number;
    tileHeight: number;
    score: number;
    area: number;
    emptySlots: number;
  } | null = null;

  for (let cols = 1; cols <= count; cols++) {
    const rows = Math.ceil(count / cols);
    const availW = (width - gap * (cols - 1)) / cols;
    const availH = (height - gap * (rows - 1)) / rows;
    if (availW <= 0 || availH <= 0) continue;

    const cellAspect = fixedAspect ?? clamp(availW / availH, minAspect, maxAspect);

    let tileW = Math.min(availW, availH * cellAspect, maxTileWidth);
    let tileH = tileW / cellAspect;
    if (tileH > maxTileHeight) {
      tileH = maxTileHeight;
      tileW = tileH * cellAspect;
    }

    tileW = Math.floor(tileW);
    tileH = Math.floor(tileH);

    if (tileW < minTileWidth || tileH < minTileHeight) {
      continue;
    }

    const area = tileW * tileH;
    const emptySlots = cols * rows - count;
    // Slight preference for aspect ratios closer to targetAspect when areas are close.
    const actualAspect = tileW / Math.max(1, tileH);
    const aspectPenalty =
      fixedAspect !== null
        ? 0
        : Math.abs(Math.log(actualAspect / targetAspect)) * 0.08;
    const score = area * (1 - aspectPenalty);

    if (!best) {
      best = {
        columns: cols,
        rows,
        tileWidth: tileW,
        tileHeight: tileH,
        score,
        area,
        emptySlots,
      };
      continue;
    }

    const scoreDiff = score - best.score;
    const isBetter =
      scoreDiff > 1 ||
      (Math.abs(scoreDiff) <= 1 && emptySlots < best.emptySlots) ||
      (Math.abs(scoreDiff) <= 1 &&
        emptySlots === best.emptySlots &&
        (preferHorizontal ? cols > best.columns : cols < best.columns));

    if (isBetter) {
      best = {
        columns: cols,
        rows,
        tileWidth: tileW,
        tileHeight: tileH,
        score,
        area,
        emptySlots,
      };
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
    Math.max(minTileHeight, Math.floor(tileWidth / targetAspect))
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

function computeEffective16x9Area(width: number, height: number): number {
  if (width <= 0 || height <= 0) return 0;
  const targetRatio = 16 / 9;
  const fitW = Math.min(width, height * targetRatio);
  const fitH = Math.min(height, width / targetRatio);
  return fitW * fitH;
}

/**
 * Computes both the spotlight frame dimensions (filling the remaining stage
 * area with an aspect ratio close to the device/remaining space) and the
 * speaker grid tile layout from the available `.speaker-stage` dimensions.
 * On wide screens, considers placing the companion tiles in a vertical rail
 * down the right-hand side when that gives the spotlight significantly more
 * usable video area than a bottom strip.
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
      minTileWidth: compact ? 120 : 148,
      minTileHeight: compact ? 96 : 114,
      maxTileWidth: Math.max(960, Math.floor(stageWidth)),
      maxTileHeight: Math.max(680, Math.floor(gridHeight)),
    });
    return {
      ...layout,
      spotlightWidth: 0,
      spotlightHeight: 0,
      spotlightMaxHeight: 0,
      spotlightTilesPlacement: 'bottom',
      railWidth: 0,
    };
  }

  const usableHeight = Math.max(140, stageHeight - reservedChrome);

  // Solo spotlight (no companion tiles): let the spotlight fill the entire stage.
  if (tileCount === 0) {
    const spotlightHeight = Math.floor(usableHeight);
    const spotlightWidth = Math.floor(
      Math.min(stageWidth, spotlightHeight * MAX_SPOTLIGHT_ASPECT)
    );
    return {
      columns: 1,
      rows: 0,
      tileWidth: compact ? 112 : 128,
      tileHeight: compact ? 88 : 96,
      gap: compact ? 8 : 12,
      fitsWithoutScroll: true,
      spotlightWidth,
      spotlightHeight,
      spotlightMaxHeight: spotlightHeight,
      spotlightTilesPlacement: 'bottom',
      railWidth: 0,
    };
  }

  // Candidate 1: Companion small tiles in a single horizontal rail underneath
  // (centered when all tiles fit, horizontally scrollable when many join so the
  // spotlight stays large and pinned above the rail).
  const isPortrait = stageHeight > stageWidth;
  const bottomGap = compact ? 8 : 12;
  const bottomAspect = isPortrait ? 1.15 : 4 / 3;
  const minSmallTileWidth = compact ? 100 : 118;
  const minSmallTileHeight = compact ? 76 : 86;
  const maxSmallTileHeight = compact ? 110 : 132;
  const maxSmallTileWidth = compact ? 168 : 220;

  // Give the bottom single-row rail up to ~24% (landscape) or ~22% (portrait)
  // of usable height, always respecting min/max readable tile heights.
  const stripBudget = clamp(
    Math.floor(usableHeight * (isPortrait ? 0.22 : 0.24)),
    minSmallTileHeight,
    maxSmallTileHeight
  );

  const availWPerTile = (stageWidth - bottomGap * (tileCount - 1)) / tileCount;
  const bottomFitsSingleRow = availWPerTile >= minSmallTileWidth;

  let bottomTileW: number;
  let bottomTileH: number;
  if (bottomFitsSingleRow) {
    let w = Math.min(availWPerTile, stripBudget * bottomAspect, maxSmallTileWidth);
    let h = w / bottomAspect;
    if (h > stripBudget) {
      h = stripBudget;
      w = h * bottomAspect;
    }
    bottomTileW = Math.max(minSmallTileWidth, Math.floor(w));
    bottomTileH = Math.max(minSmallTileHeight, Math.floor(h));
  } else {
    // Scrollable horizontal rail: keep tiles at a comfortable readable size.
    bottomTileH = Math.floor(stripBudget);
    bottomTileW = Math.floor(
      clamp(bottomTileH * bottomAspect, minSmallTileWidth, maxSmallTileWidth)
    );
  }

  const bottomLayout: TileLayoutResult = {
    columns: tileCount,
    rows: 1,
    tileWidth: bottomTileW,
    tileHeight: bottomTileH,
    gap: bottomGap,
    fitsWithoutScroll: bottomFitsSingleRow,
  };

  // Reserve a few extra pixels below tiles for the horizontal scrollbar when scrollable.
  const effectiveStripHeight = bottomTileH + (bottomFitsSingleRow ? 0 : 10);

  const bottomSpotlightHeight = Math.max(
    140,
    Math.floor(usableHeight - effectiveStripHeight - stageGap)
  );
  const bottomSpotlightWidth = Math.max(
    160,
    Math.floor(
      Math.min(stageWidth, bottomSpotlightHeight * MAX_SPOTLIGHT_ASPECT)
    )
  );

  const bottomResult: StageLayoutResult = {
    ...bottomLayout,
    spotlightWidth: bottomSpotlightWidth,
    spotlightHeight: bottomSpotlightHeight,
    spotlightMaxHeight: bottomSpotlightHeight,
    spotlightTilesPlacement: 'bottom',
    railWidth: 0,
  };

  // Candidate 2: On wide landscape screens, evaluate placing the companion tiles
  // in a vertical rail down the right-hand side so the spotlight keeps full height.
  if (stageWidth >= 560 && stageWidth > stageHeight * 1.45) {
    const shortLandscape = stageHeight < 420;
    const railGap = shortLandscape ? 8 : 10;
    const minRailW = shortLandscape ? 112 : 148;
    const minRailH = shortLandscape ? 72 : 90;
    const maxRailW = shortLandscape ? 148 : 216;
    const maxRailH = shortLandscape ? 98 : 144;

    const allowTwoCols = tileCount >= 5 && stageWidth >= 1360;
    const maxRailBudgetW = allowTwoCols
      ? Math.min(maxRailW * 2 + railGap, Math.floor(stageWidth * 0.26))
      : Math.min(maxRailW, Math.floor(stageWidth * 0.22));
    const railBudgetW = Math.max(minRailW, maxRailBudgetW);

    const rightLayout = computeTileLayout({
      containerWidth: railBudgetW,
      containerHeight: stageHeight,
      count: tileCount,
      gap: railGap,
      aspectRatio: 4 / 3,
      minTileWidth: minRailW,
      minTileHeight: minRailH,
      maxTileWidth: maxRailW,
      maxTileHeight: maxRailH,
    });

    const contentRailW =
      rightLayout.columns * rightLayout.tileWidth +
      Math.max(0, rightLayout.columns - 1) * rightLayout.gap;
    // Reserve a few extra pixels for border rounding / scrollbar when scrollable.
    const railWidth = contentRailW + (rightLayout.fitsWithoutScroll ? 2 : 12);
    const remainingWidth = Math.floor(stageWidth - railWidth - stageGap);

    if (remainingWidth >= 320) {
      const rightSpotlightHeight = Math.floor(usableHeight);
      const rightSpotlightWidth = Math.floor(
        Math.min(remainingWidth, rightSpotlightHeight * MAX_SPOTLIGHT_ASPECT)
      );

      const bottomArea = computeEffective16x9Area(
        bottomSpotlightWidth,
        bottomSpotlightHeight
      );
      const rightArea = computeEffective16x9Area(
        rightSpotlightWidth,
        rightSpotlightHeight
      );

      if (rightArea > bottomArea * 1.05) {
        return {
          ...rightLayout,
          spotlightWidth: rightSpotlightWidth,
          spotlightHeight: rightSpotlightHeight,
          spotlightMaxHeight: rightSpotlightHeight,
          spotlightTilesPlacement: 'right',
          railWidth,
        };
      }
    }
  }

  return bottomResult;
}
