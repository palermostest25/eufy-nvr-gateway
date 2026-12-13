// Container entrypoint. Reads config.json (+ environment), writes the configs for the bundled
// services, then runs and supervises them:
//   bridge    eufy cloud login, events and on-demand P2P video   (ha-eufy-sdk-bridge)
//   switcher  sleeping picture while idle, live video on events, and the RTSP, ONVIF and web
//             servers (src/switcher)

import { writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { configPath, readConfigFile, resolveSettings } from './gateway/config.mjs';
import { openToTheLan, configWarnings } from './gateway/access.mjs';
import { ensureCertificate } from './gateway/certificate.mjs';
import { onvifNetworkProblem } from './onvif/network.mjs';
import { switcherConfig, bridgeEnv } from './gateway/service-configs.mjs';
import { Supervisor } from './gateway/supervisor.mjs';
import { waitForPort } from './gateway/wait-for-port.mjs';
import { freePort } from './gateway/free-port.mjs';

const DATA = process.env.DATA_DIR || '/data';
const log = (...a) => console.log(new Date().toISOString(), '[start]', ...a);
const die = (message) => {
  log('ERROR:', message);
  process.exit(1);
};

const file = configPath(process.env, DATA);
let settings;
try {
  if (!existsSync(file)) log(`${file} not found: starting in waiting-for-commissioning state (open the web UI or run ./scripts/commission.sh).`);
  settings = resolveSettings(readConfigFile(file), process.env, { allowUnconfigured: true });
} catch (e) {
  die(e.message);
}

// The internal port (127.0.0.1) is shared with the host under host networking: another program may
// already use it, and then our requests would go to it. Take the next free port instead.
for (const [key, what] of [['bridge', 'eufy bridge']]) {
  const wanted = settings.ports[key];
  const port = await freePort(wanted);
  if (port === null) die(`internal port ${wanted} (${what}) and the 100 after it are in use by other programs on this machine: set "ports.${key}" in config.json to a free port.`);
  if (port !== wanted) {
    log(`Note: internal port ${wanted} (${what}, 127.0.0.1) is already used by another program on this machine; using ${port} instead. Set "ports.${key}" to choose one.`);
    settings.ports[key] = port;
  }
}

for (const dir of ['bridge', 'switcher', 'commissioning']) mkdirSync(`${DATA}/${dir}`, { recursive: true, mode: 0o700 });
const generated = switcherConfig(settings, DATA);
writeFileSync(`${DATA}/switcher/config.json`, JSON.stringify(generated, null, 2), { mode: 0o600 });

if (generated.web.tls && !settings.web.certFile) {
  try {
    if (ensureCertificate(generated.web.tls)) log(`HTTPS: made a self-signed certificate in ${DATA}/web/ (browsers warn about it once)`);
  } catch (e) {
    die(`HTTPS: can't make a certificate: ${e.message}`);
  }
}
for (const warning of configWarnings(settings)) log('Note:', warning);
const onvifProblem = onvifNetworkProblem(settings.cameras.filter((c) => c.onvif).map((c) => c.onvif.address));
if (onvifProblem) {   // loud: ONVIF silently not working is the most common setup mistake
  const rule = '!'.repeat(72);
  log(rule);
  log(`WARNING: ${onvifProblem}.`);
  log(rule);
}
const open = openToTheLan(settings);
if (open.length) log(`Open to anyone on your LAN: ${open.join('; ')}.`);
else log('Every web page, API, stream and ONVIF camera asks for a login.');

const { ports, cameras, timeZone, eufyConfigured } = settings;
const services = [];
if (eufyConfigured) {
  services.push({ name: 'bridge', cmd: 'node', args: ['/opt/bridge/server.mjs'], cwd: `${DATA}/bridge`, env: bridgeEnv(settings, DATA, process.env) });
} else {
  log('Eufy credentials not configured yet: bridge is paused (no login retry loop). Configure via local commissioning wizard or .env.');
}
services.push({
  name: 'switcher',
  waitFor: eufyConfigured ? [ports.bridge] : [],
  cmd: 'node',
  args: [new URL('./switcher/main.mjs', import.meta.url).pathname, `${DATA}/switcher/config.json`],
  cwd: new URL('..', import.meta.url).pathname,
  env: { TZ: timeZone },
});

const supervisor = new Supervisor({ log });
process.on('SIGTERM', () => supervisor.shutdown());
process.on('SIGINT', () => supervisor.shutdown());

log(`${cameras.length} camera(s): ${cameras.map((c) => `${c.name} ${c.width}x${c.height}`).join(', ') || 'none'}`);
log(`web page ${settings.web.https ? 'https' : 'http'} :${ports.web}, RTSP :${ports.rtsp}`);
for (const service of services) {
  for (const port of service.waitFor ?? []) {
    if (!(await waitForPort(port))) log(`port ${port} still closed, starting ${service.name} anyway`);
  }
  supervisor.run(service);
}
