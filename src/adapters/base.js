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

/**
 * 把客户端传入的思考等级（minimal/low/light/medium/high/max/extra_high）
 * 映射到上游模型实际支持的档位；无声明时原样透传。
 */
const EFFORT_CANON = {
  minimal: 'low',
  low: 'low',
  light: 'low',
  medium: 'medium',
  high: 'high',
  max: 'max',
  extra_high: 'max',
};
const EFFORT_ORDER = ['low', 'medium', 'high', 'max'];

function mapReasoningEffort(level, supported) {
  if (!level) return null;
  const key = String(level).toLowerCase();
  const want = EFFORT_CANON[key];
  if (!want) return key;

  const opts = (Array.isArray(supported) ? supported : []).map(raw => ({
    raw,
    canon: EFFORT_CANON[String(raw).toLowerCase()] || String(raw).toLowerCase(),
  }));
  if (opts.length === 0) return key;

  const exact = opts.find(o => o.canon === want);
  if (exact) return exact.raw;

  const wi = EFFORT_ORDER.indexOf(want);
  let best = opts[0];
  let bestDist = Infinity;
  let bestIdx = -1;
  for (const o of opts) {
    const oi = EFFORT_ORDER.indexOf(o.canon);
    if (oi < 0) continue;
    const dist = Math.abs(oi - wi);
    // 距离相同时优先更高档位（medium -> high 而不是 light）
    if (dist < bestDist || (dist === bestDist && oi > bestIdx)) {
      best = o;
      bestDist = dist;
      bestIdx = oi;
    }
  }
  return best.raw;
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

module.exports = { unavailableCredits, unknownCredits, createPendingAdapter, mapReasoningEffort };
