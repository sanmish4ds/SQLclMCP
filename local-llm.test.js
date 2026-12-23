const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { completeChat, readLocalLlm, chatUrl } = require('./local-llm');

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

test('chat URL matches the finance app gate shapes', () => {
  assert.strictEqual(chatUrl('https://mac.tailnet.ts.net/v1'), 'https://mac.tailnet.ts.net/v1/chat/completions');
  assert.strictEqual(chatUrl('https://mac.tailnet.ts.net/v1/chat/completions'), 'https://mac.tailnet.ts.net/v1/chat/completions');
});

test('paid hosts are not a local endpoint even if a token is set', () => {
  const cfg = readLocalLlm({
    LOCAL_LLM_URL: 'https://api.openai.com/v1',
    LOCAL_LLM_TOKEN: 'secret',
    OPENAI_API_KEY: 'sk-paid',
    LLM_API_KEY: 'sk-paid',
  });
  assert.strictEqual(cfg.ready, false);
});

test('completion sends the gate bearer token and the local model name', async () => {
  let seen = null;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      seen = { url: req.url, auth: req.headers.authorization, body: JSON.parse(body) };
      if (req.headers.authorization !== 'Bearer gate-token') {
        res.writeHead(401);
        res.end('unauthorized');
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content: 'SELECT 1 FROM dual' } }] }));
    });
  });
  const port = await listen(server);
  try {
    const text = await completeChat([{ role: 'user', content: 'hi' }], {
      env: {
        LOCAL_LLM_URL: 'http://127.0.0.1:' + port + '/v1',
        LOCAL_LLM_TOKEN: 'gate-token',
        LOCAL_LLM_TIMEOUT: '5',
      },
    });
    assert.strictEqual(text, 'SELECT 1 FROM dual');
    assert.strictEqual(seen.url, '/v1/chat/completions');
    assert.strictEqual(seen.auth, 'Bearer gate-token');
    assert.strictEqual(seen.body.model, 'qwen2.5:7b-instruct');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('a missing gate returns AI temporarily unavailable and does not call a paid API', async () => {
  await assert.rejects(
    () => completeChat([{ role: 'user', content: 'hi' }], {
      env: { LOCAL_LLM_URL: 'http://127.0.0.1:9/v1', LOCAL_LLM_TOKEN: 'gate-token', LOCAL_LLM_TIMEOUT: '5' },
    }),
    (err) => err.message === 'AI temporarily unavailable',
  );
});

test('generate-sql reports AI temporarily unavailable when the local model is down', async () => {
  const port = 3822;
  const proc = spawn(process.execPath, ['sql-learn-server.js'], {
    cwd: __dirname,
    env: {
      ...process.env,
      PORT: String(port),
      ENABLE_LLM_SQL_GEN: 'true',
      LOCAL_LLM_URL: 'http://127.0.0.1:9/v1',
      LOCAL_LLM_TOKEN: 'gate-token',
      LOCAL_LLM_TIMEOUT: '5',
      LLM_API_KEY: 'sk-should-not-be-used',
      OPENAI_API_KEY: 'sk-should-not-be-used',
      SQL_GENERATION_MODE: 'llm',
      BOOK_EPUB_URL: '',
      BOOK_EPUB_PATH: '',
      ANCHOR_URL: '',
    },
  });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('server did not start')), 15000);
      proc.stdout.on('data', (chunk) => {
        if (String(chunk).includes('HTTP API listening')) {
          clearTimeout(timer);
          resolve();
        }
      });
      proc.on('exit', (code) => reject(new Error('exited ' + code)));
    });
    const health = await fetch('http://127.0.0.1:' + port + '/health').then((r) => r.json());
    assert.strictEqual(health.llm_provider, 'local');
    assert.strictEqual(health.llm_model, 'qwen2.5:7b-instruct');
    assert.strictEqual(JSON.stringify(health).includes('gate-token'), false);
    const res = await fetch('http://127.0.0.1:' + port + '/generate-sql', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'Explain a left join in one sentence', mode: 'llm' }),
    });
    const body = await res.json();
    assert.strictEqual(res.status, 503);
    assert.strictEqual(body.error, 'AI temporarily unavailable');
  } finally {
    proc.kill('SIGTERM');
  }
});
