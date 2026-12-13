// Resumable commissioning wizard state store with atomic persistence (AGENTS.md Section 5).
//
// Wizard states:
//   preflight -> account -> auth -> discover -> select -> power_source ->
//   onvif -> pilot -> protect -> keystone -> soak -> rollout
//
// Never stores plaintext credentials or session tokens. Persists atomically via temp file + rename
// with mode 0600 so power loss or restarts never corrupt commissioning progress.

import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { redactObject } from './redactor.mjs';

export const WIZARD_STEPS = Object.freeze([
  { id: 'preflight', title: 'Host & network preflight', manualAction: null },
  { id: 'account', title: 'Secure Eufy account setup', manualAction: 'Provide dedicated shared Eufy account credentials via local .env or masked prompt (never in chat).' },
  { id: 'auth', title: 'Eufy login / 2FA / CAPTCHA', manualAction: 'Complete any Eufy email verification code or CAPTCHA locally in the web UI.' },
  { id: 'discover', title: 'Discover cameras & HomeBase', manualAction: null },
  { id: 'select', title: 'Select pilot camera', manualAction: 'Choose one camera (e.g. Front Statue) as the pilot before adding others.' },
  { id: 'power_source', title: 'Verify external power & source', manualAction: 'Confirm 5V/2A Micro-USB power and weatherproofing before enabling continuous-preferred mode.' },
  { id: 'onvif', title: 'Generate stable ONVIF identity', manualAction: 'Confirm dedicated LAN IP reservation / macvlan alias with no IP collision.' },
  { id: 'pilot', title: 'Start pilot stream & verify freshness', manualAction: null },
  { id: 'protect', title: 'Adopt in UniFi Protect', manualAction: 'In UniFi Protect -> UniFi Devices -> ? -> Advanced Adoption, enter the pilot ONVIF IP, port, and RTSP/ONVIF login.' },
  { id: 'keystone', title: 'Pair with existing Keystone AI Port', manualAction: 'Verify existing Keystone AI Port (aiport.enabled: true) and pair the adopted pilot camera in Protect.' },
  { id: 'soak', title: 'Run hardware acceptance soak', manualAction: 'Run Stage A (10m), Stage B (1h), and Stage C (24h) checks and verify Protect recorded playback.' },
  { id: 'rollout', title: 'Optional multi-camera rollout', manualAction: 'Add remaining EufyCam 2C cameras one by one after pilot soak passes.' },
]);

export const STEP_IDS = WIZARD_STEPS.map((s) => s.id);

function defaultState() {
  const steps = {};
  for (const s of WIZARD_STEPS) {
    steps[s.id] = { status: 'pending', updatedAt: null, notes: null, observed: false, manualConfirmed: false };
  }
  return {
    version: 1,
    currentStep: 'preflight',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    pilotCamera: null,
    protect: { observed: false, manualConfirmed: false, confirmedAt: null, cameraName: null },
    keystone: { observed: false, manualConfirmed: false, confirmedAt: null, aiPortEnabled: null, host: null },
    steps,
  };
}

export class CommissioningWizard {
  constructor(filePath = null) {
    this.filePath = filePath;
    this.state = defaultState();
    this._load();
  }

  _load() {
    if (!this.filePath || !existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8'));
      if (raw && typeof raw === 'object' && raw.steps) {
        const base = defaultState();
        this.state = {
          ...base,
          ...raw,
          protect: { ...base.protect, ...(raw.protect ?? {}) },
          keystone: { ...base.keystone, ...(raw.keystone ?? {}) },
          steps: { ...base.steps, ...(raw.steps ?? {}) },
        };
      }
    } catch {
      this.state = defaultState();
    }
  }

  _save() {
    if (!this.filePath) return;
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.tmp.${process.pid}`;
    const safe = redactObject(this.state);
    writeFileSync(tmp, JSON.stringify(safe, null, 2), { mode: 0o600 });
    renameSync(tmp, this.filePath);
  }

  getState({ bridge = null, cameras = [], onvif = null } = {}) {
    // Compute live observed signals without overwriting manual confirmations.
    const observed = {
      accountConfigured: bridge ? bridge.enabled !== false : false,
      authenticated: bridge?.connected === true && bridge?.login === 'ok',
      camerasConfigured: cameras.length > 0,
      anyLiveFootage: cameras.some((c) => c.liveFootageUp === true),
      anyOnvifContact: cameras.some((c) => Boolean(onvif?.(c.name)?.lastContact)),
    };
    return {
      ...this.state,
      definitions: WIZARD_STEPS,
      observed,
    };
  }

  updateStep(stepId, { status, notes, observed, manualConfirmed } = {}) {
    if (!STEP_IDS.includes(stepId)) throw new Error(`Unknown wizard step "${stepId}"`);
    const allowedStatuses = ['pending', 'in_progress', 'completed', 'skipped', 'blocked'];
    if (status != null && !allowedStatuses.includes(status)) {
      throw new Error(`Invalid wizard step status "${status}"`);
    }
    const now = new Date().toISOString();
    const cur = this.state.steps[stepId];
    this.state.steps[stepId] = {
      ...cur,
      ...(status != null ? { status } : {}),
      ...(notes !== undefined ? { notes: notes ? String(notes).slice(0, 500) : null } : {}),
      ...(observed !== undefined ? { observed: Boolean(observed) } : {}),
      ...(manualConfirmed !== undefined ? { manualConfirmed: Boolean(manualConfirmed) } : {}),
      updatedAt: now,
    };
    if (status === 'completed' || status === 'skipped') {
      const idx = STEP_IDS.indexOf(stepId);
      if (idx >= 0 && idx + 1 < STEP_IDS.length) {
        this.state.currentStep = STEP_IDS[idx + 1];
      }
    } else if (status === 'in_progress' || status === 'blocked') {
      this.state.currentStep = stepId;
    }
    this.state.updatedAt = now;
    this._save();
    return this.state;
  }

  setPilotCamera(cameraName) {
    this.state.pilotCamera = cameraName ? String(cameraName) : null;
    this.state.updatedAt = new Date().toISOString();
    this._save();
    return this.state;
  }

  confirmProtect({ confirmed, cameraName = null }) {
    const now = new Date().toISOString();
    this.state.protect = {
      ...this.state.protect,
      manualConfirmed: Boolean(confirmed),
      confirmedAt: confirmed ? now : null,
      cameraName: cameraName ?? this.state.protect.cameraName,
    };
    if (confirmed) this.updateStep('protect', { status: 'completed', manualConfirmed: true });
    else this._save();
    return this.state;
  }

  confirmKeystone({ confirmed, host = null, aiPortEnabled = null }) {
    const now = new Date().toISOString();
    this.state.keystone = {
      ...this.state.keystone,
      manualConfirmed: Boolean(confirmed),
      confirmedAt: confirmed ? now : null,
      ...(host !== null ? { host: String(host) } : {}),
      ...(aiPortEnabled !== null ? { aiPortEnabled: Boolean(aiPortEnabled) } : {}),
    };
    if (confirmed) this.updateStep('keystone', { status: 'completed', manualConfirmed: true });
    else this._save();
    return this.state;
  }

  reset() {
    this.state = defaultState();
    this._save();
    return this.state;
  }
}
