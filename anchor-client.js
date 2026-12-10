/**
 * Server-side client for the Anchor trust gateway.
 *
 * Easy NL2SQL calls Anchor over HTTP. The browser never sees ANCHOR_HTTP_TOKEN.
 * Response-shape differences stay in this file; routes and the UI consume the
 * normalized objects returned here.
 *
 * Env: ANCHOR_URL, ANCHOR_HTTP_TOKEN, ANCHOR_TIMEOUT_MS (default 15000).
 */

function trimBase(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function pick(obj, keys) {
  const o = asObject(obj);
  if (!o) return undefined;
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(o, key) && o[key] !== undefined && o[key] !== null && o[key] !== '') {
      return o[key];
    }
  }
  return undefined;
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return null;
}

function safeId(value) {
  const s = firstString(value);
  if (!s || s.length > 200) return null;
  if (!/^[A-Za-z0-9_.:-]+$/.test(s)) return null;
  return s;
}

function normalizeDecision(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (s === 'allow' || s === 'allowed' || s === 'ok') return 'allow';
  if (s === 'withhold' || s === 'withheld') return 'withhold';
  if (s === 'refuse' || s === 'refused' || s === 'denied' || s === 'deny') return 'refuse';
  if (s === 'lease_failed' || s === 'lease_failure') return 'lease_failed';
  if (s === 'error' || s === 'db_error' || s === 'query_error' || s === 'failed') return 'error';
  return null;
}

function messageText(value) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  const obj = asObject(value);
  if (!obj) return null;
  return firstString(obj.message, obj.detail, obj.reason, obj.error) || null;
}

function reconciliationStatus(value) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'boolean') return value ? 'reconciled' : 'not_reconciled';
  const obj = asObject(value);
  if (!obj) return null;
  const status = firstString(pick(obj, ['status', 'state', 'result', 'outcome']));
  if (status) return status;
  if (typeof obj.reconciled === 'boolean') return obj.reconciled ? 'reconciled' : 'not_reconciled';
  return null;
}

function columnName(col, index) {
  if (typeof col === 'string' && col.trim()) return col.trim();
  if (typeof col === 'number' && Number.isFinite(col)) return String(col);
  const o = asObject(col);
  if (o) {
    const name = firstString(o.name, o.column, o.field, o.label);
    if (name) return name;
  }
  return 'col_' + String(index + 1);
}

function normalizeTabular(payload) {
  const root = asObject(payload) || {};
  const nested = asObject(root.result) || asObject(root.data) || null;
  const src = nested && (nested.rows || nested.records || nested.columns || nested.column_names)
    ? nested
    : root;
  const rawColumns = src.columns || src.column_names || src.fields || root.columns;
  let rows = src.rows || src.records || root.rows;
  if (!Array.isArray(rows)) rows = [];
  let columns;
  if (Array.isArray(rawColumns) && rawColumns.length) {
    columns = rawColumns.map(columnName);
  } else if (rows.length && asObject(rows[0])) {
    columns = Object.keys(rows[0]);
  } else if (rows.length && Array.isArray(rows[0])) {
    columns = rows[0].map((_, i) => 'col_' + String(i + 1));
  } else {
    columns = [];
  }
  const objects = rows.map((row) => {
    if (Array.isArray(row)) {
      const out = {};
      columns.forEach((col, i) => { out[col] = row[i]; });
      return out;
    }
    if (asObject(row)) return row;
    return { value: row };
  });
  return { columns, rows: objects };
}

function normalizeReceipt(payload) {
  const root = asObject(payload) || {};
  const receipt = asObject(root.receipt) || asObject(root.proof) || {};
  const id = safeId(pick(receipt, ['id', 'receipt_id', 'receiptId']) || pick(root, ['receipt_id', 'receiptId']));
  const scn = pick(receipt, ['scn', 'snapshot', 'snapshot_scn', 'system_change_number']);
  let reconciliation = reconciliationStatus(pick(receipt, ['reconciliation', 'reconciliation_status', 'reconciliationStatus']));
  if (!reconciliation && typeof receipt.reconciled === 'boolean') {
    reconciliation = receipt.reconciled ? 'reconciled' : 'not_reconciled';
  }
  const out = {
    id,
    scn: scn === undefined ? null : scn,
    query_hash: firstString(pick(receipt, ['query_hash', 'queryHash'])),
    executed_query_hash: firstString(pick(receipt, ['executed_query_hash', 'executedQueryHash'])),
    reconciliation,
    result_digest: firstString(pick(receipt, ['result_digest', 'resultDigest'])),
    receipt_hash: firstString(pick(receipt, ['receipt_hash', 'receiptHash'])),
  };
  const any = out.id || out.scn != null || out.query_hash || out.executed_query_hash
    || out.reconciliation || out.result_digest || out.receipt_hash;
  return any ? out : null;
}

function normalizeBound(attestation) {
  const a = asObject(attestation) || {};
  const bound = asObject(a.bound) || asObject(a.lower_bound) || asObject(a.lowerBound) || {};
  const comparisonRaw = String(pick(bound, ['comparison', 'op']) || 'at_least').trim().toLowerCase();
  const comparison = (comparisonRaw === '>=' || comparisonRaw === 'gte' || comparisonRaw === 'atleast')
    ? 'at_least'
    : comparisonRaw.replace(/[\s-]+/g, '_');
  const value = bound.value !== undefined && bound.value !== null
    ? bound.value
    : (bound.at_least !== undefined && bound.at_least !== null
      ? bound.at_least
      : (a.at_least !== undefined && a.at_least !== null ? a.at_least : null));
  return {
    comparison: comparison || 'at_least',
    value,
    measure: firstString(pick(bound, ['measure', 'metric']), pick(a, ['measure', 'metric'])),
  };
}

function normalizeAttestation(payload) {
  const root = asObject(payload) || {};
  const attestation = asObject(root.attestation) || asObject(root.completeness);
  if (!attestation) return null;
  const statusRaw = String(pick(attestation, ['status', 'completeness', 'outcome']) || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  let status = null;
  if (statusRaw === 'complete' || statusRaw === 'completed') status = 'complete';
  else if (statusRaw === 'incomplete' || statusRaw === 'partial') status = 'incomplete';
  else if (statusRaw === 'refused' || statusRaw === 'refuse' || statusRaw === 'denied') status = 'refused';
  else return null;
  return {
    status,
    bound: status === 'incomplete' ? normalizeBound(attestation) : null,
    reason: firstString(pick(attestation, ['reason', 'message', 'detail'])),
    signed: !!(attestation.signature || attestation.sig || attestation.mac),
  };
}

function defaultReason(decision) {
  if (decision === 'withhold') return 'Anchor withheld this answer.';
  if (decision === 'refuse') return 'Anchor refused this answer.';
  if (decision === 'lease_failed') return 'Anchor could not run this query on the pinned snapshot.';
  if (decision === 'error') return 'Anchor returned an error.';
  return null;
}

function normalizeQuery(payload) {
  const root = asObject(payload) || {};
  let decision = normalizeDecision(pick(root, ['decision', 'outcome', 'verdict']));
  if (!decision) decision = 'allow';
  const showRows = decision === 'allow';
  const tabular = showRows ? normalizeTabular(root) : { columns: [], rows: null };
  const reason = messageText(pick(root, ['reason', 'message', 'detail', 'withhold_reason', 'refusal_reason', 'error']))
    || defaultReason(decision);
  return {
    success: true,
    decision,
    reason: showRows ? messageText(pick(root, ['reason', 'message', 'detail'])) : reason,
    show_rows: showRows,
    columns: tabular.columns,
    rows: showRows ? tabular.rows : null,
    rowCount: showRows ? tabular.rows.length : null,
    receipt: normalizeReceipt(root),
    attestation: normalizeAttestation(root),
  };
}

function normalizeDrift(drift, scn) {
  if (drift == null) {
    return { summary: 'Snapshot repinned', from_scn: null, to_scn: scn == null ? null : scn };
  }
  if (typeof drift === 'string') {
    return { summary: drift.slice(0, 300), from_scn: null, to_scn: scn == null ? null : scn };
  }
  const d = asObject(drift) || {};
  const fromScn = pick(d, ['from_scn', 'previous_scn', 'old_scn', 'from']);
  const toScn = pick(d, ['to_scn', 'new_scn', 'scn', 'to']);
  const summary = firstString(pick(d, ['summary', 'message', 'reason']))
    || (
      (fromScn != null || toScn != null)
        ? 'Snapshot moved'
          + (fromScn != null ? ' from ' + String(fromScn) : '')
          + (toScn != null ? ' to ' + String(toScn) : '')
        : 'Snapshot repinned'
    );
  return {
    summary: String(summary).slice(0, 300),
    from_scn: fromScn === undefined ? null : fromScn,
    to_scn: toScn === undefined ? (scn == null ? null : scn) : toScn,
  };
}

function normalizeSession(payload) {
  const root = asObject(payload) || {};
  const session = asObject(root.session) || root;
  const scn = pick(session, ['scn', 'snapshot', 'snapshot_scn', 'system_change_number']);
  return {
    success: true,
    session_id: safeId(pick(session, ['session_id', 'sessionId', 'id'])),
    pinned: session.pinned !== false,
    scn: scn === undefined ? null : scn,
    acquired_at: firstString(pick(session, ['acquired_at', 'acquiredAt', 'pinned_at'])),
    backend: firstString(pick(session, ['backend', 'engine'])),
  };
}

function normalizeReplay(payload) {
  const root = asObject(payload) || {};
  const nested = asObject(root.replay) || asObject(root.result) || {};
  const raw = firstString(
    typeof root.replay === 'string' ? root.replay : null,
    typeof root.status === 'string' ? root.status : null,
    typeof root.result === 'string' ? root.result : null,
    pick(nested, ['status', 'outcome']),
    typeof nested.replay === 'string' ? nested.replay : null,
  ) || '';
  const s = raw.toLowerCase().replace(/[\s-]+/g, '_');
  let replayStatus = null;
  if (s.includes('not_replayable')) replayStatus = 'not_replayable';
  else if (s.includes('not_reproduced')) replayStatus = 'not_reproduced';
  else if (s.includes('reproduced')) replayStatus = 'reproduced';
  return {
    success: !!replayStatus,
    replay_status: replayStatus,
    detail: firstString(
      pick(root, ['detail', 'reason', 'message']),
      pick(nested, ['detail', 'reason', 'message']),
    ),
  };
}

function createAnchorClient(env = process.env) {
  const baseUrl = trimBase(env.ANCHOR_URL);
  const token = String(env.ANCHOR_HTTP_TOKEN || '').trim();
  const timeoutMs = Math.min(120000, Math.max(500, Number(env.ANCHOR_TIMEOUT_MS || 15000) || 15000));
  const configured = !!baseUrl;

  function redact(message) {
    let text = String(message || 'Anchor request failed').replace(/\s+/g, ' ').trim().slice(0, 300);
    if (token && text.includes(token)) text = text.split(token).join('[redacted]');
    return text || 'Anchor request failed';
  }

  function failure(res) {
    return {
      ok: false,
      success: false,
      configured,
      unavailable: !!res.unavailable,
      status: res.status || 0,
      error: redact(res.error),
    };
  }

  async function request(method, route, body, { auth = true } = {}) {
    if (!configured) {
      return { ok: false, status: 0, error: 'Anchor is not configured', configured: false };
    }
    if (auth && !token) {
      return { ok: false, status: 0, error: 'ANCHOR_HTTP_TOKEN is not set on the server' };
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const headers = { Accept: 'application/json' };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (auth && token) headers.Authorization = 'Bearer ' + token;
      const res = await fetch(baseUrl + route, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
      });
      const text = await res.text();
      let json = null;
      if (text) {
        try { json = JSON.parse(text); } catch (_) { json = null; }
      }
      if (res.status === 401) return { ok: false, status: 401, error: 'unauthorized' };
      if (!res.ok) {
        const upstream = asObject(json) || {};
        const msg = messageText(upstream.error)
          || messageText(upstream.message)
          || messageText(upstream.reason)
          || ('HTTP ' + res.status);
        return { ok: false, status: res.status, error: msg, body: upstream };
      }
      return { ok: true, status: res.status, body: json };
    } catch (err) {
      const timedOut = err && err.name === 'AbortError';
      return {
        ok: false,
        unavailable: true,
        status: 0,
        error: timedOut ? 'Anchor timed out' : 'Anchor is unreachable',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function status() {
    if (!configured) return { configured: false, reachable: false };
    const res = await request('GET', '/health', undefined, { auth: false });
    if (!res.ok) {
      return { configured: true, reachable: false, error: redact(res.error) };
    }
    const body = asObject(res.body) || {};
    return {
      configured: true,
      reachable: true,
      service: firstString(body.service),
      version: firstString(body.version),
    };
  }

  async function openSession() {
    const res = await request('POST', '/v1/sessions', { pin: true });
    if (!res.ok) return failure(res);
    const session = normalizeSession(res.body);
    if (!session.session_id) {
      return { ok: false, success: false, status: 502, error: 'Anchor did not return a session id' };
    }
    return { ok: true, ...session };
  }

  async function query(input) {
    const src = input || {};
    const sessionId = safeId(src.sessionId || src.session_id);
    const sql = String(src.sql || '').trim();
    if (!sessionId) return { ok: false, success: false, status: 400, error: 'session_id is required' };
    if (!sql) return { ok: false, success: false, status: 400, error: 'sql is required' };
    const payload = { session_id: sessionId, sql };
    if (src.followUp === true || src.follow_up === true) payload.follow_up = true;
    const principal = firstString(src.principal);
    if (principal) payload.principal = principal.slice(0, 64);
    const maxRows = Number(src.maxRows != null ? src.maxRows : src.max_rows);
    if (Number.isFinite(maxRows) && maxRows > 0) payload.max_rows = Math.min(500, Math.floor(maxRows));
    const res = await request('POST', '/v1/query', payload);
    if (!res.ok) {
      const upstream = asObject(res.body);
      if (upstream && normalizeDecision(pick(upstream, ['decision', 'outcome', 'verdict'])) === 'error') {
        const normalized = normalizeQuery(upstream);
        const reason = normalized.reason || res.error;
        return {
          ok: false,
          status: res.status,
          ...normalized,
          success: false,
          reason,
          error: reason,
        };
      }
      return failure(res);
    }
    return { ok: true, ...normalizeQuery(res.body) };
  }

  async function repin(sessionId) {
    const id = safeId(sessionId);
    if (!id) return { ok: false, success: false, status: 400, error: 'session_id is required' };
    const res = await request('POST', '/v1/sessions/' + encodeURIComponent(id) + '/repin', {});
    if (!res.ok) return failure(res);
    const body = asObject(res.body) || {};
    const session = normalizeSession(body);
    const scn = session.scn != null ? session.scn : pick(body, ['scn', 'snapshot', 'snapshot_scn']);
    return {
      ok: true,
      success: true,
      session_id: session.session_id || id,
      scn: scn === undefined ? null : scn,
      pinned: true,
      drift: normalizeDrift(body.drift, scn === undefined ? null : scn),
    };
  }

  const STATIC_TABLES = [
    {
      schema: 'ANCHOR_APP',
      name: 'SALES',
      columns: [
        { name: 'AMOUNT', type: null },
        { name: 'REGION_ID', type: null },
        { name: 'SOLD_ON', type: null },
      ],
    },
    {
      schema: 'ANCHOR_APP',
      name: 'ACCOUNTS',
      columns: [
        { name: 'BALANCE', type: null },
        { name: 'REGION', type: null },
      ],
    },
  ];

  let schemaCache = null;
  let mcpSessionId = null;
  let mcpRpc = 1;

  function staticSchema() {
    return {
      source: 'static',
      tables: STATIC_TABLES.map((table) => ({
        schema: table.schema,
        name: table.name,
        columns: table.columns.map((col) => ({ name: col.name, type: col.type })),
      })),
    };
  }

  function parseMcpPayload(text) {
    const raw = String(text || '').trim();
    if (!raw) return null;
    if (raw.startsWith('{') || raw.startsWith('[')) {
      try { return JSON.parse(raw); } catch (_) { return null; }
    }
    const dataLines = raw.split(/\r?\n/).filter((line) => line.startsWith('data:'));
    for (let i = dataLines.length - 1; i >= 0; i -= 1) {
      const payload = dataLines[i].slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try { return JSON.parse(payload); } catch (_) { /* keep looking */ }
    }
    return null;
  }

  function toolPayload(body) {
    const result = asObject(body && body.result) || {};
    if (result.structuredContent && typeof result.structuredContent === 'object') return result.structuredContent;
    const content = Array.isArray(result.content) ? result.content : [];
    const text = content.map((part) => (part && typeof part.text === 'string' ? part.text : '')).join('\n').trim();
    if (!text) return result;
    try { return JSON.parse(text); } catch (_) { return text; }
  }

  function parseTableList(payload) {
    const value = typeof payload === 'string' ? payload : payload;
    let items = [];
    if (Array.isArray(value)) items = value;
    else if (asObject(value)) {
      const obj = value;
      items = obj.tables || obj.table_names || obj.names || [];
    } else if (typeof value === 'string') {
      const lines = value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      items = lines;
    }
    const tables = [];
    for (const item of items) {
      if (typeof item === 'string' && item.trim()) {
        const parts = item.trim().split('.');
        const name = parts.pop();
        tables.push({ schema: parts.join('.') || null, name: name.toUpperCase() });
      } else if (asObject(item)) {
        const name = firstString(item.table, item.table_name, item.name, item.tableName);
        if (!name) continue;
        tables.push({
          schema: firstString(item.schema, item.owner, item.table_schema),
          name: name.toUpperCase(),
        });
      }
    }
    return tables.slice(0, 30);
  }

  function parseColumns(payload, tableName) {
    let rows = [];
    if (Array.isArray(payload)) rows = payload;
    else if (asObject(payload)) {
      const obj = payload;
      rows = obj.columns || obj.fields || obj.column_names || [];
      if (!Array.isArray(rows) && Array.isArray(obj.tables)) {
        const match = obj.tables.find((table) => {
          const name = firstString(table.name, table.table, table.table_name);
          return name && name.toUpperCase() === tableName;
        });
        if (match) rows = match.columns || [];
      }
    }
    if (!Array.isArray(rows)) return [];
    return rows.map((col, index) => {
      if (typeof col === 'string') return { name: col.toUpperCase(), type: null };
      const obj = asObject(col) || {};
      const name = firstString(obj.name, obj.column_name, obj.column, obj.field) || columnName(col, index);
      const type = firstString(obj.type, obj.data_type, obj.dataType);
      return { name: String(name).toUpperCase(), type };
    }).filter((col) => col.name);
  }

  async function mcpPost(payload, { notify = false } = {}) {
    if (!configured || !token) return { ok: false, status: 0, body: null };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const headers = {
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + token,
      };
      if (mcpSessionId) {
        headers['mcp-session-id'] = mcpSessionId;
        headers['Mcp-Session-Id'] = mcpSessionId;
      }
      const res = await fetch(baseUrl + '/mcp', {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      });
      const sid = res.headers.get('mcp-session-id') || res.headers.get('Mcp-Session-Id');
      if (sid) mcpSessionId = sid.trim();
      const text = await res.text();
      const body = parseMcpPayload(text);
      if (!res.ok || (body && body.error)) return { ok: false, status: res.status, body };
      return { ok: true, status: res.status, body };
    } catch (_) {
      return { ok: false, status: 0, body: null };
    } finally {
      clearTimeout(timer);
    }
  }

  async function loadLiveSchema() {
    const init = await mcpPost({
      jsonrpc: '2.0',
      id: mcpRpc++,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'easy-nl2sql', version: '1.0.0' },
      },
    });
    if (!init.ok) return null;
    await mcpPost({ jsonrpc: '2.0', method: 'notifications/initialized' }, { notify: true });
    const listed = await mcpPost({
      jsonrpc: '2.0',
      id: mcpRpc++,
      method: 'tools/call',
      params: { name: 'list_tables', arguments: {} },
    });
    if (!listed.ok) return null;
    const tables = parseTableList(toolPayload(listed.body));
    if (!tables.length) return null;
    for (const table of tables) {
      const described = await mcpPost({
        jsonrpc: '2.0',
        id: mcpRpc++,
        method: 'tools/call',
        params: {
          name: 'describe_table',
          arguments: {
            table_name: table.name,
            table: table.name,
            name: table.name,
            schema: table.schema || undefined,
          },
        },
      });
      table.columns = described.ok ? parseColumns(toolPayload(described.body), table.name) : [];
    }
    return { source: 'anchor', tables };
  }

  async function demoSchema() {
    const now = Date.now();
    if (schemaCache && schemaCache.until > now) return schemaCache.value;
    let value = null;
    try {
      value = await loadLiveSchema();
    } catch (_) {
      value = null;
    }
    if (!value || !value.tables || !value.tables.length) value = staticSchema();
    const ttl = value.source === 'anchor' ? 5 * 60 * 1000 : 15000;
    schemaCache = { until: now + ttl, value };
    return value;
  }

  async function replay(receiptId) {
    const id = safeId(receiptId);
    if (!id) return { ok: false, success: false, status: 400, error: 'receipt_id is required' };
    const res = await request('POST', '/v1/receipts/' + encodeURIComponent(id) + '/replay', {});
    if (!res.ok) return failure(res);
    const replayed = normalizeReplay(res.body);
    if (!replayed.replay_status) {
      return { ok: false, success: false, status: 502, error: 'Anchor did not return a replay status' };
    }
    return { ok: true, ...replayed };
  }

  return {
    configured,
    timeoutMs,
    status,
    openSession,
    query,
    repin,
    replay,
    demoSchema,
  };
}

function formatAnchorSchemaHint(schema) {
  const tables = schema && Array.isArray(schema.tables) ? schema.tables : [];
  if (!tables.length) return 'ANCHOR_APP.SALES (AMOUNT, REGION_ID, SOLD_ON)\nANCHOR_APP.ACCOUNTS (BALANCE, REGION)';
  return tables.map((table) => {
    const cols = (table.columns || []).map((col) => (col.type ? col.name + ' ' + col.type : col.name)).join(', ');
    const qual = table.schema ? table.schema + '.' + table.name : table.name;
    return qual + (cols ? ' (' + cols + ')' : '');
  }).join('\n');
}

function classifyAnchorFailure({ status, message, priorQueryFailed }) {
  const msg = String(message || '').trim() || 'Anchor query failed';
  const textInvalid = /unknown session|invalid session|session is invalid|session (was )?not found|session expired|no longer valid/i.test(msg);
  const sessionInvalid = status === 404 || textInvalid || (status === 400 && !!priorQueryFailed);
  return { message: msg, sessionInvalid };
}

module.exports = {
  createAnchorClient,
  normalizeQuery,
  normalizeSession,
  normalizeReplay,
  normalizeReceipt,
  normalizeAttestation,
  formatAnchorSchemaHint,
  classifyAnchorFailure,
  reconciliationStatus,
};
