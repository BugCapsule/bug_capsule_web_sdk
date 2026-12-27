import { it } from 'node:test';
import assert from 'node:assert/strict';
import { cardSpans } from '../../packages/web/src/experience/normalize.js';

it('counts supplementary digits once and preserves UTF-16 bounds', () => {
  for (const card of ['𝟒' + '𝟏'.repeat(15), '𝟒𝟏𝟏𝟏 1111 1111 1111', '٤١١١ 𝟏𝟏𝟏𝟏 1111 1111']) {
    assert.deepEqual(cardSpans('🛍 ' + card + ' ok'), [[3, 3 + card.length]]);
  }
  assert.deepEqual(cardSpans('𝟒' + '𝟏'.repeat(14) + '𝟐'), []);
});
