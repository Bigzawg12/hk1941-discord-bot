import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/** A signed-in Discord user, from Discord's OAuth "identify" scope. */
export interface WebUser {
  id: string;
  username: string;
  globalName?: string | null;
  avatar?: string | null;
}

export interface Session {
  id: string;
  /** sent back in every form, so other sites can't post forms as you */
  csrf: string;
  createdAt: number;
  seenAt: number;
  user?: WebUser;
  /** the Discord sign-in in progress */
  oauth?: { state: string; next?: string };
  /** their dashboard access, worked out at sign-in and every few minutes after */
  access?: import('./access.js').AccessCheck & { at: number };
  /** the dashboard is dark unless this is 'light' */
  theme?: 'light';
  /** one-off message for the next page */
  flash?: { kind: 'ok' | 'bad'; text: string };
}

const COOKIE = 'hk1941_session';
const MAX_AGE_SEC = 7 * 86400;
const IDLE_MS = 2 * 86400_000;

/**
 * The cookie holds only a random ID plus an HMAC, so it can't be guessed or forged.
 *
 * Signed-in sessions are also saved to a file (DATA_DIR/dashboard-sessions.json) so restarting
 * the bot doesn't sign everyone out. The file is keyed by an HMAC of each ID, never the ID itself,
 * so a copy of it can't be turned back into cookies; it holds who is signed in and their last
 * access check (worked out again straight after a restart).
 */
export class SessionStore {
  /** by key(id) */
  private readonly sessions = new Map<string, Session>();
  private saveTimer: NodeJS.Timeout | undefined;
  private writing: Promise<void> = Promise.resolve();

  constructor(
    private readonly secret: string,
    private readonly secure: boolean,
    private readonly now: () => number = Date.now,
    private readonly file: string | null = null,
  ) {
    this.load();
  }

  private sign(id: string): string {
    return createHmac('sha256', this.secret).update(id).digest('base64url');
  }

  /** What a session is stored under: not the ID, so the saved file can't be used as cookies. */
  private key(id: string): string {
    return createHmac('sha256', this.secret).update(`store:${id}`).digest('base64url');
  }

  private expired(s: Session, now = this.now()): boolean {
    return now - s.seenAt > IDLE_MS || now - s.createdAt > MAX_AGE_SEC * 1000;
  }

  private sweep(): void {
    for (const [k, s] of this.sessions) if (this.expired(s)) this.sessions.delete(k);
  }

  private load(): void {
    if (!this.file) return;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.file, 'utf8'));
    } catch {
      return; // none yet, or unreadable: everyone signs in again
    }
    if (!raw || typeof raw !== 'object') return;
    for (const [k, v] of Object.entries(raw as Record<string, Session>)) {
      if (!v || typeof v !== 'object' || !v.user || typeof v.csrf !== 'string' || typeof v.seenAt !== 'number' || typeof v.createdAt !== 'number') continue;
      if (this.expired(v)) continue;
      // their access is worked out again on the next page they open
      this.sessions.set(k, { ...v, id: '', access: v.access ? { ...v.access, at: 0 } : undefined, flash: undefined, oauth: undefined });
    }
  }

  private snapshot(): string {
    const out: Record<string, Omit<Session, 'id' | 'flash' | 'oauth'>> = {};
    for (const [k, s] of this.sessions) {
      if (!s.user || this.expired(s)) continue;
      const { id: _id, flash: _flash, oauth: _oauth, ...keep } = s;
      out[k] = keep;
    }
    return JSON.stringify(out);
  }

  /** Save soon (several changes in a row are written once). */
  private changed(): void {
    if (!this.file || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      void this.save();
    }, 2000);
    this.saveTimer.unref();
  }

  private save(): Promise<void> {
    if (!this.file) return Promise.resolve();
    const file = this.file;
    const body = this.snapshot();
    this.writing = this.writing
      .then(async () => {
        await mkdir(dirname(file), { recursive: true });
        await writeFile(`${file}.tmp`, body, { encoding: 'utf8', mode: 0o600 });
        await rename(`${file}.tmp`, file);
      })
      .catch(() => undefined);
    return this.writing;
  }

  /** Write now (on shutdown). */
  flush(): void {
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(`${this.file}.tmp`, this.snapshot(), { encoding: 'utf8', mode: 0o600 });
      renameSync(`${this.file}.tmp`, this.file);
    } catch {
      // nothing to do: they sign in again
    }
  }

  /** The session named by the request's cookie, or a new one (with the cookie to set). */
  fromCookie(header: string | undefined): { session: Session; setCookie?: string } {
    const raw = parseCookies(header)[COOKIE];
    if (raw) {
      const dot = raw.lastIndexOf('.');
      const id = raw.slice(0, dot);
      const sig = raw.slice(dot + 1);
      const want = this.sign(id);
      if (dot > 0 && sig.length === want.length && timingSafeEqual(Buffer.from(sig), Buffer.from(want))) {
        const s = this.sessions.get(this.key(id));
        if (s && !this.expired(s)) {
          s.id = id;
          // saved at most every few minutes for this alone
          if (s.user && this.now() - s.seenAt > 5 * 60_000) this.changed();
          s.seenAt = this.now();
          return { session: s };
        }
      }
    }
    return this.create();
  }

  create(): { session: Session; setCookie: string } {
    if (this.sessions.size > 5000) this.sweep();
    const id = randomBytes(24).toString('base64url');
    const session: Session = { id, csrf: randomBytes(18).toString('base64url'), createdAt: this.now(), seenAt: this.now() };
    this.sessions.set(this.key(id), session);
    return { session, setCookie: this.cookie(`${id}.${this.sign(id)}`, MAX_AGE_SEC) };
  }

  /** New ID after signing in (stops session fixation); keeps nothing but what's passed. */
  renew(old: Session, keep: Partial<Session>): { session: Session; setCookie: string } {
    this.sessions.delete(this.key(old.id));
    const fresh = this.create();
    Object.assign(fresh.session, keep);
    this.changed();
    return fresh;
  }

  destroy(s: Session): string {
    const had = this.sessions.delete(this.key(s.id));
    if (had && s.user) this.changed();
    return this.cookie('', 0);
  }

  private cookie(value: string, maxAge: number): string {
    return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${this.secure ? '; Secure' : ''}`;
  }
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq < 1) continue;
    out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return out;
}

export function sameToken(a: string | undefined, b: string): boolean {
  if (!a || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}
