/**
 * Full-page settings for Price Fixer (options.html).
 *
 * Everything here reads and writes extension storage directly: the content
 * script in every open tab listens to `storage.onChanged` and re-applies the
 * settings, so no tab messaging is needed. `api`, `byId` and the
 * other helpers come from ui-common.js.
 */

/**
 * Per-site settings, as stored in `storage.sync.siteSettings[domain]`.
 * @typedef {{ enabled?: boolean, roundingStep?: number }} SiteSettings
 */

/**
 * Everything kept in `storage.sync`; a missing key means its default.
 * @typedef {object} Settings
 * @property {boolean} [globalEnabled]
 * @property {'highlight' | 'replace'} [displayMode]
 * @property {Record<string, SiteSettings>} [siteSettings]
 * @property {Partial<CustomRules>} [customRules]
 * @property {string[]} [blockedSites]
 * @property {boolean} [pauseOnPayment]
 * @property {ThemePreference} [theme]
 * @property {number} [roundingStep]
 */

/** @type {(keyof Settings)[]} */
const SYNC_KEYS = [
  'globalEnabled',
  'displayMode',
  'siteSettings',
  'customRules',
  'blockedSites',
  'pauseOnPayment',
  'theme',
  'roundingStep',
];

class OptionsController {
  constructor() {
    /** @type {Settings} */
    this.settings = {};

    /** @type {Record<string, string>} Draft selector text by domain (unsaved edits). */
    this.siteSelectors = {};
    this.currentRuleSite = '';
    this.rulesDirty = false;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    this.toastTimer = undefined;
    void this.init();
  }

  /** Load the settings, draw them and keep them current. */
  async init() {
    this.bindEvents();
    this.showVersion();
    this.trackSections();
    await this.load();
    this.render();
    this.listenForChanges();
    await this.renderStats();
  }

  /** Wire every control of options.html. */
  bindEvents() {
    /** @type {(id: string, handler: () => unknown) => void} */
    const on = (id, handler) => byId(id).addEventListener('click', () => void handler());
    /** @type {(id: string, handler: () => unknown) => void} */
    const onEnter = (id, handler) =>
      byId(id).addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          void handler();
        }
      });

    on('globalSwitch', () => this.save({ globalEnabled: this.settings.globalEnabled === false }));
    on('modeHighlight', () => this.save({ displayMode: 'highlight' }));
    on('modeReplace', () => this.save({ displayMode: 'replace' }));
    on('paymentSwitch', () =>
      this.save({ pauseOnPayment: this.settings.pauseOnPayment === false }),
    );
    on('themeSystem', () => this.save({ theme: 'system' }));
    on('themeLight', () => this.save({ theme: 'light' }));
    on('themeDark', () => this.save({ theme: 'dark' }));

    const stepInput = byId('roundingStepInput', HTMLInputElement);

    stepInput.addEventListener('change', () => void this.setRoundingStep(stepInput.value));
    on('roundingSiteAddBtn', () => this.addRoundingSiteFromInput());
    onEnter('roundingSiteStepInput', () => this.addRoundingSiteFromInput());

    on('blockAddBtn', () => this.addBlockedFromInput());
    onEnter('blockInput', () => this.addBlockedFromInput());
    on('siteAddBtn', () => this.addSiteFromInput());
    onEnter('siteInput', () => this.addSiteFromInput());

    on('ruleSiteAddBtn', () => this.addRuleSiteFromInput());
    onEnter('ruleSiteInput', () => this.addRuleSiteFromInput());
    const siteSelect = byId('ruleSiteSelect', HTMLSelectElement);

    siteSelect.addEventListener('change', () => this.selectRuleSite(siteSelect.value));
    for (const id of ['ruleSelectorsAll', 'ruleSelectors', 'ruleExclude', 'ruleExtra']) {
      byId(id).addEventListener('input', () => this.markRulesDirty(true));
    }

    on('rulesSave', () => this.saveRules());

    on('resetStatsBtn', () => this.resetStats());
    on('resetAllBtn', () => this.resetAll());
  }

  /** Highlight the section nav entry for the section in view. */
  trackSections() {
    const links = [...document.querySelectorAll('#toc a')];
    const sections = links
      .map((a) => document.querySelector(a.getAttribute('href') ?? ''))
      .filter((section) => section !== null);

    if (!('IntersectionObserver' in window) || sections.length === 0) {
      return;
    }

    const visible = new Set();
    const update = () => {
      const first = sections.find((s) => visible.has(s)) || sections[0];

      for (const a of links) {
        a.classList.toggle('active', a.getAttribute('href') === `#${first.id}`);
      }
    };
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            visible.add(entry.target);
          } else {
            visible.delete(entry.target);
          }
        }

        update();
      },
      { rootMargin: '-10% 0px -60% 0px' },
    );

    for (const section of sections) {
      observer.observe(section);
    }

    update();
  }

  /** Name and version from the manifest, in the footer. */
  showVersion() {
    try {
      const { name, version } = api.runtime.getManifest();

      byId('footer').textContent = `${name} ${version}`;
    } catch {
      // keep the static footer
    }
  }

  /** Read the settings and rebuild the per-site selector drafts. */
  async load() {
    try {
      this.settings = (await api.storage.sync.get(SYNC_KEYS)) || {};
    } catch {
      this.settings = {};
    }

    this.siteSelectors = {};
    for (const [domain, list] of Object.entries(this.rules().excludeSelectors)) {
      if (domain !== '*') {
        this.siteSelectors[domain] = list.join('\n');
      }
    }

    if (!(this.currentRuleSite in this.siteSelectors)) {
      this.currentRuleSite = Object.keys(this.siteSelectors).sort()[0] || '';
    }
  }

  /**
   * Persist `values` to sync storage and reflect them in the UI.
   *
   * @param {Partial<Settings>} values
   */
  async save(values) {
    Object.assign(this.settings, values);
    this.render();
    try {
      await api.storage.sync.set(values);
      this.toast('Saved');
    } catch {
      this.toast('Could not save — storage unavailable');
    }
  }

  /** Follow changes made in the popup, on a page or in another browser. */
  listenForChanges() {
    if (!api.storage?.onChanged) {
      return;
    }

    api.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.stats) {
        void this.renderStats();

        return;
      }

      if (area !== 'sync') {
        return;
      }

      const keys = SYNC_KEYS.filter((key) => key in changes);

      for (const key of keys) {
        Object.assign(this.settings, { [key]: changes[key].newValue });
      }

      if (keys.length === 0) {
        return;
      }

      if (changes.customRules && !this.rulesDirty) {
        // Another page changed the rules and we have no unsaved edits: reload the drafts
        void this.load().then(() => this.render());

        return;
      }

      this.render();
    });
  }

  /** @returns {string[]} */
  blockedSites() {
    const list = this.settings.blockedSites;

    return Array.isArray(list) ? list.filter((d) => typeof d === 'string') : [];
  }

  /** @returns {Record<string, SiteSettings>} */
  siteSettings() {
    const s = this.settings.siteSettings;

    return s && typeof s === 'object' ? s : {};
  }

  /**
   * The stored rules with every field present and well-formed.
   *
   * @returns {CustomRules}
   */
  rules() {
    const r = this.settings.customRules || {};
    /** @type {Record<string, string[]>} */
    const selectors = {};

    for (const [domain, list] of Object.entries(r.excludeSelectors || {})) {
      if (Array.isArray(list)) {
        selectors[domain] = list.filter((s) => typeof s === 'string');
      }
    }

    return {
      excludeSelectors: selectors,
      excludePatterns: Array.isArray(r.excludePatterns) ? r.excludePatterns : [],
      extraPatterns: Array.isArray(r.extraPatterns) ? r.extraPatterns : [],
    };
  }

  /** Block the domain typed into the field. */
  addBlockedFromInput() {
    const input = byId('blockInput', HTMLInputElement);
    const domain = normalizeDomain(input.value);

    if (!domain) {
      input.focus();

      return;
    }

    input.value = '';
    void this.setBlocked(domain, true);
  }

  /**
   * @param {string} domain
   * @param {boolean} blocked
   */
  setBlocked(domain, blocked) {
    const list = this.blockedSites().filter((d) => d !== domain);

    if (blocked) {
      list.push(domain);
    }

    return this.save({ blockedSites: list });
  }

  /** Draw the blocklist. */
  renderBlockedSites() {
    const list = this.blockedSites();
    const container = byId('blockList');

    container.textContent = '';
    byId('blockEmpty').hidden = list.length > 0;
    for (const domain of [...list].sort()) {
      const remove = this.linkButton('Remove', `Unblock ${domain}`, () =>
        this.setBlocked(domain, false),
      );

      container.appendChild(this.listItem(domain, [remove]));
    }
  }

  /** Switch the extension off on the domain typed into the field. */
  addSiteFromInput() {
    const input = byId('siteInput', HTMLInputElement);
    const domain = normalizeDomain(input.value);

    if (!domain) {
      input.focus();

      return;
    }

    input.value = '';
    void this.setSiteEnabled(domain, false);
  }

  /**
   * @param {string} domain
   * @param {boolean} enabled
   */
  setSiteEnabled(domain, enabled) {
    const siteSettings = { ...this.siteSettings() };

    siteSettings[domain] = { ...(siteSettings[domain] || {}), enabled };

    return this.save({ siteSettings });
  }

  /**
   * Forget everything set for a site, its rounding step included.
   *
   * @param {string} domain
   */
  removeSite(domain) {
    const siteSettings = { ...this.siteSettings() };

    delete siteSettings[domain];

    return this.save({ siteSettings });
  }

  /** Draw the per-site switches. */
  renderSites() {
    const sites = this.siteSettings();
    const domains = Object.keys(sites).sort();
    const container = byId('siteList');

    container.textContent = '';
    byId('siteEmpty').hidden = domains.length > 0;
    for (const domain of domains) {
      const enabled = sites[domain]?.enabled !== false;
      const state = document.createElement('span');

      state.className = 'state';
      state.textContent = enabled ? 'On' : 'Off';
      const toggle = document.createElement('button');

      toggle.className = `switch${enabled ? ' on' : ''}`;
      toggle.setAttribute('role', 'switch');
      toggle.setAttribute('aria-checked', String(enabled));
      toggle.setAttribute('aria-label', `Enable on ${domain}`);
      toggle.addEventListener('click', () => this.setSiteEnabled(domain, !enabled));
      const remove = this.linkButton('Remove', `Remove settings for ${domain}`, () =>
        this.removeSite(domain),
      );

      container.appendChild(this.listItem(domain, [state, toggle, remove]));
    }
  }

  /**
   * Save the global rounding step, or clear it to fall back to charm-only rounding.
   *
   * @param {string} rawValue
   */
  async setRoundingStep(rawValue) {
    const value = Number.parseFloat(rawValue);

    if (rawValue === '' || Number.isNaN(value) || value <= 0) {
      delete this.settings.roundingStep;
      this.render();
      try {
        await api.storage.sync.remove(['roundingStep']);
        this.toast('Saved');
      } catch {
        this.toast('Could not save — storage unavailable');
      }

      return;
    }

    await this.save({ roundingStep: value });
  }

  /** Save the domain and step typed into the per-site rounding fields. */
  addRoundingSiteFromInput() {
    const domainInput = byId('roundingSiteInput', HTMLInputElement);
    const stepInput = byId('roundingSiteStepInput', HTMLInputElement);
    const domain = normalizeDomain(domainInput.value);

    if (!domain) {
      domainInput.focus();

      return;
    }

    const value = Number.parseFloat(stepInput.value);

    domainInput.value = '';
    stepInput.value = '';
    void this.setSiteRoundingStep(domain, Number.isNaN(value) ? '' : String(value));
  }

  /**
   * Set (or, with an empty/non-positive value, clear) a per-site rounding step override.
   *
   * @param {string} domain
   * @param {string} rawValue
   */
  setSiteRoundingStep(domain, rawValue) {
    const value = Number.parseFloat(rawValue);
    const siteSettings = { ...this.siteSettings() };
    const entry = { ...(siteSettings[domain] || {}) };

    if (rawValue === '' || Number.isNaN(value) || value < 0) {
      delete entry.roundingStep;
    } else {
      entry.roundingStep = value;
    }

    if (Object.keys(entry).length === 0) {
      delete siteSettings[domain];
    } else {
      siteSettings[domain] = entry;
    }

    return this.save({ siteSettings });
  }

  /** Draw the per-site rounding steps. */
  renderRoundingSites() {
    const sites = this.siteSettings();
    const domains = Object.keys(sites)
      .filter((d) => typeof sites[d].roundingStep === 'number')
      .sort();
    const container = byId('roundingSiteList');

    container.textContent = '';
    byId('roundingSiteEmpty').hidden = domains.length > 0;
    for (const domain of domains) {
      const step = sites[domain].roundingStep;
      const value = document.createElement('span');

      value.className = 'row-sub';
      value.textContent = step === 0 ? 'default (forced)' : `step ${step}`;
      const remove = this.linkButton('Remove', `Remove rounding override for ${domain}`, () =>
        this.setSiteRoundingStep(domain, ''),
      );

      container.appendChild(this.listItem(domain, [value, remove]));
    }
  }

  /** @param {boolean} dirty whether the rule fields hold unsaved edits */
  markRulesDirty(dirty) {
    this.rulesDirty = dirty;
    byId('rulesDirty').hidden = !dirty;
  }

  /** Keep the textarea for the selected site in the draft map. */
  stashCurrentSiteSelectors() {
    if (this.currentRuleSite) {
      this.siteSelectors[this.currentRuleSite] = byId('ruleSelectors', HTMLTextAreaElement).value;
    }
  }

  /** @param {string} domain */
  selectRuleSite(domain) {
    this.stashCurrentSiteSelectors();
    this.currentRuleSite = domain;
    this.renderRuleSitePicker();
  }

  /** Start a selector list for the domain typed into the field. */
  addRuleSiteFromInput() {
    const input = byId('ruleSiteInput', HTMLInputElement);
    const domain = normalizeDomain(input.value);

    if (!domain) {
      input.focus();

      return;
    }

    input.value = '';
    this.stashCurrentSiteSelectors();
    if (!(domain in this.siteSelectors)) {
      this.siteSelectors[domain] = '';
    }

    this.currentRuleSite = domain;
    this.renderRuleSitePicker();
    byId('ruleSelectors').focus();
  }

  /** Draw the site menu and the selectors of the chosen site. */
  renderRuleSitePicker() {
    const select = byId('ruleSiteSelect', HTMLSelectElement);
    const textarea = byId('ruleSelectors', HTMLTextAreaElement);

    select.textContent = '';
    const domains = Object.keys(this.siteSelectors).sort();

    if (domains.length === 0) {
      const opt = document.createElement('option');

      opt.value = '';
      opt.textContent = 'No site yet — add one';
      select.appendChild(opt);
    }

    for (const domain of domains) {
      const opt = document.createElement('option');

      opt.value = domain;
      opt.textContent = domain;
      select.appendChild(opt);
    }

    select.value = this.currentRuleSite;
    select.disabled = domains.length === 0;
    textarea.disabled = !this.currentRuleSite;
    textarea.value = this.currentRuleSite ? this.siteSelectors[this.currentRuleSite] || '' : '';
  }

  /** Fill the rule fields from the settings, dropping unsaved edits. */
  renderRules() {
    const rules = this.rules();

    byId('ruleSelectorsAll', HTMLTextAreaElement).value = (rules.excludeSelectors['*'] || []).join(
      '\n',
    );
    byId('ruleExclude', HTMLTextAreaElement).value = rules.excludePatterns.join('\n');
    byId('ruleExtra', HTMLTextAreaElement).value = rules.extraPatterns.join('\n');
    this.renderRuleSitePicker();
    this.markRulesDirty(false);
  }

  /**
   * Same checks as customRules.ts, so problems show up before the page is left.
   *
   * @param {CustomRules} rules
   * @returns {string[]} one message per invalid entry
   */
  validateRules(rules) {
    /** @type {string[]} */
    const errors = [];
    /** @type {(selector: string) => void} */
    const checkSelector = (selector) => {
      try {
        document.querySelector(selector);
      } catch {
        errors.push(`${selector}: invalid selector`);
      }
    };
    /** @type {(source: string, flags: string) => void} */
    const checkRegex = (source, flags) => {
      try {
        new RegExp(source, flags);
      } catch (e) {
        errors.push(`${source}: ${/** @type {Error} */ (e).message}`);
      }
    };

    for (const list of Object.values(rules.excludeSelectors)) {
      for (const selector of list) {
        checkSelector(selector);
      }
    }

    for (const source of rules.excludePatterns) {
      checkRegex(source, 'iu');
    }

    for (const source of rules.extraPatterns) {
      if (source.includes('(?<amount>')) {
        checkRegex(source, 'giu');
      } else {
        errors.push(`${source}: needs an (?<amount>…) group`);
      }
    }

    return errors;
  }

  /** Save the rule fields; invalid entries are saved too, and listed as ignored. */
  async saveRules() {
    this.stashCurrentSiteSelectors();

    /** @type {Record<string, string[]>} */
    const excludeSelectors = {};
    const allLines = textLines(byId('ruleSelectorsAll', HTMLTextAreaElement).value);

    if (allLines.length > 0) {
      excludeSelectors['*'] = allLines;
    }

    for (const [domain, text] of Object.entries(this.siteSelectors)) {
      const siteLines = textLines(text);

      if (siteLines.length > 0) {
        excludeSelectors[domain] = siteLines;
      }
    }

    const customRules = {
      excludeSelectors,
      excludePatterns: textLines(byId('ruleExclude', HTMLTextAreaElement).value),
      extraPatterns: textLines(byId('ruleExtra', HTMLTextAreaElement).value),
    };

    const errors = this.validateRules(customRules);

    byId('rulesErrors').textContent =
      errors.length > 0 ? `Ignored (invalid):\n${errors.join('\n')}` : '';

    this.settings.customRules = customRules;
    try {
      await api.storage.sync.set({ customRules });
      this.markRulesDirty(false);
      this.toast(errors.length > 0 ? 'Saved (some entries ignored)' : 'Rules saved');
    } catch {
      this.toast('Could not save — storage unavailable');
    }
  }

  /** Show the lifetime totals. */
  async renderStats() {
    /** @type {Stats} */
    let stats = {};

    try {
      stats = (await api.storage.local.get(['stats'])).stats || {};
    } catch {
      // Stats not available
    }

    byId('totalRounded').textContent = String(stats.totalPricesRounded || 0);
    byId('hiddenAmount').textContent = (stats.totalHiddenAmount || 0).toFixed(2);
  }

  /** Clear the lifetime totals. */
  async resetStats() {
    try {
      await api.storage.local.remove(['stats']);
      this.toast('Statistics reset');
    } catch {
      this.toast('Could not reset statistics');
    }

    await this.renderStats();
  }

  /** After a confirmation, return every setting to its default. */
  async resetAll() {
    if (!window.confirm('Reset every Price Fixer setting to its default?')) {
      return;
    }

    try {
      await api.storage.sync.remove(SYNC_KEYS);
      this.toast('Settings reset');
    } catch {
      this.toast('Could not reset settings');
    }

    // Unsaved rule edits go too, or render() would keep them in the fields
    this.markRulesDirty(false);
    this.currentRuleSite = '';
    await this.load();
    this.render();
  }

  /** Draw everything from `this.settings`. */
  render() {
    const s = this.settings;
    const globalEnabled = s.globalEnabled !== false;

    this.setSwitch('globalSwitch', globalEnabled);
    byId('globalSub').textContent = globalEnabled ? 'On everywhere' : 'Off everywhere';

    const highlight = s.displayMode !== 'replace';

    this.setRadio('modeHighlight', highlight);
    this.setRadio('modeReplace', !highlight);
    byId('modeHint').textContent = highlight
      ? 'Highlights the real price; hover it to see the listed one.'
      : 'Silently swaps listed prices for the real ones.';

    const theme = themePreference(s.theme);

    this.setRadio('themeSystem', theme === 'system');
    this.setRadio('themeLight', theme === 'light');
    this.setRadio('themeDark', theme === 'dark');
    applyTheme(theme);

    this.setSwitch('paymentSwitch', s.pauseOnPayment !== false);
    this.renderBlockedSites();
    this.renderSites();

    const roundingStepInput = byId('roundingStepInput', HTMLInputElement);

    if (document.activeElement !== roundingStepInput) {
      roundingStepInput.value = String(s.roundingStep ?? '');
    }

    this.renderRoundingSites();
    if (!this.rulesDirty) {
      this.renderRules();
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
   * One row of a site list.
   *
   * @param {string} domain
   * @param {HTMLElement[]} controls
   */
  listItem(domain, controls) {
    const item = document.createElement('div');

    item.className = 'list-item';
    const name = document.createElement('span');

    name.className = 'domain';
    name.textContent = domain;
    item.append(name, ...controls);

    return item;
  }

  /**
   * @param {string} label
   * @param {string} ariaLabel
   * @param {() => unknown} handler
   * @returns {HTMLButtonElement}
   */
  linkButton(label, ariaLabel, handler) {
    const button = document.createElement('button');

    button.className = 'link-btn';
    button.textContent = label;
    button.setAttribute('aria-label', ariaLabel);
    button.addEventListener('click', handler);

    return button;
  }

  /**
   * Show a short message at the bottom of the page.
   *
   * @param {string} text
   */
  toast(text) {
    const el = byId('toast');

    el.textContent = text;
    el.classList.add('visible');
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => el.classList.remove('visible'), 1600);
  }
}

document.addEventListener('DOMContentLoaded', () => {
  new OptionsController();
});
