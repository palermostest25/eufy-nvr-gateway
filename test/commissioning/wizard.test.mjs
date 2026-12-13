import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CommissioningWizard } from '../../src/commissioning/wizard.mjs';
import { redactObject, redactString } from '../../src/commissioning/redactor.mjs';
import { checkCameraKeystoneCompatibility, proposeKeystoneConfigDiff, runKeystoneCompatibilityCheck } from '../../src/commissioning/keystone-check.mjs';
import { IdentityStore, isLocallyAdministeredMac } from '../../src/onvif/identity-store.mjs';
import { buildProbeMatch, isOnvifProbe, extractMessageId } from '../../src/onvif/ws-discovery.mjs';
import { resolveSettings } from '../../src/gateway/config.mjs';
import { bridgeEnv } from '../../src/gateway/service-configs.mjs';
import { createWebServer } from '../../src/switcher/web/server.mjs';
import { createAuth, createClientLogin } from '../../src/switcher/web/auth.mjs';
import { Camera } from '../../src/switcher/camera/camera.mjs';
import { Feed } from '../../src/video/feed.mjs';
import { createTimeFormat } from '../../src/switcher/time-format.mjs';

describe('Commissioning wizard, redactor, Keystone check, ONVIF identity & web controls', () => {
  test('redactor scrubs passwords, tokens, RTSP credentials, Bearer headers, and PEM keys', () => {
    const dirty = {
      password: 'top-secret-password',
      rtspUrl: 'rtsp://protect:mySecret123@192.0.2.51:8554/front-statue',
      authHeader: 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
      nested: { token: 'tok_abc123', safe: 'front-statue' },
      envLine: 'EUFY_PASSWORD=hunter2 TZ=Australia/Perth',
    };
    const clean = redactObject(dirty);
    const serialized = JSON.stringify(clean);
    assert.doesNotMatch(serialized, /top-secret-password|mySecret123|eyJhbGci|tok_abc123|hunter2/);
    assert.equal(clean.nested.safe, 'front-statue');
    const fakePem = ['-----BEGIN ', 'PRIVATE KEY-----\nabc\n-----END ', 'PRIVATE KEY-----'].join('');
    assert.match(redactString(fakePem), /REDACTED_PRIVATE_KEY/);
  });

  test('wizard persists state atomically and resumes cleanly after restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'e2p-wiz-'));
    const file = join(dir, 'state.json');
    try {
      const w1 = new CommissioningWizard(file);
      w1.updateStep('preflight', { status: 'completed', observed: true });
      w1.setPilotCamera('front-statue');
      w1.confirmProtect({ confirmed: true, cameraName: 'front-statue' });

      // Simulate restart by creating a new instance reading the same file.
      const w2 = new CommissioningWizard(file);
      const st = w2.getState();
      assert.equal(st.pilotCamera, 'front-statue');
      assert.equal(st.steps.preflight.status, 'completed');
      assert.equal(st.protect.manualConfirmed, true);
      assert.equal(st.steps.protect.status, 'completed');
      assert.equal(st.currentStep, 'keystone');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Keystone checker validates resolution/codec and proposes minimal YAML diff without modifying files', async () => {
    const good = checkCameraKeystoneCompatibility({ name: 'front-statue', width: 1920, height: 1080, transcode: true, audio: false, onvif: { address: '192.0.2.51' } });
    assert.equal(good.compatible, true);
    assert.equal(good.warnings.length, 0);

    const tooWide = checkCameraKeystoneCompatibility({ name: 'pano', width: 4096, height: 1840, transcode: false, onvif: { address: '192.0.2.52' } });
    assert.equal(tooWide.compatible, false);
    assert.ok(tooWide.issues.some((i) => /3840x2160/.test(i)));

    const diffNeed = proposeKeystoneConfigDiff('server:\n  port: 443\n', { enableCameraMotionEvents: true });
    assert.equal(diffNeed.needsChange, true);
    assert.match(diffNeed.diff, /enabled: true/);
    assert.match(diffNeed.diff, /camera_motion_events: auto/);
    assert.ok(diffNeed.backupCommand);

    const diffOk = proposeKeystoneConfigDiff('aiport:\n  enabled: true\n  camera_motion_events: auto\n', { enableCameraMotionEvents: true });
    assert.equal(diffOk.needsChange, false);

    const full = await runKeystoneCompatibilityCheck({
      host: '192.0.2.99',
      port: 443,
      cameras: [{ name: 'front-statue', width: 1920, height: 1080, transcode: true, onvif: { address: '192.0.2.51' } }],
      probe: async (h, p) => ({ ok: true, host: h, port: p, error: null }),
    });
    assert.equal(full.network.ok, true);
    assert.equal(full.allCamerasCompatible, true);
  });

  test('ONVIF IdentityStore persists stable station+serial UUID and locally-administered MAC; WS-Discovery builds ProbeMatch', () => {
    const dir = mkdtempSync(join(tmpdir(), 'e2p-id-'));
    const file = join(dir, 'identities.json');
    try {
      const store1 = new IdentityStore(file);
      const id1 = store1.resolve({ station: 'HB-001', serial: 'T8113-AAA', name: 'front-statue', address: '192.0.2.51', port: 8000 });
      assert.equal(isLocallyAdministeredMac(id1.mac), true);
      assert.ok(id1.mac.startsWith('02:'));

      const store2 = new IdentityStore(file);
      const id2 = store2.resolve({ station: 'HB-001', serial: 'T8113-AAA', name: 'front-statue', address: '192.0.2.51', port: 8000 });
      assert.equal(id2.uuid, id1.uuid);
      assert.equal(id2.mac, id1.mac);

      const probeXml = '<s:Envelope><s:Header><a:MessageID>urn:uuid:1234</a:MessageID></s:Header><s:Body><d:Probe><d:Types>dn:NetworkVideoTransmitter</d:Types></d:Probe></s:Body></s:Envelope>';
      assert.equal(isOnvifProbe(probeXml), true);
      assert.equal(extractMessageId(probeXml), 'urn:uuid:1234');
      const match = buildProbeMatch({ uuid: id1.uuid, name: 'front-statue', model: 'T8113', address: '192.0.2.51', port: 8000 }, { relatesTo: 'urn:uuid:1234' });
      assert.match(match, /ProbeMatches/);
      assert.match(match, /http:\/\/192\.0\.2\.51:8000\/onvif\/device_service/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('unconfigured startup works without Eufy credentials and bridgeEnv sets STREAM_IDLE_MS=0 for continuous-preferred', () => {
    const uncfg = resolveSettings({}, {}, { allowUnconfigured: true });
    assert.equal(uncfg.eufyConfigured, false);
    assert.deepEqual(uncfg.cameras, []);

    const envCont = bridgeEnv({
      eufy: { email: 'a@example.com', password: 'pw', country: 'AU' },
      ports: { web: 8099, rtsp: 8554, bridge: 3000 },
      cameras: [{ name: 'front-statue', mode: 'continuous-preferred' }],
      bridgeEnv: {},
    }, '/data', {});
    assert.equal(envCont.STREAM_IDLE_MS, '0');
    assert.equal(envCont.STREAM_BATTERY_BUDGET_MS, '86400000');
  });

  test('new web API endpoints enforce admin auth, switch modes, export redacted diagnostics, and require logout confirmation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'e2p-web-'));
    const sessionFile = join(dir, '.eufy-session.json');
    writeFileSync(sessionFile, '{"token":"secret_session_token"}');
    const wizard = new CommissioningWizard(join(dir, 'wizard.json'));
    const feed = new Feed();
    const cam = new Camera(
      { name: 'front-statue', serial: 'T8113-1', width: 1920, height: 1080, mode: 'event' },
      {
        log: () => {},
        now: Date.now,
        time: createTimeFormat('Australia/Perth'),
        offline: () => null,
        feed,
        renderLoop: async () => ({ still: Buffer.alloc(16), frames: [Buffer.from([0, 0, 0, 1, 0x65])] }),
        openLiveFeed: () => ({ stop() {} }),
        openPassthrough: () => ({ stop() {} }),
        createEncoder: () => ({ start() {}, stop() {} }),
        saveLastFrame: () => {},
        saveCodec: () => {},
      },
    );
    const auth = createAuth({ username: 'admin', password: 'admin-password-secret' });
    const clientLogin = createClientLogin({ username: 'protect', password: 'stream-password-secret' });
    const server = createWebServer({
      cameras: [cam],
      bridge: { status: () => ({ connected: false, login: 'unknown' }), devices: [] },
      rtspPort: 8554,
      snapshot: async () => Buffer.from('jpeg'),
      auth,
      clientLogin,
      wizard,
      logoutSession: async () => {
        rmSync(sessionFile, { force: true });
        return { removed: true };
      },
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${server.address().port}`;
    const adminHdr = { authorization: 'Basic ' + Buffer.from('admin:admin-password-secret').toString('base64') };
    const streamHdr = { authorization: 'Basic ' + Buffer.from('protect:stream-password-secret').toString('base64') };

    try {
      // Stream login MUST be forbidden from wizard, diagnostics, mode switch, and account logout!
      for (const [m, p] of [['GET', '/api/wizard'], ['GET', '/api/diagnostics'], ['POST', '/api/cameras/front-statue/mode'], ['POST', '/api/account/logout']]) {
        assert.equal((await fetch(`${url}${p}`, { method: m, headers: streamHdr })).status, 403, `${m} ${p}`);
      }

      // Admin can acknowledge external power, switch to continuous-preferred, pause, and resume.
      const modeRes = await fetch(`${url}/api/cameras/front-statue/mode`, {
        method: 'POST',
        headers: { ...adminHdr, 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'continuous-preferred', externalPowerConfirmed: true }),
      });
      assert.equal(modeRes.status, 200);
      const modeBody = await modeRes.json();
      assert.equal(modeBody.effectiveMode, 'continuous-preferred');

      const pauseRes = await fetch(`${url}/api/cameras/front-statue/pause`, { method: 'POST', headers: adminHdr });
      assert.equal((await pauseRes.json()).supervisorState, 'PAUSED');

      const resumeRes = await fetch(`${url}/api/cameras/front-statue/resume`, { method: 'POST', headers: adminHdr });
      assert.equal((await resumeRes.json()).supervisorState, 'IDLE');

      // Diagnostics download contains zero passwords or session tokens.
      const diagText = await (await fetch(`${url}/api/diagnostics`, { headers: adminHdr })).text();
      assert.doesNotMatch(diagText, /admin-password-secret|stream-password-secret|secret_session_token/);

      // Logout requires explicit confirmation.
      assert.equal((await fetch(`${url}/api/account/logout`, { method: 'POST', headers: adminHdr, body: '{}' })).status, 400);
      assert.equal((await fetch(`${url}/api/account/logout`, { method: 'POST', headers: adminHdr, body: JSON.stringify({ confirm: true }) })).status, 200);
      assert.equal(existsSync(sessionFile), false);
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
