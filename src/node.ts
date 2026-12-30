/** Storage on a disk, only for Node.js: `import { FileJournal, FileOrders } from "@quaco/sdk/node"`. */
import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { fromBase64, toBase64 } from "./http402.ts";
import type { Journal, Purchase } from "./payer.ts";
import type { Order, Orders } from "./paywall.ts";

/** One JSON file for each record. A file is either complete or absent, also after a power cut. */
class Folder<T> {
  readonly #dir: string;
  constructor(dir: string) {
    this.#dir = dir;
  }

  #path(name: string): string {
    return join(this.#dir, `${createHash("sha3-256").update(name).digest("hex")}.json`);
  }

  async read(name: string): Promise<T | null> {
    const text = await readFile(this.#path(name), "utf8").catch((e) => {
      if (e.code === "ENOENT") return null;
      throw e;
    });
    return text === null ? null : JSON.parse(text);
  }

  /** With `create` it returns false if the record exists. */
  async write(name: string, value: T, create = false): Promise<boolean> {
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    const temporary = join(this.#dir, `.${randomUUID()}`);
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify(value));
      await file.sync();
    } finally {
      await file.close();
    }
    if (!create) {
      await rename(temporary, this.#path(name));
      return this.#synced();
    }
    try {
      await link(temporary, this.#path(name));
      return await this.#synced();
    } catch (e: any) {
      if (e.code === "EEXIST") return false;
      throw e;
    } finally {
      await rm(temporary);
    }
  }

  async #synced(): Promise<true> {
    const dir = await open(this.#dir, "r");
    await dir.sync().finally(() => dir.close());
    return true;
  }

  async delete(name: string): Promise<void> {
    await rm(this.#path(name), { force: true });
  }
}

/** Purchases of an agent. The files contain request bodies, so the folder is private. */
export class FileJournal implements Journal {
  readonly #folder: Folder<Purchase>;
  constructor(dir: string) {
    this.#folder = new Folder(dir);
  }
  get(id: string): Promise<Purchase | null> {
    return this.#folder.read(id);
  }
  async put(id: string, p: Purchase): Promise<void> {
    await this.#folder.write(id, p);
  }
  delete(id: string): Promise<void> {
    return this.#folder.delete(id);
  }
}

/** Orders of a shop. All its processes on one computer may share the folder. Old files are not deleted. */
export class FileOrders implements Orders {
  readonly #folder: Folder<Order>;
  constructor(dir: string) {
    this.#folder = new Folder(dir);
  }
  async claim(order: string, record: Order): Promise<Order> {
    if (await this.#folder.write(order, plain(record), true)) return record;
    const old = (await this.#folder.read(order))!;
    if (old.response) old.response.body = fromBase64(old.response.body as unknown as string);
    return old;
  }
  async save(order: string, record: Order): Promise<void> {
    await this.#folder.write(order, plain(record));
  }
  release(order: string): Promise<void> {
    return this.#folder.delete(order);
  }
}

function plain(o: Order): Order {
  if (!o.response) return o;
  return { ...o, response: { ...o.response, body: toBase64(o.response.body) as unknown as Uint8Array } };
}
