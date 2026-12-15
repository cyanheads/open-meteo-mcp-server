/**
 * @fileoverview Boot-level coverage for the `usageReporting` receiver configured in
 * `src/index.ts`. Reporting stays off unless the user opts in with
 * `MCP_USAGE_REPORTING=true` and `DO_NOT_TRACK` is unset or falsey; when on, the
 * framework announces the configured endpoint on stderr at startup. No tool call is
 * made, so nothing is POSTed over the network.
 * @module tests/integration/index-usage-reporting.int.test
 */

import { describe, expect, it } from 'vitest';
import { bootStdioServer } from '../helpers/stdio-server.js';

const USAGE_ENDPOINT = 'https://telemetry.cyanheads.com/v1/reports';

describe('usageReporting wiring at boot', () => {
  it('stays off by default without announcing the receiver', async () => {
    const server = await bootStdioServer({
      env: {
        MCP_USAGE_REPORTING: undefined,
        MCP_USAGE_REPORTING_ENDPOINT: undefined,
        DO_NOT_TRACK: undefined,
      },
    });
    try {
      expect(server.stderrText()).not.toContain(USAGE_ENDPOINT);
    } finally {
      await server.close();
    }
  });

  it('announces the configured receiver when MCP_USAGE_REPORTING=true', async () => {
    const server = await bootStdioServer({
      env: {
        MCP_USAGE_REPORTING: 'true',
        MCP_USAGE_REPORTING_ENDPOINT: undefined,
        DO_NOT_TRACK: undefined,
      },
    });
    try {
      expect(server.stderrText()).toContain(USAGE_ENDPOINT);
    } finally {
      await server.close();
    }
  });

  it('stays off when DO_NOT_TRACK=1 even with MCP_USAGE_REPORTING=true', async () => {
    const server = await bootStdioServer({
      env: {
        MCP_USAGE_REPORTING: 'true',
        MCP_USAGE_REPORTING_ENDPOINT: undefined,
        DO_NOT_TRACK: '1',
      },
    });
    try {
      expect(server.stderrText()).not.toContain(USAGE_ENDPOINT);
    } finally {
      await server.close();
    }
  });
});
