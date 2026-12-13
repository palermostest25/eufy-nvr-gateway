// Per-HomeBase bounded concurrency scheduler and station-wide rate-limit gate.
//
// Design rules (AGENTS.md Section 3.2):
// - Bounded concurrency per HomeBase (initially 1 until hardware evidence supports more)
// - At most one in-flight start/stop lease per camera (idempotent reconciliation)
// - Fair FIFO waiting queue per station
// - Station-wide rate-limit cooldown so one rate-limited camera stops hammering the whole station
// - Immediate cancellation on shutdown

export class StationScheduler {
  constructor({ defaultMaxConcurrent = 1, stationLimits = {}, stationMinGapMs = 1500, now = () => performance.now() } = {}) {
    this.defaultMaxConcurrent = Math.max(1, Number(defaultMaxConcurrent) || 1);
    this.stationLimits = new Map(Object.entries(stationLimits).map(([k, v]) => [k, Math.max(1, Number(v) || 1)]));
    this.stationMinGapMs = Math.max(0, Number(stationMinGapMs) || 0);
    this.now = now;

    this.activeByStation = new Map();     // station -> Set<cameraName>
    this.cameraToStation = new Map();     // cameraName -> station
    this.inFlightCameras = new Set();     // cameras currently transitioning start/stop
    this.queueByStation = new Map();      // station -> Array<{ cameraName, resolve, cancelled }>
    this.stationCooldownUntil = new Map();// station -> monoMs
    this.lastStartAt = new Map();         // station -> monoMs
    this.shuttingDown = false;
  }

  limitFor(station) {
    return this.stationLimits.get(station) ?? this.defaultMaxConcurrent;
  }

  setLimit(station, limit) {
    this.stationLimits.set(station, Math.max(1, Number(limit) || 1));
    this._drain(station);
  }

  stationRateLimited(station, cooldownMs) {
    const until = this.now() + Math.max(1000, cooldownMs);
    const prev = this.stationCooldownUntil.get(station) ?? 0;
    this.stationCooldownUntil.set(station, Math.max(prev, until));
  }

  cooldownRemainingMs(station) {
    const until = this.stationCooldownUntil.get(station) ?? 0;
    return Math.max(0, until - this.now());
  }

  activeCount(station) {
    return this.activeByStation.get(station)?.size ?? 0;
  }

  hasSlot(cameraName) {
    return this.cameraToStation.has(cameraName);
  }

  // Idempotent non-blocking slot acquisition for deterministic tick-based reconciliation.
  // Returns { granted: true, release } or { granted: false, reason, retryAfterMs }.
  tryAcquire(station, cameraName) {
    if (this.shuttingDown) return { granted: false, reason: 'shutting down', retryAfterMs: Infinity };
    const st = station || 'default-station';

    // Already holds slot for this station -> idempotent.
    if (this.cameraToStation.get(cameraName) === st) {
      return { granted: true, release: () => this.release(cameraName) };
    }
    if (this.inFlightCameras.has(cameraName)) {
      return { granted: false, reason: 'operation already in flight for camera', retryAfterMs: 500 };
    }

    const cooldown = this.cooldownRemainingMs(st);
    if (cooldown > 0) {
      return { granted: false, reason: `station ${st} rate-limit cooldown`, retryAfterMs: cooldown };
    }

    const active = this._activeSet(st);
    const limit = this.limitFor(st);
    if (active.size >= limit) {
      return {
        granted: false,
        reason: `station ${st} concurrency limit (${active.size}/${limit}) reached`,
        retryAfterMs: 2000,
      };
    }

    const last = this.lastStartAt.get(st) ?? -Infinity;
    const sinceLast = this.now() - last;
    if (sinceLast < this.stationMinGapMs) {
      return {
        granted: false,
        reason: `station ${st} start pacing`,
        retryAfterMs: Math.ceil(this.stationMinGapMs - sinceLast),
      };
    }

    active.add(cameraName);
    this.cameraToStation.set(cameraName, st);
    this.lastStartAt.set(st, this.now());
    return { granted: true, release: () => this.release(cameraName) };
  }

  // Async FIFO acquisition for callers that want to await a station slot.
  acquire(station, cameraName) {
    const immediate = this.tryAcquire(station, cameraName);
    if (immediate.granted) return Promise.resolve(immediate);
    if (this.shuttingDown) return Promise.resolve({ granted: false, reason: 'shutting down' });

    const st = station || 'default-station';
    const queue = this._queue(st);
    // Avoid duplicate queued entries for the same camera.
    const existing = queue.find((item) => item.cameraName === cameraName && !item.cancelled);
    if (existing) return existing.promise;

    let entry;
    const promise = new Promise((resolve) => {
      entry = { cameraName, resolve, cancelled: false, promise: null };
      queue.push(entry);
    });
    entry.promise = promise;
    return promise;
  }

  // Guards a single in-flight start/stop transition per camera.
  beginTransition(cameraName) {
    if (this.inFlightCameras.has(cameraName)) return false;
    this.inFlightCameras.add(cameraName);
    return true;
  }

  endTransition(cameraName) {
    this.inFlightCameras.delete(cameraName);
  }

  release(cameraName) {
    const st = this.cameraToStation.get(cameraName);
    if (!st) return;
    this.cameraToStation.delete(cameraName);
    this.activeByStation.get(st)?.delete(cameraName);
    this._drain(st);
  }

  cancelWaiter(cameraName) {
    for (const queue of this.queueByStation.values()) {
      for (const item of queue) {
        if (item.cameraName === cameraName && !item.cancelled) {
          item.cancelled = true;
          item.resolve({ granted: false, reason: 'cancelled' });
        }
      }
    }
  }

  shutdown() {
    this.shuttingDown = true;
    for (const [st, queue] of this.queueByStation) {
      while (queue.length) {
        const item = queue.shift();
        if (!item.cancelled) {
          item.cancelled = true;
          item.resolve({ granted: false, reason: 'shutting down' });
        }
      }
      this.queueByStation.delete(st);
    }
    this.activeByStation.clear();
    this.cameraToStation.clear();
    this.inFlightCameras.clear();
  }

  status() {
    const stations = {};
    const names = new Set([
      ...this.activeByStation.keys(),
      ...this.stationLimits.keys(),
      ...this.queueByStation.keys(),
    ]);
    for (const st of names) {
      stations[st] = {
        active: [...(this.activeByStation.get(st) ?? [])],
        limit: this.limitFor(st),
        queued: (this.queueByStation.get(st) ?? []).filter((q) => !q.cancelled).map((q) => q.cameraName),
        cooldownRemainingMs: this.cooldownRemainingMs(st),
      };
    }
    return stations;
  }

  _activeSet(st) {
    let set = this.activeByStation.get(st);
    if (!set) {
      set = new Set();
      this.activeByStation.set(st, set);
    }
    return set;
  }

  _queue(st) {
    let q = this.queueByStation.get(st);
    if (!q) {
      q = [];
      this.queueByStation.set(st, q);
    }
    return q;
  }

  _drain(st) {
    if (this.shuttingDown) return;
    const queue = this.queueByStation.get(st);
    if (!queue?.length) return;
    while (queue.length) {
      const next = queue[0];
      if (next.cancelled) {
        queue.shift();
        continue;
      }
      const active = this._activeSet(st);
      if (active.size >= this.limitFor(st)) break;
      if (this.cooldownRemainingMs(st) > 0) break;
      queue.shift();
      active.add(next.cameraName);
      this.cameraToStation.set(next.cameraName, st);
      this.lastStartAt.set(st, this.now());
      next.resolve({ granted: true, release: () => this.release(next.cameraName) });
    }
  }
}
