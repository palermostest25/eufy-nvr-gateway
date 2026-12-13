// What a camera's stream says about it: { kind, title, detail }. `kind` picks the overlay design
// (see overlay/design.mjs); title and detail are the label's two lines. Pure.

export const WAKE_REASONS = {
  motion: 'Motion detected',
  personDetected: 'Person detected',
  vehicleDetected: 'Vehicle detected',
  petDetection: 'Pet detected',
  strangerDetected: 'Stranger detected',
  doorbellPress: 'Doorbell pressed',
};

// A wake-up someone asked for (kind "manual"), by who asked (camera.wakeBy).
export const MANUAL_WAKES = {
  homekit: 'Live view in HomeKit',
  web: 'Requested on the web page',
  api: 'Requested over the API',
};
const wakeText = (cam) => (cam.wakeReason === 'manual' ? MANUAL_WAKES[cam.wakeBy] ?? MANUAL_WAKES.api : WAKE_REASONS[cam.wakeReason] ?? 'Waking');

// Doorbell models (T82xx) can still be woken by a ring when the battery is low.
const isDoorbell = (model) => /^T82/.test(model ?? '');

// cam:     the camera's current facts (state, times, battery, picture)
// offline: null, or 'login' / 'connection' when eufy events can't arrive
// The checks run in order of importance: the first that applies wins.
export function viewFor(cam, { offline, now, time }) {
  const knownTime = !cam.pictureFromEvent && cam.lastLiveAt;   // eufy's stored event image has no time
  const lastFrameHms = knownTime ? time.hms(cam.lastLiveAt) : null;

  // The live hold is counted in seconds (30 s after the last detection), so its end shows them too.
  if (cam.state === 'LIVE') {
    if (cam.effectiveMode === 'continuous-preferred') {
      return { kind: 'live', title: 'Live', detail: 'Continuous-preferred' };
    }
    return { kind: 'live', title: 'Live', detail: `until ${time.hms(cam.deadline)}` };
  }
  if (cam.supervisorState === 'PAUSED') {
    return { kind: 'offline', title: 'CAMERA PAUSED', detail: lastFrameHms ? `LAST LIVE FRAME ${lastFrameHms}` : 'Stream paused by operator' };
  }
  if (cam.supervisorState === 'UNCONFIGURED') {
    return { kind: 'nopicture', title: 'UNCONFIGURED', detail: 'Complete local commissioning wizard' };
  }
  if (cam.supervisorState === 'AUTH_REQUIRED') {
    return { kind: 'offline', title: 'SOURCE OFFLINE', detail: lastFrameHms ? `AUTH REQUIRED · LAST LIVE FRAME ${lastFrameHms}` : 'Authentication required · see web page' };
  }
  if (cam.supervisorState === 'RECONNECTING') {
    return { kind: 'waking', title: 'RECONNECTING', detail: lastFrameHms ? `LAST LIVE FRAME ${lastFrameHms}` : 'Reopening source session' };
  }
  if (cam.state === 'WAKING') {
    return { kind: 'waking', title: 'Waking up', detail: `${wakeText(cam)} · ${time.hm(cam.wakeAt)}` };
  }
  if (cam.supervisorState === 'BACKOFF' || cam.supervisorState === 'DEGRADED' || cam.supervisorState === 'ERROR') {
    return {
      kind: 'offline',
      title: 'SOURCE OFFLINE',
      detail: lastFrameHms ? `LAST LIVE FRAME ${lastFrameHms}` : (cam.supervisorReason || 'Waiting to reconnect'),
    };
  }
  if (offline) {
    return { kind: 'offline', title: 'Offline', detail: offline === 'login' ? 'eufy login needed · see web page' : 'Reconnecting to eufy' };
  }
  if (!cam.picture) return { kind: 'nopicture', title: 'No picture yet', detail: 'Appears after the first event' };

  if (cam.failedAt) {
    return { kind: 'nowake', title: 'Didn’t wake up', detail: `${time.hm(cam.failedAt)} · picture from ${knownTime ? time.hm(cam.lastLiveAt) : 'the last event'}` };
  }
  // The camera's Eufy mode is Disarmed (or eufy's Off): it doesn't watch for anything, so it isn't
  // just sleeping. Since when, as for sleeping (eufy-mode.mjs keeps the time).
  if (cam.eufyMode === 'disarmed' || cam.eufyMode === 'off') {
    return { kind: 'disarmed', title: cam.eufyMode === 'off' ? 'Eufy mode Off' : 'Disarmed',
      detail: cam.eufyModeSince ? time.since(cam.eufyModeSince, now) : 'Eufy mode' };
  }
  if (cam.battery != null && cam.battery < cam.minBatteryPct) {
    return { kind: 'lowbattery', title: `Sleeping · battery ${cam.battery} %`,
      detail: isDoorbell(cam.model) ? 'Wakes only for the doorbell' : 'Wakes only on request' };
  }
  return { kind: 'asleep', title: 'Sleeping', detail: knownTime ? time.since(cam.lastLiveAt, now) : 'picture from the last event' };
}

// Equal keys mean the same picture: no need to render again.
export const viewKey = (v) => `${v.kind}|${v.title}|${v.detail}`;
