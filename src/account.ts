// Signing in to rftools.io from the agent (openspec mcp-account-sign-in).
//
// connect_account starts the device authorization grant (RFC 8628) and returns
// a link and a code at once; the server then polls in the background, because a
// tool call cannot wait ten minutes for a person. What arrives is an ordinary
// API key, saved where the Python SDK saves its own (`rftools login`), so one
// sign-in serves both. The key and the device code are never in a result, an
// error or a log line.

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { DEFAULT_BASE, USER_AGENT, couldBeKey, type AccountKey, type FetchLike } from './api.ts';
import { CONNECTS_ACCOUNT, DISCONNECTS_ACCOUNT, annotate, composeDescription } from './tool-copy.ts';

/** How this program names itself on the approval page and on the key it gets. */
export const CLIENT_ID = 'rftools-mcp';

const GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code';
const DASHBOARD = 'https://rftools.io/dashboard';
const REQUEST_TIMEOUT_MS = 15_000;

type Env = Record<string, string | undefined>;

// ── The saved key ────────────────────────────────────────────────────────────
// Path, format and permissions are rftools-py's `_credentials.py`.

export function credentialsPath(env: Env = process.env): string {
  const root = process.platform === 'win32'
    ? env.APPDATA || path.join(homedir(), 'AppData', 'Roaming')
    : env.XDG_CONFIG_HOME || path.join(homedir(), '.config');
  return path.join(root, 'rftools', 'credentials.json');
}

interface SavedKey {
  api_key: string;
  key_id?: string;
  label?: string;
  client?: string;
}

/** The saved record, or undefined when there is none that can be used. */
function readSaved(env: Env): SavedKey | undefined {
  try {
    const record = JSON.parse(readFileSync(credentialsPath(env), 'utf8')) as SavedKey | null;
    const key = typeof record?.api_key === 'string' ? record.api_key.trim() : '';
    return couldBeKey(key) ? { ...record, api_key: key } : undefined;
  } catch {
    return undefined;
  }
}

/** The saved key, or '' when there is no usable one. */
export function readSavedKey(env: Env = process.env): string {
  return readSaved(env)?.api_key ?? '';
}

/** Save a key: readable by its owner only, and written whole or not at all. */
export function saveKey(record: SavedKey, env: Env = process.env): void {
  const file = credentialsPath(env);
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true });
  if (process.platform !== 'win32') chmodSync(dir, 0o700);
  const body = {
    api_key: record.api_key,
    key_id: record.key_id ?? null,
    label: record.label ?? null,
    client: record.client ?? null,
    saved_at: new Date().toISOString().replace(/\.\d+Z$/, '+00:00'),
  };
  const temporary = path.join(dir, `.credentials-${randomBytes(6).toString('hex')}.json`);
  try {
    writeFileSync(temporary, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(temporary, file);
  } catch (err) {
    rmSync(temporary, { force: true });
    throw err;
  }
}

// ── The sign-in ──────────────────────────────────────────────────────────────

interface Grant {
  deviceCode: string;
  userCode: string;
  link: string;
  expiresAt: number;
  intervalMs: number;
  /** Settles when the poll now scheduled has been answered. */
  nextPoll: Promise<void>;
}

interface Reply {
  status: number;
  body: Record<string, unknown>;
}

interface ToolText {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

const say = (text: string, isError = false): ToolText => ({
  content: [{ type: 'text', text }],
  ...(isError ? { isError } : {}),
});

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

const PLAN_NAMES: Record<string, string> = { free: 'Free', pro: 'Pro', api: 'API' };

export const ENV_KEY_SET =
  'RFTOOLS_API_KEY is set for this server, and it is used instead of a sign-in. To sign in, remove it from the ' +
  "server's settings and restart the server.";

const EXPIRED =
  'The code ran out before it was approved. If the page said the account holds as many keys as its plan allows, ' +
  `revoke one at ${DASHBOARD} first. Call connect_account again for a new code.`;

export interface AccountOptions {
  baseUrl?: string;
  fetchImpl?: FetchLike;
  env?: Env;
  now?: () => number;
  /** Run `fn` after `ms`, without keeping the process alive for it. */
  schedule?: (fn: () => Promise<void>, ms: number) => void;
}

export class Account implements AccountKey {
  private readonly baseUrl: string;
  private readonly doFetch: FetchLike;
  private readonly env: Env;
  private readonly now: () => number;
  private readonly schedule: (fn: () => Promise<void>, ms: number) => void;
  /** Read once, at start, like the server's own use of it. */
  private readonly environmentKeySet: boolean;

  private grant?: Grant;
  private starting?: Promise<ToolText>;
  /** How the last sign-in ended, when it ended without a key and nobody was told. */
  private ended?: string;
  /** A key that could not be saved: used until the server stops. */
  private unsaved?: { key: string; why: string };

  constructor(opts: AccountOptions = {}) {
    this.env = opts.env ?? process.env;
    this.baseUrl = opts.baseUrl ?? this.env.RFTOOLS_API_BASE ?? DEFAULT_BASE;
    this.doFetch = opts.fetchImpl ?? ((input, init) => fetch(input, init));
    this.now = opts.now ?? (() => Date.now());
    this.schedule = opts.schedule ?? ((fn, ms) => { setTimeout(() => void fn(), ms).unref(); });
    this.environmentKeySet = Boolean(this.env.RFTOOLS_API_KEY?.trim());
  }

  /** The signed-in key, read now: a sign-in from another window counts at once. */
  key(): string {
    // The key belongs to rftools.io, so it is sent nowhere else.
    if (!this.isRftools()) return '';
    return this.unsaved?.key ?? readSavedKey(this.env);
  }

  /** Wait for the poll already scheduled, so a run right after approval has its key. */
  async settle(): Promise<void> {
    await this.grant?.nextPoll;
  }

  async connect(): Promise<ToolText> {
    if (this.environmentKeySet) return say(ENV_KEY_SET);
    if (!this.isRftools()) {
      return say('RFTOOLS_API_BASE points this server at another address, and signing in works with rftools.io only.');
    }
    await this.settle();
    if (this.ended) {
      const text = this.ended;
      this.ended = undefined;
      return say(text);
    }
    if (this.grant) return say(this.waitingText(this.grant));
    this.starting ??= this.checkOrStart().finally(() => { this.starting = undefined; });
    return this.starting;
  }

  disconnect(): ToolText {
    const label = readSaved(this.env)?.label;
    const file = credentialsPath(this.env);
    const had = existsSync(file) || Boolean(this.unsaved);
    this.grant = undefined;
    this.ended = undefined;
    this.unsaved = undefined;
    try {
      rmSync(file, { force: true });
    } catch (err) {
      return say(`The saved key could not be deleted (${code(err)}). Delete this file to disconnect: ${file}`, true);
    }
    const parts = had
      ? [
        'Disconnected. The saved key is deleted from this computer, for the rftools Python SDK too.',
        `The key itself works until you revoke it: ${DASHBOARD}${label ? `, where it is listed as "${label}"` : ''}.`,
      ]
      : ['No account is connected through a sign-in on this computer, so nothing was deleted.'];
    if (this.environmentKeySet) {
      parts.push("RFTOOLS_API_KEY is still used: remove it from the server's settings and restart the server to stop that.");
    }
    return say(parts.join(' '));
  }

  // ── Inside ─────────────────────────────────────────────────────────────────

  private isRftools(): boolean {
    try {
      return new URL(this.baseUrl).origin === new URL(DEFAULT_BASE).origin;
    } catch {
      return false;
    }
  }

  /** One request; null when the service could not be reached. */
  private async send(pathname: string, init: RequestInit): Promise<Reply | null> {
    try {
      const res = await this.doFetch(`${this.baseUrl}${pathname}`, {
        ...init,
        headers: { ...(init.headers as Record<string, string>), 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const body = await res.json().catch(() => null);
      return { status: res.status, body: body && typeof body === 'object' ? body as Record<string, unknown> : {} };
    } catch {
      return null;
    }
  }

  private post(pathname: string, body: unknown): Promise<Reply | null> {
    return this.send(pathname, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
  }

  /** Report the key already here when it works; each sign-in would make another. */
  private async checkOrStart(): Promise<ToolText> {
    const key = this.key();
    if (key) {
      const usage = await this.send('/v1/usage', { method: 'GET', headers: { Authorization: `Bearer ${key}` } });
      if (usage?.status !== 401) return say(this.connectedText(usage));
    }
    return this.start();
  }

  private async start(): Promise<ToolText> {
    const reply = await this.post('/v1/oauth/device/code', { client_id: CLIENT_ID });
    const b = reply?.body ?? {};
    const deviceCode = str(b.device_code);
    const userCode = str(b.user_code);
    const link = str(b.verification_uri_complete) || str(b.verification_uri);
    if (reply?.status !== 200 || !deviceCode || !userCode || !link) {
      const why = str(b.error_description) || str(b.detail) || (reply ? `HTTP ${reply.status}` : 'it did not answer');
      return say(`rftools.io could not start a sign-in: ${why}. Try again shortly.`, true);
    }
    const grant: Grant = {
      deviceCode,
      userCode,
      link,
      expiresAt: this.now() + (Number(b.expires_in) || 600) * 1000,
      intervalMs: (Number(b.interval) || 5) * 1000,
      nextPoll: Promise.resolve(),
    };
    this.grant = grant;
    this.scheduleNext(grant);
    return say(
      `To connect an rftools.io account, open this link:\n${link}\nCode: ${userCode}, valid for ${minutes(grant.expiresAt - this.now())}.\n` +
      'Sign in there, check that the code is the same, and approve it. Approve only a code you asked for. Then say so here.',
    );
  }

  private scheduleNext(grant: Grant): void {
    grant.nextPoll = new Promise((resolve) => {
      this.schedule(async () => {
        await this.poll(grant);
        resolve();
      }, grant.intervalMs);
    });
  }

  private async poll(grant: Grant): Promise<void> {
    if (this.grant !== grant) return; // disconnected meanwhile
    if (this.now() >= grant.expiresAt) return this.end(EXPIRED);
    const reply = await this.post('/v1/oauth/device/token', {
      grant_type: GRANT_TYPE, device_code: grant.deviceCode, client_id: CLIENT_ID,
    });
    if (this.grant !== grant) return;

    const body = reply?.body ?? {};
    if (reply?.status === 200 && couldBeKey(str(body.access_token))) return this.accept(body);

    switch (body.error) {
      case 'access_denied':
        // Two causes, and the service says which: denied, or no room for a key.
        return this.end(`${str(body.error_description) || 'The code was denied on rftools.io.'} No account is connected, and runs without one still work.`);
      case 'expired_token':
        return this.end(EXPIRED);
      case 'slow_down':
        grant.intervalMs = Number(body.interval) > 0 ? Number(body.interval) * 1000 : grant.intervalMs + 5000;
        break;
      case 'invalid_grant':
      case 'invalid_request':
      case 'unsupported_grant_type':
        return this.end('rftools.io refused this sign-in. No account is connected. Call connect_account again for a new code.');
      default:
        // Waiting for approval, or out of reach: the code may yet be approved.
    }
    this.scheduleNext(grant);
  }

  private end(text: string): void {
    this.grant = undefined;
    this.ended = text;
  }

  private accept(body: Record<string, unknown>): void {
    const key = str(body.access_token);
    this.grant = undefined;
    this.unsaved = undefined;
    try {
      saveKey({
        api_key: key,
        key_id: str(body.key_id) || undefined,
        label: str(body.label) || undefined,
        client: str(body.client) || CLIENT_ID,
      }, this.env);
    } catch (err) {
      // The account has given a place to this key, so it is not thrown away.
      this.unsaved = { key, why: code(err) };
    }
  }

  private waitingText(grant: Grant): string {
    const left = grant.expiresAt - this.now();
    return `Still waiting for approval. The same link works for ${minutes(left, 'more ')}:\n${grant.link}\nCode: ${grant.userCode}`;
  }

  private connectedText(usage: Reply | null): string {
    const { tier, allowance, remaining } = usage?.body ?? {};
    const known = usage?.status === 200 && typeof allowance === 'number' && typeof remaining === 'number';
    const n = (v: unknown) => Number(v).toLocaleString('en-US');
    const cost = tier === 'free' ? ' Each simulation uses one; disconnected, one that takes no file uses none.' : '';
    const head = known
      ? `Connected to rftools.io on the ${PLAN_NAMES[str(tier)] ?? str(tier)} plan: ${n(allowance)} API calls a month, ${n(remaining)} left.${cost}`
      : 'An account is connected, but its plan could not be checked just now. Runs use it.';
    const where = this.unsaved
      ? `The key could not be saved on this computer (${this.unsaved.why}: ${credentialsPath(this.env)}), so it works until this server stops.`
      : 'The key is saved on this computer, and the rftools Python SDK uses it too.';
    return `${head} ${where}`;
  }
}

/** "10 minutes", "1 minute": at least one, since the code is still valid. */
function minutes(ms: number, more = ''): string {
  const m = Math.max(1, Math.round(ms / 60_000));
  return `${m} ${more}minute${m === 1 ? '' : 's'}`;
}

/** A file error's code (EACCES), never its message. */
function code(err: unknown): string {
  return (err as { code?: string })?.code ?? 'unknown error';
}

// ── The tools ────────────────────────────────────────────────────────────────

export function registerAccountTools(server: McpServer, account: Account): string[] {
  server.registerTool(
    'connect_account',
    {
      title: 'Connect Account',
      description: composeDescription({
        question: 'Sign in to rftools.io, so that simulations run on your plan.',
        inputs: 'none.',
        example: {},
        returns:
          'A link and a short code to show the user, who approves it in a browser; nothing is pasted or restarted. ' +
          'Call again once they have: the plan and the calls left, or the same code while it waits.',
        notes: 'Call only when the user asks to sign in, or agrees to after a refusal. The key is never shown.',
      }),
      inputSchema: z.object({}),
      annotations: annotate('Connect Account', CONNECTS_ACCOUNT),
    },
    async () => (await account.connect()) as never,
  );

  server.registerTool(
    'disconnect_account',
    {
      title: 'Disconnect Account',
      description: composeDescription({
        question: 'Sign out of rftools.io on this computer.',
        inputs: 'none.',
        example: {},
        returns: 'Confirmation that the saved key is deleted here, and where to revoke it.',
        notes: 'Call only when the user asks. It signs the rftools Python SDK out too.',
      }),
      inputSchema: z.object({}),
      annotations: annotate('Disconnect Account', DISCONNECTS_ACCOUNT),
    },
    async () => account.disconnect() as never,
  );

  return ['connect_account', 'disconnect_account'];
}
