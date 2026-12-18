const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(path.join(DATA_DIR, 'uploads'), { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'globalsing.db'));
db.exec(`
  PRAGMA foreign_keys=ON;
  PRAGMA journal_mode=WAL;
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_salt TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    bio TEXT NOT NULL DEFAULT '',
    country TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT 'member',
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS performances (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    caption TEXT NOT NULL DEFAULT '',
    song TEXT NOT NULL DEFAULT '',
    genre TEXT NOT NULL DEFAULT 'Other',
    visibility TEXT NOT NULL DEFAULT 'public',
    file TEXT NOT NULL,
    mime TEXT NOT NULL,
    original_name TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS follows (
    follower_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    followee_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (follower_id, followee_id),
    CHECK (follower_id != followee_id)
  );
  CREATE TABLE IF NOT EXISTS likes (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    performance_id TEXT NOT NULL REFERENCES performances(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, performance_id)
  );
  CREATE TABLE IF NOT EXISTS comments (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    performance_id TEXT NOT NULL REFERENCES performances(id) ON DELETE CASCADE,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS saved_songs (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    song_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, song_id)
  );
  CREATE TABLE IF NOT EXISTS choirs (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    song_id TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    join_code TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS choir_members (
    choir_id TEXT NOT NULL REFERENCES choirs(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    joined_at INTEGER NOT NULL,
    PRIMARY KEY (choir_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS choir_contributions (
    id TEXT PRIMARY KEY,
    choir_id TEXT NOT NULL REFERENCES choirs(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    vocal_part TEXT NOT NULL DEFAULT '',
    file TEXT NOT NULL,
    mime TEXT NOT NULL,
    original_name TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS reports (
    id TEXT PRIMARY KEY,
    reporter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    target_type TEXT NOT NULL,
    target_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    message TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    read_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS performance_feed ON performances(visibility, created_at DESC);
  CREATE INDEX IF NOT EXISTS user_performances ON performances(user_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS comments_performance ON comments(performance_id, created_at);
  CREATE INDEX IF NOT EXISTS notifications_user ON notifications(user_id, created_at DESC);
`);

const songs = [
  { id: 'amazing-grace', title: 'Amazing Grace', artist: 'Traditional', genre: 'Gospel', rights: 'Public-domain hymn; use a recording or arrangement you have permission to use.' },
  { id: 'auld-lang-syne', title: 'Auld Lang Syne', artist: 'Traditional', genre: 'Traditional', rights: 'Traditional public-domain song; use a recording or arrangement you have permission to use.' },
  { id: 'scarborough-fair', title: 'Scarborough Fair', artist: 'Traditional', genre: 'Folk', rights: 'Traditional public-domain song; modern arrangements may be protected.' },
  { id: 'oh-susanna', title: 'Oh! Susanna', artist: 'Stephen Foster', genre: 'Country', rights: 'Public-domain composition; use a recording or arrangement you have permission to use.' },
  { id: 'saints-marching', title: 'When the Saints Go Marching In', artist: 'Traditional', genre: 'Gospel', rights: 'Traditional song; verify rights for your territory and arrangement.' },
  { id: 'original-song', title: 'My Original Song', artist: 'Your own composition', genre: 'Original', rights: 'Only upload and share music you created or have permission to use.' }
];

module.exports = { DATA_DIR, db, songs };
