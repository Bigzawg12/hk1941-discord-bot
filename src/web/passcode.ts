import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

/**
 * The passcode sign-in: a second way into the dashboard for helpers such as Claude, with no
 * Discord sign-in. Off unless PASSCODE_HASH is set. Only a scrypt hash of the passcode is kept
 * (made with `npm run passcode-hash`), so the .env never holds the passcode itself. Whoever signs
 * in with it acts with PASSCODE_ACTS_AS's access (an owner), shows as "Claude" in the audit log,
 * and is locked out for a while after a few wrong tries.
 */

export const PASSCODE_MIN_LENGTH = 16;
const N = 1 << 15;
const R = 8;
const P = 1;
const KEYLEN = 32;
const MAXMEM = 64 * 1024 * 1024;

function derive(code: string, salt: Buffer, n: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(code.normalize('NFKC'), salt, KEYLEN, { N: n, r, p, maxmem: MAXMEM }, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

/** "scrypt:N:r:p:salt:hash" (base64url). No "$", which Docker Compose would read as a variable. */
export async function hashPasscode(code: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(code, salt, N, R, P);
  return ['scrypt', N, R, P, salt.toString('base64url'), key.toString('base64url')].join(':');
}

const FORMAT = /^scrypt:(\d{1,7}):(\d{1,3}):(\d{1,3}):([A-Za-z0-9_-]{16,}):([A-Za-z0-9_-]{40,})$/;

export const isPasscodeHash = (s: string) => FORMAT.test(s);

export async function checkPasscode(code: string, stored: string): Promise<boolean> {
  const m = FORMAT.exec(stored);
  if (!m || !code || code.length > 1024) return false;
  const want = Buffer.from(m[5]!, 'base64url');
  const got = await derive(code, Buffer.from(m[4]!, 'base64url'), Number(m[1]), Number(m[2]), Number(m[3]));
  return got.length === want.length && timingSafeEqual(got, want);
}

/** After 5 wrong passcodes in 15 minutes (from anyone), the passcode sign-in stops for 15 minutes. */
export class PasscodeLimiter {
  private fails: number[] = [];
  private lockedUntil = 0;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly max = 5,
    private readonly windowMs = 15 * 60_000,
  ) {}

  /** ms left on the lock, or 0 */
  locked(): number {
    return Math.max(0, this.lockedUntil - this.now());
  }

  failed(): void {
    const t = this.now();
    this.fails = this.fails.filter((x) => t - x < this.windowMs);
    this.fails.push(t);
    if (this.fails.length >= this.max) {
      this.lockedUntil = t + this.windowMs;
      this.fails = [];
    }
  }

  succeeded(): void {
    this.fails = [];
  }
}
