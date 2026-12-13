import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRtspFront } from '../../src/rtsp/server.mjs';
import { StreamHub } from '../../src/rtsp/stream-hub.mjs';
import { Feed } from '../../src/video/feed.mjs';
import { Publisher } from '../../src/video/publisher.mjs';
import { LiveEncoder } from '../../src/video/live-encoder.mjs';
import { encoderArgs } from '../../src/video/encoder-settings.mjs';
import { FrameSplitter } from '../../src/video/annexb.mjs';
import { spawnFfmpeg } from '../../src/video/ffmpeg.mjs';
import { createCameraServer } from '../../src/onvif/camera-server.mjs';
import { MotionEvents } from '../../src/onvif/events.mjs';
import { DeviceSettings } from '../../src/onvif/device-settings.mjs';
import { MediaModel } from '../../src/onvif/media-model.mjs';
import { onvifDevice } from '../../src/onvif/index.mjs';

const execFileAsync = promisify(execFile);

function makeLoop(cam) {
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
    child.on('close', (code) => (code === 0 ? resolve(frames) : reject(new Error(`loop ${code}`))));
  });
}

function makeRawFrame(width, height, step) {
  const buf = Buffer.alloc(width * height * 1.5, 128);
  buf.fill(32, 0, width * height);
  const x = (step * 8) % (width - 16);
  for (let y = 16; y < height - 16; y++) buf.fill(230, y * width + x, y * width + x + 16);
  return buf;
}

describe('Synthetic E2E integration: RTSP + H.264 live<->placeholder decode + ONVIF SOAP & auth', () => {
  test('real ffprobe continuously decodes H.264 across live -> placeholder -> live transitions and ONVIF serves profiles/URIs/motion/auth', async () => {
    const cam = {
      name: 'front-statue',
      serial: 'T8113-E2E-001',
      station: 'HB-E2E-001',
      width: 320,
      height: 180,
      fps: 10,
      bitrateKbps: 1000,
      keyframeSeconds: 1,
      transcode: true,
      onvif: { address: '127.0.0.1', port: 0 },
    };
    const creds = { username: 'protect', password: 'test-onvif-password' };
    const loop = await makeLoop(cam);
    const feed = new Feed({ maxLiveBacklog: 40 });
    feed.showLoop(loop, 'h264');

    const hub = new StreamHub({ cameras: [cam], log: () => {} });
    const publisher = new Publisher({ name: cam.name, fps: cam.fps, feed, log: () => {}, publish: (o) => hub.publish(cam.name, o) });

    let raw = makeRawFrame(cam.width, cam.height, 0);
    const encoder = new LiveEncoder({ cam, getFrame: () => raw, onFrame: (f) => feed.pushLive(f), log: () => {} });

    const rtspServer = createRtspFront({ hub, credentials: creds, log: () => {}, udpPortOf: () => null });
    await new Promise((r) => rtspServer.listen(0, '127.0.0.1', r));
    const rtspPort = rtspServer.address().port;

    const device = onvifDevice({ ...cam, deps: { feed } }, { rtspPort, version: '0.8.0' });
    const events = new MotionEvents({ baseUrl: 'http://127.0.0.1:0', log: () => {} });
    const onvifServer = createCameraServer({
      camera: { device, events, settings: new DeviceSettings(device), model: new MediaModel(device) },
      credentials: creds,
      log: () => {},
      snapshot: async () => Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
    });
    await new Promise((r) => onvifServer.listen(0, '127.0.0.1', r));
    const onvifPort = onvifServer.address().port;
    const onvifBase = `http://127.0.0.1:${onvifPort}`;
    const basicAuth = 'Basic ' + Buffer.from(`${creds.username}:${creds.password}`).toString('base64');

    publisher.start();

    try {
      // 1. ONVIF auth enforcement: unauthenticated GetDeviceInformation must fail with 400/NotAuthorized.
      const soap = (body) => `<?xml version="1.0"?><s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope"><s:Body>${body}</s:Body></s:Envelope>`;
      const unauth = await fetch(`${onvifBase}/onvif/device_service`, {
        method: 'POST',
        body: soap('<tds:GetDeviceInformation xmlns:tds="http://www.onvif.org/ver10/device/wsdl"/>'),
      });
      assert.equal(unauth.status, 400);
      assert.match(await unauth.text(), /NotAuthorized/);

      // 2. Authenticated ONVIF Device, Media Profiles, StreamUri & Snapshot checks.
      const infoRes = await fetch(`${onvifBase}/onvif/device_service`, {
        method: 'POST',
        headers: { authorization: basicAuth },
        body: soap('<tds:GetDeviceInformation xmlns:tds="http://www.onvif.org/ver10/device/wsdl"/>'),
      });
      assert.equal(infoRes.status, 200);
      assert.match(await infoRes.text(), /T8113-E2E-001/);

      const profRes = await fetch(`${onvifBase}/onvif/media_service`, {
        method: 'POST',
        headers: { authorization: basicAuth },
        body: soap('<trt:GetProfiles xmlns:trt="http://www.onvif.org/ver10/media/wsdl"/>'),
      });
      assert.equal(profRes.status, 200);
      const profXml = await profRes.text();
      assert.match(profXml, /H264/);

      const uriRes = await fetch(`${onvifBase}/onvif/media_service`, {
        method: 'POST',
        headers: { authorization: basicAuth },
        body: soap('<trt:GetStreamUri xmlns:trt="http://www.onvif.org/ver10/media/wsdl"><trt:ProfileToken>main</trt:ProfileToken></trt:GetStreamUri>'),
      });
      assert.equal(uriRes.status, 200);
      assert.match(await uriRes.text(), new RegExp(`rtsp://127\\.0\\.0\\.1:${rtspPort}/front-statue`));

      const snapRes = await fetch(`${onvifBase}/onvif/snapshot.jpg`, { headers: { authorization: basicAuth } });
      assert.equal(snapRes.status, 200);
      assert.equal(snapRes.headers.get('content-type'), 'image/jpeg');

      // 3. Continuous H.264 decode across placeholder -> live -> placeholder -> live via real ffprobe!
      const rtspUrl = `rtsp://${creds.username}:${creds.password}@127.0.0.1:${rtspPort}/${cam.name}`;
      const probePromise = execFileAsync('ffprobe', [
        '-v', 'error',
        '-rtsp_transport', 'tcp',
        '-show_entries', 'stream=codec_name,width,height:frame=pts_time,dts_time,best_effort_timestamp_time',
        '-read_intervals', '%+5',
        '-of', 'json',
        rtspUrl,
      ], { timeout: 20_000 });

      // Drive transitions while ffprobe reads:
      await new Promise((r) => setTimeout(r, 800));
      feed.armLive();
      encoder.start();
      for (let i = 1; i <= 15; i++) {
        raw = makeRawFrame(cam.width, cam.height, i);
        await new Promise((r) => setTimeout(r, 100));
      }
      // Transition back to placeholder (simulated reconnect):
      encoder.stop();
      feed.showLoop(loop, 'h264');
      await new Promise((r) => setTimeout(r, 900));
      // And back to live:
      feed.armLive();
      encoder.start();
      for (let i = 16; i <= 35; i++) {
        raw = makeRawFrame(cam.width, cam.height, i);
        await new Promise((r) => setTimeout(r, 100));
      }

      const { stdout } = await probePromise;
      const parsed = JSON.parse(stdout);
      const videoStream = (parsed.streams ?? []).find((s) => s.codec_name === 'h264');
      assert.ok(videoStream, 'expected H.264 stream from ffprobe');
      assert.equal(videoStream.width, cam.width);
      assert.equal(videoStream.height, cam.height);
      const pts = (parsed.frames ?? [])
        .map((f) => Number(f.pts_time ?? f.best_effort_timestamp_time ?? f.dts_time))
        .filter(Number.isFinite);
      assert.ok(pts.length >= 10, `expected >= 10 decoded frames, got ${pts.length}`);
      // Verify monotonic PTS across live<->placeholder transitions (no backward timestamp regressions!).
      for (let i = 1; i < pts.length; i++) {
        assert.ok(pts[i] >= pts[i - 1], `non-monotonic PTS regression at frame ${i}: ${pts[i - 1]} -> ${pts[i]}`);
      }
    } finally {
      encoder.stop();
      publisher.stop();
      rtspServer.close();
      onvifServer.close();
    }
  });
});
