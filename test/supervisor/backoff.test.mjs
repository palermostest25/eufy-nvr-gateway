import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { RetryController } from '../../src/supervisor/backoff.mjs';

describe('RetryController (bounded backoff, circuit breaker, budget, auth/rate-limit halt)', () => {
  test('capped exponential backoff from 2s to 60s with deterministic jitter', () => {
    let now = 10_000;
    const rc = new RetryController({
      backoffMinMs: 2000,
      backoffMaxMs: 60_000,
      backoffJitterRatio: 0.2,
      circuitBreakerThreshold: 10,
      random: () => 0.5, // zero jitter offset
    });

    const delays = [];
    for (let i = 0; i < 7; i++) {
      const d = rc.recordFailure(now, { kind: 'transient', message: `fail ${i}` });
      delays.push(d.delayMs);
      now += d.delayMs;
    }
    assert.deepEqual(delays, [2000, 4000, 8000, 16000, 32000, 60000, 60000]);
  });

  test('circuit breaker opens after 5 consecutive failed starts with 5-minute cooldown', () => {
    let now = 0;
    const rc = new RetryController({ random: () => 0.5 });
    for (let i = 0; i < 4; i++) {
      const res = rc.recordFailure(now, { kind: 'transient' });
      assert.equal(res.circuitOpen, false);
      now += res.delayMs;
    }
    const fifth = rc.recordFailure(now, { kind: 'transient', message: 'fail 5' });
    assert.equal(fifth.circuitOpen, true);
    assert.equal(fifth.state, 'DEGRADED');
    assert.equal(fifth.delayMs, 300_000);

    const checkMid = rc.canAttempt(now + 100_000);
    assert.equal(checkMid.allowed, false);
    assert.equal(checkMid.state, 'DEGRADED');
    assert.equal(checkMid.retryAfterMs, 200_000);

    assert.equal(rc.canAttempt(now + 300_000).allowed, true);
  });

  test('resets failure streak after sustained stable playback', () => {
    const rc = new RetryController({ stableResetMs: 60_000, random: () => 0.5 });
    rc.recordFailure(0, { kind: 'transient' });
    rc.recordFailure(2000, { kind: 'transient' });
    assert.equal(rc.consecutiveFailures, 2);
    assert.equal(rc.noteStablePlayback(30_000), false);
    assert.equal(rc.consecutiveFailures, 2);
    assert.equal(rc.noteStablePlayback(60_000), true);
    assert.equal(rc.consecutiveFailures, 0);
  });

  test('halts retries immediately on auth errors and respects rate-limit cooldown', () => {
    const rc = new RetryController({ random: () => 0.5 });
    const authRes = rc.recordFailure(1000, { kind: 'auth', message: '2FA needed' });
    assert.equal(authRes.halted, true);
    assert.equal(authRes.state, 'AUTH_REQUIRED');
    assert.equal(rc.canAttempt(999_999_999).allowed, false);
    assert.equal(rc.canAttempt(999_999_999).state, 'AUTH_REQUIRED');

    rc.reset(2000);
    assert.equal(rc.canAttempt(2000).allowed, true);

    const rl = rc.recordFailure(2000, { kind: 'rate_limit', retryAfterMs: 120_000 });
    assert.equal(rl.halted, true);
    assert.equal(rc.canAttempt(60_000).allowed, false);
    assert.equal(rc.canAttempt(122_000).allowed, true);
  });

  test('enforces rolling hourly attempt budget', () => {
    const rc = new RetryController({ maxAttemptsPerHour: 3 });
    rc.recordAttempt(1000);
    rc.recordAttempt(2000);
    rc.recordAttempt(3000);
    const blocked = rc.canAttempt(4000);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.state, 'DEGRADED');
    // After 1 hour passes from first attempt, budget opens up again.
    assert.equal(rc.canAttempt(3_601_001).allowed, true);
  });
});
