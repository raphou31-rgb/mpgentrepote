'use strict';
/* ── Global XI Friends — World Cup 2026 frontend ─────────────────────────── */

const $app     = document.getElementById('app');
const $refresh = document.getElementById('refreshBtn');

const LS_USER   = 'gxf_user';
const LS_TOKEN  = 'gxf_token';
const LS_LEAGUE = 'gxf_league';
const LS_IOS_HINT_CLOSED = 'gxf_ios_hint_closed';
const INITIAL_INVITE_CODE = new URLSearchParams(location.search).get('invite') || '';

const state = {
  user:     loadJson(LS_USER),
  token:    localStorage.getItem(LS_TOKEN) || '',
  leagueId: localStorage.getItem(LS_LEAGUE) || '',
  tab:      'overview',
  snapshot: null,
  players:  [],
  fixtures: [],
  chat:     [],
  data:     null,
  sseConn:  null,
  pollTimer: null,
};

const POS      = { G:'GK', D:'DEF', M:'MID', F:'ATT' };
const POS_LONG = { G:'Gardien', D:'Défenseur', M:'Milieu', F:'Attaquant' };
const POS_COL  = { G:'#2563eb', D:'#16a34a', M:'#d97706', F:'#dc2626' };
const FLAGS    = ['🇫🇷','🇮🇱','🇲🇦','🇨🇦','🇧🇪','🇧🇷','🇦🇷','🇵🇹','🇪🇸','🇩🇪','🇺🇸','🇲🇽','🇯🇵','🇰🇷','🇳🇱','🇭🇷','🇸🇳','🇺🇾','🇨🇭','🇦🇺','🌍'];
const FORMATIONS = [
  { name:'4-3-3', D:4, M:3, F:3 },
  { name:'4-4-2', D:4, M:4, F:2 },
  { name:'3-5-2', D:3, M:5, F:2 },
  { name:'3-4-3', D:3, M:4, F:3 },
  { name:'5-3-2', D:5, M:3, F:2 },
  { name:'5-4-1', D:5, M:4, F:1 },
];

// ─── Utils ───────────────────────────────────────────────────────────────────
function loadJson(key) { try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch { return null; } }
function saveUser(u)   { state.user = u; localStorage.setItem(LS_USER, JSON.stringify(u)); }
function saveToken(t)  { state.token = t; t ? localStorage.setItem(LS_TOKEN, t) : localStorage.removeItem(LS_TOKEN); }
function saveLeague(id){ state.leagueId = id || ''; id ? localStorage.setItem(LS_LEAGUE, id) : localStorage.removeItem(LS_LEAGUE); }
function esc(s)        { return String(s ?? '').replace(/[&<>'"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c])); }
function inviteUrl(code) { const u = new URL(location.href); u.search = ''; u.hash = ''; u.searchParams.set('invite', String(code || '').toUpperCase()); return u.toString(); }
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); toast('Copié ✓', 'success'); }
  catch (_) { window.prompt('Copie ce lien :', text); }
}

function fmtDate(iso) {
  if (!iso) return '—';
  try { return new Intl.DateTimeFormat('fr-FR', { dateStyle:'short', timeStyle:'short' }).format(new Date(iso)); } catch { return iso; }
}
function fmtTime(iso) {
  if (!iso) return '';
  try { return new Intl.DateTimeFormat('fr-FR', { timeStyle:'short' }).format(new Date(iso)); } catch { return ''; }
}
function timeUntil(iso) {
  if (!iso) return null;
  const ms = new Date(iso).getTime() - Date.now();
  if (ms <= 0) return 'Expiré';
  const h  = Math.floor(ms / 3_600_000);
  const m  = Math.floor((ms % 3_600_000) / 60_000);
  const s  = Math.floor((ms % 60_000) / 1000);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function toast(msg, type = 'info') {
  const el = document.createElement('div');
  el.className = `toast toast-${type}`;
  el.textContent = msg;
  document.getElementById('toasts').appendChild(el);
  setTimeout(() => el.remove(), 4500);
}

function serializeForm(form) { return Object.fromEntries(new FormData(form).entries()); }
function riskLabel(r) { return r === 'low' ? 'Faible' : r === 'medium' ? 'Moyen' : r === 'high' ? 'Élevé' : '—'; }
function ratingClass(v) { v = Number(v||0); return v >= 85 ? 'rating-elite' : v >= 72 ? 'rating-good' : v >= 58 ? 'rating-mid' : 'rating-low'; }
function fmtPrice(p) { return `${p.suggestedPriceMin || 1}-${p.suggestedPriceMax || '?'}`; }


// ─── iPhone / PWA shell ───────────────────────────────────────────────────────
function isIosDevice() {
  return /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}
function isStandaloneMode() {
  return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
}
function setupPwaShell() {
  const offlineBar = document.getElementById('offlineBar');
  const updateOnlineState = () => {
    if (offlineBar) offlineBar.hidden = navigator.onLine;
  };
  window.addEventListener('online', updateOnlineState);
  window.addEventListener('offline', updateOnlineState);
  updateOnlineState();

  const hint = document.getElementById('iosInstallHint');
  const close = document.getElementById('closeInstallHint');
  if (hint && isIosDevice() && !isStandaloneMode() && !localStorage.getItem(LS_IOS_HINT_CLOSED)) {
    // Let the first paint happen before showing the bottom helper.
    setTimeout(() => { hint.hidden = false; }, 1200);
  }
  if (close) close.onclick = () => {
    localStorage.setItem(LS_IOS_HINT_CLOSED, '1');
    if (hint) hint.hidden = true;
  };
}
function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  // iOS only allows service workers on HTTPS or localhost.
  // On a plain local-network URL, the app still works in Safari, just without offline cache.
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

// ─── API ──────────────────────────────────────────────────────────────────────
async function api(path, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (state.token) headers['Authorization'] = `Bearer ${state.token}`;
  const res  = await fetch(path, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Erreur ${res.status}`);
  return data;
}

// ─── SSE connection ───────────────────────────────────────────────────────────
function connectSSE(leagueId) {
  if (!leagueId || !state.token) return;
  if (state.sseConn && state.sseLeagueId === leagueId) return;
  if (state.sseConn) { state.sseConn.close(); state.sseConn = null; state.sseLeagueId = ''; }
  try {
    const es = new EventSource(`/api/leagues/${leagueId}/sse?token=${encodeURIComponent(state.token)}`);
    state.sseConn = es;
    state.sseLeagueId = leagueId;
    es.addEventListener('refresh', () => refresh(false));
    es.addEventListener('chat', e => {
      try {
        const d = JSON.parse(e.data);
        if (d.message) {
          state.chat.push(d.message);
          if (state.tab === 'chat') renderChat();
          else toast(`💬 ${d.message.user?.name || 'Système'}: ${d.message.text.slice(0, 50)}`, 'info');
        }
      } catch (_) {}
    });
    es.addEventListener('scores_updated', () => { if (state.tab === 'scores') refresh(false); });
    es.onerror = () => {
      try { es.close(); } catch (_) {}
      if (state.sseConn === es) { state.sseConn = null; state.sseLeagueId = ''; }
      setTimeout(() => connectSSE(leagueId), 8000);
    };
  } catch (_) {}
}

// ─── Auto-poll ────────────────────────────────────────────────────────────────
function startPoll() {
  stopPoll();
  state.pollTimer = setInterval(() => { if (state.leagueId) refresh(false); }, 15_000);
}
function stopPoll() { if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; } }

// ─── Boot ─────────────────────────────────────────────────────────────────────
async function boot() {
  $refresh.onclick = () => refresh(true);
  setupPwaShell();
  registerServiceWorker();
  // Countdown ticks in footer
  setInterval(tickCountdowns, 1000);
  if (!state.user || !state.token) return renderLogin();
  await refresh(false);
}

async function refresh(showToast = false) {
  try {
    if (!state.user || !state.token) return renderLogin();
    if (state.leagueId) {
      const [snap, chatRes, dataRes] = await Promise.all([
        api(`/api/leagues/${state.leagueId}`),
        api(`/api/leagues/${state.leagueId}/chat`),
        api('/api/data'),
      ]);
      state.snapshot = snap;
      state.chat     = chatRes.messages || [];
      state.data     = dataRes;
      renderLeague();
    } else {
      const me = await api('/api/me');
      renderHome(me.leagues || []);
    }
    if (showToast) toast('Mis à jour ✓', 'success');
  } catch (e) {
    if (e.message.includes('Non authentifié')) { saveToken(''); return renderLogin(); }
    toast(e.message, 'error');
    if (!state.snapshot) renderHome([]);
  }
}

// ─── Login ────────────────────────────────────────────────────────────────────
function renderLogin() {
  stopPoll();
  $app.innerHTML = `
<section class="hero-login">
  <div class="hero-badge">🏆 World Cup 2026 Fantasy</div>
  <h1 class="hero-title">Global XI<br><span class="hero-accent">Friends</span></h1>
  <p class="hero-sub">Draft secret · Enchères · XI visuel · Scoring live</p>
  ${INITIAL_INVITE_CODE ? `<div class="notice" style="max-width:520px;margin-bottom:16px">Invitation détectée : <span class="code">${esc(INITIAL_INVITE_CODE.toUpperCase())}</span>. Connecte-toi, puis clique sur Rejoindre.</div>` : ''}
  <div class="login-card">
    <h3>Connexion / Inscription</h3>
    <form id="loginForm" class="stack">
      <div class="form-grid">
        <label>Pseudo <input name="name" required placeholder="Raph" autocomplete="username" /></label>
        <label>PIN (≥4 chiffres) <input name="pin" type="password" required minlength="4" placeholder="••••" autocomplete="current-password" /></label>
        <label>Pays <input name="country" placeholder="France, Israel…" /></label>
        <label>Drapeau <select name="flag">${FLAGS.map(f => `<option>${f}</option>`).join('')}</select></label>
      </div>
      <button class="btn-primary">Entrer ⚽</button>
      <p class="small muted">Nouveau ? Le PIN est créé automatiquement. Même pseudo + même PIN = reconnexion.</p>
    </form>
  </div>
</section>`;
  document.getElementById('loginForm').onsubmit = async e => {
    e.preventDefault();
    try {
      const body = serializeForm(e.currentTarget);
      body.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      const { user, token } = await api('/api/auth/login', { method: 'POST', body: JSON.stringify(body) });
      saveUser(user); saveToken(token);
      await refresh();
    } catch (err) { toast(err.message, 'error'); }
  };
}

// ─── Home ─────────────────────────────────────────────────────────────────────
function renderHome(leagues) {
  stopPoll();
  $app.innerHTML = `
<div class="grid">
  <section class="card col-7 hero-card">
    <div class="hero-badge">${esc(state.user.flag)} Connecté</div>
    <h2>${esc(state.user.name)}</h2>
    <p class="muted">Crée ou rejoins une ligue privée pour la Coupe du Monde 2026. Budget, enchères secrètes, terrain visuel, scoring réel.</p>
    <button id="logoutBtn" class="btn-ghost slim">Changer d'utilisateur</button>
  </section>
  <section class="card col-5 stack">
    <h3>Créer une ligue</h3>
    <form id="createLeague" class="stack">
      <label>Nom<input name="name" value="World Cup Battle" /></label>
      <div class="form-grid">
        <label>Budget<input name="budget" type="number" value="500" min="100" /></label>
        <label>Durée round (h)<input name="roundHours" type="number" value="24" min="1" /></label>
        <label>Transferts max<input name="transferLimit" type="number" value="6" min="0" max="30" /></label>
      </div>
      <button class="btn-primary">Créer</button>
    </form>
    <hr />
    <h3>Rejoindre</h3>
    <form id="joinLeague" class="stack">
      <label>Code invitation<input name="inviteCode" value="${esc(INITIAL_INVITE_CODE.toUpperCase())}" placeholder="AB12CD34" style="text-transform:uppercase" /></label>
      <button>Rejoindre</button>
    </form>
  </section>
  <section class="card col-12 stack">
    <h3>Mes ligues</h3>
    ${leagues.length ? `<div class="list">${leagues.map(l => `<div class="item between"><div><strong>${esc(l.name)}</strong><div class="small">Code <span class="code">${esc(l.inviteCode)}</span> · ${esc(l.status)}</div></div><button class="btn-primary slim open-league" data-id="${esc(l.id)}">Ouvrir</button></div>`).join('')}</div>` : `<div class="empty">Aucune ligue. Créé-en une ou rejoins celle d'un ami.</div>`}
  </section>
</div>`;
  document.getElementById('logoutBtn').onclick = () => { localStorage.clear(); state.user = null; state.token = ''; state.leagueId = ''; renderLogin(); };
  document.getElementById('createLeague').onsubmit = async e => {
    e.preventDefault();
    try { const { league } = await api('/api/leagues', { method: 'POST', body: JSON.stringify(serializeForm(e.currentTarget)) }); saveLeague(league.id); await refresh(); }
    catch (err) { toast(err.message, 'error'); }
  };
  document.getElementById('joinLeague').onsubmit = async e => {
    e.preventDefault();
    try { const { league } = await api('/api/leagues/join', { method: 'POST', body: JSON.stringify(serializeForm(e.currentTarget)) }); saveLeague(league.id); await refresh(); }
    catch (err) { toast(err.message, 'error'); }
  };
  document.querySelectorAll('.open-league').forEach(b => b.onclick = () => { saveLeague(b.dataset.id); refresh(); });
}

// ─── League shell ─────────────────────────────────────────────────────────────
function renderLeague() {
  const s = state.snapshot;
  if (!s) return renderHome([]);
  const l = s.league;
  const tabs = [
    ['overview','🏠 Accueil'], ['market','🛒 Marché'], ['bids','💰 Mes offres'],
    ['auction','⚡ Enchères'], ['team','⚽ Mon XI'], ['scores','🏆 Classement'], ['duels','⚔️ Duels'],
    ['transfers','🔄 Transferts'], ['chat','💬 Chat'], ['data','📡 Data']
  ];
  $app.innerHTML = `
<section class="card league-header">
  <div class="between">
    <div>
      <div class="row gap-8">
        <span class="badge ${l.status === 'lineup' ? 'badge-green' : l.status === 'auction' ? 'badge-amber' : ''}">${esc(l.status)}</span>
        <span class="badge">🔑 ${esc(l.inviteCode)}</span>
        <button id="copyInviteLink" class="btn-ghost slim" type="button">Partager la ligue</button>
        ${s.round && s.round.status === 'open' ? `<span class="badge badge-amber countdown" data-closes="${esc(s.round.closesAt)}">⏱ …</span>` : ''}
      </div>
      <h2 class="league-title">${esc(l.name)}</h2>
    </div>
    <button id="leaveLeague" class="btn-ghost slim">← Mes ligues</button>
  </div>
  <div class="tabs">${tabs.map(([id, label]) => `<button class="tab ${state.tab === id ? 'active' : ''}" data-tab="${id}">${label}</button>`).join('')}</div>
</section>
<div id="tabContent" style="margin-top:16px"></div>`;
  document.querySelectorAll('.tab').forEach(b => b.onclick = () => { state.tab = b.dataset.tab; renderLeague(); });
  document.getElementById('leaveLeague').onclick = () => { stopPoll(); if (state.sseConn) { state.sseConn.close(); state.sseConn = null; state.sseLeagueId = ''; } saveLeague(''); state.snapshot = null; refresh(); };
  const copyBtn = document.getElementById('copyInviteLink');
  if (copyBtn) copyBtn.onclick = () => copyText(inviteUrl(l.inviteCode));
  // SSE + poll
  connectSSE(state.leagueId);
  startPoll();
  // Render tab
  const renderers = { overview: renderOverview, market: renderMarket, bids: renderBids, auction: renderAuction, team: renderTeam, scores: renderScores, duels: renderDuels, transfers: renderTransfers, chat: renderChat, data: renderData };
  (renderers[state.tab] || renderOverview)();
  tickCountdowns();
}

function tabEl()  { return document.getElementById('tabContent'); }
function isAdmin(){ return state.snapshot.members.some(m => m.userId === state.user.id && m.role === 'admin'); }
function myMember(){ return state.snapshot.members.find(m => m.userId === state.user.id); }

function tickCountdowns() {
  document.querySelectorAll('.countdown[data-closes]').forEach(el => {
    el.textContent = `⏱ ${timeUntil(el.dataset.closes)}`;
  });
}

// ─── Overview ─────────────────────────────────────────────────────────────────
function renderOverview() {
  const s = state.snapshot, l = s.league;
  const me = myMember();
  tabEl().innerHTML = `
<div class="grid">
  <section class="card col-8 stack">
    <div class="kpi-row">
      <div class="kpi"><div class="kpi-val">${s.members.length}</div><div class="kpi-lbl">amis</div></div>
      <div class="kpi"><div class="kpi-val">${me?.budget?.remainingBudget ?? l.budget}</div><div class="kpi-lbl">crédits restants</div></div>
      <div class="kpi"><div class="kpi-val">${s.myRoster.length}<span class="kpi-sub">/${l.rosterSize}</span></div><div class="kpi-lbl">joueurs</div></div>
      <div class="kpi"><div class="kpi-val">${state.data?.counts?.players || 0}</div><div class="kpi-lbl">joueurs importés</div></div>
    </div>
    <h3>Membres</h3>
    <div class="list">${s.members.map(m => `
      <div class="item between">
        <div class="row gap-8">
          <span style="font-size:22px">${esc(m.user.flag)}</span>
          <div><strong>${esc(m.user.name)}</strong><div class="small muted">${esc(m.user.country || '')} · ${m.role === 'admin' ? '👑 admin' : 'membre'}</div></div>
        </div>
        <div class="row gap-8">
          <span class="badge">${m.rosterCount}/${l.rosterSize} 👥</span>
          <span class="badge badge-blue">${m.budget.remainingBudget} 💰</span><span class="badge">${m.transfersLeft ?? 0} 🔄</span>
        </div>
      </div>`).join('')}
    </div>
  </section>
  <section class="card col-4 stack">
    <h3>Enchères</h3>
    ${s.session ? `
      <span class="badge ${s.session.status === 'completed' ? 'badge-green' : 'badge-amber'}">${esc(s.session.status)}</span>
      ${s.round ? `<div class="item stack"><strong>Round ${s.round.number}</strong><div class="small muted">Statut : ${esc(s.round.status)}</div>${s.round.status === 'open' ? `<div class="countdown-big badge badge-amber" data-closes="${esc(s.round.closesAt)}">…</div>` : `<div class="small">Clôturé ${fmtDate(s.round.closesAt)}</div>`}</div>` : `<div class="notice">Aucun round actif.</div>`}
    ` : `<div class="empty">Enchères non démarrées.</div>`}
    ${isAdmin() && !s.session ? `<button id="startAuction" class="btn-primary">🚀 Lancer les enchères</button>` : ''}
    ${isAdmin() && s.session && (!s.round || s.round.status !== 'open') && s.session.status === 'open' ? `<button id="nextRound" class="btn-primary">▶ Round suivant</button>` : ''}
    <hr />
    <h3>Classement rapide</h3>
    ${s.standings.slice(0, 5).map((r, i) => `
      <div class="item between" style="padding:8px 10px">
        <div class="row gap-8"><span class="rank-badge">${i + 1}</span><span>${esc(r.user.flag)} ${esc(r.user.name)}</span></div>
        <strong>${r.points} pts</strong>
      </div>`).join('')}
  </section>
</div>`;
  const start = document.getElementById('startAuction');
  if (start) start.onclick = action(() => api(`/api/leagues/${l.id}/auction/start`, { method: 'POST', body: '{}' }), '🚀 Enchères lancées !');
  const next = document.getElementById('nextRound');
  if (next) next.onclick = action(() => api(`/api/leagues/${l.id}/auction/next-round`, { method: 'POST', body: '{}' }), '▶ Round ouvert !');
  // Lineup deadline warning
  if (l.status === 'lineup' && !s.lineup) {
    const nextFix = state.fixtures.filter(f => f.statusShort === 'NS').sort((a, b) => new Date(a.date) - new Date(b.date))[0];
    if (nextFix) toast(`⚠ Compose ton XI avant le ${fmtDate(nextFix.date)} !`, 'info');
  }
  tickCountdowns();
}

// ─── Market ───────────────────────────────────────────────────────────────────
function renderMarket() {
  const plan = state.snapshot.marketPlan || {};
  tabEl().innerHTML = `
<div class="grid">
  <section class="card col-4 stack">
    <div class="between"><h3>Mercato</h3><span class="badge badge-blue">${plan.maxBidSafe ?? '?'} max safe</span></div>
    <div class="kpi-row">
      <div class="kpi"><div class="kpi-val">${plan.budget ?? '?'}</div><div class="kpi-lbl">budget</div></div>
      <div class="kpi"><div class="kpi-val">${plan.committed ?? 0}</div><div class="kpi-lbl">offres engagées</div></div>
      <div class="kpi"><div class="kpi-val">${plan.placesRemaining ?? '?'}</div><div class="kpi-lbl">places restantes</div></div>
    </div>
    <div class="notice">
      <strong>Assistant mercato</strong><br>
      Garde au moins <span class="code">${plan.minimumReserve ?? 0}</span> crédit(s) pour finir ton effectif.<br>
      Besoins : GK ${plan.missing?.G ?? 0} · DEF ${plan.missing?.D ?? 0} · MID ${plan.missing?.M ?? 0} · ATT ${plan.missing?.F ?? 0}
    </div>
    ${(plan.warnings||[]).length ? `<div class="notice notice-warn">${plan.warnings.map(esc).join('<br>')}</div>` : ''}
    <div class="notice">Les cotes sont des <strong>indicateurs de jeu</strong>, pas des valeurs officielles. Le vrai prix est celui payé aux enchères.</div>
  </section>
  <section class="card col-8 stack">
    <div class="between"><h3>Marché des joueurs</h3><span class="small muted">Cotes indicatives · enchères secrètes</span></div>
    <form id="playerFilter" class="form-grid">
      <input name="search" placeholder="🔍 Joueur, équipe, pays…" />
      <select name="position">
        <option value="">Tous les postes</option><option value="G">🥅 Gardien</option><option value="D">🛡 Défenseur</option><option value="M">⚡ Milieu</option><option value="F">⚽ Attaquant</option>
      </select>
      <select name="ratingMin"><option value="">Toute cote</option><option value="85">85+ stars</option><option value="75">75+ premium</option><option value="65">65+ solides</option></select>
      <select name="risk"><option value="">Tous risques</option><option value="low">Risque faible</option><option value="medium">Risque moyen</option><option value="high">Risque élevé</option></select>
      <label class="checkbox-line"><input type="checkbox" name="shortlisted" value="true" /> Ma shortlist</label>
    </form>
    <div id="playersList" class="list"><div class="empty">Chargement…</div></div>
  </section>
</div>`;
  document.getElementById('playerFilter').oninput = debounce(loadPlayers, 220);
  loadPlayers();
}

async function loadPlayers() {
  const f    = document.getElementById('playerFilter');
  const data = f ? serializeForm(f) : {};
  const p    = new URLSearchParams({ leagueId: state.leagueId, available: 'false', search: data.search || '', position: data.position || '', ratingMin: data.ratingMin || '', risk: data.risk || '' });
  if (data.shortlisted) p.set('shortlisted', 'true');
  try {
    const res   = await api(`/api/players?${p}`);
    state.players = res.players;
    renderPlayersList(res.players);
  } catch (e) { const el = document.getElementById('playersList'); if (el) el.innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
}

function renderPlayersList(players) {
  const s = state.snapshot;
  const openRound = s.round && s.round.status === 'open';
  const plan = s.marketPlan || {};
  const el = document.getElementById('playersList');
  if (!el) return;
  if (!players.length) { el.innerHTML = `<div class="empty">Aucun joueur. Importe les squads ou colle un CSV dans Data.</div>`; return; }
  el.innerHTML = players.map(p => `
<div class="player-card ${p.owned ? 'player-owned' : ''}">
  <div class="player-photo-wrap">
    ${p.photo ? `<img class="player-photo" src="${esc(p.photo)}" alt="" loading="lazy" />` : `<div class="player-photo-placeholder" style="background:${POS_COL[p.position] || '#888'}">${POS[p.position] || '?'}</div>`}
  </div>
  <div class="player-info">
    <div class="row gap-8">
      <div class="player-name">${esc(p.name)}</div>
      <span class="rating-pill ${ratingClass(p.fantasyRating)}">${p.fantasyRating || '—'}</span>
      <button class="btn-ghost slim shortlistBtn ${p.shortlisted ? 'is-on' : ''}" data-player="${esc(p.id)}" type="button">${p.shortlisted ? '★' : '☆'}</button>
    </div>
    <div class="player-meta">
      <span class="pos-badge" style="background:${POS_COL[p.position] || '#888'}">${POS[p.position] || p.position}</span>
      ${esc(p.teamName || p.teamCountry || '—')}
      <span class="badge">💰 ${fmtPrice(p)}</span>
      <span class="badge ${p.marketRisk === 'low' ? 'badge-green' : p.marketRisk === 'high' ? 'badge-red' : 'badge-amber'}">Risque ${riskLabel(p.marketRisk)}</span>
      ${p.injured ? '<span class="badge badge-red" style="font-size:11px">🚑</span>' : ''}
    </div>
    <div class="player-stats-row">
      ${(p.marketTags||[]).map(t => `<span class="stat-chip">${esc(t)}</span>`).join('')}
      ${p.stats?.goals   > 0 ? `<span class="stat-chip">⚽ ${p.stats.goals}</span>` : ''}
      ${p.stats?.assists > 0 ? `<span class="stat-chip">🅰 ${p.stats.assists}</span>` : ''}
      ${p.stats?.avgRating ? `<span class="stat-chip rating-chip">Note ${p.stats.avgRating}</span>` : ''}
    </div>
  </div>
  <div class="player-action">
    ${p.owned ? `<span class="badge badge-red">Pris</span>` : `<span class="badge badge-green">Libre</span>`}
    ${openRound && !p.owned ? `<form class="bidForm row gap-8" data-player="${esc(p.id)}"><input name="amount" type="number" min="1" max="${esc(plan.maxBidSafe || 9999)}" placeholder="crédits" class="bid-input" /><button class="btn-primary slim">Offrir</button></form>` : ''}
  </div>
</div>`).join('');
  document.querySelectorAll('.shortlistBtn').forEach(btn => btn.onclick = async () => {
    try {
      if (btn.classList.contains('is-on')) await api(`/api/leagues/${state.leagueId}/shortlist/${btn.dataset.player}`, { method:'DELETE', body:'{}' });
      else await api(`/api/leagues/${state.leagueId}/shortlist`, { method:'POST', body: JSON.stringify({ playerId: btn.dataset.player }) });
      await loadPlayers();
    } catch (err) { toast(err.message, 'error'); }
  });
  document.querySelectorAll('.bidForm').forEach(form => form.onsubmit = async e => {
    e.preventDefault();
    const body = { playerId: form.dataset.player, amount: Number(new FormData(form).get('amount')) };
    try { await api(`/api/leagues/${state.leagueId}/bids`, { method: 'POST', body: JSON.stringify(body) }); toast('💰 Offre enregistrée !', 'success'); await refresh(); state.tab = 'market'; renderLeague(); }
    catch (err) { toast(err.message, 'error'); }
  });
}

// ─── Bids ─────────────────────────────────────────────────────────────────────
function renderBids() {
  const bids = state.snapshot.myBids || [];
  const me = myMember();
  tabEl().innerHTML = `
<section class="card stack">
  <div class="between"><h3>Mes offres actives</h3><span class="badge badge-amber">${bids.length} offre(s)</span></div>
  <div class="kpi-row" style="margin-bottom:8px">
    <div class="kpi"><div class="kpi-val">${me?.budget?.remainingBudget ?? '?'}</div><div class="kpi-lbl">crédits restants</div></div>
    <div class="kpi"><div class="kpi-val">${bids.reduce((a, b) => a + (b.amount || 0), 0)}</div><div class="kpi-lbl">engagés</div></div>
  </div>
  ${bids.length ? `<div class="list">${bids.map(b => `
    <div class="item between">
      <div class="row gap-8">
        ${b.player?.photo ? `<img class="player-photo-sm" src="${esc(b.player.photo)}" alt="" />` : `<div class="player-photo-sm-ph" style="background:${POS_COL[b.player?.position]||'#888'}">${POS[b.player?.position]||'?'}</div>`}
        <div><strong>${esc(b.player?.name || 'Joueur')}</strong><div class="small muted">${POS_LONG[b.player?.position]||''} · ${esc(b.player?.teamName || '')}</div></div>
      </div>
      <div class="row gap-8">
        <span class="badge badge-amber">${b.amount} 💰</span>
        <button class="btn-danger slim cancelBid" data-bid="${esc(b.id)}">✕</button>
      </div>
    </div>`).join('')}</div>` : `<div class="empty">Aucune offre active. Va dans Marché pour enchérir.</div>`}
</section>`;
  document.querySelectorAll('.cancelBid').forEach(btn => btn.onclick = action(() => api(`/api/leagues/${state.leagueId}/bids/${btn.dataset.bid}`, { method: 'DELETE', body: '{}' }), '✓ Offre annulée'));
}

// ─── Auction ──────────────────────────────────────────────────────────────────
function renderAuction() {
  const s = state.snapshot;
  tabEl().innerHTML = `
<div class="grid">
  <section class="card col-5 stack">
    <h3>Contrôle admin</h3>
    ${s.round ? `
      <div class="item stack">
        <strong>Round ${s.round.number}</strong>
        <div class="small muted">Statut : ${esc(s.round.status)}</div>
        ${s.round.status === 'open' ? `<div class="countdown-big badge badge-amber" data-closes="${esc(s.round.closesAt)}">…</div>` : `<div class="small">Clôturé ${fmtDate(s.round.closedAt)}</div>`}
      </div>` : `<div class="notice">Aucun round actif.</div>`}
    ${isAdmin() && s.round?.status === 'open' ? `<button id="closeRound" class="btn-warn">🔒 Fermer et attribuer le round</button>` : ''}
    ${isAdmin() && s.session?.status === 'open' && (!s.round || s.round.status !== 'open') ? `<button id="nextRound2" class="btn-primary">▶ Ouvrir round suivant</button><button id="autoCompleteAuction" class="btn-ghost">🤖 Compléter effectifs incomplets</button>` : ''}
    <div class="notice">Les offres sont secrètes. Le serveur attribue à la clôture au meilleur enchérisseur valide.</div>
  </section>
  <section class="card col-7 stack">
    <h3>Résultats du round</h3>
    ${s.lastResults?.length ? `
      <table class="table">
        <thead><tr><th>Joueur</th><th>Gagnant</th><th>Prix</th><th>Statut</th></tr></thead>
        <tbody>${renderResultsRows(s.lastResults)}</tbody>
      </table>` : `<div class="empty">Aucun résultat pour ce round.</div>`}
  </section>
</div>`;
  const close = document.getElementById('closeRound');
  if (close) close.onclick = action(() => api(`/api/leagues/${state.leagueId}/auction/close-round`, { method: 'POST', body: '{}' }), '✅ Round clôturé');
  const next  = document.getElementById('nextRound2');
  if (next)  next.onclick  = action(() => api(`/api/leagues/${state.leagueId}/auction/next-round`, { method: 'POST', body: '{}' }), '▶ Round ouvert');
  const auto = document.getElementById('autoCompleteAuction');
  if (auto) auto.onclick = action(() => api(`/api/leagues/${state.leagueId}/auction/autocomplete`, { method:'POST', body:'{}' }), '🤖 Effectifs complétés');
  tickCountdowns();
}

function renderResultsRows(results) {
  const s = state.snapshot;
  const pm = new Map(state.players.map(p => [p.id, p]));
  const name = uid => s.members.find(m => m.userId === uid)?.user?.name || '—';
  return results.slice().reverse().map(r => {
    const p = pm.get(r.playerId) || {};
    return `<tr><td><strong>${esc(p.name || r.playerId)}</strong><div class="small muted">${esc(p.teamName || '')}</div></td><td>${esc(name(r.winnerUserId))}</td><td>${r.amount || '—'}</td><td><span class="badge ${r.status === 'awarded' ? 'badge-green' : 'badge-red'}">${esc(r.status)}</span></td></tr>`;
  }).join('');
}

// ─── Visual Football Pitch ────────────────────────────────────────────────────
function renderTeam() {
  const s       = state.snapshot;
  const roster  = s.myRoster.map(o => o.player).filter(Boolean);
  const lineup  = s.lineup || { starterPlayerIds: [], benchPlayerIds: [], captainPlayerId: '' };

  // Local mutable state for the pitch editor
  const pitchState = {
    formation: FORMATIONS.find(f => {
      const [d, m, fw] = (lineup.formation || '4-3-3').split('-').map(Number);
      return f.D === d && f.M === m && f.F === fw;
    }) || FORMATIONS[0],
    starters:  new Set(lineup.starterPlayerIds),
    bench:     new Set(lineup.benchPlayerIds),
    captain:   lineup.captainPlayerId || '',
  };

  function getZonePlayers(pos) {
    return [...pitchState.starters].map(id => roster.find(p => p.id === id)).filter(p => p?.position === pos);
  }
  function getAvailableForPos(pos) {
    return roster.filter(p => p.position === pos && !pitchState.starters.has(p.id));
  }

  function renderPitch() {
    const zones = [
      { pos: 'F', label: 'Attaquants',  count: pitchState.formation.F },
      { pos: 'M', label: 'Milieux',     count: pitchState.formation.M },
      { pos: 'D', label: 'Défenseurs',  count: pitchState.formation.D },
      { pos: 'G', label: 'Gardien',     count: 1 },
    ];
    return zones.map(z => {
      const selected = getZonePlayers(z.pos);
      const slots    = Array.from({ length: z.count }, (_, i) => selected[i] || null);
      return `
<div class="pitch-zone">
  <div class="pitch-zone-label">${z.label}</div>
  <div class="pitch-players">
    ${slots.map(p => p ? `
      <div class="pitch-player ${pitchState.captain === p.id ? 'is-captain' : ''}" data-pid="${esc(p.id)}" data-pos="${z.pos}">
        ${p.photo ? `<img src="${esc(p.photo)}" class="pp-photo" alt="" />` : `<div class="pp-photo-ph" style="background:${POS_COL[p.position]}">${POS[p.position]}</div>`}
        <div class="pp-name">${esc(p.name.split(' ').pop())}</div>
        ${pitchState.captain === p.id ? '<div class="pp-captain">C</div>' : ''}
        <button class="pp-remove" data-pid="${esc(p.id)}">×</button>
      </div>` : `
      <div class="pitch-slot-empty" data-pos="${z.pos}">
        <span>+</span>
        <div class="slot-picker" data-pos="${z.pos}">
          ${getAvailableForPos(z.pos).map(ap => `<div class="slot-option" data-pid="${esc(ap.id)}" data-pos="${z.pos}">${esc(ap.name.split(' ').pop())}</div>`).join('') || '<div class="slot-no-option">Aucun joueur disponible</div>'}
        </div>
      </div>`).join('')}
  </div>
</div>`;
    }).join('');
  }

  function renderBenchRow() {
    const benchRoster = roster.filter(p => !pitchState.starters.has(p.id));
    if (!benchRoster.length) return '';
    return `
<div class="bench-row">
  <div class="bench-label">Remplaçants</div>
  <div class="bench-players">
    ${benchRoster.map(p => `
      <div class="bench-player" title="${esc(p.name)}">
        ${p.photo ? `<img src="${esc(p.photo)}" class="pp-photo-sm" alt="" />` : `<div class="pp-photo-ph-sm" style="background:${POS_COL[p.position]}">${POS[p.position]}</div>`}
        <div class="pp-name-sm">${esc(p.name.split(' ').pop())}</div>
      </div>`).join('')}
  </div>
</div>`;
  }

  function renderCaptainPicker() {
    const starterList = [...pitchState.starters].map(id => roster.find(p => p.id === id)).filter(Boolean);
    if (!starterList.length) return '';
    return `
<div class="captain-picker">
  <label>Capitaine (×2 points) :</label>
  <select id="captainSelect">
    <option value="">— Choisir —</option>
    ${starterList.map(p => `<option value="${esc(p.id)}" ${pitchState.captain === p.id ? 'selected' : ''}>${esc(p.name)} (${POS[p.position]})</option>`).join('')}
  </select>
</div>`;
  }

  function draw() {
    const canSave = pitchState.starters.size === 11 && pitchState.captain;
    tabEl().innerHTML = `
<section class="card stack">
  <div class="between"><h3>Mon XI</h3><span class="badge ${s.lineup ? 'badge-green' : ''}">${s.lineup ? `✓ ${esc(s.lineup.formation)}` : 'Non composé'}</span></div>
  <div class="formation-bar">
    ${FORMATIONS.map(f => `<button class="formation-btn ${pitchState.formation.name === f.name ? 'active' : ''}" data-fname="${f.name}">${f.name}</button>`).join('')}
  </div>
  <div class="pitch-container">
    <div class="pitch">
      <div class="pitch-lines"></div>
      <div class="pitch-content">${renderPitch()}</div>
    </div>
    ${renderBenchRow()}
  </div>
  ${roster.length >= 11 ? `
    ${renderCaptainPicker()}
    <button id="saveXI" class="btn-primary" ${canSave ? '' : 'disabled'}>
      ${canSave ? '💾 Sauvegarder mon XI' : `⚠ Il faut 11 titulaires${!pitchState.captain ? ' + un capitaine' : ''}`}
    </button>
  ` : `<div class="notice">Il te faut au moins 11 joueurs dans ton effectif pour composer ton XI.</div>`}
</section>`;

    // Formation change
    document.querySelectorAll('.formation-btn').forEach(b => b.onclick = () => {
      pitchState.formation = FORMATIONS.find(f => f.name === b.dataset.fname) || FORMATIONS[0];
      // Remove starters that no longer fit formation
      const keeps = { G: 1, D: pitchState.formation.D, M: pitchState.formation.M, F: pitchState.formation.F };
      const newStarters = new Set();
      const counts = { G:0, D:0, M:0, F:0 };
      for (const id of pitchState.starters) {
        const p = roster.find(pl => pl.id === id);
        if (p && counts[p.position] < keeps[p.position]) { newStarters.add(id); counts[p.position]++; }
      }
      pitchState.starters = newStarters;
      draw();
    });

    // Slot click → toggle picker (works on mobile and desktop)
    document.querySelectorAll('.pitch-slot-empty').forEach(slot => {
      slot.onclick = e => {
        e.stopPropagation();
        const wasOpen = slot.classList.contains('picker-open');
        document.querySelectorAll('.pitch-slot-empty').forEach(s => s.classList.remove('picker-open'));
        if (!wasOpen) slot.classList.add('picker-open');
      };
    });

    // Add player to slot
    document.querySelectorAll('.slot-option').forEach(opt => {
      opt.onclick = e => {
        e.stopPropagation();
        const pid = opt.dataset.pid;
        const pos = opt.dataset.pos;
        const maxInPos = pos === 'G' ? 1 : pitchState.formation[pos];
        const curInPos = [...pitchState.starters].filter(id => roster.find(p => p.id === id)?.position === pos).length;
        if (curInPos >= maxInPos) { toast(`Formation complète pour ${POS_LONG[pos]}`, 'error'); return; }
        if (pitchState.starters.size >= 11) { toast('11 titulaires déjà sélectionnés', 'error'); return; }
        pitchState.starters.add(pid);
        draw();
      };
    });

    // Close picker on outside tap/click
    document.addEventListener('click', () => {
      document.querySelectorAll('.pitch-slot-empty').forEach(s => s.classList.remove('picker-open'));
    }, { once: true });

    // Remove player from pitch
    document.querySelectorAll('.pp-remove').forEach(btn => btn.onclick = e => {
      e.stopPropagation();
      const pid = btn.dataset.pid;
      pitchState.starters.delete(pid);
      if (pitchState.captain === pid) pitchState.captain = '';
      draw();
    });

    // Captain picker
    const capSel = document.getElementById('captainSelect');
    if (capSel) capSel.onchange = () => { pitchState.captain = capSel.value; draw(); };

    // Save
    const saveBtn = document.getElementById('saveXI');
    if (saveBtn && !saveBtn.disabled) saveBtn.onclick = async () => {
      const bench = roster.filter(p => !pitchState.starters.has(p.id)).map(p => p.id);
      const body = { starterPlayerIds: [...pitchState.starters], benchPlayerIds: bench, captainPlayerId: pitchState.captain };
      try { await api(`/api/leagues/${state.leagueId}/lineup`, { method:'POST', body: JSON.stringify(body) }); toast('✅ XI sauvegardé !', 'success'); await refresh(); state.tab = 'team'; renderLeague(); }
      catch (err) { toast(err.message, 'error'); }
    };
  }

  draw();
}

// ─── Scores ───────────────────────────────────────────────────────────────────
function renderScores() {
  const s = state.snapshot;
  // Collect all round keys
  const allRounds = [...new Set(s.standings.flatMap(r => Object.keys(r.pointsByRound || {})))].sort();
  tabEl().innerHTML = `
<div class="grid">
  <section class="card col-12 stack">
    <div class="between">
      <h3>🏆 Classement général</h3>
      ${isAdmin() ? `<button id="recalcScores" class="btn-primary slim">🔄 Recalculer scores</button>` : ''}
    </div>
    <div style="overflow-x:auto">
    <table class="table">
      <thead><tr>
        <th>#</th><th>Joueur</th><th>Total</th>
        ${allRounds.slice(-5).map(r => `<th class="small muted" style="white-space:nowrap">${esc(r.replace('Regular Season - ', 'J').replace('Group Stage - ', 'G'))}</th>`).join('')}
        <th>Effectif</th><th>Budget</th>
      </tr></thead>
      <tbody>${s.standings.map((r, i) => `
        <tr ${r.userId === state.user.id ? 'class="my-row"' : ''}>
          <td><span class="rank-badge">${i + 1}</span></td>
          <td>${esc(r.user.flag)} <strong>${esc(r.user.name)}</strong></td>
          <td><strong style="font-size:18px">${r.points}</strong></td>
          ${allRounds.slice(-5).map(round => `<td class="small">${r.pointsByRound?.[round] ?? '—'}</td>`).join('')}
          <td>${r.rosterCount}</td><td>${r.budget}</td>
        </tr>`).join('')}
      </tbody>
    </table>
    </div>
  </section>
  <section class="card col-12 stack">
    <h3>Prochains matchs</h3>
    <div id="fixturesBox" class="list"><div class="small muted">Chargement…</div></div>
  </section>
</div>`;
  const recalc = document.getElementById('recalcScores');
  if (recalc) recalc.onclick = action(() => api(`/api/leagues/${state.leagueId}/scores/recalculate`, { method:'POST', body:'{}' }), '📊 Scores recalculés');
  loadFixtures();
}

async function loadFixtures() {
  try {
    const { fixtures } = await api('/api/fixtures');
    state.fixtures = fixtures;
    const box = document.getElementById('fixturesBox');
    if (!box) return;
    if (!fixtures.length) { box.innerHTML = `<div class="empty">Aucun match importé.</div>`; return; }
    const live = fixtures.filter(f => ['1H','HT','2H','ET','BT','P','LIVE'].includes(f.statusShort));
    const upcoming = fixtures.filter(f => f.statusShort === 'NS').slice(0, 5);
    const done = fixtures.filter(f => ['FT','AET','PEN'].includes(f.statusShort)).slice(-5);
    const shown = [...live, ...upcoming, ...done].slice(0, 12);
    box.innerHTML = shown.map(f => `
<div class="item fixture-item">
  <div class="fixture-teams">
    <strong>${esc(f.homeTeamName)}</strong>
    <span class="fixture-score ${['FT','AET','PEN'].includes(f.statusShort)?'':'fixture-upcoming'}">${['FT','AET','PEN'].includes(f.statusShort) ? `${f.homeGoals ?? '?'} - ${f.awayGoals ?? '?'}` : fmtTime(f.date)}</span>
    <strong>${esc(f.awayTeamName)}</strong>
  </div>
  <div class="row gap-8" style="justify-content:space-between;margin-top:4px">
    <span class="small muted">${esc(f.round || '')}</span>
    <span class="badge ${['FT','AET','PEN'].includes(f.statusShort)?'badge-green':['1H','HT','2H','ET','BT','P','LIVE'].includes(f.statusShort)?'badge-amber':''}" style="font-size:11px">${esc(f.statusShort || 'NS')}</span>
    ${['FT','AET','PEN'].includes(f.statusShort) ? `<span class="small muted">Stats via sync fin de journée</span>` : ''}
  </div>
</div>`).join('');
  } catch (e) { const box = document.getElementById('fixturesBox'); if (box) box.innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
}


// ─── Duels head-to-head ─────────────────────────────────────────────────────
function renderDuels() {
  const h = state.snapshot.headToHead || { standings: [], fixtures: [] };
  const recent = (h.fixtures || []).filter(f => f.played).slice(-8).reverse();
  const upcoming = (h.fixtures || []).filter(f => !f.played).slice(0, 8);
  tabEl().innerHTML = `
<div class="grid">
  <section class="card col-6 stack">
    <h3>⚔️ Classement championnat</h3>
    <div class="notice">Format inspiré des duels entre amis : victoire 3 pts, nul 1 pt, défaite 0. Les scores viennent des points fantasy par journée/tour.</div>
    <table class="table"><thead><tr><th>#</th><th>Joueur</th><th>Pts</th><th>J</th><th>V</th><th>N</th><th>D</th><th>Diff</th></tr></thead>
    <tbody>${h.standings.map((r,i)=>`<tr ${r.userId===state.user.id?'class="my-row"':''}><td>${i+1}</td><td>${esc(r.user?.flag||'')} <strong>${esc(r.user?.name||'')}</strong></td><td><strong>${r.leaguePoints}</strong></td><td>${r.played}</td><td>${r.wins}</td><td>${r.draws}</td><td>${r.losses}</td><td>${r.gf-r.ga}</td></tr>`).join('')}</tbody></table>
  </section>
  <section class="card col-6 stack">
    <h3>Prochains duels</h3>
    ${upcoming.length ? upcoming.map(f=>`<div class="item between"><div>${esc(f.homeUser?.flag||'')} <strong>${esc(f.homeUser?.name||'')}</strong></div><span class="badge">${esc(f.round)}</span><div><strong>${esc(f.awayUser?.name||'')}</strong> ${esc(f.awayUser?.flag||'')}</div></div>`).join('') : `<div class="empty">Aucun duel à venir.</div>`}
    <h3>Derniers résultats</h3>
    ${recent.length ? recent.map(f=>`<div class="item between"><div>${esc(f.homeUser?.flag||'')} ${esc(f.homeUser?.name||'')}</div><strong>${f.homePoints} - ${f.awayPoints}</strong><div>${esc(f.awayUser?.name||'')} ${esc(f.awayUser?.flag||'')}</div></div>`).join('') : `<div class="empty">Les duels apparaîtront après le premier recalcul de scores.</div>`}
  </section>
</div>`;
}

// ─── Transfers ────────────────────────────────────────────────────────────────
function renderTransfers() {
  const s = state.snapshot, l = s.league;
  tabEl().innerHTML = `
<section class="card stack">
  <h3>Transferts</h3>
  ${l.status !== 'lineup' ? `<div class="notice">Les transferts sont disponibles uniquement après les enchères.</div>` : `
  <div class="notice">Échange un joueur de ton effectif contre un joueur libre, au même poste. Quota restant : <strong>${myMember()?.transfersLeft ?? 0}</strong> transfert(s).</div>
  <div class="form-grid" id="transferForm">
    <div>
      <label>Joueur à transférer (ton effectif)</label>
      <select id="outPlayer">
        <option value="">— Sélectionner —</option>
        ${s.myRoster.map(o => `<option value="${esc(o.playerId)}">${esc(o.player?.name || o.playerId)} (${POS[o.player?.position]||'?'})</option>`).join('')}
      </select>
    </div>
    <div>
      <label>Joueur entrant (libre)</label>
      <select id="inPlayer"><option value="">— Sélectionner le joueur sortant d'abord —</option></select>
    </div>
  </div>
  <button id="doTransfer" class="btn-primary" disabled>🔄 Confirmer le transfert</button>
  `}
</section>`;

  const outSel = document.getElementById('outPlayer');
  const inSel  = document.getElementById('inPlayer');
  const doBtn  = document.getElementById('doTransfer');
  if (!outSel) return;

  outSel.onchange = async () => {
    inSel.innerHTML = '<option value="">Chargement…</option>';
    doBtn.disabled = true;
    const outId = outSel.value;
    if (!outId) return;
    const outPlayer = s.myRoster.find(o => o.playerId === outId)?.player;
    if (!outPlayer) return;
    try {
      const { players } = await api(`/api/players?leagueId=${state.leagueId}&available=true&position=${outPlayer.position}`);
      inSel.innerHTML = `<option value="">— ${players.length} joueur(s) disponible(s) —</option>` + players.map(p => `<option value="${esc(p.id)}">${esc(p.name)} (${esc(p.teamName)})</option>`).join('');
      inSel.onchange = () => { doBtn.disabled = !(outSel.value && inSel.value); };
    } catch (e) { inSel.innerHTML = `<option>${esc(e.message)}</option>`; }
  };

  if (doBtn) doBtn.onclick = action(async () => {
    const body = { outPlayerId: outSel.value, inPlayerId: inSel.value };
    await api(`/api/leagues/${state.leagueId}/transfers`, { method:'POST', body: JSON.stringify(body) });
  }, '✅ Transfert effectué');
}

// ─── Chat ─────────────────────────────────────────────────────────────────────
function renderChat() {
  tabEl().innerHTML = `
<section class="card stack">
  <h3>Chat de ligue 💬</h3>
  <div id="chatBox" class="chat-box">${renderMessages()}</div>
  <form id="chatForm" class="row gap-8">
    <input name="text" placeholder="Message (chambrage autorisé 😄)" style="flex:1" autocomplete="off" />
    <button class="btn-primary slim">Envoyer</button>
  </form>
</section>`;
  const box = document.getElementById('chatBox');
  box.scrollTop = box.scrollHeight;
  document.getElementById('chatForm').onsubmit = async e => {
    e.preventDefault();
    const text = new FormData(e.currentTarget).get('text');
    if (!text.trim()) return;
    try { await api(`/api/leagues/${state.leagueId}/chat`, { method:'POST', body: JSON.stringify({ text }) }); e.currentTarget.reset(); await refresh(); state.tab = 'chat'; renderLeague(); }
    catch (err) { toast(err.message, 'error'); }
  };
}

function renderMessages() {
  if (!state.chat.length) return `<div class="empty">Aucun message. Soyez les premiers !</div>`;
  return state.chat.map(m => `
<div class="message ${m.type === 'system' ? 'msg-system' : ''}">
  ${m.user ? `<div class="msg-author">${esc(m.user.flag)} ${esc(m.user.name)}</div>` : `<div class="msg-author">⚙ Système</div>`}
  <div class="msg-text">${esc(m.text)}</div>
  <div class="msg-time">${fmtDate(m.createdAt)}</div>
</div>`).join('');
}

// ─── Data ─────────────────────────────────────────────────────────────────────
function renderData() {
  const d = state.data;
  tabEl().innerHTML = `
<div class="grid">
  <section class="card col-5 stack">
    <h3>Données réelles</h3>
    <div class="kpi-row">
      <div class="kpi"><div class="kpi-val">${d?.counts?.teams   || 0}</div><div class="kpi-lbl">équipes</div></div>
      <div class="kpi"><div class="kpi-val">${d?.counts?.players || 0}</div><div class="kpi-lbl">joueurs</div></div>
      <div class="kpi"><div class="kpi-val">${d?.counts?.fixtures|| 0}</div><div class="kpi-lbl">matchs</div></div>
      <div class="kpi"><div class="kpi-val">${d?.counts?.apiLinkedFixtures || 0}</div><div class="kpi-lbl">matchs liés API</div></div>
    </div>
    <div class="notice">
      <strong>API-Football :</strong> ${d?.config?.af ? '✓ configurée' : '✗ manquante'}<br/>
      <strong>football-data.org :</strong> ${d?.config?.fd ? '✓ configurée' : '○ non configurée (optionnelle)'}<br/>
      Ligue ${esc(d?.config?.afLeague)} · Saison ${esc(d?.config?.season)}
    </div>
    <div class="notice notice-warn">
      <strong>Mode API :</strong> fin de journée uniquement.<br/>
      Pas de live automatique. L'app récupère les résultats/stats une fois que les matchs du jour sont terminés.<br/>
      Requêtes API-Football aujourd'hui : <strong>${d?.apiUsage?.used ?? 0}/${d?.apiUsage?.safeLimit ?? '?'}</strong> utilisées · ${d?.apiUsage?.remainingSafe ?? 0} de réserve.
    </div>
    ${isAdmin() ? `
      <button id="syncDay" class="btn-primary">🌙 Synchroniser résultats de fin de journée</button>
      <div class="form-grid">
        <input id="syncDayDate" type="date" value="${esc(d?.dailyResultSyncs?.[0]?.day || '')}" />
        <button id="syncDayForce" class="btn-ghost slim">Forcer la journée choisie</button>
      </div>
      <hr/>
      <button id="seedWC" class="btn-primary slim">🏟️ Initialiser calendrier 2026 local · 0 requête API</button>
      <button id="syncAF"  class="btn-ghost slim">🔗 Lier calendrier à API-Football · 1 requête</button>
      <button id="syncFD"  class="${d?.config?.fd ? 'btn-ghost' : 'btn-ghost'} slim">📥 Importer calendrier (football-data)</button>
      <button id="syncSq"  class="btn-ghost slim">👥 Importer effectifs via API-Football · à faire une seule fois</button>
      <div class="notice">
        <strong>Import CSV effectifs</strong><br/>
        Format minimum : <span class="code">team,country_code,player_name,position</span>. Positions acceptées : GK/DEF/MID/FWD.
      </div>
      <textarea id="playersCsv" rows="7" placeholder="team,country_code,player_name,position,shirt_number,club,status&#10;France,FRA,Kylian Mbappé,FWD,10,Real Madrid,provisional"></textarea>
      <button id="importPlayersCsv" class="btn-ghost slim">📋 Importer effectifs CSV collés</button>
    ` : `<div class="empty">Seul l'admin importe les données.</div>`}
  </section>
  <section class="card col-7 stack">
    <h3>Résultats de fin de journée</h3>
    ${d?.dailyResultSyncs?.length ? `<div class="list">${d.dailyResultSyncs.map(r => `<div class="item"><div class="between"><strong>${esc(r.day)}</strong><span class="badge ${r.status === 'ok' ? 'badge-green' : r.status === 'no_ready_match' ? 'badge-amber' : 'badge-blue'}">${esc(r.status)}</span></div><div class="small muted">${r.synced || 0} match(s) synchronisé(s) · ${r.totals?.stats || 0} stats joueur · API ${r.apiUsage?.used ?? '?'}/${r.apiUsage?.safeLimit ?? '?'}</div></div>`).join('')}</div>` : `<div class="empty">Aucune journée synchronisée.</div>`}
    <h3>Logs d'import</h3>
    ${d?.importLogs?.length ? `<div class="list">${d.importLogs.map(log => `<div class="item"><div class="between"><strong>${esc(log.type)}</strong><span class="badge badge-green">ok</span></div><div class="small muted">${fmtDate(log.createdAt)} · ${esc(JSON.stringify(log.result || {}).slice(0, 140))}</div></div>`).join('')}</div>` : `<div class="empty">Aucun import local.</div>`}
    <h3>Logs de synchronisation</h3>
    ${d?.syncLogs?.length ? `<div class="list">${d.syncLogs.map(log => `<div class="item"><div class="between"><strong>${esc(log.action)}</strong><span class="badge ${log.status === 'ok' ? 'badge-green' : log.status === 'blocked' ? 'badge-amber' : 'badge-red'}">${esc(log.status)}</span></div><div class="small muted">${fmtDate(log.createdAt)} · ${esc(JSON.stringify(log.payload || {}).slice(0, 120))}</div></div>`).join('')}</div>` : `<div class="empty">Aucun log.</div>`}
  </section>
</div>`;
  const syncDay = document.getElementById('syncDay');
  const syncDayForce = document.getElementById('syncDayForce');
  const syncDayDate = document.getElementById('syncDayDate');
  const seedWC = document.getElementById('seedWC');
  const syncAF = document.getElementById('syncAF');
  const syncFD = document.getElementById('syncFD');
  const syncSq = document.getElementById('syncSq');
  const importPlayersCsv = document.getElementById('importPlayersCsv');
  const playersCsv = document.getElementById('playersCsv');
  if (syncDay) syncDay.onclick = action(() => api('/api/data/sync-day-results', { method:'POST', body:'{}' }), '✅ Résultats de fin de journée synchronisés');
  if (syncDayForce) syncDayForce.onclick = action(() => api('/api/data/sync-day-results', { method:'POST', body: JSON.stringify({ day: syncDayDate?.value || '', force: true }) }), '✅ Journée choisie synchronisée');
  if (seedWC) seedWC.onclick = action(() => api('/api/data/seed-worldcup-2026', { method:'POST', body:'{}' }), '✅ Calendrier 2026 local initialisé');
  if (syncAF) syncAF.onclick = action(() => api('/api/data/sync-fixtures-af', { method:'POST', body:'{}' }), '✅ Calendrier lié à API-Football');
  if (syncFD) syncFD.onclick = action(() => api('/api/data/sync-fixtures-fd', { method:'POST', body:'{}' }), '✅ Calendrier FD importé');
  if (syncSq) syncSq.onclick = action(() => api('/api/data/sync-squads', { method:'POST', body:'{}' }), '✅ Effectifs API-Football importés');
  if (importPlayersCsv) importPlayersCsv.onclick = action(() => api('/api/data/import-players-csv', { method:'POST', body: JSON.stringify({ csv: playersCsv?.value || '', source: 'manual-csv' }) }), '✅ Effectifs CSV importés');
}

// ─── Action helper ────────────────────────────────────────────────────────────
function action(fn, success) {
  return async () => {
    try { await fn(); if (success) toast(success, 'success'); await refresh(); }
    catch (e) { toast(e.message, 'error'); }
  };
}

function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

boot();
