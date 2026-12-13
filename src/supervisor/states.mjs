// Canonical per-camera supervisor states and streaming modes for Eufy2Protect.
//
// Upstream eufy-nvr-gateway exposes a 3-state Camera.state ('IDLE' | 'WAKING' | 'LIVE') for
// event-driven operation. Eufy2Protect keeps that property for backward compatibility while driving
// full lifecycle visibility through this 10-state machine.

export const SUPERVISOR_STATES = Object.freeze([
  'UNCONFIGURED',
  'AUTH_REQUIRED',
  'IDLE',
  'STARTING',
  'LIVE',
  'RECONNECTING',
  'BACKOFF',
  'DEGRADED',
  'PAUSED',
  'ERROR',
]);

export const STREAM_MODES = Object.freeze([
  'event',
  'continuous-preferred',
  'paused',
  'auto',
]);

export const SOURCE_TYPES = Object.freeze([
  'p2p',
  'rtsp',
  'hb3-local',
  'mock',
]);

export const CONTINUOUS_DEFAULTS = Object.freeze({
  firstFrameTimeoutMs: 20_000,       // deadline for first source frame after start
  stallThresholdMs: 8_000,           // no source packet/frame arrival -> stalled
  backoffMinMs: 2_000,               // initial reconnect delay
  backoffMaxMs: 60_000,              // capped exponential backoff
  backoffJitterRatio: 0.2,           // +/- 20% jitter
  circuitBreakerThreshold: 5,        // consecutive failed starts before cooldown
  circuitBreakerCooldownMs: 300_000, // 5 min cooldown on tripped circuit breaker
  stableResetMs: 60_000,             // stable LIVE duration before resetting failure streak
  maxAttemptsPerHour: 60,            // rolling hourly per-camera attempt budget
  freshnessWindowMs: 2_000,          // expected source frame cadence window
  motionHoldMs: 15_000,              // how long ONVIF motion stays asserted after real motion in continuous mode
});

export function isValidSupervisorState(state) {
  return SUPERVISOR_STATES.includes(state);
}

export function isValidStreamMode(mode) {
  return STREAM_MODES.includes(mode);
}

// Maps the 10-state supervisor machine onto upstream Camera.state ('IDLE' | 'WAKING' | 'LIVE').
export function toLegacyCameraState(supervisorState) {
  if (supervisorState === 'LIVE') return 'LIVE';
  if (supervisorState === 'STARTING' || supervisorState === 'RECONNECTING') return 'WAKING';
  return 'IDLE';
}
