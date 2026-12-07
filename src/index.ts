/**
 * A small client for the platform's public API (`/api/v1`).
 *
 * No dependencies: it needs a `fetch` (Node 18 and later, Deno, Bun, an edge
 * runtime). It is for a program of yours that runs on a server. Do not put an
 * API key into a web page or an app people download: whoever reads the page
 * reads the key.
 *
 *   const client = new Client({ apiKey: process.env.API_KEY!, baseUrl: 'https://…' });
 *   const { project, agents } = await client.projects.create({ name: 'Shop helper' });
 *   const turn = await client.agents.send(agents[0].id, 'Summarise yesterday\'s orders');
 *   console.log(turn.status, turn.text);
 *
 * What it does for you beyond one `fetch` per call:
 *
 *   - Errors are one type, `ApiError`, with the server's `code` to branch on.
 *   - A call that MAKES something (a project, an agent, a message, a run)
 *     carries an `Idempotency-Key`, so sending it twice makes one thing. You may
 *     pass your own; otherwise one is made per call.
 *   - A call is tried again only where the server did nothing: it was too busy
 *     (429 with a short wait), it was switched off (503), or the request never
 *     got an answer and repeating it is safe (a read, or a call with an
 *     Idempotency-Key).
 *   - `agents.send` sends the message and then asks how its turn ended, with
 *     growing pauses, until it has.
 */

// ── Shapes ──────────────────────────────────────────────────────────────────

export type Permission = 'read' | 'write' | 'run' | 'delete';

export interface Me {
  key: { id: string; permissions: Permission[]; projectId: string | null; turnsMay: string[]; dailyTurnLimit: number };
  account: { id: string; name: string; plan: string };
  /**
   * The plan's pace. `requestsPerMinute` and `turnsAtOnce` count all of the account's keys
   * together; `turnsPerDay` is this key's (turns and runs, reset at 00:00 UTC).
   */
  limits: { requestsPerMinute: number; turnsAtOnce: number; turnsPerDay: number };
}

export interface Usage {
  /** The credit left, in whole cents, rounded down. */
  balance: { cents: number; currency: string };
  period: { from: string; to: string };
  totals: { costCents: number; platformCostCents: number; ownKeyCostCents: number; inputTokens: number; outputTokens: number; runCount: number };
  byProject: Array<{ projectId: string | null; projectName: string | null; costCents: number; inputTokens: number; outputTokens: number; runCount: number }>;
  byAgent: Array<{ agentId: string | null; agentName: string | null; projectId: string | null; costCents: number; inputTokens: number; outputTokens: number; runCount: number; lastUsedAt: string | null }>;
}

export interface Project {
  id: string;
  name: string;
  description: string;
  type: string;
  /** `ready`, `provisioning` while the project's workspace is being set up, or `failed`. */
  state: string;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Agent {
  id: string;
  projectId: string;
  name: string;
  description: string;
  type: string;
  status: string;
  model: string | null;
  modelProvider: string | null;
  systemPrompt: string;
  isDefault: boolean;
  createdAt: string;
}

export interface Conversation {
  id: string;
  projectId: string;
  agentId: string | null;
  title: string;
  createdAt: string;
  updatedAt: string;
}

/** How a turn ended. `running` is not an ending. */
export type TurnOutcome = 'done' | 'stopped' | 'failed' | 'workspace_starting' | 'needs_credit' | 'low_balance' | 'lost' | 'waiting_approval';

/**
 * A request a reply left open for the account's owner (`waiting_approval`). It stays open in
 * the app for up to 24 hours. Approved, the platform runs exactly that step and the agent
 * continues in the same conversation with a turn of its own.
 */
export interface TurnApproval {
  id: string;
  /** What the agent asked to do. */
  title: string;
  /** `not_run`: approved, but it could not be run after all; the conversation says why. */
  status: 'pending' | 'approved' | 'denied' | 'expired' | 'not_run';
  /** When an unanswered request closes by itself. */
  expiresAt: string;
  /** The message that carries on after an approval: pass it to `conversations.turn` or `conversations.waitForTurn`. */
  continuedBy?: string;
}

export interface Message {
  id: string;
  role: 'user' | 'assistant' | string;
  text: string;
  outcome: TurnOutcome | null;
  createdAt: string;
}

export interface TurnStatus {
  status: 'running' | TurnOutcome;
  conversationId: string;
  messageId: string;
  reply: { id: string; text: string; createdAt: string } | null;
  /** With `waiting_approval`: what waits for the owner, and what carried on. */
  approvals?: TurnApproval[];
}

/** What `agents.send` resolves to: the turn's ending, with the reply's text ('' when there is none). */
export interface Turn extends TurnStatus {
  status: TurnOutcome;
  text: string;
}

export interface Run {
  id: string;
  projectId: string;
  agentId: string | null;
  /** queued, running, paused, completed, failed, cancelled. */
  status: string;
  startedBy: string;
  startedAt: string | null;
  completedAt: string | null;
}

export interface RunWithResult {
  run: Run;
  result: { summary: string; output: unknown } | null;
}

export interface NewProject { name: string; description?: string; model?: string; modelProvider?: string }
export interface NewAgent { name: string; type?: string; description?: string; systemPrompt?: string; model?: string; modelProvider?: string }
export interface AgentChange { name?: string; description?: string; systemPrompt?: string; status?: 'active' | 'inactive'; model?: string; modelProvider?: string }

export interface SendOptions {
  /** Continue this conversation. Without it a new one is opened. */
  conversationId?: string;
  /** The text is not your own (a customer's mail, a web page). The agent then does less without asking. */
  untrusted?: boolean;
  /** When the balance covers only a short reply: send anyway. */
  acceptShortReply?: boolean;
  idempotencyKey?: string;
}

export interface WaitOptions {
  /** Give up waiting after this long (default 10 minutes). The turn itself goes on. */
  timeoutMs?: number;
  /** Called each time the turn is still running. */
  onPoll?: (status: TurnStatus) => void;
  signal?: AbortSignal;
}

export interface ClientOptions {
  apiKey: string;
  /** The platform's address, for example `https://app.example.com`. `/api/v1` is added. */
  baseUrl: string;
  /** A `fetch` to use instead of the global one. */
  fetch?: typeof fetch;
  /** How long one request may take (default 30 seconds). */
  timeoutMs?: number;
  /** How often a request is tried again where that is safe (default 2). */
  maxRetries?: number;
  userAgent?: string;
}

// ── Errors ──────────────────────────────────────────────────────────────────

/**
 * Every failure of a call. `code` is the server's word for it, for example
 * `invalid_api_key`, `permission_denied`, `not_found`, `invalid_request`,
 * `plan_limit`, `rate_limited`, `daily_limit`, `too_many_turns`,
 * `insufficient_credit`, `low_balance`, `workspace_starting`, `api_off`.
 * `network_error` and `timeout` are this client's own.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** Seconds to wait before trying again, when the server said so. */
  readonly retryAfterSec?: number;
  readonly limit?: number;
  readonly details?: unknown;
  readonly method: string;
  readonly path: string;

  constructor(init: { status: number; code: string; message: string; method: string; path: string; retryAfterSec?: number; limit?: number; details?: unknown }) {
    super(init.message);
    this.name = 'ApiError';
    this.status = init.status;
    this.code = init.code;
    this.method = init.method;
    this.path = init.path;
    if (init.retryAfterSec !== undefined) this.retryAfterSec = init.retryAfterSec;
    if (init.limit !== undefined) this.limit = init.limit;
    if (init.details !== undefined) this.details = init.details;
  }
}

/** `agents.send` or a `wait` gave up waiting. The turn or run goes on: ask again with the ids. */
export class WaitTimeoutError extends Error {
  constructor(message: string, readonly ids: { conversationId?: string; messageId?: string; runId?: string }) {
    super(message);
    this.name = 'WaitTimeoutError';
  }
}

// ── The client ──────────────────────────────────────────────────────────────

interface RequestInitLite {
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  /** Sent as `Idempotency-Key`. With it a repeat is safe. */
  idempotencyKey?: string;
  signal?: AbortSignal;
}

const MAX_RETRY_WAIT_SEC = 30;
/**
 * The pause between two questions of a wait loop: from 1.5 s, growing by half, never more than
 * 8 s. Every question counts against the account's requests a minute, which is 30 on the
 * smallest plan: one waiting turn asks about 8 times a minute.
 */
const POLL_FIRST_MS = 1500;
const POLL_MOST_MS = 8000;

/**
 * One question of a wait loop. A program that waits uses up its account's minute with its own
 * questions; the server's 429 `rate_limited` then names how long to wait (a minute), longer than a
 * request is tried again for. Inside a wait, that is no failure of the turn: the loop waits that
 * long, within its own deadline, and asks again. Any other error, or a wait past the deadline, is
 * thrown as it came.
 */
async function askWhileWaiting<T>(ask: () => Promise<T>, deadline: number, signal?: AbortSignal): Promise<T> {
  for (;;) {
    try {
      return await ask();
    } catch (err) {
      if (!(err instanceof ApiError) || err.status !== 429 || err.code !== 'rate_limited') throw err;
      const waitMs = Math.max(1, err.retryAfterSec ?? 1) * 1000;
      if (Date.now() + waitMs > deadline) throw err;
      await sleep(waitMs, signal);
    }
  }
}
const sleep = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
  if (signal?.aborted) { reject(signal.reason ?? new Error('aborted')); return; }
  const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  const onAbort = () => { clearTimeout(timer); reject(signal?.reason ?? new Error('aborted')); };
  signal?.addEventListener('abort', onAbort, { once: true });
});

function newIdempotencyKey(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  let out = '';
  for (let i = 0; i < 32; i++) out += Math.floor(Math.random() * 16).toString(16);
  return `sdk-${Date.now().toString(16)}-${out}`;
}

const seg = (s: string): string => encodeURIComponent(s);

export class Client {
  readonly #apiKey: string;
  readonly #base: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #maxRetries: number;
  readonly #userAgent: string;

  constructor(options: ClientOptions) {
    if (!options || typeof options.apiKey !== 'string' || options.apiKey.length === 0) throw new TypeError('Client: apiKey is required');
    if (typeof options.baseUrl !== 'string' || !/^https?:\/\//.test(options.baseUrl)) throw new TypeError('Client: baseUrl is required, for example https://app.example.com');
    const f = options.fetch ?? (globalThis as { fetch?: typeof fetch }).fetch;
    if (typeof f !== 'function') throw new TypeError('Client: no fetch in this runtime; pass one as options.fetch');
    this.#apiKey = options.apiKey;
    this.#base = `${options.baseUrl.replace(/\/+$/, '')}/api/v1`;
    this.#fetch = f;
    this.#timeoutMs = options.timeoutMs ?? 30_000;
    this.#maxRetries = Math.max(0, options.maxRetries ?? 2);
    this.#userAgent = options.userAgent ?? 'choreo-sdk/0.1';
  }

  /** Never part of what is printed for this object: `console.log(client)` shows no key. */
  toJSON(): { baseUrl: string } {
    return { baseUrl: this.#base };
  }

  // ── One request ───────────────────────────────────────────────────────────

  async #raw(method: string, path: string, init: RequestInitLite): Promise<Response> {
    const url = new URL(this.#base + path);
    for (const [k, v] of Object.entries(init.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
    const headers: Record<string, string> = { Authorization: `Bearer ${this.#apiKey}`, Accept: 'application/json', 'User-Agent': this.#userAgent };
    if (init.body !== undefined) headers['Content-Type'] = 'application/json';
    if (init.idempotencyKey) headers['Idempotency-Key'] = init.idempotencyKey;
    // A repeat is safe for a read, and for a call the server will carry out at most once.
    const repeatable = method === 'GET' || !!init.idempotencyKey;

    for (let attempt = 0; ; attempt++) {
      const controller = new AbortController();
      const onAbort = () => controller.abort(init.signal?.reason);
      if (init.signal?.aborted) throw init.signal.reason ?? new Error('aborted');
      init.signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => controller.abort(new Error('timeout')), this.#timeoutMs);
      let res: Response;
      try {
        res = await this.#fetch(url, { method, headers, signal: controller.signal, ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) });
      } catch (err) {
        if (init.signal?.aborted) throw init.signal.reason ?? err;
        const timedOut = controller.signal.aborted;
        if (repeatable && attempt < this.#maxRetries) {
          await sleep(Math.min(2000, 300 * 2 ** attempt), init.signal);
          continue;
        }
        throw new ApiError({ status: 0, code: timedOut ? 'timeout' : 'network_error', message: timedOut ? `No answer within ${this.#timeoutMs} ms.` : `The request did not reach the server: ${err instanceof Error ? err.message : String(err)}`, method, path });
      } finally {
        clearTimeout(timer);
        init.signal?.removeEventListener('abort', onAbort);
      }
      if (res.ok) return res;

      const error = await this.#errorOf(res, method, path);
      // Tried again only where the server did nothing and said the wait is short.
      const busy = (res.status === 429 && (error.code === 'rate_limited' || error.code === 'too_many_turns' || error.code === 'workspace_starting')) || (res.status === 503 && repeatable) || (res.status === 409 && error.code === 'request_in_progress');
      const wait = error.retryAfterSec ?? 1;
      if (busy && attempt < this.#maxRetries && wait <= MAX_RETRY_WAIT_SEC && (repeatable || res.status === 429)) {
        await sleep(wait * 1000, init.signal);
        continue;
      }
      throw error;
    }
  }

  async #errorOf(res: Response, method: string, path: string): Promise<ApiError> {
    let body: unknown = null;
    try { body = await res.json(); } catch { /* not JSON: the status alone speaks */ }
    const e = body && typeof body === 'object' ? (body as { error?: unknown }).error : undefined;
    const header = Number(res.headers.get('Retry-After'));
    if (e && typeof e === 'object') {
      const f = e as { code?: unknown; message?: unknown; retryAfterSec?: unknown; limit?: unknown; details?: unknown };
      const retry = typeof f.retryAfterSec === 'number' ? f.retryAfterSec : Number.isFinite(header) && header > 0 ? header : undefined;
      return new ApiError({
        status: res.status,
        code: typeof f.code === 'string' ? f.code : `http_${res.status}`,
        message: typeof f.message === 'string' ? f.message : `The server answered ${res.status}.`,
        method, path,
        ...(retry !== undefined ? { retryAfterSec: retry } : {}),
        ...(typeof f.limit === 'number' ? { limit: f.limit } : {}),
        ...(f.details !== undefined ? { details: f.details } : {}),
      });
    }
    // Not this API's own answer: something in front of it (a proxy, a body that was too large).
    const plain = e !== undefined && typeof e === 'string' ? e : undefined;
    return new ApiError({ status: res.status, code: `http_${res.status}`, message: plain ?? `The server answered ${res.status}.`, method, path, ...(Number.isFinite(header) && header > 0 ? { retryAfterSec: header } : {}) });
  }

  async #json<T>(method: string, path: string, init: RequestInitLite = {}): Promise<T> {
    const res = await this.#raw(method, path, init);
    return (await res.json()) as T;
  }

  // ── The account ───────────────────────────────────────────────────────────

  /** What this key is and may do. */
  me(): Promise<Me> {
    return this.#json<Me>('GET', '/me');
  }

  /** The credit balance, and usage per project and agent (the last 30 days unless you say otherwise). */
  usage(period: { from?: Date | string; to?: Date | string } = {}): Promise<Usage> {
    const iso = (d: Date | string | undefined): string | undefined => (d instanceof Date ? d.toISOString() : d);
    return this.#json<Usage>('GET', '/usage', { query: { from: iso(period.from), to: iso(period.to) } });
  }

  // ── Projects ──────────────────────────────────────────────────────────────

  readonly projects = {
    list: async (opts: { limit?: number; includeArchived?: boolean } = {}): Promise<Project[]> =>
      (await this.#json<{ projects: Project[] }>('GET', '/projects', { query: { limit: opts.limit, includeArchived: opts.includeArchived } })).projects,
    get: async (projectId: string): Promise<Project> =>
      (await this.#json<{ project: Project }>('GET', `/projects/${seg(projectId)}`)).project,
    /** A new project with one agent in it, ready to be sent a message. */
    create: (input: NewProject, opts: { idempotencyKey?: string } = {}): Promise<{ project: Project; agents: Agent[] }> =>
      this.#json('POST', '/projects', { body: input, idempotencyKey: opts.idempotencyKey ?? newIdempotencyKey() }),
    /** Needs the Delete permission. Cannot be undone. */
    delete: async (projectId: string): Promise<void> => {
      await this.#json('DELETE', `/projects/${seg(projectId)}`);
    },
  };

  // ── Agents ────────────────────────────────────────────────────────────────

  readonly agents = {
    list: async (projectId: string): Promise<Agent[]> =>
      (await this.#json<{ agents: Agent[] }>('GET', `/projects/${seg(projectId)}/agents`)).agents,
    get: async (agentId: string): Promise<Agent> =>
      (await this.#json<{ agent: Agent }>('GET', `/agents/${seg(agentId)}`)).agent,
    create: async (projectId: string, input: NewAgent, opts: { idempotencyKey?: string } = {}): Promise<Agent> =>
      (await this.#json<{ agent: Agent }>('POST', `/projects/${seg(projectId)}/agents`, { body: input, idempotencyKey: opts.idempotencyKey ?? newIdempotencyKey() })).agent,
    update: async (agentId: string, change: AgentChange): Promise<Agent> =>
      (await this.#json<{ agent: Agent }>('PATCH', `/agents/${seg(agentId)}`, { body: change })).agent,
    /** Needs the Delete permission. Cannot be undone. */
    delete: async (agentId: string): Promise<void> => {
      await this.#json('DELETE', `/agents/${seg(agentId)}`);
    },
    /** Send a message and return at once with its ids. Ask `conversations.turn` how it ended. */
    sendNoWait: (agentId: string, text: string, opts: SendOptions = {}): Promise<{ conversationId: string; messageId: string; status: 'running' }> =>
      this.#json('POST', `/agents/${seg(agentId)}/messages`, {
        body: { text, conversationId: opts.conversationId, untrusted: opts.untrusted, acceptShortReply: opts.acceptShortReply },
        idempotencyKey: opts.idempotencyKey ?? newIdempotencyKey(),
      }),
    /**
     * Send a message and wait for its turn to end. Resolves with the ending and
     * the reply's text, also when the turn failed or was stopped: look at
     * `status`. Rejects with `WaitTimeoutError` when waiting took too long (the
     * turn goes on), and with `ApiError` when the message could not be sent.
     */
    send: async (agentId: string, text: string, opts: SendOptions & WaitOptions = {}): Promise<Turn> => {
      const sent = await this.agents.sendNoWait(agentId, text, opts);
      return this.conversations.waitForTurn(sent.conversationId, sent.messageId, opts);
    },
  };

  // ── Conversations and turns ───────────────────────────────────────────────

  readonly conversations = {
    list: async (projectId: string, opts: { limit?: number } = {}): Promise<Conversation[]> =>
      (await this.#json<{ conversations: Conversation[] }>('GET', `/projects/${seg(projectId)}/conversations`, { query: { limit: opts.limit } })).conversations,
    /** Oldest first. `after` is a message id: what came after it. */
    messages: async (conversationId: string, opts: { after?: string; limit?: number } = {}): Promise<Message[]> =>
      (await this.#json<{ messages: Message[] }>('GET', `/conversations/${seg(conversationId)}/messages`, { query: { after: opts.after, limit: opts.limit } })).messages,
    /** `running`, or how the turn of that message ended, with the reply. */
    turn: (conversationId: string, messageId: string, opts: { signal?: AbortSignal } = {}): Promise<TurnStatus> =>
      this.#json('GET', `/conversations/${seg(conversationId)}/turns/${seg(messageId)}`, { signal: opts.signal }),
    waitForTurn: async (conversationId: string, messageId: string, opts: WaitOptions = {}): Promise<Turn> => {
      const deadline = Date.now() + (opts.timeoutMs ?? 10 * 60_000);
      let pause = POLL_FIRST_MS;
      for (;;) {
        const status = await askWhileWaiting(() => this.conversations.turn(conversationId, messageId, { signal: opts.signal }), deadline, opts.signal);
        if (status.status !== 'running') return { ...status, status: status.status, text: status.reply?.text ?? '' };
        opts.onPoll?.(status);
        if (Date.now() + pause > deadline) {
          throw new WaitTimeoutError('The turn is still running. Ask again with conversations.turn(conversationId, messageId).', { conversationId, messageId });
        }
        await sleep(pause, opts.signal);
        pause = Math.min(POLL_MOST_MS, Math.round(pause * 1.5));
      }
    },
    /** Stop the turn that is running in a conversation. Resolves to whether one was. */
    stop: async (conversationId: string): Promise<boolean> =>
      (await this.#json<{ stopped: boolean }>('POST', `/conversations/${seg(conversationId)}/stop`, { body: {} })).stopped,
  };

  // ── Runs ──────────────────────────────────────────────────────────────────

  readonly runs = {
    start: async (projectId: string, input: { agentId: string; input?: string }, opts: { idempotencyKey?: string } = {}): Promise<Run> =>
      (await this.#json<{ run: Run }>('POST', `/projects/${seg(projectId)}/runs`, { body: input, idempotencyKey: opts.idempotencyKey ?? newIdempotencyKey() })).run,
    list: async (projectId: string, opts: { limit?: number } = {}): Promise<Run[]> =>
      (await this.#json<{ runs: Run[] }>('GET', `/projects/${seg(projectId)}/runs`, { query: { limit: opts.limit } })).runs,
    get: (runId: string, opts: { signal?: AbortSignal } = {}): Promise<RunWithResult> =>
      this.#json('GET', `/runs/${seg(runId)}`, { signal: opts.signal }),
    cancel: async (runId: string): Promise<Run> =>
      (await this.#json<{ run: Run }>('POST', `/runs/${seg(runId)}/cancel`, { body: {} })).run,
    /** Wait until a run is no longer queued or running. A paused run waits for a click in the app: it is returned as it is. */
    wait: async (runId: string, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<RunWithResult> => {
      const deadline = Date.now() + (opts.timeoutMs ?? 10 * 60_000);
      let pause = POLL_FIRST_MS;
      for (;;) {
        const got = await askWhileWaiting(() => this.runs.get(runId, { signal: opts.signal }), deadline, opts.signal);
        if (got.run.status !== 'queued' && got.run.status !== 'running') return got;
        if (Date.now() + pause > deadline) throw new WaitTimeoutError('The run is still going. Ask again with runs.get(runId).', { runId });
        await sleep(pause, opts.signal);
        pause = Math.min(POLL_MOST_MS, Math.round(pause * 1.5));
      }
    },
  };

  // ── A project's data tables and files (read only) ─────────────────────────

  readonly data = {
    /** The project's databases. `available` is false while the project's own store cannot be reached. */
    databases: (projectId: string): Promise<{ available: boolean; databases: unknown[] }> =>
      this.#json('GET', `/projects/${seg(projectId)}/data`),
    schema: (projectId: string, databaseId: string): Promise<unknown> =>
      this.#json('GET', `/projects/${seg(projectId)}/data/${seg(databaseId)}/schema`),
    rows: (projectId: string, databaseId: string, table: string, opts: { limit?: number; offset?: number } = {}): Promise<unknown> =>
      this.#json('GET', `/projects/${seg(projectId)}/data/${seg(databaseId)}/tables/${seg(table)}/rows`, { query: { limit: opts.limit, offset: opts.offset } }),
  };

  readonly files = {
    /** What is in a folder of the project's workspace ('' is its top). */
    list: (projectId: string, path = ''): Promise<unknown> =>
      this.#json('GET', `/projects/${seg(projectId)}/files`, { query: { path: path || undefined } }),
    /** One file, as bytes. */
    download: async (projectId: string, path: string): Promise<{ bytes: Uint8Array; contentType: string }> => {
      const res = await this.#raw('GET', `/projects/${seg(projectId)}/files/content`, { query: { path } });
      return { bytes: new Uint8Array(await res.arrayBuffer()), contentType: res.headers.get('Content-Type') ?? 'application/octet-stream' };
    },
  };
}
