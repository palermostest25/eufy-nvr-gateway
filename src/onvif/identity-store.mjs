// Persistent ONVIF device identity store keyed by station + serial.
//
// Guarantees stable UUID, locally-administered MAC (02:xx:xx:xx:xx:xx, never impersonating a
// vendor OUI), name, and ONVIF endpoint across restarts and upgrades (AGENTS.md Section 3.4).

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';

// RFC 4122 v5-shaped deterministic UUID from a stable key.
export function deterministicUuid(key) {
  const h = createHash('sha1').update(`eufy2protect:${key}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${(8 + (parseInt(h[16], 16) & 3)).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

// Locally-administered, unicast MAC address (first octet has bit 1 set, bit 0 clear -> x2/x6/xA/xE;
// we fix first octet to 0x02 so it never collides with or impersonates any IEEE vendor OUI).
export function locallyAdministeredMac(key) {
  const h = createHash('sha256').update(`eufy2protect:mac:${key}`).digest();
  const bytes = [0x02, h[0], h[1], h[2], h[3], h[4]];
  return bytes.map((b) => b.toString(16).padStart(2, '0')).join(':');
}

export function isLocallyAdministeredMac(mac) {
  if (typeof mac !== 'string' || !/^[0-9a-fA-F]{2}(:[0-9a-fA-F]{2}){5}$/.test(mac)) return false;
  const first = parseInt(mac.slice(0, 2), 16);
  return (first & 0x02) === 0x02 && (first & 0x01) === 0x00;
}

export function identityKey(station, serial) {
  const st = station && station !== 'unknown' ? station : 'standalone';
  return `${st}:${serial}`;
}

export class IdentityStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.entries = {};
    this._load();
  }

  _load() {
    if (!this.filePath || !existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object') {
        this.entries = parsed.entries;
      }
    } catch {
      this.entries = {};
    }
  }

  _save() {
    if (!this.filePath) return;
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.tmp.${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ version: 1, entries: this.entries }, null, 2), { mode: 0o600 });
    renameSync(tmp, this.filePath);
  }

  // Returns existing stable identity for station+serial (or serial fallback) or allocates & persists one.
  resolve({ station, serial, name, address = null, port = 8000, mac = null, uuid = null }) {
    const key = identityKey(station, serial);
    // Preserve previous identity if station was learned after first boot under 'standalone:<serial>'.
    const fallbackKey = identityKey(null, serial);
    const existing = this.entries[key] ?? (key !== fallbackKey ? this.entries[fallbackKey] : null);

    const record = {
      key,
      station: station ?? existing?.station ?? 'standalone',
      serial,
      name: name ?? existing?.name ?? serial,
      uuid: existing?.uuid ?? uuid ?? deterministicUuid(key),
      mac: mac ?? existing?.mac ?? locallyAdministeredMac(key),
      address: address ?? existing?.address ?? null,
      port: port ?? existing?.port ?? 8000,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    this.entries[key] = record;
    if (key !== fallbackKey && this.entries[fallbackKey]) {
      delete this.entries[fallbackKey];
    }
    this._save();
    return record;
  }

  all() {
    return Object.values(this.entries);
  }
}
