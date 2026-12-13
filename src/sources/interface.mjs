// Common Source Adapter interface (AGENTS.md Section 3.1).
//
// Every source adapter (Native RTSP, Authenticated P2P via ha-eufy-sdk-bridge, optional HB3 local,
// Mock/fault-injected) implements this uniform surface:
//   - type: 'p2p' | 'rtsp' | 'hb3-local' | 'mock'
//   - discover(): Promise<DeviceCapability[]>
//   - capabilities(serial): Promise<DeviceCapability | null>
//   - start(opts): { stop() }
//   - health(): { healthy: boolean, transport: string, lastPacketAt: number|null, error: string|null }
//
// Device capability fields are never fabricated: unknown fields remain null / 'unknown'.

export function normalizeCapabilities(raw = {}) {
  return {
    serial: raw.serial ?? raw.sn ?? null,
    name: raw.name ?? null,
    model: raw.model ?? null,
    modelName: raw.modelName ?? null,
    firmware: raw.firmware ?? raw.softwareVersion ?? 'unknown',
    station: raw.station ?? raw.stationSn ?? raw.serial ?? 'unknown',
    codecs: Array.isArray(raw.codecs) && raw.codecs.length ? raw.codecs : ['unknown'],
    properties: raw.properties ?? {},
    supportsNativeRtsp: typeof raw.supportsNativeRtsp === 'boolean' ? raw.supportsNativeRtsp : null,
    rtspContinuity: raw.rtspContinuity ?? 'untested', // 'continuous' | 'event-only' | 'untested' | 'unsupported'
    power: {
      batteryPct: Number.isFinite(raw.battery) ? Number(raw.battery) : (Number.isFinite(raw.power?.batteryPct) ? Number(raw.power.batteryPct) : null),
      charging: typeof raw.charging === 'boolean' ? raw.charging : (typeof raw.power?.charging === 'boolean' ? raw.power.charging : null),
      solar: typeof raw.solar === 'boolean' ? raw.solar : (typeof raw.power?.solar === 'boolean' ? raw.power.solar : null),
      temperatureC: Number.isFinite(raw.temperatureC) ? Number(raw.temperatureC) : (Number.isFinite(raw.power?.temperatureC) ? Number(raw.power.temperatureC) : null),
    },
  };
}

// Validate RTSP/HTTP URLs before passing to ffmpeg (no shell interpolation, no option injection).
const SAFE_STREAM_URL = /^(rtsp|rtsps|http|https):\/\/[^\s'"`\\<>|;&$]+$/;

export function assertSafeStreamUrl(url) {
  if (typeof url !== 'string' || !SAFE_STREAM_URL.test(url) || url.startsWith('-')) {
    throw new Error('Unsafe or invalid stream URL');
  }
  const parsed = new URL(url);
  if (!['rtsp:', 'rtsps:', 'http:', 'https:'].includes(parsed.protocol)) {
    throw new Error(`Unsupported stream protocol: ${parsed.protocol}`);
  }
  return url;
}

export function classifyBridgeError(code, stderrText = '') {
  const txt = String(stderrText).toLowerCase();
  if (/401|403|unauthori[sz]ed|auth|login|captcha|2fa/.test(txt)) {
    return { kind: 'auth', message: 'upstream authentication required' };
  }
  if (/429|rate.?limit|too many|throttl/.test(txt)) {
    return { kind: 'rate_limit', message: 'upstream rate limit reached', retryAfterMs: 120_000 };
  }
  if (/503|service unavailable|offline|econnrefused|ehostunreach|timeout/.test(txt)) {
    return { kind: 'offline', message: `source unavailable (exit ${code})` };
  }
  return { kind: 'transient', message: `stream closed (exit ${code})` };
}
