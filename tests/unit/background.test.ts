/** Background script with both `chrome` and `browser` defined, as in Firefox. */

test('registers each listener once and keeps session pauses for content scripts', async () => {
  type Listener = (...args: unknown[]) => unknown;

  const added: Record<string, Listener[]> = {};
  const event = (name: string) => ({
    addListener: (listener: Listener) => {
      added[name] = [...(added[name] ?? []), listener];
    },
  });
  const session: Record<string, unknown> = {};
  const setAccessLevel = jest.fn(async () => undefined);
  const executeScript = jest.fn(async () => []);
  const api = {
    runtime: { onInstalled: event('installed'), onMessage: event('message') },
    tabs: {
      onUpdated: event('updated'),
      onRemoved: event('removed'),
      query: async () => [{ id: 1 }],
    },
    commands: { onCommand: event('command') },
    scripting: { executeScript },
    storage: {
      session: {
        setAccessLevel,
        get: async () => ({ ...session }),
        set: async (values: Record<string, unknown>) => Object.assign(session, values),
      },
    },
  };

  Object.assign(globalThis, { chrome: api, browser: api });
  await jest.isolateModulesAsync(async () => {
    await import('../../src/background/index');
  });

  expect(added.message).toHaveLength(1);
  expect(added.installed).toHaveLength(1);
  expect(setAccessLevel).toHaveBeenCalledWith({
    accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS',
  });

  added.installed[0]({ reason: 'update' });
  await new Promise((r) => setTimeout(r, 5));
  expect(executeScript).toHaveBeenCalledTimes(1);

  const ask = (message: unknown): Promise<unknown> =>
    new Promise((resolve) => {
      added.message[0](message, { tab: { id: 1 } }, resolve);
    });

  expect(await ask({ action: 'getSitePaused', domain: 'shop.com' })).toEqual({ paused: false });
  await ask({ action: 'setSitePaused', domain: 'shop.com', paused: true });
  expect(await ask({ action: 'getSitePaused', domain: 'shop.com' })).toEqual({ paused: true });
  await ask({ action: 'setSitePaused', domain: 'shop.com', paused: false });
  expect(session).toEqual({ pausedSites: {} });
});
