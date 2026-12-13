// Power & thermal guard for continuous-preferred streaming.
//
// Rules (AGENTS.md Section 3.2):
// - Never equate USB charging status with guaranteed external-power detection without care.
// - If telemetry proves external power lost or battery low -> automatically fall back to 'event'
//   mode unless operator explicitly sets powerGuardPolicy: 'warn-only'.
// - If telemetry is unknown -> require manual externalPowerConfirmed === true for continuous-preferred,
//   and prominently flag powerStatus = 'unknown-manual-ack'.
// - Warn if battery declines while supposedly externally powered.
// - Surface available temperature telemetry, never invent it (null / 'unknown' if absent).

export const DEFAULT_LOW_BATTERY_PCT = 20;
export const DEFAULT_CRITICAL_BATTERY_PCT = 15;
export const DEFAULT_HIGH_TEMP_C = 45; // Eufy charging spec upper bound: 0°C..45°C

export class PowerGuard {
  constructor(options = {}) {
    this.externalPowerConfirmed = options.externalPowerConfirmed === true;
    this.policy = options.powerGuardPolicy ?? 'fallback-to-event'; // 'fallback-to-event' | 'warn-only'
    this.lowBatteryPct = options.lowBatteryPct ?? DEFAULT_LOW_BATTERY_PCT;
    this.criticalBatteryPct = options.criticalBatteryPct ?? DEFAULT_CRITICAL_BATTERY_PCT;
    this.highTempC = options.highTempC ?? DEFAULT_HIGH_TEMP_C;

    this.batteryPct = null;
    this.charging = null;         // boolean | null (unknown)
    this.solar = null;            // boolean | null
    this.temperatureC = null;     // number | null (never invented!)
    this.wasCharging = false;
    this.powerLostObserved = false;
    this.peakBatteryWhilePowered = null;
    this.batteryDeclineWarning = null;
    this.lastUpdatedAt = 0;
  }

  setExternalPowerConfirmed(confirmed) {
    this.externalPowerConfirmed = Boolean(confirmed);
    if (this.externalPowerConfirmed) {
      // Reset decline baseline when operator freshly confirms external power.
      this.peakBatteryWhilePowered = this.batteryPct;
      this.batteryDeclineWarning = null;
      this.powerLostObserved = false;
    }
  }

  updateTelemetry({ batteryPct, charging, solar, temperatureC }, nowMs = Date.now()) {
    this.lastUpdatedAt = nowMs;
    if (batteryPct !== undefined && batteryPct !== null && Number.isFinite(Number(batteryPct))) {
      this.batteryPct = Number(batteryPct);
    }
    if (typeof charging === 'boolean') {
      if (this.wasCharging && !charging) {
        this.powerLostObserved = true;
      } else if (charging) {
        this.wasCharging = true;
        this.powerLostObserved = false;
      }
      this.charging = charging;
    }
    if (typeof solar === 'boolean') {
      this.solar = solar;
    }
    if (temperatureC !== undefined) {
      this.temperatureC = temperatureC !== null && Number.isFinite(Number(temperatureC)) ? Number(temperatureC) : null;
    }

    // Track battery decline while supposedly externally powered.
    const supposedlyPowered = this.charging === true || this.externalPowerConfirmed;
    if (supposedlyPowered && this.batteryPct !== null) {
      if (this.peakBatteryWhilePowered === null || this.batteryPct > this.peakBatteryWhilePowered) {
        this.peakBatteryWhilePowered = this.batteryPct;
      }
      const drop = this.peakBatteryWhilePowered - this.batteryPct;
      if (drop >= 5) {
        this.batteryDeclineWarning = `battery declined ${drop}% (from ${this.peakBatteryWhilePowered}% to ${this.batteryPct}%) while externally powered — check 5V/2A adapter/cable`;
      } else if (drop <= 1) {
        this.batteryDeclineWarning = null;
      }
    }
  }

  // Evaluate whether continuous-preferred streaming is permitted right now.
  // Returns { allowContinuous, fallbackMode, powerStatus, warnings, reason }
  evaluate(requestedMode) {
    const warnings = [];
    const telemetryKnown = this.charging !== null;
    const tempKnown = this.temperatureC !== null;

    if (this.batteryDeclineWarning) warnings.push(this.batteryDeclineWarning);

    // Thermal safety guard (only if real temperature telemetry is available).
    if (tempKnown && this.temperatureC >= this.highTempC) {
      const reason = `reported temperature ${this.temperatureC}°C exceeds safe threshold (${this.highTempC}°C)`;
      warnings.push(reason);
      if (requestedMode === 'continuous-preferred' || requestedMode === 'auto') {
        return {
          allowContinuous: false,
          fallbackMode: this.policy === 'warn-only' ? requestedMode : 'event',
          powerStatus: 'thermal-warning',
          warnings,
          reason,
        };
      }
    }

    // Low battery guard.
    if (this.batteryPct !== null && this.batteryPct < this.lowBatteryPct) {
      const reason = `battery low (${this.batteryPct}% < ${this.lowBatteryPct}%)`;
      warnings.push(reason);
      if (requestedMode === 'continuous-preferred' || requestedMode === 'auto') {
        const allow = this.policy === 'warn-only' && this.batteryPct >= this.criticalBatteryPct;
        return {
          allowContinuous: allow,
          fallbackMode: allow ? requestedMode : 'event',
          powerStatus: 'low-battery',
          warnings,
          reason,
        };
      }
    }

    // Proven external power loss via telemetry.
    if (this.charging === false && !this.solar) {
      const reason = this.powerLostObserved
        ? 'external power lost (telemetry switched from charging to discharging)'
        : 'telemetry reports battery-only (not charging)';
      warnings.push(reason);
      if (requestedMode === 'continuous-preferred' || requestedMode === 'auto') {
        const allow = this.policy === 'warn-only';
        return {
          allowContinuous: allow,
          fallbackMode: allow ? requestedMode : 'event',
          powerStatus: 'power-lost',
          warnings,
          reason,
        };
      }
    }

    // Telemetry reports charging (or solar).
    if (this.charging === true) {
      if (this.solar) {
        warnings.push('charging via solar panel — not guaranteed continuous external power');
      }
      if (requestedMode === 'auto') {
        // In auto mode, never equate USB charging alone with guaranteed continuous unless confirmed.
        const allow = this.externalPowerConfirmed && !this.solar;
        return {
          allowContinuous: allow,
          fallbackMode: allow ? 'continuous-preferred' : 'event',
          powerStatus: allow ? 'confirmed-charging' : 'charging-unconfirmed',
          warnings,
          reason: allow ? null : 'auto mode requires manual external-power confirmation before continuous mode',
        };
      }
      if (requestedMode === 'continuous-preferred') {
        const allow = this.externalPowerConfirmed;
        if (!allow) {
          warnings.push('external power not manually confirmed — confirm 5V/2A cable before enabling continuous mode');
        }
        return {
          allowContinuous: allow,
          fallbackMode: allow ? 'continuous-preferred' : 'event',
          powerStatus: allow ? 'confirmed-charging' : 'charging-unconfirmed',
          warnings,
          reason: allow ? null : 'manual external-power acknowledgement required',
        };
      }
      return { allowContinuous: false, fallbackMode: requestedMode, powerStatus: 'charging', warnings, reason: null };
    }

    // Telemetry unknown (charging === null).
    if (!telemetryKnown) {
      if (requestedMode === 'continuous-preferred') {
        if (this.externalPowerConfirmed) {
          warnings.push('power telemetry unknown — running continuous-preferred under manual external-power acknowledgement');
          return {
            allowContinuous: true,
            fallbackMode: 'continuous-preferred',
            powerStatus: 'unknown-manual-ack',
            warnings,
            reason: null,
          };
        }
        warnings.push('power telemetry unknown and external power not acknowledged — defaulting to event mode');
        return {
          allowContinuous: false,
          fallbackMode: 'event',
          powerStatus: 'unknown',
          warnings,
          reason: 'power telemetry unknown; manual external-power acknowledgement required',
        };
      }
      if (requestedMode === 'auto') {
        return {
          allowContinuous: false,
          fallbackMode: 'event',
          powerStatus: 'unknown',
          warnings,
          reason: 'power telemetry unknown; staying in conservative event mode',
        };
      }
    }

    return {
      allowContinuous: false,
      fallbackMode: requestedMode,
      powerStatus: telemetryKnown ? 'battery' : 'unknown',
      warnings,
      reason: null,
    };
  }

  snapshot() {
    return {
      batteryPct: this.batteryPct,
      charging: this.charging,
      solar: this.solar,
      temperatureC: this.temperatureC, // null means unknown — never invented
      externalPowerConfirmed: this.externalPowerConfirmed,
      powerGuardPolicy: this.policy,
      powerLostObserved: this.powerLostObserved,
      batteryDeclineWarning: this.batteryDeclineWarning,
    };
  }
}
