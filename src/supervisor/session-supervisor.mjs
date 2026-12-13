// Per-camera continuous/event/paused/auto session supervisor.
//
// Implements AGENTS.md Section 3.2:
// - 10-state machine: UNCONFIGURED, AUTH_REQUIRED, IDLE, STARTING, LIVE, RECONNECTING,
//   BACKOFF, DEGRADED, PAUSED, ERROR
// - State is driven by actual source media arrival, never just command acknowledgement
// - Monotonic session generation IDs discard stale events from previous sessions
// - Per-HomeBase bounded concurrency via StationScheduler
// - First-frame deadline (default 20s continuous) + stall threshold (default 8s no source media)
// - Bounded exponential backoff with jitter, hourly attempt budget, circuit breaker, stable reset
// - Power guard auto-fallback to event mode on lost power / low battery / thermal alert
// - Clean shutdown cancellation and idempotent tick reconciliation

import { CONTINUOUS_DEFAULTS, isValidStreamMode, toLegacyCameraState } from './states.mjs';
import { RetryController } from './backoff.mjs';
import { PowerGuard } from './power-guard.mjs';
import { FreshnessTracker } from './freshness.mjs';

export class SessionSupervisor {
  constructor(options) {
    this.name = options.name;
    this.serial = options.serial ?? null;
    this.station = options.station ?? options.serial ?? 'default-station';
    this.adapter = options.adapter;
    this.scheduler = options.scheduler;
    this.log = options.log ?? (() => {});
    this.nowMono = options.nowMono ?? (() => performance.now());
    this.nowWall = options.nowWall ?? (() => Date.now());
    this.onStateChange = options.onStateChange ?? (() => {});
    this.onSourceFrame = options.onSourceFrame ?? (() => {});
    this.onSourceCodec = options.onSourceCodec ?? (() => {});
    this.onSourceMotion = options.onSourceMotion ?? (() => {});
    this.onModeFallback = options.onModeFallback ?? (() => {});

    const cont = { ...CONTINUOUS_DEFAULTS, ...(options.continuous ?? {}) };
    this.firstFrameTimeoutMs = cont.firstFrameTimeoutMs;
    this.stallThresholdMs = cont.stallThresholdMs;
    this.motionHoldMs = cont.motionHoldMs;

    this.requestedMode = isValidStreamMode(options.mode) ? options.mode : 'event';
    this.effectiveMode = this.requestedMode;
    this.configured = Boolean(options.configured ?? (this.serial != null));

    this.retry = new RetryController({ ...cont, random: options.random });
    this.powerGuard = new PowerGuard({
      externalPowerConfirmed: options.externalPowerConfirmed,
      powerGuardPolicy: options.powerGuardPolicy,
      lowBatteryPct: options.lowBatteryPct,
      criticalBatteryPct: options.criticalBatteryPct,
      highTempC: options.highTempC,
    });
    this.freshness = new FreshnessTracker({
      freshnessWindowMs: options.freshnessWindowMs ?? cont.freshnessWindowMs,
      nowMono: this.nowMono,
      nowWall: this.nowWall,
    });

    this.state = this.configured ? (this.requestedMode === 'paused' ? 'PAUSED' : 'IDLE') : 'UNCONFIGURED';
    this.sessionGen = 0;
    this.activeSession = null; // { gen, handle, startedMono, liveStartMono, lastFrameMono, releaseSlot }
    this.lastMotionMono = -Infinity;
    this.motionActive = false;
    this.lastReason = null;
    this.shuttingDown = false;
  }

  get legacyState() {
    return toLegacyCameraState(this.state);
  }

  // Update configured mode at runtime (e.g., from admin UI or power guard).
  setMode(mode, { externalPowerConfirmed } = {}) {
    if (!isValidStreamMode(mode)) throw new Error(`Invalid stream mode "${mode}"`);
    if (externalPowerConfirmed !== undefined) {
      this.powerGuard.setExternalPowerConfirmed(externalPowerConfirmed);
    }
    this.requestedMode = mode;
    if (mode === 'paused') {
      this.effectiveMode = 'paused';
      this._stopActive('paused by operator', 'PAUSED');
      return this.effectiveMode;
    }
    if (this.state === 'PAUSED') {
      this.retry.reset(this.nowMono());
      this._transition('IDLE', 'resumed');
    }
    this._reconcileMode();
    return this.effectiveMode;
  }

  pause(reason = 'paused by operator') {
    this.requestedMode = 'paused';
    this.effectiveMode = 'paused';
    this._stopActive(reason, 'PAUSED');
  }

  resume(targetMode = null) {
    const next = targetMode && targetMode !== 'paused' ? targetMode : (this.requestedMode === 'paused' ? 'event' : this.requestedMode);
    this.retry.reset(this.nowMono());
    return this.setMode(next);
  }

  setExternalPowerConfirmed(confirmed) {
    this.powerGuard.setExternalPowerConfirmed(confirmed);
    this._reconcileMode();
  }

  // Called when Eufy auth state or HomeBase availability changes externally.
  noteAuthRequired(required, reason = 'Eufy authentication required') {
    if (required) {
      this.retry.recordFailure(this.nowMono(), { kind: 'auth', message: reason });
      this._stopActive(reason, 'AUTH_REQUIRED');
    } else if (this.state === 'AUTH_REQUIRED') {
      this.retry.reset(this.nowMono());
      this._transition('IDLE', 'authentication restored');
    }
  }

  noteTelemetry(telemetry) {
    this.powerGuard.updateTelemetry(telemetry, this.nowWall());
    this._reconcileMode();
  }

  // Legitimate source motion event (from bridge push or verified live picture delta).
  // Never fired by placeholder loops or reconnect overlays!
  noteSourceMotion(active = true, source = 'device') {
    if (this.state !== 'LIVE' && source === 'picture') return;
    const mono = this.nowMono();
    if (active) {
      this.lastMotionMono = mono;
      if (!this.motionActive) {
        this.motionActive = true;
        this.onSourceMotion(true);
      }
    } else if (this.motionActive) {
      this.motionActive = false;
      this.onSourceMotion(false);
    }
  }

  // True only when legitimate source motion is active (never on placeholder/reconnect/paused).
  isMotionActive(monoNow = this.nowMono()) {
    if (this.state === 'PAUSED' || this.state === 'UNCONFIGURED' || this.state === 'AUTH_REQUIRED' || this.state === 'BACKOFF' || this.state === 'DEGRADED' || this.state === 'ERROR') {
      return false;
    }
    if (this.motionActive && (monoNow - this.lastMotionMono) > this.motionHoldMs) {
      this.motionActive = false;
      this.onSourceMotion(false);
    }
    return this.motionActive;
  }

  // Periodic idempotent reconciliation (call every 1s or on events).
  tick() {
    if (this.shuttingDown) return;
    const mono = this.nowMono();
    this.freshness.tick(mono);
    this.isMotionActive(mono);

    if (!this.configured) {
      this._transition('UNCONFIGURED', 'camera not configured');
      return;
    }

    this._reconcileMode();

    if (this.effectiveMode === 'paused') {
      if (this.activeSession) this._stopActive('paused', 'PAUSED');
      else this._transition('PAUSED', 'paused');
      return;
    }

    // Monitor active session deadlines (first-frame timeout, source stall, stable playback reset).
    if (this.activeSession) {
      const s = this.activeSession;
      if (this.state === 'STARTING' || this.state === 'RECONNECTING') {
        if (mono - s.startedMono >= this.firstFrameTimeoutMs) {
          this.log(this.name, `first-frame timeout after ${Math.round((mono - s.startedMono) / 1000)}s`);
          this._handleFailure(s.gen, { kind: 'transient', message: 'first-frame timeout' });
          return;
        }
      } else if (this.state === 'LIVE') {
        const lastFrame = s.lastFrameMono ?? s.liveStartMono ?? s.startedMono;
        if (mono - lastFrame >= this.stallThresholdMs) {
          this.log(this.name, `source stalled for ${Math.round((mono - lastFrame) / 1000)}s — reconnecting`);
          this._handleFailure(s.gen, { kind: 'transient', message: 'source frame stall' });
          return;
        }
        const liveDuration = mono - (s.liveStartMono ?? mono);
        this.retry.noteStablePlayback(liveDuration);
      }
      return;
    }

    // No active session: if in continuous-preferred mode, ensure one desired running session.
    if (this.effectiveMode === 'continuous-preferred') {
      const verdict = this.retry.canAttempt(mono);
      if (!verdict.allowed) {
        if (verdict.state) this._transition(verdict.state, verdict.reason);
        return;
      }
      const slot = this.scheduler.tryAcquire(this.station, this.name);
      if (!slot.granted) {
        // Waiting on HomeBase concurrency slot or station rate limit.
        if (this.state !== 'BACKOFF' && this.state !== 'DEGRADED') {
          this._transition('BACKOFF', slot.reason);
        }
        return;
      }
      this._startSession(slot.release, { reconnecting: this.freshness.sourceFrameCount > 0 });
    }
  }

  // Manual start for event mode or operator wake.
  requestStart({ reconnecting = false } = {}) {
    if (this.shuttingDown || !this.configured || this.effectiveMode === 'paused') return false;
    if (this.activeSession) return true;
    const mono = this.nowMono();
    const verdict = this.retry.canAttempt(mono);
    if (!verdict.allowed) return false;
    const slot = this.scheduler.tryAcquire(this.station, this.name);
    if (!slot.granted) return false;
    return this._startSession(slot.release, { reconnecting });
  }

  requestStop(reason = 'stopped') {
    this._stopActive(reason, this.effectiveMode === 'paused' ? 'PAUSED' : 'IDLE');
  }

  shutdown() {
    this.shuttingDown = true;
    this._stopActive('shutdown', this.state);
    this.scheduler.cancelWaiter(this.name);
  }

  _reconcileMode() {
    if (this.requestedMode === 'paused') {
      this.effectiveMode = 'paused';
      return;
    }
    const powerEval = this.powerGuard.evaluate(this.requestedMode);
    const prevEffective = this.effectiveMode;
    this.effectiveMode = powerEval.fallbackMode;

    if (prevEffective === 'continuous-preferred' && this.effectiveMode === 'event') {
      this.log(this.name, `power guard fell back to event mode: ${powerEval.reason}`);
      this.onModeFallback({ from: prevEffective, to: this.effectiveMode, reason: powerEval.reason, warnings: powerEval.warnings });
      this._stopActive(`power guard fallback: ${powerEval.reason}`, 'IDLE');
    }
  }

  _startSession(releaseSlot, { reconnecting = false } = {}) {
    if (!this.scheduler.beginTransition(this.name)) {
      releaseSlot();
      return false;
    }
    const mono = this.nowMono();
    const gen = ++this.sessionGen;
    this.retry.recordAttempt(mono);
    this.freshness.noteSessionStart();
    if (reconnecting) this.freshness.noteReconnectStart(mono);

    const nextState = reconnecting ? 'RECONNECTING' : 'STARTING';
    this._transition(nextState, reconnecting ? 'reconnecting session' : 'starting session');

    const session = {
      gen,
      handle: null,
      startedMono: mono,
      liveStartMono: null,
      lastFrameMono: null,
      releaseSlot,
    };
    this.activeSession = session;

    try {
      const handle = this.adapter.start({
        name: this.name,
        serial: this.serial,
        station: this.station,
        sessionGen: gen,
        onFrame: (frame, meta = {}) => this._onFrame(gen, frame, meta),
        onCodec: (codec) => {
          if (this._isCurrent(gen)) this.onSourceCodec(codec);
        },
        onMotion: (active) => {
          if (this._isCurrent(gen)) this.noteSourceMotion(active, 'device');
        },
        onTelemetry: (telemetry) => {
          if (this._isCurrent(gen)) this.noteTelemetry(telemetry);
        },
        onClose: (info = {}) => this._onClose(gen, info),
        onError: (err = {}) => this._onError(gen, err),
      });
      // Guard against synchronous onClose/onError having invalidated this session during start().
      if (this._isCurrent(gen)) {
        session.handle = handle;
      } else {
        try { handle?.stop?.(); } catch { /* ignore */ }
      }
      return true;
    } catch (e) {
      this._handleFailure(gen, { kind: 'transient', message: e.message ?? String(e) });
      return false;
    } finally {
      this.scheduler.endTransition(this.name);
    }
  }

  _isCurrent(gen) {
    return this.activeSession !== null && this.activeSession.gen === gen;
  }

  _onFrame(gen, frame, meta = {}) {
    if (!this._isCurrent(gen)) return; // discard stale session events!
    const mono = this.nowMono();
    const wall = this.nowWall();
    const session = this.activeSession;
    session.lastFrameMono = mono;
    this.freshness.noteSourceFrame({ monoNow: mono, wallNow: wall, sourcePts: meta.pts ?? null });

    if (this.state !== 'LIVE') {
      session.liveStartMono = mono;
      this._transition('LIVE', 'source media arriving');
    }
    this.onSourceFrame(frame, meta);
  }

  _onClose(gen, info = {}) {
    if (!this._isCurrent(gen)) return; // stale event discarded
    const mono = this.nowMono();
    const session = this.activeSession;
    const hadLive = session.liveStartMono !== null;
    const liveDurationMs = hadLive ? Math.max(0, mono - session.liveStartMono) : 0;

    this._cleanupSession(session);

    if (this.shuttingDown || this.effectiveMode === 'paused') {
      this._transition(this.effectiveMode === 'paused' ? 'PAUSED' : 'IDLE', info.reason ?? 'closed');
      return;
    }

    if (info.kind === 'auth' || info.kind === 'rate_limit') {
      this._applyFailureDecision(mono, { kind: info.kind, message: info.reason ?? info.kind, retryAfterMs: info.retryAfterMs });
      return;
    }

    if (this.effectiveMode === 'continuous-preferred') {
      if (hadLive && info.graceful !== false) {
        // Normal session expiry after healthy live playback -> short jittered reconnect.
        this.freshness.noteReconnectStart(mono);
        this.retry.recordGracefulEnd(mono, { liveDurationMs });
        this._transition('RECONNECTING', info.reason ?? 'session ended naturally; reconnecting');
      } else {
        this._applyFailureDecision(mono, {
          kind: info.kind ?? 'transient',
          message: info.reason ?? (hadLive ? 'abrupt stream end' : 'closed before first frame'),
        });
      }
      return;
    }

    this._transition('IDLE', info.reason ?? 'session closed');
  }

  _onError(gen, err = {}) {
    if (!this._isCurrent(gen)) return;
    this._handleFailure(gen, {
      kind: err.kind ?? 'transient',
      message: err.message ?? String(err),
      retryAfterMs: err.retryAfterMs ?? null,
    });
  }

  _handleFailure(gen, failure) {
    if (!this._isCurrent(gen)) return;
    const session = this.activeSession;
    this._cleanupSession(session);
    this._applyFailureDecision(this.nowMono(), failure);
  }

  _applyFailureDecision(mono, failure) {
    this.freshness.noteError();
    if (failure.kind === 'rate_limit') {
      this.scheduler.stationRateLimited(this.station, failure.retryAfterMs ?? 60_000);
    }
    const decision = this.retry.recordFailure(mono, failure);
    const nextState = decision.state ?? (failure.kind === 'auth' ? 'AUTH_REQUIRED' : 'BACKOFF');
    this._transition(nextState, failure.message);
  }

  _stopActive(reason, targetState) {
    const session = this.activeSession;
    if (session) {
      this._cleanupSession(session);
    }
    if (this.motionActive) {
      this.motionActive = false;
      this.onSourceMotion(false);
    }
    this._transition(targetState, reason);
  }

  _cleanupSession(session) {
    this.activeSession = null;
    try { session.handle?.stop?.(); } catch { /* ignore */ }
    try { session.releaseSlot?.(); } catch { /* ignore */ }
  }

  _transition(nextState, reason = null) {
    const prev = this.state;
    this.state = nextState;
    this.lastReason = reason;
    if (prev !== nextState) {
      this.onStateChange({ from: prev, to: nextState, reason });
    }
  }

  status() {
    const mono = this.nowMono();
    const powerEval = this.powerGuard.evaluate(this.requestedMode);
    return {
      name: this.name,
      serial: this.serial,
      station: this.station,
      state: this.state,
      legacyState: this.legacyState,
      reason: this.lastReason,
      requestedMode: this.requestedMode,
      effectiveMode: this.effectiveMode,
      sessionGen: this.sessionGen,
      motionActive: this.isMotionActive(mono),
      power: {
        ...this.powerGuard.snapshot(),
        status: powerEval.powerStatus,
        warnings: powerEval.warnings,
      },
      retry: this.retry.status(mono),
      freshness: this.freshness.report(mono),
    };
  }
}
