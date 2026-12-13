import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { SessionSupervisor } from '../../src/supervisor/session-supervisor.mjs';
import { StationScheduler } from '../../src/supervisor/station-scheduler.mjs';
import { MockSourceAdapter } from '../../src/sources/mock-adapter.mjs';

function makeHarness(opts = {}) {
  let mono = 10_000;
  let wall = 1_700_000_000_000;
  const states = [];
  const motionEvents = [];
  const adapter = opts.adapter ?? new MockSourceAdapter();
  const scheduler = opts.scheduler ?? new StationScheduler({ defaultMaxConcurrent: 1, stationMinGapMs: 0, now: () => mono });
  const sup = new SessionSupervisor({
    name: opts.name ?? 'front-statue',
    serial: opts.serial ?? 'T8113-TEST-001',
    station: opts.station ?? 'T8010-HB-001',
    mode: opts.mode ?? 'continuous-preferred',
    externalPowerConfirmed: opts.externalPowerConfirmed ?? true,
    adapter,
    scheduler,
    random: () => 0.5,
    nowMono: () => mono,
    nowWall: () => wall,
    onStateChange: (ev) => states.push(ev),
    onSourceMotion: (m) => motionEvents.push(m),
    continuous: { firstFrameTimeoutMs: 20_000, stallThresholdMs: 8_000, backoffMinMs: 2_000, backoffMaxMs: 60_000, ...(opts.continuous ?? {}) },
  });
  return {
    sup, adapter, scheduler, states, motionEvents,
    advance(ms) { mono += ms; wall += ms; sup.tick(); },
    nowMono: () => mono,
  };
}

describe('SessionSupervisor (state machine, faults, generation IDs, concurrency)', () => {
  test('starts continuous-preferred session, enters LIVE only on real media arrival, and reconnects after normal expiry', () => {
    const h = makeHarness();
    h.sup.tick();
    assert.equal(h.sup.state, 'STARTING');
    assert.equal(h.sup.status().freshness.liveFootageUp, false);

    // Media arrives -> transitions to LIVE.
    const s1 = h.adapter.latestSession();
    s1.emitFrame();
    assert.equal(h.sup.state, 'LIVE');
    assert.equal(h.sup.status().freshness.liveFootageUp, true);

    // Normal session expiry after 10s -> RECONNECTING, then restarts after backoffMinMs (2s).
    h.advance(1000); s1.emitFrame();
    s1.close({ graceful: true, reason: 'normal session expiry' });
    assert.equal(h.sup.state, 'RECONNECTING');

    h.advance(2000);
    assert.equal(h.adapter.startCount, 2);
    assert.equal(h.sup.state, 'RECONNECTING');
    h.adapter.latestSession().emitFrame();
    assert.equal(h.sup.state, 'LIVE');
  });

  test('discards stale frames and close events from superseded session generation IDs', () => {
    const h = makeHarness();
    h.sup.tick();
    const s1 = h.adapter.latestSession();
    s1.emitFrame();
    assert.equal(h.sup.state, 'LIVE');

    // Pause stops session 1 and increments generation when resumed.
    h.sup.pause();
    assert.equal(h.sup.state, 'PAUSED');
    // Stale frame from s1 must be ignored!
    s1.emitStaleFrame();
    assert.equal(h.sup.state, 'PAUSED');

    h.sup.resume('continuous-preferred');
    h.sup.tick();
    const s2 = h.adapter.latestSession();
    s2.emitFrame();
    assert.equal(h.sup.state, 'LIVE');
    // Stale close from s1 must NOT disturb live session s2!
    s1.emitStaleClose({ graceful: false, reason: 'late close from s1' });
    assert.equal(h.sup.state, 'LIVE');
  });

  test('first-frame timeout (20s) and frozen-packet stall (8s) trigger bounded reconnect', () => {
    const h = makeHarness();
    h.sup.tick();
    assert.equal(h.sup.state, 'STARTING');

    // No first frame for 20s -> timeout -> BACKOFF.
    h.advance(20_000);
    assert.equal(h.sup.state, 'BACKOFF');
    assert.equal(h.adapter.stopCount, 1);

    // After 2s backoff, retries and gets live frames.
    h.advance(2_000);
    const s2 = h.adapter.latestSession();
    s2.emitFrame();
    assert.equal(h.sup.state, 'LIVE');

    // Packets freeze (no close event, just silence for 8s) -> stall detected -> BACKOFF.
    h.advance(8_000);
    assert.equal(h.sup.state, 'BACKOFF');
    assert.equal(h.adapter.stopCount, 2);
  });

  test('auth failure halts retries immediately; rate limiting engages station cooldown', () => {
    const h = makeHarness();
    h.sup.tick();
    h.adapter.latestSession().fail({ kind: 'auth', message: '401 captcha required' });
    assert.equal(h.sup.state, 'AUTH_REQUIRED');

    // Advancing 10 minutes must NOT flood retries while auth is required.
    h.advance(600_000);
    assert.equal(h.adapter.startCount, 1);
    assert.equal(h.sup.state, 'AUTH_REQUIRED');

    // Restoring auth allows session start.
    h.sup.noteAuthRequired(false);
    h.sup.tick();
    assert.equal(h.adapter.startCount, 2);

    // Rate limit halts camera & cools down station.
    h.adapter.latestSession().fail({ kind: 'rate_limit', message: '429', retryAfterMs: 120_000 });
    assert.equal(h.sup.state, 'BACKOFF');
    assert.ok(h.scheduler.cooldownRemainingMs('T8010-HB-001') > 0);
  });

  test('power loss telemetry forces automatic fallback to event mode and stops continuous loop', () => {
    const h = makeHarness();
    h.sup.noteTelemetry({ batteryPct: 90, charging: true });
    h.sup.tick();
    h.adapter.latestSession().emitFrame();
    assert.equal(h.sup.state, 'LIVE');
    assert.equal(h.sup.effectiveMode, 'continuous-preferred');

    h.sup.noteTelemetry({ batteryPct: 89, charging: false });
    assert.equal(h.sup.effectiveMode, 'event');
    assert.equal(h.sup.state, 'IDLE');
    // Advancing time does NOT restart continuous stream.
    h.advance(60_000);
    assert.equal(h.sup.state, 'IDLE');
  });

  test('multiple cameras on one HomeBase share bounded concurrency slot = 1 without fighting', () => {
    let mono = 10_000;
    const scheduler = new StationScheduler({ defaultMaxConcurrent: 1, stationMinGapMs: 0, now: () => mono });
    const a1 = new MockSourceAdapter();
    const a2 = new MockSourceAdapter();
    const cam1 = new SessionSupervisor({ name: 'cam-1', serial: 'S1', station: 'HB-SHARED', mode: 'continuous-preferred', externalPowerConfirmed: true, adapter: a1, scheduler, nowMono: () => mono });
    const cam2 = new SessionSupervisor({ name: 'cam-2', serial: 'S2', station: 'HB-SHARED', mode: 'continuous-preferred', externalPowerConfirmed: true, adapter: a2, scheduler, nowMono: () => mono });

    cam1.tick();
    cam2.tick();
    assert.equal(cam1.state, 'STARTING');
    assert.equal(cam2.state, 'BACKOFF');
    assert.equal(a1.startCount, 1);
    assert.equal(a2.startCount, 0);

    // Pausing cam1 lets cam2 acquire the station slot cleanly.
    cam1.pause();
    cam2.tick();
    assert.equal(cam2.state, 'STARTING');
    assert.equal(a2.startCount, 1);
  });

  test('duplicate motion events deduplicate cleanly and never fire when paused or in backoff', () => {
    const h = makeHarness();
    h.sup.tick();
    h.adapter.latestSession().emitFrame();
    h.sup.noteSourceMotion(true, 'device');
    h.sup.noteSourceMotion(true, 'device'); // duplicate
    assert.deepEqual(h.motionEvents, [true]);
    assert.equal(h.sup.isMotionActive(), true);

    // After motion hold expires, clears automatically.
    h.advance(16_000);
    assert.equal(h.sup.isMotionActive(), false);
    assert.deepEqual(h.motionEvents, [true, false]);

    // While paused, picture motion is ignored.
    h.sup.pause();
    h.sup.noteSourceMotion(true, 'picture');
    assert.equal(h.sup.isMotionActive(), false);
  });
});
