import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, mkdir, open, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import {
  entryId,
  parseJournal,
  type RetestJournalEntry,
} from '../grading/retests.js';
import { DepotError } from '../depot/receipts.js';

const MAGIC = Buffer.from('OTJ1', 'ascii');
const DIGEST_BYTES = 32;
const LENGTH_OFFSET = MAGIC.length + DIGEST_BYTES;
const HEADER_BYTES = LENGTH_OFFSET + 4;
const ENTRY_MATCH = /^([0-9]{6})\.retest$/;
const MAX_ENTRY_BYTES = 1024 * 1024;

export const MAX_JOURNAL_ENTRIES = 8192;
export const MAX_JOURNAL_BYTES = 16 * 1024 * 1024;

export type StoredJournalEntry = {
  ordinal: number;
  id: string;
  entry: RetestJournalEntry;
};

function entryName(ordinal: number): string {
  return `${String(ordinal).padStart(6, '0')}.retest`;
}

function pack(payload: Buffer, id: string): Buffer {
  const header = Buffer.alloc(HEADER_BYTES);
  MAGIC.copy(header);
  Buffer.from(id, 'hex').copy(header, MAGIC.length);
  header.writeUInt32BE(payload.length, LENGTH_OFFSET);
  return Buffer.concat([header, payload]);
}

function errorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error) {
    return String(error.code);
  }
  return undefined;
}

/** 追加式复测日志。与收件仓一样，条目一经写入便不可改写。 */
export class RetestStore {
  readonly #entries: StoredJournalEntry[] = [];
  readonly #ids = new Map<string, StoredJournalEntry>();
  #bytes = 0;

  private constructor(readonly directory: string) {}

  static async open(dataDirectory: string): Promise<RetestStore> {
    const store = new RetestStore(join(dataDirectory, 'retests'));
    await store.#load();
    return store;
  }

  get entries(): readonly StoredJournalEntry[] {
    return this.#entries;
  }

  async #load(): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.directory);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        return;
      }
      throw error;
    }
    const ordinals: number[] = [];
    for (const name of names) {
      const match = ENTRY_MATCH.exec(name);
      if (match) {
        ordinals.push(Number(match[1]));
      } else if (name.startsWith('.pending-')) {
        continue;
      } else {
        throw new DepotError('corrupt-depot', '复测日志目录含未预期文件');
      }
    }
    ordinals.sort((a, b) => a - b);
    if (ordinals.length > MAX_JOURNAL_ENTRIES ||
        ordinals.some((ordinal, index) => ordinal !== index + 1)) {
      throw new DepotError('corrupt-depot', '复测日志顺序不连续或超出容量');
    }
    for (const ordinal of ordinals) {
      const stored = await this.#read(ordinal);
      if (this.#ids.has(stored.id)) {
        throw new DepotError('corrupt-depot', '复测日志含重复条目');
      }
      this.#bytes += Buffer.byteLength(JSON.stringify(stored.entry));
      if (this.#bytes > MAX_JOURNAL_BYTES) {
        throw new DepotError('corrupt-depot', '复测日志超出容量');
      }
      this.#entries.push(stored);
      this.#ids.set(stored.id, stored);
    }
  }

  async #read(ordinal: number): Promise<StoredJournalEntry> {
    const handle = await open(join(this.directory, entryName(ordinal)),
      constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const { size } = await handle.stat();
      if (size < HEADER_BYTES + 2 || size > HEADER_BYTES + MAX_ENTRY_BYTES) {
        throw new DepotError('corrupt-depot', `复测日志 ${ordinal} 大小无效`);
      }
      const bytes = Buffer.alloc(size);
      let offset = 0;
      while (offset < size) {
        const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
        if (bytesRead === 0) {
          break;
        }
        offset += bytesRead;
      }
      if (offset !== size || !bytes.subarray(0, MAGIC.length).equals(MAGIC) ||
          bytes.readUInt32BE(LENGTH_OFFSET) !== size - HEADER_BYTES) {
        throw new DepotError('corrupt-depot', `复测日志 ${ordinal} 格式无效`);
      }
      const payload = bytes.subarray(HEADER_BYTES);
      const id = createHash('sha256').update(payload).digest('hex');
      if (bytes.toString('hex', MAGIC.length, LENGTH_OFFSET) !== id) {
        throw new DepotError('corrupt-depot', `复测日志 ${ordinal} 摘要不一致`);
      }
      let entry: RetestJournalEntry;
      try {
        entry = parseJournal(payload);
      } catch {
        throw new DepotError('corrupt-depot', `复测日志 ${ordinal} 内容无效`);
      }
      if (entryId(entry) !== id) {
        throw new DepotError('corrupt-depot', `复测日志 ${ordinal} 规范化不一致`);
      }
      return { ordinal, id, entry };
    } finally {
      await handle.close();
    }
  }

  find(id: string): StoredJournalEntry | undefined {
    return this.#ids.get(id);
  }

  async append(entry: RetestJournalEntry): Promise<{ stored: StoredJournalEntry; replay: boolean }> {
    const id = entryId(entry);
    const existing = this.#ids.get(id);
    if (existing) {
      return { stored: existing, replay: true };
    }
    const ordinal = this.#entries.length + 1;
    if (ordinal > MAX_JOURNAL_ENTRIES) {
      throw new DepotError('capacity', '复测日志超出容量');
    }
    const payload = Buffer.from(JSON.stringify(entry), 'utf8');
    if (payload.length > MAX_ENTRY_BYTES || this.#bytes + payload.length > MAX_JOURNAL_BYTES) {
      throw new DepotError('capacity', '复测日志超出容量');
    }
    await mkdir(this.directory, { mode: 0o700, recursive: true });
    const staged = join(this.directory, `.pending-${randomUUID()}`);
    const finalPath = join(this.directory, entryName(ordinal));
    const handle = await open(staged, 'wx', 0o600);
    try {
      try {
        await handle.writeFile(pack(payload, id));
        await handle.sync();
      } finally {
        await handle.close();
      }
      try {
        await link(staged, finalPath);
      } catch (error) {
        if (errorCode(error) === 'EEXIST') {
          throw new DepotError('corrupt-depot', '复测日志编号被占用');
        }
        throw error;
      }
      const folder = await open(this.directory, constants.O_RDONLY | constants.O_DIRECTORY);
      try {
        await folder.sync();
      } finally {
        await folder.close();
      }
    } finally {
      await unlink(staged);
    }
    const stored = { ordinal, id, entry };
    this.#entries.push(stored);
    this.#ids.set(id, stored);
    this.#bytes += payload.length;
    return { stored, replay: false };
  }
}
