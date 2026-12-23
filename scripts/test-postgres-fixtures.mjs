import assert from "node:assert/strict";
import Module from "node:module";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Pool } from "pg";
import ts from "typescript";

const testDatabaseUrl = process.env.AUTOSPEC_TEST_DATABASE_URL?.trim();
if (!testDatabaseUrl) {
  console.log("skip: set AUTOSPEC_TEST_DATABASE_URL to run real Postgres fixture integration tests");
  process.exit(0);
}

const telemetryDatabaseUrl = process.env.AUTOSPEC_TELEMETRY_DATABASE_URL?.trim();
assert.notEqual(
  testDatabaseUrl,
  telemetryDatabaseUrl,
  "AUTOSPEC_TEST_DATABASE_URL must be separate from AUTOSPEC_TELEMETRY_DATABASE_URL for fixture writes"
);

const schemaName = `autospec_gui_fixture_${randomUUID().replaceAll("-", "_")}`;
const autospecDbSchemaName = `autospec_db_fixture_${randomUUID().replaceAll("-", "_")}`;
const setupPool = new Pool({
  application_name: "autospec-gui-fixture-setup",
  connectionString: testDatabaseUrl,
  max: 1
});

const expectedReadOnlyStatement = "BEGIN READ ONLY";
const TERMINAL_SESSION_ID = "sess-terminal-0001";
const ACTIVE_SESSION_ID = "sess-active-0002";

try {
  await setupFixtureSchema(setupPool, schemaName);
  await runReadOnlyDataLayerAssertions({
    telemetryDatabaseUrl: testDatabaseUrl,
    telemetrySchema: schemaName,
    readOnly: true
  });
  console.log(`real Postgres fixture integration passed for schema ${schemaName}`);

  await setupAutospecDbFixtureSchema(setupPool, autospecDbSchemaName);
  await runAutospecDbViewAssertions({
    telemetryDatabaseUrl: testDatabaseUrl,
    telemetrySchema: autospecDbSchemaName,
    readOnly: true
  });
  console.log(`real Postgres autospec-db view integration passed for schema ${autospecDbSchemaName}`);
} finally {
  await globalThis.__autospecTelemetryPool?.end();
  await dropFixtureSchema(setupPool, schemaName);
  await dropFixtureSchema(setupPool, autospecDbSchemaName);
  await setupPool.end();
}

async function setupFixtureSchema(pool, schema) {
  const client = await pool.connect();
  try {
    await client.query(`create schema ${quoteIdentifier(schema)}`);
    await client.query(`
      create table ${quoteIdentifier(schema)}.autospec_runs (
        id text primary key,
        repository text not null,
        branch text not null,
        status text not null,
        started_at timestamptz not null,
        ended_at timestamptz
      )
    `);
    await client.query(
      `insert into ${quoteIdentifier(schema)}.autospec_runs (id, repository, branch, status, started_at, ended_at)
       values ($1, $2, $3, $4, now() - interval '10 minutes', now() - interval '5 minutes'),
              ($5, $6, $7, $8, now() - interval '2 minutes', null)`,
      ["run-1", "berlinguyinca/autospec-gui", "main", "merged", "run-2", "berlinguyinca/autospec-gui", "feat/example", "open"]
    );
    // A legacy schema that also carries a sessions relation must keep reading autospec_runs.
    await client.query(`
      create table ${quoteIdentifier(schema)}.sessions (
        session_id text primary key,
        repo text,
        started_at timestamptz not null,
        last_seen_at timestamptz,
        terminal_outcome text
      )
    `);
    await client.query(
      `insert into ${quoteIdentifier(schema)}.sessions (session_id, repo, started_at, last_seen_at, terminal_outcome)
       values ($1, $2, now() - interval '1 minute', now(), $3)`,
      ["decoy-session", "berlinguyinca/autospec-gui", "merged"]
    );
  } finally {
    client.release();
  }
}

// Mirrors autospec-db: one jsonb events_raw table (migrations/001_events_raw.sql) projected by the
// sessions view (migrations/003_sessions_last_host.sql) and the resilience_events view
// (migrations/004_resilience_events.sql). The view bodies are copied from those migrations with
// only the schema name substituted, so the fixture exposes the real column names and types.
async function setupAutospecDbFixtureSchema(pool, schema) {
  const q = quoteIdentifier(schema);
  const client = await pool.connect();
  try {
    await client.query(`create schema ${q}`);
    await client.query(`
      create table ${q}.events_raw (
        id          bigint generated always as identity primary key,
        received_at timestamptz not null default now(),
        payload     jsonb not null
      )
    `);
    await client.query(`
      create or replace view ${q}.sessions as
      select
          payload->>'session_id'                                   as session_id,
          (array_agg(payload->>'host' order by received_at desc)
              filter (where payload->>'host' is not null))[1]      as host,
          max(payload->>'repo')                                    as repo,
          min(received_at)                                         as started_at,
          max(received_at)                                         as last_seen_at,
          max(received_at) filter (where payload->>'kind' = 'heartbeat')
                                                                   as last_heartbeat_at,
          (array_agg(payload->>'step' order by received_at desc)
              filter (where payload->>'step' is not null))[1]      as last_step,
          (array_agg(payload->>'issue' order by received_at desc)
              filter (where payload->>'issue' is not null))[1]     as last_issue,
          (array_agg(payload->>'pr' order by received_at desc)
              filter (where payload->>'pr' is not null))[1]        as last_pr,
          bool_or(payload->>'kind' = 'session.terminal')           as is_terminal,
          bool_or(payload->>'kind' = 'session.parked')             as is_parked,
          (array_agg(payload->>'outcome' order by received_at desc)
              filter (where payload->>'kind' = 'session.terminal'))[1]
                                                                   as terminal_outcome,
          count(*)                                                 as event_count
      from ${q}.events_raw
      where payload->>'session_id' is not null
      group by payload->>'session_id'
    `);
    await client.query(`
      create or replace view ${q}.resilience_events as
      select
          received_at,
          payload->>'kind'            as kind,
          payload->>'session_id'      as session_id,
          payload->>'host'            as host,
          payload->>'repo'            as repo,
          payload->>'work_id'         as work_id,
          payload->>'attempt_id'      as attempt_id,
          payload->>'checkpoint_id'   as checkpoint_id,
          payload->>'stream_id'       as stream_id,
          payload->>'candidate_id'    as candidate_id,
          payload->>'outcome'         as outcome,
          payload->>'detail'          as detail
      from ${q}.events_raw
      where payload->>'kind' in (
          'context.threshold_reached','checkpoint.requested','checkpoint.persisted',
          'checkpoint.acknowledged','execution.resumed',
          'work.assigned','work.delivered','claim.acquired','claim.renewed',
          'claim.expired','attempt.started','attempt.completed','validation.completed',
          'review.completed',
          'attention.started','attention.progressed','attention.completed',
          'memory.map_generated','memory.retrieved',
          'lesson.candidate_created','lesson.validated','lesson.promoted',
          'lesson.rejected'
      )
      order by received_at desc
    `);

    const base = { schema: "autospec.events.v1", host: "fixture-host", repo: "berlinguyinca/autospec-gui" };
    const events = [
      [20, { ...base, session_id: TERMINAL_SESSION_ID, kind: "session.started" }],
      [15, { ...base, session_id: TERMINAL_SESSION_ID, kind: "session.step", step: "implement", issue: "407", pr: "412" }],
      [12, { ...base, session_id: TERMINAL_SESSION_ID, kind: "validation.completed", outcome: "passed", detail: "npm test passed" }],
      [11, { ...base, session_id: TERMINAL_SESSION_ID, kind: "heartbeat" }],
      [10, { ...base, session_id: TERMINAL_SESSION_ID, kind: "session.terminal", outcome: "merged" }],
      [5, { ...base, session_id: ACTIVE_SESSION_ID, kind: "session.started" }],
      [4, { ...base, session_id: ACTIVE_SESSION_ID, kind: "session.step", step: "review", issue: "#59", pr: "" }],
      [3, { ...base, session_id: ACTIVE_SESSION_ID, kind: "attempt.started", attempt_id: "attempt-1", detail: "attempt 1 started" }],
      [2, { ...base, session_id: ACTIVE_SESSION_ID, kind: "heartbeat" }]
    ];
    for (const [minutesAgo, payload] of events) {
      await client.query(
        `insert into ${q}.events_raw (received_at, payload) values (now() - make_interval(mins => $1::int), $2::jsonb)`,
        [minutesAgo, JSON.stringify(payload)]
      );
    }
  } finally {
    client.release();
  }
}

async function dropFixtureSchema(pool, schema) {
  await pool.query(`drop schema if exists ${quoteIdentifier(schema)} cascade`);
}

async function runReadOnlyDataLayerAssertions(config) {
  const configModule = loadTsModule(join(process.cwd(), "src", "server", "config.ts"));
  const dbModule = loadTsModule(join(process.cwd(), "src", "server", "db.ts"), {
    "./config": { ...configModule, getAutospecServerConfig: () => config }
  });
  const telemetryModule = loadTsModule(join(process.cwd(), "src", "server", "telemetry.ts"), {
    "./config": { ...configModule, getAutospecServerConfig: () => config },
    "./db": dbModule
  });

  assert.equal(typeof dbModule.withReadOnlyTelemetryClient, "function", "withReadOnlyTelemetryClient must be callable");
  assert.equal(typeof telemetryModule.discoverTelemetrySchema, "function", "discoverTelemetrySchema must be callable");
  assert.equal(typeof telemetryModule.listRecentRuns, "function", "listRecentRuns must be callable");

  await dbModule.withReadOnlyTelemetryClient(async (client) => {
    const tx = await client.query("show transaction_read_only");
    assert.equal(tx.rows[0].transaction_read_only, "on", `${expectedReadOnlyStatement} must open a read-only transaction`);

    const searchPath = await client.query("show search_path");
    assert.match(searchPath.rows[0].search_path, new RegExp(`"?${config.telemetrySchema}"?`), "fixture schema must be first in search_path");

    const discovered = await telemetryModule.discoverTelemetrySchema(client, config.telemetrySchema);
    assert.deepEqual(
      discovered.tables.autospec_runs,
      ["id", "repository", "branch", "status", "started_at", "ended_at"],
      "schema discovery must read fixture columns from real Postgres"
    );

    const recentRuns = await telemetryModule.listRecentRuns(client, discovered, {
      hours: 1,
      from: new Date(Date.now() - 60 * 60 * 1000),
      to: new Date()
    });
    assert.deepEqual(
      recentRuns.map((run) => [run.id, run.repository, run.branch, run.status]),
      [
        ["run-2", "berlinguyinca/autospec-gui", "feat/example", "open"],
        ["run-1", "berlinguyinca/autospec-gui", "main", "merged"]
      ],
      "read model must return real fixture rows through the Postgres adapter"
    );

    assert.throws(
      () => client.query("insert into autospec_runs (id, repository, branch, status, started_at) values ('bad', 'repo', 'branch', 'open', now())"),
      /read-only/i,
      "guarded integration client must reject fixture writes"
    );
  }, config);
}

function loadDataLayer(config) {
  const configModule = loadTsModule(join(process.cwd(), "src", "server", "config.ts"));
  const dbModule = loadTsModule(join(process.cwd(), "src", "server", "db.ts"), {
    "./config": { ...configModule, getAutospecServerConfig: () => config }
  });
  const telemetryModule = loadTsModule(join(process.cwd(), "src", "server", "telemetry.ts"), {
    "./config": { ...configModule, getAutospecServerConfig: () => config },
    "./db": dbModule
  });
  return { dbModule, telemetryModule };
}

async function runAutospecDbViewAssertions(config) {
  const { dbModule, telemetryModule } = loadDataLayer(config);

  await dbModule.withReadOnlyTelemetryClient(async (client) => {
    const discovered = await telemetryModule.discoverTelemetrySchema(client, config.telemetrySchema);
    assert.deepEqual(
      discovered.tables.sessions,
      [
        "session_id", "host", "repo", "started_at", "last_seen_at", "last_heartbeat_at", "last_step",
        "last_issue", "last_pr", "is_terminal", "is_parked", "terminal_outcome", "event_count"
      ],
      "fixture sessions view must expose the autospec-db 003 columns"
    );
    assert.deepEqual(
      discovered.tables.resilience_events,
      [
        "received_at", "kind", "session_id", "host", "repo", "work_id", "attempt_id", "checkpoint_id",
        "stream_id", "candidate_id", "outcome", "detail"
      ],
      "fixture resilience_events view must expose the autospec-db 004 columns"
    );

    const recentRuns = await telemetryModule.listRecentRuns(client, discovered, {
      hours: 1,
      from: new Date(Date.now() - 60 * 60 * 1000),
      to: new Date()
    });
    assert.deepEqual(
      recentRuns.map((run) => [run.id, run.repository, run.status]),
      [
        [ACTIVE_SESSION_ID, "berlinguyinca/autospec-gui", "unknown"],
        [TERMINAL_SESSION_ID, "berlinguyinca/autospec-gui", "merged"]
      ],
      "listRecentRuns must return one run per autospec-db session, keyed by session_id"
    );
    const terminalRun = recentRuns.find((run) => run.id === TERMINAL_SESSION_ID);
    assert.ok(terminalRun.startedAt instanceof Date, "session started_at must map to the run start");
    assert.ok(terminalRun.endedAt instanceof Date, "session last_seen_at must map to the run end");
    assert.equal(Math.round(terminalRun.durationSeconds), 600, "run duration must span started_at to last_seen_at");

    const latest = await telemetryModule.getLatestAutonomousRunStatus(client, discovered);
    assert.equal(latest.id, ACTIVE_SESSION_ID, "latest autonomous status must come from the most recent session");
    assert.equal(latest.phase, "review", "session last_step must map to the phase");
    assert.equal(latest.issueNumber, 59, "session last_issue must map to the issue number");
    assert.ok(latest.heartbeatAt instanceof Date, "session last_heartbeat_at must map to the heartbeat");
  }, config);

  const terminalDetail = await telemetryModule.getRunDetail(TERMINAL_SESSION_ID);
  assert.ok(terminalDetail, "getRunDetail must find a session by session_id");
  assert.equal(terminalDetail.run.id, TERMINAL_SESSION_ID);
  assert.equal(terminalDetail.run.status, "merged", "getRunDetail must report terminal_outcome as the status");
  assert.equal(terminalDetail.run.issueNumber, 407, "session last_issue must map to the run issue number");
  assert.equal(terminalDetail.run.pullRequestNumber, 412, "session last_pr must map to the run pull request number");
  assert.deepEqual(
    terminalDetail.phases.map((phase) => [phase.name, phase.status, phase.summary]),
    [["validation.completed", "passed", "npm test passed"]],
    "run phases must come from the session's resilience_events rows (kind, outcome, detail)"
  );
  assert.ok(terminalDetail.phases[0].startedAt instanceof Date, "resilience received_at must map to the phase timestamp");
  assert.deepEqual(
    terminalDetail.validations.map((validation) => [validation.name, validation.status, validation.evidence]),
    [["validation.completed", "passed", "npm test passed"]],
    "validation evidence must come from the session's validation resilience events"
  );
  assert.ok(terminalDetail.validations[0].checkedAt instanceof Date, "resilience received_at must map to the validation timestamp");
  assert.deepEqual(terminalDetail.errors, [], "resilience detail text must not be reported as a run error");

  const activeDetail = await telemetryModule.getRunDetail(ACTIVE_SESSION_ID);
  assert.equal(activeDetail.run.status, "unknown", "a session without a terminal event has no terminal_outcome yet");
  assert.equal(activeDetail.run.issueNumber, 59, "a '#59' last_issue string must parse instead of failing the query");
  assert.equal(activeDetail.run.pullRequestNumber, null, "an empty last_pr string must map to no pull request");
  assert.deepEqual(
    activeDetail.phases.map((phase) => [phase.name, phase.summary]),
    [["attempt.started", "attempt 1 started"]],
    "run phases must be scoped to the requested session_id"
  );

  assert.equal(await telemetryModule.getRunDetail("no-such-session"), null, "unknown session ids must return null");

  const overview = await telemetryModule.getTelemetryOverview(24);
  assert.deepEqual(
    overview.recentRuns.map((run) => run.id),
    [ACTIVE_SESSION_ID, TERMINAL_SESSION_ID],
    "the dashboard overview must load autospec-db sessions without errors"
  );
  assert.deepEqual(overview.errorSummary, [], "resilience events must not surface as dashboard errors");
}

function loadTsModule(path, extraRequire = {}) {
  const source = readFileSync(path, "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
      strict: true
    },
    fileName: path
  }).outputText;

  const mod = new Module(path);
  mod.filename = path;
  mod.paths = Module._nodeModulePaths(process.cwd());
  const originalRequire = mod.require.bind(mod);
  mod.require = (specifier) => {
    if (specifier === "server-only") return {};
    if (specifier in extraRequire) return extraRequire[specifier];
    return originalRequire(specifier);
  };
  mod._compile(compiled, path);
  return mod.exports;
}

function quoteIdentifier(identifier) {
  return `"${identifier.replaceAll('"', '""')}"`;
}
