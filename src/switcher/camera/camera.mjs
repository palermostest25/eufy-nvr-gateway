// One camera: its state (IDLE -> WAKING -> LIVE -> IDLE) and what its stream shows.
//
//   IDLE    asleep. The stream replays a pre-encoded loop of the sleeping picture.
//   WAKING  a trigger arrived; the live feed is opening. The loop shows "Waking up".
//   LIVE    live video; the stream switches to it at a keyframe.
//
// The pieces: live-feed.mjs (converting or passing through the camera's video),
// sleeping-picture.mjs (the picture for every other state). Everything with side effects (ffmpeg,
// files, the clock) comes in through `deps`, so the behaviour can be tested without video:
//
//   log, now, time                         logging, clock, time formatting (time-format.mjs)
//   offline()                              null | 'login' | 'connection'   (BridgeClient.offline)
//   feed                                   video/feed.mjs: what the stream plays
//   renderLoop({ cam, picture, view, codec }) -> { still: rawFrame, frames: encodedLoop }
//   openLiveFeed({ cam, onFrame, onCodec, onClose })              converting       -> { stop() }
//   openPassthrough({ cam, codec, onFrame, onPicture, onThumbnail, onClose })  passing through -> { stop() }
//   createEncoder({ cam, getFrame, onFrame }) -> { start(), stop() }
//   saveLastFrame(cam, { raw } | { jpeg }), saveCodec(cam, codec)   kept for after a restart
//   openLiveAudio(cam) -> { stop() }        only with `audio: true`: the camera's sound, from the wake-up
//                                           until the session's live connection closes

import { CAMERA_DEFAULTS, decideTrigger, stopReason, deadlineWhenLive, holdForPictureMotion } from '../policy.mjs';
import { pictureMoved } from '../picture-motion.mjs';
import { viewFor } from '../labels.mjs';
import { videoInfo } from '../video-info.mjs';
import { chooseLiveMode, openLiveFeed, endLiveFeed } from './live-feed.mjs';
import { showCurrentState, cancelRendering } from './sleeping-picture.mjs';
import { CONTINUOUS_DEFAULTS, isValidStreamMode } from '../../supervisor/states.mjs';
import { RetryController } from '../../supervisor/backoff.mjs';
import { PowerGuard } from '../../supervisor/power-guard.mjs';
import { FreshnessTracker } from '../../supervisor/freshness.mjs';

export class Camera {
  constructor(settings, deps) {
    Object.assign(this, CAMERA_DEFAULTS, settings);
    this.deps = deps;
    this.state = 'IDLE';
    this.requestedMode = isValidStreamMode(this.mode) ? this.mode : 'event';
    this.effectiveMode = this.requestedMode;
    this.supervisorState = this.requestedMode === 'paused' ? 'PAUSED' : 'IDLE';
    this.supervisorReason = null;
    this.sessionGen = 0;
    this.station = settings.station ?? this.serial ?? 'default-station';
    this.firmware = settings.firmware ?? 'unknown';
    this.temperatureC = null;
    this.picture = null;              // what the sleeping overlay sits on: { raw } | { jpeg } | { file } | null
    this.pictureFromEvent = false;    // eufy's stored event image: its time is unknown
    this.frame = null;                // the newest raw picture on the stream (snapshots read it)
    this.liveJpeg = null;             // the newest picture while passing through (keyframes only)
    this.codec = null;                // what the camera sends: 'h264' | 'hevc', once learned
    this.lastLiveAt = 0;
    this.lastSourceFrameMono = 0;
    this.sessionStartMono = 0;
    this.liveStartMono = 0;
    this.deadline = 0; this.sessionStart = 0; this.liveStart = 0; this.lastStop = 0; this.reconnects = 0;
    this.wakeReason = null; this.wakeBy = null; this.wakeAt = 0; this.failedAt = 0;
    this.lastDetectionAt = 0;         // the camera's (or the web page's) last trigger
    this.lastMotionAt = 0;            // legitimate source motion timestamp for ONVIF gating
    this.thumbnail = null;            // the previous keyframe's thumbnail this session (picture-motion.mjs)
    this.movingSince = 0;             // when movement in the picture first kept this session live
    this.battery = null; this.charging = null; this.solar = null; this.model = null;
    this.liveFeed = null;
    this.liveMode = null;             // 'transcode' | 'passthrough' for the current session
    this.closeWhenShown = null;       // a pass-through feed kept on air until the sleeping loop is ready
    this.slotRelease = null;          // StationScheduler lease release callback
    const cont = { ...CONTINUOUS_DEFAULTS, ...(settings.continuous ?? {}) };
    this.continuous = cont;
    const monoClock = deps.nowMono ?? (() => deps.now());
    this.nowMono = monoClock;
    this.retry = new RetryController(cont);
    this.powerGuard = new PowerGuard({
      externalPowerConfirmed: this.externalPowerConfirmed === true,
      powerGuardPolicy: this.powerGuardPolicy,
      lowBatteryPct: Math.max(this.minBatteryPct, 20),
      criticalBatteryPct: this.minBatteryPct,
    });
    this.freshness = new FreshnessTracker({
      freshnessWindowMs: this.freshnessWindowMs ?? cont.freshnessWindowMs,
      nowMono: monoClock,
      nowWall: deps.now,
    });
    this.encoder = deps.createEncoder({
      cam: this,
      getFrame: () => this.frame,
      onFrame: (f) => {
        this.freshness.noteOutputFrame({ isPlaceholder: false });
        deps.feed.pushLive(f);
      },
    });
    this.shownKey = '';               // the state currently on the stream (or being rendered)
    this.renderId = 0;
    this._reconcileMode(false);
  }

  // True only when legitimate source motion is active (never from placeholder/reconnect/paused).
  isMotionActive(now = this.deps.now()) {
    if (this.supervisorState === 'PAUSED' || this.supervisorState === 'BACKOFF'
        || this.supervisorState === 'DEGRADED' || this.supervisorState === 'AUTH_REQUIRED'
        || this.supervisorState === 'UNCONFIGURED' || this.supervisorState === 'ERROR') {
      return false;
    }
    if (this.effectiveMode === 'continuous-preferred') {
      // In continuous mode, the stream stays LIVE permanently; ONVIF motion MUST reflect real
      // source motion events/picture delta rather than "state !== IDLE".
      if (this.state !== 'LIVE') return false;
      return this.lastMotionAt > 0 && (now - this.lastMotionAt) <= this.continuous.motionHoldMs;
    }
    // Event mode: active while waking/live for a real event (or within motion hold).
    return this.state !== 'IDLE';
  }

  setMode(mode, { externalPowerConfirmed } = {}) {
    if (!isValidStreamMode(mode)) throw new Error(`invalid mode "${mode}"`);
    if (externalPowerConfirmed !== undefined) {
      this.externalPowerConfirmed = Boolean(externalPowerConfirmed);
      this.powerGuard.setExternalPowerConfirmed(this.externalPowerConfirmed);
    }
    this.requestedMode = mode;
    this.mode = mode;
    if (mode === 'paused') {
      this.effectiveMode = 'paused';
      this.stop('paused by operator', 'PAUSED');
      return this.effectiveMode;
    }
    if (this.supervisorState === 'PAUSED') {
      this.retry.reset(this.nowMono());
      this.supervisorState = 'IDLE';
      this.supervisorReason = 'resumed';
      this.refresh();
    }
    this._reconcileMode(true);
    return this.effectiveMode;
  }

  pause() {
    return this.setMode('paused');
  }

  resume(targetMode = null) {
    const next = targetMode && targetMode !== 'paused' ? targetMode : (this.requestedMode === 'paused' ? 'event' : this.requestedMode);
    this.retry.reset(this.nowMono());
    return this.setMode(next);
  }

  setExternalPowerConfirmed(confirmed) {
    this.externalPowerConfirmed = Boolean(confirmed);
    this.powerGuard.setExternalPowerConfirmed(this.externalPowerConfirmed);
    this._reconcileMode(true);
  }

  updatePowerTelemetry({ batteryPct, charging, solar, temperatureC } = {}) {
    if (batteryPct != null) this.battery = Number(batteryPct);
    if (typeof charging === 'boolean') this.charging = charging;
    if (typeof solar === 'boolean') this.solar = solar;
    if (temperatureC !== undefined) this.temperatureC = temperatureC;
    this.powerGuard.updateTelemetry({ batteryPct: this.battery, charging: this.charging, solar: this.solar, temperatureC: this.temperatureC }, this.deps.now());
    this._reconcileMode(true);
  }

  _reconcileMode(allowStop) {
    if (this.requestedMode === 'paused') {
      this.effectiveMode = 'paused';
      if (allowStop && this.state !== 'IDLE') this.stop('paused', 'PAUSED');
      return;
    }
    const verdict = this.powerGuard.evaluate(this.requestedMode);
    const prev = this.effectiveMode;
    this.effectiveMode = verdict.fallbackMode;
    if (allowStop && prev === 'continuous-preferred' && this.effectiveMode === 'event') {
      this.deps.log(this.name, `power guard fell back to event mode: ${verdict.reason}`);
      this.supervisorReason = verdict.reason;
      if (this.state !== 'IDLE') this.stop(`power guard: ${verdict.reason}`, 'IDLE');
    }
  }

  // The codec of this camera's RTSP stream: the camera's own when passing it through.
  streamCodec() {
    return !this.transcode && this.codec ? this.codec : 'h264';
  }

  view() {
    return viewFor(this, { offline: this.deps.offline(), now: this.deps.now(), time: this.deps.time });
  }

  refresh() {
    return showCurrentState(this);
  }

  // kind: a bridge event (motion, doorbellPress, …) or "manual"; by: who asked for a manual wake-up
  // ("homekit", "web" or "api"), for its waking label.
  trigger(kind, by = null) {
    const now = this.deps.now();
    if (this.effectiveMode === 'paused') {
      return this.deps.log(this.name, `${kind}: ignored, camera is paused`);
    }
    if (kind !== 'manual') this.lastMotionAt = now;
    if (this.effectiveMode === 'continuous-preferred') {
      // In continuous mode, detections record real motion without disrupting a healthy session.
      this.lastDetectionAt = now;
      if (this.state === 'IDLE') this._startContinuous(now, kind, by);
      return;
    }
    const decision = decideTrigger(this, kind, now);
    const what = by ? `${kind} (${by})` : kind;
    if (decision.action === 'ignore') return this.deps.log(this.name, `${what}: ignored, ${decision.reason}`);
    this.deadline = decision.holdUntil;
    this.lastDetectionAt = now;
    if (decision.action === 'extend') return this.deps.log(this.name, `${what}: extended until ${this.deps.time.hms(this.deadline)}`);

    this._openSession({ now, kind, by, reconnecting: false });
  }

  _openSession({ now, kind, by = null, reconnecting = false }) {
    if (this.deps.scheduler) {
      const slot = this.deps.scheduler.tryAcquire(this.station, this.name);
      if (!slot.granted) {
        this.supervisorState = 'BACKOFF';
        this.supervisorReason = slot.reason;
        this.refresh();
        return false;
      }
      this.slotRelease = slot.release;
    }
    const mono = this.nowMono();
    this.sessionGen++;
    this.freshness.noteSessionStart();
    if (reconnecting) this.freshness.noteReconnectStart(mono);
    this.closeWhenShown?.stop();         // the previous session's feed, if still on air
    this.closeWhenShown = null;
    const what = by ? `${kind} (${by})` : kind;
    Object.assign(this, {
      state: 'WAKING',
      supervisorState: reconnecting ? 'RECONNECTING' : 'STARTING',
      supervisorReason: reconnecting ? 'reconnecting source session' : 'starting source session',
      sessionStart: now,
      sessionStartMono: mono,
      liveStart: 0,
      liveStartMono: 0,
      lastSourceFrameMono: 0,
      reconnects: 0,
      wakeReason: kind,
      wakeBy: by,
      wakeAt: now,
      thumbnail: null,
      movingSince: 0,
    });
    this.liveMode = chooseLiveMode(this);
    const how = this.liveMode === 'passthrough' ? `${this.codec} pass-through` : 'converting';
    const holdLabel = this.effectiveMode === 'continuous-preferred' ? 'continuous-preferred' : `hold until ${this.deps.time.hms(this.deadline)}`;
    this.deps.log(this.name, `${what}: waking camera (${how}, ${holdLabel})`);
    this.refresh();
    openLiveFeed(this);
    // Sound from the start: whatever the camera hears while it wakes is on the stream too, before
    // the first picture. It ends with the live connection (endLiveFeed), not with the hold time.
    this.liveAudio = this.deps.openLiveAudio?.(this) ?? null;
    return true;
  }

  _startContinuous(now, kind = 'continuous', by = null) {
    const mono = this.nowMono();
    const offline = this.deps.offline();
    if (offline === 'login') {
      this.supervisorState = 'AUTH_REQUIRED';
      this.supervisorReason = 'Eufy login required';
      this.refresh();
      return false;
    }
    const verdict = this.retry.canAttempt(mono);
    if (!verdict.allowed) {
      this.supervisorState = verdict.state ?? 'BACKOFF';
      this.supervisorReason = verdict.reason;
      this.refresh();
      return false;
    }
    this.retry.recordAttempt(mono);
    this.deadline = Number.MAX_SAFE_INTEGER;
    return this._openSession({ now, kind, by, reconnecting: this.freshness.sourceFrameCount > 0 });
  }

  goLive() {
    this.state = 'LIVE';
    this.supervisorState = 'LIVE';
    this.supervisorReason = 'source media arriving';
    this.liveStart = this.lastLiveAt;
    this.liveStartMono = this.nowMono();
    this.failedAt = 0;
    if (this.effectiveMode !== 'continuous-preferred') {
      this.deadline = deadlineWhenLive(this, this.liveStart);
    }
    cancelRendering(this);
    this.deps.log(this.name, `live after ${((this.liveStart - this.sessionStart) / 1000).toFixed(1)} s`);
  }

  // A thumbnail of the live picture (one per keyframe): movement keeps the session live.
  seePicture(thumbnail) {
    const moved = this.state === 'LIVE' && pictureMoved(this.thumbnail, thumbnail);
    this.thumbnail = thumbnail;
    if (!moved) return;
    const now = this.deps.now();
    this.lastMotionAt = now;
    if (this.effectiveMode === 'continuous-preferred') return;
    const until = holdForPictureMotion(this, now);
    if (!until) return;
    this.deadline = until;
    if (!this.movingSince) {
      this.movingSince = now;
      this.deps.log(this.name, `motion in the picture: staying live (until ${this.deps.time.hms(until)} for now)`);
    }
  }

  learnCodec(codec) {
    if (codec === this.codec) return;
    this.codec = codec;
    this.deps.saveCodec(this, codec);
    this.deps.log(this.name, `camera sends ${codec}`);
  }

  stop(why, nextSupervisorState = null) {
    if (this.state === 'IDLE') {
      if (nextSupervisorState && this.supervisorState !== nextSupervisorState) {
        this.supervisorState = nextSupervisorState;
        this.supervisorReason = why;
        this.refresh();
      }
      return;
    }
    const now = this.deps.now();
    this.deps.log(this.name, `stopped (${why}) after ${((now - this.sessionStart) / 1000).toFixed(0)} s`);
    if (!this.liveStart) this.failedAt = now;   // never got a picture: "Didn't wake up"
    this.sessionGen++; // invalidate any late callbacks from the closing feed
    endLiveFeed(this);
    this.slotRelease?.();
    this.slotRelease = null;
    const targetSup = nextSupervisorState ?? (this.effectiveMode === 'paused' ? 'PAUSED' : 'IDLE');
    Object.assign(this, { state: 'IDLE', supervisorState: targetSup, supervisorReason: why, lastStop: now });
    this.refresh();
  }

  // Called every second.
  check() {
    const now = this.deps.now();
    const mono = this.nowMono();
    this.freshness.tick(mono);
    this._reconcileMode(true);

    if (this.effectiveMode === 'paused') {
      if (this.state !== 'IDLE') this.stop('paused', 'PAUSED');
      return;
    }

    if (this.effectiveMode === 'continuous-preferred') {
      if (this.state === 'WAKING') {
        if (mono - this.sessionStartMono >= this.continuous.firstFrameTimeoutMs) {
          this.freshness.noteError();
          const dec = this.retry.recordFailure(mono, { kind: 'transient', message: 'first-frame timeout' });
          this.stop('no video from camera (first-frame timeout)', dec.state ?? 'BACKOFF');
          return;
        }
      } else if (this.state === 'LIVE') {
        const lastMono = this.lastSourceFrameMono || this.liveStartMono || this.sessionStartMono;
        if (mono - lastMono >= this.continuous.stallThresholdMs) {
          this.freshness.noteError();
          const dec = this.retry.recordFailure(mono, { kind: 'transient', message: 'source frame stall' });
          this.stop('source stalled', dec.state ?? 'BACKOFF');
          return;
        }
        this.retry.noteStablePlayback(mono - (this.liveStartMono || mono));
      } else if (this.state === 'IDLE') {
        this._startContinuous(now, 'continuous', null);
      }
      return;
    }

    const why = stopReason(this, now);
    if (why) this.stop(why);
  }

  status() {
    const { kind, title, detail } = this.view();
    const mono = this.nowMono();
    const freshness = this.freshness.report(mono);
    const powerEval = this.powerGuard.evaluate(this.requestedMode);
    const retry = this.retry.status(mono);
    return {
      name: this.name, serial: this.serial, station: this.station, firmware: this.firmware,
      state: this.state,
      supervisorState: this.supervisorState,
      supervisorReason: this.supervisorReason,
      mode: this.requestedMode,
      effectiveMode: this.effectiveMode,
      sourceType: this.source?.type ?? 'p2p',
      battery: this.battery,
      charging: this.charging, solar: this.solar, temperatureC: this.temperatureC,
      externalPowerConfirmed: this.externalPowerConfirmed === true,
      power: { ...this.powerGuard.snapshot(), status: powerEval.powerStatus, warnings: powerEval.warnings },
      endpointUp: freshness.endpointUp,
      liveFootageUp: freshness.liveFootageUp,
      freshness,
      retry,
      motionActive: this.isMotionActive(),
      resolution: `${this.width}x${this.height}`, fps: this.fps, bitrateKbps: this.bitrateKbps,
      rtsp: `/${this.name}`,
      display: { kind, title, detail },
      video: videoInfo({ transcode: this.transcode, codec: this.codec, streamCodec: this.deps.feed.codec }),
      audio: this.deps.openLiveAudio ? 'AAC · 16 kHz mono' : null,
      liveUntil: this.state === 'IDLE' || this.effectiveMode === 'continuous-preferred' ? null : this.deps.time.hms(this.deadline),
      lastSeen: this.lastLiveAt ? this.deps.time.hms(this.lastLiveAt) : null,
    };
  }
}
