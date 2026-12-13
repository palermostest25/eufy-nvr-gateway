// Optional HomeBase 3 local bridge adapter (e.g. rkoh46/eufynized-bridge on LAN :18099).
//
// Rules (AGENTS.md Section 2 & 3.1):
// - Disabled by default; never a dependency for HomeBase 2 or the main build.
// - Only usable if the owner actually has a HomeBase 3 AND explicitly enables & tests
//   a running local HB3 bridge instance with ordinary authorised setup.

import { normalizeCapabilities, assertSafeStreamUrl } from './interface.mjs';
import { openLiveDecoder } from '../video/live-decoder.mjs';

export class Hb3LocalAdapter {
  constructor({ enabled = false, baseUrl = null, openDecoder = openLiveDecoder, fetchImpl = fetch, log = () => {} } = {}) {
    this.type = 'hb3-local';
    this.enabled = enabled === true;
    this.baseUrl = baseUrl ? assertSafeStreamUrl(baseUrl).replace(/\/+$/, '') : null;
    this.openDecoder = openDecoder;
    this.fetchImpl = fetchImpl;
    this.log = log;
    this.lastPacketAt = null;
    this.lastError = this.enabled ? null : 'disabled by default (HomeBase 3 optional backend)';
  }

  _assertEnabled() {
    if (!this.enabled) {
      throw new Error('hb3-local adapter is disabled by default; enable only after verifying HomeBase 3 and local bridge');
    }
    if (!this.baseUrl) {
      throw new Error('hb3-local adapter requires source.hb3Url (e.g. http://<hb3-bridge-lan-ip>:18099)');
    }
  }

  async discover() {
    if (!this.enabled || !this.baseUrl) return [];
    const res = await this.fetchImpl(`${this.baseUrl}/api/devices`);
    if (!res.ok) throw new Error(`hb3-local discovery failed: HTTP ${res.status}`);
    const list = await res.json();
    return (Array.isArray(list) ? list : []).map((d) => normalizeCapabilities({
      serial: d.serial ?? d.sn,
      name: d.name,
      model: d.model,
      firmware: d.firmware ?? 'unknown',
      station: d.station ?? 'homebase3-local',
      battery: d.battery,
      charging: d.charging,
      codecs: d.codecs ?? ['h264'],
      supportsNativeRtsp: false,
    }));
  }

  async capabilities(serial) {
    const list = await this.discover();
    return list.find((d) => d.serial === serial) ?? null;
  }

  start({ cam, serial, onFrame, onCodec, onClose, onError }) {
    this._assertEnabled();
    const key = encodeURIComponent(String(serial ?? cam?.serial));
    const url = assertSafeStreamUrl(`${this.baseUrl}/stream/${key}`);
    return this.openDecoder({
      cam: cam ?? { name: key, width: 1920, height: 1080 },
      url,
      log: this.log,
      onCodec,
      onFrame: (frame) => {
        this.lastPacketAt = Date.now();
        this.lastError = null;
        onFrame?.(frame, { transport: 'hb3-local' });
      },
      onClose: (code) => {
        this.lastError = code === 0 ? null : `hb3-local closed (${code})`;
        onClose?.({ code, graceful: code === 0, reason: this.lastError ?? 'closed' });
      },
    });
  }

  health() {
    return {
      healthy: this.enabled && Boolean(this.baseUrl) && !this.lastError,
      enabled: this.enabled,
      transport: 'hb3-local',
      lastPacketAt: this.lastPacketAt,
      error: this.lastError,
    };
  }
}
