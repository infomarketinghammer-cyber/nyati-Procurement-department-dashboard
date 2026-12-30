// MongoDB persistence for the request-scoped DatabaseState.
//
// Each API request runs its (synchronous) handler against a DatabaseState loaded from MongoDB. Whatever the
// handler changed is then written back in one transaction. A revision counter per collection, kept in the
// `_meta` collection, serves two purposes: unchanged collections are not downloaded again, and a request that
// worked from outdated data is re-run instead of overwriting someone else's change.
import { isDeepStrictEqual } from 'node:util';
import { MongoClient, MongoServerError, type AnyBulkWriteOperation, type ClientSession, type Db } from 'mongodb';

import { createSeedState, requestState, type DatabaseState } from './db';
import { hashPassword } from './auth';

type CollectionName = keyof DatabaseState;
type Row = { id: string; [field: string]: any };
// _id is the record's id; _order preserves the list order the app relies on (e.g. newest audit log first)
type StoredDoc = { _id: string; _order?: number; [field: string]: any };
type Revisions = Record<CollectionName, number>;
type MetaDoc = { _id: string; version: number; revisions: Revisions };

interface Snapshot {
  version: number;
  revisions: Revisions;
  state: DatabaseState;
  orders: Record<CollectionName, Map<string, number>>;
  loadedAt: number;
}

const META_ID = 'state';
const MAX_RETRIES = 20;
// Edits made directly in Atlas do not bump the revisions, so everything is re-read at least this often
const FULL_RELOAD_MS = 30_000;

const COLLECTIONS: CollectionName[] = [
  'organizations', 'companies', 'projects', 'users', 'financialYears', 'periods', 'kras', 'kpis', 'targets',
  'measurements', 'evidence', 'submissions', 'contracts', 'compliances', 'litigations', 'notices', 'risks',
  'dueDiligences', 'approvals', 'transactions', 'tasks', 'auditLogs', 'notifications', 'reviews', 'scoringSettings',
];

class ConflictError extends Error {}

// Cached on globalThis so route bundles and dev hot reloads share one connection pool and snapshot
const shared = globalThis as unknown as {
  __mongo?: Promise<{ client: MongoClient; database: Db }>;
  __snapshot?: Snapshot;
  __snapshotLoad?: Promise<Snapshot>;
  __retryQueue?: Promise<unknown>;
};

const metaOf = (database: Db) => database.collection<MetaDoc>('_meta');

function connect() {
  return (shared.__mongo ??= (async () => {
    const uri = process.env.MONGODB_URI;
    if (!uri) throw new Error('MONGODB_URI is not set.');
    const client = new MongoClient(uri, { ignoreUndefined: true, serverSelectionTimeoutMS: 10_000 });
    try {
      await client.connect();
      const database = client.db(process.env.MONGODB_DB || 'nyati_procurement');
      await initialize(client, database);
      return { client, database };
    } catch (err) {
      await client.close().catch(() => {});
      throw err;
    }
  })().catch((err) => {
    shared.__mongo = undefined; // let the next request try again
    throw err;
  }));
}

// scoringSettings is a map keyed by organization; every other collection is a list of records with an id
function toRows(state: DatabaseState, name: CollectionName): Row[] {
  if (name === 'scoringSettings') {
    return Object.entries(state.scoringSettings).map(([id, settings]) => ({ ...settings, id }));
  }
  return state[name] as unknown as Row[];
}

function toStored(name: CollectionName, row: Row, order: number): StoredDoc {
  const { id, ...fields } = row;
  return name === 'scoringSettings' ? { _id: id, _order: order, ...fields } : { _id: id, _order: order, id, ...fields };
}

function fromStored(name: CollectionName, docs: StoredDoc[]): any {
  if (name === 'scoringSettings') {
    return Object.fromEntries(docs.map(({ _id, _order, ...settings }) => [_id, settings]));
  }
  return docs.map(({ _id, _order, ...fields }) => ({ ...fields, id: String(_id) }));
}

// Creates every collection, its indexes and the starter data the first time the database is used
async function initialize(client: MongoClient, database: Db) {
  if (await metaOf(database).findOne({ _id: META_ID })) return;

  const existing = new Set((await database.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
  await Promise.all(
    [...COLLECTIONS, '_meta'].filter((name) => !existing.has(name)).map((name) =>
      database.createCollection(name).catch((err) => {
        if (!(err instanceof MongoServerError && err.codeName === 'NamespaceExists')) throw err;
      })
    )
  );
  await database.collection('users').createIndex({ email: 1 }, { unique: true });

  const seed = createSeedState();
  for (const user of seed.users) user.password = hashPassword(user.password!);

  try {
    await client.withSession((session) =>
      session.withTransaction(async () => {
        const revisions = Object.fromEntries(COLLECTIONS.map((name) => [name, 1])) as Revisions;
        await metaOf(database).insertOne({ _id: META_ID, version: 1, revisions }, { session });
        for (const name of COLLECTIONS) {
          const docs = toRows(seed, name).map((row, index) => toStored(name, row, index));
          if (docs.length) await database.collection<StoredDoc>(name).insertMany(docs, { session });
        }
      })
    );
  } catch (err) {
    // Another instance may have finished the same setup first; anything else is a real failure
    if (!(await metaOf(database).findOne({ _id: META_ID }))) throw err;
  }
}

async function loadSnapshot(): Promise<Snapshot> {
  const { client, database } = await connect();
  const cached = shared.__snapshot;
  const session = client.startSession({ snapshot: true });
  try {
    const meta = await metaOf(database).findOne({ _id: META_ID }, { session });
    if (!meta) {
      shared.__mongo = undefined;
      await client.close();
      throw new Error('The database is not initialized (its _meta record is missing).');
    }
    const fresh = cached && Date.now() - cached.loadedAt < FULL_RELOAD_MS ? cached : undefined;
    if (fresh && fresh.version === meta.version) return fresh;

    const state: any = {};
    const orders: any = {};
    await Promise.all(
      COLLECTIONS.map(async (name) => {
        if (fresh && fresh.revisions[name] === meta.revisions[name]) {
          state[name] = fresh.state[name];
          orders[name] = fresh.orders[name];
          return;
        }
        const docs = await database.collection<StoredDoc>(name).find({}, { session }).toArray();
        docs.sort((a, b) => (a._order ?? 0) - (b._order ?? 0));
        state[name] = fromStored(name, docs);
        orders[name] = new Map(docs.map((d) => [String(d._id), d._order ?? 0]));
      })
    );
    const loadedAt = fresh ? fresh.loadedAt : Date.now();
    const loaded: Snapshot = { version: meta.version, revisions: meta.revisions, state, orders, loadedAt };
    // A commit or a later load may have finished first; never replace its snapshot with an older one
    if (shared.__snapshot === cached || shared.__snapshot!.version < loaded.version) shared.__snapshot = loaded;
    return loaded;
  } finally {
    await session.endSession();
  }
}

function diffCollection(base: Snapshot, draft: DatabaseState, name: CollectionName) {
  const before = new Map(toRows(base.state, name).map((row) => [row.id, row]));
  const rows = toRows(draft, name);
  const orders = new Map(base.orders[name]);
  const ops: AnyBulkWriteOperation<StoredDoc>[] = [];

  // Records are only ever added at the front (unshift) or the back (push) of a list
  let lowest = 0;
  let highest = -1;
  for (const order of orders.values()) {
    lowest = Math.min(lowest, order);
    highest = Math.max(highest, order);
  }
  const firstKnown = rows.findIndex((row) => before.has(row.id));
  const leading = firstKnown === -1 ? 0 : firstKnown;

  rows.forEach((row, index) => {
    const previous = before.get(row.id);
    if (!previous) {
      const order = index < leading ? lowest - (leading - index) : ++highest;
      orders.set(row.id, order);
      ops.push({ insertOne: { document: toStored(name, row, order) } });
    } else if (!isDeepStrictEqual(previous, row)) {
      const { _id, ...replacement } = toStored(name, row, orders.get(row.id) ?? 0);
      ops.push({ replaceOne: { filter: { _id }, replacement } });
    }
    before.delete(row.id);
  });
  for (const id of before.keys()) {
    orders.delete(id);
    ops.push({ deleteOne: { filter: { _id: id } } });
  }
  return { ops, orders };
}

async function commit(base: Snapshot, draft: DatabaseState) {
  const changes = COLLECTIONS.map((name) => ({ name, ...diffCollection(base, draft, name) })).filter((c) => c.ops.length);
  if (!changes.length) return;

  const { client, database } = await connect();
  const write = async (session: ClientSession) => {
    const bump: Record<string, number> = { version: 1 };
    for (const { name } of changes) bump[`revisions.${name}`] = 1;
    const claimed = await metaOf(database).updateOne({ _id: META_ID, version: base.version }, { $inc: bump }, { session });
    if (claimed.matchedCount === 0) throw new ConflictError('The data changed while this request was running.');
    for (const { name, ops } of changes) await database.collection<StoredDoc>(name).bulkWrite(ops, { session });
  };
  await client.withSession((session) => session.withTransaction(() => write(session)));

  // A load already in flight may predate this commit, so later requests must not join it
  shared.__snapshotLoad = undefined;

  // Reuse the committed draft unless a newer snapshot has been loaded meanwhile
  if ((shared.__snapshot?.version ?? 0) <= base.version) {
    const revisions = { ...base.revisions };
    const orders = { ...base.orders };
    for (const change of changes) {
      revisions[change.name] += 1;
      orders[change.name] = change.orders;
    }
    shared.__snapshot = { version: base.version + 1, revisions, state: draft, orders, loadedAt: base.loadedAt };
  }
}

// Runs a request handler against the database. Changes are saved only when the handler succeeds, and before
// its response is returned, so the client never sees a success that was not stored.
export async function runWithDatabase(readOnly: boolean, handler: () => Response | Promise<Response>): Promise<Response> {
  const attempt = async (load: Promise<Snapshot>): Promise<Response> => {
    const base = await load;
    if (readOnly) return requestState.run(base.state, handler);

    const draft = structuredClone(base.state);
    const response = await requestState.run(draft, handler);
    if (response.status < 400) await commit(base, draft);
    return response;
  };

  try {
    return await attempt(sharedLoad());
  } catch (err) {
    if (!(err instanceof ConflictError)) throw err;
  }

  // Conflicting requests on this instance retry one at a time, so they only compete with other instances
  const retry = (shared.__retryQueue ?? Promise.resolve()).then(async () => {
    for (let tries = 1; ; tries++) {
      try {
        return await attempt(loadSnapshot());
      } catch (err) {
        if (!(err instanceof ConflictError) || tries >= MAX_RETRIES) throw err;
        await new Promise((resolve) => setTimeout(resolve, Math.random() * 60 * Math.min(tries, 5)));
      }
    }
  });
  shared.__retryQueue = retry.catch(() => {});
  return retry;
}

// Requests that arrive together share one load
function sharedLoad(): Promise<Snapshot> {
  if (shared.__snapshotLoad) return shared.__snapshotLoad;
  const load = loadSnapshot().finally(() => {
    if (shared.__snapshotLoad === load) shared.__snapshotLoad = undefined;
  });
  return (shared.__snapshotLoad = load);
}
