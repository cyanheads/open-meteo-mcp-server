/**
 * @fileoverview Production-pipeline contract coverage for openmeteo_search_locations.
 * @module tests/integration/search-locations-contract.int.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { toolContractSuite } from '@cyanheads/mcp-ts-core/testing/vitest';
import { describe, expect, it, vi } from 'vitest';
import { openmeteoSearchLocationsTool } from '@/mcp-server/tools/definitions/search-locations.tool.js';

/** Answers only the spellings the index holds, as the geocoder does with whitespace inside a name. */
const mockGetGeocode = vi.fn((name: string) =>
  Promise.resolve(
    !['Seattle', 'West Seattle', '98101'].includes(name)
      ? {}
      : {
          results: [
            {
              id: 5809844,
              name: 'Seattle',
              latitude: 47.60621,
              longitude: -122.33207,
              elevation: 56,
              feature_code: 'PPLA2',
              country_code: 'US',
              country: 'United States',
              admin1: 'Washington',
              admin2: 'King',
              timezone: 'America/Los_Angeles',
              population: 780995,
              postcodes: ['98101', '98102'],
            },
          ],
        },
  ),
);

vi.mock('@/services/open-meteo/open-meteo-service.js', () => ({
  getOpenMeteoService: () => ({ getGeocode: mockGetGeocode }),
}));

toolContractSuite(openmeteoSearchLocationsTool, {
  success: [
    {
      name: 'validates, invokes, and formats a successful geocode call',
      input: { name: 'Seattle' },
      expected: { count: 1 },
    },
    {
      name: 'finds a name pasted with a doubled space and invisible characters around it',
      input: { name: '\u2068West  Seattle\u2069' },
      expected: { count: 1 },
    },
    {
      name: 'reports a postal-code match in the notice',
      input: { name: '98101', country: 'US' },
      expected: { count: 1 },
      assert: (result) => {
        expect(result.structuredContent).toMatchObject({
          notice:
            'Postal-code match: "98101" matched postal code 98101 of the top result, "Seattle" (United States).',
        });
      },
    },
  ],
  errors: [
    {
      name: 'returns the declared dual-surface blank-name envelope',
      input: { name: ', Paris' },
      code: JsonRpcErrorCode.ValidationError,
      reason: 'blank_name',
    },
    {
      name: 'returns the declared dual-surface no-results envelope',
      input: { name: 'NoSuchPlace' },
      code: JsonRpcErrorCode.NotFound,
      reason: 'no_results',
    },
  ],
});

describe('strict input contract', () => {
  it('rejects undeclared root keys before the handler runs', async () => {
    const callsBefore = mockGetGeocode.mock.calls.length;
    const result = await runToolContract(openmeteoSearchLocationsTool, {
      name: 'Seattle',
      undeclared: true,
    } as never);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        message: expect.stringContaining('undeclared'),
      },
    });
    expect(mockGetGeocode).toHaveBeenCalledTimes(callsBefore);
  });
});
