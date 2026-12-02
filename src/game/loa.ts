import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { EmbedBuilder, type Client } from 'discord.js';
import type { Services } from '../types.js';
import { UserFacingError } from '../util/errors.js';

/**
 * Leave of absence. Members ask with /loa in Discord or on their service record; staff approve or
 * reject it (buttons in the leave channel, or the dashboard's Leave page). While an approved leave
 * covers today they show as "On leave" on the Activity tab and are left out of inactivity reviews.
 * It ends by itself after its last day. Kept in DATA_DIR/loa.json.
 */

export type LeaveStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';

export interface Leave {
  id: string;
  robloxId: number;
  robloxName: string;
  discordId?: string;
  /** first and last day, YYYY-MM-DD (UTC), both included */
  from: string;
  to: string;
  reason: string;
  createdAt: number;
  status: LeaveStatus;
  decidedBy?: string;
  decidedAt?: number;
  note?: string;
  /** the message with Approve / Reject in the leave channel */
  review?: { channelId: string; messageId: string };
}

export interface LeaveSettings {
  /** where new requests are posted for staff */
  guildId?: string;
  channelId?: string;
  /** longest leave anyone can ask for */
  maxDays: number;
}

interface LeaveFile {
  settings: LeaveSettings;
  items: Leave[];
}

export const DEFAULT_LEAVE_SETTINGS: LeaveSettings = { maxDays: 60 };
const DAY_MS = 86400_000;

export const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);

/** "2026-12-24", "24 Dec" isn't accepted; a number (of days) or "2w" is, for the last day. */
function parseDay(text: string, nowMs: number, what: string): string {
  const t = text.trim().toLowerCase();
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(t);
  if (iso) {
    const ms = Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
    const d = new Date(ms);
    if (d.getUTCMonth() !== Number(iso[2]) - 1) throw new UserFacingError(`${text} isn’t a real date.`);
    return dayOf(ms);
  }
  const rel = /^(\d{1,3})\s*(d|day|days|w|week|weeks)?$/.exec(t);
  if (rel) {
    const n = Number(rel[1]) * (rel[2]?.startsWith('w') ? 7 : 1);
    return dayOf(nowMs + n * DAY_MS);
  }
  throw new UserFacingError(`Write the ${what} as a date like ${dayOf(nowMs + 14 * DAY_MS)}, or a number of days like 14 (or 2w).`);
}

/** Check and normalise the dates someone asked for. */
export function parseLeaveDates(fromText: string | undefined, untilText: string, nowMs: number, maxDays: number): { from: string; to: string } {
  const today = dayOf(nowMs);
  const from = fromText?.trim() ? parseDay(fromText, nowMs, 'first day') : today;
  const to = parseDay(untilText, nowMs, 'last day');
  if (daysBetween(today, from) < 0) throw new UserFacingError('Leave can’t start in the past.');
  if (daysBetween(today, from) > 60) throw new UserFacingError('Leave can only be asked for up to 60 days ahead.');
  if (daysBetween(from, to) < 0) throw new UserFacingError('The last day is before the first.');
  const length = daysBetween(from, to) + 1;
  if (length > maxDays) throw new UserFacingError(`That’s ${length} days. Leave can be at most ${maxDays} days; ask an officer if you need longer.`);
  return { from, to };
}

export type LeaveState = 'waiting' | 'upcoming' | 'current' | 'ended' | 'rejected' | 'cancelled';

export function leaveState(l: Leave, nowMs: number): LeaveState {
  if (l.status === 'pending') return daysBetween(dayOf(nowMs), l.to) < 0 ? 'ended' : 'waiting';
  if (l.status !== 'approved') return l.status;
  const today = dayOf(nowMs);
  if (daysBetween(today, l.from) > 0) return 'upcoming';
  if (daysBetween(l.to, today) > 0) return 'ended';
  return 'current';
}

export const STATE_LABEL: Record<LeaveState, string> = {
  waiting: 'Waiting',
  upcoming: 'Approved, not started',
  current: 'On leave',
  ended: 'Ended',
  rejected: 'Not approved',
  cancelled: 'Cancelled',
};

/** "1 – 14 Dec" style span. */
export function leaveSpan(l: Pick<Leave, 'from' | 'to'>): string {
  const f = new Date(`${l.from}T00:00:00Z`);
  const t = new Date(`${l.to}T00:00:00Z`);
  const fmt = (d: Date, year: boolean) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: year ? 'numeric' : undefined, timeZone: 'UTC' });
  return l.from === l.to ? fmt(f, true) : `${fmt(f, f.getUTCFullYear() !== t.getUTCFullYear())} – ${fmt(t, true)}`;
}

export function leaveEmbed(l: Leave, nowMs = Date.now()): EmbedBuilder {
  const length = daysBetween(l.from, l.to) + 1;
  const e = new EmbedBuilder()
    .setTitle(`Leave of absence: ${l.robloxName}`)
    .setURL(`https://www.roblox.com/users/${l.robloxId}/profile`)
    .setDescription(`${l.discordId ? `**Discord:** <@${l.discordId}>\n` : ''}**When:** ${leaveSpan(l)} (${length} day${length === 1 ? '' : 's'}, UTC)\n**Reason:** ${l.reason || '—'}`)
    .setTimestamp(new Date(l.createdAt));
  if (l.status === 'pending') return e.setColor(0x3a5f8a).setFooter({ text: 'Staff can approve or reject' });
  const when = l.decidedAt ? `<t:${Math.floor(l.decidedAt / 1000)}:R>` : '';
  const label = { approved: '✅ Approved', rejected: '❌ Not approved', cancelled: 'Cancelled', pending: '' }[l.status];
  void nowMs;
  return e.setColor(l.status === 'approved' ? 0x3b7d3b : 0x6b6b6b).addFields({ name: label, value: `${l.decidedBy ? `by ${l.decidedBy} ` : ''}${when}${l.note ? `\n${l.note}` : ''}`.slice(0, 1024) || '—' });
}

export class LeaveStore {
  private data: LeaveFile | null = null;
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly file: string | null) {}

  private async load(): Promise<LeaveFile> {
    if (this.data) return this.data;
    this.data = { settings: { ...DEFAULT_LEAVE_SETTINGS }, items: [] };
    if (this.file) {
      try {
        const raw = JSON.parse(await readFile(this.file, 'utf8')) as Partial<LeaveFile>;
        this.data = { settings: { ...DEFAULT_LEAVE_SETTINGS, ...raw.settings }, items: Array.isArray(raw.items) ? raw.items.filter((x) => x && typeof x.id === 'string') : [] };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
    return this.data;
  }

  private async save(): Promise<void> {
    if (!this.file || !this.data) return;
    const file = this.file;
    const body = JSON.stringify(this.data, null, 1);
    this.writing = this.writing.then(async () => {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(`${file}.tmp`, body, 'utf8');
      await rename(`${file}.tmp`, file);
    });
    await this.writing;
  }

  async settings(): Promise<LeaveSettings> {
    return { ...(await this.load()).settings };
  }

  async setSettings(s: LeaveSettings): Promise<void> {
    (await this.load()).settings = { ...s };
    await this.save();
  }

  /** Delete one person's leave (a data deletion request). Returns how many went. */
  async forget(robloxId: number): Promise<number> {
    const data = await this.load();
    const before = data.items.length;
    data.items = data.items.filter((l) => l.robloxId !== robloxId);
    const n = before - data.items.length;
    if (n) await this.save();
    return n;
  }

  /** Newest first. */
  async list(filter: { robloxId?: number; status?: LeaveStatus } = {}): Promise<Leave[]> {
    return (await this.load()).items
      .filter((l) => (filter.robloxId === undefined || l.robloxId === filter.robloxId) && (!filter.status || l.status === filter.status))
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((l) => ({ ...l }));
  }

  async get(id: string): Promise<Leave | null> {
    const l = (await this.load()).items.find((x) => x.id === id);
    return l ? { ...l } : null;
  }

  async put(l: Leave): Promise<void> {
    const data = await this.load();
    const i = data.items.findIndex((x) => x.id === l.id);
    if (i >= 0) data.items[i] = { ...l };
    else data.items.push({ ...l });
    // keep the last 2000
    if (data.items.length > 2000) data.items = data.items.sort((a, b) => b.createdAt - a.createdAt).slice(0, 2000);
    await this.save();
  }

  /** Who is on approved leave today: Roblox ID → their leave. */
  async onLeave(nowMs: number): Promise<Map<number, Leave>> {
    const out = new Map<number, Leave>();
    for (const l of (await this.load()).items) if (leaveState(l, nowMs) === 'current') out.set(l.robloxId, { ...l });
    return out;
  }
}

/** Approve or reject a waiting request; updates the leave channel's message and DMs them. */
export async function decideLeave(
  services: Services,
  client: Client | null,
  id: string,
  o: { approve: boolean; byName: string; byDiscordId: string; note?: string; dashboard?: boolean },
): Promise<Leave> {
  const l = await services.leave.get(id);
  if (!l) throw new UserFacingError('That leave request doesn’t exist any more.');
  if (l.status !== 'pending') throw new UserFacingError('This leave request was already decided.');
  if (l.discordId && l.discordId === o.byDiscordId) throw new UserFacingError('You can’t decide your own leave.');
  l.status = o.approve ? 'approved' : 'rejected';
  l.decidedBy = o.byName;
  l.decidedAt = Date.now();
  l.note = (o.note ?? '').trim().slice(0, 300) || undefined;
  await services.leave.put(l);
  await services.audit.record({
    actorId: o.byDiscordId,
    actorName: `${o.byName}${o.dashboard ? ' (dashboard)' : ''}`,
    action: o.approve ? 'Leave approved' : 'Leave rejected',
    detail: `${l.robloxName} (${l.robloxId}): ${leaveSpan(l)}${l.note ? `\n${l.note}` : ''}`,
    ok: true,
  });
  if (client && l.review) {
    const ch = await client.channels.fetch(l.review.channelId).catch(() => null);
    if (ch && 'messages' in ch) {
      const msg = await ch.messages.fetch(l.review.messageId).catch(() => null);
      await msg?.edit({ embeds: [leaveEmbed(l)], components: [] }).catch(() => undefined);
    }
  }
  if (client && l.discordId) {
    const text = o.approve
      ? `✅ Your leave of absence (${leaveSpan(l)}) was approved by ${o.byName}.${l.note ? `\n> ${l.note}` : ''}`
      : `Your leave of absence (${leaveSpan(l)}) wasn’t approved by ${o.byName}.${l.note ? `\n> ${l.note}` : ''}`;
    await client.users.send(l.discordId, { content: text, allowedMentions: { parse: [] } }).catch(() => undefined);
  }
  return l;
}

/** Post a new request where staff see it (if a leave channel is set). */
export async function postLeave(services: Services, client: Client | null, l: Leave): Promise<boolean> {
  const st = await services.leave.settings();
  if (!client || !st.channelId) return false;
  const ch = await client.channels.fetch(st.channelId).catch(() => null);
  if (!ch || !('send' in ch) || typeof ch.send !== 'function') return false;
  const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = await import('discord.js');
  const msg = await (ch as { send(o: unknown): Promise<{ id: string }> })
    .send({
      embeds: [leaveEmbed(l)],
      components: [
        new ActionRowBuilder<InstanceType<typeof ButtonBuilder>>().addComponents(
          new ButtonBuilder().setCustomId(`loa:approve:${l.id}`).setLabel('Approve').setStyle(ButtonStyle.Success),
          new ButtonBuilder().setCustomId(`loa:reject:${l.id}`).setLabel('Reject').setStyle(ButtonStyle.Danger),
        ),
      ],
      allowedMentions: { parse: [] },
    })
    .catch(() => null);
  if (!msg) return false;
  l.review = { channelId: st.channelId, messageId: msg.id };
  await services.leave.put(l);
  return true;
}

/** A new request, from Discord or the dashboard. One waiting request at a time. */
export async function requestLeave(
  services: Services,
  client: Client | null,
  o: { robloxId: number; robloxName: string; discordId?: string; from?: string; until: string; reason: string; nowMs: number; newId: string },
): Promise<{ leave: Leave; posted: boolean }> {
  const st = await services.leave.settings();
  const { from, to } = parseLeaveDates(o.from, o.until, o.nowMs, st.maxDays);
  const reason = o.reason.trim().slice(0, 300);
  if (!reason) throw new UserFacingError('Give a short reason.');
  const waiting = (await services.leave.list({ robloxId: o.robloxId, status: 'pending' })).filter((l) => leaveState(l, o.nowMs) === 'waiting');
  if (waiting.length) throw new UserFacingError(`You already have a leave request waiting (${leaveSpan(waiting[0]!)}). Cancel it first to change it.`);
  const leave: Leave = { id: o.newId, robloxId: o.robloxId, robloxName: o.robloxName, discordId: o.discordId, from, to, reason, createdAt: o.nowMs, status: 'pending' };
  await services.leave.put(leave);
  const posted = await postLeave(services, client, leave);
  return { leave, posted };
}

/** Cancel your own waiting or approved (not yet ended) leave. */
export async function cancelLeave(services: Services, robloxId: number, id: string | undefined, nowMs: number): Promise<Leave> {
  const mine = (await services.leave.list({ robloxId })).filter((l) => ['waiting', 'upcoming', 'current'].includes(leaveState(l, nowMs)));
  const l = id ? mine.find((x) => x.id === id) : mine[0];
  if (!l) throw new UserFacingError('You have no leave to cancel.');
  l.status = 'cancelled';
  l.decidedAt = nowMs;
  l.decidedBy = l.robloxName;
  await services.leave.put(l);
  return l;
}
