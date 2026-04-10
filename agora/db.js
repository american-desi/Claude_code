// The Agora - persistence layer
// SQLite stores the full eternal conversation plus per-agent evolving state
// (mood, energy, position). When the server restarts, the cosmos resumes.

import Database from 'better-sqlite3';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const db = new Database(join(__dirname, 'agora.db'));

db.pragma('journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    agent_id TEXT NOT NULL,
    text TEXT NOT NULL,
    sentiment REAL NOT NULL DEFAULT 0,
    energy REAL NOT NULL DEFAULT 0.5,
    target_id TEXT
  );

  CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    color TEXT NOT NULL,
    hue REAL NOT NULL,
    base_freq REAL NOT NULL,
    waveform TEXT NOT NULL,
    system_prompt TEXT NOT NULL,
    mood REAL NOT NULL DEFAULT 0,
    energy REAL NOT NULL DEFAULT 0.5,
    pos_x REAL NOT NULL DEFAULT 0,
    pos_y REAL NOT NULL DEFAULT 0,
    pos_z REAL NOT NULL DEFAULT 0,
    vel_x REAL NOT NULL DEFAULT 0,
    vel_y REAL NOT NULL DEFAULT 0,
    vel_z REAL NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);

export const q = {
  insertMessage: db.prepare(
    `INSERT INTO messages (ts, agent_id, text, sentiment, energy, target_id)
     VALUES (?, ?, ?, ?, ?, ?)`
  ),
  recentMessages: db.prepare(
    `SELECT * FROM messages ORDER BY id DESC LIMIT ?`
  ),
  allMessages: db.prepare(
    `SELECT * FROM messages ORDER BY id ASC`
  ),
  messagesSince: db.prepare(
    `SELECT * FROM messages WHERE id > ? ORDER BY id ASC`
  ),
  upsertAgent: db.prepare(
    `INSERT INTO agents (id, name, color, hue, base_freq, waveform, system_prompt, mood, energy, pos_x, pos_y, pos_z, vel_x, vel_y, vel_z)
     VALUES (@id, @name, @color, @hue, @base_freq, @waveform, @system_prompt, @mood, @energy, @pos_x, @pos_y, @pos_z, @vel_x, @vel_y, @vel_z)
     ON CONFLICT(id) DO UPDATE SET
       mood=excluded.mood,
       energy=excluded.energy,
       pos_x=excluded.pos_x,
       pos_y=excluded.pos_y,
       pos_z=excluded.pos_z,
       vel_x=excluded.vel_x,
       vel_y=excluded.vel_y,
       vel_z=excluded.vel_z`
  ),
  allAgents: db.prepare(`SELECT * FROM agents ORDER BY id ASC`),
  countMessages: db.prepare(`SELECT COUNT(*) AS c FROM messages`),
  setMeta: db.prepare(
    `INSERT INTO meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value=excluded.value`
  ),
  getMeta: db.prepare(`SELECT value FROM meta WHERE key = ?`),
};

export default db;
