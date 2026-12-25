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
    expect(res.effectiveThreshold).toBe(0.015);
  });

  test('adapts threshold automatically in auto mode for quiet mics, steady noise, and clicks', () => {
    const evaluator = new VadGateEvaluator({ mode: 'auto', holdMs: 300 });
    let t = 0;
    const step = (rms: number, dt = 50) => {
      t += dt;
      return evaluator.evaluate(rms, t);
    };

    // Quiet room (~0.0008): stays closed and lowers effectiveThreshold below 0.0055.
    for (let i = 0; i < 10; i++) {
      expect(step(0.0008).gateOpen).toBe(false);
    }
    expect(evaluator.effectiveThreshold).toBeLessThan(0.0055);

    // Single-frame moderate click is rejected by onset guard.
    expect(step(0.006).gateOpen).toBe(false);
    expect(step(0.0008).gateOpen).toBe(false);

    // Sustained quiet speech opens cleanly and reports live effectiveThreshold.
    step(0.006);
    const opened = step(0.006);
    expect(opened.gateOpen).toBe(true);
    expect(opened.effectiveThreshold).toBeLessThan(0.006);

    // Hold time keeps gate open then closes.
    for (let i = 0; i < 5; i++) expect(step(0.0008).gateOpen).toBe(true);
    expect(step(0.0008).gateOpen).toBe(false);

    // Steady fan turns on mid-call (0.020) -> self-heals and closes.
    expect(step(0.02).gateOpen).toBe(true);
    for (let i = 0; i < 140; i++) step(0.02);
    expect(evaluator.evaluate(0.02, (t += 50)).gateOpen).toBe(false);
    expect(evaluator.effectiveThreshold).toBeGreaterThan(0.04);
  });
});
