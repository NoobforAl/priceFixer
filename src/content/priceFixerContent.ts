/**
 * Price Fixer page engine: finds prices, rewrites them reversibly, and keeps
 * a per-page record of every change so they can be restored exactly.
 * Bootstrapped by content.ts.
 */

import { type PriceMatch, PricePatterns } from '../pricing/pricePatterns';
import { normalizeDomain } from '../sites/domains';
import { findShop, getPriceElements, type Shop } from '../sites/shops';
import { detectPaymentPage, isBlockedSite, normalizeBlockedSites } from '../sites/siteGuard';
import { type CompiledRules, compileRules, normalizeRules } from './customRules';

type DisplayMode = 'replace' | 'highlight';

/** Where an original node lived, so it can go back to exactly that spot. */
interface Placement {
  node: Node;
  parent: Node;
  next: Node | null;

  /** What we put in its place; empty when the text was only cut out. */
  pieces: Node[];
}

/**
 * One reversible DOM change. `inserted` are the nodes we put into the page,
 * `originals` are the nodes they replaced. Restoring puts `originals` back
 * where they were and removes `inserted`.
 */
interface ProcessedRecord {
  originals: Placement[];
  inserted: Node[];

  /** Element whose children were swapped as a unit (split prices). */
  unitElement?: Element;

  /** Replace mode on a plain text node: no node swap, just text. */
  textNode?: Text;
  originalText?: string;
}

interface PriceChange {
  original: string;
  rounded: string;
  difference: string;
}

interface SiteSettings {
  enabled: boolean;
  mode?: DisplayMode;

  /** Overrides the global rounding step for this site; 0 forces the default (charm-only). */
  roundingStep?: number;
}

interface GlobalStats {
  totalPricesFound: number;
  totalPricesRounded: number;
  totalHiddenAmount: number;
  siteStats: Record<string, { count: number; hiddenAmount: number }>;
}

const HIGHLIGHT_CLASS = 'pf-highlight';
const UNIT_ATTR = 'data-pf-unit';
const TOOLTIP_ID = 'pf-tooltip';

// Elements whose text must never be touched
const SKIP_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'textarea',
  'input',
  'select',
  'option',
  'optgroup',
  'svg',
  'math',
  'code',
  'pre',
  'kbd',
  'samp',
  'var',
  'iframe',
  'object',
  'embed',
  'canvas',
  'video',
  'audio',
  'head',
  'title',
]);

// A "compact" element is small enough to be a single price split over
// several child elements ("<span>$</span><span>5</span><sup>99</sup>").
const COMPACT_TEXT_LIMIT = 40;

/** Budget per scan slice; the rest of the page is scanned in idle time. */
const SCAN_SLICE_MS = 12;

/**
 * On a site that keeps recycling its DOM (virtualized/infinite-scroll
 * listings), the site removes old nodes itself; without pruning, `records`
 * would keep every historical change reachable forever and leak memory
 * proportional to everything ever seen, not to what's on the page. Stale
 * records (nothing they touched is still connected) are swept out every this
 * many mutation batches — a batch count rather than a wall-clock interval, so
 * staleness is bounded the same way whether mutations arrive once a minute
 * or a hundred times a second.
 */
const PRUNE_EVERY_N_BATCHES = 10;

/** Least time between two looks for a card form while the URL stays the same. */
const PAYMENT_CHECK_MS = 1000;

/** Recent changes kept for the popup's list; older ones add nothing but memory. */
const MAX_TRACKED_CHANGES = 500;

const DIGIT = /[\d۰-۹٠-٩]/;

/** A node that is only a piece of a number: "$", "5", ".", "99" */
const FRAGMENT = /^\s*(?:[\d۰-۹٠-٩.,٬٫'’]+|[$€£¥￥₹₽₩₺₦₡₪₫₴₸₲₱₵₼₾₿﷼])\s*$/;

/** ".99 today" continues a number started in the previous node */
const CONTINUES_NUMBER = /^[.,٫٬'’][\d۰-۹٠-٩]/;
const TWO_DIGITS = /^\s*[\d۰-۹٠-٩]{2}\s*$/;
const ENDS_WITH_DIGIT = /[\d۰-۹٠-٩]$/;

// Screen-reader-only conventions, checked before the (expensive) computed style
const SR_ONLY_CLASS =
  /(^|\s)(a-offscreen|sr-only|visually-hidden|visuallyhidden|screen-reader-only|screen-reader-text|offscreen)(\s|$)/;
const HIDDEN_INLINE_STYLE = /display\s*:\s*none|visibility\s*:\s*hidden|clip\s*:\s*rect/i;

const requestIdle: (cb: () => void) => void =
  typeof requestIdleCallback === 'function'
    ? (cb) => requestIdleCallback(() => cb(), { timeout: 100 })
    : (cb) => setTimeout(cb, 0);

/** A text node and the part of it [from, to) covered by a price match. */
interface CoveredNode {
  node: Text;
  from: number;
  to: number;
}

/**
 * The extension API of the current browser: `chrome` on Chromium, `browser`
 * on Firefox. Returns null when neither exposes `storage` (e.g. unit tests),
 * so callers fall back to defaults instead of throwing.
 */
function getApi(): typeof chrome | null {
  if (typeof chrome !== 'undefined' && chrome.storage) {
    return chrome;
  }

  if (typeof browser !== 'undefined' && browser.storage) {
    return browser;
  }

  return null;
}

export class PriceFixerContent {
  private records: ProcessedRecord[] = [];
  private observer: MutationObserver | null = null;
  private globalEnabled = true;
  private siteEnabled = true;

  /** User pressed Restore on this site: stay hands-off for the rest of the browser session. */
  private sitePaused = false;

  /** Domains the user blocked from the popup (storage.sync.blockedSites). */
  private blockedSites: string[] = [];
  private siteBlocked = false;

  /** Leave checkout / payment pages untouched (storage.sync.pauseOnPayment, default on). */
  private pauseOnPayment = true;
  private paymentPage = false;
  private paymentReason: string | null = null;
  private lastHref = '';
  private lastPaymentCheck = 0;
  private paymentTimer: ReturnType<typeof setTimeout> | null = null;
  private mutationBatchesSincePrune = 0;
  private destroyed = false;
  private isProcessing = false;
  private displayMode: DisplayMode = 'highlight';

  /**
   * When set, every detected price is rounded up to the next multiple of
   * this step (see PricePatterns.roundToStep), replacing the default
   * charm-price-only rule. null means "use the default".
   */
  private roundingStep: number | null = null;
  private priceChanges: PriceChange[] = [];
  private pricesRounded = 0;
  private currentDomain = '';
  private stylesInjected = false;
  private tooltipBound = false;

  /** storage.sync as last seen; changes are merged into it (setupStorageListener). */
  private settings: Record<string, unknown> = {};

  /** Undo steps for destroy(): listeners and styles. */
  private cleanups: Array<() => void> = [];

  /** Runs stats updates one after another; each is a read followed by a write. */
  private statsQueue: Promise<void> = Promise.resolve();

  /** Known shop for this page (shops.json), or null */
  private shop: Shop | null = null;
  private touchedNodes = new WeakSet<Node>();

  /** Pending work of a time-sliced scan; null when idle. */
  private scanQueue: Node[] | null = null;
  private scanGeneration = 0;
  private rules: CompiledRules = {
    excludeSelector: null,
    excludePatterns: [],
    extraPatterns: [],
    errors: [],
  };

  constructor() {
    this.currentDomain = window.location.hostname.replace(/^www\./, '');
    void this.init();
  }

  /**
   * True only when every switch allows changes on this page: the global
   * toggle, the per-site toggle, no session pause (Restore), not blocklisted,
   * and not a payment page while "pause on payment" is on.
   */
  private get isEnabled(): boolean {
    return (
      this.globalEnabled &&
      this.siteEnabled &&
      !this.sitePaused &&
      !this.siteBlocked &&
      !(this.pauseOnPayment && this.paymentPage)
    );
  }

  /**
   * Start-up order matters: settings must be loaded before the first scan,
   * and listeners are attached only after it, so the first scan's own DOM
   * edits are not fed back through the observer. Stops early if destroy()
   * ran while settings were loading.
   */
  private async init(): Promise<void> {
    this.detectShoppingSite();
    this.checkPaymentPage();
    await this.loadSettings();
    if (this.destroyed) {
      return;
    }

    if (this.isEnabled) {
      this.processPage(true);
    }

    this.setupMutationObserver();
    this.setupMessageListener();
    this.setupStorageListener();
  }

  private detectShoppingSite(): void {
    const hostname = window.location.hostname;

    this.shop = findShop(hostname);
  }

  /**
   * Re-evaluate the payment-page signal. Cheap enough to run on every
   * mutation batch, which is what catches single-page checkouts that swap in
   * a card form without a navigation.
   */
  private checkPaymentPage(): boolean {
    this.lastHref = window.location.href;
    this.lastPaymentCheck = Date.now();
    const signal = detectPaymentPage();
    const changed = signal.payment !== this.paymentPage;

    this.paymentPage = signal.payment;
    this.paymentReason = signal.reason;

    return changed;
  }

  /** Check again; when the verdict changed, update the page and return true. */
  private refreshPaymentPage(): boolean {
    if (!this.checkPaymentPage()) {
      return false;
    }

    if (this.paymentPage) {
      this.restoreOriginal();
    } else {
      this.reprocessPage();
    }

    return true;
  }

  /**
   * Check once the throttle allows it. Without this, a card form that arrives
   * just after a check goes unnoticed until the page happens to change again.
   */
  private schedulePaymentCheck(): void {
    if (this.paymentTimer !== null) {
      return;
    }

    const wait = PAYMENT_CHECK_MS - (Date.now() - this.lastPaymentCheck);

    this.paymentTimer = setTimeout(
      () => {
        this.paymentTimer = null;
        if (this.pauseOnPayment) {
          this.refreshPaymentPage();
        }
      },
      Math.max(0, wait),
    );
  }

  private async loadSettings(): Promise<void> {
    try {
      const api = getApi();

      if (!api) {
        return;
      }

      const result = await api.storage.sync.get([
        'globalEnabled',
        'displayMode',
        'siteSettings',
        'customRules',
        'blockedSites',
        'pauseOnPayment',
        'roundingStep',
      ]);

      this.settings = result;
      this.applySettings(result);
      this.applyRules(result.customRules);
      this.sitePaused = await this.loadSitePaused();
    } catch {
      // Storage not available — use defaults
    }
  }

  /**
   * Copy storage.sync values onto the instance. Per-site settings override
   * the global ones: the site's display mode replaces the global mode, and
   * a site rounding step (0 included) replaces the global step. Missing keys
   * fall back to the defaults (enabled, highlight, pause on payment on).
   */
  private applySettings(result: Record<string, unknown>): void {
    this.globalEnabled = result.globalEnabled !== false;
    this.displayMode = result.displayMode === 'replace' ? 'replace' : 'highlight';

    const siteSettings = result.siteSettings as Record<string, SiteSettings> | undefined;
    const site = siteSettings?.[this.currentDomain];

    this.siteEnabled = site ? site.enabled !== false : true;
    if (site?.mode) {
      this.displayMode = site.mode;
    }

    this.roundingStep = this.parseStep(result.roundingStep);
    if (typeof site?.roundingStep === 'number') {
      this.roundingStep = this.parseStep(site.roundingStep);
    }

    this.blockedSites = normalizeBlockedSites(result.blockedSites);
    this.siteBlocked = isBlockedSite(window.location.hostname, this.blockedSites);
    this.pauseOnPayment = result.pauseOnPayment !== false;
  }

  /** A positive number is a rounding step; anything else (0 included) means the default rule. */
  private parseStep(value: unknown): number | null {
    return typeof value === 'number' && value > 0 ? value : null;
  }

  /**
   * The rounding rule in effect: the custom step when one is configured
   * (global or per-site), otherwise the default charm-price-only rule.
   */
  private roundPrice(value: number): number {
    return this.roundingStep === null
      ? PricePatterns.roundUpPrice(value)
      : PricePatterns.roundToStep(value, this.roundingStep);
  }

  /**
   * Compile the user's custom rules (storage.sync.customRules) for this
   * domain and hand the extra price patterns to PricePatterns. Entries that
   * fail to compile end up in `rules.errors` for the popup to show.
   */
  public applyRules(raw: unknown): void {
    this.rules = compileRules(normalizeRules(raw), this.currentDomain);
    PricePatterns.setExtraPatterns(this.rules.extraPatterns);
  }

  /**
   * React to settings changed elsewhere (popup, options page, another tab).
   * Only the changed keys arrive, so they are merged into the last known
   * storage values, not into the effective ones on the instance: those
   * already mix in the site's overrides. The page is rescanned or restored
   * only when something that affects it changed.
   */
  private setupStorageListener(): void {
    const onChanged = getApi()?.storage?.onChanged;

    if (!onChanged) {
      return;
    }

    const listener = (
      changes: Record<string, chrome.storage.StorageChange>,
      area: string,
    ): void => {
      if (area !== 'sync') {
        return;
      }

      const wasEnabled = this.isEnabled;
      const oldMode = this.displayMode;
      const oldStep = this.roundingStep;

      for (const [key, { newValue }] of Object.entries(changes)) {
        this.settings[key] = newValue;
      }

      this.applySettings(this.settings);
      if (changes.customRules) {
        this.applyRules(changes.customRules.newValue);
      }

      if (changes.pauseOnPayment) {
        // The page is not watched for payment forms while the guard is off
        this.checkPaymentPage();
      }

      if (
        changes.customRules ||
        this.isEnabled !== wasEnabled ||
        this.displayMode !== oldMode ||
        this.roundingStep !== oldStep
      ) {
        this.refreshPage();
      }
    };

    onChanged.addListener(listener);
    this.cleanups.push(() => onChanged.removeListener(listener));
  }

  /**
   * Whether the user pressed Restore on this site earlier in the browser
   * session. The flag lives in storage.session (cleared when the browser
   * closes) so that every page of the site stays untouched until the user
   * rescans or re-enables it. Content scripts may use that storage only once
   * the background has opened it, and not in every browser; otherwise the
   * background is asked. Any failure counts as "not paused".
   */
  private async loadSitePaused(): Promise<boolean> {
    try {
      const paused = await this.readPausedSites();

      if (paused) {
        return paused[this.currentDomain] === true;
      }

      const reply = await getApi()?.runtime.sendMessage({
        action: 'getSitePaused',
        domain: this.currentDomain,
      });

      return reply?.paused === true;
    } catch {
      return false;
    }
  }

  /** storage.session.pausedSites, or null when this script may not read it. */
  private async readPausedSites(): Promise<Record<string, boolean> | null> {
    try {
      const result = await getApi()?.storage.session?.get(['pausedSites']);

      return result ? ((result.pausedSites || {}) as Record<string, boolean>) : null;
    } catch {
      return null;
    }
  }

  /** Add or remove this domain in storage.session.pausedSites (see loadSitePaused). */
  private async saveSitePaused(paused: boolean): Promise<void> {
    try {
      const api = getApi();
      const pausedSites = await this.readPausedSites();

      if (!pausedSites) {
        await api?.runtime.sendMessage({
          action: 'setSitePaused',
          domain: this.currentDomain,
          paused,
        });

        return;
      }

      if (paused) {
        pausedSites[this.currentDomain] = true;
      } else {
        delete pausedSites[this.currentDomain];
      }

      await api?.storage.session.set({ pausedSites });
    } catch {
      // Session storage not available
    }
  }

  private setSitePaused(paused: boolean): void {
    this.sitePaused = paused;
    void this.saveSitePaused(paused);
  }

  private async saveSetting(values: Record<string, unknown>): Promise<void> {
    Object.assign(this.settings, values);
    try {
      await getApi()?.storage.sync.set(values);
    } catch {
      // Storage not available
    }
  }

  /**
   * Store the per-site on/off switch, keeping the site's other settings
   * (display mode, rounding step) as they are.
   */
  private async saveSiteSetting(enabled: boolean): Promise<void> {
    const known = this.settings.siteSettings as Record<string, SiteSettings> | undefined;

    this.settings.siteSettings = {
      ...known,
      [this.currentDomain]: { ...known?.[this.currentDomain], enabled },
    };
    try {
      const api = getApi();

      if (!api) {
        return;
      }

      const result = await api.storage.sync.get(['siteSettings']);
      const siteSettings = (result.siteSettings || {}) as Record<string, SiteSettings>;

      siteSettings[this.currentDomain] = { ...siteSettings[this.currentDomain], enabled };
      await api.storage.sync.set({ siteSettings });
    } catch {
      // Storage not available
    }
  }

  /** Add or remove a domain (default: this site) from the blocklist. */
  private setBlocked(blocked: boolean, domain = this.currentDomain): void {
    const target = normalizeDomain(domain);

    if (!target) {
      return;
    }

    const list = this.blockedSites.filter((site) => site !== target);

    if (blocked) {
      list.push(target);
    }

    this.blockedSites = list;
    this.siteBlocked = isBlockedSite(window.location.hostname, list);
    void this.saveSetting({ blockedSites: list });
  }

  /**
   * Add a batch of changes to the lifetime stats in storage.local: price
   * count and total "hidden" amount, both globally and for this domain.
   * Amounts are summed as plain numbers across currencies and rounded to
   * cents, so the total is a rough indicator, not real money.
   */
  private saveStats(changes: PriceChange[]): void {
    if (changes.length > 0) {
      this.statsQueue = this.statsQueue.then(() => this.writeStats(changes));
    }
  }

  private async writeStats(changes: PriceChange[]): Promise<void> {
    try {
      const api = getApi();

      if (!api) {
        return;
      }

      const result = await api.storage.local.get(['stats']);
      const stats: GlobalStats = {
        ...this.emptyStats(),
        ...(result.stats as Partial<GlobalStats>),
      };

      let hidden = 0;

      for (const change of changes) {
        const diff = Number.parseFloat(change.difference);

        if (!Number.isNaN(diff)) {
          hidden += diff;
        }
      }

      hidden = Math.round(hidden * 100) / 100;

      stats.totalPricesFound += changes.length;
      stats.totalPricesRounded += changes.length;
      stats.totalHiddenAmount = Math.round((stats.totalHiddenAmount + hidden) * 100) / 100;

      const site = stats.siteStats[this.currentDomain] || { count: 0, hiddenAmount: 0 };

      site.count += changes.length;
      site.hiddenAmount = Math.round((site.hiddenAmount + hidden) * 100) / 100;
      stats.siteStats[this.currentDomain] = site;

      await api.storage.local.set({ stats });
    } catch {
      // Storage not available
    }
  }

  private async getStats(): Promise<GlobalStats> {
    try {
      const api = getApi();

      if (!api) {
        return this.emptyStats();
      }

      const result = await api.storage.local.get(['stats']);

      return { ...this.emptyStats(), ...(result.stats as Partial<GlobalStats>) };
    } catch {
      return this.emptyStats();
    }
  }

  private emptyStats(): GlobalStats {
    return { totalPricesFound: 0, totalPricesRounded: 0, totalHiddenAmount: 0, siteStats: {} };
  }

  /**
   * Add the highlight and tooltip CSS once per page. A constructable
   * stylesheet is preferred because it adds no node to the page; a <style>
   * element is the fallback.
   */
  private injectStyles(): void {
    if (this.stylesInjected) {
      return;
    }

    this.stylesInjected = true;

    // Every declaration is !important so the host page's CSS for
    // ".price span" etc. cannot restyle our markup.
    const css = `
      .${HIGHLIGHT_CLASS} {
        all: unset !important;
        display: inline !important;
        font: inherit !important;
        color: inherit !important;
        white-space: nowrap !important;
        background: rgba(74, 222, 128, 0.2) !important;
        box-shadow: inset 0 -2px 0 rgba(22, 163, 74, 0.8) !important;
        border-radius: 3px !important;
        padding: 0 0.15em !important;
        cursor: help !important;
      }

      .${HIGHLIGHT_CLASS}:hover {
        background: rgba(74, 222, 128, 0.35) !important;
      }

      #${TOOLTIP_ID} {
        all: unset !important;
        position: fixed !important;
        z-index: 2147483647 !important;
        box-sizing: border-box !important;
        max-width: 280px !important;
        padding: 8px 10px !important;
        border-radius: 6px !important;
        background: #1a1a2e !important;
        color: #e8e8f0 !important;
        font: 12px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif !important;
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35) !important;
        pointer-events: none !important;
        white-space: normal !important;
      }

      #${TOOLTIP_ID} b { font-weight: 700 !important; color: #86efac !important; }
    `;

    try {
      const sheet = new CSSStyleSheet();

      sheet.replaceSync(css);
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
      this.cleanups.push(() => {
        document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== sheet);
      });

      return;
    } catch {
      // Constructable stylesheets unsupported — fall back to a <style> element
    }

    const style = document.createElement('style');

    style.textContent = css;
    (document.head || document.documentElement).appendChild(style);
    this.cleanups.push(() => style.remove());
  }

  /**
   * One set of document-level listeners serves every highlight (event
   * delegation), so highlights inserted later need no wiring. Scrolling
   * hides the tooltip because its fixed position would no longer match.
   */
  private bindTooltip(): void {
    if (this.tooltipBound) {
      return;
    }

    this.tooltipBound = true;

    const onMouseOver = (event: Event): void => {
      const target = event.target as Element | null;
      const wrapper = target?.closest?.(`.${HIGHLIGHT_CLASS}`) as HTMLElement | null;

      if (wrapper) {
        this.showTooltip(wrapper);
      }
    };
    const onMouseOut = (event: Event): void => {
      const target = event.target as Element | null;

      if (target?.closest?.(`.${HIGHLIGHT_CLASS}`)) {
        this.hideTooltip();
      }
    };
    const onScroll = (): void => this.hideTooltip();

    document.addEventListener('mouseover', onMouseOver);
    document.addEventListener('mouseout', onMouseOut);
    document.addEventListener('scroll', onScroll, { passive: true, capture: true });
    this.cleanups.push(() => {
      document.removeEventListener('mouseover', onMouseOver);
      document.removeEventListener('mouseout', onMouseOut);
      document.removeEventListener('scroll', onScroll, { capture: true });
      document.getElementById(TOOLTIP_ID)?.remove();
    });
  }

  /**
   * The shared tooltip element, created again if the page removed it.
   * `data-pf-skip` keeps the scanner from rounding the prices shown in it.
   */
  private getTooltip(): HTMLElement {
    let tip = document.getElementById(TOOLTIP_ID);

    if (!tip?.isConnected) {
      tip = document.createElement('div');
      tip.id = TOOLTIP_ID;
      tip.setAttribute('role', 'tooltip');
      tip.setAttribute('data-pf-skip', '');
      (document.body || document.documentElement).appendChild(tip);
    }

    return tip;
  }

  /**
   * Fill the tooltip from the highlight's data attributes and place it
   * centred above the price, or below it when there is no room above, kept
   * 4px inside the viewport. It is measured while invisible so it never
   * flashes at the old position.
   */
  private showTooltip(wrapper: HTMLElement): void {
    const original = wrapper.getAttribute('data-pf-original') || '';
    const rounded = wrapper.textContent || '';
    const diff = wrapper.getAttribute('data-pf-diff') || '';

    const tip = this.getTooltip();

    tip.textContent = '';

    const line1 = document.createElement('div');

    line1.append('Listed as ');

    const originalLabel = document.createElement('b');

    originalLabel.textContent = original;

    line1.append(originalLabel);

    const line2 = document.createElement('div');

    line2.style.setProperty('opacity', '0.75', 'important');
    line2.textContent = `Only ${diff} less than ${rounded} — charm pricing.`;

    tip.append(line1, line2);
    tip.style.setProperty('visibility', 'hidden', 'important');
    tip.style.setProperty('display', 'block', 'important');

    const tipRect = tip.getBoundingClientRect();
    const rect = wrapper.getBoundingClientRect();

    let top = rect.top - tipRect.height - 8;

    if (top < 4) {
      top = rect.bottom + 8;
    }

    let left = rect.left + rect.width / 2 - tipRect.width / 2;

    left = Math.max(4, Math.min(left, window.innerWidth - tipRect.width - 4));

    tip.style.setProperty('top', `${top}px`, 'important');
    tip.style.setProperty('left', `${left}px`, 'important');
    tip.style.setProperty('visibility', 'visible', 'important');
  }

  private hideTooltip(): void {
    const tip = document.getElementById(TOOLTIP_ID);

    if (tip) {
      tip.style.setProperty('display', 'none', 'important');
    }
  }

  /**
   * Start a full-page scan, cancelling any scan still running. The work runs
   * in time slices (runScanSlice). `recordStats` is true only for the first
   * scan after page load, so rescans don't count the same prices twice.
   */
  private processPage(recordStats = false): void {
    if (!this.isEnabled || this.isProcessing) {
      return;
    }

    this.cancelScan();
    this.priceChanges = [];
    this.pricesRounded = 0;

    if (this.displayMode === 'highlight') {
      this.injectStyles();
      this.bindTooltip();
    }

    // Work is a stack in reverse document order. On known shopping sites the
    // targeted price elements go first; the full-page scan then catches
    // prices outside the known selectors.
    const queue: Node[] = [];

    if (document.body) {
      queue.push(document.body);
    }

    if (this.shop) {
      const targets = getPriceElements(this.shop);

      for (let i = targets.length - 1; i >= 0; i--) {
        queue.push(targets[i]);
      }
    }

    this.scanQueue = queue;
    this.runScanSlice(this.scanGeneration, recordStats);
  }

  /**
   * Scan for up to SCAN_SLICE_MS, then yield. The first slice runs
   * synchronously so small pages are done before this returns; large pages
   * continue in idle time instead of blocking the main thread.
   */
  private runScanSlice(generation: number, recordStats: boolean): void {
    const queue = this.scanQueue;

    if (!queue || generation !== this.scanGeneration || this.isProcessing) {
      return;
    }

    this.isProcessing = true;
    const before = this.priceChanges.length;
    const deadline = performance.now() + SCAN_SLICE_MS;
    let visited = 0;

    try {
      while (queue.length > 0) {
        this.scanNode(queue.pop() as Node, queue, false);
        // performance.now() is not free either: check every few nodes
        if ((++visited & 31) === 0 && performance.now() > deadline) {
          break;
        }
      }
    } finally {
      this.observer?.takeRecords();
      this.isProcessing = false;
    }

    if (recordStats && this.priceChanges.length > before) {
      this.saveStats(this.priceChanges.slice(before));
    }

    this.trimPriceChanges();
    if (queue.length > 0) {
      requestIdle(() => this.runScanSlice(generation, recordStats));
    } else {
      this.scanQueue = null;
    }
  }

  /**
   * Stop a time-sliced scan. Bumping the generation makes any slice already
   * queued with requestIdle exit as soon as it runs.
   */
  private cancelScan(): void {
    this.scanGeneration++;
    this.scanQueue = null;
  }

  /**
   * True when the node is, or sits inside, markup the extension inserted
   * (highlight, unit element) or must ignore (tooltip). Used to keep our own
   * edits from being scanned again.
   */
  private isOurs(node: Node): boolean {
    const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;

    return Boolean(el?.closest?.(`.${HIGHLIGHT_CLASS}, [${UNIT_ATTR}], [data-pf-skip]`));
  }

  /** `contenteditable` on this element itself ("", "true", "plaintext-only"; not "false"). */
  private static isEditable(el: Element): boolean {
    const value = el.getAttribute('contenteditable');

    return value !== null && value !== 'false';
  }

  /**
   * `root` is true for the top of a walk (a mutation, a scan root): only then
   * are ancestors checked for contenteditable. Descendants inherit the
   * verdict from the walk, so they only need their own attribute checked.
   */
  private shouldSkipElement(el: Element, root = false): boolean {
    if (SKIP_TAGS.has(el.localName)) {
      return true;
    }

    if (this.rules.excludeSelector && el.matches(this.rules.excludeSelector)) {
      return true;
    }

    if (el.classList.contains(HIGHLIGHT_CLASS) || el.hasAttribute(UNIT_ATTR)) {
      return true;
    }

    if (el.hasAttribute('data-pf-skip')) {
      return true;
    }

    if (PriceFixerContent.isEditable(el)) {
      return true;
    }

    if (root) {
      const editable = el.closest('[contenteditable]');

      if (editable && editable.getAttribute('contenteditable') !== 'false') {
        return true;
      }
    }

    return false;
  }

  /** Walk a subtree synchronously, processing text nodes and split prices. */
  private scan(node: Node): void {
    const queue: Node[] = [];

    this.scanNode(node, queue, true);
    while (queue.length > 0) {
      this.scanNode(queue.pop() as Node, queue, false);
    }
  }

  /**
   * Process one node; children of a container are pushed onto `queue` in
   * reverse so they pop in document order.
   */
  private scanNode(node: Node, queue: Node[], root: boolean): void {
    if (node.nodeType === Node.TEXT_NODE) {
      this.processTextNode(node as Text, root);

      return;
    }

    if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) {
      return;
    }

    if (node.nodeType === Node.ELEMENT_NODE) {
      const el = node as Element;

      if (!el.isConnected || this.shouldSkipElement(el, root)) {
        return;
      }

      if (this.isCompactCandidate(el)) {
        this.processCompactElement(el);

        return;
      }
    }

    for (let child = node.lastChild; child; child = child.previousSibling) {
      queue.push(child);
    }
  }

  /**
   * An element with child elements whose whole text is short (at most
   * COMPACT_TEXT_LIMIT characters) and looks like a price. Such an element
   * may hold one price split across children, so it is handled as a unit by
   * processCompactElement instead of node by node.
   */
  private isCompactCandidate(el: Element): boolean {
    if (el.childElementCount === 0) {
      return false;
    }

    const text = this.boundedText(el, COMPACT_TEXT_LIMIT);

    if (text === null) {
      return false;
    }

    return PricePatterns.mayContainPrice(text) || this.isIconPrice(el, text);
  }

  /**
   * Iranian shops (Digikala, Torob, Snapp...) render the currency as an SVG
   * icon: "<span>۹۸۵,۰۰۰</span><svg class="toman"/>". A bare grouped number
   * next to an icon is a price on those pages.
   */
  private isIconPrice(el: Element, text: string): boolean {
    return (
      PricePatterns.isIconAmount(text, this.isRtlPage()) && Boolean(el.querySelector('svg, img'))
    );
  }

  /** Persian / Arabic page (by `lang` or `dir`), where bare icon prices are common. */
  private isRtlPage(): boolean {
    const lang = (document.documentElement.lang || '').toLowerCase();

    return lang.startsWith('fa') || lang.startsWith('ar') || document.documentElement.dir === 'rtl';
  }

  /** Text of an element, or null as soon as it exceeds `limit` characters. */
  private boundedText(el: Element, limit: number): string | null {
    let text = '';
    const walk = (node: Node): boolean => {
      if (node.nodeType === Node.TEXT_NODE) {
        text += node.textContent || '';

        return text.length <= limit;
      }

      if (node.nodeType === Node.ELEMENT_NODE && this.shouldSkipElement(node as Element)) {
        return true;
      }

      for (let child = node.firstChild; child; child = child.nextSibling) {
        if (!walk(child)) {
          return false;
        }
      }

      return true;
    };

    return walk(el) ? text : null;
  }

  /** Text nodes under `el` in document order, leaving out subtrees shouldSkipElement rejects. */
  private collectTextNodes(el: Element): Text[] {
    const nodes: Text[] = [];
    const walk = (node: Node): void => {
      if (node.nodeType === Node.TEXT_NODE) {
        nodes.push(node as Text);
      } else if (node.nodeType === Node.ELEMENT_NODE && !this.shouldSkipElement(node as Element)) {
        for (let child = node.firstChild; child; child = child.nextSibling) {
          walk(child);
        }
      }
    };

    walk(el);

    return nodes;
  }

  /**
   * Screen-reader-only text (Amazon's `.a-offscreen`, Bootstrap `.sr-only`,
   * ...) sits next to the visible price and must not be merged with it.
   */
  private isVisuallyHidden(node: Text, root: Element, cache: Map<Element, boolean>): boolean {
    const el = node.parentElement;

    if (!el) {
      return false;
    }

    const cached = cache.get(el);

    if (cached !== undefined) {
      return cached;
    }

    // Cheap markup conventions first; walk up to the compact root only.
    let hidden = false;

    for (
      let current: Element | null = el;
      current && current !== root;
      current = current.parentElement
    ) {
      const className = typeof current.className === 'string' ? current.className : '';

      if (
        current.hasAttribute('hidden') ||
        SR_ONLY_CLASS.test(className) ||
        HIDDEN_INLINE_STYLE.test(current.getAttribute('style') || '')
      ) {
        hidden = true;
        break;
      }
    }

    if (!hidden) {
      hidden = this.isHiddenByStyle(el);
    }

    cache.set(el, hidden);

    return hidden;
  }

  /** Forces style and layout: only called when a merge could go wrong. */
  private isHiddenByStyle(el: Element): boolean {
    const style = window.getComputedStyle(el);

    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return true;
    }

    if (style.position === 'absolute' && style.clip && style.clip !== 'auto') {
      return true;
    }

    if (style.clipPath && style.clipPath !== 'none') {
      return true;
    }

    const rect = el.getBoundingClientRect();

    if (rect.width > 0 && rect.width <= 1 && rect.height <= 1) {
      return true;
    }

    return rect.right < 0 || rect.bottom < 0;
  }

  /**
   * Handle an element small enough to hold a single price that may be split
   * across child elements ("<span>$</span><span>5</span><sup>99</sup>").
   *
   * 1. Collect the element's text nodes; when a merge could go wrong, process
   *    screen-reader-only nodes on their own and leave them out of the merge.
   * 2. Join the visible nodes into one string, with a map from each slice of
   *    that string back to its text node. Number fragments are glued
   *    together, other text is kept apart by a space.
   * 3. Find prices in the joined string. Two fallbacks apply when nothing is
   *    found: a bare number next to a currency icon, and visible digits that
   *    match a hidden accessible price.
   * 4. A price that sits in one text node is processed normally; a price
   *    spanning several nodes is replaced as a unit by processSplitPrice.
   */
  private processCompactElement(el: Element): void {
    const all = this.collectTextNodes(el);

    if (all.length === 0) {
      return;
    }

    // Hidden (screen-reader) nodes must not be merged with visible ones. The
    // check forces style/layout, so it only runs when a merge could actually
    // go wrong: a node that is a complete price by itself (Amazon's offscreen
    // "$9.99") next to other nodes carrying digits. Bare fragments ("$", "9",
    // "99") have no hidden twin to collide with.
    let hidden: Text[] = [];
    let nodes = all;
    let digitNodes = 0;
    let completePrices = 0;

    for (const textNode of all) {
      if (DIGIT.test(textNode.data)) {
        digitNodes++;

        if (PricePatterns.mayContainPrice(textNode.data)) {
          completePrices++;
        }
      }
    }

    if (completePrices > 0 && digitNodes > 1) {
      const cache = new Map<Element, boolean>();

      hidden = all.filter((textNode) => this.isVisuallyHidden(textNode, el, cache));
      if (hidden.length > 0) {
        const hiddenSet = new Set(hidden);

        nodes = all.filter((textNode) => !hiddenSet.has(textNode));
        for (const node of hidden) {
          this.processTextNode(node, false);
        }
      }
    }

    if (nodes.length === 0) {
      return;
    }

    // Build the combined text with a map back to the nodes.
    // Nodes that look like pieces of one number ("$", "5", ".", "99") are
    // glued together; anything else ("Now", "57.8 ¢/ea") is kept apart by a
    // space so neighbouring prices and unit prices cannot fuse.
    const isFragment = (text: string): boolean => FRAGMENT.test(text);
    let combined = '';
    const spans: Array<{ node: Text; start: number; end: number }> = [];
    let prevParent: Node | null = null;

    for (const node of nodes) {
      const data = node.data;
      const newParent = prevParent !== node.parentNode;
      const continues = CONTINUES_NUMBER.test(data);

      if (
        combined &&
        newParent &&
        !isFragment(data) &&
        !continues &&
        !/\s$/.test(combined) &&
        !/^\s/.test(data)
      ) {
        combined += ' ';
      }

      // "<span>5</span><sup>99</sup>" → superscript cents without a separator
      if (TWO_DIGITS.test(data) && ENDS_WITH_DIGIT.test(combined) && newParent) {
        combined += '.';
      }

      spans.push({ node, start: combined.length, end: combined.length + data.length });
      combined += data;
      prevParent = node.parentNode;
    }

    let matches = PricePatterns.findPrices(combined);
    let synthetic = false;

    // Bare grouped number next to a currency icon (Digikala & co.)
    if (matches.length === 0 && this.isIconPrice(el, combined)) {
      const iconMatch = PricePatterns.iconAmountMatch(combined);

      if (iconMatch) {
        synthetic = true;
        matches = [iconMatch];
      }
    }

    // Visible digits with no currency marker of their own, but a hidden
    // accessible price with the same digits ("$9.99" offscreen + "9.99"
    // visible): treat the visible text as that price.
    if (matches.length === 0 && hidden.length > 0) {
      const hiddenMatches = PricePatterns.findPrices(
        hidden.map((textNode) => textNode.data).join(' '),
      );
      const digits = (text: string): string => text.replace(/[^\d۰-۹٠-٩]/g, '');

      if (
        hiddenMatches.length === 1 &&
        digits(combined) === digits(hiddenMatches[0].originalText)
      ) {
        const trimmed = combined.trim();
        const start = combined.indexOf(trimmed);

        synthetic = true;
        matches = [
          {
            ...hiddenMatches[0],
            originalText: trimmed,
            startIndex: start,
            endIndex: start + trimmed.length,
          },
        ];
      }
    }

    for (const match of matches) {
      const covered = spans.filter(
        (span) => span.start < match.endIndex && span.end > match.startIndex,
      );

      if (covered.length === 0) {
        continue;
      }

      if (covered.length === 1 && !synthetic) {
        this.processTextNode(covered[0].node, false);
        continue;
      }

      this.processSplitPrice(
        covered.map((span) => ({
          node: span.node,
          from: Math.max(0, match.startIndex - span.start),
          to: Math.min(span.node.data.length, match.endIndex - span.start),
        })),
        match,
      );
    }
  }

  /**
   * Replace a price spread over several text nodes as one unit.
   *
   * When the nodes' common ancestor holds nothing but this price, its whole
   * content is swapped and the element is marked with UNIT_ATTR. Otherwise
   * the node holding the digits receives the new price and the other covered
   * text is cut out. Either way the change is recorded so restoreOriginal()
   * can put back the exact original nodes. Skipped when the price would not
   * change or a node was already handled or removed from the page.
   */
  private processSplitPrice(nodes: CoveredNode[], match: PriceMatch): void {
    const roundedValue = this.roundPrice(match.value);

    if (roundedValue === match.value) {
      return;
    }

    if (nodes.some((span) => this.touchedNodes.has(span.node) || !span.node.isConnected)) {
      return;
    }

    const newPriceText = PricePatterns.formatPrice(roundedValue, match);
    const replacement = (): Node =>
      this.displayMode === 'highlight'
        ? this.createHighlight(match, newPriceText, roundedValue)
        : document.createTextNode(newPriceText);

    const lca = this.commonAncestor(nodes.map((span) => span.node));
    const normalize = (text: string): string => text.replace(/[\s.,]/g, '');

    if (lca && normalize(lca.textContent || '') === normalize(match.originalText)) {
      // The element holds nothing but this price: swap its whole content so
      // the new text inherits the element's own styling (Amazon's symbol and
      // fraction spans are styled as superscripts — we must not land there).
      const inserted = replacement();
      const originals = Array.from(lca.childNodes).map((child) =>
        this.placementOf(child, [inserted]),
      );

      for (const { node } of originals) {
        lca.removeChild(node);
      }

      lca.appendChild(inserted);
      lca.setAttribute(UNIT_ATTR, '');
      for (const { node } of nodes) {
        this.touchedNodes.add(node);
      }

      this.records.push({ originals, inserted: [inserted], unitElement: lca });
      this.recordChange(match, newPriceText, roundedValue);

      return;
    }

    // Shared container ("<span>Now</span><span>$</span><span>11</span><span>87</span>"):
    // the node carrying the digits hosts the new price, the other covered
    // nodes lose their covered text. Partially covered edge nodes keep the
    // rest of their text.
    const originals: Placement[] = [];
    const inserted: Node[] = [];
    const host =
      nodes.find((covered) => DIGIT.test(covered.node.data.slice(covered.from, covered.to))) ||
      nodes[0];

    for (const span of nodes) {
      const { node, from, to } = span;
      const parent = node.parentNode;

      if (!parent) {
        continue;
      }

      const pieces: Node[] = [];

      if (from > 0) {
        pieces.push(document.createTextNode(node.data.slice(0, from)));
      }

      if (span === host) {
        pieces.push(replacement());
      }

      if (to < node.data.length) {
        pieces.push(document.createTextNode(node.data.slice(to)));
      }

      originals.push(this.placementOf(node, pieces));
      for (const piece of pieces) {
        parent.insertBefore(piece, node);
        inserted.push(piece);
      }

      parent.removeChild(node);
      this.touchedNodes.add(node);
    }

    this.records.push({ originals, inserted });
    this.recordChange(match, newPriceText, roundedValue);
  }

  /** Where a node sits now (parent and next sibling), so restore can put it back there. */
  private placementOf(node: Node, pieces: Node[]): Placement {
    return { node, parent: node.parentNode as Node, next: node.nextSibling, pieces };
  }

  /**
   * The closest element containing all `nodes`, or null when that ancestor
   * is not an element (e.g. a document fragment). `nodes` must not be empty.
   */
  private commonAncestor(nodes: Node[]): Element | null {
    let ancestor: Node | null = nodes[0].parentNode;

    while (ancestor) {
      const candidate = ancestor;

      if (nodes.every((node) => candidate.contains(node))) {
        return candidate.nodeType === Node.ELEMENT_NODE ? (candidate as Element) : null;
      }

      ancestor = ancestor.parentNode;
    }

    return null;
  }

  /**
   * Round every price inside one text node, in the current display mode.
   * Returns true when the node was changed.
   *
   * Skipped when the node was already handled, is detached, has no
   * currency marker, or matches one of the user's exclude patterns.
   * `checkAncestors` is false when the caller already walked down from a
   * vetted root (scan, compact element); mutations pass true.
   */
  private processTextNode(node: Text, checkAncestors = true): boolean {
    if (this.touchedNodes.has(node) || !node.isConnected) {
      return false;
    }

    const originalText = node.data;

    if (!originalText.trim() || !PricePatterns.mayContainPrice(originalText)) {
      return false;
    }

    if (checkAncestors) {
      const parent = node.parentElement;

      if (this.isOurs(node) || (parent && this.shouldSkipElement(parent, true))) {
        return false;
      }
    }

    if (this.rules.excludePatterns.some((pattern) => pattern.test(originalText))) {
      return false;
    }

    const priceMatches = PricePatterns.findPrices(originalText);

    if (priceMatches.length === 0) {
      return false;
    }

    if (this.displayMode === 'highlight') {
      return this.processHighlightMode(node, originalText, priceMatches);
    }

    return this.processReplaceMode(node, originalText, priceMatches);
  }

  /**
   * Replace mode: rewrite the text node's data in place, so no node is added
   * or removed. Matches are applied from the end so earlier indexes stay
   * valid. The original text is recorded for restore.
   */
  private processReplaceMode(
    node: Text,
    originalText: string,
    priceMatches: PriceMatch[],
  ): boolean {
    let modifiedText = originalText;

    for (const match of [...priceMatches].reverse()) {
      const roundedValue = this.roundPrice(match.value);

      if (roundedValue === match.value) {
        continue;
      }

      const newPriceText = PricePatterns.formatPrice(roundedValue, match);

      modifiedText =
        modifiedText.substring(0, match.startIndex) +
        newPriceText +
        modifiedText.substring(match.endIndex);
      this.recordChange(match, newPriceText, roundedValue);
    }

    if (modifiedText === originalText) {
      return false;
    }

    this.records.push({ originals: [], inserted: [], textNode: node, originalText });
    this.touchedNodes.add(node);
    node.data = modifiedText;

    return true;
  }

  /**
   * Highlight mode: replace the text node with plain text pieces and one
   * highlight span per changed price ("Now $5.99!" → "Now ", <span>$6</span>,
   * "!"). The original node is detached, not edited, and recorded so
   * restore can put it back.
   */
  private processHighlightMode(
    node: Text,
    originalText: string,
    priceMatches: PriceMatch[],
  ): boolean {
    const parent = node.parentNode;

    if (!parent) {
      return false;
    }

    const inserted: Node[] = [];
    let lastIndex = 0;

    for (const match of priceMatches) {
      const roundedValue = this.roundPrice(match.value);

      if (roundedValue === match.value) {
        continue;
      }

      if (match.startIndex > lastIndex) {
        inserted.push(document.createTextNode(originalText.substring(lastIndex, match.startIndex)));
      }

      const newPriceText = PricePatterns.formatPrice(roundedValue, match);

      inserted.push(this.createHighlight(match, newPriceText, roundedValue));
      this.recordChange(match, newPriceText, roundedValue);
      lastIndex = match.endIndex;
    }

    if (inserted.length === 0) {
      return false;
    }

    if (lastIndex < originalText.length) {
      inserted.push(document.createTextNode(originalText.substring(lastIndex)));
    }

    const placement = this.placementOf(node, inserted);

    for (const newNode of inserted) {
      parent.insertBefore(newNode, node);
    }

    parent.removeChild(node);
    this.touchedNodes.add(node);

    this.records.push({ originals: [placement], inserted });

    return true;
  }

  /**
   * <span class="pf-highlight" data-pf-original="$5.99">$6</span>
   * Only the honest price is rendered; the listed price is shown in the hover
   * tooltip. textContent is just the honest price, so page scripts that read
   * price text keep working.
   */
  private createHighlight(
    match: PriceMatch,
    newPriceText: string,
    roundedValue: number,
  ): HTMLElement {
    const diff = PricePatterns.priceDifference(match.value, roundedValue);

    const wrapper = document.createElement('span');

    wrapper.className = HIGHLIGHT_CLASS;
    wrapper.setAttribute('data-pf-original', match.originalText);
    wrapper.setAttribute('data-pf-diff', PricePatterns.formatPrice(diff, match));
    wrapper.textContent = newPriceText;

    return wrapper;
  }

  /** Count a rounded price and add it to the list the popup shows. */
  private recordChange(match: PriceMatch, newPriceText: string, roundedValue: number): void {
    this.pricesRounded++;
    this.priceChanges.push({
      original: match.originalText,
      rounded: newPriceText,
      difference: PricePatterns.priceDifference(match.value, roundedValue).toFixed(2),
    });
  }

  /** Keep only the most recent changes; older ones are of no use to the popup. */
  private trimPriceChanges(): void {
    const excess = this.priceChanges.length - MAX_TRACKED_CHANGES;

    if (excess > 0) {
      this.priceChanges.splice(0, excess);
    }
  }

  /**
   * Drop records whose swapped-in content is no longer connected to the
   * document — the site removed that subtree itself, so there's nothing left
   * to restore and no reason to keep it (and everything it references)
   * reachable. Called every PRUNE_EVERY_N_BATCHES mutation batches; this
   * walks every record, so it isn't free.
   */
  private pruneStaleRecords(): void {
    if (this.records.length === 0) {
      return;
    }

    this.records = this.records.filter((record) =>
      record.textNode
        ? record.textNode.isConnected
        : record.inserted.some((node) => node.isConnected),
    );
  }

  /**
   * Forget replace-mode records of text nodes the site has rewritten since:
   * the recorded text is out of date and restoring it would undo the site's
   * own update.
   */
  private forgetRewrittenText(mutations: MutationRecord[]): void {
    const rewritten = new Set<Node>();

    for (const { type, target } of mutations) {
      if (type === 'characterData' && this.touchedNodes.has(target)) {
        rewritten.add(target);
        this.touchedNodes.delete(target);
      }
    }

    if (rewritten.size > 0) {
      this.records = this.records.filter(
        (record) => !record.textNode || !rewritten.has(record.textNode),
      );
    }
  }

  /**
   * When the site re-rendered an element we had swapped as a unit, our
   * content is gone: drop the marker, or the new price would be skipped as
   * "ours" for good. Returns true when `node` was such an element.
   */
  private releaseReplacedUnit(node: Node): boolean {
    if (node.nodeType !== Node.ELEMENT_NODE || !(node as Element).hasAttribute(UNIT_ATTR)) {
      return false;
    }

    const record = this.records.find((candidate) => candidate.unitElement === node);

    if (!record || record.inserted.some((inserted) => inserted.parentNode === node)) {
      return false;
    }

    (node as Element).removeAttribute(UNIT_ATTR);
    this.records = this.records.filter((candidate) => candidate !== record);

    return true;
  }

  /**
   * Handle content added or changed after the first scan (infinite scroll,
   * client-side rendering, price updates).
   *
   * Each batch first checks whether the page turned into (or stopped being)
   * a payment page, then scans added nodes and changed text. Batches that
   * arrive while we are editing the DOM ourselves are ignored, and
   * takeRecords() drops the mutations our own edits caused.
   */
  private setupMutationObserver(): void {
    this.observer = new MutationObserver((mutations) => {
      if (this.isProcessing) {
        return;
      }

      this.forgetRewrittenText(mutations);

      // A single-page checkout can turn the current page into a payment page
      // (new URL or a card form) without reloading. The DOM check is
      // throttled; a URL change is checked immediately.
      const navigated = window.location.href !== this.lastHref;

      if (this.pauseOnPayment) {
        if (navigated || Date.now() - this.lastPaymentCheck > PAYMENT_CHECK_MS) {
          // Once paused, only a navigation lifts the pause
          if ((navigated || !this.paymentPage) && this.refreshPaymentPage()) {
            return;
          }
        } else if (!this.paymentPage) {
          this.schedulePaymentCheck();
        }
      }

      if (!this.isEnabled) {
        return;
      }

      this.isProcessing = true;
      const before = this.priceChanges.length;

      try {
        for (const mutation of mutations) {
          if (mutation.type === 'childList') {
            if (this.releaseReplacedUnit(mutation.target)) {
              this.scan(mutation.target);
              continue;
            }

            for (const node of Array.from(mutation.addedNodes)) {
              if (!this.isOurs(node)) {
                this.scan(node);
              }
            }
          } else if (mutation.type === 'characterData') {
            const target = mutation.target;

            if (target.nodeType === Node.TEXT_NODE && !this.isOurs(target)) {
              this.processTextNode(target as Text);
            }
          }
        }

        if (this.priceChanges.length > before) {
          this.saveStats(this.priceChanges.slice(before));
        }

        this.trimPriceChanges();
        if (++this.mutationBatchesSincePrune >= PRUNE_EVERY_N_BATCHES) {
          this.mutationBatchesSincePrune = 0;
          this.pruneStaleRecords();
        }
      } finally {
        this.observer?.takeRecords();
        this.isProcessing = false;
      }
    });

    this.observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  }

  /**
   * Listen for popup / background messages. Chrome answers through
   * `sendResponse` (returning true keeps the channel open for async
   * replies); Firefox's `browser` API expects a returned Promise instead.
   */
  private setupMessageListener(): void {
    if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
      const { onMessage } = chrome.runtime;
      const listener = (
        message: unknown,
        _sender: unknown,
        sendResponse: (response: unknown) => void,
      ): boolean => {
        this.handleMessage(message, sendResponse);

        return true;
      };

      onMessage.addListener(listener);
      this.cleanups.push(() => onMessage.removeListener(listener));
    } else if (typeof browser !== 'undefined' && browser.runtime?.onMessage) {
      const { onMessage } = browser.runtime;
      const listener = (message: unknown): Promise<unknown> =>
        new Promise((resolve) => {
          this.handleMessage(message, resolve);
        });

      onMessage.addListener(listener);
      this.cleanups.push(() => onMessage.removeListener(listener));
    }
  }

  /** Snapshot of this tab's state, sent back to the popup in most replies. */
  private status(): Record<string, unknown> {
    return {
      enabled: this.isEnabled,
      globalEnabled: this.globalEnabled,
      siteEnabled: this.siteEnabled,
      sitePaused: this.sitePaused,
      siteBlocked: this.siteBlocked,
      blockedSites: this.blockedSites,
      pauseOnPayment: this.pauseOnPayment,
      paymentPage: this.paymentPage,
      paymentReason: this.paymentReason,
      processedCount: this.pricesRounded,
      displayMode: this.displayMode,
      roundingStep: this.roundingStep,
      changes: this.priceChanges,
      isShoppingSite: this.shop !== null,
      shoppingSiteName: this.shop?.name ?? null,
      domain: this.currentDomain,
      ruleErrors: this.rules.errors,
    };
  }

  /**
   * Run one popup / background action and reply exactly once.
   *
   * - `restore` pauses the site for the browser session; `reprocess`, and
   *   enabling the site or the extension, lift that pause.
   * - Actions that change a setting save it to storage, then rescan or
   *   restore the page to match the new enabled state.
   * - Unknown actions reply `{ error: 'Unknown action' }`.
   */
  private handleMessage(rawMessage: unknown, sendResponse: (response: unknown) => void): void {
    const message = (rawMessage || {}) as {
      action?: string;
      mode?: DisplayMode;
      enabled?: boolean;
      blocked?: boolean;
      domain?: string;
    };

    switch (message.action) {
      case 'toggle':
        this.setGlobalEnabled(!this.globalEnabled);
        sendResponse(this.status());
        break;

      case 'setGlobalEnabled':
        this.setGlobalEnabled(message.enabled !== false);
        sendResponse(this.status());
        break;

      case 'reprocess':
        this.setSitePaused(false);
        this.reprocessPage();
        sendResponse({ success: true, ...this.status() });
        break;

      case 'restore':
        this.setSitePaused(true);
        this.restoreOriginal();
        sendResponse({ success: true, ...this.status() });
        break;

      case 'getStatus':
        sendResponse(this.status());
        break;

      case 'setMode': {
        const mode: DisplayMode = message.mode === 'replace' ? 'replace' : 'highlight';

        this.displayMode = mode;
        void this.saveSetting({ displayMode: mode });
        this.reprocessPage();
        sendResponse({ success: true, ...this.status() });
        break;
      }

      case 'setSiteEnabled': {
        const enabled = message.enabled !== false;

        this.siteEnabled = enabled;
        void this.saveSiteSetting(enabled);
        if (enabled) {
          this.setSitePaused(false);
        }

        this.refreshPage();

        sendResponse({ success: true, ...this.status() });
        break;
      }

      case 'setBlocked': {
        this.setBlocked(message.blocked === true, message.domain || this.currentDomain);
        this.refreshPage();

        sendResponse({ success: true, ...this.status() });
        break;
      }

      case 'setPauseOnPayment': {
        this.pauseOnPayment = message.enabled !== false;
        void this.saveSetting({ pauseOnPayment: this.pauseOnPayment });
        this.checkPaymentPage();
        this.refreshPage();

        sendResponse({ success: true, ...this.status() });
        break;
      }

      case 'getStats':
        void this.getStats().then(sendResponse);
        break;

      default:
        sendResponse({ error: 'Unknown action' });
    }
  }

  private setGlobalEnabled(enabled: boolean): void {
    this.globalEnabled = enabled;
    void this.saveSetting({ globalEnabled: enabled });

    if (enabled) {
      this.setSitePaused(false);
    }

    this.refreshPage();
  }

  /** Bring the page in line with the switches: rescan it, or show the originals. */
  private refreshPage(): void {
    if (this.isEnabled) {
      this.reprocessPage();
    } else {
      this.restoreOriginal();
    }
  }

  /**
   * Start over: undo every change, forget cached matches (rules or rounding
   * may have changed) and scan the page again.
   */
  private reprocessPage(): void {
    this.restoreOriginal();
    PricePatterns.clearCache();
    this.processPage();
  }

  /**
   * Undo every change, newest first, touching only the nodes we inserted.
   * When the site has already thrown our nodes away, so are the originals:
   * putting them back would show an outdated price next to the current one.
   */
  public restoreOriginal(): void {
    this.cancelScan();
    this.hideTooltip();
    for (const record of [...this.records].reverse()) {
      if (record.textNode) {
        if (record.textNode.isConnected) {
          record.textNode.data = record.originalText || '';
        }

        continue;
      }

      const live = record.inserted.some((node) => node.isConnected);

      // Last one first, so that a neighbour from the same record is back in place
      for (const { node, parent, next, pieces } of [...record.originals].reverse()) {
        if (live && parent.isConnected) {
          // The neighbour may be gone, or the site added siblings where there were none
          const anchor =
            next?.parentNode === parent
              ? next
              : pieces.find((piece) => piece.parentNode === parent);

          parent.insertBefore(node, anchor ?? null);
        }
      }

      for (const node of record.inserted) {
        node.parentNode?.removeChild(node);
      }

      record.unitElement?.removeAttribute(UNIT_ATTR);
    }

    this.records = [];
    // Nothing is changed any more. Clearing node by node would miss the text
    // nodes inside a swapped element, and a rescan would then skip them.
    this.touchedNodes = new WeakSet();
    this.priceChanges = [];
    this.pricesRounded = 0;
    this.observer?.takeRecords();
  }

  /**
   * Shut down for good (called on `pagehide`, or when a newer copy of the
   * script takes over, see content/index.ts): stop observing and listening,
   * and put the page back as it was.
   */
  public destroy(): void {
    this.destroyed = true;
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }

    if (this.paymentTimer !== null) {
      clearTimeout(this.paymentTimer);
      this.paymentTimer = null;
    }

    this.restoreOriginal();
    for (const cleanup of this.cleanups.splice(0)) {
      try {
        cleanup();
      } catch {
        // The extension was updated or removed: its APIs are gone
      }
    }
  }
}
