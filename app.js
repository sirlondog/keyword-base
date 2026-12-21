'use strict';

const MAX_WORDS = 7;
const PAGE_SIZE = 300;
const LS_CFG = 'kb.cfg';
const LS_DB = 'kb.db';
const LS_COL = 'kb.col';
const DEFAULT_CFG = { token: '', owner: 'sirlondog', repo: 'keyword-clusters', branch: 'main', path: 'data/keywords.json', server: '' };

let cfg = { ...DEFAULT_CFG, ...readLS(LS_CFG) };
let db = emptyDb();
let collapsed = new Set(Array.isArray(readLS(LS_COL)) ? readLS(LS_COL) : (readLS(LS_COL).ids || []));
let sha = null;          // sha файла на GitHub, от которого отталкивается локальная версия
let dirty = false;
let editVersion = 0;
let pendingMsgs = [];
let saving = false;
let saveTimer = null;
let saveError = '';
let lastSavedAt = null;

let view = { type: 'all' };
let sort = { key: 'f', dir: -1 };
let page = 0;
let rows = [];
let selected = new Set();
let lastClicked = -1;
let index = new Map();   // нормализованный ключ -> фраза глобальной базы

const $ = (id) => document.getElementById(id);

// ---------- утилиты ----------

function emptyDb() {
  return { version: 1, clusters: [], lists: [], all: [], keywords: [] };
}

function readLS(key) {
  try { return JSON.parse(localStorage.getItem(key)) || {}; } catch { return {}; }
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function uid(prefix) {
  return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

function plural(n, one, few, many) {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

function phrasesWord(n) {
  return `${n} ${plural(n, 'фраза', 'фразы', 'фраз')}`;
}

// Нормализация: регистр, ё→е, минус-слова не считаются.
// Ключ — отсортированные слова, поэтому «пк сборка» и «сборка пк» считаются дублями.
// Операторы Директа (! + " [ ] ( )) входят в ключ: фраза с оператором не дубль фразы без него.
// Если фраза в [] или "", порядок слов фиксирован и в ключе сохраняется.
function norm(s) {
  const clean = String(s ?? '').replace(/\s+/g, ' ').trim();
  const tokens = clean.toLowerCase().replace(/ё/g, 'е').split(' ')
    .filter((t) => t && !t.startsWith('-'));
  const parts = tokens.map((t) => {
    const word = t.replace(/[!+"\[\]()]/g, '');
    if (!word) return null;
    const ops = (t.match(/[!+"\[\]()]/g) || []).sort().join('');
    return ops + word;
  }).filter(Boolean);
  const ordered = /["\[\]]/.test(clean);
  const key = ordered ? 'o:' + parts.join(' ') : parts.slice().sort().join(' ');
  return { clean, key, words: parts.length };
}

const wordsCache = new Map();
function wordCount(p) {
  let n = wordsCache.get(p);
  if (n === undefined) { n = norm(p).words; wordsCache.set(p, n); }
  return n;
}

function rebuildIndex() {
  index = new Map(db.all.map((k) => [norm(k.p).key, k]));
}

function clusterName(id) {
  const c = id && db.clusters.find((x) => x.id === id);
  return c ? c.name : '';
}

function clusterById(id) {
  return id ? db.clusters.find((x) => x.id === id) : null;
}

function clusterChildren(parentId) {
  return db.clusters.filter((c) => (c.p || '') === (parentId || ''));
}

function clusterDescendantIds(id) {
  const out = [];
  const walk = (pid) => {
    for (const c of clusterChildren(pid)) { out.push(c.id); walk(c.id); }
  };
  walk(id);
  return out;
}

function clusterHasCycle(id, parentId) {
  let cur = parentId || '';
  while (cur) {
    if (cur === id) return true;
    cur = clusterById(cur)?.p || '';
  }
  return false;
}

function clusterPath(id) {
  const parts = [];
  let cur = clusterById(id);
  let guard = 0;
  while (cur && guard++ < 50) {
    parts.unshift(cur.name);
    cur = cur.p ? clusterById(cur.p) : null;
  }
  return parts.join(' / ');
}

function clusterDepth(id) {
  let d = 0, cur = clusterById(id), guard = 0;
  while (cur?.p && guard++ < 50) { d++; cur = clusterById(cur.p); }
  return d;
}

function sortedClusters() {
  return db.clusters.slice().sort((a, b) => clusterPath(a.id).localeCompare(clusterPath(b.id), 'ru'));
}

function clusterOptions(excludeIds = []) {
  const skip = new Set(excludeIds);
  return sortedClusters().filter((c) => !skip.has(c.id))
    .map((c) => `<option value="${esc(c.id)}">${esc(clusterPath(c.id))}</option>`).join('');
}

function toast(msg, isErr) {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'toast' + (isErr ? ' err' : '');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.add('hidden'), isErr ? 6000 : 2500);
}

function openDialog(dlg) {
  return new Promise((resolve) => {
    dlg.returnValue = '';
    dlg.addEventListener('close', () => resolve(dlg.returnValue), { once: true });
    dlg.showModal();
  });
}

async function askConfirm(text, title = 'Подтверждение', okLabel = 'Удалить', cancelLabel = 'Отмена') {
  const dlg = $('dlgConfirm');
  $('cfTitle').textContent = title;
  $('cfText').textContent = text;
  $('cfOk').textContent = okLabel;
  $('cfCancel').textContent = cancelLabel;
  dlg.classList.toggle('stacked', !!document.querySelector('dialog[open]:not(#dlgConfirm)'));
  return (await openDialog(dlg)) === 'ok';
}

// ---------- GitHub ----------

function b64encode(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function b64decode(b64) {
  const bin = atob(b64.replace(/\s/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

async function gh(method, path, body) {
  const res = await fetch('https://api.github.com' + path, {
    method,
    cache: 'no-store',
    headers: {
      Authorization: 'Bearer ' + cfg.token,
      Accept: 'application/vnd.github+json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).message || msg; } catch { /* пустой ответ */ }
    const hint = {
      401: 'токен не подходит — вставьте сам токен (начинается с github_pat_), он показывается один раз сразу после создания; токен также мог истечь',
      403: 'у токена нет права Contents: Read and write',
      404: method === 'GET' && path.includes('/contents/')
        ? ''
        : 'токен не видит репозиторий (GitHub отвечает Not Found) — добавьте его в Repository access токена и дайте Contents: Read and write',
    }[res.status];
    const err = new Error(hint ? `${hint} (${msg})` : msg);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

function repoPath() {
  return `/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}`;
}

function filePath(path) {
  return `${repoPath()}/contents/${path.split('/').map(encodeURIComponent).join('/')}`;
}

function contentsPath() {
  return filePath(cfg.path);
}

// Читает JSON-файл из репозитория: { data, sha }
async function readJsonFile(path) {
  const meta = await gh('GET', `${filePath(path)}?ref=${encodeURIComponent(cfg.branch)}`);
  // Файлы больше 1 МБ API отдаёт без содержимого — тогда читаем blob
  const b64 = meta.encoding === 'base64' && meta.content
    ? meta.content
    : (await gh('GET', `${repoPath()}/git/blobs/${meta.sha}`)).content;
  return { data: JSON.parse(b64decode(b64)), sha: meta.sha };
}

async function srv(action, body) {
  const res = await fetch(cfg.server + 'api.php?action=' + action + '&token=' + encodeURIComponent(cfg.token), {
    method: body ? 'POST' : 'GET',
    cache: 'no-store',
    headers: { 'X-Token': cfg.token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(json.error || res.statusText);
    err.status = res.status;
    throw err;
  }
  return json;
}

async function fetchRemote() {
  if (cfg.server) {
    const r = await srv('read');
    return { data: normalizeDb(r.data || {}), sha: r.version, missing: !r.data };
  }
  try {
    const file = await readJsonFile(cfg.path);
    return { data: normalizeDb(file.data), sha: file.sha };
  } catch (e) {
    if (e.status !== 404) throw e;
    // Без доступа к репозиторию GitHub тоже отвечает 404 — отличаем это от отсутствующего файла
    try {
      await gh('GET', repoPath());
    } catch (e2) {
      if (e2.status === 404) {
        const err = new Error(`токен не видит репозиторий ${cfg.owner}/${cfg.repo} (GitHub отвечает Not Found) — откройте токен на GitHub → Repository access → добавьте ${cfg.owner}/${cfg.repo}; право Contents: Read and write`);
        err.status = 404;
        throw err;
      }
      throw e2;
    }
    return { data: emptyDb(), sha: null, missing: true };
  }
}

function normalizeDb(d) {
  const rawClusters = Array.isArray(d.clusters) ? d.clusters : [];
  const ids = new Set(rawClusters.map((c) => c.id).filter(Boolean));
  const clusters = rawClusters.map((c) => {
    const o = { id: c.id, name: c.name };
    if (c.p && ids.has(c.p) && c.p !== c.id) o.p = c.p;
    return o;
  });
  const keywords = Array.isArray(d.keywords) ? d.keywords : [];
  let all = Array.isArray(d.all) ? d.all : keywords.map(({ c, ...rest }) => rest);
  const inClusters = new Set(keywords.filter((k) => k.c).map((k) => norm(k.p).key));
  const seen = new Map();
  for (const k of all) {
    const key = norm(k.p).key;
    if (inClusters.has(key)) continue;
    const prev = seen.get(key);
    if (!prev || (k.s && !prev.s)) seen.set(key, k);
  }
  all = [...seen.values()];
  return {
    version: 2,
    clusters,
    lists: (Array.isArray(d.lists) ? d.lists : []).map((l) => ({ ...l, items: Array.isArray(l.items) ? l.items : [] })),
    all,
    keywords,
  };
}

// Одна фраза на строку — чтобы история изменений в git читалась построчно
function serialize(d) {
  const j = (v) => JSON.stringify(v);
  const arr = (items, ind) => items.length
    ? '[\n' + items.map((x) => ' '.repeat(ind) + j(x)).join(',\n') + '\n' + ' '.repeat(ind - 2) + ']'
    : '[]';
  const lists = d.lists.length
    ? '[\n' + d.lists.map((l) => `    {"id":${j(l.id)},"name":${j(l.name)},"purpose":${j(l.purpose || '')},"items":${arr(l.items, 6)}}`).join(',\n') + '\n  ]'
    : '[]';
  return `{\n  "version":2,\n  "clusters":${arr(d.clusters, 4)},\n  "lists":${lists},\n  "all":${arr(d.all, 4)},\n  "keywords":${arr(d.keywords, 4)}\n}\n`;
}

async function loadRemote() {
  if (!cfg.token) { renderSaveState(); return; }
  setSaveState('Загрузка с GitHub…');
  let remote;
  try {
    remote = await fetchRemote();
    transientState = '';
  } catch (e) {
    transientState = '';
    saveError = 'не удалось загрузить: ' + e.message;
    renderSaveState();
    toast('GitHub: ' + e.message, true);
    return;
  }
  if (dirty && sha !== remote.sha && !remote.missing) {
    const keepLocal = await askConfirm(
      'В этом браузере есть несохранённые изменения, а файл на GitHub уже изменился с другого устройства.\n\n' +
      '«Оставить здесь» — записать локальную версию на GitHub.\n' +
      '«Взять с GitHub» — локальные изменения пропадут.',
      'Конфликт версий', 'Оставить здесь', 'Взять с GitHub');
    if (keepLocal) {
      sha = remote.sha;
      saveError = '';
      persistLocal();
      scheduleSave(0);
      return;
    }
  } else if (dirty) {
    sha = remote.sha;
    saveError = '';
    scheduleSave(0);
    return;
  }
  db = remote.data;
  sha = remote.sha;
  dirty = false;
  saveError = '';
  pendingMsgs = [];
  lastSavedAt = new Date();
  afterDataReplaced();
  if (remote.missing) toast('Файл базы на GitHub не найден — он будет создан при первом изменении');
}

function scheduleSave(delay = 2500) {
  clearTimeout(saveTimer);
  if (cfg.token) saveTimer = setTimeout(save, delay);
  renderSaveState();
}

async function save() {
  if (!cfg.token || !dirty) return;
  if (saving) { scheduleSave(); return; }
  saving = true;
  renderSaveState();
  const version = editVersion;
  const msgs = pendingMsgs.slice();
  const message = msgs.length ? [...new Set(msgs)].join('; ').slice(0, 200) : 'Обновление базы ключей';
  try {
    const res = cfg.server
      ? await srv('write', { base: sha ?? null, data: db })
      : await gh('PUT', contentsPath(), {
        message,
        content: b64encode(serialize(db)),
        branch: cfg.branch,
        ...(sha ? { sha } : {}),
      });
    sha = cfg.server ? res.version : res.content.sha;
    pendingMsgs = pendingMsgs.slice(msgs.length);
    if (editVersion === version) dirty = false;
    saveError = '';
    lastSavedAt = new Date();
    persistLocal();
  } catch (e) {
    saving = false;
    if (e.status === 409 || (e.status === 422 && /sha/i.test(e.message))) {
      await loadRemote();
      return;
    }
    saveError = e.message;
    toast('Не удалось сохранить на GitHub: ' + e.message, true);
  }
  saving = false;
  renderSaveState();
  if (dirty && !saveError) scheduleSave();
}

// ---------- локальное хранение ----------

function persistLocal() {
  try {
    localStorage.setItem(LS_DB, JSON.stringify({ db, sha, dirty, pendingMsgs }));
  } catch { /* переполнение localStorage не критично — основная копия на GitHub */ }
}

function loadLocal() {
  const s = readLS(LS_DB);
  if (s.db) {
    db = normalizeDb(s.db);
    sha = s.sha || null;
    dirty = !!s.dirty;
    pendingMsgs = s.pendingMsgs || [];
  }
}

function changed(msg) {
  editVersion++;
  dirty = true;
  if (msg) pendingMsgs.push(msg);
  persistLocal();
  render();
  scheduleSave();
}

function afterDataReplaced() {
  rebuildIndex();
  const alive = new Set(db.clusters.map((c) => c.id));
  collapsed = new Set([...collapsed].filter((id) => alive.has(id)));
  if (view.type === 'cluster' && !db.clusters.some((c) => c.id === view.id)) view = { type: 'all' };
  if (view.type === 'list' && !db.lists.some((l) => l.id === view.id)) view = { type: 'all' };
  selected.clear();
  persistLocal();
  render();
}

// ---------- состояние сохранения ----------

let transientState = '';
function setSaveState(text) {
  transientState = text;
  renderSaveState();
}

function renderSaveState() {
  const el = $('saveState');
  let text, cls = '';
  if (!cfg.token) { text = 'Не подключено к GitHub — данные только в этом браузере'; cls = 'err'; }
  else if (saving) text = 'Сохранение…';
  else if (transientState) text = transientState;
  else if (saveError) { text = 'Ошибка: ' + saveError + ' (нажмите, чтобы повторить)'; cls = 'err'; }
  else if (dirty) { text = 'Есть несохранённые изменения'; cls = 'dirty'; }
  else if (lastSavedAt) text = 'Синхронизировано ✓ ' + lastSavedAt.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  else text = '';
  el.textContent = text;
  el.className = 'save-state ' + cls;
  el.style.cursor = cfg.token && (dirty || saveError) ? 'pointer' : '';
}

// ---------- данные текущего вида ----------

function currentList() {
  return view.type === 'list' ? db.lists.find((l) => l.id === view.id) : null;
}

function sourceRows() {
  if (view.type === 'list') return currentList()?.items || [];
  if (view.type === 'cluster') {
    const ids = new Set([view.id, ...clusterDescendantIds(view.id)]);
    return db.keywords.filter((k) => ids.has(k.c));
  }
  if (view.type === 'nocluster') {
    const ids = new Set(db.clusters.map((c) => c.id));
    return db.keywords.filter((k) => !k.c || !ids.has(k.c));
  }
  return db.all;
}

let minusM = null;

function minusMatchers() {
  const exact = new Map();
  const rx = [];
  const phrases = [];
  for (const l of db.lists) {
    if (!/минус/i.test(l.name)) continue;
    for (const it of l.items) {
      const raw = String(it.p).trim();
      const t = raw.toLowerCase().replace(/ё/g, 'е').replace(/[!+"\[\]()]/g, '').replace(/\s+/g, ' ');
      if (!t || t.startsWith('#')) continue;
      if (t.includes(' ')) phrases.push({ t, raw });
      else if (/[\\*?|{}]/.test(t)) { try { rx.push({ re: new RegExp('^(?:' + t.replace(/\\w/g, '[\\p{L}\\p{N}_]') + ')$', 'iu'), raw }); } catch { /* неверная запись */ } }
      else exact.set(t, raw);
    }
  }
  return { exact, rx, phrases };
}

function minusHits(p, m) {
  if (!m) return [];
  const words = String(p).toLowerCase().replace(/ё/g, 'е').split(/\s+/).map((t) => t.replace(/[!+"\[\]()]/g, '')).filter(Boolean);
  const hits = new Set();
  for (const w of words) {
    if (m.exact.has(w)) hits.add(m.exact.get(w));
    for (const r of m.rx) if (r.re.test(w)) hits.add(r.raw);
  }
  if (m.phrases.length) {
    const s = ' ' + words.join(' ') + ' ';
    for (const x of m.phrases) if (s.includes(' ' + x.t + ' ')) hits.add(x.raw);
  }
  return [...hits];
}

function isMinus(p, m) {
  return minusHits(p, m).length > 0;
}

function computeRows() {
  minusM = minusMatchers();
  const mf = $('minusFilter').value;
  const q = $('search').value.toLowerCase().replace(/ё/g, 'е').trim().split(/\s+/).filter(Boolean);
  const st = $('statusFilter').value;
  let list = sourceRows();
  if (st !== 'all') list = list.filter((k) => String(k.s ? 1 : 0) === st);
  if (mf !== 'all') list = list.filter((k) => isMinus(k.p, minusM) === (mf === 'yes'));
  if (q.length) {
    list = list.filter((k) => {
      const p = k.p.toLowerCase().replace(/ё/g, 'е');
      const words = p.split(/\s+/).map((t) => t.replace(/[!+"\[\]()]/g, ''));
      return q.every((w) => (w.startsWith('!')
        ? words.includes(w.replace(/[!+"\[\]()]/g, ''))
        : p.includes(w)));
    });
  }
  const { key, dir } = sort;
  const val = {
    p: (k) => k.p.toLowerCase(),
    w: (k) => wordCount(k.p),
    f: (k) => k.f || 0,
    wb: (k) => k.w?.b ?? -1,
    wq: (k) => k.w?.q ?? -1,
    we: (k) => k.w?.e ?? -1,
    c: (k) => clusterName(k.c).toLowerCase(),
    s: (k) => (k.s ? 1 : 0),
    d: (k) => k.d || '',
  }[key];
  rows = list.slice().sort((a, b) => {
    const x = val(a), y = val(b);
    const r = typeof x === 'number' ? x - y : x.localeCompare(y, 'ru');
    return r * dir || a.p.localeCompare(b.p, 'ru');
  });
}

function viewTitle() {
  if (view.type === 'all') return 'Все ключи';
  if (view.type === 'nocluster') return 'Без кластера';
  if (view.type === 'cluster') return clusterPath(view.id) || clusterName(view.id);
  return currentList()?.name || '';
}

// ---------- отрисовка ----------

function render() {
  renderNav();
  renderView();
  renderSaveState();
  renderJob();
}

function navItem(attrs, name, items, active, opts = {}) {
  const total = items.length;
  const loaded = items.reduce((n, k) => n + (k.s ? 1 : 0), 0);
  const pad = 16 + (opts.depth || 0) * 14;
  const caret = opts.hasChildren
    ? `<span class="caret" data-toggle-cluster="${esc(opts.id)}" title="${collapsed.has(opts.id) ? 'Раскрыть' : 'Свернуть'}">${collapsed.has(opts.id) ? '▸' : '▾'}</span>`
    : (opts.depth ? '<span class="caret empty"></span>' : '');
  return `<div class="nav-item${active ? ' active' : ''}" style="padding-left:${pad}px" ${attrs}>
    ${caret}<span class="name" title="${esc(opts.title || name)}">${esc(name)}</span>
    <span class="cnt" title="загружено / всего"><b>${loaded}</b> / ${total}</span>
  </div>`;
}

function renderNav() {
  const byCluster = new Map(db.clusters.map((c) => [c.id, []]));
  const none = [];
  for (const k of db.keywords) (byCluster.get(k.c) || none).push(k);

  $('navBase').innerHTML =
    navItem('data-view="all"', 'Все ключи', db.all, view.type === 'all') +
    navItem('data-view="nocluster"', 'Без кластера', none, view.type === 'nocluster');

  const reachable = new Set();
  const markReachable = (c) => {
    if (reachable.has(c.id)) return;
    reachable.add(c.id);
    clusterChildren(c.id).forEach(markReachable);
  };
  clusterChildren('').forEach(markReachable);

  const rendered = new Set();
  const renderCluster = (c, depth) => {
    if (rendered.has(c.id)) return '';
    rendered.add(c.id);
    const kids = clusterChildren(c.id);
    const own = new Set(byCluster.get(c.id) || []);
    for (const kid of clusterDescendantIds(c.id)) for (const k of byCluster.get(kid) || []) own.add(k);
    let html = navItem(`data-view="cluster" data-id="${esc(c.id)}" draggable="true"`, c.name,
      [...own],
      view.type === 'cluster' && view.id === c.id,
      { depth, id: c.id, hasChildren: kids.length > 0, title: clusterPath(c.id) });
    if (kids.length && !collapsed.has(c.id)) html += kids.map((k) => renderCluster(k, depth + 1)).join('');
    return html;
  };
  $('navClusters').innerHTML = db.clusters.length
    ? clusterChildren('').map((c) => renderCluster(c, 0)).join('') +
      db.clusters.filter((c) => !reachable.has(c.id)).map((c) => renderCluster(c, 0)).join('')
    : '<div class="nav-item" style="color:#9aa7b4;cursor:default">нет кластеров</div>';

  $('navLists').innerHTML = db.lists.length
    ? db.lists.map((l) => navItem(`data-view="list" data-id="${esc(l.id)}" title="${esc(l.purpose || '')}"`, l.name, l.items,
      view.type === 'list' && view.id === l.id)).join('')
    : '<div class="nav-item" style="color:#9aa7b4;cursor:default">нет списков</div>';
}

function renderView() {
  computeRows();
  const isList = view.type === 'list';
  const list = currentList();

  $('viewTitle').textContent = viewTitle();
  $('viewPurpose').textContent = isList ? (list?.purpose || '') : '';

  const acts = [];
  if (view.type === 'cluster') acts.push('<button data-act="group">▤ Группировка слов</button>', '<button data-act="child">＋ Вложенный кластер</button>', '<button data-act="rename">✎ Переименовать</button>', '<button data-act="remove" class="danger">Удалить кластер</button>');
  if (isList) acts.push('<button data-act="rename">✎ Изменить</button>', '<button data-act="remove" class="danger">Удалить список</button>');
  $('viewActions').innerHTML = acts.join('');

  const src = sourceRows();
  const loaded = src.reduce((n, k) => n + (k.s ? 1 : 0), 0);
  const pct = src.length ? Math.round((loaded / src.length) * 100) : 0;
  $('stats').innerHTML = `
    <span>Всего: <b>${src.length}</b></span>
    <span class="ok">Загружено: <b>${loaded}</b></span>
    <span>Не загружено: <b>${src.length - loaded}</b></span>
    <span title="${pct}% загружено"><div class="progress"><div style="width:${pct}%"></div></div></span>
    ${rows.length !== src.length ? `<span>По фильтру: <b>${rows.length}</b></span>` : ''}`;

  const showCluster = view.type === 'all';
  const cols = [
    ['p', 'Фраза'],
    ['w', 'Слов', 'num'],
    ['wb', 'WS', 'ws', 'Wordstat: базовая частотность'],
    ['wq', '"WS"', 'ws', 'Wordstat: фразовая частотность "в кавычках"'],
    ['we', '"!WS"', 'ws', 'Wordstat: точная частотность "!слово"'],
    ['f', 'Вхожд.', 'num', 'Вхождений в отчёте Директа (из первичного импорта)'],
  ];
  if (showCluster) cols.push(['c', 'Кластер']);
  cols.push(['s', 'Статус'], ['d', 'Добавлено']);

  const allSel = rows.length > 0 && rows.every((k) => selected.has(k)) && selected.size === rows.length;
  $('btnSelectAll').textContent = allSel ? '☐ Снять выделение' : '☑ Выделить все';
  $('thead').innerHTML = `<th class="cb nosort"><input type="checkbox" id="selAll" ${allSel ? 'checked' : ''} title="Выделить всё по фильтру"></th>` +
    cols.map(([k, t, cls, title]) => `<th data-sort="${k}" class="${cls || ''}"${title ? ` title="${esc(title)}"` : ''}>${esc(t)}${sort.key === k ? (sort.dir > 0 ? ' ▲' : ' ▼') : ''}</th>`).join('');

  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  if (page >= pages) page = pages - 1;
  const start = page * PAGE_SIZE;
  const slice = rows.slice(start, start + PAGE_SIZE);

  const keyCluster = new Map();
  if (showCluster) for (const x of db.keywords) if (x.c && !keyCluster.has(norm(x.p).key)) keyCluster.set(norm(x.p).key, x.c);
  $('tbody').innerHTML = slice.map((k, i) => {
    const sel = selected.has(k);
    const wsTitle = k.w ? ` title="${esc(regionName(k.w.r))}, собрано ${esc(k.w.d || '')}"` : '';
    const ws = (t) => `<td class="ws"${wsTitle}>${k.w?.[t] ?? ''}</td>`;
    const mh = minusHits(k.p, minusM);
    return `<tr data-i="${start + i}" class="${sel ? 'sel ' : ''}${mh.length ? 'minus' : ''}"${mh.length ? ` title="Минус-слово: ${esc(mh.join(', '))}"` : ''}>
      <td class="cb"><input type="checkbox" ${sel ? 'checked' : ''}></td>
      <td class="ph">${esc(k.p)}</td>
      <td class="num">${wordCount(k.p)}</td>
      ${ws('b')}${ws('q')}${ws('e')}
      <td class="num">${k.f || ''}</td>
      ${showCluster ? `<td class="cl">${esc(clusterName(keyCluster.get(norm(k.p).key))) || '-'}</td>` : ''}
      <td class="st"><span class="badge ${k.s ? 'on' : 'off'}" data-toggle title="Нажмите, чтобы переключить">${k.s ? '✔ загружено' : 'не загружено'}</span></td>
      <td class="date">${esc(k.d || '')}</td>
    </tr>`;
  }).join('');

  const empty = $('empty');
  if (!rows.length) {
    empty.textContent = src.length ? 'Ничего не найдено по фильтру' : 'Здесь пока нет фраз — нажмите «Добавить ключи»';
    empty.classList.remove('hidden');
  } else empty.classList.add('hidden');

  $('pager').innerHTML = pages > 1
    ? `<button data-page="-1" ${page === 0 ? 'disabled' : ''}>←</button>
       <span>${start + 1}–${Math.min(start + PAGE_SIZE, rows.length)} из ${rows.length}</span>
       <button data-page="1" ${page >= pages - 1 ? 'disabled' : ''}>→</button>`
    : '';

  renderBulk();
}

function renderBulk() {
  const n = selected.size;
  $('bulk').classList.toggle('hidden', n === 0);
  if (!n) return;
  $('bulkCount').textContent = `Выбрано: ${phrasesWord(n)}`;
  const move = $('bulkMove');
  if (view.type === 'list') { move.classList.add('hidden'); return; }
  move.classList.remove('hidden');
  move.innerHTML = '<option value="">Переместить в кластер…</option><option value="-">— без кластера —</option>' +
    clusterOptions() + '<option value="+">＋ новый кластер…</option>';
}

// ---------- действия ----------

let dupGroups = [];
let dupMarked = new Set();

function findDups() {
  const groups = new Map();
  for (const k of sourceRows()) {
    const key = norm(k.p).key;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(k);
  }
  return [...groups.values()].filter((g) => g.length > 1)
    .map((items) => ({ keep: items.find((k) => k.s) || items[0], items }));
}

function markDupsDefault() {
  dupMarked = new Set();
  for (const g of dupGroups) for (const k of g.items) if (k !== g.keep) dupMarked.add(k);
}

function renderDups() {
  const list = $('dupsList');
  list.innerHTML = dupGroups.length
    ? dupGroups.map((g, gi) => `<div class="dup-group"><div class="dup-title">${esc(g.keep.p)} — ${g.items.length} шт.</div>` +
      g.items.map((k, ki) => `<label class="dup-row"><input type="checkbox" data-gi="${gi}" data-ki="${ki}"${dupMarked.has(k) ? ' checked' : ''}> ` +
        `${k === g.keep ? '<b>оставить</b> ' : ''}${esc(k.p)} <span>— ${k.s ? 'загружено' : 'не загружено'}, ${esc(k.d || '')}${k.c ? ', ' + esc(clusterName(k.c)) : ''}</span></label>`).join('') +
      '</div>').join('')
    : '<div class="ok">Дублей нет</div>';
  $('dupsCount').textContent = `Групп: ${dupGroups.length}, отмечено: ${dupMarked.size}`;
}

function openDups() {
  dupGroups = findDups();
  markDupsDefault();
  renderDups();
  $('dlgDups').showModal();
}

async function deleteDups() {
  if (editLocked()) return;
  const del = new Set();
  for (const g of dupGroups) {
    const marked = g.items.filter((k) => dupMarked.has(k));
    if (marked.length === g.items.length) marked.splice(marked.indexOf(g.keep), 1);
    marked.forEach((k) => del.add(k));
  }
  if (!del.size) { toast('Ничего не отмечено', true); return; }
  if (!await askConfirm(`Удалить ${phrasesWord(del.size)}? В каждой группе останется одна фраза.`, 'Удалить дубли', 'Удалить')) return;
  const list = currentList();
  if (list) list.items = list.items.filter((k) => !del.has(k));
  else if (view.type === 'all') db.all = db.all.filter((k) => !del.has(k));
  else db.keywords = db.keywords.filter((k) => !del.has(k));
  for (const k of del) selected.delete(k);
  rebuildIndex();
  dupGroups = findDups();
  markDupsDefault();
  renderDups();
  changed(`Удалено дублей: ${del.size}`);
  toast(`Удалено дублей: ${del.size}`);
}

function parseLines(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const cols = line.split(/\t|;/);
    const p = cols[0].trim().replace(/^"(.*)"$/, '$1');
    if (!p || /^(фраза|фразы|ключ|ключевая фраза|запрос|keyword|phrase)$/i.test(p)) continue;
    const f = cols.slice(1).map((c) => parseInt(c.replace(/\s/g, ''), 10)).find((n) => !isNaN(n));
    out.push({ p, f });
  }
  return out;
}

function addPhrases(items, target, loaded, wholeBase = false) {
  const rep = { added: [], dupBatch: [], dupExisting: [], long: [], empty: [] };
  const list = target.type === 'list' ? db.lists.find((l) => l.id === target.id) : null;
  const scope = list ? list.items : wholeBase ? [...db.all, ...db.keywords] : (target.id ? db.keywords.filter((k) => k.c === target.id) : db.all);
  const idx = new Map(scope.map((i) => [norm(i.p).key, i]));
  const batch = new Set();
  const d = today();
  const minusList = list && /минус/i.test(list.name);
  for (const { p, f } of items) {
    const n = norm(minusList ? p.replace(/(^|\s)[^\p{L}\p{N}!"\[(+\s]+/gu, '$1') : p);
    if (!n.key) { rep.empty.push(p); continue; }
    if (n.words > MAX_WORDS) { rep.long.push(n.clean); continue; }
    if (batch.has(n.key)) { rep.dupBatch.push(n.clean); continue; }
    batch.add(n.key);
    const ex = idx.get(n.key);
    if (ex) { rep.dupExisting.push({ p: n.clean, ex }); continue; }
    const kw = { p: n.clean, s: loaded ? 1 : 0, d };
    if (f) kw.f = f;
    if (!list && target.id) kw.c = target.id;
    (list ? list.items : target.id ? db.keywords : db.all).push(kw);
    idx.set(n.key, kw);
    rep.added.push(kw);
  }
  if (rep.added.length) {
    const where = list ? `список «${list.name}»` : (target.id ? `кластер «${clusterName(target.id)}»` : 'базу');
    changed(`Добавлено ${phrasesWord(rep.added.length)} в ${where}`);
  }
  return rep;
}

function reportHtml(rep, target) {
  const isList = target.type === 'list';
  const where = (k) => isList ? '' : ` <span>— ${esc(clusterName(k.c) || 'без кластера')}, ${k.s ? 'загружено' : 'не загружено'}</span>`;
  const block = (title, items, fmt) => items.length
    ? `<details><summary class="warn">${title}: ${items.length}</summary><ul>${items.slice(0, 500).map(fmt).join('')}</ul>${items.length > 500 ? '<div>…и ещё ' + (items.length - 500) + '</div>' : ''}</details>`
    : '';
  return `<div class="ok">Добавлено: ${rep.added.length}</div>` +
    block(isList ? 'Уже есть в списке' : 'Уже есть в базе (дубли)', rep.dupExisting, (x) => `<li>${esc(x.p)}${where(x.ex)}</li>`) +
    block('Повторы внутри вставки', rep.dupBatch, (p) => `<li>${esc(p)}</li>`) +
    block(`Больше ${MAX_WORDS} слов — отброшены`, rep.long, (p) => `<li>${esc(p)} <span>(${norm(p).words} сл.)</span></li>`) +
    block('Пропущено: только служебные символы (например, «-» в обычной базе — это исключение слова; для добавления минус-слова выберите список «Минус-слова»)', rep.empty, (p) => `<li>${esc(p)}</li>`);
}

function bangPhrase(p) {
  return String(p).split(/(\s+)/).map((tok) => {
    if (!tok.trim()) return tok;
    if (tok.startsWith('-') || tok.includes('!')) return tok;
    const m = tok.match(/^([+(\["]*)(.+)$/u);
    return m && m[2].trim() ? m[1] + '!' + m[2] : tok;
  }).join('');
}

function addBangSelected(items) {
  if (editLocked()) return;
  let changedCount = 0;
  for (const k of items) {
    const next = bangPhrase(k.p);
    if (next === k.p) continue;
    wordsCache.delete(k.p);
    k.p = next;
    changedCount++;
  }
  if (!changedCount) { toast('Во всех выделенных фразах уже стоит ! перед словами', true); return; }
  rebuildIndex();
  changed(`! добавлен: ${phrasesWord(changedCount)}`);
}

// ---------- группировка слов в кластере ----------

let gwItems = [];
let gwStats = new Map();   // корень → число фраз
let gwForms = new Map();   // корень → формы слова
let gwLabels = new Map();  // корень → самая частая форма для показа
let gwScores = new Map();
let gwSelected = new Set();
let gwWordSelected = new Set();
let gwMode = 'phrases';
let gwFilter = '';

const GW_ENDINGS = [
  'остью', 'естью', 'остей', 'остям', 'ости', 'остью',
  'иями', 'ями', 'ией', 'ья', 'ью', 'ьев', 'ия',
  'ать', 'ять', 'еть', 'ить', 'оть', 'уть', 'ться',
  'ами', 'ыми', 'ых', 'их', 'ым', 'им', 'ом', 'ем', 'ой', 'ей',
  'ую', 'юю', 'ая', 'яя', 'ое', 'ее', 'ые', 'ие',
  'ешь', 'ишь', 'ете', 'ите', 'ут', 'ют', 'ат', 'ят',
  'ла', 'ло', 'ли', 'й', 'а', 'я', 'о', 'е', 'и', 'у', 'ы', 'ь',
];

function gwStem(w) {
  w = String(w).toLowerCase().replace(/ё/g, 'е');
  if (w.length <= 4) return w;
  for (const end of GW_ENDINGS) {
    if (w.endsWith(end) && w.length - end.length >= 4) return w.slice(0, -end.length);
  }
  return w;
}

function gwFormsOf(k) {
  return [...new Set(norm(k.p).key.split(' ').filter(Boolean))];
}

function gwWords(k) {
  return [...new Set(gwFormsOf(k).map(gwStem))];
}

function gwBuild() {
  gwStats = new Map();
  gwForms = new Map();
  for (const k of gwItems) {
    for (const stem of gwWords(k)) gwStats.set(stem, (gwStats.get(stem) || 0) + 1);
    for (const form of gwFormsOf(k)) {
      const stem = gwStem(form);
      if (!gwForms.has(stem)) gwForms.set(stem, new Map());
      const forms = gwForms.get(stem);
      forms.set(form, (forms.get(form) || 0) + 1);
    }
  }
  gwLabels = new Map([...gwForms].map(([stem, forms]) => [stem,
    [...forms].sort((a, b) => b[1] - a[1] || a[0].length - b[0].length || a[0].localeCompare(b[0], 'ru'))[0][0]]));
  gwScores = new Map(gwItems.map((k) => [k, gwWords(k).reduce((s, w) => s + gwStats.get(w), 0)]));
}

function gwVisible() {
  const q = $('gwSearch').value.toLowerCase().replace(/ё/g, 'е').trim();
  return gwItems.filter((k) =>
    (!gwFilter || gwWords(k).includes(gwFilter)) &&
    (!q || k.p.toLowerCase().replace(/ё/g, 'е').includes(q)));
}

function updateGwCount() {
  const picked = gwMode === 'words' ? gwWordSelected.size : gwSelected.size;
  $('gwCount').textContent = `${gwStats.size} групп слов · ${gwItems.length} фраз · выбрано ${picked}`;
}

function renderGwWords() {
  const q = $('gwSearch').value.toLowerCase().replace(/ё/g, 'е').trim();
  const list = [...gwStats.entries()]
    .filter(([stem]) => !q || gwLabels.get(stem).includes(q) || stem.includes(q))
    .sort((a, b) => b[1] - a[1] || gwLabels.get(a[0]).localeCompare(gwLabels.get(b[0]), 'ru'));
  $('gwWords').innerHTML = `<div class="gw-word ${gwFilter ? '' : 'active'}" data-word="">Все слова <b>${gwItems.length}</b></div>` +
    (list.length
      ? list.map(([stem, n]) => {
        const label = gwLabels.get(stem);
        const forms = [...gwForms.get(stem).keys()].join(', ');
        return `<div class="gw-word ${gwFilter === stem ? 'active' : ''}" data-word="${esc(stem)}" title="Фраз: ${n}. Формы: ${esc(forms)}">${esc(label)} <b>${n}</b></div>`;
      }).join('')
      : '<div class="gw-empty">Ничего не найдено</div>');
}

function renderGwPhrases() {
  const list = gwVisible();
  $('gwPhrases').innerHTML = list.length
    ? list.map((k) => {
      const detail = gwWords(k).map((stem) => `${gwLabels.get(stem)}: ${gwStats.get(stem)}`).join(', ');
      const title = `${k.p} — ${detail}`;
      return `<label class="gw-phrase"><input type="checkbox" data-i="${gwItems.indexOf(k)}" ${gwSelected.has(k) ? 'checked' : ''}>
        <span class="txt" title="${esc(title)}">${esc(k.p)}</span><span class="score" title="Сумма вхождений слов">${gwScores.get(k)}</span></label>`;
    }).join('')
    : '<div class="gw-empty">Нет фраз по этому фильтру</div>';
  updateGwCount();
}

function renderGwWordsToDelete() {
  const counts = new Map();
  for (const k of gwVisible()) {
    for (const stem of gwWords(k)) counts.set(stem, (counts.get(stem) || 0) + 1);
  }
  const list = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || gwLabels.get(a[0]).localeCompare(gwLabels.get(b[0]), 'ru'));
  $('gwPhrases').innerHTML = list.length
    ? list.map(([stem, n]) => {
      const forms = [...gwForms.get(stem).keys()].join(', ');
      return `<label class="gw-phrase" title="Формы: ${esc(forms)}"><input type="checkbox" data-stem="${esc(stem)}" ${gwWordSelected.has(stem) ? 'checked' : ''}>
        <span class="txt">${esc(gwLabels.get(stem))}</span><span class="score">${n}</span></label>`;
    }).join('')
    : '<div class="gw-empty">Нет слов по этому фильтру</div>';
  updateGwCount();
}

function gwVisibleStems() {
  return [...new Set(gwVisible().flatMap(gwWords))];
}

function gwAllSelected() {
  const items = gwMode === 'words' ? gwVisibleStems() : gwVisible();
  const picked = gwMode === 'words' ? gwWordSelected : gwSelected;
  return items.length > 0 && items.every((x) => picked.has(x));
}

function gwToggleSelectAll() {
  const items = gwMode === 'words' ? gwVisibleStems() : gwVisible();
  const picked = gwMode === 'words' ? gwWordSelected : gwSelected;
  const all = gwAllSelected();
  items.forEach((x) => all ? picked.delete(x) : picked.add(x));
  renderGwRight();
}

function renderGwRight() {
  if (gwMode === 'words') renderGwWordsToDelete();
  else renderGwPhrases();
  $('gwSelAll').checked = gwAllSelected();
}

function setGwMode(mode) {
  gwMode = mode;
  document.querySelectorAll('[data-gwmode]').forEach((b) => b.classList.toggle('active', b.dataset.gwmode === mode));
  $('gwRightTitle').textContent = mode === 'words' ? 'Слова для удаления' : 'Фразы кластера';
  $('gwTarget').classList.toggle('hidden', mode !== 'phrases');
  $('gwMove').classList.toggle('hidden', mode !== 'phrases');
  $('gwDelete').classList.toggle('hidden', mode !== 'phrases');
  $('gwDeleteWords').classList.toggle('hidden', mode !== 'words');
  renderGwAll();
}

async function deleteGwWords() {
  if (editLocked()) return;
  const stems = [...gwWordSelected];
  if (!stems.length) { toast('Отметьте слова для удаления', true); return; }
  const targets = gwVisible();
  if (!targets.length) { toast('Нет фраз по текущему фильтру', true); return; }
  const names = stems.map((s) => gwLabels.get(s)).join(', ');
  if (!await askConfirm(`Удалить слова «${names}» из ${phrasesWord(targets.length)} по текущему фильтру?`,
    'Удаление слов', 'Удалить слова')) return;

  const targetSet = new Set(targets);
  const occupied = new Set();
  for (const item of db.keywords.concat(db.lists.flatMap((l) => l.items))) {
    if (!targetSet.has(item)) occupied.add(norm(item.p).key);
  }
  for (const k of targets) occupied.add(norm(k.p).key);

  let skipped = 0;
  const accepted = [];
  for (const k of targets) {
    const parts = String(k.p).split(/\s+/).filter(Boolean);
    const kept = parts.filter((tok) => {
      const key = norm(tok).key;
      return !key || !stems.includes(gwStem(key));
    });
    if (kept.length === parts.length) continue;
    if (!kept.length) { skipped++; continue; }
    const next = kept.join(' ');
    const oldKey = norm(k.p).key;
    const newKey = norm(next).key;
    if (newKey !== oldKey && occupied.has(newKey)) { skipped++; continue; }
    occupied.delete(oldKey);
    occupied.add(newKey);
    accepted.push({ k, next, removed: parts.length - kept.length });
  }
  let words = 0;
  for (const c of accepted) {
    wordsCache.delete(c.k.p);
    c.k.p = c.next;
    words += c.removed;
  }

  gwWordSelected.clear();
  gwBuild();
  if (gwFilter && !gwStats.has(gwFilter)) gwFilter = '';
  rebuildIndex();
  renderGwAll();
  if (accepted.length) changed(`Группировка: удалено ${words} слов из ${phrasesWord(accepted.length)}`);
  toast(`Удалено ${words} слов из ${phrasesWord(accepted.length)}` + (skipped ? `, пропущено ${skipped}` : ''));
}

function renderGwAll() {
  renderGwWords();
  renderGwRight();
}

function fillGwTarget() {
  const prev = $('gwTarget').value;
  $('gwTarget').innerHTML = '<option value="">Куда переместить…</option><option value="-">— без кластера —</option>' +
    clusterOptions([view.id]);
  $('gwTarget').value = prev;
}

function openWordGroups() {
  if (editLocked()) return;
  if (view.type !== 'cluster') return;
  const cluster = db.clusters.find((c) => c.id === view.id);
  if (!cluster) return;
  gwItems = db.keywords.filter((k) => k.c === cluster.id);
  if (!gwItems.length) { toast('В кластере пока нет фраз', true); return; }
  gwSelected.clear();
  gwWordSelected.clear();
  gwFilter = '';
  $('gwSearch').value = '';
  $('gwTitle').textContent = cluster.name;
  fillGwTarget();
  gwBuild();
  setGwMode('phrases');
  $('dlgWordGroups').showModal();
}

function moveGwSelected() {
  if (editLocked()) return;
  const target = $('gwTarget').value;
  if (!target) { toast('Выберите кластер назначения', true); return; }
  const items = gwVisible().filter((k) => gwSelected.has(k));
  if (!items.length) { toast('Отметьте фразы галочками', true); return; }
  const name = target === '-' ? 'без кластера' : clusterName(target);
  for (const k of items) target === '-' ? delete k.c : k.c = target;
  const gone = new Set(items);
  gwItems = gwItems.filter((k) => !gone.has(k));
  gwSelected.clear();
  gwBuild();
  fillGwTarget();
  renderGwAll();
  changed(`Группировка «${$('gwTitle').textContent}»: ${phrasesWord(items.length)} → ${name}`);
  toast(`${phrasesWord(items.length)} → ${name}`);
}

async function deleteGwPhrases() {
  if (editLocked()) return;
  const items = gwVisible().filter((k) => gwSelected.has(k));
  if (!items.length) { toast('Отметьте фразы галочками', true); return; }
  if (!await askConfirm(`Удалить ${phrasesWord(items.length)} из базы?`, 'Удаление фраз')) return;

  const del = new Set(items);
  db.keywords = db.keywords.filter((k) => !del.has(k));
  for (const l of db.lists) l.items = l.items.filter((k) => !del.has(k));
  for (const k of items) selected.delete(k);

  gwItems = gwItems.filter((k) => !del.has(k));
  gwSelected.clear();
  gwBuild();
  fillGwTarget();
  if (!gwItems.length) $('dlgWordGroups').close('');
  else renderGwAll();
  rebuildIndex();
  changed(`Группировка «${$('gwTitle').textContent}»: удалено ${phrasesWord(items.length)}`);
  toast(`Удалено ${phrasesWord(items.length)}`);
}

async function editGroup(type, item) {
  if (editLocked()) return null;
  const dlg = $('dlgGroup');
  $('groupTitle').textContent = item
    ? (type === 'cluster' ? 'Изменить кластер' : 'Изменить список')
    : (type === 'cluster' ? 'Новый кластер' : 'Новый список ключей');
  $('groupName').value = item?.name || '';
  $('groupPurpose').value = item?.purpose || '';
  $('groupPurposeWrap').classList.toggle('hidden', type !== 'list');

  const blocked = item ? new Set([item.id, ...clusterDescendantIds(item.id)]) : new Set();
  $('groupParent').innerHTML = '<option value="">— корневой кластер —</option>' + clusterOptions([...blocked]);
  $('groupParent').value = item?.p || (type === 'cluster' && view.type === 'cluster' ? view.id : '');
  $('groupParentWrap').classList.toggle('hidden', type !== 'cluster');

  if ((await openDialog(dlg)) !== 'ok') return null;
  const name = $('groupName').value.trim();
  if (!name) return null;
  const parent = $('groupParent').value || '';
  if (type === 'cluster' && parent && (blocked.has(parent) || clusterHasCycle(item?.id || '__new__', parent))) {
    toast('Нельзя сделать кластер родителем самого себя или своего потомка', true);
    return null;
  }
  const coll = type === 'cluster' ? db.clusters : db.lists;
  if (coll.some((x) => x !== item && x.name.toLowerCase() === name.toLowerCase())) {
    toast(`${type === 'cluster' ? 'Кластер' : 'Список'} «${name}» уже есть`, true);
    return null;
  }
  if (item) {
    item.name = name;
    if (type === 'cluster') {
      if (parent) item.p = parent;
      else delete item.p;
      if (collapsed.has(item.id) && !clusterChildren(item.id).length) collapsed.delete(item.id);
    }
    if (type === 'list') item.purpose = $('groupPurpose').value.trim();
    if (type === 'cluster' && parent) {
      collapsed.delete(parent);
      localStorage.setItem(LS_COL, JSON.stringify([...collapsed]));
    }
    changed(type === 'cluster' ? `Кластер «${name}»: ${parent ? 'в ' + clusterPath(parent) : 'корневой'}` : `Изменён список «${name}»`);
    return item;
  }
  const created = type === 'cluster'
    ? { id: uid('c_'), name, ...(parent ? { p: parent } : {}) }
    : { id: uid('l_'), name, purpose: $('groupPurpose').value.trim(), items: [] };
  coll.push(created);
  if (type === 'cluster' && parent) {
    collapsed.delete(parent);
    localStorage.setItem(LS_COL, JSON.stringify([...collapsed]));
  }
  changed(`${type === 'cluster' ? 'Новый кластер' : 'Новый список'} «${name}»`);
  return created;
}

function selectedArray() {
  return rows.filter((k) => selected.has(k));
}

function copyText(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  ta.remove();
  return ok;
}

function showCopyFallback(text, count) {
  const dlg = document.createElement('dialog');
  dlg.className = 'copy-fallback';
  dlg.innerHTML = `<form method="dialog" class="dlg"><h2>Скопируйте вручную</h2>
    <p class="hint">Браузер не дал доступ к буферу. Выделите текст ниже и нажмите Ctrl+C. Фраз: ${count}.</p>
    <textarea rows="16" style="width:100%">${esc(text)}</textarea>
    <div class="dlg-actions"><button type="button" data-close>Закрыть</button></div></form>`;
  document.body.appendChild(dlg);
  const ta = dlg.querySelector('textarea');
  dlg.addEventListener('close', () => dlg.remove(), { once: true });
  dlg.showModal();
  ta.focus();
  ta.select();
}

async function copyPhrases(items) {
  if (!items.length) return;
  const text = items.map((k) => k.p).join('\n');
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch {
    ok = copyText(text);
  }
  if (ok) toast(`Скопировано: ${phrasesWord(items.length)}`);
  else showCopyFallback(text, items.length);
}

function downloadCsv(items) {
  if (!items.length) return;
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [['Фраза', 'Слов', 'WS базовая', 'WS "фразовая"', 'WS "!точная"', 'Регион WS', 'Вхождений', 'Кластер', 'Статус', 'Добавлено'].join(';')];
  for (const k of items) {
    lines.push([q(k.p), wordCount(k.p), k.w?.b ?? '', k.w?.q ?? '', k.w?.e ?? '', q(k.w ? regionName(k.w.r) : ''), k.f || '',
      q(view.type === 'list' ? '' : clusterName(k.c)), k.s ? 'загружено' : 'не загружено', k.d || ''].join(';'));
  }
  const blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${viewTitle().replace(/[\\/:*?"<>|]/g, '_')}-${today()}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

async function bulkAction(act) {
  const items = selectedArray();
  if (act === 'clear') { selected.clear(); renderView(); return; }
  if (!items.length) return;
  if (act === 'copy') return copyPhrases(items);
  if (act === 'csv') return downloadCsv(items);
  if (act === 'ws') return openWs(items);
  if (act === 'bang') return addBangSelected(items);
  if (editLocked()) return;
  if (act === 'loaded' || act === 'unloaded') {
    const s = act === 'loaded' ? 1 : 0;
    items.forEach((k) => { k.s = s; });
    changed(`${phrasesWord(items.length)} → ${s ? 'загружено' : 'не загружено'}`);
    return;
  }
  if (act === 'delete') {
    if (!await askConfirm(`Удалить ${phrasesWord(items.length)}?`, 'Удаление фраз')) return;
    const del = new Set(items);
    const list = currentList();
    if (list) list.items = list.items.filter((k) => !del.has(k));
    else if (view.type === 'all') { db.all = db.all.filter((k) => !del.has(k)); rebuildIndex(); }
    else { db.keywords = db.keywords.filter((k) => !del.has(k)); rebuildIndex(); }
    selected.clear();
    changed(`Удалено ${phrasesWord(items.length)}`);
  }
}

async function moveSelected(value) {
  const items = selectedArray();
  if (!items.length || !value) return;
  if (editLocked()) { renderBulk(); return; }
  let id = value;
  if (value === '+') {
    const c = await editGroup('cluster');
    if (!c) { renderBulk(); return; }
    id = c.id;
  }
  if (view.type === 'all') {
    if (id === '-') { toast('Из «Все ключи» нельзя убрать кластер', true); renderBulk(); return; }
    const inTarget = new Set(db.keywords.filter((k) => k.c === id).map((k) => norm(k.p).key));
    const moved = new Set(items);
    for (const k of items) {
      if (!inTarget.has(norm(k.p).key)) { db.keywords.push({ ...k, c: id }); inTarget.add(norm(k.p).key); }
    }
    db.all = db.all.filter((k) => !moved.has(k));
    rebuildIndex();
  } else {
    items.forEach((k) => { if (id === '-') delete k.c; else k.c = id; });
  }
  selected.clear();
  changed(`${phrasesWord(items.length)} → ${id === '-' ? 'без кластера' : `кластер «${clusterName(id)}»`}`);
}

async function removeCurrentGroup() {
  if (editLocked()) return;
  if (view.type === 'cluster') {
    const c = clusterById(view.id);
    const n = db.keywords.filter((k) => k.c === c.id).length;
    const kids = clusterChildren(c.id);
    const extra = kids.length
      ? `\nВложенные: ${kids.map((x) => `«${x.name}»`).join(', ')} — поднимутся на уровень выше.`
      : '';
    if (!await askConfirm(`Удалить кластер «${c.name}»?\nБез кластера: ${phrasesWord(n)}.${extra}`,
      'Удаление кластера')) return;
    db.keywords.forEach((k) => { if (k.c === c.id) delete k.c; });
    for (const kid of kids) {
      if (c.p) kid.p = c.p;
      else delete kid.p;
      collapsed.delete(kid.id);
    }
    db.clusters = db.clusters.filter((x) => x !== c);
    collapsed.delete(c.id);
    view = { type: 'nocluster' };
    selected.clear();
    changed(`Удалён кластер «${c.name}»`);
  } else if (view.type === 'list') {
    const l = currentList();
    if (!await askConfirm(`Удалить список «${l.name}» вместе с ${phrasesWord(l.items.length)} в нём?`,
      'Удаление списка')) return;
    db.lists = db.lists.filter((x) => x !== l);
    view = { type: 'all' };
    selected.clear();
    changed(`Удалён список «${l.name}»`);
  }
}

function fillAddTargets(preferred) {
  const sel = $('addTarget');
  sel.innerHTML =
    '<optgroup label="База"><option value="c:">— без кластера —</option>' +
    sortedClusters().map((c) => `<option value="c:${esc(c.id)}">Кластер: ${esc(clusterPath(c.id))}</option>`).join('') +
    '<option value="new-cluster">＋ новый кластер…</option></optgroup>' +
    '<optgroup label="Отдельные списки">' +
    db.lists.map((l) => `<option value="l:${esc(l.id)}">Список: ${esc(l.name)}</option>`).join('') +
    '<option value="new-list">＋ новый список…</option></optgroup>';
  sel.value = preferred;
  if (!sel.value) sel.value = 'c:';
  sel.dataset.prev = sel.value;
}

function openAdd() {
  if (editLocked()) return;
  const pref = view.type === 'cluster' ? 'c:' + view.id : view.type === 'list' ? 'l:' + view.id : 'c:';
  fillAddTargets(pref);
  $('addReport').innerHTML = '';
  $('addLoaded').checked = false;
  $('dlgAdd').showModal();
  $('addText').focus();
}

function targetFromValue(v) {
  return v.startsWith('l:') ? { type: 'list', id: v.slice(2) } : { type: 'cluster', id: v.slice(2) };
}

// ---------- частотность Wordstat (XMLRiver через GitHub Actions) ----------

const LS_WS = 'kb.ws';
const WS_PRICE = 0.025;          // ₽ за запрос по базовому тарифу XMLRiver (25 ₽ за 1000)
const WS_SEC_PER_REQUEST = 0.4;  // ориентир для оценки времени при 5 потоках
const JOB_STALE_MS = 30 * 60 * 1000;
const WS_TYPES = { b: 'базовая', q: '"фразовая"', e: '"!точная"' };
const REGIONS = [
  ['', 'Все регионы'],
  ['225', 'Россия'],
  ['10174', 'Санкт-Петербург и Ленинградская область'],
  ['2', 'Санкт-Петербург'],
  ['1', 'Москва и Московская область'],
  ['213', 'Москва'],
];

let job = null;
let jobSha = null;
let jobTimer = null;
let wsItems = [];

function regionName(r) {
  const found = REGIONS.find(([id]) => id === String(r ?? ''));
  return found ? found[1] : `регион ${r}`;
}

function jobPath() {
  const i = cfg.path.lastIndexOf('/');
  return (i >= 0 ? cfg.path.slice(0, i + 1) : '') + 'wordstat-job.json';
}

async function fetchJob() {
  try {
    const file = await readJsonFile(jobPath());
    jobSha = file.sha;
    return file.data;
  } catch (e) {
    if (e.status === 404) { jobSha = null; return null; }
    throw e;
  }
}

async function putJob(j, message) {
  const res = await gh('PUT', filePath(jobPath()), {
    message,
    content: b64encode(JSON.stringify(j, null, 1) + '\n'),
    branch: cfg.branch,
    ...(jobSha ? { sha: jobSha } : {}),
  });
  jobSha = res.content.sha;
}

// Задание считается активным, пока GitHub Actions подаёт признаки жизни
function jobActive(j) {
  if (!j || !['queued', 'running', 'cancel'].includes(j.status)) return false;
  return Date.now() - Date.parse(j.heartbeat || j.created) < JOB_STALE_MS;
}

function editLocked() {
  if (!jobActive(job)) return false;
  toast('Идёт сбор частотности — менять базу можно будет после его окончания', true);
  return true;
}

function renderJob() {
  const bar = $('jobBar');
  if (!jobActive(job)) { bar.classList.add('hidden'); return; }
  const pct = job.total ? Math.round(((job.done || 0) / job.total) * 100) : 0;
  const state = job.status === 'queued' ? 'ожидает запуска GitHub Actions…'
    : job.status === 'cancel' ? 'останавливается…'
    : `${job.done || 0} из ${phrasesWord(job.total)}`;
  const types = (job.types || []).map((t) => WS_TYPES[t]).join(', ');
  bar.innerHTML = `<b>📊 Сбор частотности</b><span>${esc(state)}</span>
    <div class="progress"><div style="width:${pct}%"></div></div>
    <span class="hint">${esc(types)} · ${esc(regionName(job.region))}</span>
    ${job.status !== 'cancel' ? '<button data-job="cancel">Остановить</button>' : ''}`;
  bar.classList.remove('hidden');
}

async function pollJob() {
  clearTimeout(jobTimer);
  if (!cfg.token) return;
  let cur;
  try {
    cur = await fetchJob();
  } catch {
    jobTimer = setTimeout(pollJob, 30000);
    return;
  }
  const prev = job;
  job = cur;
  const sameJob = prev && cur && prev.id === cur.id;
  if (jobActive(cur)) {
    // Подтягиваем промежуточные результаты, когда GitHub Actions записал очередную пачку
    if (sameJob && (cur.done || 0) > (prev.done || 0) && !dirty) await loadRemote();
    jobTimer = setTimeout(pollJob, 10000);
  } else if (sameJob && jobActive(prev)) {
    if (!dirty) await loadRemote();
    if (cur.status === 'done') {
      toast(`Частотность собрана: ${phrasesWord(cur.total)}` + (cur.failed ? `, не удалось получить: ${cur.failed}` : ''));
    } else if (cur.status === 'error') {
      toast('Сбор частотности остановлен: ' + (cur.error || 'ошибка'), true);
    } else if (cur.status === 'cancelled') {
      toast('Сбор частотности остановлен');
    } else {
      toast('GitHub Actions перестал отвечать — сбор прерван. Уже собранные данные сохранены.', true);
    }
  }
  renderJob();
}

function syncRegionSelect() {
  const v = $('wsRegion').value.trim();
  $('wsRegionSel').value = REGIONS.some(([id]) => id === v) ? v : 'custom';
}

function wsSettings() {
  return {
    types: ['b', 'q', 'e'].filter((t) => $('ws' + t.toUpperCase()).checked),
    region: $('wsRegion').value.replace(/\s/g, ''),
    skip: $('wsSkip').checked,
  };
}

function wsPhrases({ types, region, skip }) {
  const seen = new Set();
  const out = [];
  for (const k of wsItems) {
    if (skip && k.w && String(k.w.r ?? '') === region && types.every((t) => k.w[t] != null)) continue;
    const key = norm(k.p).key;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(k.p);
  }
  return out;
}

function updateWsEstimate() {
  const s = wsSettings();
  const el = $('wsEstimate');
  if (!s.types.length) { el.innerHTML = '<span class="warn">Выберите хотя бы один вид частотности</span>'; return; }
  if (s.region && !/^\d+(,\d+)*$/.test(s.region)) { el.innerHTML = '<span class="warn">ID региона — число (или несколько через запятую)</span>'; return; }
  const n = wsPhrases(s).length;
  const skipped = wsItems.length - n;
  const req = n * s.types.length;
  const mins = Math.max(1, Math.round((req * WS_SEC_PER_REQUEST) / 60));
  el.innerHTML = n
    ? `К сбору: <b>${phrasesWord(n)}</b>${skipped ? ` (пропущено ${skipped})` : ''} · запросов: <b>${req}</b>
       · ≈ <b>${(req * WS_PRICE).toLocaleString('ru-RU', { maximumFractionDigits: 2 })} ₽</b> по тарифу 25 ₽ за 1000 · примерно ${mins} мин`
    : '<span class="warn">У всех выбранных фраз частотность уже собрана</span>';
}

function syncWsAllTypes() {
  const all = ['wsB', 'wsQ', 'wsE'].every((id) => $(id).checked);
  $('wsAllTypes').textContent = all ? 'Снять все' : 'Выбрать все';
}

async function openWs(items) {
  if (!cfg.token) return openSettings();
  if (jobActive(job)) { toast('Сбор частотности уже идёт', true); return; }
  if (!items.length) { toast('Нет фраз для сбора', true); return; }
  wsItems = items;
  const saved = readLS(LS_WS);
  $('wsRegionSel').innerHTML = REGIONS.map(([id, name]) => `<option value="${id}">${esc(name)}</option>`).join('') +
    '<option value="custom">Другой — укажите ID</option>';
  $('wsB').checked = saved.types ? saved.types.includes('b') : true;
  $('wsQ').checked = saved.types ? saved.types.includes('q') : true;
  $('wsE').checked = saved.types ? saved.types.includes('e') : false;
  $('wsRegion').value = saved.region ?? '10174';
  $('wsSkip').checked = saved.skip ?? true;
  syncWsAllTypes();
  syncRegionSelect();
  $('wsScope').textContent = selected.size
    ? `Выделенные фразы: ${phrasesWord(items.length)}.`
    : `Все фразы раздела «${viewTitle()}» с учётом фильтров: ${phrasesWord(items.length)}. Чтобы собрать только часть — выделите фразы галочками.`;
  updateWsEstimate();
  if ((await openDialog($('dlgWs'))) !== 'ok') return;
  const s = wsSettings();
  localStorage.setItem(LS_WS, JSON.stringify(s));
  if (!s.types.length || (s.region && !/^\d+(,\d+)*$/.test(s.region))) { toast('Проверьте настройки сбора', true); return; }
  await startWs(wsPhrases(s), s);
}

async function startWs(phrases, { types, region }) {
  if (!phrases.length) { toast('Нет фраз для сбора', true); return; }
  if (dirty) {
    clearTimeout(saveTimer);
    await save();
    if (dirty) { toast('Сначала должны сохраниться изменения в базе — попробуйте ещё раз', true); return; }
  }
  try {
    const cur = await fetchJob();
    if (jobActive(cur)) { job = cur; renderJob(); toast('Сбор частотности уже идёт', true); return; }
    const now = new Date().toISOString();
    const next = { id: uid('ws_'), status: 'queued', created: now, heartbeat: now, types, region, total: phrases.length, done: 0, phrases };
    await putJob(next, `Wordstat: задание на ${phrasesWord(phrases.length)}`);
    job = next;
    renderJob();
    toast('Сбор запущен — частотность будет появляться в таблице по мере сбора');
    clearTimeout(jobTimer);
    jobTimer = setTimeout(pollJob, 15000);
  } catch (e) {
    toast('Не удалось запустить сбор: ' + e.message, true);
  }
}

async function cancelJob() {
  if (!await askConfirm('Остановить сбор частотности? Уже собранные данные сохранятся.',
    'Остановка сбора', 'Остановить')) return;
  try {
    const cur = await fetchJob();
    if (!jobActive(cur)) { job = cur; renderJob(); return; }
    // Задание, которое GitHub Actions ещё не взял, отменяем сразу
    const stopped = cur.status === 'queued'
      ? { ...cur, status: 'cancelled', finished: new Date().toISOString() }
      : { ...cur, status: 'cancel' };
    await putJob(stopped, 'Wordstat: отмена сбора');
    job = stopped;
    renderJob();
    clearTimeout(jobTimer);
    jobTimer = setTimeout(pollJob, 5000);
  } catch (e) {
    toast('Не удалось остановить: ' + e.message, true);
  }
}

// ---------- обработчики ----------

function bind() {
  document.querySelector('.side').addEventListener('click', (e) => {
    const toggle = e.target.closest('[data-toggle-cluster]');
    if (toggle) {
      const id = toggle.dataset.toggleCluster;
      if (collapsed.has(id)) collapsed.delete(id);
      else collapsed.add(id);
      localStorage.setItem(LS_COL, JSON.stringify([...collapsed]));
      renderNav();
      return;
    }
    const it = e.target.closest('.nav-item[data-view]');
    if (!it) return;
    view = { type: it.dataset.view, id: it.dataset.id };
    selected.clear();
    lastClicked = -1;
    page = 0;
    render();
  });
  let dragClusterId = null;
  const navClusters = $('navClusters');
  const clearDropMarks = () => document.querySelectorAll('.nav-item.drop-before, .nav-item.drop-after, .nav-item.drop-target')
    .forEach((el) => el.classList.remove('drop-before', 'drop-after', 'drop-target'));
  const dropMode = (e, it) => {
    const r = it.getBoundingClientRect();
    const y = (e.clientY - r.top) / r.height;
    return y < 0.25 ? 'before' : y > 0.75 ? 'after' : 'child';
  };
  navClusters.addEventListener('dragstart', (e) => {
    const it = e.target.closest('.nav-item[data-id]');
    if (!it) return;
    dragClusterId = it.dataset.id;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', dragClusterId);
  });
  navClusters.addEventListener('dragover', (e) => {
    if (!dragClusterId) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    clearDropMarks();
    const it = e.target.closest('.nav-item[data-id]');
    if (!it || it.dataset.id === dragClusterId) return;
    const mode = dropMode(e, it);
    it.classList.add(mode === 'before' ? 'drop-before' : mode === 'after' ? 'drop-after' : 'drop-target');
  });
  navClusters.addEventListener('dragleave', (e) => {
    const it = e.target.closest('.nav-item[data-id]');
    if (it) it.classList.remove('drop-before', 'drop-after', 'drop-target');
  });
  navClusters.addEventListener('dragend', () => {
    dragClusterId = null;
    clearDropMarks();
  });
  navClusters.addEventListener('drop', (e) => {
    if (!dragClusterId) return;
    e.preventDefault();
    const id = dragClusterId;
    dragClusterId = null;
    clearDropMarks();
    const c = clusterById(id);
    if (!c) return;
    const it = e.target.closest('.nav-item[data-id]');
    let parentId = '';
    let mode = 'root';
    let ref = null;
    if (it && it.dataset.id !== id) {
      const target = clusterById(it.dataset.id);
      mode = dropMode(e, it);
      if (mode === 'child') parentId = target.id;
      else { parentId = target.p || ''; ref = target; }
    }
    if (parentId && clusterHasCycle(id, parentId)) { toast('Нельзя перенести кластер внутрь своего же вложенного', true); return; }
    const from = db.clusters.indexOf(c);
    db.clusters.splice(from, 1);
    if (parentId) c.p = parentId; else delete c.p;
    if (ref) {
      const at = db.clusters.indexOf(ref);
      db.clusters.splice(mode === 'after' ? at + 1 : at, 0, c);
    } else if (mode === 'child') {
      const last = db.clusters.map((x, i) => (x.p === parentId ? i : -1)).filter((i) => i >= 0).pop();
      const at = last === undefined || last < 0 ? db.clusters.indexOf(clusterById(parentId)) + 1 : last + 1;
      db.clusters.splice(at, 0, c);
    } else {
      db.clusters.push(c);
    }
    const where = parentId ? `во вложенные в «${clusterName(parentId)}»` : 'на верхний уровень';
    changed(`Кластер <${c.name}> перенесён ${where}`);
    toast(`Кластер перенесён ${where}`);
  });

  $('btnAddCluster').addEventListener('click', async (e) => {
    e.stopPropagation();
    const c = await editGroup('cluster');
    if (c) { view = { type: 'cluster', id: c.id }; selected.clear(); render(); }
  });
  $('btnAddList').addEventListener('click', async (e) => {
    e.stopPropagation();
    const l = await editGroup('list');
    if (l) { view = { type: 'list', id: l.id }; selected.clear(); render(); }
  });

  $('viewActions').addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'group') openWordGroups();
    else if (act === 'child') {
      const c = await editGroup('cluster');
      if (c) { view = { type: 'cluster', id: c.id }; selected.clear(); page = 0; render(); }
    }
    else if (act === 'rename') {
      const item = view.type === 'cluster' ? db.clusters.find((c) => c.id === view.id) : currentList();
      editGroup(view.type, item);
    } else if (act === 'remove') removeCurrentGroup();
  });

  let searchTimer;
  $('search').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { page = 0; renderView(); }, 150);
  });
  $('statusFilter').addEventListener('change', () => { page = 0; renderView(); });
  $('minusFilter').addEventListener('change', () => { page = 0; renderView(); });

  $('thead').addEventListener('click', (e) => {
    if (e.target.id === 'selAll') {
      if (e.target.checked) rows.forEach((k) => selected.add(k));
      else rows.forEach((k) => selected.delete(k));
      renderView();
      return;
    }
    const th = e.target.closest('th[data-sort]');
    if (!th) return;
    const key = th.dataset.sort;
    sort = sort.key === key ? { key, dir: -sort.dir } : { key, dir: key === 'f' || key === 'd' ? -1 : 1 };
    renderView();
  });

  $('tbody').addEventListener('click', (e) => {
    const tr = e.target.closest('tr[data-i]');
    if (!tr) return;
    const i = +tr.dataset.i;
    const k = rows[i];
    if (e.target.matches('[data-toggle]')) {
      if (editLocked()) return;
      k.s = k.s ? 0 : 1;
      changed(`«${k.p}» → ${k.s ? 'загружено' : 'не загружено'}`);
      return;
    }
    if (e.target.matches('input[type=checkbox]')) {
      const on = e.target.checked;
      if (e.shiftKey && lastClicked >= 0) {
        const [a, b] = lastClicked < i ? [lastClicked, i] : [i, lastClicked];
        for (let j = a; j <= b; j++) on ? selected.add(rows[j]) : selected.delete(rows[j]);
      } else on ? selected.add(k) : selected.delete(k);
      lastClicked = i;
      renderView();
    }
  });

  let drag = null;
  $('tbody').addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    const tr = e.target.closest('tr[data-i]');
    if (!tr || e.target.matches('[data-toggle], input[type=checkbox]')) return;
    e.preventDefault();
    const i = +tr.dataset.i;
    drag = { start: i, on: !selected.has(rows[i]), base: new Set(selected), last: -1 };
    lastClicked = i;
    dragTo(i);
  });
  $('tbody').addEventListener('mouseover', (e) => {
    if (!drag) return;
    const tr = e.target.closest('tr[data-i]');
    if (tr) dragTo(+tr.dataset.i);
  });
  document.addEventListener('mouseup', () => {
    if (!drag) return;
    drag = null;
    renderView();
  });
  function dragTo(i) {
    if (i === drag.last) return;
    drag.last = i;
    selected.clear();
    for (const k of drag.base) selected.add(k);
    const [a, b] = drag.start < i ? [drag.start, i] : [i, drag.start];
    for (let j = a; j <= b; j++) drag.on ? selected.add(rows[j]) : selected.delete(rows[j]);
    renderView();
  }

  $('pager').addEventListener('click', (e) => {
    const b = e.target.closest('[data-page]');
    if (!b) return;
    page += +b.dataset.page;
    renderView();
    document.querySelector('.table-wrap').scrollTop = 0;
  });

  $('bulk').addEventListener('click', (e) => {
    const act = e.target.closest('[data-bulk]')?.dataset.bulk;
    if (act) bulkAction(act);
  });
  $('bulkMove').addEventListener('change', (e) => moveSelected(e.target.value));

  document.querySelectorAll('[data-gwmode]').forEach((b) => b.addEventListener('click', () => setGwMode(b.dataset.gwmode)));
  $('gwWords').addEventListener('click', (e) => {
    const word = e.target.closest('[data-word]')?.dataset.word;
    gwFilter = word || '';
    gwWordSelected.clear();
    renderGwAll();
  });
  $('gwSearch').addEventListener('input', () => {
    gwWordSelected.clear();
    renderGwAll();
  });
  $('gwPhrases').addEventListener('change', (e) => {
    if (gwMode === 'words') {
      const stem = e.target.dataset.stem;
      if (stem == null) return;
      e.target.checked ? gwWordSelected.add(stem) : gwWordSelected.delete(stem);
    } else {
      const i = e.target.dataset.i;
      if (i == null) return;
      const k = gwItems[+i];
      e.target.checked ? gwSelected.add(k) : gwSelected.delete(k);
    }
    updateGwCount();
  });
  $('gwSelectAll').addEventListener('click', gwToggleSelectAll);
  $('gwSelAll').addEventListener('change', gwToggleSelectAll);
  $('gwMove').addEventListener('click', moveGwSelected);
  $('gwDelete').addEventListener('click', deleteGwPhrases);
  $('gwDeleteWords').addEventListener('click', deleteGwWords);

  $('btnWs').addEventListener('click', () => openWs(selected.size ? selectedArray() : rows));
  $('jobBar').addEventListener('click', (e) => {
    if (e.target.closest('[data-job=cancel]')) cancelJob();
  });
  ['wsB', 'wsQ', 'wsE', 'wsSkip'].forEach((id) => $(id).addEventListener('change', () => {
    syncWsAllTypes();
    updateWsEstimate();
  }));
  $('wsAllTypes').addEventListener('click', () => {
    const ids = ['wsB', 'wsQ', 'wsE'];
    const all = ids.every((id) => $(id).checked);
    ids.forEach((id) => { $(id).checked = !all; });
    syncWsAllTypes();
    updateWsEstimate();
  });
  $('wsRegionSel').addEventListener('change', (e) => {
    if (e.target.value !== 'custom') $('wsRegion').value = e.target.value;
    updateWsEstimate();
  });
  $('wsRegion').addEventListener('input', () => { syncRegionSelect(); updateWsEstimate(); });

  $('btnCopyAll').addEventListener('click', () => copyPhrases(rows));
  $('btnCsvAll').addEventListener('click', () => downloadCsv(rows));
  $('btnSelectAll').addEventListener('click', () => {
    const all = rows.length > 0 && rows.every((k) => selected.has(k)) && selected.size === rows.length;
    if (all) selected.clear();
    else rows.forEach((k) => selected.add(k));
    renderView();
  });

  $('btnDups').addEventListener('click', openDups);
  $('btnDupsMark').addEventListener('click', () => { markDupsDefault(); renderDups(); });
  $('btnDupsClear').addEventListener('click', () => { dupMarked.clear(); renderDups(); });
  $('dupsList').addEventListener('change', (e) => {
    const cb = e.target;
    const g = dupGroups[+cb.dataset.gi];
    const k = g && g.items[+cb.dataset.ki];
    if (!k) return;
    if (cb.checked) dupMarked.add(k); else dupMarked.delete(k);
    $('dupsCount').textContent = `Групп: ${dupGroups.length}, отмечено: ${dupMarked.size}`;
  });
  $('btnDupsDelete').addEventListener('click', deleteDups);
  $('btnAdd').addEventListener('click', openAdd);
  $('addTarget').addEventListener('change', async (e) => {
    const sel = e.target;
    if (sel.value === 'new-cluster' || sel.value === 'new-list') {
      const type = sel.value === 'new-cluster' ? 'cluster' : 'list';
      const created = await editGroup(type);
      fillAddTargets(created ? (type === 'cluster' ? 'c:' : 'l:') + created.id : sel.dataset.prev);
    } else sel.dataset.prev = sel.value;
  });
  $('btnAddDo').addEventListener('click', () => {
    if (editLocked()) return;
    const items = parseLines($('addText').value);
    if (!items.length) { toast('Вставьте фразы — по одной на строку', true); return; }
    const target = targetFromValue($('addTarget').value);
    const rep = addPhrases(items, target, $('addLoaded').checked, $('addWhole').checked);
    $('addReport').innerHTML = reportHtml(rep, target);
    $('addText').value = '';
  });

  $('btnSettings').addEventListener('click', openSettings);
  $('btnSync').addEventListener('click', () => {
    if (!cfg.token) return openSettings();
    loadRemote().then(pollJob);
  });
  $('saveState').addEventListener('click', () => {
    if (!cfg.token) return openSettings();
    if (dirty || saveError) { saveError = ''; scheduleSave(0); }
  });

  document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close('')));

  window.addEventListener('beforeunload', (e) => {
    if (cfg.token && (dirty || saving)) { e.preventDefault(); e.returnValue = ''; }
  });
}

async function openSettings() {
  $('setToken').value = cfg.token;
  $('setOwner').value = cfg.owner;
  $('setRepo').value = cfg.repo;
  $('setBranch').value = cfg.branch;
  $('setPath').value = cfg.path;
  $('setServer').value = cfg.server || '';
  if ((await openDialog($('dlgSettings'))) !== 'ok') return;
  const server = $('setServer').value.trim();
  const next = {
    server: server ? server.replace(/\/?$/, '/') : '',
    token: $('setToken').value.trim(),
    owner: $('setOwner').value.trim() || DEFAULT_CFG.owner,
    repo: $('setRepo').value.trim() || DEFAULT_CFG.repo,
    branch: $('setBranch').value.trim() || DEFAULT_CFG.branch,
    path: $('setPath').value.trim().replace(/^\/+/, '') || DEFAULT_CFG.path,
  };
  if (!next.server && next.token && !/^(github_pat_|ghp_|gho_)[A-Za-z0-9_]{20,}$/.test(next.token)) {
    alert('Это не похоже на токен GitHub.\n\nТокен начинается с «github_pat_» и состоит примерно из 90 символов. ' +
      'Он показывается один раз — сразу после нажатия «Generate token». Если вы его не сохранили, создайте токен заново.');
    return openSettings();
  }
  const sameFile = ['server', 'owner', 'repo', 'branch', 'path'].every((k) => next[k] === cfg[k]);
  cfg = next;
  localStorage.setItem(LS_CFG, JSON.stringify(cfg));
  if (!sameFile) { sha = null; dirty = false; pendingMsgs = []; }
  saveError = '';
  lastSavedAt = null;
  job = null;
  await loadRemote();
  pollJob();
}

// ---------- старт ----------

loadLocal();
rebuildIndex();
bind();
render();
if (cfg.token) loadRemote().then(pollJob);
else openSettings();
