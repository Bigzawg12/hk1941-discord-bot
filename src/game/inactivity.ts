import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/**
 * Inactivity reviews: who was last sent an inactivity warning, from which group and by whom, so
 * the review list can show it. Kept in DATA_DIR/inactivity-warnings.json.
 */

export interface Warning {
  /** unix ms */
  t: number;
  groupId: number;
  by: string;
}

export const DEFAULT_WARNING =
  'Hi {name}, you haven’t played Hong Kong 1941 in {days} days. Please hop on soon, or let an officer in {group} know if you need a leave of absence. Members who stay inactive may be demoted.';

/** Fill {name}, {days} and {group} in a warning. */
export function fillWarning(template: string, vars: { name: string; days: number; group: string }): string {
  return template.replace(/\{(name|days|group)\}/g, (_m, k: 'name' | 'days' | 'group') => String(vars[k]));
}

export class WarningStore {
  private data: Record<string, Warning> | null = null;
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly file: string | null) {}

  private async load(): Promise<Record<string, Warning>> {
    if (this.data) return this.data;
    this.data = {};
    if (this.file) {
      try {
        const raw: unknown = JSON.parse(await readFile(this.file, 'utf8'));
        if (raw && typeof raw === 'object') this.data = raw as Record<string, Warning>;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
    return this.data;
  }

  async all(): Promise<Record<string, Warning>> {
    return { ...(await this.load()) };
  }

  async record(userIds: number[], w: Warning): Promise<void> {
    const data = await this.load();
    for (const id of userIds) data[String(id)] = w;
    if (!this.file) return;
    const file = this.file;
    const body = JSON.stringify(data);
    this.writing = this.writing.then(async () => {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(`${file}.tmp`, body, 'utf8');
      await rename(`${file}.tmp`, file);
    });
    await this.writing;
  }
}
