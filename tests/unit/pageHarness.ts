/// <reference types="node" />

/**
 * popup.js and options.js, run against their real HTML with a fake extension
 * API. They are classic scripts, so ui-common.js is prepended to share scope.
 * One page per test file: a page's document listeners outlive its markup.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export type Store = Record<string, unknown>;

const root = join(__dirname, '..', '..');
const read = (file: string): string => readFileSync(join(root, file), 'utf8');
export const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 20));
export const byId = (id: string): HTMLElement => document.getElementById(id)!;

export async function click(id: string): Promise<void> {
  byId(id).click();
  await settle();
}

/**
 * Open a page. `answer` plays the content script; leave it out for a tab
 * that has none.
 */
export async function openPage(
  page: 'popup' | 'options',
  sync: Store,
  answer?: (message: Store) => unknown,
  url = 'https://smile.shop.com/item',
): Promise<jest.Mock> {
  const sendMessage = jest.fn(async (_tabId: number, message: Store) => {
    if (!answer) {
      throw new Error('Could not establish connection');
    }

    return answer(message);
  });
  const area = (store: Store) => ({
    get: async () => ({ ...store }),
    set: async (values: Store) => Object.assign(store, values),
    remove: async (keys: string[]) => {
      for (const key of keys) {
        delete store[key];
      }
    },
  });
  const browser = {
    runtime: { getManifest: () => ({ name: 'Price Fixer', version: '0.0.0' }) },
    tabs: { query: async () => [{ id: 1, url }], sendMessage },
    storage: { sync: area(sync), local: area({}), onChanged: { addListener: () => undefined } },
  };

  document.body.innerHTML = /<body[^>]*>([\s\S]*)<\/body>/.exec(read(`${page}.html`))![1];
  const controller = page === 'popup' ? 'PopupController' : 'OptionsController';

  new Function('browser', `${read('ui-common.js')}\n${read(`${page}.js`)}\nnew ${controller}();`)(
    browser,
  );
  await settle();

  return sendMessage;
}
