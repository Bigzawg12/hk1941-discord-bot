import { InteractionContextType, SlashCommandBuilder, type ButtonInteraction, type ChatInputCommandInteraction, type Guild, type ModalSubmitInteraction } from 'discord.js';
import { ephemeral, memberRoleIds } from '../discord/helpers.js';
import { Tier } from '../permissions/tiers.js';
import { field, modal, newToken } from '../posts/workflow.js';
import { ticketNo, type Ticket } from '../tickets/store.js';
import { checkCanOpen, claimTicket, closeTicket, isTicketStaff, openTicket, setTicketAccess } from '../tickets/tickets.js';
import { defineCommand, type CommandContext } from '../types.js';
import { UserFacingError } from '../util/errors.js';

/**
 * Support tickets. Members open one with a button on a ticket panel (Panels → New panel → Support
 * tickets); staff answer in the private channel. /ticket add, remove, claim and close work inside
 * a ticket. Set up on the dashboard's Tickets page.
 */

type Ctx = CommandContext<ChatInputCommandInteraction | ButtonInteraction | ModalSubmitInteraction>;

const who = (i: Ctx['interaction']) => ({ id: i.user.id, name: i.user.globalName ?? i.user.username });

/** The open ticket this interaction is in; throws if it isn't in one. */
async function here(ctx: Ctx): Promise<Ticket> {
  const t = await ctx.services.tickets.byChannel(ctx.interaction.channelId ?? '');
  if (!t) throw new UserFacingError('Use this inside an open ticket.');
  return t;
}

async function staff(ctx: Ctx, t: Ticket): Promise<boolean> {
  const settings = await ctx.services.tickets.settings(t.guildId);
  return isTicketStaff(settings, memberRoleIds(ctx.interaction.member), ctx.caller.tier, Tier.Moderator);
}

async function needStaff(ctx: Ctx, t: Ticket): Promise<void> {
  if (!(await staff(ctx, t))) throw new UserFacingError('Only ticket staff can do that.');
}

async function askClose(ctx: CommandContext<ButtonInteraction>, t: Ticket): Promise<void> {
  if (t.openerId !== ctx.interaction.user.id) await needStaff(ctx, t);
  await ctx.interaction.showModal(modal(`ticket:why:${t.id}`, `Close ticket ${ticketNo(t.number)}`, [field('reason', 'Reason (optional)', { long: true, max: 500, placeholder: 'Sorted: role given' })]));
}

async function doClose(ctx: Ctx, t: Ticket, reason: string | undefined): Promise<void> {
  const { interaction, services } = ctx;
  if (t.openerId !== interaction.user.id) await needStaff(ctx, t);
  await interaction.reply({ content: `🔒 Closing ticket ${ticketNo(t.number)}${reason ? `: ${reason}` : ''}. This channel will be deleted in a few seconds; the transcript is saved.`, allowedMentions: { parse: [] } });
  await closeTicket(services, interaction.client, t, who(interaction), reason);
}

export default defineCommand({
  tier: Tier.Everyone,
  help: 'Support tickets: open one with a ticket panel’s button. Inside a ticket, staff can /ticket add or remove someone, claim it, and anyone in it can /ticket close.',
  data: new SlashCommandBuilder()
    .setName('ticket')
    .setDescription('Support tickets')
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((s) => s.setName('close').setDescription('Close this ticket').addStringOption((o) => o.setName('reason').setDescription('Why (saved with the transcript)').setMaxLength(500)))
    .addSubcommand((s) => s.setName('claim').setDescription('Take this ticket (staff)'))
    .addSubcommand((s) => s.setName('add').setDescription('Let someone into this ticket (staff)').addUserOption((o) => o.setName('user').setDescription('Who').setRequired(true)))
    .addSubcommand((s) => s.setName('remove').setDescription('Take someone out of this ticket (staff)').addUserOption((o) => o.setName('user').setDescription('Who').setRequired(true))),

  async execute(ctx) {
    const { interaction, services } = ctx;
    const sub = interaction.options.getSubcommand(true);
    const t = await here(ctx);
    if (sub === 'close') return doClose(ctx, t, interaction.options.getString('reason') ?? undefined);
    await needStaff(ctx, t);
    if (sub === 'claim') {
      await claimTicket(services, t, who(interaction));
      await interaction.reply({ content: `🙋 <@${interaction.user.id}> is handling this ticket.`, allowedMentions: { parse: [] } });
      return;
    }
    const user = interaction.options.getUser('user', true);
    if (user.id === t.openerId) throw new UserFacingError('They opened this ticket, so they’re already in it.');
    if (sub === 'add') {
      await setTicketAccess(interaction.client, t, user.id, true);
      await services.tickets.update(t.id, (x) => {
        if (!x.added.includes(user.id)) x.added.push(user.id);
      });
      await interaction.reply({ content: `➕ Added <@${user.id}> to this ticket.`, allowedMentions: { users: [user.id] } });
      return;
    }
    await setTicketAccess(interaction.client, t, user.id, false);
    await services.tickets.update(t.id, (x) => {
      x.added = x.added.filter((u) => u !== user.id);
    });
    await interaction.reply({ content: `➖ Removed <@${user.id}> from this ticket.`, allowedMentions: { parse: [] } });
  },

  async button(ctx: CommandContext<ButtonInteraction>) {
    const { interaction, services } = ctx;
    const [, action, arg = ''] = interaction.customId.split(':');
    if (action === 'open') {
      if (!interaction.guildId) return;
      const settings = await checkCanOpen(services, interaction.guildId, interaction.user.id);
      const topic = settings.topics.find((t) => t.id === arg) ?? settings.topics[0];
      await interaction.showModal(
        modal(`ticket:new:${topic?.id ?? ''}`, topic ? `Open a ticket: ${topic.label}` : 'Open a ticket', [
          field('subject', 'What do you need help with?', { long: true, required: true, max: 1000, placeholder: topic?.hint ?? 'Tell staff what’s going on.' }),
        ]),
      );
      return;
    }
    const t = await here(ctx);
    if (action === 'close') return askClose(ctx, t);
    if (action === 'claim') {
      await needStaff(ctx, t);
      await claimTicket(services, t, who(interaction));
      await interaction.reply({ content: `🙋 <@${interaction.user.id}> is handling this ticket.`, allowedMentions: { parse: [] } });
    }
  },

  async modal(ctx: CommandContext<ModalSubmitInteraction>) {
    const { interaction, services } = ctx;
    const [, kind, arg = ''] = interaction.customId.split(':');
    if (kind === 'new') {
      const guild = interaction.guild as Guild | null;
      if (!guild) throw new UserFacingError('Use this in the server.');
      await interaction.deferReply(ephemeral);
      const t = await openTicket(services, guild, who(interaction), arg, interaction.fields.getTextInputValue('subject'), { id: newToken() });
      await interaction.editReply({ content: `🎫 Your ticket is open: <#${t.channelId}>` });
      return;
    }
    if (kind === 'why') {
      const t = await services.tickets.get(arg);
      if (!t || t.status !== 'open') throw new UserFacingError('This ticket is already closed.');
      return doClose(ctx, t, interaction.fields.getTextInputValue('reason') || undefined);
    }
  },
});
