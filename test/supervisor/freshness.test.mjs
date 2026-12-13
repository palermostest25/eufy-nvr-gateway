import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { FreshnessTracker } from '../../src/supervisor/freshness.mjs';

describe('FreshnessTracker (monotonic clock, source vs output truth, static scene safety)', () => {
  test('tracks source freshness separately from placeholder output frames', () => {
    let mono = 0;
    let wall = 1_700_000_000_000;
    const ft = new FreshnessTracker({ freshnessWindowMs: 2000, nowMono: () => mono, nowWall: () => wall });

    // Emit 100 placeholder output frames with zero real source frames -> freshness MUST be 0%!
    for (let i = 0; i < 100; i++) {
      mono += 100;
      wall += 100;
      ft.noteOutputFrame({ isPlaceholder: true });
      ft.tick(mono);
    }
    const r0 = ft.report(mono);
    assert.equal(r0.freshnessPct, 0);
    assert.equal(r0.liveFootageUp, false);
    assert.equal(r0.endpointUp, true);
    assert.equal(r0.endpointAvailabilityPct, 100);
    assert.equal(r0.sourceFrameCount, 0);
    assert.equal(r0.placeholderFrameCount, 100);
  });

  test('static scene with identical pixel arrivals stays 100% fresh and seamless', () => {
    let mono = 0;
    let wall = 1_700_000_000_000;
    const ft = new FreshnessTracker({ freshnessWindowMs: 2000, nowMono: () => mono, nowWall: () => wall });
    ft.noteSourceFrame({ monoNow: mono, wallNow: wall });
    for (let i = 0; i < 60; i++) {
      mono += 500;
      wall += 500;
      ft.noteSourceFrame({ monoNow: mono, wallNow: wall });
    }
    const r = ft.report(mono);
    assert.equal(r.freshnessPct, 100);
    assert.equal(r.gapCount, 0);
    assert.equal(r.isSeamless, true);
    assert.equal(r.liveFootageUp, true);
  });

  test('immune to wall-clock NTP jumps and accurately records gaps and p95 reconnect', () => {
    let mono = 0;
    let wall = 1_700_000_000_000;
    const ft = new FreshnessTracker({ freshnessWindowMs: 2000, nowMono: () => mono, nowWall: () => wall });

    ft.noteSourceFrame({ monoNow: mono, wallNow: wall });
    // Jump wall clock backward by 1 hour while monotonic clock advances 1s -> still fresh!
    mono += 1000;
    wall -= 3_600_000;
    ft.noteSourceFrame({ monoNow: mono, wallNow: wall });
    assert.equal(ft.isFresh(mono), true);

    // Simulate a 6-second source outage + reconnect.
    ft.noteReconnectStart(mono);
    mono += 6000;
    ft.tick(mono);
    assert.equal(ft.isFresh(mono), false);
    ft.noteSourceFrame({ monoNow: mono, wallNow: wall + 6000 });

    const r = ft.report(mono);
    assert.equal(r.gapCount, 1);
    assert.equal(r.worstGapMs, 4000); // 6000ms outage minus 2000ms freshness window
    assert.equal(r.p95ReconnectMs, 6000);
    assert.equal(r.isSeamless, false);
  });
});
