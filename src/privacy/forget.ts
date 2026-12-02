import type { Services } from '../types.js';

/**
 * A data deletion request: remove what the bot keeps about one person. Given a Discord ID, a
 * Roblox ID, or both (a linked account fills in the other one).
 *
 * Removed: the account link, their leave requests, division applications, promotion requests
 * about them, and every ticket they opened with its transcript.
 *
 * Kept, as the privacy page says: the audit log and rank-change history (a record of what staff
 * did, kept for the group's security), copies of the game's own logs, and the daily activity
 * check (rebuilt from the Roblox group each day, and dropped 40 days after they leave it). Their
 * in-game record lives in the game's Roblox data stores, not here.
 */
export interface ForgetResult {
  discordId?: string;
  robloxId?: number;
  link: boolean;
  leave: number;
  applications: number;
  requests: number;
  tickets: number;
}

export async function forgetPerson(services: Services, who: { discordId?: string; robloxId?: number }): Promise<ForgetResult> {
  let { discordId, robloxId } = who;
  const byDiscord = discordId ? await services.links.get(discordId) : null;
  const byRoblox = robloxId ? await services.links.findByRoblox(robloxId) : null;
  robloxId ??= byDiscord?.robloxId;
  discordId ??= byRoblox?.discordId;

  let link = false;
  for (const id of new Set([discordId, byRoblox?.discordId].filter((x): x is string => !!x))) {
    if (await services.links.unlink(id)) link = true;
    services.permissions.forget(id);
  }
  const out: ForgetResult = { discordId, robloxId, link, leave: 0, applications: 0, requests: 0, tickets: 0 };
  if (robloxId) {
    out.leave = await services.leave.forget(robloxId);
    out.applications = await services.applications.forget(robloxId);
    out.requests = await services.promotionRequests.forget(robloxId);
  }
  if (discordId) out.tickets = await services.tickets.forget(discordId);
  return out;
}

export function describeForget(r: ForgetResult): string {
  const parts = [
    r.link ? 'the account link' : null,
    r.leave ? `${r.leave} leave request${r.leave === 1 ? '' : 's'}` : null,
    r.applications ? `${r.applications} application${r.applications === 1 ? '' : 's'}` : null,
    r.requests ? `${r.requests} promotion request${r.requests === 1 ? '' : 's'}` : null,
    r.tickets ? `${r.tickets} ticket${r.tickets === 1 ? '' : 's'} and transcript${r.tickets === 1 ? '' : 's'}` : null,
  ].filter((x): x is string => !!x);
  return parts.length ? `Deleted ${parts.join(', ')}.` : 'Nothing was stored about them.';
}
