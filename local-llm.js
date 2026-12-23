/**
 * Local model client. Mirrors sanmish4ds/fin-app app/ai/provider.py:
 * LOCAL_LLM_URL (https://<machine>.<tailnet>.ts.net/v1), LOCAL_LLM_TOKEN as the
 * only credential, model qwen2.5:7b-instruct. The Ollama gate accepts
 * Authorization: Bearer <LOCAL_LLM_TOKEN> on /v1/chat/completions.
 *
 * Paid hosts are refused. There is no fallback to OpenAI or Anthropic.
 */

const LOCAL_MODEL = 'qwen2.5:7b-instruct';
const AI_UNAVAILABLE = 'AI temporarily unavailable';

function chatUrl(base) {
  const trimmed = String(base || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (trimmed.endsWith('/api/chat') || trimmed.endsWith('/chat/completions')) return trimmed;
  if (trimmed.endsWith('/v1')) return trimmed + '/chat/completions';
  return trimmed + '/v1/chat/completions';
}

function paidHost(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'api.openai.com'
      || host.endsWith('.openai.com')
      || host === 'api.anthropic.com'
      || host.endsWith('.anthropic.com');
  } catch (_) {
    return true;
  }
}

function readLocalLlm(env = process.env) {
  const url = chatUrl(env.LOCAL_LLM_URL);
  const token = String(env.LOCAL_LLM_TOKEN || '').trim();
  const model = String(env.LOCAL_LLM_MODEL || '').trim() || LOCAL_MODEL;
  const timeoutSec = Number(env.LOCAL_LLM_TIMEOUT || 60);
  const timeoutMs = Math.min(180000, Math.max(5000, (Number.isFinite(timeoutSec) ? timeoutSec : 60) * 1000));
  const ready = !!(url && token && !paidHost(url));
  return { ready, url, token, model, timeoutMs };
}

function unavailable() {
  const err = new Error(AI_UNAVAILABLE);
  err.code = 'ai_unavailable';
  return err;
}

async function completeChat(messages, opts = {}) {
  const cfg = readLocalLlm(opts.env || process.env);
  if (!cfg.ready) throw unavailable();
  const timeoutMs = opts.timeoutMs || cfg.timeoutMs;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const payload = {
      model: cfg.model,
      messages,
      temperature: opts.temperature == null ? 0.15 : opts.temperature,
    };
    if (opts.maxTokens) payload.max_tokens = opts.maxTokens;
    const res = await fetch(cfg.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + cfg.token,
      },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    if (!res.ok) throw unavailable();
    const data = await res.json();
    const choice = data && Array.isArray(data.choices) ? data.choices[0] : null;
    const content = choice && choice.message && typeof choice.message.content === 'string'
      ? choice.message.content
      : (data && data.message && typeof data.message.content === 'string' ? data.message.content : '');
    if (!String(content).trim()) throw unavailable();
    return String(content);
  } catch (err) {
    if (err && err.code === 'ai_unavailable') throw err;
    throw unavailable();
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  LOCAL_MODEL,
  AI_UNAVAILABLE,
  chatUrl,
  readLocalLlm,
  completeChat,
};
