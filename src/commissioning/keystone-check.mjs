// Non-destructive Keystone compatibility checker & minimal config diff generator (AGENTS.md Section 4).
//
// Rules:
// - NEVER reinstalls Keystone, resets adoption, or modifies existing cameras.
// - Checks reachability and TCP 443 expectations read-only when given a host/URL.
// - Generates minimal, verified YAML config diff against Keystone v0.1.14 schema
//   (`aiport.enabled: true`, optional `aiport.camera_motion_events: auto`).
// - Produces backup + rollback commands so only Eufy2Protect's changes can be reverted cleanly.

import net from 'node:net';

export const KEYSTONE_VERIFIED_SCHEMA = Object.freeze({
  verifiedAgainstVersion: 'v0.1.14',
  verifiedCommit: '4ca066110c893f0e68843fdf85976760f5e5582a',
  requiredPort: 443,
  maxResolution: { width: 3840, height: 2160 },
  recommendedCodec: 'h264',
  maxPairedAt1080p: 10,
});

export function checkCameraKeystoneCompatibility(camera) {
  const issues = [];
  const warnings = [];
  const w = Number(camera.width ?? 0);
  const h = Number(camera.height ?? 0);

  if (w > KEYSTONE_VERIFIED_SCHEMA.maxResolution.width || h > KEYSTONE_VERIFIED_SCHEMA.maxResolution.height) {
    issues.push(`Resolution ${w}x${h} exceeds Protect/Keystone AI Port max (${KEYSTONE_VERIFIED_SCHEMA.maxResolution.width}x${KEYSTONE_VERIFIED_SCHEMA.maxResolution.height})`);
  }
  if (!camera.onvif?.address) {
    issues.push('Camera has no ONVIF address configured; Protect adoption requires ONVIF');
  }
  if (camera.transcode !== true) {
    warnings.push('Set "transcode": true so Protect and Keystone receive stable H.264 parameters across source transitions');
  }
  if (camera.audio === true) {
    warnings.push('Audio is enabled; keep audio off for front-yard statue privacy unless explicitly needed');
  }

  return {
    camera: camera.name,
    compatible: issues.length === 0,
    issues,
    warnings,
    recommendedCodec: 'h264',
  };
}

// Inspects an existing Keystone config YAML string (read-only) and produces a minimal diff if needed.
export function proposeKeystoneConfigDiff(existingYaml = '', { enableCameraMotionEvents = false } = {}) {
  const hasAiportBlock = /^\s*aiport\s*:/m.test(existingYaml);
  const aiportEnabled = /^\s*aiport\s*:[\s\S]*?^\s+enabled\s*:\s*true\b/m.test(existingYaml);
  const hasCameraMotion = /^\s*camera_motion_events\s*:/m.test(existingYaml);

  const additions = [];
  if (!aiportEnabled) additions.push('  enabled: true');
  if (enableCameraMotionEvents && !hasCameraMotion) additions.push('  camera_motion_events: auto');

  if (!additions.length) {
    return {
      needsChange: false,
      aiportEnabled: true,
      diff: '# No config change required: aiport.enabled is already true.',
      backupCommand: null,
    };
  }

  const diffLines = [
    '# Minimal Keystone config.yaml diff (backup existing config.yaml first!)',
    '# Do NOT reinstall Keystone or change existing AI Key / face gallery / camera pairings.',
    hasAiportBlock ? '# Under existing `aiport:` section, add/set:' : '+aiport:',
    ...additions.map((line) => `+${line}`),
  ];

  return {
    needsChange: true,
    aiportEnabled,
    diff: diffLines.join('\n'),
    backupCommand: 'cp -p config.yaml "config.yaml.bak.eufy2protect.$(date +%Y%m%d-%H%M%S)"',
  };
}

export function tcpReachable(host, port, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let done = false;
    const finish = (ok, error = null) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve({ ok, host, port, error });
    };
    socket.setTimeout(timeoutMs);
    socket.on('connect', () => finish(true));
    socket.on('timeout', () => finish(false, 'connection timeout'));
    socket.on('error', (err) => finish(false, err.code || err.message));
  });
}

export async function runKeystoneCompatibilityCheck({ host = null, port = 443, cameras = [], probe = tcpReachable } = {}) {
  const cameraChecks = cameras.map(checkCameraKeystoneCompatibility);
  let network = null;
  if (host) {
    network = await probe(host, port);
  }
  return {
    schema: KEYSTONE_VERIFIED_SCHEMA,
    host,
    port,
    network,
    cameras: cameraChecks,
    allCamerasCompatible: cameraChecks.every((c) => c.compatible),
    proposedDiff: proposeKeystoneConfigDiff('', { enableCameraMotionEvents: true }),
    commissioningCard: [
      '1. Confirm existing Keystone instance is running and healthy (do NOT reinstall or wipe its database).',
      '2. Verify `aiport.enabled: true` in Keystone config.yaml (backup config.yaml before any edit).',
      '3. Ensure TCP 443 on the Keystone host is dedicated to the virtual AI Port (`UP AI PORT X`).',
      '4. Adopt the pilot Eufy2Protect ONVIF camera in UniFi Protect via Advanced Adoption.',
      '5. In UniFi Protect, pair the adopted camera to `UP AI PORT X` and enable Person detection.',
      '6. Optional: once gateway ONVIF motion events are verified, enable `aiport.camera_motion_events: auto` to prevent analyzing idle/placeholder frames.',
    ],
  };
}
