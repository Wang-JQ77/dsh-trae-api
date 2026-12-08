/**
 * base.js - Upstream adapter contract
 *
 * The gateway exposes ONE OpenAI/Anthropic-compatible surface and fans out to
 * multiple upstream providers (Trae CN, WPS 灵犀, WorkBuddy, TeleAgent, ...).
 * Every upstream implements this contract.
 *
 * Adapter object shape:
 *   id        {string}  - namespace prefix used in model ids (e.g. 'trae' -> 'trae/seed_m8')
 *   label     {string}  - human readable name shown in /v1/credits
 *   init()    {Function}- returns true when credentials are usable
 *   ready()   {Function}- cheap sync check of current readiness
 *   getModels(){Function}- returns AdapterModel[]
 *   getCredits() {Function}- returns AdapterCredits
 *   sendChat(messages, model, stream, options)
 *                        {Function}- returns { response, model }, where `response`
 *                                   is a fetch Response whose body is upstream SSE
 *
 * AdapterModel:
 *   { id, display_name?, model_type?, multimodal?, status? }
 *
 * AdapterCredits (normalized):
 *   { available, balance, currency, consumed, total, used_ratio, packs?, note? }
 */

function unavailableCredits(reason) {
  return {
    available: false,
    balance: null,
    currency: 'credits',
    consumed: null,
    total: null,
    used_ratio: null,
    note: reason || 'credentials unavailable',
  };
}

function unknownCredits(reason) {
  return {
    available: true,
    balance: null,
    currency: 'credits',
    consumed: null,
    total: null,
    used_ratio: null,
    note: reason || 'upstream does not expose a credit balance',
  };
}

/** Build a placeholder adapter for a provider that is known but not yet wired up. */
function createPendingAdapter(id, label, reason) {
  return {
    id,
    label,
    pending: true,
    async init() { return false; },
    ready() { return false; },
    async getModels() { return []; },
    async getCredits() { return unavailableCredits(reason); },
    async sendChat() {
      const err = new Error(
        `Adapter "${id}" is not wired up yet: ${reason}`
      );
      err.status = 501;
      throw err;
    },
  };
}

module.exports = { unavailableCredits, unknownCredits, createPendingAdapter };
