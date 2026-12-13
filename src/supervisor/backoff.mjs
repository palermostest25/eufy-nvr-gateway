// Bounded retry policy for continuous-preferred streaming:
// - Capped exponential backoff with jitter (2s .. 60s default)
// - Rolling hourly per-camera attempt budget
// - Circuit breaker (5 consecutive failed starts -> 5 min cooldown)
// - Reset after sustained stable playback (60s default)
// - Immediate halt on authentication or rate-limit errors (no retry flood)
//
// Pure & deterministic when supplied with a fake monotonic clock and random function.

import { CONTINUOUS_DEFAULTS } from './states.mjs';

const HOUR_MS = 3_600_000;

export class RetryController {
  constructor(options = {}) {
    this.minMs = options.backoffMinMs ?? CONTINUOUS_DEFAULTS.backoffMinMs;
    this.maxMs = options.backoffMaxMs ?? CONTINUOUS_DEFAULTS.backoffMaxMs;
    this.jitterRatio = options.backoffJitterRatio ?? CONTINUOUS_DEFAULTS.backoffJitterRatio;
    this.breakerThreshold = options.circuitBreakerThreshold ?? CONTINUOUS_DEFAULTS.circuitBreakerThreshold;
    this.breakerCooldownMs = options.circuitBreakerCooldownMs ?? CONTINUOUS_DEFAULTS.circuitBreakerCooldownMs;
    this.stableResetMs = options.stableResetMs ?? CONTINUOUS_DEFAULTS.stableResetMs;
    this.maxAttemptsPerHour = options.maxAttemptsPerHour ?? CONTINUOUS_DEFAULTS.maxAttemptsPerHour;
    this.random = options.random ?? Math.random;

    this.consecutiveFailures = 0;
    this.totalRestarts = 0;
    this.attemptTimestamps = [];
    this.nextAllowedAt = 0;
    this.circuitOpenUntil = 0;
    this.haltedReason = null; // 'auth_required' | 'rate_limited' | null
    this.lastError = null;
  }

  _pruneAttempts(nowMs) {
    const cutoff = nowMs - HOUR_MS;
    while (this.attemptTimestamps.length && this.attemptTimestamps[0] < cutoff) {
      this.attemptTimestamps.shift();
    }
  }

  attemptsInLastHour(nowMs) {
    this._pruneAttempts(nowMs);
    return this.attemptTimestamps.length;
  }

  // Returns { allowed: true } or { allowed: false, reason, retryAfterMs, state }
  canAttempt(nowMs) {
    if (this.haltedReason === 'auth_required') {
      return { allowed: false, reason: 'authentication required', retryAfterMs: Infinity, state: 'AUTH_REQUIRED' };
    }
    if (this.haltedReason === 'rate_limited') {
      const remaining = Math.max(0, this.nextAllowedAt - nowMs);
      if (remaining > 0) {
        return { allowed: false, reason: 'rate limited by upstream service', retryAfterMs: remaining, state: 'BACKOFF' };
      }
      this.haltedReason = null;
    }
    if (nowMs < this.circuitOpenUntil) {
      return {
        allowed: false,
        reason: `circuit breaker open (${this.consecutiveFailures} consecutive failures)`,
        retryAfterMs: this.circuitOpenUntil - nowMs,
        state: 'DEGRADED',
      };
    }
    this._pruneAttempts(nowMs);
    if (this.attemptTimestamps.length >= this.maxAttemptsPerHour) {
      const oldest = this.attemptTimestamps[0];
      const retryAfterMs = Math.max(1000, oldest + HOUR_MS - nowMs);
      return {
        allowed: false,
        reason: `hourly attempt budget exhausted (${this.maxAttemptsPerHour}/h)`,
        retryAfterMs,
        state: 'DEGRADED',
      };
    }
    if (nowMs < this.nextAllowedAt) {
      return {
        allowed: false,
        reason: 'reconnect backoff active',
        retryAfterMs: this.nextAllowedAt - nowMs,
        state: 'BACKOFF',
      };
    }
    return { allowed: true, reason: null, retryAfterMs: 0, state: null };
  }

  recordAttempt(nowMs) {
    this._pruneAttempts(nowMs);
    this.attemptTimestamps.push(nowMs);
    this.totalRestarts++;
  }

  // A normal session end (e.g., clean EOF after a healthy live session) gets a short backoff
  // without tripping the consecutive failure streak if the session actually produced live frames.
  recordGracefulEnd(nowMs, { liveDurationMs = 0 } = {}) {
    if (liveDurationMs >= this.stableResetMs) {
      this.consecutiveFailures = 0;
      this.circuitOpenUntil = 0;
    }
    const delay = this._withJitter(this.minMs);
    this.nextAllowedAt = nowMs + delay;
    return { delayMs: delay, circuitOpen: false, halted: false };
  }

  // Record a failed start or unexpected stall/error.
  // kind: 'transient' | 'auth' | 'rate_limit' | 'offline'
  recordFailure(nowMs, { kind = 'transient', message = 'stream failed', retryAfterMs = null } = {}) {
    this.lastError = message;
    if (kind === 'auth') {
      this.haltedReason = 'auth_required';
      this.nextAllowedAt = Infinity;
      return { delayMs: Infinity, circuitOpen: false, halted: true, state: 'AUTH_REQUIRED' };
    }
    if (kind === 'rate_limit') {
      this.haltedReason = 'rate_limited';
      const wait = Math.max(retryAfterMs ?? this.breakerCooldownMs, this.maxMs);
      this.nextAllowedAt = nowMs + wait;
      return { delayMs: wait, circuitOpen: false, halted: true, state: 'BACKOFF' };
    }

    this.consecutiveFailures++;
    if (this.consecutiveFailures >= this.breakerThreshold) {
      this.circuitOpenUntil = nowMs + this.breakerCooldownMs;
      this.nextAllowedAt = this.circuitOpenUntil;
      return {
        delayMs: this.breakerCooldownMs,
        circuitOpen: true,
        halted: false,
        state: 'DEGRADED',
      };
    }

    const exp = Math.min(this.minMs * 2 ** (this.consecutiveFailures - 1), this.maxMs);
    const delay = this._withJitter(exp);
    this.nextAllowedAt = nowMs + delay;
    return { delayMs: delay, circuitOpen: false, halted: false, state: 'BACKOFF' };
  }

  // Called while LIVE once liveDurationMs >= stableResetMs.
  noteStablePlayback(liveDurationMs) {
    if (liveDurationMs >= this.stableResetMs && this.consecutiveFailures > 0) {
      this.consecutiveFailures = 0;
      this.circuitOpenUntil = 0;
      return true;
    }
    return false;
  }

  // Explicit operator intervention (e.g., retry login or manual resume).
  reset(nowMs = 0) {
    this.consecutiveFailures = 0;
    this.nextAllowedAt = nowMs;
    this.circuitOpenUntil = 0;
    this.haltedReason = null;
    this.lastError = null;
  }

  _withJitter(baseMs) {
    if (!this.jitterRatio) return Math.round(baseMs);
    const factor = 1 + (this.random() * 2 - 1) * this.jitterRatio;
    return Math.max(250, Math.round(baseMs * factor));
  }

  status(nowMs) {
    return {
      consecutiveFailures: this.consecutiveFailures,
      totalRestarts: this.totalRestarts,
      attemptsLastHour: this.attemptsInLastHour(nowMs),
      maxAttemptsPerHour: this.maxAttemptsPerHour,
      circuitOpen: nowMs < this.circuitOpenUntil,
      circuitCooldownRemainingMs: Math.max(0, this.circuitOpenUntil - nowMs),
      backoffRemainingMs: Number.isFinite(this.nextAllowedAt) ? Math.max(0, this.nextAllowedAt - nowMs) : null,
      haltedReason: this.haltedReason,
      lastError: this.lastError,
    };
  }
}
