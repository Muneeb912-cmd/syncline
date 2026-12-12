// Deterministic simulation of several clients syncing with one server (ENGINEERING.md §14).
//
// One seed drives everything: which client acts, what it writes, network delays, dropped and
// duplicated requests, server errors, crashes, clock skew, offline periods and tombstone pruning.
// Time is virtual. The same seed always produces the same run, so a failure reproduces exactly:
//   node scripts/simulate.mjs --seed <n> --verbose
//
// Debug aids (they only add logging, the schedule stays the same):
//   SIM_TRACE_REC=rec-2  log every write to, and every op the server receives for, one record
//   SIM_DEBUG=1          log each sync result in the heal phase
//
// After a chaotic phase the network heals and every client syncs until quiet. Then we check:
// 1. Convergence: every client's records equal the server's live records that its user may read.
// 2. Empty outboxes and no paused engines.
// 3. No lost writes: for every client and record, the latest acknowledged write reached the
//    server (or was legitimately cancelled before it was ever sent; see checkDurability).

import { createSyncEngine, jsonEqual, memoryStorage, syncError } from '@syncline/core';
import { createSyncServer } from '@syncline/server';

const T0 = 1_733_900_000_000;
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const POLICIES = ['lww-field', 'server-order', 'server-wins', 'client-wins', 'manual'];
const FIELDS = ['a', 'b', 'c'];

/** mulberry32: small, fast, good enough for test schedules. */
function prng(seed) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)),
    chance: (p) => next() < p,
    pick: (arr) => arr[Math.floor(next() * arr.length)],
    bytes: (n) => {
      const out = new Uint8Array(n);
      for (let i = 0; i < n; i++) out[i] = Math.floor(next() * 256);
      return out;
    },
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Virtual time: a queue of tasks ordered by (time, insertion). */
function createWorld(inOrder) {
  const queue = [];
  let order = 0;
  let external = 0;
  /** Let promises settle, and wait for real I/O (HTTP) without moving virtual time. */
  const settle = async () => {
    await flush();
    while (external > 0) await flush();
  };
  const world = {
    time: T0,
    /** Track a call that may do real I/O, so the schedule does not depend on how long it takes. */
    async call(promise) {
      external++;
      try {
        return await promise;
      } finally {
        external--;
      }
    },
    at(delay, fn) {
      queue.push({ t: world.time + Math.max(0, delay), o: order++, fn });
    },
    async step() {
      await settle();
      if (queue.length === 0) return false;
      let best = 0;
      for (let i = 1; i < queue.length; i++) {
        const q = queue[i];
        const b = queue[best];
        if (q.t < b.t || (q.t === b.t && q.o < b.o)) best = i;
      }
      const task = queue.splice(best, 1)[0];
      world.time = Math.max(world.time, task.t);
      task.fn();
      await settle();
      return true;
    },
    async runUntil(t) {
      if (inOrder) await settle();
      while (queue.some((q) => q.t <= t)) await world.step();
      world.time = Math.max(world.time, t);
      if (inOrder) await settle();
    },
    /** Run tasks until `promise` settles. */
    async drive(promise, maxSteps = 100_000) {
      let settled = false;
      let value;
      let failure;
      promise.then((v) => ((settled = true), (value = v)), (e) => ((settled = true), (failure = e)));
      for (let i = 0; i < maxSteps && !settled; i++) {
        if (!(await world.step())) await flush();
        if (!settled && queue.length === 0) await flush();
      }
      if (!settled) throw new Error('simulation: promise did not settle');
      if (failure) throw failure;
      return value;
    },
  };
  return world;
}

const STATUS_CODE = { 400: 'BAD_RESPONSE', 401: 'AUTH', 403: 'AUTH', 409: 'RESET_REQUIRED', 413: 'TOO_LARGE', 426: 'UPGRADE_REQUIRED' };

/**
 * Options besides `verbose`:
 *   store()        makes the server's store (default: in memory)
 *   connect(server) resolves { call(method, request, ctx), close() }, to put a real network
 *                  between clients and server (default: direct calls)
 *   inOrder        finish all work in progress before each new action
 * The result has a `digest` of the server's final state. Normally actions race with work in
 * progress, so the outcome depends on how many steps that work takes (always the same for the same
 * code). With `inOrder` it does not, and the digest must be equal for every store and connection.
 */
export async function runSeed(seed, options = {}) {
  const verbose = options.verbose === true;
  const log = verbose ? (...a) => console.log(`[${((world.time - T0) / 1000).toFixed(1)}s]`, ...a) : () => {};
  const rng = prng(seed);
  const world = createWorld(options.inOrder === true);
  const policy = rng.pick(POLICIES);
  const nClients = rng.int(2, 4);
  const ids = Array.from({ length: rng.int(3, 7) }, (_, i) => `rec-${i}`);
  const faults = { on: true, dropRequest: 0.08, dropResponse: 0.08, duplicate: 0.05, serverError: 0.04 };

  // Half the seeds split records into partitions, and users gain and lose access during the run.
  // This has its own random source, so it does not change the rest of the schedule.
  const accessRng = prng(seed ^ 0x5bd1e995);
  const PARTITIONS = ['p0', 'p1', 'p2'];
  const partitioned = accessRng.chance(0.5);
  const userOf = (client) => (partitioned ? `u${client.index % 2}` : 'u');
  const access = new Map(['u0', 'u1'].map((u) => [u, new Set(PARTITIONS.filter(() => accessRng.chance(0.7)))]));
  const partitionOf = (id) => PARTITIONS[Number(id.slice(4)) % PARTITIONS.length];
  const canSee = (user, id) => !partitioned || access.get(user).has(partitionOf(id));
  function changeAccess() {
    const user = accessRng.pick(['u0', 'u1']);
    const p = accessRng.pick(PARTITIONS);
    const set = access.get(user);
    if (!set.delete(p)) set.add(p);
    log(`${user} can now read ${Array.from(set).sort().join(', ') || 'nothing'}`);
  }

  // Some seeds use a custom resolver that gives every kind of answer.
  const custom = accessRng.chance(0.2);
  const resolver = async ({ op, current }) => ['apply', 'ignore', 'conflict', { fields: { ...current.fields, ...op.fields } }][op.seq % 4];

  const server = createSyncServer({
    ...(options.store ? { store: options.store() } : {}),
    ...(partitioned ? { partitions: { of: (_ctx, op) => partitionOf(op.recordId), readable: (ctx) => Array.from(access.get(ctx.userId)) } } : {}),
    collections: { items: { conflict: custom ? resolver : policy }, notes: {} },
    now: () => world.time,
    tombstoneRetentionMs: 2 * MINUTE,
    maxClockDriftMs: 10 * MINUTE,
  });

  const network = options.connect ? await options.connect(server) : { call: (method, request, ctx) => server[method](request, ctx), close: async () => {} };

  // What reached the server, for the durability check.
  const received = new Set();
  const noteReceived = (op) => {
    const base = `${op.clientId}|${op.collection}|${op.recordId}`;
    received.add(`${base}|ANY`);
    if (op.kind === 'delete') received.add(`${base}|DELETE`);
    else for (const [f, v] of Object.entries(op.fields)) received.add(`${base}|${f}=${JSON.stringify(v)}`);
  };

  const clients = [];

  function makeTransport(client, instance) {
    const call = (method, request) =>
      new Promise((resolve, reject) => {
        const delay = () => rng.int(5, 400);
        const fail = (code) => world.at(delay(), () => !instance.dead && reject(syncError(code, `sim ${method} failed`)));
        if (!client.online || (faults.on && rng.chance(faults.dropRequest))) return fail('NETWORK');
        if (faults.on && rng.chance(faults.serverError)) return fail('RETRY');
        const deliver = (respond) =>
          world.at(delay(), async () => {
            if (method === 'push') for (const op of request.ops) noteReceived(op);
            if (process.env.SIM_TRACE_REC && method === 'push') for (const op of request.ops) if (op.recordId === process.env.SIM_TRACE_REC) log(`  server got c${client.index} ${op.collection}/${op.recordId} ${op.kind} seq=${op.seq} ${JSON.stringify(op.fields || {})} base=${op.baseVersion}`);
            const res = await world.call(network.call(method, JSON.parse(JSON.stringify(request)), { userId: userOf(client) }));
            if (respond) respond(res);
          });
        if (faults.on && rng.chance(faults.duplicate)) deliver(null);
        deliver((res) => {
          if (faults.on && rng.chance(faults.dropResponse)) return fail('NETWORK');
          const body = JSON.parse(JSON.stringify(res.body));
          world.at(delay(), () => {
            if (instance.dead) return;
            if (res.status === 200) resolve(body);
            else reject(syncError(STATUS_CODE[res.status] ?? 'RETRY', `sim HTTP ${res.status} ${body.code}`));
          });
        });
      });
    return { push: (r) => call('push', r), pull: (r) => call('pull', r) };
  }

  /**
   * A storage view for one engine instance. After a crash, every call fails and nothing more
   * commits. It also lets the durability check see what each write found: a write's transaction
   * starts with getRecord(collection, id), then getShadow. That tells us whether a put created the
   * record locally and whether the server had confirmed it, which decides whether compaction may
   * cancel a later delete.
   */
  function guardedStorage(base, instance) {
    const dead = () => new Error('simulated crash');
    return {
      open: () => base.open(),
      close: async () => {},
      transaction(fn) {
        if (instance.dead) return Promise.reject(dead());
        return base.transaction(async (tx) => {
          let calls = 0;
          let probe = null;
          const guarded = {};
          for (const k of Object.keys(tx)) {
            guarded[k] = async (...args) => {
              if (instance.dead) throw dead();
              const result = await tx[k](...args);
              calls++;
              const head = instance.probes[0];
              if (calls === 1 && k === 'getRecord' && head && head.collection === args[0] && head.id === args[1]) {
                probe = instance.probes.shift();
                probe.view = result;
              } else if (probe && k === 'getShadow' && probe.shadow === undefined) probe.shadow = result;
              return result;
            };
          }
          const result = await fn(guarded);
          if (instance.dead) throw dead();
          return result;
        });
      },
    };
  }

  async function boot(client) {
    const instance = { dead: false, probes: [] };
    const timers = {
      setTimeout(fn, ms) {
        const h = { cancelled: false };
        world.at(ms, () => !h.cancelled && !instance.dead && fn());
        return h;
      },
      clearTimeout(h) {
        if (h) h.cancelled = true;
      },
    };
    const engine = createSyncEngine({
      storage: guardedStorage(client.storage, instance),
      transport: makeTransport(client, instance),
      collections: { items: {}, notes: {} },
      schemaVersion: 1,
      wallClock: () => world.time + client.skew,
      random: (n) => rng.bytes(n),
      timers,
      debounceMs: rng.int(0, 2000),
      pollIntervalMs: rng.int(5, 60) * SECOND,
      backoff: { baseMs: 200, maxMs: 20 * SECOND },
      pushBatchSize: rng.int(1, 8),
      pullLimit: rng.int(1, 6),
    });
    instance.engine = engine;
    client.instance = instance;
    await world.drive(engine.open());
    client.clientId = engine.clientId;
    engine.start();
  }

  for (let i = 0; i < nClients; i++) {
    const skew = rng.chance(0.5) ? rng.int(-2 * 24 * 60, 2 * 24 * 60) * MINUTE : 0;
    const client = { index: i, storage: memoryStorage(), skew, online: true, writes: [], counter: 0, instance: null };
    clients.push(client);
    await boot(client);
  }

  function track(client, entry, promise) {
    client.writes.push(entry);
    const instance = client.instance;
    entry.instance = instance;
    instance.probes.push(entry); // filled in by guardedStorage when the write's transaction runs
    if (process.env.SIM_TRACE_REC === entry.id) promise.then((r) => log(`  c${client.index} ${entry.kind} ${entry.collection}/${entry.id} resolved ${r === false ? '(nothing to delete)' : ''}`), (e) => log(`  c${client.index} ${entry.kind} ${entry.id} failed: ${e.message}`));
    promise.then(
      (result) => {
        // remove() resolves false when there was nothing to delete: no op was written.
        if (entry.kind === 'delete' && result === false) entry.ignore = true;
        else entry.acked = true;
      },
      (err) => {
        if (err && err.code === 'NOT_FOUND') entry.ignore = true;
        else if (!instance.dead) throw err;
      },
    );
  }

  async function randomWrite(client, target) {
    const engine = client.instance.engine;
    const collection = target ? target.collection : rng.chance(0.8) ? 'items' : 'notes';
    const all = await world.drive(engine.getAll(collection));
    const local = target ? all.filter((r) => r.id === target.id) : all;
    const value = () => `${client.index}.${client.counter++}`;
    const someFields = () => {
      const fields = {};
      for (const f of FIELDS) if (rng.chance(0.5)) fields[f] = value();
      if (Object.keys(fields).length === 0) fields[rng.pick(FIELDS)] = value();
      return fields;
    };
    const roll = rng.next();
    if (roll < 0.45 && local.length) {
      const id = rng.pick(local).id;
      const fields = someFields();
      log(`c${client.index} patch ${collection}/${id}`, fields);
      track(client, { collection, id, kind: 'patch', fields }, engine.patch(collection, id, fields));
    } else if (roll < 0.62 && local.length) {
      const id = rng.pick(local).id;
      log(`c${client.index} delete ${collection}/${id}`);
      track(client, { collection, id, kind: 'delete' }, engine.remove(collection, id));
    } else {
      const id = target ? target.id : rng.pick(ids);
      const fields = someFields();
      log(`c${client.index} put ${collection}/${id}`, fields);
      track(client, { collection, id, kind: 'put', fields }, engine.put(collection, { id, ...fields }));
    }
  }

  // --- Chaos phase ---------------------------------------------------------------------------
  const actions = rng.int(40, 160);
  for (let n = 0; n < actions; n++) {
    await world.runUntil(world.time + rng.int(0, 8 * SECOND));
    if (partitioned && accessRng.chance(0.06)) changeAccess();
    const client = rng.pick(clients);
    const roll = rng.next();
    if (client.instance.dead) {
      if (roll < 0.5) {
        log(`c${client.index} restarts`);
        await boot(client);
      }
      continue;
    }
    if (roll < 0.5) await randomWrite(client);
    else if (roll < 0.62) {
      // A burst of quick writes to one record, often while an earlier one is still being sent:
      // this is what exercises compaction of pending ops.
      const target = { collection: rng.chance(0.8) ? 'items' : 'notes', id: rng.pick(ids) };
      const n = rng.int(2, 5);
      for (let i = 0; i < n && !client.instance.dead; i++) {
        await randomWrite(client, target);
        await world.runUntil(world.time + rng.int(0, 300));
      }
    } else if (roll < 0.7) {
      client.online = !client.online;
      log(`c${client.index} ${client.online ? 'online' : 'offline'}`);
      client.instance.engine.setOnline(client.online);
    } else if (roll < 0.76) {
      log(`c${client.index} crashes`);
      client.instance.dead = true;
      for (const w of client.writes) if (w.instance === client.instance && !w.acked && !w.ignore) w.uncertain = true;
    } else if (roll < 0.8) {
      client.skew += rng.int(-60, 60) * MINUTE;
      log(`c${client.index} clock jumps, skew now ${client.skew / MINUTE} min`);
    } else if (roll < 0.86) {
      void client.instance.engine.sync();
    } else if (roll < 0.9) {
      const removed = await world.call(server.pruneTombstones());
      if (removed) log(`server pruned ${removed} tombstones`);
    } else if (roll < 0.94) {
      // long offline period, long enough for tombstones to expire
      client.online = false;
      client.instance.engine.setOnline(false);
      log(`c${client.index} goes offline for a while`);
      await world.runUntil(world.time + rng.int(1, 4) * MINUTE);
      await world.call(server.pruneTombstones());
      client.online = true;
      client.instance.engine.setOnline(true);
    }
  }

  // --- Heal: no faults, everyone up and online, sync until quiet --------------------------------
  faults.on = false;
  await world.runUntil(world.time + 30 * SECOND);
  for (const client of clients) {
    if (client.instance.dead) await boot(client);
    client.online = true;
    client.instance.engine.setOnline(true);
    client.instance.engine.resume();
  }
  const failures = [];
  let quietRounds = 0;
  for (let round = 0; round < 30 && quietRounds < 2; round++) {
    let activity = 0;
    for (const client of clients) {
      const r = await world.drive(client.instance.engine.sync());
      if (process.env.SIM_DEBUG) console.log(`heal r${round} c${client.index}`, r.ok, r.pushed, r.pulled, r.error && r.error.message, JSON.stringify(client.instance.engine.status()));
      if (!r.ok) {
        activity++;
        if (round > 5) failures.push(`c${client.index}: sync failed in heal round ${round}: ${r.error && r.error.message}`);
      }
      activity += r.pushed + r.pulled;
    }
    quietRounds = activity === 0 ? quietRounds + 1 : 0;
  }
  if (quietRounds < 2) failures.push('clients never went quiet');

  // --- Checks ---------------------------------------------------------------------------------
  const stored = await server.records();
  const live = (collection, user) =>
    stored
      .filter((r) => r.collection === collection && !r.deleted && canSee(user, r.id))
      .map((r) => ({ id: r.id, ...r.fields }))
      .sort((a, b) => (a.id < b.id ? -1 : 1));
  for (const client of clients) {
    const engine = client.instance.engine;
    for (const collection of ['items', 'notes']) {
      const mine = (await world.drive(engine.getAll(collection))).sort((a, b) => (a.id < b.id ? -1 : 1));
      if (!jsonEqual(mine, live(collection, userOf(client)))) failures.push(`c${client.index}: ${collection} differs from server\n  client: ${JSON.stringify(mine)}\n  server: ${JSON.stringify(live(collection, userOf(client)))}`);
    }
    const pending = await world.drive(engine.pendingCount());
    if (pending !== 0) failures.push(`c${client.index}: ${pending} ops still pending`);
    const st = engine.status();
    if (st.paused) failures.push(`c${client.index}: paused (${st.paused}, ${st.error})`);
    failures.push(...checkDurability(client, received));
  }
  for (const client of clients) {
    client.instance.engine.stop();
    await world.drive(client.instance.engine.close());
  }
  await network.close();

  return {
    seed,
    ok: failures.length === 0,
    failures,
    digest: JSON.stringify(stored.map((r) => [r.version, r.collection, r.id, r.partition, r.deletedAt, r.deleteHlc, r.lastClientId, r.fields, r.fieldHlc])),
    stats: { policy: custom ? 'custom' : policy, partitioned, clients: nClients, writes: clients.reduce((n, c) => n + c.writes.length, 0), virtualSeconds: Math.round((world.time - T0) / 1000) },
  };
}

/**
 * The latest acknowledged write of each client must have reached the server.
 * Per record, a field's value counts if the last write that touched the field was acknowledged
 * (a put touches every field; a delete touches the whole record). Uncertain writes (in flight
 * during a crash) may or may not have happened, so a field whose last write is uncertain is
 * skipped. A final acknowledged delete must have reached the server, unless the create it
 * cancels never did: compaction legitimately drops a create-then-delete the server never saw.
 */
function checkDurability(client, received) {
  const failures = [];
  const byRecord = new Map();
  for (const w of client.writes) {
    if (w.ignore || !(w.acked || w.uncertain)) continue;
    const k = `${w.collection}|${w.id}`;
    if (!byRecord.has(k)) byRecord.set(k, []);
    byRecord.get(k).push(w);
  }
  const has = (k, suffix) => received.has(`${client.clientId}|${k}|${suffix}`);
  for (const [k, writes] of byRecord) {
    const last = writes[writes.length - 1];
    if (last.kind === 'delete') {
      if (!last.acked) continue;
      // Compaction may cancel a delete only together with a local create the server never saw
      // (spec §4.2). Find the put that started this record's current life on the client: one whose
      // transaction found no local record. If there is none, the record came from the server and
      // the delete must reach it. If there is one, the delete may be cancelled only if the create
      // had no confirmed server copy and nothing written since it reached the server.
      let i = writes.length - 2;
      while (i >= 0 && !(writes[i].kind === 'put' && writes[i].view === null)) i--;
      let mayCancel = false;
      if (i >= 0) {
        const create = writes[i];
        const baseVersion = create.shadow ? create.shadow.version : null;
        const reached = writes.slice(i, writes.length - 1).some((w) => w.fields && Object.entries(w.fields).some(([f, v]) => has(k, `${f}=${JSON.stringify(v)}`)));
        mayCancel = baseVersion === null && !reached;
      }
      if (!mayCancel && !has(k, 'DELETE')) failures.push(`c${client.index}: acknowledged delete of ${k} never reached the server`);
      continue;
    }
    for (const f of FIELDS) {
      let toucher = null;
      for (const w of writes) if (w.kind !== 'patch' || f in w.fields) toucher = w;
      if (!toucher || !toucher.acked || toucher.kind === 'delete' || !(f in toucher.fields)) continue;
      if (!has(k, `${f}=${JSON.stringify(toucher.fields[f])}`)) failures.push(`c${client.index}: acknowledged ${k}.${f}=${toucher.fields[f]} never reached the server`);
    }
  }
  return failures;
}
