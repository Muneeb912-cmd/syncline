import { configureStore } from '@reduxjs/toolkit';
import todos from './todosSlice.js';

export const store = configureStore({
  reducer: { todos },
});

export type RootState = ReturnType<typeof store.getState>;
export type AppDispatch = typeof store.dispatch;
