/**
 * @fileoverview Boot-level coverage for `./.env` and for invalid server settings. The drop
 * tool's gate reads its flag when its module is imported, before `createApp()` runs, and
 * the full server-config parse runs in `setup()`. Booting the real entry point with Bun's
 * own `.env` loading off leaves the framework's loader — the one a Node process uses — as
 * the only reader, and the server must still apply `OPENMETEO_CLAMP_LIMITS`,
 * `OPENMETEO_DATAFRAME_DROP_ENABLED`, and `CANVAS_DEFAULT_ROW_LIMIT` from the file, let a
 * value already in the environment win, and report a `.env` it cannot load, or an invalid
 * server setting from either source, through the startup banner rather than a stack trace.
 * Each case boots its own process, since the load happens once per process. No upstream
 * request is made.
 * @module tests/integration/index-env-file.int.test
 */

import { describe, expect, it } from 'vitest';
import { bootStdioServer } from '../helpers/stdio-server.js';

describe('settings read from ./.env at boot', () => {
  it('advertises and enforces the strict limit, and registers the drop tool, from ./.env alone', async () => {
    const server = await bootStdioServer({
      env: {
        OPENMETEO_CLAMP_LIMITS: undefined,
        OPENMETEO_DATAFRAME_DROP_ENABLED: undefined,
        CANVAS_DEFAULT_ROW_LIMIT: undefined,
      },
      envFile:
        'OPENMETEO_CLAMP_LIMITS=false\nOPENMETEO_DATAFRAME_DROP_ENABLED=true\nCANVAS_DEFAULT_ROW_LIMIT=500\n',
    });
    try {
      const tools = (await server.request('tools/list', {})).result?.tools ?? [];
      const query = tools.find((t) => t.name === 'openmeteo_dataframe_query');
      expect(query?.inputSchema.properties?.limit).toMatchObject({ maximum: 500 });
      expect(tools.map((t) => t.name)).toContain('openmeteo_dataframe_drop');

      const call = await server.request('tools/call', {
        name: 'openmeteo_dataframe_query',
        arguments: { canvas_id: 'abcdefghij', sql: 'SELECT 1', limit: 501 },
      });
      expect(call.result?.isError).toBe(true);
      expect(call.result?.structuredContent?.error).toMatchObject({
        code: -32602,
        message: expect.stringContaining('500'),
      });
    } finally {
      await server.close();
    }
  });

  it('lets a value already in the environment win over ./.env', async () => {
    const server = await bootStdioServer({
      env: { OPENMETEO_DATAFRAME_DROP_ENABLED: 'false' },
      envFile: 'OPENMETEO_DATAFRAME_DROP_ENABLED=true\n',
    });
    try {
      const names = ((await server.request('tools/list', {})).result?.tools ?? []).map(
        (t) => t.name,
      );
      expect(names).toContain('openmeteo_dataframe_query');
      expect(names).not.toContain('openmeteo_dataframe_drop');
    } finally {
      await server.close();
    }
  });

  it('stops startup with the configuration banner when ./.env exists but cannot be loaded', async () => {
    const boot = bootStdioServer({ envFile: { kind: 'directory' } });
    await expect(boot).rejects.toThrow(
      /^server exited \(1\) before answering:[\s\S]*Configuration error — server failed to start[\s\S]*Failed to load \.env from the working directory\./,
    );
  });
});

/**
 * Boots the server expecting it to refuse to start, and returns what the helper reports:
 * the exit code and everything the server wrote to stderr. `DEBUG` is cleared, since it
 * makes the banner print the stack these cases assert is absent.
 */
async function startupFailure(
  env: Record<string, string | undefined>,
  envFile?: string,
): Promise<string> {
  try {
    const server = await bootStdioServer({
      env: { DEBUG: undefined, ...env },
      ...(envFile !== undefined && { envFile }),
    });
    await server.close();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error(`server started with ${JSON.stringify(env)} and ./.env ${envFile ?? 'absent'}`);
}

describe('an invalid server setting at boot', () => {
  it.each([
    ['OPENMETEO_DATAFRAME_DROP_ENABLED', 'maybe', 'dataframeDropEnabled'],
    ['OPENMETEO_CLAMP_LIMITS', 'maybe', 'clampLimits'],
    ['OPEN_METEO_API_BASE_URL', 'not-a-url', 'apiBaseUrl'],
  ])(
    'stops startup with the configuration banner naming %s, with no stack trace',
    async (name, value, path) => {
      const reported = await startupFailure({ [name]: value });
      expect(reported).toMatch(
        /^server exited \(1\) before answering:[\s\S]*Configuration error — server failed to start/,
      );
      expect(reported).toContain(`- ${name} (${path}):`);
      expect(reported).not.toMatch(/^\s+at /m);
    },
  );

  it('stops startup the same way when the invalid value is set only in ./.env', async () => {
    const reported = await startupFailure(
      { OPENMETEO_DATAFRAME_DROP_ENABLED: undefined },
      'OPENMETEO_DATAFRAME_DROP_ENABLED=maybe\n',
    );
    expect(reported).toMatch(
      /^server exited \(1\) before answering:[\s\S]*Configuration error — server failed to start/,
    );
    expect(reported).toContain('- OPENMETEO_DATAFRAME_DROP_ENABLED (dataframeDropEnabled):');
    expect(reported).not.toMatch(/^\s+at /m);
  });
});
