# Easy NL2SQL

Natural language to Oracle SQL: course book, AI explain, and optional live runs. The browser UI is `app/index.html` (Netlify). The API is `sql-learn-server.js` (Render). `netlify.toml` proxies API paths to the Node server.

```bash
npm start
```

The server listens on `0.0.0.0:$PORT` (default 3000). Copy `.env.example` to `.env` for LLM, Oracle, and book settings. See `ARCHITECTURE.md` for the rest of the layout.

## Optional Anchor demo

Anchor is a separate private gateway. This app can pin a conversation to one database snapshot, show the receipt Anchor returns, and show an attestation for a demo principal. The checks themselves run inside Anchor.

Set these on the **Node server only** (Render). Do not put the token in Netlify or in the browser.

| Variable | Required | Purpose |
|----------|----------|---------|
| `ANCHOR_URL` | yes, to show the toggle | Base URL of the Anchor service, with no path suffix. |
| `ANCHOR_HTTP_TOKEN` | yes, when URL is set | Bearer token. Stays on the server. |
| `ANCHOR_TIMEOUT_MS` | no | Timeout in milliseconds. Default `15000`. |

When `ANCHOR_URL` is unset, the Anchor toggle is hidden and SQL execution stays on the existing `/execute-sql` and lab Oracle paths.

### Try it locally against the mock

Terminal 1:

```bash
ANCHOR_HTTP_TOKEN=mock-token npm run mock:anchor
```

The mock listens on `127.0.0.1:8791`.

Terminal 2:

```bash
ANCHOR_URL=http://127.0.0.1:8791 ANCHOR_HTTP_TOKEN=mock-token npm start
```

Open `http://127.0.0.1:3000/?anchor=1`. The Anchor controls stay hidden on the ordinary page. The `anchor=1` flag reveals them; the toggle is still off until you turn **Anchor mode** on. Ask a question in the SQL lab, or paste a `SELECT`. Choose principal `NATIONAL` or `EAST` to see an attestation badge. `EAST` is an incomplete answer with an at-least bound.

SQL comments select other mock responses (the mock does not judge the SQL):

- `-- anchor:withhold` — withheld, with a reason (not zero rows)
- `-- anchor:ora` — database error text such as `ORA-00942` (the next call on that session is invalid)
- `-- anchor:http-400` — the same kind of error as an HTTP 400 body

In Anchor mode the tutor is given Anchor's demo tables (`list_tables` / `describe_table`, cached) instead of the TPC-H lab schema. A one-letter slip such as `ELECT SUM(amount)` is offered back as `SELECT` rather than sent to the model.
- `-- anchor:refuse` — refused
- `-- anchor:lease-failed` — the pinned snapshot could not be leased
- `-- anchor:attest-refused` — attestation refused

**Repin snapshot** asks for a new snapshot. **Replay receipt** on an answer replays that receipt. `npm run test:anchor` covers the adapter and these routes.
