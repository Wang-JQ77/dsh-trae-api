/**
 * trae.js - Trae CN / SOLO / SG adapter
 *
 * Wraps the existing Trae auth + client modules behind the gateway adapter
 * contract. Exposes real model list and real credit balance from Trae's
 * backend instead of a hardcoded table.
 */

const auth = require('../auth');
const traeClient = require('../trae-client');
const { unavailableCredits, mapReasoningEffort } = require('./base');

const MODEL_CACHE_TTL_MS = 10 * 60 * 1000;

const DEFAULT_BASE_URLS = {
  cn: 'https://trae-api-cn.mchost.guru',
  solo: 'https://trae-api-cn.mchost.guru',
  sg: 'https://a0ai-api-sg.byteintlapi.com',
  'solo-sg': 'https://a0ai-api-sg.byteintlapi.com',
};

// Payment/entitlement service lives on a different host than the chat API.
const CREDITS_HOSTS = {
  cn: 'https://api.trae.cn',
  solo: 'https://api.trae.cn',
  sg: 'https://api.trae.ai',
  'solo-sg': 'https://api.trae.ai',
};

function createTraeAdapter(options = {}) {
  let ready = false;
  let edition = (options.edition || process.env.TRAE_EDITION || 'cn').toLowerCase();
  let baseUrl = options.baseUrl || process.env.BASE_URL || DEFAULT_BASE_URLS[edition] || DEFAULT_BASE_URLS.cn;
  let creditsHost = CREDITS_HOSTS[edition] || CREDITS_HOSTS.cn;

  let modelCache = null;
  let modelCacheAt = 0;
  let catalogCache = null;
  let catalogCacheAt = 0;
  let legacyCache = null;
  let legacyCacheAt = 0;

  /** 融合模型完整目录（含 function / model_name / max_tokens），调用时需要。 */
  async function getCatalog() {
    if (catalogCache && Date.now() - catalogCacheAt < MODEL_CACHE_TTL_MS) {
      return catalogCache;
    }
    try {
      const catalog = await traeClient.fetchFusionCatalog(baseUrl);
      if (catalog.length > 0) {
        catalogCache = catalog;
        catalogCacheAt = Date.now();
        return catalog;
      }
    } catch (err) {
      console.warn(`[trae-adapter] fusion catalog failed: ${err.message}`);
    }
    return catalogCache || [];
  }

  /** 旧协议 llm_raw_chat 实际可调用的模型名（用于兼容显式指定的历史模型）。 */
  async function getLegacyModelIds() {
    if (legacyCache && Date.now() - legacyCacheAt < MODEL_CACHE_TTL_MS) {
      return legacyCache;
    }
    try {
      const list = await traeClient.fetchModelList(baseUrl, { type: 'chat' });
      legacyCache = list.map(m => m.id);
      legacyCacheAt = Date.now();
      return legacyCache;
    } catch {
      return legacyCache || [];
    }
  }

  function init() {
    try {
      auth.initAuth(edition, options.manualToken || process.env.TRAE_MANUAL_TOKEN || '');
      ready = !!auth.getToken();
    } catch (err) {
      console.error(`[trae-adapter] Auth initialization failed: ${err.message}`);
      console.error('[trae-adapter] Ensure a Trae IDE is installed and logged in, or run: npm run setup');
      ready = false;
      return false;
    }

    // auth.initAuth may auto-detect a different edition — resync endpoints.
    if (!options.baseUrl && !process.env.BASE_URL) {
      edition = (process.env.TRAE_EDITION || edition).toLowerCase();
      baseUrl = DEFAULT_BASE_URLS[edition] || DEFAULT_BASE_URLS.cn;
      creditsHost = CREDITS_HOSTS[edition] || CREDITS_HOSTS.cn;
    }
    return ready;
  }

  async function getModels() {
    if (modelCache && Date.now() - modelCacheAt < MODEL_CACHE_TTL_MS) {
      return modelCache;
    }
    // 优先使用融合模型目录（chat_v3 等场景），里面是当前账号真实可见的新模型。
    try {
      const catalog = await getCatalog();
      if (catalog.length > 0) {
        modelCache = catalog.map(m => ({
          id: m.id,
          display_name: m.display_name,
          model_type: m.model_type,
          multimodal: m.multimodal,
          context_length: m.context_length,
        }));
        modelCacheAt = Date.now();
        console.log(`[trae-adapter] 融合模型目录: ${modelCache.length} 个`);
        return modelCache;
      }
      console.warn('[trae-adapter] fusion catalog is empty, falling back to model_list');
    } catch (err) {
      console.warn(`[trae-adapter] fusion catalog failed (${err.message}), falling back to model_list`);
    }
    try {
      // 旧协议实际可调用的模型（model_list?type=chat）。
      const models = await traeClient.fetchModelList(baseUrl, { type: 'chat' });
      if (models.length > 0) {
        modelCache = models;
        modelCacheAt = Date.now();
        return models;
      }
      console.warn('[trae-adapter] model_list returned no models, falling back to built-in table');
    } catch (err) {
      console.warn(`[trae-adapter] model_list failed (${err.message}), falling back to built-in table`);
    }
    return traeClient.getModels(baseUrl).then(list =>
      list.map(m => ({ id: m.id, display_name: m.id, model_type: 'chat_model', tier: m.tier }))
    );
  }

  async function getCredits() {
    if (!ready) return unavailableCredits('Trae credentials unavailable');
    try {
      const c = await traeClient.fetchCredits(creditsHost);
      return {
        available: true,
        balance: c.balance,
        currency: 'credits',
        consumed: c.consumed,
        total: c.total,
        used_ratio: c.used_ratio,
        packs: c.packs,
      };
    } catch (err) {
      return unavailableCredits(`credit query failed: ${err.message}`);
    }
  }

  /** 把客户端思考等级映射为模型支持的档位。 */
  function fusionOptions(opts, entry) {
    const mapped = mapReasoningEffort(opts && opts.reasoningEffort, entry.efforts);
    return { ...(opts || {}), reasoningEffort: mapped || undefined };
  }

  async function sendChat(messages, model, stream, opts) {
    const catalog = await getCatalog();
    const findFusion = name => catalog.find(m => m.id === name);

    let entry = findFusion(model);
    if (entry) {
      return traeClient.sendFusionChatRequest(messages, entry, stream, baseUrl, fusionOptions(opts, entry));
    }

    // 兼容旧别名（gpt-4o、claude-* 等）映射到融合模型名。
    const mapped = traeClient.mapModel(model);
    entry = findFusion(mapped);
    if (entry) {
      return traeClient.sendFusionChatRequest(messages, entry, stream, baseUrl, fusionOptions(opts, entry));
    }

    // 显式指定旧协议模型（deepseek-V3 等）时仍走 llm_raw_chat。
    const legacy = await getLegacyModelIds();
    if (legacy.includes(model)) {
      return traeClient.sendChatRequest(messages, model, stream, baseUrl, opts);
    }
    if (legacy.includes(mapped)) {
      return traeClient.sendChatRequest(messages, mapped, stream, baseUrl, opts);
    }

    // 未识别的名字：用当前目录的默认模型，避免把未知名字发给上游。
    const fallback = catalog.find(m => m.is_default) || catalog[0];
    if (fallback) {
      console.warn(`[trae-adapter] model "${model}" not found; using "${fallback.id}"`);
      return traeClient.sendFusionChatRequest(messages, fallback, stream, baseUrl, fusionOptions(opts, fallback));
    }
    return traeClient.sendChatRequest(messages, mapped, stream, baseUrl, opts);
  }

  return {
    id: 'trae',
    label: `Trae ${edition.toUpperCase()}`,
    init,
    ready: () => ready,
    getModels,
    getCredits,
    sendChat,
    get edition() { return edition; },
    get baseUrl() { return baseUrl; },
  };
}

module.exports = { createTraeAdapter, DEFAULT_BASE_URLS, CREDITS_HOSTS };
