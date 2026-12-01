import { InteractionContextType, SlashCommandBuilder, type ButtonInteraction, type ModalSubmitInteraction } from 'discord.js';
import { ephemeral } from '../discord/helpers.js';
import { cancelLeave, decideLeave, leaveSpan, leaveState, requestLeave, STATE_LABEL } from '../game/loa.js';
import { Tier } from '../permissions/tiers.js';
import { field, modal, newToken } from '../posts/workflow.js';
import { defineCommand, type CommandContext } from '../types.js';
import { UserFacingError } from '../util/errors.js';

/**
 * /loa: ask for a leave of absence, see yours, or cancel it. Requests go to the leave channel
 * (set on the dashboard's Leave page) with Approve / Reject for staff (Moderator and up there),
 * and to the dashboard.
 */
export default defineCommand({
  tier: Tier.Everyone,
  help: 'Ask for a leave of absence (/loa request), see yours (/loa status) or cancel it (/loa cancel). Needs a linked Roblox account.',
  data: new SlashCommandBuilder()
    .setName('loa')
    .setDescription('Leave of absence')
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((s) =>
      s
        .setName('request')
        .setDescription('Ask for a leave of absence')
        .addStringOption((o) => o.setName('until').setDescription('Last day (YYYY-MM-DD), or a number of days like 14 or 2w').setRequired(true).setMaxLength(20))
        .addStringOption((o) => o.setName('reason').setDescription('Why (staff see it)').setRequired(true).setMaxLength(300))
        .addStringOption((o) => o.setName('from').setDescription('First day (YYYY-MM-DD); default today').setMaxLength(20)),
    )
    .addSubcommand((s) => s.setName('status').setDescription('See your leave'))
    .addSubcommand((s) => s.setName('cancel').setDescription('Cancel your waiting or current leave')),

  async execute(ctx) {
    const { interaction, services } = ctx;
    const sub = interaction.options.getSubcommand(true);
    const link = await services.links.get(interaction.user.id);
    if (!link) throw new UserFacingError('Link your Roblox account first with /verify.');
    const now = Date.now();

    if (sub === 'request') {
      await interaction.deferReply(ephemeral);
      const { leave, posted } = await requestLeave(services, interaction.client, {
        robloxId: link.robloxId,
        robloxName: link.robloxName,
        discordId: interaction.user.id,
        from: interaction.options.getString('from') ?? undefined,
        until: interaction.options.getString('until', true),
        reason: interaction.options.getString('reason', true),
        nowMs: now,
        newId: newToken(),
      });
      await interaction.editReply({
        content: `📝 Your leave request for **${leaveSpan(leave)}** (UTC) is in${posted ? '' : ' (staff will see it on the dashboard)'}. You'll get a DM when it's decided, if your DMs are open.`,
      });
      return;
    }

    if (sub === 'cancel') {
      const l = await cancelLeave(services, link.robloxId, undefined, now);
      await interaction.reply({ content: `Cancelled your leave for ${leaveSpan(l)}.`, ...ephemeral });
      return;
    }

    const mine = (await services.leave.list({ robloxId: link.robloxId })).slice(0, 5);
    await interaction.reply({
      content: mine.length
        ? mine.map((l) => `**${leaveSpan(l)}**: ${STATE_LABEL[leaveState(l, now)]}${l.note ? ` (${l.note})` : ''}`).join('\n')
        : 'You have no leave on record. Ask with `/loa request`.',
      ...ephemeral,
    });
  },

  async button(ctx: CommandContext<ButtonInteraction>) {
    const { interaction, services, caller } = ctx;
    const [, action, id = ''] = interaction.customId.split(':');
    if (action === 'open') {
      // the Request leave button on a leave panel: anyone linked
      if (!(await services.links.get(interaction.user.id))) throw new UserFacingError('Link your Roblox account first with /verify.');
      await interaction.showModal(
        modal('loa:new', 'Ask for a leave of absence', [
          field('until', 'Last day (YYYY-MM-DD), or days like 14 or 2w', { required: true, max: 20, placeholder: '2w' }),
          field('reason', 'Why (staff see it)', { long: true, required: true, max: 300 }),
          field('from', 'First day (YYYY-MM-DD); empty for today', { max: 20 }),
        ]),
      );
      return;
    }
    if (caller.tier < Tier.Moderator) {
      await interaction.reply({ content: 'Only staff (Moderator and up) can decide leave.', ...ephemeral });
      return;
    }
    const l = await services.leave.get(id);
    if (!l || l.status !== 'pending') {
      await interaction.reply({ content: 'This leave request was already decided.', ...ephemeral });
      return;
    }
    if (action === 'reject') {
      await interaction.showModal(modal(`loa:why:${id}`, 'Reject this leave', [field('note', 'Reason (sent to them)', { long: true, max: 300, placeholder: 'Optional' })]));
      return;
    }
    if (action !== 'approve') return;
    await interaction.deferReply(ephemeral);
    const done = await decideLeave(services, interaction.client, id, { approve: true, byName: caller.robloxName ?? interaction.user.username, byDiscordId: interaction.user.id });
    await interaction.editReply({ content: `✅ Approved ${done.robloxName}'s leave (${leaveSpan(done)}).` });
  },

  async modal(ctx: CommandContext<ModalSubmitInteraction>) {
    const { interaction, services, caller } = ctx;
    const [, kind, id = ''] = interaction.customId.split(':');
    if (kind === 'new') {
      const link = await services.links.get(interaction.user.id);
      if (!link) throw new UserFacingError('Link your Roblox account first with /verify.');
      await interaction.deferReply(ephemeral);
      const { leave, posted } = await requestLeave(services, interaction.client, {
        robloxId: link.robloxId,
        robloxName: link.robloxName,
        discordId: interaction.user.id,
        from: interaction.fields.getTextInputValue('from') || undefined,
        until: interaction.fields.getTextInputValue('until'),
        reason: interaction.fields.getTextInputValue('reason'),
        nowMs: Date.now(),
        newId: newToken(),
      });
      await interaction.editReply({ content: `📝 Your leave request for **${leaveSpan(leave)}** (UTC) is in${posted ? '' : ' (staff will see it on the dashboard)'}. You'll get a DM when it's decided, if your DMs are open.` });
      return;
    }
    if (kind !== 'why') return;
    if (caller.tier < Tier.Moderator) throw new UserFacingError('Only staff (Moderator and up) can decide leave.');
    await interaction.deferReply(ephemeral);
    const done = await decideLeave(services, interaction.client, id, {
      approve: false,
      byName: caller.robloxName ?? interaction.user.username,
      byDiscordId: interaction.user.id,
      note: interaction.fields.getTextInputValue('note'),
    });
    await interaction.editReply({ content: `Rejected ${done.robloxName}'s leave. They have been told.` });
  },
});
