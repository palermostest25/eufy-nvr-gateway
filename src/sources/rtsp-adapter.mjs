// Native RTSP source adapter for Eufy cameras / HomeBases that expose an ordinary RTSP stream.
//
// Critical rule (AGENTS.md Section 3.1):
// - Do NOT assume every EufyCam 2C supports continuous RTSP.
// - Validate whether the RTSP stream actually stays live beyond an event window.
// - Classify event-only RTSP as 'event-only' — never represent it as constant 24/7 footage.
// - Always construct ffmpeg arguments as an argv array (never shell-interpolated).

import { normalizeCapabilities, assertSafeStreamUrl, classifyBridgeError } from './interface.mjs';
import { spawnFfmpeg, fitFilter, frameSize, LIVE_INPUT } from '../video/ffmpeg.mjs';
import { RawFrameAssembler, codecFromLog } from '../video/live-decoder.mjs';

export function rtspDecoderArgs({ cam, url, transport = 'tcp', timeoutUs = 10_000_000 }) {
  assertSafeStreamUrl(url);
  if (!['tcp', 'udp'].includes(transport)) throw new Error(`Invalid RTSP transport: ${transport}`);
  return [
    '-rtsp_transport', transport,
    '-rw_timeout', String(timeoutUs),
    ...LIVE_INPUT,
    '-i', url,
    '-an',
    '-vf', fitFilter(cam),
    '-f', 'rawvideo',
    'pipe:1',
  ];
}

// Classifies an observed RTSP probe/test session into 'continuous' | 'event-only' | 'unsupported'.
// observedDurationMs: how long frames kept arriving with no motion triggers.
// minContinuousMs: threshold to consider the RTSP stream genuinely continuous (default 180s).
export function classifyRtspContinuity({ connected, frameCount, observedDurationMs, endedOnIdle, minContinuousMs = 180_000 }) {
  if (!connected || frameCount === 0) return 'unsupported';
  if (endedOnIdle || observedDurationMs < minContinuousMs) return 'event-only';
  return 'continuous';
}

export class NativeRtspAdapter {
  constructor({ url, transport = 'tcp', timeoutUs = 10_000_000, spawn = spawnFfmpeg, log = () => {} }) {
    this.type = 'rtsp';
    this.url = url ? assertSafeStreamUrl(url) : null;
    this.transport = transport;
    this.timeoutUs = timeoutUs;
    this.spawn = spawn;
    this.log = log;
    this.continuity = 'untested';
    this.lastPacketAt = null;
    this.lastError = null;
  }

  async discover() {
    if (!this.url) return [];
    return [normalizeCapabilities({
      serial: 'rtsp-configured',
      name: 'native-rtsp',
      model: 'unknown',
      supportsNativeRtsp: true,
      rtspContinuity: this.continuity,
      codecs: ['unknown'],
    })];
  }

  async capabilities() {
    const list = await this.discover();
    return list[0] ?? null;
  }

  start({ cam, url = this.url, onFrame, onCodec, onClose, onError }) {
    const targetUrl = assertSafeStreamUrl(url);
    const args = rtspDecoderArgs({
      cam: cam ?? { name: 'rtsp', width: 1920, height: 1080 },
      url: targetUrl,
      transport: this.transport,
      timeoutUs: this.timeoutUs,
    });
    const child = this.spawn(args, { logLevel: 'info' });
    const assembler = new RawFrameAssembler(frameSize(cam ?? { width: 1920, height: 1080 }));
    const stderrLines = [];
    let stopped = false;
    let codecKnown = false;

    child.stdout.on('data', (chunk) => {
      if (stopped) return;
      const frame = assembler.push(chunk);
      if (frame) {
        this.lastPacketAt = Date.now();
        this.lastError = null;
        onFrame?.(frame, { transport: `rtsp-${this.transport}` });
      }
    });

    child.stderr.on('data', (chunk) => {
      for (const line of String(chunk).split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        stderrLines.push(trimmed);
        if (stderrLines.length > 20) stderrLines.shift();
        if (!codecKnown) {
          const codec = codecFromLog(trimmed);
          if (codec) {
            codecKnown = true;
            onCodec?.(codec);
          }
        }
      }
    });

    child.on('error', (err) => {
      if (stopped) return;
      this.lastError = err.message;
      onError?.({ kind: 'transient', message: err.message });
    });

    child.on('close', (code) => {
      if (stopped) return;
      const info = classifyBridgeError(code, stderrLines.join('\n'));
      this.lastError = code === 0 ? null : info.message;
      if (info.kind === 'auth') onError?.(info);
      else onClose?.({ code, graceful: code === 0, kind: info.kind, reason: info.message });
    });

    return {
      stop: () => {
        if (stopped) return;
        stopped = true;
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
      },
    };
  }

  health() {
    return {
      healthy: Boolean(this.url) && !this.lastError,
      transport: `rtsp-${this.transport}`,
      continuity: this.continuity,
      lastPacketAt: this.lastPacketAt,
      error: this.lastError,
    };
  }
}
