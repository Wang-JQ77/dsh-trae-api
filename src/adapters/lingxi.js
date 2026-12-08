/**
 * lingxi.js - WPS 灵犀 adapter
 *
 * Credentials: WPS 灵犀 stores the session as a Chromium `wps_sid` cookie.
 *   1. `Local State` -> os_crypt.encrypted_key (DPAPI-wrapped AES-256 key)
 *   2. DPAPI unprotect (current Windows user) -> 32-byte AES key
 *   3. Cookies SQLite -> wps_sid.encrypted_value ("v10" + nonce + ciphertext + tag)
 *      AES-256-GCM decrypt, then strip the 32-byte SHA256(host_key) prefix.
 *
 * REST API: https://lingxi.wps.cn
 *   GET /api/public/v1/credits/balance -> credit balance (verified working)
 *
 * Chat: 灵犀 has no REST chat endpoint — conversation is driven through the
 * bundled Go `lingxi.exe` app-server over stdio JSON-RPC, which is not
 * implemented here. sendChat() therefore reports 501 instead of failing silently.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { unavailableCredits, unknownCredits } = require('./base');
const { LingxiRuntime, messagesToPrompt, buildSseResponse, resolveModel } = require('./lingxi-rpc');
const { mapReasoningEffort } = require('./base');

const API_BASE = 'https://lingxi.wps.cn';
const COOKIE_HOST = '.wps.cn';
const COOKIE_NAME = 'wps_sid';
const MODEL_CACHE_TTL_MS = 10 * 60 * 1000;

function lingxiUserDataDir() {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'WPS 灵犀');
}

/** Locate the bundled Go app-server that drives 灵犀 conversations. */
function findAppServerExe(userDataDir) {
  const candidates = [
    path.join(userDataDir, 'app_server_link', 'service', 'lingxi.exe'),
    path.join(userDataDir, 'app_server_4.27.0', 'service', 'lingxi.exe'),
  ];
  // Versioned runtime folders (app_server_<version>) appear over time.
  try {
    for (const name of fs.readdirSync(userDataDir)) {
      if (/^app_server_/i.test(name)) {
        candidates.push(path.join(userDataDir, name, 'service', 'lingxi.exe'));
      }
    }
  } catch {}
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function dpapiUnprotect(blob) {
  const b64 = blob.toString('base64');
  const script = `
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Security
$b=[Convert]::FromBase64String('${b64}')
$k=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)
[Convert]::ToBase64String($k)
`;
  const out = execFileSync(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', windowsHide: true }
  );
  return Buffer.from(out.trim(), 'base64');
}

/** Derive the Chromium cookie AES key from Local State + DPAPI. */
function readCookieKey(userDataDir) {
  const statePath = path.join(userDataDir, 'Local State');
  if (!fs.existsSync(statePath)) throw new Error('Local State not found (WPS 灵犀 never launched?)');
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const encKeyB64 = state?.os_crypt?.encrypted_key;
  if (!encKeyB64) throw new Error('os_crypt.encrypted_key missing in Local State');

  const enc = Buffer.from(encKeyB64, 'base64');
  const prefix = enc.slice(0, 5).toString('ascii');
  if (prefix !== 'DPAPI') {
    throw new Error(`unsupported os_crypt key format: ${prefix}`);
  }
  const key = dpapiUnprotect(enc.slice(5));
  if (key.length !== 32) throw new Error(`unexpected AES key length: ${key.length}`);
  return key;
}

function decryptCookieValue(key, encryptedValue, hostKey) {
  const prefix = encryptedValue.slice(0, 3).toString('ascii');
  if (prefix !== 'v10' && prefix !== 'v11') {
    throw new Error(`unsupported cookie encryption prefix: ${prefix}`);
  }
  const nonce = encryptedValue.slice(3, 15);
  const tag = encryptedValue.slice(encryptedValue.length - 16);
  const ct = encryptedValue.slice(15, encryptedValue.length - 16);

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ct), decipher.final()]);

  // Chromium prepends SHA256(host_key) to the plaintext value.
  const hostHash = crypto.createHash('sha256').update(hostKey).digest();
  if (plain.length > 32 && plain.slice(0, 32).equals(hostHash)) {
    return plain.slice(32).toString('utf8');
  }
  return plain.toString('utf8');
}

/** List every Cookies SQLite file under the user data dir. */
function findCookieDbs(userDataDir) {
  const dbs = [];
  const push = p => { if (fs.existsSync(p)) dbs.push(p); };
  push(path.join(userDataDir, 'Network', 'Cookies'));

  const partitionsDir = path.join(userDataDir, 'Partitions');
  if (fs.existsSync(partitionsDir)) {
    for (const name of fs.readdirSync(partitionsDir)) {
      push(path.join(partitionsDir, name, 'Network', 'Cookies'));
    }
  }
  return dbs;
}

function queryCookie(dbPath, sqliteExe) {
  // sqlite3.exe is a separate process: a non-ASCII path (the user data folder is
  // "WPS 灵犀") gets mangled by the Windows ANSI code page, so copy the database
  // to an ASCII-only temp path first. This also sidesteps the app's file lock.
  const tmpDb = path.join(os.tmpdir(), `lingxi-cookies-${process.pid}-${Date.now()}.db`);
  try {
    fs.copyFileSync(dbPath, tmpDb);
    const out = execFileSync(
      sqliteExe,
      [tmpDb, `SELECT hex(encrypted_value) FROM cookies WHERE name='${COOKIE_NAME}' AND host_key='${COOKIE_HOST}' LIMIT 1;`],
      { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
    ).trim();
    return out ? Buffer.from(out, 'hex') : null;
  } finally {
    try { fs.unlinkSync(tmpDb); } catch {}
  }
}

function resolveSqlite() {
  // sqlite3 is required to read Chromium's cookie store; no pure-JS driver is
  // bundled to keep the dependency list empty.
  for (const exe of ['sqlite3', 'sqlite3.exe']) {
    try {
      execFileSync(exe, ['-version'], { stdio: 'ignore', windowsHide: true });
      return exe;
    } catch {}
  }
  return null;
}

/**
 * Extract the wps_sid session cookie.
 * @returns {string|null}
 */
function readWpsSid(userDataDir) {
  const sqliteExe = resolveSqlite();
  if (!sqliteExe) {
    throw new Error('sqlite3 executable not found on PATH (required to read the WPS 灵犀 cookie store)');
  }
  const key = readCookieKey(userDataDir);

  for (const db of findCookieDbs(userDataDir)) {
    let enc;
    try {
      enc = queryCookie(db, sqliteExe);
    } catch (err) {
      continue;
    }
    if (!enc) continue;
    try {
      const value = decryptCookieValue(key, enc, COOKIE_HOST);
      if (value && value.length > 10) return value;
    } catch (err) {
      // Wrong partition or rotated key — keep looking.
    }
  }
  return null;
}

async function lingxiFetch(sid, apiPath, options = {}) {
  const resp = await fetch(`${API_BASE}${apiPath}`, {
    method: options.method || 'GET',
    headers: {
      'Cookie': `${COOKIE_NAME}=${sid}`,
      'Accept': 'application/json',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...options.headers,
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    const err = new Error(`lingxi ${apiPath} -> ${resp.status} ${text.substring(0, 200)}`);
    err.status = resp.status;
    throw err;
  }
  return resp.json();
}

function createLingxiAdapter(options = {}) {
  let sid = null;
  let ready = false;
  let lastError = null;
  let runtime = null;
  let runtimeExe = null;
  let modelCache = null;
  let modelCacheAt = 0;
  // model_name -> 支持的思考等级（model/list 的 reasoning_efforts）
  const effortCache = new Map();

  function init() {
    try {
      sid = options.sid || process.env.LINGXI_WPS_SID || readWpsSid(lingxiUserDataDir());
      if (!sid) {
        ready = false;
        lastError = 'wps_sid cookie not found; sign in to WPS 灵犀 first';
        console.log(`[lingxi-adapter] ${lastError}`);
        return false;
      }
      ready = true;
      console.log(`[lingxi-adapter] using WPS 灵犀 session cookie (len=${sid.length})`);

      runtimeExe = findAppServerExe(lingxiUserDataDir());
      if (runtimeExe) {
        console.log(`[lingxi-adapter] chat runtime: ${runtimeExe}`);
      } else {
        console.log('[lingxi-adapter] lingxi app-server not found; chat will be unavailable');
      }
      return true;
    } catch (err) {
      ready = false;
      lastError = err.message;
      console.log(`[lingxi-adapter] credential extraction failed: ${err.message}`);
      return false;
    }
  }

  function getRuntime() {
    if (!runtimeExe) {
      const err = new Error('lingxi app-server (lingxi.exe) not found; install and sign in to WPS 灵犀');
      err.status = 501;
      throw err;
    }
    if (!runtime) {
      runtime = new LingxiRuntime({ exePath: runtimeExe, wpsSid: sid });
    }
    return runtime;
  }

  async function getCredits() {
    if (!ready) return unavailableCredits(lastError || 'WPS 灵犀 credentials unavailable');
    try {
      const json = await lingxiFetch(sid, '/api/public/v1/credits/balance');
      const d = json.data || {};
      const packs = (d.bonus_credits || []).map(p => ({
        name: p.sku_key,
        balance: p.balance,
        value: p.value,
        consumed: p.consumed,
        expire_time: p.expire_time,
      }));
      const total = typeof d.total_balance === 'number' ? d.total_balance : null;
      const purchased = typeof d.total_purchased === 'number' ? d.total_purchased : 0;
      const bonus = typeof d.total_bonus === 'number' ? d.total_bonus : 0;
      const totalAmount = bonus + purchased;
      return {
        available: true,
        balance: total,
        currency: 'credits',
        consumed: totalAmount && total !== null ? Number((totalAmount - total).toFixed(2)) : null,
        total: totalAmount || null,
        used_ratio: totalAmount ? Number(((totalAmount - total) / totalAmount).toFixed(4)) : null,
        packs,
      };
    } catch (err) {
      return unavailableCredits(`credit query failed: ${err.message}`);
    }
  }

  async function getModels() {
    // 灵犀 app-server 提供真实的当前模型目录（model/list），带上下文与档位信息。
    if (modelCache && Date.now() - modelCacheAt < MODEL_CACHE_TTL_MS) return modelCache;
    try {
      const rt = getRuntime();
      await rt.start();
      const res = await rt.request('model/list', {}, 15000);
      const raw = (res?.models || []).filter(m => m && m.model_name);
      for (const m of raw) {
        effortCache.set(m.model_name, Array.isArray(m.reasoning_efforts) ? m.reasoning_efforts : []);
      }
      const list = raw
        .map(m => ({
          id: m.model_name,
          display_name: m.name || m.model_name,
          model_type: 'chat_model',
          multimodal: !!m.support_multimodal,
          context_length: m.max_context_tokens || null,
        }));
      if (list.length) {
        modelCache = list;
        modelCacheAt = Date.now();
        return list;
      }
    } catch (err) {
      console.warn(`[lingxi-adapter] model/list failed: ${err.message}`);
    }
    return [
      { id: 'max', display_name: '灵犀 Max', model_type: 'chat_model' },
      { id: 'pro', display_name: '灵犀 Pro', model_type: 'chat_model' },
    ];
  }

  async function sendChat(messages, model, stream, opts) {
    const rt = getRuntime();
    const prompt = messagesToPrompt(messages);
    if (!prompt) {
      const err = new Error('No text content found in messages');
      err.status = 400;
      throw err;
    }
    const resolved = resolveModel(model);
    const label = `lingxi-${resolved.model_name}`;
    const effort = mapReasoningEffort(
      opts && opts.reasoningEffort,
      effortCache.get(resolved.model_name) || []
    );
    const response = buildSseResponse(() => rt.runExclusive(prompt, model, effort), label);
    return { response, model: label };
  }

  function dispose() {
    if (runtime) {
      try { runtime.dispose(); } catch {}
      runtime = null;
    }
  }

  return {
    id: 'lingxi',
    label: 'WPS 灵犀',
    init,
    ready: () => ready,
    getModels,
    getCredits,
    sendChat,
    dispose,
  };
}

module.exports = { createLingxiAdapter, readWpsSid, lingxiUserDataDir, findAppServerExe };
