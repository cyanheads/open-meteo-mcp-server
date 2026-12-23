/**
 * @fileoverview Property-based safety coverage for openmeteo_search_locations.
 * @module tests/fuzz/search-locations.tool.fuzz.test
 */

import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { fuzzTool } from '@cyanheads/mcp-ts-core/testing/fuzz';
import fc from 'fast-check';
import { beforeEach, expect, it, vi } from 'vitest';
import { openmeteoSearchLocationsTool } from '@/mcp-server/tools/definitions/search-locations.tool.js';

const SEATTLE = {
  id: 5809844,
  name: 'Seattle',
  latitude: 47.60621,
  longitude: -122.33207,
  feature_code: 'PPLA2',
  postcodes: ['98101', '', ' ', '4730-010', '__proto__'],
};

const mockGetGeocode = vi.fn();

vi.mock('@/services/open-meteo/open-meteo-service.js', () => ({
  getOpenMeteoService: () => ({ getGeocode: mockGetGeocode }),
}));

beforeEach(() => {
  mockGetGeocode.mockReset();
});

it.each([
  ['every search finds a place', { results: [SEATTLE] }],
  ['no search finds one', {}],
])(
  'keeps the geocoding tool safe across generated and adversarial inputs when %s',
  async (_case, response) => {
    mockGetGeocode.mockResolvedValue(response);

    const report = await fuzzTool(openmeteoSearchLocationsTool, {
      numRuns: 50,
      numAdversarial: 30,
      seed: 20_260_822,
    });

    expect(report.crashes).toHaveLength(0);
    expect(report.leaks).toHaveLength(0);
    expect(report.prototypePollution).toBe(false);
  },
);

it('sends a searchable name cleaned first, then at most once as typed, in each language, and never sends a blank one', async () => {
  mockGetGeocode.mockResolvedValue({});
  const WORDS = ['New', 'York', '9', '上海', 'Å'];
  const SEPARATORS = [
    ' ',
    '\t',
    '\n',
    '\u0085',
    '\u00a0',
    '\u200b',
    '\u200e',
    '\u2060',
    '\u2068',
    '\u3000',
    '\ufeff',
  ];
  const visible = (text: string) => [...text].filter((ch) => !SEPARATORS.includes(ch)).join('');

  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.constantFrom(...WORDS, ',', '-', '?', '🗽', ...SEPARATORS), {
        minLength: 1,
        maxLength: 14,
      }),
      async (pieces) => {
        mockGetGeocode.mockClear();
        const name = pieces.join('');
        const result = await runToolContract(openmeteoSearchLocationsTool, { name });
        const { error } = result.structuredContent as { error: { data: { reason: string } } };
        const sent = mockGetGeocode.mock.calls.map((call) => String(call[0]));

        const comma = pieces.indexOf(',');
        const beforeComma = comma === -1 ? pieces : pieces.slice(0, comma);
        if (!beforeComma.some((piece) => WORDS.includes(piece))) {
          expect(error.data.reason).toBe('blank_name');
          expect(sent).toEqual([]);
          return;
        }

        expect(error.data.reason).toBe('no_results');
        const [cleaned = ''] = sent;
        expect(cleaned.split(' ').join('')).toBe(visible(name));
        expect(cleaned).not.toMatch(/^ | {2}| $/);
        // Both spellings, or the cleaned one alone when it is part of the name as typed, per language.
        const spellings = name.includes(cleaned) ? [cleaned] : [cleaned, name];
        expect(sent).toEqual(name.includes('上海') ? [...spellings, ...spellings] : spellings);
      },
    ),
    { numRuns: 300, seed: 20_261_222 },
  );
});
