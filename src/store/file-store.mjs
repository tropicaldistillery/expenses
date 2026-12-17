// The whole store as one JSON file, for a single server with a persistent
// disk. Writes go to a temporary file that is then renamed over the original,
// so a crash mid-write leaves the previous version intact rather than half a
// file. Mutations run one at a time, each against a copy of the state that
// only replaces the live state once it is safely on disk.
//
// Receipts live beside it in receipts/, one file per receipt plus a small
// JSON file saying whose it is and what kind of file it is.

import fs from "node:fs/promises";
import path from "node:path";

const RECEIPT_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;

export async function createFileStore({ dir, initialState }) {
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, "store.json");
  const receipts = path.join(dir, "receipts");

  async function write(next) {
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(next, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    await fs.rename(tmp, file);
  }

  let state;
  try {
    state = JSON.parse(await fs.readFile(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") {
      // Never start over on top of data we could not read.
      throw new Error(`Could not read ${file}: ${error.message}. Fix or restore the file before starting.`);
    }
    state = initialState();
    await write(state);
  }

  let queue = Promise.resolve();

  async function writeAtomic(target, data) {
    const tmp = `${target}.${process.pid}.tmp`;
    await fs.writeFile(tmp, data, { mode: 0o600 });
    await fs.rename(tmp, target);
  }

  return {
    kind: "file",
    location: file,

    async read() {
      return structuredClone(state);
    },

    mutate(fn) {
      const run = queue.then(async () => {
        const draft = structuredClone(state);
        const result = await fn(draft);
        await write(draft);
        state = draft;
        return result;
      });
      queue = run.catch(() => {});
      return run;
    },

    async putReceipt({ id, ownerId, type, bytes }) {
      if (!RECEIPT_ID_RE.test(id)) throw new Error("bad receipt id");
      await fs.mkdir(receipts, { recursive: true });
      await writeAtomic(path.join(receipts, id), bytes);
      await writeAtomic(path.join(receipts, `${id}.json`), JSON.stringify({ ownerId, type, size: bytes.length, createdAt: new Date().toISOString() }));
    },

    /** { ownerId, type, bytes } or null. */
    async getReceipt(id) {
      if (!RECEIPT_ID_RE.test(String(id))) return null;
      try {
        const meta = JSON.parse(await fs.readFile(path.join(receipts, `${id}.json`), "utf8"));
        const bytes = await fs.readFile(path.join(receipts, id));
        return { ownerId: meta.ownerId, type: meta.type, bytes };
      } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
      }
    },

    async deleteReceipt(id) {
      if (!RECEIPT_ID_RE.test(String(id))) return;
      await fs.rm(path.join(receipts, id), { force: true });
      await fs.rm(path.join(receipts, `${id}.json`), { force: true });
    },

    async close() {
      await queue;
    },
  };
}
