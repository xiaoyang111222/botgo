// 存储层：全部数据只存本机 localStorage，不经过任何服务器。
// 文档按 key 分开存 JSON：config / bots / sessions / sessions.index / memory.<botId> / skills
const PREFIX = 'ags1.';

export function readDoc(key, fallback) {
  try {
    const raw = localStorage.getItem(PREFIX + key);
    if (raw == null) return fallback;
    const v = JSON.parse(raw);
    return v ?? fallback;
  } catch { return fallback; }
}

export function writeDoc(key, value) {
  try {
    localStorage.setItem(PREFIX + key, JSON.stringify(value));
  } catch (e) {
    if (e && (e.name === 'QuotaExceededError' || e.name === 'NS_ERROR_DOM_QUOTA_REACHED' || e.code === 22 || e.code === 1014)) {
      const err = new Error('本机存储已满，这次没能保存。请先导出备份，再删掉不用的旧会话腾出空间。');
      err.code = 'STORAGE_FULL';
      throw err;
    }
    throw e;
  }
}

export function removeDoc(key) {
  localStorage.removeItem(PREFIX + key);
}

export function uid() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  return 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

// ---------- 配置 ----------
export function loadConfig() {
  const cfg = readDoc('config', null);
  if (cfg && Array.isArray(cfg.providers)) return { maxSteps: 12, ...cfg };
  return { providers: [], defaultProvider: '', defaultModel: '', maxSteps: 12 };
}
export function saveConfig(cfg) { writeDoc('config', cfg); }

// ---------- 会话 ----------
// 索引：[{id, title, botId, updatedAt}]；正文单独存 sessions.<id> = {id, botId, messages}
export function listSessionIndex() {
  const v = readDoc('sessions.index', []);
  return Array.isArray(v) ? v : [];
}
function saveSessionIndex(idx) { writeDoc('sessions.index', idx); }

export function createSession(botId) {
  const s = { id: uid(), botId: botId || 'default', title: '', messages: [] };
  writeDoc('sessions.' + s.id, s);
  const idx = listSessionIndex();
  idx.unshift({ id: s.id, title: '', botId: s.botId, updatedAt: Date.now() });
  saveSessionIndex(idx);
  return s;
}

export function loadSession(id) { return readDoc('sessions.' + id, null); }

export function saveSession(s) {
  // 落盘副本里把工具结果截到 2000 字：完整结果只在当轮内存里用，长抓取不把存储吃爆
  const persisted = {
    ...s,
    messages: (s.messages || []).map(m => (m.role === 'tool' && typeof m.content === 'string' && m.content.length > 2000)
      ? { ...m, content: m.content.slice(0, 2000) }
      : m),
  };
  writeDoc('sessions.' + s.id, persisted);
  const idx = listSessionIndex();
  const ent = idx.find(e => e.id === s.id);
  const title = s.title || (s.messages.find(m => m.role === 'user')?.content || '').slice(0, 30) || '新会话';
  if (ent) { ent.title = title; ent.botId = s.botId; ent.updatedAt = Date.now(); }
  else idx.unshift({ id: s.id, title, botId: s.botId, updatedAt: Date.now() });
  idx.sort((a, b) => b.updatedAt - a.updatedAt);
  saveSessionIndex(idx);
}

export function deleteSession(id) {
  removeDoc('sessions.' + id);
  saveSessionIndex(listSessionIndex().filter(e => e.id !== id));
}

// ---------- 导入全部数据（覆盖式恢复：先快照现有数据，逐键校验形状，写失败自动回滚） ----------
const KEY_SHAPES = {
  'sessions.index': (v) => Array.isArray(v),
  'config': (v) => !!v && typeof v === 'object' && Array.isArray(v.providers),
  'bots': (v) => !!v && typeof v === 'object' && Array.isArray(v.bots),
  'skills': (v) => !!v && typeof v === 'object' && Array.isArray(v.skills),
};
function shapeOk(k, v) {
  if (KEY_SHAPES[k]) return KEY_SHAPES[k](v);
  if (k.startsWith('sessions.')) return !!v && typeof v === 'object' && Array.isArray(v.messages);
  if (k.startsWith('memory.')) return typeof v === 'string';
  return v !== undefined && v !== null;
}
export function importAll(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('备份文件格式不对');
  if (!data.config || !Array.isArray(data.config.providers)) throw new Error('备份里缺少提供方配置，不像 Agent Shell 的备份文件');
  const entries = [];
  const skipped = [];
  for (const [k, v] of Object.entries(data)) {
    if (k === 'meta') continue;
    if (shapeOk(k, v)) entries.push([k, v]); else skipped.push(k);
  }
  if (!entries.some(([k]) => k === 'config')) throw new Error('备份里缺少提供方配置，不像 Agent Shell 的备份文件');
  // 快照现有 ags1.* 原文，写入中途失败时整表回滚，避免新旧两头落空
  const snapshot = new Map();
  for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && k.startsWith(PREFIX)) snapshot.set(k, localStorage.getItem(k)); }
  try {
    for (const k of snapshot.keys()) localStorage.removeItem(k);
    for (const [k, v] of entries) writeDoc(k, v);
  } catch (e) {
    const now = [];
    for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && k.startsWith(PREFIX)) now.push(k); }
    for (const k of now) localStorage.removeItem(k);
    for (const [k, raw] of snapshot) { try { localStorage.setItem(k, raw); } catch {} }
    throw e;
  }
  return { count: entries.length, skipped };
}

// ---------- 存储用量（localStorage 按字符计，中文约 1 字符≈2 字节，上限按保守的 5M 字符估） ----------
export function storageUsage() {
  let chars = 0, keys = 0;
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && k.startsWith(PREFIX)) { chars += k.length + (localStorage.getItem(k) || '').length; keys++; }
  }
  return { chars, keys, quotaChars: 5 * 1024 * 1024 };
}

// ---------- 导出全部数据（备份/迁移） ----------
// 默认不含 API key（提供方 key 与转写 key 都剥掉），恢复后重填 key 即可；
// 要连 key 一起带走，用 opts.includeKeys（界面上走加密导出）。
export function exportAll(opts = {}) {
  const out = {};
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && k.startsWith(PREFIX)) { try { out[k.slice(PREFIX.length)] = JSON.parse(localStorage.getItem(k)); } catch {} }
  }
  if (!opts.includeKeys && out.config) {
    out.config = JSON.parse(JSON.stringify(out.config));
    for (const p of out.config.providers || []) delete p.apiKey;
    if (out.config.stt) delete out.config.stt.apiKey;
  }
  return out;
}
