import { Events } from 'discord.js';
import { defineEvent } from '../types.js';

/** A ticket channel deleted by hand (not with Close): mark the ticket closed so it doesn't count as open. */
export default defineEvent({
  name: Events.ChannelDelete,
  async execute(services, channel) {
    const t = await services.tickets.byChannel(channel.id);
    if (!t) return;
    await services.tickets.update(t.id, (x) => {
      x.status = 'closed';
      x.closedAt = Date.now();
      x.closedByName = 'Channel deleted in Discord';
      x.reason = 'The channel was deleted without closing the ticket, so there is no transcript.';
    });
  },
});
