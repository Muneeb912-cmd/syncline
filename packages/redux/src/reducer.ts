// The reducer. Pure, no Immer, and it keeps every reference that did not change, so selectors and
// components only react to real changes.
//
// Writes show at once. While a write is being stored, `base` holds the last stored copy of each
// record it touches, and the record in `collections` is that copy with the open writes replayed on
// top. Changes from elsewhere update the base. If the write fails, dropping it restores whatever
// is right by then, not what was there before.

import { jsonEqual, type ConflictRow, type SyncRecord, type SyncStatus, type Write } from '@syncline/core';
import type { AnyAction, ChangedAction, ConflictAction, HydratedAction, SettledAction, StatusAction, WriteAction } from './actions.js';

/** The same shape as RTK's createEntityAdapter state. */
export interface EntityState<T = SyncRecord> {
  ids: string[];
  entities: { [id: string]: T };
}

export interface SynclineState {
  /** True once the records on the device are loaded into the store. */
  hydrated: boolean;
  status: SyncStatus;
  /** Conflicts waiting for the app (`manual` policy). */
  conflicts: ConflictRow[];
  collections: { [name: string]: EntityState };
  /** Writes shown but not stored yet. */
  open: { requestId: string; writes: Write[] }[];
  /** The stored copy of each record that `open` touches. null: it does not exist. */
  base: { [collection: string]: { [id: string]: SyncRecord | null } };
}

export type Compare = (a: SyncRecord, b: SyncRecord) => number;

const own = <T>(object: { [key: string]: T } | undefined, key: string): T | undefined =>
  object !== undefined && Object.prototype.hasOwnProperty.call(object, key) ? object[key] : undefined;

const byId: Compare = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Set records (null: remove). Keeps `ids` sorted and returns the same object if nothing changed. */
export function setRecords(state: EntityState, next: Map<string, SyncRecord | null>, compare?: Compare): EntityState {
  let entities: EntityState['entities'] | null = null;
  const moved = new Set<string>();
  for (const [id, record] of next) {
    const old = own(state.entities, id);
    // "__proto__" cannot be a key of a plain object.
    if (id === '__proto__' || (record === null ? old === undefined : old !== undefined && jsonEqual(old, record))) continue;
    entities = entities ?? { ...state.entities };
    if (record === null) delete entities[id];
    else entities[id] = record;
    // With the default order, by id, changing a record does not move it.
    if (record === null || old === undefined || compare) moved.add(id);
  }
  if (!entities) return state;
  if (moved.size === 0) return { ids: state.ids, entities };

  const all = entities;
  const order: Compare = compare ? (a, b) => compare(a, b) || byId(a, b) : byId;
  const at = (ids: string[], i: number) => all[ids[i] as string] as SyncRecord;
  const stay = state.ids.filter((id) => !moved.has(id));
  const placed = Array.from(moved).filter((id) => own(all, id) !== undefined);
  placed.sort((a, b) => order(all[a] as SyncRecord, all[b] as SyncRecord));
  const ids: string[] = [];
  let i = 0;
  let j = 0;
  while (i < stay.length || j < placed.length) {
    const takeStay = j >= placed.length || (i < stay.length && order(at(stay, i), at(placed, j)) <= 0);
    ids.push((takeStay ? stay[i++] : placed[j++]) as string);
  }
  return { ids: jsonEqual(ids, state.ids) ? state.ids : ids, entities };
}

function target(w: Write): string {
  return w.kind === 'put' ? (w.record.id as string) : w.id;
}

function replay(record: SyncRecord | null, w: Write): SyncRecord | null {
  if (w.kind === 'delete') return null;
  if (w.kind === 'put') return w.record as SyncRecord;
  return record ? { ...record, ...w.fields, id: record.id } : null;
}

export function createReducer(name: string, initial: SynclineState, compare: { [collection: string]: Compare }) {
  function setCollection(state: SynclineState, collection: string, next: Map<string, SyncRecord | null>): SynclineState {
    const old = state.collections[collection] as EntityState;
    const updated = setRecords(old, next, own(compare, collection));
    return updated === old ? state : { ...state, collections: { ...state.collections, [collection]: updated } };
  }

  /** Show these records as their base with the open writes on top, and drop bases no longer needed. */
  function rebase(state: SynclineState, touched: Map<string, Set<string>>): SynclineState {
    let out = state;
    const base = { ...state.base };
    for (const [collection, ids] of touched) {
      const next = new Map<string, SyncRecord | null>();
      const bases = { ...base[collection] };
      for (const id of ids) {
        let record = own(bases, id) ?? null;
        let open = false;
        for (const { writes } of state.open) {
          for (const w of writes) {
            if (w.collection !== collection || target(w) !== id) continue;
            record = replay(record, w);
            open = true;
          }
        }
        next.set(id, record);
        if (!open) delete bases[id];
      }
      if (Object.keys(bases).length) base[collection] = bases;
      else delete base[collection];
      out = setCollection(out, collection, next);
    }
    return { ...out, base };
  }

  /** The records these writes touch, in collections this reducer holds. */
  function touchedBy(state: SynclineState, writes: Write[]): Map<string, Set<string>> {
    const touched = new Map<string, Set<string>>();
    for (const w of writes) {
      if (!own(state.collections, w.collection)) continue;
      const ids = touched.get(w.collection);
      if (ids) ids.add(target(w));
      else touched.set(w.collection, new Set([target(w)]));
    }
    return touched;
  }

  function write(state: SynclineState, { payload, meta }: WriteAction): SynclineState {
    if (!meta.optimistic || meta.requestId === undefined) return state;
    const touched = touchedBy(state, payload.writes);
    if (touched.size === 0) return state;
    const base = { ...state.base };
    for (const [collection, ids] of touched) {
      const bases = { ...base[collection] };
      for (const id of ids) if (own(bases, id) === undefined) bases[id] = own((state.collections[collection] as EntityState).entities, id) ?? null;
      base[collection] = bases;
    }
    return rebase({ ...state, base, open: state.open.concat({ requestId: meta.requestId, writes: payload.writes }) }, touched);
  }

  function changed(state: SynclineState, { collection, upserted, removed }: ChangedAction['payload']): SynclineState {
    if (!own(state.collections, collection)) return state;
    const next = new Map<string, SyncRecord | null>();
    for (const id of removed) next.set(id, null);
    for (const r of upserted) next.set(r.id, r);
    const held = own(state.base, collection);
    if (!held) return setCollection(state, collection, next);

    const bases = { ...held };
    const touched = new Set<string>();
    for (const [id, record] of next) {
      if (own(bases, id) === undefined) continue;
      bases[id] = record;
      touched.add(id);
      next.delete(id);
    }
    return rebase(setCollection({ ...state, base: { ...state.base, [collection]: bases } }, collection, next), new Map([[collection, touched]]));
  }

  return function reducer(state: SynclineState = initial, action: AnyAction): SynclineState {
    const meta = action.meta as { syncline?: string } | undefined;
    if (!meta || meta.syncline !== name) return state;
    switch (action.type.slice(name.length + 1)) {
      case 'write':
        return write(state, action as WriteAction);
      case 'changed':
        return changed(state, (action as ChangedAction).payload);
      case 'settled': {
        const { requestId } = (action as SettledAction).payload;
        const done = state.open.find((o) => o.requestId === requestId);
        return done ? rebase({ ...state, open: state.open.filter((o) => o !== done) }, touchedBy(state, done.writes)) : state;
      }
      case 'status': {
        const status = (action as StatusAction).payload;
        return jsonEqual(status, state.status) ? state : { ...state, status };
      }
      case 'hydrated':
        return { ...state, hydrated: true, conflicts: (action as HydratedAction).payload.conflicts };
      case 'conflict': {
        const row = (action as ConflictAction).payload;
        return { ...state, conflicts: state.conflicts.filter((c) => c.id !== row.id).concat(row) };
      }
      case 'conflictDismissed':
        return { ...state, conflicts: state.conflicts.filter((c) => c.id !== (action.payload as { id: string }).id) };
      case 'wiped':
        return { ...state, conflicts: [] };
      default:
        return state;
    }
  };
}
