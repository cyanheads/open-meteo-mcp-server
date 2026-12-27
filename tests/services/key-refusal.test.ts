/**
 * @fileoverview Tests for how a refusal over an API key or its plan is told apart from every
 * other Open-Meteo answer: by its status together with how its reason begins, never by
 * either alone. The reasons are verbatim from Open-Meteo's `ApiKeyManagerError`.
 * @module tests/services/key-refusal.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { describe, expect, it } from 'vitest';
import { keyRefusalError } from '@/services/open-meteo/key-refusal.js';

const REQUIRED = 'API key required. Please add &apikey= to the URL.';
const INVALID = 'The supplied API key is invalid.';
const PROFESSIONAL = 'This API endpoint requires the API Professional or Enterprise plan';
const ENTERPRISE = 'This API endpoint requires the API Enterprise plan';
const OVER_QUOTA = 'Your API key is over quota.';

describe('keyRefusalError', () => {
  it('reads a missing key, saying who sets it and never relaying the advice to put it in the URL', () => {
    const error = keyRefusalError(401, REQUIRED);

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ConfigurationError,
      message: 'Open-Meteo requires an API key for this endpoint, and the request carried none.',
      data: { reason: 'api_key_rejected', retryable: false },
    });
    const hint = (error?.data?.recovery as { hint: string } | undefined)?.hint;
    expect(hint).toContain('has to set OPEN_METEO_API_KEY');
    // A key that is set reaches no proxy, so a proxied base URL gets this answer too.
    expect(hint).toContain('a proxy in front of Open-Meteo has to add its own');
    expect(`${error?.message} ${hint}`).not.toContain('apikey=');
  });

  it.each([
    [
      'an invalid key',
      400,
      INVALID,
      JsonRpcErrorCode.ConfigurationError,
      'api_key_rejected',
      "Open-Meteo refused the request's API key as invalid.",
    ],
    [
      'an API of the Professional plan',
      403,
      PROFESSIONAL,
      JsonRpcErrorCode.Forbidden,
      'plan_required',
      'This Open-Meteo API needs the Professional or Enterprise plan, and the plan this server uses does not cover it.',
    ],
    [
      'an API of the Enterprise plan',
      403,
      ENTERPRISE,
      JsonRpcErrorCode.Forbidden,
      'plan_required',
      'This Open-Meteo API needs the Enterprise plan, and the plan this server uses does not cover it.',
    ],
    [
      'a used-up quota',
      403,
      OVER_QUOTA,
      JsonRpcErrorCode.RateLimited,
      'plan_quota_exhausted',
      'The monthly quota of the Open-Meteo plan this server uses is used up.',
    ],
  ])(
    'reads %s, leaving its recovery to the declared entry',
    (_label, status, reported, code, reason, message) => {
      const error = keyRefusalError(status, reported);

      expect(error).toMatchObject({ code, message });
      expect(error?.data).toEqual({ reason, retryable: false });
    },
  );

  it.each([
    ['no reason', 401, undefined],
    ['another 401', 401, 'Unauthorized'],
    ['another 403', 403, 'Blocked by policy'],
    ['another 400', 400, 'Invalid timezone'],
    ['the invalid-key text on another status', 403, INVALID],
    ['the missing-key text on another status', 400, REQUIRED],
    ['the plan text on another status', 400, PROFESSIONAL],
    ['the quota text on another status', 400, OVER_QUOTA],
    ['the quota text on a success', 200, OVER_QUOTA],
    ['the quota text on a server error', 503, OVER_QUOTA],
    [
      'an unknown name that is the text of a refusal',
      400,
      `Invalid value: Cannot initialize ForecastVariable from invalid String value ${INVALID}`,
    ],
    ['a longer word where the wording ends', 400, 'The supplied API key is invalidated.'],
  ])('leaves %s to the other checks', (_label, status, reported) => {
    expect(keyRefusalError(status, reported)).toBeUndefined();
  });
});
