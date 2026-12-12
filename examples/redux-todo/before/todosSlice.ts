import { createEntityAdapter, createSlice, nanoid, type PayloadAction } from '@reduxjs/toolkit';
import type { RootState } from './store.js';

export interface Todo {
  id: string;
  title: string;
  done: boolean;
}

const adapter = createEntityAdapter<Todo>();

const todosSlice = createSlice({
  name: 'todos',
  initialState: adapter.getInitialState(),
  reducers: {
    added: {
      prepare: (title: string) => ({ payload: { id: nanoid(), title, done: false } }),
      reducer: (state, action: PayloadAction<Todo>) => adapter.addOne(state, action.payload),
    },
    toggled: (state, { payload }: PayloadAction<Todo>) => adapter.updateOne(state, { id: payload.id, changes: { done: !payload.done } }),
    removed: (state, { payload }: PayloadAction<string>) => adapter.removeOne(state, payload),
  },
});

export const { added, toggled, removed } = todosSlice.actions;
export const { selectAll: selectTodos } = adapter.getSelectors((state: RootState) => state.todos);
export default todosSlice.reducer;
