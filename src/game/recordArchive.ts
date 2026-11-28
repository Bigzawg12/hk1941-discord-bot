import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/**
 * A growing copy of a list the game keeps short (the last 100 trainings, the last 120 arrests):
 * every read adds what's new, so the dashboard keeps months of history. Read only on the game side.
 */
export class RecordArchive<T> {
  private items: T[] | null = null;
  private keys = new Set<string>();
  private writing: Promise<void> = Promise.resolve();
  private refreshing: Promise<number> | null = null;
  /** unix ms of the last good read from the game */
  lastRefresh = 0;
  lastError: string | null = null;

  constructor(
    private readonly opts: {
      read: () => Promise<T[]>;
      /** the same entry gives the same key */
      key: (e: T) => string;
      /** newest first by this (unix seconds) */
      time: (e: T) => number;
      /** junk from the data store is dropped */
      valid: (e: unknown) => e is T;
      file: string | null;
      max: number;
      now?: () => number;
    },
  ) {}

  private async load(): Promise<T[]> {
    if (this.items) return this.items;
    this.items = [];
    if (this.opts.file) {
      try {
        const raw: unknown = JSON.parse(await readFile(this.opts.file, 'utf8'));
        if (Array.isArray(raw)) for (const e of raw) if (this.opts.valid(e)) this.add(e);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
    return this.items;
  }

  private add(e: T): boolean {
    const k = this.opts.key(e);
    if (this.keys.has(k)) return false;
    this.keys.add(k);
    this.items!.push(e);
    return true;
  }

  private async save(): Promise<void> {
    if (!this.opts.file || !this.items) return;
    const file = this.opts.file;
    const body = JSON.stringify(this.items);
    this.writing = this.writing.then(async () => {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(`${file}.tmp`, body, 'utf8');
      await rename(`${file}.tmp`, file);
    });
    await this.writing;
  }

  /** Copy new entries from the game. Returns how many were new. */
  refresh(): Promise<number> {
    this.refreshing ??= (async () => {
      try {
        const items = await this.load();
        let added = 0;
        for (const e of await this.opts.read()) if (this.opts.valid(e) && this.add(e)) added++;
        if (added) {
          items.sort((a, b) => this.opts.time(b) - this.opts.time(a));
          for (const gone of items.splice(this.opts.max)) this.keys.delete(this.opts.key(gone));
          await this.save();
        }
        this.lastRefresh = (this.opts.now ?? Date.now)();
        this.lastError = null;
        return added;
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        throw err;
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  /** Newest first. */
  async list(): Promise<T[]> {
    return (await this.load()).slice();
  }
}
