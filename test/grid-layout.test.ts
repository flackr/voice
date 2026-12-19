import { describe, expect, test } from '@jest/globals';

import { computeStageLayout, computeTileLayout } from '../src/grid-layout.ts';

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
  test('shrinks tiles when spotlight is active and grows them back when spotlight is off', () => {
    const withoutSpotlight = computeStageLayout({
      stageWidth: 1260,
      stageHeight: 660,
      tileCount: 4,
      hasSpotlight: false,
      reservedChromeHeight: 28,
    });
    const withSpotlight = computeStageLayout({
      stageWidth: 1260,
      stageHeight: 660,
      tileCount: 4,
      hasSpotlight: true,
      reservedChromeHeight: 0,
    });

    expect(withoutSpotlight.spotlightMaxHeight).toBe(0);
    expect(withSpotlight.spotlightMaxHeight).toBeGreaterThan(250);

    // Without spotlight: 2x2 big tiles.
    expect(withoutSpotlight.columns).toBe(2);
    expect(withoutSpotlight.rows).toBe(2);
    expect(withoutSpotlight.tileWidth).toBeGreaterThan(380);

    // With spotlight: shrinks into a single horizontal strip underneath.
    expect(withSpotlight.columns).toBe(4);
    expect(withSpotlight.rows).toBe(1);
    expect(withSpotlight.tileWidth).toBeLessThan(withoutSpotlight.tileWidth);
    expect(withSpotlight.tileHeight).toBeLessThan(withoutSpotlight.tileHeight);
    expect(withSpotlight.fitsWithoutScroll).toBe(true);
  });

  test('handles portrait phone with spotlight without crushing tiles below readable minimum', () => {
    const mobileSpotlight = computeStageLayout({
      stageWidth: 360,
      stageHeight: 560,
      tileCount: 4,
      hasSpotlight: true,
    });
    expect(mobileSpotlight.spotlightMaxHeight).toBeGreaterThanOrEqual(140);
    expect(mobileSpotlight.tileWidth).toBeGreaterThanOrEqual(112);
    expect(mobileSpotlight.tileHeight).toBeGreaterThanOrEqual(92);
    expect(mobileSpotlight.columns).toBe(2);
  });
});
