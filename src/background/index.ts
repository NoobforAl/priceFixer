/**
 * Background script for Price Fixer extension
 * Handles extension lifecycle and communication
 */

interface TabState {
  enabled: boolean;
  processedCount: number;
}

interface BackgroundMessage {
  action: string;
  enabled?: boolean;
  processedCount?: number;
  domain?: string;
  paused?: boolean;
}

type MessageResponse = TabState | { success: true } | { paused: boolean } | { error: string };

/**
 * One API object. Firefox defines both `chrome` and `browser`: registering on
 * each would run every handler twice and inject the content script twice.
 */
function getApi(): typeof chrome | null {
  if (typeof chrome !== 'undefined' && chrome.runtime) {
    return chrome;
  }

  if (typeof browser !== 'undefined' && browser.runtime) {
    return browser;
  }

  return null;
}

const api = getApi();

export class PriceFixerBackground {
  private tabStates: Map<number, TabState> = new Map();

  constructor() {
    this.openSessionStorage();
    this.setupEventListeners();
  }

  /**
   * storage.session is closed to content scripts by default; they keep the
   * "originals shown on this site" flag there. Browsers without
   * setAccessLevel use the getSitePaused / setSitePaused messages instead.
   */
  private openSessionStorage(): void {
    api?.storage?.session
      ?.setAccessLevel?.({ accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS' })
      .catch(() => {
        // Content scripts fall back to messages
      });
  }

  private setupEventListeners(): void {
    if (!api) {
      return;
    }

    api.runtime.onInstalled.addListener((details) => {
      if (details.reason === 'install') {
        this.showWelcomeNotification();
      }

      void this.injectIntoOpenTabs();
    });

    api.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
      if (changeInfo.status === 'complete' && tab.url) {
        this.initializeTabState(tabId);
      }
    });

    api.tabs.onRemoved.addListener((tabId) => {
      this.tabStates.delete(tabId);
    });

    // Returning true keeps the channel open for the asynchronous replies
    api.runtime.onMessage.addListener((message, sender, sendResponse) => {
      void this.handleMessage(message, sender, sendResponse);

      return true;
    });

    // Keyboard shortcut (Firefox for Android has no commands API)
    api.commands?.onCommand.addListener((command) => {
      if (command === 'toggle-extension') {
        void this.toggleActiveTab();
      }
    });
  }

  /** Shown only when the optional `notifications` permission was granted. */
  private showWelcomeNotification(): void {
    api?.notifications?.create('welcome', {
      type: 'basic',
      iconUrl: 'icons/icon-128.png',
      title: 'Price Fixer Installed!',
      message: 'Automatically rounds up prices on web pages.',
    });
  }

  /**
   * Content scripts are only injected into pages loaded after the extension
   * was installed/updated. Inject into tabs that are already open so the
   * popup works immediately instead of silently failing until a reload.
   */
  private async injectIntoOpenTabs(): Promise<void> {
    if (!api?.scripting) {
      return;
    }

    try {
      const tabs = await api.tabs.query({ url: ['http://*/*', 'https://*/*'] });

      for (const tab of tabs) {
        if (!tab.id || tab.discarded) {
          continue;
        }

        api.scripting
          .executeScript({ target: { tabId: tab.id }, files: ['content.js'] })
          .catch(() => {
            // Tab cannot be scripted (store pages, missing host permission, etc.)
          });
      }
    } catch {
      // tabs API unavailable
    }
  }

  private initializeTabState(tabId: number): void {
    if (!this.tabStates.has(tabId)) {
      this.tabStates.set(tabId, {
        enabled: true,
        processedCount: 0,
      });
    }
  }

  private async handleMessage(
    message: BackgroundMessage,
    sender: chrome.runtime.MessageSender,
    sendResponse: (response: MessageResponse) => void,
  ): Promise<void> {
    const tabId = sender.tab?.id;

    if (!tabId) {
      sendResponse({ error: 'No tab ID' });

      return;
    }

    switch (message.action) {
      case 'getTabState':
        sendResponse(this.getTabState(tabId));
        break;

      case 'updateTabState':
        this.tabStates.set(tabId, {
          enabled: message.enabled ?? true,
          processedCount: message.processedCount || 0,
        });

        sendResponse({ success: true });
        break;

      case 'getSitePaused': {
        const paused = await this.readPausedSites();

        sendResponse({ paused: paused[message.domain ?? ''] === true });
        break;
      }

      case 'setSitePaused':
        await this.writeSitePaused(message.domain ?? '', message.paused === true);
        sendResponse({ success: true });
        break;

      default:
        sendResponse({ error: 'Unknown action' });
    }
  }

  private async readPausedSites(): Promise<Record<string, boolean>> {
    try {
      const result = await api?.storage.session.get(['pausedSites']);

      return (result?.pausedSites || {}) as Record<string, boolean>;
    } catch {
      return {};
    }
  }

  private async writeSitePaused(domain: string, paused: boolean): Promise<void> {
    const pausedSites = await this.readPausedSites();

    if (paused) {
      pausedSites[domain] = true;
    } else {
      delete pausedSites[domain];
    }

    try {
      await api?.storage.session.set({ pausedSites });
    } catch {
      // Session storage not available
    }
  }

  private async toggleActiveTab(): Promise<void> {
    try {
      const tabs = await api?.tabs.query({ active: true, currentWindow: true });
      const tabId = tabs?.[0]?.id;

      if (tabId) {
        await api?.tabs.sendMessage(tabId, { action: 'toggle' });
      }
    } catch {
      // Tab might not have content script injected
    }
  }

  private getTabState(tabId: number): TabState {
    return this.tabStates.get(tabId) || { enabled: true, processedCount: 0 };
  }
}

new PriceFixerBackground();
