import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from '../config.js';

/*
 * Tiny JSON-file "database".
 *
 * The whole document is held in memory and flushed to disk after every
 * mutation. Writes go through a single promise chain so two concurrent
 * requests can never interleave a read-modify-write, and the flush itself is
 * write-to-temp + rename so a crash mid-write cannot leave a truncated file.
 *
 * This is deliberately the simplest thing that survives a power cut on a bench
 * prototype. It is not a database: it does not scale past a few hundred events
 * and it has no concurrent-reader story. Swapping it for SQLite is the first
 * thing to do when this leaves the bench (see ../../../docs/NEXT-STEPS.md).
 */

const dbFile = path.join(config.databaseDir, 'db.json');
const imagesDir = path.join(config.databaseDir, 'images');

const emptyDocument = () => ({
  version: 1,
  lock: {
    state: 'offline',
    doorClosed: null,
    failedAttempts: 0,
    lastSeenAt: null,
    updatedAt: null,
  },
  security: {
    alertActive: false,
    activeEventId: null,
    // Set when the phone asks for a reset; cleared once the controller has
    // acknowledged it. This is the only "command" the server sends downstream.
    resetRequested: false,
    resetRequestedAt: null,
    lastResetAt: null,
  },
  events: [],
});

let document = emptyDocument();
let writeChain = Promise.resolve();

export async function initDatabase(log) {
  await fs.mkdir(imagesDir, { recursive: true });

  try {
    const raw = await fs.readFile(dbFile, 'utf8');
    document = { ...emptyDocument(), ...JSON.parse(raw) };
    log?.info({ events: document.events.length }, 'database loaded');
  } catch (err) {
    if (err.code !== 'ENOENT') {
      // A corrupt file should not silently wipe the history: keep a copy.
      const backup = `${dbFile}.corrupt-${Date.now()}`;
      await fs.rename(dbFile, backup).catch(() => {});
      log?.error({ err, backup }, 'database unreadable, starting empty');
    }
    document = emptyDocument();
    // The controller is assumed offline until it reports in.
    await flush();
    log?.info('database created');
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/*
 * Write-to-temp + rename, with retries.
 *
 * On Windows the rename fails with EPERM/EBUSY whenever something else has the
 * destination open for even a moment - OneDrive sync, Defender, the file
 * indexer. It is transient, so back off and try again; only if that keeps
 * failing do we fall back to writing the file in place, which gives up
 * atomicity but is better than dropping the event entirely.
 */
async function flush() {
  const tmp = `${dbFile}.tmp`;
  const payload = JSON.stringify(document, null, 2);

  await fs.writeFile(tmp, payload, 'utf8');

  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await fs.rename(tmp, dbFile);
      return;
    } catch (err) {
      if (err.code !== 'EPERM' && err.code !== 'EBUSY' && err.code !== 'EACCES') throw err;
      await sleep(20 * (attempt + 1));
    }
  }

  await fs.writeFile(dbFile, payload, 'utf8');
  await fs.unlink(tmp).catch(() => {});
}

/**
 * Run `mutator(document)` with exclusive access and persist the result.
 * Returns whatever the mutator returns.
 */
export function update(mutator) {
  const run = writeChain.then(async () => {
    const result = await mutator(document);
    await flush();
    return result;
  });
  // Keep the chain alive even if this mutation throws.
  writeChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** Read-only snapshot. Cloned so callers cannot mutate state by accident. */
export function read() {
  return structuredClone(document);
}

export function newId() {
  // Time-ordered so the event list sorts naturally and ids stay human-scannable.
  return `evt_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

export function imagePath(fileName) {
  return path.join(imagesDir, fileName);
}

export async function saveImage(eventId, buffer) {
  const fileName = `${eventId}.jpg`;
  await fs.writeFile(imagePath(fileName), buffer);
  return fileName;
}

/** Drop the oldest events past config.maxEvents, deleting their images too. */
export async function pruneEvents(doc) {
  if (doc.events.length <= config.maxEvents) return;
  const removed = doc.events.splice(config.maxEvents);
  for (const event of removed) {
    if (event.imageFile) {
      await fs.unlink(imagePath(event.imageFile)).catch(() => {});
    }
  }
}
