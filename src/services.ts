import { join } from 'node:path';
import { BridgeClient } from './bridge/client.js';
import type { BotConfig } from './config.js';
import { AuditLog } from './discord/audit.js';
import { JsonFileGuildSettingsStore, type GuildSettingsStore } from './guilds/settings.js';
import { BloxlinkProvider, RoVerProvider, type ExternalLinkProvider } from './linking/providers.js';
import { LinkService, type GameCode } from './linking/service.js';
import { JsonFileLinkStore, type LinkStore } from './linking/store.js';
import type { Logger } from './logger.js';
import { PermissionResolver } from './permissions/resolver.js';
import { JsonFilePanelStore, type PanelStore } from './posts/panelStore.js';
import { JsonFilePostStore, type PostStore } from './posts/store.js';
import { DataStoreReader, DataStoreWriter } from './roblox/datastores.js';
import { GlobalData } from './roblox/globalData.js';
import { GroupsClient } from './roblox/groups.js';
import { RobloxHttp, type FetchLike } from './roblox/http.js';
import { SortedMapReader } from './roblox/memoryStore.js';
import { MessagingPublisher } from './roblox/messaging.js';
import { ServiceSettingsStore } from './game/serviceSettings.js';
import { ProfileReader } from './roblox/profiles.js';
import { ServerDirectory } from './roblox/servers.js';
import { UsersClient } from './roblox/users.js';
import { AdminLogArchive } from './game/adminLogArchive.js';
import { ActivityTracker } from './game/activity.js';
import { EventQueue } from './game/eventQueue.js';
import { RecordArchive } from './game/recordArchive.js';
import type { ArrestLogEntry, TrainingLogEntry } from './roblox/globalData.js';
import { ApplicationStore } from './game/applications.js';
import { TicketStore } from './tickets/store.js';
import { LeaveStore } from './game/loa.js';
import { DivisionStore } from './game/divisions.js';
import { PromotionLog, PromotionRequests } from './game/promotions.js';
import { EventSync } from './sync/eventSync.js';
import type { Services } from './types.js';

export interface ServiceOverrides {
  fetch?: FetchLike;
  linkStore?: LinkStore;
  guildStore?: GuildSettingsStore;
  postStore?: PostStore;
  panelStore?: PanelStore;
  /** where the copy of the in-game admin log is kept; null = memory only (tests) */
  adminLogFile?: string | null;
  /** where rank changes made through the bot are kept; null = memory only (tests) */
  promotionLogFile?: string | null;
  /** the groups list on the dashboard; null = memory only (tests) */
  divisionsFile?: string | null;
  /** /nominate requests; null = memory only (tests) */
  promotionRequestsFile?: string | null;
  /** the kept audit history; null = memory only (tests) */
  auditFile?: string | null;
  /** division applications; null = memory only (tests) */
  applicationsFile?: string | null;
  /** leave of absence; null = memory only (tests) */
  leaveFile?: string | null;
  /** support tickets; null = memory only (tests) */
  ticketsFile?: string | null;
  /** activity history; null = memory only (tests) */
  activityFile?: string | null;
  /** events waiting for a game server; null = memory only (tests) */
  eventQueueFile?: string | null;
  /** copies of the trainings and arrests logs; null = memory only (tests) */
  trainingsFile?: string | null;
  arrestsFile?: string | null;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Wire every module together. Tests pass a mocked fetch (and a memory link store) through `overrides`. */
export function createServices(config: BotConfig, logger: Logger, overrides: ServiceOverrides = {}): Services {
  const openCloud = new RobloxHttp({ apiKey: config.roblox.apiKey, fetch: overrides.fetch, logger, sleep: overrides.sleep });
  const publicWeb = new RobloxHttp({ fetch: overrides.fetch, logger, sleep: overrides.sleep }); // never carries the key

  const ds = new DataStoreReader(openCloud, config.roblox.universeId);
  const sortedMaps = new SortedMapReader(openCloud, config.roblox.universeId);
  const users = new UsersClient(publicWeb);
  const groups = new GroupsClient(openCloud);

  let provider: ExternalLinkProvider | undefined;
  if (config.linking.provider === 'bloxlink' && config.linking.bloxlinkApiKey) provider = new BloxlinkProvider(publicWeb, config.linking.bloxlinkApiKey);
  if (config.linking.provider === 'rover' && config.linking.roverApiKey) provider = new RoVerProvider(publicWeb, config.linking.roverApiKey);

  const links = new LinkService({
    store: overrides.linkStore ?? new JsonFileLinkStore(join(config.dataDir, 'links.json')),
    users,
    provider,
    codeTtlMinutes: config.linking.codeTtlMinutes,
    now: overrides.now,
    gameCodes: config.linking.gameVerify
      ? async (code) => (await sortedMaps.getItem<GameCode>(config.linking.verifyMap, `v_${code}`))?.value ?? null
      : undefined,
  });

  const guilds = overrides.guildStore ?? new JsonFileGuildSettingsStore(join(config.dataDir, 'guilds.json'), overrides.now);

  const nowSec = overrides.now ? () => Math.floor(overrides.now!() / 1000) : undefined;

  const global = new GlobalData(ds, config.roblox.globalStore, nowSec);
  const services: Services = {
    config,
    logger,
    users,
    groups,
    profiles: new ProfileReader(ds, config.roblox.profileStore),
    global,
    adminLog: new AdminLogArchive(
      async () => {
        global.invalidate('HK1941_AdminLog', 'recent');
        return global.adminLog();
      },
      overrides.adminLogFile === undefined ? join(config.dataDir, 'admin-log.json') : overrides.adminLogFile,
      overrides.now,
    ),
    trainings: new RecordArchive<TrainingLogEntry>({
      read: async () => {
        global.invalidate('HK1941_Trainings', 'recent');
        return global.trainings();
      },
      key: (e) => String(e.id ?? `${e.start}|${e.host}`),
      time: (e) => e.start ?? 0,
      valid: (e): e is TrainingLogEntry => !!e && typeof e === 'object' && typeof (e as TrainingLogEntry).start === 'number',
      file: overrides.trainingsFile === undefined ? join(config.dataDir, 'trainings.json') : overrides.trainingsFile,
      max: 5000,
      now: overrides.now,
    }),
    arrests: new RecordArchive<ArrestLogEntry>({
      read: async () => {
        global.invalidate('HK1941_MP', 'log');
        return global.arrestLog();
      },
      key: (e) => `${e.t}|${e.whoId ?? e.who}|${e.by}`,
      time: (e) => e.t ?? 0,
      valid: (e): e is ArrestLogEntry => !!e && typeof e === 'object' && typeof (e as ArrestLogEntry).t === 'number',
      file: overrides.arrestsFile === undefined ? join(config.dataDir, 'arrests.json') : overrides.arrestsFile,
      max: 20_000,
      now: overrides.now,
    }),
    promotionLog: new PromotionLog(overrides.promotionLogFile === undefined ? join(config.dataDir, 'promotions.json') : overrides.promotionLogFile),
    promotionRequests: new PromotionRequests(overrides.promotionRequestsFile === undefined ? join(config.dataDir, 'promotion-requests.json') : overrides.promotionRequestsFile),
    applications: new ApplicationStore(overrides.applicationsFile === undefined ? join(config.dataDir, 'applications.json') : overrides.applicationsFile),
    leave: new LeaveStore(overrides.leaveFile === undefined ? join(config.dataDir, 'loa.json') : overrides.leaveFile),
    tickets: new TicketStore(overrides.ticketsFile === undefined ? join(config.dataDir, 'tickets.json') : overrides.ticketsFile),
    divisions: new DivisionStore(overrides.divisionsFile === undefined ? join(config.dataDir, 'divisions.json') : overrides.divisionsFile),
    serviceSettings: new ServiceSettingsStore({
      global,
      writer: new DataStoreWriter(openCloud, config.roblox.universeId),
      publisher: new MessagingPublisher(openCloud, config.roblox.universeId),
      storeName: config.roblox.globalStore,
      logger,
    }),
    bridge: new BridgeClient({
      publisher: new MessagingPublisher(openCloud, config.roblox.universeId),
      acks: sortedMaps,
      config: config.bridge,
      logger,
      now: overrides.now,
      sleep: overrides.sleep,
    }),
    servers: new ServerDirectory({
      http: publicWeb,
      sortedMaps,
      serverMap: config.bridge.serverMap,
      placeId: config.roblox.placeId,
      logger,
      now: overrides.now,
    }),
    links,
    permissions: new PermissionResolver(config, { links, groups, guilds, logger }),
    audit: new AuditLog(logger, config.discord.auditChannelId, guilds, overrides.auditFile === undefined ? join(config.dataDir, 'audit.json') : overrides.auditFile),
    guilds,
    posts: overrides.postStore ?? new JsonFilePostStore(join(config.dataDir, 'posts.json'), overrides.now),
    panels: overrides.panelStore ?? new JsonFilePanelStore(join(config.dataDir, 'panels.json')),
    commands: new Map(),
    eventSync: undefined as unknown as EventSync, // set just below: it needs the finished services
    activity: undefined as unknown as ActivityTracker, // set just below too
    eventQueue: undefined as unknown as EventQueue, // and this
  };
  services.eventSync = new EventSync(services, nowSec);
  services.eventQueue = new EventQueue(services, overrides.eventQueueFile === undefined ? join(config.dataDir, 'event-queue.json') : overrides.eventQueueFile, overrides.now);
  services.activity = new ActivityTracker(services, overrides.activityFile === undefined ? join(config.dataDir, 'activity.json') : overrides.activityFile, overrides.now);
  return services;
}
