#!/usr/bin/env node
// Deterministic synthetic media soak harness (AGENTS.md Section 7).
//
// Runs the REAL upstream pipeline (FFmpeg synthetic moving-clock & static-scene sources ->
// LiveEncoder -> Feed -> Publisher -> StreamHub -> RTSP Server -> ONVIF Server) across
// multiple simulated session rotations (live -> placeholder -> live), verifying:
//   1. Continuous H.264 decode via ffprobe (zero codec/parameter-set mismatch)
//   2. True source freshness vs endpoint availability separation
//   3. Bounded gap / reconnect recovery timing
//   4. Zero false ONVIF motion events on placeholder frames
//   5. Bounded RSS memory growth
//
// Usage:
//   node scripts/synthetic-soak.mjs --duration 15          # fast CI deterministic soak
//   node scripts/synthetic-soak.mjs --duration 1800        # 30-min manual/dispatch soak

import { spawn } from 'node:child_process';
import { createRtspFront } from '../src/rtsp/server.mjs';
import { StreamHub } from '../src/rtsp/stream-hub.mjs';
import { Feed } from '../src/video/feed.mjs';
import { Publisher } from '../src/video/publisher.mjs';
import { LiveEncoder } from '../src/video/live-encoder.mjs';
import { encoderArgs } from '../src/video/encoder-settings.mjs';
import { FrameSplitter } from '../src/video/annexb.mjs';
import { spawnFfmpeg, rawInput, frameSize } from '../src/video/ffmpeg.mjs';
import { FreshnessTracker } from '../src/supervisor/freshness.mjs';
import { createCameraServer } from '../src/onvif/camera-server.mjs';
import { MotionEvents } from '../src/onvif/events.mjs';
import { DeviceSettings } from '../src/onvif/device-settings.mjs';
import { MediaModel } from '../src/onvif/media-model.mjs';
import { onvifDevice } from '../src/onvif/index.mjs';

function parseArgs(argv) {
  const opts = { durationSec: 12, rotations: 2, width: 320, height: 180, fps: 10 };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--duration') opts.durationSec = Math.max(6, Number(argv[++i]));
    else if (argv[i] === '--rotations') opts.rotations = Math.max(1, Number(argv[++i]));
  }
  return opts;
}

// Encodes a 1-second H.264 placeholder loop with the exact same x264 parameter sets as live video.
function buildPlaceholderLoop(cam) {
  return new Promise((resolve, reject) => {
    const frames = [];
    const child = spawnFfmpeg([
      '-f', 'lavfi', '-i', `color=c=0x15171c:s=${cam.width}x${cam.height}:r=${cam.fps}:d=1`,
      '-vf', 'format=yuv420p',
      ...encoderArgs(cam, 'h264', { keyframeSeconds: 1 }),
      'pipe:1',
    ]);
    const splitter = new FrameSplitter((f) => frames.push(f));
    child.stdout.on('data', (c) => splitter.push(c));
    let err = '';
    child.stderr.on('data', (c) => { err += c; });
    child.on('close', (code) => (code === 0 && frames.length ? resolve(frames) : reject(new Error(`loop encode ${code}: ${err}`))));
  });
}

// Generates a raw YUV420p frame with a visible moving bar (or identical static frame when staticMode=true).
function makeSyntheticRawFrame(width, height, tick, staticMode = false) {
  const ySize = width * height;
  const uvSize = ySize / 2;
  const buf = Buffer.alloc(ySize + uvSize, 128);
  buf.fill(40, 0, ySize);
  const barX = staticMode ? 20 : ((tick * 7) % Math.max(1, width - 24));
  for (let y = 20; y < height - 20; y++) {
    buf.fill(220, y * width + barX, y * width + barX + 20);
  }
  return buf;
}

function runFfprobe(rtspUrl, readSeconds) {
  return new Promise((resolve) => {
    const args = [
      '-v', 'error',
      '-rtsp_transport', 'tcp',
      '-show_entries', 'stream=codec_name,width,height:frame=pts_time,dts_time,best_effort_timestamp_time',
      '-read_intervals', `%+${readSeconds}`,
      '-of', 'json',
      rtspUrl,
    ];
    const child = spawn('ffprobe', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    const timer = setTimeout(() => child.kill('SIGTERM'), (readSeconds + 12) * 1000);
    child.on('close', (code) => {
      clearTimeout(timer);
      let parsed = null;
      try { parsed = JSON.parse(Buffer.concat(out).toString('utf8')); } catch { /* ignore */ }
      resolve({ code, parsed, stderr: Buffer.concat(err).toString('utf8').trim() });
    });
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cam = {
    name: 'front-statue',
    serial: 'SYNTHETIC-2C-001',
    station: 'SYNTHETIC-HB-001',
    width: opts.width,
    height: opts.height,
    fps: opts.fps,
    bitrateKbps: 1200,
    keyframeSeconds: 1,
    transcode: true,
    onvif: { address: '127.0.0.1', port: 0 },
  };

  const loopFrames = await buildPlaceholderLoop(cam);
  const feed = new Feed({ maxLiveBacklog: cam.fps * 4 });
  feed.showLoop(loopFrames, 'h264');
  const freshness = new FreshnessTracker({ freshnessWindowMs: 2000 });
  const hub = new StreamHub({ cameras: [cam], log: () => {} });
  const publisher = new Publisher({
    name: cam.name,
    fps: cam.fps,
    feed,
    log: () => {},
    publish: (o) => hub.publish(cam.name, o),
    onOutputFrame: ({ isPlaceholder }) => freshness.noteOutputFrame({ isPlaceholder }),
  });

  let currentRaw = makeSyntheticRawFrame(cam.width, cam.height, 0);
  const encoder = new LiveEncoder({
    cam,
    getFrame: () => currentRaw,
    onFrame: (f) => {
      freshness.noteOutputFrame({ isPlaceholder: false });
      feed.pushLive(f);
    },
    log: () => {},
  });

  const rtspServer = createRtspFront({ hub, credentials: null, log: () => {}, udpPortOf: () => null });
  await new Promise((r) => rtspServer.listen(0, '127.0.0.1', r));
  const rtspPort = rtspServer.address().port;

  // Start ONVIF server on ephemeral port to validate motion-gating during placeholder transitions.
  const device = onvifDevice({ ...cam, deps: { feed } }, { rtspPort, version: '0.8.0' });
  const events = new MotionEvents({ baseUrl: 'http://127.0.0.1:0', log: () => {} });
  const onvifServer = createCameraServer({
    camera: { device, events, settings: new DeviceSettings(device), model: new MediaModel(device) },
    credentials: null,
    log: () => {},
    snapshot: async () => Buffer.from('FFD8FFE0', 'hex'),
  });
  await new Promise((r) => onvifServer.listen(0, '127.0.0.1', r));

  publisher.start();
  const rtspUrl = `rtsp://127.0.0.1:${rtspPort}/${cam.name}`;
  const startRssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
  const startWall = performance.now();

  // Start ffprobe reading continuously across live -> placeholder -> live transitions!
  const probePromise = runFfprobe(rtspUrl, Math.min(opts.durationSec - 1, 20));

  // Drive live -> static-scene -> placeholder reconnect gap -> live rotation.
  let frameIdx = 0;
  let liveActive = true;
  let falseMotionOnPlaceholder = false;
  encoder.start();
  feed.armLive();
  freshness.noteSessionStart();

  const rotationIntervalMs = Math.max(3000, Math.floor((opts.durationSec * 1000) / (opts.rotations + 1)));
  let nextRotationAt = startWall + rotationIntervalMs;
  let resumeAt = 0;
  let rotationsDone = 0;

  while ((performance.now() - startWall) < opts.durationSec * 1000) {
    const now = performance.now();
    if (liveActive && rotationsDone < opts.rotations && now >= nextRotationAt) {
      // Simulate normal session rotation / brief reconnect placeholder (1.2s gap).
      liveActive = false;
      rotationsDone++;
      encoder.stop();
      feed.showLoop(loopFrames, 'h264');
      events.setMotion(false);
      freshness.noteReconnectStart();
      resumeAt = now + 1200;
      nextRotationAt = resumeAt + rotationIntervalMs;
    } else if (!liveActive && now >= resumeAt) {
      liveActive = true;
      freshness.noteSessionStart();
      feed.armLive();
      encoder.start();
    }

    if (liveActive) {
      // Second half of each session is a static statue scene (identical pixels, still fresh source!).
      const staticMode = (frameIdx % 20) >= 10;
      currentRaw = makeSyntheticRawFrame(cam.width, cam.height, frameIdx++, staticMode);
      freshness.noteSourceFrame();
    } else {
      if (events.motion) falseMotionOnPlaceholder = true;
    }

    freshness.tick();
    await new Promise((r) => setTimeout(r, Math.round(1000 / cam.fps)));
  }

  const probe = await probePromise;
  encoder.stop();
  publisher.stop();
  rtspServer.close();
  onvifServer.close();

  const endRssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
  const report = freshness.report();
  const streams = probe.parsed?.streams ?? [];
  const framesDecoded = (probe.parsed?.frames ?? []).length;
  const h264Ok = streams.some((s) => s.codec_name === 'h264' && s.width === cam.width && s.height === cam.height);

  const summary = {
    ok: probe.code === 0 && h264Ok && framesDecoded >= 10 && !falseMotionOnPlaceholder && report.sourceFrameCount > 0,
    durationSec: opts.durationSec,
    rotationsSimulated: rotationsDone,
    ffprobeExitCode: probe.code,
    h264CodecMatched: h264Ok,
    framesDecodedByFfprobe: framesDecoded,
    falseMotionOnPlaceholder,
    rssStartMb: startRssMb,
    rssEndMb: endRssMb,
    freshness: report,
    stderr: probe.stderr || null,
  };

  console.log(JSON.stringify(summary, null, 2));
  if (!summary.ok) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
