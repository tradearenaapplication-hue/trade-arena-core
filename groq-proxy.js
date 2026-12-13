/**
 * groq-proxy.js — Anthropic <-> Groq translation for POST /api/claude.
 *
 * History: the browser agents used to call Anthropic's Messages API
 * directly with a client-side key (see index.html, pre-2026-11-29). P1
 * (Groq agents build, 2026-11-29) moved the call server-side: the client
 * sends the same Anthropic-shaped body to /api/claude, the server
 * translates it to Groq's OpenAI-compatible chat completions endpoint
 * (model openai/gpt-oss-120b) and translates the reply back, so the
 * client's existing parsing (`data.content[0].text`, JSON) keeps working
 * untouched.
 *
 * Pure functions only — no I/O, no secrets — so tests.js can cover them
 * without a network call. The key itself lives in GROQ_API_KEY (env) and
 * is read by server.js, never here.
 */

const GROQ_MODEL = 'openai/gpt-oss-120b';
const GROQ_CHAT_URL = 'https://api.groq.com/openai/v1/chat/completions';
// Hard cap on tokens per proxied call. The agents ask for 150-300; the
// cap stops a caller turning the shared key into an unlimited tap.
const MAX_TOKENS = 1000;

/**
 * Translate an Anthropic Messages request body into a Groq chat
 * completions body. Returns { ok: true, body } or { ok: false, error }.
 * The caller's `model` is ignored — the proxy always uses GROQ_MODEL,
 * so a client asking for a Claude model can never steer the spend.
 */
function translateAnthropicToGroq(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return { ok: false, error: 'Request body must be a JSON object' };
    }
    const messages = input.messages;
    if (!Array.isArray(messages) || messages.length === 0) {
        return { ok: false, error: 'messages array required with at least one message' };
    }
    for (const m of messages) {
        if (!m || typeof m !== 'object' || typeof m.role !== 'string' || typeof m.content !== 'string') {
            return { ok: false, error: 'each message needs a string role and string content' };
        }
        if (m.role !== 'system' && m.role !== 'user' && m.role !== 'assistant') {
            return { ok: false, error: `unsupported message role: ${m.role}` };
        }
    }
    let maxTokens = Number(input.max_tokens);
    if (!Number.isFinite(maxTokens) || maxTokens <= 0) maxTokens = 300;
    // gpt-oss-120b is a reasoning model: reasoning tokens count against
    // max_tokens, and the agents' 150-token ask was consumed entirely by
    // reasoning, returning empty content (verified live 13 Dec 2026 —
    // HTTP 200, content ""). Floor the budget so the JSON answer fits,
    // and pin reasoning_effort low: these are 50-char vote JSONs, not
    // proofs, and reasoning tokens burn the shared daily quota
    // (200k TPD free tier) that the whole floor depends on.
    maxTokens = Math.max(512, Math.min(Math.floor(maxTokens), MAX_TOKENS));

    return {
        ok: true,
        body: {
            model: GROQ_MODEL,
            messages: messages.map((m) => ({ role: m.role, content: m.content })),
            max_tokens: maxTokens,
            reasoning_effort: 'low'
        }
    };
}

/**
 * Translate a Groq chat completions response into the Anthropic Messages
 * shape the client already parses: { content: [{ type: 'text', text }] }.
 * Groq errors pass through as { error: { message } } so the client's
 * circuit breaker (API_CB) sees them the same way it saw Anthropic's.
 */
function translateGroqToAnthropic(groqData, status) {
    if (!groqData || typeof groqData !== 'object') {
        return { status: 502, body: { error: { message: 'Empty response from Groq' } } };
    }
    if (groqData.error) {
        const message = typeof groqData.error === 'string'
            ? groqData.error
            : (groqData.error.message || 'Groq request failed');
        return { status: status >= 400 ? status : 502, body: { error: { message: String(message).slice(0, 500) } } };
    }
    const choice = Array.isArray(groqData.choices) ? groqData.choices[0] : null;
    const text = choice && choice.message && typeof choice.message.content === 'string'
        ? choice.message.content
        : '';
    return {
        status: 200,
        body: {
            content: [{ type: 'text', text }],
            model: GROQ_MODEL,
            usage: groqData.usage || undefined
        }
    };
}

module.exports = { GROQ_MODEL, GROQ_CHAT_URL, MAX_TOKENS, translateAnthropicToGroq, translateGroqToAnthropic };
