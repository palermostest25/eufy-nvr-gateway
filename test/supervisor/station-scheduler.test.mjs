import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { StationScheduler } from '../../src/supervisor/station-scheduler.mjs';

describe('StationScheduler (per-HomeBase bounded concurrency)', () => {
  test('enforces default concurrency of 1 per HomeBase while allowing independent stations', () => {
    let mono = 10_000;
    const sched = new StationScheduler({ defaultMaxConcurrent: 1, stationMinGapMs: 0, now: () => mono });

    const s1 = sched.tryAcquire('HB-1', 'front-statue');
    assert.equal(s1.granted, true);
    // Idempotent for same camera:
    assert.equal(sched.tryAcquire('HB-1', 'front-statue').granted, true);

    // Second camera on same HomeBase is blocked:
    const s2 = sched.tryAcquire('HB-1', 'side-gate');
    assert.equal(s2.granted, false);
    assert.match(s2.reason, /concurrency limit/);

    // Camera on a different HomeBase succeeds:
    const s3 = sched.tryAcquire('HB-2', 'backyard');
    assert.equal(s3.granted, true);

    // Releasing first camera lets second camera acquire:
    s1.release();
    const s2After = sched.tryAcquire('HB-1', 'side-gate');
    assert.equal(s2After.granted, true);
  });

  test('FIFO queue wakes waiting cameras on release and cancels cleanly on shutdown', async () => {
    let mono = 10_000;
    const sched = new StationScheduler({ defaultMaxConcurrent: 1, stationMinGapMs: 0, now: () => mono });
    const first = sched.tryAcquire('HB-1', 'cam-a');
    assert.equal(first.granted, true);

    const pB = sched.acquire('HB-1', 'cam-b');
    const pC = sched.acquire('HB-1', 'cam-c');
    assert.deepEqual(sched.status()['HB-1'].queued, ['cam-b', 'cam-c']);

    first.release();
    const gotB = await pB;
    assert.equal(gotB.granted, true);

    sched.shutdown();
    const gotC = await pC;
    assert.equal(gotC.granted, false);
    assert.equal(gotC.reason, 'shutting down');
  });

  test('station-wide rate-limit cooldown blocks all cameras on that station', () => {
    let mono = 1000;
    const sched = new StationScheduler({ defaultMaxConcurrent: 2, stationMinGapMs: 0, now: () => mono });
    sched.stationRateLimited('HB-1', 60_000);
    assert.equal(sched.tryAcquire('HB-1', 'cam-a').granted, false);
    mono += 60_000;
    assert.equal(sched.tryAcquire('HB-1', 'cam-a').granted, true);
  });
});
