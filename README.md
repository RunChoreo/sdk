# Choreo SDK

A small TypeScript client for the public API of [Choreo](https://runchoreo.com/), the AI agent platform: `/api/v1`.
One file, no dependencies. It needs a `fetch`: Node 18 or later, Deno, Bun, or an edge runtime.

What the API can do, call by call: [the Developers page](https://runchoreo.com/developers) and the
[OpenAPI description](https://runchoreo.com/openapi.json).

It is for a program of yours that runs on a server. **Never put an API key into a web page or an
app people download.** Whoever can read the page can read the key.

## Start

1. In the app, open **More → Account & Security → API keys** and make a key. Tick what it may do.
   The key is shown once: copy it into wherever your program keeps its secrets.
2. Get the client. It is not on npm yet. Until it is, copy [`src/index.ts`](src/index.ts) into your
   project, for example as `choreo.ts`. It is one file and imports nothing.
3. Use it:

```ts
import { Client } from './choreo';

const client = new Client({
  apiKey: process.env.API_KEY!,
  baseUrl: 'https://app.example.com',   // the address you open the app at
});

const { project, agents } = await client.projects.create({ name: 'Shop helper' });
const turn = await client.agents.send(agents[0].id, "Summarise yesterday's orders");
console.log(turn.status, turn.text);
```

## What a key may do

A key has up to four permissions, ticked when it is made. A call without its permission answers
`403 permission_denied`.

| Permission | Calls |
|---|---|
| Read | `me`, `usage`, every `list` and `get`, `conversations.messages`, `conversations.turn`, `data.*`, `files.*` |
| Create and change | `projects.create`, `agents.create`, `agents.update` |
| Run agents | `agents.send`, `agents.sendNoWait`, `conversations.stop`, `runs.start`, `runs.cancel` |
| Delete | `projects.delete`, `agents.delete` |

Reading an answer is reading: `agents.send` waits for the turn's ending and `runs.wait` for the
run's, and both need **Read** beside **Run agents**. A key with Run alone can send and start, with
`agents.sendNoWait` and `runs.start`, and cannot ask what came of it.

A key can be limited to **one project**. It then sees that project only, cannot make projects, and
cannot read the account's usage.

A key reaches the projects of its own account. A project of another account that you are a guest
of is not reachable with a key.

**A key cannot:** make or revoke keys, change billing, manage connections or stored passwords,
answer an approval, or change a project's permission settings.

## Sending a message

```ts
// Send and wait for the turn to end.
const turn = await client.agents.send(agentId, 'Draft a reply to the last ticket');
if (turn.status === 'done') console.log(turn.text);

// Continue the same conversation.
await client.agents.send(agentId, 'Shorter, please', { conversationId: turn.conversationId });

// Or send and come back later.
const sent = await client.agents.sendNoWait(agentId, 'Run the weekly report');
const status = await client.conversations.turn(sent.conversationId, sent.messageId);
```

`turn.status` is how the turn ended:

| Status | Meaning |
|---|---|
| `done` | The agent answered. An answer that says "I could not do that" is still `done`. |
| `stopped` | It was stopped. The text is what had been written. |
| `failed` | The turn broke. Send the message again to retry. |
| `workspace_starting` | The account's server was starting. Nothing ran. Try again in a few minutes. |
| `needs_credit`, `low_balance` | The account could not pay for it. Nothing ran. |
| `lost` | The server went away with the turn in it. |
| `waiting_approval` | The reply ended with a request that waits for your approval in the app, for up to 24 hours. See below. |

`agents.send` resolves for all of these: look at `status`. It rejects with `ApiError` when the
message could not be sent at all, and with `WaitTimeoutError` when the turn is still running after
ten minutes (the turn goes on: ask again with `conversations.turn`).

### Nobody is at the screen

In the app, an agent that wants to do something risky shows a card and waits for a click. A
program cannot click. So a key's message **does not wait at a card**. The request is left open
in the app for 24 hours and the turn ends as `waiting_approval`:

```ts
const turn = await client.agents.send(agentId, 'Pause the summer campaign');
if (turn.status === 'waiting_approval') {
  // turn.approvals: [{ id, title, status: 'pending', expiresAt }]
  // Someone approves it in the app. Then ask again:
  const again = await client.conversations.turn(turn.conversationId, turn.messageId);
  const next = again.approvals?.find((a) => a.continuedBy);
  if (next) console.log((await client.conversations.waitForTurn(turn.conversationId, next.continuedBy!)).text);
}
```

Approved, the platform runs exactly that step and the agent continues in the same conversation,
in a turn of its own (`continuedBy` is its message id). Denied or left for 24 hours, nothing runs.
A step that cannot be kept that way (computer mode, a phone call, a stored password) is refused,
and the agent says in its answer what it could not do.

When you make a key you can allow its turns to **write files** and to **run code**, so those do
not wait. Sending mail, deleting files, browsing the web, computer mode, phone calls and stored
passwords can never be allowed for a key: the first three wait for your approval each time, the
last three are refused.

Four things to know about them:

- **Run code** comes in two kinds, and a key has one or neither. The careful one
  (`code.execute`) covers code our command check finds nothing in. A command it flags, or one
  that names the platform's own credentials, is refused: nobody is there to look at it first.
- **Run any code** (`code.execute.any`) works as a schedule does. Choose it only for a key you
  keep safe: whoever holds the key can then run anything in the project's server. Our check still
  stops the commands it rates dangerous.
- They are about what would otherwise ask. A project whose own settings let its agents write
  files or run code without asking does so for a key's message as it does for yours.
- They apply to messages. The steps of a run follow the project's settings alone: a step that
  would show a card is refused.

### Text that is not yours

If the text comes from somebody else (a customer's mail, a web page, a form), say so:

```ts
await client.agents.send(agentId, customerMail, { untrusted: true });
```

The agent then treats the turn as one that has read outside content, and does less without asking.

## Making something at most once

Every call that makes something (`projects.create`, `agents.create`, `agents.send`,
`agents.sendNoWait`, `runs.start`) carries an `Idempotency-Key`. If the connection breaks and the
call is sent again, the server answers with the first call's result and makes nothing twice.

The client makes a key per call. To make your own retries safe across restarts of your program,
pass one:

```ts
await client.agents.send(agentId, text, { idempotencyKey: `ticket-${ticket.id}-reply` });
```

The same key with a different request answers `422 idempotency_key_reused`.

## Errors

```ts
import { ApiError } from './choreo';

try {
  await client.projects.create({ name: 'One more' });
} catch (err) {
  if (err instanceof ApiError && err.code === 'plan_limit') { /* … */ }
  else throw err;
}
```

| `code` | Status | Meaning |
|---|---|---|
| `invalid_api_key` | 401 | The key is missing, wrong, revoked or ended. |
| `permission_denied` | 403 | The key lacks the permission, or is limited to one project. |
| `plan_limit` | 403 | The plan's number of projects, agents or runs is reached. |
| `not_found` | 404 | No such thing, or it is not yours. |
| `invalid_request` | 400 | A field is missing or wrong. The message says which. |
| `insufficient_credit`, `low_balance` | 402 | The account cannot pay for the turn. |
| `rate_limited` | 429 | Too many requests. `retryAfterSec` says how long to wait. |
| `too_many_turns` | 429 | The account's keys have as many turns running as its plan allows at once. |
| `daily_limit` | 429 | The key has started its turns for today (UTC). |
| `workspace_starting` | 429 | The account's server is starting. |
| `idempotency_key_reused` | 422 | That `Idempotency-Key` belongs to another request. |
| `request_in_progress` | 409 | The first call with that `Idempotency-Key` is still running. |
| `conflict` | 409 | It cannot be done in that state. The message says why: an agent that has runs cannot be deleted. |
| `api_off` | 503 | The API is switched off for the moment. |
| `network_error`, `timeout` | 0 | The request got no answer. |

The client tries a call again by itself only where that is safe: a read that got no answer, a
call with an `Idempotency-Key` that got no answer, and a short `rate_limited`, `too_many_turns` or
`workspace_starting`. A change or a delete that got no answer is not tried again, because it may
have been made.

## Limits

Each plan has its own pace. Requests a minute and turns at once count all of an account's keys
together. Turns a day count each key, and a key can be made with a lower number. A run counts as a
turn. `client.me()` answers the numbers of your own key under `limits`.

| Plan | Keys | Requests a minute | Turns at once | Turns a day, per key |
| --- | --- | --- | --- | --- |
| Solo | 2 | 30 | 1 | 100 |
| Team | 5 | 60 | 2 | 300 |
| Scale | 20 | 120 | 5 | 1,000 |
| Enterprise | No limit | 120 | 5 | 2,000 |

Asking how a turn or a run ended counts as a request too. While it waits, the client asks every
1.5 to 8 seconds, and when the minute is used up it waits the time the server names and asks
again. A program of your own should do the same: after a 429, wait the `Retry-After` it names.

A message is text, up to 100,000 characters. No attachments in this version.

## Everything else

```ts
await client.me();                                   // what this key is and may do
await client.usage({ from: '2026-11-01' });          // credit and usage

await client.projects.list();
await client.agents.list(projectId);
await client.agents.update(agentId, { systemPrompt: 'Answer in one paragraph.' });

await client.conversations.list(projectId);
await client.conversations.messages(conversationId, { after: lastSeenId });
await client.conversations.stop(conversationId);

const run = await client.runs.start(projectId, { agentId, input: 'Rebuild the report' });
const { run: ended, result } = await client.runs.wait(run.id);

await client.data.databases(projectId);              // what agents stored with their data tools
await client.data.rows(projectId, databaseId, 'orders', { limit: 100 });
await client.files.list(projectId, 'reports');
const file = await client.files.download(projectId, 'reports/summary.md');
```

A run with an approval step of its own waits for a click in the app: `runs.wait` returns it as
`paused`.

`usage()` gives the credit left as `balance.cents`, whole cents rounded down.

## Without the client

The API is plain HTTPS and JSON. Any language can call it:

```sh
curl -H "Authorization: Bearer $API_KEY" https://app.example.com/api/v1/projects
```

Every error has one shape: `{ "error": { "code": "...", "message": "..." } }`.

## Security

Found a security problem? See the [security policy](https://github.com/RunChoreo/.github/blob/main/SECURITY.md).

## License

MIT. See [LICENSE](LICENSE).
