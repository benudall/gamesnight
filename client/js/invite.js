// Invite-code codec (client side).
// NOTE: duplicated from server/src/invite.js on purpose (no build step). Keep in sync.

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_VERSION = 1;

export function decodeInvite(code) {
  if (typeof code !== 'string') return null;
  const s = normalize(code);
  if (!s) return null;
  for (const ch of s) {
    if (!ALPHABET.includes(ch)) return null;
  }
  const bytes = base32Decode(s);
  if (!bytes || bytes.length !== 9) return null;
  if (bytes[0] !== CODE_VERSION) return null;
  let sum = 0;
  for (let i = 0; i < 8; i++) sum = (sum + bytes[i]) & 0xff;
  if (sum !== bytes[8]) return null;
  const port = (bytes[1] << 8) | bytes[2];
  if (port < 1) return null;
  return { ip: `${bytes[3]}.${bytes[4]}.${bytes[5]}.${bytes[6]}`, port };
}

// GitHub Pages serves over HTTPS, and browsers block ws:// from secure pages.
// So on HTTPS we derive an sslip.io hostname (X-X-X-X.sslip.io resolves to X.X.X.X)
// and use wss:// — the host runs a TLS terminator (see HOSTING.md).
// On plain http (local dev) we connect straight to the IP.
export function deriveUrl(ip, port) {
  if (location.protocol === 'https:') {
    const host = ip.replace(/\./g, '-') + '.sslip.io';
    return `wss://${host}:${port}`;
  }
  return `ws://${ip}:${port}`;
}

// Live-format the code input: uppercase, strip junk, fix look-alikes, dash every 4.
// Full ws:// URLs pass through untouched (power-user escape hatch).
export function formatCodeInput(raw) {
  if (/^wss?:\/\//i.test(raw)) return raw;
  const s = raw
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1')
    .slice(0, 15);
  return s.replace(/(.{4})/g, '$1-').replace(/-$/, '');
}

function normalize(code) {
  return code
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
}

function base32Decode(s) {
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of s) {
    const idx = ALPHABET.indexOf(ch);
    value = ((value << 5) | idx) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Uint8Array.from(out);
}
