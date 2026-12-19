export const OUTWARD_TABLES = `
  ALTER TABLE telegram_inputs ADD COLUMN requester TEXT;
  CREATE TABLE outward_connectors (
    bot_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    settings TEXT NOT NULL,
    revision TEXT NOT NULL,
    PRIMARY KEY (bot_id, kind)
  );
  CREATE TABLE outward_cards (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    chat_id INTEGER NOT NULL,
    thread_id TEXT NOT NULL,
    message_id INTEGER,
    snapshot TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    decided_at INTEGER,
    decider_id INTEGER,
    decider_name TEXT,
    decision_digest TEXT,
    dirty INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX outward_due ON outward_cards(bot_id, status, expires_at);
  CREATE INDEX outward_thread ON outward_cards(thread_id) WHERE status = 'pending';
  CREATE INDEX outward_dirty ON outward_cards(bot_id) WHERE dirty = 1;
  CREATE TRIGGER outward_unbound AFTER DELETE ON bot_threads BEGIN
    DELETE FROM outward_cards WHERE thread_id = OLD.thread_id AND bot_id = OLD.bot_id AND status = 'pending';
  END;
  CREATE TRIGGER outward_disconnected AFTER DELETE ON telegram_bots BEGIN
    DELETE FROM outward_cards WHERE bot_id = OLD.bot_id;
  END;
  CREATE TRIGGER outward_removed AFTER DELETE ON bots BEGIN
    DELETE FROM outward_connectors WHERE bot_id = OLD.id;
  END;
`;
