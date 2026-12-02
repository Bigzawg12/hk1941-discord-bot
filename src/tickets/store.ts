import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/**
 * Support tickets: someone presses a button on a ticket panel, says what they need, and gets a
 * private channel with staff. Closing it saves a transcript (posted to the log channel, sent to
 * them, and kept for the dashboard's Tickets page). Settings are per Discord server. Kept in
 * DATA_DIR/tickets.json, transcripts in DATA_DIR/ticket-transcripts/.
 */

export interface TicketTopic {
  /** short id used on the panel button (letters, numbers and dashes) */
  id: string;
  label: string;
  /** shown in the form someone fills in */
  hint?: string;
}

export interface TicketSettings {
  enabled: boolean;
  /** Discord category the ticket channels go in */
  categoryId?: string;
  /** roles that see and answer every ticket (Moderator tier and up always can) */
  staffRoleIds: string[];
  /** where open and close notes and transcripts are posted */
  logChannelId?: string;
  /** one panel button each (up to 5) */
  topics: TicketTopic[];
  /** open tickets one person may have at once */
  maxOpen: number;
  /** first message in a new ticket; {user} and {topic} are filled in */
  welcome: string;
  /** ping the staff roles in a new ticket */
  pingStaff: boolean;
  /** DM the transcript to whoever opened it when it closes */
  dmTranscript: boolean;
  updatedBy?: string;
  updatedAt?: number;
}

export const DEFAULT_TICKET_SETTINGS: TicketSettings = {
  enabled: true,
  staffRoleIds: [],
  topics: [{ id: 'support', label: 'Support' }],
  maxOpen: 1,
  welcome: 'Thanks for opening a ticket, {user}. Staff will be with you soon. Add anything else that helps (screenshots, usernames, times) below.',
  pingStaff: true,
  dmTranscript: true,
};

export type TicketStatus = 'open' | 'closed';

export interface Ticket {
  id: string;
  guildId: string;
  /** per server, from 1 */
  number: number;
  channelId: string;
  openerId: string;
  openerName: string;
  topicId: string;
  topic: string;
  /** what they said they need */
  subject: string;
  status: TicketStatus;
  createdAt: number;
  claimedById?: string;
  claimedByName?: string;
  /** people added with /ticket add */
  added: string[];
  closedAt?: number;
  closedById?: string;
  closedByName?: string;
  reason?: string;
  /** messages in the transcript */
  messageCount?: number;
}

interface TicketFile {
  settings: Record<string, TicketSettings>;
  counters: Record<string, number>;
  tickets: Ticket[];
}

const KEEP = 3000;

export const ticketNo = (n: number) => `#${String(n).padStart(4, '0')}`;

export class TicketStore {
  private data: TicketFile | null = null;
  private writing: Promise<void> = Promise.resolve();
  private readonly transcripts = new Map<string, string>();

  constructor(private readonly file: string | null) {}

  private get transcriptDir(): string | null {
    return this.file ? join(dirname(this.file), 'ticket-transcripts') : null;
  }

  private async load(): Promise<TicketFile> {
    if (this.data) return this.data;
    this.data = { settings: {}, counters: {}, tickets: [] };
    if (this.file) {
      try {
        const raw = JSON.parse(await readFile(this.file, 'utf8')) as Partial<TicketFile>;
        this.data = {
          settings: raw.settings && typeof raw.settings === 'object' ? raw.settings : {},
          counters: raw.counters && typeof raw.counters === 'object' ? raw.counters : {},
          tickets: Array.isArray(raw.tickets) ? raw.tickets.filter((t) => t && typeof t.id === 'string') : [],
        };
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

  async settings(guildId: string): Promise<TicketSettings> {
    const s = (await this.load()).settings[guildId];
    return { ...DEFAULT_TICKET_SETTINGS, ...s, staffRoleIds: [...(s?.staffRoleIds ?? [])], topics: (s?.topics ?? DEFAULT_TICKET_SETTINGS.topics).map((t) => ({ ...t })) };
  }

  async setSettings(guildId: string, s: TicketSettings): Promise<void> {
    (await this.load()).settings[guildId] = { ...s };
    await this.save();
  }

  /** The number the next ticket in this server gets. */
  async nextNumber(guildId: string): Promise<number> {
    return ((await this.load()).counters[guildId] ?? 0) + 1;
  }

  /** Make a new ticket with the server's next number. */
  async create(t: Omit<Ticket, 'number'>): Promise<Ticket> {
    const data = await this.load();
    const number = (data.counters[t.guildId] ?? 0) + 1;
    data.counters[t.guildId] = number;
    const ticket: Ticket = { ...t, number };
    data.tickets.push(ticket);
    if (data.tickets.length > KEEP) {
      const drop = data.tickets
        .filter((x) => x.status === 'closed')
        .sort((a, b) => (a.closedAt ?? 0) - (b.closedAt ?? 0))
        .slice(0, data.tickets.length - KEEP)
        .map((x) => x.id);
      const gone = new Set(drop);
      data.tickets = data.tickets.filter((x) => !gone.has(x.id));
    }
    await this.save();
    return { ...ticket };
  }

  async update(id: string, change: (t: Ticket) => void): Promise<Ticket | null> {
    const t = (await this.load()).tickets.find((x) => x.id === id);
    if (!t) return null;
    change(t);
    await this.save();
    return { ...t, added: [...t.added] };
  }

  async get(id: string): Promise<Ticket | null> {
    const t = (await this.load()).tickets.find((x) => x.id === id);
    return t ? { ...t, added: [...t.added] } : null;
  }

  /** The open ticket in this channel, if it is one. */
  async byChannel(channelId: string): Promise<Ticket | null> {
    const t = (await this.load()).tickets.find((x) => x.channelId === channelId && x.status === 'open');
    return t ? { ...t, added: [...t.added] } : null;
  }

  /** Newest first. */
  async list(filter: { guildId?: string; status?: TicketStatus; openerId?: string } = {}): Promise<Ticket[]> {
    return (await this.load()).tickets
      .filter((t) => (!filter.guildId || t.guildId === filter.guildId) && (!filter.status || t.status === filter.status) && (!filter.openerId || t.openerId === filter.openerId))
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((t) => ({ ...t, added: [...t.added] }));
  }

  /** Delete every ticket someone opened, with the transcripts (a data deletion request). Returns how many. */
  async forget(discordId: string): Promise<number> {
    const data = await this.load();
    const gone = data.tickets.filter((t) => t.openerId === discordId);
    if (!gone.length) return 0;
    data.tickets = data.tickets.filter((t) => t.openerId !== discordId);
    for (const t of gone) {
      this.transcripts.delete(t.id);
      const dir = this.transcriptDir;
      if (dir) await rm(join(dir, `${t.id.replace(/[^a-z0-9]/gi, '')}.txt`), { force: true });
    }
    await this.save();
    return gone.length;
  }

  async saveTranscript(id: string, text: string): Promise<void> {
    const dir = this.transcriptDir;
    if (!dir) {
      this.transcripts.set(id, text);
      return;
    }
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${id.replace(/[^a-z0-9]/gi, '')}.txt`), text, 'utf8');
  }

  async transcript(id: string): Promise<string | null> {
    const dir = this.transcriptDir;
    if (!dir) return this.transcripts.get(id) ?? null;
    try {
      return await readFile(join(dir, `${id.replace(/[^a-z0-9]/gi, '')}.txt`), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }
}

/** "Bug report | Something broken in game" lines → topics (up to 5). */
export function parseTopics(text: string): TicketTopic[] {
  const out: TicketTopic[] = [];
  for (const line of text.split(/\r?\n/)) {
    const [labelRaw, ...rest] = line.split('|');
    const label = (labelRaw ?? '').trim().slice(0, 40);
    if (!label) continue;
    let id = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 20) || 'topic';
    while (out.some((t) => t.id === id)) id = `${id.slice(0, 17)}-${out.length + 1}`;
    const hint = rest.join('|').trim().slice(0, 100);
    out.push(hint ? { id, label, hint } : { id, label });
    if (out.length === 5) break;
  }
  return out;
}

export const topicsToText = (topics: TicketTopic[]) => topics.map((t) => (t.hint ? `${t.label} | ${t.hint}` : t.label)).join('\n');
