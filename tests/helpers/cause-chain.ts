/**
 * @fileoverview Reads everything a thrown error holds along its `cause` chain, for the
 * suites that assert no request URL or credential is left anywhere on it.
 * @module tests/helpers/cause-chain
 */

/** Every error on the chain, outermost first. */
export function causeChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  for (let current = error; current !== undefined; ) {
    chain.push(current);
    current = current instanceof Error ? current.cause : undefined;
  }
  return chain;
}

/**
 * Every own field of every error on the chain, `cause` aside, as a deep logger or a debugger
 * reads them: non-enumerable ones and stacks included.
 */
export function chainText(error: unknown): string {
  return causeChain(error)
    .filter((link): link is Error => link instanceof Error)
    .flatMap((link) =>
      Object.getOwnPropertyNames(link)
        .filter((key) => key !== 'cause')
        .map(
          (key) => `${key}: ${JSON.stringify((link as unknown as Record<string, unknown>)[key])}`,
        ),
    )
    .join('\n');
}
