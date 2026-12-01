import type {
  AutocompleteInteraction,
  ButtonInteraction,
  ChatInputCommandInteraction,
  ClientEvents,
  ModalSubmitInteraction,
  RESTPostAPIChatInputApplicationCommandsJSONBody,
} from 'discord.js';
import type { BridgeClient } from './bridge/client.js';
import type { BotConfig } from './config.js';
import type { AuditLog } from './discord/audit.js';
import type { GuildSettingsStore } from './guilds/settings.js';
import type { LinkService } from './linking/service.js';
import type { Logger } from './logger.js';
import type { PermissionResolver, ResolvedTier } from './permissions/resolver.js';
import type { Tier } from './permissions/tiers.js';
import type { PanelStore } from './posts/panelStore.js';
import type { PostStore } from './posts/store.js';
import type { AdminLogArchive } from './game/adminLogArchive.js';
import type { ActivityTracker } from './game/activity.js';
import type { EventQueue } from './game/eventQueue.js';
import type { RecordArchive } from './game/recordArchive.js';
import type { ArrestLogEntry, TrainingLogEntry } from './roblox/globalData.js';
import type { ApplicationStore } from './game/applications.js';
import type { TicketStore } from './tickets/store.js';
import type { LeaveStore } from './game/loa.js';
import type { DivisionStore } from './game/divisions.js';
import type { PromotionLog, PromotionRequests } from './game/promotions.js';
import type { ServiceSettingsStore } from './game/serviceSettings.js';
import type { GlobalData } from './roblox/globalData.js';
import type { GroupsClient } from './roblox/groups.js';
import type { ProfileReader } from './roblox/profiles.js';
import type { ServerDirectory } from './roblox/servers.js';
import type { UsersClient } from './roblox/users.js';
import type { EventSync } from './sync/eventSync.js';

/** Everything a command can use. Built once in services.ts; tests build their own with mocks. */
export interface Services {
  config: BotConfig;
  logger: Logger;
  users: UsersClient;
  groups: GroupsClient;
  profiles: ProfileReader;
  global: GlobalData;
  bridge: BridgeClient;
  servers: ServerDirectory;
  links: LinkService;
  permissions: PermissionResolver;
  audit: AuditLog;
  /** per-server settings from /setup */
  guilds: GuildSettingsStore;
  /** in-game events <-> Discord Events tab and event channels */
  eventSync: EventSync;
  /** posts and SSUs waiting for approval */
  posts: PostStore;
  /** info panels the bot posted, for the dashboard */
  panels: PanelStore;
  /** the bot's longer copy of HKAdmin's in-game command log */
  adminLog: AdminLogArchive;
  /** rank changes made through the bot */
  promotionLog: PromotionLog;
  /** point values and rank requirements set on the dashboard */
  serviceSettings: ServiceSettingsStore;
  /** promotion requests made with /nominate */
  promotionRequests: PromotionRequests;
  /** divisions (Roblox groups) shown on the dashboard, besides the army group */
  divisions: DivisionStore;
  /** division applications (/apply) */
  applications: ApplicationStore;
  /** leave of absence (/loa) */
  leave: LeaveStore;
  /** support tickets (ticket panels, /ticket) */
  tickets: TicketStore;
  /** who is active in each group */
  activity: ActivityTracker;
  /** event changes waiting for a game server */
  eventQueue: EventQueue;
  /** growing copies of the game's trainings and military police logs */
  trainings: RecordArchive<TrainingLogEntry>;
  arrests: RecordArchive<ArrestLogEntry>;
  /** filled in by the loader */
  commands: Map<string, Command>;
}

export interface CommandContext<I = ChatInputCommandInteraction> {
  interaction: I;
  services: Services;
  /** the caller's tier and linked account */
  caller: ResolvedTier;
  logger: Logger;
}

export interface Command {
  /** the slash command definition (any discord.js builder) */
  data: { name: string; toJSON(): RESTPostAPIChatInputApplicationCommandsJSONBody };
  /** lowest tier allowed to use it (COMMAND_TIERS can override) */
  tier: Tier;
  /** per-subcommand minimum, when it differs from `tier` */
  subTiers?: Record<string, Tier>;
  /** short line for /help */
  help: string;
  execute(ctx: CommandContext): Promise<void>;
  autocomplete?(interaction: AutocompleteInteraction, services: Services): Promise<void>;
  /** buttons whose customId starts with "<command name>:" come here (after the same tier check) */
  button?(ctx: CommandContext<ButtonInteraction>): Promise<void>;
  /** forms (modals) whose customId starts with "<command name>:" come here (after the same tier check) */
  modal?(ctx: CommandContext<ModalSubmitInteraction>): Promise<void>;
}

export interface BotEvent<K extends keyof ClientEvents = keyof ClientEvents> {
  name: K;
  once?: boolean;
  execute(services: Services, ...args: ClientEvents[K]): Promise<void> | void;
}

/** Helper so event files get typed arguments. */
export function defineEvent<K extends keyof ClientEvents>(e: BotEvent<K>): BotEvent<K> {
  return e;
}

export function defineCommand(c: Command): Command {
  return c;
}
