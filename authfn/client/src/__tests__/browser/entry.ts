import {
  createAuthFnClient,
  createBrowserHandoff,
  createIndexedDbHandoffStore,
  createIndexedDbSessionHintStore,
  createRestorableSession,
  type AuthFnBrowserHandoffEvent,
  type AuthFnRestorableSession,
  type AuthFnRestorableSessionState
} from '../../index.js';

/** Bundled into the Chromium contract test page as `window.authfnTest`. */
const events: AuthFnBrowserHandoffEvent[] = [];
const client = createAuthFnClient({ baseUrl: '/auth' });

/** The page's IndexedDB store; without IndexedDB it is `atomic: false`. */
const store = (input: { atomic?: boolean } = {}) =>
  createIndexedDbHandoffStore(input.atomic === false ? { indexedDB: null } : {});

function make(input: { atomic?: boolean } = {}) {
  return createBrowserHandoff({
    store: store(input),
    allowedOrigins: ['https://app.example.com'],
    exchange: client.exchangeSocialHandoff,
    onEvent: (event) => events.push(event)
  });
}

/** The page's restorable session over the origin's IndexedDB, and every state it reported. */
const sessionStates: string[] = [];
let restorable: AuthFnRestorableSession | null = null;

function label(state: AuthFnRestorableSessionState): string {
  if (state.status === 'authenticated') {
    return `authenticated:${state.session.actorId}`;
  }
  if (state.status === 'tentative') {
    return `tentative:${state.hint.actorId}`;
  }
  if (state.status === 'unverified') {
    return `unverified:${state.transient ? 'transient' : 'error'}:${state.hint?.actorId ?? 'none'}`;
  }
  return state.status === 'signed-out' ? `signed-out:${state.cause}` : state.status;
}

function makeSession(authority = `${location.origin}/auth`): AuthFnRestorableSession {
  restorable?.dispose();
  restorable = createRestorableSession({
    authority,
    store: createIndexedDbSessionHintStore(),
    fetchSession: ({ signal }) => client.getSession({ signal })
  });
  restorable.subscribe((state) => sessionStates.push(label(state)));
  return restorable;
}

/** Two sessions of one page over one store instance, as two parts of an app may share it. */
function makeSharedSessions(authority = `${location.origin}/auth`): AuthFnRestorableSession[] {
  const shared = createIndexedDbSessionHintStore();
  return [0, 1].map(() => createRestorableSession({
    authority,
    store: shared,
    fetchSession: ({ signal }) => client.getSession({ signal })
  }));
}

(globalThis as unknown as { authfnTest: unknown }).authfnTest = {
  client,
  events,
  make,
  store,
  label,
  makeSession,
  makeSharedSessions,
  session: () => restorable,
  createRestorableSession,
  sessionStates,
  sessionStore: () => createIndexedDbSessionHintStore()
};
