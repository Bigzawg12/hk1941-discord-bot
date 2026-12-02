import { html, type Html } from './html.js';

/**
 * The privacy and terms pages (/privacy, /terms), open to everyone on every address. Written to
 * match what the bot really keeps: when that changes, change these and LEGAL_UPDATED.
 */

export const LEGAL_UPDATED = '2 December 2026';

export interface LegalInfo {
  /** the group's name (Public page → Title) */
  name: string;
  /** how to reach staff about privacy (Public page → Privacy contact) */
  contact?: string;
  discordInvite?: string;
}

const ext = (href: string, text: string) => html`<a href="${href}" target="_blank" rel="noreferrer noopener">${text}</a>`;

function contactLine(i: LegalInfo): Html {
  const email = i.contact && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(i.contact) ? i.contact : undefined;
  return html`${email ? html`Email <a href="mailto:${email}">${email}</a>, or open` : i.contact ? html`${i.contact}. You can also open` : 'Open'} a support ticket in our Discord server${i.discordInvite ? html` (${ext(i.discordInvite, 'join it here')})` : ''}, or message one of the server’s administrators`;
}

export function privacyBody(i: LegalInfo): Html {
  return html`<h1>Privacy</h1>
  <p class="legal-date">Last updated ${LEGAL_UPDATED}</p>
  <p>${i.name} is a fan-made Roblox roleplay group run by volunteers. This page explains what our Discord bot, our game and this website keep about you, why, and how to have it deleted. We keep as little as we can, we don’t sell it, and we don’t use it for advertising.</p>

  <h2>What we keep</h2>
  <ul>
    <li><b>Your linked accounts.</b> When you verify, we keep your Discord user ID and username together with your Roblox user ID and username, and when you linked them. This is how you get your rank roles and nickname in Discord.</li>
    <li><b>Your service record from the game.</b> The game keeps your rank, points, time played and deployed, trainings, events, medals, qualifications, and any military police record. It’s kept by the game on Roblox. The bot reads it, and keeps copies of the game’s admin log, training log and military police log.</li>
    <li><b>Activity.</b> Once a day the bot checks who is in our Roblox groups and when they last played, and keeps 40 days of these checks.</li>
    <li><b>Things you send us.</b> Division applications (kept 90 days after they’re decided), leave of absence requests (the most recent 2,000), and promotion requests (60 days after they’re decided).</li>
    <li><b>Support tickets.</b> What you said you needed, and when you close a ticket, a transcript of every message in it (with links to any files). Transcripts are posted in a staff-only channel, sent to you, and kept on the staff dashboard until deleted.</li>
    <li><b>Staff records.</b> A log of actions staff take (for example rank changes, kicks and bans, who did them and to whom; the most recent 20,000), and a history of rank changes.</li>
    <li><b>Signing in to this website.</b> When you sign in with Discord we get your Discord user ID, username and avatar. We set one cookie to keep you signed in. It ends after 2 days without use, or 7 days at most. There are no ads, analytics or tracking cookies.</li>
    <li><b>Technical logs.</b> Error logs on our server. Cloudflare, which carries traffic to this site, handles your IP address to deliver pages.</li>
  </ul>

  <h2>Why we keep it</h2>
  <p>To run the group: giving you the right roles and nickname, tracking points and promotions, scheduling events, handling applications, leave and support, and keeping the group fair and safe. Nothing is used for anything else.</p>

  <h2>Who sees it</h2>
  <p>Group staff, each only as far as their role needs. It’s stored on a server run by the group’s staff. Discord and Roblox handle what lives on their services under their own policies (${ext('https://discord.com/privacy', 'Discord')}, ${ext('https://www.roblox.com/info/privacy', 'Roblox')}). We don’t share it with anyone else unless the law requires it.</p>

  <h2>Deleting your data</h2>
  <p>You can unlink your accounts at any time with <b>/link remove</b> in Discord. To have the rest deleted, ask us: ${contactLine(i)}. Tell us your Discord and Roblox usernames. We’ll delete your account link, leave requests, applications, promotion requests and tickets with their transcripts, usually within 30 days, and tell you when it’s done.</p>
  <p>Some things stay: the log of staff actions and the rank history, since they’re a record of what staff did and we need them to keep the group fair, and copies of the game’s own logs. The daily activity check stops including you once you leave our groups, and is gone 40 days later. Your in-game service record is kept by the game on Roblox; ask us and staff can reset it, and Roblox’s own data requests reach us too.</p>

  <h2>Age</h2>
  <p>Discord requires you to be at least 13 (older in some countries), so our Discord server, bot and this website are for people 13 and over. If you think someone younger has given us information, tell us and we’ll delete it.</p>

  <h2>Changes</h2>
  <p>If what we keep changes, we’ll update this page and the date at the top.</p>`;
}

export function termsBody(i: LegalInfo): Html {
  return html`<h1>Terms</h1>
  <p class="legal-date">Last updated ${LEGAL_UPDATED}</p>
  <p>These terms cover our Discord bot, our Roblox game and this website. By using them you agree to them.</p>

  <h2>Who we are</h2>
  <p>${i.name} is a fan-made Roblox roleplay group run by volunteers. We aren’t affiliated with, or endorsed by, Roblox Corporation, Discord Inc., the Canadian Armed Forces or the Government of Canada. Ranks and units are for historical roleplay only.</p>

  <h2>Rules</h2>
  <ul>
    <li>Follow ${ext('https://discord.com/terms', 'Discord’s Terms of Service')} and ${ext('https://discord.com/guidelines', 'Community Guidelines')}, ${ext('https://www.roblox.com/info/terms', 'Roblox’s Terms of Use')}, and the group’s own rules.</li>
    <li>You must be at least 13 years old (older where your country requires it).</li>
    <li>Don’t try to break, overload or get around the bot, the game or this website, and don’t use anyone else’s account or access.</li>
    <li>You’re responsible for what you write in applications, tickets and anything else you send us. Staff may remove it.</li>
  </ul>

  <h2>Ranks, points and access</h2>
  <p>Ranks, points, medals, roles and access to the staff dashboard are decided by group staff, can change or be taken away at any time, and have no monetary value. Staff may remove anyone from the group, the Discord server or the game.</p>

  <h2>No guarantees</h2>
  <p>Everything is provided by volunteers as it is, without any warranty. It may be unavailable, change or stop at any time, and records may be lost. To the extent the law allows, the group and its staff aren’t liable for any loss from using it.</p>

  <h2>Privacy</h2>
  <p>What we keep and how to have it deleted is on the <a href="/privacy">privacy page</a>.</p>

  <h2>Changes and contact</h2>
  <p>We may update these terms; the date at the top shows when. Questions: ${contactLine(i)}.</p>`;
}
