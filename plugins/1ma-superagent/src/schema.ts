// From the first installed version on, an applied migration is never edited: changes are new statements at the end.
export const MIGRATIONS: string[] = [
  `CREATE TABLE servers (
    id TEXT PRIMARY KEY,
    last_seen_at INTEGER,
    last_complete_at INTEGER,
    last_attempt_at INTEGER NOT NULL,
    completeness TEXT NOT NULL,
    last_error TEXT
  )`,
  `CREATE TABLE threads_seen (
    server_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    environment_id TEXT,
    branch TEXT,
    repo TEXT,
    title TEXT,
    provider_id TEXT NOT NULL,
    status TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    observed_at INTEGER NOT NULL,
    PRIMARY KEY (server_id, thread_id)
  )`,
  `CREATE TABLE works (
    id TEXT PRIMARY KEY,
    version INTEGER NOT NULL,
    source_kind TEXT NOT NULL,
    source_ref TEXT NOT NULL,
    server_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    state TEXT NOT NULL,
    waiting_reason TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (server_id, thread_id)
  )`,
  `CREATE INDEX works_updated ON works (updated_at DESC, id)`,
  `CREATE TABLE pr_links (
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    head_repo TEXT,
    head_ref TEXT NOT NULL,
    head_sha TEXT NOT NULL,
    author TEXT,
    pr_state TEXT NOT NULL,
    pr_updated_at INTEGER NOT NULL,
    delivery_server_id TEXT,
    delivery_thread_id TEXT,
    link_kind TEXT,
    claim_problem TEXT,
    claim_checked_at INTEGER,
    branch_hint TEXT,
    provenance_gap INTEGER NOT NULL DEFAULT 0,
    observed_at INTEGER NOT NULL,
    PRIMARY KEY (repo, number)
  )`,
  `CREATE TABLE pr_provenance (
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    provider_id TEXT NOT NULL,
    model TEXT NOT NULL,
    first_seen_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    PRIMARY KEY (repo, number, provider_id, model)
  )`,
  `CREATE TABLE repo_cursors (
    repo TEXT PRIMARY KEY,
    pulls_seen_until INTEGER NOT NULL
  )`,
  `CREATE TABLE questions (
    id TEXT PRIMARY KEY,
    key TEXT NOT NULL,
    kind TEXT NOT NULL,
    chat_thread_id TEXT,
    subject TEXT NOT NULL,
    expected_version TEXT NOT NULL,
    card TEXT NOT NULL,
    priority INTEGER NOT NULL,
    state TEXT NOT NULL,
    token TEXT,
    answer TEXT,
    remind_at INTEGER,
    created_at INTEGER NOT NULL,
    opened_at INTEGER,
    answered_at INTEGER
  )`,
  `CREATE UNIQUE INDEX questions_live_key ON questions (key) WHERE state IN ('queued', 'open')`,
  `ALTER TABLE pr_links ADD COLUMN unlinked_since INTEGER`,
  `CREATE TABLE actions (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    params TEXT NOT NULL,
    server_id TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    state TEXT NOT NULL,
    claimed_by TEXT,
    sent_at INTEGER,
    thread_id TEXT,
    result TEXT,
    remind_at INTEGER,
    replaced_by TEXT,
    bot_thread_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE reports (
    key TEXT PRIMARY KEY,
    action_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    question_id TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE main_watch (
    repo TEXT PRIMARY KEY,
    last_head TEXT NOT NULL,
    state TEXT NOT NULL,
    detail TEXT,
    checked_at INTEGER NOT NULL
  )`,
  `ALTER TABLE pr_links ADD COLUMN link_confirmed_at INTEGER`,
  `ALTER TABLE questions ADD COLUMN expires_at INTEGER`,
  `ALTER TABLE actions ADD COLUMN label TEXT`,
  `ALTER TABLE questions ADD COLUMN unrecorded_answer INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE pr_links ADD COLUMN conflict_chat TEXT`,
  `ALTER TABLE main_watch ADD COLUMN anchor TEXT`,
  `UPDATE main_watch SET anchor = last_head WHERE state = 'ok'`,
  `UPDATE main_watch SET state = 'needs_reconcile',
     detail = 'recorded before the confirmed head was kept apart from the observed one'
   WHERE state <> 'ok'`,
  `UPDATE questions SET state = 'canceled'
   WHERE kind = 'main_rollback' AND state IN ('queued', 'open') AND instr(expected_version, '>') = 0`,
  `ALTER TABLE pr_links ADD COLUMN conflict_since INTEGER`,
  `ALTER TABLE actions ADD COLUMN stop_failed_since INTEGER`,
  `CREATE TABLE release_runs (
    target_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    base_sha TEXT NOT NULL,
    heads_json TEXT NOT NULL,
    candidate_sha TEXT,
    worktree TEXT,
    published_sha_before TEXT NOT NULL,
    step TEXT NOT NULL,
    intent_json TEXT,
    verify_retries INTEGER NOT NULL DEFAULT 0,
    step_started_at INTEGER NOT NULL,
    outcome TEXT,
    detail TEXT,
    claim_token TEXT,
    claimed_until INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (target_id, attempt_id)
  )`,
  `CREATE UNIQUE INDEX release_runs_live ON release_runs (target_id)
   WHERE step NOT IN ('done', 'failed', 'stopped')`,
  `CREATE TABLE release_hold (
    target_id TEXT PRIMARY KEY,
    held INTEGER NOT NULL,
    reason TEXT,
    updated_at INTEGER NOT NULL
  )`,
  `ALTER TABLE pr_links ADD COLUMN draft INTEGER NOT NULL DEFAULT 1`,
  `ALTER TABLE pr_links ADD COLUMN base_ref TEXT NOT NULL DEFAULT ''`,
  `CREATE TABLE release_reviews (
    attempt_id TEXT PRIMARY KEY, target_id TEXT NOT NULL, repo TEXT NOT NULL, pr INTEGER NOT NULL,
    head_sha TEXT NOT NULL, attempt INTEGER NOT NULL, model_index INTEGER NOT NULL, model_key TEXT,
    repo_path TEXT NOT NULL, thread_id TEXT, state TEXT NOT NULL CHECK(state IN ('queued','spawning','running','done','failed','waiting_models')),
    blockers_json TEXT NOT NULL DEFAULT '[]', owner_needed INTEGER NOT NULL DEFAULT 0, owner_reason TEXT,
    dispute_text TEXT, dispute_attempt_id TEXT, retries INTEGER NOT NULL DEFAULT 0, owner_attention TEXT,
    cleaned INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    UNIQUE(repo,pr,head_sha,attempt))`,
  `CREATE TABLE release_model_limits(model_key TEXT PRIMARY KEY,available_at INTEGER NOT NULL)`,
  `CREATE TABLE release_messages(message_id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL,server_id TEXT NOT NULL,thread_id TEXT NOT NULL,
    repo TEXT NOT NULL,pr INTEGER NOT NULL,head_sha TEXT NOT NULL,kind TEXT NOT NULL,text TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','sent','queued','failed_retrying','undeliverable')),attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,next_at INTEGER NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL)`,
  `ALTER TABLE release_runs ADD COLUMN mode TEXT NOT NULL DEFAULT 'shadow'`,
  `ALTER TABLE release_runs ADD COLUMN tail TEXT`,
  `ALTER TABLE release_runs ADD COLUMN retried_at INTEGER`,
  `ALTER TABLE release_runs ADD COLUMN reported INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE release_runs ADD COLUMN cleaned INTEGER NOT NULL DEFAULT 0`,
  `CREATE TABLE release_approvals(repo TEXT NOT NULL, pr INTEGER NOT NULL, head_sha TEXT NOT NULL,
    approved_at INTEGER NOT NULL, PRIMARY KEY(repo, pr, head_sha))`,
  `CREATE TABLE release_notices(key TEXT PRIMARY KEY, sent_at INTEGER NOT NULL)`,
  `CREATE TABLE release_helpers(repo TEXT NOT NULL, pr INTEGER NOT NULL, head_sha TEXT NOT NULL,
    thread_id TEXT, created_at INTEGER NOT NULL, PRIMARY KEY(repo, pr, head_sha))`,
  `CREATE TABLE release_passes(target_id TEXT PRIMARY KEY, at INTEGER NOT NULL, action TEXT NOT NULL,
    detail TEXT)`,
  `CREATE TABLE release_target_lease(
    target_id TEXT PRIMARY KEY,
    token TEXT NOT NULL,
    until INTEGER NOT NULL
  ) STRICT`,
  `CREATE TABLE release_landings(
    target_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('merge', 'deploy')),
    state TEXT NOT NULL CHECK (
      (kind = 'merge' AND state IN ('sending', 'merged', 'merged_elsewhere', 'not_merged', 'stopped'))
      OR (kind = 'deploy' AND state IN ('running', 'done', 'failed', 'not_run', 'stopped'))),
    repo TEXT,
    pr INTEGER CHECK (pr > 0),
    head TEXT,
    base TEXT,
    merge_sha TEXT,
    parent_sha TEXT,
    answer_status INTEGER,
    answer_at INTEGER,
    commit_sha TEXT,
    started_at INTEGER,
    retry_of TEXT,
    deadline INTEGER NOT NULL,
    detail TEXT,
    created_at INTEGER NOT NULL,
    ended_at INTEGER,
    PRIMARY KEY (target_id, attempt_id),
    CHECK (kind <> 'merge' OR (repo IS NOT NULL AND pr IS NOT NULL AND head IS NOT NULL
      AND base IS NOT NULL AND commit_sha IS NULL AND started_at IS NULL AND retry_of IS NULL)),
    CHECK (kind <> 'deploy' OR (commit_sha IS NOT NULL AND started_at IS NOT NULL
      AND repo IS NULL AND pr IS NULL AND head IS NULL AND base IS NULL)),
    CHECK (state <> 'merged' OR (merge_sha IS NOT NULL AND parent_sha IS NOT NULL)),
    CHECK ((state IN ('sending', 'running')) = (ended_at IS NULL))
  ) STRICT`,
  `CREATE UNIQUE INDEX release_landings_live ON release_landings (target_id)
   WHERE state IN ('sending', 'running')`,
  `CREATE TABLE release_conditions(
    target_id TEXT NOT NULL,
    key TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('build_missing', 'pr', 'unreadable', 'deploy_not_run',
      'deploy_blocked', 'mismatch')),
    pr INTEGER CHECK (pr > 0),
    sha TEXT,
    since INTEGER NOT NULL,
    count INTEGER NOT NULL DEFAULT 0 CHECK (count >= 0),
    detail TEXT,
    read_at INTEGER,
    blocked_since INTEGER,
    until INTEGER,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (target_id, key),
    CHECK ((kind = 'pr') = (pr IS NOT NULL)),
    CHECK ((kind IN ('build_missing', 'pr', 'mismatch')) = (sha IS NOT NULL))
  ) STRICT`,
  `CREATE TABLE release_decisions(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    target_id TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('shadow', 'live')),
    at INTEGER NOT NULL,
    line TEXT NOT NULL,
    reason TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('idle', 'wait', 'merge', 'deploy')),
    pr INTEGER,
    head TEXT,
    sha TEXT,
    gate TEXT CHECK (gate IN ('normal', 'repair')),
    retry_of TEXT,
    retryable TEXT NOT NULL,
    CHECK ((action = 'merge') = (pr IS NOT NULL AND head IS NOT NULL AND gate IS NOT NULL)),
    CHECK ((action IN ('merge', 'deploy')) = (sha IS NOT NULL))
  ) STRICT`,
  `CREATE INDEX release_decisions_target ON release_decisions (target_id, id)`,
  `CREATE TABLE release_retries(
    target_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (target_id, attempt_id)
  ) STRICT`,
  `CREATE TABLE release_reported(
    target_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('attempt', 'build', 'blocked', 'bootstrap')),
    fact TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (target_id, kind, fact)
  ) STRICT`,
  `CREATE TABLE release_incidents(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    target_id TEXT NOT NULL,
    key TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('attempt', 'build', 'blocked', 'no_address', 'hold',
      'condition')),
    detail TEXT,
    at INTEGER NOT NULL
  ) STRICT`,
  `CREATE INDEX release_incidents_key ON release_incidents (target_id, key, id)`,
  `CREATE TABLE pr_author_gaps(
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    provider_id TEXT NOT NULL,
    PRIMARY KEY (repo, number, provider_id)
  ) STRICT`,
  `ALTER TABLE release_reviews ADD COLUMN reasoning TEXT`,
  `ALTER TABLE release_reviews ADD COLUMN trailer_families TEXT NOT NULL DEFAULT '[]'`,
  `CREATE TABLE github_limit (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    until INTEGER NOT NULL,
    reason TEXT NOT NULL,
    streak INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT`,
  `CREATE TABLE local_server (id INTEGER PRIMARY KEY CHECK (id = 1), name TEXT NOT NULL) STRICT`,
  // Every version before this one recorded its own tasks as `mac`.
  `INSERT INTO local_server (id, name) VALUES (1, 'mac')`,
  // Counted GitHub answers per minute, for the plugin's hourly share across restarts.
  `CREATE TABLE github_spend (minute INTEGER PRIMARY KEY, count INTEGER NOT NULL) STRICT`,
  // The last failed single-PR reread, also for a claimed number GitHub never showed.
  `CREATE TABLE pr_reread_failures (
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    failed_at INTEGER NOT NULL,
    PRIMARY KEY (repo, number)
  ) STRICT`,
  // The owner's choice between claimants of one pull request, valid for that head and set.
  `CREATE TABLE pr_claim_choices (
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    head_sha TEXT NOT NULL,
    claimants TEXT NOT NULL,
    chosen TEXT NOT NULL,
    chosen_at INTEGER NOT NULL,
    PRIMARY KEY (repo, number)
  ) STRICT`,
  // A deploy result whose pull request had no address yet; sent once one appears.
  `CREATE TABLE release_owed (
    target_id TEXT NOT NULL,
    fact_key TEXT NOT NULL,
    repo TEXT NOT NULL,
    pr INTEGER NOT NULL,
    kind TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (target_id, fact_key, pr)
  ) STRICT`,
  // Chats whose last read held a valid claim on the pull request; a read without one removes them.
  // Seeded from the claim links and conflict lists recorded before the table existed.
  `CREATE TABLE pr_claimants (
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    server_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    PRIMARY KEY (repo, number, server_id, thread_id)
  ) STRICT;
  WITH RECURSIVE split (repo, number, chat, rest) AS (
    SELECT repo, number, '', conflict_chat || ',' FROM pr_links WHERE conflict_chat IS NOT NULL
    UNION ALL
    SELECT repo, number, substr(rest, 1, instr(rest, ',') - 1), substr(rest, instr(rest, ',') + 1)
    FROM split WHERE rest <> ''
  )
  INSERT OR IGNORE INTO pr_claimants (repo, number, server_id, thread_id)
  SELECT repo, number, substr(chat, 1, instr(chat, ':') - 1), substr(chat, instr(chat, ':') + 1)
  FROM split WHERE instr(chat, ':') > 1;
  INSERT OR IGNORE INTO pr_claimants (repo, number, server_id, thread_id)
  SELECT repo, number, delivery_server_id, delivery_thread_id FROM pr_links
  WHERE link_kind = 'claim' AND delivery_server_id IS NOT NULL AND delivery_thread_id IS NOT NULL`,
  // Step 5b relay: a relayed message waits for the peer's ack; a superseded one is never sent.
  `ALTER TABLE release_messages RENAME TO release_messages_before_relay;
  CREATE TABLE release_messages(message_id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL,server_id TEXT NOT NULL,thread_id TEXT NOT NULL,
    repo TEXT NOT NULL,pr INTEGER NOT NULL,head_sha TEXT NOT NULL,kind TEXT NOT NULL,text TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','sent','queued','failed_retrying','undeliverable','relayed','superseded')),attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,next_at INTEGER NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
  INSERT INTO release_messages (message_id, attempt_id, server_id, thread_id, repo, pr, head_sha, kind, text,
    state, attempts, last_error, next_at, created_at, updated_at)
    SELECT message_id, attempt_id, server_id, thread_id, repo, pr, head_sha, kind, text,
    state, attempts, last_error, next_at, created_at, updated_at FROM release_messages_before_relay;
  DROP TABLE release_messages_before_relay;`,
  // Control side: the latest exchange of each relay peer.
  `CREATE TABLE relay_peers (
    server TEXT PRIMARY KEY,
    snapshot TEXT NOT NULL,
    waits TEXT NOT NULL,
    received_at INTEGER NOT NULL
  ) STRICT`,
  // The latest metadata a peer sent per thread; NULL metadata: read, none there.
  `CREATE TABLE relay_metadata (
    server TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    metadata TEXT,
    project_id TEXT,
    provider_id TEXT,
    model TEXT,
    read_at INTEGER NOT NULL,
    -- 0 once the peer left the relay settings: kept so a claim it sent is not lost, but not a read
    -- until the peer sends the thread again.
    fresh INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (server, thread_id)
  ) STRICT`,
  // The threads of each peer the last pass asked to read.
  `CREATE TABLE relay_want (
    server TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    PRIMARY KEY (server, thread_id)
  ) STRICT`,
  // One ordered outbox per peer, tickets and messages together; seq is never reused.
  `CREATE TABLE relay_items (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    server TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('ticket', 'message')),
    item_key TEXT NOT NULL,
    payload TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'done', 'missing', 'superseded')),
    created_at INTEGER NOT NULL,
    settled_at INTEGER
  )`,
  `CREATE INDEX relay_items_pending ON relay_items (server, state, seq)`,
  // Caller side: threads whose superagent metadata changed since the control last stored it.
  // `writing` counts writes in progress: their thread stays marked whatever an answer clears.
  `CREATE TABLE relay_dirty (
    thread_id TEXT PRIMARY KEY,
    changed_at INTEGER NOT NULL,
    writing INTEGER NOT NULL DEFAULT 0
  ) STRICT`,
  // Caller side: items applied here per control, acked until that control confirms the ack.
  `CREATE TABLE relay_applied (
    control TEXT NOT NULL,
    seq INTEGER NOT NULL,
    result TEXT NOT NULL CHECK (result IN ('done', 'missing')),
    at INTEGER NOT NULL,
    acked_at INTEGER,
    PRIMARY KEY (control, seq)
  ) STRICT`,
  // Caller side: the threads the control asked for in its last answer.
  `CREATE TABLE relay_asked (thread_id TEXT PRIMARY KEY) STRICT`,
  // Both sides: the control's own identity ('identity'); the caller's last control ('control') and
  // enrollment ('enrollment').
  `CREATE TABLE relay_state (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`,
  // Control side: the peers it reads by relay now; stored state of a peer is kept only while listed.
  // `epoch` is new each time a peer is enrolled: a caller that sees it change sends every thread it
  // ever wrote metadata for again.
  `CREATE TABLE relay_enrolled (server TEXT PRIMARY KEY, epoch TEXT NOT NULL) STRICT`,
  // Caller side: every thread whose superagent metadata this server wrote, kept for good so the
  // control's copy can be rebuilt when it starts again from nothing.
  `CREATE TABLE relay_written (thread_id TEXT PRIMARY KEY) STRICT`,
  // Releases have no owner approval since step 9: a passed cross-family review is the whole gate.
  `DROP TABLE release_approvals`,
  `ALTER TABLE release_reviews DROP COLUMN owner_needed`,
  `ALTER TABLE release_reviews DROP COLUMN owner_reason`,
  // Holds by cause since step 9: a person's Stop, a plugin failure and an incident task's decision
  // to keep a target stopped are separate rows, so lifting one never lifts another. `generation`
  // grows with every write on a target and names the hold an incident task answers. An old row
  // cannot show whether a plugin write replaced a Stop, so it becomes a person's hold. A plugin hold
  // of a landing names the deploy attempt it stopped, so a Retry grants exactly that one.
  `CREATE TABLE release_holds (
    target_id TEXT NOT NULL,
    cause TEXT NOT NULL CHECK (cause IN ('person', 'plugin', 'kept')),
    generation INTEGER NOT NULL,
    reason TEXT,
    actor TEXT NOT NULL,
    since INTEGER NOT NULL,
    attempt_id TEXT,
    commit_sha TEXT,
    CHECK ((attempt_id IS NULL) = (commit_sha IS NULL)),
    PRIMARY KEY (target_id, cause)
  ) STRICT`,
  `CREATE TABLE release_hold_generations (
    target_id TEXT PRIMARY KEY,
    generation INTEGER NOT NULL
  ) STRICT`,
  `INSERT INTO release_holds (target_id, cause, generation, reason, actor, since)
   SELECT target_id, 'person', 1, reason, 'before step 9', updated_at FROM release_hold WHERE held = 1`,
  `INSERT INTO release_hold_generations (target_id, generation)
   SELECT target_id, 1 FROM release_hold WHERE held = 1`,
  `DROP TABLE release_hold`,
  // One agent retry per target and commit, shared by the coworker and incident tasks; a person's
  // Retry in the panel is not counted.
  `CREATE TABLE release_agent_retries (
    target_id TEXT NOT NULL,
    fact TEXT NOT NULL,
    actor TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (target_id, fact)
  ) STRICT`,
  `CREATE TABLE release_acts (
    id INTEGER PRIMARY KEY,
    target_id TEXT NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    outcome TEXT NOT NULL,
    at INTEGER NOT NULL
  ) STRICT`,
  `CREATE INDEX release_acts_target ON release_acts (target_id, id)`,
  // One row per task that claimed a PR and whose model was read: `gap` stays 1 once a read failed,
  // since that task may have written with a model nobody saw. Two tasks on one provider are two
  // rows, so each unread one is its own author. Old gaps knew only the provider; they keep one row
  // each under a thread id no link can have.
  `CREATE TABLE pr_claimant_reads (
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    server_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    provider_id TEXT,
    gap INTEGER NOT NULL CHECK (gap IN (0, 1)),
    PRIMARY KEY (repo, number, server_id, thread_id)
  ) STRICT`,
  `INSERT INTO pr_claimant_reads (repo, number, server_id, thread_id, provider_id, gap)
   SELECT repo, number, '', 'provider:' || provider_id, provider_id, 1 FROM pr_author_gaps`,
  `DROP TABLE pr_author_gaps`,
  // One row per stop of a release target that a task answers. `tries` counts the tasks started
  // for it, `tried_json` their models; `token` names the task being started, so a restart finds it.
  // `repo` is the target's repository when the stop was seen: a task acts only while it still is.
  `CREATE TABLE release_incident_tasks (
    target_id TEXT NOT NULL,
    repo TEXT NOT NULL,
    stop_key TEXT NOT NULL,
    cause TEXT NOT NULL,
    detail TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('queued', 'reserving', 'running', 'closed')),
    token TEXT,
    thread_id TEXT,
    model_key TEXT,
    resumed INTEGER NOT NULL DEFAULT 0 CHECK (resumed IN (0, 1)),
    tries INTEGER NOT NULL DEFAULT 0,
    tried_json TEXT NOT NULL DEFAULT '[]',
    last_failure TEXT,
    outcome TEXT CHECK (outcome IN ('repaired', 'retried', 'kept_stopped', 'unresolved', 'cleared')),
    summary TEXT,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    updated_at INTEGER NOT NULL,
    CHECK ((state = 'closed') = (outcome IS NOT NULL)),
    PRIMARY KEY (target_id, stop_key)
  ) STRICT`,
  `CREATE UNIQUE INDEX release_incident_tasks_active ON release_incident_tasks (target_id)
   WHERE state IN ('reserving', 'running')`,
  // The last pass decisions of a target, newest kept: a new row only when the decision changes.
  `CREATE TABLE release_pass_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    target_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    action TEXT NOT NULL,
    detail TEXT
  ) STRICT`,
  `CREATE INDEX release_pass_log_target ON release_pass_log (target_id, id)`,
  // The repository a run released, so data of a target id moved to another repository stays apart.
  `ALTER TABLE release_runs ADD COLUMN repo TEXT`,
  // The repository a target id deployed for: deploy rows carry no repository of their own.
  `CREATE TABLE release_deploy_repos (
    target_id TEXT NOT NULL,
    repo TEXT NOT NULL,
    PRIMARY KEY (target_id, repo)
  ) STRICT`,
];
