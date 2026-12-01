import { Collection, PermissionFlagsBits } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { actionButtons, readPanel } from '../src/posts/panels.js';
import { renderPanel } from '../src/posts/render.js';
import { parseTopics, TicketStore, topicsToText } from '../src/tickets/store.js';
import { closeTicket, formatTranscript, isTicketStaff, openTicket } from '../src/tickets/tickets.js';
import type { Services } from '../src/types.js';
import { UserFacingError } from '../src/util/errors.js';

const GUILD = '700000000000000001';
const BOT = '600000000000000009';
const STAFF_ROLE = '710000000000000001';
const CATEGORY = '720000000000000001';
const LOG = '730000000000000001';

/** Just enough of discord.js for tickets: a guild that makes channels, and a client that finds them. */
function world() {
  const sent: { channelId: string; payload: Record<string, unknown> }[] = [];
  const dms: Record<string, unknown>[] = [];
  const deleted: string[] = [];
  const created: Record<string, unknown>[] = [];
  const channels = new Map<string, unknown>();
  let n = 0;
  const makeChannel = (id: string, history: { id: string; createdTimestamp: number; author: { username: string; bot?: boolean }; content: string }[] = []) => {
    const ch = {
      id,
      guildId: GUILD,
      isSendable: () => true,
      send: async (payload: Record<string, unknown>) => {
        sent.push({ channelId: id, payload });
        return { id: `m${++n}` };
      },
      delete: async () => {
        deleted.push(id);
        channels.delete(id);
      },
      messages: {
        fetch: async () => new Collection(history.map((m) => [m.id, { ...m, attachments: new Collection(), embeds: [] }])),
      },
    };
    channels.set(id, ch);
    return ch;
  };
  makeChannel(LOG);
  const client = {
    user: { id: BOT },
    channels: { fetch: async (id: string) => channels.get(id) ?? null },
    guilds: { cache: new Map([[GUILD, { name: 'HK1941 Test' }]]) },
    users: { fetch: async () => ({ send: async (p: Record<string, unknown>) => void dms.push(p) }) },
  };
  const guild = {
    id: GUILD,
    name: 'HK1941 Test',
    client,
    roles: { cache: new Map([[STAFF_ROLE, { id: STAFF_ROLE }]]) },
    channels: {
      cache: new Map([[CATEGORY, { id: CATEGORY, type: 4 }]]),
      create: async (o: Record<string, unknown>) => {
        created.push(o);
        return makeChannel(`74000000000000000${created.length}`, [
          { id: '2', createdTimestamp: Date.UTC(2026, 11, 1, 18, 5), author: { username: 'Sgt_Mod' }, content: 'Sorted, check now.' },
          { id: '1', createdTimestamp: Date.UTC(2026, 11, 1, 18, 1), author: { username: 'pte_jones' }, content: 'My roles are wrong' },
        ]);
      },
    },
  };
  const tickets = new TicketStore(null);
  const services = { tickets, logger: { warn: () => undefined, error: () => undefined } } as unknown as Services;
  return { services, guild: guild as never, client: client as never, sent, dms, deleted, created, tickets };
}

describe('tickets', () => {
  it('reads ticket types one per line, with optional hints, up to 5', () => {
    const t = parseTopics('Support\nReport a player | Who, what, when\n\nSupport\nA\nB\nC');
    expect(t).toEqual([
      { id: 'support', label: 'Support' },
      { id: 'report-a-player', label: 'Report a player', hint: 'Who, what, when' },
      { id: 'support-3', label: 'Support' },
      { id: 'a', label: 'A' },
      { id: 'b', label: 'B' },
    ]);
    expect(topicsToText(t.slice(0, 2))).toBe('Support\nReport a player | Who, what, when');
  });

  it('staff are the ticket roles or Moderator and up', () => {
    const s = { staffRoleIds: [STAFF_ROLE] } as never;
    expect(isTicketStaff(s, [STAFF_ROLE], 0, 2)).toBe(true);
    expect(isTicketStaff(s, [], 2, 2)).toBe(true);
    expect(isTicketStaff(s, ['other'], 1, 2)).toBe(false);
  });

  it('opens a private channel, limits open tickets, and closes with a transcript', async () => {
    const w = world();
    await w.tickets.setSettings(GUILD, {
      ...(await w.tickets.settings(GUILD)),
      categoryId: CATEGORY,
      logChannelId: LOG,
      staffRoleIds: [STAFF_ROLE],
      topics: parseTopics('Support\nAppeal'),
    });
    const t = await openTicket(w.services, w.guild, { id: '555', name: 'Pte Jones' }, 'appeal', 'My roles are wrong', { id: 'abc123', nowMs: Date.UTC(2026, 11, 1, 18) });
    expect(t).toMatchObject({ number: 1, topic: 'Appeal', status: 'open', openerId: '555' });
    const made = w.created[0] as { name: string; parent: string; permissionOverwrites: { id: string; allow?: bigint[]; deny?: bigint[] }[] };
    expect(made.name).toBe('ticket-0001-pte-jones');
    expect(made.parent).toBe(CATEGORY);
    expect(made.permissionOverwrites.find((o) => o.id === GUILD)!.deny).toContain(PermissionFlagsBits.ViewChannel);
    expect(made.permissionOverwrites.map((o) => o.id)).toEqual([GUILD, '555', STAFF_ROLE, BOT]);
    // the welcome pings the opener and staff, with Claim and Close
    const welcome = w.sent.find((s) => s.channelId === t.channelId)!.payload;
    expect(welcome.content).toBe(`<@555> <@&${STAFF_ROLE}>`);
    expect(JSON.stringify(welcome.components)).toContain('ticket:close');
    // one open ticket each
    await expect(openTicket(w.services, w.guild, { id: '555', name: 'Pte Jones' }, 'support', 'again', { id: 'abc124' })).rejects.toThrow(UserFacingError);

    const done = await closeTicket(w.services, w.client, t, { id: '77', name: 'Sgt_Mod' }, 'Fixed', { nowMs: Date.UTC(2026, 11, 1, 18, 10), deleteAfterMs: 0 });
    expect(done).toMatchObject({ status: 'closed', closedByName: 'Sgt_Mod', reason: 'Fixed', messageCount: 2 });
    const text = (await w.tickets.transcript(t.id))!;
    expect(text).toContain('Ticket #0001 · Appeal · HK1941 Test');
    expect(text.indexOf('pte_jones: My roles are wrong')).toBeLessThan(text.indexOf('Sgt_Mod: Sorted, check now.'));
    expect(w.deleted).toEqual([t.channelId]);
    const logged = w.sent.filter((s) => s.channelId === LOG);
    expect(logged).toHaveLength(2); // opened, closed (with the file)
    expect((logged[1]!.payload.files as { name: string }[])[0]!.name).toBe('ticket-0001.txt');
    expect(w.dms).toHaveLength(1);
    // closed, so they can open another; numbers keep counting
    const next = await openTicket(w.services, w.guild, { id: '555', name: 'Pte Jones' }, 'support', 'again', { id: 'abc125' });
    expect(next.number).toBe(2);
    await expect(closeTicket(w.services, w.client, done, { id: '77', name: 'x' }, undefined)).rejects.toThrow(/already closed/);
  });

  it('turned off: no new tickets', async () => {
    const w = world();
    await w.tickets.setSettings(GUILD, { ...(await w.tickets.settings(GUILD)), enabled: false });
    await expect(openTicket(w.services, w.guild, { id: '1', name: 'a' }, 'support', 'x', { id: 'aaa111' })).rejects.toThrow(/turned off/);
  });

  it('transcripts list files and embeds', () => {
    const text = formatTranscript(
      { number: 3, topic: 'Support', openerName: 'A', openerId: '1', createdAt: 0, subject: 'Help' } as never,
      'G',
      [{ createdTimestamp: 0, author: { username: 'bot', bot: true }, content: '', embeds: [{ title: 'Hi', description: 'there' }], attachments: new Collection([['f', { url: 'https://x/y.png', name: 'y.png' }]]) }],
      { by: 'B', at: 0 },
    );
    expect(text).toContain('bot (bot): [embed] Hi: there');
    expect(text).toContain('[file] y.png https://x/y.png');
  });
});

describe('panel action buttons', () => {
  it('render as buttons above the links and read back from the message', () => {
    const actions = actionButtons(['verify', 'ticket', 'loa'], parseTopics('Support\nAppeal'));
    expect(actions.map((a) => a.customId)).toEqual(['verify:begin', 'verify:update', 'ticket:open:support', 'ticket:open:appeal', 'loa:open']);
    const out = renderPanel({ title: 'T', body: 'B', buttons: [{ label: 'Site', url: 'https://example.com' }], colour: 1, actions }, { name: 'G' });
    const rows = out.components.map((r) => r.toJSON());
    expect(rows).toHaveLength(2);
    expect(rows[0]!.components).toHaveLength(5);
    const msg = {
      embeds: [{ title: 'T', description: 'B', footer: { text: 'G' }, color: 1 }],
      components: rows,
      attachments: new Collection(),
    };
    expect(readPanel(msg as never).actions).toEqual(['verify', 'ticket', 'loa']);
    // one ticket type: a plain "Open a ticket" button
    expect(actionButtons(['ticket'], parseTopics('Support'))[0]!.label).toBe('Open a ticket');
  });
});
