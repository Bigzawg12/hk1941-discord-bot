import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { EmbedBuilder, type APIEmbed } from 'discord.js';
import type { Services } from '../types.js';
import { statusOf } from './activity.js';
import { hours } from './points.js';

/**
 * A weekly summary for staff: promotions, newly linked members, applications, trainings, arrests,
 * the most active members and who's gone quiet, and the events coming up. Posted by the bot to a
 * channel picked on the dashboard (Settings → Weekly report), once a week at a set day and hour
 * (UTC). Kept in DATA_DIR/weekly-report.json.
 */

export interface ReportSettings {
  enabled: boolean;
  guildId?: string;
  channelId?: string;
  /** 0 = Sunday … 6 = Saturday, UTC */
  day: number;
  /** 0-23, UTC */
  hour: number;
  /** the week (Monday's date) last posted, so it posts once a week */
  lastSent?: string;
  lastError?: string;
  updatedBy?: string;
}

export const DEFAULT_REPORT: ReportSettings = { enabled: false, day: 0, hour: 18 };
export const DAY_LABELS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export interface WeeklyReport {
  from: number;
  to: number;
  promotions: { name: string; from: string; to: string; by: string }[];
  demotions: number;
  newLinks: number;
  applications: { received: number; accepted: number; rejected: number; waiting: number };
  trainings: { held: number; attendees: number; hosts: { name: string; n: number }[] };
  arrests: number;
  mostActive: { userId: number; name: string; minutes: number }[];
  activity: { active: number; quiet: number; inactive: number; onLeave: number; checked: boolean };
  upcoming: { title: string; start: number }[];
}

const WEEK = 7 * 86400_000;

/** Monday (UTC) of the week `ms` is in, as YYYY-MM-DD. */
export function weekKey(ms: number): string {
  const d = new Date(ms);
  const back = (d.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - back)).toISOString().slice(0, 10);
}

/** Whether the report is due now: on its day, at or after its hour, and not sent this week yet. */
export function reportDue(s: ReportSettings, nowMs: number): boolean {
  if (!s.enabled || !s.channelId) return false;
  const d = new Date(nowMs);
  return d.getUTCDay() === s.day && d.getUTCHours() >= s.hour && s.lastSent !== weekKey(nowMs);
}

export async function buildReport(services: Services, nowMs: number): Promise<WeeklyReport> {
  const since = nowMs - WEEK;
  const army = services.config.roblox.armyGroupId;
  const [log, links, apps, trainings, arrests, act, events, away] = await Promise.all([
    services.promotionLog.list(),
    services.links.all().catch(() => []),
    services.applications.list(),
    services.trainings.list().catch(() => []),
    services.arrests.list().catch(() => []),
    services.activity.group(army),
    services.global.events().catch(() => []),
    services.leave.onLeave(nowMs),
  ]);
  const week = log.filter((e) => e.t >= since && e.groupId === army);
  const up = week.filter((e) => e.toRank > e.fromRank);
  const held = trainings.filter((t) => (t.start ?? 0) * 1000 >= since);
  const hosts = new Map<string, number>();
  for (const t of held) if (t.host) hosts.set(t.host, (hosts.get(t.host) ?? 0) + 1);
  const status = { active: 0, quiet: 0, inactive: 0 };
  for (const m of act.members) {
    if (away.has(m.userId)) continue;
    const s = statusOf(m.row, nowMs);
    if (s !== 'none') status[s]++;
  }
  const top = act.members
    .filter((m) => (m.week ?? 0) > 0)
    .sort((a, b) => (b.week ?? 0) - (a.week ?? 0))
    .slice(0, 5);
  const names = await services.users.namesFor(top.map((m) => m.userId)).catch(() => new Map<number, { name: string }>());
  return {
    from: since,
    to: nowMs,
    promotions: up.map((e) => ({ name: e.name, from: e.from, to: e.to, by: e.by })),
    demotions: week.length - up.length,
    newLinks: links.filter((l) => (l.linkedAt ?? 0) >= since).length,
    applications: {
      received: apps.filter((a) => a.createdAt >= since).length,
      accepted: apps.filter((a) => a.status === 'accepted' && (a.decidedAt ?? 0) >= since).length,
      rejected: apps.filter((a) => a.status === 'rejected' && (a.decidedAt ?? 0) >= since).length,
      waiting: apps.filter((a) => a.status === 'pending').length,
    },
    trainings: {
      held: held.length,
      attendees: held.reduce((n, t) => n + (t.people?.length ?? 0), 0),
      hosts: [...hosts].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n).slice(0, 3),
    },
    arrests: arrests.filter((a) => (a.t ?? 0) * 1000 >= since).length,
    mostActive: top.map((m) => ({ userId: m.userId, name: names.get(m.userId)?.name ?? String(m.userId), minutes: m.week ?? 0 })),
    activity: { ...status, onLeave: act.members.filter((m) => away.has(m.userId)).length, checked: !!act.checkedAt },
    upcoming: events
      .filter((e) => e.start * 1000 > nowMs && e.start * 1000 <= nowMs + WEEK)
      .sort((a, b) => a.start - b.start)
      .map((e) => ({ title: e.title, start: e.start })),
  };
}

const dayOf = (ms: number) => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

export function reportEmbed(r: WeeklyReport, title = 'Weekly report'): APIEmbed {
  const list = (lines: string[], none: string, max = 8) => (lines.length ? lines.slice(0, max).join('\n') + (lines.length > max ? `\n…and ${lines.length - max} more` : '') : none);
  const e = new EmbedBuilder()
    .setTitle(`${title}: ${dayOf(r.from)} – ${dayOf(r.to)}`)
    .setColor(0xc8102e)
    .addFields(
      {
        name: `Promotions (${r.promotions.length})`,
        value: list(
          r.promotions.map((p) => `**${p.name}**: ${p.from} → ${p.to}`),
          'None this week.',
        ) + (r.demotions ? `\n${r.demotions} demotion${r.demotions === 1 ? '' : 's'}.` : ''),
      },
      {
        name: 'Members',
        value: `${r.newLinks} newly linked account${r.newLinks === 1 ? '' : 's'}\n${r.applications.received} application${r.applications.received === 1 ? '' : 's'} in · ${r.applications.accepted} accepted · ${r.applications.rejected} rejected${r.applications.waiting ? ` · ${r.applications.waiting} waiting` : ''}`,
        inline: true,
      },
      {
        name: 'In game',
        value: `${r.trainings.held} training${r.trainings.held === 1 ? '' : 's'} held (${r.trainings.attendees} attendances)${r.trainings.hosts.length ? `\nTop hosts: ${r.trainings.hosts.map((h) => `${h.name} (${h.n})`).join(', ')}` : ''}\n${r.arrests} arrest${r.arrests === 1 ? '' : 's'}`,
        inline: true,
      },
      {
        name: 'Most active',
        value: list(
          r.mostActive.map((m, i) => `${i + 1}. **${m.name}**: ${hours(m.minutes)}`),
          r.activity.checked ? 'Fills in after a week of daily activity checks.' : 'Activity hasn’t been checked yet.',
          5,
        ),
      },
      {
        name: 'Army activity',
        value: r.activity.checked ? `${r.activity.active} active · ${r.activity.quiet} quiet · ${r.activity.inactive} inactive${r.activity.onLeave ? ` · ${r.activity.onLeave} on leave` : ''}` : 'Not checked yet.',
        inline: true,
      },
      {
        name: 'Coming up',
        value: list(
          r.upcoming.map((u) => `<t:${u.start}:f> ${u.title}`),
          'No events scheduled for the next 7 days.',
          5,
        ),
        inline: true,
      },
    )
    .setTimestamp(r.to);
  return e.toJSON();
}

export class ReportStore {
  private data: ReportSettings | null = null;
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly file: string | null) {}

  async get(): Promise<ReportSettings> {
    if (this.data) return { ...this.data };
    let raw: Partial<ReportSettings> = {};
    if (this.file) {
      try {
        raw = JSON.parse(await readFile(this.file, 'utf8')) as Partial<ReportSettings>;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
    this.data = { ...DEFAULT_REPORT, ...raw };
    return { ...this.data };
  }

  async set(next: ReportSettings): Promise<void> {
    this.data = { ...next };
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
