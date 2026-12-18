import { describe, expect, test } from '@jest/globals';
import { computeRms, VadGateEvaluator } from '../src/self-test.ts';

describe('VadGateEvaluator & computeRms', () => {
  test('computes RMS accurately for silence and known waveforms', () => {
    expect(computeRms([])).toBe(0);
    expect(computeRms([0, 0, 0, 0])).toBe(0);
    expect(computeRms([0.5, -0.5, 0.5, -0.5])).toBeCloseTo(0.5, 6);
  });

  test('opens gate above threshold, holds during holdMs, and decays peak', () => {
    const evaluator = new VadGateEvaluator({
      threshold: 0.05,
      holdMs: 300,
      peakDecayPerMs: 0.0002,
    });

    // Below threshold -> closed
    let res = evaluator.evaluate(0.02, 0);
    expect(res.gateOpen).toBe(false);
    expect(res.peak).toBeCloseTo(0.02, 5);

    // Speech spike above threshold -> opens immediately
    res = evaluator.evaluate(0.12, 100);
    expect(res.gateOpen).toBe(true);
    expect(res.peak).toBeCloseTo(0.12, 5);

    // Drops below threshold within holdMs -> stays open, peak decays smoothly
    res = evaluator.evaluate(0.01, 250);
    expect(res.gateOpen).toBe(true);
    expect(res.peak).toBeLessThan(0.12);
    expect(res.peak).toBeGreaterThan(0.01);

    // Past holdMs -> closes gate
    res = evaluator.evaluate(0.01, 410);
    expect(res.gateOpen).toBe(false);

    // Lowering threshold dynamically opens gate on moderate speech
    evaluator.setConfig({ threshold: 0.015 });
    res = evaluator.evaluate(0.02, 450);
    expect(res.gateOpen).toBe(true);
  });
});
