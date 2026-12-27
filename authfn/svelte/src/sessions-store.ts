import {
  createAuthFnSessionsScreen,
  type AuthFnSessionsClient,
  type AuthFnSessionsScreen,
  type AuthFnSessionsScreenOptions,
  type AuthFnSessionsScreenState
} from '@authfn/client';
import { readable, type Readable } from 'svelte/store';

export interface AuthFnSessionsStore
  extends Readable<AuthFnSessionsScreenState>,
    Pick<AuthFnSessionsScreen, 'refresh' | 'requestRevoke' | 'cancelRevoke' | 'confirmRevoke'> {}

/** Svelte store over the sessions and devices screen logic; loads the list right away. */
export function createAuthFnSessionsStore(
  client: AuthFnSessionsClient,
  options?: AuthFnSessionsScreenOptions
): AuthFnSessionsStore {
  const screen = createAuthFnSessionsScreen(client, options);
  const { subscribe } = readable(screen.getState(), (set) => {
    set(screen.getState());
    return screen.subscribe(set);
  });

  void screen.refresh();

  return {
    subscribe,
    refresh: screen.refresh,
    requestRevoke: screen.requestRevoke,
    cancelRevoke: screen.cancelRevoke,
    confirmRevoke: screen.confirmRevoke
  };
}
