/**
 * @fileoverview Boots the real entry point (`src/index.ts`) over stdio from an empty
 * working directory and exchanges JSON-RPC with it. Bun runs it with `--no-env-file`,
 * so the only `.env` reader is the framework's own lazy loader — the path a Node
 * process takes — and a developer's `.env` never leaks in.
 * @module tests/helpers/stdio-server
 */

import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const ENTRY = fileURLToPath(new URL('../../src/index.ts', import.meta.url));
const BUN = process.versions.bun ? process.execPath : 'bun';
const RESPONSE_DEADLINE_MS = 20_000;

/** The parts of an `initialize`, `tools/list`, or `tools/call` response these tests read. */
export interface JsonRpcResponse {
  id?: number;
  result?: {
    instructions?: string;
    isError?: boolean;
    structuredContent?: {
      error?: { code?: number; message?: string; data?: { reason?: string } };
    };
    tools?: {
      name: string;
      description?: string;
      inputSchema: { properties?: Record<string, unknown> };
    }[];
  };
}

/** A booted, initialized server. */
export interface StdioServer {
  /** Kills the server by its PID and removes its working directory. */
  close(): Promise<void>;
  /** The `instructions` its `initialize` answer carried. */
  instructions: string;
  request(method: string, params: unknown): Promise<JsonRpcResponse>;
  /** Everything the child process has written to stderr so far. */
  stderrText(): string;
}

/**
 * Boots the server with `env` laid over the test process's environment — a key set to
 * `undefined` is removed — and, when `envFile` is given, that text as `./.env` in its
 * working directory, or with `{ kind: 'directory' }` a directory there: a `.env` that
 * exists but cannot be loaded. Resolves once `initialize` is answered; rejects with the
 * exit code and everything the server wrote to stderr when it exits before answering.
 */
export async function bootStdioServer(
  options: {
    env?: Record<string, string | undefined>;
    envFile?: string | { kind: 'directory' };
  } = {},
): Promise<StdioServer> {
  const cwd = await mkdtemp(join(tmpdir(), 'om-stdio-boot-'));
  if (typeof options.envFile === 'string') await writeFile(join(cwd, '.env'), options.envFile);
  else if (options.envFile) await mkdir(join(cwd, '.env'));
  const env: NodeJS.ProcessEnv = { ...process.env, MCP_TRANSPORT_TYPE: 'stdio' };
  for (const [name, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) delete env[name];
    else env[name] = value;
  }

  const child: ChildProcessWithoutNullStreams = spawn(BUN, ['--no-env-file', ENTRY], {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const stderr: string[] = [];
  child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk.toString()));

  const pending = new Map<number, (response: JsonRpcResponse) => void>();
  createInterface({ input: child.stdout }).on('line', (line) => {
    if (!line.startsWith('{')) return;
    const message = JSON.parse(line) as JsonRpcResponse;
    if (message.id !== undefined) pending.get(message.id)?.(message);
  });
  // `close`, not `exit`: it fires once stdio has drained, so `stderr` holds all of it.
  const exited = new Promise<never>((_, reject) =>
    child.once('close', (code) =>
      reject(new Error(`server exited (${code}) before answering:\n${stderr.join('')}`)),
    ),
  );

  let nextId = 1;
  const request = (method: string, params: unknown): Promise<JsonRpcResponse> => {
    const id = nextId++;
    const answered = new Promise<JsonRpcResponse>((resolve) => pending.set(id, resolve));
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    const deadline = new Promise<never>((_, reject) =>
      setTimeout(
        () => reject(new Error(`no answer to ${method} within ${RESPONSE_DEADLINE_MS} ms`)),
        RESPONSE_DEADLINE_MS,
      ).unref(),
    );
    return Promise.race([answered, exited, deadline]);
  };
  const close = async () => {
    if (child.pid !== undefined && child.exitCode === null) process.kill(child.pid, 'SIGKILL');
    await rm(cwd, { recursive: true, force: true });
  };

  let initialized: JsonRpcResponse;
  try {
    initialized = await request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'stdio-boot-test', version: '0.0.0' },
    });
  } catch (error) {
    await close();
    throw error;
  }
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  return {
    close,
    instructions: initialized.result?.instructions ?? '',
    request,
    stderrText: () => stderr.join(''),
  };
}
