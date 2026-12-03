# Hong Kong 1941 · Discord staff bot

A Discord bot for the staff of **Hong Kong 1941**, the Canada 1940s group's WW2 milsim on Roblox. It reads service records straight from the game's data and sends moderation actions to live servers. It uses Roblox Open Cloud, so it can do this without being in the game.

- **TypeScript + discord.js v14**, slash commands only (no privileged intents).
- **Read only** on player data. Profiles are session-locked by ProfileStore, so the bot never writes them. Every change goes through a small script in the game (`roblox/DiscordBridge.server.luau`), which uses the game's own systems.
- Staff tiers **0–5** are the same as HKAdmin's in-game tiers.

> Status: the framework is complete, it builds, and its tests pass against **mocked** Roblox and Discord APIs. It has not yet run against the real services. The steps under [Deploying](#deploying) are what's left.

---

## Commands

| Command | Tier | What it does |
|---|---|---|
| `/record [user] [member]` | 0 (others: 1) | Service record: points with breakdown, next rank and eligibility, time in service and in the field, trainings, combat stats, medals, tabs. Moderators also see the MP line. |
| `/medals [user] [member]` | 0 | Medals (with citations) and qualification tabs. |
| `/status [names]` | 0 | Live servers and player counts. With the bridge installed, it also shows uptime and objectives; staff can see player names. |
| `/event list` | 0 | The same event list as `;events` in game. |
| `/event schedule when title [detail]` | 2 | Posts an event to the in-game list. HKAdmin announces it 15 minutes before and when it starts. It also appears in every server's Events tab and calendar. |
| `/event cancel id` | 2 | Cancels an event. |
| `/verify` | 0 | Bloxlink-style verification through the game: press **Join Hong Kong 1941**, type `/verify` in the game chat, then press **Enter code** and type the 8-letter code shown on screen. You then get the verified role, rank roles and nickname in every server the bot shares with you. A profile-phrase option is there for people who can't join. |
| `/update [member]` | 0 (others: 1) | Refreshes roles and nickname from Roblox group ranks, e.g. after a promotion. |
| `/link start / verify / status / remove` | 0 | The same linking as `/verify`, as separate steps. |
| `/link whois [member] [user]` | 1 | Looks up a link in either direction. |
| `/arrests [user] [count]` | 1 | Latest provost arrest log (`HK1941_MP/log`), or one player's arrests and any time left to serve. |
| `/eligible [rank] [refresh]` | 1 | Everyone in the army group who meets the points and trainings for their next rank. Administrators also get a **Promote all** button (up to 25 at a time, with a confirm step). |
| `/kick user [reason]` | 2 | Kicks a player from whichever server they're in. |
| `/release user` | 2 | Releases a prisoner from the cells, or clears their sentence if they're offline. |
| `/points add\|remove user amount [reason]` | 2 | Adds or removes service points by hand. Moderators can move at most 50 at a time. |
| `/award tab user tab [remove]` | 2 | Gives or removes a qualification tab (`;certify`). |
| `/award medal user medal [citation] [revoke]` | 3 (VC/GC: 4) | Awards or revokes a medal (`;award`). |
| `/ban user duration [reason]` | 3 | Bans a player: `30m`, `12h`, `7d`, `2w` or `perm`. Senior Moderators are capped at 7 days. |
| `/unban user` | 4 | Lifts a ban and shows what it was. |
| `/announce message` | 4 | Shows an announcement on every live server (like `;gannounce`). |
| `/promote user rank [reason]` | 4 | Changes a soldier's army group rank. It shows their points standing and asks you to confirm first. |
| `/apply division` | 0 | Apply to join a division that's taking applications: the division's questions come up in a form, and the answers go to its officers. Needs a linked account. Set up per division on the dashboard (group → Applications). |
| `/loa request until:… reason:… [from:…]` · `/loa status` · `/loa cancel` | 0 | Leave of absence. `until` is the last day (`2026-12-24`) or a number of days (`14`, `2w`). One waiting request at a time, up to the longest leave set on the dashboard (60 days by default). Requests are posted in the leave channel with **Approve** / **Reject** for staff (Moderator and up), and on the dashboard's Leave page; they get a DM when it's decided. Needs a linked account. |
| `/nominate user rank reason` | 1 | Asks for someone's promotion. The request waits in the approval channel (`/setup approval-channel`) with **Approve** and **Reject** buttons for Administrators (4) and up, and on the dashboard. Approving changes the rank, checked against the approver's own rank; the person who asked gets a DM either way. |
| `/post kind [channel] [ping] [ping-role] [image] [colour]` | 1 | **Announcement:** a plain message from the bot (optional heading, text, signature, link buttons, picture) with a small *Sent by* line and no box. **Recruitment, Shout, Notice, Orders, Training, Event:** a signed post in a coloured box, written in a form: title, a line under it, text, signature and up to 5 link buttons. It shows **Sent by** and **Approved by**. Posts from below the approver tier wait in the approval channel; see [Posts, SSUs and panels](#posts-ssus-and-panels). |
| `/ssu [event] [message] [ping] [ping-role] [channel] [image]` | 1 | Server Start Up: a **Join Hong Kong 1941** button, a ping (default @here), the game's running or next event, how many servers are live, and the server's SSU banner. Approved like `/post`. |
| `/panel create` · `edit message` | 4 | Info panels such as a Community Guidebook: title, text, link buttons, and the server's name and icon at the bottom. `edit` changes one the bot posted. |
| `/ticket close [reason]` · `claim` · `add user` · `remove user` | 0 / staff | Inside a support ticket. Whoever opened it, or ticket staff, can close it (the transcript is saved). Claim, add and remove are for ticket staff: the ticket staff roles, or Moderator (2) and up. Tickets are opened with a ticket panel's button; see [Tickets](#tickets). |
| `/help` | 0 | The commands you can use, your tier and your link. |
| `/setup show` · `staff-role` · `audit-channel` · `verified-role` | 1 / 4 | This server's staff roles, audit channel and verified role. |

`user` accepts a Roblox username, `@name`, user ID or profile link. `member` takes a Discord member and uses their linked account.

**Actions in the game need a linked Roblox account.** The game filters staff text (announcements, reasons, citations, event titles) under that account, as Roblox requires, and logs the action as that person. Every staff action is also posted to the server's `/setup audit-channel` (and `AUDIT_CHANNEL_ID`, if set) and written to HKAdmin's own log, so `;logs` in game shows it.

### Tiers

These are the same numbers as `ServerStorage.HKAdminConfig`: **1** Trial Moderator, **2** Moderator, **3** Senior Moderator, **4** Administrator, **5** Owner. A member's tier is the highest of:

- their Discord roles: the ones this server mapped with `/setup staff-role`, and `TIER1_ROLE_IDS` … `TIER5_ROLE_IDS` from `.env`;
- `OWNER_DISCORD_IDS`;
- if `TIER_FROM_ROBLOX_RANK=true`, their linked account's army rank, exactly as in game (rank 5 → 1, 9 → 2, 11 → 3, 13 → 4) or owner rank (255) in group 668236881 → 5.

### Any server

The bot works in every server it's in, with no server ID in `.env`. Its commands are registered globally each time it starts. Each server sets itself up with `/setup`, and the settings are saved in `DATA_DIR/guilds.json`:

- `/setup staff-role role tier`: give a role a tier in that server (`None` removes it).
- `/setup audit-channel [channel]`: where that server's staff actions are posted. The bot posts a test message first.
- `/setup verified-role [role]`: the role given after `/link verify`.
- `/setup event-channel [channel]`: the server's event calendar and announcements (see [Events](#events)).
- `/setup event-ping [role]`: role pinged before each event starts.
- `/setup event-sync on`: turn event syncing on or off for that server (on by default).
- `/setup approval-channel [channel]`: where `/post` and `/ssu` requests wait for approval. Keep it staff-only.
- `/setup post-approvers tier`: lowest tier that can approve, and post without approval (default 3, Senior Moderator). You can't set it above your own tier.
- `/setup post-channel [channel]` and `/setup ssu-channel [channel]`: default channels for `/post` and `/ssu` (the SSU channel falls back to the post channel).
- `/setup verify-panel [channel]`: posts a message with **Verify** and **Update** buttons that anyone can press.
- `/setup unverified-role [role]`: role for members who haven't verified; it's taken away when they do.
- `/setup nickname [template]`: nickname for verified members, using `{roblox}`, `{display}`, `{rank}` (army group rank name) and `{discord}`; for example `{rank} | {roblox}`. Leave it empty to leave nicknames alone.
- `/setup bind role min-rank [max-rank] [group]`: like Bloxlink's group binds. Members whose rank in the group (default: the army group) is in the range get the role, and lose it when they leave the range. `/setup unbind role` removes it. Staff roles can't be bound, so a Roblox rank can never hand out a staff tier by accident.
- `/setup ssu-banner [image]`: picture shown on every `/ssu`. It's saved to `DATA_DIR/banners/`, so it never depends on an expiring upload link.
- `/setup show`: the current settings.

`/setup` needs tier 4 (Administrator), and you can only give tiers **below your own** (owners can give any). Discord permissions don't count: a server admin who adds the bot can't make themselves game staff. The first person to set up a server needs tier 4 or 5 from `OWNER_DISCORD_IDS`, `TIER4/5_ROLE_IDS`, or the army rank of their linked Roblox account.

Account links are per person, not per server, so someone linked in one server is linked in all of them.

### Posts, SSUs and panels

- **Who posts directly:** anyone at or above the server's approver tier (`/setup post-approvers`, default 3). Their post goes straight out with **Approved by** their own name. Everyone else's goes to the approval channel as a preview with **Approve** and **Reject** buttons.
- **Approving:** only approvers can press the buttons, and not on their own post. Approve posts it, signed with the approver's name (their linked Roblox name, else their Discord name). Reject asks for a reason. Either way the queue message turns into a short record, and the author gets a DM if their DMs are open. Requests expire after 7 days and survive restarts (`DATA_DIR/posts.json`).
- **Announcements** go through the same approval as other posts, but the published message has no box, kind header or **Approved by**: just the ping, heading, text, buttons, signature and picture, then `-# Sent by @name`. The `colour` option doesn't apply to them. In the approval channel the preview is boxed so it's easy to tell apart.
- **Writing:** the text box takes Discord markdown (`**bold**`, `- lists`, `[link text](https://…)`). Forms can't pick emoji or channels, so type `:emoji_name:` for one of the server's emoji and `#channel-name` for a channel link. Link buttons go one per line as `Label | https://link`. If something is wrong (a bad button line, too long), the bot says what, with an **Edit and send again** button that keeps your text.
- **Pings:** only the ping you choose goes out. `@everyone` or `@here` typed in the text never pings, and nobody named in the post is pinged. The preview in the approval channel never pings. To use @here or @everyone, the bot needs **Mention @everyone, @here and All Roles** (it's in the invite link below). To ping a role, the role must also allow mentions.
- **SSU event:** if you don't give one, the bot uses the in-game event that's running (started within `EVENT_LENGTH_MIN`), else the next one within the hour. The live-servers line needs the bridge heartbeat or public servers.
- **Panels** are classic embeds, so they can be edited later: `/panel edit` with the message link (right-click → Copy Message Link) opens the form with the current text filled in. Editing keeps any Verify, ticket or leave buttons on it.
- **Ready-made panels:** on the dashboard, **Panels → New panel** starts from a template: **Verification** (Verify and Update buttons), **Support tickets** (a button per ticket type), **Leave of absence** (a Request leave button that opens the /loa form), **Server rules** and **Welcome** (Verify, plus links to the group and the game). Change anything before posting. Any panel can carry these buttons: tick them under **Buttons that do something**.

### Tickets

Members press a button on a ticket panel, say what they need, and get a private channel (`ticket-0001-name`) that only they, the ticket staff roles and the bot can see. The first message pings them and the staff roles, with **Claim** and **Close** buttons. Closing saves a transcript: it's posted to the log channel as a file, DMed to whoever opened it (if switched on), and kept on the dashboard; the channel is deleted a few seconds later. A channel deleted by hand marks its ticket closed (without a transcript).

Set it up per server on the dashboard's **Tickets** page (Administrator there): the category for ticket channels, the log channel, the staff roles, up to 5 ticket types (each gets its own panel button, with an optional hint shown in the form), how many open tickets one person may have, and the first message. Then **Post a ticket panel**. The bot needs **Manage Channels** and **Manage Roles** (in the ticket category too). Kept in `DATA_DIR/tickets.json`, transcripts in `DATA_DIR/ticket-transcripts/`.

### Events

In-game events and Discord stay in step in every server, checked every minute (`EVENT_SYNC_SEC`):

- **Game to Discord:** every upcoming in-game event, however it was made (`/event schedule`, `;event add` or the Events tab), appears in each server's **Events** tab. When it's cancelled in game, or finishes (3 hours after the start, like HKAdmin), it's removed. The Discord copy is linked by the `· #1234` at the end of its location; leave that on.
- **Calendar channel:** with `/setup event-channel`, the bot keeps one calendar message there, listing every upcoming event in each reader's own time zone, with a **Join Hong Kong 1941** button. It also posts:
  - when a new event is added;
  - a reminder `EVENT_REMIND_MIN` (15) minutes before it starts, pinging the `/setup event-ping` role (make that role mentionable);
  - "starting now" when it starts.
  The first time, it only posts the calendar, not announcements for events that already existed.
- **Discord to game:** when staff create an event in a server's Events tab (location type **Somewhere else**), it's added to the game, with the same rule as `/event schedule`: tier 2+ and a linked Roblox account. A live game server must be running, and `BRIDGE_ACKS=true`. Voice and stage-channel events stay Discord-only.
- **Cancelling in Discord:** if staff who can cancel events (tier 2+, linked) cancel or delete a synced event, it's cancelled in game, and so in every server. If anyone else removes it, it's only hidden in that server. This needs the bot to have **View Audit Log** to see who did it.

The bot needs **Create Events** and **Manage Events** for the Events tab. In the calendar channel, it needs View Channel, Send Messages, Embed Links and Read Message History. Turn all of it off with `EVENT_SYNC=false`.

To change a command's tier, use `COMMAND_TIERS` (for example `announce:2,event.schedule:3`). The game checks again: `MIN_TIER` at the top of the bridge script is the final say, so lower it there too.

---

## How it works

```
Discord ──slash command──▶ bot ──Open Cloud──▶ Roblox
                            │   DataStores (read)   HK1941_Profiles u<id> (unwraps ProfileStore .Data)
                            │                       HK1941_Global "<area>/<key>" (bans, events, MP log, trainings…)
                            │   Groups              ranks (public API), roles and promotions (Open Cloud)
                            │   MessagingService ──▶ topic HK1941Discord ──▶ every live server
                            │                                                  DiscordBridge.server.luau
                            │                                                  ├─ MedalControl / ServiceControl / MPControl
                            │                                                  ├─ PlayerData (PD.Global, PD.Message)
                            │                                                  └─ HKAdmin Notify, HK1941Events
                            └◀── MemoryStore (read) ◀── ack "msg_<id>" + server heartbeats
```

- **Reading** uses DataStores v1 *Get Entry*. Profiles are `HK1941_Profiles` / `u<userId>`; the bot unwraps ProfileStore's `.Data` and fills missing fields from the template. Server-wide data is in `HK1941_Global` under `"<area>/<key>"`. For keys the game hasn't migrated yet, it falls back to the old per-system store.
- **Writing** goes through MessagingService. Exactly one server acts on each message: it claims the message ID in a MemoryStore sorted map, so only one claim can win. A server that has the target player online claims straight away; the others wait 4 seconds first. The claiming server writes the result back, and the bot shows it to staff. For offline players, the bridge queues the same `PD.Message` edits the game itself uses, so they apply on whichever server next loads that profile.
- **Live servers:** each server writes a heartbeat (players, uptime, objectives) every 30 seconds, and `/status` reads it. Without the bridge, `/status` falls back to the public server list (public servers only, counts only).
- **Promotions** change roles in group **409406376** through Open Cloud Groups.

The message format is documented at the top of `roblox/DiscordBridge.server.luau` and in `src/bridge/schema.ts`. A test checks that the two agree.

---

## Deploying

You need: Node.js 20 or newer (or Docker), a Discord server or servers where you can add bots, and edit access to the Hong Kong 1941 experience.

### 1. Create the Discord application

1. Go to <https://discord.com/developers/applications> → **New Application** (for example "HK1941 Staff").
2. On **General Information**, copy the **Application ID**. It goes in `DISCORD_CLIENT_ID`.
3. On **Bot**, click **Reset Token** and copy the token into `DISCORD_TOKEN`. Keep it secret. Leave the *Privileged Gateway Intents* off, unless you want `AUTO_UPDATE_ON_JOIN=true`: that needs **Server Members Intent**.
4. On **Bot**, turn **Public Bot** off, so only you can add it to servers.
5. On **OAuth2 → URL Generator**, tick the scopes `bot` and `applications.commands`. Then tick these bot permissions: **View Channels**, **Send Messages**, **Embed Links**, **Attach Files**, **Read Message History**, **Mention @everyone, @here and All Roles**, **Use External Emojis**, **View Audit Log**, **Manage Roles**, **Manage Channels** (for tickets), **Manage Nicknames**, **Create Events** and **Manage Events**. Open the generated URL to add the bot to a server; use the same URL for every other server. Or use this link with your Application ID in place of `APP_ID`: `https://discord.com/oauth2/authorize?client_id=APP_ID&scope=bot+applications.commands&permissions=17601179143312`.
6. After it starts, run `/setup` in each server (see [Any server](#any-server)). Drag the bot's role **above** every role it gives out (verified, unverified, rank binds) and above the members whose nicknames it sets, in Server Settings → Roles.
7. For the dashboard: on **OAuth2**, copy the **Client Secret** into `DISCORD_CLIENT_SECRET`, and under **Redirects** add `PUBLIC_URL` + `/auth/discord/callback` (by default `http://localhost:8080/auth/discord/callback`).

### 2. Create the Roblox Open Cloud API key

Make a key just for the bot: <https://create.roblox.com/dashboard/credentials> → **API Keys** → **Create API Key**. Then:

| API system | Experience / group | Operations | Used by |
|---|---|---|---|
| **DataStore** (`universe-datastores`) | Hong Kong 1941 | **Read Entry** (`universe-datastores.objects:read`); **Create Entry** and **Update Entry** (`objects:create`, `objects:update`) to save point settings from the dashboard | `/record`, `/medals`, `/arrests`, `/eligible`, `/event list`, `/unban`; dashboard **Points & ranks** |
| **Messaging Service** (`universe-messaging-service`) | Hong Kong 1941 | **Publish** (`universe-messaging-service:publish`) | every action in the game |
| **Memory Store** (`memory-store.sorted-map`) | Hong Kong 1941 | **Read** | results of actions in the game, `/status` |
| **Groups** (`group`) | — | **Read** (`group:read`), and **Write** (`group:write`) for `/promote` | `/eligible`, `/promote` |

- **Accepted IP addresses:** add your bot host's public IP. `0.0.0.0/0` allows any IP; use it only while testing.
- **Expiration:** pick one and put a reminder in your calendar. When the key expires, the bot stops reading.
- **User key, not group key.** The game belongs to group 668236881, but `/promote` changes ranks in group 409406376. A group key only reaches its own group, so make the key on a user account. Best is a separate bot account that has a rank in 409406376 allowed to change ranks (it can only give ranks below its own), and a role in 668236881 allowed to edit group experiences.
- Don't give it DataStore *write*, *delete* or *list* permissions. The bot never needs them.
- Put the key in `HK_OPEN_CLOUD_KEY`. The bot never reads `ROBLOX_OPEN_CLOUD_API_KEY`, so a personal key on the same machine can't be picked up by mistake.

Without the Memory Store scope the bot still works, but set `BRIDGE_ACKS=false`. Staff will then see "sent" instead of what happened.

### 3. Install the bridge in the place

> **Updated 2026-11-25:** `DiscordBridge.server.luau` now also handles `/verify` in the game chat. If the old version is already in the place, paste the new one over it and publish. Until then, members get "That code isn't right" because no codes are being made. Use `GAME_VERIFY=false` to hide the in-game option.

The bridge is in the repo but **not in the place yet**.

1. In Studio, open Hong Kong 1941 and add a **Script** called `DiscordBridge` to **ServerScriptService**.
2. Paste in `roblox/DiscordBridge.server.luau`.
3. Publish. Live servers pick it up as they start. It needs no HttpService and nothing new in the place: it uses PlayerData, HKAdminConfig, ServiceConfig, MedalConfig, HKAdmin's `Notify`, and the Medal/Service/MP/Capture control bindables that are already there.

It stays **off in Studio** so a playtest can't take real actions. To test it in Studio, give the script a boolean attribute `RunInStudio = true` and turn on *Game Settings → Security → Enable Studio Access to API Services*. Note that real actions then really happen.

If you change `BRIDGE_TOPIC`, `BRIDGE_ACK_MAP` or `SERVER_MAP` in `.env`, change the matching constants at the top of the script too.

### 4. Configure

```powershell
Copy-Item .env.example .env
```

Fill in `.env`. At minimum you need `DISCORD_TOKEN`, `DISCORD_CLIENT_ID`, `HK_OPEN_CLOUD_KEY` and your own Discord user ID in `OWNER_DISCORD_IDS`, so you can run `/setup`. No server ID is needed. Every variable is explained in `.env.example`. The bot checks the whole file on start and lists every problem at once.

### 5a. Run on a Node host

```powershell
npm ci
```

```powershell
npm run build
```

```powershell
npm start
```

- The bot registers its slash commands globally each time it starts, so they appear in every server it's in. The first time, they can take a few minutes to show up. Set `REGISTER_COMMANDS=false` to stop this.
- `npm run deploy-commands -- --guild <server id>` registers a copy in one server only, instantly, for testing. Remove it afterwards with `npm run deploy-commands -- --clear --guild <server id>`, or every command shows twice there. `npm run deploy-commands -- --clear` removes the global ones.
- Keep the bot running with a process manager, for example `pm2 start dist/index.js --name hk1941-bot` or a systemd service with `WorkingDirectory` set to this folder.
- Account links are saved in `DATA_DIR/links.json` and server settings in `DATA_DIR/guilds.json`. **Back them up.**

### 5b. Run with Docker

```powershell
docker compose build
```

```powershell
docker compose up -d
```

Links and server settings are kept in the `bot-data` volume. Logs are JSON on stdout (`docker compose logs -f bot`).

### 6. Check it works

1. `/help` should list the commands and show your tier.
2. Run `/link start <your username>`, put the phrase in your Roblox About section, then run `/link verify`.
3. `/record` should show your own record. If it says *Roblox refused the request*, check the key's scopes, its IP allow-list and `ROBLOX_UNIVERSE_ID`.
4. With a live server running, `/status` should say *From the in-game bridge heartbeat*. Then try `/announce` (tier 4) or `/event schedule +1h Test`, and `/event cancel` it.

---

## Admin dashboard

A private website built into the bot, for you and your co-owner. It's on when `DISCORD_CLIENT_SECRET` and `SESSION_SECRET` are set, and only the Discord accounts in `DASHBOARD_ADMIN_IDS` (else `OWNER_DISCORD_IDS`) can sign in. They are the **owners**. Everyone else is let in by the **Access** page (below), and sees why not if they can't sign in.

What it does:
- **Overview:** live game servers and players, what's waiting for approval, and the latest in-game commands.
- **Approvals:** every waiting post and SSU, from every server, with a full preview. Approve (it posts straight away) or reject with a reason that's sent to the author. Recently decided ones are listed below.
- **Promotions:** three tabs. **Ready for promotion** lists everyone in the army group with the points and trainings for their next rank, with a **Review & promote** button. **Progress by rank** shows everyone at one rank with bars toward the next. **Requests** lists `/nominate` requests to approve or reject (`DATA_DIR/promotion-requests.json`). **History** lists every rank change made through the bot (`/promote`, `/nominate`, `/eligible` or the dashboard), kept in `DATA_DIR/promotions.json`. Tick people on **Ready for promotion** to promote several at once (up to 25). **Points & ranks** sets how many points each thing is worth and what each rank needs. It saves to HK1941_Global `HK1941_Config/service`, and the game's ServiceServer reads the same entry (at start, every 5 minutes, and straight away when the bot publishes `HK1941Config`), so the game, `/record` and the dashboard always agree. The loader in ServiceServer is kept in `roblox/ServiceSettingsLoader.luau`; the place must be published for it to run. Only the bot writes this one entry; it never writes player profiles. The group scan is shared with `/eligible`, cached for `ELIGIBLE_CACHE_MIN` and capped at `ELIGIBLE_MAX_PROFILES`; **Check again** rescans. After any rank change made through the bot, a linked member's Discord rank roles and nickname are refreshed straight away in every server. If Roblox refuses a change, the bot says why (for example, the bot's account can't change its own rank, or its role can't give that rank).
- **Members:** search anyone by Roblox name or ID, or click a name anywhere on the dashboard. A member's page shows their army rank, staff tier, linked Discord, progress to the next rank, points breakdown, medals and qualifications, service stats, recent trainings, points awarded by staff, and discipline: ban, jail, arrest record and the in-game staff commands that name them. Change their rank from there; the dashboard refuses if their rank changed since the page loaded. Dashboard admins count as owners, so they can give any rank except the group owner's, within what the bot's Roblox account is allowed to give.
- **Events:** a month calendar and the upcoming list of in-game events (the same list as `;events` and the Discord calendars), in UTC. Officers and up can schedule an event (title, details, date and time) or cancel one. Like `/event`, this goes to the game through the bridge under their linked Roblox account, which needs a game server to save it and filter its text. When none is running, the change waits (shown under **Waiting for a game server**, dashed on the calendar) and the bot sends it as soon as a server starts, checking every minute; `/event schedule` and `/event cancel` work the same way. Waiting changes can be removed before they go out, events whose time passes while waiting are dropped, and everything is in the Audit log. Kept in `DATA_DIR/event-queue.json`.
- **Trainings:** every training run in game (the game keeps the last 100; the bot keeps a growing copy in `DATA_DIR/trainings.json`). Each row opens to the attendance list with units, pass or fail, and who left early. Search, filter by host, the most active hosts and attendees over 30 days, and the pass rate. A member's page links to the trainings they hosted or attended.
- **Military police:** every arrest (the game keeps the last 120; the bot keeps a copy in `DATA_DIR/arrests.json`), with charges, sentence, MP and notes. Search, filter by MP or prisoner, the most common charges, the most active MPs and repeat offenders over 30 days. A member's page links to their arrests here.
- **Leave** (Unit → Leave; deciding needs `loa`, which Officers and Admins have): leave of absence requests, with tabs for waiting, on leave now, coming up and past. Approve or reject with an optional note (they get a DM). Members can also ask and cancel on **My service record**. While approved leave covers today, the member shows as **On leave** on the Activity tab and their member page, is left out of inactivity reviews (and can't be warned or demoted from one), and counts as on leave in the weekly report. Leave ends by itself after its last day (dates are UTC). Pick the channel requests are posted in, and the longest leave, at the bottom of the page. Kept in `DATA_DIR/loa.json`.
- **Status** (Settings → Status; Admins): checks that everything is working and says what to fix in plain words: the Discord connection; the Open Cloud key reading each group's members, reading game data and seeing game servers through the bridge; events waiting for a server; the daily activity check; the game log, trainings and military police copies; the weekly report; the leave channel; the dashboard address (https), the public page, and that the data folder can be written. Nothing on it changes anything.
- **Weekly report** (anyone with `discord`; Discord → Weekly report): a summary of the last 7 days that the bot posts to a staff channel once a week, on a day and hour you pick (UTC): promotions (and how many demotions), newly linked accounts, applications, trainings held with the top hosts, arrests, the 5 most active members, how many in the army are active, quiet or inactive, and events in the coming week. The page shows a preview, and **Post the report now** sends one straight away. Picking a channel needs Administrator in that server. Kept in `DATA_DIR/weekly-report.json`.
- **Audit log** (Admins): every staff action through the bot and the dashboard (promotions, bans, posts, settings, access changes…), searchable by person, action, server and whether it came from Discord or the dashboard, with CSV download. The latest 20,000 are kept in `DATA_DIR/audit.json`; Admins who aren't owners see their own servers' entries plus ones not tied to a server.
- **Groups:** the main group and the army group at the top, then the divisions. Add a division by pasting its Roblox group link. Each group has a **Members** tab (everyone, or one rank at a time, with their linked Discord and a rank picker to change their rank on the spot), a **Ranks** tab (every rank with its member count), and **Settings** (a short name, the group's Discord invite, and which of the bot's Discord servers belongs to it). The page links to the Roblox group and its Discord. A member's page also shows their rank in each division and lets you change it there.
  - **Who can change ranks:** each group's Settings tab has **Who can change ranks here** (for example "Lieutenant and up in this group"). People with `rank.change` (who aren't Admins) can only change ranks in groups where they hold that rank, or in groups an owner ticks for them on the Access page, and only below their own rank there. Admins and owners aren't limited by this.
  - **Activity tab:** every member with when they last played, time played in the last 7 and 30 days, trainings in the last 30 days, and a status: **Active** (played in the last 7 days), **Quiet** (21 days) or **Inactive**. The bot reads everyone's record once a day (and when an officer presses **Check now**); weekly and monthly time fill in after a week or a month of daily checks. Kept in `DATA_DIR/activity.json`.
  - **Review inactive members** (on the Activity tab, for people who manage the group): lists everyone who hasn't played for at least 14 to 90 days (optionally also members with no game record), longest first, with when each was last warned. Everyone is ticked; untick anyone on leave, then send them a **warning DM** (an editable message where `{name}`, `{days}` and `{group}` are filled in; only members with a linked Discord account get it), **demote each one rank**, or **set them all to** a rank. Demoting needs `rank.change` in that group and follows the usual rank rules; everything goes in the audit log and their rank history. Warnings are kept in `DATA_DIR/inactivity-warnings.json`.
  - **Applications tab:** turn applications on, write up to 5 questions, pick the starting rank and an officers-only review channel. Members apply with **`/apply`** in Discord (they need a linked account), and press **Join** on the Roblox group. Applications appear in the review channel with **Accept** / **Reject** and on this tab. The group's officers ("who can change ranks here") or admins decide; accepting accepts their join request and gives the starting rank, and the applicant gets a DM. The bot's Roblox account needs permission to accept join requests in that group. Kept in `DATA_DIR/applications.json`. Kept in `DATA_DIR/divisions.json`. One Open Cloud key covers every group as long as the key's Roblox account is in each group with a rank allowed to manage lower ranks.
- **Panels:** rules, guidebooks and other info panels. **New panel** has a full-size form (channel, title, text, link buttons, footer, colour, picture link) with a Discord-style preview; **Update preview** shows it without posting. Editing a panel changes the same Discord message, and **Delete** removes it. Panels posted with `/panel` appear here by themselves; older ones can be added by pasting their message link. Kept in `DATA_DIR/panels.json`.
- **Game log:** every admin command run in game (`;kick`, `;ban`, `;award`…) and those sent from Discord, with the Roblox name, their linked Discord account, and the command. Search and filter by person, command or where it was run from, and download it as CSV. The game keeps only its latest 200 commands, so the bot saves a copy every 3 minutes to `DATA_DIR/admin-log.json` (up to 20,000).
- **Tickets:** open and recently closed support tickets for each server where you're Moderator (2) or above, with each one's transcript, **Close** from the dashboard, and the ticket settings for Administrators. Needs the `tickets` permission. See [Tickets](#tickets).
- **Servers:** a card per Discord server showing what's set up. Each server has tabs for channels, verification (roles, nickname, Verify panel), rank binds, staff roles, and posts and events. On **Rank binds**, **Bind ranks by name** matches every rank of a group (the army or a division) to the Discord role with the same name (`Corporal` → @Corporal, or a role containing the rank like `Cpl | Corporal` when only one does). Company letters and the 1941 phonetic alphabet count as the same (`C`, `C Coy`, `Charlie Company`), and army abbreviations are spelled out (`Cpl` = Corporal, `Capt` = Captain), shows what it found with a role picker on every rank (change any match, pick a role where it found none, choose "create", or leave a rank unbound), and saves them all at once. Below it, **Roles for several ranks** binds roles like @Officer (every rank above the points ladder, Lieutenant and up) and @Personnel (the ladder ranks, Recruit to CWO) to a range; it fills these in when it finds roles with those names, and every range can be changed. It can also create Discord roles for ranks that have none. Staff roles and roles above the bot's own role are skipped.
- **Linked accounts:** search by Discord or Roblox name or ID, update someone's roles, unlink them, or link someone by hand.

- **Access** (owners, or anyone given the `access` permission): who can sign in and what they can do. Everything is a **permission**: `view` (sign in and look), `groups.all` (see every group), `rank.request` (ask for promotions and rank changes), `rank.change` (change ranks straight away), `rank.approve` (approve or reject requests), `rank.bulk`, `applications`, `events`, `loa` (leave of absence), `points`, `groups` (group settings), `discord` (posts, panels, servers, rank binds, linked accounts), `tickets` (support tickets and transcripts), `audit`, `site` (the public page) and `access`. A **role** is a named set of permissions. Three come built in and can be changed: **Viewer** (`view`), **Officer** (`view`, `rank.request`, `events`) and **Admin** (everything except `access`). So by default officers **request** promotions and rank changes (from a member page or a group's Members tab; they go to **Promotions → Requests**) and only Admins and owners approve them. Add your own roles with **New role** (for example Recruiter with `view` and `applications`), and give any role a rule so people get it automatically from their army rank or in-game staff tier; when several match, the highest priority wins. Click **Edit** next to a person (or **Set up this person** with their Discord ID) to give them a role by hand, **allow or deny single permissions** on top of it, limit their groups, or block them. **Owners** (`DASHBOARD_ADMIN_IDS`) have everything. For Discord servers, people with `discord` who aren't owners also need the matching staff tier **in that server**, the same as the Discord commands: Administrator (4) there for its settings, panels and its Servers page, and the server's post-approver tier to decide its posts. They only see the servers they qualify for. People without `groups.all` can also be **limited to certain groups**: tick them per person on the Access page, or switch on "only see the groups they're a member of on Roblox". Limited people don't see other groups anywhere: not in the Groups list, group pages, member pages (only people in one of their groups, and only those groups' details), or the army's Promotions pages unless the army is one of theirs. Everyone needs a linked Roblox account. Access is checked again every 5 minutes, so promotions and demotions carry over. Out of the box only the owners get in. Kept in `DATA_DIR/dashboard-access.json`. To open it to officers you also need to make the dashboard reachable for them (for example Tailscale sharing, or a reverse proxy with HTTPS and `PUBLIC_URL` set to it); everything else stays as it is.
- **My service record:** any member with a linked Roblox account (`/verify`) can sign in with Discord and see only their own record: rank, what they still need for the next rank (points and trainings), divisions, medals, points breakdown, service stats, recent trainings, their applications, rank changes, and their own ban, jail or arrests. Everything else on the dashboard stays closed to them. Staff see it in the menu too. Switch it off on the Access page (**Members**) to let only staff sign in.
- **Public page** (anyone with the `site` permission; Settings → Public page): a page for visitors that needs no sign-in, with the group's name and introduction, **Join the group** and **Join our Discord** buttons, member count, upcoming events (UTC), divisions and which are taking applications, and the army's ranks with how many hold each. Each section can be turned off. It shows at the addresses you list (for example `1940canada.com, www.1940canada.com`) and, while it's on, at `/welcome` on the dashboard. To use your own address, add a route for it on the same Cloudflare tunnel to `http://localhost:8080`; any other path there goes back to the page, and **Staff sign in** goes to the dashboard. It's rebuilt at most every 5 minutes. Kept in `DATA_DIR/public-site.json`.
- **Privacy and Terms** (`/privacy`, `/terms`): open to everyone on every address, linked from the public page's footer and the sign-in page. They say what the bot keeps, for how long, who sees it, and how to have it deleted, and they fill in the group's name, Discord invite and the **Privacy contact** set on the Public page. If the bot starts keeping something new, update `src/web/legal.ts` and its date.
- **Passcode sign-in (optional):** a second way in without Discord, for a helper such as Claude. Run `docker compose exec bot npm run passcode-hash`, type a long passcode (16+ characters; it isn't shown or saved), and put the line it prints in `.env` as `PASSCODE_HASH`. Set `PASSCODE_ACTS_AS` to your own Discord ID (it must be an owner), then `docker compose up -d`. The sign-in page then has **Use a passcode**. Whoever uses it gets that owner's access and shows as **Claude (dashboard)** in the audit log, as do successful and failed tries. After 5 wrong passcodes in 15 minutes it stops for 15 minutes. To turn it off, empty `PASSCODE_HASH` and restart; to change the passcode, make a new hash.
- **Data deletion requests:** on **Access → Delete someone's data**, give a Discord user ID and/or a Roblox username. It removes their account link, leave requests, division applications, promotion requests about them, and every ticket they opened with its transcript, and records the request (IDs only) in the audit log. The audit log, rank history and the game's own records are kept, as the privacy page says.

It's dark by default; **Light mode** at the bottom of the sidebar switches it for your session. The group's crest (`assets/logo.png`) is the sidebar logo and the tab icon.

Every change goes to the audit log, marked "(dashboard)".

**Opening it.** It listens on `127.0.0.1:8080`, so only the machine running the bot can reach it. From your own PC, open an SSH tunnel to the server, then browse to <http://localhost:8080>:

```
ssh -L 8080:localhost:8080 you@your-server
```

Docker Compose publishes the port on the server's `127.0.0.1` only, so the tunnel works the same way. Your co-owner does the same with their own SSH login. If you'd rather reach it without SSH, put it behind HTTPS (for example a Cloudflare Tunnel with Cloudflare Access) and set `PUBLIC_URL` to that `https://` address. Then add the new callback URL in the Developer Portal. Don't publish port 8080 directly to the internet.

**Setup.** Set `DISCORD_CLIENT_SECRET` (step 1.7), `SESSION_SECRET` (32+ random characters), and `DASHBOARD_ADMIN_IDS` (your and your co-owner's Discord user IDs: turn on Developer Mode in Discord, then right-click your name → Copy User ID). Restart the bot.

## Linking accounts

- **In game (default, `GAME_VERIFY=true`):** `/verify` → **Join Hong Kong 1941** → type `/verify` in the game chat. The game server makes a one-off code from 20 consonants (8 letters, so no words and no digits for the chat filter to hide) and shows it only to that player, at the top of their screen for 3 minutes. It also keeps the code in MemoryStore sorted map `HK1941_Verify` (key `v_<CODE>`) for 10 minutes. The member presses **Enter code** in Discord, and the bot reads that key (memory-store read scope, which the key already has) and links the accounts.
  - **Why this direction:** the code is made in game, so it proves the Roblox account; it's typed in by the Discord account, so it proves that too. Nobody can trick someone into linking to the wrong Discord account with a code they made up.
  - **Limits:** each code works once. After 5 wrong codes a member has to wait 10 minutes, and there are 20⁸ ≈ 25 billion possible codes. Typing `/verify` again in game gives a new code (at most one every 10 seconds).
  - **No website needed:** the admin dashboard stays private.
- **`blurb` (fallback, also on the "Can't join?" button):** `/link start <username>` gives a phrase such as `hk1941 jade lantern otter peak`. The member puts it in their Roblox profile's **About**, then runs `/link verify`. The bot reads the About text through Roblox's public users API. The phrase expires after `LINK_CODE_TTL_MIN` minutes and can be deleted once the accounts are linked. No passwords or OAuth are involved, and no third party.
- **`bloxlink` / `rover`:** if your server already uses one of these, set `LINK_PROVIDER` and its API key. `/link verify` then asks that service instead. *TODO: check both endpoints against their current docs before relying on them (`src/linking/providers.ts`).*
- **Like Bloxlink:** linking is done once and works in every server the bot is in. Linking, unlinking, `/update` and the Update button set each server's verified and unverified roles, rank-bind roles and nickname. With `AUTO_UPDATE_ON_JOIN=true` (and Server Members Intent), linked members get them as soon as they join a server.
- Each Roblox account can be linked to one Discord account at a time. Staff can check links with `/link whois`; owners can search, unlink and link by hand on the dashboard.

---

## Development

```powershell
npm test
```

```powershell
npm run typecheck
```

```powershell
npm run dev
```

- Tests use a strict fake `fetch` (`tests/helpers/mockFetch.ts`): any request a test didn't expect fails it, so nothing reaches Roblox or Discord. Tests never read your environment.
- **Add a command:** create `src/commands/<name>.ts` that `export default defineCommand({...})`, then run `npm run deploy-commands`. The loader picks it up automatically; files starting with `_` are skipped.
- **Add an event:** create `src/events/<name>.ts` that `export default defineEvent({...})`.

Layout:

```
src/
  index.ts, deploy-commands.ts   entry points
  config.ts                      typed .env (zod)
  services.ts                    wires everything together
  loaders/                       command and event loaders
  permissions/                   tiers, Discord roles → tiers, army rank → tiers
  roblox/                        Open Cloud and web API clients (DataStores read-only, messaging, memory store, groups, users, servers)
  bridge/                        message format + publish / ack client
  game/                          profile shape, points formula, copies of ServiceConfig / MedalConfig
  linking/                       link store, blurb verification, Bloxlink / RoVer adapters
  discord/                       dispatcher (tier checks, error replies), embeds, audit log
  commands/, events/
roblox/DiscordBridge.server.luau the in-game half (install by hand, see above)
tests/
```

---

## What's left and known limits

**Before going live (the steps above):**
1. Create the Discord application, invite the bot and fill in `.env` (step 1, step 4).
2. Create the Open Cloud key with the scopes above (step 2).
3. Install and publish `DiscordBridge` in the place (step 3).
4. Register the commands and start the bot on a host (step 5).
5. Run the checks in step 6. The code has only been tested against mocks.

**Things to know:**
- **A live server must be running** for actions in the game. A ban, points change or event sent while no server is up is **not saved**, and the bot says so. *Possible follow-up:* let the bot write `HK1941_Bans/u<id>` directly (it's server-wide data, not a session-locked profile) for bans while nothing is running.
- **Game config copies:** `src/game/gameConfig.ts` copies the points weights, rank requirements, medals and tabs from `ServiceConfig` and `MedalConfig` (as of 2026-11-23). If those modules change, update this file too, or Discord will show different numbers from the game. *TODO: have the bridge publish them to `HK1941_Global` so the bot reads them live.*
- **`/eligible`** reads one profile per member of each rank on the points ladder (up to `ELIGIBLE_MAX_PROFILES`) and caches the result for `ELIGIBLE_CACHE_MIN`. Large groups take a while, and they use DataStore read quota.
- **Promotions in game** show after the player rejoins; that's how Roblox caches group ranks.
- **Clock:** servers ignore messages older than `BRIDGE_MESSAGE_TTL_SEC` (+60 s slack), so keep the host's clock synced (NTP).
- **Open Cloud DataStores v1** is used for reads. If Roblox retires v1, switch `src/roblox/datastores.ts` to the v2 entries endpoint; nothing else needs to change.
- **Posts use Discord's newer message layout** (components v2). Very old Discord apps show them as blank. Info panels are classic embeds and show everywhere.
- **One bot process:** links are a JSON file. If you ever run more than one copy, implement `LinkStore` on a database.

### Security notes

- **Dashboard:** Discord sign-in only: owners (`DASHBOARD_ADMIN_IDS`), people the Access page lets in, and (unless switched off) linked members for their own record. Session cookies are HttpOnly and SameSite, and marked Secure when `PUBLIC_URL` is https. Every form carries a CSRF token. Strict Content-Security-Policy, no JavaScript, and all names are escaped. Signed-in sessions are saved to `DATA_DIR/dashboard-sessions.json` so a restart or update doesn't sign anyone out; the file is keyed by an HMAC of each session ID (never the ID or cookie itself) and only works with the same `SESSION_SECRET`. Sessions end after 2 days without use or 7 days in all, and everyone's access is checked again right after a restart. Changing `SESSION_SECRET` signs everyone out. It binds to localhost by default.
- **On phones** the dashboard gets a **Menu** button instead of the sidebar, table rows become small cards with each column labelled, and forms stack with touch-sized buttons. It's the same pages; desktop is unchanged.

- The bot holds two secrets: the Discord token and the Open Cloud key. They live only in `.env` (git-ignored) and are redacted from logs. The key is only ever sent to `apis.roblox.com`.
- Only someone holding an Open Cloud key with messaging publish on this experience, or a game server, can send to the bridge topic. The bridge still checks tiers, ban caps and message expiry, and handles each message ID only once.
- Staff text is filtered by Roblox before players see it. If filtering fails, the text isn't shown.
