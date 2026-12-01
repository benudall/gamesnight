// Compatibility shims for APIs the vendored Trystero bundle uses at runtime.
// Must be imported BEFORE the vendor module (net.js does this) — the bundle
// calls these inside its functions, so patching the globals here is enough.
//
// Promise.withResolvers: ES2024, Chrome 119+, Firefox 121+, Safari 17.4+
// AbortSignal.any:       Chrome 116+, Firefox 124+, Safari 17.4+
// Without these, older Firefox versions fail inside joinRoom with a cryptic
// "Promise.withResolvers is not a function" and can never join a room.

if (typeof structuredClone !== 'function') {
  // Protocol messages are JSON-safe; a JSON round-trip is a faithful clone.
  globalThis.structuredClone = (value) => JSON.parse(JSON.stringify(value));
}

if (typeof Promise.withResolvers !== 'function') {
  Promise.withResolvers = function withResolvers() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
}

if (typeof AbortSignal.any !== 'function') {
  AbortSignal.any = function any(signals) {
    const controller = new AbortController();
    for (const signal of signals) {
      if (!signal) continue;
      if (signal.aborted) {
        controller.abort(signal.reason);
        break;
      }
      signal.addEventListener('abort', () => controller.abort(signal.reason), {
        once: true,
        signal: controller.signal,
      });
    }
    return controller.signal; // native AbortSignal.any returns a signal
  };
}
