import { byId, click, openPage, type Store, settle } from './pageHarness';

describe('options', () => {
  test('resetting everything also clears unsaved rule edits', async () => {
    window.confirm = () => true;
    await openPage('options', { customRules: { excludePatterns: ['old'] } });
    const field = byId('ruleExclude') as HTMLTextAreaElement;

    expect(field.value).toBe('old');
    field.value = 'edited';
    field.dispatchEvent(new Event('input'));
    await click('resetAllBtn');
    expect(field.value).toBe('');
    expect(byId('rulesDirty').hidden).toBe(true);
  });

  test('a rounding step can be set and cleared', async () => {
    const sync: Store = {};

    await openPage('options', sync);
    const input = byId('roundingStepInput') as HTMLInputElement;

    for (const [typed, stored] of [
      ['5', 5],
      ['', undefined],
    ] as const) {
      input.value = typed;
      input.dispatchEvent(new Event('change'));
      await settle();
      expect(sync.roundingStep).toBe(stored);
    }
  });
});
