import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { describeResult } from '../bridge/client.js';
import type { ActionArgs, BridgeActor } from '../bridge/schema.js';
import type { Services } from '../types.js';

/**
 * Scheduling and cancelling events goes to the game through the bridge, which only works while a
 * game server is running (the server saves the event and runs its text through Roblox's filter).
 * When no server answers, the action waits here and is sent as soon as one is live: every minute
 * the bot checks the server list and sends what's waiting, oldest first. Kept in
 * DATA_DIR/event-queue.json so a restart doesn't lose anything.
 */

type EventAct = 'event_add' | 'event_cancel';

export interface QueuedEventAction {
  id: string;
  act: EventAct;
  args: ActionArgs['event_add'] | ActionArgs['event_cancel'];
  actor: BridgeActor;
  /** who asked, for the audit log ("Name (dashboard)" or a Discord name) */
  byName: string;
  createdAt: number;
  attempts: number;
  lastTryAt?: number;
}

export interface EventSendResult {
  /** sent and a server saved it */
  done: boolean;
  /** no server answered: waiting in the queue */
  queued: boolean;
  /** what to tell the person */
  text: string;
  eventId?: string;
  ok: boolean;
}

export class EventQueue {
  private items: QueuedEventAction[] | null = null;
  private writing: Promise<void> = Promise.resolve();
  private running: Promise<number> | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly services: Services,
    private readonly file: string | null,
    private readonly now: () => number = Date.now,
  ) {}

  private async load(): Promise<QueuedEventAction[]> {
    if (this.items) return this.items;
    this.items = [];
    if (this.file) {
      try {
        const raw: unknown = JSON.parse(await readFile(this.file, 'utf8'));
        if (Array.isArray(raw)) this.items = raw.filter((x): x is QueuedEventAction => !!x && typeof x === 'object' && typeof (x as QueuedEventAction).id === 'string');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.services.logger.warn({ err }, 'could not read the event queue');
      }
    }
    return this.items;
  }

  private async save(): Promise<void> {
    if (!this.file || !this.items) return;
    const file = this.file;
    const body = JSON.stringify(this.items, null, 2);
    this.writing = this.writing.then(async () => {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(`${file}.tmp`, body, 'utf8');
      await rename(`${file}.tmp`, file);
    });
    await this.writing;
  }

  async list(): Promise<QueuedEventAction[]> {
    return (await this.load()).map((x) => structuredClone(x));
  }

  async remove(id: string): Promise<QueuedEventAction | null> {
    const items = await this.load();
    const i = items.findIndex((x) => x.id === id);
    if (i < 0) return null;
    const [gone] = items.splice(i, 1);
    await this.save();
    return gone ?? null;
  }

  private async liveServers(): Promise<number | null> {
    try {
      const list = await this.services.servers.list();
      return list.source === 'none' ? null : list.servers.length;
    } catch {
      return null; // unknown: try sending anyway
    }
  }

  /**
   * Schedule or cancel now if a server answers, else keep it for later. Used by /event and the
   * dashboard.
   */
  async send<A extends EventAct>(act: A, actor: BridgeActor, args: ActionArgs[A], byName: string): Promise<EventSendResult> {
    const acks = this.services.config.bridge.acksEnabled;
    const live = acks ? await this.liveServers() : null;
    if (live !== 0) {
      const res = await this.services.bridge.send(act, actor, args);
      if (!acks || res.ack) {
        this.afterChange();
        const ok = !acks || res.ack?.ok !== false;
        return { done: true, queued: false, ok, text: describeResult(res, acks), eventId: res.ack?.eventId };
      }
    }
    // nobody answered: keep it
    const item: QueuedEventAction = { id: randomBytes(5).toString('hex'), act, args, actor, byName, createdAt: this.now(), attempts: live === 0 ? 0 : 1 };
    (await this.load()).push(item);
    await this.save();
    return {
      done: false,
      queued: true,
      ok: true,
      text: 'No game server is running, so it’s waiting: the bot sends it as soon as a server starts (checked every minute).',
    };
  }

  private afterChange(): void {
    this.services.global.invalidate('HK1941_Events', 'list');
    this.services.eventSync.syncSoon();
  }

  /** Send what's waiting if a server is live. Returns how many were sent. One run at a time. */
  deliver(): Promise<number> {
    this.running ??= (async () => {
      const items = await this.load();
      if (!items.length) return 0;
      const nowMs = this.now();
      // drop events whose time passed while waiting
      for (const x of [...items]) {
        if (x.act === 'event_add' && (x.args as ActionArgs['event_add']).start * 1000 < nowMs) {
          items.splice(items.indexOf(x), 1);
          await this.audit(x, false, 'Dropped: its start time passed before any game server came up.');
        }
      }
      await this.save();
      if (!items.length || (await this.liveServers()) === 0) return 0;
      let sent = 0;
      for (const x of [...items]) {
        x.attempts++;
        x.lastTryAt = this.now();
        const res = await this.services.bridge.send(x.act, x.actor, x.args as never);
        if (!res.ack) {
          await this.save();
          break; // the server went away: try again next time
        }
        items.splice(items.indexOf(x), 1);
        sent++;
        await this.audit(x, res.ack.ok !== false, `Sent when a server came up: ${describeResult(res, true)}`);
      }
      await this.save();
      if (sent) this.afterChange();
      return sent;
    })().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async audit(x: QueuedEventAction, ok: boolean, result: string): Promise<void> {
    const a = x.args as Partial<ActionArgs['event_add'] & ActionArgs['event_cancel']>;
    await this.services.audit.record({
      actorId: x.actor.d,
      actorName: x.byName,
      action: x.act === 'event_add' ? 'Schedule event (waited for a server)' : `Cancel event #${a.eventId} (waited for a server)`,
      detail: `${a.title ? `${a.title} at ${new Date((a.start ?? 0) * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC\n` : ''}${result}`,
      ok,
    });
  }

  start(everyMs = 60_000): void {
    this.stop();
    this.timer = setInterval(() => void this.deliver().catch((err) => this.services.logger.warn({ err }, 'event queue delivery failed')), everyMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
