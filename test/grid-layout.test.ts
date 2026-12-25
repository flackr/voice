import { describe, expect, test } from '@jest/globals';

import {
  computeDeviceOptimalAspectRatio,
  computeStageLayout,
  computeTileLayout,
  resolveSpotlightTarget,
} from '../src/grid-layout.ts';

describe('computeTileLayout', () => {
  test('scales tiles large to fill available desktop space when few participants are present', () => {
    const one = computeTileLayout({
      containerWidth: 1280,
      containerHeight: 620,
      count: 1,
    });
    expect(one.columns).toBe(1);
    expect(one.rows).toBe(1);
    expect(one.fitsWithoutScroll).toBe(true);
    expect(one.tileWidth).toBeGreaterThanOrEqual(700);
    expect(one.tileHeight).toBeGreaterThanOrEqual(520);

    const two = computeTileLayout({
      containerWidth: 1280,
      containerHeight: 620,
      count: 2,
    });
    expect(two.columns).toBe(2);
    expect(two.rows).toBe(1);
    expect(two.fitsWithoutScroll).toBe(true);
    expect(two.tileWidth).toBeGreaterThanOrEqual(600);
    expect(two.tileHeight).toBeGreaterThanOrEqual(450);

    const four = computeTileLayout({
      containerWidth: 1280,
      containerHeight: 620,
      count: 4,
    });
    expect(four.columns).toBe(2);
    expect(four.rows).toBe(2);
    expect(four.fitsWithoutScroll).toBe(true);
    expect(four.tileWidth).toBeGreaterThanOrEqual(380);
    expect(four.tileHeight).toBeGreaterThanOrEqual(285);
  });

  test('places 3 tiles in parallel on a wide screen when that produces larger tiles than 2x2', () => {
    const wide = computeTileLayout({
      containerWidth: 1400,
      containerHeight: 600,
      count: 3,
    });
    expect(wide.columns).toBe(3);
    expect(wide.rows).toBe(1);
    expect(wide.tileWidth).toBeGreaterThan(440);

    const square = computeTileLayout({
      containerWidth: 800,
      containerHeight: 620,
      count: 3,
    });
    expect(square.columns).toBe(2);
    expect(square.rows).toBe(2);
    expect(square.tileWidth).toBeGreaterThan(360);
  });

  test('stacks 2 tiles vertically on portrait mobile so each tile is much larger', () => {
    const mobileTwo = computeTileLayout({
      containerWidth: 350,
      containerHeight: 540,
      count: 2,
    });
    expect(mobileTwo.columns).toBe(1);
    expect(mobileTwo.rows).toBe(2);
    expect(mobileTwo.tileWidth).toBeGreaterThan(300);
    expect(mobileTwo.fitsWithoutScroll).toBe(true);
  });

  test('falls back to scrollable grid at readable minimum size when many participants join', () => {
    const crowded = computeTileLayout({
      containerWidth: 1000,
      containerHeight: 400,
      count: 40,
      minTileWidth: 148,
      minTileHeight: 112,
    });
    expect(crowded.fitsWithoutScroll).toBe(false);
    expect(crowded.tileWidth).toBeGreaterThanOrEqual(148);
    expect(crowded.tileHeight).toBeGreaterThanOrEqual(112);
    expect(crowded.columns * crowded.tileWidth + (crowded.columns - 1) * crowded.gap).toBeLessThanOrEqual(
      1000
    );
  });

  test('never exceeds containerWidth for any participant count from 1 to 24', () => {
    for (const [w, h] of [
      [360, 520],
      [768, 600],
      [1280, 720],
      [1920, 960],
    ]) {
      for (let count = 1; count <= 24; count++) {
        const res = computeTileLayout({
          containerWidth: w,
          containerHeight: h,
          count,
        });
        const totalRowW = res.columns * res.tileWidth + (res.columns - 1) * res.gap;
        expect(totalRowW).toBeLessThanOrEqual(w);
        const totalColH = res.rows * res.tileHeight + (res.rows - 1) * res.gap;
        expect(!res.fitsWithoutScroll || totalColH <= h).toBe(true);
      }
    }
  });
});

describe('computeStageLayout', () => {
  test('shrinks tiles when spotlight is active and places them below on moderate aspect ratios or on the right on wide screens', () => {
    const withoutSpotlight = computeStageLayout({
      stageWidth: 960,
      stageHeight: 660,
      tileCount: 4,
      hasSpotlight: false,
      reservedChromeHeight: 28,
    });
    const moderateSpotlight = computeStageLayout({
      stageWidth: 960,
      stageHeight: 660,
      tileCount: 4,
      hasSpotlight: true,
      reservedChromeHeight: 0,
    });

    expect(withoutSpotlight.spotlightMaxHeight).toBe(0);
    expect(moderateSpotlight.spotlightMaxHeight).toBeGreaterThan(250);

    // Without spotlight: 2x2 big tiles.
    expect(withoutSpotlight.columns).toBe(2);
    expect(withoutSpotlight.rows).toBe(2);
    expect(withoutSpotlight.tileWidth).toBeGreaterThan(360);

    // Moderate aspect ratio (960x660 = 1.45): horizontal strip underneath.
    expect(moderateSpotlight.spotlightTilesPlacement).toBe('bottom');
    expect(moderateSpotlight.railWidth).toBe(0);
    expect(moderateSpotlight.columns).toBe(4);
    expect(moderateSpotlight.rows).toBe(1);
    expect(moderateSpotlight.tileWidth).toBeLessThan(withoutSpotlight.tileWidth);
    expect(moderateSpotlight.tileHeight).toBeLessThan(withoutSpotlight.tileHeight);
    expect(moderateSpotlight.fitsWithoutScroll).toBe(true);

    // Wide desktop (1260x660 = 1.91): places tiles down the right-hand side so
    // the spotlight keeps the full stage height.
    const wideSpotlight = computeStageLayout({
      stageWidth: 1260,
      stageHeight: 660,
      tileCount: 4,
      hasSpotlight: true,
      reservedChromeHeight: 0,
    });
    expect(wideSpotlight.spotlightTilesPlacement).toBe('right');
    expect(wideSpotlight.spotlightHeight).toBe(660);
    expect(wideSpotlight.columns).toBe(1);
    expect(wideSpotlight.rows).toBe(4);
    expect(wideSpotlight.railWidth).toBeGreaterThan(0);
    expect(wideSpotlight.spotlightWidth + wideSpotlight.railWidth + 14).toBeLessThanOrEqual(
      1260
    );
    expect(wideSpotlight.fitsWithoutScroll).toBe(true);

    // Ultrawide desktop (1920x800) with 8 companion tiles uses a 2-column right rail
    // without scrolling while keeping the spotlight full-height.
    const ultrawideMany = computeStageLayout({
      stageWidth: 1920,
      stageHeight: 800,
      tileCount: 8,
      hasSpotlight: true,
      reservedChromeHeight: 0,
    });
    expect(ultrawideMany.spotlightTilesPlacement).toBe('right');
    expect(ultrawideMany.spotlightHeight).toBe(800);
    expect(ultrawideMany.columns).toBe(2);
    expect(ultrawideMany.rows).toBe(4);
    expect(ultrawideMany.fitsWithoutScroll).toBe(true);
    expect(ultrawideMany.spotlightWidth + ultrawideMany.railWidth + 14).toBeLessThanOrEqual(
      1920
    );

    // Wide landscape phone (720x320) also benefits from right-hand rail.
    const landscapePhone = computeStageLayout({
      stageWidth: 720,
      stageHeight: 320,
      tileCount: 3,
      hasSpotlight: true,
    });
    expect(landscapePhone.spotlightTilesPlacement).toBe('right');
    expect(landscapePhone.spotlightHeight).toBe(320);
    expect(landscapePhone.spotlightWidth + landscapePhone.railWidth + 14).toBeLessThanOrEqual(
      720
    );
    // Portrait phone with many participants uses a single horizontally scrollable bottom rail
    // while keeping the spotlight tall and pinned above it.
    const mobileCrowded = computeStageLayout({
      stageWidth: 360,
      stageHeight: 560,
      tileCount: 10,
      hasSpotlight: true,
    });
    expect(mobileCrowded.spotlightTilesPlacement).toBe('bottom');
    expect(mobileCrowded.rows).toBe(1);
    expect(mobileCrowded.columns).toBe(10);
    expect(mobileCrowded.fitsWithoutScroll).toBe(false);
    expect(mobileCrowded.tileWidth).toBeGreaterThanOrEqual(100);
    expect(mobileCrowded.tileHeight).toBeGreaterThanOrEqual(76);
    expect(mobileCrowded.spotlightHeight).toBeGreaterThan(360);

    // Moderate desktop with many participants also keeps a single horizontally scrollable rail.
    const desktopCrowded = computeStageLayout({
      stageWidth: 960,
      stageHeight: 660,
      tileCount: 14,
      hasSpotlight: true,
    });
    expect(desktopCrowded.spotlightTilesPlacement).toBe('bottom');
    expect(desktopCrowded.rows).toBe(1);
    expect(desktopCrowded.columns).toBe(14);
    expect(desktopCrowded.fitsWithoutScroll).toBe(false);
    expect(desktopCrowded.tileWidth).toBeGreaterThanOrEqual(118);
    expect(desktopCrowded.spotlightHeight).toBeGreaterThan(480);
  });

  test('handles portrait phone with spotlight by filling remaining portrait space cleanly', () => {
    const mobileSpotlight = computeStageLayout({
      stageWidth: 360,
      stageHeight: 560,
      tileCount: 3,
      hasSpotlight: true,
    });
    expect(mobileSpotlight.spotlightTilesPlacement).toBe('bottom');
    expect(mobileSpotlight.spotlightWidth).toBe(360);
    // Remaining area after compact bottom strip is tall/portrait on a portrait phone!
    expect(mobileSpotlight.spotlightHeight).toBeGreaterThan(360);
    expect(mobileSpotlight.spotlightHeight).toBe(mobileSpotlight.spotlightMaxHeight);
    expect(mobileSpotlight.tileWidth).toBeGreaterThanOrEqual(100);
    expect(mobileSpotlight.tileHeight).toBeGreaterThanOrEqual(76);
    expect(mobileSpotlight.columns).toBe(3);
  });

  test('fills entire stage in solo spotlight mode (no companion tiles)', () => {
    const solo = computeStageLayout({
      stageWidth: 390,
      stageHeight: 620,
      tileCount: 0,
      hasSpotlight: true,
    });
    expect(solo.spotlightWidth).toBe(390);
    expect(solo.spotlightHeight).toBe(620);
  });

  test('adapts optimal tile aspect ratio to portrait vs landscape devices', () => {
    const portraitRatio = computeDeviceOptimalAspectRatio(360, 640);
    const landscapeRatio = computeDeviceOptimalAspectRatio(1280, 640);
    expect(portraitRatio).toBeLessThan(1);
    expect(landscapeRatio).toBeGreaterThan(1.4);
  });
});

describe('resolveSpotlightTarget', () => {
  const candidates = [
    { id: 'participant:local', kind: 'participant' as const, isLocal: true, speaking: false, hasVideo: true },
    { id: 'participant:alice', kind: 'participant' as const, isLocal: false, speaking: false, hasVideo: true },
    { id: 'participant:bob', kind: 'participant' as const, isLocal: false, speaking: true, hasVideo: false },
  ];

  test('tracks active speaker automatically in spotlight mode and remembers sticky speaker', () => {
    const speaking = resolveSpotlightTarget({
      layoutMode: 'spotlight',
      candidates,
      pinnedId: null,
      tempFocusedId: null,
      lastActiveSpeakerId: null,
      tiledSpotlightMinimized: false,
    });
    expect(speaking.targetId).toBe('participant:bob');
    expect(speaking.isPinned).toBe(false);
    expect(speaking.nextLastActiveSpeakerId).toBe('participant:bob');

    // When Bob stops talking, Bob stays sticky until someone else speaks.
    const quiet = resolveSpotlightTarget({
      layoutMode: 'spotlight',
      candidates: candidates.map((c) => ({ ...c, speaking: false })),
      pinnedId: null,
      tempFocusedId: null,
      lastActiveSpeakerId: speaking.nextLastActiveSpeakerId,
      tiledSpotlightMinimized: false,
    });
    expect(quiet.targetId).toBe('participant:bob');
  });

  test('temporary focus shows clicked tile until cleared, while hard pin overrides temp focus and speakers', () => {
    const temp = resolveSpotlightTarget({
      layoutMode: 'spotlight',
      candidates,
      pinnedId: null,
      tempFocusedId: 'participant:alice',
      lastActiveSpeakerId: 'participant:bob',
      tiledSpotlightMinimized: false,
    });
    expect(temp.targetId).toBe('participant:alice');
    expect(temp.isTempFocused).toBe(true);
    expect(temp.isPinned).toBe(false);

    const pinned = resolveSpotlightTarget({
      layoutMode: 'spotlight',
      candidates,
      pinnedId: 'participant:local',
      tempFocusedId: 'participant:alice',
      lastActiveSpeakerId: 'participant:bob',
      tiledSpotlightMinimized: false,
    });
    expect(pinned.targetId).toBe('participant:local');
    expect(pinned.isPinned).toBe(true);
    expect(pinned.isTempFocused).toBe(false);
  });

  test('tiled mode only shows spotlight when pinned or screen sharing (unless minimized)', () => {
    const tiledEmpty = resolveSpotlightTarget({
      layoutMode: 'tiled',
      candidates,
      pinnedId: null,
      tempFocusedId: 'participant:alice',
      lastActiveSpeakerId: 'participant:bob',
      tiledSpotlightMinimized: false,
    });
    expect(tiledEmpty.targetId).toBeNull();

    const withScreen = resolveSpotlightTarget({
      layoutMode: 'tiled',
      candidates: [
        { id: 'screen:alice:screen', kind: 'screen', isLocal: false, hasVideo: true },
        ...candidates,
      ],
      pinnedId: null,
      tempFocusedId: null,
      lastActiveSpeakerId: null,
      tiledSpotlightMinimized: false,
    });
    expect(withScreen.targetId).toBe('screen:alice:screen');

    const minimized = resolveSpotlightTarget({
      layoutMode: 'tiled',
      candidates: [
        { id: 'screen:alice:screen', kind: 'screen', isLocal: false, hasVideo: true },
        ...candidates,
      ],
      pinnedId: null,
      tempFocusedId: null,
      lastActiveSpeakerId: null,
      tiledSpotlightMinimized: true,
    });
    expect(minimized.targetId).toBeNull();
  });
});
