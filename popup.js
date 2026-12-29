/**
 * Popup script for Price Fixer extension.
 * `api`, `isPromiseApi`, `byId` and the other helpers come from ui-common.js.
 */

/**
 * One rounded price, as listed under "Changes".
 * @typedef {{ original: string, rounded: string, difference: string }} PriceChange
 */

/**
 * State of the tab, as answered by the content script
 * (`PriceFixerContent.status()`).
 * @typedef {object} TabStatus
 * @property {boolean} enabled every switch allows changes on this page
 * @property {boolean} globalEnabled
 * @property {boolean} siteEnabled
 * @property {boolean} sitePaused originals are shown until the user rescans
 * @property {boolean} siteBlocked
 * @property {string[]} blockedSites
 * @property {boolean} pauseOnPayment
 * @property {boolean} paymentPage
 * @property {string | null} paymentReason why the page is protected
 * @property {number} processedCount
 * @property {'highlight' | 'replace'} displayMode
 * @property {PriceChange[]} changes
 * @property {boolean} isShoppingSite
 * @property {string | null} shoppingSiteName
 * @property {string[]} ruleErrors custom rules that failed to compile
 */

/**
 * The settings the popup can change without a content script.
 * @typedef {Pick<TabStatus, 'globalEnabled' | 'pauseOnPayment' | 'displayMode'>} StoredSettings
 */

/**
 * Message to the content script; the fields depend on `action`.
 * @typedef {{ action: string, enabled?: boolean, mode?: string, domain?: string, blocked?: boolean }} TabMessage
 */

class PopupController {
  constructor() {
    /** @type {chrome.tabs.Tab | null} */
    this.tab = null;

    /** @type {TabStatus | null} null while the content script cannot be reached */
    this.status = null;

    /** @type {StoredSettings} shown and toggled while `status` is null */
    this.stored = { globalEnabled: true, pauseOnPayment: true, displayMode: 'highlight' };

    /** @type {string[]} the blocklist as last rendered */
    this.blockedSites = [];
    void this.init();
  }

  /** Draw what is known at once, then fill in the tab and the totals. */
  async init() {
    this.bindEvents();
    this.renderTheme({ effective: effectiveTheme(document.documentElement.dataset.theme) });
    try {
      this.tab = await this.getCurrentTab();
      this.showUrl();
      await this.loadStatus();
    } catch {
      this.showNotice('Could not read the current tab.');
    }

    await this.loadStats();
  }

  /** Wire every control of popup.html. */
  bindEvents() {
    /** @type {(id: string, handler: () => unknown) => void} */
    const on = (id, handler) => byId(id).addEventListener('click', () => void handler());

    on('globalSwitch', () => this.setGlobalEnabled(!this.current().globalEnabled));
    on('siteSwitch', () => this.setSiteEnabled(!(this.status?.siteEnabled ?? true)));
    on('modeHighlight', () => this.setMode('highlight'));
    on('modeReplace', () => this.setMode('replace'));
    on('reprocessBtn', () => this.send({ action: 'reprocess' }));
    on('restoreBtn', () => this.send({ action: 'restore' }));
    on('clearChangesBtn', () => {
      byId('changesSection').style.display = 'none';
    });
    on('noticeAction', () => this.enableOnThisSite());
    on('openOptions', () => this.openOptions());
    on('themeBtn', () => this.toggleTheme());
    document.addEventListener('pf-theme', (e) =>
      this.renderTheme(/** @type {CustomEvent<ThemeDetail>} */ (e).detail),
    );
    on('rulesToggle', () => this.toggleRules());
    on('rulesSave', () => this.saveRules());
    on('securityToggle', () => this.toggleSecurity());
    on('paymentSwitch', () => this.setPauseOnPayment(!this.current().pauseOnPayment));
    on('blockSiteBtn', () => this.toggleSiteBlocked());
    on('blockAddBtn', () => this.addBlockedFromInput());
    byId('blockInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        void this.addBlockedFromInput();
      }
    });
  }

  /** The switches in effect: the tab's, or the stored ones when it cannot be reached. */
  current() {
    return this.status ?? this.stored;
  }

  /** Read the stored switches and show them, for tabs without a content script. */
  async showStoredSettings() {
    try {
      const result = await api.storage.sync.get(['globalEnabled', 'pauseOnPayment', 'displayMode']);

      this.stored = {
        globalEnabled: result.globalEnabled !== false,
        pauseOnPayment: result.pauseOnPayment !== false,
        displayMode: result.displayMode === 'replace' ? 'replace' : 'highlight',
      };
    } catch {
      // keep the defaults
    }

    this.renderSettings(this.stored);
  }

  /**
   * Save a setting directly, because no content script could do it.
   *
   * @param {Partial<StoredSettings>} values
   */
  async saveStored(values) {
    try {
      await api.storage.sync.set(values);
    } catch {
      this.showNotice('Could not save — storage unavailable.');
    }

    await this.showStoredSettings();
  }

  /** Flip between light and dark (an explicit choice, replacing "system"). */
  async toggleTheme() {
    const current = effectiveTheme(document.documentElement.dataset.theme);
    const next = current === 'dark' ? 'light' : 'dark';

    applyTheme(next);
    try {
      await api.storage.sync.set({ theme: next });
    } catch {
      // Storage not available; the page still switched
    }
  }

  /**
   * Point the theme button at the other theme.
   *
   * @param {Pick<ThemeDetail, 'effective'>} detail
   */
  renderTheme({ effective }) {
    const dark = effective === 'dark';

    // SVG elements have no `hidden` property; toggle the attribute
    document.querySelector('#themeBtn .icon-sun')?.toggleAttribute('hidden', !dark);
    document.querySelector('#themeBtn .icon-moon')?.toggleAttribute('hidden', dark);
    const label = dark ? 'Switch to light theme' : 'Switch to dark theme';
    const button = byId('themeBtn');

    button.title = label;
    button.setAttribute('aria-label', label);
  }

  /** Full-page settings in a new tab (options_ui.open_in_tab). */
  async openOptions() {
    try {
      await api.runtime.openOptionsPage();
      window.close();
    } catch {
      this.showNotice('Could not open the settings page.');
    }
  }

  /** Open or close the "Security" panel. */
  async toggleSecurity() {
    const toggle = byId('securityToggle');
    const panel = byId('securityPanel');
    const open = panel.hidden;

    panel.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    if (open) {
      await this.loadBlockedSites();
    }
  }

  /**
   * The blocklist, from the tab or else from storage.
   *
   * @returns {Promise<string[]>}
   */
  async readBlockedSites() {
    if (this.status && Array.isArray(this.status.blockedSites)) {
      return this.status.blockedSites;
    }

    try {
      const result = await api.storage.sync.get(['blockedSites']);

      return Array.isArray(result.blockedSites) ? result.blockedSites : [];
    } catch {
      return [];
    }
  }

  /** Show the current blocklist. */
  async loadBlockedSites() {
    this.renderBlockedSites(await this.readBlockedSites());
  }

  /** @param {boolean} enabled */
  async setPauseOnPayment(enabled) {
    const response = await this.send({ action: 'setPauseOnPayment', enabled });

    if (!response) {
      await this.saveStored({ pauseOnPayment: enabled });
    }
  }

  /** Block the domain typed into the field. */
  async addBlockedFromInput() {
    const input = byId('blockInput', HTMLInputElement);
    const domain = normalizeDomain(input.value);

    if (!domain) {
      input.focus();

      return;
    }

    input.value = '';
    await this.setBlocked(domain, true);
  }

  /** Blocklist entries that cover this tab: its own domain or a parent of it. */
  blockingEntries() {
    const current = this.domain();

    return this.blockedSites.filter((d) => current === d || current.endsWith(`.${d}`));
  }

  /** Block this site, or drop every entry that blocks it. */
  async toggleSiteBlocked() {
    const entries = this.blockingEntries();

    if (entries.length === 0) {
      await this.setBlocked(this.domain(), true);

      return;
    }

    for (const entry of entries) {
      await this.setBlocked(entry, false);
    }
  }

  /**
   * Add or remove `domain` from the blocklist; the content script persists it if reachable.
   *
   * @param {string} domain
   * @param {boolean} blocked
   */
  async setBlocked(domain, blocked) {
    const response = await this.send({ action: 'setBlocked', domain, blocked });

    if (response) {
      this.renderBlockedSites(response.blockedSites || []);

      return;
    }

    // Content script unreachable: edit storage directly
    const list = (await this.readBlockedSites()).filter((d) => d !== domain);

    if (blocked) {
      list.push(domain);
    }

    try {
      await api.storage.sync.set({ blockedSites: list });
    } catch {
      // Storage not available
    }

    this.renderBlockedSites(list);
  }

  /**
   * Show the blocklist, and whether it covers this tab.
   *
   * @param {string[]} list
   */
  renderBlockedSites(list) {
    this.blockedSites = list;
    const container = byId('blockList');
    const empty = byId('blockEmpty');

    container.textContent = '';
    empty.hidden = list.length > 0;
    for (const domain of [...list].sort()) {
      const item = document.createElement('div');

      item.className = 'list-item';
      const name = document.createElement('span');

      name.className = 'domain';
      name.textContent = domain;
      const remove = document.createElement('button');

      remove.className = 'link-btn';
      remove.textContent = 'Remove';
      remove.setAttribute('aria-label', `Unblock ${domain}`);
      remove.addEventListener('click', () => this.setBlocked(domain, false));
      item.append(name, remove);
      container.appendChild(item);
    }

    const blockBtn = byId('blockSiteBtn', HTMLButtonElement);
    const isBlocked = this.blockingEntries().length > 0;

    blockBtn.textContent = isBlocked ? 'Unblock this site' : 'Block this site';
    blockBtn.disabled = !this.domain();
  }

  /**
   * This tab's domain without "www.", or "" when it has none.
   *
   * @returns {string}
   */
  domain() {
    try {
      return new URL(this.tab?.url ?? '').hostname.replace(/^www\./, '');
    } catch {
      return '';
    }
  }

  /** Open or close the "Rules" panel. */
  async toggleRules() {
    const toggle = byId('rulesToggle');
    const panel = byId('rulesPanel');
    const open = panel.hidden;

    panel.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    if (open) {
      await this.loadRules();
    }
  }

  /**
   * The stored custom rules. Rejects when storage is unavailable.
   *
   * @returns {Promise<Partial<CustomRules>>}
   */
  async readRules() {
    const result = await api.storage.sync.get(['customRules']);

    return result.customRules || {};
  }

  /** Fill the rule fields from storage. */
  async loadRules() {
    const domain = this.domain();

    byId('rulesDomain').textContent = domain || 'this site';
    byId('ruleSelectors', HTMLTextAreaElement).disabled = !domain;
    try {
      const rules = await this.readRules();
      const selectors = rules.excludeSelectors || {};

      byId('ruleSelectors', HTMLTextAreaElement).value = (selectors[domain] || []).join('\n');
      byId('ruleSelectorsAll', HTMLTextAreaElement).value = (selectors['*'] || []).join('\n');
      byId('ruleExclude', HTMLTextAreaElement).value = (rules.excludePatterns || []).join('\n');
      byId('ruleExtra', HTMLTextAreaElement).value = (rules.extraPatterns || []).join('\n');
    } catch {
      // Storage not available
    }

    this.renderRuleErrors();
  }

  /** Save the rule fields, keeping the selectors of other sites. */
  async saveRules() {
    /** @type {(id: string) => string[]} */
    const lines = (id) => textLines(byId(id, HTMLTextAreaElement).value);
    const domain = this.domain();
    /** @type {Partial<CustomRules>} */
    let rules;

    try {
      rules = await this.readRules();
    } catch {
      // Saving now would drop the other sites' selectors
      this.showNotice('Could not save the rules — storage unavailable.');

      return;
    }

    const excludeSelectors = { ...(rules.excludeSelectors || {}) };
    const siteLines = lines('ruleSelectors');

    if (domain && siteLines.length > 0) {
      excludeSelectors[domain] = siteLines;
    } else {
      delete excludeSelectors[domain];
    }

    const allLines = lines('ruleSelectorsAll');

    if (allLines.length > 0) {
      excludeSelectors['*'] = allLines;
    } else {
      delete excludeSelectors['*'];
    }

    const customRules = {
      excludeSelectors,
      excludePatterns: lines('ruleExclude'),
      extraPatterns: lines('ruleExtra'),
    };

    try {
      await api.storage.sync.set({ customRules });
    } catch {
      this.showNotice('Could not save the rules — storage unavailable or full.');

      return;
    }

    // The content script re-applies on storage change; fetch its verdict
    await new Promise((r) => setTimeout(r, 250));
    await this.loadStatus();
    this.renderRuleErrors();
  }

  /** List the rules the content script could not compile. */
  renderRuleErrors() {
    const errors = this.status?.ruleErrors || [];

    byId('rulesErrors').textContent =
      errors.length > 0 ? `Ignored (invalid):\n${errors.join('\n')}` : '';
  }

  /** @returns {Promise<chrome.tabs.Tab>} */
  async getCurrentTab() {
    const tabs = await api.tabs.query({ active: true, currentWindow: true });

    if (!tabs?.[0]) {
      throw new Error('No active tab');
    }

    return tabs[0];
  }

  /**
   * Promise-based tabs.sendMessage for both browsers.
   *
   * @param {number} tabId
   * @param {TabMessage} message
   * @returns {Promise<TabStatus>}
   */
  sendMessageToTab(tabId, message) {
    if (isPromiseApi) {
      return api.tabs.sendMessage(tabId, message);
    }

    return new Promise((resolve, reject) => {
      chrome.tabs.sendMessage(tabId, message, (response) => {
        if (chrome.runtime.lastError) {
          reject(chrome.runtime.lastError);
        } else {
          resolve(response);
        }
      });
    });
  }

  /**
   * Send an action to the content script and refresh the UI from its reply.
   *
   * @param {TabMessage} message
   * @returns {Promise<TabStatus | null>} null when the content script cannot be reached
   */
  async send(message) {
    if (!this.tab?.id) {
      return null;
    }

    this.setLoading(true);
    try {
      const response = await this.sendMessageToTab(this.tab.id, message);

      if (response && typeof response.enabled === 'boolean') {
        this.status = response;
        this.render();
      }

      return response;
    } catch {
      await this.showUnreachable();

      return null;
    } finally {
      this.setLoading(false);
    }
  }

  /** Ask the content script for its state and draw it. */
  async loadStatus() {
    await this.send({ action: 'getStatus' });
  }

  /** Show the lifetime totals. */
  async loadStats() {
    try {
      const result = await api.storage.local.get(['stats']);
      /** @type {Stats} */
      const stats = result.stats || {};

      byId('totalRounded').textContent = String(stats.totalPricesRounded || 0);
      byId('hiddenAmount').textContent = (stats.totalHiddenAmount || 0).toFixed(2);
    } catch {
      // Stats not available
    }
  }

  /** @param {boolean} enabled */
  async setGlobalEnabled(enabled) {
    const response = await this.send({ action: 'setGlobalEnabled', enabled });

    if (!response) {
      // Content script unreachable: still persist so other tabs pick it up
      await this.saveStored({ globalEnabled: enabled });
    }
  }

  /** @param {boolean} enabled */
  setSiteEnabled(enabled) {
    return this.send({ action: 'setSiteEnabled', enabled });
  }

  /** @param {'highlight' | 'replace'} mode */
  async setMode(mode) {
    const response = await this.send({ action: 'setMode', mode });

    if (!response) {
      await this.saveStored({ displayMode: mode });
    }
  }

  /**
   * Firefox MV3 does not grant host permissions until the user allows them,
   * and a tab open before install has no content script. Ask for the
   * permission for this origin and inject the script.
   */
  async enableOnThisSite() {
    if (!this.tab?.url || !this.tab.id) {
      return;
    }

    /** @type {string} */
    let origin;

    try {
      origin = `${new URL(this.tab.url).origin}/*`;
    } catch {
      return;
    }

    try {
      if (api.permissions?.request) {
        const granted = await api.permissions.request({ origins: [origin] });

        if (!granted) {
          this.showNotice('Permission for this site was not granted.');

          return;
        }
      }

      await api.scripting.executeScript({ target: { tabId: this.tab.id }, files: ['content.js'] });
      await new Promise((r) => setTimeout(r, 150));
      this.hideNotice();
      await this.loadStatus();
    } catch {
      this.showNotice('Could not activate on this page. Reload the page and try again.');
    }
  }

  /** Show the tab's domain in the header. */
  showUrl() {
    const label = byId('currentUrl').firstChild;
    let host = 'Unknown site';

    try {
      host = new URL(this.tab?.url ?? '').hostname.replace(/^www\./, '');
    } catch {
      // chrome://, about:, file: etc.
    }

    if (label) {
      label.textContent = host || 'Unknown site';
    }
  }

  /** No content script answered: explain why, and offer to inject it where possible. */
  async showUnreachable() {
    this.status = null;
    byId('priceCount').textContent = '–';
    let text = 'Price Fixer is not active on this page.';
    let action = '';

    if (this.tab && /^https?:/.test(this.tab.url || '')) {
      text += ' It only runs on pages loaded after it was installed, or on sites you have allowed.';
      action = 'Enable on this site';
    } else {
      text += ' It works on regular http(s) web pages only.';
    }

    this.showNotice(text, action);
    await this.showStoredSettings();
  }

  /**
   * @param {string} text
   * @param {string} [actionLabel] label of the button; without it there is no button
   */
  showNotice(text, actionLabel) {
    const notice = byId('notice');
    const button = byId('noticeAction');

    byId('noticeText').textContent = text;
    button.hidden = !actionLabel;
    if (actionLabel) {
      button.textContent = actionLabel;
    }

    notice.classList.add('visible');
  }

  /** Remove the notice. */
  hideNotice() {
    byId('notice').classList.remove('visible');
  }

  /**
   * The switches that work on any tab, reachable or not.
   *
   * @param {StoredSettings} settings
   */
  renderSettings({ globalEnabled, pauseOnPayment, displayMode }) {
    this.setSwitch('globalSwitch', globalEnabled);
    byId('globalSub').textContent = globalEnabled ? 'On everywhere' : 'Off everywhere';

    const highlight = displayMode !== 'replace';

    this.setRadio('modeHighlight', highlight);
    this.setRadio('modeReplace', !highlight);
    byId('modeHint').textContent = highlight
      ? 'Highlights the real price; hover it to see the listed one.'
      : 'Silently swaps listed prices for the real ones.';

    this.setSwitch('paymentSwitch', pauseOnPayment);
  }

  /** Draw everything from `this.status`. */
  render() {
    const s = this.status;

    if (!s) {
      return;
    }

    this.hideNotice();

    this.renderSettings(s);

    this.setSwitch('siteSwitch', s.siteEnabled);
    const siteSub = byId('siteSub');

    siteSub.classList.toggle('blocked', Boolean(s.siteBlocked));
    siteSub.classList.toggle('warn', !s.siteBlocked && Boolean(s.pauseOnPayment && s.paymentPage));
    if (s.siteBlocked) {
      siteSub.textContent = 'Blocked site — never changed';
    } else if (s.pauseOnPayment && s.paymentPage) {
      siteSub.textContent = `Paused on this ${s.paymentReason || 'payment page'} for safety`;
    } else if (!s.siteEnabled) {
      siteSub.textContent = 'Disabled on this site';
    } else if (s.sitePaused) {
      siteSub.textContent = 'Showing original prices until you rescan';
    } else if (s.globalEnabled) {
      siteSub.textContent = 'Active on this site';
    } else {
      siteSub.textContent = 'Extension is off';
    }

    const badge = byId('shopBadge');

    if (s.isShoppingSite) {
      badge.textContent = s.shoppingSiteName || 'Shop';
      badge.style.display = 'inline-block';
    } else {
      badge.style.display = 'none';
    }

    byId('priceCount').textContent = String(s.processedCount || 0);

    byId('restoreBtn', HTMLButtonElement).disabled = !s.enabled || !(s.processedCount > 0);
    byId('reprocessBtn', HTMLButtonElement).disabled = Boolean(s.siteBlocked);
    this.renderChanges(s.changes || []);

    const reason = s.paymentReason || 'payment page';

    byId('paymentSub').textContent = s.paymentPage
      ? `This page looks like ${/^[aeiou]/i.test(reason) ? 'an' : 'a'} ${reason}`
      : 'Checkout, invoices, payment gateways, banks, trading and tax sites are never changed';
    if (Array.isArray(s.blockedSites)) {
      this.renderBlockedSites(s.blockedSites);
    }
  }

  /**
   * @param {string} id
   * @param {boolean} on
   */
  setSwitch(id, on) {
    const el = byId(id);

    el.classList.toggle('on', Boolean(on));
    el.setAttribute('aria-checked', on ? 'true' : 'false');
  }

  /**
   * @param {string} id
   * @param {boolean} on
   */
  setRadio(id, on) {
    const el = byId(id);

    el.classList.toggle('active', Boolean(on));
    el.setAttribute('aria-checked', on ? 'true' : 'false');
  }

  /**
   * List the rounded prices, equal ones once with their count.
   *
   * @param {PriceChange[]} changes
   */
  renderChanges(changes) {
    const section = byId('changesSection');
    const list = byId('changesList');

    list.textContent = '';

    if (changes.length === 0) {
      section.style.display = 'none';

      return;
    }

    section.style.display = 'block';

    // Collapse duplicates (the same price appears many times in a listing)
    /** @type {Map<string, PriceChange & { count: number }>} */
    const counts = new Map();

    for (const change of changes) {
      const key = `${change.original}→${change.rounded}`;
      const entry = counts.get(key) || { ...change, count: 0 };

      entry.count++;
      counts.set(key, entry);
    }

    for (const change of counts.values()) {
      const item = document.createElement('div');

      item.className = 'change-item';
      const original = document.createElement('span');

      original.className = 'original';
      original.textContent = change.original;
      const arrow = document.createElement('span');

      arrow.className = 'arrow';
      arrow.textContent = '→';
      const next = document.createElement('span');

      next.className = 'new';
      next.textContent = change.rounded;
      const diff = document.createElement('span');

      diff.className = 'diff';
      diff.textContent = `${change.count > 1 ? `×${change.count} · ` : ''}+${change.difference}`;
      item.append(original, arrow, next, diff);
      list.appendChild(item);
    }
  }

  /** @param {boolean} loading */
  setLoading(loading) {
    document.body.classList.toggle('loading', loading);
  }
}

document.addEventListener('DOMContentLoaded', () => {
  new PopupController();
});
