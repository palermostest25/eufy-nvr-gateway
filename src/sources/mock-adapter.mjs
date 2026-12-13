// Fixture-driven Mock Source Adapter with deterministic fault injection for tests and CI.
//
// Supports simulating:
// - Normal live playback (including static-scene frames with identical pixel bytes)
// - Normal session expiry (graceful EOF after N frames)
// - No first frame (hangs without emitting frames)
// - Frozen packets / mid-session stall (stops emitting frames without closing)
// - Abrupt close (non-zero exit)
// - Auth failure (401 / AUTH_REQUIRED)
// - Rate limit (429 / retryAfterMs)
// - HomeBase offline
// - Duplicate motion events
// - Power telemetry transitions (charging -> battery, low battery, high temp)

import { normalizeCapabilities } from './interface.mjs';

export class MockSourceAdapter {
  constructor({ devices = [], scenario = [], framePayload = Buffer.alloc(16, 0x7f) } = {}) {
    this.type = 'mock';
    this.devices = devices.map((d) => normalizeCapabilities(d));
    this.scenario = [...scenario]; // queue of per-session fault behaviors
    this.framePayload = framePayload;
    this.startCount = 0;
    this.stopCount = 0;
    this.sessions = []; // active & historical session controllers for deterministic tests
    this.lastPacketAt = null;
    this.lastError = null;
  }

  enqueueFault(fault) {
    this.scenario.push(fault);
  }

  async discover() {
    return this.devices;
  }

  async capabilities(serial) {
    return this.devices.find((d) => d.serial === serial) ?? null;
  }

  start({ name, serial, station, sessionGen, onFrame, onCodec, onMotion, onTelemetry, onClose, onError }) {
    this.startCount++;
    const fault = this.scenario.length ? this.scenario.shift() : { kind: 'manual' };
    let stopped = false;

    const controller = {
      name,
      serial,
      station,
      sessionGen,
      fault,
      stopped: false,
      emitFrame: (payload = this.framePayload, meta = {}) => {
        if (stopped) return false;
        this.lastPacketAt = Date.now();
        this.lastError = null;
        onFrame?.(payload, meta);
        return true;
      },
      // Emits even after stop() to test stale sessionGen discarding!
      emitStaleFrame: (payload = this.framePayload, meta = {}) => {
        onFrame?.(payload, meta);
      },
      emitCodec: (codec) => { if (!stopped) onCodec?.(codec); },
      emitMotion: (active) => { if (!stopped) onMotion?.(active); },
      emitTelemetry: (t) => { if (!stopped) onTelemetry?.(t); },
      close: (info = { graceful: true, reason: 'session expiry' }) => {
        if (stopped) return;
        stopped = true;
        controller.stopped = true;
        onClose?.(info);
      },
      emitStaleClose: (info = { graceful: false, reason: 'stale close' }) => {
        onClose?.(info);
      },
      fail: (err = { kind: 'transient', message: 'injected failure' }) => {
        if (stopped) return;
        stopped = true;
        controller.stopped = true;
        this.lastError = err.message;
        onError?.(err);
      },
      stop: () => {
        if (stopped) return;
        stopped = true;
        controller.stopped = true;
        this.stopCount++;
      },
    };

    this.sessions.push(controller);

    // Optional immediate fault behaviors for scripted scenarios.
    if (fault.kind === 'immediate-error') {
      controller.fail({ kind: fault.errorKind ?? 'transient', message: fault.message ?? 'injected error', retryAfterMs: fault.retryAfterMs });
    } else if (fault.kind === 'immediate-close') {
      controller.close({ graceful: fault.graceful ?? false, kind: fault.errorKind ?? 'transient', reason: fault.message ?? 'closed immediately' });
    } else if (fault.kind === 'throw') {
      throw new Error(fault.message ?? 'adapter start threw');
    } else if (fault.kind === 'deliver-then-expire') {
      const count = fault.frames ?? 3;
      for (let i = 0; i < count; i++) controller.emitFrame(this.framePayload, { pts: i * 66 });
      controller.close({ graceful: true, reason: 'normal session expiry' });
    }

    return {
      stop: () => controller.stop(),
      controller,
    };
  }

  latestSession() {
    return this.sessions.at(-1) ?? null;
  }

  health() {
    return {
      healthy: !this.lastError,
      transport: 'mock',
      lastPacketAt: this.lastPacketAt,
      error: this.lastError,
    };
  }
}
