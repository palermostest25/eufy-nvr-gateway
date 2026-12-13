// A camera's live video during a session: its own H.264/H.265 passed through (the default), or
// converted (decoded, then encoded as H.264) with `transcode: true` or while its codec is unknown. Opening the feed wakes the camera; closing
// it lets the camera sleep.

import { shouldReconnect } from '../policy.mjs';
import { thumbnailFromLuma } from '../picture-motion.mjs';

// Converting: how often a decoded picture is turned into a thumbnail (as often as eufy keyframes).
export const THUMBNAIL_EVERY_MS = 4000;

// Pass through only when the stream already runs in the camera's codec: codecs are never mixed.
export function chooseLiveMode(cam) {
  return !cam.transcode && cam.codec && cam.deps.feed.codec === cam.codec ? 'passthrough' : 'transcode';
}

export function openLiveFeed(cam) {
  const gen = cam.sessionGen;
  const onClose = (code) => {
    if (cam.sessionGen !== gen) return;   // discard stale session close
    onFeedClosed(cam, code);
  };
  cam.liveFeed = cam.liveMode === 'passthrough'
    ? cam.deps.openPassthrough({
      cam, codec: cam.codec, onClose,
      onFrame: (frame) => { if (cam.sessionGen === gen) onPassedThroughFrame(cam, frame); },
      onPicture: (jpeg) => { if (cam.sessionGen === gen) cam.liveJpeg = jpeg; },
      onThumbnail: (thumbnail) => { if (cam.sessionGen === gen) cam.seePicture(thumbnail); },
    })
    : cam.deps.openLiveFeed({
      cam, onClose,
      onFrame: (frame) => { if (cam.sessionGen === gen) onConvertedFrame(cam, frame); },
      onCodec: (codec) => { if (cam.sessionGen === gen) cam.learnCodec(codec); },
    });
}

// Converting: a decoded raw picture. The first one starts the live encoder.
function onConvertedFrame(cam, frame) {
  cam.frame = frame;
  const now = cam.deps.now();
  const mono = cam.nowMono ? cam.nowMono() : now;
  cam.lastLiveAt = now;
  cam.lastSourceFrameMono = mono;
  cam.freshness?.noteSourceFrame({ monoNow: mono, wallNow: now });
  if (cam.lastLiveAt - (cam.thumbnailAt ?? 0) >= THUMBNAIL_EVERY_MS) {
    cam.thumbnailAt = cam.lastLiveAt;
    cam.seePicture(thumbnailFromLuma(frame, cam.width, cam.height));
  }
  if (cam.state !== 'WAKING') return;
  cam.goLive();
  cam.deps.feed.armLive();
  cam.encoder.start();
}

// Passing through: one of the camera's own encoded frames. Live starts at its first keyframe.
function onPassedThroughFrame(cam, frame) {
  const now = cam.deps.now();
  const mono = cam.nowMono ? cam.nowMono() : now;
  cam.lastLiveAt = now;
  cam.lastSourceFrameMono = mono;
  cam.freshness?.noteSourceFrame({ monoNow: mono, wallNow: now });
  if (cam.state === 'WAKING') cam.deps.feed.armLive();
  cam.deps.feed.pushLive(frame);
  if (cam.state === 'WAKING' && cam.deps.feed.mode === 'live') cam.goLive();
}

// The session is over: keep its last picture for the sleeping picture, and let the camera sleep.
// A pass-through feed is all that's on air, so it stays until the sleeping loop is ready (a
// converted session keeps its encoder running instead). The sound stays as long as the live
// connection does: nothing the camera still sends is cut.
export function endLiveFeed(cam) {
  const audio = cam.liveAudio;
  cam.liveAudio = null;
  const passedThrough = cam.liveMode === 'passthrough';
  const last = passedThrough ? cam.liveJpeg && { jpeg: cam.liveJpeg } : cam.liveStart && { raw: cam.frame };
  if (cam.liveStart && last) {
    cam.picture = last;
    cam.pictureFromEvent = false;
    cam.deps.saveLastFrame(cam, last);
  }
  const feed = cam.liveFeed;
  if (passedThrough && cam.liveStart && feed) {
    cam.closeWhenShown = { stop() { feed.stop(); audio?.stop(); } };
  } else {
    feed?.stop();
    audio?.stop();
  }
  cam.liveFeed = null;
}

function onFeedClosed(cam, code) {
  cam.liveFeed = null;
  if (cam.liveMode === 'passthrough' && !cam.liveStart && cam.state === 'WAKING') {
    cam.deps.log(cam.name, `pass-through failed (${code}), converting this session`);
    cam.liveMode = 'transcode';
    return openLiveFeed(cam);
  }
  if (cam.effectiveMode === 'continuous-preferred') {
    const mono = cam.nowMono ? cam.nowMono() : cam.deps.now();
    const hadLive = Boolean(cam.liveStart);
    const liveDurationMs = hadLive ? Math.max(0, mono - (cam.liveStartMono || mono)) : 0;
    if (hadLive && code === 0) {
      cam.retry?.recordGracefulEnd(mono, { liveDurationMs });
      cam.deps.log(cam.name, 'continuous session ended naturally — scheduling reconnect');
      cam.stop('session ended naturally', 'RECONNECTING');
    } else {
      cam.freshness?.noteError();
      const dec = cam.retry?.recordFailure(mono, { kind: 'transient', message: `feed closed (${code})` });
      cam.deps.log(cam.name, `continuous feed closed (${code}) — backoff ${Math.round((dec?.delayMs ?? 2000) / 1000)}s`);
      cam.stop(`feed closed (${code})`, dec?.state ?? 'BACKOFF');
    }
    return;
  }
  if (shouldReconnect(cam, cam.deps.now())) {
    cam.reconnects++;
    cam.deps.log(cam.name, `feed closed (${code}) mid-event, reconnect ${cam.reconnects}/${cam.maxReconnects}`);
    setTimeout(() => cam.state !== 'IDLE' && !cam.liveFeed && openLiveFeed(cam), 2000);
    return;
  }
  cam.deps.log(cam.name, `feed closed (${code})`);
  cam.stop('feed closed');
}
