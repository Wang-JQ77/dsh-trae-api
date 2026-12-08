/**
 * registry.js - Adapter registry and model namespace routing
 *
 * Model ids are namespaced by adapter id:
 *   "trae/seed_m8"  -> adapter "trae", upstream model "seed_m8"
 *   "seed_m8"       -> default adapter (first ready one, or $DEFAULT_ADAPTER)
 *
 * A model id containing "/" is only treated as namespaced when the segment
 * before the first "/" matches a registered adapter id, so upstream names
 * like "Qwen/Qwen2.5-72B" still work.
 */

class AdapterRegistry {
  constructor() {
    this.adapters = new Map();
  }

  register(adapter) {
    if (!adapter || !adapter.id) throw new Error('adapter.id is required');
    this.adapters.set(adapter.id, adapter);
    return adapter;
  }

  all() {
    return [...this.adapters.values()];
  }

  /** Adapters that currently hold usable credentials. */
  ready() {
    return this.all().filter(a => {
      try { return a.ready(); } catch { return false; }
    });
  }

  getDefault() {
    const preferred = process.env.DEFAULT_ADAPTER;
    if (preferred && this.adapters.has(preferred)) {
      const a = this.adapters.get(preferred);
      if (a.ready()) return a;
    }
    const ready = this.ready();
    return ready.length > 0 ? ready[0] : null;
  }

  /**
   * Resolve a client-supplied model id to { adapter, model, namespaced }.
   * @throws {Error} with .status = 400 when the namespace is unknown
   */
  resolve(modelId) {
    if (!modelId || typeof modelId !== 'string') {
      throw Object.assign(new Error('model is required'), { status: 400 });
    }

    const slash = modelId.indexOf('/');
    if (slash > 0) {
      const prefix = modelId.slice(0, slash);
      const rest = modelId.slice(slash + 1);
      const adapter = this.adapters.get(prefix);
      if (adapter) {
        if (!adapter.ready()) {
          throw Object.assign(
            new Error(`Adapter "${prefix}" is registered but has no usable credentials`),
            { status: 503 }
          );
        }
        return { adapter, model: rest, namespaced: true };
      }
      if (this.adapters.size > 0 && !rest.startsWith('/')) {
        // Unknown namespace: fail loudly instead of silently guessing.
        const known = this.all().map(a => a.id).join(', ');
        throw Object.assign(
          new Error(`Unknown adapter namespace "${prefix}". Available: ${known}`),
          { status: 400 }
        );
      }
    }

    const fallback = this.getDefault();
    if (!fallback) {
      throw Object.assign(
        new Error('No adapter has usable credentials. Ensure a Trae IDE is installed and logged in, or run: npm run setup'),
        { status: 503 }
      );
    }
    return { adapter: fallback, model: modelId, namespaced: false };
  }

  /** Aggregate every ready adapter's models, ids prefixed with the adapter id. */
  async listModels() {
    const out = [];
    const created = Math.floor(Date.now() / 1000);
    for (const adapter of this.all()) {
      if (!adapter.ready()) continue;
      let models = [];
      try {
        models = await adapter.getModels();
      } catch (err) {
        console.warn(`[registry] ${adapter.id}: model list failed: ${err.message}`);
        continue;
      }
      for (const m of models) {
        out.push({
          id: `${adapter.id}/${m.id}`,
          object: 'model',
          created,
          owned_by: adapter.id,
          provider: adapter.label,
          display_name: m.display_name || m.id,
          model_type: m.model_type || 'chat_model',
        });
      }
    }
    return out;
  }

  /** Aggregate credit balances across adapters (including unavailable ones). */
  async listCredits() {
    const providers = await Promise.all(
      this.all().map(async adapter => {
        let credits;
        try {
          credits = await adapter.getCredits();
        } catch (err) {
          credits = {
            available: false,
            balance: null,
            currency: 'credits',
            note: err.message,
          };
        }
        return {
          provider: adapter.id,
          label: adapter.label,
          pending: !!adapter.pending,
          ...credits,
        };
      })
    );

    const readyOnes = providers.filter(p => p.available && typeof p.balance === 'number');
    return {
      object: 'credits',
      total_balance: readyOnes.length
        ? readyOnes.reduce((sum, p) => sum + p.balance, 0)
        : null,
      providers,
    };
  }
}

module.exports = { AdapterRegistry };
