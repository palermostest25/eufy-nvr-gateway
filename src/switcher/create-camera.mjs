// Builds one camera with everything it needs: its stream (Feed + Publisher), and the real
// implementations of the side effects that camera.mjs keeps abstract.

import { writeFileSync } from 'node:fs';
import { Camera } from './camera/camera.mjs';
import { lastFrameFile } from './initial-picture.mjs';
import { loadCodec, saveCodec } from './codec-memory.mjs';
import { eufyModeMemory, noteEufyMode } from './eufy-mode.mjs';
import { Feed } from '../video/feed.mjs';
import { Publisher } from '../video/publisher.mjs';
import { LiveEncoder } from '../video/live-encoder.mjs';
import { openLiveDecoder } from '../video/live-decoder.mjs';
import { openPassthrough } from '../video/passthrough.mjs';
import { encodeJpeg } from '../video/ffmpeg.mjs';
import { renderStateLoop } from '../overlay/index.mjs';
import { AudioFeed } from '../audio/audio-feed.mjs';
import { openLiveAudio } from '../audio/live-audio.mjs';
import { createSourceAdapter } from '../sources/index.mjs';

export function createCamera(settings, { config, bridge, log, time, tmpDir, hub, scheduler = null }) {
  const sourceType = settings.source?.type ?? 'p2p';
  const adapter = sourceType !== 'p2p'
    ? createSourceAdapter(settings.source, { bridgeHttp: config.bridgeHttp, bridge, log })
    : null;
  const streamUrl = (cam) => `${config.bridgeHttp}/stream/${cam.serial}`;
  const feed = new Feed({ maxLiveBacklog: (settings.fps ?? 15) * 2 });
  const camera = new Camera(settings, {
    log, time, feed, scheduler,
    now: Date.now,
    nowMono: () => performance.now(),
    offline: () => bridge.offline(),
    renderLoop: ({ cam, picture, view, codec }) => renderStateLoop({ cam, picture, view, codec, tmpDir }),
    openLiveFeed: ({ cam, onFrame, onCodec, onClose }) => {
      if (adapter) {
        return adapter.start({
          cam,
          name: cam.name,
          serial: cam.serial,
          onFrame,
          onCodec,
          onClose: (info) => onClose(info?.code ?? (info?.graceful ? 0 : 1)),
          onError: () => onClose(1),
        });
      }
      return openLiveDecoder({ cam, url: streamUrl(cam), onFrame, onCodec, onClose, log });
    },
    openPassthrough: ({ cam, codec, onFrame, onPicture, onThumbnail, onClose }) =>
      openPassthrough({ cam, url: streamUrl(cam), codec, onFrame, onPicture, onThumbnail, onClose, log }),
    createEncoder: ({ cam, getFrame, onFrame }) => new LiveEncoder({ cam, getFrame, onFrame, log }),
    saveLastFrame: (cam, picture) => saveLastFrame(cam, picture, config.dataDir)
      .catch((e) => log(cam.name, 'saving last frame failed:', e.message)),
    saveCodec: (cam, codec) => saveCodec(config.dataDir, cam, codec),
  });
  camera.adapter = adapter;
  camera.codec = loadCodec(config.dataDir, camera);
  // Its Eufy mode, and since when (eufy-mode.mjs): "Disarmed · since 18:33".
  const modeMemory = eufyModeMemory(config.dataDir);
  camera.noteEufyMode = (mode) => noteEufyMode(camera, mode, { now: Date.now(), memory: modeMemory });
  feed.codec = camera.streamCodec();   // the publisher starts in the right format
  // With audio: an AAC track (the camera's sound while live, silence otherwise). Its silent frame is
  // made at start-up (silence.mjs) before the publisher starts.
  const audio = camera.audio ? new AudioFeed({ silence: null }) : null;
  if (audio) {
    camera.deps.openLiveAudio = (cam) => openLiveAudio({ name: cam.name, url: `${config.bridgeHttp}/audio/${cam.serial}`, audioFeed: audio, log });
  }
  camera.publisher = new Publisher({
    name: camera.name,
    fps: camera.fps,
    feed,
    audio,
    log,
    publish: (o) => hub.publish(camera.name, o),
    onOutputFrame: ({ isPlaceholder }) => camera.freshness.noteOutputFrame({ isPlaceholder }),
  });
  return camera;
}

// The last live picture, kept for after a restart: a raw frame (converted) or a JPEG (passed through).
async function saveLastFrame(cam, picture, dataDir) {
  const file = lastFrameFile(dataDir, cam);
  if (picture.jpeg) writeFileSync(file, picture.jpeg);
  else await encodeJpeg(cam, picture.raw, file);
}
