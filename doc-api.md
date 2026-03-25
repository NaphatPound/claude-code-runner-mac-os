# Claude Code Runner — API Documentation

Base URL: `http://<your-host>:3456`

---

## Authentication

Authentication is **optional**. To enable it, set the `API_KEY` environment variable before starting the server:

```bash
API_KEY=mysecretkey node server.js
```

When `API_KEY` is set, every API request must include the key using **one** of these methods:

| Method | Header |
|--------|--------|
| Bearer token | `Authorization: Bearer mysecretkey` |
| Direct header | `X-API-Key: mysecretkey` |

If `API_KEY` is not set, all endpoints are publicly accessible.

**401 response when key is wrong or missing:**
```json
{ "error": "Unauthorized: invalid or missing API key" }
```

---

## Endpoints

### Create a Task

Start a new Claude Code task.

```
POST /api/tasks
```

**Request body:**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `prompt` | string | Yes | The task instruction for Claude Code |
| `workingDir` | string | No | Absolute path to the working directory. Defaults to the server's `cwd` |
| `callbackUrl` | string | No | Webhook URL. Receives a POST when the task status changes |

**Example request:**
```bash
curl -X POST http://localhost:3456/api/tasks \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer mysecretkey" \
  -d '{
    "prompt": "Create a hello world function in index.js",
    "workingDir": "/Users/myuser/myproject",
    "callbackUrl": "https://mysite.com/webhooks/claude"
  }'
```

**Response `201 Created`:**
```json
{
  "id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
  "prompt": "Create a hello world function in index.js",
  "workingDir": "/Users/myuser/myproject",
  "callbackUrl": "https://mysite.com/webhooks/claude",
  "status": "running",
  "output": "",
  "createdAt": "2026-03-23T10:00:00.000Z",
  "startedAt": "2026-03-23T10:00:00.001Z",
  "finishedAt": null,
  "exitCode": null
}
```

**Task statuses:**

| Status | Meaning |
|--------|---------|
| `queued` | Created, not started yet |
| `running` | Claude Code is executing |
| `completed` | Finished with exit code 0 |
| `failed` | Finished with non-zero exit code |
| `stopped` | Manually stopped via the stop endpoint |

---

### List All Tasks

```
GET /api/tasks
```

**Example request:**
```bash
curl http://localhost:3456/api/tasks \
  -H "Authorization: Bearer mysecretkey"
```

**Response `200 OK`:**
```json
[
  {
    "id": "a1b2c3d4-...",
    "prompt": "Create a hello world function...",
    "status": "completed",
    "createdAt": "2026-03-23T10:00:00.000Z",
    "startedAt": "2026-03-23T10:00:00.001Z",
    "finishedAt": "2026-03-23T10:02:30.000Z"
  }
]
```

Results are sorted newest first. The `output` field is omitted in list responses — use [Get Task](#get-a-task) for full output.

---

### Get a Task

Fetch full details including terminal output.

```
GET /api/tasks/:id
```

**Example request:**
```bash
curl http://localhost:3456/api/tasks/a1b2c3d4-e5f6-7890-abcd-ef1234567890 \
  -H "Authorization: Bearer mysecretkey"
```

**Response `200 OK`:**
```json
{
  "id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
  "prompt": "Create a hello world function in index.js",
  "workingDir": "/Users/myuser/myproject",
  "callbackUrl": "https://mysite.com/webhooks/claude",
  "status": "completed",
  "output": "...(full terminal output)...",
  "createdAt": "2026-03-23T10:00:00.000Z",
  "startedAt": "2026-03-23T10:00:00.001Z",
  "finishedAt": "2026-03-23T10:02:30.000Z",
  "exitCode": 0
}
```

**Response `404 Not Found`:**
```json
{ "error": "Task not found" }
```

---

### Get Task Status

Lightweight check — returns only the status fields, no terminal output. Use this for polling instead of the full [Get Task](#get-a-task) endpoint.

```
GET /api/tasks/:id/status
```

**Example request:**
```bash
curl http://localhost:3456/api/tasks/a1b2c3d4-.../status \
  -H "Authorization: Bearer mysecretkey"
```

**Response `200 OK`:**
```json
{
  "id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
  "status": "completed",
  "done": true,
  "exitCode": 0,
  "createdAt": "2026-03-23T10:00:00.000Z",
  "startedAt": "2026-03-23T10:00:00.001Z",
  "finishedAt": "2026-03-23T10:02:30.000Z"
}
```

The `done` field is `true` when `status` is `completed`, `failed`, or `stopped`. Use it as a simple boolean check:

```js
const { done, status } = await fetch(`/api/tasks/${id}/status`).then(r => r.json());
if (done) console.log('Finished with status:', status);
```

---

### Stop a Task

Stop a running task.

```
POST /api/tasks/:id/stop
```

**Example request:**
```bash
curl -X POST http://localhost:3456/api/tasks/a1b2c3d4-.../stop \
  -H "Authorization: Bearer mysecretkey"
```

**Response `200 OK`:** Returns the updated task object with `status: "stopped"`.

**Response `400 Bad Request`** if the task is not running:
```json
{ "error": "Task is not running" }
```

---

### Delete a Task

Remove a task from memory. If still running, it will be killed first.

```
DELETE /api/tasks/:id
```

**Example request:**
```bash
curl -X DELETE http://localhost:3456/api/tasks/a1b2c3d4-... \
  -H "Authorization: Bearer mysecretkey"
```

**Response `200 OK`:**
```json
{ "success": true }
```

---

## Webhooks

If you pass a `callbackUrl` when creating a task, the server will send a `POST` request to that URL whenever the task status changes (`running`, `completed`, `failed`, `stopped`).

**Webhook payload** is identical to the [Get Task](#get-a-task) response body:

```json
{
  "id": "a1b2c3d4-...",
  "prompt": "...",
  "workingDir": "...",
  "callbackUrl": "https://mysite.com/webhooks/claude",
  "status": "completed",
  "output": "...(full terminal output)...",
  "createdAt": "...",
  "startedAt": "...",
  "finishedAt": "...",
  "exitCode": 0
}
```

Your webhook endpoint must accept `POST` with `Content-Type: application/json`. The server does not retry on failure.

**Example webhook handler (Express.js):**
```js
app.post('/webhooks/claude', express.json(), (req, res) => {
  const task = req.body;
  console.log(`Task ${task.id} is now ${task.status}`);
  if (task.status === 'completed') {
    // do something with task.output
  }
  res.sendStatus(200);
});
```

---

## Real-time Output via WebSocket

For live streaming of terminal output, connect via WebSocket:

```
ws://<your-host>:3456
```

**Subscribe to a task:**
```js
const ws = new WebSocket('ws://localhost:3456');

ws.onopen = () => {
  ws.send(JSON.stringify({ type: 'subscribe', taskId: 'a1b2c3d4-...' }));
};

ws.onmessage = (event) => {
  const msg = JSON.parse(event.data);

  if (msg.type === 'output') {
    // msg.data contains raw terminal bytes (ANSI escape codes included)
    process.stdout.write(msg.data);
  }

  if (msg.type === 'status') {
    console.log('Status:', msg.status);
  }
};
```

**Message types received from server:**

| `type` | Fields | Description |
|--------|--------|-------------|
| `status` | `status`, `startedAt?`, `finishedAt?`, `exitCode?` | Task status changed |
| `output` | `data` | Raw terminal output chunk |

**Message types you can send to server:**

| `type` | Fields | Description |
|--------|--------|-------------|
| `subscribe` | `taskId` | Start receiving updates for a task |
| `unsubscribe` | — | Stop receiving updates |
| `input` | `data` | Send keyboard input to the terminal |
| `resize` | `cols`, `rows` | Resize the terminal |

---

## Polling Example

If WebSocket is not available, poll using the lightweight `/status` endpoint:

```js
async function waitForTask(taskId, apiKey) {
  const headers = apiKey ? { 'Authorization': `Bearer ${apiKey}` } : {};

  while (true) {
    const res = await fetch(`http://localhost:3456/api/tasks/${taskId}/status`, { headers });
    const task = await res.json();

    console.log('Status:', task.status);

    if (task.done) {
      return task;
    }

    await new Promise(r => setTimeout(r, 2000)); // poll every 2 seconds
  }
}
```

---

## Full Example: Create and Wait for a Task

```js
const BASE = 'http://localhost:3456';
const KEY = 'mysecretkey'; // or null if no API_KEY set

async function runClaude(prompt, workingDir) {
  // 1. Create the task
  const createRes = await fetch(`${BASE}/api/tasks`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(KEY ? { 'Authorization': `Bearer ${KEY}` } : {}),
    },
    body: JSON.stringify({ prompt, workingDir }),
  });

  const task = await createRes.json();
  console.log('Task created:', task.id);

  // 2. Poll until done
  while (true) {
    await new Promise(r => setTimeout(r, 3000));

    const statusRes = await fetch(`${BASE}/api/tasks/${task.id}`, {
      headers: KEY ? { 'Authorization': `Bearer ${KEY}` } : {},
    });
    const updated = await statusRes.json();

    console.log(`[${updated.status}]`);

    if (['completed', 'failed', 'stopped'].includes(updated.status)) {
      console.log('Output:', updated.output);
      return updated;
    }
  }
}

runClaude('Add a README.md to this project', '/Users/myuser/myproject');
```

---

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3456` | Port the server listens on |
| `API_KEY` | *(none)* | If set, all API requests require this key |
