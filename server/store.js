import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
// Timing and download bookkeeping are not changes to the captured page.
export function comparableHtml(html) {
  return html
    // Cloudflare adds a per-request challenge, not page content. Keep it in
    // replay HTML, but don't create versions for its Ray ID or timestamp.
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, script => {
      const challenge = /\bwindow\.__CF\$cv\$params\s*=/.test(script) && script.includes('/cdn-cgi/challenge-platform/');
      const external = /^<script\b[^>]*\bsrc=["'][^"']*\/cdn-cgi\/challenge-platform\//i.test(script);
      return challenge || external ? '' : script;
    })
    // CSP nonces authorize a response; they aren't content changes.
    .replace(/<(?:script|style)\b[^>]*>/gi, tag => tag.replace(/\snonce=(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, ''));
}
function content(doc) {
  const { capturedAt, assets, ...page } = doc;
  return {...page, originalHtml: comparableHtml(page.originalHtml)};
}
function metadata(doc) {
  const {originalHtml, readerHtml, blocks, text, favicons, ...summary} = doc;
  return summary;
}

export function createStore(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), {recursive:true});
  const db = new DatabaseSync(path);
  // Summaries are a rebuildable index. The original table remains readable
  // by previous releases, even after new snapshots have been saved.
  db.exec(`
    PRAGMA busy_timeout = 3000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS snapshots (
      id TEXT PRIMARY KEY, url TEXT NOT NULL, captured_at TEXT NOT NULL, document TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS snapshots_url ON snapshots(url, captured_at);
    CREATE INDEX IF NOT EXISTS snapshots_recent ON snapshots(captured_at);
    CREATE TABLE IF NOT EXISTS recovered_favicons (snapshot_id TEXT PRIMARY KEY, icons TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS snapshot_summaries (
      snapshot_id TEXT PRIMARY KEY REFERENCES snapshots(id) ON DELETE CASCADE, summary TEXT NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS reset_snapshot_summary AFTER UPDATE OF document ON snapshots
    BEGIN
      DELETE FROM snapshot_summaries WHERE snapshot_id = NEW.id;
    END;
  `);
  const select = `SELECT s.id, m.summary FROM snapshots s
    LEFT JOIN snapshot_summaries m ON m.snapshot_id = s.id`;
  const ordered = ' ORDER BY s.captured_at DESC, s.rowid DESC';
  const versions = db.prepare(select + ' WHERE s.url = ?' + ordered);
  const firstVersions = db.prepare(select + ' WHERE s.url = ?' + ordered + ' LIMIT ?');
  const olderVersions = db.prepare(select + ` WHERE s.url = ? AND (s.captured_at,s.rowid) <
    (SELECT captured_at,rowid FROM snapshots WHERE id = ? AND url = ?)` + ordered + ' LIMIT ?');
  const latest = db.prepare(select + ' WHERE s.url = ?' + ordered + ' LIMIT 1');
  const recent = db.prepare(select + ordered + ' LIMIT 100');
  const byId = db.prepare('SELECT document FROM snapshots WHERE id = ?');
  const exists = db.prepare('SELECT 1 FROM snapshots WHERE id = ?');
  const putSummary = db.prepare('INSERT OR REPLACE INTO snapshot_summaries(snapshot_id,summary) VALUES (?,?)');
  const insert = db.prepare('INSERT INTO snapshots(id,url,captured_at,document) VALUES (?,?,?,?)');
  const update = db.prepare('UPDATE snapshots SET captured_at = ?, document = ? WHERE id = ?');
  const icons = db.prepare('SELECT icons FROM recovered_favicons WHERE snapshot_id = ?');
  const insertIcons = db.prepare('INSERT OR IGNORE INTO recovered_favicons VALUES (?, ?)');
  const readVersion = db.prepare('PRAGMA data_version');

  function summarize(row) {
    if (!row) return null;
    if (row.summary) return {...JSON.parse(row.summary), id:row.id};
    // Populate legacy summaries only as a page is visited, without parsing
    // the whole archive during startup or copying full HTML into a list.
    const doc = byId.get(row.id);
    if (!doc) return null;
    const summary = metadata(JSON.parse(doc.document));
    putSummary.run(row.id, JSON.stringify(summary));
    return {...summary, id:row.id};
  }

  // The reader, original frame and favicon endpoints request the same document
  // in quick succession. Retain a small, bounded set of read-only objects.
  const cache = new Map();
  const cacheBudget = 16 * 1024 * 1024;
  let weight = 0, version = readVersion.get().data_version;
  function evict(id) {
    const item = cache.get(id);
    if (item) { weight -= item.size; cache.delete(id); }
  }
  function load(id) {
    const current = readVersion.get().data_version;
    if (version !== current) {
      cache.clear();
      weight = 0;
      version = current;
    }
    if (cache.has(id)) {
      const entry = cache.get(id);
      cache.delete(id);
      cache.set(id,entry);
      return entry.doc;
    }
    const row = byId.get(id);
    if (!row) return null;
    const doc = {...JSON.parse(row.document), id};
    const size = row.document.length * 2;
    if (size <= cacheBudget) {
      while (weight + size > cacheBudget || cache.size >= 40) evict(cache.keys().next().value);
      cache.set(id, {doc,size});
      weight += size;
    }
    return doc;
  }
  return {
    recoveredFavicons(id) {
      const row = icons.get(id);
      return row ? JSON.parse(row.icons) : null;
    },
    saveRecoveredFavicons(id, value) { insertIcons.run(id, JSON.stringify(value)); },
    save(doc) {
      const data = JSON.stringify(doc);
      const summary = JSON.stringify(metadata(doc));
      db.exec('BEGIN IMMEDIATE');
      try {
        const previous = latest.get(doc.url);
        const unchanged = !!previous && isDeepStrictEqual(content(JSON.parse(byId.get(previous.id).document)), content(doc));
        const id = unchanged ? previous.id : randomUUID();
        if (unchanged) update.run(doc.capturedAt, data, id);
        else insert.run(id, doc.url, doc.capturedAt, data);
        putSummary.run(id, summary);
        db.exec('COMMIT');
        evict(id);
        return {...doc, id, unchanged};
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    has(id) { return !!exists.get(id); },
    read:load,
    get(id) { return structuredClone(load(id)); },
    latest(url) { return summarize(latest.get(url)); },
    list(url,{limit,before} = {}) {
      if (!url) return recent.all().map(summarize).filter(Boolean);
      const rows = !limit ? versions.all(url) : before
        ? olderVersions.all(url,before,url,limit) : firstVersions.all(url,limit);
      return rows.map(summarize).filter(Boolean);
    },
    close() { cache.clear(); db.close(); },
  };
}
