/**
 * Shared helpers for the extension's plain-script pages (popup.html and
 * options.html). Loaded as globals via <script src="ui-common.js">.
 */

/**
 * A preference as stored in `storage.sync.theme`.
 * @typedef {'system' | 'light' | 'dark'} ThemePreference
 */

/**
 * A theme as shown on the page.
 * @typedef {'light' | 'dark'} Theme
 */

/**
 * Detail of the `pf-theme` event sent whenever the theme is applied.
 * @typedef {{ pref: ThemePreference, effective: Theme }} ThemeDetail
 */

/**
 * The user's own rules, as stored in `storage.sync.customRules`.
 * @typedef {object} CustomRules
 * @property {Record<string, string[]>} excludeSelectors selectors by domain ("*" = every site)
 * @property {string[]} excludePatterns regex sources; matching text is skipped
 * @property {string[]} extraPatterns regex sources with an `(?<amount>…)` group
 */

/**
 * Lifetime totals, as stored in `storage.local.stats`.
 * @typedef {{ totalPricesRounded?: number, totalHiddenAmount?: number }} Stats
 */

// Firefox exposes a promise-based `browser` namespace; Chrome uses callbacks
// on `chrome.tabs.sendMessage` (and rejects a function in the options slot).
const isPromiseApi = typeof browser !== 'undefined' && Boolean(browser.runtime);
const api = isPromiseApi ? browser : chrome;

/**
 * The page's element with this id. Throws when it is missing or of another
 * type, which means the page and its script are out of step.
 *
 * @template {HTMLElement} [T=HTMLElement]
 * @param {string} id
 * @param {new () => T} [type] expected class, e.g. `HTMLInputElement`
 * @returns {T}
 */
// biome-ignore lint/correctness/noUnusedVariables: used by popup.js and options.js
function byId(id, type) {
  const el = document.getElementById(id);

  if (!(el instanceof (type ?? HTMLElement))) {
    throw new Error(`#${id} is missing or not the expected element`);
  }

  return /** @type {T} */ (el);
}

/**
 * The non-empty lines of a textarea's text, trimmed.
 *
 * @param {string} text
 * @returns {string[]}
 */
// biome-ignore lint/correctness/noUnusedVariables: used by popup.js and options.js
function textLines(text) {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * "https://www.Shop.com/x" or "shop.com" → "shop.com"; "" when invalid.
 *
 * @param {unknown} input
 * @returns {string}
 */
// biome-ignore lint/correctness/noUnusedVariables: used by popup.js and options.js
function normalizeDomain(input) {
  let value = String(input || '')
    .trim()
    .toLowerCase();

  if (/^[a-z]+:\/\//.test(value)) {
    try {
      value = new URL(value).hostname;
    } catch {
      return '';
    }
  }

  value = value
    .split(/[/?#:]/)[0]
    .replace(/^www\./, '')
    .replace(/\.+$/, '');

  return /^[a-z0-9.-]+$/.test(value) ? value : '';
}

// storage.sync.theme is 'system' (default), 'light' or 'dark'. The last
// value is mirrored in localStorage so the page opens in the right theme
// before storage answers.

const THEME_CACHE_KEY = 'pf-theme';

/**
 * Any stored value as a valid preference; anything unknown means "system".
 *
 * @param {unknown} value
 * @returns {ThemePreference}
 */
function themePreference(value) {
  return value === 'light' || value === 'dark' ? value : 'system';
}

/**
 * The theme actually shown for a preference.
 *
 * @param {unknown} pref
 * @returns {Theme}
 */
function effectiveTheme(pref) {
  if (pref === 'light' || pref === 'dark') {
    return pref;
  }

  const media = window.matchMedia?.('(prefers-color-scheme: dark)');

  return media?.matches ? 'dark' : 'light';
}

/**
 * Show a theme, remember it for the next page load and announce it with a
 * `pf-theme` event.
 *
 * @param {unknown} value
 */
function applyTheme(value) {
  const pref = themePreference(value);
  const root = document.documentElement;

  if (effectiveTheme(pref) !== effectiveTheme(root.dataset.theme)) {
    // Swap every colour at once instead of fading each control separately
    root.classList.add('theme-switching');
    requestAnimationFrame(() =>
      requestAnimationFrame(() => root.classList.remove('theme-switching')),
    );
  }

  if (pref === 'system') {
    delete root.dataset.theme;
  } else {
    root.dataset.theme = pref;
  }

  try {
    localStorage.setItem(THEME_CACHE_KEY, pref);
  } catch {
    // localStorage unavailable
  }

  document.dispatchEvent(
    new CustomEvent('pf-theme', { detail: { pref, effective: effectiveTheme(pref) } }),
  );
}

/** Show the remembered theme, then follow storage and the operating system. */
(function initTheme() {
  try {
    applyTheme(localStorage.getItem(THEME_CACHE_KEY));
  } catch {
    // localStorage unavailable
  }

  try {
    api.storage.sync.get(['theme']).then(
      (result) => applyTheme(result.theme),
      () => {},
    );
    api.storage.onChanged.addListener((changes, area) => {
      if (area === 'sync' && changes.theme) {
        applyTheme(changes.theme.newValue);
      }
    });
    window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener('change', () => {
      applyTheme(document.documentElement.dataset.theme);
    });
  } catch {
    // storage unavailable
  }
})();
