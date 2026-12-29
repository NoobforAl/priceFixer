import { byId, click, openPage, type Store } from './pageHarness';

const isOn = (id: string): boolean => byId(id).getAttribute('aria-checked') === 'true';

/** A content script that keeps its own copy of the state. */
function contentScript(state: Store): (message: Store) => unknown {
  return ({ action, domain, blocked }) => {
    if (action === 'setBlocked') {
      const others = (state.blockedSites as string[]).filter((d) => d !== domain);

      state.blockedSites = blocked ? [...others, domain] : others;
      state.siteBlocked = (state.blockedSites as string[]).length > 0;
    }

    return { ...state };
  };
}

describe('popup', () => {
  test('without a content script, the switches show storage and toggle both ways', async () => {
    const sync: Store = { globalEnabled: false, pauseOnPayment: false, displayMode: 'replace' };

    await openPage('popup', sync);
    expect([isOn('globalSwitch'), isOn('paymentSwitch'), isOn('modeReplace')]).toEqual([
      false,
      false,
      true,
    ]);

    await click('globalSwitch');
    expect(sync.globalEnabled).toBe(true);
    expect(isOn('globalSwitch')).toBe(true);
    await click('globalSwitch');
    expect(sync.globalEnabled).toBe(false);
    await click('paymentSwitch');
    expect(sync.pauseOnPayment).toBe(true);
  });

  test('"Unblock this site" also drops a parent domain that blocks it', async () => {
    const state = { enabled: false, globalEnabled: true, siteEnabled: true, siteBlocked: true };
    const answer = contentScript({ ...state, blockedSites: ['shop.com'], changes: [] });
    const sendMessage = await openPage('popup', {}, answer);

    expect(byId('blockSiteBtn').textContent).toBe('Unblock this site');
    await click('blockSiteBtn');
    expect(sendMessage).toHaveBeenCalledWith(1, {
      action: 'setBlocked',
      domain: 'shop.com',
      blocked: false,
    });
    expect(byId('blockSiteBtn').textContent).toBe('Block this site');
  });

  test('without a content script, a site can be blocked and unblocked again', async () => {
    const sync: Store = {};

    await openPage('popup', sync);
    await click('securityToggle');
    await click('blockSiteBtn');
    expect(sync.blockedSites).toEqual(['smile.shop.com']);
    await click('blockSiteBtn');
    expect(sync.blockedSites).toEqual([]);
  });

  test('on a page without a domain, saving rules stores no nameless site', async () => {
    const sync: Store = {};

    await openPage('popup', sync, undefined, 'about:blank');
    await click('rulesToggle');
    (byId('ruleSelectors') as HTMLTextAreaElement).value = '.x';
    (byId('ruleSelectorsAll') as HTMLTextAreaElement).value = '.all';
    await click('rulesSave');
    expect(sync.customRules).toMatchObject({ excludeSelectors: { '*': ['.all'] } });
    expect(Object.keys((sync.customRules as { excludeSelectors: Store }).excludeSelectors)).toEqual(
      ['*'],
    );
  });
});
