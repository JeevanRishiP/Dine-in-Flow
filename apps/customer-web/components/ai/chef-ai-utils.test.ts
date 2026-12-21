import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildChefAiChatPayload,
  formatChefAiServiceCallLabel,
  mapProposedServiceCallToRequest,
} from './chef-ai-utils.ts';

describe('Chef AI strict payload builder & service-call confirmation helpers', () => {
  const OUTLET_UUID = '71ad00a6-d79b-4035-b563-bf9543fcfa86';
  const SESSION_UUID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const AI_SESSION_UUID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  it('builds strict schema-compliant payload with NO org_id or orgId keys', () => {
    const payload = buildChefAiChatPayload({
      outletId: OUTLET_UUID,
      tableSessionId: SESSION_UUID,
      sessionId: AI_SESSION_UUID,
      message: '  call the waiter  ',
      wishlistDishNames: ['Butter Chicken', '  ', 'Butter Chicken', 'Filter Coffee'],
    });

    assert.equal('org_id' in payload, false);
    assert.equal('orgId' in payload, false);
    assert.deepEqual(payload, {
      outletId: OUTLET_UUID,
      tableSessionId: SESSION_UUID,
      sessionId: AI_SESSION_UUID,
      message: 'call the waiter',
      wishlistDishNames: ['Butter Chicken', 'Filter Coffee'],
    });
  });

  it('drops invalid non-UUID IDs and omits empty wishlistDishNames', () => {
    const payload = buildChefAiChatPayload({
      outletId: 'not-a-uuid',
      tableSessionId: '--',
      sessionId: null,
      message: 'can we get water',
      wishlistDishNames: [],
    });

    assert.deepEqual(payload, {
      message: 'can we get water',
    });
  });

  it('maps proposedServiceCall payloads to waiter-call request bodies cleanly', () => {
    assert.deepEqual(
      mapProposedServiceCallToRequest({
        reasons: ['NAPKINS', 'WATER'],
        label: 'Napkins & Water',
        note: 'Warm water',
      }),
      {
        reasons: ['NAPKINS', 'WATER'],
        note: 'Warm water',
        summary: 'Napkins, Water — "Warm water"',
      },
    );

    assert.deepEqual(
      mapProposedServiceCallToRequest(
        {
          reasons: ['ASSISTANCE'],
          label: 'Call Captain',
        },
        'Baby chair',
      ),
      {
        reasons: ['ASSISTANCE'],
        note: 'Baby chair',
        summary: 'Call Captain — "Baby chair"',
      },
    );

    assert.equal(
      formatChefAiServiceCallLabel(
        { reasons: ['NAPKINS', 'WATER'], label: 'Napkins & Water' },
        'Table T01',
      ),
      '🧻 Napkins & Water · Table T01',
    );
    assert.equal(
      formatChefAiServiceCallLabel({ reasons: ['ASSISTANCE'], label: 'Call Captain' }, null),
      '🔔 Call Captain',
    );
  });
});
