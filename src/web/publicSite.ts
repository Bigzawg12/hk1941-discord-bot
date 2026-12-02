import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/**
 * The public page: what visitors see at the group's own address (for example 1940canada.com),
 * without signing in. Set on the dashboard (Settings → Public page). Kept in
 * DATA_DIR/public-site.json.
 */
export interface PublicSiteSettings {
  enabled: boolean;
  /** addresses that show the public page at "/" (it's also always at /welcome while enabled) */
  hosts: string[];
  title: string;
  /** a few paragraphs, separated by blank lines */
  intro: string;
  discordInvite?: string;
  /** how to reach staff about privacy and data deletion (an email, or a few words); shown on /privacy and /terms */
  contact?: string;
  showEvents: boolean;
  showDivisions: boolean;
  showRanks: boolean;
  updatedBy?: string;
  updatedAt?: number;
}

export const DEFAULT_PUBLIC_SITE: PublicSiteSettings = {
  enabled: true,
  hosts: [],
  title: 'Hong Kong 1941',
  intro:
    'A Roblox military roleplay group set during the defence of Hong Kong in December 1941.\n\nJoin the Canadian Army, train with your unit, take part in scheduled operations and work your way up the ranks.',
  showEvents: true,
  showDivisions: true,
  showRanks: true,
};

const HOST_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const INVITE_RE = /^https:\/\/(discord\.gg|(www\.)?discord\.com\/invite)\/[A-Za-z0-9-]{2,40}$/;

/** "1940canada.com, www.1940canada.com" → the valid host names in it (lower case, no port or path). */
export function parseHosts(text: string): { hosts: string[]; bad: string[] } {
  const hosts: string[] = [];
  const bad: string[] = [];
  for (const raw of text.split(/[\s,]+/)) {
    const h = raw
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/\/.*$/, '')
      .replace(/:\d+$/, '');
    if (!h) continue;
    if (HOST_RE.test(h)) {
      if (!hosts.includes(h)) hosts.push(h);
    } else bad.push(raw.trim());
  }
  return { hosts: hosts.slice(0, 10), bad };
}

export const isInvite = (v: string) => INVITE_RE.test(v);

/** The host a request was made to (Cloudflare and other proxies pass the original in X-Forwarded-Host). */
export function requestHost(headers: Record<string, string | string[] | undefined>): string {
  const raw = headers['x-forwarded-host'] ?? headers.host ?? '';
  return (Array.isArray(raw) ? raw[0]! : raw).split(',')[0]!.trim().toLowerCase().replace(/:\d+$/, '');
}

export class PublicSiteStore {
  private data: PublicSiteSettings | null = null;
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly file: string | null) {}

  async get(): Promise<PublicSiteSettings> {
    if (this.data) return structuredClone(this.data);
    let raw: Partial<PublicSiteSettings> = {};
    if (this.file) {
      try {
        raw = JSON.parse(await readFile(this.file, 'utf8')) as Partial<PublicSiteSettings>;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
    this.data = { ...DEFAULT_PUBLIC_SITE, ...raw, hosts: Array.isArray(raw.hosts) ? raw.hosts.filter((h) => typeof h === 'string') : [] };
    return structuredClone(this.data);
  }

  async set(next: PublicSiteSettings): Promise<void> {
    this.data = structuredClone(next);
    if (!this.file) return;
    const file = this.file;
    const body = JSON.stringify(next, null, 2);
    this.writing = this.writing.then(async () => {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(`${file}.tmp`, body, 'utf8');
      await rename(`${file}.tmp`, file);
    });
    await this.writing;
  }
}

/** Rank bands for the public page, top down. A rank goes in the first band whose pattern matches its name. */
const RANK_BANDS: [string, string, RegExp][] = [
  ['Command', 'Appointments', /governor|chief of/i],
  ['General officers', 'Chosen by command', /general|brigadier|commodore/i],
  ['Senior officers', 'Chosen by command', /colonel|major/i],
  ['Junior officers', 'Chosen by command', /captain|lieutenant|officer cadet/i],
  ['Warrant officers', 'Earned with points', /warrant/i],
  ['NCOs', 'Earned with points', /sergeant|corporal/i],
  ['Enlisted', 'Where everyone starts', /private|recruit|trooper|gunner|sapper|bmq|basic|qualification/i],
];

export interface RankBand<T> {
  title: string;
  note: string;
  ranks: T[];
}

/**
 * Sort ranks (highest first) into bands like "Senior officers". A rank whose name matches no band
 * joins the band of the rank above it, so custom names never fall out of the list.
 */
export function rankBands<T extends { rank: number; name: string }>(ranks: T[]): RankBand<T>[] {
  const out: RankBand<T>[] = [];
  let at = -1;
  for (const r of [...ranks].sort((a, b) => b.rank - a.rank)) {
    const i = RANK_BANDS.findIndex(([, , re]) => re.test(r.name));
    if (i >= 0 && i !== at) at = i;
    else if (at < 0) at = 0;
    const [title, note] = RANK_BANDS[at]!;
    const last = out[out.length - 1];
    if (last && last.title === title) last.ranks.push(r);
    else out.push({ title, note, ranks: [r] });
  }
  return out;
}
