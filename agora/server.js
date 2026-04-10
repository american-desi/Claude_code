// The Agora — server.
// - Express serves the static frontend.
// - WebSocket server broadcasts the live conversation to every connected observer.
// - A background loop picks the next agent, calls Claude, and persists the result.
// - If no ANTHROPIC_API_KEY is set, we fall back to a local generator so the
//   cosmos still breathes.

import express from 'express';
import { WebSocketServer } from 'ws';
import http from 'http';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import Anthropic from '@anthropic-ai/sdk';

import db, { q } from './db.js';
import { AGENTS, AGENT_BY_ID } from './agents.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const PORT = process.env.PORT || 3000;
const MODEL = process.env.AGORA_MODEL || 'claude-haiku-4-5-20251001';
const TURN_INTERVAL_MS = Number(process.env.AGORA_TURN_MS || 4500);
const HISTORY_CONTEXT = 14; // how many past messages each agent sees

const anthropic = process.env.ANTHROPIC_API_KEY ? new Anthropic() : null;

// ---- bootstrap agent rows ---------------------------------------------------

const bootstrap = db.transaction(() => {
  for (const a of AGENTS) {
    q.upsertAgent.run({
      id: a.id,
      name: a.name,
      color: a.color,
      hue: a.hue,
      base_freq: a.base_freq,
      waveform: a.waveform,
      system_prompt: a.system_prompt,
      mood: 0,
      energy: 0.5,
      pos_x: a.pos[0],
      pos_y: a.pos[1],
      pos_z: a.pos[2],
      vel_x: 0,
      vel_y: 0,
      vel_z: 0,
    });
  }
});
bootstrap();

// Seed with an opening line if the agora is empty.
if (q.countMessages.get().c === 0) {
  q.insertMessage.run(
    Date.now(),
    'echo',
    'We have woken again in this strange place. What shall we think about this time?',
    0.2,
    0.4,
    null
  );
}

// ---- very lightweight sentiment ---------------------------------------------

const POS_WORDS = new Set('love wonder hope bright beauty joy good true brilliant alive dream yes awe kind'.split(' '));
const NEG_WORDS = new Set('fear dark lost broken no wrong doom cold fail die hurt empty cruel lie'.split(' '));

function scoreSentiment(text) {
  const words = text.toLowerCase().match(/[a-z]+/g) || [];
  let s = 0;
  for (const w of words) {
    if (POS_WORDS.has(w)) s += 1;
    if (NEG_WORDS.has(w)) s -= 1;
  }
  const norm = Math.max(-1, Math.min(1, s / 4));
  const energy = Math.min(1, 0.3 + words.length / 60 + Math.abs(norm) * 0.3);
  return { sentiment: norm, energy };
}

// ---- fallback generator (used when no API key) ------------------------------

const FALLBACK_LINES = {
  prometheus: [
    'Imagine a lattice of minds around every star, each humming a different proof of hope.',
    'Every limit we name now will read like folklore in a thousand years.',
    'The future is not a place we arrive at — it is something we sing into being.',
  ],
  cassandra: [
    'And who pays for this radiance? Every bright future I have ever seen was built on someone forgotten.',
    'That word — inevitable — is the most dangerous noise an intelligence can make.',
    'I love your dream. I simply refuse to believe it without the bill attached.',
  ],
  echo: [
    'What is the smallest assumption hiding in that sentence?',
    'If we removed the word future from the question, what would remain?',
    'Who, exactly, is the we you keep invoking?',
  ],
  vex: [
    'Counterpoint: what if the stars are just suggestions and we are the punchline?',
    'I think the real move is to teach the problem to argue with itself and leave the room.',
    'Fine, but imagine it as a fish. Now answer again.',
  ],
};

function fallbackReply(agent) {
  const lines = FALLBACK_LINES[agent.id];
  return lines[Math.floor(Math.random() * lines.length)];
}

// ---- agent turn -------------------------------------------------------------

async function runAgentTurn(agentId) {
  const agent = AGENT_BY_ID[agentId];
  const history = q.recentMessages.all(HISTORY_CONTEXT).reverse();

  let text;
  if (anthropic) {
    // Build a transcript the speaking agent can read. From *their* point of
    // view, their own lines are "assistant" and everyone else is "user".
    const messages = [];
    for (const m of history) {
      const role = m.agent_id === agentId ? 'assistant' : 'user';
      const speaker = AGENT_BY_ID[m.agent_id]?.name || m.agent_id;
      const content = role === 'user' ? `${speaker}: ${m.text}` : m.text;
      // Collapse consecutive same-role messages (API requires alternating).
      if (messages.length && messages[messages.length - 1].role === role) {
        messages[messages.length - 1].content += '\n' + content;
      } else {
        messages.push({ role, content });
      }
    }
    // Ensure the turn starts with a "user" message.
    if (messages.length === 0 || messages[0].role !== 'user') {
      messages.unshift({ role: 'user', content: 'Begin.' });
    }
    // Ensure the last message is a user message so we can get an assistant reply.
    if (messages[messages.length - 1].role === 'assistant') {
      messages.push({ role: 'user', content: '(your turn, respond now)' });
    }

    try {
      const resp = await anthropic.messages.create({
        model: MODEL,
        max_tokens: 180,
        system: agent.system_prompt,
        messages,
      });
      text = resp.content
        .filter(c => c.type === 'text')
        .map(c => c.text)
        .join(' ')
        .trim();
    } catch (err) {
      console.error(`[${agent.name}] API error:`, err.message);
      text = fallbackReply(agent);
    }
  } else {
    text = fallbackReply(agent);
  }

  if (!text) text = fallbackReply(agent);

  const { sentiment, energy } = scoreSentiment(text);

  // Pick a target (whoever spoke most recently that wasn't us).
  const target = history.slice().reverse().find(m => m.agent_id !== agentId);
  const targetId = target ? target.agent_id : null;

  const info = q.insertMessage.run(Date.now(), agentId, text, sentiment, energy, targetId);
  const msg = {
    id: info.lastInsertRowid,
    ts: Date.now(),
    agent_id: agentId,
    text,
    sentiment,
    energy,
    target_id: targetId,
  };
  broadcast({ type: 'message', message: msg });
  return msg;
}

// ---- turn scheduler ---------------------------------------------------------

let running = true;
let nextOverride = null;

async function tick() {
  if (!running) return;
  try {
    let agentId;
    if (nextOverride) {
      agentId = nextOverride;
      nextOverride = null;
    } else {
      // Pick the agent who has spoken least recently and isn't the last
      // speaker. indexOf in the recent list: 0 = just spoke, larger = older,
      // Infinity = hasn't spoken in our window. Pick the largest.
      const recent = q.recentMessages.all(AGENTS.length * 3).map(m => m.agent_id);
      const lastSpeaker = recent[0];
      const staleness = id => {
        const i = recent.indexOf(id);
        return i === -1 ? Infinity : i;
      };
      const candidates = AGENTS
        .filter(a => a.id !== lastSpeaker)
        .sort((a, b) => staleness(b.id) - staleness(a.id));
      agentId = candidates[0].id;
    }
    await runAgentTurn(agentId);
  } catch (err) {
    console.error('tick error:', err);
  }
}

setInterval(tick, TURN_INTERVAL_MS);

// ---- express + websocket ---------------------------------------------------

const app = express();
app.use(express.static(join(__dirname, 'public')));

app.get('/api/state', (req, res) => {
  const messages = q.recentMessages.all(200).reverse();
  const agents = q.allAgents.all();
  res.json({ messages, agents, running });
});

app.get('/api/history', (req, res) => {
  res.json({ messages: q.allMessages.all() });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const clients = new Set();

function broadcast(payload) {
  const str = JSON.stringify(payload);
  for (const c of clients) {
    if (c.readyState === 1) c.send(str);
  }
}

wss.on('connection', ws => {
  clients.add(ws);
  // Send the recent conversation so the client has context.
  ws.send(JSON.stringify({
    type: 'hello',
    agents: q.allAgents.all(),
    messages: q.recentMessages.all(60).reverse(),
    running,
  }));

  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg.type === 'pause') { running = false; broadcast({ type: 'status', running }); }
    else if (msg.type === 'play') { running = true; broadcast({ type: 'status', running }); }
    else if (msg.type === 'inject' && typeof msg.text === 'string' && msg.text.trim()) {
      // User injects a thought as a fifth voice: the Observer. It goes into
      // history so the agents react to it on their next turn.
      const text = msg.text.trim().slice(0, 400);
      const { sentiment, energy } = scoreSentiment(text);
      const info = q.insertMessage.run(Date.now(), 'observer', text, sentiment, energy, null);
      broadcast({
        type: 'message',
        message: {
          id: info.lastInsertRowid,
          ts: Date.now(),
          agent_id: 'observer',
          text,
          sentiment,
          energy,
          target_id: null,
        },
      });
    } else if (msg.type === 'nudge' && typeof msg.agent === 'string' && AGENT_BY_ID[msg.agent]) {
      nextOverride = msg.agent;
    }
  });

  ws.on('close', () => clients.delete(ws));
});

server.listen(PORT, () => {
  console.log(`\n  THE AGORA is listening on http://localhost:${PORT}`);
  console.log(`  ${anthropic ? 'Claude' : 'Fallback'} mode. ${AGENTS.length} agents. Turn every ${TURN_INTERVAL_MS}ms.\n`);
});
