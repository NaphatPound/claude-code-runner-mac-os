const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');
const fs = require('fs');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');
const os = require('os');
const { spawn } = require('child_process');

// node-pty for real PTY (interactive terminal)
let pty;
try {
  pty = require('node-pty');
  console.log('✅ node-pty loaded — interactive terminal mode enabled');
} catch (e) {
  console.error('❌ node-pty is REQUIRED for interactive mode. Install it:');
  console.error('   npm install node-pty');
  process.exit(1);
}

// ─── Config ────────────────────────────────────────────────────
const PORT = process.env.PORT || 3456;
const API_KEY = process.env.API_KEY || null;

// Available models — configure via MODELS env var (comma-separated) or edit defaults here
const DEFAULT_MODELS = [
  { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', group: 'Claude' },
  { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', group: 'Claude' },
  { id: 'claude-haiku-4-5-20251001', name: 'Claude Haiku 4.5', group: 'Claude' },
  { id: 'minimax-m2.7:cloud', name: 'Minimax M2.7 Cloud', group: 'Other' },
  { id: 'qwen3.5:397b-cloud', name: 'Qwen 3.5 397B Cloud', group: 'Other' },
];

function loadModels() {
  const envModels = process.env.MODELS;
  if (envModels) {
    return envModels.split(',').map((m) => m.trim()).filter(Boolean).map((id) => ({ id, name: id }));
  }
  return DEFAULT_MODELS;
}

const availableModels = loadModels();
const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ─── API Key Authentication Middleware ─────────────────────────
function authMiddleware(req, res, next) {
  if (!API_KEY) return next(); // No key set — public access

  const bearer = req.headers.authorization;
  const xApiKey = req.headers['x-api-key'];

  const token = bearer?.startsWith('Bearer ') ? bearer.slice(7) : xApiKey;

  if (token === API_KEY) return next();
  return res.status(401).json({ error: 'Unauthorized: invalid or missing API key' });
}

app.use('/api', authMiddleware);

// ─── Task Store (in-memory) ────────────────────────────────────
const tasks = new Map();

class Task {
  constructor({ prompt, workingDir, callbackUrl, model }) {
    this.id = uuidv4();
    this.prompt = prompt;
    this.workingDir = workingDir || process.cwd();
    this.callbackUrl = callbackUrl || null;
    this.model = model || null;
    this.status = 'queued';
    this.output = '';
    this.createdAt = new Date().toISOString();
    this.startedAt = null;
    this.finishedAt = null;
    this.exitCode = null;
    this.ptyProcess = null;
    this.subscribers = new Set();
  }

  toJSON() {
    return {
      id: this.id,
      prompt: this.prompt,
      workingDir: this.workingDir,
      callbackUrl: this.callbackUrl,
      model: this.model,
      status: this.status,
      output: this.output,
      createdAt: this.createdAt,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
      exitCode: this.exitCode,
    };
  }

  toStatus() {
    const done = ['completed', 'failed', 'stopped'].includes(this.status);
    return {
      id: this.id,
      status: this.status,
      done,
      exitCode: this.exitCode,
      createdAt: this.createdAt,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
    };
  }

  toSummary() {
    return {
      id: this.id,
      prompt: this.prompt.substring(0, 100) + (this.prompt.length > 100 ? '...' : ''),
      status: this.status,
      createdAt: this.createdAt,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
    };
  }
}

// ─── Broadcast to task subscribers ─────────────────────────────
function broadcast(task, message) {
  const data = JSON.stringify(message);
  task.subscribers.forEach((ws) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(data);
    }
  });
}

// ─── Webhook notification ─────────────────────────────────────
function sendWebhook(task) {
  if (!task.callbackUrl) return;
  fetch(task.callbackUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(task.toJSON()),
  }).catch((err) => {
    console.error(`[Task ${task.id}] Webhook failed:`, err.message);
  });
}

// ─── Notify status change (WebSocket + Webhook) ──────────────
function notifyStatusChange(task, extra = {}) {
  broadcast(task, { type: 'status', status: task.status, ...extra });
  sendWebhook(task);
}

// ─── Run Claude Code INTERACTIVELY via PTY ─────────────────────
// Spawns a real pseudo-terminal, starts claude in interactive mode,
// types the prompt, detects completion via ❯ idle prompt, then sends /exit.
function runTask(task) {
  task.status = 'running';
  task.startedAt = new Date().toISOString();
  notifyStatusChange(task, { startedAt: task.startedAt });

  const shell = os.platform() === 'win32' ? 'powershell.exe' : '/bin/zsh';

  let ptyProcess;
  try {
    ptyProcess = pty.spawn(shell, [], {
      name: 'xterm-256color',
      cols: 120,
      rows: 40,
      cwd: task.workingDir,
      env: { ...process.env, FORCE_COLOR: '1' },
    });
  } catch (err) {
    console.error('Failed to spawn PTY:', err.message);
    task.status = 'failed';
    task.finishedAt = new Date().toISOString();
    task.output = `Error: Failed to spawn terminal: ${err.message}\n`;
    broadcast(task, { type: 'output', data: task.output });
    notifyStatusChange(task, { finishedAt: task.finishedAt });
    return;
  }

  task.ptyProcess = ptyProcess;

  // Track state for auto-handling prompts
  let promptSent = false;
  let trustHandled = false;
  let claudeReady = false;
  let outputBuffer = '';

  // Completion detection state
  let postPromptBuffer = '';
  let claudeWorking = false;
  let exitSent = false;
  let completionTimer = null;

  function stripAnsi(str) {
    return str.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
  }

  function triggerExit() {
    if (exitSent) return;
    exitSent = true;
    console.log(`[Task ${task.id}] Task complete — sending /exit`);
    ptyProcess.write('/exit\r');
    setTimeout(() => { ptyProcess.write('exit\r'); }, 2000);
  }

  // Stream ALL output to browser via WebSocket
  ptyProcess.onData((data) => {
    task.output += data;
    outputBuffer += data;
    broadcast(task, { type: 'output', data });

    const cleanBuffer = stripAnsi(outputBuffer);

    // Auto-handle "Trust this folder" prompt — always active
    if (!trustHandled && /trust this folder|trust the files|Do you trust/i.test(cleanBuffer)) {
      trustHandled = true;
      outputBuffer = '';
      setTimeout(() => {
        ptyProcess.write('\r');
        console.log(`[Task ${task.id}] Auto-accepted "Trust folder" prompt`);
      }, 800);
      return;
    }

    // Wait for claudeReady before detecting other prompts
    if (!claudeReady) return;

    // Auto-send the task prompt once Claude Code is ready
    if (!promptSent && /Tips|bypass permissions|What can I help|How can I help/i.test(cleanBuffer)) {
      promptSent = true;
      outputBuffer = '';
      setTimeout(() => {
        ptyProcess.write(task.prompt);
        setTimeout(() => {
          ptyProcess.write('\r');
          console.log(`[Task ${task.id}] Auto-typed and sent task prompt`);
        }, 300);
      }, 1000);
      return;
    }

    // ── Completion detection ─────────────────────────────────────
    // After prompt is sent, watch for Claude to finish and return to idle ❯ prompt
    if (promptSent && !exitSent) {
      postPromptBuffer += data;
      const cleanPost = stripAnsi(postPromptBuffer);

      if (!claudeWorking) {
        // Claude starts working when substantial output accumulates (>300 chars)
        if (cleanPost.length > 300) {
          claudeWorking = true;
          postPromptBuffer = '';
          console.log(`[Task ${task.id}] Claude is working...`);
        }
      } else {
        // Claude was working — look for the ❯ idle prompt returning
        if (/❯/.test(cleanPost)) {
          // Debounce: if no new output for 4 seconds after seeing ❯, consider done
          if (completionTimer) clearTimeout(completionTimer);
          completionTimer = setTimeout(() => triggerExit(), 4000);
        } else {
          // Still receiving output — reset to avoid premature trigger
          if (completionTimer) { clearTimeout(completionTimer); completionTimer = null; }
          postPromptBuffer = '';
        }
      }
    }
  });

  ptyProcess.onExit(({ exitCode }) => {
    if (completionTimer) clearTimeout(completionTimer);
    task.exitCode = exitCode;
    task.status = exitCode === 0 ? 'completed' : 'failed';
    task.finishedAt = new Date().toISOString();
    task.ptyProcess = null;
    console.log(`[Task ${task.id}] PTY exited with code ${exitCode} — status: ${task.status}`);
    notifyStatusChange(task, { exitCode, finishedAt: task.finishedAt });
  });

  // Step 1: Wait for shell to be ready, then type the claude command
  setTimeout(() => {
    const claudeCmd = task.model
      ? `ollama launch claude --model ${task.model} -- --dangerously-skip-permissions\r`
      : `claude --dangerously-skip-permissions\r`;
    ptyProcess.write(claudeCmd);
    console.log(`[Task ${task.id}] Sent claude command`);

    // Start watching for Claude prompts after a delay
    setTimeout(() => {
      claudeReady = true;
      outputBuffer = '';
      console.log(`[Task ${task.id}] Now watching for Claude ready prompt...`);
    }, 3000);

    // Fallback: if prompt detection doesn't trigger, send after timeout
    setTimeout(() => {
      if (!promptSent) {
        promptSent = true;
        ptyProcess.write(task.prompt);
        setTimeout(() => {
          ptyProcess.write('\r');
          console.log(`[Task ${task.id}] Fallback: auto-typed task prompt after timeout`);
        }, 300);
      }
    }, 15000);

  }, 1000);
}

// ─── Models API ───────────────────────────────────────────────
app.get('/api/models', (req, res) => {
  res.json(availableModels);
});

app.post('/api/models', (req, res) => {
  const { id, name, group } = req.body;
  if (!id || !id.trim()) {
    return res.status(400).json({ error: 'id is required' });
  }
  const modelId = id.trim();
  if (availableModels.find((m) => m.id === modelId)) {
    return res.status(409).json({ error: 'Model already exists' });
  }
  const model = { id: modelId, name: (name || modelId).trim(), group: group || null };
  availableModels.push(model);
  res.status(201).json(model);
});

app.delete('/api/models/:id', (req, res) => {
  const idx = availableModels.findIndex((m) => m.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Model not found' });
  availableModels.splice(idx, 1);
  res.json({ success: true });
});

// ─── REST API ──────────────────────────────────────────────────
app.post('/api/tasks', (req, res) => {
  try {
    const { prompt, workingDir, callbackUrl, model } = req.body;
    if (!prompt || !prompt.trim()) {
      return res.status(400).json({ error: 'prompt is required' });
    }

    const task = new Task({ prompt: prompt.trim(), workingDir, callbackUrl, model: model || null });
    tasks.set(task.id, task);
    runTask(task);
    res.status(201).json(task.toJSON());
  } catch (err) {
    console.error('Error creating task:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/tasks', (req, res) => {
  const list = Array.from(tasks.values())
    .map((t) => t.toSummary())
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  res.json(list);
});

app.get('/api/tasks/:id', (req, res) => {
  const task = tasks.get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });
  res.json(task.toJSON());
});

app.get('/api/tasks/:id/status', (req, res) => {
  const task = tasks.get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });
  res.json(task.toStatus());
});

app.post('/api/tasks/:id/stop', (req, res) => {
  const task = tasks.get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });
  if (task.status !== 'running') {
    return res.status(400).json({ error: 'Task is not running' });
  }

  if (task.ptyProcess) {
    task.ptyProcess.kill();
  }

  task.status = 'stopped';
  task.finishedAt = new Date().toISOString();
  task.ptyProcess = null;
  notifyStatusChange(task, { finishedAt: task.finishedAt });
  res.json(task.toJSON());
});

app.delete('/api/tasks/:id', (req, res) => {
  const task = tasks.get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });

  if (task.ptyProcess) {
    task.ptyProcess.kill();
  }

  tasks.delete(task.id);
  res.json({ success: true });
});

// ─── WebSocket ─────────────────────────────────────────────────
wss.on('connection', (ws) => {
  let subscribedTask = null;

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw);

      if (msg.type === 'subscribe' && msg.taskId) {
        if (subscribedTask) subscribedTask.subscribers.delete(ws);
        const task = tasks.get(msg.taskId);
        if (task) {
          subscribedTask = task;
          task.subscribers.add(ws);
          ws.send(JSON.stringify({ type: 'status', status: task.status }));
          if (task.output) {
            ws.send(JSON.stringify({ type: 'output', data: task.output }));
          }
        }
      }

      if (msg.type === 'unsubscribe') {
        if (subscribedTask) { subscribedTask.subscribers.delete(ws); subscribedTask = null; }
      }

      // Allow sending keyboard input to the terminal from the browser
      if (msg.type === 'input' && subscribedTask && subscribedTask.ptyProcess) {
        subscribedTask.ptyProcess.write(msg.data);
      }

      // Resize PTY to match browser terminal size
      if (msg.type === 'resize' && subscribedTask && subscribedTask.ptyProcess) {
        const cols = Math.max(10, Math.min(500, msg.cols || 80));
        const rows = Math.max(2, Math.min(200, msg.rows || 24));
        try {
          subscribedTask.ptyProcess.resize(cols, rows);
        } catch (e) {}
      }
    } catch (e) {}
  });

  ws.on('close', () => {
    if (subscribedTask) subscribedTask.subscribers.delete(ws);
  });
});

// ─── Start Server ──────────────────────────────────────────────
server.listen(PORT, () => {
  console.log('');
  console.log('╔═══════════════════════════════════════════════════════════╗');
  console.log('║   🚀 Claude Code Runner — Interactive Terminal Mode      ║');
  console.log(`║   📡 http://localhost:${PORT}                               ║`);
  console.log('║   🌐 Remote: http://<your-ip>:' + PORT + '                          ║');
  console.log(`║   🔑 API Key: ${API_KEY ? 'enabled' : 'disabled (public access)'}                            ║`);
  console.log('║                                                           ║');
  console.log('║   API Endpoints:                                          ║');
  console.log('║   GET    /api/models          — List available models     ║');
  console.log('║   POST   /api/models          — Add a model              ║');
  console.log('║   DELETE /api/models/:id      — Remove a model           ║');
  console.log('║   POST   /api/tasks           — Create a task            ║');
  console.log('║   GET    /api/tasks           — List all tasks           ║');
  console.log('║   GET    /api/tasks/:id       — Get task details         ║');
  console.log('║   GET    /api/tasks/:id/status — Get task status         ║');
  console.log('║   POST   /api/tasks/:id/stop  — Stop a task             ║');
  console.log('║   DELETE /api/tasks/:id       — Delete a task            ║');
  console.log('╚═══════════════════════════════════════════════════════════╝');
  console.log('');
});
