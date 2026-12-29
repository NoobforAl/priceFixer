/**
 * State that outlives one scan: restoring after the site changed the page
 * itself, settings changed elsewhere, late card forms, and teardown.
 */
import { PriceFixerContent } from '../../src/content/priceFixerContent';

type Listener = (...args: never[]) => unknown;
type Changes = Record<string, { newValue?: unknown }>;

const tick = (ms = 10): Promise<void> => new Promise((r) => setTimeout(r, ms));
const domain = window.location.hostname.replace(/^www\./, '');
const instances: PriceFixerContent[] = [];

async function boot(html: string): Promise<PriceFixerContent> {
  document.body.innerHTML = html;
  const instance = new PriceFixerContent();

  instances.push(instance);
  await tick();

  return instance;
}

/** An event with addListener / removeListener, like chrome.runtime.onMessage. */
function fakeEvent() {
  const listeners = new Set<Listener>();

  return {
    listeners,
    addListener: (listener: Listener) => listeners.add(listener),
    removeListener: (listener: Listener) => listeners.delete(listener),
  };
}

/** Install a `chrome` whose sync storage starts with `sync`. */
function fakeChrome(sync: Record<string, unknown> = {}, session?: unknown) {
  const local: Record<string, unknown> = {};
  const onChanged = fakeEvent();
  const onMessage = fakeEvent();
  const sendMessage = jest.fn(async (_message: unknown): Promise<unknown> => undefined);
  const area = (store: Record<string, unknown>) => ({
    get: async () => {
      await tick(1);

      return structuredClone(store);
    },
    set: async (values: Record<string, unknown>) => {
      await tick(1);
      Object.assign(store, structuredClone(values));
    },
  });

  (globalThis as { chrome?: unknown }).chrome = {
    storage: { sync: area(sync), local: area(local), session, onChanged },
    runtime: { onMessage, sendMessage },
  };

  return {
    local,
    onChanged,
    onMessage,
    sendMessage,
    change: (changes: Changes) => {
      for (const listener of onChanged.listeners) {
        (listener as (changes: Changes, area: string) => void)(changes, 'sync');
      }
    },
  };
}

beforeAll(() => {
  // jsdom has no structuredClone
  globalThis.structuredClone ??= ((value: unknown) =>
    JSON.parse(JSON.stringify(value))) as typeof structuredClone;
});

afterEach(() => {
  for (const instance of instances.splice(0)) {
    instance.destroy();
  }

  document.body.innerHTML = '';
  delete (globalThis as { chrome?: unknown }).chrome;
});

describe('restore after the site changed the page', () => {
  test('a price the site replaced is not brought back next to the new one', async () => {
    const instance = await boot('<p>$5.99</p>');
    const p = document.querySelector('p')!;

    p.textContent = '$7.99';
    await tick();
    expect(p.textContent).toBe('$8');

    instance.restoreOriginal();
    expect(p.innerHTML).toBe('$7.99');
  });

  test('replace mode: a text node the site rewrote keeps the site value', async () => {
    fakeChrome({ displayMode: 'replace' });
    const instance = await boot('<p>$5.99</p><b>$1.99</b>');
    const text = document.querySelector('p')!.firstChild as Text;
    const other = document.querySelector('b')!.firstChild as Text;

    expect(text.data).toBe('$6');
    text.data = '$7.99';
    other.data = '$3.00';
    await tick();
    expect(text.data).toBe('$8');

    instance.restoreOriginal();
    expect(text.data).toBe('$7.99');
    expect(other.data).toBe('$3.00');
  });

  test('the original goes back in place when the site appended a sibling', async () => {
    const instance = await boot('<p>$5.99</p>');

    document.querySelector('p')!.append(document.createElement('i'));
    await tick();
    instance.restoreOriginal();
    expect(document.body.innerHTML).toBe('<p>$5.99<i></i></p>');
  });

  test('a split price the site re-rendered is rounded again', async () => {
    const split = (whole: string): string => `<span>$</span><span>${whole}.</span><sup>99</sup>`;
    const instance = await boot(`<div class="price">${split('5')}</div>`);
    const price = document.querySelector('.price')!;

    expect(price.textContent).toBe('$6');
    price.innerHTML = split('7');
    await tick();
    expect(price.textContent).toBe('$8');

    instance.restoreOriginal();
    expect(document.body.innerHTML).toBe(`<div class="price">${split('7')}</div>`);
  });
});

describe('settings changed elsewhere', () => {
  test('a new rounding step applies to the open page', async () => {
    const chromeApi = fakeChrome();

    await boot('<p>$12.00</p>');
    expect(document.querySelector('p')!.textContent).toBe('$12.00');
    chromeApi.change({ roundingStep: { newValue: 5 } });
    expect(document.querySelector('p')!.textContent).toBe('$15');
  });

  test('a split price is rounded again on every rescan', async () => {
    const chromeApi = fakeChrome();

    await boot('<div><span>$</span><span>7.</span><sup>99</sup></div>');
    const price = document.querySelector('div')!;

    expect(price.textContent).toBe('$8');
    chromeApi.change({ roundingStep: { newValue: 5 } });
    expect(price.textContent).toBe('$10');
    chromeApi.change({ roundingStep: {} });
    expect(price.textContent).toBe('$8');
  });

  test('a site override survives other changes, and stops applying once removed', async () => {
    const chromeApi = fakeChrome({
      roundingStep: 5,
      siteSettings: { [domain]: { enabled: true, roundingStep: 10 } },
    });

    await boot('<p>$12.00</p>');
    const p = document.querySelector('p')!;

    expect(p.textContent).toBe('$20');
    chromeApi.change({ roundingStep: { newValue: 7 } });
    expect(p.textContent).toBe('$20');
    chromeApi.change({ siteSettings: { newValue: {} } });
    expect(p.textContent).toBe('$14');
  });

  test('resetting the settings returns to highlight mode', async () => {
    const chromeApi = fakeChrome({ displayMode: 'replace' });

    await boot('<p>$5.99</p>');
    expect(document.querySelector('.pf-highlight')).toBeNull();
    chromeApi.change({ displayMode: {} });
    expect(document.querySelector('.pf-highlight')).not.toBeNull();
  });
});

describe('payment guard', () => {
  test('a card form added right after another check is still noticed', async () => {
    await boot('<p>$5.99</p>');
    const field = document.createElement('input');

    field.setAttribute('autocomplete', 'cc-number');
    document.body.append(field);
    await tick(1200);
    expect(document.querySelector('p')!.textContent).toBe('$5.99');
  });
});

describe('session pause', () => {
  test('is read through the background when storage.session is off limits', async () => {
    const denied = { get: () => Promise.reject(new Error('Access to storage is not allowed')) };
    const { sendMessage } = fakeChrome({}, denied);

    sendMessage.mockResolvedValue({ paused: true });
    await boot('<p>$5.99</p>');
    expect(document.querySelector('p')!.textContent).toBe('$5.99');
    expect(sendMessage).toHaveBeenCalledWith({ action: 'getSitePaused', domain });
  });
});

describe('statistics', () => {
  test('batches saved at the same time are all counted', async () => {
    const { local } = fakeChrome();

    await boot('<p>$5.99</p>');
    for (let i = 0; i < 3; i++) {
      const p = document.createElement('p');

      p.textContent = '$1.99';
      document.body.append(p);
      await Promise.resolve();
    }

    await tick(300);
    expect(local.stats).toMatchObject({ totalPricesRounded: 4 });
  });
});

describe('destroy', () => {
  test('stops listening, so a successor is the only one to answer', async () => {
    const { onChanged, onMessage } = fakeChrome();
    const instance = await boot('<p>$5.99</p>');

    expect([onChanged.listeners.size, onMessage.listeners.size]).toEqual([1, 1]);
    instance.destroy();
    expect([onChanged.listeners.size, onMessage.listeners.size]).toEqual([0, 0]);
  });
});
