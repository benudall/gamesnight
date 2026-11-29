// Public/LAN IP discovery for invite-code printing.

import os from 'node:os';

export async function detectPublicIp(override) {
  if (override) return override;
  if (typeof fetch !== 'function') return null;
  try {
    const res = await fetch('https://api.ipify.org', { signal: AbortSignal.timeout(3000) });
    if (res.ok) return (await res.text()).trim();
  } catch {
    // offline or blocked — fall through
  }
  return null;
}

export function lanIp() {
  for (const nets of Object.values(os.networkInterfaces())) {
    for (const n of nets || []) {
      if (n.family === 'IPv4' && !n.internal) return n.address;
    }
  }
  return null;
}
