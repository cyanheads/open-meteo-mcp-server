/**
 * @fileoverview Open-Meteo's refusals over an API key or its plan, as the errors the service
 * throws for them. The hosts of a paid plan check the key after reading a request's
 * parameters and before their values, so an invalid key is an HTTP 400 like a misspelled
 * variable. What tells one apart is its status and how its `reason` begins.
 * @module services/open-meteo/key-refusal
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';

interface KeyRefusal {
  readonly code: JsonRpcErrorCode;
  /**
   * What the operator does about it, where the recovery the tools declare for `reason`
   * covers its other cause.
   */
  readonly hint?: string;
  readonly message: string;
  /** The declared entry, in `mcp-server/tools/upstream-error.ts`. */
  readonly reason: 'api_key_rejected' | 'plan_required' | 'plan_quota_exhausted';
  readonly status: number;
  /**
   * Open-Meteo's own wording, anchored at the head: an unknown-name rejection quotes the
   * caller's text, which can be the text of a refusal.
   */
  readonly wording: RegExp;
}

const planRequired = (plan: string) =>
  ({
    code: JsonRpcErrorCode.Forbidden,
    message: `This Open-Meteo API needs the ${plan} plan, and the plan this server uses does not cover it.`,
    reason: 'plan_required',
    status: 403,
  }) as const;

const KEY_REFUSALS: readonly KeyRefusal[] = [
  {
    code: JsonRpcErrorCode.ConfigurationError,
    hint: "Nothing in this call's arguments caused this, and retrying will not clear it. Report it to whoever operates this server, who has to set OPEN_METEO_API_KEY. That key is sent only to open-meteo.com hosts, so a proxy in front of Open-Meteo has to add its own.",
    // Open-Meteo's text says to add the key to the URL, which no caller can do.
    message: 'Open-Meteo requires an API key for this endpoint, and the request carried none.',
    reason: 'api_key_rejected',
    status: 401,
    wording: /^api key required\b/i,
  },
  {
    code: JsonRpcErrorCode.ConfigurationError,
    message: "Open-Meteo refused the request's API key as invalid.",
    reason: 'api_key_rejected',
    status: 400,
    wording: /^the supplied api key is invalid\b/i,
  },
  {
    ...planRequired('Professional or Enterprise'),
    wording: /^this api endpoint requires the api professional\b/i,
  },
  {
    ...planRequired('Enterprise'),
    wording: /^this api endpoint requires the api enterprise\b/i,
  },
  {
    code: JsonRpcErrorCode.RateLimited,
    message: 'The monthly quota of the Open-Meteo plan this server uses is used up.',
    reason: 'plan_quota_exhausted',
    status: 403,
    wording: /^your api key is over quota\b/i,
  },
];

/**
 * The error for a response that refuses the API key or its plan, or `undefined` for any
 * other response. None can clear on a retry, `RateLimited` included: a monthly quota is not
 * a window a backoff outlasts.
 *
 * @param reason - The response body's `reason`, when it carries one.
 */
export function keyRefusalError(status: number, reason: string | undefined): McpError | undefined {
  if (reason === undefined) return;
  const refusal = KEY_REFUSALS.find(
    (candidate) => candidate.status === status && candidate.wording.test(reason),
  );
  if (!refusal) return;
  return new McpError(refusal.code, refusal.message, {
    reason: refusal.reason,
    retryable: false,
    ...(refusal.hint !== undefined && { recovery: { hint: refusal.hint } }),
  });
}
