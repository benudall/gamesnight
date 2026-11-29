// Pure validation helpers + rate limiters. Never trust the client.

// Trim, collapse whitespace, strip control chars, cap at 16 chars.
// Returns null when nothing usable remains.
export function sanitizeName(raw) {
  if (typeof raw !== 'string') return null;
  let name = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!name) return null;
  if (name.length > 16) name = name.slice(0, 16);
  return name;
}

// Single-line, control chars stripped, capped at 300 chars. Null when empty.
export function sanitizeChat(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (!text) return null;
  return text.slice(0, 300);
}

// Coerce to a finite number clamped to 0..1, else null.
export function clampCoord(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  return Math.min(1, Math.max(0, v));
}

// Client-generated persistent id (localStorage). 8–64 url-safe chars.
// Returns null for anything else — the player then simply gets a fresh id.
export function sanitizeClientId(raw) {
  return typeof raw === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(raw) ? raw : null;
}

// Classic token bucket: burst up to `capacity`, refills at `refillPerSec`.
export class TokenBucket {
  constructor(capacity, refillPerSec, nowMs = 0) {
    this.capacity = capacity;
    this.refillPerSec = refillPerSec;
    this.tokens = capacity;
    this.last = nowMs;
  }

  tryTake(nowMs) {
    const elapsed = (nowMs - this.last) / 1000;
    if (elapsed > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerSec);
      this.last = nowMs;
    }
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return true;
    }
    return false;
  }
}

// Sliding window: at most `limit` takes per `windowMs`.
export class SlidingWindow {
  constructor(limit, windowMs) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.times = [];
  }

  tryTake(nowMs) {
    this.times = this.times.filter((t) => nowMs - t < this.windowMs);
    if (this.times.length >= this.limit) return false;
    this.times.push(nowMs);
    return true;
  }
}
