import { configureStore } from '@reduxjs/toolkit';
import { sync } from './sync.js';

export const store = configureStore({
  reducer: { syncline: sync.reducer },
  middleware: (getDefaultMiddleware) => getDefaultMiddleware().prepend(sync.middleware),
});

void sync.start(store);

export type RootState = ReturnType<typeof store.getState>;
export type AppDispatch = typeof store.dispatch;
