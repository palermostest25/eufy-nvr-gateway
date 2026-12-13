// Optional ONVIF WS-Discovery Probe / ProbeMatch responder (UDP 3702, multicast 239.255.255.250).
//
// Note: UniFi Protect typically requires manual Advanced Adoption for third-party ONVIF devices,
// so WS-Discovery is optional and disabled by default unless enabled in config (`onvifDiscovery: true`).
// Pure XML builder is always exported and tested independently of host UDP multicast privileges.

import dgram from 'node:dgram';
import { randomUUID } from 'node:crypto';
import { baseUrl } from './device.mjs';

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export const WS_DISCOVERY_MULTICAST = '239.255.255.250';
export const WS_DISCOVERY_PORT = 3702;

export function isOnvifProbe(xml) {
  const s = String(xml);
  if (!/Probe\b/.test(s)) return false;
  // Match generic probes or explicit NetworkVideoTransmitter / Device probes.
  return !/<[^>]*Types[^>]*>/.test(s) || /NetworkVideoTransmitter|Device/i.test(s);
}

export function extractMessageId(xml) {
  const m = /<[^:>]*:?MessageID[^>]*>([^<]+)<\//.exec(String(xml));
  return m ? m[1].trim() : null;
}

export function buildProbeMatch(device, { relatesTo = null, messageId = `urn:uuid:${randomUUID()}`, scopes = [] } = {}) {
  const xaddr = `${baseUrl(device)}/onvif/device_service`;
  const scopeList = scopes.length ? scopes : [
    'onvif://www.onvif.org/type/video_encoder',
    'onvif://www.onvif.org/type/Network_Video_Transmitter',
    'onvif://www.onvif.org/Profile/Streaming',
    `onvif://www.onvif.org/name/${encodeURIComponent(device.name)}`,
    `onvif://www.onvif.org/hardware/${encodeURIComponent(device.model)}`,
  ];
  return `<?xml version="1.0" encoding="UTF-8"?>`
    + `<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" `
    + `xmlns:a="http://schemas.xmlsoap.org/ws/2004/08/addressing" `
    + `xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery" `
    + `xmlns:dn="http://www.onvif.org/ver10/network/wsdl">`
    + `<s:Header>`
    + `<a:MessageID>${esc(messageId)}</a:MessageID>`
    + (relatesTo ? `<a:RelatesTo>${esc(relatesTo)}</a:RelatesTo>` : '')
    + `<a:To>http://schemas.xmlsoap.org/ws/2004/08/addressing/role/anonymous</a:To>`
    + `<a:Action>http://schemas.xmlsoap.org/ws/2005/04/discovery/ProbeMatches</a:Action>`
    + `</s:Header>`
    + `<s:Body><d:ProbeMatches><d:ProbeMatch>`
    + `<a:EndpointReference><a:Address>urn:uuid:${esc(device.uuid)}</a:Address></a:EndpointReference>`
    + `<d:Types>dn:NetworkVideoTransmitter</d:Types>`
    + `<d:Scopes>${esc(scopeList.join(' '))}</d:Scopes>`
    + `<d:XAddrs>${esc(xaddr)}</d:XAddrs>`
    + `<d:MetadataVersion>1</d:MetadataVersion>`
    + `</d:ProbeMatch></d:ProbeMatches></s:Body></s:Envelope>`;
}

export function startWsDiscovery({ devices, log = () => {}, port = WS_DISCOVERY_PORT, multicast = WS_DISCOVERY_MULTICAST }) {
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  socket.on('error', (err) => log(`WS-Discovery: ${err.message}`));
  socket.on('message', (msg, rinfo) => {
    const text = msg.toString('utf8');
    if (!isOnvifProbe(text)) return;
    const relatesTo = extractMessageId(text);
    for (const device of devices) {
      const reply = Buffer.from(buildProbeMatch(device, { relatesTo }));
      socket.send(reply, rinfo.port, rinfo.address, () => {});
    }
  });
  socket.bind(port, () => {
    try {
      socket.addMembership(multicast);
      log(`ONVIF WS-Discovery listening on udp://${multicast}:${port} for ${devices.length} camera(s)`);
    } catch (err) {
      log(`WS-Discovery multicast join failed: ${err.message}`);
    }
  });
  return {
    close: () => new Promise((resolve) => socket.close(resolve)),
  };
}
