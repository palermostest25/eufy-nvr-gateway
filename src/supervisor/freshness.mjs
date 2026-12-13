// Real source freshness & continuity tracker using a monotonic clock.
//
// Critical separation (AGENTS.md Section 3.3 & Section 8):
// - Tracks REAL source frame/packet arrivals separately from output encoder / placeholder frames.
// - Never confuses a static scene (unchanged pixels) with an offline camera: arrival of source
//   frames/packets alone counts as fresh live media.
// - Uses a monotonic clock (performance.now or injectable fake clock) so NTP/wall-clock jumps
//   cannot corrupt stall detection or freshness intervals.
// - Computes real source freshness %, endpoint availability %, gap histogram, worst gap,
//   p95 reconnect recovery, and honest continuity classification.

import { CONTINUOUS_DEFAULTS } from './states.mjs';

const HISTOGRAM_BUCKETS = [
  { label: '<=2s', maxMs: 2_000 },
  { label: '2-5s', maxMs: 5_000 },
  { label: '5-10s', maxMs: 10_000 },
  { label: '10-30s', maxMs: 30_000 },
  { label: '30-60s', maxMs: 60_000 },
  { label: '>60s', maxMs: Infinity },
];

export class FreshnessTracker {
  constructor({ freshnessWindowMs = CONTINUOUS_DEFAULTS.freshnessWindowMs, nowMono = () => performance.now(), nowWall = () => Date.now() } = {}) {
    this.freshnessWindowMs = Math.max(500, freshnessWindowMs);
    this.nowMono = nowMono;
    this.nowWall = nowWall;

    const startMono = this.nowMono();
    this.startedAtMono = startMono;
    this.startedAtWall = this.nowWall();
    this.lastTickMono = startMono;

    // Separate counters: source arrivals vs output encoder frames.
    this.sourceFrameCount = 0;
    this.sourcePacketCount = 0;
    this.outputFrameCount = 0;
    this.placeholderFrameCount = 0;

    this.lastSourceFrameMono = null;
    this.lastSourceFrameWall = null;
    this.lastSourcePts = null;
    this.sourceTimestampAvailable = false;

    this.freshMs = 0;
    this.unavailableMs = 0;
    this.endpointUpMs = 0;
    this.endpointDownMs = 0;

    this.inGap = false;
    this.gapStartedMono = null;
    this.gapsMs = [];               // completed gap durations (bounded window)
    this.reconnectDurationsMs = []; // completed reconnect recovery durations
    this.reconnectStartedMono = null;

    this.sessionCount = 0;
    this.errorCount = 0;
    this.endpointUp = true;         // RTSP/ONVIF endpoint availability (tracked independently)
  }

  setEndpointUp(up, monoNow = this.nowMono()) {
    this._advance(monoNow);
    this.endpointUp = Boolean(up);
  }

  noteSessionStart() {
    this.sessionCount++;
  }

  noteError() {
    this.errorCount++;
  }

  noteReconnectStart(monoNow = this.nowMono()) {
    if (this.reconnectStartedMono === null) {
      this.reconnectStartedMono = monoNow;
    }
  }

  // Called whenever a REAL source frame/packet arrives from the camera/bridge/adapter.
  noteSourceFrame({ monoNow = this.nowMono(), wallNow = this.nowWall(), sourcePts = null } = {}) {
    this._advance(monoNow);
    this.sourceFrameCount++;
    this.sourcePacketCount++;
    this.lastSourceFrameMono = monoNow;
    this.lastSourceFrameWall = wallNow;
    if (sourcePts !== null && Number.isFinite(sourcePts)) {
      this.lastSourcePts = sourcePts;
      this.sourceTimestampAvailable = true;
    }
    if (this.inGap && this.gapStartedMono !== null) {
      const gapMs = Math.max(0, monoNow - this.gapStartedMono);
      if (gapMs > 0) this._pushBounded(this.gapsMs, gapMs);
      this.inGap = false;
      this.gapStartedMono = null;
    }
    if (this.reconnectStartedMono !== null) {
      const recMs = Math.max(0, monoNow - this.reconnectStartedMono);
      this._pushBounded(this.reconnectDurationsMs, recMs);
      this.reconnectStartedMono = null;
    }
  }

  noteSourcePacket({ monoNow = this.nowMono(), wallNow = this.nowWall() } = {}) {
    this.noteSourceFrame({ monoNow, wallNow });
  }

  // Output encoder / placeholder frame counter — NEVER counts as fresh source footage.
  noteOutputFrame({ isPlaceholder = false } = {}) {
    this.outputFrameCount++;
    if (isPlaceholder) this.placeholderFrameCount++;
  }

  // Advance wall/monotonic accounting. Called on each tick (e.g. 1s) and before snapshot/report.
  tick(monoNow = this.nowMono()) {
    this._advance(monoNow);
  }

  isFresh(monoNow = this.nowMono()) {
    if (this.lastSourceFrameMono === null) return false;
    return (monoNow - this.lastSourceFrameMono) <= this.freshnessWindowMs;
  }

  ageMs(monoNow = this.nowMono()) {
    if (this.lastSourceFrameMono === null) return null;
    return Math.max(0, monoNow - this.lastSourceFrameMono);
  }

  _advance(monoNow) {
    const dt = Math.max(0, monoNow - this.lastTickMono);
    if (dt === 0) return;
    this.lastTickMono = monoNow;

    if (this.endpointUp) this.endpointUpMs += dt;
    else this.endpointDownMs += dt;

    // Was source fresh during this interval?
    const freshNow = this.isFresh(monoNow);
    if (freshNow) {
      this.freshMs += dt;
    } else {
      this.unavailableMs += dt;
      if (!this.inGap && this.sourceFrameCount > 0) {
        this.inGap = true;
        this.gapStartedMono = this.lastSourceFrameMono + this.freshnessWindowMs;
      }
    }
  }

  _pushBounded(arr, val, max = 5000) {
    arr.push(val);
    if (arr.length > max) arr.shift();
  }

  report(monoNow = this.nowMono()) {
    this._advance(monoNow);
    const totalWallMs = Math.max(0, monoNow - this.startedAtMono);
    const freshnessPct = totalWallMs > 0 ? Number(((this.freshMs / totalWallMs) * 100).toFixed(2)) : 0;
    const endpointAvailabilityPct = totalWallMs > 0 ? Number(((this.endpointUpMs / totalWallMs) * 100).toFixed(2)) : 100;

    const allGaps = [...this.gapsMs];
    if (this.inGap && this.gapStartedMono !== null) {
      allGaps.push(Math.max(0, monoNow - this.gapStartedMono));
    }
    const worstGapMs = allGaps.length ? Math.round(Math.max(...allGaps)) : 0;
    const histogram = Object.fromEntries(HISTOGRAM_BUCKETS.map((b) => [b.label, 0]));
    for (const g of allGaps) {
      const bucket = HISTOGRAM_BUCKETS.find((b) => g <= b.maxMs);
      if (bucket) histogram[bucket.label]++;
    }

    const sortedRec = [...this.reconnectDurationsMs].sort((a, b) => a - b);
    const p95ReconnectMs = sortedRec.length
      ? Math.round(sortedRec[Math.min(sortedRec.length - 1, Math.floor(sortedRec.length * 0.95))])
      : null;

    const liveFootageUp = this.isFresh(monoNow);

    return {
      freshnessWindowMs: this.freshnessWindowMs,
      totalWallMs: Math.round(totalWallMs),
      freshMs: Math.round(this.freshMs),
      unavailableMs: Math.round(this.unavailableMs),
      freshnessPct,
      endpointUp: this.endpointUp,
      endpointAvailabilityPct,
      liveFootageUp,
      sourceFrameCount: this.sourceFrameCount,
      outputFrameCount: this.outputFrameCount,
      placeholderFrameCount: this.placeholderFrameCount,
      lastSourceFrameWallMs: this.lastSourceFrameWall,
      lastSourceFrameAgeMs: this.ageMs(monoNow) !== null ? Math.round(this.ageMs(monoNow)) : null,
      sourceTimestampAvailable: this.sourceTimestampAvailable,
      gapCount: allGaps.length,
      worstGapMs,
      gapHistogram: histogram,
      p95ReconnectMs,
      sessionCount: this.sessionCount,
      errorCount: this.errorCount,
      isSeamless: this.sourceFrameCount > 0 && allGaps.length === 0 && freshnessPct >= 99.9,
    };
  }
}
