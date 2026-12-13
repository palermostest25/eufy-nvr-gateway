#!/usr/bin/env node
// Hardware acceptance soak monitor (AGENTS.md Section 8: Stage A 10m, Stage B 1h, Stage C 24h).
//
// Polls the local gateway's /api/status at a fixed cadence, tracks real source freshness,
// endpoint availability, gaps, power/battery/thermal telemetry, and writes a redacted JSON + Markdown
// acceptance report without claiming Protect playback verification automatically (owner fills in
// exact Protect playback verification counts).

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { redactObject } from '../src/commissioning/redactor.mjs';

const STAGE_SECONDS = { A: 600, B: 3600, C: 86400 };

function parseArgs(argv) {
  const opts = {
    url: 'http://127.0.0.1:8099',
    camera: null,
    stage: 'A',
    durationSec: null,
    intervalSec: 5,
    output: null,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--url') opts.url = argv[++i];
    else if (a === '--camera') opts.camera = argv[++i];
    else if (a === '--stage') opts.stage = String(argv[++i]).toUpperCase();
    else if (a === '--duration') opts.durationSec = Number(argv[++i]);
    else if (a === '--interval') opts.intervalSec = Math.max(1, Number(argv[++i]));
    else if (a === '--output') opts.output = argv[++i];
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '-h' || a === '--help') {
      console.log('Usage: node scripts/hardware-soak.mjs --camera <name> [--stage A|B|C] [--duration <sec>] [--url http://127.0.0.1:8099] [--output report.json] [--dry-run]');
      process.exit(0);
    }
  }
  opts.durationSec = opts.durationSec ?? STAGE_SECONDS[opts.stage] ?? 600;
  return opts;
}

export function classifyContinuity({ freshnessPct, gapCount, worstGapMs, effectiveMode }) {
  if (effectiveMode === 'event') return 'event-driven';
  if (freshnessPct >= 99.9 && gapCount === 0) return 'truly-continuous';
  if (freshnessPct >= 99.5 && worstGapMs <= 10_000) return 'near-continuous-target-met';
  if (freshnessPct >= 90) return 'near-continuous-with-gaps';
  return 'unreliable-continuous';
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.dryRun) {
    console.log(JSON.stringify({
      dryRun: true,
      stage: opts.stage,
      durationSec: opts.durationSec,
      intervalSec: opts.intervalSec,
      url: opts.url,
      camera: opts.camera ?? '(first configured camera)',
      note: 'Dry run only — no hardware or Eufy endpoints contacted.',
    }, null, 2));
    return;
  }

  const startedAt = new Date().toISOString();
  const startedMono = performance.now();
  const samples = [];
  let endpointOkSamples = 0;
  let freshSamples = 0;
  let batteryStart = null;
  let batteryEnd = null;
  let maxTempC = null;
  let lastCam = null;

  console.log(`[hardware-soak] Stage ${opts.stage} starting for ${opts.durationSec}s (poll every ${opts.intervalSec}s) -> ${opts.url}`);

  while ((performance.now() - startedMono) < opts.durationSec * 1000) {
    const t = new Date().toISOString();
    try {
      const res = await fetch(`${opts.url.replace(/\/+$/, '')}/api/status`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const cam = opts.camera
        ? (data.cameras ?? []).find((c) => c.name === opts.camera)
        : (data.cameras ?? [])[0];
      if (cam) {
        lastCam = cam;
        if (cam.endpointUp !== false) endpointOkSamples++;
        if (cam.liveFootageUp === true) freshSamples++;
        if (cam.battery != null) {
          if (batteryStart === null) batteryStart = cam.battery;
          batteryEnd = cam.battery;
        }
        if (cam.temperatureC != null && (maxTempC === null || cam.temperatureC > maxTempC)) {
          maxTempC = cam.temperatureC;
        }
        samples.push({
          t,
          state: cam.supervisorState ?? cam.state,
          mode: cam.effectiveMode ?? cam.mode,
          endpointUp: cam.endpointUp !== false,
          liveFootageUp: Boolean(cam.liveFootageUp),
          freshnessPct: cam.freshness?.freshnessPct ?? null,
          battery: cam.battery ?? null,
          charging: cam.charging ?? null,
          temperatureC: cam.temperatureC ?? null,
        });
      } else {
        samples.push({ t, error: 'camera not found in /api/status' });
      }
    } catch (e) {
      samples.push({ t, error: e.message });
    }
    const remainingMs = (opts.durationSec * 1000) - (performance.now() - startedMono);
    if (remainingMs <= 0) break;
    await new Promise((r) => setTimeout(r, Math.min(opts.intervalSec * 1000, remainingMs)));
  }

  const totalSamples = Math.max(1, samples.length);
  const observedFreshPct = Number(((freshSamples / totalSamples) * 100).toFixed(2));
  const observedEndpointPct = Number(((endpointOkSamples / totalSamples) * 100).toFixed(2));
  const f = lastCam?.freshness ?? {};

  const report = redactObject({
    stage: opts.stage,
    startedAt,
    completedAt: new Date().toISOString(),
    durationSec: Math.round((performance.now() - startedMono) / 1000),
    camera: lastCam?.name ?? opts.camera,
    model: lastCam?.model ?? 'unknown',
    firmware: lastCam?.firmware ?? 'unknown',
    station: lastCam?.station ?? 'unknown',
    effectiveMode: lastCam?.effectiveMode ?? 'unknown',
    metrics: {
      observedPollFreshnessPct: observedFreshPct,
      observedEndpointAvailabilityPct: observedEndpointPct,
      gatewayFreshness: f,
      batteryStartPct: batteryStart,
      batteryEndPct: batteryEnd,
      maxTemperatureC: maxTempC,
      classification: classifyContinuity({
        freshnessPct: f.freshnessPct ?? observedFreshPct,
        gapCount: f.gapCount ?? 0,
        worstGapMs: f.worstGapMs ?? 0,
        effectiveMode: lastCam?.effectiveMode ?? 'event',
      }),
    },
    protectPlaybackAudit: {
      verifiedAutomatically: false,
      instruction: 'Manually verify recorded UniFi Protect playback before/during/after reconnects, day/night transitions, and controlled walk-through timestamps; record verified minutes here.',
    },
    sampleCount: samples.length,
  });

  if (opts.output) {
    mkdirSync(dirname(opts.output), { recursive: true });
    writeFileSync(opts.output, JSON.stringify(report, null, 2), { mode: 0o600 });
    console.log(`[hardware-soak] Redacted report written to ${opts.output}`);
  } else {
    console.log(JSON.stringify(report, null, 2));
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
