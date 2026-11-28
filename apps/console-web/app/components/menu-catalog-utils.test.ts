import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PREFERENCE_TAXONOMY } from '@dineflow/contracts';
import {
  computeComboDiscountedTotalPaise,
  getPreferenceLabel,
  getPreferenceValueLabel,
  getPreferenceValuesForKey,
  isComboCategoryName,
  paiseToRupeesInput,
  rupeesInputToPaise,
} from './menu-catalog-utils.ts';

describe('menu-catalog-utils - Preference Taxonomy & Combo Builder Helpers', () => {
  it('exposes all 16 canonical preference keys and their options', () => {
    assert.equal(PREFERENCE_TAXONOMY.length, 16);
    const spiceOptions = getPreferenceValuesForKey('SPICE_LEVEL');
    assert.ok(spiceOptions.some((o) => o.value === 'MILD'));
    assert.ok(spiceOptions.some((o) => o.value === 'EXTRA_HOT'));
    assert.deepEqual(getPreferenceValuesForKey(null), []);
    assert.deepEqual(getPreferenceValuesForKey('UNKNOWN_KEY'), []);
    assert.equal(getPreferenceLabel('OIL_LEVEL'), 'Oil Level');
    assert.equal(getPreferenceLabel(null), 'None');
    assert.equal(getPreferenceValueLabel('BUTTER_FINISHING', 'NO_BUTTER'), 'No Butter');
  });

  it('converts rupee strings to integer paise cleanly without float drift', () => {
    assert.equal(rupeesInputToPaise('35'), 3500);
    assert.equal(rupeesInputToPaise('19.99'), 1999);
    assert.equal(rupeesInputToPaise('-10'), 0);
    assert.equal(rupeesInputToPaise('invalid'), 0);
    assert.equal(paiseToRupeesInput(3500), '35');
    assert.equal(paiseToRupeesInput(1950), '19.5');
    assert.equal(paiseToRupeesInput(0), '0');
  });

  it('detects combo categories and calculates integer combo bundle totals', () => {
    assert.equal(isComboCategoryName('Combos'), true);
    assert.equal(isComboCategoryName('Thalis & Combo Meals'), true);
    assert.equal(isComboCategoryName('Main Course'), false);

    const summary = computeComboDiscountedTotalPaise(
      [
        { default_quantity: 1, price_paise: 38000 },
        { default_quantity: 2, price_paise: 7000 },
      ],
      1000,
    );
    assert.equal(summary.constituentSumPaise, 52000);
    assert.equal(summary.suggestedBundlePaise, 46800);
  });
});
