/** Bootstrapping: one live instance per page, also after Back and re-injection. */

describe('content script bootstrap', () => {
  const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 10));

  /** Run content/index.ts the way the browser does each time it injects content.js. */
  async function inject(): Promise<void> {
    await jest.isolateModulesAsync(async () => {
      await import('../../src/content/index');
    });
  }

  function pageEvent(type: 'pagehide' | 'pageshow'): void {
    const event = new Event(type);

    Object.defineProperty(event, 'persisted', { value: true });
    window.dispatchEvent(event);
  }

  test('injecting twice leaves one instance, and Back brings it back to life', async () => {
    let live = 0;
    const event = { addListener: () => live++, removeListener: () => live-- };

    (globalThis as { chrome?: unknown }).chrome = {
      storage: {
        sync: { get: async () => ({}), set: async () => undefined },
        local: { get: async () => ({}), set: async () => undefined },
        onChanged: { addListener: () => undefined, removeListener: () => undefined },
      },
      runtime: { onMessage: event },
    };
    document.body.innerHTML = '<p>$5.99</p>';
    const p = document.querySelector('p')!;

    await inject();
    await tick();
    await inject();
    await tick();
    expect(p.textContent).toBe('$6');
    expect(live).toBe(1);

    pageEvent('pagehide');
    expect(p.textContent).toBe('$5.99');
    expect(live).toBe(0);

    pageEvent('pageshow');
    await tick();
    expect(p.textContent).toBe('$6');
    expect(live).toBe(1);
    pageEvent('pagehide');
  });
});
