const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const { createAnchorClient, classifyAnchorFailure, normalizeQuery } = require('./anchor-client');
const { suggestLeadingSqlTypo } = require('./app/sql-typo');
const { createMockAnchorServer } = require('./scripts/mock-anchor');

const TOKEN = 'mock-token';

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

test('client is unconfigured without ANCHOR_URL and does not expose a token', async () => {
  const client = createAnchorClient({ ANCHOR_HTTP_TOKEN: 'secret-value' });
  assert.strictEqual(client.configured, false);
  const status = await client.status();
  assert.deepStrictEqual(status, { configured: false, reachable: false });
  const query = await client.query({ session_id: 'sess_1', sql: 'SELECT 1 FROM dual' });
  assert.strictEqual(query.success, false);
  assert.strictEqual(JSON.stringify(query).includes('secret-value'), false);
});

test('mock gateway: pin, query, attest, withhold, repin, replay', async () => {
  const mock = createMockAnchorServer({ token: TOKEN });
  const port = await listen(mock);
  const client = createAnchorClient({
    ANCHOR_URL: 'http://127.0.0.1:' + port,
    ANCHOR_HTTP_TOKEN: TOKEN,
    ANCHOR_TIMEOUT_MS: '4000',
  });
  try {
    const health = await client.status();
    assert.strictEqual(health.reachable, true);
    assert.strictEqual(health.service, 'anchor');

    const session = await client.openSession();
    assert.strictEqual(session.success, true);
    assert.ok(session.session_id);
    assert.strictEqual(session.pinned, true);
    assert.ok(session.scn != null);

    const national = await client.query({
      sessionId: session.session_id,
      sql: 'SELECT region, revenue FROM sales',
      principal: 'NATIONAL',
      maxRows: 50,
    });
    assert.strictEqual(national.decision, 'allow');
    assert.strictEqual(national.show_rows, true);
    assert.ok(national.rows.length >= 1);
    assert.strictEqual(national.attestation.status, 'complete');
    assert.strictEqual(national.attestation.signed, true);
    assert.strictEqual(national.receipt.reconciliation, 'reconciled');
    assert.ok(national.receipt.scn != null);
    assert.strictEqual(JSON.stringify(national).includes('mock-signature'), false);
    assert.strictEqual(JSON.stringify(national).includes(TOKEN), false);

    const east = await client.query({
      session_id: session.session_id,
      sql: 'SELECT region, revenue FROM sales',
      follow_up: true,
      principal: 'EAST',
    });
    assert.strictEqual(east.decision, 'allow');
    assert.strictEqual(east.attestation.status, 'incomplete');
    assert.strictEqual(east.attestation.bound.comparison, 'at_least');
    assert.strictEqual(east.attestation.bound.value, 40);
    assert.strictEqual(east.attestation.bound.measure, 'revenue');
    assert.strictEqual(JSON.stringify(east).includes('hidden_total'), false);
    assert.strictEqual(JSON.stringify(east).includes('999999'), false);

    const withheld = await client.query({
      session_id: session.session_id,
      sql: 'SELECT region, revenue FROM sales -- anchor:withhold',
      follow_up: true,
    });
    assert.strictEqual(withheld.decision, 'withhold');
    assert.strictEqual(withheld.show_rows, false);
    assert.strictEqual(withheld.rows, null);
    assert.strictEqual(withheld.rowCount, null);
    assert.match(withheld.reason, /withheld/i);
    const replayDenied = await client.replay(withheld.receipt.id);
    assert.strictEqual(replayDenied.replay_status, 'not_replayable');

    const replay = await client.replay(national.receipt.id);
    assert.strictEqual(replay.replay_status, 'reproduced');

    const refused = await client.query({
      session_id: session.session_id,
      sql: 'SELECT 1 FROM dual -- anchor:refuse',
      follow_up: true,
    });
    assert.strictEqual(refused.decision, 'refuse');
    assert.strictEqual(refused.rows, null);

    const moved = await client.repin(session.session_id);
    assert.strictEqual(moved.success, true);
    assert.notStrictEqual(moved.scn, session.scn);
    assert.ok(moved.drift.summary);

    const missing = await client.replay('rcpt_missing');
    assert.strictEqual(missing.ok, false);
    assert.strictEqual(missing.status, 404);
  } finally {
    await closeServer(mock);
  }
});

test('adapter accepts alternate field names and drops empty withhold rows', async () => {
  const seen = { auth: null, body: null };
  const server = http.createServer((req, res) => {
    seen.auth = req.headers.authorization || '';
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      if (req.url === '/v1/query') seen.body = JSON.parse(raw);
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/v1/sessions') {
        res.end(JSON.stringify({
          session: { sessionId: 'sess_alt', pinned: true, snapshot_scn: 42, acquiredAt: 't0' },
        }));
        return;
      }
      res.end(JSON.stringify({
        outcome: 'withheld',
        withhold_reason: 'breakdown does not add up',
        rows: [],
        receipt: {
          receiptId: 'rcpt_alt',
          snapshot: 42,
          reconciliationStatus: 'withheld',
          queryHash: 'qh',
        },
        attestation: {
          status: 'incomplete',
          hidden_total: 10,
          bound: { op: '>=', value: 3, metric: 'orders' },
          signature: 'sig',
        },
      }));
    });
  });
  const port = await listen(server);
  const client = createAnchorClient({
    ANCHOR_URL: 'http://127.0.0.1:' + port,
    ANCHOR_HTTP_TOKEN: 'alt-token',
  });
  try {
    const session = await client.openSession();
    assert.strictEqual(session.session_id, 'sess_alt');
    assert.strictEqual(session.scn, 42);
    const out = await client.query({ session_id: session.session_id, sql: 'SELECT 1 FROM dual', followUp: true });
    assert.strictEqual(seen.auth, 'Bearer alt-token');
    assert.strictEqual(seen.body.follow_up, true);
    assert.strictEqual(out.decision, 'withhold');
    assert.strictEqual(out.rows, null);
    assert.strictEqual(out.receipt.id, 'rcpt_alt');
    assert.strictEqual(out.receipt.scn, 42);
    assert.strictEqual(out.receipt.reconciliation, 'withheld');
    assert.strictEqual(out.reason, 'breakdown does not add up');
    assert.strictEqual(JSON.stringify(out).includes('hidden_total'), false);
    assert.strictEqual(JSON.stringify(out).includes('alt-token'), false);
  } finally {
    await closeServer(server);
  }
});

test('unreachable gateway and a bad token fail without throwing', async () => {
  const down = createAnchorClient({
    ANCHOR_URL: 'http://127.0.0.1:9',
    ANCHOR_HTTP_TOKEN: 't',
    ANCHOR_TIMEOUT_MS: '800',
  });
  const health = await down.status();
  assert.strictEqual(health.configured, true);
  assert.strictEqual(health.reachable, false);

  const mock = createMockAnchorServer({ token: 'expected' });
  const port = await listen(mock);
  const client = createAnchorClient({
    ANCHOR_URL: 'http://127.0.0.1:' + port,
    ANCHOR_HTTP_TOKEN: 'wrong',
  });
  try {
    const session = await client.openSession();
    assert.strictEqual(session.ok, false);
    assert.strictEqual(session.status, 401);
    assert.strictEqual(JSON.stringify(session).includes('wrong'), false);
  } finally {
    await closeServer(mock);
  }
});

test('reconciliation status is read from an object or left null', () => {
  const reconciled = normalizeQuery({
    decision: 'allow',
    rows: [{ AMOUNT: 1 }],
    receipt: { id: 'rcpt_obj', scn: 7, reconciliation: { status: 'reconciled', detail: 'matched' } },
  });
  assert.strictEqual(reconciled.receipt.reconciliation, 'reconciled');
  assert.strictEqual(JSON.stringify(reconciled).includes('matched'), false);
  const skipped = normalizeQuery({
    decision: 'allow',
    rows: [{ AMOUNT: 1 }],
    receipt: { id: 'rcpt_na', scn: 9, reconciliation: { status: 'not_applicable' } },
  });
  assert.strictEqual(skipped.receipt.reconciliation, 'not_applicable');
  const missing = normalizeQuery({
    decision: 'allow',
    rows: [{ AMOUNT: 1 }],
    receipt: { id: 'rcpt_null', scn: 8, reconciliation: null },
  });
  assert.strictEqual(missing.receipt.reconciliation, null);
  assert.strictEqual(missing.receipt.scn, 8);
});

test('demo schema comes from list_tables and describe_table, then is cached', async () => {
  const mock = createMockAnchorServer({ token: TOKEN });
  const port = await listen(mock);
  const client = createAnchorClient({
    ANCHOR_URL: 'http://127.0.0.1:' + port,
    ANCHOR_HTTP_TOKEN: TOKEN,
  });
  try {
    const schema = await client.demoSchema();
    const again = await client.demoSchema();
    assert.strictEqual(schema.source, 'anchor');
    const sales = schema.tables.find((table) => table.name === 'SALES');
    const accounts = schema.tables.find((table) => table.name === 'ACCOUNTS');
    assert.ok(sales.columns.some((col) => col.name === 'AMOUNT'));
    assert.ok(sales.columns.some((col) => col.name === 'REGION_ID'));
    assert.ok(sales.columns.some((col) => col.name === 'SOLD_ON'));
    assert.ok(sales.columns.some((col) => col.name === 'ORDER_ID'));
    assert.ok(accounts.columns.some((col) => col.name === 'BALANCE'));
    assert.ok(accounts.columns.some((col) => col.name === 'REGION'));
    assert.strictEqual(again.source, 'anchor');
    assert.strictEqual(mock.mcpCalls, 1);
  } finally {
    await closeServer(mock);
  }
});

test('catalog tools missing falls back to the static Anchor demo tables', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'no catalog' }));
  });
  const port = await listen(server);
  const client = createAnchorClient({
    ANCHOR_URL: 'http://127.0.0.1:' + port,
    ANCHOR_HTTP_TOKEN: TOKEN,
    ANCHOR_TIMEOUT_MS: '2000',
  });
  try {
    const schema = await client.demoSchema();
    assert.strictEqual(schema.source, 'static');
    assert.ok(schema.tables.some((table) => table.name === 'SALES' && table.columns.some((col) => col.name === 'AMOUNT')));
    assert.ok(schema.tables.some((table) => table.name === 'ACCOUNTS' && table.columns.some((col) => col.name === 'BALANCE')));
    assert.ok(!schema.tables.some((table) => table.columns.some((col) => col.name === 'ORDER_ID')));
  } finally {
    await closeServer(server);
  }
});

test('a one-letter SQL typo is suggested and ordinary text is left alone', () => {
  const hit = suggestLeadingSqlTypo('ELECT SUM(amount) FROM sales');
  assert.ok(hit);
  assert.strictEqual(hit.to, 'SELECT');
  assert.strictEqual(hit.sql, 'SELECT SUM(amount) FROM sales');
  assert.strictEqual(suggestLeadingSqlTypo('SELECT SUM(amount) FROM sales'), null);
  assert.strictEqual(suggestLeadingSqlTypo('Explain what a join is'), null);
});

test('Anchor database errors keep the gateway text and mark a dead session', async () => {
  const mock = createMockAnchorServer({ token: TOKEN });
  const port = await listen(mock);
  const client = createAnchorClient({
    ANCHOR_URL: 'http://127.0.0.1:' + port,
    ANCHOR_HTTP_TOKEN: TOKEN,
  });
  try {
    const session = await client.openSession();
    const na = await client.query({
      session_id: session.session_id,
      sql: 'SELECT amount FROM sales -- anchor:recon-na',
    });
    assert.strictEqual(na.decision, 'allow');
    assert.strictEqual(na.receipt.reconciliation, 'not_applicable');
    const ora = await client.query({
      session_id: session.session_id,
      sql: 'SELECT amount FROM missing_table -- anchor:ora',
    });
    assert.strictEqual(ora.ok, false);
    assert.strictEqual(ora.status, 400);
    assert.strictEqual(ora.decision, 'error');
    assert.strictEqual(ora.show_rows, false);
    assert.strictEqual(ora.rows, null);
    assert.strictEqual(ora.receipt, null);
    assert.strictEqual(ora.reason, 'ORA-00942: table or view does not exist');
    assert.strictEqual(ora.error, 'ORA-00942: table or view does not exist');
    assert.notStrictEqual(ora.error, 'HTTP 400');

    const next = await client.query({
      session_id: session.session_id,
      sql: 'SELECT amount FROM sales',
      follow_up: true,
    });
    assert.strictEqual(next.ok, false);
    assert.strictEqual(next.status, 400);
    const afterFailure = classifyAnchorFailure({
      status: next.status,
      message: next.error,
      priorQueryFailed: true,
    });
    assert.strictEqual(afterFailure.sessionInvalid, true);
    assert.match(afterFailure.message, /session is invalid after a failed query/);

    const fresh = await client.openSession();
    const http400 = await client.query({
      session_id: fresh.session_id,
      sql: 'SELECT * FROM LINEITEM -- anchor:http-400',
    });
    assert.strictEqual(http400.status, 400);
    assert.match(http400.error, /ORA-00904/);
    assert.strictEqual(http400.error.includes('Turn Anchor mode off'), false);
    const firstFailure = classifyAnchorFailure({
      status: 400,
      message: http400.error,
      priorQueryFailed: false,
    });
    assert.strictEqual(firstFailure.sessionInvalid, false);

    const missing = await client.query({ session_id: 'sess_missing', sql: 'SELECT 1 FROM dual' });
    assert.strictEqual(missing.status, 404);
    assert.match(missing.error, /unknown session/);
    assert.strictEqual(classifyAnchorFailure({
      status: 404,
      message: missing.error,
      priorQueryFailed: false,
    }).sessionInvalid, true);
  } finally {
    await closeServer(mock);
  }
});

test('UI does not mention the server token', () => {
  const html = fs.readFileSync(path.join(__dirname, 'app', 'index.html'), 'utf8');
  const server = fs.readFileSync(path.join(__dirname, 'sql-learn-server.js'), 'utf8');
  assert.strictEqual(html.includes('ANCHOR_HTTP_TOKEN'), false);
  assert.strictEqual(html.includes('Authorization'), false);
  assert.ok(html.includes('id="anchorModeToggle"'));
  assert.ok(html.includes("get('anchor') === '1'"));
  assert.ok(html.includes('anchorDemoUnlocked'));
  assert.ok(html.includes('bar.hidden = !anchorDemoVisible()'));
  assert.ok(html.includes('data-anchor-replay'));
  assert.ok(html.includes('anchorRepin'));
  assert.ok(html.includes('not a zero-row result'));
  assert.ok(html.includes('Start a fresh snapshot'));
  assert.ok(html.includes('suggestLeadingSqlTypo'));
  assert.strictEqual(html.includes('Turn Anchor mode off to run SQL on the lab database'), false);
  assert.ok(server.includes('anchor_configured: anchor.configured'));
  assert.strictEqual(server.includes('ANCHOR_HTTP_TOKEN'), false);
});

function waitForText(proc, needle, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buf = '';
    let done = false;
    const timer = setTimeout(() => {
      finish(new Error('timeout waiting for ' + needle + '\n' + buf.slice(-600)));
    }, timeoutMs);
    function finish(err, value) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      proc.stdout.off('data', onData);
      proc.stderr.off('data', onData);
      proc.off('exit', onExit);
      if (err) reject(err);
      else resolve(value);
    }
    function onData(chunk) {
      buf += chunk.toString();
      if (buf.includes(needle)) finish(null, buf);
    }
    function onExit(code) {
      finish(new Error('process exited ' + code + '\n' + buf.slice(-800)));
    }
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('exit', onExit);
  });
}

function stopProc(proc) {
  if (!proc || proc.killed) return Promise.resolve();
  return new Promise((resolve) => {
    proc.once('exit', () => resolve());
    proc.kill('SIGTERM');
    setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch (_) {}
      resolve();
    }, 2000);
  });
}

test('HTTP routes keep direct /execute-sql and hide the token', async () => {
  const mock = createMockAnchorServer({ token: TOKEN });
  const mockPort = await listen(mock);
  const appPort = 3799;
  const proc = spawn(process.execPath, ['sql-learn-server.js'], {
    cwd: __dirname,
    env: Object.assign({}, process.env, {
      PORT: String(appPort),
      ANCHOR_URL: 'http://127.0.0.1:' + mockPort,
      ANCHOR_HTTP_TOKEN: TOKEN,
      EXECUTE_SQL_ENABLED: 'false',
      ENABLE_LLM_SQL_GEN: 'false',
      LLM_API_KEY: '',
      BOOK_EPUB_URL: '',
      BOOK_EPUB_PATH: '',
    }),
  });
  try {
    await waitForText(proc, 'HTTP API listening', 20000);
    const typoJs = await fetch('http://127.0.0.1:' + appPort + '/sql-typo.js').then((r) => r.text());
    assert.match(typoJs, /function suggestLeadingSqlTypo/);
    const health = await fetch('http://127.0.0.1:' + appPort + '/health').then((r) => r.json());
    assert.strictEqual(health.anchor_configured, true);
    assert.strictEqual(health.execute_sql_available, false);
    assert.strictEqual(JSON.stringify(health).includes(TOKEN), false);
    assert.strictEqual(JSON.stringify(health).includes('ANCHOR_URL'), false);

    const info = await fetch('http://127.0.0.1:' + appPort + '/api-info').then((r) => r.json());
    assert.strictEqual(JSON.stringify(info).includes(TOKEN), false);

    const direct = await fetch('http://127.0.0.1:' + appPort + '/execute-sql', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql: 'SELECT 1 FROM dual' }),
    });
    const directBody = await direct.json();
    assert.strictEqual(direct.status, 503);
    assert.match(directBody.error, /disabled on this server/);

    const opened = await fetch('http://127.0.0.1:' + appPort + '/anchor/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    }).then((r) => r.json());
    assert.strictEqual(opened.success, true);
    assert.ok(opened.session_id);

    const allowed = await fetch('http://127.0.0.1:' + appPort + '/anchor/query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: opened.session_id, sql: 'SELECT * FROM REGION', principal: 'NATIONAL' }),
    }).then((r) => r.json());
    assert.strictEqual(allowed.decision, 'allow');
    assert.strictEqual(allowed.attestation.status, 'complete');

    const blocked = await fetch('http://127.0.0.1:' + appPort + '/anchor/query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: opened.session_id, sql: 'DELETE FROM REGION' }),
    });
    assert.strictEqual(blocked.status, 400);

    const status = await fetch('http://127.0.0.1:' + appPort + '/anchor/status').then((r) => r.json());
    assert.strictEqual(status.configured, true);
    assert.strictEqual(status.reachable, true);
    assert.strictEqual(JSON.stringify(status).includes(TOKEN), false);

    assert.strictEqual(allowed.receipt.reconciliation, 'reconciled');
    const schema = await fetch('http://127.0.0.1:' + appPort + '/anchor/schema').then((r) => r.json());
    assert.strictEqual(schema.source, 'anchor');
    const sales = schema.tables.find((table) => table.name === 'SALES');
    assert.ok(sales.columns.some((col) => col.name === 'ORDER_ID'));

    const lookupQuestion = 'How many regions are there?';
    const anchoredGen = await fetch('http://127.0.0.1:' + appPort + '/generate-sql', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: lookupQuestion, anchor_schema: true }),
    });
    const anchoredBody = await anchoredGen.json();
    assert.notStrictEqual(anchoredBody.generated_sql, 'SELECT COUNT(*) FROM REGION');
    assert.ok(anchoredBody.schema_tables.some((table) => table.name === 'SALES' && table.columns.includes('ORDER_ID')));
    const plainGen = await fetch('http://127.0.0.1:' + appPort + '/generate-sql', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: lookupQuestion }),
    }).then((r) => r.json());
    assert.strictEqual(plainGen.generated_sql, 'SELECT COUNT(*) FROM REGION');

    const oraSession = await fetch('http://127.0.0.1:' + appPort + '/anchor/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    }).then((r) => r.json());
    const ora = await fetch('http://127.0.0.1:' + appPort + '/anchor/query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: oraSession.session_id,
        sql: 'SELECT amount FROM missing_table -- anchor:ora',
      }),
    });
    const oraBody = await ora.json();
    assert.strictEqual(ora.status, 400);
    assert.strictEqual(oraBody.decision, 'error');
    assert.strictEqual(oraBody.rows, null);
    assert.strictEqual(oraBody.receipt, null);
    assert.strictEqual(oraBody.session_invalid, false);
    assert.strictEqual(oraBody.reason, 'ORA-00942: table or view does not exist');
    assert.strictEqual(oraBody.error, 'ORA-00942: table or view does not exist');
    assert.notStrictEqual(oraBody.error, 'HTTP 400');
    const stuck = await fetch('http://127.0.0.1:' + appPort + '/anchor/query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: oraSession.session_id, sql: 'SELECT amount FROM sales', follow_up: true }),
    });
    const stuckBody = await stuck.json();
    assert.strictEqual(stuck.status, 400);
    assert.strictEqual(stuckBody.session_invalid, true);
    assert.match(stuckBody.error, /session is invalid after a failed query/);
    assert.strictEqual(String(stuckBody.error).includes('Turn Anchor mode off'), false);

    const missingSession = await fetch('http://127.0.0.1:' + appPort + '/anchor/query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: 'sess_missing', sql: 'SELECT 1 FROM dual' }),
    });
    const missingBody = await missingSession.json();
    assert.strictEqual(missingSession.status, 404);
    assert.match(missingBody.error, /unknown session/);
    assert.strictEqual(missingBody.session_invalid, true);
  } finally {
    await stopProc(proc);
    await closeServer(mock);
  }
});

test('routes report Anchor as not configured when ANCHOR_URL is unset', async () => {
  const appPort = 3801;
  const proc = spawn(process.execPath, ['sql-learn-server.js'], {
    cwd: __dirname,
    env: Object.assign({}, process.env, {
      PORT: String(appPort),
      ANCHOR_URL: '',
      ANCHOR_HTTP_TOKEN: '',
      EXECUTE_SQL_ENABLED: 'false',
      BOOK_EPUB_URL: '',
      BOOK_EPUB_PATH: '',
    }),
  });
  try {
    await waitForText(proc, 'HTTP API listening', 20000);
    const health = await fetch('http://127.0.0.1:' + appPort + '/health').then((r) => r.json());
    assert.strictEqual(health.anchor_configured, false);
    const status = await fetch('http://127.0.0.1:' + appPort + '/anchor/status').then((r) => r.json());
    assert.deepStrictEqual(status, { configured: false, reachable: false });
    const query = await fetch('http://127.0.0.1:' + appPort + '/anchor/query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: 'sess_x', sql: 'SELECT 1 FROM dual' }),
    });
    assert.strictEqual(query.status, 503);
    const body = await query.json();
    assert.strictEqual(body.anchor_configured, false);
  } finally {
    await stopProc(proc);
  }
});
