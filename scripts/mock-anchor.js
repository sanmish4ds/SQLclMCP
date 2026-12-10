#!/usr/bin/env node
/**
 * Tiny Anchor stand-in for local Easy NL2SQL demos.
 *
 * It speaks the HTTP contract only. It does not decide whether a breakdown
 * adds up — canned SQL comments pick a response so the UI can be exercised:
 *   -- anchor:withhold        decision withhold (empty rows, with a reason)
 *   -- anchor:refuse          decision refuse
 *   -- anchor:lease-failed    decision lease_failed
 *   -- anchor:attest-refused  decision allow, attestation status refused
 * Principal EAST  -> attestation incomplete, bound at least 40 revenue
 * Principal set   -> attestation complete (unless the comment above)
 * No principal    -> allow, no attestation
 *
 *   ANCHOR_HTTP_TOKEN=mock-token node scripts/mock-anchor.js
 * Default listen: 127.0.0.1:8791
 */

const http = require('http');

function createMockAnchorServer(options = {}) {
  const token = String(options.token != null ? options.token : (process.env.ANCHOR_HTTP_TOKEN || 'mock-token')).trim();
  const sessions = new Map();
  const receipts = new Map();
  let scnClock = 1000;
  let seq = 1;

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk.toString();
        if (body.length > 1_000_000) {
          reject(Object.assign(new Error('too large'), { status: 413 }));
          try { req.destroy(); } catch (_) {}
        }
      });
      req.on('end', () => {
        if (!body.trim()) return resolve({});
        try { resolve(JSON.parse(body)); }
        catch (err) { reject(Object.assign(new Error('invalid json'), { status: 400 })); }
      });
    });
  }

  function send(res, status, obj) {
    const payload = JSON.stringify(obj);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(payload),
    });
    res.end(payload);
  }

  function authorized(req) {
    const header = String(req.headers.authorization || '');
    const match = header.match(/^Bearer\s+(.+)$/i);
    return !!(match && match[1].trim() === token);
  }

  function fixture(sql, principal) {
    const text = String(sql || '');
    if (/anchor:\s*recon-null/i.test(text)) {
      return { decision: 'allow', reason: null, rows: [{ REGION: 'EAST', REVENUE: 40 }], reconciliation: null };
    }
    if (/anchor:\s*recon-na/i.test(text)) {
      return {
        decision: 'allow',
        reason: null,
        rows: [{ REGION: 'EAST', REVENUE: 40 }],
        reconciliationStatus: 'not_applicable',
      };
    }
    if (/anchor:\s*lease[-_ ]?failed/i.test(text)) {
      return { decision: 'lease_failed', reason: 'Could not lease the pinned snapshot.', rows: [] };
    }
    if (/anchor:\s*refuse/i.test(text)) {
      return { decision: 'refuse', reason: 'Anchor refused this query.', rows: [] };
    }
    if (/anchor:\s*withhold/i.test(text)) {
      return {
        decision: 'withhold',
        reason: 'This breakdown was withheld because it does not add up to the earlier total.',
        rows: [],
      };
    }
    const eastOnly = String(principal || '').toUpperCase() === 'EAST';
    const rows = eastOnly
      ? [{ REGION: 'EAST', REVENUE: 40 }]
      : [{ REGION: 'EAST', REVENUE: 40 }, { REGION: 'WEST', REVENUE: 60 }];
    let attestation = null;
    if (principal) {
      if (/anchor:\s*attest[-_ ]?refused/i.test(text)) {
        attestation = { status: 'refused', reason: 'Attestation refused for this principal.', signature: 'mock-signature' };
      } else if (eastOnly) {
        attestation = {
          status: 'incomplete',
          bound: { comparison: 'at_least', value: 40, measure: 'revenue' },
          signature: 'mock-signature',
        };
      } else {
        attestation = { status: 'complete', signature: 'mock-signature' };
      }
    }
    return { decision: 'allow', reason: null, rows, attestation };
  }

  const server = http.createServer(async (req, res) => {
    server.mcpCalls = server.mcpCalls || 0;
    const url = new URL(req.url, 'http://127.0.0.1');
    try {
      if (req.method === 'GET' && url.pathname === '/health') {
        send(res, 200, { status: 'ok', service: 'anchor', version: '0.1.0' });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/mcp') {
        if (!authorized(req)) {
          send(res, 401, { error: 'unauthorized' });
          return;
        }
        const mcpBody = await readBody(req);
        if (mcpBody.method === 'initialize') {
          res.setHeader('mcp-session-id', 'mock-mcp');
          send(res, 200, {
            jsonrpc: '2.0',
            id: mcpBody.id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'anchor', version: '0.1.0' },
            },
          });
          return;
        }
        if (mcpBody.method === 'notifications/initialized') {
          res.writeHead(202);
          res.end();
          return;
        }
        if (mcpBody.method === 'tools/call') {
          const name = mcpBody.params && mcpBody.params.name;
          const args = (mcpBody.params && mcpBody.params.arguments) || {};
          if (name === 'list_tables') {
            server.mcpCalls += 1;
            send(res, 200, {
              jsonrpc: '2.0',
              id: mcpBody.id,
              result: {
                content: [{
                  type: 'text',
                  text: JSON.stringify([
                    { schema: 'ANCHOR_APP', table: 'SALES' },
                    { schema: 'ANCHOR_APP', table: 'ACCOUNTS' },
                  ]),
                }],
              },
            });
            return;
          }
          if (name === 'describe_table') {
            const table = String(args.table_name || args.table || args.name || '').toUpperCase();
            const columns = table === 'ACCOUNTS'
              ? [
                { name: 'BALANCE', type: 'NUMBER' },
                { name: 'REGION', type: 'VARCHAR2' },
              ]
              : [
                { name: 'AMOUNT', type: 'NUMBER' },
                { name: 'REGION_ID', type: 'VARCHAR2' },
                { name: 'SOLD_ON', type: 'DATE' },
                { name: 'ORDER_ID', type: 'NUMBER' },
              ];
            send(res, 200, {
              jsonrpc: '2.0',
              id: mcpBody.id,
              result: { content: [{ type: 'text', text: JSON.stringify({ table, columns }) }] },
            });
            return;
          }
          send(res, 200, {
            jsonrpc: '2.0',
            id: mcpBody.id,
            error: { code: -32601, message: 'unknown tool' },
          });
          return;
        }
        send(res, 400, { error: 'unsupported mcp method' });
        return;
      }
      if (!authorized(req)) {
        send(res, 401, { error: 'unauthorized' });
        return;
      }
      const body = (req.method === 'POST') ? await readBody(req) : {};

      if (req.method === 'POST' && url.pathname === '/v1/sessions') {
        const id = 'sess_' + String(seq++);
        const scn = ++scnClock;
        const session = {
          session_id: id,
          pinned: body.pin !== false,
          scn,
          acquired_at: new Date().toISOString(),
          backend: 'mock',
          queries: 0,
          broken: false,
        };
        sessions.set(id, session);
        send(res, 200, {
          session_id: session.session_id,
          pinned: session.pinned,
          scn: session.scn,
          acquired_at: session.acquired_at,
          backend: session.backend,
        });
        return;
      }

      const repin = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/repin$/);
      if (req.method === 'POST' && repin) {
        const id = decodeURIComponent(repin[1]);
        const session = sessions.get(id);
        if (!session) {
          send(res, 404, { error: 'unknown session' });
          return;
        }
        const from = session.scn;
        session.scn = ++scnClock;
        send(res, 200, {
          session_id: id,
          scn: session.scn,
          drift: { from_scn: from, to_scn: session.scn, summary: 'Snapshot moved from ' + from + ' to ' + session.scn },
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/query') {
        const session = sessions.get(String(body.session_id || ''));
        if (!session) {
          send(res, 404, { error: 'unknown session' });
          return;
        }
        if (session.broken) {
          send(res, 400, { error: 'session is invalid after a failed query' });
          return;
        }
        const sqlText = String(body.sql || '');
        if (/anchor:\s*http-400/i.test(sqlText)) {
          session.broken = true;
          send(res, 400, { error: 'ORA-00904: "LINEITEM"."L_ORDERKEY": invalid identifier' });
          return;
        }
        if (/anchor:\s*ora\b/i.test(sqlText)) {
          session.broken = true;
          send(res, 400, {
            decision: 'error',
            reason: 'ORA-00942: table or view does not exist',
            rows: [],
            receipt: null,
          });
          return;
        }
        const followUp = body.follow_up === true;
        if (followUp && session.queries < 1) {
          send(res, 400, { error: 'follow_up requires an earlier query in this session' });
          return;
        }
        session.queries += 1;
        const picked = fixture(body.sql, body.principal);
        if (picked.decision === 'error') session.broken = true;
        const receiptId = 'rcpt_' + String(seq++);
        const reconciliation = picked.reconciliation === null
          ? null
          : { status: picked.reconciliationStatus || (picked.decision === 'allow' ? 'reconciled' : picked.decision) };
        const receipt = {
          id: receiptId,
          scn: session.scn,
          query_hash: 'qh_' + receiptId,
          executed_query_hash: picked.decision === 'allow' ? 'eq_' + receiptId : null,
          reconciliation,
          result_digest: 'rd_' + receiptId,
          receipt_hash: 'rh_' + receiptId,
          decision: picked.decision,
        };
        receipts.set(receiptId, receipt);
        const columns = picked.rows.length ? Object.keys(picked.rows[0]) : [];
        const out = {
          decision: picked.decision,
          reason: picked.reason,
          rows: picked.rows,
          columns,
          receipt,
        };
        if (picked.attestation) out.attestation = picked.attestation;
        if (String(body.principal || '').toUpperCase() === 'EAST' && picked.decision === 'allow' && picked.attestation) {
          out.attestation = Object.assign({ hidden_total: 999999 }, picked.attestation);
        }
        send(res, 200, out);
        return;
      }

      const replay = url.pathname.match(/^\/v1\/receipts\/([^/]+)\/replay$/);
      if (req.method === 'POST' && replay) {
        const id = decodeURIComponent(replay[1]);
        const receipt = receipts.get(id);
        if (!receipt) {
          send(res, 404, { error: 'unknown receipt' });
          return;
        }
        if (receipt.decision === 'withhold' || receipt.decision === 'refuse' || receipt.decision === 'lease_failed') {
          send(res, 200, { status: 'not_replayable', reason: 'No executable result was stored for this receipt.' });
          return;
        }
        if (/_stale$/.test(id)) {
          send(res, 200, { status: 'not_reproduced' });
          return;
        }
        send(res, 200, { status: 'reproduced', receipt_id: id });
        return;
      }

      send(res, 404, { error: 'not found' });
    } catch (err) {
      if (res.writableEnded) return;
      send(res, err.status || 500, { error: err.message || 'error' });
    }
  });

  return server;
}

function listen(port, host) {
  const server = createMockAnchorServer();
  return new Promise((resolve) => {
    server.listen(port, host, () => resolve(server));
  });
}

if (require.main === module) {
  const port = Number(process.env.ANCHOR_MOCK_PORT || 8791);
  const host = process.env.ANCHOR_MOCK_HOST || '127.0.0.1';
  listen(port, host).then(() => {
    console.log('[mock-anchor] listening on http://' + host + ':' + port);
  });
}

module.exports = { createMockAnchorServer };
