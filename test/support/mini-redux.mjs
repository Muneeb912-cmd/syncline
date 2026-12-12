// The few lines of Redux the binding relies on, so its tests run without Redux installed.
// compat/redux/ runs against the real thing.
export function createStore(reducers, middleware = []) {
  const combine = (state = {}, action) => {
    let changed = false;
    const next = {};
    for (const [k, r] of Object.entries(reducers)) {
      next[k] = r(state[k], action);
      changed ||= next[k] !== state[k];
    }
    return changed ? next : state;
  };
  let state = combine(undefined, { type: '@@INIT' });
  const listeners = new Set();
  const log = [];
  const base = (action) => {
    if (JSON.stringify(JSON.parse(JSON.stringify(action))) !== JSON.stringify(action)) throw new Error(`not serializable: ${action.type}`);
    log.push(action);
    state = combine(state, action);
    for (const l of listeners) l();
    return action;
  };
  const store = { getState: () => state, dispatch: (a) => dispatch(a), subscribe: (l) => (listeners.add(l), () => listeners.delete(l)), log };
  const dispatch = middleware.map((m) => m({ getState: store.getState, dispatch: store.dispatch })).reduceRight((next, m) => m(next), base);
  return store;
}
