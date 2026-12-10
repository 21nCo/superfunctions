import type { Page } from 'playwright';

interface ProtocolMessage {
  sessionId?: string;
  id?: number;
  method?: string;
  params?: unknown;
  error?: unknown;
}

export type PlaywrightProtocolListener = (direction: 'send' | 'receive', message: ProtocolMessage) => void;
interface ChromiumConnection {
  _protocolLogger: PlaywrightProtocolListener;
}

interface InProcessPage {
  _connection?: {
    toImpl?: (page: Page) => {
      delegate?: {
        _mainFrameSession?: { _client?: { _sessionId?: string; _connection?: ChromiumConnection } };
      };
    };
  };
}

const connections = new WeakMap<ChromiumConnection, {
  listeners: Set<PlaywrightProtocolListener>;
  restore(): void;
}>();

export function observePlaywrightChromium(page: Page, listener: PlaywrightProtocolListener) {
  // BrowserRunner launches Chromium in-process. Playwright's public CDP API
  // opens another session and cannot observe the sessions it already uses.
  // Keep the version-sensitive access here and fail explicitly if it changes.
  const internalPage = page as Page & InProcessPage;
  const client = internalPage._connection?.toImpl?.(page)?.delegate?._mainFrameSession?._client;
  const connection = client?._connection;
  if (!client?._sessionId || typeof connection?._protocolLogger !== 'function') {
    throw new Error('Playwright Chromium protocol is unavailable for network capture');
  }

  let subscription = connections.get(connection);
  if (!subscription) {
    const previous = connection._protocolLogger;
    const listeners = new Set<PlaywrightProtocolListener>();
    const observe: PlaywrightProtocolListener = (direction, message) => {
      previous.call(connection, direction, message);
      for (const observer of listeners) observer(direction, message);
    };
    subscription = {
      listeners,
      restore() {
        if (connection._protocolLogger === observe) connection._protocolLogger = previous;
        connections.delete(connection);
      },
    };
    connection._protocolLogger = observe;
    connections.set(connection, subscription);
  }

  const { listeners, restore } = subscription;
  listeners.add(listener);
  return {
    pageSessionId: client._sessionId,
    dispose() {
      if (listeners.delete(listener) && listeners.size === 0) restore();
    },
  };
}
