import { readFileSync } from 'node:fs';
import { rm, writeFile as writeFileAsync } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ChannelType, type Client, type Guild } from 'discord.js';
import { verifyPanel } from '../commands/verify.js';
import { commandOf, type GameLogEntry } from '../game/adminLogArchive.js';
import { CERT_BY_ID, MAX_STRIPES, MEDAL_BY_ID, POINTS, RANK_NAMES, RANKS } from '../game/gameConfig.js';
import { DEFAULT_POINTS, DEFAULT_RANKS, POINT_FIELDS, type ServiceSettings } from '../game/serviceSettings.js';
import { computePoints, hours, standing } from '../game/points.js';
import type { DivisionEntry } from '../game/divisions.js';
import { decideRequest } from '../commands/nominate.js';
import type { PromotionRequest } from '../game/promotions.js';
import { ACTIVE_DAYS, QUIET_DAYS, statusOf, type ActivityStatus } from '../game/activity.js';
import { canReview, decideApplication } from '../game/applications.js';
import { DEFAULT_WARNING, fillWarning, WarningStore } from '../game/inactivity.js';
import { cancelLeave, decideLeave, leaveSpan, leaveState, requestLeave, STATE_LABEL, type Leave, type LeaveState } from '../game/loa.js';
import { buildReport, DAY_LABELS, reportDue, reportEmbed, ReportStore, weekKey, type ReportSettings } from '../game/weeklyReport.js';
import { NOT_OBTAINABLE, assignable, bulkPromote, changeRank, describeBulk, discordNote, nextRole, progressOf, rosterFor, type Roster } from '../game/promotions.js';
import type { GuildSettings, StaffTier } from '../guilds/settings.js';
import { describeSync, NICKNAME_TOKENS, syncEverywhere } from '../linking/memberSync.js';
import type { AccountLink } from '../linking/store.js';
import { Tier, TIER_NAMES } from '../permissions/tiers.js';
import type { ImageFile } from '../posts/images.js';
import { actionButtons, fetchPanelMessage, PANEL_ACTION_KEYS, PANEL_ACTIONS, readPanel, savePanel, type PanelActionKey } from '../posts/panels.js';
import { DEFAULT_TICKET_SETTINGS, parseTopics, ticketNo, topicsToText, type Ticket, type TicketTopic } from '../tickets/store.js';
import { closeTicket } from '../tickets/tickets.js';
import { describeForget, forgetPerson } from '../privacy/forget.js';
import { privacyBody, termsBody } from './legal.js';
import { checkPasscode, PasscodeLimiter } from './passcode.js';
import {
  collapseText,
  COLOUR_CHOICES,
  colourNameOf,
  draftLabel,
  expandText,
  joinUrl,
  parseButtons,
  POST_KINDS,
  type ColourName,
  type Draft,
  type PanelDraft,
} from '../posts/render.js';
import type { PendingPost } from '../posts/store.js';
import { approverTier, decideFromDashboard, DEFAULT_APPROVER_TIER, newToken } from '../posts/workflow.js';
import { isDeveloperRole, type GroupInfo, type GroupMember, type GroupRole } from '../roblox/groups.js';
import type { FetchLike } from '../roblox/http.js';
import { profileUrl } from '../roblox/users.js';
import type { Services } from '../types.js';
import { TtlCache } from '../util/cache.js';
import { RobloxApiError, UserFacingError } from '../util/errors.js';
import {
  ago,
  badge,
  card,
  csrfField,
  empty,
  FAVICON,
  field,
  html,
  Html,
  icon,
  layout,
  pageHead,
  publicLayout,
  select,
  STYLE,
  utc,
  type Option,
  type Tone,
} from './html.js';
import { AccessStore, checkAccess, isPerm, PERM_HINT, PERM_KEYS, PERMS, permsFor, permsNeeded, type AccessCheck, type AccessSettings, type Perm, type PersonAccess, type RoleDef } from './access.js';
import { discordMarkdown } from './markdown.js';
import { DEFAULT_PUBLIC_SITE, isInvite, parseHosts, PublicSiteStore, rankBands, requestHost, type PublicSiteSettings } from './publicSite.js';
import { describeResult } from '../bridge/client.js';
import type { StoredAudit } from '../discord/audit.js';
import type { GameEvent } from '../roblox/globalData.js';
import { matchRanksToRoles } from '../linking/autoBind.js';
import { DiscordOAuth, OAuthError, randomState } from './oauth.js';
import { sameToken, SessionStore, type Session } from './session.js';

/**
 * The private admin dashboard. Only the Discord accounts in DASHBOARD_ADMIN_IDS (else
 * OWNER_DISCORD_IDS) can get past the sign-in. It binds to 127.0.0.1 by default, so it's only
 * reachable from the machine the bot runs on unless you choose otherwise (SSH tunnel, Tailscale).
 * No JavaScript: every page is plain HTML and forms, under a strict Content-Security-Policy.
 */

export interface DashboardDeps {
  services: Services;
  /** the logged-in Discord client, or null while the bot is still connecting */
  client: () => Client | null;
  fetch?: FetchLike;
  now?: () => number;
  /** how often to copy the in-game admin log (ms); 0 = only when the Game log page is opened */
  gameLogPollMs?: number;
  /** how often to see whether the daily activity check is due (ms); 0 = never (tests) */
  activityPollMs?: number;
  /** how long a Promotions page waits for a group scan before showing the last one (ms) */
  scanWaitMs?: number;
  /** who may use the dashboard (null = memory only, for tests); default DATA_DIR/dashboard-access.json */
  accessFile?: string | null;
  /** the public page's settings (null = memory only, for tests); default DATA_DIR/public-site.json */
  publicSiteFile?: string | null;
  /** inactivity warnings and the weekly report's settings (null = memory only, for tests) */
  warningsFile?: string | null;
  reportFile?: string | null;
  /** how often to see whether the weekly report is due (ms); 0 = never (tests) */
  reportPollMs?: number;
  /** signed-in sessions, so a restart doesn't sign everyone out (null = memory only); default DATA_DIR/dashboard-sessions.json */
  sessionFile?: string | null;
  /** how long a closed ticket's channel stays before it is deleted (tests: 0) */
  ticketDeleteMs?: number;
}

interface Req {
  method: string;
  url: URL;
  session: Session;
  form: Record<string, string>;
  /** filled in once they're signed in */
  access?: AccessCheck;
}

class Redirect {
  constructor(readonly to: string) {}
}
class Raw {
  constructor(
    readonly body: string,
    readonly type: string,
    readonly headers: Record<string, string> = {},
  ) {}
}

const MAX_BODY = 64 * 1024;
/** how often a signed-in person's access level is worked out again */
const ACCESS_RECHECK_MS = 5 * 60_000;
/** The group's crest (assets/logo.png), shown in the sidebar, on the sign-in page and as the tab icon. */
const LOGO: Buffer | null = (() => {
  try {
    return readFileSync(new URL('../../assets/logo.png', import.meta.url));
  } catch {
    return null;
  }
})();
const PAGE_SIZE = 50;
const startedAt = Date.now();
/** Game log: read the game again when the page is opened and the copy is older than this. */
const GAME_LOG_FRESH_MS = 60_000;
/** Pages a sign-in may return to (never /favicon.ico and the like). */
const RETURNABLE = /^\/(approvals|promotions|members(\/\d{1,19})?|groups(\/\d{1,15})?|game-log|servers(\/\d{15,25})?|panels(\/new|\/\d{15,25})?|links|access(\/(role|person)\/[a-z0-9-]{1,40})?|audit|events|trainings|military-police|me|site|reports|loa|status|tickets(\/[a-f0-9]{6,40})?)?$/;

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new UserFacingError('Form too large.'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const uptime = (ms: number) => ago(ms).replace(' ago', '').replace('just now', 'under a minute');
const TIER_OPTIONS: Option[] = ([1, 2, 3, 4, 5] as const).map((t) => ({ value: String(t), label: `${t} · ${TIER_NAMES[t]}` }));
const safeUrl = (u: string) => (/^https?:\/\//i.test(u) ? u : '#');
const initials = (name: string) => (name.replace(/[^A-Za-z0-9]/g, '').slice(0, 2) || '?').toUpperCase();
const csvCell = (v: unknown) => {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // no spreadsheet formulas
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

function channelOptions(guild: Guild): Option[] {
  return [...guild.channels.cache.values()]
    .filter((c) => c.type === ChannelType.GuildText || c.type === ChannelType.GuildAnnouncement)
    .sort((a, b) => ('position' in a ? a.position : 0) - ('position' in b ? b.position : 0))
    .map((c) => ({ value: c.id, label: `#${c.name}` }));
}

function roleOptions(guild: Guild): Option[] {
  return [...guild.roles.cache.values()]
    .filter((r) => r.id !== guild.id && !r.managed)
    .sort((a, b) => b.position - a.position)
    .map((r) => ({ value: r.id, label: `@${r.name}` }));
}

function guildIcon(g: Guild, size = 44): Html {
  const url = typeof g.iconURL === 'function' ? g.iconURL({ size: 64 }) : null;
  return url ? html`<img src="${url}" alt="" width="${size}" height="${size}">` : html`<span class="server-ph">${initials(g.name)}</span>`;
}

interface DiscordFace {
  id: string;
  name: string;
  avatar: string | null;
}

/** One person in the game log: their Roblox account and, when linked, their Discord account. */
interface StaffInfo {
  robloxId?: number;
  link?: AccountLink;
}

const SERVER_TABS = [
  ['channels', 'Channels'],
  ['verification', 'Verification'],
  ['binds', 'Rank binds'],
  ['staff', 'Staff roles'],
  ['posts', 'Posts & events'],
] as const;
type ServerTab = (typeof SERVER_TABS)[number][0];
const isTab = (t: string | null | undefined): t is ServerTab => SERVER_TABS.some(([k]) => k === t);

export function createDashboard(deps: DashboardDeps) {
  const { services } = deps;
  const cfg = services.config.web;
  const now = deps.now ?? Date.now;
  const sessions = new SessionStore(
    cfg.sessionSecret ?? 'unused-when-disabled',
    cfg.publicUrl.startsWith('https://'),
    deps.now,
    deps.sessionFile === undefined ? join(services.config.dataDir, 'dashboard-sessions.json') : deps.sessionFile,
  );
  const oauth = new DiscordOAuth({
    clientId: services.config.discord.clientId,
    clientSecret: cfg.discordClientSecret ?? '',
    redirectUri: `${cfg.publicUrl}/auth/discord/callback`,
    fetch: deps.fetch ?? ((i, init) => fetch(i, init)),
  });
  const passcodeLimit = new PasscodeLimiter(now);
  const accessStore = new AccessStore(deps.accessFile === undefined ? join(services.config.dataDir, 'dashboard-access.json') : deps.accessFile);
  const warnings = new WarningStore(deps.warningsFile === undefined ? join(services.config.dataDir, 'inactivity-warnings.json') : deps.warningsFile);
  const reportStore = new ReportStore(deps.reportFile === undefined ? join(services.config.dataDir, 'weekly-report.json') : deps.reportFile);
  const publicSite = new PublicSiteStore(deps.publicSiteFile === undefined ? join(services.config.dataDir, 'public-site.json') : deps.publicSiteFile);
  /** Rank changes from the dashboard: owners aren't limited, everyone else only below their own army rank. */
  const has = (r: Req, perm: Perm) => !!r.access?.perms?.includes(perm);
  const isOwner = (r: Req) => !!r.access?.owner;
  const actorOf = (r: Req) => {
    const a = r.access!;
    return a.owner ? { tier: Tier.Owner } : { tier: has(r, 'rank.approve') || has(r, 'groups') ? Tier.Administrator : Tier.Moderator, robloxId: a.robloxId };
  };
  /**
   * Discord-server checks for everyone but owners: the same staff tier as the Discord commands need,
   * worked out from their roles in that server (Administrator for settings and panels, the server's
   * approver tier for posts). Cached a minute.
   */
  const guildTierCache = new TtlCache<string, number>(60_000, 2000);
  async function guildTier(r: Req, guildId: string): Promise<number> {
    if (isOwner(r)) return Tier.Owner;
    const id = r.session.user!.id;
    const key = `${id}:${guildId}`;
    const hit = guildTierCache.get(key);
    if (hit !== undefined) return hit;
    let tier = 0;
    const guild = deps.client()?.guilds.cache.get(guildId);
    const member = guild && typeof guild.members?.fetch === 'function' ? await guild.members.fetch(id).catch(() => null) : null;
    if (member) {
      const roles = member.roles?.cache ? [...member.roles.cache.keys()] : [];
      tier = (await services.permissions.resolve({ discordId: id, roleIds: roles, guildId }).catch(() => ({ tier: 0 }))).tier;
    }
    guildTierCache.set(key, tier);
    return tier;
  }
  async function canInGuild(r: Req, guildId: string, need: number): Promise<boolean> {
    return (await guildTier(r, guildId)) >= need;
  }
  async function needInGuild(r: Req, guildId: string, need: number, what: string): Promise<void> {
    if (!(await canInGuild(r, guildId, need))) throw new UserFacingError(`${what} needs ${TIER_NAMES[need as StaffTier] ?? `tier ${need}`} (${need}) in that Discord server.`);
  }
  /** The bot's servers this person may manage (settings, panels). */
  async function myGuilds(r: Req): Promise<Guild[]> {
    const all = [...(deps.client()?.guilds.cache.values() ?? [])].sort((a, b) => a.name.localeCompare(b.name));
    const ok = await Promise.all(all.map((g) => canInGuild(r, g.id, Tier.Administrator)));
    return all.filter((_, i) => ok[i]);
  }
  /** Posts waiting that this person may decide. */
  async function myPending(r: Req): Promise<PendingPost[]> {
    const all = await pendingPosts().catch(() => [] as PendingPost[]);
    const ok = await Promise.all(all.map(async (p) => canInGuild(r, p.guildId, await approverTier(services, p.guildId))));
    return all.filter((_, i) => ok[i]);
  }

  /**
   * Which groups someone may change ranks in. Admins and owners: all. Officers: a group whose
   * "who can change ranks here" rank they hold in that group, or one an owner gave them by hand.
   * (Their own rank there still limits what they can give.)
   */
  /** Groups limited by the Access page: may they see this group at all? */
  const canSee = (r: Req, groupId: number) => !r.access?.scope || r.access.scope.includes(groupId);
  const notYours = () => new Forbidden('This group isn’t one of yours. An owner can change which groups you see on the Access page.');

  async function canManageGroup(r: Req, groupId: number): Promise<boolean> {
    if (!has(r, 'rank.change') || !canSee(r, groupId)) return false;
    if (has(r, 'groups') || isOwner(r)) return true;
    const person = (await accessStore.get()).people[r.session.user!.id];
    if (person?.groups?.includes(groupId)) return true;
    const entry = await services.divisions.get(groupId);
    if (!entry?.managerRank || !r.access?.robloxId) return false;
    const mine = await services.groups.rankIn(groupId, r.access.robloxId).catch(() => null);
    return (mine?.rank ?? 0) >= entry.managerRank;
  }
  async function needManage(r: Req, groupId: number): Promise<void> {
    if (!(await canManageGroup(r, groupId))) throw new UserFacingError('You can’t change ranks in this group. An owner or admin sets who can, on the group’s Settings tab.');
  }
  /** May they ask for a rank change in this group (an approver decides)? */
  const canRequest = (r: Req, groupId: number) => has(r, 'rank.request') && canSee(r, groupId);

  /** Ask for a rank change from the dashboard. It waits on Promotions → Requests for an approver. */
  async function requestRank(r: Req, o: { groupId: number; userId: number; roleId: number; expectRoleId?: number; reason?: string }): Promise<PromotionRequest> {
    const roles = assignable(await services.groups.listRoles(o.groupId));
    const to = roles.find((x) => x.id === o.roleId);
    if (!to) throw new UserFacingError('That rank can’t be given out.');
    const from = await services.groups.rankIn(o.groupId, o.userId, { fresh: true });
    if (from.rank === 0) throw new UserFacingError('They aren’t in that group.');
    if (isDeveloperRole(from.roleName)) throw new UserFacingError(`They’re ${from.roleName}. Developer ranks are left alone.`);
    if (o.expectRoleId !== undefined && from.roleId !== o.expectRoleId) throw new UserFacingError(`Their rank changed in the meantime (now ${from.roleName}).`);
    if (from.roleId === to.id) throw new UserFacingError(`They are already ${to.name}.`);
    const open = (await services.promotionRequests.list({ status: 'pending', userId: o.userId })).find((x) => x.groupId === o.groupId && x.toRoleId === to.id);
    if (open) throw new UserFacingError(`There’s already a request for that, waiting since ${ago(now() - open.createdAt)}.`);
    const user = await services.users.getById(o.userId).catch(() => null);
    const by = r.session.user!;
    const q: PromotionRequest = {
      id: newToken(),
      guildId: '',
      groupId: o.groupId,
      userId: o.userId,
      userName: user?.name ?? String(o.userId),
      fromRoleId: from.roleId,
      fromName: from.roleName,
      toRoleId: to.id,
      toName: to.name,
      byId: by.id,
      byName: r.access?.robloxName ?? by.globalName ?? by.username,
      reason: (o.reason ?? '').trim().slice(0, 300) || 'Requested on the dashboard',
      createdAt: now(),
      status: 'pending',
    };
    await services.promotionRequests.put(q);
    await audit(r, 'Promotion requested', `${q.userName} (${q.userId}): ${q.fromName} → ${q.toName} in group ${o.groupId}\n${q.reason}`);
    return q;
  }

  /** Their level, worked out again every few minutes (ranks change). */
  async function accessOf(s: Session): Promise<AccessCheck> {
    const cached = s.access;
    if (cached && now() - cached.at < ACCESS_RECHECK_MS) return cached;
    const fresh = { ...(await checkAccess(services, accessStore, s.user!.id, cfg.adminIds)), at: now() };
    s.access = fresh;
    return fresh;
  }
  const flash = (s: Session, kind: 'ok' | 'bad', text: string) => {
    s.flash = { kind, text };
  };

  function client(): Client {
    const c = deps.client();
    if (!c) throw new UserFacingError('The bot is still connecting to Discord. Refresh in a moment.');
    return c;
  }

  function guildOr404(id: string): Guild {
    const g = client().guilds.cache.get(id);
    if (!g) throw new UserFacingError("The bot isn't in that server.");
    return g;
  }

  async function audit(r: Req, action: string, detail: string, guildId?: string) {
    await services.audit.record({ actorId: r.session.user!.id, actorName: `${r.session.user!.username} (dashboard)`, action, detail, ok: true, guildId });
  }

  async function pendingPosts(guildId?: string): Promise<PendingPost[]> {
    return (await services.posts.list(guildId)).filter((p) => p.status === 'pending');
  }

  async function page(r: Req, opts: { title: string; nav?: string; body: Html; refreshSec?: number }): Promise<string> {
    const approvals = has(r, 'discord') ? (await myPending(r)).length : 0;
    const requests = has(r, 'rank.approve') ? (await services.promotionRequests.list({ status: 'pending' })).filter((q) => canSee(r, q.groupId)).length : 0;
    const hide = canSee(r, services.config.roblox.armyGroupId) ? [] : ['promotions'];
    const leave = has(r, 'loa') ? (await services.leave.list({ status: 'pending' })).filter((l) => leaveState(l, now()) === 'waiting').length : 0;
    const tickets = has(r, 'tickets') ? await openTicketCount(r) : 0;
    return layout({ ...opts, site: cfg.publicUrl, session: r.session, counts: { approvals, requests, leave, tickets }, path: r.url.pathname + r.url.search, perms: r.access?.perms ?? [], roleName: r.access?.perms?.includes('view') ? r.access.roleName : 'Member', me: !!r.access?.robloxId, hide });
  }

  /** Discord name and avatar; fetches at most `budget.n` users that aren't cached yet. */
  async function face(id: string, budget = { n: 10 }): Promise<DiscordFace> {
    const c = deps.client();
    let u = c?.users.cache.get(id) as { username?: string; globalName?: string | null; displayAvatarURL?: (o: object) => string } | undefined;
    if (!u && c && budget.n > 0 && typeof c.users.fetch === 'function') {
      budget.n--;
      u = (await c.users.fetch(id).catch(() => undefined)) as typeof u;
    }
    return {
      id,
      name: u?.globalName || u?.username || `User ${id.slice(-4)}`,
      avatar: u && typeof u.displayAvatarURL === 'function' ? u.displayAvatarURL({ size: 64, extension: 'png' }) : null,
    };
  }

  const faceHtml = (f: DiscordFace, sub?: string | Html) =>
    html`<span class="who">${f.avatar ? html`<img src="${f.avatar}" alt="" width="28" height="28">` : html`<span class="avatar-ph">${initials(f.name)}</span>`}<span class="stack-sm"><span>${f.name}</span>${sub ? html`<small>${sub}</small>` : ''}</span></span>`;

  /** Match Roblox usernames from the game log to Roblox ids and linked Discord accounts. */
  async function staffDirectory(names: string[], lookups = 15): Promise<Map<string, StaffInfo>> {
    const out = new Map<string, StaffInfo>();
    const want = [...new Set(names.filter((n) => n && n !== 'server').map((n) => n.toLowerCase()))];
    if (!want.length) return out;
    const links = await services.links.all();
    const byName = new Map(links.map((l) => [l.robloxName.toLowerCase(), l]));
    const byId = new Map(links.map((l) => [l.robloxId, l]));
    const staff = await services.global.staff().catch(() => ({}) as Record<string, { name?: string }>);
    const staffIds = new Map(Object.entries(staff).flatMap(([id, e]) => (e?.name ? [[e.name.toLowerCase(), Number(id)] as const] : [])));
    for (const name of want) {
      let link = byName.get(name);
      let robloxId = link?.robloxId ?? staffIds.get(name);
      if (!robloxId && lookups > 0) {
        lookups--;
        robloxId = (await services.users.getByUsername(name).catch(() => null))?.id;
      }
      if (!link && robloxId) link = byId.get(robloxId);
      out.set(name, { robloxId, link });
    }
    return out;
  }

  // ---------- sign in ----------

  function loginPage(s: Session, denied: string | false = false): string {
    return layout({
      title: 'Sign in',
      site: cfg.publicUrl,
      session: s,
      bare: true,
      body: html`<div class="login"><div class="login-card">
        <img class="login-logo" src="/static/logo.png" alt="" width="88" height="88">
        <h1>Hong Kong 1941</h1>
        <p class="kicker">Staff dashboard</p>
        ${
          denied
            ? html`<p class="flash bad">That Discord account can't use the dashboard. ${denied}</p>`
            : html`<p class="muted">Sign in with your Discord account to continue.</p>`
        }
        <a class="btn" href="/auth/discord">Sign in with Discord</a>
        ${
          cfg.passcode
            ? html`<details class="login-code"><summary>Use a passcode</summary>
              <form method="post" action="/auth/passcode">${csrfField(s)}
                <input id="passcode" name="passcode" aria-label="Passcode" type="password" autocomplete="current-password" required maxlength="1024" placeholder="Passcode">
                <button class="secondary">Sign in</button>
              </form></details>`
            : ''
        }
        <p class="login-legal"><a href="/privacy">Privacy</a> · <a href="/terms">Terms</a></p>
      </div></div>`,
    });
  }

  // ---------- overview ----------

  async function overview(r: Req): Promise<string> {
    const c = deps.client();
    const [servers, links, pending, log] = await Promise.all([
      services.servers.list().catch(() => ({ source: 'none' as const, servers: [], error: 'unavailable' })),
      services.links.all(),
      has(r, 'discord') ? myPending(r) : Promise.resolve([] as PendingPost[]),
      freshGameLog(),
    ]);
    const players = servers.servers.reduce((n, x) => n + x.players, 0);
    const guildName = (id: string) => c?.guilds.cache.get(id)?.name ?? id;
    const dayAgo = now() / 1000 - 86400;
    const recent = log.slice(0, 8);
    const dir = await staffDirectory(recent.map((e) => e.by), 5);
    const budget = { n: 6 };
    const recentRows = await Promise.all(
      recent.map(async (e) => {
        const info = dir.get(e.by.toLowerCase());
        const discord = info?.link ? await face(info.link.discordId, budget) : null;
        return html`<li><span class="grow"><span class="title">${info?.robloxId ? html`<a href="/members/${info.robloxId}">${e.by}</a>` : e.by}${e.viaDiscord ? html` ${badge('via Discord', 'info')}` : ''}</span><span class="cmd">${e.text}</span></span><span class="muted nowrap">${discord ? discord.name : ''}<br><small>${ago(now() - e.t * 1000)}</small></span></li>`;
      }),
    );
    const stat = (href: string | null, _ic: string, tone: string, n: string | number, label: string, extra = '') =>
      href
        ? html`<a class="stat ${tone}" href="${href}"><span class="stat-n">${n}</span><span class="stat-l">${label}${extra}</span></a>`
        : html`<div class="stat ${tone}"><span class="stat-n">${n}</span><span class="stat-l">${label}${extra}</span></div>`;
    return page(r, {
      title: 'Overview',
      nav: 'home',
      body: html`${pageHead('Overview', html`${badge(c?.isReady() ? 'Bot online' : 'Bot connecting', c?.isReady() ? 'ok' : 'warn')} <span class="muted">· up ${uptime(Date.now() - startedAt)}</span>`)}
      <div class="stats">
        ${stat(null, 'game', 'ok', servers.servers.length, `live game server${servers.servers.length === 1 ? '' : 's'}`, ` · ${players} playing`)}
        ${has(r, 'discord') ? stat('/approvals', 'inbox', pending.length ? 'warn' : '', pending.length, 'waiting for approval') : ''}
        ${stat('/game-log', 'log', 'info', log.filter((e) => e.t >= dayAgo).length, 'game commands today')}
        ${stat(has(r, 'discord') ? '/links' : null, 'link', '', links.length, 'linked accounts')}
        ${stat(has(r, 'discord') ? '/servers' : null, 'server', '', c?.guilds.cache.size ?? '–', 'Discord servers')}
      </div>
      <div class="grid-2">
        <div class="stack">
          ${!has(r, 'discord') ? '' : card(
            'Waiting for approval',
            pending.length
              ? html`<ul class="list">${pending.slice(0, 5).map(
                  (p) => html`<li><span class="grow"><span class="title">${draftLabel(p.draft)}</span><small class="muted">${guildName(p.guildId)} · ${ago(now() - p.createdAt)}</small></span><a class="btn sm secondary" href="/approvals#p-${p.id}">Review</a></li>`,
                )}</ul>`
              : empty('Nothing waiting', 'New posts and SSUs from staff show up here.', 'check'),
            { action: html`<a href="/approvals">All approvals ${icon('arrow')}</a>` },
          )}
          ${card(
            'Live game servers',
            servers.servers.length
              ? html`<div class="table-wrap"><table><thead><tr><th>Server</th><th>Players</th><th>Up</th><th>Objectives</th></tr></thead><tbody>
                ${servers.servers.map(
                  (sv) => html`<tr><td><code>${sv.jobId.slice(0, 8)}</code>${sv.privateServer ? html` ${badge('private')}` : ''}</td><td>${sv.players}${sv.maxPlayers ? `/${sv.maxPlayers}` : ''}</td><td class="nowrap">${sv.uptimeSec ? uptime(sv.uptimeSec * 1000) : '–'}</td><td>${sv.capture ?? ''}</td></tr>`,
                )}</tbody></table></div>`
              : empty('No live servers', servers.source === 'none' ? "Couldn't reach Roblox just now." : 'Nobody is playing right now.', 'game'),
          )}
        </div>
        ${card(
          'Recent game commands',
          recent.length ? html`<ul class="list">${recentRows}</ul>` : empty('No commands yet', 'Admin commands run in game appear here.', 'log'),
          { action: html`<a href="/game-log">Full log ${icon('arrow')}</a>` },
        )}
      </div>`,
    });
  }

  // ---------- approvals ----------

  async function queueImage(p: PendingPost): Promise<string | null> {
    if (!p.draft.imageName || !p.queue) return null;
    try {
      const ch = await client().channels.fetch(p.queue.channelId);
      if (!ch || !('messages' in ch)) return null;
      const msg = await ch.messages.fetch(p.queue.messageId);
      const a = msg.attachments.first();
      return a?.url ?? null;
    } catch {
      return null;
    }
  }

  function draftBody(d: Draft, guild: Guild | undefined): Html {
    const ping = d.ping.kind === 'none' ? 'No ping' : d.ping.kind === 'role' ? `@${guild?.roles.cache.get(d.ping.roleId)?.name ?? 'deleted role'}` : `@${d.ping.kind}`;
    if (d.type === 'ssu') {
      return html`<div class="approval-top">${badge('SSU', 'bad')}${badge(ping, d.ping.kind === 'none' ? 'muted' : 'warn')}</div>
        <h3>Server Start Up</h3>
        <p class="muted">Event: ${d.event || 'the game’s current or next event, picked when it’s posted'}</p>
        <div class="preview">${d.message || '(no message)'}</div>`;
    }
    const kind = POST_KINDS[d.kind];
    return html`<div class="approval-top">${badge(kind?.label ?? d.kind, 'accent')}${badge(ping, d.ping.kind === 'none' ? 'muted' : 'warn')}</div>
      ${d.title ? html`<h3>${d.title}</h3>` : ''}${d.subtitle ? html`<p class="muted">${d.subtitle}</p>` : ''}
      <div class="preview">${d.body}${d.signature ? `\n\n— ${d.signature}` : ''}</div>
      ${d.buttons.length ? html`<div class="links-out">${d.buttons.map((b) => html`<a class="btn sm secondary" href="${safeUrl(b.url)}" target="_blank" rel="noreferrer noopener">${b.label} ${icon('external')}</a>`)}</div>` : ''}`;
  }

  async function approvalsPage(r: Req): Promise<string> {
    const c = deps.client();
    const mine = new Set(await Promise.all((await services.posts.list()).map(async (p) => ((await canInGuild(r, p.guildId, await approverTier(services, p.guildId))) ? p.id : ''))));
    const all = (await services.posts.list()).filter((p) => mine.has(p.id));
    const pending = all.filter((p) => p.status === 'pending');
    const decided = all.filter((p) => p.status !== 'pending').sort((a, b) => (b.decidedAt ?? 0) - (a.decidedAt ?? 0)).slice(0, 25);
    const budget = { n: 10 };
    const cards = await Promise.all(
      pending.map(async (p) => {
        const guild = c?.guilds.cache.get(p.guildId);
        const [author, img] = await Promise.all([face(p.authorId, budget), queueImage(p)]);
        const kindClass = p.draft.type === 'ssu' ? 'kind-ssu' : `kind-${p.draft.kind}`;
        const chName = guild?.channels.cache.get(p.channelId)?.name;
        return html`<section class="card approval" id="p-${p.id}">
          <div class="approval-main ${kindClass}">${draftBody(p.draft, guild)}${img ? html`<img class="preview-img" src="${img}" alt="Picture sent with the post">` : ''}</div>
          <div class="approval-side">
            <dl class="meta">
              <dt>From</dt><dd>${faceHtml(author)}</dd>
              <dt>Server</dt><dd>${guild?.name ?? p.guildId}</dd>
              <dt>Posts in</dt><dd>${chName ? `#${chName}` : 'unknown channel'}</dd>
              <dt>Sent</dt><dd title="${utc(p.createdAt)}">${ago(now() - p.createdAt)}</dd>
            </dl>
            <form method="post" action="/approvals" class="stack">
              ${csrfField(r.session)}<input type="hidden" name="action" value="decide"><input type="hidden" name="id" value="${p.id}">
              ${field('Reason (sent to them if you reject)', `reason-${p.id}`, html`<textarea id="reason-${p.id}" name="reason" rows="2" maxlength="500" placeholder="Optional"></textarea>`)}
              <div class="btn-row"><button class="ok" name="decision" value="approve">${icon('check')}Approve & post</button><button class="danger" name="decision" value="reject">${icon('x')}Reject</button></div>
            </form>
          </div>
        </section>`;
      }),
    );
    return page(r, {
      title: 'Approvals',
      nav: 'approvals',
      body: html`${pageHead('Approvals', 'Posts and SSUs from staff below the approver tier wait here until someone approves them. Approving posts it straight away.')}
      ${pending.length ? cards : card(null, empty('All caught up', 'Nothing is waiting for approval.', 'check'))}
      ${card(
        'Recently decided',
        decided.length
          ? html`<div class="table-wrap"><table><thead><tr><th>What</th><th>Server</th><th>Result</th><th>By</th><th>When</th><th></th></tr></thead><tbody>
            ${decided.map(
              (p) => html`<tr><td>${draftLabel(p.draft)}</td><td>${c?.guilds.cache.get(p.guildId)?.name ?? p.guildId}</td>
              <td>${p.status === 'approved' ? badge('Approved', 'ok') : badge('Rejected', 'bad')}${p.reason ? html` <small class="muted">${p.reason}</small>` : ''}</td>
              <td>${p.decidedBy ?? ''}</td><td class="nowrap">${p.decidedAt ? ago(now() - p.decidedAt) : ''}</td>
              <td>${p.postUrl ? html`<a href="${safeUrl(p.postUrl)}" target="_blank" rel="noreferrer noopener">Open ${icon('external')}</a>` : ''}</td></tr>`,
            )}</tbody></table></div>`
          : empty('Nothing decided yet', 'Approved and rejected posts from the last 30 days show here.', 'clock'),
        { flush: true },
      )}`,
    });
  }

  async function approvalsAction(r: Req): Promise<void> {
    if (r.form.action !== 'decide') throw new UserFacingError('Unknown action.');
    const approve = r.form.decision === 'approve';
    const by = r.session.user!;
    const target = await services.posts.get(r.form.id ?? '');
    if (target) await needInGuild(r, target.guildId, await approverTier(services, target.guildId), 'Approving posts');
    const post = await decideFromDashboard(services, client(), r.form.id ?? '', { approve, by: by.globalName ?? by.username, byDiscordId: by.id, reason: r.form.reason });
    flash(r.session, 'ok', approve ? `Approved and posted${post.postUrl ? `: ${post.postUrl}` : '.'}` : 'Rejected. The author has been told.');
  }

  // ---------- game log ----------

  async function freshGameLog(): Promise<GameLogEntry[]> {
    if (now() - services.adminLog.lastRefresh > GAME_LOG_FRESH_MS) {
      await services.adminLog.refresh().catch((err) => services.logger.warn({ err }, 'game log refresh failed'));
    }
    return services.adminLog.list();
  }

  interface LogFilter {
    q: string;
    who: string;
    cmd: string;
    src: 'all' | 'game' | 'discord';
    page: number;
  }

  function readFilter(u: URL): LogFilter {
    const src = u.searchParams.get('src');
    return {
      q: (u.searchParams.get('q') ?? '').trim().slice(0, 100),
      who: (u.searchParams.get('who') ?? '').trim().slice(0, 40),
      cmd: (u.searchParams.get('cmd') ?? '').trim().toLowerCase().slice(0, 30),
      src: src === 'game' || src === 'discord' ? src : 'all',
      page: Math.max(1, Math.min(10_000, Number(u.searchParams.get('page')) || 1)),
    };
  }

  function applyFilter(all: GameLogEntry[], f: LogFilter): GameLogEntry[] {
    const q = f.q.toLowerCase();
    const who = f.who.toLowerCase();
    return all.filter(
      (e) =>
        (!q || e.text.toLowerCase().includes(q) || e.by.toLowerCase().includes(q)) &&
        (!who || e.by.toLowerCase() === who) &&
        (!f.cmd || commandOf(e) === f.cmd) &&
        (f.src === 'all' || (f.src === 'discord') === e.viaDiscord),
    );
  }

  const filterQuery = (f: LogFilter, page?: number) => {
    const p = new URLSearchParams();
    if (f.q) p.set('q', f.q);
    if (f.who) p.set('who', f.who);
    if (f.cmd) p.set('cmd', f.cmd);
    if (f.src !== 'all') p.set('src', f.src);
    if (page && page > 1) p.set('page', String(page));
    const s = p.toString();
    return s ? `?${s}` : '';
  };

  const CMD_TONE: Record<string, Tone> = { ban: 'bad', kick: 'bad', unban: 'ok', warn: 'warn', announce: 'info', gannounce: 'info', system: 'muted' };

  async function gameLogPage(r: Req): Promise<string> {
    const all = await freshGameLog();
    const f = readFilter(r.url);
    const rows = applyFilter(all, f);
    const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
    const pageNo = Math.min(f.page, pages);
    const shown = rows.slice((pageNo - 1) * PAGE_SIZE, pageNo * PAGE_SIZE);
    const dir = await staffDirectory(shown.map((e) => e.by));
    const budget = { n: 15 };
    const commands = [...new Set(all.map(commandOf))].sort();
    const people = [...new Set(all.map((e) => e.by))].sort((a, b) => a.localeCompare(b));
    const a = services.adminLog;
    const status = a.lastError
      ? badge(`Couldn't read the game: ${a.lastError.slice(0, 80)}`, 'bad')
      : a.lastRefresh
        ? html`<span class="muted">Synced ${ago(now() - a.lastRefresh)} · ${all.length.toLocaleString('en-GB')} commands kept</span>`
        : html`<span class="muted">Not synced yet</span>`;
    const body = await Promise.all(
      shown.map(async (e) => {
        const info = dir.get(e.by.toLowerCase());
        const cmd = commandOf(e);
        const detail = cmd === 'system' ? e.text : e.text.replace(/^\s*[;:!/]?[A-Za-z_]+\s*/, '');
        const roblox =
          e.by === 'server'
            ? html`<span class="muted">Game (automatic)</span>`
            : html`<span class="who"><span class="stack-sm">${info?.robloxId ? html`<a href="/members/${info.robloxId}">${e.by}</a>` : html`<span>${e.by}</span>`}</span><a class="icon-btn" href="/game-log${filterQuery({ ...f, who: e.by, page: 1 })}" title="Only ${e.by}'s commands" aria-label="Only ${e.by}'s commands">${icon('search', 'ic sm')}</a></span>`;
        const discord = info?.link ? faceHtml(await face(info.link.discordId, budget), html`<code>${info.link.discordId}</code>`) : e.by === 'server' ? '' : badge('Not linked', 'muted');
        return html`<tr>
          <td class="nowrap" title="${utc(e.t * 1000)}">${ago(now() - e.t * 1000)}<br><small class="muted">${utc(e.t * 1000).slice(5)}</small></td>
          <td>${roblox}</td>
          <td>${discord}</td>
          <td class="nowrap">${badge(cmd, CMD_TONE[cmd] ?? 'accent')}${e.viaDiscord ? html` ${badge('via Discord', 'info')}` : ''}</td>
          <td class="wrap"><span class="cmd">${detail || '—'}</span></td>
        </tr>`;
      }),
    );
    const opt = (v: string, label: string, cur: string) => html`<option value="${v}"${v === cur ? new Html(' selected') : ''}>${label}</option>`;
    return page(r, {
      title: 'Game log',
      nav: 'gamelog',
      body: html`${pageHead(
        'Game log',
        html`Every admin command run in Hong Kong 1941, with who ran it and their linked Discord account. ${status}`,
        html`<form method="post" action="/game-log">${csrfField(r.session)}<input type="hidden" name="action" value="refresh"><button class="secondary">${icon('refresh')}Sync now</button></form>
        <a class="btn secondary" href="/game-log.csv${filterQuery({ ...f, page: 1 })}">${icon('download')}Download CSV</a>`,
      )}
      <section class="card flush">
        <form method="get" action="/game-log" class="toolbar">
          <div class="field grow"><label for="q">Search</label><span class="input-ic">${icon('search')}<input id="q" name="q" value="${f.q}" placeholder="Name, command or reason"></span></div>
          <div class="field"><label for="who">Staff member</label><select id="who" name="who">${opt('', 'Everyone', f.who)}${people.map((p) => opt(p, p === 'server' ? 'Game (automatic)' : p, f.who))}</select></div>
          <div class="field"><label for="cmd">Command</label><select id="cmd" name="cmd">${opt('', 'All commands', f.cmd)}${commands.map((c) => opt(c, c, f.cmd))}</select></div>
          <div class="field"><label for="src">Run from</label><select id="src" name="src">${opt('all', 'Game and Discord', f.src)}${opt('game', 'In game', f.src)}${opt('discord', 'Discord bot', f.src)}</select></div>
          <button>${icon('search')}Filter</button>${f.q || f.who || f.cmd || f.src !== 'all' ? html`<a class="btn secondary" href="/game-log">Clear</a>` : ''}
        </form>
        ${
          shown.length
            ? html`<div class="table-wrap"><table><thead><tr><th>When</th><th>Roblox</th><th>Discord</th><th>Command</th><th>Details</th></tr></thead><tbody>${body}</tbody></table></div>
            <div class="pager"><span class="muted">${rows.length.toLocaleString('en-GB')} command${rows.length === 1 ? '' : 's'}${rows.length !== all.length ? ` (of ${all.length.toLocaleString('en-GB')})` : ''} · page ${pageNo} of ${pages}</span>
            <span class="btn-row">${pageNo > 1 ? html`<a class="btn sm secondary" href="/game-log${filterQuery(f, pageNo - 1)}">Newer</a>` : ''}${pageNo < pages ? html`<a class="btn sm secondary" href="/game-log${filterQuery(f, pageNo + 1)}">Older</a>` : ''}</span></div>`
            : empty(all.length ? 'No commands match' : 'No commands yet', all.length ? 'Try a different search or clear the filters.' : 'Commands staff run in game (;kick, ;ban, ;award…) appear here within a few minutes.', 'log')
        }
      </section>
      <p class="muted">The game itself keeps the latest 200 commands; the bot saves a copy every few minutes, so this history grows over time. Names are matched to Discord through linked accounts.</p>`,
    });
  }

  async function gameLogCsv(r: Req): Promise<Raw> {
    const rows = applyFilter(await services.adminLog.list(), readFilter(r.url));
    const dir = await staffDirectory(rows.map((e) => e.by), 0);
    const lines = [['time_utc', 'roblox_name', 'roblox_id', 'discord_id', 'command', 'text', 'run_from'].join(',')];
    for (const e of rows) {
      const info = dir.get(e.by.toLowerCase());
      lines.push([utc(e.t * 1000), e.by, info?.robloxId ?? '', info?.link?.discordId ?? '', commandOf(e), e.text, e.viaDiscord ? 'discord' : 'game'].map(csvCell).join(','));
    }
    return new Raw(lines.join('\r\n') + '\r\n', 'text/csv; charset=utf-8', { 'content-disposition': 'attachment; filename="hk1941-game-log.csv"' });
  }

  async function gameLogAction(r: Req): Promise<void> {
    if (r.form.action !== 'refresh') throw new UserFacingError('Unknown action.');
    try {
      const added = await services.adminLog.refresh();
      flash(r.session, 'ok', added ? `Synced: ${added} new command${added === 1 ? '' : 's'}.` : 'Synced. Nothing new.');
    } catch (err) {
      throw new UserFacingError(`Couldn't read the game's log: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ---------- servers ----------

  async function serversPage(r: Req): Promise<string> {
    client();
    const guilds = await myGuilds(r);
    const pending = await myPending(r);
    const cards = await Promise.all(
      guilds.map(async (g) => {
        const s = await services.guilds.get(g.id);
        const waiting = pending.filter((p) => p.guildId === g.id).length;
        const check = (ok: boolean, text: string) => html`<li><span class="dot ${ok ? 'ok' : ''}"></span>${text}</li>`;
        return html`<section class="card server-card">
          <div class="server-top">${guildIcon(g)}<div><h2>${g.name}</h2><span class="muted">${g.memberCount.toLocaleString('en-GB')} members</span></div></div>
          <ul class="checklist">
            ${check(Object.keys(s.staffRoles).length > 0, `${Object.keys(s.staffRoles).length} staff role${Object.keys(s.staffRoles).length === 1 ? '' : 's'}`)}
            ${check(!!s.verifiedRoleId, s.verifiedRoleId ? 'Verified role set' : 'No verified role')}
            ${check((s.rankBinds ?? []).length > 0, `${(s.rankBinds ?? []).length} rank bind${(s.rankBinds ?? []).length === 1 ? '' : 's'}`)}
            ${check(!!s.approvalChannelId, s.approvalChannelId ? 'Approval queue set' : 'No approval queue')}
            ${check(!!s.auditChannelId, s.auditChannelId ? 'Audit log set' : 'No audit log')}
          </ul>
          <div class="btn-row"><a class="btn" href="/servers/${g.id}">Manage</a>${waiting ? html`<a class="btn secondary" href="/approvals">${waiting} waiting</a>` : ''}</div>
        </section>`;
      }),
    );
    return page(r, {
      title: 'Servers',
      nav: 'servers',
      body: html`${pageHead('Servers', 'Every Discord server the bot is in. Green dots are set up.')}
      ${guilds.length ? html`<div class="grid">${cards}</div>` : card(null, empty('Not in any server yet', 'Invite the bot with the link in the README.', 'server'))}`,
    });
  }

  /** "Bind ranks by name": pick a group, preview the matches, then apply. */
  async function autoBindCard(r: Req, guild: Guild, hidden: (action: string) => Html): Promise<Html> {
    const views = (await groupViews()).filter((g) => canSee(r, g.groupId));
    const linked = views.find((g) => g.entry?.guildId === guild.id);
    const want = Number(r.url.searchParams.get('auto'));
    const groupId = views.some((g) => g.groupId === want) ? want : (linked?.groupId ?? services.config.roblox.armyGroupId);
    const create = r.url.searchParams.get('create') === '1';
    const picker = html`<form method="get" action="/servers/${guild.id}" class="row"><input type="hidden" name="tab" value="binds">
      ${field('Group', 'auto', select('auto', views.map((g) => ({ value: String(g.groupId), label: g.name })), String(groupId), { none: null }))}
      <label class="check"><input type="checkbox" name="create" value="1"${create ? new Html(' checked') : ''}> Create Discord roles for ranks with no matching role</label>
      <button class="secondary">Preview</button></form>`;
    if (!r.url.searchParams.has('auto')) {
      return card('Bind ranks by name', html`<p class="muted">Matches each rank in a Roblox group to the Discord role with the same name (Corporal → @Corporal, or a role like “Cpl | Corporal”), so you don’t have to add binds one by one. You see what it will do before anything changes.</p>${picker}`);
    }
    let plan: AutoBindRow[] = [];
    let error = '';
    try {
      plan = await planAutoBind(guild, groupId, create);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    const STATUS: Record<AutoBindRow['status'], [string, Tone]> = {
      bind: ['Matched', 'ok'],
      bound: ['Already bound', 'muted'],
      create: ['No role: will create one', 'info'],
      missing: ['No matching role', 'warn'],
      staff: ['Matched a staff role (skipped)', 'warn'],
      'too-high': ['Matched a role above the bot (skipped)', 'bad'],
    };
    const todo = plan.filter((x) => x.status === 'bind' || x.status === 'create').length;
    const bindable = await bindableRoles(guild);
    const ranges = await rangeRows(guild, groupId, bindable);
    return card(
      'Bind ranks by name',
      html`${picker}
      ${
        error
          ? html`<p class="flash bad">Couldn’t read that group’s ranks: ${error.slice(0, 160)}</p>`
          : html`<form method="post">${hidden('autobind')}<input type="hidden" name="groupId" value="${groupId}">
            <div class="table-wrap autobind"><table><thead><tr><th class="num">Rank</th><th>Roblox rank</th><th>Discord role</th><th>Found</th></tr></thead><tbody>
            ${plan.map((x) => {
              const pick = x.status === 'bind' || x.status === 'bound' ? x.roleId : x.status === 'create' ? 'create' : '';
              const opts = [
                html`<option value=""${pick === '' ? new Html(' selected') : ''}>— don’t bind —</option>`,
                html`<option value="create"${pick === 'create' ? new Html(' selected') : ''}>+ Create @${x.rankName}</option>`,
                ...bindable.map((role) => html`<option value="${role.id}"${pick === role.id ? new Html(' selected') : ''}>@${role.name}</option>`),
              ];
              return html`<tr><td class="num">${x.rank}</td><td>${x.rankName}</td>
                <td><select name="r_${x.rank}" aria-label="Discord role for ${x.rankName}" class="role-pick">${opts}</select></td>
                <td>${badge(STATUS[x.status][0], STATUS[x.status][1])}</td></tr>`;
            })}
            </tbody></table></div>
            <h3 class="sub-h">Roles for several ranks</h3>
            <p class="hint">For roles like @Officer or @Personnel that everyone in a range of ranks should have, on top of their rank role.</p>
            <div class="table-wrap autobind"><table><thead><tr><th>Discord role</th><th>From</th><th>To</th></tr></thead><tbody>
            ${ranges.rows.map((row, i) => {
              const rankOpts = (cur: number | undefined) =>
                ranges.ranks.map((x) => html`<option value="${x.rank}"${cur === x.rank ? new Html(' selected') : ''}>${x.rank} · ${x.name}</option>`);
              return html`<tr>
                <td><select name="c_${i}_role" class="role-pick" aria-label="Role for range ${i + 1}"><option value="">— none —</option>${bindable.map((role) => html`<option value="${role.id}"${row.roleId === role.id ? new Html(' selected') : ''}>@${role.name}</option>`)}</select></td>
                <td><select name="c_${i}_min" class="role-pick" aria-label="Lowest rank">${rankOpts(row.min)}</select></td>
                <td><select name="c_${i}_max" class="role-pick" aria-label="Highest rank">${rankOpts(row.max)}</select></td></tr>`;
            })}
            </tbody></table></div>
            <div class="btn-row autobind-go"><button>Save binds</button><span class="muted">Change any row first if it picked the wrong role, or pick one where it found none. Members get the roles the next time they verify, press Update, or are promoted.</span></div></form>
            ${todo ? '' : html`<p class="muted">Everything it found is already bound.</p>`}`
      }`,
    );
  }

  async function serverPage(r: Req, guild: Guild): Promise<string> {
    const s = await services.guilds.get(guild.id);
    const tab: ServerTab = isTab(r.url.searchParams.get('tab')) ? (r.url.searchParams.get('tab') as ServerTab) : 'channels';
    const ch = channelOptions(guild);
    const roles = roleOptions(guild);
    const roleName = (id: string) => guild.roles.cache.get(id)?.name ?? `deleted role ${id}`;
    const army = services.config.roblox.armyGroupId;
    const hidden = (action: string) => html`${csrfField(r.session)}<input type="hidden" name="action" value="${action}"><input type="hidden" name="tab" value="${tab}">`;
    const save = (label = 'Save changes') => html`<div class="btn-row"><button>${icon('check')}${label}</button></div>`;
    let content: Html;

    if (tab === 'channels') {
      content = card(
        'Channels',
        html`<form method="post">${hidden('channels')}<div class="fields">
          ${field('Audit log', 'auditChannelId', select('auditChannelId', ch, s.auditChannelId), 'Every staff action from Discord is logged here.')}
          ${field('Event calendar', 'eventChannelId', select('eventChannelId', ch, s.eventChannelId), 'A live list of upcoming in-game events.')}
          ${field('Approval queue', 'approvalChannelId', select('approvalChannelId', ch, s.approvalChannelId), 'Posts waiting for approval are also shown here.')}
          ${field('Posts (default)', 'postChannelId', select('postChannelId', ch, s.postChannelId), 'Where /post sends to unless a channel is picked.')}
          ${field('SSUs (default)', 'ssuChannelId', select('ssuChannelId', ch, s.ssuChannelId, { none: '— the post channel —' }), 'Where /ssu sends to.')}
        </div>${save()}</form>`,
      );
    } else if (tab === 'verification') {
      content = html`${card(
        'Verification',
        html`<form method="post">${hidden('verification')}<div class="fields">
          ${field('Verified role', 'verifiedRoleId', select('verifiedRoleId', roles, s.verifiedRoleId), 'Given to everyone who links their Roblox account.')}
          ${field('Unverified role', 'unverifiedRoleId', select('unverifiedRoleId', roles, s.unverifiedRoleId), 'Taken away when they verify.')}
          ${field('Nickname', 'nicknameTemplate', html`<input id="nicknameTemplate" name="nicknameTemplate" maxlength="60" value="${s.nicknameTemplate ?? ''}" placeholder="e.g. {rank} | {roblox}">`, `Use ${NICKNAME_TOKENS.join(' ')}. Leave empty to leave nicknames alone.`)}
        </div>${save()}</form>`,
      )}
      ${card(
        'Verify panel',
        html`<p class="muted">A message with Verify and Update buttons that anyone can press. Make it from the Verification template, so you can change the text and edit it later.</p>
        <p class="btn-row"><a class="btn" href="/panels/new?guild=${guild.id}&amp;template=verification">Make a verify panel</a></p>`,
      )}`;
    } else if (tab === 'binds') {
      let armyRanks: { rank: number; name: string }[] = [];
      try {
        armyRanks = (await services.groups.listRoles(army)).filter((x) => x.rank > 0).map((x) => ({ rank: x.rank, name: x.name }));
      } catch {
        armyRanks = [];
      }
      const rankName = (n: number) => armyRanks.find((x) => x.rank === n)?.name;
      const groupNames = new Map((await groupViews()).map((g) => [g.groupId, g.name]));
      content = html`${card(
        'Rank binds',
        (s.rankBinds ?? []).length
          ? html`<div class="table-wrap"><table><thead><tr><th>Role</th><th>Ranks</th><th>Group</th><th></th></tr></thead><tbody>
            ${(s.rankBinds ?? []).map(
              (b) => html`<tr><td>@${roleName(b.roleId)}</td><td>${b.min === b.max ? `${b.min}` : `${b.min}–${b.max}`}${b.groupId === army && rankName(b.min) ? html` <small class="muted">${rankName(b.min)}${b.max !== b.min && rankName(b.max) ? ` – ${rankName(b.max)}` : ''}</small>` : ''}</td><td>${b.groupId === army ? 'Army' : (groupNames.get(b.groupId) ?? b.groupId)}</td>
              <td><form method="post">${hidden('unbind')}<input type="hidden" name="roleId" value="${b.roleId}"><input type="hidden" name="groupId" value="${b.groupId}"><button class="secondary sm">Remove</button></form></td></tr>`,
            )}</tbody></table></div>`
          : empty('No binds yet', 'Add one below to give a role to everyone in a range of Roblox ranks.', 'users'),
        { flush: (s.rankBinds ?? []).length > 0 },
      )}
      ${card(
        'Add a bind',
        html`<p class="muted">Members whose Roblox group rank is in the range get the role, and lose it when they leave the range.</p>
        <form method="post" class="row">${hidden('bind')}
          ${field('Role', 'bindRole', select('roleId', roles, undefined, { none: null, id: 'bindRole' }))}
          <div class="field narrow"><label for="min">Lowest rank</label><input id="min" name="min" type="number" min="1" max="255" required></div>
          <div class="field narrow"><label for="max">Highest rank</label><input id="max" name="max" type="number" min="1" max="255" placeholder="same"></div>
          <div class="field narrow"><label for="groupId">Group ID</label><input id="groupId" name="groupId" type="number" min="1" value="${army}"></div>
          <button>Add bind</button></form>
        ${armyRanks.length ? html`<p class="hint">Army ranks: ${armyRanks.map((x) => `${x.rank} ${x.name}`).join(' · ')}</p>` : ''}`,
      )}
      ${await autoBindCard(r, guild, hidden)}`;
    } else if (tab === 'staff') {
      const entries = Object.entries(s.staffRoles).sort((a, b) => b[1] - a[1]);
      content = html`${card(
        'Staff roles',
        entries.length
          ? html`<div class="table-wrap"><table><thead><tr><th>Role</th><th>Tier</th><th></th></tr></thead><tbody>
            ${entries.map(
              ([id, t]) => html`<tr><td>@${roleName(id)}</td><td>${badge(`${t} · ${TIER_NAMES[t]}`, t >= 4 ? 'bad' : t >= 3 ? 'warn' : 'info')}</td>
              <td><form method="post">${hidden('staff-role')}<input type="hidden" name="roleId" value="${id}"><input type="hidden" name="tier" value="0"><button class="secondary sm">Remove</button></form></td></tr>`,
            )}</tbody></table></div>`
          : empty('No staff roles', 'Give a Discord role an HKAdmin tier below.', 'shield'),
        { flush: entries.length > 0 },
      )}
      ${card(
        'Set a staff tier',
        html`<p class="muted">Discord roles that count as an HKAdmin tier in this server. Same numbers as in game.</p>
        <form method="post" class="row">${hidden('staff-role')}${field('Role', 'staffRole', select('roleId', roles, undefined, { none: null, id: 'staffRole' }))}${field('Tier', 'tier', select('tier', TIER_OPTIONS, undefined, { none: null }))}<button>Set tier</button></form>`,
      )}`;
    } else {
      content = card(
        'Posts and events',
        html`<form method="post">${hidden('options')}<div class="fields">
          ${field('Who can post without approval', 'postApproverTier', select('postApproverTier', TIER_OPTIONS, String(s.postApproverTier ?? DEFAULT_APPROVER_TIER), { none: null }), 'This tier and above also approve other people’s posts.')}
          ${field('Event reminder ping', 'eventPingRoleId', select('eventPingRoleId', roles, s.eventPingRoleId, { none: '— no ping —' }))}
          <div class="field"><label>Game events</label><label class="check"><input type="checkbox" name="eventSync" value="1"${s.eventSync === false ? '' : new Html(' checked')}> Sync events with the game</label></div>
        </div>${save()}</form>`,
      );
    }

    const waiting = (await pendingPosts(guild.id)).length;
    return page(r, {
      title: guild.name,
      nav: 'servers',
      body: html`<header class="page-head"><div class="server-top">${guildIcon(guild, 52)}<div><h1>${guild.name}</h1><p class="sub">${guild.memberCount.toLocaleString('en-GB')} members · <a href="/servers">All servers</a>${waiting ? html` · <a href="/approvals">${waiting} waiting for approval</a>` : ''}</p></div></div></header>
      <nav class="tabs" aria-label="Server settings">${SERVER_TABS.map(([k, label]) => html`<a href="/servers/${guild.id}?tab=${k}"${k === tab ? new Html(' aria-current="page"') : ''}>${label}</a>`)}</nav>
      ${content}`,
    });
  }

  // ---------- bind ranks by name ----------

  interface AutoBindRow {
    rank: number;
    rankName: string;
    roleId?: string;
    roleName?: string;
    status: 'bind' | 'bound' | 'create' | 'missing' | 'staff' | 'too-high';
  }

  /** Discord roles a rank can be bound to here: not @everyone, not managed, not staff, below the bot. */
  async function bindableRoles(guild: Guild): Promise<{ id: string; name: string }[]> {
    const settings = await services.guilds.get(guild.id);
    const botTop = guild.members?.me?.roles?.highest?.position ?? Number.MAX_SAFE_INTEGER;
    return [...guild.roles.cache.values()]
      .filter((x) => x.id !== guild.id && !x.managed && !settings.staffRoles[x.id] && !('position' in x && x.position >= botTop))
      .sort((a, b) => ('position' in b ? b.position : 0) - ('position' in a ? a.position : 0))
      .map((x) => ({ id: x.id, name: x.name }));
  }

  /**
   * Rows for "Roles for several ranks": the group's existing range binds, else a guess: a role named
   * Officer(s) for the ranks above the points ladder (Lieutenant and up), and Personnel / Enlisted /
   * Other Ranks for the ladder ranks (Recruit to CWO). Plus one blank row.
   */
  async function rangeRows(guild: Guild, groupId: number, bindable: { id: string; name: string }[]) {
    const ranks = assignable(await services.groups.listRoles(groupId)).map((x) => ({ rank: x.rank, name: x.name }));
    const settings = await services.guilds.get(guild.id);
    const existing = (settings.rankBinds ?? []).filter((b) => b.groupId === groupId && b.min !== b.max);
    const rows: { roleId?: string; min?: number; max?: number }[] = existing.map((b) => ({ roleId: b.roleId, min: b.min, max: b.max }));
    if (!rows.length && ranks.length) {
      const ladderTop = Math.max(...Object.values(RANKS).map((x) => x.nextRank));
      const enlisted = ranks.filter((x) => x.rank <= ladderTop);
      const officers = ranks.filter((x) => x.rank > ladderTop);
      const find = (re: RegExp) => bindable.find((x) => re.test(x.name.trim()));
      const off = find(/^(officers?|commissioned( officers?)?)$/i);
      const enl = find(/^(personnel|enlisted|other ranks|o\.?r\.?s?|soldiers?|ncos? ?& ?men)$/i);
      if (off && officers.length) rows.push({ roleId: off.id, min: officers[0]!.rank, max: officers.at(-1)!.rank });
      if (enl && enlisted.length) rows.push({ roleId: enl.id, min: enlisted[0]!.rank, max: enlisted.at(-1)!.rank });
    }
    rows.push({ min: ranks[0]?.rank, max: ranks.at(-1)?.rank });
    return { ranks, rows };
  }

  /** What "Bind ranks by name" would do in this server for this group. */
  async function planAutoBind(guild: Guild, groupId: number, create: boolean): Promise<AutoBindRow[]> {
    const ranks = assignable(await services.groups.listRoles(groupId)).map((x) => ({ rank: x.rank, name: x.name }));
    const settings = await services.guilds.get(guild.id);
    const candidates = [...guild.roles.cache.values()].filter((x) => x.id !== guild.id && !x.managed).map((x) => ({ id: x.id, name: x.name }));
    const botTop = guild.members?.me?.roles?.highest?.position ?? Number.MAX_SAFE_INTEGER;
    return matchRanksToRoles(ranks, candidates).map((m) => {
      const base = { rank: m.rank, rankName: m.rankName };
      if (!m.role) return { ...base, status: create ? 'create' : 'missing' } as AutoBindRow;
      const role = guild.roles.cache.get(m.role.id);
      const row = { ...base, roleId: m.role.id, roleName: m.role.name };
      if (settings.staffRoles[m.role.id]) return { ...row, status: 'staff' } as AutoBindRow;
      if (role && 'position' in role && role.position >= botTop) return { ...row, status: 'too-high' } as AutoBindRow;
      const bound = (settings.rankBinds ?? []).some((b) => b.roleId === m.role!.id && b.groupId === groupId && b.min === m.rank && b.max === m.rank);
      return { ...row, status: bound ? 'bound' : 'bind' } as AutoBindRow;
    });
  }

  // ---------- linked accounts ----------

  async function linksPage(r: Req): Promise<string> {
    const q = (r.url.searchParams.get('q') ?? '').trim().slice(0, 60);
    const pageWanted = Math.max(1, Number(r.url.searchParams.get('page')) || 1);
    const all = await services.links.all();
    let rows = all.sort((a, b) => b.linkedAt - a.linkedAt);
    if (q) {
      const lower = q.toLowerCase();
      rows = rows.filter((l) => l.discordId === q || String(l.robloxId) === q || l.robloxName.toLowerCase().includes(lower) || (deps.client()?.users.cache.get(l.discordId)?.username ?? '').toLowerCase().includes(lower));
    }
    const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
    const pageNo = Math.min(pageWanted, pages);
    const shown = rows.slice((pageNo - 1) * PAGE_SIZE, pageNo * PAGE_SIZE);
    const budget = { n: 10 };
    const body = await Promise.all(
      shown.map(
        async (l) => html`<tr><td>${faceHtml(await face(l.discordId, budget), html`<code>${l.discordId}</code>`)}</td>
        <td><a href="/members/${l.robloxId}">${l.robloxName}</a><br><small class="muted">${l.robloxId}</small></td>
        <td>${badge(l.method === 'game' ? 'In game' : l.method === 'manual' ? 'By hand' : l.method === 'blurb' ? 'Profile phrase' : l.method, l.method === 'manual' ? 'warn' : 'muted')}</td>
        <td class="nowrap">${new Date(l.linkedAt * 1000).toISOString().slice(0, 10)}</td>
        <td><form method="post" class="inline">${csrfField(r.session)}<input type="hidden" name="discordId" value="${l.discordId}"><button class="secondary sm" name="action" value="update">Update roles</button><button class="danger sm" name="action" value="unlink">Unlink</button></form></td></tr>`,
      ),
    );
    const qs = (p: number) => `/links?${new URLSearchParams({ ...(q ? { q } : {}), page: String(p) }).toString()}`;
    return page(r, {
      title: 'Linked accounts',
      nav: 'links',
      body: html`${pageHead('Linked accounts', `${all.length.toLocaleString('en-GB')} Discord accounts linked to Roblox.`)}
      <section class="card flush">
        <form method="get" class="toolbar"><div class="field grow"><label for="q">Search</label><span class="input-ic">${icon('search')}<input id="q" name="q" value="${q}" placeholder="Discord name or ID, Roblox name or ID"></span></div><button>${icon('search')}Search</button>${q ? html`<a class="btn secondary" href="/links">Clear</a>` : ''}</form>
        ${
          shown.length
            ? html`<div class="table-wrap"><table><thead><tr><th>Discord</th><th>Roblox</th><th>How</th><th>Linked</th><th></th></tr></thead><tbody>${body}</tbody></table></div>
            <div class="pager"><span class="muted">${rows.length} match${rows.length === 1 ? '' : 'es'} · page ${pageNo} of ${pages}</span><span class="btn-row">${pageNo > 1 ? html`<a class="btn sm secondary" href="${qs(pageNo - 1)}">Previous</a>` : ''}${pageNo < pages ? html`<a class="btn sm secondary" href="${qs(pageNo + 1)}">Next</a>` : ''}</span></div>`
            : empty(q ? 'No matches' : 'Nobody has linked yet', q ? 'Try another name or ID.' : 'Members link with /verify in Discord.', 'link')
        }
      </section>
      ${card(
        'Link someone by hand',
        html`<p class="muted">For when someone can't verify. It replaces any link either account already has.</p>
        <form method="post" class="row">${csrfField(r.session)}<input type="hidden" name="action" value="link">
          ${field('Discord user ID', 'discordId', html`<input id="discordId" name="discordId" pattern="\\d{15,25}" required placeholder="e.g. 427963750492078…">`)}
          ${field('Roblox username or ID', 'roblox', html`<input id="roblox" name="roblox" required maxlength="40">`)}
          <button>Link accounts</button></form>`,
      )}`,
    });
  }

  // ---------- promotions ----------

  const PROMO_TABS = [
    ['queue', 'Ready for promotion'],
    ['progress', 'Progress by rank'],
    ['requests', 'Requests'],
    ['history', 'History'],
    ['settings', 'Points & ranks'],
  ] as const;
  type PromoTab = (typeof PROMO_TABS)[number][0];
  /** most promotions in one go */
  const BULK_MAX = 25;
  const promoteMany = (picks: { userId: number; from: number; to: number }[], o: Parameters<typeof bulkPromote>[2]) => bulkPromote(services, picks, o);
  const LADDER = Object.keys(RANKS).map(Number).sort((a, b) => a - b);
  const memberLink = (id: number, name: string) => html`<a class="strong" href="/members/${id}">${name}</a>`;

  /** Avatar + name (linked to their member page) for a list of Roblox users. */
  async function people(ids: number[]): Promise<(id: number, sub?: string | Html) => Html> {
    const [names, heads] = await Promise.all([services.users.namesFor(ids), services.users.headshots(ids)]);
    return (id, sub) => {
      const name = names.get(id)?.name ?? `User ${id}`;
      const img = heads.get(id);
      return html`<span class="who">${img ? html`<img src="${img}" alt="" width="28" height="28">` : html`<span class="avatar-ph">${initials(name)}</span>`}<span class="stack-sm">${memberLink(id, name)}${sub ? html`<small>${sub}</small>` : ''}</span></span>`;
    };
  }

  const bar = (have: number, need: number) =>
    html`<span class="bar"><progress max="${Math.max(need, 1)}" value="${Math.min(have, Math.max(need, 1))}"></progress><small>${have.toLocaleString('en-GB')} / ${need.toLocaleString('en-GB')}</small></span>`;

  /** A scan to show: fresh if it finishes quickly, else the last one (and a scan keeps going). */
  async function rosterNow(onlyRank: number | null): Promise<{ roster: Roster | null; updating: boolean; error?: string }> {
    const scanner = rosterFor(services);
    const run = scanner.load(onlyRank).catch(() => null);
    const waited = await Promise.race([run, new Promise<null>((res) => setTimeout(() => res(null), deps.scanWaitMs ?? 6000).unref())]);
    const roster = waited ?? scanner.cached(onlyRank);
    const key = onlyRank === null ? 'all' : String(onlyRank);
    return { roster, updating: scanner.isRunning(onlyRank), error: scanner.errors.get(key) };
  }

  function scanStatus(onlyRank: number | null, s: { roster: Roster | null; updating: boolean; error?: string }): Html {
    const key = onlyRank === null ? 'all' : String(onlyRank);
    const p = rosterFor(services).progress.get(key);
    if (s.error && !s.updating) return badge(`Couldn't read the group: ${s.error.slice(0, 80)}`, 'bad');
    if (s.updating) return html`<span class="muted">Checking the group${p?.total ? ` · ${p.done} of ${p.total} records read` : ''}…</span>`;
    if (!s.roster) return html`<span class="muted">Not checked yet</span>`;
    return html`<span class="muted">Checked ${ago(now() - s.roster.at)} · ${s.roster.checked} members${s.roster.capped ? ' (stopped at ELIGIBLE_MAX_PROFILES)' : ''}</span>`;
  }

  async function promotionsPage(r: Req): Promise<string> {
    if (!canSee(r, services.config.roblox.armyGroupId)) throw notYours();
    const tabParam = r.url.searchParams.get('tab');
    const tabs = PROMO_TABS.filter(([k]) => k !== 'settings' || has(r, 'points'));
    const tab: PromoTab = tabs.some(([k]) => k === tabParam) ? (tabParam as PromoTab) : 'queue';
    const group = services.config.roblox.armyGroupId;
    const roles = await services.groups.listRoles(group).catch(() => [] as GroupRole[]);
    const roleAt = (rank: number) => roles.find((x) => x.rank === rank);
    /** The ladder name for a rank: the group's role, unless it's missing or a Developer role. */
    const rankName = (rank: number) => {
      const role = roleAt(rank);
      return role && !NOT_OBTAINABLE.test(role.name) ? role.name : (RANK_NAMES[rank] ?? Object.values(RANKS).find((x) => x.nextRank === rank)?.next ?? `Rank ${rank}`);
    };
    let content: Html;
    let scanFor: number | null = null;
    let status: Html = html``;
    let refresh = false;
    const waiting = (await services.promotionRequests.list({ status: 'pending' })).length;

    if (tab === 'settings') {
      const st = services.serviceSettings;
      const cur = st.current;
      const num = (name: string, value: number, min: number, max: number) =>
        html`<input class="num" type="number" name="${name}" id="${name}" value="${value}" min="${min}" max="${max}" step="1" required>`;
      content = html`<form method="post" action="/promotions">${csrfField(r.session)}
        ${card(
          'How points are earned',
          html`<div class="table-wrap"><table><thead><tr><th>What</th><th>Points</th><th>Game default</th></tr></thead><tbody>
            ${POINT_FIELDS.map(
              (f) => html`<tr><td><label for="p_${f.key}">${f.label}</label><br><small class="muted">${f.hint}</small></td>
                <td>${num(`p_${f.key}`, POINTS[f.key], f.min ?? 0, f.max)}</td>
                <td class="muted">${DEFAULT_POINTS[f.key]}${POINTS[f.key] !== DEFAULT_POINTS[f.key] ? html` ${badge('changed', 'accent')}` : ''}</td></tr>`,
            )}</tbody></table></div>`,
          { flush: true },
        )}
        ${card(
          'Requirements for each rank',
          html`<div class="table-wrap"><table><thead><tr><th>From</th><th>To</th><th>Points needed</th><th>Trainings needed</th><th>Game default</th></tr></thead><tbody>
            ${LADDER.map((rank) => {
              const req = RANKS[rank]!;
              const def = DEFAULT_RANKS[rank]!;
              const changed = req.points !== def.points || req.trainings !== def.trainings;
              return html`<tr><td>${rankName(rank)}</td><td><b>${rankName(req.nextRank)}</b></td>
                <td>${num(`r_${rank}_points`, req.points, 0, 10_000_000)}</td><td>${num(`r_${rank}_trainings`, req.trainings, 0, 100_000)}</td>
                <td class="muted nowrap">${def.points} pts · ${def.trainings} trainings${changed ? html` ${badge('changed', 'accent')}` : ''}</td></tr>`;
            })}</tbody></table></div>`,
          { flush: true },
        )}
        <div class="btn-row"><button name="action" value="settings">Save and apply</button><button class="secondary" name="action" value="settings-reset">Reset to the game’s defaults</button>
        <span class="muted">${cur?.t ? `Last changed by ${cur.by ?? 'someone'}, ${ago(now() - cur.t)}.` : 'Using the game’s defaults.'}${st.lastError ? html` ${badge(`Couldn't read the saved settings: ${st.lastError.slice(0, 60)}`, 'bad')}` : ''}</span></div>
        <p class="hint">Points are worked out from each soldier’s record, so a change re-scores everyone straight away: in game (live servers within seconds), on /record and here. Officer ranks stay by selection.</p>
      </form>`;
    } else if (tab === 'requests') {
      const all = (await services.promotionRequests.list()).filter((x) => canSee(r, x.groupId));
      const pending = all.filter((x) => x.status === 'pending');
      const army = services.config.roblox.armyGroupId;
      const groupLabel = new Map((await groupViews()).map((g) => [g.groupId, g.name]));
      const decided = all.filter((x) => x.status !== 'pending').slice(0, 25);
      const who = await people(all.map((x) => x.userId));
      const budget = { n: 10 };
      const rows = await Promise.all(
        pending.map(async (q) => html`<tr><td>${who(q.userId)}</td>
          <td class="nowrap">${q.fromName} → <b>${q.toName}</b>${q.groupId !== army ? html`<br><small class="muted">${groupLabel.get(q.groupId) ?? q.groupId}</small>` : ''}</td>
          <td>${faceHtml(await face(q.byId, budget), q.byName)}</td>
          <td class="wrap">${q.reason}</td>
          <td class="nowrap">${ago(now() - q.createdAt)}</td>
          <td>${!has(r, 'rank.approve') ? '' : html`<form method="post" action="/promotions" class="inline-rank">${csrfField(r.session)}<input type="hidden" name="action" value="decide"><input type="hidden" name="id" value="${q.id}">
            <input name="note" maxlength="300" placeholder="Note (optional)" aria-label="Note">
            <button class="ok sm" name="decision" value="approve">Approve</button><button class="danger sm" name="decision" value="reject">Reject</button></form>`}</td></tr>`),
      );
      content = html`${card(
        null,
        pending.length
          ? html`<div class="table-wrap"><table><thead><tr><th>Member</th><th>Change</th><th>Asked by</th><th>Reason</th><th>Waiting</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`
          : empty('No requests waiting', 'Requests made on a member’s page, a group’s Members tab, or with /nominate in Discord show here.'),
        { flush: pending.length > 0 },
      )}
      ${
        decided.length
          ? card(
              'Recently decided',
              html`<div class="table-wrap"><table><thead><tr><th>Member</th><th>Change</th><th>Result</th><th>By</th><th>When</th></tr></thead><tbody>
              ${decided.map((q) => html`<tr><td>${who(q.userId)}</td><td class="nowrap">${q.fromName} → ${q.toName}</td><td>${q.status === 'approved' ? badge('Approved', 'ok') : badge('Rejected', 'bad')}${q.note ? html` <small class="muted">${q.note}</small>` : ''}</td><td>${q.decidedBy ?? ''}</td><td class="nowrap">${q.decidedAt ? ago(now() - q.decidedAt) : ''}</td></tr>`)}
              </tbody></table></div>`,
              { flush: true },
            )
          : ''
      }`;
    } else if (tab === 'history') {
      const list = (await services.promotionLog.list()).slice(0, 200);
      const who = await people(list.map((e) => e.userId));
      content = card(
        null,
        list.length
          ? html`<div class="table-wrap"><table><thead><tr><th>When</th><th>Member</th><th>Change</th><th>By</th><th>Reason</th></tr></thead><tbody>
            ${list.map(
              (e) => html`<tr><td class="nowrap" title="${utc(e.t)}">${ago(now() - e.t)}</td><td>${who(e.userId)}</td>
              <td class="nowrap">${e.from} → <b>${e.to}</b> ${e.toRank > e.fromRank ? badge('Promotion', 'ok') : badge('Rank change', 'warn')}</td>
              <td>${e.by}</td><td class="wrap">${e.reason ?? ''}</td></tr>`,
            )}</tbody></table></div>`
          : empty('No rank changes yet', 'Promotions made with /promote or on this dashboard are listed here.'),
        { flush: list.length > 0 },
      );
    } else if (tab === 'progress') {
      const want = Number(r.url.searchParams.get('rank'));
      const rank = LADDER.includes(want) ? want : LADDER[0]!;
      scanFor = rank;
      const s = await rosterNow(rank);
      status = scanStatus(rank, s);
      refresh = s.updating && !s.roster;
      const chips = html`<nav class="chips" aria-label="Rank">${LADDER.map((k) => html`<a href="/promotions?tab=progress&rank=${k}"${k === rank ? new Html(' aria-current="page"') : ''}>${rankName(k)}</a>`)}</nav>`;
      const req = RANKS[rank]!;
      const rows = (s.roster?.entries ?? []).slice().sort((a, b) => progressOf(b) - progressOf(a) || b.points - a.points);
      const pageNo = Math.max(1, Math.min(Math.ceil(rows.length / PAGE_SIZE) || 1, Number(r.url.searchParams.get('page')) || 1));
      const shown = rows.slice((pageNo - 1) * PAGE_SIZE, pageNo * PAGE_SIZE);
      const who = await people(shown.map((e) => e.userId));
      const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
      content = html`${chips}
      ${card(
        null,
        html`<div class="card-head pad"><h2>${rankName(rank)} → ${rankName(req.nextRank)}</h2><span class="muted">Needs ${req.points} points and ${req.trainings} trainings</span></div>
        ${
          shown.length
            ? html`<div class="table-wrap"><table><thead><tr><th>Member</th><th>Points</th><th>Trainings</th><th>Status</th><th></th></tr></thead><tbody>
              ${shown.map(
                (e) => html`<tr><td>${who(e.userId)}</td><td>${bar(e.points, req.points)}</td><td>${bar(e.trainings, req.trainings)}</td>
                <td class="nowrap">${!e.hasProfile ? badge('No record', 'muted') : e.eligible ? badge('Ready', 'ok') : html`<span class="muted">${Math.round(progressOf(e) * 100)}%</span>`}</td>
                <td class="nowrap right"><a class="btn sm secondary" href="/members/${e.userId}">Open</a></td></tr>`,
              )}</tbody></table></div>
              ${pages > 1 ? html`<div class="pager"><span class="muted">${rows.length} members · page ${pageNo} of ${pages}</span><span class="btn-row">${pageNo > 1 ? html`<a class="btn sm secondary" href="/promotions?tab=progress&rank=${rank}&page=${pageNo - 1}">Previous</a>` : ''}${pageNo < pages ? html`<a class="btn sm secondary" href="/promotions?tab=progress&rank=${rank}&page=${pageNo + 1}">Next</a>` : ''}</span></div>` : ''}`
            : s.roster
              ? empty('Nobody at this rank', 'Nobody in the army group holds this rank right now.')
              : empty('Checking the group…', 'This page refreshes by itself.')
        }`,
        { flush: true },
      )}`;
    } else {
      const s = await rosterNow(null);
      status = scanStatus(null, s);
      refresh = s.updating && !s.roster;
      const manageArmy = (await canManageGroup(r, group)) || canRequest(r, group);
      const ready = (s.roster?.entries ?? []).filter((e) => e.eligible && e.next).sort((a, b) => a.rank - b.rank || b.points - a.points);
      const who = await people(ready.map((e) => e.userId));
      const links = await services.links.all();
      const linkOf = new Map(links.map((l) => [l.robloxId, l]));
      const budget = { n: 10 };
      const rows = await Promise.all(
        ready.map(async (e) => {
          const to = nextRole(roles, e.rank);
          const l = linkOf.get(e.userId);
          return html`<tr><td class="pick">${to && has(r, 'rank.bulk') ? html`<input type="checkbox" name="pick_${e.userId}" value="${e.roleId}:${to.id}" aria-label="Pick ${e.userId}">` : ''}</td><td>${who(e.userId)}</td>
            <td class="nowrap">${e.roleName} → <b>${to?.name ?? e.next!.next}</b></td>
            <td class="nowrap">${e.points} <small class="muted">/ ${e.next!.points}</small></td>
            <td class="nowrap">${e.trainings} <small class="muted">/ ${e.next!.trainings}</small></td>
            <td>${l ? faceHtml(await face(l.discordId, budget)) : badge('Not linked', 'muted')}</td>
            <td class="nowrap right">${to && manageArmy ? html`<a class="btn sm secondary" href="/members/${e.userId}?promote=${to.id}">Review & promote</a>` : html`<a class="btn sm ghost" href="/members/${e.userId}">Open</a>`}</td></tr>`;
        }),
      );
      content = card(
        null,
        ready.length
          ? html`<form method="post" action="/promotions">${csrfField(r.session)}<input type="hidden" name="action" value="bulk">
            <div class="table-wrap"><table><thead><tr><th class="pick"></th><th>Member</th><th>Promotion</th><th>Points</th><th>Trainings</th><th>Discord</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>
            ${has(r, 'rank.bulk') ? html`<div class="pager"><span class="muted">${ready.length} ready · tick people, then promote them all at once (up to ${BULK_MAX}).</span><span class="btn-row"><input name="reason" maxlength="200" placeholder="Reason (optional)" aria-label="Reason" class="bulk-reason"><button>Promote ticked</button></span></div>` : ''}</form>`
          : s.roster
            ? empty('Nobody is ready right now', 'Members show up here once they have the points and trainings for their next rank.')
            : empty('Checking the group…', 'Reading everyone’s service record. This page refreshes by itself.'),
        { flush: ready.length > 0 },
      );
    }

    return page(r, {
      title: 'Promotions',
      nav: 'promotions',
      refreshSec: refresh ? 5 : undefined,
      body: html`${pageHead(
        'Promotions',
        html`Points-ladder ranks in the army group. Officer ranks are by selection: change those from a member’s page. ${tab === 'history' || tab === 'requests' || tab === 'settings' ? '' : status}`,
        html`<form method="get" action="/members" class="search-inline"><input name="q" placeholder="Roblox name or ID" aria-label="Find a member" required><button class="secondary">Find</button></form>
        ${tab === 'history' || tab === 'requests' || tab === 'settings' ? '' : html`<form method="post" action="/promotions">${csrfField(r.session)}<input type="hidden" name="action" value="refresh"><input type="hidden" name="back" value="${r.url.pathname + r.url.search}"><input type="hidden" name="rank" value="${scanFor ?? ''}"><button class="secondary">Check again</button></form>`}`,
      )}
      <nav class="tabs" aria-label="Promotions">${tabs.map(([k, label]) => html`<a href="/promotions?tab=${k}"${k === tab ? new Html(' aria-current="page"') : ''}>${label}${k === 'requests' && waiting ? html` <span class="count">${waiting}</span>` : ''}</a>`)}</nav>
      ${content}`,
    });
  }

  async function promotionsAction(r: Req): Promise<Redirect> {
    if (!canSee(r, services.config.roblox.armyGroupId)) throw notYours();
    const by = r.session.user!;
    const byName = by.globalName ?? by.username;
    if (r.form.action === 'settings' || r.form.action === 'settings-reset') {
      let next: ServiceSettings = { v: 1 };
      if (r.form.action === 'settings') {
        const points: Record<string, number> = {};
        for (const f of POINT_FIELDS) {
          const v = Number(r.form[`p_${f.key}`]);
          if (!Number.isInteger(v) || v < (f.min ?? 0) || v > f.max) throw new UserFacingError(`${f.label}: use a whole number from ${f.min ?? 0} to ${f.max}.`);
          if (v !== DEFAULT_POINTS[f.key]) points[f.key] = v;
        }
        const ranks: Record<string, { points: number; trainings: number }> = {};
        for (const rank of LADDER) {
          const p = Number(r.form[`r_${rank}_points`]);
          const t = Number(r.form[`r_${rank}_trainings`]);
          if (!Number.isInteger(p) || p < 0 || !Number.isInteger(t) || t < 0) throw new UserFacingError(`Rank ${rank}: points and trainings are whole numbers, 0 or more.`);
          const def = DEFAULT_RANKS[rank]!;
          if (p !== def.points || t !== def.trainings) ranks[String(rank)] = { points: p, trainings: t };
        }
        next = { v: 1, points, ranks };
      }
      await services.serviceSettings.save(next, byName);
      rosterFor(services).forget();
      await audit(r, r.form.action === 'settings' ? 'Point settings changed' : 'Point settings reset', JSON.stringify({ points: next.points ?? {}, ranks: next.ranks ?? {} }).slice(0, 900));
      flash(r.session, 'ok', r.form.action === 'settings' ? 'Saved. Live game servers use the new values within seconds.' : 'Back to the game’s defaults.');
      return new Redirect('/promotions?tab=settings');
    }
    if (r.form.action === 'decide') {
      const approve = r.form.decision === 'approve';
      const target = await services.promotionRequests.get(r.form.id ?? '');
      if (target && !canSee(r, target.groupId)) throw notYours();
      const q = await decideRequest(services, deps.client(), r.form.id ?? '', { approve, byName, byDiscordId: by.id, tier: isOwner(r) ? Tier.Owner : Tier.Administrator, robloxId: r.access!.robloxId, note: r.form.note, dashboard: true });
      flash(r.session, 'ok', approve ? `Approved: ${q.userName} is now ${q.toName}.` : `Rejected. ${q.byName} has been told.`);
      return new Redirect('/promotions?tab=requests');
    }
    if (r.form.action === 'bulk') {
      const picks = Object.entries(r.form)
        .filter(([k]) => /^pick_\d{1,19}$/.test(k))
        .map(([k, v]) => ({ userId: Number(k.slice(5)), from: Number(v.split(':')[0]), to: Number(v.split(':')[1]) }))
        .filter((x) => x.from > 0 && x.to > 0);
      if (!picks.length) throw new UserFacingError('Tick at least one person.');
      if (picks.length > BULK_MAX) throw new UserFacingError(`At most ${BULK_MAX} at once.`);
      const results = await promoteMany(picks, {
        actor: actorOf(r),
        audit: { actorId: by.id, actorName: `${byName} (dashboard)` },
        reason: r.form.reason,
        client: deps.client(),
      });
      flash(r.session, results.failed.length ? 'bad' : 'ok', describeBulk(results));
      return new Redirect('/promotions');
    }
    if (r.form.action !== 'refresh') throw new UserFacingError('Unknown action.');
    const rank = Number(r.form.rank);
    rosterFor(services)
      .load(LADDER.includes(rank) ? rank : null, { force: true })
      .catch((err) => services.logger.warn({ err }, 'roster scan failed'));
    flash(r.session, 'ok', 'Checking the group again. It takes a moment for a big group.');
    const back = r.form.back ?? '/promotions';
    return new Redirect(back.startsWith('/promotions') ? back : '/promotions');
  }

  // ---------- members ----------

  async function membersPage(r: Req): Promise<string | Redirect> {
    const q = (r.url.searchParams.get('q') ?? '').trim().slice(0, 100);
    let notFound = false;
    if (q) {
      const u = await services.users.resolve(q).catch(() => null);
      if (u) return new Redirect(`/members/${u.id}`);
      notFound = true;
    }
    const recent = (await services.promotionLog.list()).filter((e) => canSee(r, e.groupId)).slice(0, 8);
    const who = await people(recent.map((e) => e.userId));
    return page(r, {
      title: 'Members',
      nav: 'members',
      body: html`${pageHead('Members', 'Look up anyone by their Roblox name or ID to see their rank, progress, medals and record.')}
      ${card(
        null,
        html`<form method="get" action="/members" class="row"><div class="field grow"><label for="q">Roblox name, ID or profile link</label><span class="input-ic">${icon('search')}<input id="q" name="q" value="${q}" required autofocus></span></div><button>Find</button></form>
        ${notFound ? html`<p class="flash bad">No Roblox user called “${q}”.</p>` : ''}`,
      )}
      ${card(
        'Recently promoted',
        recent.length
          ? html`<ul class="list">${recent.map((e) => html`<li><span class="grow">${who(e.userId, `${e.from} → ${e.to}`)}</span><span class="muted nowrap">${ago(now() - e.t)}</span></li>`)}</ul>`
          : empty('Nothing yet', 'Rank changes made through the bot show here.'),
        { action: html`<a href="/promotions?tab=history">History</a>` },
      )}`,
    });
  }

  const PUNISH = new Set(['kick', 'ban', 'unban', 'warn', 'jail', 'unjail', 'mute', 'unmute', 'release', 'arrest', 'pban', 'tban']);

  async function memberPage(r: Req, id: number): Promise<string> {
    const user = await services.users.getById(id);
    if (!user) throw new UserFacingError('There is no Roblox user with that ID.');
    if (r.access?.scope) {
      const theirs = await services.groups.userRanks(id).catch(() => []);
      if (!theirs.some((g) => g.rank > 0 && canSee(r, g.groupId))) throw new Forbidden('They aren’t in any of your groups.');
    }
    const armyVisible = canSee(r, services.config.roblox.armyGroupId);
    const group = services.config.roblox.armyGroupId;
    const [rank, roles, profile, ban, link, heads, history, log, staff] = await Promise.all([
      services.groups.rankIn(group, id).catch(() => null),
      services.groups.listRoles(group).catch(() => [] as GroupRole[]),
      services.profiles.get(id).catch(() => null),
      services.global.ban(id).catch(() => null),
      services.links.findByRoblox(id),
      services.users.headshots([id]),
      services.promotionLog.list(id),
      services.adminLog.list(),
      services.global.staff().catch(() => ({}) as Record<string, { tier?: number }>),
    ]);
    const d = profile?.data;
    const nowSec = now() / 1000;
    const st = d && rank ? standing(d, rank.rank) : null;
    const to = rank ? nextRole(roles, rank.rank) : undefined;
    const want = Number(r.url.searchParams.get('promote'));
    const proposed = assignable(roles).find((x) => x.id === want);
    const staffTier = staff[String(id)]?.tier;
    const banned = ban && (ban.untilT === 0 || ban.untilT > nowSec);
    const lower = user.name.toLowerCase();
    const nameRe = new RegExp(`(^|[^A-Za-z0-9_])${user.name.replace(/[^A-Za-z0-9_]/g, '')}([^A-Za-z0-9_]|$)`, 'i');
    const mentions = log.filter((e) => e.by.toLowerCase() !== lower && nameRe.test(e.text)).slice(0, 40);
    const ran = log.filter((e) => e.by.toLowerCase() === lower).length;
    const discord = link ? await face(link.discordId) : null;
    const date = (sec?: number) => (sec ? new Date(sec * 1000).toISOString().slice(0, 10) : '–');
    const leaveNow = (await services.leave.onLeave(now())).get(id);

    // header
    const head = html`<header class="page-head member-head">
      <div class="server-top">${heads.get(id) ? html`<img class="member-img" src="${heads.get(id)}" alt="" width="72" height="72">` : html`<span class="server-ph">${initials(user.name)}</span>`}
        <div><h1>${user.name}</h1><p class="sub">${user.displayName !== user.name ? html`${user.displayName} · ` : ''}${rank?.rank ? html`<b>${rank.roleName}</b> (rank ${rank.rank})` : 'Not in the army group'}
        ${staffTier ? html` · ${badge(`Staff ${staffTier} · ${TIER_NAMES[staffTier as StaffTier] ?? ''}`, 'info')}` : ''}${banned ? html` · ${badge(ban!.untilT === 0 ? 'Banned for good' : 'Banned', 'bad')}` : ''}${d && d.mp.jailLeft > 0 ? html` · ${badge('In jail', 'warn')}` : ''}${leaveNow ? html` · ${badge(`On leave until ${leaveSpan({ from: leaveNow.to, to: leaveNow.to })}`, 'info')}` : ''}</p>
        <p class="sub"><a href="${profileUrl(id)}" target="_blank" rel="noreferrer noopener">Roblox profile</a> · ID <code>${id}</code>${discord ? html` · Discord: <b>${discord.name}</b>` : ' · Discord: not linked'}${ran ? html` · <a href="/game-log?who=${encodeURIComponent(user.name)}">${ran} staff commands run</a>` : ''}</p></div>
      </div></header>`;

    // promotion
    const options = assignable(roles).map((x) => ({ value: String(x.id), label: `${x.rank} · ${x.name}` }));
    const pick = proposed ?? to;
    const direct = await canManageGroup(r, group);
    const asking = !direct && canRequest(r, group);
    const promoForm = !direct && !asking
      ? ''
      : rank?.rank
      ? html`<form method="post" action="/members/${id}" class="row">${csrfField(r.session)}<input type="hidden" name="action" value="rank"><input type="hidden" name="expectRoleId" value="${rank.roleId}">
          ${field('New rank', 'roleId', select('roleId', options, pick ? String(pick.id) : undefined, { none: null }))}
          ${field(asking ? 'Reason (the approver sees it)' : 'Reason (for the audit log)', 'reason', html`<input id="reason" name="reason" maxlength="200" placeholder="${asking ? 'Why they should get it' : 'Optional'}">`)}
          <button>${asking ? (proposed ? `Request ${proposed.name}` : 'Request rank change') : proposed ? `Promote to ${proposed.name}` : 'Change rank'}</button></form>
          ${asking ? html`<p class="hint">An approver decides on the Promotions page (Requests tab).</p>` : ''}`
      : html`<p class="muted">They need to join the army group before they can be given a rank.</p>`;
    const promo = card(
      'Promotion',
      html`${
        proposed && rank?.rank
          ? html`<div class="flash ok confirm">Promote <b>${user.name}</b> from <b>${rank.roleName}</b> to <b>${proposed.name}</b>? Check their record below, then confirm.</div>`
          : ''
      }
      ${
        st?.next
          ? html`<div class="progress-grid">
              <div><span class="label">Next on the ladder</span><b>${st.next.next}</b> ${st.eligible ? badge('Ready', 'ok') : badge(`${Math.round(progressOf({ points: st.points, trainings: st.next.haveTrainings, next: st.next }) * 100)}%`, 'muted')}</div>
              <div><span class="label">Points</span>${bar(st.points, st.next.points)}</div>
              <div><span class="label">Trainings</span>${bar(st.next.haveTrainings, st.next.trainings)}</div>
            </div>`
          : html`<p class="muted">${rank?.rank ? 'Past the points ladder: officer ranks are by selection.' : ''}${!d ? ' No service record yet.' : ''}</p>`
      }
      ${promoForm}
      ${history.length ? html`<h3 class="sub-h">Rank changes through the bot</h3><ul class="list compact">${history.slice(0, 10).map((e) => html`<li><span class="grow">${e.from} → <b>${e.to}</b>${e.reason ? html` <small class="muted">· ${e.reason}</small>` : ''}</span><span class="muted nowrap">${e.by} · ${date(e.t / 1000)}</span></li>`)}</ul>` : ''}`,
    );

    const divisionsCard = await memberGroupsCard(r, id);
    const promoShown = armyVisible ? promo : '';
    if (!d) {
      return page(r, { title: user.name, nav: 'members', body: html`${head}${promoShown}${divisionsCard}${card('Service record', empty('No service record', 'They have never played Hong Kong 1941, or their record could not be read.'))}` });
    }

    const { pts, stats, medalsCard, pointsCard, serviceCard, trainingCard, adjustCard } = await recordCards(id, d, true);
    void pts;
    const arrests = d.mp.arrests.slice(0, 15);
    const discipline = card(
      'Discipline',
      html`<dl class="meta">
        <dt>Ban</dt><dd>${ban ? html`${banned ? badge(ban.untilT === 0 ? 'Permanent' : `Until ${utc(ban.untilT * 1000)}`, 'bad') : html`<span class="muted">Expired ${utc(ban.untilT * 1000)}</span>`} ${ban.reason ?? ''}${ban.by ? html` <small class="muted">by ${ban.by}</small>` : ''}` : html`<span class="muted">None</span>`}</dd>
        <dt>Jail</dt><dd>${d.mp.jailLeft > 0 ? html`${badge(`${Math.ceil(d.mp.jailLeft / 60)} min left`, 'warn')} ${d.mp.jailCharges} <small class="muted">by ${d.mp.jailBy}</small>` : html`<span class="muted">Not in jail</span>`}</dd>
        <dt>Arrests</dt><dd>${d.mp.arrests.length}${d.mp.arrests.length ? html` · <a href="/military-police?who=${id}">in the MP log</a>` : ''}</dd>
      </dl>
      ${
        arrests.length
          ? html`<h3 class="sub-h">Arrest record</h3><div class="table-wrap"><table><thead><tr><th>When</th><th>Charges</th><th>Time</th><th>By</th></tr></thead><tbody>
            ${arrests.map((a) => html`<tr><td class="nowrap">${date(a.t)}</td><td class="wrap">${(a.charges ?? []).join(', ') || '–'}${a.notes ? html`<br><small class="muted">${a.notes}</small>` : ''}</td><td class="nowrap">${a.minutes ? `${a.minutes} min` : ''}</td><td>${a.by ?? ''}</td></tr>`)}
            </tbody></table></div>`
          : ''
      }
      ${
        mentions.length
          ? html`<h3 class="sub-h">Staff commands naming them</h3><ul class="list compact">${mentions.map(
              (e) => html`<li><span class="grow">${badge(commandOf(e), PUNISH.has(commandOf(e)) ? 'bad' : 'muted')} <span class="cmd">${e.text}</span></span><span class="muted nowrap">${e.by} · ${ago(now() - e.t * 1000)}</span></li>`,
            )}</ul>`
          : html`<p class="muted">No staff commands in the game log name them.</p>`
      }`,
    );

    return page(r, {
      title: user.name,
      nav: 'members',
      body: html`${head}${stats}
      <div class="grid-2">
        <div class="stack">${promoShown}${divisionsCard}${discipline}${trainingCard}</div>
        <div class="stack">${medalsCard}${pointsCard}${serviceCard}${adjustCard}</div>
      </div>`,
    });
  }

  /** The parts of a service record both the member page and "My service record" show. */
  async function recordCards(id: number, d: NonNullable<Awaited<ReturnType<typeof services.profiles.get>>>['data'], links: boolean) {
    const date = (sec?: number) => (sec ? new Date(sec * 1000).toISOString().slice(0, 10) : '–');
    const pts = computePoints(d);
    const actv = await services.activity.person(id);
    const s = d.service;
    const medals = Object.entries(d.medals.a).map(([mid, a]) => ({ m: MEDAL_BY_ID.get(mid), mid, a })).sort((x, y) => (x.m ? 0 : 1) - (y.m ? 0 : 1));
    const quals = Object.entries(d.medals.q).map(([cid, q]) => ({ c: CERT_BY_ID.get(cid), cid, q }));

    const stats = html`<div class="stats">
      <div class="stat"><span class="stat-n">${pts.total}</span><span class="stat-l">points</span></div>
      ${links ? html`<a class="stat" href="/trainings?member=${id}"><span class="stat-n">${d.training.attended}</span><span class="stat-l">trainings</span></a>` : html`<div class="stat"><span class="stat-n">${d.training.attended}</span><span class="stat-l">trainings</span></div>`}
      <div class="stat"><span class="stat-n">${hours(s.deployedTime)}</span><span class="stat-l">in the field</span></div>
      <div class="stat"><span class="stat-n">${hours(s.playtime)}</span><span class="stat-l">played</span></div>
      <div class="stat"><span class="stat-n">${Object.keys(d.medals.a).length}</span><span class="stat-l">medals</span></div>
    </div>`;

    const medalsCard = card(
      'Medals and qualifications',
      medals.length || quals.length
        ? html`${medals.length ? html`<ul class="list compact">${medals.map((x) => html`<li><span class="grow"><b>${x.m?.name ?? x.mid}</b>${(x.a.n ?? 1) > 1 ? html` <small class="muted">×${x.a.n}</small>` : ''}${x.a.c ? html`<br><small class="muted">${x.a.c}</small>` : ''}</span><span class="muted nowrap">${x.a.by ?? ''} · ${date(x.a.t)}</span></li>`)}</ul>` : ''}
          ${quals.length ? html`<p class="tags">${quals.map((x) => badge(x.c?.stripes ? `${Math.max(1, Math.min(MAX_STRIPES, x.q.n ?? 1))} service stripe${(x.q.n ?? 1) === 1 ? '' : 's'}` : (x.c?.name ?? x.cid), 'accent'))}</p>` : ''}`
        : empty('None yet'),
    );

    const pointsCard = card(
      'Points breakdown',
      html`<table class="kv"><tbody>${pts.parts.filter(([, n]) => n !== 0).map(([label, n]) => html`<tr><td>${label}</td><td class="right">${n}</td></tr>`)}<tr class="total"><td>Total</td><td class="right">${pts.total}</td></tr></tbody></table>`,
    );

    const serviceCard = card(
      'Service',
      html`<dl class="meta">
        <dt>First joined</dt><dd>${date(s.firstJoin)}</dd><dt>Last seen</dt><dd>${s.lastJoin ? ago(now() - s.lastJoin * 1000) : '–'}</dd>
        <dt>Joins</dt><dd>${s.joins}</dd><dt>Deployments</dt><dd>${s.deployments}</dd>
        <dt>Kills</dt><dd>${s.kills} players · ${s.aiKills} AI</dd><dt>Deaths</dt><dd>${s.deaths}</dd>
        <dt>Captures</dt><dd>${s.captures}</dd><dt>Events</dt><dd>${s.events}</dd>
        <dt>Trainings</dt><dd>${d.training.attended} attended · ${d.training.passed} passed · ${d.training.failed} failed · ${d.training.hosted} hosted</dd>
        <dt>Arrests made</dt><dd>${d.mp.made}</dd>
        ${actv.row ? html`<dt>Recently</dt><dd>${actv.week !== undefined ? `${hours(actv.week)} played this week` : 'Weekly time fills in after a week of daily checks'}${actv.month !== undefined ? ` · ${hours(actv.month)} this month` : ''} · ${actv.row.trainings30} trainings in 30 days ${badge(({ active: 'Active', quiet: 'Quiet', inactive: 'Inactive', none: 'No record' } as const)[statusOf(actv.row, now())], ({ active: 'ok', quiet: 'warn', inactive: 'bad', none: 'muted' } as const)[statusOf(actv.row, now())])}</dd>` : ''}
      </dl>`,
    );

    const trainings = d.training.history.slice(0, 10);
    const trainingCard = card(
      'Recent trainings',
      trainings.length
        ? html`<ul class="list compact">${trainings.map((t) => html`<li><span class="grow">${String(t.title ?? 'Training')}${t.result ? html` ${badge(String(t.result), /pass/i.test(String(t.result)) ? 'ok' : /fail/i.test(String(t.result)) ? 'bad' : 'muted')}` : ''}</span><span class="muted nowrap">${t.host ? `${String(t.host)} · ` : ''}${date(t.t)}</span></li>`)}</ul>`
        : empty('No trainings on record'),
    );

    const adjust = s.log.slice(0, 10);
    const adjustCard = adjust.length
      ? card(
          'Points awarded by staff',
          html`<ul class="list compact">${adjust.map((e) => html`<li><span class="grow"><b>${(e.n ?? 0) > 0 ? `+${e.n}` : e.n}</b> ${e.reason ? html`<span class="muted">${e.reason}</span>` : ''}</span><span class="muted nowrap">${e.by ?? ''} · ${date(e.t)}</span></li>`)}</ul>`,
        )
      : '';

    return { pts, stats, medalsCard, pointsCard, serviceCard, trainingCard, adjustCard };
  }

  /** Their rank in each division, with a form to change it. Empty when there are no divisions. */
  async function memberGroupsCard(r: Req, id: number): Promise<Html | ''> {
    const army = services.config.roblox.armyGroupId;
    if (!(await services.divisions.list()).some((e) => e.groupId !== army)) return '';
    const views = (await groupViews()).filter((g) => g.groupId !== army && canSee(r, g.groupId));
    if (!views.length) return '';
    const theirs = await services.groups.userRanks(id).catch(() => []);
    const manage = new Map(await Promise.all(views.map(async (g) => [g.groupId, (await canManageGroup(r, g.groupId)) || canRequest(r, g.groupId)] as const)));
    const rows = await Promise.all(
      views.map(async (g) => {
        const mine = theirs.find((x) => x.groupId === g.groupId);
        const roles = assignable(await services.groups.listRoles(g.groupId).catch(() => [] as GroupRole[]));
        return html`<li><span class="grow"><a class="strong" href="/groups/${g.groupId}">${g.name}</a><br><small class="muted">${mine?.rank ? `${mine.roleName} (rank ${mine.rank})` : 'Not a member'}</small></span>
          ${
            mine?.rank && roles.length && manage.get(g.groupId)
              ? html`<form method="post" action="/groups/${g.groupId}" class="inline-rank">${csrfField(r.session)}<input type="hidden" name="action" value="rank"><input type="hidden" name="userId" value="${id}"><input type="hidden" name="expectRoleId" value="${mine.roleId}"><input type="hidden" name="back" value="/members/${id}">
                ${select('roleId', roles.map((x) => ({ value: String(x.id), label: `${x.rank} · ${x.name}` })), String(mine.roleId), { none: null, id: `g${g.groupId}` })}<button class="secondary sm">Set</button></form>`
              : ''
          }</li>`;
      }),
    );
    return card('Divisions', html`<ul class="list">${rows}</ul>`);
  }

  async function memberAction(r: Req, id: number): Promise<void> {
    if (r.form.action !== 'rank') throw new UserFacingError('Unknown action.');
    const army = services.config.roblox.armyGroupId;
    if (!canSee(r, army)) throw notYours();
    if (!(await canManageGroup(r, army))) {
      if (!canRequest(r, army)) await needManage(r, army);
      const q = await requestRank(r, { groupId: army, userId: id, roleId: Number(r.form.roleId), expectRoleId: r.form.expectRoleId ? Number(r.form.expectRoleId) : undefined, reason: r.form.reason });
      flash(r.session, 'ok', `Requested: ${q.userName} ${q.fromName} → ${q.toName}. An approver decides on Promotions → Requests.`);
      return;
    }
    const by = r.session.user!;
    const change = await changeRank(services, {
      client: deps.client(),
      userId: id,
      roleId: Number(r.form.roleId),
      expectRoleId: r.form.expectRoleId ? Number(r.form.expectRoleId) : undefined,
      actor: actorOf(r),
      audit: { actorId: by.id, actorName: `${by.globalName ?? by.username} (dashboard)` },
      reason: r.form.reason,
    });
    flash(r.session, 'ok', `${change.user?.name ?? id} is now ${change.to.name} (was ${change.from.roleName}). ${discordNote(change)} In game it shows after they rejoin.`);
  }

  // ---------- groups (army + divisions) ----------

  interface GroupView {
    groupId: number;
    isArmy: boolean;
    /** the main Canadian group (OWNER_GROUP_ID) */
    isMain: boolean;
    entry: DivisionEntry | null;
    info: GroupInfo | null;
    name: string;
    icon?: string;
    error?: string;
  }

  const GROUP_TABS = [
    ['members', 'Members'],
    ['ranks', 'Ranks'],
    ['activity', 'Activity'],
    ['applications', 'Applications'],
    ['settings', 'Settings'],
  ] as const;
  type GroupTab = (typeof GROUP_TABS)[number][0];
  const robloxGroupUrl = (id: number) => `https://www.roblox.com/groups/${id}`;
  const okInvite = (u: string) => /^https:\/\/(discord\.gg|(www\.)?discord\.com\/invite)\/[A-Za-z0-9-]{2,40}\/?$/.test(u);

  async function groupViews(only?: number): Promise<GroupView[]> {
    const army = services.config.roblox.armyGroupId;
    const stored = await services.divisions.list();
    const byId = new Map(stored.map((e) => [e.groupId, e]));
    const ids = (only ? [only] : [army, ...stored.map((e) => e.groupId).filter((id) => id !== army)]).filter((id) => id === army || byId.has(id));
    const [icons, infos] = await Promise.all([
      services.groups.icons(ids),
      Promise.all(ids.map((id) => services.groups.getGroup(id).then((info) => ({ info, error: undefined }), (err: unknown) => ({ info: null, error: err instanceof Error ? err.message : String(err) })))),
    ]);
    return ids.map((id, i) => {
      const entry = byId.get(id) ?? null;
      const { info, error } = infos[i]!;
      return { groupId: id, isArmy: id === army, isMain: id === services.config.roblox.ownerGroupId, entry, info, error, icon: icons.get(id), name: entry?.label || info?.name || (id === army ? 'Army group' : `Group ${id}`) };
    });
  }

  const groupKind = (g: GroupView) => (g.isMain ? 'Main group' : g.isArmy ? 'Army' : 'Division');
  const groupIcon = (g: GroupView, size = 44) => (g.icon ? html`<img src="${g.icon}" alt="" width="${size}" height="${size}">` : html`<span class="server-ph">${initials(g.name)}</span>`);

  function groupLinks(g: GroupView, admin = false): Html {
    const guild = g.entry?.guildId ? deps.client()?.guilds.cache.get(g.entry.guildId) : undefined;
    return html`<span class="btn-row">
      <a class="btn sm secondary" href="${robloxGroupUrl(g.groupId)}" target="_blank" rel="noreferrer noopener">Roblox group ${icon('external', 'ic sm')}</a>
      ${g.entry?.discordInvite ? html`<a class="btn sm secondary" href="${g.entry.discordInvite}" target="_blank" rel="noreferrer noopener">Discord invite ${icon('external', 'ic sm')}</a>` : ''}
      ${guild ? (admin ? html`<a class="btn sm ghost" href="/servers/${guild.id}">${guild.name}</a>` : html`<span class="muted">${guild.name}</span>`) : ''}
    </span>`;
  }

  async function groupsPage(r: Req): Promise<string> {
    const views = (await groupViews()).filter((g) => canSee(r, g.groupId));
    const admin = has(r, 'groups');
    const top = views.filter((g) => g.isMain || g.isArmy).sort((a, b) => Number(b.isMain) - Number(a.isMain));
    const divisions = views.filter((g) => !g.isMain && !g.isArmy).sort((a, b) => a.name.localeCompare(b.name));
    const total = (list: GroupView[]) => list.reduce((n, g) => n + (g.info?.memberCount ?? 0), 0);
    const outLinks = (g: GroupView) => {
      const guild = g.entry?.guildId ? deps.client()?.guilds.cache.get(g.entry.guildId) : undefined;
      return html`<span class="tile-links">
        <a href="${robloxGroupUrl(g.groupId)}" target="_blank" rel="noreferrer noopener">Roblox ${icon('external', 'ic sm')}</a>
        ${g.entry?.discordInvite ? html`<a href="${g.entry.discordInvite}" target="_blank" rel="noreferrer noopener">Discord ${icon('external', 'ic sm')}</a>` : ''}
        ${guild && admin ? html`<a href="/servers/${guild.id}">Server settings</a>` : ''}
      </span>`;
    };
    const feature = (g: GroupView) => html`<section class="card group-feature">
      <a class="group-feature-main" href="/groups/${g.groupId}">${groupIcon(g, 64)}
        <span><span class="group-name">${g.name}</span>
        <span class="group-meta">${badge(groupKind(g), 'accent')} ${g.info ? html`<b>${g.info.memberCount.toLocaleString('en-GB')}</b> members` : ''}</span>
        ${g.info?.description ? html`<span class="group-desc">${g.info.description.split('\n')[0]!.slice(0, 140)}</span>` : ''}</span></a>
      ${g.error ? html`<p class="flash bad">Couldn't read this group: ${g.error.slice(0, 120)}</p>` : ''}
      ${outLinks(g)}
    </section>`;
    const tile = (g: GroupView) => html`<section class="group-tile">
      <a class="group-tile-main" href="/groups/${g.groupId}">${groupIcon(g, 44)}
        <span><span class="group-name">${g.name}</span><span class="group-meta">${g.info ? `${g.info.memberCount.toLocaleString('en-GB')} members` : g.error ? 'Couldn’t read this group' : ''}</span></span>
        ${icon('arrow', 'ic tile-arrow')}</a>
      ${outLinks(g)}
    </section>`;
    return page(r, {
      title: 'Groups',
      nav: 'groups',
      body: html`${pageHead('Groups', 'The main group, the army and the divisions. Open one to see its members and ranks, change ranks, and find its Roblox group and Discord.')}
      <div class="group-features">${top.map(feature)}</div>
      <div class="section-head"><h2>Divisions</h2><span class="muted">${divisions.length} ${divisions.length === 1 ? 'division' : 'divisions'}${divisions.length ? ` · ${total(divisions).toLocaleString('en-GB')} members` : ''}</span></div>
      ${divisions.length ? html`<div class="group-tiles">${divisions.map(tile)}</div>` : card(null, empty('No divisions yet', admin ? 'Add one below with its Roblox group link.' : 'An admin can add them.'))}
      ${
        !admin
          ? ''
          : html`<details class="card add-group"${divisions.length ? '' : new Html(' open')}><summary>Add a division</summary>
        <form method="post" action="/groups" class="row">${csrfField(r.session)}<input type="hidden" name="action" value="add">
          ${field('Roblox group link or ID', 'group', html`<input id="group" name="group" required placeholder="https://www.roblox.com/groups/…">`)}
          ${field('Short name (optional)', 'label', html`<input id="label" name="label" maxlength="60" placeholder="e.g. Royal Rifles">`)}
          <button>Add group</button></form>
          <p class="hint">To change ranks in a division, the Roblox account that owns the bot’s Open Cloud key must be in that group with a rank allowed to manage lower ranks. The same key works for every group that account is in.</p></details>`
      }`,
    });
  }

  async function groupPage(r: Req, groupId: number): Promise<string> {
    const [g] = await groupViews(groupId);
    if (!g) throw new NotFound();
    if (!canSee(r, groupId)) throw notYours();
    const tabParam = r.url.searchParams.get('tab');
    const groupTabs = GROUP_TABS.filter(([k]) => k !== 'settings' || has(r, 'groups'));
    const tab: GroupTab = groupTabs.some(([k]) => k === tabParam) ? (tabParam as GroupTab) : 'members';
    const roles = await services.groups.listRoles(groupId).catch(() => [] as GroupRole[]);
    const roleName = (id: number) => roles.find((x) => x.id === id)?.name ?? `Role ${id}`;
    const give = assignable(roles);
    const changeHere = await canManageGroup(r, groupId);
    const manageHere = changeHere || canRequest(r, groupId);
    let content: Html;
    let refresh = false;

    if (tab === 'activity') {
      const act = await services.activity.group(groupId);
      const running = services.activity.isRunning(groupId);
      const statusWant = r.url.searchParams.get('status') ?? '';
      const STATUS: Record<ActivityStatus, [string, Tone]> = { active: ['Active', 'ok'], quiet: ['Quiet', 'warn'], inactive: ['Inactive', 'bad'], none: ['No record', 'muted'] };
      const away = await services.leave.onLeave(now());
      const withStatus = act.members.map((m) => ({ ...m, status: statusOf(m.row, now()), leave: away.get(m.userId) }));
      const counts = { active: 0, quiet: 0, inactive: 0, none: 0 } as Record<ActivityStatus, number>;
      for (const m of withStatus) counts[m.status]++;
      const order: Record<ActivityStatus, number> = { inactive: 0, quiet: 1, none: 2, active: 3 };
      const rows = withStatus
        .filter((m) => !statusWant || m.status === statusWant)
        .sort((a, b) => order[a.status] - order[b.status] || (a.row?.lastJoin ?? 0) - (b.row?.lastJoin ?? 0));
      const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
      const pageNo = Math.min(pages, Math.max(1, Number(r.url.searchParams.get('page')) || 1));
      const shown = rows.slice((pageNo - 1) * PAGE_SIZE, pageNo * PAGE_SIZE);
      const who = await people(shown.map((m) => m.userId));
      const hrs = (min?: number) => (min === undefined ? html`<span class="muted" title="Fills in once the bot has a week (or month) of daily checks">–</span>` : hours(min));
      const qs = (st: string, p?: number) => `/groups/${groupId}?tab=activity${st ? `&status=${st}` : ''}${p && p > 1 ? `&page=${p}` : ''}`;
      const chips = html`<nav class="chips" aria-label="Status"><a href="${qs('')}"${!statusWant ? new Html(' aria-current="page"') : ''}>Everyone <small>${act.members.length}</small></a>${(['inactive', 'quiet', 'active', 'none'] as const).map((k) => html`<a href="${qs(k)}"${statusWant === k ? new Html(' aria-current="page"') : ''}>${STATUS[k][0]} <small>${counts[k]}</small></a>`)}</nav>`;
      refresh = running && !act.checkedAt;
      const canReviewHere = manageHere || has(r, 'groups');
      if (canReviewHere && r.url.searchParams.has('review')) {
        content = await inactivityReview(r, groupId, withStatus, roles, changeHere || isOwner(r) || has(r, 'groups'));
      } else
      content = html`<div class="activity-head"><span class="muted">${running ? 'Checking everyone’s records now…' : act.checkedAt ? `Checked ${ago(now() - act.checkedAt)}. Checked again every day.` : 'Not checked yet.'} Active = played in the last ${ACTIVE_DAYS} days, quiet = in the last ${QUIET_DAYS}, inactive = longer.</span>
        <span class="btn-row">${canReviewHere && act.checkedAt ? html`<a class="btn secondary sm" href="/groups/${groupId}?tab=activity&review=1">Review inactive members</a>` : ''}
        ${changeHere || has(r, 'groups') ? html`<form method="post" action="/groups/${groupId}">${csrfField(r.session)}<input type="hidden" name="action" value="activity-check"><button class="secondary sm"${running ? new Html(' disabled') : ''}>Check now</button></form>` : ''}</span></div>
        ${chips}
        ${card(
          null,
          shown.length
            ? html`<div class="table-wrap"><table><thead><tr><th>Member</th><th>Rank</th><th>Last played</th><th>Played (7 days)</th><th>Played (30 days)</th><th>Trainings (30 days)</th><th>Status</th></tr></thead><tbody>
              ${shown.map(
                (m) => html`<tr><td>${who(m.userId)}</td><td class="nowrap">${roleName(m.roleId)}</td>
                  <td class="nowrap">${m.row?.lastJoin ? html`<span title="${utc(m.row.lastJoin * 1000)}">${ago(now() - m.row.lastJoin * 1000)}</span>` : html`<span class="muted">never</span>`}</td>
                  <td>${hrs(m.week)}</td><td>${hrs(m.month)}</td><td>${m.row?.hasProfile ? m.row.trainings30 : '–'}</td>
                  <td>${m.leave ? badge(`On leave to ${leaveSpan({ from: m.leave.to, to: m.leave.to })}`, 'info') : badge(STATUS[m.status][0], STATUS[m.status][1])}</td></tr>`,
              )}</tbody></table></div>
              ${pages > 1 ? html`<div class="pager"><span class="muted">${rows.length} members · page ${pageNo} of ${pages}</span><span class="btn-row">${pageNo > 1 ? html`<a class="btn sm secondary" href="${qs(statusWant, pageNo - 1)}">Previous</a>` : ''}${pageNo < pages ? html`<a class="btn sm secondary" href="${qs(statusWant, pageNo + 1)}">Next</a>` : ''}</span></div>` : ''}`
            : empty(act.checkedAt ? 'Nobody here' : 'Not checked yet', act.checkedAt ? 'Nobody matches this filter.' : running ? 'Reading everyone’s records. This page refreshes by itself.' : 'Press Check now, or wait for the daily check.'),
          { flush: shown.length > 0 },
        )}`;
    } else if (tab === 'applications') {
      const reviewer = await canReview(services, groupId, { tier: isOwner(r) || has(r, 'applications') ? Tier.Administrator : 0, robloxId: r.access?.robloxId });
      const set = g.entry?.applications;
      const all = await services.applications.list({ groupId });
      const pending = all.filter((a) => a.status === 'pending');
      const decided = all.filter((a) => a.status !== 'pending').slice(0, 20);
      const who = await people(all.map((a) => a.robloxId));
      const budget = { n: 10 };
      const cards = await Promise.all(
        pending.map(async (a) => html`<section class="card approval">
          <div class="approval-main">
            <div class="approval-top">${badge('Application', 'accent')}<span class="muted">${ago(now() - a.createdAt)}</span></div>
            <h3>${who(a.robloxId)}</h3>
            <dl class="answers">${a.answers.map((x) => html`<dt>${x.q}</dt><dd>${x.a || '—'}</dd>`)}</dl>
          </div>
          <div class="approval-side">
            <dl class="meta"><dt>Discord</dt><dd>${faceHtml(await face(a.discordId, budget))}</dd></dl>
            ${
              reviewer
                ? html`<form method="post" action="/groups/${groupId}" class="stack">${csrfField(r.session)}<input type="hidden" name="action" value="app-decide"><input type="hidden" name="id" value="${a.id}">
                  ${field('Note (sent to them)', `note-${a.id}`, html`<textarea id="note-${a.id}" name="note" rows="2" maxlength="300" placeholder="Optional"></textarea>`)}
                  <div class="btn-row"><button class="ok" name="decision" value="accept">Accept</button><button class="danger" name="decision" value="reject">Reject</button></div></form>`
                : html`<p class="muted">This division’s officers decide these.</p>`
            }
          </div></section>`),
      );
      // settings: officers who manage the group, and admins
      const manage = has(r, 'applications') || (await canManageGroup(r, groupId));
      const guildIds = new Set<string>([...(await myGuilds(r)).map((x) => x.id), ...(g.entry?.guildId ? [g.entry.guildId] : [])]);
      const chOptions: Option[] = [...guildIds].flatMap((gid) => {
        const guild = deps.client()?.guilds.cache.get(gid);
        return guild ? channelOptions(guild).map((o) => ({ value: o.value, label: `${guild.name} › ${o.label}` })) : [];
      });
      const settingsCard = manage
        ? card(
            'Application settings',
            html`<form method="post" action="/groups/${groupId}">${csrfField(r.session)}<input type="hidden" name="action" value="apps-settings">
              <label class="check"><input type="checkbox" name="open" value="1"${set?.open ? new Html(' checked') : ''}> Taking applications (/apply shows this division)</label>
              ${field('Questions (one per line, up to 5)', 'questions', html`<textarea id="questions" name="questions" rows="5" maxlength="600" placeholder="Why do you want to join?&#10;How active are you each week?&#10;What time zone are you in?">${(set?.questions ?? []).join('\n')}</textarea>`, 'Each up to 100 characters. They come up in a form in Discord.')}
              <div class="fields">
                ${field('Rank when accepted', 'startRoleId', select('startRoleId', give.map((x) => ({ value: String(x.id), label: `${x.rank} · ${x.name}` })), set?.startRoleId ? String(set.startRoleId) : undefined, { none: '— the group’s default rank —' }))}
                ${field('Review channel', 'channelId', select('channelId', chOptions, set?.channelId, { none: '— pick a channel —' }), 'Applications are posted here with Accept and Reject. Keep it officers-only.')}
              </div>
              <div class="btn-row"><button>Save</button></div></form>
              <p class="hint">Accepting lets them into the Roblox group (they must have pressed Join on it) and gives them the starting rank. The bot’s Roblox account needs permission to accept join requests and change ranks in this group.</p>`,
          )
        : '';
      content = html`${set?.open ? '' : html`<div class="flash">This division isn’t taking applications${manage ? ' yet. Turn it on below.' : '.'}</div>`}
        ${pending.length ? cards : card(null, empty('No applications waiting', set?.open ? 'New ones from /apply show up here and in the review channel.' : undefined))}
        ${
          decided.length
            ? card(
                'Recently decided',
                html`<div class="table-wrap"><table><thead><tr><th>Member</th><th>Result</th><th>By</th><th>When</th></tr></thead><tbody>
                ${decided.map((a) => html`<tr><td>${who(a.robloxId)}</td><td>${a.status === 'accepted' ? badge('Accepted', 'ok') : badge('Rejected', 'bad')}${a.note ? html` <small class="muted">${a.note}</small>` : ''}</td><td>${a.decidedBy ?? ''}</td><td class="nowrap">${a.decidedAt ? ago(now() - a.decidedAt) : ''}</td></tr>`)}
                </tbody></table></div>`,
                { flush: true },
              )
            : ''
        }
        ${settingsCard}`;
    } else if (tab === 'ranks') {
      content = card(
        null,
        roles.length
          ? html`<div class="table-wrap"><table><thead><tr><th>Rank</th><th>Name</th><th>Members</th><th></th></tr></thead><tbody>
            ${roles
              .filter((x) => x.rank > 0)
              .slice()
              .reverse()
              .map(
                (x) => html`<tr><td class="nowrap">${x.rank}</td><td><b>${x.name}</b></td><td>${x.memberCount?.toLocaleString('en-GB') ?? '–'}</td>
                <td class="right"><a class="btn sm secondary" href="/groups/${groupId}?tab=members&role=${x.id}">Members</a></td></tr>`,
              )}</tbody></table></div>`
          : empty('Couldn’t read the ranks', g.error ?? 'Check the bot’s Open Cloud key has Groups access.'),
        { flush: roles.length > 0 },
      );
    } else if (tab === 'settings') {
      const guilds = (await myGuilds(r)).map((x) => ({ value: x.id, label: x.name }));
      content = html`${card(
        'Settings',
        html`<form method="post" action="/groups/${groupId}">${csrfField(r.session)}<input type="hidden" name="action" value="settings"><div class="fields">
          ${field('Short name', 'label', html`<input id="label" name="label" maxlength="60" value="${g.entry?.label ?? ''}" placeholder="${g.info?.name ?? ''}">`, 'Leave empty to use the Roblox group’s name.')}
          ${field('Discord invite', 'discordInvite', html`<input id="discordInvite" name="discordInvite" maxlength="80" value="${g.entry?.discordInvite ?? ''}" placeholder="https://discord.gg/…">`, 'A link to this group’s Discord server.')}
          ${field('Discord server with the bot', 'guildId', select('guildId', guilds, g.entry?.guildId, { none: '— none —' }), 'If the bot is in this group’s server, pick it to link its settings page.')}
          ${field('Who can change ranks here', 'managerRank', select('managerRank', roles.filter((x) => x.rank > 0 && x.rank < 255).map((x) => ({ value: String(x.rank), label: `${x.name} (rank ${x.rank}) and up in this group` })), g.entry?.managerRank ? String(g.entry.managerRank) : undefined, { none: '— dashboard Admins only —' }), 'Dashboard Officers holding this rank in this group can change ranks here, only below their own.')}
        </div><div class="btn-row"><button>Save</button></div></form>`,
      )}
      ${
        g.isArmy
          ? ''
          : card(
              'Remove',
              html`<form method="post" action="/groups/${groupId}" class="row">${csrfField(r.session)}
                <label class="check"><input type="checkbox" name="confirm" value="1" required> Take this group off the dashboard (nothing changes on Roblox)</label>
                <button class="danger" name="action" value="remove">Remove</button></form>`,
            )
      }`;
    } else {
      const roleId = Number(r.url.searchParams.get('role')) || undefined;
      const after = (r.url.searchParams.get('after') ?? '').slice(0, 500) || undefined;
      let list: { members: GroupMember[]; nextPageToken?: string } = { members: [] };
      let error = '';
      try {
        list = await services.groups.listMembers(groupId, { roleId, pageToken: after, pageSize: 50 });
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
      const who = await people(list.members.map((m) => m.userId));
      const links = new Map((await services.links.all()).map((l) => [l.robloxId, l]));
      const budget = { n: 10 };
      const back = r.url.pathname + r.url.search;
      const rows = await Promise.all(
        list.members.map(async (m) => {
          const l = links.get(m.userId);
          return html`<tr><td>${who(m.userId)}</td><td class="nowrap"><b>${roleName(m.roleId)}</b></td>
            <td class="nowrap">${m.joinedAt ? new Date(m.joinedAt).toISOString().slice(0, 10) : '–'}</td>
            <td>${l ? faceHtml(await face(l.discordId, budget)) : badge('Not linked', 'muted')}</td>
            <td>${!manageHere ? '' : html`<form method="post" action="/groups/${groupId}" class="inline-rank">${csrfField(r.session)}<input type="hidden" name="action" value="rank"><input type="hidden" name="userId" value="${m.userId}"><input type="hidden" name="expectRoleId" value="${m.roleId}"><input type="hidden" name="back" value="${back}">
              ${select('roleId', give.map((x) => ({ value: String(x.id), label: `${x.rank} · ${x.name}` })), String(m.roleId), { none: null, id: `role-${m.userId}` })}<button class="secondary sm">${changeHere ? 'Set' : 'Request'}</button></form>`}</td></tr>`;
        }),
      );
      const qs = (p: Record<string, string | undefined>) => {
        const u = new URLSearchParams({ tab: 'members' });
        for (const [k, v] of Object.entries(p)) if (v) u.set(k, v);
        return `/groups/${groupId}?${u.toString()}`;
      };
      const chips = html`<nav class="chips" aria-label="Rank"><a href="${qs({})}"${!roleId ? new Html(' aria-current="page"') : ''}>Everyone</a>${roles
        .filter((x) => x.rank > 0)
        .slice()
        .reverse()
        .map((x) => html`<a href="${qs({ role: String(x.id) })}"${roleId === x.id ? new Html(' aria-current="page"') : ''}>${x.name}${x.memberCount !== undefined ? html` <small>${x.memberCount}</small>` : ''}</a>`)}</nav>`;
      content = html`${chips}${card(
        null,
        error
          ? empty('Couldn’t read the members', error.slice(0, 200))
          : list.members.length
            ? html`<div class="table-wrap"><table><thead><tr><th>Member</th><th>Rank</th><th>Joined</th><th>Discord</th><th>${changeHere ? 'Change rank' : manageHere ? 'Request a rank' : ''}</th></tr></thead><tbody>${rows}</tbody></table></div>
              <div class="pager"><span class="muted">${roleId ? `${roleName(roleId)} · ` : ''}${list.members.length} shown</span><span class="btn-row">${after ? html`<a class="btn sm secondary" href="${qs({ role: roleId ? String(roleId) : undefined })}">First page</a>` : ''}${list.nextPageToken ? html`<a class="btn sm secondary" href="${qs({ role: roleId ? String(roleId) : undefined, after: list.nextPageToken })}">Next page</a>` : ''}</span></div>`
            : empty('Nobody here', roleId ? 'Nobody holds this rank.' : 'This group has no members the bot can see.'),
        { flush: list.members.length > 0 },
      )}`;
    }

    return page(r, {
      title: g.name,
      nav: 'groups',
      refreshSec: refresh ? 5 : undefined,
      body: html`<header class="page-head"><div class="server-top">${groupIcon(g, 56)}<div><h1>${g.name}</h1>
        <p class="sub">${groupKind(g)}${g.info ? ` · ${g.info.memberCount.toLocaleString('en-GB')} members` : ''} · <a href="/groups">All groups</a>${g.isArmy ? html` · <a href="/promotions">Points-ladder promotions</a>` : ''}</p></div></div>
        <div class="actions">${groupLinks(g, has(r, 'discord'))}</div></header>
      ${g.error ? html`<div class="flash bad">Couldn't read this group from Roblox: ${g.error.slice(0, 160)}</div>` : ''}
      <p class="muted small-note">Rank changes here: ${g.entry?.managerRank ? `dashboard Officers with ${roles.find((x) => x.rank === g.entry!.managerRank)?.name ?? `rank ${g.entry.managerRank}`} or higher in this group, and Admins` : 'dashboard Admins only'}${manageHere ? ' · you can' : ''}.</p>
      <nav class="tabs" aria-label="Group">${groupTabs.map(([k, label]) => html`<a href="/groups/${groupId}?tab=${k}"${k === tab ? new Html(' aria-current="page"') : ''}>${label}</a>`)}</nav>
      ${content}`,
    });
  }

  /** Group forms. Returns where to go next. */
  async function groupsAction(r: Req): Promise<string> {
    const f = r.form;
    const by = r.session.user!;
    const byName = by.globalName ?? by.username;
    const army = services.config.roblox.armyGroupId;
    if (r.url.pathname === '/groups') {
      if (f.action !== 'add') throw new UserFacingError('Unknown action.');
      const m = /groups\/(\d{1,15})/.exec(f.group ?? '') ?? /^\s*(\d{1,15})\s*$/.exec(f.group ?? '');
      const groupId = m ? Number(m[1]) : 0;
      if (!groupId) throw new UserFacingError('Paste the group’s link (roblox.com/groups/…) or its ID.');
      if (groupId === army || (await services.divisions.get(groupId))) return `/groups/${groupId}`;
      const info = await services.groups.getGroup(groupId).catch(() => null);
      if (!info) throw new UserFacingError('Couldn’t read that group from Roblox. Check the ID, and that the bot’s key has Groups access.');
      await services.divisions.put({ groupId, label: (f.label ?? '').trim().slice(0, 60) || undefined, addedAt: now(), addedBy: byName });
      await audit(r, 'Division added', `${info.name} (${groupId})`);
      flash(r.session, 'ok', `Added ${info.name}.`);
      return `/groups/${groupId}`;
    }
    const groupId = Number(r.url.pathname.split('/')[2]);
    if (!canSee(r, groupId)) throw notYours();
    const entry = await services.divisions.get(groupId);
    if (groupId !== army && !entry) throw new NotFound();
    const base: DivisionEntry = entry ?? { groupId, addedAt: now(), addedBy: byName };
    if (f.action === 'rank') {
      const back = f.back ?? '';
      const backTo = back.startsWith(`/groups/${groupId}`) || /^\/members\/\d{1,19}$/.test(back) ? back : `/groups/${groupId}`;
      if (!(await canManageGroup(r, groupId))) {
        if (!canRequest(r, groupId)) await needManage(r, groupId);
        const q = await requestRank(r, { groupId, userId: Number(f.userId), roleId: Number(f.roleId), expectRoleId: f.expectRoleId ? Number(f.expectRoleId) : undefined, reason: f.reason });
        flash(r.session, 'ok', `Requested: ${q.userName} ${q.fromName} → ${q.toName}. An approver decides on Promotions → Requests.`);
        return backTo;
      }
      const change = await changeRank(services, {
      client: deps.client(),
        groupId,
        userId: Number(f.userId),
        roleId: Number(f.roleId),
        expectRoleId: f.expectRoleId ? Number(f.expectRoleId) : undefined,
        actor: actorOf(r),
        audit: { actorId: by.id, actorName: `${byName} (dashboard)` },
      });
      flash(r.session, 'ok', `${change.user?.name ?? f.userId} is now ${change.to.name} (was ${change.from.roleName}). ${discordNote(change)}`);
      return backTo;
    }
    if (f.action === 'inactive-review') return inactiveAction(r, groupId, byName);
    if (f.action === 'activity-check') {
      if (!(await canManageGroup(r, groupId)) && !has(r, 'groups')) throw new UserFacingError('Only officers who manage this group can start a check.');
      services.activity.refreshGroup(groupId).catch((err) => services.logger.warn({ err, groupId }, 'activity check failed'));
      flash(r.session, 'ok', 'Checking everyone’s records. It takes a moment for a big group.');
      return `/groups/${groupId}?tab=activity`;
    }
    if (f.action === 'app-decide') {
      const accept = f.decision === 'accept';
      const { app, detail } = await decideApplication(services, deps.client(), f.id ?? '', {
        accept,
        byName,
        byDiscordId: by.id,
        tier: isOwner(r) || has(r, 'applications') ? Tier.Administrator : 0,
        robloxId: r.access?.robloxId,
        note: f.note,
        dashboard: true,
      });
      flash(r.session, 'ok', accept ? `Accepted ${app.robloxName}. ${detail}`.trim() : `Rejected ${app.robloxName}. They have been told.`);
      return `/groups/${groupId}?tab=applications`;
    }
    if (f.action === 'apps-settings') {
      if (!has(r, 'applications')) await needManage(r, groupId);
      const questions = (f.questions ?? '')
        .split(/\r?\n/)
        .map((q) => q.trim())
        .filter(Boolean);
      if (questions.length > 5) throw new UserFacingError('At most 5 questions (a Discord form holds 5 boxes).');
      if (questions.some((q) => q.length > 100)) throw new UserFacingError('Keep each question to 100 characters.');
      const open = f.open === '1';
      const roles = assignable(await services.groups.listRoles(groupId).catch(() => [] as GroupRole[]));
      const startRoleId = roles.find((x) => String(x.id) === f.startRoleId)?.id;
      const channelId = f.channelId && /^\d{15,25}$/.test(f.channelId) ? f.channelId : undefined;
      if (channelId) {
        const ch = await client().channels.fetch(channelId).catch(() => null);
        const gid = ch && 'guildId' in ch ? ch.guildId : null;
        if (!ch?.isSendable() || !gid || (gid !== entry?.guildId && !(await canInGuild(r, gid, Tier.Administrator)))) throw new UserFacingError('Pick a review channel the bot can post in, in this group’s Discord server or one you manage.');
      }
      if (open && (!questions.length || !channelId)) throw new UserFacingError('To take applications, add at least one question and a review channel.');
      await services.divisions.put({ ...base, applications: { open, questions, startRoleId, channelId } });
      await audit(r, 'Application settings changed', `Group ${groupId}: ${open ? 'open' : 'closed'}, ${questions.length} questions, start role ${startRoleId ?? 'default'}, channel ${channelId ? `<#${channelId}>` : 'none'}`);
      flash(r.session, 'ok', open ? 'Saved. /apply shows this division now.' : 'Saved.');
      return `/groups/${groupId}?tab=applications`;
    }
    if (f.action === 'settings') {
      const invite = (f.discordInvite ?? '').trim();
      if (invite && !okInvite(invite)) throw new UserFacingError('The Discord invite should look like https://discord.gg/abc123.');
      const guildId = f.guildId && deps.client()?.guilds.cache.has(f.guildId) && (await canInGuild(r, f.guildId, Tier.Administrator)) ? f.guildId : entry?.guildId;
      const mr = Number(f.managerRank);
      const managerRank = Number.isInteger(mr) && mr >= 1 && mr <= 254 ? mr : undefined;
      await services.divisions.put({ ...base, label: (f.label ?? '').trim().slice(0, 60) || undefined, discordInvite: invite || undefined, guildId, managerRank });
      await audit(r, 'Group settings changed', `Group ${groupId}: invite ${invite || 'none'}, server ${guildId ?? 'none'}, ranks changed by ${managerRank ? `rank ${managerRank}+` : 'admins only'}`);
      flash(r.session, 'ok', 'Saved.');
      return `/groups/${groupId}?tab=settings`;
    }
    if (f.action === 'remove') {
      if (groupId === army) throw new UserFacingError('The army group always stays.');
      if (f.confirm !== '1') throw new UserFacingError('Tick the box to confirm.');
      await services.divisions.remove(groupId);
      await audit(r, 'Division removed', `Group ${groupId}`);
      flash(r.session, 'ok', 'Removed from the dashboard.');
      return '/groups';
    }
    throw new UserFacingError('Unknown action.');
  }

  // ---------- panels ----------

  interface PanelValues {
    guildId: string;
    channelId: string;
    title: string;
    body: string;
    buttons: string;
    footer: string;
    colour: ColourName;
    imageUrl: string;
    keepImage: boolean;
    /** buttons that do something (Verify, Open a ticket, Request leave) */
    actions: PanelActionKey[];
  }

  /** Ready-made panels to start from (New panel → Start from). {server} becomes the server's name. */
  const PANEL_TEMPLATES: Record<string, { label: string; hint: string; values: (g: Guild) => Omit<PanelValues, 'guildId' | 'channelId' | 'keepImage' | 'imageUrl'> }> = {
    verification: {
      label: 'Verification',
      hint: 'Verify and Update buttons',
      values: (g) => ({
        title: `Verify for ${g.name}`,
        body: [
          'Link your Roblox account to get your roles and nickname here.',
          '',
          '1. Press **Verify**.',
          '2. Join Hong Kong 1941 and type **/verify** in the chat. A code appears at the top of your screen.',
          '3. Press **Enter code** and type it in.',
          '',
          'Already linked? Press **Update** after a promotion to refresh your roles.',
        ].join('\n'),
        buttons: `Hong Kong 1941 | ${joinUrl(services.config.roblox.placeId)}`,
        footer: '',
        colour: 'green',
        actions: ['verify'],
      }),
    },
    tickets: {
      label: 'Support tickets',
      hint: 'A button for each ticket type',
      values: () => ({
        title: 'Support',
        body: [
          'Need staff? Press a button below to open a private ticket. Only you and staff can see it.',
          '',
          '**Before you open one**',
          '- One ticket per problem.',
          '- Say what happened, when, and who was involved. Screenshots help.',
          '- No need to ping staff: they’re told about every new ticket.',
        ].join('\n'),
        buttons: '',
        footer: '',
        colour: 'blue',
        actions: ['ticket'],
      }),
    },
    leave: {
      label: 'Leave of absence',
      hint: 'A Request leave button',
      values: () => ({
        title: 'Leave of absence',
        body: [
          'Going to be away? Let staff know so you aren’t marked inactive.',
          '',
          '1. Press **Request leave**.',
          '2. Give your last day (a date, or a number of days like **14** or **2w**) and a reason.',
          '3. Staff approve or reject it, and you get a DM.',
          '',
          'You need a linked Roblox account first. You can also use **/loa**.',
        ].join('\n'),
        buttons: '',
        footer: '',
        colour: 'khaki',
        actions: ['loa'],
      }),
    },
    rules: {
      label: 'Server rules',
      hint: 'Text only, ready to edit',
      values: (g) => ({
        title: `${g.name} rules`,
        body: [
          '**1. Respect everyone.** No harassment, slurs or personal attacks.',
          '**2. Keep it in character in game.** Out-of-character talk goes in the right channels.',
          '**3. No exploiting.** Using bugs or cheats gets you removed.',
          '**4. Follow the chain of command.** Orders come from your superiors; take issues to a ticket.',
          '**5. No spam or advertising.**',
          '**6. Use the right channels.**',
          '',
          'Breaking the rules can mean a warning, demotion, or removal from the group.',
        ].join('\n'),
        buttons: '',
        footer: '',
        colour: 'red',
        actions: [],
      }),
    },
    welcome: {
      label: 'Welcome',
      hint: 'Getting started, with Verify',
      values: (g) => ({
        title: `Welcome to ${g.name}`,
        body: [
          'Glad to have you here. To get started:',
          '',
          '1. **Verify** below to link your Roblox account and get your rank roles.',
          '2. Join the Roblox group and the game.',
          '3. Read the rules and turn up to a training to start earning points.',
        ].join('\n'),
        buttons: [`Join the group | ${robloxGroupUrl(services.config.roblox.armyGroupId)}`, `Play | ${joinUrl(services.config.roblox.placeId)}`].join('\n'),
        footer: '',
        colour: 'khaki',
        actions: ['verify'],
      }),
    },
  };

  const COLOUR_OPTIONS: Option[] = (Object.keys(COLOUR_CHOICES) as ColourName[]).map((c) => ({ value: c, label: c[0]!.toUpperCase() + c.slice(1) }));
  const panelLink = (p: { guildId: string; channelId: string; messageId: string }) => `https://discord.com/channels/${p.guildId}/${p.channelId}/${p.messageId}`;
  const onDiscordCdn = (u: string) => /^https:\/\/(cdn|media)\.discordapp\.(com|net)\//i.test(u);

  function readPanelForm(f: Record<string, string>): PanelValues {
    const colour = (f.colour ?? '') as ColourName;
    return {
      guildId: (f.guildId ?? '').trim(),
      channelId: (f.channelId ?? '').trim(),
      title: (f.title ?? '').trim().slice(0, 256),
      body: (f.body ?? '').replace(/\r\n?/g, '\n').trim().slice(0, 4000),
      buttons: (f.buttons ?? '').replace(/\r\n?/g, '\n').trim().slice(0, 1000),
      footer: (f.footer ?? '').trim().slice(0, 200),
      colour: colour in COLOUR_CHOICES ? colour : 'khaki',
      imageUrl: (f.imageUrl ?? '').trim().slice(0, 500),
      keepImage: f.keepImage === '1',
      actions: PANEL_ACTION_KEYS.filter((k) => f[`act_${k}`] === '1'),
    };
  }

  /** Check the form and turn it into what Discord gets. Throws UserFacingError with what to fix. */
  function panelDraft(v: PanelValues, guild: Guild, topics: TicketTopic[]): PanelDraft {
    if (!v.title) throw new UserFacingError('Give the panel a title.');
    if (!v.body) throw new UserFacingError('The panel needs some text.');
    if (v.imageUrl) {
      let ok = false;
      try {
        ok = new URL(v.imageUrl).protocol === 'https:';
      } catch {
        ok = false;
      }
      if (!ok) throw new UserFacingError('The picture link must be a full link starting with https://');
    }
    return {
      title: expandText(v.title, guild),
      body: expandText(v.body, guild),
      footer: v.footer || undefined,
      buttons: parseButtons(v.buttons),
      colour: COLOUR_CHOICES[v.colour],
      imageUrl: v.imageUrl || undefined,
      actions: actionButtons(v.actions, topics),
    };
  }

  /** Roughly what Discord will show. */
  function panelPreview(v: PanelValues, guild: Guild, topics: TicketTopic[], currentImage?: string): Html {
    if (!v.title && !v.body) return html`<p class="muted">Start typing and press <b>Update preview</b> to see the panel here.</p>`;
    let buttons: { label: string; url: string }[] = [];
    let buttonError = '';
    try {
      buttons = parseButtons(v.buttons);
    } catch (err) {
      buttonError = err instanceof Error ? err.message : String(err);
    }
    const img = v.keepImage && currentImage ? currentImage : v.imageUrl;
    const iconUrl = typeof guild.iconURL === 'function' ? guild.iconURL({ size: 32 }) : null;
    return html`<div class="dc">
      <div class="dc-embed c-${v.colour}">
        ${v.title ? html`<div class="dc-title">${v.title}</div>` : ''}
        <div class="dc-body">${discordMarkdown(expandText(v.body, guild), guild)}</div>
        ${img ? (onDiscordCdn(img) ? html`<img class="dc-img" src="${img}" alt="Panel picture">` : html`<p class="dc-note">Picture: ${img}</p>`) : ''}
        <div class="dc-foot">${iconUrl ? html`<img src="${iconUrl}" alt="" width="20" height="20">` : ''}<span>${v.footer || guild.name}</span></div>
      </div>
      ${v.actions.length ? html`<div class="dc-buttons">${actionButtons(v.actions, topics).map((b) => html`<span class="dc-btn dc-${b.style}">${b.label}</span>`)}</div>` : ''}
      ${buttons.length ? html`<div class="dc-buttons">${buttons.map((b) => html`<a class="dc-btn" href="${safeUrl(b.url)}" target="_blank" rel="noreferrer noopener">${b.label} ${icon('external', 'ic sm')}</a>`)}</div>` : ''}
      ${buttonError ? html`<p class="flash bad">${buttonError}</p>` : ''}
    </div>`;
  }

  function panelEditor(
    r: Req,
    guild: Guild,
    v: PanelValues,
    opts: { mode: 'new' | 'edit'; messageId?: string; currentImage?: string; error?: string; topics: TicketTopic[]; templates?: boolean },
  ): Promise<string> {
    const editing = opts.mode === 'edit';
    const chName = guild.channels.cache.get(v.channelId)?.name;
    const action = editing ? `/panels/${opts.messageId}` : '/panels/new';
    const form = html`<form method="post" action="${action}" class="panel-form">
      ${csrfField(r.session)}<input type="hidden" name="guildId" value="${guild.id}">
      ${
        editing
          ? html`<input type="hidden" name="channelId" value="${v.channelId}"><p class="muted">In <b>${chName ? `#${chName}` : 'an unknown channel'}</b> on ${guild.name}. <a href="${panelLink({ guildId: guild.id, channelId: v.channelId, messageId: opts.messageId! })}" target="_blank" rel="noreferrer noopener">Open in Discord</a></p>`
          : field('Channel', 'channelId', select('channelId', channelOptions(guild), v.channelId, { none: '— pick a channel —' }), 'The bot needs View Channel, Send Messages, Embed Links and Attach Files there.')
      }
      ${field('Title', 'title', html`<input id="title" name="title" maxlength="256" required value="${v.title}" placeholder="Server Rules">`)}
      ${field(
        'Text',
        'body',
        html`<textarea id="body" name="body" rows="16" maxlength="4000" required placeholder="1. Be respectful.&#10;2. No exploiting.">${v.body}</textarea>`,
        'Discord formatting works: **bold**, *italic*, # Heading, - lists, [link text](https://…). Type #channel-name for a channel and :emoji_name: for one of the server’s emoji.',
      )}
      <div class="field"><span class="label">Buttons that do something</span>
        ${PANEL_ACTION_KEYS.map((k) => html`<label class="check"><input type="checkbox" name="act_${k}" value="1"${v.actions.includes(k) ? new Html(' checked') : ''}> <span>${PANEL_ACTIONS[k].label}<small class="act-hint">${PANEL_ACTIONS[k].hint}</small></span></label>`)}
        ${v.actions.includes('ticket') ? html`<p class="hint">Ticket buttons: ${opts.topics.map((t) => t.label).join(', ') || 'Open a ticket'}. Change them on the <a href="/tickets?guild=${guild.id}">Tickets</a> page.</p>` : ''}
      </div>
      ${field('Link buttons', 'buttons', html`<textarea id="buttons" name="buttons" rows="3" maxlength="1000" placeholder="Full rulebook | https://docs.google.com/…">${v.buttons}</textarea>`, 'One per line, as Label | https://link. Up to 5.')}
      <div class="fields">
        ${field('Footer', 'footer', html`<input id="footer" name="footer" maxlength="200" value="${v.footer}" placeholder="${guild.name}">`, 'Leave empty to show the server name.')}
        ${field('Colour', 'colour', select('colour', COLOUR_OPTIONS, v.colour, { none: null }))}
      </div>
      ${field('Picture link', 'imageUrl', html`<input id="imageUrl" name="imageUrl" type="url" maxlength="500" value="${v.imageUrl}" placeholder="https://…">`, 'Optional. A direct link to a PNG, JPG or GIF, shown under the text.')}
      ${opts.currentImage ? html`<label class="check"><input type="checkbox" name="keepImage" value="1"${v.keepImage ? new Html(' checked') : ''}> Keep the current picture (a new link replaces it)</label>` : ''}
      <div class="btn-row">
        <button name="action" value="save">${editing ? 'Save changes' : 'Post panel'}</button>
        <button class="secondary" name="action" value="preview">Update preview</button>
        <a class="btn ghost" href="/panels">Cancel</a>
      </div>
    </form>`;
    const danger = editing
      ? card(
          'Delete',
          html`<form method="post" action="${action}" class="row">${csrfField(r.session)}
            <label class="check"><input type="checkbox" name="confirm" value="1" required> Delete this panel’s message from Discord</label>
            <button class="danger" name="action" value="delete">Delete panel</button></form>`,
        )
      : '';
    return page(r, {
      title: editing ? `Edit: ${v.title || 'panel'}` : 'New panel',
      nav: 'panels',
      body: html`${pageHead(editing ? 'Edit panel' : 'New panel', html`<a href="/panels">Panels</a> / ${guild.name}`)}
      ${opts.error ? html`<div class="flash bad" role="alert">${opts.error}</div>` : ''}
      ${
        opts.templates
          ? html`<nav class="chips" aria-label="Start from">${Object.entries(PANEL_TEMPLATES).map(
              ([k, t]) => html`<a href="/panels/new?guild=${guild.id}&amp;template=${k}" title="${t.hint}">${t.label}</a>`,
            )}<a href="/panels/new?guild=${guild.id}&amp;template=blank">Blank</a></nav><p class="hint">Start from a ready-made panel, then change anything before posting.</p>`
          : ''
      }
      <div class="grid-2 panel-grid">
        <div class="stack">${card(null, form)}${danger}</div>
        ${card('Preview', panelPreview(v, guild, opts.topics, opts.currentImage), { action: html`<span class="muted">Roughly how Discord shows it</span>` })}
      </div>`,
    });
  }

  async function panelsPage(r: Req): Promise<string> {
    const c = deps.client();
    const mineIds = new Set((await myGuilds(r)).map((g) => g.id));
    const list = (await services.panels.list()).filter((p) => mineIds.has(p.guildId));
    const rows = list.map((p) => {
      const g = c?.guilds.cache.get(p.guildId);
      const chName = g?.channels.cache.get(p.channelId)?.name;
      return html`<tr>
        <td><a class="strong" href="/panels/${p.messageId}">${p.title || '(no title)'}</a></td>
        <td>${g?.name ?? p.guildId}</td>
        <td>${chName ? `#${chName}` : html`<span class="muted">unknown</span>`}</td>
        <td class="nowrap">${ago(now() - p.updatedAt)}<br><small class="muted">${p.updatedBy}</small></td>
        <td class="nowrap right"><a class="btn sm secondary" href="/panels/${p.messageId}">Edit</a> <a class="btn sm ghost" href="${panelLink(p)}" target="_blank" rel="noreferrer noopener">Discord ${icon('external', 'ic sm')}</a></td>
      </tr>`;
    });
    return page(r, {
      title: 'Panels',
      nav: 'panels',
      body: html`${pageHead('Panels', 'Rules, guidebooks and other info posts. Editing one here changes the message in Discord, so links to it keep working.', html`<a class="btn" href="/panels/new">New panel</a>`)}
      ${card(
        null,
        list.length
          ? html`<div class="table-wrap"><table><thead><tr><th>Title</th><th>Server</th><th>Channel</th><th>Last changed</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`
          : empty('No panels yet', html`Post one with <b>New panel</b>, or add one that’s already in Discord below.`),
        { flush: list.length > 0 },
      )}
      ${card(
        'Add a panel that’s already in Discord',
        html`<form method="post" action="/panels" class="row">${csrfField(r.session)}<input type="hidden" name="action" value="adopt">
          ${field('Message link', 'link', html`<input id="link" name="link" required placeholder="https://discord.com/channels/…">`)}
          <button class="secondary">Add to the list</button></form>
          <p class="hint">In Discord, right-click the panel and pick Copy Message Link. Panels posted with /panel from now on are added by themselves.</p>`,
      )}`,
    });
  }

  async function newPanelPage(r: Req, v?: PanelValues, error?: string): Promise<string> {
    client();
    const guilds = await myGuilds(r);
    const want = v?.guildId || r.url.searchParams.get('guild') || (guilds.length === 1 ? guilds[0]!.id : '');
    const guild = want ? guilds.find((g) => g.id === want) : undefined;
    if (!guild) {
      return page(r, {
        title: 'New panel',
        nav: 'panels',
        body: html`${pageHead('New panel', html`<a href="/panels">Panels</a>`)}
        ${card(
          'Which server?',
          guilds.length
            ? html`<form method="get" action="/panels/new" class="row">${field('Server', 'guild', select('guild', guilds.map((g) => ({ value: g.id, label: g.name })), undefined, { none: null }))}<button>Next</button></form>`
            : empty('Not in any server yet', 'Invite the bot first.'),
        )}`,
      });
    }
    const tpl = PANEL_TEMPLATES[r.url.searchParams.get('template') ?? ''];
    const values: PanelValues = v ?? {
      guildId: guild.id,
      channelId: '',
      imageUrl: '',
      keepImage: false,
      ...(tpl ? tpl.values(guild) : { title: '', body: '', buttons: '', footer: '', colour: 'khaki', actions: [] }),
    };
    const topics = (await services.tickets.settings(guild.id)).topics;
    return panelEditor(r, guild, values, { mode: 'new', error, topics, templates: !v });
  }

  async function editPanelPage(r: Req, messageId: string, v?: PanelValues, error?: string): Promise<string> {
    const rec = await services.panels.get(messageId);
    if (!rec) throw new NotFound();
    if (!(await canInGuild(r, rec.guildId, Tier.Administrator))) throw new Forbidden('This needs Administrator (4) in that Discord server.');
    const guild = guildOr404(rec.guildId);
    const msg = await fetchPanelMessage(client(), rec.guildId, rec.channelId, messageId);
    if (!msg) {
      return page(r, {
        title: rec.title,
        nav: 'panels',
        body: html`${pageHead(rec.title || 'Panel', html`<a href="/panels">Panels</a> / ${guild.name}`)}
        ${card(
          null,
          html`${empty('This panel’s message is gone', 'It was deleted in Discord, or the bot can no longer see its channel.')}
          <form method="post" action="/panels/${messageId}" class="btn-row center">${csrfField(r.session)}<button class="secondary" name="action" value="forget">Remove it from the list</button></form>`,
        )}`,
      });
    }
    const current = readPanel(msg);
    const values: PanelValues = v ?? {
      guildId: guild.id,
      channelId: rec.channelId,
      title: current.values.title,
      body: collapseText(current.values.body, guild),
      buttons: current.values.buttons,
      footer: current.values.footer === guild.name ? '' : current.values.footer,
      colour: colourNameOf(current.colour),
      imageUrl: current.imageUrl ?? '',
      keepImage: !!current.image,
      actions: current.actions,
    };
    const topics = (await services.tickets.settings(guild.id)).topics;
    return panelEditor(r, guild, values, { mode: 'edit', messageId, currentImage: current.image ? String(current.image.attachment) : undefined, error, topics });
  }

  /** Panel forms: a preview or a mistake shows the form again with the text kept; saving redirects. */
  async function panelsPost(r: Req): Promise<string | Redirect> {
    const path = r.url.pathname;
    const f = r.form;
    const by = { id: r.session.user!.id, name: r.session.user!.globalName ?? r.session.user!.username };

    if (path === '/panels') {
      if (f.action !== 'adopt') throw new UserFacingError('Unknown action.');
      try {
        const m = /channels\/(\d{15,25})\/(\d{15,25})\/(\d{15,25})/.exec(f.link ?? '');
        if (!m) throw new UserFacingError('Paste the whole message link (right-click the panel → Copy Message Link).');
        const [, guildId, channelId, messageId] = m as unknown as [string, string, string, string];
        guildOr404(guildId);
        await needInGuild(r, guildId, Tier.Administrator, 'Adding panels');
        const msg = await fetchPanelMessage(client(), guildId, channelId, messageId);
        if (!msg) throw new UserFacingError("Can't find that message. The bot needs View Channel and Read Message History there.");
        if (msg.author.id !== client().user?.id) throw new UserFacingError('That message wasn’t posted by the bot, so it can’t be edited.');
        const content = readPanel(msg);
        await services.panels.put({
          messageId,
          guildId,
          channelId,
          title: content.values.title,
          createdBy: '',
          createdAt: msg.createdTimestamp,
          updatedAt: msg.editedTimestamp ?? msg.createdTimestamp,
          updatedBy: 'Discord',
        });
        flash(r.session, 'ok', `Added "${content.values.title}".`);
        return new Redirect(`/panels/${messageId}`);
      } catch (err) {
        if (!(err instanceof UserFacingError)) throw err;
        flash(r.session, 'bad', err.message);
        return new Redirect('/panels');
      }
    }

    const v = readPanelForm(f);
    if (path === '/panels/new') {
      const guild = guildOr404(v.guildId);
      await needInGuild(r, guild.id, Tier.Administrator, 'Posting panels');
      if (f.action === 'preview') return newPanelPage(r, v);
      try {
        if (!channelOptions(guild).some((o) => o.value === v.channelId)) throw new UserFacingError('Pick the channel to post in.');
        const { url, messageId } = await savePanel(services, client(), { guild, channelId: v.channelId, draft: panelDraft(v, guild, (await services.tickets.settings(guild.id)).topics), by });
        await audit(r, 'Info panel posted', `"${v.title}" in <#${v.channelId}>: ${url}`, guild.id);
        flash(r.session, 'ok', `Posted in #${guild.channels.cache.get(v.channelId)?.name ?? 'the channel'}.`);
        return new Redirect(`/panels/${messageId}`);
      } catch (err) {
        if (!(err instanceof UserFacingError)) throw err;
        return newPanelPage(r, v, err.message.replace(/<#(\d+)>/g, (_m, id: string) => `#${guild.channels.cache.get(id)?.name ?? id}`));
      }
    }

    const m = /^\/panels\/(\d{15,25})$/.exec(path);
    const rec = m ? await services.panels.get(m[1]!) : null;
    if (!m || !rec) throw new NotFound();
    await needInGuild(r, rec.guildId, Tier.Administrator, 'Changing panels');
    const messageId = m[1]!;
    if (f.action === 'forget') {
      await services.panels.remove(messageId);
      flash(r.session, 'ok', 'Removed from the list. Nothing was changed in Discord.');
      return new Redirect('/panels');
    }
    if (f.action === 'delete') {
      if (f.confirm !== '1') throw new UserFacingError('Tick the box to confirm.');
      const msg = await fetchPanelMessage(client(), rec.guildId, rec.channelId, messageId);
      if (msg) await msg.delete();
      await services.panels.remove(messageId);
      await audit(r, 'Info panel deleted', `"${rec.title}" in <#${rec.channelId}>`, rec.guildId);
      flash(r.session, 'ok', `Deleted "${rec.title}".`);
      return new Redirect('/panels');
    }
    const guild = guildOr404(rec.guildId);
    v.guildId = rec.guildId;
    v.channelId = rec.channelId;
    if (f.action === 'preview') return editPanelPage(r, messageId, v);
    try {
      const draft = panelDraft(v, guild, (await services.tickets.settings(guild.id)).topics);
      let image: ImageFile | undefined;
      if (v.keepImage && !v.imageUrl) {
        const msg = await fetchPanelMessage(client(), rec.guildId, rec.channelId, messageId);
        image = msg ? readPanel(msg).image : undefined;
      }
      await savePanel(services, client(), { guild, channelId: rec.channelId, messageId, draft, image, by });
      await audit(r, 'Info panel edited', `"${v.title}" in <#${rec.channelId}>: ${panelLink(rec)}`, guild.id);
      flash(r.session, 'ok', 'Saved. The panel in Discord is updated.');
      return new Redirect(`/panels/${messageId}`);
    } catch (err) {
      if (!(err instanceof UserFacingError)) throw err;
      return editPanelPage(r, messageId, v, err.message);
    }
  }

  // ---------- tickets ----------

  /** The bot's servers where this person has at least `need` (Moderator to read tickets, Administrator to set them up). */
  async function guildsAt(r: Req, need: number): Promise<Guild[]> {
    const all = [...(deps.client()?.guilds.cache.values() ?? [])].sort((a, b) => a.name.localeCompare(b.name));
    const ok = await Promise.all(all.map((g) => canInGuild(r, g.id, need)));
    return all.filter((_, i) => ok[i]);
  }

  async function openTicketCount(r: Req): Promise<number> {
    if (!deps.client()) return 0;
    const ids = new Set((await guildsAt(r, Tier.Moderator)).map((g) => g.id));
    return (await services.tickets.list({ status: 'open' })).filter((t) => ids.has(t.guildId)).length;
  }

  const ticketChannelLink = (t: Ticket) => `https://discord.com/channels/${t.guildId}/${t.channelId}`;

  async function ticketsPage(r: Req): Promise<string> {
    client();
    const guilds = await guildsAt(r, Tier.Moderator);
    if (!guilds.length) {
      return page(r, {
        title: 'Tickets',
        nav: 'tickets',
        body: html`${pageHead('Tickets')}${card(null, empty('No servers to show', 'You need Moderator or above in one of the bot’s Discord servers to see its tickets.'))}`,
      });
    }
    const want = r.url.searchParams.get('guild') ?? '';
    const guild = guilds.find((g) => g.id === want) ?? guilds[0]!;
    const admin = await canInGuild(r, guild.id, Tier.Administrator);
    const s = await services.tickets.settings(guild.id);
    const all = await services.tickets.list({ guildId: guild.id });
    const open = all.filter((t) => t.status === 'open');
    const closed = all.filter((t) => t.status === 'closed').slice(0, 50);
    const weekAgo = now() - 7 * 86400_000;
    const picker =
      guilds.length > 1
        ? html`<nav class="tabs" aria-label="Server">${guilds.map((g) => html`<a href="/tickets?guild=${g.id}"${g.id === guild.id ? new Html(' aria-current="page"') : ''}>${g.name}</a>`)}</nav>`
        : '';
    const openRows = open.length
      ? html`<div class="table-wrap"><table><thead><tr><th>Ticket</th><th>Opened by</th><th>Type</th><th>What they need</th><th>Claimed by</th><th>Opened</th><th></th></tr></thead><tbody>${open.map(
          (t) => html`<tr><td class="nowrap"><a class="strong" href="/tickets/${t.id}">${ticketNo(t.number)}</a></td><td>${t.openerName}</td><td>${t.topic}</td><td class="wrap">${t.subject.slice(0, 140)}${t.subject.length > 140 ? '…' : ''}</td>
            <td>${t.claimedByName ?? html`<span class="muted">nobody yet</span>`}</td><td class="nowrap">${ago(now() - t.createdAt)}</td>
            <td class="nowrap right"><a class="btn sm ghost" href="${ticketChannelLink(t)}" target="_blank" rel="noreferrer noopener">Discord ${icon('external', 'ic sm')}</a></td></tr>`,
        )}</tbody></table></div>`
      : empty('No open tickets', 'New ones show here as soon as someone opens one.');
    const closedRows = closed.length
      ? html`<div class="table-wrap"><table><thead><tr><th>Ticket</th><th>Opened by</th><th>Type</th><th>Closed by</th><th>Reason</th><th>Closed</th></tr></thead><tbody>${closed.map(
          (t) => html`<tr><td class="nowrap"><a class="strong" href="/tickets/${t.id}">${ticketNo(t.number)}</a></td><td>${t.openerName}</td><td>${t.topic}</td><td>${t.closedByName ?? ''}</td><td class="wrap">${t.reason ?? ''}</td><td class="nowrap">${t.closedAt ? ago(now() - t.closedAt) : ''}</td></tr>`,
        )}</tbody></table></div>`
      : empty('No closed tickets yet');

    const categories: Option[] = [...guild.channels.cache.values()]
      .filter((c) => c.type === ChannelType.GuildCategory)
      .sort((a, b) => ('position' in a ? a.position : 0) - ('position' in b ? b.position : 0))
      .map((c) => ({ value: c.id, label: c.name }));
    const roles = roleOptions(guild);
    const checked = (on: boolean) => (on ? new Html(' checked') : '');
    const settingsCard = admin
      ? card(
          'Set up',
          html`<form method="post" action="/tickets">${csrfField(r.session)}<input type="hidden" name="action" value="settings"><input type="hidden" name="guildId" value="${guild.id}">
          <label class="check"><input type="checkbox" name="enabled" value="1"${checked(s.enabled)}> Tickets are on (the panel buttons work)</label>
          <div class="fields">
            ${field('Category for ticket channels', 'categoryId', select('categoryId', categories, s.categoryId, { none: '— none (top of the list) —' }), 'Ticket channels are made here. The bot needs Manage Channels and Manage Roles in it.')}
            ${field('Log channel', 'logChannelId', select('logChannelId', channelOptions(guild), s.logChannelId), 'Opened and closed notes, with the transcript attached.')}
            ${field('Open tickets per person', 'maxOpen', html`<input class="num" type="number" id="maxOpen" name="maxOpen" min="1" max="5" step="1" value="${s.maxOpen}">`)}
          </div>
          <div class="field"><span class="label">Staff roles</span><p class="hint">They see and answer every ticket. Moderator tier and up always can.</p>
            <div class="perm-grid">${roles.map((o) => html`<label class="check"><input type="checkbox" name="staff_${o.value}" value="1"${checked(s.staffRoleIds.includes(o.value))}> ${o.label}</label>`)}</div></div>
          ${field('Ticket types', 'topics', html`<textarea id="topics" name="topics" rows="4" maxlength="800" placeholder="Support&#10;Report a player | Who, what and when&#10;Appeal a ban">${topicsToText(s.topics)}</textarea>`, 'One per line, as Name or Name | hint shown in the form. Up to 5; each gets its own button on a ticket panel.')}
          ${field('First message', 'welcome', html`<textarea id="welcome" name="welcome" rows="3" maxlength="1000">${s.welcome}</textarea>`, '{user} becomes a mention of whoever opened it, {topic} the ticket type.')}
          <label class="check"><input type="checkbox" name="pingStaff" value="1"${checked(s.pingStaff)}> Ping the staff roles in each new ticket</label>
          <label class="check"><input type="checkbox" name="dmTranscript" value="1"${checked(s.dmTranscript)}> DM the transcript to whoever opened it when it closes</label>
          <div class="btn-row"><button>Save</button><a class="btn secondary" href="/panels/new?guild=${guild.id}&amp;template=tickets">Post a ticket panel</a></div>
          ${s.updatedBy ? html`<p class="hint">Last changed by ${s.updatedBy}${s.updatedAt ? `, ${ago(now() - s.updatedAt)}` : ''}.</p>` : ''}
          </form>`,
        )
      : '';
    return page(r, {
      title: 'Tickets',
      nav: 'tickets',
      body: html`${pageHead('Tickets', 'Members open a private ticket with a button on a ticket panel. Closing one saves a transcript here.', admin ? html`<a class="btn" href="/panels/new?guild=${guild.id}&amp;template=tickets">Post a ticket panel</a>` : undefined)}
      ${picker}
      <div class="stats">
        <div class="stat"><span class="stat-n">${open.length}</span><span class="stat-l">open</span></div>
        <div class="stat"><span class="stat-n">${open.filter((t) => !t.claimedById).length}</span><span class="stat-l">unclaimed</span></div>
        <div class="stat"><span class="stat-n">${all.filter((t) => t.createdAt >= weekAgo).length}</span><span class="stat-l">opened this week</span></div>
        <div class="stat"><span class="stat-n">${all.filter((t) => (t.closedAt ?? 0) >= weekAgo).length}</span><span class="stat-l">closed this week</span></div>
      </div>
      ${s.enabled ? '' : html`<div class="flash bad" role="status">Tickets are off in ${guild.name}: the panel buttons tell people so.</div>`}
      ${card(`Open (${open.length})`, openRows, { flush: open.length > 0 })}
      ${card('Recently closed', closedRows, { flush: closed.length > 0 })}
      ${settingsCard}`,
    });
  }

  async function ticketFor(r: Req, id: string): Promise<Ticket> {
    const t = await services.tickets.get(id);
    if (!t) throw new NotFound();
    if (!(await canInGuild(r, t.guildId, Tier.Moderator))) throw new Forbidden('This needs Moderator (2) or above in that Discord server.');
    return t;
  }

  async function ticketPage(r: Req, id: string): Promise<string> {
    const t = await ticketFor(r, id);
    const guildName = deps.client()?.guilds.cache.get(t.guildId)?.name ?? t.guildId;
    const text = t.status === 'closed' ? await services.tickets.transcript(t.id) : null;
    const facts: [string, string | Html][] = [
      ['Server', guildName],
      ['Type', t.topic],
      ['Opened by', html`${t.openerName} <small class="muted">${t.openerId}</small>`],
      ['Opened', `${new Date(t.createdAt).toISOString().slice(0, 16).replace('T', ' ')} UTC (${ago(now() - t.createdAt)})`],
      ['Claimed by', t.claimedByName ?? 'nobody'],
      ...(t.added.length ? ([['Added', t.added.map((u) => `<@${u}>`).join(', ')]] as [string, string][]) : []),
      ...(t.status === 'closed'
        ? ([
            ['Closed by', t.closedByName ?? ''],
            ['Closed', t.closedAt ? `${new Date(t.closedAt).toISOString().slice(0, 16).replace('T', ' ')} UTC` : ''],
            ['Reason', t.reason ?? ''],
          ] as [string, string][])
        : []),
    ];
    return page(r, {
      title: `Ticket ${ticketNo(t.number)}`,
      nav: 'tickets',
      body: html`${pageHead(`Ticket ${ticketNo(t.number)}`, html`<a href="/tickets?guild=${t.guildId}">Tickets</a> / ${guildName}`, t.status === 'open' ? html`<a class="btn secondary" href="${ticketChannelLink(t)}" target="_blank" rel="noreferrer noopener">Open in Discord ${icon('external', 'ic sm')}</a>` : undefined)}
      <div class="grid-2">
        ${card(
          t.status === 'open' ? 'Open' : 'Closed',
          html`<dl class="meta">${facts.map(([k, v]) => html`<dt>${k}</dt><dd>${v}</dd>`)}</dl>
          <h3 class="sub-h">What they need</h3><p class="wrap-pre">${t.subject}</p>`,
        )}
        ${
          t.status === 'open'
            ? card(
                'Close it',
                html`<form method="post" action="/tickets/${t.id}">${csrfField(r.session)}<input type="hidden" name="action" value="close">
                ${field('Reason', 'reason', html`<input id="reason" name="reason" maxlength="500" placeholder="Optional">`)}
                <label class="check"><input type="checkbox" name="confirm" value="1" required> Save the transcript and delete the channel</label>
                <button class="danger">Close ticket</button></form>`,
              )
            : ''
        }
      </div>
      ${t.status === 'closed' ? card(`Transcript${t.messageCount !== undefined ? ` (${t.messageCount} message${t.messageCount === 1 ? '' : 's'})` : ''}`, text ? html`<pre class="transcript">${text}</pre>` : empty('No transcript', t.reason ?? 'The channel was gone before it closed.')) : ''}`,
    });
  }

  async function ticketsPost(r: Req): Promise<Redirect> {
    const f = r.form;
    const by = { id: r.session.user!.id, name: r.session.user!.globalName ?? r.session.user!.username };
    if (r.url.pathname === '/tickets') {
      if (f.action !== 'settings') throw new UserFacingError('Unknown action.');
      const guild = guildOr404(f.guildId ?? '');
      await needInGuild(r, guild.id, Tier.Administrator, 'Setting up tickets');
      const back = `/tickets?guild=${guild.id}`;
      const categoryOk = (id: string | undefined) => (id && guild.channels.cache.get(id)?.type === ChannelType.GuildCategory ? id : undefined);
      const roleIds = roleOptions(guild).map((o) => o.value).filter((id) => f[`staff_${id}`] === '1');
      const topics: TicketTopic[] = parseTopics(f.topics ?? '');
      const maxOpen = Math.min(5, Math.max(1, Math.floor(Number(f.maxOpen) || 1)));
      const logId = f.logChannelId && channelOptions(guild).some((o) => o.value === f.logChannelId) ? f.logChannelId : undefined;
      await services.tickets.setSettings(guild.id, {
        enabled: f.enabled === '1',
        categoryId: categoryOk(f.categoryId),
        logChannelId: logId,
        staffRoleIds: roleIds,
        topics: topics.length ? topics : DEFAULT_TICKET_SETTINGS.topics,
        maxOpen,
        welcome: (f.welcome ?? '').replace(/\r\n?/g, '\n').trim().slice(0, 1000) || DEFAULT_TICKET_SETTINGS.welcome,
        pingStaff: f.pingStaff === '1',
        dmTranscript: f.dmTranscript === '1',
        updatedBy: by.name,
        updatedAt: now(),
      });
      await audit(r, 'Ticket settings changed', `${topics.length || 1} ticket type(s), ${roleIds.length} staff role(s)`, guild.id);
      flash(r.session, 'ok', 'Saved. Ticket panels already posted pick up new ticket types when you edit and save them.');
      return new Redirect(back);
    }
    const m = /^\/tickets\/([a-f0-9]{6,40})$/.exec(r.url.pathname);
    if (!m || f.action !== 'close') throw new NotFound();
    const t = await ticketFor(r, m[1]!);
    if (f.confirm !== '1') throw new UserFacingError('Tick the box to confirm.');
    const reason = (f.reason ?? '').trim() || undefined;
    const ch = await client().channels.fetch(t.channelId).catch(() => null);
    if (ch?.isSendable()) await ch.send({ content: `🔒 Closed from the dashboard by ${by.name}${reason ? `: ${reason}` : ''}. This channel will be deleted in a few seconds.`, allowedMentions: { parse: [] } }).catch(() => undefined);
    await closeTicket(services, client(), t, { id: by.id, name: `${by.name} (dashboard)` }, reason, { deleteAfterMs: deps.ticketDeleteMs });
    await audit(r, 'Ticket closed', `${ticketNo(t.number)} (${t.topic}) opened by ${t.openerName}${reason ? `: ${reason}` : ''}`, t.guildId);
    flash(r.session, 'ok', `Closed ${ticketNo(t.number)}. The transcript is saved.`);
    return new Redirect(`/tickets/${t.id}`);
  }

  // ---------- actions ----------

  async function serverAction(r: Req, guild: Guild): Promise<void> {
    const f = r.form;
    const by = r.session.user!.username;
    const inGuild = (opts: Option[], v: string | undefined) => (v && opts.some((o) => o.value === v) ? v : undefined);
    const ch = channelOptions(guild);
    const roles = roleOptions(guild);
    const set = (change: (s: GuildSettings) => void) => services.guilds.update(guild.id, `${by} (dashboard)`, change);

    switch (f.action) {
      case 'decide':
        return approvalsAction(r);
      case 'channels': {
        const before = await services.guilds.get(guild.id);
        const keys = ['auditChannelId', 'eventChannelId', 'approvalChannelId', 'postChannelId', 'ssuChannelId'] as const;
        await set((s) => {
          for (const k of keys) {
            const v = inGuild(ch, f[k]);
            if (v) s[k] = v;
            else delete s[k];
          }
          if (s.eventChannelId !== before.eventChannelId) {
            delete s.calendarMessageId;
            delete s.eventState;
          }
        });
        if (inGuild(ch, f.eventChannelId) !== before.eventChannelId) {
          services.eventSync.resetChannel(guild.id);
          services.eventSync.syncSoon(1000);
        }
        await audit(r, 'Channels changed', keys.map((k) => `${k}: ${f[k] ? `<#${f[k]}>` : 'off'}`).join('\n'), guild.id);
        flash(r.session, 'ok', 'Channels saved. Make sure the bot can post in each one.');
        return;
      }
      case 'verification': {
        const tpl = (f.nicknameTemplate ?? '').trim().slice(0, 60);
        if (tpl && !NICKNAME_TOKENS.some((t) => tpl.includes(t))) throw new UserFacingError(`The nickname needs at least one of ${NICKNAME_TOKENS.join(' ')}.`);
        await set((s) => {
          const v = inGuild(roles, f.verifiedRoleId);
          const u = inGuild(roles, f.unverifiedRoleId);
          if (v) s.verifiedRoleId = v;
          else delete s.verifiedRoleId;
          if (u) s.unverifiedRoleId = u;
          else delete s.unverifiedRoleId;
          if (tpl) s.nicknameTemplate = tpl;
          else delete s.nicknameTemplate;
        });
        await audit(r, 'Verification settings changed', `Verified ${f.verifiedRoleId || 'off'}, unverified ${f.unverifiedRoleId || 'off'}, nickname ${tpl || 'off'}`, guild.id);
        flash(r.session, 'ok', 'Saved. Members pick it up when they verify or press Update.');
        return;
      }
      case 'bind': {
        const roleId = inGuild(roles, f.roleId);
        const min = Number(f.min);
        const max = f.max ? Number(f.max) : min;
        const groupId = Number(f.groupId || services.config.roblox.armyGroupId);
        if (!roleId) throw new UserFacingError('Pick a role.');
        if (![min, max].every((n) => Number.isInteger(n) && n >= 1 && n <= 255) || max < min) throw new UserFacingError('Ranks are whole numbers from 1 to 255, lowest first.');
        if (!Number.isSafeInteger(groupId) || groupId < 1) throw new UserFacingError('That group ID is not valid.');
        if ((await services.guilds.get(guild.id)).staffRoles[roleId]) throw new UserFacingError("That's a staff role here. Use a separate role for rank binds.");
        await set((s) => {
          s.rankBinds = [...(s.rankBinds ?? []).filter((b) => !(b.roleId === roleId && b.groupId === groupId)), { roleId, groupId, min, max }];
        });
        await audit(r, 'Rank bind added', `<@&${roleId}> ← ranks ${min}-${max} in group ${groupId}`, guild.id);
        flash(r.session, 'ok', 'Bind added.');
        return;
      }
      case 'autobind': {
        const groupId = Number(f.groupId);
        if (!(await groupViews()).some((g) => g.groupId === groupId && canSee(r, g.groupId))) throw new UserFacingError('Pick one of the groups on the dashboard.');
        const ranks = assignable(await services.groups.listRoles(groupId));
        const allowed = new Set((await bindableRoles(guild)).map((x) => x.id));
        const add: { roleId: string; rank: number }[] = [];
        const toCreate: { rank: number; name: string }[] = [];
        for (const rank of ranks) {
          const v = (f[`r_${rank.rank}`] ?? '').trim();
          if (!v) continue;
          if (v === 'create') toCreate.push({ rank: rank.rank, name: rank.name });
          else if (allowed.has(v)) add.push({ roleId: v, rank: rank.rank });
          else throw new UserFacingError(`The role picked for ${rank.name} can’t be used (a staff role, or above the bot’s role).`);
        }
        for (const c of toCreate) {
          const role = await guild.roles.create({ name: c.name.slice(0, 100), mentionable: false, hoist: false, permissions: [], reason: `Rank bind for ${c.name} (dashboard, ${by})` }).catch((err: unknown) => {
            throw new UserFacingError(`Couldn’t create @${c.name}: ${err instanceof Error ? err.message : String(err)}. The bot needs Manage Roles.`);
          });
          add.push({ roleId: role.id, rank: c.rank });
        }
        // roles for several ranks
        const ranges: { roleId: string; min: number; max: number }[] = [];
        for (let i = 0; i < 10; i++) {
          const roleId = (f[`c_${i}_role`] ?? '').trim();
          if (!roleId) continue;
          if (!allowed.has(roleId)) throw new UserFacingError('A role picked for a range can’t be used (a staff role, or above the bot’s role).');
          const min = Number(f[`c_${i}_min`]);
          const max = Number(f[`c_${i}_max`]);
          if (!Number.isInteger(min) || !Number.isInteger(max) || min < 1 || max > 254) throw new UserFacingError('Pick the ranks for each range.');
          ranges.push({ roleId, min: Math.min(min, max), max: Math.max(min, max) });
        }
        // one rank per role in this group: what was picked replaces that role's old bind for the group
        await set((s) => {
          const keep = (s.rankBinds ?? []).filter(
            (b) =>
              !(b.groupId === groupId && (add.some((a) => a.roleId === b.roleId) || add.some((a) => a.rank === b.min && b.min === b.max) || ranges.some((x) => x.roleId === b.roleId) || b.min !== b.max)),
          );
          s.rankBinds = [...keep, ...add.map((a) => ({ roleId: a.roleId, groupId, min: a.rank, max: a.rank })), ...ranges.map((x) => ({ ...x, groupId }))];
        });
        await audit(r, 'Rank binds by name', `${add.length} ranks in group ${groupId} bound${ranges.length ? `, ${ranges.length} range roles` : ''}${toCreate.length ? `, ${toCreate.length} roles created` : ''}`, guild.id);
        flash(r.session, 'ok', `Saved ${add.length + ranges.length} bind${add.length + ranges.length === 1 ? '' : 's'}${toCreate.length ? ` and created ${toCreate.length} role${toCreate.length === 1 ? '' : 's'}` : ''}. Members get them the next time they verify, press Update, or are promoted.`);
        return;
      }
      case 'unbind': {
        await set((s) => {
          s.rankBinds = (s.rankBinds ?? []).filter((b) => !(b.roleId === f.roleId && String(b.groupId) === f.groupId));
        });
        await audit(r, 'Rank bind removed', `<@&${f.roleId}> in group ${f.groupId}`, guild.id);
        flash(r.session, 'ok', 'Bind removed.');
        return;
      }
      case 'verify-panel': {
        const id = inGuild(ch, f.channelId);
        if (!id) throw new UserFacingError('Pick a channel.');
        const target = await client().channels.fetch(id).catch(() => null);
        if (!target?.isSendable()) throw new UserFacingError("The bot can't post there. Give it View Channel, Send Messages and Embed Links.");
        await target.send(verifyPanel(guild.name));
        await audit(r, 'Verify panel posted', `In <#${id}>`, guild.id);
        flash(r.session, 'ok', 'Verify panel posted.');
        return;
      }
      case 'staff-role': {
        const roleId = f.roleId && (f.tier === '0' ? f.roleId : inGuild(roles, f.roleId));
        const tier = Number(f.tier);
        if (!roleId || !Number.isInteger(tier) || tier < 0 || tier > 5) throw new UserFacingError('Pick a role and a tier.');
        if (tier > 0 && (await services.guilds.get(guild.id)).rankBinds?.some((b) => b.roleId === roleId)) {
          throw new UserFacingError('That role is given out by a rank bind. Remove the bind first, or use another role.');
        }
        await set((s) => {
          if (tier === 0) delete s.staffRoles[roleId];
          else s.staffRoles[roleId] = tier as StaffTier;
        });
        services.permissions.forget();
        await audit(r, 'Staff role changed', `<@&${roleId}> → ${tier ? `${tier} ${TIER_NAMES[tier as StaffTier]}` : 'none'}`, guild.id);
        flash(r.session, 'ok', tier ? 'Staff tier set.' : 'Staff role removed.');
        return;
      }
      case 'options': {
        const tier = Number(f.postApproverTier);
        if (!Number.isInteger(tier) || tier < 1 || tier > 5) throw new UserFacingError('Pick a tier.');
        const sync = f.eventSync === '1';
        await set((s) => {
          s.postApproverTier = tier as StaffTier;
          const ping = inGuild(roles, f.eventPingRoleId);
          if (ping) s.eventPingRoleId = ping;
          else delete s.eventPingRoleId;
          s.eventSync = sync;
        });
        if (sync) services.eventSync.syncSoon(1000);
        await audit(r, 'Post and event options changed', `Approvers ${tier}+, event ping ${f.eventPingRoleId || 'none'}, sync ${sync ? 'on' : 'off'}`, guild.id);
        flash(r.session, 'ok', 'Saved.');
        return;
      }
      default:
        throw new UserFacingError('Unknown action.');
    }
  }

  async function linksAction(r: Req): Promise<void> {
    const f = r.form;
    const discordId = (f.discordId ?? '').trim();
    if (!/^\d{15,25}$/.test(discordId)) throw new UserFacingError('That is not a Discord user ID.');
    const c = client();
    if (f.action === 'unlink') {
      const had = await services.links.unlink(discordId);
      services.permissions.forget();
      if (had) {
        await syncEverywhere(services, c, discordId, 'Unlinked from the dashboard').catch(() => []);
        await audit(r, 'Account unlinked', `<@${discordId}>`);
      }
      flash(r.session, had ? 'ok' : 'bad', had ? 'Unlinked, and their verified and rank roles were taken away.' : 'They were not linked.');
      return;
    }
    if (f.action === 'update') {
      const results = await syncEverywhere(services, c, discordId, 'Update from the dashboard');
      flash(r.session, 'ok', describeSync(results).replace(/<@&(\d+)>/g, (_m, id: string) => `@${c.guilds.cache.find((g) => g.roles.cache.has(id))?.roles.cache.get(id)?.name ?? id}`).replace(/\*\*/g, '') || 'They are not in any server with the bot.');
      return;
    }
    if (f.action === 'link') {
      const user = await services.users.resolve((f.roblox ?? '').trim());
      if (!user) throw new UserFacingError(`No Roblox user called "${(f.roblox ?? '').slice(0, 40)}".`);
      const link = await services.links.linkVerified(discordId, user, 'manual');
      services.permissions.forget();
      await syncEverywhere(services, c, discordId, `Linked to Roblox ${user.name} by an admin`).catch(() => []);
      await audit(r, 'Account linked by hand', `<@${discordId}> → ${link.robloxName} (${link.robloxId})`);
      flash(r.session, 'ok', `Linked to ${link.robloxName} and roles updated.`);
      return;
    }
    throw new UserFacingError('Unknown action.');
  }

  // ---------- events ----------

  const DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const fmtTime = (sec: number) => new Date(sec * 1000).toISOString().slice(11, 16);
  const fmtDay = (sec: number) => new Date(sec * 1000).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
  const until = (sec: number) => {
    const d = sec * 1000 - now();
    if (d <= 0) return 'started';
    const m = Math.round(d / 60_000);
    return m < 90 ? `in ${m} min` : m < 48 * 60 ? `in ${Math.round(m / 60)} h` : `in ${Math.round(m / 1440)} days`;
  };

  async function eventsPage(r: Req): Promise<string> {
    const [events, servers, waiting] = await Promise.all([
      services.global.events().catch(() => [] as GameEvent[]),
      services.servers.list().catch(() => ({ servers: [] as unknown[] })),
      services.eventQueue.list(),
    ]);
    const waitingAdds = waiting.filter((x) => x.act === 'event_add').map((x) => ({ q: x, e: x.args as { start: number; title: string; detail: string } }));
    const upcoming = events.filter((e) => e.start * 1000 > now() - 3 * 3600_000).sort((a, b) => a.start - b.start);
    // month grid
    const today = new Date(now());
    const want = /^(\d{4})-(\d{2})$/.exec(r.url.searchParams.get('month') ?? '');
    const year = want ? Number(want[1]) : today.getUTCFullYear();
    const month = want ? Number(want[2]) - 1 : today.getUTCMonth();
    const first = new Date(Date.UTC(year, month, 1));
    const days = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    const lead = (first.getUTCDay() + 6) % 7; // Monday first
    const monthKey = (y: number, m: number) => `${new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7)}`;
    const byDay = new Map<number, GameEvent[]>();
    for (const w of waitingAdds) {
      const d = new Date(w.e.start * 1000);
      if (d.getUTCFullYear() === year && d.getUTCMonth() === month) {
        const list = byDay.get(d.getUTCDate()) ?? [];
        list.push({ id: `w${w.q.id}`, title: `${w.e.title} (waiting)`, detail: w.e.detail, start: w.e.start, host: w.q.byName });
        byDay.set(d.getUTCDate(), list);
      }
    }
    for (const e of events) {
      const d = new Date(e.start * 1000);
      if (d.getUTCFullYear() === year && d.getUTCMonth() === month) {
        const list = byDay.get(d.getUTCDate()) ?? [];
        list.push(e);
        byDay.set(d.getUTCDate(), list);
      }
    }
    const todayKey = today.getUTCFullYear() === year && today.getUTCMonth() === month ? today.getUTCDate() : -1;
    const cells: Html[] = [];
    for (let i = 0; i < lead; i++) cells.push(html`<div class="cal-cell empty"></div>`);
    for (let d = 1; d <= days; d++) {
      const list = (byDay.get(d) ?? []).sort((a, b) => a.start - b.start);
      const past = Date.UTC(year, month, d + 1) <= now();
      cells.push(html`<div class="cal-cell${d === todayKey ? ' today' : ''}${past ? ' past' : ''}"><span class="cal-day">${d}</span>
        ${list.slice(0, 3).map((e) => html`<a class="cal-event${e.id.startsWith('w') ? ' waiting' : ''}" href="#e-${e.id}" title="${e.title}"><span>${fmtTime(e.start)}</span> ${e.title}</a>`)}
        ${list.length > 3 ? html`<span class="cal-more">+${list.length - 3} more</span>` : ''}</div>`);
    }
    const calendar = card(
      first.toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' }),
      html`<div class="cal">${DAY_NAMES.map((n) => html`<div class="cal-head">${n}</div>`)}${cells}</div>`,
      {
        action: html`<span class="btn-row"><a class="btn sm secondary" href="/events?month=${monthKey(year, month - 1)}">Previous</a><a class="btn sm secondary" href="/events">This month</a><a class="btn sm secondary" href="/events?month=${monthKey(year, month + 1)}">Next</a></span>`,
      },
    );
    const officer = has(r, 'events');
    const live = servers.servers.length;
    const list = card(
      'Upcoming',
      upcoming.length
        ? html`<ul class="list event-list">${upcoming.slice(0, 30).map(
            (e) => html`<li id="e-${e.id}"><span class="event-when"><b>${fmtTime(e.start)}</b><small>${fmtDay(e.start)}</small></span>
              <span class="grow"><span class="title">${e.title}</span><small class="muted">${e.detail ? `${e.detail} · ` : ''}by ${e.host}${e.unit ? ` · ${e.unit}` : ''} · #${e.id} · ${until(e.start)}</small></span>
              ${officer ? html`<form method="post" action="/events">${csrfField(r.session)}<input type="hidden" name="action" value="cancel"><input type="hidden" name="id" value="${e.id}"><button class="danger sm">Cancel</button></form>` : ''}</li>`,
          )}</ul>`
        : empty('No events coming up', officer ? 'Schedule one with the form.' : undefined),
    );
    const waitingCard = waiting.length
      ? card(
          'Waiting for a game server',
          html`<p class="hint">No server was running when these were made. The bot sends them as soon as one starts (it checks every minute); the server then saves them as usual.</p>
          <ul class="list event-list">${waiting.map((x) => {
            const a = x.args as { start?: number; title?: string; detail?: string; eventId?: string };
            return html`<li id="e-w${x.id}"><span class="event-when">${a.start ? html`<b>${fmtTime(a.start)}</b><small>${fmtDay(a.start)}</small>` : html`<b>Cancel</b><small>#${a.eventId}</small>`}</span>
              <span class="grow"><span class="title">${x.act === 'event_add' ? a.title : `Cancel event #${a.eventId}`}</span><small class="muted">by ${x.byName} · waiting ${ago(now() - x.createdAt).replace(' ago', '')}</small></span>
              ${officer ? html`<form method="post" action="/events">${csrfField(r.session)}<input type="hidden" name="action" value="unqueue"><input type="hidden" name="id" value="${x.id}"><button class="secondary sm">Remove</button></form>` : ''}</li>`;
          })}</ul>`,
        )
      : '';
    const tomorrow = new Date(now() + 86400_000).toISOString().slice(0, 10);
    const form = officer
      ? card(
          'Schedule an event',
          html`${live ? '' : html`<p class="flash">No game server is running right now. You can still schedule: it waits here and goes to the game as soon as a server starts.</p>`}
          <form method="post" action="/events">${csrfField(r.session)}<input type="hidden" name="action" value="schedule">
            ${field('Title', 'ev-title', html`<input id="ev-title" name="title" maxlength="60" required placeholder="Defence of Wong Nai Chung Gap">`)}
            ${field('Details (optional)', 'ev-detail', html`<input id="ev-detail" name="detail" maxlength="120" placeholder="Muster at the parade ground">`)}
            <div class="fields">
              ${field('Date (UTC)', 'ev-date', html`<input id="ev-date" name="date" type="date" required value="${tomorrow}">`)}
              ${field('Time (UTC)', 'ev-time', html`<input id="ev-time" name="time" type="time" required value="19:00">`)}
            </div>
            <div class="btn-row"><button>Schedule</button><span class="muted">It shows in game and in every server’s Discord events, with a reminder 15 minutes before.</span></div>
          </form>`,
        )
      : '';
    return page(r, {
      title: 'Events',
      nav: 'events',
      body: html`${pageHead('Events', html`In-game events, the same list as <code>;events</code> and the Discord calendars. Times are UTC (now ${new Date(now()).toISOString().slice(11, 16)}).`)}
      <div class="grid-2 events-grid"><div class="stack">${calendar}</div><div class="stack">${form}${waitingCard}${list}</div></div>`,
    });
  }

  async function eventsAction(r: Req): Promise<void> {
    const f = r.form;
    const link = await services.links.get(r.session.user!.id); // fresh: they may have linked since signing in
    if (!link) throw new UserFacingError('Link your Roblox account first (/verify in Discord): in-game events are posted under it.');
    const actor = { d: r.session.user!.id, r: link.robloxId, n: link.robloxName, t: actorOf(r).tier };
    const byName = `${r.session.user!.globalName ?? r.session.user!.username} (dashboard)`;
    if (f.action === 'unqueue') {
      const gone = await services.eventQueue.remove(f.id ?? '');
      if (!gone) throw new UserFacingError('That was already sent, or removed.');
      await services.audit.record({ actorId: actor.d, actorName: byName, action: 'Removed a waiting event change', detail: gone.act === 'event_add' ? `Schedule "${(gone.args as { title: string }).title}"` : `Cancel #${(gone.args as { eventId: string }).eventId}`, ok: true });
      flash(r.session, 'ok', 'Removed. It won’t be sent.');
      return;
    }
    if (f.action === 'cancel') {
      const eventId = (f.id ?? '').trim();
      if (!/^\d{1,8}$/.test(eventId)) throw new UserFacingError('That isn’t an event number.');
      const res = await services.eventQueue.send('event_cancel', actor, { eventId }, byName);
      await services.audit.record({ actorId: actor.d, actorName: byName, action: `Cancel event #${eventId}`, detail: `Result: ${res.text}`, ok: res.ok });
      flash(r.session, res.ok ? 'ok' : 'bad', `Cancel event #${eventId}: ${res.text}`);
      return;
    }
    if (f.action !== 'schedule') throw new UserFacingError('Unknown action.');
    const title = (f.title ?? '').trim().slice(0, 60);
    const detail = (f.detail ?? '').trim().slice(0, 120);
    if (!title) throw new UserFacingError('Give the event a title.');
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(f.date ?? '');
    const t = /^(\d{2}):(\d{2})$/.exec(f.time ?? '');
    if (!m || !t) throw new UserFacingError('Pick a date and a time.');
    const start = Math.floor(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(t[1]), Number(t[2])) / 1000);
    const nowSec = Math.floor(now() / 1000);
    if (start < nowSec - 60) throw new UserFacingError('That time has already passed. Times are UTC.');
    if (start > nowSec + 60 * 86400) throw new UserFacingError('Events can be scheduled up to 60 days ahead.');
    const res = await services.eventQueue.send('event_add', actor, { start, title, detail }, byName);
    await services.audit.record({ actorId: actor.d, actorName: byName, action: 'Schedule event', detail: `${title}${detail ? ` — ${detail}` : ''} at ${new Date(start * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC\nResult: ${res.text}`, ok: res.ok });
    flash(r.session, res.ok ? 'ok' : 'bad', `${title}${res.eventId ? ` (#${res.eventId})` : ''}: ${res.text}`);
  }

  // ---------- trainings ----------

  const RECORDS_FRESH_MS = 60_000;
  async function freshList<T>(a: { lastRefresh: number; refresh(): Promise<number>; list(): Promise<T[]> }, what: string): Promise<T[]> {
    if (now() - a.lastRefresh > RECORDS_FRESH_MS) await a.refresh().catch((err) => services.logger.warn({ err }, `${what} refresh failed`));
    return a.list();
  }
  const syncedNote = (a: { lastRefresh: number; lastError: string | null }, count: number, noun: string) =>
    a.lastError
      ? badge(`Couldn't read the game: ${a.lastError.slice(0, 80)}`, 'bad')
      : html`<span class="muted">${a.lastRefresh ? `Synced ${ago(now() - a.lastRefresh)} · ` : ''}${count.toLocaleString('en-GB')} ${noun} kept</span>`;
  const minutes = (sec: number) => (sec >= 3600 ? `${Math.floor(sec / 3600)} h ${Math.round((sec % 3600) / 60)} min` : `${Math.max(1, Math.round(sec / 60))} min`);
  const top = <K,>(items: K[], n = 5) => {
    const counts = new Map<K, number>();
    for (const x of items) counts.set(x, (counts.get(x) ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
  };

  async function trainingsPage(r: Req): Promise<string> {
    const all = await freshList(services.trainings, 'trainings');
    const q = (r.url.searchParams.get('q') ?? '').trim().slice(0, 80).toLowerCase();
    const host = (r.url.searchParams.get('host') ?? '').trim().slice(0, 40);
    const member = Number(r.url.searchParams.get('member')) || 0;
    const rows = all.filter(
      (e) =>
        (!q || `${e.title ?? ''} ${e.pad ?? ''} ${e.host ?? ''}`.toLowerCase().includes(q)) &&
        (!host || e.host === host) &&
        (!member || e.hostId === member || (e.people ?? []).some((p) => p.id === member)),
    );
    const pages = Math.max(1, Math.ceil(rows.length / 25));
    const pageNo = Math.min(pages, Math.max(1, Number(r.url.searchParams.get('page')) || 1));
    const shown = rows.slice((pageNo - 1) * 25, pageNo * 25);
    const monthAgo = now() / 1000 - 30 * 86400;
    const recent = all.filter((e) => (e.start ?? 0) >= monthAgo);
    const people = recent.flatMap((e) => e.people ?? []);
    const results = people.filter((p) => p.result === 'Pass' || p.result === 'Fail');
    const passRate = results.length ? Math.round((results.filter((p) => p.result === 'Pass').length / results.length) * 100) : null;
    const topHosts = top(recent.map((e) => e.host ?? '?'));
    const topAttendees = top(people.map((p) => p.name ?? '?'));
    const hosts = [...new Set(all.map((e) => e.host ?? ''))].filter(Boolean).sort((a, b) => a.localeCompare(b));
    const memberName = member ? (await services.users.namesFor([member])).get(member)?.name ?? String(member) : '';
    const qs = (p: Record<string, string | number | undefined>) => {
      const u = new URLSearchParams();
      for (const [k, v] of Object.entries({ q, host, member: member || undefined, ...p })) if (v) u.set(k, String(v));
      const str = u.toString();
      return `/trainings${str ? `?${str}` : ''}`;
    };
    const RESULT: Record<string, Tone> = { Pass: 'ok', Fail: 'bad' };
    const opt = (v: string, label: string, cur: string) => html`<option value="${v}"${v === cur ? new Html(' selected') : ''}>${label}</option>`;
    const list = shown.map((e) => {
      const ppl = e.people ?? [];
      const passed = ppl.filter((p) => p.result === 'Pass').length;
      const failed = ppl.filter((p) => p.result === 'Fail').length;
      const len = e.ended && e.start ? e.ended - e.start : 0;
      return html`<details class="record">
        <summary>
          <span class="record-when"><b>${e.start ? new Date(e.start * 1000).toISOString().slice(0, 10) : '–'}</b><small>${e.start ? `${new Date(e.start * 1000).toISOString().slice(11, 16)} UTC · ${ago(now() - e.start * 1000)}` : ''}</small></span>
          <span class="grow"><span class="title">${e.title ?? 'Training'}</span><small class="muted">${e.pad ?? ''}${len ? ` · ${minutes(len)}` : ''}</small></span>
          <span class="record-host">${e.hostId ? html`<a href="/members/${e.hostId}">${e.host}</a>` : e.host ?? '?'}<small class="muted">${e.hostRole ?? ''}</small></span>
          <span class="record-count"><b>${ppl.length}</b> <small class="muted">attended</small>${passed || failed ? html`<small class="muted">${passed} passed · ${failed} failed</small>` : ''}</span>
        </summary>
        ${
          ppl.length
            ? html`<div class="table-wrap"><table><thead><tr><th>Name</th><th>Unit</th><th>Result</th><th>Stayed</th></tr></thead><tbody>
              ${ppl.map((p) => html`<tr${member && p.id === member ? new Html(' class="hl"') : ''}><td>${p.id ? html`<a href="/members/${p.id}">${p.name}</a>` : p.name}</td><td>${p.unit || html`<span class="muted">–</span>`}</td>
                <td>${p.result ? badge(p.result, RESULT[p.result] ?? 'muted') : html`<span class="muted">–</span>`}</td>
                <td>${p.left ? html`<span class="muted">left early</span>` : 'to the end'}</td></tr>`)}
              </tbody></table></div>`
            : html`<p class="muted">Nobody on the roll.</p>`
        }
      </details>`;
    });
    return page(r, {
      title: 'Trainings',
      nav: 'trainings',
      body: html`${pageHead('Trainings', html`Every training run in game, with who hosted it and who attended. ${syncedNote(services.trainings, all.length, 'trainings')}`)}
      <div class="stats">
        <div class="stat"><span class="stat-n">${recent.length}</span><span class="stat-l">trainings in 30 days</span></div>
        <div class="stat"><span class="stat-n">${new Set(people.map((p) => p.id ?? p.name)).size}</span><span class="stat-l">people trained in 30 days</span></div>
        <div class="stat"><span class="stat-n">${recent.length ? Math.round(people.length / recent.length) : 0}</span><span class="stat-l">average attendance</span></div>
        <div class="stat"><span class="stat-n">${passRate === null ? '–' : `${passRate}%`}</span><span class="stat-l">pass rate</span></div>
      </div>
      <div class="grid-2 records-grid">
        <section class="card flush">
          <form method="get" action="/trainings" class="toolbar">
            <div class="field grow"><label for="q">Search</label><span class="input-ic">${icon('search')}<input id="q" name="q" value="${q}" placeholder="Title, parade square or host"></span></div>
            <div class="field"><label for="host">Host</label><select id="host" name="host">${opt('', 'Anyone', host)}${hosts.map((h) => opt(h, h, host))}</select></div>
            ${member ? html`<input type="hidden" name="member" value="${member}">` : ''}
            <button>Filter</button>${q || host || member ? html`<a class="btn secondary" href="/trainings">Clear</a>` : ''}
          </form>
          ${member ? html`<p class="filter-note">Showing trainings <a href="/members/${member}">${memberName}</a> hosted or attended.</p>` : ''}
          ${
            shown.length
              ? html`<div class="records">${list}</div>
                ${pages > 1 ? html`<div class="pager"><span class="muted">${rows.length} trainings · page ${pageNo} of ${pages}</span><span class="btn-row">${pageNo > 1 ? html`<a class="btn sm secondary" href="${qs({ page: pageNo - 1 })}">Newer</a>` : ''}${pageNo < pages ? html`<a class="btn sm secondary" href="${qs({ page: pageNo + 1 })}">Older</a>` : ''}</span></div>` : ''}`
              : empty(all.length ? 'No trainings match' : 'No trainings yet', all.length ? 'Try a different search or clear the filters.' : 'Trainings run on the parade squares in game appear here.')
          }
        </section>
        <div class="stack">
          ${card('Most trainings hosted', topHosts.length ? html`<ol class="rank-list">${topHosts.map(([name, n]) => html`<li><a href="${qs({ host: name, page: undefined })}">${name}</a><span class="muted">${n}</span></li>`)}</ol>` : html`<p class="muted">Nothing in the last 30 days.</p>`, { action: html`<span class="muted">30 days</span>` })}
          ${card('Most trainings attended', topAttendees.length ? html`<ol class="rank-list">${topAttendees.map(([name, n]) => html`<li><span>${name}</span><span class="muted">${n}</span></li>`)}</ol>` : html`<p class="muted">Nothing in the last 30 days.</p>`, { action: html`<span class="muted">30 days</span>` })}
        </div>
      </div>
      <p class="muted">The game keeps its latest 100 trainings; the bot keeps a copy, so this history grows over time.</p>`,
    });
  }

  // ---------- military police ----------

  async function mpPage(r: Req): Promise<string> {
    const all = await freshList(services.arrests, 'arrests');
    const q = (r.url.searchParams.get('q') ?? '').trim().slice(0, 80).toLowerCase();
    const by = (r.url.searchParams.get('by') ?? '').trim().slice(0, 40);
    const who = Number(r.url.searchParams.get('who')) || 0;
    const rows = all.filter(
      (e) =>
        (!q || `${e.who ?? ''} ${e.by ?? ''} ${(e.charges ?? []).join(' ')} ${e.notes ?? ''}`.toLowerCase().includes(q)) &&
        (!by || e.by === by) &&
        (!who || e.whoId === who),
    );
    const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
    const pageNo = Math.min(pages, Math.max(1, Number(r.url.searchParams.get('page')) || 1));
    const shown = rows.slice((pageNo - 1) * PAGE_SIZE, pageNo * PAGE_SIZE);
    const weekAgo = now() / 1000 - 7 * 86400;
    const monthAgo = now() / 1000 - 30 * 86400;
    const month = all.filter((e) => (e.t ?? 0) >= monthAgo);
    const topCharges = top(month.flatMap((e) => e.charges ?? []));
    const topMps = top(month.map((e) => e.by ?? '?'));
    const repeat = top(month.map((e) => `${e.whoId ?? 0}|${e.who ?? '?'}`)).filter(([, n]) => n > 1);
    const mps = [...new Set(all.map((e) => e.by ?? ''))].filter(Boolean).sort((a, b) => a.localeCompare(b));
    const whoName = who ? (all.find((e) => e.whoId === who)?.who ?? String(who)) : '';
    const qs = (p: Record<string, string | number | undefined>) => {
      const u = new URLSearchParams();
      for (const [k, v] of Object.entries({ q, by, who: who || undefined, ...p })) if (v) u.set(k, String(v));
      const str = u.toString();
      return `/military-police${str ? `?${str}` : ''}`;
    };
    const opt = (v: string, label: string, cur: string) => html`<option value="${v}"${v === cur ? new Html(' selected') : ''}>${label}</option>`;
    return page(r, {
      title: 'Military police',
      nav: 'mp',
      body: html`${pageHead('Military police', html`Every arrest the military police made in game: who, the charges, the sentence and the MP. ${syncedNote(services.arrests, all.length, 'arrests')}`)}
      <div class="stats">
        <div class="stat"><span class="stat-n">${all.filter((e) => (e.t ?? 0) >= weekAgo).length}</span><span class="stat-l">arrests in 7 days</span></div>
        <div class="stat"><span class="stat-n">${month.length}</span><span class="stat-l">arrests in 30 days</span></div>
        <div class="stat"><span class="stat-n">${new Set(month.map((e) => e.by)).size}</span><span class="stat-l">MPs active in 30 days</span></div>
        <div class="stat"><span class="stat-n">${month.length ? Math.round(month.reduce((n, e) => n + (e.minutes ?? 0), 0) / month.length) : 0} min</span><span class="stat-l">average sentence</span></div>
      </div>
      <div class="grid-2 records-grid">
        <section class="card flush">
          <form method="get" action="/military-police" class="toolbar">
            <div class="field grow"><label for="q">Search</label><span class="input-ic">${icon('search')}<input id="q" name="q" value="${q}" placeholder="Name, charge or notes"></span></div>
            <div class="field"><label for="by">MP</label><select id="by" name="by">${opt('', 'Any MP', by)}${mps.map((m) => opt(m, m, by))}</select></div>
            ${who ? html`<input type="hidden" name="who" value="${who}">` : ''}
            <button>Filter</button>${q || by || who ? html`<a class="btn secondary" href="/military-police">Clear</a>` : ''}
          </form>
          ${who ? html`<p class="filter-note">Showing arrests of <a href="/members/${who}">${whoName}</a>.</p>` : ''}
          ${
            shown.length
              ? html`<div class="table-wrap"><table><thead><tr><th>When</th><th>Prisoner</th><th>Charges</th><th class="num">Sentence</th><th>MP</th></tr></thead><tbody>
                ${shown.map(
                  (e) => html`<tr>
                    <td class="nowrap">${e.t ? html`${new Date(e.t * 1000).toISOString().slice(0, 10)}<br><small class="muted">${new Date(e.t * 1000).toISOString().slice(11, 16)} UTC · ${ago(now() - e.t * 1000)}</small>` : '–'}</td>
                    <td>${e.whoId ? html`<a class="strong" href="/members/${e.whoId}">${e.who}</a>` : e.who ?? '?'}${e.whoId ? html` <a class="icon-btn" href="${qs({ who: e.whoId, page: undefined })}" title="Only ${e.who}" aria-label="Only ${e.who}">${icon('search', 'ic sm')}</a>` : ''}</td>
                    <td class="wrap"><span class="tags">${(e.charges ?? []).map((c) => badge(c, 'bad'))}</span>${e.notes ? html`<small class="muted">${e.notes}</small>` : ''}</td>
                    <td class="num nowrap">${e.minutes ?? 0} min</td>
                    <td>${e.by ?? '?'}</td></tr>`,
                )}</tbody></table></div>
                ${pages > 1 ? html`<div class="pager"><span class="muted">${rows.length} arrests · page ${pageNo} of ${pages}</span><span class="btn-row">${pageNo > 1 ? html`<a class="btn sm secondary" href="${qs({ page: pageNo - 1 })}">Newer</a>` : ''}${pageNo < pages ? html`<a class="btn sm secondary" href="${qs({ page: pageNo + 1 })}">Older</a>` : ''}</span></div>` : ''}`
              : empty(all.length ? 'No arrests match' : 'No arrests yet', all.length ? 'Try a different search or clear the filters.' : 'Arrests made by the military police in game appear here.')
          }
        </section>
        <div class="stack">
          ${card('Most common charges', topCharges.length ? html`<ol class="rank-list">${topCharges.map(([c, n]) => html`<li><a href="${qs({ q: c, page: undefined })}">${c}</a><span class="muted">${n}</span></li>`)}</ol>` : html`<p class="muted">Nothing in the last 30 days.</p>`, { action: html`<span class="muted">30 days</span>` })}
          ${card('Most arrests made', topMps.length ? html`<ol class="rank-list">${topMps.map(([m, n]) => html`<li><a href="${qs({ by: m, page: undefined })}">${m}</a><span class="muted">${n}</span></li>`)}</ol>` : html`<p class="muted">Nothing in the last 30 days.</p>`, { action: html`<span class="muted">30 days</span>` })}
          ${card('Arrested more than once', repeat.length ? html`<ol class="rank-list">${repeat.map(([k, n]) => {
            const [id, name] = k.split('|');
            return html`<li>${Number(id) ? html`<a href="${qs({ who: id, page: undefined })}">${name}</a>` : html`<span>${name}</span>`}<span class="muted">${n} times</span></li>`;
          })}</ol>` : html`<p class="muted">Nobody in the last 30 days.</p>`, { action: html`<span class="muted">30 days</span>` })}
        </div>
      </div>
      <p class="muted">The game keeps its latest 120 arrests; the bot keeps a copy, so this history grows over time. A player's own arrest record is also on their member page.</p>`,
    });
  }

  // ---------- audit log ----------

  interface AuditFilter {
    q: string;
    who: string;
    action: string;
    guild: string;
    src: 'all' | 'dashboard' | 'discord';
    page: number;
  }

  function readAuditFilter(u: URL): AuditFilter {
    const src = u.searchParams.get('src');
    return {
      q: (u.searchParams.get('q') ?? '').trim().slice(0, 100),
      who: (u.searchParams.get('who') ?? '').trim().slice(0, 30),
      action: (u.searchParams.get('action') ?? '').trim().slice(0, 80),
      guild: (u.searchParams.get('guild') ?? '').trim().slice(0, 25),
      src: src === 'dashboard' || src === 'discord' ? src : 'all',
      page: Math.max(1, Math.min(10_000, Number(u.searchParams.get('page')) || 1)),
    };
  }

  /** Entries this person may see (owners: all; admins: their servers, plus ones not tied to a server), filtered. */
  async function auditRows(r: Req, f: AuditFilter): Promise<StoredAudit[]> {
    const all = await services.audit.list();
    const mine = isOwner(r) ? null : new Set((await myGuilds(r)).map((g) => g.id));
    const q = f.q.toLowerCase();
    return all.filter(
      (e) =>
        (!mine || !e.guildId || mine.has(e.guildId)) &&
        (!f.who || e.actorId === f.who) &&
        (!f.action || e.action === f.action) &&
        (!f.guild || e.guildId === f.guild) &&
        (f.src === 'all' || (f.src === 'dashboard') === e.actorName.endsWith('(dashboard)')) &&
        (!q || `${e.actorName} ${e.action} ${e.target ?? ''} ${e.detail ?? ''}`.toLowerCase().includes(q)),
    );
  }

  /** Discord mentions in audit text, as names. */
  function mentionsToNames(text: string): string {
    const c = deps.client();
    return text
      .replace(/<@!?(\d{15,25})>/g, (_m, id: string) => `@${c?.users.cache.get(id)?.username ?? id}`)
      .replace(/<#(\d{15,25})>/g, (_m, id: string) => {
        for (const g of c?.guilds.cache.values() ?? []) {
          const ch = g.channels.cache.get(id);
          if (ch) return `#${ch.name}`;
        }
        return `#${id}`;
      })
      .replace(/<@&(\d{15,25})>/g, (_m, id: string) => {
        for (const g of c?.guilds.cache.values() ?? []) {
          const role = g.roles.cache.get(id);
          if (role) return `@${role.name}`;
        }
        return `@role`;
      });
  }

  const auditQuery = (f: AuditFilter, page?: number) => {
    const p = new URLSearchParams();
    if (f.q) p.set('q', f.q);
    if (f.who) p.set('who', f.who);
    if (f.action) p.set('action', f.action);
    if (f.guild) p.set('guild', f.guild);
    if (f.src !== 'all') p.set('src', f.src);
    if (page && page > 1) p.set('page', String(page));
    const str = p.toString();
    return str ? `?${str}` : '';
  };

  async function auditPage(r: Req): Promise<string> {
    const f = readAuditFilter(r.url);
    const visible = await auditRows(r, { ...f, q: '', who: '', action: '', guild: '', src: 'all' });
    const rows = await auditRows(r, f);
    const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
    const pageNo = Math.min(f.page, pages);
    const shown = rows.slice((pageNo - 1) * PAGE_SIZE, pageNo * PAGE_SIZE);
    const budget = { n: 15 };
    const actions = [...new Set(visible.map((e) => e.action))].sort();
    const people = [...new Map(visible.map((e) => [e.actorId, e.actorName.replace(/ \(dashboard\)$/, '')])).entries()].sort((a, b) => a[1].localeCompare(b[1]));
    const c = deps.client();
    const guilds = [...new Set(visible.map((e) => e.guildId).filter((x): x is string => !!x))].map((id) => ({ value: id, label: c?.guilds.cache.get(id)?.name ?? id }));
    const opt = (v: string, label: string, cur: string) => html`<option value="${v}"${v === cur ? new Html(' selected') : ''}>${label}</option>`;
    const body = await Promise.all(
      shown.map(async (e) => {
        const dash = e.actorName.endsWith('(dashboard)');
        return html`<tr>
          <td class="nowrap" title="${utc(e.t)}">${ago(now() - e.t)}<br><small class="muted">${utc(e.t).slice(5)}</small></td>
          <td>${faceHtml(await face(e.actorId, budget), e.actorName.replace(/ \(dashboard\)$/, ''))}</td>
          <td>${badge(e.action, e.ok ? 'muted' : 'bad')} ${dash ? badge('dashboard', 'info') : ''}</td>
          <td class="wrap">${e.target ? html`<b>${mentionsToNames(e.target)}</b><br>` : ''}<span class="cmd">${mentionsToNames(e.detail ?? '').slice(0, 400)}</span></td>
          <td class="nowrap">${e.guildId ? (c?.guilds.cache.get(e.guildId)?.name ?? e.guildId) : html`<span class="muted">–</span>`}</td>
        </tr>`;
      }),
    );
    return page(r, {
      title: 'Audit log',
      nav: 'audit',
      body: html`${pageHead('Audit log', 'Every staff action through the bot and this dashboard: promotions, bans, posts, settings and more. Newest first; the latest 20,000 are kept.', html`<a class="btn secondary" href="/audit.csv${auditQuery({ ...f, page: 1 })}">Download CSV</a>`)}
      <section class="card flush">
        <form method="get" action="/audit" class="toolbar">
          <div class="field grow"><label for="q">Search</label><span class="input-ic">${icon('search')}<input id="q" name="q" value="${f.q}" placeholder="Name, action or details"></span></div>
          <div class="field"><label for="who">Who</label><select id="who" name="who">${opt('', 'Everyone', f.who)}${people.map(([id, name]) => opt(id, name, f.who))}</select></div>
          <div class="field"><label for="action">Action</label><select id="action" name="action">${opt('', 'All actions', f.action)}${actions.map((a) => opt(a, a, f.action))}</select></div>
          ${guilds.length ? html`<div class="field"><label for="guild">Server</label><select id="guild" name="guild">${opt('', 'All servers', f.guild)}${guilds.map((g) => opt(g.value, g.label, f.guild))}</select></div>` : ''}
          <div class="field"><label for="src">From</label><select id="src" name="src">${opt('all', 'Discord and dashboard', f.src)}${opt('discord', 'Discord', f.src)}${opt('dashboard', 'Dashboard', f.src)}</select></div>
          <button>Filter</button>${f.q || f.who || f.action || f.guild || f.src !== 'all' ? html`<a class="btn secondary" href="/audit">Clear</a>` : ''}
        </form>
        ${
          shown.length
            ? html`<div class="table-wrap"><table><thead><tr><th>When</th><th>Who</th><th>Action</th><th>Details</th><th>Server</th></tr></thead><tbody>${body}</tbody></table></div>
              <div class="pager"><span class="muted">${rows.length.toLocaleString('en-GB')} entr${rows.length === 1 ? 'y' : 'ies'} · page ${pageNo} of ${pages}</span>
              <span class="btn-row">${pageNo > 1 ? html`<a class="btn sm secondary" href="/audit${auditQuery(f, pageNo - 1)}">Newer</a>` : ''}${pageNo < pages ? html`<a class="btn sm secondary" href="/audit${auditQuery(f, pageNo + 1)}">Older</a>` : ''}</span></div>`
            : empty(visible.length ? 'Nothing matches' : 'Nothing recorded yet', visible.length ? 'Try a different search or clear the filters.' : 'Staff actions show up here as they happen.')
        }
      </section>`,
    });
  }

  async function auditCsv(r: Req): Promise<Raw> {
    const rows = await auditRows(r, readAuditFilter(r.url));
    const c = deps.client();
    const lines = [['time_utc', 'discord_id', 'name', 'action', 'target', 'detail', 'ok', 'server'].join(',')];
    for (const e of rows) lines.push([utc(e.t), e.actorId, e.actorName, e.action, e.target ?? '', mentionsToNames(e.detail ?? ''), e.ok ? 'yes' : 'no', e.guildId ? (c?.guilds.cache.get(e.guildId)?.name ?? e.guildId) : ''].map(csvCell).join(','));
    return new Raw(lines.join('\r\n') + '\r\n', 'text/csv; charset=utf-8', { 'content-disposition': 'attachment; filename="hk1941-audit-log.csv"' });
  }

  // ---------- access: roles, people and permissions ----------

  const STAFF_OPTIONS: Option[] = ([1, 2, 3, 4, 5] as const).map((t) => ({ value: String(t), label: `${t} · ${TIER_NAMES[t]} and up` }));
  const ruleText = (role: RoleDef, ranks: GroupRole[]) => {
    const parts: string[] = [];
    if (role.rule?.armyRank) parts.push(`${ranks.find((x) => x.rank === role.rule!.armyRank)?.name ?? `Rank ${role.rule.armyRank}`} and up`);
    if (role.rule?.staffTier) parts.push(`staff tier ${role.rule.staffTier}+`);
    return parts.join(' or ');
  };
  const slug = (name: string) =>
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 30) || 'role';

  async function accessRoute(r: Req): Promise<string | Redirect> {
    const path = r.url.pathname;
    const roleMatch = /^\/access\/role\/([a-z0-9-]{1,40})$/.exec(path);
    const personMatch = /^\/access\/person\/(\d{15,25})$/.exec(path);
    if (r.method !== 'POST') {
      if (roleMatch) return accessRolePage(r, roleMatch[1]!);
      if (personMatch) return accessPersonPage(r, personMatch[1]!);
      if (path === '/access') return accessPage(r);
      throw new NotFound();
    }
    let back = path;
    try {
      if (roleMatch) back = await accessRoleAction(r, roleMatch[1]!);
      else if (personMatch) back = await accessPersonAction(r, personMatch[1]!);
      else if (path === '/access') back = await accessAction(r);
      else throw new NotFound();
    } catch (err) {
      if (!(err instanceof UserFacingError)) throw err;
      flash(r.session, 'bad', err.message);
    }
    return new Redirect(back);
  }

  async function accessPage(r: Req): Promise<string> {
    const settings = await accessStore.get();
    const ranks = (await services.groups.listRoles(services.config.roblox.armyGroupId).catch(() => [] as GroupRole[])).filter((x) => x.rank > 0);
    const roles = [...settings.roles].sort((a, b) => b.priority - a.priority);
    const groupNames = new Map((await groupViews()).map((g) => [g.groupId, g.name]));
    const budget = { n: 15 };
    const people = await Promise.all(
      Object.entries(settings.people)
        .sort((a, b) => (roles.findIndex((x) => x.id === a[1].role) + 1 || 99) - (roles.findIndex((x) => x.id === b[1].role) + 1 || 99))
        .map(async ([id, p]) => {
          const link = await services.links.get(id).catch(() => null);
          const role = settings.roles.find((x) => x.id === p.role);
          const extras = [
            ...(p.allow ?? []).map((x) => `+${x}`),
            ...(p.deny ?? []).map((x) => `−${x}`),
          ];
          return html`<tr><td>${faceHtml(await face(id, budget), html`<code>${id}</code>`)}</td>
            <td>${link ? html`<a href="/members/${link.robloxId}">${link.robloxName}</a>` : html`<span class="muted">not linked</span>`}</td>
            <td>${p.role === 'none' ? badge('Blocked', 'bad') : badge(role?.name ?? p.role, 'accent')}${p.note ? html`<br><small class="muted">${p.note}</small>` : ''}</td>
            <td class="wrap">${extras.length ? html`<code>${extras.join(' ')}</code>` : html`<span class="muted">–</span>`}${p.scope?.length ? html`<br><small class="muted">Only sees: ${p.scope.map((g) => groupNames.get(g) ?? g).join(', ')}</small>` : ''}${p.groups?.length ? html`<br><small class="muted">Also manages: ${p.groups.map((g) => groupNames.get(g) ?? g).join(', ')}</small>` : ''}</td>
            <td class="nowrap muted">${p.by} · ${ago(now() - p.at)}</td>
            <td class="right"><a class="btn sm secondary" href="/access/person/${id}">Edit</a></td></tr>`;
        }),
    );
    const owners = await Promise.all(cfg.adminIds.map(async (id) => faceHtml(await face(id, budget))));
    return page(r, {
      title: 'Access',
      nav: 'access',
      body: html`${pageHead('Access', 'Who can sign in to the dashboard and what they can do. Everyone signs in with Discord and needs a linked Roblox account (/verify). Access is checked again every few minutes, so rank changes carry over.')}
      ${card(
        'Roles',
        html`<div class="table-wrap"><table><thead><tr><th>Role</th><th>Can</th><th>Given automatically to</th><th class="num">Priority</th><th></th></tr></thead><tbody>
          ${roles.map(
            (role) => html`<tr><td><b>${role.name}</b>${role.builtIn ? html` <small class="muted">built in</small>` : ''}</td>
              <td class="wrap"><small>${role.perms.length ? role.perms.join(', ') : html`<span class="muted">nothing</span>`}</small></td>
              <td>${ruleText(role, ranks) || html`<span class="muted">nobody (only by hand)</span>`}</td>
              <td class="num">${role.priority}</td>
              <td class="right"><a class="btn sm secondary" href="/access/role/${role.id}">Edit</a></td></tr>`,
          )}
          <tr><td><b>Owner</b></td><td><small>everything, and rank changes aren’t limited by their own rank</small></td><td>${owners}</td><td></td><td class="right"><small class="muted">DASHBOARD_ADMIN_IDS</small></td></tr>
        </tbody></table></div>
        <form method="post" action="/access" class="row">${csrfField(r.session)}<input type="hidden" name="action" value="new-role">
          ${field('New role', 'roleName', html`<input id="roleName" name="name" maxlength="40" required placeholder="e.g. Recruiter, Training officer">`)}
          <button class="secondary">Create role</button></form>
        <p class="hint">When someone meets several roles’ rules, the one with the highest priority wins. A person set by hand below always gets what’s set for them.</p>`,
      )}
      ${card(
        'People',
        html`${people.length ? html`<div class="table-wrap"><table><thead><tr><th>Discord</th><th>Roblox</th><th>Role</th><th>Changes to the role</th><th>Set by</th><th></th></tr></thead><tbody>${people}</tbody></table></div>` : html`<p class="muted">Nobody set by hand yet.</p>`}
        <form method="post" action="/access" class="row">${csrfField(r.session)}<input type="hidden" name="action" value="add-person">
          ${field('Discord user ID', 'discordId', html`<input id="discordId" name="discordId" pattern="\\d{15,25}" required placeholder="Right-click them in Discord → Copy User ID">`)}
          <button class="secondary">Set up this person</button></form>
        <p class="hint">Give someone a role regardless of their rank, allow or take away single permissions, limit which groups they see, or block them.</p>`,
      )}
      ${card(
        'Members',
        html`<form method="post" action="/access">${csrfField(r.session)}<input type="hidden" name="action" value="members">
          <label class="check"><input type="checkbox" name="memberRecords" value="1"${settings.memberRecords !== false ? new Html(' checked') : ''}> Any member with a linked Roblox account can sign in to see their own service record (My service record), and nothing else</label>
          <div class="btn-row"><button class="secondary">Save</button></div></form>`,
      )}
      ${card(
        'Group limits',
        html`<form method="post" action="/access">${csrfField(r.session)}<input type="hidden" name="action" value="scope">
          <label class="check"><input type="checkbox" name="scopeByMembership" value="1"${settings.scopeByMembership ? new Html(' checked') : ''}> People without “See every group” only see the groups they’re a member of on Roblox (unless their own list says otherwise)</label>
          <div class="btn-row"><button class="secondary">Save</button></div></form>`,
      )}
      ${card(
        'Delete someone’s data',
        html`<p class="muted">For a data deletion request (see the <a href="/privacy" target="_blank" rel="noopener">privacy page</a>). Removes their account link, leave requests, division applications, promotion requests about them, and every ticket they opened with its transcript. The audit log and rank history stay, as the privacy page says. Give either ID; a linked account fills in the other.</p>
        <form method="post" action="/access">${csrfField(r.session)}<input type="hidden" name="action" value="forget">
          <div class="fields">
            ${field('Discord user ID', 'forgetDiscord', html`<input id="forgetDiscord" name="discordId" pattern="\\d{15,25}" placeholder="Right-click them → Copy User ID">`)}
            ${field('Roblox username or ID', 'forgetRoblox', html`<input id="forgetRoblox" name="roblox" maxlength="40" placeholder="e.g. Pte_Jones">`)}
          </div>
          <label class="check"><input type="checkbox" name="confirm" value="1" required> Delete it for good (it can’t be undone)</label>
          <div class="btn-row"><button class="danger">Delete their data</button></div></form>`,
      )}`,
    });
  }

  async function accessAction(r: Req): Promise<string> {
    const f = r.form;
    const by = r.session.user!.globalName ?? r.session.user!.username;
    const settings = await accessStore.get();
    if (f.action === 'new-role') {
      const name = (f.name ?? '').trim().slice(0, 40);
      if (!name) throw new UserFacingError('Give the role a name.');
      let id = slug(name);
      while (settings.roles.some((x) => x.id === id) || id === 'owner' || id === 'none') id = `${slug(name).slice(0, 26)}-${Math.floor(Math.random() * 1000)}`;
      settings.roles.push({ id, name, perms: ['view'], priority: 15 });
      await accessStore.set(settings);
      await audit(r, 'Dashboard role created', name);
      flash(r.session, 'ok', `Created ${name}. Pick what it can do.`);
      return `/access/role/${id}`;
    }
    if (f.action === 'add-person') {
      const id = (f.discordId ?? '').trim();
      if (!/^\d{15,25}$/.test(id)) throw new UserFacingError('That isn’t a Discord user ID.');
      if (cfg.adminIds.includes(id)) throw new UserFacingError('That’s an owner; owners are set on the server (DASHBOARD_ADMIN_IDS).');
      return `/access/person/${id}`;
    }
    if (f.action === 'members') {
      settings.memberRecords = f.memberRecords === '1' ? undefined : false;
      await accessStore.set(settings);
      await audit(r, 'Dashboard member sign-in changed', settings.memberRecords === false ? 'Off' : 'On');
      flash(r.session, 'ok', settings.memberRecords === false ? 'Saved. Members without dashboard access can’t sign in now (within a few minutes for anyone signed in).' : 'Saved. Members can sign in to see their own record.');
      return '/access';
    }
    if (f.action === 'scope') {
      settings.scopeByMembership = f.scopeByMembership === '1' || undefined;
      await accessStore.set(settings);
      await audit(r, 'Dashboard group limits changed', settings.scopeByMembership ? 'Only their own groups' : 'Off');
      flash(r.session, 'ok', 'Saved. It applies the next time each person’s access is checked (within a few minutes).');
      return '/access';
    }
    if (f.action === 'forget') {
      if (f.confirm !== '1') throw new UserFacingError('Tick the box to confirm.');
      const discordId = (f.discordId ?? '').trim() || undefined;
      if (discordId && !/^\d{15,25}$/.test(discordId)) throw new UserFacingError('That isn’t a Discord user ID.');
      const rb = (f.roblox ?? '').trim();
      let robloxId: number | undefined;
      if (rb) {
        if (/^\d{1,15}$/.test(rb)) robloxId = Number(rb);
        else {
          const u = await services.users.resolve(rb);
          if (!u) throw new UserFacingError(`No Roblox user called "${rb.slice(0, 40)}".`);
          robloxId = u.id;
        }
      }
      if (!discordId && !robloxId) throw new UserFacingError('Give a Discord user ID or a Roblox username.');
      const done = await forgetPerson(services, { discordId, robloxId });
      const text = describeForget(done);
      // the audit line names the IDs only, so the request itself can be shown to have been done
      await audit(r, 'Data deleted on request', `${done.discordId ? `Discord ${done.discordId}` : ''}${done.discordId && done.robloxId ? ', ' : ''}${done.robloxId ? `Roblox ${done.robloxId}` : ''}: ${text}`);
      flash(r.session, 'ok', text);
      return '/access';
    }
    void by;
    throw new UserFacingError('Unknown action.');
  }

  async function accessRolePage(r: Req, id: string): Promise<string> {
    const settings = await accessStore.get();
    const role = settings.roles.find((x) => x.id === id);
    if (!role) throw new NotFound();
    const ranks = (await services.groups.listRoles(services.config.roblox.armyGroupId).catch(() => [] as GroupRole[])).filter((x) => x.rank > 0 && x.rank < 255);
    const holders = Object.entries(settings.people).filter(([, p]) => p.role === id).length;
    return page(r, {
      title: `Role: ${role.name}`,
      nav: 'access',
      body: html`${pageHead(role.name, html`<a href="/access">Access</a> / Role${role.builtIn ? ' (built in)' : ''}`)}
      <form method="post" action="/access/role/${id}">${csrfField(r.session)}<input type="hidden" name="action" value="save">
      ${card(
        'Name and who gets it',
        html`<div class="fields">
          ${field('Name', 'name', html`<input id="name" name="name" maxlength="40" required value="${role.name}">`)}
          ${field('Priority', 'priority', html`<input id="priority" name="priority" type="number" min="0" max="999" value="${role.priority}">`, 'Higher wins when someone meets several roles’ rules.')}
          ${field('Given to army rank', 'armyRank', select('armyRank', ranks.map((x) => ({ value: String(x.rank), label: `${x.rank} · ${x.name} and up` })), role.rule?.armyRank ? String(role.rule.armyRank) : undefined, { none: '— not by rank —' }))}
          ${field('Or in-game staff tier', 'staffTier', select('staffTier', STAFF_OPTIONS, role.rule?.staffTier ? String(role.rule.staffTier) : undefined, { none: '— not by staff tier —' }))}
        </div><p class="hint">Leave both off to give this role only by hand (on a person’s page). ${holders ? `${holders} ${holders === 1 ? 'person has' : 'people have'} it by hand.` : ''}</p>`,
      )}
      ${card(
        'What this role can do',
        html`<div class="perm-grid">${PERMS.map(
          ([key, hint]) => html`<label class="perm"><input type="checkbox" name="p_${key}" value="1"${role.perms.includes(key) ? new Html(' checked') : ''}><span><b>${key}</b><small>${hint}</small></span></label>`,
        )}</div>`,
      )}
      <div class="btn-row"><button>Save role</button><a class="btn ghost" href="/access">Back</a></div>
      </form>
      ${
        role.builtIn
          ? ''
          : card(
              'Delete',
              html`<form method="post" action="/access/role/${id}" class="row">${csrfField(r.session)}
                <label class="check"><input type="checkbox" name="confirm" value="1" required> Delete this role${holders ? ` (the ${holders} ${holders === 1 ? 'person' : 'people'} with it lose their access until given another role)` : ''}</label>
                <button class="danger" name="action" value="delete">Delete role</button></form>`,
            )
      }`,
    });
  }

  async function accessRoleAction(r: Req, id: string): Promise<string> {
    const f = r.form;
    const settings = await accessStore.get();
    const role = settings.roles.find((x) => x.id === id);
    if (!role) throw new NotFound();
    if (f.action === 'delete') {
      if (role.builtIn) throw new UserFacingError('Built-in roles can’t be deleted; take their permissions away instead.');
      if (f.confirm !== '1') throw new UserFacingError('Tick the box to confirm.');
      settings.roles = settings.roles.filter((x) => x.id !== id);
      for (const p of Object.values(settings.people)) if (p.role === id) p.role = 'none';
      await accessStore.set(settings);
      await audit(r, 'Dashboard role deleted', role.name);
      flash(r.session, 'ok', `Deleted ${role.name}.`);
      return '/access';
    }
    if (f.action !== 'save') throw new UserFacingError('Unknown action.');
    const name = (f.name ?? '').trim().slice(0, 40);
    if (!name) throw new UserFacingError('Give the role a name.');
    const num = (v: string | undefined, max: number) => {
      const n = Number(v);
      return Number.isInteger(n) && n >= 1 && n <= max ? n : undefined;
    };
    role.name = name;
    role.priority = Math.max(0, Math.min(999, Math.floor(Number(f.priority) || 0)));
    const rule = { armyRank: num(f.armyRank, 254), staffTier: num(f.staffTier, 5) };
    role.rule = rule.armyRank || rule.staffTier ? rule : undefined;
    role.perms = PERM_KEYS.filter((k) => f[`p_${k}`] === '1');
    if (role.perms.length && !role.perms.includes('view')) role.perms.unshift('view'); // nothing works without signing in
    await accessStore.set(settings);
    await audit(r, 'Dashboard role changed', `${role.name}: ${role.perms.join(', ') || 'nothing'}${role.rule ? `; ${ruleText(role, [])}` : ''}`);
    flash(r.session, 'ok', `Saved ${role.name}. It applies to everyone with it the next time their access is checked (within a few minutes).`);
    return `/access/role/${id}`;
  }

  async function accessPersonPage(r: Req, id: string): Promise<string> {
    if (cfg.adminIds.includes(id)) throw new UserFacingError('That’s an owner; owners are set on the server (DASHBOARD_ADMIN_IDS).');
    const settings = await accessStore.get();
    const p: PersonAccess | undefined = settings.people[id];
    const link = await services.links.get(id).catch(() => null);
    const who = await face(id);
    const roles = [...settings.roles].sort((a, b) => b.priority - a.priority);
    const current = p?.role ?? '';
    const roleNow = settings.roles.find((x) => x.id === current);
    const views = await groupViews();
    const now_ = await checkAccess(services, accessStore, id, cfg.adminIds).catch(() => null);
    const tri = (key: Perm) => {
      const v = p?.allow?.includes(key) ? 'allow' : p?.deny?.includes(key) ? 'deny' : '';
      const base = roleNow?.perms.includes(key);
      return html`<tr><td><b>${key}</b><br><small class="muted">${PERM_HINT[key]}</small></td>
        <td class="nowrap">${roleNow ? (base ? badge('Yes', 'ok') : badge('No', 'muted')) : html`<span class="muted">–</span>`}</td>
        <td><select name="o_${key}" class="role-pick">
          <option value=""${v === '' ? new Html(' selected') : ''}>As the role says</option>
          <option value="allow"${v === 'allow' ? new Html(' selected') : ''}>Allow</option>
          <option value="deny"${v === 'deny' ? new Html(' selected') : ''}>Deny</option>
        </select></td></tr>`;
    };
    return page(r, {
      title: `Access: ${who.name}`,
      nav: 'access',
      body: html`${pageHead(who.name, html`<a href="/access">Access</a> / Person · <code>${id}</code>${link ? html` · Roblox <a href="/members/${link.robloxId}">${link.robloxName}</a>` : ' · no linked Roblox account (they need /verify to sign in)'}`)}
      ${now_ ? html`<p class="flash">Right now: <b>${now_.roleName}</b> (${now_.why}). Can: ${now_.perms.length ? now_.perms.join(', ') : 'nothing'}.</p>` : ''}
      <form method="post" action="/access/person/${id}">${csrfField(r.session)}<input type="hidden" name="action" value="save">
      ${card(
        'Role',
        html`<div class="fields">
          ${field('Role', 'role', html`<select id="role" name="role"><option value="">— by the rules (army rank / staff tier) —</option>${roles.map((x) => html`<option value="${x.id}"${current === x.id ? new Html(' selected') : ''}>${x.name}</option>`)}<option value="none"${current === 'none' ? new Html(' selected') : ''}>Blocked: no access</option></select>`)}
          ${field('Note (optional)', 'note', html`<input id="note" name="note" maxlength="80" value="${p?.note ?? ''}" placeholder="e.g. Royal Rifles OC">`)}
        </div><p class="hint">“By the rules” removes anything set here: they get whatever role their rank or staff tier gives them.</p>`,
      )}
      ${card(
        'Single permissions',
        html`<p class="hint">Change single permissions for this person only, on top of their role.</p>
        <div class="table-wrap"><table><thead><tr><th>Permission</th><th>Their role has it</th><th>For this person</th></tr></thead><tbody>${PERM_KEYS.map(tri)}</tbody></table></div>`,
        { flush: false },
      )}
      ${card(
        'Groups',
        html`<fieldset class="group-picks"><legend>Only sees these groups (leave all unticked for no limit)</legend>${views.map((g) => html`<label class="check"><input type="checkbox" name="s_${g.groupId}" value="1"${p?.scope?.includes(g.groupId) ? new Html(' checked') : ''}> ${g.name}</label>`)}</fieldset>
        <fieldset class="group-picks"><legend>May change ranks in (with “rank.change”), as well as groups whose rule they meet</legend>${views.map((g) => html`<label class="check"><input type="checkbox" name="g_${g.groupId}" value="1"${p?.groups?.includes(g.groupId) ? new Html(' checked') : ''}> ${g.name}</label>`)}</fieldset>`,
      )}
      <div class="btn-row"><button>Save</button><a class="btn ghost" href="/access">Back</a></div>
      </form>`,
    });
  }

  async function accessPersonAction(r: Req, id: string): Promise<string> {
    const f = r.form;
    if (f.action !== 'save') throw new UserFacingError('Unknown action.');
    if (cfg.adminIds.includes(id)) throw new UserFacingError('That’s an owner; owners are set on the server (DASHBOARD_ADMIN_IDS).');
    const by = r.session.user!.globalName ?? r.session.user!.username;
    const settings = await accessStore.get();
    const role = (f.role ?? '').trim();
    const allow = PERM_KEYS.filter((k) => f[`o_${k}`] === 'allow');
    const deny = PERM_KEYS.filter((k) => f[`o_${k}`] === 'deny');
    const pick = (prefix: string) =>
      Object.keys(f)
        .filter((k) => new RegExp(`^${prefix}_\\d{1,15}$`).test(k) && f[k] === '1')
        .map((k) => Number(k.slice(prefix.length + 1)));
    const scope = pick('s');
    const groups = pick('g');
    const note = (f.note ?? '').trim().slice(0, 80) || undefined;
    if (!role) {
      if (allow.length || deny.length || scope.length || groups.length) throw new UserFacingError('Pick a role to go with these changes, or clear them to use the rules.');
      delete settings.people[id];
      await accessStore.set(settings);
      await audit(r, 'Dashboard access removed', `<@${id}> (back to the rules)`);
      flash(r.session, 'ok', 'Removed. The rules decide their role now.');
      return '/access';
    }
    if (role !== 'none' && !settings.roles.some((x) => x.id === role)) throw new UserFacingError('Pick a role.');
    const entry: PersonAccess = { role, by, at: now(), note };
    if (allow.length) entry.allow = allow;
    if (deny.length) entry.deny = deny;
    if (scope.length) entry.scope = scope;
    if (groups.length) entry.groups = groups;
    settings.people[id] = entry;
    await accessStore.set(settings);
    const roleName = role === 'none' ? 'Blocked' : settings.roles.find((x) => x.id === role)!.name;
    await audit(r, 'Dashboard access set', `<@${id}> → ${roleName}${allow.length ? `; allow ${allow.join(', ')}` : ''}${deny.length ? `; deny ${deny.join(', ')}` : ''}`);
    flash(r.session, 'ok', `Saved: ${roleName}. It applies the next time their access is checked (within a few minutes).`);
    return `/access/person/${id}`;
  }

  // ---------- my service record (any linked member) ----------

  async function myRecordPage(r: Req): Promise<string> {
    const id = r.access?.robloxId;
    if (!id) {
      return page(r, {
        title: 'My service record',
        nav: 'me',
        body: html`${pageHead('My service record')}${card(null, empty('No linked Roblox account', 'Link one with /verify in our Discord, then sign out and back in.'))}`,
      });
    }
    const army = services.config.roblox.armyGroupId;
    const [user, rank, roles, profile, ban, heads, history, staff, theirs, apps, views] = await Promise.all([
      services.users.getById(id).catch(() => null),
      services.groups.rankIn(army, id).catch(() => null),
      services.groups.listRoles(army).catch(() => [] as GroupRole[]),
      services.profiles.get(id).catch(() => null),
      services.global.ban(id).catch(() => null),
      services.users.headshots([id]).catch(() => new Map<number, string>()),
      services.promotionLog.list(id),
      services.global.staff().catch(() => ({}) as Record<string, { tier?: number }>),
      services.groups.userRanks(id).catch(() => []),
      services.applications.list({ robloxId: id }),
      groupViews(),
    ]);
    const name = user?.name ?? r.access?.robloxName ?? String(id);
    const d = profile?.data;
    const nowSec = now() / 1000;
    const st = d && rank ? standing(d, rank.rank) : null;
    const staffTier = staff[String(id)]?.tier;
    const banned = ban && (ban.untilT === 0 || ban.untilT > nowSec);
    const date = (sec?: number) => (sec ? new Date(sec * 1000).toISOString().slice(0, 10) : '–');

    const head = html`<header class="page-head member-head">
      <div class="server-top">${heads.get(id) ? html`<img class="member-img" src="${heads.get(id)}" alt="" width="72" height="72">` : html`<span class="server-ph">${initials(name)}</span>`}
        <div><h1>${name}</h1><p class="sub">${rank?.rank ? html`<b>${rank.roleName}</b>` : 'Not in the army group yet'}${staffTier ? html` · ${badge(`Staff · ${TIER_NAMES[staffTier as StaffTier] ?? staffTier}`, 'info')}` : ''}${banned ? html` · ${badge('Banned', 'bad')}` : ''}${d && d.mp.jailLeft > 0 ? html` · ${badge('In jail', 'warn')}` : ''}</p>
        <p class="sub">Your own record, as the game and the bot have it. Only you and staff can see it.</p></div>
      </div></header>`;

    const nextCard = card(
      'Next rank',
      st?.next
        ? html`<div class="progress-grid">
            <div><span class="label">Next on the ladder</span><b>${st.next.next}</b> ${st.eligible ? badge('Ready', 'ok') : badge(`${Math.round(progressOf({ points: st.points, trainings: st.next.haveTrainings, next: st.next }) * 100)}%`, 'muted')}</div>
            <div><span class="label">Points</span>${bar(st.points, st.next.points)}</div>
            <div><span class="label">Trainings</span>${bar(st.next.haveTrainings, st.next.trainings)}</div>
          </div>
          <p class="next-need">${
            st.eligible
              ? 'You meet the requirements. An officer can put you forward for promotion.'
              : [
                  st.points < st.next.points ? `${st.next.points - st.points} more points` : '',
                  st.next.haveTrainings < st.next.trainings ? `${st.next.trainings - st.next.haveTrainings} more training${st.next.trainings - st.next.haveTrainings === 1 ? '' : 's'}` : '',
                ]
                  .filter(Boolean)
                  .join(' and ') + ` to reach ${st.next.next}.`
          }</p>`
        : html`<p class="muted">${rank?.rank ? 'You’re past the points ladder: officer ranks are by selection.' : 'Join the army group on Roblox to start on the ladder.'}${!d ? ' Play once to start your service record.' : ''}</p>`,
    );

    const divisions = views
      .filter((g) => !g.isArmy)
      .map((g) => ({ g, mine: theirs.find((x) => x.groupId === g.groupId) }))
      .filter((x) => x.mine && x.mine.rank > 0);
    const divisionsCard = divisions.length
      ? card('Divisions', html`<ul class="list">${divisions.map((x) => html`<li><span class="grow"><b>${x.g.name}</b></span><span class="muted">${x.mine!.roleName}</span></li>`)}</ul>`)
      : '';

    const rankHistory = history.length
      ? card('Rank changes', html`<ul class="list compact">${history.slice(0, 15).map((e) => html`<li><span class="grow">${e.from} → <b>${e.to}</b></span><span class="muted nowrap">${date(e.t / 1000)}</span></li>`)}</ul>`)
      : '';

    const appsCard = apps.length
      ? card(
          'Applications',
          html`<ul class="list compact">${apps.slice(0, 10).map(
            (a) => html`<li><span class="grow"><b>${a.groupName}</b>${a.note && a.status !== 'pending' ? html`<br><small class="muted">${a.note}</small>` : ''}</span>
              <span class="nowrap">${badge(({ pending: 'Waiting', accepted: 'Accepted', rejected: 'Not accepted' } as const)[a.status], ({ pending: 'muted', accepted: 'ok', rejected: 'bad' } as const)[a.status])} <small class="muted">${date(a.createdAt / 1000)}</small></span></li>`,
          )}</ul>`,
        )
      : '';

    const leaveCard = await myLeaveCard(r, id);
    if (!d) {
      return page(r, { title: 'My service record', nav: 'me', body: html`${head}${nextCard}${leaveCard}${divisionsCard}${appsCard}${rankHistory}` });
    }

    const { stats, medalsCard, pointsCard, serviceCard, trainingCard, adjustCard } = await recordCards(id, d, has(r, 'view'));
    const arrests = d.mp.arrests.slice(0, 10);
    const discipline =
      banned || d.mp.jailLeft > 0 || arrests.length
        ? card(
            'Discipline',
            html`<dl class="meta">
              ${banned ? html`<dt>Ban</dt><dd>${badge(ban!.untilT === 0 ? 'Permanent' : `Until ${utc(ban!.untilT * 1000)}`, 'bad')} ${ban!.reason ?? ''}</dd>` : ''}
              ${d.mp.jailLeft > 0 ? html`<dt>Jail</dt><dd>${badge(`${Math.ceil(d.mp.jailLeft / 60)} min left`, 'warn')} ${d.mp.jailCharges}</dd>` : ''}
              <dt>Arrests</dt><dd>${d.mp.arrests.length}</dd>
            </dl>
            ${arrests.length ? html`<ul class="list compact">${arrests.map((a) => html`<li><span class="grow">${(a.charges ?? []).join(', ') || 'Arrest'}</span><span class="muted nowrap">${a.minutes ? `${a.minutes} min · ` : ''}${date(a.t)}</span></li>`)}</ul>` : ''}`,
          )
        : '';

    return page(r, {
      title: 'My service record',
      nav: 'me',
      body: html`${head}${stats}
      <div class="grid-2">
        <div class="stack">${nextCard}${leaveCard}${divisionsCard}${trainingCard}${appsCard}${discipline}</div>
        <div class="stack">${medalsCard}${pointsCard}${serviceCard}${adjustCard}${rankHistory}</div>
      </div>`,
    });
  }

  /** Activity tab → Review inactive members: pick who gets a warning DM, a demotion or a set rank. */
  async function inactivityReview(
    r: Req,
    groupId: number,
    members: { userId: number; roleId: number; row?: { lastJoin: number; hasProfile: boolean }; status: ActivityStatus; leave?: Leave }[],
    roles: GroupRole[],
    canRank: boolean,
  ): Promise<Html> {
    const days = Math.max(7, Math.min(365, Number(r.url.searchParams.get('days')) || QUIET_DAYS));
    const never = r.url.searchParams.get('never') === '1';
    const give = assignable(roles);
    const giveIds = new Set(give.map((x) => x.id));
    const cutoff = now() / 1000 - days * 86400;
    const onLeave = members.filter((m) => m.leave).length;
    const list = members
      .filter((m) => !m.leave)
      .filter((m) => giveIds.has(m.roleId)) // not the group owner or ranks that aren't given out (Developer)
      .filter((m) => (m.row?.hasProfile && m.row.lastJoin ? m.row.lastJoin <= cutoff : never))
      .sort((a, b) => (a.row?.lastJoin ?? 0) - (b.row?.lastJoin ?? 0))
      .slice(0, 200);
    const [who, warned] = await Promise.all([people(list.map((m) => m.userId)), warnings.all()]);
    const roleName = (id: number) => roles.find((x) => x.id === id)?.name ?? `Role ${id}`;
    const daysAgo = (sec: number) => Math.floor((now() / 1000 - sec) / 86400);
    const dayOptions = [14, 21, 30, 45, 60, 90].map((n) => ({ value: String(n), label: `${n} days` }));
    const filter = html`<form method="get" action="/groups/${groupId}" class="row"><input type="hidden" name="tab" value="activity"><input type="hidden" name="review" value="1">
      ${field('Not played for at least', 'days', select('days', dayOptions.some((o) => o.value === String(days)) ? dayOptions : [...dayOptions, { value: String(days), label: `${days} days` }], String(days), { none: null }))}
      <label class="check"><input type="checkbox" name="never" value="1"${never ? new Html(' checked') : ''}> Include members with no game record</label>
      <button class="secondary">Show</button></form>`;
    const actions = html`<fieldset class="review-actions"><legend>What to do with the ticked members</legend>
      <label class="check"><input type="radio" name="do" value="warn" checked> Send them a warning DM (members with a linked Discord account)</label>
      ${field('Message', 'message', html`<textarea id="message" name="message" rows="3" maxlength="1000">${DEFAULT_WARNING}</textarea>`, '{name}, {days} and {group} are filled in for each person.')}
      ${
        canRank
          ? html`<label class="check"><input type="radio" name="do" value="demote"> Demote each one rank</label>
        <label class="check"><input type="radio" name="do" value="rank"> Set them all to</label>
        ${select('roleId', give.map((x) => ({ value: String(x.id), label: `${x.rank} · ${x.name}` })), String(give[0]?.id ?? ''), { none: null })}
        ${field('Reason (for the audit log and their history)', 'reason', html`<input id="reason" name="reason" maxlength="200" value="Inactive for ${days}+ days">`)}`
          : html`<p class="hint">Demoting needs permission to change ranks in this group.</p>`
      }
    </fieldset>`;
    return html`<div class="activity-head"><span class="muted"><a href="/groups/${groupId}?tab=activity">Activity</a> / Review inactive members. Everyone is ticked; untick anyone with a good reason.${onLeave ? ` ${onLeave} on approved leave ${onLeave === 1 ? 'is' : 'are'} left out.` : ''}</span></div>
      ${card(null, filter)}
      ${
        list.length
          ? html`<form method="post" action="/groups/${groupId}">${csrfField(r.session)}<input type="hidden" name="action" value="inactive-review"><input type="hidden" name="days" value="${days}">
        ${card(
          `${list.length} member${list.length === 1 ? '' : 's'}${list.length === 200 ? ' (the first 200)' : ''}`,
          html`<div class="table-wrap"><table><thead><tr><th></th><th>Member</th><th>Rank</th><th>Last played</th><th>Last warned</th></tr></thead><tbody>
            ${list.map((m) => {
              const w = warned[String(m.userId)];
              return html`<tr><td><input type="checkbox" name="u_${m.userId}" value="1" checked aria-label="Include"></td><td>${who(m.userId)}</td><td class="nowrap">${roleName(m.roleId)}</td>
                <td class="nowrap">${m.row?.lastJoin ? `${daysAgo(m.row.lastJoin)} days ago` : html`<span class="muted">never</span>`}</td>
                <td class="nowrap">${w ? html`${ago(now() - w.t)} <small class="muted">by ${w.by}</small>` : html`<span class="muted">–</span>`}</td></tr>`;
            })}</tbody></table></div>`,
          { flush: true },
        )}
        ${card(null, actions)}
        <div class="btn-row"><button>Apply to ticked members</button><a class="btn ghost" href="/groups/${groupId}?tab=activity">Cancel</a></div></form>`
          : card(null, empty('Nobody to review', `Everyone in this group has played in the last ${days} days.`))
      }`;
  }

  async function inactiveAction(r: Req, groupId: number, byName: string): Promise<string> {
    const f = r.form;
    const days = Math.max(7, Math.min(365, Number(f.days) || QUIET_DAYS));
    const back = `/groups/${groupId}?tab=activity&review=1&days=${days}`;
    const manage = await canManageGroup(r, groupId);
    if (!manage && !canRequest(r, groupId) && !has(r, 'groups')) await needManage(r, groupId);
    const act = await services.activity.group(groupId);
    const inGroup = new Map(act.members.map((m) => [m.userId, m]));
    const ids = Object.keys(f)
      .filter((k) => /^u_\d{1,19}$/.test(k) && f[k] === '1')
      .map((k) => Number(k.slice(2)))
      .filter((id) => inGroup.has(id))
      .slice(0, 200);
    const away = await services.leave.onLeave(now());
    const skippedLeave = ids.filter((id) => away.has(id)).length;
    ids.splice(0, ids.length, ...ids.filter((id) => !away.has(id)));
    if (!ids.length) throw new UserFacingError(skippedLeave ? 'Everyone ticked is on approved leave.' : 'Tick at least one member.');
    const [g] = await groupViews(groupId);
    const groupName = g?.name ?? `group ${groupId}`;
    const names = await services.users.namesFor(ids).catch(() => new Map<number, { name: string }>());
    const nameOf = (id: number) => names.get(id)?.name ?? String(id);
    const daysOff = (id: number) => {
      const last = inGroup.get(id)?.row?.lastJoin;
      return last ? Math.floor((now() / 1000 - last) / 86400) : days;
    };

    if (f.do === 'warn') {
      const template = (f.message ?? '').trim().slice(0, 1000) || DEFAULT_WARNING;
      const client = deps.client();
      if (!client) throw new UserFacingError('The bot isn’t connected to Discord right now. Try again in a minute.');
      let sent = 0;
      let unlinked = 0;
      let failed = 0;
      const done: number[] = [];
      for (const id of ids) {
        const link = await services.links.findByRoblox(id).catch(() => null);
        if (!link) {
          unlinked++;
          continue;
        }
        const ok = await client.users
          .send(link.discordId, { content: fillWarning(template, { name: nameOf(id), days: daysOff(id), group: groupName }), allowedMentions: { parse: [] } })
          .then(() => true, () => false);
        if (ok) {
          sent++;
          done.push(id);
        } else failed++;
      }
      await warnings.record(done, { t: now(), groupId, by: byName });
      await audit(r, 'Inactivity warnings sent', `${groupName}: ${sent} sent${unlinked ? `, ${unlinked} not linked` : ''}${failed ? `, ${failed} couldn’t be DMed` : ''}\n${done.map(nameOf).join(', ')}`);
      flash(r.session, sent ? 'ok' : 'bad', `Warned ${sent} member${sent === 1 ? '' : 's'}.${unlinked ? ` ${unlinked} ${unlinked === 1 ? 'has' : 'have'} no linked Discord account.` : ''}${failed ? ` ${failed} couldn’t be messaged (DMs closed).` : ''}`);
      return back;
    }

    if (f.do !== 'demote' && f.do !== 'rank') throw new UserFacingError('Pick what to do.');
    if (!manage && !isOwner(r) && !has(r, 'groups')) throw new UserFacingError('Demoting needs permission to change ranks in this group.');
    const roles = assignable(await services.groups.listRoles(groupId)).sort((a, b) => a.rank - b.rank);
    const set = f.do === 'rank' ? roles.find((x) => x.id === Number(f.roleId)) : undefined;
    if (f.do === 'rank' && !set) throw new UserFacingError('Pick the rank to set.');
    const reason = (f.reason ?? '').trim().slice(0, 200) || `Inactive for ${days}+ days`;
    let changed = 0;
    let skipped = 0;
    const problems: string[] = [];
    for (const id of ids) {
      const current = inGroup.get(id)!;
      const at = roles.find((x) => x.id === current.roleId);
      const target = set ?? (at ? [...roles].reverse().find((x) => x.rank < at.rank) : undefined);
      if (!target || target.id === current.roleId) {
        skipped++;
        continue;
      }
      try {
        await changeRank(services, {
          client: deps.client(),
          groupId,
          userId: id,
          roleId: target.id,
          expectRoleId: current.roleId,
          actor: actorOf(r),
          reason,
          audit: { actorId: r.session.user!.id, actorName: `${byName} (dashboard)` },
        });
        changed++;
      } catch (err) {
        if (!(err instanceof UserFacingError)) throw err;
        problems.push(`${nameOf(id)}: ${err.message}`);
      }
    }
    if (changed) services.activity.refreshGroup(groupId).catch(() => undefined);
    flash(
      r.session,
      changed ? 'ok' : 'bad',
      `${f.do === 'rank' ? `Set ${changed} to ${set!.name}` : `Demoted ${changed}`}.${skipped ? ` ${skipped} skipped (already at the lowest rank, or already ${set?.name ?? 'there'}).` : ''}${problems.length ? ` ${problems.length} not changed: ${problems.slice(0, 3).join('; ')}${problems.length > 3 ? '…' : ''}` : ''}`,
    );
    return back;
  }

  // ---------- leave of absence ----------

  const LEAVE_TONE: Record<LeaveState, Tone> = { waiting: 'muted', upcoming: 'info', current: 'ok', ended: 'muted', rejected: 'bad', cancelled: 'muted' };
  const leaveBadge = (l: Leave) => badge(STATE_LABEL[leaveState(l, now())], LEAVE_TONE[leaveState(l, now())]);

  async function myLeaveCard(r: Req, robloxId: number): Promise<Html> {
    const mine = (await services.leave.list({ robloxId })).slice(0, 6);
    const open = mine.filter((l) => ['waiting', 'upcoming', 'current'].includes(leaveState(l, now())));
    const waiting = open.some((l) => leaveState(l, now()) === 'waiting');
    const st = await services.leave.settings();
    const today = new Date(now()).toISOString().slice(0, 10);
    return card(
      'Leave of absence',
      html`${
        mine.length
          ? html`<ul class="list compact">${mine.map(
              (l) => html`<li><span class="grow"><b>${leaveSpan(l)}</b><br><small class="muted">${l.reason}${l.note ? ` · ${l.note}` : ''}</small></span><span class="nowrap">${leaveBadge(l)}</span></li>`,
            )}</ul>`
          : html`<p class="muted">Going to be away? Ask here or with /loa in Discord, and you won’t count as inactive while you’re gone.</p>`
      }
      ${
        open.length
          ? html`<form method="post" action="/me" class="row">${csrfField(r.session)}<input type="hidden" name="action" value="loa-cancel"><input type="hidden" name="id" value="${open[0]!.id}"><button class="secondary sm">Cancel ${leaveSpan(open[0]!)}</button></form>`
          : ''
      }
      ${
        waiting
          ? ''
          : html`<form method="post" action="/me">${csrfField(r.session)}<input type="hidden" name="action" value="loa-request">
          <div class="fields">
            ${field('First day', 'loaFrom', html`<input id="loaFrom" name="from" type="date" value="${today}" min="${today}">`)}
            ${field('Last day', 'loaTo', html`<input id="loaTo" name="until" type="date" min="${today}" required>`)}
          </div>
          ${field('Reason', 'loaReason', html`<input id="loaReason" name="reason" maxlength="300" required placeholder="e.g. exams, holiday">`, `Up to ${st.maxDays} days. Staff are told and you get a DM when it’s decided.`)}
          <div class="btn-row"><button class="secondary">Ask for leave</button></div></form>`
      }`,
    );
  }

  async function meAction(r: Req): Promise<string> {
    const id = r.access?.robloxId;
    if (!id) throw new UserFacingError('Link your Roblox account first with /verify.');
    const f = r.form;
    if (f.action === 'loa-request') {
      const { leave, posted } = await requestLeave(services, deps.client(), {
        robloxId: id,
        robloxName: r.access?.robloxName ?? String(id),
        discordId: r.session.user!.id,
        from: f.from,
        until: f.until ?? '',
        reason: f.reason ?? '',
        nowMs: now(),
        newId: newToken(),
      });
      flash(r.session, 'ok', `Asked for leave ${leaveSpan(leave)}.${posted ? ' Staff have been told.' : ''} You’ll get a DM when it’s decided.`);
      return '/me';
    }
    if (f.action === 'loa-cancel') {
      const l = await cancelLeave(services, id, f.id, now());
      flash(r.session, 'ok', `Cancelled your leave for ${leaveSpan(l)}.`);
      return '/me';
    }
    throw new UserFacingError('Unknown action.');
  }

  async function loaPage(r: Req): Promise<string> {
    const all = await services.leave.list();
    const tabWant = r.url.searchParams.get('tab') ?? '';
    const TABS: [string, string, LeaveState[]][] = [
      ['', 'Waiting', ['waiting']],
      ['current', 'On leave now', ['current']],
      ['upcoming', 'Coming up', ['upcoming']],
      ['past', 'Past', ['ended', 'rejected', 'cancelled']],
    ];
    const tab = TABS.find((t) => t[0] === tabWant) ?? TABS[0]!;
    const by = (states: LeaveState[]) => all.filter((l) => states.includes(leaveState(l, now())));
    // only the people in groups they can see
    const visible = async (list: Leave[]) => {
      if (!r.access?.scope) return list;
      const keep: Leave[] = [];
      for (const l of list) {
        const theirs = await services.groups.userRanks(l.robloxId).catch(() => []);
        if (theirs.some((g) => g.rank > 0 && canSee(r, g.groupId))) keep.push(l);
      }
      return keep;
    };
    const shown = (await visible(by(tab[2]))).slice(0, 100);
    const who = await people(shown.map((l) => l.robloxId));
    const decide = has(r, 'loa');
    const st = await services.leave.settings();
    const counts = await Promise.all(TABS.map(async (t) => (await visible(by(t[2]))).length));
    const tabs = html`<nav class="tabs" aria-label="Leave">${TABS.map((t, i) => html`<a href="/loa${t[0] ? `?tab=${t[0]}` : ''}"${t === tab ? new Html(' aria-current="page"') : ''}>${t[1]} <small>${counts[i]}</small></a>`)}</nav>`;
    const rows = shown.length
      ? html`<ul class="list">${shown.map(
          (l) => html`<li class="leave-row"><span class="grow">${who(l.robloxId, html`<b>${leaveSpan(l)}</b> · ${l.reason}`)}${l.decidedBy && l.status !== 'pending' ? html`<small class="muted">${l.status === 'cancelled' ? 'Cancelled' : `${l.status === 'approved' ? 'Approved' : 'Rejected'} by ${l.decidedBy}`}${l.note ? ` · ${l.note}` : ''}</small>` : ''}</span>
            <span class="nowrap">${leaveBadge(l)} <small class="muted">asked ${ago(now() - l.createdAt)}</small></span>
            ${
              decide && l.status === 'pending' && leaveState(l, now()) === 'waiting'
                ? html`<form method="post" action="/loa" class="inline-rank">${csrfField(r.session)}<input type="hidden" name="action" value="decide"><input type="hidden" name="id" value="${l.id}">
                <input name="note" maxlength="300" placeholder="Note (optional)" aria-label="Note"><button class="sm" name="decision" value="approve">Approve</button><button class="danger sm" name="decision" value="reject">Reject</button></form>`
                : ''
            }</li>`,
        )}</ul>`
      : empty(tab === TABS[0] ? 'Nothing waiting' : 'Nobody here');
    const settingsCard = decide
      ? card(
          'Requests',
          html`<form method="post" action="/loa">${csrfField(r.session)}<input type="hidden" name="action" value="settings">
          <div class="fields">
            ${field('Post new requests in', 'channel', select('channel', (await myGuilds(r)).flatMap((g) => channelOptions(g).map((o) => ({ value: `${g.id}:${o.value}`, label: `${g.name} · ${o.label}` }))), st.guildId && st.channelId ? `${st.guildId}:${st.channelId}` : undefined, { none: '— only on the dashboard —' }), 'With Approve / Reject buttons for staff (Moderator and up in that server). Picking one needs Administrator there.')}
            ${field('Longest leave (days)', 'maxDays', html`<input id="maxDays" name="maxDays" type="number" min="1" max="365" value="${st.maxDays}">`)}
          </div><div class="btn-row"><button class="secondary">Save</button></div></form>`,
        )
      : '';
    return page(r, {
      title: 'Leave',
      nav: 'loa',
      body: html`${pageHead('Leave of absence', 'Members ask with /loa in Discord or on their service record. While approved leave covers today they show as On leave on the Activity tab and are left out of inactivity reviews. Dates are UTC; leave ends by itself after its last day.')}
      ${tabs}${card(null, rows)}${settingsCard}`,
    });
  }

  async function loaAction(r: Req): Promise<string> {
    const f = r.form;
    const by = r.session.user!;
    if (f.action === 'decide') {
      const l = await services.leave.get(f.id ?? '');
      if (!l) throw new UserFacingError('That leave request doesn’t exist any more.');
      const done = await decideLeave(services, deps.client(), l.id, { approve: f.decision === 'approve', byName: r.access?.robloxName ?? by.globalName ?? by.username, byDiscordId: by.id, note: f.note, dashboard: true });
      flash(r.session, 'ok', `${done.status === 'approved' ? 'Approved' : 'Rejected'} ${done.robloxName}’s leave (${leaveSpan(done)}).`);
      return '/loa';
    }
    if (f.action === 'settings') {
      const st = await services.leave.settings();
      const m = /^(\d{15,25}):(\d{15,25})$/.exec(f.channel ?? '');
      if (m) {
        await needInGuild(r, m[1]!, Tier.Administrator, 'Posting there');
        const guild = deps.client()?.guilds.cache.get(m[1]!);
        if (!guild || !channelOptions(guild).some((o) => o.value === m[2])) throw new UserFacingError('That channel isn’t in a server the bot is in.');
      }
      const max = Math.floor(Number(f.maxDays));
      await services.leave.setSettings({ ...st, guildId: m?.[1], channelId: m?.[2], maxDays: max >= 1 && max <= 365 ? max : st.maxDays });
      await audit(r, 'Leave settings changed', `${m ? `<#${m[2]}>` : 'dashboard only'}, up to ${max} days`, m?.[1]);
      flash(r.session, 'ok', 'Saved.');
      return '/loa';
    }
    throw new UserFacingError('Unknown action.');
  }

  // ---------- status ----------

  type Health = 'ok' | 'warn' | 'bad' | 'off';
  interface Check {
    name: string;
    state: Health;
    detail: string | Html;
  }
  const HEALTH: Record<Health, [string, Tone]> = { ok: ['Working', 'ok'], warn: ['Needs a look', 'warn'], bad: ['Not working', 'bad'], off: ['Off', 'muted'] };

  /** Run one check with a time limit; a failure is described in plain words. */
  async function probe(name: string, run: () => Promise<Omit<Check, 'name'>>, fix?: (err: unknown) => string): Promise<Check> {
    try {
      const out = await Promise.race([run(), new Promise<never>((_r, reject) => setTimeout(() => reject(new Error('No answer within 10 seconds.')), 10_000).unref())]);
      return { name, ...out };
    } catch (err) {
      const base = err instanceof RobloxApiError ? (err.status === 401 || err.status === 403 ? 'Roblox refused it' : err.describe()) : err instanceof Error ? err.message : String(err);
      return { name, state: 'bad', detail: fix ? `${base}. ${fix(err)}` : base };
    }
  }

  const sinceText = (ms: number) => (ms ? ago(now() - ms) : 'never');
  const keyFix = (scope: string) => (err: unknown) =>
    err instanceof RobloxApiError && (err.status === 401 || err.status === 403)
      ? `Give the Open Cloud key (HK_OPEN_CLOUD_KEY) ${scope}, and check its IP allow-list includes this server.`
      : 'Try again in a minute; if it keeps failing, check the bot log.';

  async function statusPage(r: Req): Promise<string> {
    const army = services.config.roblox.armyGroupId;
    const client = deps.client();
    const views = await groupViews();
    const hasKey = !!services.config.roblox.apiKey;

    const discord: Promise<Check>[] = [
      probe('Connected to Discord', async () =>
        client
          ? { state: 'ok', detail: `In ${client.guilds.cache.size} server${client.guilds.cache.size === 1 ? '' : 's'}${typeof client.ws?.ping === 'number' && client.ws.ping >= 0 ? `, ${Math.round(client.ws.ping)} ms` : ''}.` }
          : { state: 'bad', detail: 'The bot isn’t connected (still starting, or the token is wrong). Check the bot log.' },
      ),
    ];

    const roblox: Promise<Check>[] = hasKey
      ? [
          ...views.map((g) =>
            probe(
              `Read members: ${g.name}`,
              async () => {
                await services.groups.listMembers(g.groupId, { pageSize: 1 });
                return { state: 'ok', detail: g.info ? `${g.info.memberCount.toLocaleString('en-US')} members.` : 'Readable.' };
              },
              keyFix(`Groups read access to group ${g.groupId}`),
            ),
          ),
          probe(
            'Read game data (data stores)',
            async () => {
              const events = await services.global.events();
              return { state: 'ok', detail: `Read the events list (${events.length} event${events.length === 1 ? '' : 's'}). Saving is checked when you change settings.` };
            },
            keyFix('data store read access (and create/update to save) for this experience'),
          ),
          probe(
            'Game servers and bridge (messaging)',
            async () => {
              const list = await services.servers.list();
              if (list.error) return { state: 'warn', detail: list.error };
              if (list.source === 'none') return { state: 'warn', detail: 'No game server has reported in. Is the DiscordBridge script in the place and the place published?' };
              const n = list.servers.length;
              return { state: n ? 'ok' : 'warn', detail: n ? `${n} server${n === 1 ? '' : 's'} running (seen through the ${list.source}).` : 'No game server running right now. Actions wait in the queue until one starts.' };
            },
            keyFix('messaging service publish access for this experience'),
          ),
        ]
      : [Promise.resolve({ name: 'Open Cloud key', state: 'bad' as Health, detail: 'HK_OPEN_CLOUD_KEY isn’t set, so nothing that talks to Roblox works.' })];

    const queued = await services.eventQueue.list();
    const actErr = services.activity.lastError;
    const checkedArmy = (await services.activity.group(army)).checkedAt;
    const report = await reportStore.get();
    const leaveSt = await services.leave.settings();
    const site = await publicSite.get();
    const background: Promise<Check>[] = [
      Promise.resolve<Check>({
        name: 'Events waiting for a game server',
        state: queued.length ? 'warn' : 'ok',
        detail: queued.length ? `${queued.length} waiting. They go out as soon as a server starts (checked every minute).` : 'Nothing waiting.',
      }),
      Promise.resolve<Check>({
        name: 'Activity check',
        state: actErr ? 'bad' : checkedArmy ? (now() - checkedArmy > 36 * 3600_000 ? 'warn' : 'ok') : 'warn',
        detail: actErr ? `Last check failed: ${actErr}` : checkedArmy ? `Army checked ${sinceText(checkedArmy)}. Runs daily.` : 'Not run yet. It runs a couple of minutes after start, then daily.',
      }),
      ...(
        [
          ['Game log copy', services.adminLog],
          ['Trainings copy', services.trainings],
          ['Military police copy', services.arrests],
        ] as const
      ).map(([name, a]) =>
        Promise.resolve<Check>({
          name,
          state: a.lastError ? 'bad' : a.lastRefresh && now() - a.lastRefresh < 30 * 60_000 ? 'ok' : 'warn',
          detail: a.lastError ? `Last copy failed: ${a.lastError}` : a.lastRefresh ? `Copied ${sinceText(a.lastRefresh)}. Every 3 minutes.` : 'Not copied yet since the bot started.',
        }),
      ),
      Promise.resolve<Check>({
        name: 'Weekly report',
        state: !report.enabled ? 'off' : report.lastError ? 'bad' : 'ok',
        detail: !report.enabled ? 'Off (Discord → Weekly report).' : report.lastError ? `Last post failed: ${report.lastError}` : `Every ${DAY_LABELS[report.day]} ${String(report.hour).padStart(2, '0')}:00 UTC${report.lastSent ? `, last the week of ${report.lastSent}` : ''}.`,
      }),
      Promise.resolve<Check>({
        name: 'Leave requests',
        state: leaveSt.channelId ? 'ok' : 'off',
        detail: leaveSt.channelId ? `Posted in #${(leaveSt.guildId && client?.guilds.cache.get(leaveSt.guildId)?.channels.cache.get(leaveSt.channelId)?.name) || leaveSt.channelId} as well as the Leave page.` : 'Only on the dashboard’s Leave page (no channel picked).',
      }),
    ];

    const setup: Promise<Check>[] = [
      Promise.resolve<Check>({
        name: 'Dashboard address',
        state: cfg.publicUrl.startsWith('https://') ? 'ok' : 'warn',
        detail: cfg.publicUrl.startsWith('https://') ? cfg.publicUrl : `${cfg.publicUrl}: not https, so sign-in cookies aren’t marked secure. Set PUBLIC_URL to the https address.`,
      }),
      Promise.resolve<Check>({
        name: 'Public page',
        state: site.enabled ? (site.hosts.length ? 'ok' : 'warn') : 'off',
        detail: site.enabled ? (site.hosts.length ? `At ${site.hosts.join(', ')} and /welcome.` : 'On, but only at /welcome: no address set.') : 'Off.',
      }),
      probe('Saving data', async () => {
        const f = join(services.config.dataDir, `.write-test-${process.pid}`);
        await writeFileAsync(f, 'ok');
        await rm(f, { force: true });
        return { state: 'ok', detail: `${services.config.dataDir} is writable.` };
      }, () => 'Check the data folder exists and the bot can write to it (Docker: the data volume).'),
    ];

    const sections: [string, Check[]][] = [
      ['Discord', await Promise.all(discord)],
      ['Roblox (Open Cloud key)', await Promise.all(roblox)],
      ['Background jobs', await Promise.all(background)],
      ['Setup', await Promise.all(setup)],
    ];
    const all = sections.flatMap(([, c]) => c);
    const bad = all.filter((c) => c.state === 'bad').length;
    const warn = all.filter((c) => c.state === 'warn').length;
    return page(r, {
      title: 'Status',
      nav: 'status',
      body: html`${pageHead('Status', bad ? `${bad} thing${bad === 1 ? '' : 's'} not working${warn ? `, ${warn} to look at` : ''}.` : warn ? `Everything works; ${warn} thing${warn === 1 ? '' : 's'} to look at.` : 'Everything is working.', html`<a class="btn secondary" href="/status">Check again</a>`)}
      ${sections.map(([title, checks]) =>
        card(
          title,
          html`<div class="table-wrap"><table class="status-table"><thead><tr><th>Check</th><th>Status</th><th>Details</th></tr></thead><tbody>${checks.map(
            (c) => html`<tr><td class="nowrap"><b>${c.name}</b></td><td class="nowrap">${badge(HEALTH[c.state][0], HEALTH[c.state][1])}</td><td class="wrap">${c.detail}</td></tr>`,
          )}</tbody></table></div>`,
          { flush: true },
        ),
      )}
      <p class="hint">Checked just now. Nothing here changes anything in Roblox or Discord.</p>`,
    });
  }

  // ---------- weekly report ----------

  async function postReport(st: ReportSettings): Promise<void> {
    const client = deps.client();
    if (!client) throw new UserFacingError('The bot isn’t connected to Discord right now.');
    const channel = st.channelId ? await client.channels.fetch(st.channelId).catch(() => null) : null;
    if (!channel || !('send' in channel) || typeof channel.send !== 'function') throw new UserFacingError('The bot can’t find that channel any more, or can’t post there.');
    const report = await buildReport(services, now());
    await (channel as { send(o: unknown): Promise<unknown> }).send({ embeds: [reportEmbed(report)], allowedMentions: { parse: [] } });
  }

  async function reportsPage(r: Req): Promise<string> {
    const st = await reportStore.get();
    const guilds = await myGuilds(r);
    const channels = guilds.flatMap((g) => channelOptions(g).map((o) => ({ value: `${g.id}:${o.value}`, label: `${g.name} · ${o.label}` })));
    const current = st.guildId && st.channelId ? `${st.guildId}:${st.channelId}` : undefined;
    const preview = reportEmbed(await buildReport(services, now()));
    const where = st.guildId && st.channelId ? deps.client()?.guilds.cache.get(st.guildId)?.channels.cache.get(st.channelId) : undefined;
    return page(r, {
      title: 'Weekly report',
      nav: 'reports',
      body: html`${pageHead('Weekly report', 'A summary of the past week, posted by the bot to a staff channel once a week.')}
      <div class="grid-2"><div class="stack">
      ${card(
        'When and where',
        html`<form method="post" action="/reports">${csrfField(r.session)}<input type="hidden" name="action" value="save">
          <label class="check"><input type="checkbox" name="enabled" value="1"${st.enabled ? new Html(' checked') : ''}> Post it every week</label>
          <div class="fields">
            ${field('Channel', 'channel', select('channel', channels, current, { none: '— pick a channel —' }), channels.length ? undefined : 'You need Administrator in a server the bot is in to pick one of its channels.')}
            ${field('Day (UTC)', 'day', select('day', DAY_LABELS.map((d, i) => ({ value: String(i), label: d })), String(st.day), { none: null }))}
            ${field('Time (UTC)', 'hour', select('hour', Array.from({ length: 24 }, (_x, h) => ({ value: String(h), label: `${String(h).padStart(2, '0')}:00` })), String(st.hour), { none: null }))}
          </div>
          <div class="btn-row"><button>Save</button></div></form>
          <p class="hint">${st.lastSent ? `Last posted the week of ${st.lastSent}.` : 'Not posted yet.'}${st.lastError ? ` Last problem: ${st.lastError}` : ''}${where && 'name' in where ? ` Posting to #${where.name}.` : ''}</p>`,
      )}
      ${
        st.channelId
          ? card(
              'Post one now',
              html`<form method="post" action="/reports" class="row">${csrfField(r.session)}<input type="hidden" name="action" value="send-now"><button class="secondary">Post the report now</button></form>
              <p class="hint">Posts the last 7 days to the channel straight away. The weekly post still goes out as usual.</p>`,
            )
          : ''
      }
      </div><div class="stack">
      ${card(
        `Preview: ${preview.title ?? ''}`,
        html`<dl class="report-preview">${(preview.fields ?? []).map((x) => html`<dt>${x.name}</dt><dd>${discordMarkdown(x.value.replace(/<t:(\d+):f>/g, (_m, sec: string) => `${utc(Number(sec) * 1000)} ·`))}</dd>`)}</dl>`,
      )}
      </div></div>`,
    });
  }

  async function reportsAction(r: Req): Promise<string> {
    const f = r.form;
    const st = await reportStore.get();
    if (f.action === 'send-now') {
      if (!st.guildId || !st.channelId) throw new UserFacingError('Pick a channel first.');
      await needInGuild(r, st.guildId, Tier.Administrator, 'Posting there');
      await postReport(st);
      await audit(r, 'Weekly report posted', `<#${st.channelId}> (by hand)`, st.guildId);
      flash(r.session, 'ok', 'Posted.');
      return '/reports';
    }
    if (f.action !== 'save') throw new UserFacingError('Unknown action.');
    const m = /^(\d{15,25}):(\d{15,25})$/.exec(f.channel ?? '');
    const enabled = f.enabled === '1';
    if (enabled && !m) throw new UserFacingError('Pick a channel to post in.');
    if (m) {
      await needInGuild(r, m[1]!, Tier.Administrator, 'Posting there');
      const guild = deps.client()?.guilds.cache.get(m[1]!);
      if (!guild || !channelOptions(guild).some((o) => o.value === m[2])) throw new UserFacingError('That channel isn’t in a server the bot is in.');
    }
    const day = Number(f.day);
    const hour = Number(f.hour);
    const next: ReportSettings = {
      ...st,
      enabled,
      guildId: m?.[1] ?? st.guildId,
      channelId: m?.[2] ?? st.channelId,
      day: Number.isInteger(day) && day >= 0 && day <= 6 ? day : st.day,
      hour: Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : st.hour,
      updatedBy: r.session.user!.globalName ?? r.session.user!.username,
    };
    // turning it on late in the day shouldn't post straight away for a week already under way
    if (enabled && !st.enabled && reportDue(next, now())) next.lastSent = weekKey(now());
    await reportStore.set(next);
    await audit(r, 'Weekly report changed', `${enabled ? 'On' : 'Off'}${next.channelId ? `, <#${next.channelId}>` : ''}, ${DAY_LABELS[next.day]} ${String(next.hour).padStart(2, '0')}:00 UTC`, next.guildId);
    flash(r.session, 'ok', enabled ? `Saved. It posts every ${DAY_LABELS[next.day]} at ${String(next.hour).padStart(2, '0')}:00 UTC.` : 'Saved.');
    return '/reports';
  }

  /** Post the weekly report when it's due. Runs every few minutes. */
  async function reportTick(): Promise<void> {
    const st = await reportStore.get();
    if (!reportDue(st, now())) return;
    const next: ReportSettings = { ...st, lastSent: weekKey(now()), lastError: undefined };
    try {
      await postReport(st);
      services.logger.info({ channel: st.channelId }, 'weekly report posted');
    } catch (err) {
      next.lastError = err instanceof Error ? err.message : String(err);
      services.logger.warn({ err }, 'weekly report failed');
    }
    await reportStore.set(next);
  }

  // ---------- the public page ----------

  /** Rendered public page, kept a few minutes so visitors don't each cost Roblox calls. */
  const publicCache = new TtlCache<string, string>(5 * 60_000, 4, deps.now);

  function publicFoot(settings: PublicSiteSettings): Html {
    return html`<footer class="pub-foot"><div class="pub-wrap"><span>${settings.title} is a fan-made Roblox group and isn’t affiliated with Roblox Corporation, Discord or the Canadian Armed Forces.</span>
      <span class="pub-foot-links"><a href="/privacy">Privacy</a><a href="/terms">Terms</a><a href="${cfg.publicUrl}/login">Staff sign in</a></span></div></footer>`;
  }

  /** /privacy and /terms: on every address, without signing in. */
  async function legalPage(kind: 'privacy' | 'terms'): Promise<string> {
    const settings = await publicSite.get().catch(() => DEFAULT_PUBLIC_SITE);
    const info = { name: settings.title, contact: settings.contact, discordInvite: settings.discordInvite };
    const body = html`<header class="pub-top"><div class="pub-wrap">
        <a class="pub-brand" href="/">${LOGO ? html`<img src="/static/logo.png" alt="" width="28" height="28">` : ''}<span>${settings.title}</span></a>
        <a class="btn sm ghost" href="${cfg.publicUrl}/login">Staff sign in</a>
      </div></header>
      <main class="pub-wrap legal">${kind === 'privacy' ? privacyBody(info) : termsBody(info)}</main>
      ${publicFoot(settings)}`;
    return publicLayout({
      title: `${kind === 'privacy' ? 'Privacy' : 'Terms'} · ${settings.title}`,
      description: kind === 'privacy' ? `What ${settings.title} keeps about you, and how to have it deleted.` : `The terms for ${settings.title}’s Discord bot, game and website.`,
      site: settings.hosts[0] ? `https://${settings.hosts[0]}` : cfg.publicUrl,
      body,
    });
  }

  async function publicPage(settings: PublicSiteSettings): Promise<string> {
    const hit = publicCache.get('page');
    if (hit) return hit;
    const army = services.config.roblox.armyGroupId;
    const [views, roles, events, apps] = await Promise.all([
      groupViews(),
      settings.showRanks ? services.groups.listRoles(army).catch(() => [] as GroupRole[]) : Promise.resolve([] as GroupRole[]),
      settings.showEvents ? services.global.events().catch(() => [] as GameEvent[]) : Promise.resolve([] as GameEvent[]),
      services.divisions.list(),
    ]);
    const armyView = views.find((g) => g.isArmy);
    const divisions = settings.showDivisions ? views.filter((g) => !g.isArmy) : [];
    const appsOpen = new Set(apps.filter((e) => e.applications?.open).map((e) => e.groupId));
    const upcoming = events.filter((e) => e.start * 1000 > now() - 3600_000).sort((a, b) => a.start - b.start).slice(0, 6);
    const ranks = assignable(roles).sort((a, b) => b.rank - a.rank);
    const paragraphs = settings.intro.split(/\n\s*\n/).map((x) => x.trim()).filter(Boolean);
    const total = armyView?.info?.memberCount;
    const description = (paragraphs[0] ?? settings.title).slice(0, 200);
    const external = (href: string, label: string, cls = 'secondary') => html`<a class="btn ${cls}" href="${href}" target="_blank" rel="noreferrer noopener">${label}</a>`;

    const body = html`<header class="pub-top"><div class="pub-wrap">
        <a class="pub-brand" href="/">${LOGO ? html`<img src="/static/logo.png" alt="" width="28" height="28">` : ''}<span>${settings.title}</span></a>
        <a class="btn sm ghost" href="${cfg.publicUrl}/login">Staff sign in</a>
      </div></header>
      <section class="pub-hero"><div class="pub-wrap">
        <div>
          <h1>${settings.title}</h1>
          <p class="pub-kicker">${armyView?.name ?? 'Roblox group'}</p>
          ${paragraphs.map((p) => html`<p class="pub-intro">${p}</p>`)}
          <div class="btn-row">
            ${external(robloxGroupUrl(army), 'Join the group', '')}
            ${settings.discordInvite ? external(settings.discordInvite, 'Join our Discord') : ''}
          </div>
        </div>
        ${LOGO ? html`<img class="pub-crest" src="/static/logo.png" alt="">` : ''}
      </div></section>
      <div class="pub-wrap"><div class="pub-facts">
        ${total ? html`<div class="pub-fact"><b>${total.toLocaleString('en-US')}</b><span>members</span></div>` : ''}
        ${divisions.length ? html`<div class="pub-fact"><b>${divisions.length}</b><span>division${divisions.length === 1 ? '' : 's'}</span></div>` : ''}
        ${ranks.length ? html`<div class="pub-fact"><b>${ranks.length}</b><span>ranks to earn</span></div>` : ''}
        ${settings.showEvents ? html`<div class="pub-fact"><b>${upcoming.length}</b><span>upcoming event${upcoming.length === 1 ? '' : 's'}</span></div>` : ''}
      </div></div>
      ${
        settings.showEvents
          ? html`<section class="pub-section"><div class="pub-wrap">
          <h2>Upcoming events</h2><p class="pub-lead">Times are in UTC.</p>
          ${
            upcoming.length
              ? html`<ul class="pub-events">${upcoming.map((e) => html`<li><span class="when"><b>${fmtTime(e.start)} UTC</b><small>${fmtDay(e.start)}</small></span><span class="what"><b>${e.title}</b><small>${e.detail ? `${e.detail} · ` : ''}hosted by ${e.host}</small></span></li>`)}</ul>`
              : html`<p class="muted">Nothing scheduled right now. Join the Discord to hear about the next one.</p>`
          }
        </div></section>`
          : ''
      }
      ${
        divisions.length
          ? html`<section class="pub-section"><div class="pub-wrap">
          <h2>Divisions</h2><p class="pub-lead">Specialist units you can apply to once you’ve joined.</p>
          <div class="pub-divs">${divisions.map(
            (g) => html`<div class="pub-div">${groupIcon(g, 48)}<div><b>${g.name}</b><small>${g.info?.memberCount ? `${g.info.memberCount.toLocaleString('en-US')} members` : 'Division'}${appsOpen.has(g.groupId) ? ' · taking applications (/apply in Discord)' : ''}</small>
              ${external(robloxGroupUrl(g.groupId), 'View group')}</div></div>`,
          )}</div>
        </div></section>`
          : ''
      }
      ${
        ranks.length
          ? html`<section class="pub-section"><div class="pub-wrap">
          <h2>Ranks</h2><p class="pub-lead">Earn points by playing, training and taking part in events to move up to Chief Warrant Officer. Officers are chosen by command.</p>
          <div class="pub-bands">${rankBands(ranks).map(
            (band) => html`<div class="pub-band"><h3>${band.title}<small>${band.note}</small></h3>
              <ul class="pub-ranks">${band.ranks.map((x) => html`<li>${x.name}${x.memberCount ? html`<span>${x.memberCount.toLocaleString('en-US')}</span>` : ''}</li>`)}</ul></div>`,
          )}</div>
        </div></section>`
          : ''
      }
      ${publicFoot(settings)}`;

    const out = publicLayout({ title: settings.title, description, site: settings.hosts[0] ? `https://${settings.hosts[0]}` : cfg.publicUrl, body });
    publicCache.set('page', out);
    return out;
  }

  async function sitePage(r: Req): Promise<string> {
    const st = await publicSite.get();
    const dashHost = new URL(cfg.publicUrl).hostname;
    const check = (name: string, on: boolean, label: string) => html`<label class="check"><input type="checkbox" name="${name}" value="1"${on ? new Html(' checked') : ''}> ${label}</label>`;
    return page(r, {
      title: 'Public page',
      nav: 'site',
      body: html`${pageHead('Public page', 'What visitors see at the group’s own address, without signing in: who you are, upcoming events, divisions and ranks, with links to join.', st.enabled ? html`<a class="btn secondary" href="/welcome" target="_blank" rel="noopener">Preview</a>` : undefined)}
      <form method="post" action="/site">${csrfField(r.session)}
      ${card(
        'Address',
        html`${check('enabled', st.enabled, 'Show the public page')}
        ${field('Addresses that show it', 'hosts', html`<input id="hosts" name="hosts" value="${st.hosts.join(', ')}" placeholder="1940canada.com, www.1940canada.com">`, `Separate several with commas. They need to point at the bot too: in Cloudflare, add a route on the same tunnel for each, to http://localhost:8080. The dashboard stays at ${dashHost}. While it’s on, the page is also at /welcome here.`)}`,
      )}
      ${card(
        'Text and links',
        html`<div class="fields">
          ${field('Title', 'title', html`<input id="title" name="title" maxlength="60" required value="${st.title}">`)}
          ${field('Discord invite (optional)', 'discordInvite', html`<input id="discordInvite" name="discordInvite" value="${st.discordInvite ?? ''}" placeholder="https://discord.gg/…">`, 'Use an invite that doesn’t expire.')}
          ${field('Privacy contact (optional)', 'contact', html`<input id="contact" name="contact" maxlength="120" value="${st.contact ?? ''}" placeholder="an email address, or e.g. DM a Colonel or above">`, 'How people reach you about their data, shown on the privacy and terms pages (/privacy, /terms) next to “open a support ticket”. Deletion requests are carried out on the Access page.')}
        </div>
        ${field('Introduction', 'intro', html`<textarea id="intro" name="intro" rows="6" maxlength="1500">${st.intro}</textarea>`, 'Leave a blank line between paragraphs. The first one is also what link previews show.')}`,
      )}
      ${card(
        'Sections',
        html`${check('showEvents', st.showEvents, 'Upcoming events (titles, times and hosts from the game)')}
        ${check('showDivisions', st.showDivisions, 'Divisions, and which are taking applications')}
        ${check('showRanks', st.showRanks, 'Ranks of the army group, with how many hold each')}`,
      )}
      <div class="btn-row"><button>Save</button></div>
      ${st.updatedBy ? html`<p class="hint">Last changed by ${st.updatedBy}, ${ago(now() - (st.updatedAt ?? now()))}.</p>` : ''}
      </form>`,
    });
  }

  async function siteAction(r: Req): Promise<string> {
    const f = r.form;
    const st = await publicSite.get();
    const { hosts, bad } = parseHosts(f.hosts ?? '');
    if (bad.length) throw new UserFacingError(`${bad[0]} isn’t an address like 1940canada.com.`);
    const dashHost = new URL(cfg.publicUrl).hostname;
    if (hosts.includes(dashHost)) throw new UserFacingError(`${dashHost} is the dashboard’s address. Use a different one for the public page.`);
    const invite = (f.discordInvite ?? '').trim();
    if (invite && !isInvite(invite)) throw new UserFacingError('The Discord invite should look like https://discord.gg/abc123.');
    const title = (f.title ?? '').trim().slice(0, 60);
    if (!title) throw new UserFacingError('Give the page a title.');
    const next: PublicSiteSettings = {
      enabled: f.enabled === '1',
      hosts,
      title,
      intro: (f.intro ?? '').replace(/\r\n/g, '\n').trim().slice(0, 1500),
      discordInvite: invite || undefined,
      contact: (f.contact ?? '').trim().slice(0, 120) || undefined,
      showEvents: f.showEvents === '1',
      showDivisions: f.showDivisions === '1',
      showRanks: f.showRanks === '1',
      updatedBy: r.session.user!.globalName ?? r.session.user!.username,
      updatedAt: now(),
    };
    await publicSite.set(next);
    publicCache.clear();
    await audit(r, 'Public page changed', `${next.enabled ? 'On' : 'Off'}${hosts.length ? ` at ${hosts.join(', ')}` : ''}${st.title !== title ? `; title “${title}”` : ''}`);
    flash(r.session, 'ok', 'Saved.');
    return '/site';
  }

  // ---------- routing ----------

  async function route(r: Req): Promise<string | Redirect | Raw> {
    const path = r.url.pathname;
    const s = r.session;

    if (path === '/login') return s.user && (s.access?.perms?.includes('view') || s.access?.records) ? new Redirect('/') : loginPage(s);
    if (path === '/auth/discord' && r.method === 'GET') {
      const state = randomState();
      s.oauth = { state, next: s.oauth?.next };
      return new Redirect(oauth.authorizeUrl(state));
    }
    if (path === '/auth/discord/callback' && r.method === 'GET') {
      const want = s.oauth;
      s.oauth = undefined;
      const code = r.url.searchParams.get('code');
      if (!want || !code || !sameToken(r.url.searchParams.get('state') ?? undefined, want.state)) {
        flash(s, 'bad', 'Sign-in expired or was cancelled. Try again.');
        return new Redirect('/login');
      }
      const user = await oauth.finish(code);
      const check = await checkAccess(services, accessStore, user.id, cfg.adminIds);
      if (!check.perms.includes('view')) {
        if (check.records) throw new SignedIn(user, '/me', { ...check, at: now() });
        services.logger.warn({ user: user.id, why: check.why }, 'dashboard sign-in refused');
        return loginPage(s, check.why);
      }
      throw new SignedIn(user, want.next, { ...check, at: now() });
    }
    if (path === '/logout' && r.method === 'POST') throw new SignedOut();
    if (path === '/auth/passcode' && r.method === 'POST' && cfg.passcode) {
      const wait = passcodeLimit.locked();
      if (wait) {
        flash(s, 'bad', `Too many wrong passcodes. Try again in ${Math.ceil(wait / 60_000)} minutes.`);
        return new Redirect('/login');
      }
      if (!(await checkPasscode(r.form.passcode ?? '', cfg.passcode.hash))) {
        passcodeLimit.failed();
        services.logger.warn('dashboard passcode sign-in: wrong passcode');
        await services.audit.record({ actorId: '0', actorName: 'Passcode sign-in', action: 'Dashboard passcode sign-in failed', detail: 'Wrong passcode', ok: false });
        flash(s, 'bad', 'That passcode isn’t right.');
        return new Redirect('/login');
      }
      passcodeLimit.succeeded();
      const user = { id: cfg.passcode.actsAs, username: 'Claude', globalName: 'Claude', avatar: null };
      const check = await checkAccess(services, accessStore, user.id, cfg.adminIds);
      if (!check.perms.includes('view')) return loginPage(s, check.why);
      await services.audit.record({ actorId: user.id, actorName: 'Claude (dashboard)', action: 'Dashboard passcode sign-in', detail: 'Signed in with the passcode', ok: true });
      throw new SignedIn(user, s.oauth?.next, { ...check, at: now() });
    }

    if (!s.user) {
      // remember where they were going, but only real pages (not /favicon.ico and friends)
      if (r.method === 'GET' && RETURNABLE.test(path)) s.oauth = { state: '', next: path + r.url.search };
      return new Redirect('/login');
    }
    r.access = await accessOf(s);
    if (path === '/me' && (r.access.perms?.includes('view') || r.access.records)) {
      if (r.method === 'GET') return myRecordPage(r);
      try {
        return new Redirect(await meAction(r));
      } catch (err) {
        if (!(err instanceof UserFacingError)) throw err;
        flash(s, 'bad', err.message);
        return new Redirect('/me');
      }
    }
    if (!r.access.perms?.includes('view')) {
      // members without dashboard access only get their own record
      if (!r.access.records) throw new SignedOut(r.access.why);
      if (r.method === 'POST' && path === '/theme') {
        s.theme = r.form.theme === 'light' ? 'light' : undefined;
        return new Redirect('/me');
      }
      if (path === '/') return new Redirect('/me');
      throw new Forbidden('Your account can see its own service record (My service record). The rest of the dashboard is for staff.');
    }
    const need = permsNeeded(r.method, path, r.form.action);
    if (!need.some((p) => has(r, p))) throw new Forbidden();
    if (path === '/access' || path.startsWith('/access/')) return accessRoute(r);
    if (path === '/status' && r.method === 'GET') return statusPage(r);
    if (path === '/loa') {
      if (r.method !== 'POST') return loaPage(r);
      try {
        return new Redirect(await loaAction(r));
      } catch (err) {
        if (!(err instanceof UserFacingError)) throw err;
        flash(s, 'bad', err.message);
        return new Redirect('/loa');
      }
    }
    if (path === '/reports') {
      if (r.method !== 'POST') return reportsPage(r);
      try {
        return new Redirect(await reportsAction(r));
      } catch (err) {
        if (!(err instanceof UserFacingError)) throw err;
        flash(s, 'bad', err.message);
        return new Redirect('/reports');
      }
    }
    if (path === '/site') {
      if (r.method !== 'POST') return sitePage(r);
      try {
        return new Redirect(await siteAction(r));
      } catch (err) {
        if (!(err instanceof UserFacingError)) throw err;
        flash(s, 'bad', err.message);
        return new Redirect('/site');
      }
    }

    if (r.method === 'POST' && path === '/theme') {
      s.theme = r.form.theme === 'light' ? 'light' : undefined;
      const back = r.form.back ?? '/';
      return new Redirect(back.startsWith('/') && !back.startsWith('//') && RETURNABLE.test(back.split('?')[0]!) ? back : '/');
    }
    if (r.method === 'POST' && (path === '/panels' || path.startsWith('/panels/'))) return panelsPost(r);
    if (r.method === 'POST' && (path === '/tickets' || path.startsWith('/tickets/'))) return ticketsPost(r);
    if (r.method === 'POST') {
      const m = /^\/servers\/(\d{15,25})$/.exec(path);
      let back = path;
      try {
        if (m) {
          await needInGuild(r, m[1]!, Tier.Administrator, 'Changing this server');
          await serverAction(r, guildOr404(m[1]!));
          if (isTab(r.form.tab)) back = `${path}?tab=${r.form.tab}`;
        } else if (path === '/approvals') await approvalsAction(r);
        else if (path === '/promotions') return await promotionsAction(r);
        else if (path === '/events') await eventsAction(r);
        else if (path === '/groups' || /^\/groups\/\d{1,15}$/.test(path)) {
          if (r.form.back && (r.form.back.startsWith(path) || /^\/members\/\d{1,19}$/.test(r.form.back))) back = r.form.back;
          back = await groupsAction(r);
        }
        else if (/^\/members\/\d{1,19}$/.test(path)) await memberAction(r, Number(path.split('/')[2]));
        else if (path === '/game-log') await gameLogAction(r);
        else if (path === '/links') {
          await linksAction(r);
          back = path + r.url.search;
        } else throw new UserFacingError('Unknown form.');
      } catch (err) {
        if (!(err instanceof UserFacingError)) throw err;
        flash(s, 'bad', err.message);
        if (m && isTab(r.form.tab)) back = `${path}?tab=${r.form.tab}`;
      }
      return new Redirect(back);
    }

    if (path === '/') return overview(r);
    if (path === '/approvals') return approvalsPage(r);
    if (path === '/game-log') return gameLogPage(r);
    if (path === '/game-log.csv') return gameLogCsv(r);
    if (path === '/servers') return serversPage(r);
    const sm = /^\/servers\/(\d{15,25})$/.exec(path);
    if (sm) {
      if (!(await canInGuild(r, sm[1]!, Tier.Administrator))) throw new Forbidden('This needs Administrator (4) in that Discord server.');
      return serverPage(r, guildOr404(sm[1]!));
    }
    if (path === '/links') return linksPage(r);
    if (path === '/promotions') return promotionsPage(r);
    if (path === '/members') return membersPage(r);
    if (path === '/groups') return groupsPage(r);
    const gm = /^\/groups\/(\d{1,15})$/.exec(path);
    if (gm) return groupPage(r, Number(gm[1]));
    const mm = /^\/members\/(\d{1,19})$/.exec(path);
    if (mm) return memberPage(r, Number(mm[1]));
    if (path === '/events') return eventsPage(r);
    if (path === '/trainings') return trainingsPage(r);
    if (path === '/military-police') return mpPage(r);
    if (path === '/audit') return auditPage(r);
    if (path === '/audit.csv') return auditCsv(r);
    if (path === '/tickets') return ticketsPage(r);
    const tm = /^\/tickets\/([a-f0-9]{6,40})$/.exec(path);
    if (tm) return ticketPage(r, tm[1]!);
    if (path === '/panels') return panelsPage(r);
    if (path === '/panels/new') return newPanelPage(r);
    const pm = /^\/panels\/(\d{15,25})$/.exec(path);
    if (pm) return editPanelPage(r, pm[1]!);
    throw new NotFound();
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const headers: Record<string, string | string[]> = {
      'content-security-policy':
        "default-src 'none'; style-src 'self'; img-src 'self' https://cdn.discordapp.com https://media.discordapp.net https://*.rbxcdn.com; form-action 'self' https://discord.com; frame-ancestors 'none'; base-uri 'none'",
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'same-origin',
      'cache-control': 'no-store',
      'x-frame-options': 'DENY',
    };
    const url = new URL(req.url ?? '/', cfg.publicUrl);
    if (url.pathname === '/static/style.css') {
      res.writeHead(200, { ...headers, 'content-type': 'text/css; charset=utf-8', 'cache-control': 'public, max-age=3600' });
      res.end(STYLE);
      return;
    }
    if (url.pathname === '/static/logo.png' || (url.pathname === '/favicon.ico' && LOGO)) {
      if (!LOGO) {
        res.writeHead(404, headers);
        res.end();
        return;
      }
      res.writeHead(200, { ...headers, 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' });
      res.end(LOGO);
      return;
    }
    if (url.pathname === '/favicon.svg' || url.pathname === '/favicon.ico') {
      res.writeHead(200, { ...headers, 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=86400' });
      res.end(FAVICON);
      return;
    }
    if (url.pathname === '/health') {
      res.writeHead(200, { ...headers, 'content-type': 'text/plain' });
      res.end('ok');
      return;
    }
    // privacy and terms: everywhere, no sign-in
    if (url.pathname === '/privacy' || url.pathname === '/terms') {
      const method = (req.method ?? 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, { ...headers, allow: 'GET' });
        res.end();
        return;
      }
      const body = await legalPage(url.pathname === '/privacy' ? 'privacy' : 'terms');
      res.writeHead(200, { ...headers, 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=300' });
      res.end(method === 'HEAD' ? undefined : body);
      return;
    }
    // the public page: at its own addresses, and at /welcome
    {
      const site = await publicSite.get().catch(() => null);
      const onHost = !!site?.enabled && site.hosts.includes(requestHost(req.headers));
      if (site?.enabled && (onHost || url.pathname === '/welcome')) {
        const method = (req.method ?? 'GET').toUpperCase();
        if (onHost && url.pathname !== '/' && url.pathname !== '/welcome') {
          // the public address only has the one page; send anything else to it (or to the dashboard for sign-in)
          res.writeHead(302, { ...headers, location: /^\/(login|auth\/)/.test(url.pathname) ? `${cfg.publicUrl}${url.pathname}${url.search}` : '/' });
          res.end();
          return;
        }
        if (method !== 'GET' && method !== 'HEAD') {
          res.writeHead(405, { ...headers, allow: 'GET' });
          res.end();
          return;
        }
        try {
          const body = await publicPage(site);
          res.writeHead(200, { ...headers, 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=300' });
          res.end(method === 'HEAD' ? undefined : body);
        } catch (err) {
          services.logger.error({ err }, 'public page failed');
          res.writeHead(500, { ...headers, 'content-type': 'text/plain' });
          res.end('Something went wrong. Try again in a minute.');
        }
        return;
      }
    }
    const cookies: string[] = [];
    let { session, setCookie } = sessions.fromCookie(req.headers.cookie);
    if (setCookie) cookies.push(setCookie);
    const send = (status: number, body: string, extra: Record<string, string> = {}) => {
      if (cookies.length) headers['set-cookie'] = cookies;
      res.writeHead(status, { ...headers, 'content-type': 'text/html; charset=utf-8', ...extra });
      res.end(body);
    };
    const problem = (title: string, text: string, status: number) =>
      send(status, layout({ title, site: cfg.publicUrl, session, counts: {}, body: html`${card(null, html`${empty(title, text, 'x')}<p class="btn-row"><a class="btn secondary" href="/">Back to the overview</a></p>`)}` }));
    const method = (req.method ?? 'GET').toUpperCase();
    try {
      let form: Record<string, string> = {};
      if (method === 'POST') {
        form = Object.fromEntries(new URLSearchParams(await readBody(req)));
        if (!sameToken(form._csrf, session.csrf)) {
          problem('That form expired', 'Go back, refresh the page and try again.', 403);
          return;
        }
      } else if (method !== 'GET' && method !== 'HEAD') {
        send(405, 'Method not allowed', { allow: 'GET, POST' });
        return;
      }
      const out = await route({ method, url, session, form });
      if (out instanceof Redirect) send(303, '', { location: out.to });
      else if (out instanceof Raw) send(200, out.body, { 'content-type': out.type, ...out.headers });
      else send(200, out);
    } catch (err) {
      if (err instanceof SignedIn) {
        const fresh = sessions.renew(session, { user: err.user, access: err.access, theme: session.theme });
        cookies.splice(0, cookies.length, fresh.setCookie);
        services.logger.info({ user: err.user.id }, 'dashboard sign-in');
        const next = err.next && err.next.startsWith('/') && !err.next.startsWith('//') && RETURNABLE.test(err.next.split('?')[0]!) ? err.next : '/';
        send(303, '', { location: next });
      } else if (err instanceof SignedOut) {
        cookies.splice(0, cookies.length, sessions.destroy(session));
        if (err.why) send(403, loginPage(session, err.why));
        else send(303, '', { location: '/login' });
      } else if (err instanceof Forbidden) {
        problem('Not allowed', err.text ?? 'You don’t have permission for this on the dashboard. An owner can change your permissions on the Access page.', 403);
      } else if (err instanceof NotFound) {
        problem('Page not found', 'That page doesn’t exist.', 404);
      } else if (err instanceof UserFacingError || err instanceof OAuthError) {
        problem("Something's not right", err.message, 400);
      } else {
        services.logger.error({ err, path: url.pathname }, 'dashboard request failed');
        problem('Something went wrong', 'The details are in the bot log.', 500);
      }
    }
  }

  const server: Server = createServer((req, res) => {
    void handle(req, res);
  });

  // keep copying the in-game admin log, so its history outlives the game's 200-entry limit
  const pollMs = deps.gameLogPollMs ?? 3 * 60_000;
  let poll: NodeJS.Timeout | undefined;
  let firstPoll: NodeJS.Timeout | undefined;
  let firstActivity: NodeJS.Timeout | undefined;
  let activityTimer: NodeJS.Timeout | undefined;
  let reportTimer: NodeJS.Timeout | undefined;
  const pollOnce = () => {
    services.adminLog.refresh().catch((err) => services.logger.debug({ err }, 'game log copy failed'));
    services.trainings.refresh().catch((err) => services.logger.debug({ err }, 'trainings copy failed'));
    services.arrests.refresh().catch((err) => services.logger.debug({ err }, 'arrests copy failed'));
  };

  return {
    server,
    /** Start listening; resolves with the actual port (useful with port 0 in tests). */
    listen(port = cfg.port, host = cfg.host): Promise<number> {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          if (pollMs > 0) {
            firstPoll = setTimeout(pollOnce, 5_000).unref();
            poll = setInterval(pollOnce, pollMs).unref();
          }
          const actMs = deps.activityPollMs ?? (deps.gameLogPollMs === 0 ? 0 : 6 * 3600_000);
          if (actMs > 0) {
            const check = () => void services.activity.refreshIfStale().catch((err) => services.logger.warn({ err }, 'activity check failed'));
            firstActivity = setTimeout(check, 2 * 60_000).unref();
            activityTimer = setInterval(check, actMs).unref();
          }
          const repMs = deps.reportPollMs ?? (deps.gameLogPollMs === 0 ? 0 : 5 * 60_000);
          if (repMs > 0) reportTimer = setInterval(() => void reportTick().catch((err) => services.logger.warn({ err }, 'weekly report check failed')), repMs).unref();
          resolve((server.address() as AddressInfo).port);
        });
      });
    },
    close(): Promise<void> {
      clearTimeout(firstPoll);
      clearInterval(poll);
      clearTimeout(firstActivity);
      clearInterval(activityTimer);
      clearInterval(reportTimer);
      sessions.flush();
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections(); // don't leave kept-alive sockets behind
      });
    },
  };
}

class SignedIn {
  constructor(
    readonly user: import('./session.js').WebUser,
    readonly next?: string,
    readonly access?: AccessCheck & { at: number },
  ) {}
}
class SignedOut {
  constructor(readonly why?: string) {}
}
class Forbidden {
  constructor(readonly text?: string) {}
}
class NotFound {}
