import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  createSourceAdapter,
  P2pBridgeAdapter,
  NativeRtspAdapter,
  Hb3LocalAdapter,
  MockSourceAdapter,
  classifyRtspContinuity,
  rtspDecoderArgs,
  assertSafeStreamUrl,
  classifyBridgeError,
} from '../../src/sources/index.mjs';

describe('Source adapters & URL safety', () => {
  test('rejects unsafe/shell-injection stream URLs', () => {
    assert.throws(() => assertSafeStreamUrl('rtsp://192.168.1.5/live;rm -rf /'), /Unsafe or invalid/);
    assert.throws(() => assertSafeStreamUrl('-i /etc/passwd'), /Unsafe or invalid/);
    assert.throws(() => assertSafeStreamUrl('file:///etc/passwd'), /Unsafe or invalid/);
    assert.equal(assertSafeStreamUrl('rtsp://192.0.2.10:554/live0'), 'rtsp://192.0.2.10:554/live0');
  });

  test('classifies event-only vs continuous native RTSP accurately', () => {
    assert.equal(classifyRtspContinuity({ connected: false, frameCount: 0, observedDurationMs: 0, endedOnIdle: true }), 'unsupported');
    assert.equal(classifyRtspContinuity({ connected: true, frameCount: 300, observedDurationMs: 45_000, endedOnIdle: true }), 'event-only');
    assert.equal(classifyRtspContinuity({ connected: true, frameCount: 3000, observedDurationMs: 240_000, endedOnIdle: false }), 'continuous');
  });

  test('builds safe argv array for NativeRtspAdapter without shell interpolation', () => {
    const args = rtspDecoderArgs({ cam: { width: 1920, height: 1080 }, url: 'rtsp://192.0.2.50:554/live0', transport: 'tcp' });
    assert.ok(args.includes('-rtsp_transport'));
    assert.ok(args.includes('tcp'));
    assert.ok(args.includes('rtsp://192.0.2.50:554/live0'));
    assert.throws(() => rtspDecoderArgs({ cam: { width: 1920, height: 1080 }, url: 'rtsp://192.0.2.50:554/live0', transport: 'bad' }), /Invalid RTSP transport/);
  });

  test('Hb3LocalAdapter is disabled by default and never blocks HomeBase 2 builds', async () => {
    const hb3 = new Hb3LocalAdapter();
    assert.equal(hb3.enabled, false);
    assert.equal(hb3.health().healthy, false);
    assert.deepEqual(await hb3.discover(), []);
    assert.throws(() => hb3.start({ serial: 'T8113' }), /disabled by default/);
  });

  test('P2pBridgeAdapter enforces single live-view owner and classifies auth/rate-limit errors', () => {
    let stops = 0;
    const fakeDecoder = () => ({ stop: () => { stops++; } });
    const adapter = new P2pBridgeAdapter({ bridgeHttp: 'http://127.0.0.1:3000', openDecoder: fakeDecoder });

    adapter.start({ serial: 'T8113-1', onFrame: () => {} });
    adapter.start({ serial: 'T8113-1', onFrame: () => {} }); // supersedes first owner
    assert.equal(stops, 1);

    assert.equal(classifyBridgeError(1, 'HTTP 401 Unauthorized captcha').kind, 'auth');
    assert.equal(classifyBridgeError(1, 'HTTP 429 Too Many Requests').kind, 'rate_limit');
    assert.equal(classifyBridgeError(1, '503 Service Unavailable').kind, 'offline');
  });

  test('factory constructs adapters by type and rejects unknown types', () => {
    assert.ok(createSourceAdapter({ type: 'p2p' }) instanceof P2pBridgeAdapter);
    assert.ok(createSourceAdapter({ type: 'rtsp', rtspUrl: 'rtsp://192.0.2.10/live0' }) instanceof NativeRtspAdapter);
    assert.ok(createSourceAdapter({ type: 'hb3-local' }) instanceof Hb3LocalAdapter);
    assert.ok(createSourceAdapter({ type: 'mock' }) instanceof MockSourceAdapter);
    assert.throws(() => createSourceAdapter({ type: 'invalid' }), /Unsupported source adapter/);
  });
});
