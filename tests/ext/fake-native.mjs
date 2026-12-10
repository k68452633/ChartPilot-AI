// Test helper: a fake chrome.runtime.connectNative that scripts the helper side. No real CLI, no real native host.
export function installFakeChrome(onConnect) {
  const ports = [];
  globalThis.chrome = {
    runtime: {
      id: 'a'.repeat(32),
      lastError: undefined,
      connectNative(name) {
        const p = makePort(name);
        ports.push(p);
        onConnect?.(p, ports.length - 1);
        return p.port;
      },
    },
    storage: { local: { get: async () => ({}), set: async () => {} } },
  };
  return ports;
}

export function makePort(name) {
  const msgListeners = [];
  const discListeners = [];
  const p = {
    name,
    sent: [],
    disconnected: false,
    onSend: null, // (msg) => void, called synchronously after each postMessage
    port: {
      postMessage(m) {
        if (p.disconnected) throw new Error('Attempting to use a disconnected port object');
        const copy = JSON.parse(JSON.stringify(m));
        p.sent.push(copy);
        p.onSend?.(copy);
      },
      onMessage: { addListener: (f) => msgListeners.push(f) },
      onDisconnect: { addListener: (f) => discListeners.push(f) },
      disconnect() {
        p.disconnected = true;
      },
    },
    emit(m) {
      for (const f of msgListeners) f(JSON.parse(JSON.stringify(m)));
    },
    /** helper process died / host missing; lastErrorMessage becomes chrome.runtime.lastError */
    drop(lastErrorMessage) {
      p.disconnected = true;
      chrome.runtime.lastError = lastErrorMessage ? { message: lastErrorMessage } : undefined;
      for (const f of discListeners) f();
      chrome.runtime.lastError = undefined;
    },
  };
  return p;
}

export const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
export const endpointOf = (extra = {}) => ({
  providerId: 'cli', protocol: 'cli', baseUrl: '', apiKey: '', model: '', cliVendor: 'claude', reasoningEffort: 'high', ...extra,
});
