import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Services } from '../types.js';

/**
 * Who can use the dashboard, and what they can do.
 *
 * Everything anyone can do is a permission (below). A role is a named set of permissions: Viewer,
 * Officer and Admin come built in (their permissions can be changed), and owners can add their own.
 * A role can have a rule (army rank or in-game staff tier of the linked Roblox account) that gives
 * it to people automatically; roles are checked highest priority first. Each person can also be
 * given a role by hand, and have single permissions allowed or denied on top of it.
 *
 * Owners (DASHBOARD_ADMIN_IDS, else OWNER_DISCORD_IDS) have every permission and aren't limited by
 * their own rank when changing ranks. Kept in DATA_DIR/dashboard-access.json. Out of the box nobody
 * but the owners can sign in.
 */

export const PERMS = [
  ['view', 'Sign in, and see members, groups, promotions, events and records'],
  ['groups.all', 'See every group (otherwise only the groups they’re limited to)'],
  ['rank.request', 'Ask for promotions and rank changes (an approver decides)'],
  ['rank.change', 'Change ranks straight away, in groups they manage and below their own rank'],
  ['rank.approve', 'Approve or reject promotion requests'],
  ['rank.bulk', 'Promote several people at once'],
  ['applications', 'Decide division applications and set them up'],
  ['events', 'Schedule and cancel events'],
  ['loa', 'Approve and reject leave of absence, and pick where requests are posted'],
  ['points', 'Change point values and rank requirements'],
  ['groups', 'Add groups and change their settings (and change ranks in every group)'],
  ['discord', 'Posts, panels, Discord servers, rank binds and linked accounts'],
  ['tickets', 'See support tickets and their transcripts, close them, and set tickets up (in servers where they’re Administrator)'],
  ['audit', 'See the audit log'],
  ['site', 'Edit the public page'],
  ['access', 'Change who has access, roles and permissions'],
] as const;
export type Perm = (typeof PERMS)[number][0];
export const PERM_KEYS = PERMS.map(([k]) => k) as Perm[];
export const PERM_HINT: Record<Perm, string> = Object.fromEntries(PERMS) as Record<Perm, string>;
export const isPerm = (v: string): v is Perm => (PERM_KEYS as string[]).includes(v);

/** Lowest army rank / in-game staff tier that gives a role automatically (unset = off). */
export interface AccessRule {
  armyRank?: number;
  staffTier?: number;
}

export interface RoleDef {
  id: string;
  name: string;
  perms: Perm[];
  rule?: AccessRule;
  /** higher is checked first when matching rules */
  priority: number;
  builtIn?: boolean;
}

export interface PersonAccess {
  /** a role id, or "none" to block them */
  role: string;
  /** permissions on top of the role */
  allow?: Perm[];
  /** permissions taken away from the role */
  deny?: Perm[];
  note?: string;
  by: string;
  at: number;
  /** extra groups they may change ranks in */
  groups?: number[];
  /** if set, the only groups they can see anything about */
  scope?: number[];
}

export interface AccessSettings {
  version: 2;
  roles: RoleDef[];
  /** per person, by Discord ID; beats the rules */
  people: Record<string, PersonAccess>;
  /** people without "see every group" or their own list only see the groups they're a member of */
  scopeByMembership?: boolean;
  /** false = only people with dashboard access can sign in; otherwise any linked member can, to see their own record */
  memberRecords?: boolean;
  /** every permission there was when this was last saved, so ones added later can be given to the built-in roles */
  known?: Perm[];
}

export const DEFAULT_ROLES: RoleDef[] = [
  {
    id: 'admin',
    name: 'Admin',
    builtIn: true,
    priority: 30,
    perms: ['view', 'groups.all', 'rank.request', 'rank.change', 'rank.approve', 'rank.bulk', 'applications', 'events', 'loa', 'points', 'groups', 'discord', 'tickets', 'audit', 'site'],
  },
  { id: 'officer', name: 'Officer', builtIn: true, priority: 20, perms: ['view', 'rank.request', 'events', 'loa'] },
  { id: 'viewer', name: 'Viewer', builtIn: true, priority: 10, perms: ['view'] },
];

/**
 * Permissions added after roles were introduced. A settings file saved before `known` existed is
 * taken to know every permission except these.
 */
const ADDED_LATER: Perm[] = ['site', 'loa', 'tickets'];

/**
 * A built-in role gets each permission it has by default that didn't exist when the settings were
 * last saved. One that existed and isn't there was taken away on purpose, so it stays away.
 */
function addNewPerms(roles: RoleDef[], known: Set<Perm>): void {
  for (const role of roles) {
    const def = DEFAULT_ROLES.find((d) => d.id === role.id);
    if (!def) continue;
    const add = def.perms.filter((p) => !known.has(p) && !role.perms.includes(p));
    if (add.length) role.perms = PERM_KEYS.filter((p) => role.perms.includes(p) || add.includes(p));
  }
}

/** The settings file before roles existed (levels 0-3 and three rules). */
interface OldSettings {
  rules?: Partial<Record<'viewer' | 'officer' | 'admin', AccessRule>>;
  people?: Record<string, { level: number; note?: string; by: string; at: number; groups?: number[]; scope?: number[] }>;
  scopeByMembership?: boolean;
}

/** Read either version; an old file becomes the built-in roles with its rules and people. */
export function upgradeSettings(raw: unknown): AccessSettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<AccessSettings> & OldSettings;
  if (r.version === 2 && Array.isArray(r.roles)) {
    const roles = r.roles.filter((x) => x && typeof x.id === 'string').map((x) => ({ ...x, perms: (x.perms ?? []).filter(isPerm) }));
    for (const def of DEFAULT_ROLES) if (!roles.some((x) => x.id === def.id)) roles.push(structuredClone(def));
    const known = new Set<Perm>(Array.isArray(r.known) ? r.known.filter(isPerm) : PERM_KEYS.filter((p) => !ADDED_LATER.includes(p)));
    addNewPerms(roles, known);
    return { version: 2, roles, people: r.people ?? {}, scopeByMembership: r.scopeByMembership, memberRecords: r.memberRecords, known: [...PERM_KEYS] };
  }
  const roles = structuredClone(DEFAULT_ROLES);
  for (const role of roles) {
    const rule = r.rules?.[role.id as 'viewer' | 'officer' | 'admin'];
    if (rule && (rule.armyRank || rule.staffTier)) role.rule = rule;
  }
  const byLevel = ['none', 'viewer', 'officer', 'admin'];
  const people: Record<string, PersonAccess> = {};
  for (const [id, p] of Object.entries(r.people ?? {})) {
    if (!p || typeof p !== 'object') continue;
    people[id] = { role: byLevel[p.level] ?? 'none', note: p.note, by: p.by, at: p.at, groups: p.groups, scope: p.scope };
  }
  return { version: 2, roles, people, scopeByMembership: r.scopeByMembership, known: [...PERM_KEYS] };
}

export class AccessStore {
  private data: AccessSettings | null = null;
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly file: string | null) {}

  async get(): Promise<AccessSettings> {
    if (this.data) return structuredClone(this.data);
    let raw: unknown = {};
    if (this.file) {
      try {
        raw = JSON.parse(await readFile(this.file, 'utf8'));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
    this.data = upgradeSettings(raw);
    return structuredClone(this.data);
  }

  async set(next: AccessSettings): Promise<void> {
    next = { ...next, known: [...PERM_KEYS] };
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

export interface AccessCheck {
  /** a role id, "owner", or "none" */
  role: string;
  roleName: string;
  perms: Perm[];
  owner: boolean;
  /** why, for the sign-in page and the Access page */
  why: string;
  robloxId?: number;
  robloxName?: string;
  armyRank?: number;
  staffTier?: number;
  /** the only groups they may see; null/undefined = every group */
  scope?: number[] | null;
  /** blocked by hand on the Access page */
  blocked?: boolean;
  /** without dashboard access, but may sign in to see their own service record */
  records?: boolean;
}

const NONE = (why: string, base: Partial<AccessCheck> = {}): AccessCheck => ({ ...base, role: 'none', roleName: 'No access', perms: [], owner: false, why });

/** Their role and permissions, plus which groups they may see. */
export async function checkAccess(services: Services, access: AccessStore, discordId: string, ownerIds: string[]): Promise<AccessCheck> {
  const check = await checkRole(services, access, discordId, ownerIds);
  const settings = await access.get();
  if (!check.perms.includes('view')) {
    const records = !!check.robloxId && !check.blocked && settings.memberRecords !== false;
    return NONE(check.why, { robloxId: check.robloxId, robloxName: check.robloxName, armyRank: check.armyRank, staffTier: check.staffTier, blocked: check.blocked, records });
  }
  if (check.owner || check.perms.includes('groups.all')) return { ...check, scope: null };
  const person = settings.people[discordId];
  if (person?.scope?.length) return { ...check, scope: person.scope };
  if (settings.scopeByMembership && check.robloxId) {
    const tracked = new Set([services.config.roblox.armyGroupId, ...(await services.divisions.list()).map((e) => e.groupId)]);
    const mine = await services.groups.userRanks(check.robloxId).catch(() => []);
    return { ...check, scope: mine.filter((g) => g.rank > 0 && tracked.has(g.groupId)).map((g) => g.groupId) };
  }
  return { ...check, scope: null };
}

/** A role's permissions with one person's allow / deny applied. */
export function permsFor(role: RoleDef | undefined, person?: Pick<PersonAccess, 'allow' | 'deny'>): Perm[] {
  const set = new Set<Perm>(role?.perms ?? []);
  for (const p of person?.allow ?? []) set.add(p);
  for (const p of person?.deny ?? []) set.delete(p);
  return PERM_KEYS.filter((p) => set.has(p));
}

/** Work out someone's role. Never throws: if Roblox can't be reached, the rules can't match. */
async function checkRole(services: Services, access: AccessStore, discordId: string, ownerIds: string[]): Promise<AccessCheck> {
  const link = await services.links.get(discordId).catch(() => null);
  const base = { robloxId: link?.robloxId, robloxName: link?.robloxName };
  if (ownerIds.includes(discordId)) return { ...base, role: 'owner', roleName: 'Owner', perms: [...PERM_KEYS], owner: true, why: 'Owner (DASHBOARD_ADMIN_IDS)' };
  const settings = await access.get();
  const person = settings.people[discordId];
  if (person) {
    if (person.role === 'none') return NONE(`Blocked by ${person.by}`, { ...base, blocked: true });
    const role = settings.roles.find((x) => x.id === person.role);
    return { ...base, role: role?.id ?? 'none', roleName: role?.name ?? 'No access', perms: permsFor(role, person), owner: false, why: `Set by ${person.by}` };
  }
  if (!link) return NONE('No linked Roblox account. Link one with /verify in Discord first.');
  const [rank, staff] = await Promise.all([
    services.groups.rankIn(services.config.roblox.armyGroupId, link.robloxId).catch(() => null),
    services.global.staff().catch(() => ({}) as Record<string, { tier?: number }>),
  ]);
  const armyRank = rank?.rank ?? 0;
  const staffTier = staff[String(link.robloxId)]?.tier ?? 0;
  for (const role of [...settings.roles].sort((a, b) => b.priority - a.priority)) {
    const rule = role.rule;
    if (!rule) continue;
    const ok = (rule.armyRank && armyRank >= rule.armyRank) || (rule.staffTier && staffTier >= rule.staffTier);
    if (ok) {
      const why = rule.armyRank && armyRank >= rule.armyRank ? `Army rank ${armyRank} (${rank?.roleName ?? ''}) meets the ${role.name} rule` : `Staff tier ${staffTier} meets the ${role.name} rule`;
      return { ...base, armyRank, staffTier, role: role.id, roleName: role.name, perms: permsFor(role), owner: false, why };
    }
  }
  return NONE(`Army rank ${armyRank}${staffTier ? `, staff tier ${staffTier}` : ''}: not enough for dashboard access.`, { ...base, armyRank, staffTier });
}

/** Permissions a page (GET) or form (POST) needs; any one of them is enough. */
export function permsNeeded(method: string, path: string, action?: string): Perm[] {
  const post = method === 'POST';
  if (path === '/theme') return ['view'];
  if (path === '/access' || path.startsWith('/access/')) return ['access'];
  if (path === '/site') return ['site'];
  if (path === '/status') return ['groups', 'discord'];
  if (/^\/tickets(\/|$)/.test(path)) return ['tickets'];
  if (/^\/(approvals|panels|servers|links|reports)(\/|$)/.test(path)) return ['discord'];
  if (/^\/audit(\/|$|\.csv)/.test(path)) return ['audit'];
  if (path === '/promotions' && post) {
    if (action === 'refresh') return ['view'];
    if (action === 'decide') return ['rank.approve'];
    if (action === 'bulk') return ['rank.bulk'];
    if (action === 'settings' || action === 'settings-reset') return ['points'];
    return ['groups'];
  }
  if (/^\/members\/\d+$/.test(path) && post) return ['rank.change', 'rank.request'];
  if (path === '/groups' && post) return ['groups'];
  if (/^\/groups\/\d+$/.test(path) && post) {
    if (action === 'rank') return ['rank.change', 'rank.request'];
    if (action === 'app-decide' || action === 'apps-settings') return ['applications', 'rank.change', 'rank.request'];
    if (action === 'activity-check') return ['view'];
    if (action === 'inactive-review') return ['rank.change', 'rank.request', 'groups'];
    return ['groups'];
  }
  if (path === '/events' && post) return ['events'];
  if (path === '/loa' && post) return ['loa'];
  return ['view'];
}
