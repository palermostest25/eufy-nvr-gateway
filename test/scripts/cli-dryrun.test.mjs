import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const execFileAsync = promisify(execFile);
const ROOT = process.cwd();

describe('Operator scripts: dry runs, syntax, install/backup/update/rollback/uninstall lifecycle', () => {
  test('all shell scripts pass bash -n syntax check', async () => {
    const scripts = [
      'scripts/install.sh',
      'scripts/doctor.sh',
      'scripts/commission.sh',
      'scripts/status.sh',
      'scripts/backup.sh',
      'scripts/update.sh',
      'scripts/rollback.sh',
      'scripts/uninstall.sh',
    ];
    for (const s of scripts) {
      await execFileAsync('bash', ['-n', join(ROOT, s)]);
    }
  });

  test('dry-run commands work without Eufy credentials or Docker daemon', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'e2p-dry-'));
    try {
      const inst = await execFileAsync(join(ROOT, 'scripts/install.sh'), ['--dir', join(tmp, 'app'), '--dry-run', '--non-interactive']);
      assert.match(inst.stdout, /\[dry-run\] Would create directories/);
      assert.equal(existsSync(join(tmp, 'app')), false);

      const doc = await execFileAsync(join(ROOT, 'scripts/doctor.sh'), ['--dir', join(tmp, 'app'), '--dry-run', '--json']);
      const docJson = JSON.parse(doc.stdout);
      assert.equal(docJson.redacted, true);
      assert.equal(docJson.deployment.dryRun, true);

      const comm = await execFileAsync(join(ROOT, 'scripts/commission.sh'), ['--dir', join(tmp, 'app'), '--dry-run', '--camera', 'front-statue']);
      assert.match(comm.stdout, /Commissioning Plan for Pilot Camera: front-statue/);

      const soak = await execFileAsync('node', [join(ROOT, 'scripts/hardware-soak.mjs'), '--dry-run', '--stage', 'A', '--camera', 'front-statue']);
      assert.equal(JSON.parse(soak.stdout).dryRun, true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('install -> backup -> update (blocks :latest, applies pinned tag) -> rollback -> uninstall preserves data', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'e2p-life-'));
    const dir = join(tmp, 'eufy2protect');
    try {
      // 1. Install cleanly without credentials.
      await execFileAsync(join(ROOT, 'scripts/install.sh'), ['--dir', dir, '--non-interactive']);
      assert.equal(existsSync(join(dir, 'compose.yaml')), true);
      assert.equal(existsSync(join(dir, '.env')), true);
      assert.equal(statSync(join(dir, '.env')).mode & 0o777, 0o600);

      // Write a fake persisted identity file to verify preservation across update/rollback/uninstall.
      writeFileSync(join(dir, 'data/switcher/identities.json'), '{"version":1,"entries":{"HB:S1":{"uuid":"keep-me"}}}');

      // 2. Refuse `:latest` update.
      await assert.rejects(
        () => execFileAsync(join(ROOT, 'scripts/update.sh'), ['--dir', dir, '--image', 'ghcr.io/palermostest25/eufy-nvr-gateway:latest']),
        /refusing ':latest'/
      );

      // 3. Apply pinned update (creates backup automatically).
      const upd = await execFileAsync(join(ROOT, 'scripts/update.sh'), ['--dir', dir, '--image', 'ghcr.io/palermostest25/eufy-nvr-gateway:0.8.1-eufy2protect', '--no-restart']);
      assert.match(upd.stdout, /Pre-update backup created/);
      assert.match(readFileSync(join(dir, '.env'), 'utf8'), /EUFY2PROTECT_IMAGE=ghcr\.io\/palermostest25\/eufy-nvr-gateway:0\.8\.1-eufy2protect/);

      // 4. Rollback restores original image pin and preserves identities.
      await execFileAsync(join(ROOT, 'scripts/rollback.sh'), ['--dir', dir, '--latest', '--no-restart']);
      assert.match(readFileSync(join(dir, '.env'), 'utf8'), /EUFY2PROTECT_IMAGE=ghcr\.io\/palermostest25\/eufy-nvr-gateway:0\.8\.0-eufy2protect/);
      assert.match(readFileSync(join(dir, 'data/switcher/identities.json'), 'utf8'), /keep-me/);

      // 5. Default uninstall preserves persistent data & backups.
      await execFileAsync(join(ROOT, 'scripts/uninstall.sh'), ['--dir', dir, '--no-docker']);
      assert.equal(existsSync(join(dir, 'compose.yaml')), false);
      assert.equal(existsSync(join(dir, 'data/switcher/identities.json')), true);

      // 6. Explicit --purge removes the directory completely.
      await execFileAsync(join(ROOT, 'scripts/uninstall.sh'), ['--dir', dir, '--purge', '--no-docker']);
      assert.equal(existsSync(dir), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
