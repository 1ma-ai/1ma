const OLD_CARD = (
  field: "pending" | "active",
) => `CASE WHEN s.${field} IS NOT NULL THEN json_object(
      'token', json_extract(s.${field}, '$.token'),
      'chatId', CAST(json_extract(s.${field}, '$.owner') AS TEXT),
      'messageId', CAST(json_extract(s.${field}, '$.messageId') AS TEXT),
      'owner', CAST(json_extract(s.${field}, '$.owner') AS TEXT),
      'revision', json_extract(s.${field}, '$.revision'),
      'by', CAST(json_extract(s.${field}, '$.by') AS TEXT),
      'who', json_extract(s.${field}, '$.who'),
      'task', json_object(
        'name', json_extract(s.${field}, '$.task.name'),
        'trigger', json_object(
          'type', 'schedule',
          'cron', json_extract(s.${field}, '$.task.cron'),
          'timezone', json_extract(s.${field}, '$.timezone')),
        'instructions', json_extract(s.${field}, '$.task.instructions')))
    END`;

// The routines a chat asked for: where, by whom, and their cards (a waiting
// request and the one with Stop; `staged` is on its way to the chat app and
// has no effect yet). They were Telegram's alone before.
// A run a chat asked for keeps that conversation's key, also after its routine
// is gone. Its `chat_state`: 'to_post', 'closed' (nothing more goes), 'posted',
// 'handed' (the next message carried it to the conversation's task).
export const CHAT_SCHEDULE_TABLES = `CREATE TABLE chat_schedules (
    owner_id TEXT NOT NULL,
    routine_id TEXT NOT NULL,
    channel TEXT NOT NULL CHECK (channel IN ('telegram', 'slack')),
    bot_id TEXT NOT NULL,
    conversation_key TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    thread_ts TEXT,
    requester_id TEXT NOT NULL,
    requester_name TEXT NOT NULL,
    pending TEXT,
    active TEXT,
    staged TEXT,
    PRIMARY KEY (owner_id, routine_id),
    FOREIGN KEY (owner_id, routine_id) REFERENCES routines(owner_id, id) ON DELETE CASCADE
  );
  INSERT INTO chat_schedules
    SELECT s.owner_id, s.routine_id, 'telegram', r.bot_id, s.conversation_key,
      CAST(s.chat_id AS TEXT), NULL, CAST(s.requester_id AS TEXT), s.requester_name,
      ${OLD_CARD("pending")}, ${OLD_CARD("active")}, NULL
    FROM telegram_schedules s
    JOIN routines r ON r.owner_id = s.owner_id AND r.id = s.routine_id;
  DROP TABLE telegram_schedules;
  ALTER TABLE routine_runs ADD COLUMN chat_state TEXT;
  ALTER TABLE routine_runs ADD COLUMN chat_key TEXT;
  ALTER TABLE routine_runs ADD COLUMN chat_title TEXT;
  ALTER TABLE routine_runs ADD COLUMN chat_answer TEXT;
  UPDATE routine_runs SET chat_key = (SELECT s.conversation_key FROM chat_schedules s
    WHERE s.owner_id = routine_runs.owner_id AND s.routine_id = routine_runs.routine_id)
    WHERE trigger <> 'event';
  UPDATE routine_runs SET chat_state = 'closed'
    WHERE telegram_claimed = 1 AND status IN ('queued', 'running');
  ALTER TABLE routine_runs DROP COLUMN telegram_claimed;
  DROP TRIGGER routines_removed;
  CREATE TRIGGER routines_removed AFTER DELETE ON routines BEGIN
    DELETE FROM routine_runs WHERE owner_id = OLD.owner_id AND routine_id = OLD.id
      AND start_attempts = 0 AND status <> 'running' AND chat_state IS NOT 'posted';
  END;
  CREATE INDEX routine_runs_by_chat ON routine_runs(owner_id, chat_state) WHERE chat_state IS NOT NULL;
  ALTER TABLE chat_inputs ADD COLUMN own_words INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE slack_inputs ADD COLUMN thread_ts TEXT;`;
