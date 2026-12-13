// Source adapter factory.

import { P2pBridgeAdapter } from './p2p-adapter.mjs';
import { NativeRtspAdapter } from './rtsp-adapter.mjs';
import { Hb3LocalAdapter } from './hb3-local-adapter.mjs';
import { MockSourceAdapter } from './mock-adapter.mjs';

export function createSourceAdapter(sourceConfig = {}, deps = {}) {
  const type = sourceConfig.type ?? 'p2p';
  if (type === 'p2p') {
    return new P2pBridgeAdapter({
      bridgeHttp: deps.bridgeHttp ?? 'http://127.0.0.1:3000',
      bridge: deps.bridge ?? null,
      preferLocal: sourceConfig.preferLocal !== false,
      fallbackCloud: sourceConfig.fallbackCloud !== false,
      openDecoder: deps.openDecoder,
      log: deps.log,
    });
  }
  if (type === 'rtsp') {
    return new NativeRtspAdapter({
      url: sourceConfig.rtspUrl,
      transport: sourceConfig.rtspTransport ?? 'tcp',
      timeoutUs: sourceConfig.timeoutUs,
      spawn: deps.spawn,
      log: deps.log,
    });
  }
  if (type === 'hb3-local') {
    return new Hb3LocalAdapter({
      enabled: sourceConfig.enabled === true,
      baseUrl: sourceConfig.hb3Url ?? null,
      openDecoder: deps.openDecoder,
      fetchImpl: deps.fetchImpl,
      log: deps.log,
    });
  }
  if (type === 'mock') {
    return new MockSourceAdapter(sourceConfig);
  }
  throw new Error(`Unsupported source adapter type: "${type}"`);
}

export { P2pBridgeAdapter } from './p2p-adapter.mjs';
export { NativeRtspAdapter, classifyRtspContinuity, rtspDecoderArgs } from './rtsp-adapter.mjs';
export { Hb3LocalAdapter } from './hb3-local-adapter.mjs';
export { MockSourceAdapter } from './mock-adapter.mjs';
export { normalizeCapabilities, assertSafeStreamUrl, classifyBridgeError } from './interface.mjs';
