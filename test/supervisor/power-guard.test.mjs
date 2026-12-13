import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { PowerGuard } from '../../src/supervisor/power-guard.mjs';

describe('PowerGuard (power, battery, thermal safety)', () => {
  test('unknown telemetry requires manual external-power acknowledgement and flags unknown status', () => {
    const pg = new PowerGuard({ externalPowerConfirmed: false });
    const denied = pg.evaluate('continuous-preferred');
    assert.equal(denied.allowContinuous, false);
    assert.equal(denied.fallbackMode, 'event');
    assert.equal(denied.powerStatus, 'unknown');

    pg.setExternalPowerConfirmed(true);
    const allowed = pg.evaluate('continuous-preferred');
    assert.equal(allowed.allowContinuous, true);
    assert.equal(allowed.fallbackMode, 'continuous-preferred');
    assert.equal(allowed.powerStatus, 'unknown-manual-ack');
    assert.ok(allowed.warnings.some((w) => /telemetry unknown/i.test(w)));
  });

  test('proven external power loss automatically falls back to event mode', () => {
    const pg = new PowerGuard({ externalPowerConfirmed: true });
    pg.updateTelemetry({ batteryPct: 95, charging: true });
    assert.equal(pg.evaluate('continuous-preferred').allowContinuous, true);

    pg.updateTelemetry({ batteryPct: 94, charging: false });
    const lost = pg.evaluate('continuous-preferred');
    assert.equal(lost.allowContinuous, false);
    assert.equal(lost.fallbackMode, 'event');
    assert.equal(lost.powerStatus, 'power-lost');
  });

  test('low battery falls back to event mode and warns on battery decline while powered', () => {
    const pg = new PowerGuard({ externalPowerConfirmed: true, lowBatteryPct: 20 });
    pg.updateTelemetry({ batteryPct: 80, charging: true });
    pg.updateTelemetry({ batteryPct: 72, charging: true });
    const evalMid = pg.evaluate('continuous-preferred');
    assert.equal(evalMid.allowContinuous, true);
    assert.ok(evalMid.warnings.some((w) => /battery declined 8%/i.test(w)));

    pg.updateTelemetry({ batteryPct: 18, charging: true });
    const evalLow = pg.evaluate('continuous-preferred');
    assert.equal(evalLow.allowContinuous, false);
    assert.equal(evalLow.fallbackMode, 'event');
    assert.equal(evalLow.powerStatus, 'low-battery');
  });

  test('surfaces real temperature telemetry without inventing it and enforces thermal cutoff', () => {
    const pg = new PowerGuard({ externalPowerConfirmed: true, highTempC: 45 });
    assert.equal(pg.snapshot().temperatureC, null);

    pg.updateTelemetry({ batteryPct: 100, charging: true, temperatureC: 36 });
    assert.equal(pg.snapshot().temperatureC, 36);
    assert.equal(pg.evaluate('continuous-preferred').allowContinuous, true);

    pg.updateTelemetry({ temperatureC: 47 });
    const hot = pg.evaluate('continuous-preferred');
    assert.equal(hot.allowContinuous, false);
    assert.equal(hot.fallbackMode, 'event');
    assert.equal(hot.powerStatus, 'thermal-warning');
  });
});
