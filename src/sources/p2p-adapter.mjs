// Authenticated live-view / P2P source adapter backed by ha-eufy-sdk-bridge.
//
// Shares the single authenticated bridge process & session file (no per-camera cloud logins,
// no duplicate live-view owners). Uses local LAN P2P first with normal cloud-assisted
// authentication/signalling fallback handled by @mega-yfue/eufy-sdk.

import { normalizeCapabilities, assertSafeStreamUrl, classifyBridgeError } from './interface.mjs';
import { openLiveDecoder } from '../video/live-decoder.mjs';

export class P2pBridgeAdapter {
  constructor({ bridgeHttp, bridge = null, preferLocal = true, fallbackCloud = true, openDecoder = openLiveDecoder, log = () => {} }) {
    this.type = 'p2p';
    this.bridgeHttp = bridgeHttp.replace(/\/+$/, '');
    this.bridge = bridge;
    this.preferLocal = preferLocal;
    this.fallbackCloud = fallbackCloud;
    this.openDecoder = openDecoder;
    this.log = log;
    this.lastPacketAt = null;
    this.lastError = null;
    this.activeHandles = new Map();
  }

  streamUrl(serial) {
    const clean = encodeURIComponent(String(serial));
    return assertSafeStreamUrl(`${this.bridgeHttp}/stream/${clean}`);
  }

  async discover() {
    const devices = this.bridge?.devices ?? [];
    return devices.map((d) => normalizeCapabilities({
      ...d,
      codecs: d.codecs ?? ['h264'],
      supportsNativeRtsp: typeof d.rtspStream === 'boolean' ? true : null,
    }));
  }

  async capabilities(serial) {
    const list = await this.discover();
    return list.find((d) => d.serial === serial) ?? null;
  }

  start({ cam, name, serial, onFrame, onCodec, onClose, onError }) {
    const key = serial ?? cam?.serial ?? name;
    // Enforce single live-view owner per camera inside this adapter.
    if (this.activeHandles.has(key)) {
      try { this.activeHandles.get(key).stop(); } catch { /* ignore */ }
      this.activeHandles.delete(key);
    }

    const url = this.streamUrl(key);
    const stderrBuf = [];
    let stopped = false;

    const handle = this.openDecoder({
      cam: cam ?? { name: name ?? key, width: 1920, height: 1080 },
      url,
      log: (n, ...args) => {
        const msg = args.join(' ');
        stderrBuf.push(msg);
        if (stderrBuf.length > 20) stderrBuf.shift();
        this.log(n, ...args);
      },
      onCodec: (codec) => onCodec?.(codec),
      onFrame: (frame) => {
        if (stopped) return;
        this.lastPacketAt = Date.now();
        this.lastError = null;
        onFrame?.(frame, { transport: this.preferLocal ? 'p2p-local-preferred' : 'p2p' });
      },
      onClose: (code) => {
        if (stopped) return;
        this.activeHandles.delete(key);
        const info = classifyBridgeError(code, stderrBuf.join('\n'));
        this.lastError = code === 0 ? null : info.message;
        if (info.kind === 'auth' || info.kind === 'rate_limit') {
          onError?.(info);
        } else {
          onClose?.({ code, graceful: code === 0, kind: info.kind, reason: info.message });
        }
      },
    });

    const wrapped = {
      stop: () => {
        if (stopped) return;
        stopped = true;
        this.activeHandles.delete(key);
        handle?.stop?.();
      },
    };
    this.activeHandles.set(key, wrapped);
    return wrapped;
  }

  health() {
    const bridgeOk = this.bridge ? (this.bridge.connected && this.bridge.auth?.state === 'ok') : true;
    return {
      healthy: bridgeOk && !this.lastError,
      transport: this.preferLocal ? 'p2p-local-preferred' : 'p2p-cloud-fallback',
      fallbackCloud: this.fallbackCloud,
      lastPacketAt: this.lastPacketAt,
      error: this.lastError,
    };
  }
}
