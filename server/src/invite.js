// Invite-code codec.
//
// Wire format (9 bytes):
//   [ version:1 | port:2 big-endian | ipv4:4 | checksum:1 ]
// Encoded as Crockford base32 (no I/L/O/U), grouped in 4s: XXXX-XXXX-XXXX-XXX
//
// This is a capability token: obfuscation, not encryption. Whoever holds the
// code can decode the host's IP. Share it privately.
//
// NOTE: duplicated in client/js/invite.js on purpose (no build step). Keep in sync.

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const CODE_VERSION = 1;

export function ipToBytes(ip) {
  if (typeof ip !== 'string') throw new Error('IP must be a string');
  const m = ip.trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) throw new Error(`Not a valid IPv4 address: ${ip}`);
  const bytes = m.slice(1).map(Number);
  if (bytes.some((n) => n > 255)) throw new Error(`Not a valid IPv4 address: ${ip}`);
  return bytes;
}

export function bytesToIp(bytes) {
  return `${bytes[0]}.${bytes[1]}.${bytes[2]}.${bytes[3]}`;
}

export function encodeInvite(ip, port) {
  const ipBytes = ipToBytes(ip);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Port out of range: ${port}`);
  }
  const buf = new Uint8Array(9);
  buf[0] = CODE_VERSION;
  buf[1] = (port >> 8) & 0xff;
  buf[2] = port & 0xff;
  buf.set(ipBytes, 3);
  let sum = 0;
  for (let i = 0; i < 8; i++) sum = (sum + buf[i]) & 0xff;
  buf[8] = sum;
  return group(base32Encode(buf));
}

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
  return { ip: bytesToIp(bytes.slice(3, 7)), port };
}

// Uppercase, drop separators, fix common look-alikes (O->0, I/L->1).
function normalize(code) {
  return code
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
}

function base32Encode(bytes) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = ((value << 8) | b) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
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

function group(s) {
  return s.replace(/(.{4})/g, '$1-').replace(/-$/, '');
}
