import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  PermissionFlagsBits,
  type Client,
  type Guild,
} from 'discord.js';
import type { Services } from '../types.js';
import { UserFacingError } from '../util/errors.js';
import { ticketNo, type Ticket, type TicketSettings } from './store.js';

/** Opening, claiming and closing tickets: shared by the panel buttons, /ticket and the dashboard. */

export const TICKET_COLOUR = 0x3a5f8a;
const MEMBER_ALLOW = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.AttachFiles, PermissionFlagsBits.EmbedLinks];
const STAFF_ALLOW = [...MEMBER_ALLOW, PermissionFlagsBits.ManageMessages];
const BOT_ALLOW = [...MEMBER_ALLOW, PermissionFlagsBits.ManageChannels, PermissionFlagsBits.ManageRoles];

/** Staff for tickets: one of the ticket staff roles, or Moderator tier and up. */
export function isTicketStaff(settings: TicketSettings, roleIds: string[], tier: number, moderatorTier: number): boolean {
  return tier >= moderatorTier || roleIds.some((r) => settings.staffRoleIds.includes(r));
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30);

/** The buttons in a ticket. */
export function ticketButtons(): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId('ticket:claim').setLabel('Claim').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('ticket:close').setLabel('Close').setStyle(ButtonStyle.Danger),
  );
}

/** Whether someone may open another ticket here; throws with the reason if not. */
export async function checkCanOpen(services: Services, guildId: string, userId: string): Promise<TicketSettings> {
  const settings = await services.tickets.settings(guildId);
  if (!settings.enabled) throw new UserFacingError('Tickets are turned off in this server.');
  const mine = await services.tickets.list({ guildId, status: 'open', openerId: userId });
  if (mine.length >= settings.maxOpen) {
    throw new UserFacingError(mine.length === 1 ? `You already have an open ticket: <#${mine[0]!.channelId}>.` : `You already have ${mine.length} open tickets. Close one first.`);
  }
  return settings;
}

/** Make the private channel, post the welcome and remember the ticket. */
export async function openTicket(
  services: Services,
  guild: Guild,
  opener: { id: string; name: string },
  topicId: string,
  subject: string,
  opts: { id: string; nowMs?: number },
): Promise<Ticket> {
  const settings = await checkCanOpen(services, guild.id, opener.id);
  const topic = settings.topics.find((t) => t.id === topicId) ?? settings.topics[0] ?? { id: 'support', label: 'Support' };
  const nextNo = await services.tickets.nextNumber(guild.id);
  const category = settings.categoryId ? guild.channels.cache.get(settings.categoryId) : undefined;
  const botId = guild.client.user?.id;
  const overwrites = [
    { id: guild.id, deny: [PermissionFlagsBits.ViewChannel] },
    { id: opener.id, allow: MEMBER_ALLOW },
    ...settings.staffRoleIds.filter((r) => guild.roles.cache.has(r)).map((r) => ({ id: r, allow: STAFF_ALLOW })),
    ...(botId ? [{ id: botId, allow: BOT_ALLOW }] : []),
  ];
  let channel;
  try {
    channel = await guild.channels.create({
      name: `ticket-${String(nextNo).padStart(4, '0')}-${slug(opener.name) || 'member'}`.slice(0, 95),
      type: ChannelType.GuildText,
      parent: category && category.type === ChannelType.GuildCategory ? category.id : undefined,
      topic: `${topic.label} ticket opened by ${opener.name}`.slice(0, 1024),
      permissionOverwrites: overwrites,
      reason: `Ticket opened by ${opener.name}`,
    });
  } catch (err) {
    services.logger.warn({ err, guild: guild.id }, 'could not make a ticket channel');
    throw new UserFacingError('I couldn’t make the ticket channel. Staff: give me Manage Channels and Manage Roles (in the ticket category too).');
  }

  const ticket = await services.tickets.create({
    id: opts.id,
    guildId: guild.id,
    channelId: channel.id,
    openerId: opener.id,
    openerName: opener.name,
    topicId: topic.id,
    topic: topic.label,
    subject: subject.trim().slice(0, 1000),
    status: 'open',
    createdAt: opts.nowMs ?? Date.now(),
    added: [],
  });

  const welcome = settings.welcome.replace(/\{user\}/g, `<@${opener.id}>`).replace(/\{topic\}/g, topic.label);
  const staffPing = settings.pingStaff ? settings.staffRoleIds.filter((r) => guild.roles.cache.has(r)) : [];
  await channel
    .send({
      content: [`<@${opener.id}>`, ...staffPing.map((r) => `<@&${r}>`)].join(' '),
      embeds: [
        new EmbedBuilder()
          .setColor(TICKET_COLOUR)
          .setTitle(`${topic.label} · Ticket ${ticketNo(ticket.number)}`)
          .setDescription(`${welcome}\n\n**What they need**\n${ticket.subject.split('\n').map((l) => `> ${l}`).join('\n')}`)
          .setFooter({ text: 'Staff: Claim to take it, Close when it’s done.' }),
      ],
      components: [ticketButtons()],
      allowedMentions: { users: [opener.id], roles: staffPing },
    })
    .catch((err: unknown) => services.logger.warn({ err }, 'could not post the ticket welcome'));

  await logNote(services, guild.client, settings, {
    embeds: [
      new EmbedBuilder()
        .setColor(TICKET_COLOUR)
        .setTitle(`Ticket ${ticketNo(ticket.number)} opened`)
        .setDescription(`<@${opener.id}> · ${topic.label} · <#${channel.id}>\n${ticket.subject.slice(0, 300)}`)
        .setTimestamp(ticket.createdAt),
    ],
  });
  return ticket;
}

async function logNote(services: Services, client: Client, settings: TicketSettings, payload: Record<string, unknown>): Promise<void> {
  if (!settings.logChannelId) return;
  const ch = await client.channels.fetch(settings.logChannelId).catch(() => null);
  if (!ch?.isSendable()) return;
  await ch.send({ ...payload, allowedMentions: { parse: [] } }).catch((err: unknown) => services.logger.warn({ err }, 'could not post to the ticket log'));
}

export async function claimTicket(services: Services, ticket: Ticket, by: { id: string; name: string }): Promise<Ticket> {
  if (ticket.claimedById === by.id) throw new UserFacingError('You’ve already claimed this ticket.');
  const t = await services.tickets.update(ticket.id, (x) => {
    x.claimedById = by.id;
    x.claimedByName = by.name;
  });
  return t ?? ticket;
}

interface TranscriptMessage {
  createdTimestamp: number;
  author: { username: string; bot?: boolean };
  content: string;
  attachments: { values(): Iterable<{ url: string; name: string | null }> };
  embeds: { title: string | null; description: string | null }[];
}

const stamp = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');

/** Plain-text transcript, oldest message first. */
export function formatTranscript(ticket: Ticket, guildName: string, messages: TranscriptMessage[], closed: { by: string; reason?: string; at: number }): string {
  const head = [
    `Ticket ${ticketNo(ticket.number)} · ${ticket.topic} · ${guildName}`,
    `Opened by ${ticket.openerName} (${ticket.openerId}) at ${stamp(ticket.createdAt)} UTC`,
    ticket.claimedByName ? `Claimed by ${ticket.claimedByName}` : null,
    `Closed by ${closed.by} at ${stamp(closed.at)} UTC${closed.reason ? `: ${closed.reason}` : ''}`,
    `What they needed: ${ticket.subject}`,
    '',
    '-'.repeat(60),
  ].filter((l): l is string => l !== null);
  const lines = messages.map((m) => {
    const parts = [m.content];
    for (const e of m.embeds) {
      const text = [e.title, e.description].filter(Boolean).join(': ');
      if (text) parts.push(`[embed] ${text}`);
    }
    for (const a of m.attachments.values()) parts.push(`[file] ${a.name ?? 'file'} ${a.url}`);
    return `[${stamp(m.createdTimestamp)}] ${m.author.username}${m.author.bot ? ' (bot)' : ''}: ${parts.filter(Boolean).join('\n    ')}`;
  });
  return [...head, ...lines, ''].join('\n');
}

/** Up to 1,000 messages in a channel, oldest first. */
async function readMessages(channel: unknown): Promise<TranscriptMessage[]> {
  const mgr = (channel as { messages?: { fetch(o: { limit: number; before?: string }): Promise<Map<string, TranscriptMessage & { id: string }>> } }).messages;
  if (!mgr) return [];
  const out: (TranscriptMessage & { id: string })[] = [];
  let before: string | undefined;
  for (let page = 0; page < 10; page++) {
    const batch = await mgr.fetch({ limit: 100, ...(before ? { before } : {}) }).catch(() => null);
    if (!batch || batch.size === 0) break;
    const list = [...batch.values()];
    out.push(...list);
    before = list[list.length - 1]!.id;
    if (batch.size < 100) break;
  }
  return out.sort((a, b) => a.createdTimestamp - b.createdTimestamp);
}

/**
 * Close a ticket: save the transcript, post it to the log channel, DM it to the opener, and delete
 * the channel (after `deleteAfterMs`, so people can read the closing message).
 */
export async function closeTicket(
  services: Services,
  client: Client,
  ticket: Ticket,
  by: { id: string; name: string },
  reason: string | undefined,
  opts: { nowMs?: number; deleteAfterMs?: number } = {},
): Promise<Ticket> {
  if (ticket.status !== 'open') throw new UserFacingError('This ticket is already closed.');
  const at = opts.nowMs ?? Date.now();
  const why = reason?.trim().slice(0, 500) || undefined;
  const settings = await services.tickets.settings(ticket.guildId);
  const channel = await client.channels.fetch(ticket.channelId).catch(() => null);
  const guildName = client.guilds.cache.get(ticket.guildId)?.name ?? 'the server';
  const messages = channel ? await readMessages(channel) : [];
  const text = formatTranscript(ticket, guildName, messages, { by: by.name, reason: why, at });
  await services.tickets.saveTranscript(ticket.id, text);
  const done =
    (await services.tickets.update(ticket.id, (t) => {
      t.status = 'closed';
      t.closedAt = at;
      t.closedById = by.id;
      t.closedByName = by.name;
      t.reason = why;
      t.messageCount = messages.length;
    })) ?? ticket;

  const file = () => ({ attachment: Buffer.from(text, 'utf8'), name: `ticket-${String(ticket.number).padStart(4, '0')}.txt` });
  const summary = new EmbedBuilder()
    .setColor(0x6b6f73)
    .setTitle(`Ticket ${ticketNo(ticket.number)} closed`)
    .setDescription(
      [
        `Opened by <@${ticket.openerId}> · ${ticket.topic}`,
        ticket.claimedById ? `Claimed by <@${ticket.claimedById}>` : null,
        `Closed by ${by.id ? `<@${by.id}>` : by.name}${why ? `: ${why}` : ''}`,
        `${messages.length} message${messages.length === 1 ? '' : 's'}. Transcript attached and on the dashboard (Tickets).`,
      ]
        .filter(Boolean)
        .join('\n'),
    )
    .setTimestamp(at);
  await logNote(services, client, settings, { embeds: [summary], files: [file()] });

  if (settings.dmTranscript) {
    const user = await Promise.resolve(client.users?.fetch(ticket.openerId)).catch(() => null);
    await user
      ?.send({
        embeds: [
          new EmbedBuilder()
            .setColor(0x6b6f73)
            .setTitle(`Your ticket ${ticketNo(ticket.number)} in ${guildName} was closed`)
            .setDescription(`${ticket.topic}${why ? `\nReason: ${why}` : ''}\n\nThe transcript is attached.`),
        ],
        files: [file()],
      })
      .catch(() => undefined);
  }

  if (channel && 'delete' in channel && typeof channel.delete === 'function') {
    const remove = () => (channel.delete as (r?: string) => Promise<unknown>)(`Ticket ${ticketNo(ticket.number)} closed by ${by.name}`).catch((err: unknown) => services.logger.warn({ err }, 'could not delete a ticket channel'));
    const wait = opts.deleteAfterMs ?? 5000;
    if (wait <= 0) await remove();
    else setTimeout(() => void remove(), wait).unref?.();
  }
  return done;
}

/** Let someone else into a ticket, or take them out. */
export async function setTicketAccess(client: Client, ticket: Ticket, userId: string, allow: boolean): Promise<void> {
  const ch = await client.channels.fetch(ticket.channelId).catch(() => null);
  const ow = (ch as { permissionOverwrites?: { edit(id: string, p: Record<string, boolean>): Promise<unknown>; delete(id: string): Promise<unknown> } } | null)?.permissionOverwrites;
  if (!ow) throw new UserFacingError('I can’t find this ticket’s channel.');
  try {
    if (allow) await ow.edit(userId, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true, AttachFiles: true, EmbedLinks: true });
    else await ow.delete(userId);
  } catch {
    throw new UserFacingError('I couldn’t change who can see this channel. Give me Manage Roles.');
  }
}
