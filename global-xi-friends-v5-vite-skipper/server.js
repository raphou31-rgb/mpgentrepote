#!/usr/bin/env node
'use strict';

/**
 * Global XI Friends — World Cup 2026 Fantasy
 * Full rewrite: PIN auth, sessions, SSE real-time, end-of-day result sync,
 * football-data.org (free), bench substitution, transfers.
 */

const http   = require('http');
const https  = require('https');
const fs     = require('fs');
const fsp    = require('fs/promises');
const path   = require('path');
const crypto = require('crypto');
const os     = require('os');
const { URL } = require('url');

const ROOT       = __dirname;
const DIST_DIR   = path.join(ROOT, 'dist');
// Production sert le build Vite. En développement ou si aucun build n'existe,
// on garde le dossier public comme fallback pour que `npm start` reste testable.
const PUBLIC_DIR = fs.existsSync(DIST_DIR) ? DIST_DIR : path.join(ROOT, 'public');
const DATA_IMPORT_DIR = path.join(ROOT, 'data-import');
const WC26_SEED_FILE  = path.join(DATA_IMPORT_DIR, 'worldcup2026.json');
const DATA_DIR   = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
const DB_FILE    = path.join(DATA_DIR, 'db.json');
const PORT       = Number(process.env.PORT || 3030);
const HOST       = process.env.HOST || '0.0.0.0';
const PUBLIC_URL = String(process.env.PUBLIC_URL || '').replace(/\/$/, '');
const NODE_ENV   = process.env.NODE_ENV || 'development';
const ALLOWED_ORIGINS = String(process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map(s => s.trim().replace(/\/$/, ''))
  .filter(Boolean);

// ─── API bases ──────────────────────────────────────────────────────────────
const AF_BASE = 'https://v3.football.api-sports.io';   // API-Football
const FD_BASE = 'https://api.football-data.org/v4';    // football-data.org (free)

loadDotEnv(path.join(ROOT, '.env'));

const CONFIG = {
  afKey:      process.env.API_FOOTBALL_KEY || '',
  afLeague:   String(process.env.API_FOOTBALL_LEAGUE_ID  || '1'),
  afSeason:   String(process.env.API_FOOTBALL_SEASON     || '2026'),
  fdKey:      process.env.FD_KEY || '',                 // football-data.org free key
  fdComp:     process.env.FD_COMPETITION || 'WC',       // WC = World Cup
};

// ─── API request policy ──────────────────────────────────────────────────────
// Free plans have a very small daily quota. The app is intentionally NOT live.
// It fetches match results/stats only once a day, after the football day is over.
const API_DAILY_LIMIT          = clampInt(process.env.API_DAILY_LIMIT || 100, 1, 100000);
const API_SAFE_LIMIT           = clampInt(process.env.API_SAFE_LIMIT || 90, 1, API_DAILY_LIMIT);
const RESULTS_DAY_TIMEZONE     = process.env.RESULTS_DAY_TIMEZONE || 'UTC';
const RESULTS_SYNC_HOUR        = clampInt(process.env.RESULTS_SYNC_HOUR || 23, 0, 23);
const RESULTS_MATCH_GRACE_MIN  = clampInt(process.env.RESULTS_MATCH_GRACE_MINUTES || 180, 60, 600);
const RESULTS_MAX_FIXTURES_DAY = clampInt(process.env.RESULTS_MAX_FIXTURES_PER_DAY || 12, 1, 48);
const AUTO_DAILY_RESULTS_SYNC  = String(process.env.AUTO_DAILY_RESULTS_SYNC || 'true') !== 'false';

// ─── Fantasy rules ──────────────────────────────────────────────────────────
const POSITION_LIMITS = {
  G: { min: 2, max: 2,  label: 'Gardien'     },
  D: { min: 4, max: 6,  label: 'Défenseur'   },
  M: { min: 4, max: 6,  label: 'Milieu'      },
  F: { min: 3, max: 5,  label: 'Attaquant'   },
};
const FORMATIONS = [
  { D:4, M:4, F:2 }, { D:4, M:3, F:3 }, { D:3, M:5, F:2 },
  { D:3, M:4, F:3 }, { D:5, M:3, F:2 }, { D:5, M:4, F:1 },
];
const SCORING = {
  minutes60:    2,
  appearance:   1,
  goals:        { G: 10, D: 7, M: 6, F: 5 },
  assist:       3,
  cleanSheet:   { G: 4,  D: 4, M: 1, F: 0 },
  penaltySaved: 5,
  yellow:       -1,
  red:          -4,
  ownGoal:      -3,
};

// Indicative fantasy-market model. These are gameplay helpers, not official player values.
const MARKET_RULES = {
  tagsMax: 4,
  ratingFloor: 35,
  ratingCeil: 97,
  eliteTeams: ['Argentina','France','Brazil','England','Spain','Portugal'],
  strongTeams: ['Germany','Netherlands','Belgium','Uruguay','Croatia','Italy'],
  solidTeams: ['Mexico','United States','USA','Canada','Morocco','Japan','Switzerland','Denmark','Colombia','Senegal','South Korea','Korea Republic'],
};


// ─── Write serialisation ────────────────────────────────────────────────────
let writeQueue = Promise.resolve();

// ─── SSE broadcaster ────────────────────────────────────────────────────────
const sseClients = new Map(); // leagueId → Set<res>

function sseRegister(leagueId, res) {
  if (!sseClients.has(leagueId)) sseClients.set(leagueId, new Set());
  sseClients.get(leagueId).add(res);
  res.on('close', () => {
    const s = sseClients.get(leagueId);
    if (s) { s.delete(res); if (!s.size) sseClients.delete(leagueId); }
  });
}

function broadcast(leagueId, event, data = {}) {
  const clients = sseClients.get(leagueId);
  if (!clients || !clients.size) return;
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const r of [...clients]) {
    try { r.write(msg); } catch (_) { clients.delete(r); }
  }
}

// ─── In-memory rate limiter ─────────────────────────────────────────────────
const rateLimits = new Map(); // ip → { count, resetAt }
function checkRate(ip, limit = 60, windowMs = 60_000) {
  const now = Date.now();
  let entry = rateLimits.get(ip);
  if (!entry || now > entry.resetAt) {
    entry = { count: 1, resetAt: now + windowMs };
    rateLimits.set(ip, entry);
    return true;
  }
  if (entry.count >= limit) return false;
  entry.count += 1;
  return true;
}

// ─── Utilities ──────────────────────────────────────────────────────────────
function nowIso()  { return new Date().toISOString(); }
function uid(pfx)  { return `${pfx}_${crypto.randomBytes(9).toString('hex')}`; }
function inviteCode()  { return crypto.randomBytes(4).toString('hex').toUpperCase(); }
function genToken()    { return crypto.randomBytes(24).toString('hex'); }
function clampInt(v, mn, mx) { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.max(mn, Math.min(mx, n)) : mn; }
function safeStr(v, max = 200) { return String(v ?? '').trim().slice(0, max); }
function sum(arr) { return arr.reduce((a, b) => a + Number(b || 0), 0); }

function hashPin(userId, pin) {
  return crypto.createHash('sha256').update(`${userId}:${pin}`).digest('hex');
}

function publicUser(u) {
  if (!u) return null;
  const { id, name, country, flag, timezone, createdAt } = u;
  return { id, name, country, flag, timezone, createdAt };
}

// ─── DB schema ──────────────────────────────────────────────────────────────
function emptyDb() {
  return {
    meta:               { version: 2, createdAt: nowIso(), updatedAt: nowIso() },
    users:              [],
    sessions:           [],       // { id, userId, token, expiresAt }
    leagues:            [],
    leagueMembers:      [],
    teams:              [],
    players:            [],
    fixtures:           [],
    fixtureEvents:      [],
    fixturePlayerStats: [],
    auctionSessions:    [],
    auctionRounds:      [],
    auctionBids:        [],
    auctionResults:     [],
    shortlists:         [],
    playerOwnerships:   [],
    leagueBudgets:      [],
    fantasyLineups:     [],
    fantasyScores:      [],
    transfers:          [],
    chatMessages:       [],
    apiSyncLogs:        [],
    importLogs:         [],
    apiDailyUsage:      [],       // { provider, day, used, safeLimit, dailyLimit, updatedAt }
    dailyResultSyncs:   [],       // { day, status, synced, skipped, createdAt }
    auditLogs:          [],
  };
}

async function ensureDb() {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DB_FILE)) {
    const db = emptyDb();
    seedBundledWorldCup2026(db, { force: true });
    await fsp.writeFile(DB_FILE, JSON.stringify(db, null, 2));
  }
}

async function readDb() {
  await ensureDb();
  const raw = await fsp.readFile(DB_FILE, 'utf8');
  const db  = JSON.parse(raw || '{}');
  const base = emptyDb();
  return { ...base, ...db, meta: { ...base.meta, ...(db.meta || {}) } };
}

async function writeDb(db) {
  db.meta = db.meta || {};
  db.meta.updatedAt = nowIso();
  const tmp = `${DB_FILE}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(db, null, 2));
  await fsp.rename(tmp, DB_FILE);
}

async function withDb(mutator) {
  // Chain the mutator onto the current queue
  const next = writeQueue.then(async () => {
    const db = await readDb();
    const result = await mutator(db);
    await writeDb(db);
    return result;
  });
  // CRITICAL: always reset queue to a resolved promise.
  // Without this, a thrown error (e.g. wrong PIN) leaves writeQueue in
  // a rejected state, silently breaking all subsequent writes.
  writeQueue = next.catch(() => {});
  return next; // caller gets the real promise (may reject for them)
}

// ─── Session helpers ─────────────────────────────────────────────────────────
function createSession(db, userId) {
  // expire old sessions for this user
  db.sessions = db.sessions.filter(s => s.userId !== userId || new Date(s.expiresAt) > new Date());
  const token = genToken();
  db.sessions.push({ id: uid('ses'), userId, token, createdAt: nowIso(), expiresAt: new Date(Date.now() + 30 * 24 * 3600_000).toISOString() });
  return token;
}

function findSession(db, token) {
  if (!token) return null;
  const s = db.sessions.find(s => s.token === token);
  if (!s) return null;
  if (new Date(s.expiresAt) < new Date()) return null;
  return db.users.find(u => u.id === s.userId) || null;
}

function getTokenFromReq(req, reqUrl) {
  // Standard header (fetch/XHR)
  const auth = req.headers['authorization'] || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  // Query param fallback for EventSource (can't set headers)
  if (reqUrl) {
    const t = reqUrl.searchParams.get('token');
    if (t) return t.trim();
  }
  return '';
}

// ─── Domain helpers ──────────────────────────────────────────────────────────
function userById(db, id)     { return db.users.find(u => u.id === id); }
function leagueById(db, id)   { return db.leagues.find(l => l.id === id); }
function memberOf(db, lid, uid) { return db.leagueMembers.find(m => m.leagueId === lid && m.userId === uid); }

function requireLeague(db, lid) {
  const l = leagueById(db, lid);
  if (!l) throw httpError(404, 'Ligue introuvable.');
  return l;
}
function requireMember(db, lid, uid) {
  const m = memberOf(db, lid, uid);
  if (!m) throw httpError(403, 'Tu ne fais pas partie de cette ligue.');
  return m;
}
function requireAdmin(db, lid, uid) {
  const m = requireMember(db, lid, uid);
  if (m.role !== 'admin') throw httpError(403, 'Seul l\'admin peut faire cette action.');
  return m;
}

function getRoster(db, lid, uid) {
  return db.playerOwnerships
    .filter(o => o.leagueId === lid && o.userId === uid)
    .map(o => ({ ...o, player: db.players.find(p => p.id === o.playerId) }))
    .filter(x => x.player);
}

function getBudget(db, lid, userId) {
  let row = db.leagueBudgets.find(b => b.leagueId === lid && b.userId === userId);
  if (!row) {
    const league = leagueById(db, lid);
    row = { id: uid('budget'), leagueId: lid, userId, initialBudget: league?.budget || 500, remainingBudget: league?.budget || 500, createdAt: nowIso(), updatedAt: nowIso() };
    db.leagueBudgets.push(row);
  }
  return row;
}

function activeRound(db, lid) {
  const session = db.auctionSessions.find(s => s.leagueId === lid && ['open', 'closing'].includes(s.status));
  if (!session) return null;
  const round = db.auctionRounds.find(r => r.sessionId === session.id && r.status === 'open');
  return { session, round: round || null };
}

function rosterCounts(db, lid, uid, includeActiveBids = false, excludeBidId = null) {
  const counts = { G: 0, D: 0, M: 0, F: 0, total: 0 };
  for (const o of db.playerOwnerships.filter(o => o.leagueId === lid && o.userId === uid)) {
    const p = db.players.find(p => p.id === o.playerId);
    if (!p) continue;
    counts[p.position] = (counts[p.position] || 0) + 1;
    counts.total++;
  }
  if (includeActiveBids) {
    const ar = activeRound(db, lid);
    if (ar?.round) {
      for (const b of db.auctionBids.filter(b => b.roundId === ar.round.id && b.userId === uid && b.status === 'active' && b.id !== excludeBidId)) {
        const p = db.players.find(p => p.id === b.playerId);
        if (!p) continue;
        counts[p.position] = (counts[p.position] || 0) + 1;
        counts.total++;
      }
    }
  }
  return counts;
}

function validateRosterFeasibility({ league, counts, playerPosition }) {
  if (!POSITION_LIMITS[playerPosition]) throw httpError(400, 'Poste joueur invalide.');
  const next = { ...counts, [playerPosition]: (counts[playerPosition] || 0) + 1, total: counts.total + 1 };
  if (next.total > league.rosterSize) throw httpError(400, 'Effectif complet.');
  if (next[playerPosition] > POSITION_LIMITS[playerPosition].max)
    throw httpError(400, `Maximum atteint pour ${POSITION_LIMITS[playerPosition].label}.`);
  const remaining = league.rosterSize - next.total;
  const missing = Object.keys(POSITION_LIMITS)
    .map(pos => Math.max(0, POSITION_LIMITS[pos].min - (next[pos] || 0)))
    .reduce((a, b) => a + b, 0);
  if (missing > remaining) throw httpError(400, 'Offre impossible : elle empêche de respecter les minimums de postes.');
}

function validateBid(db, league, uid, playerId, amount, excludeBidId = null) {
  const player = db.players.find(p => p.id === playerId);
  if (!player) throw httpError(404, 'Joueur introuvable. Importe les squads d\'abord.');
  if (db.playerOwnerships.some(o => o.leagueId === league.id && o.playerId === playerId))
    throw httpError(409, 'Ce joueur est déjà pris dans cette ligue.');
  const minPrice = league.minBid || 1;
  if (!Number.isInteger(amount) || amount < minPrice) throw httpError(400, `Offre minimum : ${minPrice} crédit.`);
  const counts = rosterCounts(db, league.id, uid, true, excludeBidId);
  validateRosterFeasibility({ league, counts, playerPosition: player.position });
  const budget = getBudget(db, league.id, uid);
  const ar = activeRound(db, league.id);
  const currentBids = ar?.round ? db.auctionBids.filter(b => b.roundId === ar.round.id && b.userId === uid && b.status === 'active' && b.id !== excludeBidId) : [];
  const committed = sum(currentBids.map(b => b.amount)) + amount;
  const ownedCount = rosterCounts(db, league.id, uid, false).total;
  const reserve = Math.max(0, league.rosterSize - ownedCount - currentBids.length - 1) * minPrice;
  if (committed + reserve > budget.remainingBudget)
    throw httpError(400, `Budget insuffisant. Réserve minimale : ${reserve} crédit(s).`);
  return { player, budget };
}


function stableInt(str, min, max) {
  const h = crypto.createHash('sha256').update(String(str || '')).digest();
  const n = h.readUInt32BE(0);
  return min + (n % (max - min + 1));
}

function teamTierScore(name = '') {
  const n = normalizeName(name);
  const inList = arr => arr.some(x => normalizeName(x) === n);
  if (inList(MARKET_RULES.eliteTeams)) return 18;
  if (inList(MARKET_RULES.strongTeams)) return 12;
  if (inList(MARKET_RULES.solidTeams)) return 7;
  return 2;
}

function explicitNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function marketRating(player) {
  const explicit = explicitNumber(player.fantasyRating ?? player.marketRating ?? player.rating);
  if (explicit != null) return Math.max(1, Math.min(100, Math.round(explicit)));
  const base = { F: 63, M: 60, D: 57, G: 55 }[player.position] || 55;
  const tier = teamTierScore(player.teamName || player.teamCountry);
  const spice = stableInt(`${player.name}:${player.teamName}:${player.position}`, -7, 7);
  const injuredPenalty = player.injured ? -15 : 0;
  return Math.max(MARKET_RULES.ratingFloor, Math.min(MARKET_RULES.ratingCeil, base + tier + spice + injuredPenalty));
}

function suggestedPriceRange(player, league) {
  const explicitMin = explicitNumber(player.priceMin ?? player.suggestedPriceMin);
  const explicitMax = explicitNumber(player.priceMax ?? player.suggestedPriceMax);
  if (explicitMin != null && explicitMax != null) return { min: Math.max(1, Math.round(explicitMin)), max: Math.max(1, Math.round(explicitMax)) };
  const rating = marketRating(player);
  const budget = league?.budget || 500;
  let pctMin, pctMax;
  if (rating >= 90)      [pctMin, pctMax] = [0.16, 0.27];
  else if (rating >= 80) [pctMin, pctMax] = [0.10, 0.18];
  else if (rating >= 70) [pctMin, pctMax] = [0.06, 0.11];
  else if (rating >= 60) [pctMin, pctMax] = [0.035, 0.075];
  else if (rating >= 50) [pctMin, pctMax] = [0.015, 0.04];
  else                   [pctMin, pctMax] = [0.002, 0.018];
  return { min: Math.max(league?.minBid || 1, Math.round(budget * pctMin)), max: Math.max(league?.minBid || 1, Math.round(budget * pctMax)) };
}

function marketRisk(player) {
  const explicit = safeStr(player.risk || player.marketRisk || '', 20).toLowerCase();
  if (['low','medium','high','faible','moyen','eleve','élevé'].includes(explicit)) return explicit.startsWith('f') || explicit === 'low' ? 'low' : explicit.startsWith('e') || explicit === 'high' ? 'high' : 'medium';
  if (player.injured) return 'high';
  const tier = teamTierScore(player.teamName || player.teamCountry);
  if (tier >= 12) return 'low';
  if (tier >= 7) return 'medium';
  return 'high';
}

function marketTags(player) {
  const raw = safeStr(player.tags || player.marketTags || '', 200);
  if (raw) return raw.split(/[|,]/).map(x => x.trim()).filter(Boolean).slice(0, MARKET_RULES.tagsMax);
  const rating = marketRating(player);
  const tags = [];
  if (rating >= 90) tags.push('⭐ Star');
  else if (rating >= 78) tags.push('🔥 Premium');
  else if (rating <= 50) tags.push('💎 Pari');
  if (player.position === 'F') tags.push('⚽ Buts');
  if (player.position === 'M') tags.push('🎯 Création');
  if (player.position === 'D') tags.push('🧱 Défense');
  if (player.position === 'G') tags.push('🧤 Gardien');
  const risk = marketRisk(player);
  if (risk === 'high') tags.push('⚠️ Risque');
  return tags.slice(0, MARKET_RULES.tagsMax);
}

function enrichPlayerForMarket(db, player, league = null, viewerUserId = null, leagueId = null, stats = null) {
  const rating = marketRating(player);
  const price = suggestedPriceRange(player, league);
  const risk = marketRisk(player);
  const shortlisted = Boolean(viewerUserId && leagueId && (db.shortlists || []).some(x => x.leagueId === leagueId && x.userId === viewerUserId && x.playerId === player.id));
  return { ...player, fantasyRating: rating, suggestedPriceMin: price.min, suggestedPriceMax: price.max, marketRisk: risk, marketTags: marketTags(player), shortlisted, stats: stats || player.stats || {} };
}

function getMarketPlan(db, leagueId, userId, excludeBidId = null) {
  const league = leagueById(db, leagueId);
  if (!league) return null;
  const owned = rosterCounts(db, leagueId, userId, false);
  const withBids = rosterCounts(db, leagueId, userId, true, excludeBidId);
  const ar = activeRound(db, leagueId);
  const activeBids = ar?.round ? db.auctionBids.filter(b => b.roundId === ar.round.id && b.userId === userId && b.status === 'active' && b.id !== excludeBidId) : [];
  const budget = getBudget(db, leagueId, userId);
  const committed = sum(activeBids.map(b => b.amount));
  const minPrice = league.minBid || 1;
  const ownedCount = owned.total;
  const activeBidCount = activeBids.length;
  const placesRemaining = Math.max(0, league.rosterSize - ownedCount);
  const minimumReserve = Math.max(0, league.rosterSize - ownedCount - activeBidCount - 1) * minPrice;
  const maxBidSafe = Math.max(0, budget.remainingBudget - committed - minimumReserve);
  const missing = Object.fromEntries(Object.entries(POSITION_LIMITS).map(([pos, lim]) => [pos, Math.max(0, lim.min - (withBids[pos] || 0))]));
  const warnings = [];
  if (owned.G === 0 && !(withBids.G > 0)) warnings.push('Tu n’as encore aucun gardien.');
  if (withBids.F >= POSITION_LIMITS.F.max) warnings.push('Tu as atteint le maximum d’attaquants.');
  if (maxBidSafe <= 0 && placesRemaining > 0) warnings.push('Budget serré : privilégie les joueurs à prix minimum.');
  return { owned, withBids, activeBidCount, committed, budget: budget.remainingBudget, placesRemaining, minimumReserve, maxBidSafe, missing, warnings };
}

function scoreBucketsByRound(db, leagueId) {
  const out = {};
  for (const s of db.fantasyScores.filter(s => s.leagueId === leagueId)) {
    const fix = db.fixtures.find(f => f.id === s.fixtureId);
    const key = fix?.round || 'N/A';
    out[s.userId] = out[s.userId] || {};
    out[s.userId][key] = (out[s.userId][key] || 0) + s.totalPoints;
  }
  return out;
}

function roundRobinPairings(userIds, roundIndex) {
  const arr = userIds.slice().sort();
  if (arr.length < 2) return [];
  if (arr.length % 2 === 1) arr.push(null);
  const n = arr.length;
  const fixed = arr[0];
  let rotating = arr.slice(1);
  const steps = roundIndex % (n - 1);
  for (let i = 0; i < steps; i++) rotating = [rotating.pop(), ...rotating.slice(0, -1)];
  const ordered = [fixed, ...rotating];
  const pairs = [];
  for (let i = 0; i < n / 2; i++) {
    const a = ordered[i], b = ordered[n - 1 - i];
    if (a && b) pairs.push([a, b]);
  }
  return pairs;
}

function computeHeadToHead(db, leagueId) {
  const members = db.leagueMembers.filter(m => m.leagueId === leagueId);
  const ids = members.map(m => m.userId).sort();
  const userMap = Object.fromEntries(members.map(m => [m.userId, publicUser(userById(db, m.userId))]));
  const scoresByRound = scoreBucketsByRound(db, leagueId);
  const rounds = [...new Set(db.fixtures.map(f => f.round || 'N/A'))].filter(Boolean).sort((a,b) => {
    const da = db.fixtures.find(f => (f.round || 'N/A') === a)?.date || '';
    const dbb = db.fixtures.find(f => (f.round || 'N/A') === b)?.date || '';
    return da.localeCompare(dbb) || a.localeCompare(b);
  });
  const table = Object.fromEntries(ids.map(id => [id, { userId: id, user: userMap[id], played: 0, wins: 0, draws: 0, losses: 0, gf: 0, ga: 0, leaguePoints: 0 }]));
  const fixtures = [];
  rounds.forEach((roundKey, idx) => {
    for (const [home, away] of roundRobinPairings(ids, idx)) {
      const homePts = scoresByRound[home]?.[roundKey] || 0;
      const awayPts = scoresByRound[away]?.[roundKey] || 0;
      const hasScores = homePts !== 0 || awayPts !== 0;
      const row = { round: roundKey, homeUserId: home, awayUserId: away, homeUser: userMap[home], awayUser: userMap[away], homePoints: homePts, awayPoints: awayPts, played: hasScores };
      fixtures.push(row);
      if (hasScores) {
        table[home].played++; table[away].played++;
        table[home].gf += homePts; table[home].ga += awayPts;
        table[away].gf += awayPts; table[away].ga += homePts;
        if (homePts > awayPts) { table[home].wins++; table[away].losses++; table[home].leaguePoints += 3; }
        else if (awayPts > homePts) { table[away].wins++; table[home].losses++; table[away].leaguePoints += 3; }
        else { table[home].draws++; table[away].draws++; table[home].leaguePoints += 1; table[away].leaguePoints += 1; }
      }
    }
  });
  const standings = Object.values(table).sort((a,b) => b.leaguePoints - a.leaguePoints || (b.gf-b.ga) - (a.gf-a.ga) || b.gf - a.gf || a.user.name.localeCompare(b.user.name));
  const current = fixtures.find(f => !f.played) || fixtures[fixtures.length-1] || null;
  return { standings, fixtures: fixtures.slice(0, 120), current };
}

function autoCompleteLeagueRosters(db, leagueId) {
  const league = requireLeague(db, leagueId);
  const members = db.leagueMembers.filter(m => m.leagueId === leagueId);
  let added = 0;
  for (const m of members) {
    let guard = 0;
    while (rosterCounts(db, leagueId, m.userId).total < league.rosterSize && guard++ < league.rosterSize) {
      const counts = rosterCounts(db, leagueId, m.userId);
      const neededPos = Object.entries(POSITION_LIMITS).find(([pos, lim]) => counts[pos] < lim.min)?.[0]
        || Object.entries(POSITION_LIMITS).find(([pos, lim]) => counts[pos] < lim.max)?.[0];
      if (!neededPos) break;
      const free = db.players
        .filter(p => p.position === neededPos && !db.playerOwnerships.some(o => o.leagueId === leagueId && o.playerId === p.id))
        .map(p => enrichPlayerForMarket(db, p, league))
        .sort((a,b) => b.fantasyRating - a.fantasyRating || a.name.localeCompare(b.name))[0];
      if (!free) break;
      const budget = getBudget(db, leagueId, m.userId);
      const price = Math.min(Math.max(league.minBid || 1, Math.min(budget.remainingBudget, free.suggestedPriceMin || 1)), budget.remainingBudget);
      if (price < (league.minBid || 1)) break;
      budget.remainingBudget -= price; budget.updatedAt = nowIso();
      db.playerOwnerships.push({ id: uid('own'), leagueId, userId: m.userId, playerId: free.id, price, source: 'auto_complete', createdAt: nowIso() });
      db.auctionResults.push({ id: uid('result'), leagueId, roundId: null, playerId: free.id, winnerUserId: m.userId, amount: price, status: 'auto_completed', createdAt: nowIso() });
      added++;
    }
  }
  const allFull = members.every(m => rosterCounts(db, leagueId, m.userId).total >= league.rosterSize);
  if (allFull) {
    const session = db.auctionSessions.find(s => s.leagueId === leagueId && s.status === 'open');
    if (session) session.status = 'completed';
    league.status = 'lineup'; league.updatedAt = nowIso();
  }
  return { added, allFull };
}

function lineupFormationIsValid(players) {
  const counts = { G: 0, D: 0, M: 0, F: 0 };
  for (const p of players) counts[p.position] = (counts[p.position] || 0) + 1;
  if (counts.G !== 1) return { ok: false, reason: 'Il faut exactement 1 gardien.' };
  const ok = FORMATIONS.some(f => f.D === counts.D && f.M === counts.M && f.F === counts.F);
  if (!ok) return { ok: false, reason: `Formation ${counts.D}-${counts.M}-${counts.F} non autorisée.` };
  return { ok: true, counts };
}

function addSystemMessage(db, lid, text) {
  db.chatMessages.push({ id: uid('msg'), leagueId: lid, userId: null, type: 'system', text, createdAt: nowIso() });
}

function audit(db, lid, userId, action, details = {}) {
  db.auditLogs.unshift({ id: uid('audit'), leagueId: lid, userId, action, details, createdAt: nowIso() });
  db.auditLogs = db.auditLogs.slice(0, 500);
}

function logSync(db, action, status, payload = {}) {
  db.apiSyncLogs.unshift({ id: uid('sync'), action, status, payload, createdAt: nowIso() });
  db.apiSyncLogs = db.apiSyncLogs.slice(0, 200);
}

// ─── Position / country utils ────────────────────────────────────────────────
function mapPosition(pos) {
  const p = String(pos || '').toLowerCase();
  if (p.includes('goal') || p === 'gk' || p === 'g' || p === 'goalkeeper') return 'G';
  if (p.includes('def') || p.includes('back') || p === 'd') return 'D';
  if (p.includes('mid') || p === 'm') return 'M';
  if (p.includes('att') || p.includes('forward') || p.includes('striker') || p.includes('wing') || p === 'f') return 'F';
  return 'M';
}

function countryFlag(country) {
  const map = { France:'🇫🇷', Israel:'🇮🇱', Morocco:'🇲🇦', Canada:'🇨🇦', Belgium:'🇧🇪', Brazil:'🇧🇷',
    Argentina:'🇦🇷', England:'🏴󠁧󠁢󠁥󠁮󠁧󠁿', Spain:'🇪🇸', Germany:'🇩🇪', Italy:'🇮🇹', Portugal:'🇵🇹',
    USA:'🇺🇸', Mexico:'🇲🇽', Japan:'🇯🇵', Korea:'🇰🇷', Netherlands:'🇳🇱', Croatia:'🇭🇷',
    Senegal:'🇸🇳', Ecuador:'🇪🇨', Uruguay:'🇺🇾', Switzerland:'🇨🇭', Denmark:'🇩🇰', Poland:'🇵🇱',
    Australia:'🇦🇺', Ghana:'🇬🇭', Cameroon:'🇨🇲', Serbia:'🇷🇸', Tunisia:'🇹🇳', Qatar:'🇶🇦',
  };
  return map[country] || '🌍';
}


// ─── Bundled World Cup 2026 data helpers ─────────────────────────────────────
// The bundled calendar is static, local and consumes 0 API requests. API-Football is only used
// later to link provider fixture IDs and fetch end-of-day results/player stats.
const TEAM_CODES = {
  'Mexico':'MEX','South Africa':'RSA','South Korea':'KOR','Czech Republic':'CZE','Canada':'CAN','Bosnia & Herzegovina':'BIH','Qatar':'QAT','Switzerland':'SUI',
  'Brazil':'BRA','Morocco':'MAR','Haiti':'HAI','Scotland':'SCO','USA':'USA','Paraguay':'PAR','Australia':'AUS','Turkey':'TUR','Germany':'GER','Curaçao':'CUW',
  'Ivory Coast':'CIV','Ecuador':'ECU','Netherlands':'NED','Japan':'JPN','Sweden':'SWE','Tunisia':'TUN','Belgium':'BEL','Egypt':'EGY','Iran':'IRN','New Zealand':'NZL',
  'Spain':'ESP','Cape Verde':'CPV','Saudi Arabia':'KSA','Uruguay':'URU','France':'FRA','Senegal':'SEN','Iraq':'IRQ','Norway':'NOR','Argentina':'ARG','Algeria':'ALG',
  'Austria':'AUT','Jordan':'JOR','Portugal':'POR','DR Congo':'COD','Uzbekistan':'UZB','Colombia':'COL','England':'ENG','Croatia':'CRO','Ghana':'GHA','Panama':'PAN',
};

function normalizeName(v) {
  return String(v || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/\b(usa|united states of america|united states)\b/g, 'usa')
    .replace(/\b(czechia|czech republic)\b/g, 'czech republic')
    .replace(/\b(korea republic|south korea)\b/g, 'south korea')
    .replace(/\b(turkiye|turkey)\b/g, 'turkey')
    .replace(/\b(cabo verde|cape verde)\b/g, 'cape verde')
    .replace(/\b(cote d ivoire|cote divoire|ivory coast)\b/g, 'ivory coast')
    .replace(/\b(congo dr|dr congo|d r congo|democratic republic of congo)\b/g, 'dr congo')
    .replace(/\b(ir iran|iran)\b/g, 'iran')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function isPlaceholderTeam(name) {
  return /^[WL]\d+$/i.test(String(name || '')) || /^[123][A-L](\/|$)/i.test(String(name || '')) || /^3[A-L/]+$/i.test(String(name || ''));
}

function parseSeedKickoff(date, time) {
  const m = String(time || '').match(/^(\d{1,2}):(\d{2})\s+UTC([+-]\d{1,2})$/i);
  if (!date || !m) return `${date || ''}T00:00:00.000Z`;
  const [y, mo, d] = date.split('-').map(Number);
  const hh = Number(m[1]), mm = Number(m[2]), off = Number(m[3]);
  return new Date(Date.UTC(y, mo - 1, d, hh - off, mm, 0)).toISOString();
}

function seedTeamRow(db, teamName, group) {
  if (!teamName || isPlaceholderTeam(teamName)) return null;
  const code = TEAM_CODES[teamName] || teamName.slice(0, 3).toUpperCase();
  const norm = normalizeName(teamName);
  let row = db.teams.find(t => t.externalId === `wc26-${code}`) || db.teams.find(t => normalizeName(t.name) === norm);
  if (!row) {
    row = { id: uid('team'), externalId: `wc26-${code}`, name: teamName, country: teamName, code, group: group || '', logo: '', source: 'fifa-seed', createdAt: nowIso(), updatedAt: nowIso() };
    db.teams.push(row);
  } else {
    Object.assign(row, { name: row.name || teamName, country: row.country || teamName, code: row.code || code, group: row.group || group || '', updatedAt: nowIso() });
  }
  return row;
}

function seedFixtureRow(db, match, index) {
  const num = Number(match.num || index + 1);
  const group = match.group || '';
  const date = parseSeedKickoff(match.date, match.time);
  const home = seedTeamRow(db, match.team1, group);
  const away = seedTeamRow(db, match.team2, group);
  const extId = `wc26-local-${String(num).padStart(3, '0')}`;
  let row = db.fixtures.find(f => f.externalId === extId) || db.fixtures.find(f => f.source === 'fifa-seed' && f.seedMatchNumber === num);
  const payload = {
    externalId: extId,
    seedMatchNumber: num,
    source: 'fifa-seed',
    sourceName: 'FIFA/openfootball static schedule',
    referee: '', date, timestamp: Math.floor(new Date(date).getTime() / 1000),
    venueName: match.ground || '', venueCity: match.ground || '',
    statusLong: 'Not Started', statusShort: 'NS', elapsed: null,
    leagueExternalId: 'WC26', leagueName: 'World Cup 2026', season: '2026',
    round: match.round || '', group,
    homeTeamExternalId: home?.externalId || '', homeTeamName: match.team1 || '',
    awayTeamExternalId: away?.externalId || '', awayTeamName: match.team2 || '',
    homeGoals: null, awayGoals: null,
    localDate: match.date || '', localTime: match.time || '',
  };
  if (!row) { row = { id: uid('fix'), ...payload, createdAt: nowIso(), updatedAt: nowIso() }; db.fixtures.push(row); }
  else Object.assign(row, payload, { updatedAt: nowIso() });
  return row;
}

function seedBundledWorldCup2026(db, { force = false } = {}) {
  if (!fs.existsSync(WC26_SEED_FILE)) return { teams: 0, fixtures: 0, skipped: true };
  if (!force && db.fixtures.some(f => f.source === 'fifa-seed')) return { teams: 0, fixtures: 0, skipped: true };
  const beforeTeams = db.teams.length;
  const beforeFixtures = db.fixtures.length;
  const raw = JSON.parse(fs.readFileSync(WC26_SEED_FILE, 'utf8'));
  const matches = Array.isArray(raw.matches) ? raw.matches : [];
  matches.forEach((m, i) => seedFixtureRow(db, m, i));
  db.importLogs = db.importLogs || [];
  const result = { teams: db.teams.length - beforeTeams, fixtures: db.fixtures.length - beforeFixtures, totalFixtures: matches.length, source: raw.source || raw.name || 'worldcup2026.json' };
  db.importLogs.unshift({ id: uid('imp'), type: 'seed_worldcup_2026', status: 'ok', result, createdAt: nowIso() });
  db.importLogs = db.importLogs.slice(0, 50);
  return result;
}

function findSeedFixtureForApi(db, payload) {
  const pd = String(payload.date || '').slice(0, 10);
  const home = normalizeName(payload.homeTeamName);
  const away = normalizeName(payload.awayTeamName);
  if (!pd || !home || !away) return null;
  return db.fixtures.find(f =>
    f.source === 'fifa-seed' &&
    String(f.date || '').slice(0, 10) === pd &&
    normalizeName(f.homeTeamName) === home &&
    normalizeName(f.awayTeamName) === away
  ) || null;
}

function parseCsv(text) {
  const rows = [];
  let cur = '', row = [], inQuotes = false;
  const pushCell = () => { row.push(cur); cur = ''; };
  const pushRow = () => { if (row.length || cur) { pushCell(); rows.push(row); } row = []; };
  const str = String(text || '').replace(/^\ufeff/, '');
  for (let i = 0; i < str.length; i++) {
    const ch = str[i], next = str[i + 1];
    if (ch === '"') {
      if (inQuotes && next === '"') { cur += '"'; i++; }
      else inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) pushCell();
    else if ((ch === '\n' || ch === '\r') && !inQuotes) { if (ch === '\r' && next === '\n') i++; pushRow(); }
    else cur += ch;
  }
  pushRow();
  if (!rows.length) return [];
  const headers = rows.shift().map(h => normalizeName(h).replace(/ /g, '_'));
  return rows.filter(r => r.some(c => String(c).trim())).map(r => Object.fromEntries(headers.map((h, i) => [h, String(r[i] || '').trim()])));
}

function importPlayersCsv(db, csvText, { source = 'manual-csv' } = {}) {
  const rows = parseCsv(csvText);
  if (!rows.length) throw httpError(400, 'CSV vide ou invalide.');
  let teamCount = 0, playerCount = 0, updated = 0, skipped = 0;
  for (const r of rows) {
    const name = r.player_name || r.name || r.player || r.nom || r.joueur;
    const teamName = r.team || r.selection || r.country || r.equipe || r.nation;
    if (!name || !teamName) { skipped++; continue; }
    const code = (r.country_code || r.code || TEAM_CODES[teamName] || teamName.slice(0,3).toUpperCase()).toUpperCase();
    let team = db.teams.find(t => t.code === code) || db.teams.find(t => normalizeName(t.name) === normalizeName(teamName));
    if (!team) { team = { id: uid('team'), externalId: `csv-${code}`, name: teamName, country: teamName, code, group: '', logo: '', source, createdAt: nowIso(), updatedAt: nowIso() }; db.teams.push(team); teamCount++; }
    const extId = r.api_football_player_id || r.external_id || `csv-${code}-${normalizeName(name).replace(/ /g, '-')}`;
    let player = r.api_football_player_id ? db.players.find(p => p.externalId === String(r.api_football_player_id)) : null;
    if (!player) player = db.players.find(p => normalizeName(p.name) === normalizeName(name) && normalizeName(p.teamName) === normalizeName(teamName));
    const payload = { externalId: String(extId), name, firstname: r.firstname || '', lastname: r.lastname || '', age: r.age ? Number(r.age) : null, number: r.shirt_number || r.number || null, position: mapPosition(r.position || r.pos || r.poste), teamId: team.id, teamName: team.name, teamCountry: team.country, photo: r.photo_url || r.photo || '', injured: false, source, status: r.status || 'provisional', fantasyRating: r.fantasy_rating || r.rating || '', suggestedPriceMin: r.price_min || r.suggested_price_min || '', suggestedPriceMax: r.price_max || r.suggested_price_max || '', risk: r.risk || '', tags: r.tags || '', starterStatus: r.starter_status || '', updatedAt: nowIso() };
    if (!player) { db.players.push({ id: uid('player'), ...payload, createdAt: nowIso() }); playerCount++; }
    else { Object.assign(player, payload); updated++; }
  }
  const result = { teams: teamCount, players: playerCount, updated, skipped, totalRows: rows.length, source };
  db.importLogs = db.importLogs || [];
  db.importLogs.unshift({ id: uid('imp'), type: 'import_players_csv', status: 'ok', result, createdAt: nowIso() });
  db.importLogs = db.importLogs.slice(0, 50);
  return result;
}

// ─── HTTP helpers ─────────────────────────────────────────────────────────────
function httpError(status, message, details) {
  const err = new Error(message);
  err.status = status;
  err.details = details;
  return err;
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 1_000_000) throw httpError(413, 'Payload trop volumineux.');
    chunks.push(c);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try { return JSON.parse(raw); } catch (_) { throw httpError(400, 'JSON invalide.'); }
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function sendStatic(req, res, pathname) {
  let file = pathname === '/' ? '/index.html' : pathname;
  file = path.normalize(file).replace(/^([.][.][\/\\])+/, '');
  const full = path.join(PUBLIC_DIR, file);
  if (!full.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end('Forbidden'); return; }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    const ext  = path.extname(full).toLowerCase();
    const type = ({
      '.html': 'text/html; charset=utf-8',
      '.css':  'text/css; charset=utf-8',
      '.js':   'application/javascript; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.webmanifest': 'application/manifest+json; charset=utf-8',
      '.svg':  'image/svg+xml; charset=utf-8',
      '.png':  'image/png',
      '.ico':  'image/x-icon',
    })[ext] || 'application/octet-stream';
    const cache = /\.(png|svg|ico|webmanifest)$/i.test(full) ? 'public, max-age=86400' : 'no-cache';
    res.writeHead(200, {
      'Content-Type': type,
      'Cache-Control': cache,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Robots-Tag': 'noindex, nofollow'
    });
    res.end(data);
  });
}

// ─── External API helpers ────────────────────────────────────────────────────
function httpsGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        try { resolve({ status: res.statusCode, data: JSON.parse(raw) }); }
        catch (_) { reject(new Error(`Non-JSON from ${url}: ${raw.slice(0, 100)}`)); }
      });
    });
    req.on('error', reject);
    req.setTimeout(15_000, () => { req.destroy(); reject(new Error('API timeout')); });
  });
}

function apiUsageDayKey(date = new Date()) { return date.toISOString().slice(0, 10); }

function getApiUsage(db, provider = 'api-football', day = apiUsageDayKey()) {
  db.apiDailyUsage = Array.isArray(db.apiDailyUsage) ? db.apiDailyUsage : [];
  let row = db.apiDailyUsage.find(r => r.provider === provider && r.day === day);
  if (!row) {
    row = { id: uid('apiuse'), provider, day, used: 0, safeLimit: API_SAFE_LIMIT, dailyLimit: API_DAILY_LIMIT, createdAt: nowIso(), updatedAt: nowIso() };
    db.apiDailyUsage.push(row);
  }
  row.safeLimit = API_SAFE_LIMIT;
  row.dailyLimit = API_DAILY_LIMIT;
  return row;
}

async function reserveApiRequest(provider, reason = '') {
  return await withDb(async db => {
    const row = getApiUsage(db, provider);
    if (row.used >= API_SAFE_LIMIT) {
      logSync(db, 'api_quota_blocked', 'blocked', { provider, reason, used: row.used, safeLimit: API_SAFE_LIMIT, dailyLimit: API_DAILY_LIMIT });
      throw httpError(429, `Limite API protégée atteinte (${row.used}/${API_SAFE_LIMIT}). Réessaie demain ou augmente API_SAFE_LIMIT.`);
    }
    row.used += 1;
    row.updatedAt = nowIso();
    return { used: row.used, safeLimit: API_SAFE_LIMIT, dailyLimit: API_DAILY_LIMIT };
  });
}

async function afGet(endpoint, params = {}) {
  if (!CONFIG.afKey) throw httpError(400, 'Clé API-Football manquante dans .env (API_FOOTBALL_KEY).');
  await reserveApiRequest('api-football', endpoint);
  const url = new URL(AF_BASE + endpoint);
  for (const [k, v] of Object.entries(params)) if (v != null && String(v)) url.searchParams.set(k, String(v));
  const { status, data } = await httpsGet(url.toString(), { 'x-apisports-key': CONFIG.afKey });
  if (!status.toString().startsWith('2')) throw httpError(502, 'Erreur API-Football.', { status, data });
  if (data.errors && Object.keys(data.errors).length) throw httpError(502, 'API-Football erreur.', data.errors);
  return data;
}

async function fdGet(endpoint) {
  if (!CONFIG.fdKey) throw httpError(400, 'Clé football-data.org manquante dans .env (FD_KEY).');
  const url = FD_BASE + endpoint;
  const { status, data } = await httpsGet(url, { 'X-Auth-Token': CONFIG.fdKey });
  if (!status.toString().startsWith('2')) throw httpError(502, 'Erreur football-data.org.', { status });
  return data;
}

// ─── DB upsert helpers ────────────────────────────────────────────────────────
function upsertTeam(db, raw) {
  const extId = String(raw.id || raw.team?.id || '');
  if (!extId) return null;
  const p = raw.team || raw;
  const name = p.name || 'Unknown';
  let row = db.teams.find(t => t.externalId === extId);
  if (!row) row = db.teams.find(t => normalizeName(t.name) === normalizeName(name));
  if (!row) {
    row = { id: uid('team'), externalId: extId, name, country: p.country || name || '', code: p.code || '', group: p.group || '', logo: p.logo || '', source: 'api-football', createdAt: nowIso(), updatedAt: nowIso() };
    db.teams.push(row);
  } else {
    Object.assign(row, { externalId: extId, name: name || row.name, country: p.country || row.country, code: row.code || p.code || '', logo: p.logo || row.logo, source: 'api-football', updatedAt: nowIso() });
  }
  return row;
}

function upsertPlayer(db, rawPlayer, teamRow) {
  const extId = String(rawPlayer.id || rawPlayer.player?.id || '');
  if (!extId) return null;
  const rp = rawPlayer.player || rawPlayer;
  let row = db.players.find(p => p.externalId === extId);
  const pos = mapPosition(rp.position);
  if (!row) {
    row = { id: uid('player'), externalId: extId, name: rp.name || 'Unknown', firstname: rp.firstname || '', lastname: rp.lastname || '', age: rp.age || null, number: rp.number || null, position: pos, teamId: teamRow?.id || null, teamName: teamRow?.name || '', teamCountry: teamRow?.country || '', photo: rp.photo || '', injured: Boolean(rp.injured), source: 'api-football', status: 'provisional', fantasyRating: '', suggestedPriceMin: '', suggestedPriceMax: '', risk: '', tags: '', starterStatus: '', createdAt: nowIso(), updatedAt: nowIso() };
    db.players.push(row);
  } else {
    Object.assign(row, { name: rp.name || row.name, position: pos || row.position, teamId: teamRow?.id || row.teamId, teamName: teamRow?.name || row.teamName, teamCountry: teamRow?.country || row.teamCountry, photo: rp.photo || row.photo, injured: Boolean(rp.injured), updatedAt: nowIso() });
  }
  return row;
}

function upsertFixture(db, raw) {
  const fx  = raw.fixture || raw;
  const teams = raw.teams || {};
  const goals = raw.goals || {};
  const league = raw.league || {};
  const extId = String(fx.id || '');
  if (!extId) return null;
  const payload = {
    externalId: extId, source: 'api-football',
    referee: fx.referee || '', date: fx.date || '', timestamp: fx.timestamp || null,
    venueName: fx.venue?.name || '', venueCity: fx.venue?.city || '',
    statusLong: fx.status?.long || '', statusShort: fx.status?.short || '', elapsed: fx.status?.elapsed || null,
    leagueExternalId: String(league.id || CONFIG.afLeague), leagueName: league.name || '', season: String(league.season || CONFIG.afSeason),
    round: league.round || '', homeTeamExternalId: String(teams.home?.id || ''), homeTeamName: teams.home?.name || '',
    awayTeamExternalId: String(teams.away?.id || ''), awayTeamName: teams.away?.name || '',
    homeGoals: goals.home ?? null, awayGoals: goals.away ?? null,
  };
  let row = db.fixtures.find(f => f.externalId === extId);
  if (!row) row = findSeedFixtureForApi(db, payload);
  if (!row) { row = { id: uid('fix'), ...payload, createdAt: nowIso(), updatedAt: nowIso() }; db.fixtures.push(row); }
  else Object.assign(row, payload, { updatedAt: nowIso() });
  return row;
}

// Upsert fixture from football-data.org format
function upsertFdFixture(db, raw) {
  const extId = String(raw.id || '');
  if (!extId) return null;
  const statusMap = { 'SCHEDULED': 'NS', 'TIMED': 'NS', 'IN_PLAY': 'LIVE', 'PAUSED': 'HT', 'FINISHED': 'FT', 'AWARDED': 'FT', 'POSTPONED': 'PST', 'SUSPENDED': 'SUSP', 'CANCELLED': 'CANC' };
  const payload = {
    externalId: extId, source: 'football-data',
    referee: '', date: raw.utcDate || '', timestamp: raw.utcDate ? new Date(raw.utcDate).getTime() / 1000 : null,
    venueName: raw.venue || '', venueCity: '',
    statusLong: raw.status || '', statusShort: statusMap[raw.status] || raw.status || '',
    elapsed: raw.minute || null,
    leagueExternalId: String(raw.competition?.id || ''), leagueName: raw.competition?.name || '',
    season: String(raw.season?.startDate?.slice(0, 4) || '2026'),
    round: raw.matchday ? `Round ${raw.matchday}` : (raw.stage || ''),
    homeTeamExternalId: String(raw.homeTeam?.id || ''), homeTeamName: raw.homeTeam?.name || '',
    awayTeamExternalId: String(raw.awayTeam?.id || ''), awayTeamName: raw.awayTeam?.name || '',
    homeGoals: raw.score?.fullTime?.home ?? null, awayGoals: raw.score?.fullTime?.away ?? null,
  };
  let row = db.fixtures.find(f => f.externalId === extId + '_fd' || (f.source === 'football-data' && f.externalId === extId));
  if (!row) {
    // Try to find existing AF fixture by matching teams + date
    row = db.fixtures.find(f => f.homeTeamName === payload.homeTeamName && f.awayTeamName === payload.awayTeamName && f.date?.slice(0, 10) === payload.date?.slice(0, 10));
    if (row) { Object.assign(row, { statusShort: payload.statusShort, homeGoals: payload.homeGoals, awayGoals: payload.awayGoals, updatedAt: nowIso() }); }
    else { row = { id: uid('fix'), ...payload, createdAt: nowIso(), updatedAt: nowIso() }; db.fixtures.push(row); }
  } else {
    Object.assign(row, payload, { updatedAt: nowIso() });
  }
  return row;
}

function upsertFixtureEvents(db, fixtureRow, rawFix) {
  if (!Array.isArray(rawFix.events)) return 0;
  db.fixtureEvents = db.fixtureEvents.filter(e => e.fixtureId !== fixtureRow.id);
  let n = 0;
  for (const ev of rawFix.events) {
    const pExtId = ev.player?.id ? String(ev.player.id) : '';
    const aExtId = ev.assist?.id ? String(ev.assist.id) : '';
    const player = pExtId ? db.players.find(p => p.externalId === pExtId) : null;
    const assist = aExtId ? db.players.find(p => p.externalId === aExtId) : null;
    db.fixtureEvents.push({ id: uid('ev'), fixtureId: fixtureRow.id, fixtureExternalId: fixtureRow.externalId, teamExternalId: String(ev.team?.id || ''), teamName: ev.team?.name || '', playerId: player?.id || null, playerExternalId: pExtId, playerName: ev.player?.name || '', assistPlayerId: assist?.id || null, assistExternalId: aExtId, assistName: ev.assist?.name || '', type: ev.type || '', detail: ev.detail || '', minuteElapsed: ev.time?.elapsed || null, minuteExtra: ev.time?.extra || null, createdAt: nowIso() });
    n++;
  }
  return n;
}

function upsertFixturePlayerStats(db, fixtureRow, rawFix) {
  if (!Array.isArray(rawFix.players)) return 0;
  db.fixturePlayerStats = db.fixturePlayerStats.filter(s => s.fixtureId !== fixtureRow.id);
  let n = 0;
  for (const tb of rawFix.players) {
    const teamExtId = String(tb.team?.id || '');
    const teamName  = tb.team?.name || '';
    for (const item of tb.players || []) {
      const pExtId = String(item.player?.id || '');
      const player = db.players.find(p => p.externalId === pExtId);
      const stat   = (item.statistics || [])[0] || {};
      db.fixturePlayerStats.push({ id: uid('fps'), fixtureId: fixtureRow.id, fixtureExternalId: fixtureRow.externalId, teamExternalId: teamExtId, teamName, playerId: player?.id || null, playerExternalId: pExtId, playerName: item.player?.name || '', minutes: stat.games?.minutes ?? null, position: mapPosition(stat.games?.position || player?.position), rating: stat.games?.rating || null, captain: Boolean(stat.games?.captain), substitute: Boolean(stat.games?.substitute), shotsTotal: stat.shots?.total ?? null, goalsTotal: stat.goals?.total ?? null, goalsConceded: stat.goals?.conceded ?? null, assists: stat.goals?.assists ?? null, saves: stat.goals?.saves ?? null, passesKey: stat.passes?.key ?? null, yellow: stat.cards?.yellow ?? null, red: stat.cards?.red ?? null, penaltySaved: stat.penalty?.saved ?? null, penaltyMissed: stat.penalty?.missed ?? null, raw: stat, createdAt: nowIso() });
      n++;
    }
  }
  return n;
}

// ─── Sync functions ───────────────────────────────────────────────────────────
async function syncAFFixtures() {
  const data = await afGet('/fixtures', { league: CONFIG.afLeague, season: CONFIG.afSeason });
  return await withDb(async db => {
    let n = 0;
    for (const raw of data.response || []) if (upsertFixture(db, raw)) n++;
    logSync(db, 'af_fixtures', 'ok', { count: n });
    return { count: n };
  });
}

async function syncFDFixtures() {
  const data = await fdGet(`/competitions/${CONFIG.fdComp}/matches`);
  return await withDb(async db => {
    let n = 0;
    for (const raw of (data.matches || [])) if (upsertFdFixture(db, raw)) n++;
    logSync(db, 'fd_fixtures', 'ok', { count: n });
    return { count: n };
  });
}

async function syncAFSquads() {
  const teamsData = await afGet('/teams', { league: CONFIG.afLeague, season: CONFIG.afSeason });
  const apiTeams  = teamsData.response || [];
  let teamCount = 0, playerCount = 0;
  await withDb(async db => {
    for (const t of apiTeams) if (upsertTeam(db, t.team || t)) teamCount++;
    logSync(db, 'af_teams', 'ok', { count: teamCount });
  });
  for (const rawTeam of apiTeams) {
    const extId = String((rawTeam.team || rawTeam).id || '');
    if (!extId) continue;
    const squadsData = await afGet('/players/squads', { team: extId });
    await withDb(async db => {
      const teamRow = db.teams.find(t => t.externalId === extId) || upsertTeam(db, rawTeam.team || rawTeam);
      for (const sq of squadsData.response || [])
        for (const p of sq.players || []) if (upsertPlayer(db, p, teamRow)) playerCount++;
      logSync(db, 'af_squad', 'ok', { team: teamRow?.name, playerCount });
    });
  }
  return { teamCount, playerCount };
}

async function syncFixtureDetails(fixtureIds) {
  const ids = (Array.isArray(fixtureIds) ? fixtureIds : [fixtureIds]).map(String).filter(Boolean);
  if (!ids.length) throw httpError(400, 'Aucun match sélectionné.');
  let total = { fixtures: 0, events: 0, stats: 0 };
  for (const fid of ids) {
    const data = await afGet('/fixtures', { id: fid });
    await withDb(async db => {
      for (const raw of data.response || []) {
        const row = upsertFixture(db, raw);
        if (row) {
          total.fixtures++;
          total.events += upsertFixtureEvents(db, row, raw);
          total.stats  += upsertFixturePlayerStats(db, row, raw);
          row.statsImported = true;
        }
      }
      logSync(db, 'af_fixture_details', 'ok', { fid, ...total });
    });
  }
  return total;
}

function dateKeyInTimezone(date, timeZone = RESULTS_DAY_TIMEZONE) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return '';
  try {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d);
    const byType = Object.fromEntries(parts.map(p => [p.type, p.value]));
    return `${byType.year}-${byType.month}-${byType.day}`;
  } catch (_) {
    return d.toISOString().slice(0, 10);
  }
}

function hourInTimezone(date, timeZone = RESULTS_DAY_TIMEZONE) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone, hour: '2-digit', hour12: false }).formatToParts(date);
    return Number(parts.find(p => p.type === 'hour')?.value || 0);
  } catch (_) { return date.getUTCHours(); }
}

function previousDayKey(date, timeZone = RESULTS_DAY_TIMEZONE) {
  return dateKeyInTimezone(new Date(date.getTime() - 24 * 3600_000), timeZone);
}

function currentResultTargetDay(now = new Date()) {
  const currentHour = hourInTimezone(now);
  return currentHour >= RESULTS_SYNC_HOUR ? dateKeyInTimezone(now) : previousDayKey(now);
}

function fixtureDayKey(fixture) { return fixture?.date ? dateKeyInTimezone(new Date(fixture.date)) : ''; }
function isFinalStatus(status) { return ['FT', 'AET', 'PEN'].includes(String(status || '').toUpperCase()); }

function fixtureProbablyFinished(fixture, now = new Date()) {
  if (isFinalStatus(fixture.statusShort)) return true;
  if (!fixture.date) return false;
  const kickoff = new Date(fixture.date).getTime();
  if (!Number.isFinite(kickoff)) return false;
  return now.getTime() >= kickoff + RESULTS_MATCH_GRACE_MIN * 60_000;
}

function resultSyncCandidates(db, day, { force = false, now = new Date() } = {}) {
  const dayFixtures = db.fixtures
    .filter(f => fixtureDayKey(f) === day)
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const candidates = [];
  const skipped = [];
  for (const f of dayFixtures) {
    if (f.source !== 'api-football') { skipped.push({ id: f.id, reason: 'source_not_api_football' }); continue; }
    if (!f.externalId) { skipped.push({ id: f.id, reason: 'missing_external_id' }); continue; }
    if (f.statsImported && !force) { skipped.push({ id: f.id, reason: 'already_imported' }); continue; }
    if (!force && !fixtureProbablyFinished(f, now)) { skipped.push({ id: f.id, reason: 'not_finished_yet' }); continue; }
    candidates.push(f);
  }
  return { dayFixtures, candidates, skipped };
}

function getApiBudgetSnapshot(db) {
  const usage = getApiUsage(db, 'api-football');
  return {
    provider: 'api-football', day: usage.day, used: usage.used, safeLimit: API_SAFE_LIMIT,
    dailyLimit: API_DAILY_LIMIT, remainingSafe: Math.max(0, API_SAFE_LIMIT - usage.used),
  };
}

async function syncDayResults({ day = currentResultTargetDay(), force = false, auto = false } = {}) {
  const firstRead = await readDb();
  const budget = getApiBudgetSnapshot(firstRead);
  const { dayFixtures, candidates, skipped } = resultSyncCandidates(firstRead, day, { force });
  const maxByBudget = Math.max(0, Math.min(RESULTS_MAX_FIXTURES_DAY, budget.remainingSafe));
  const toSync = candidates.slice(0, maxByBudget);
  if (candidates.length && !toSync.length) throw httpError(429, `Aucune requête disponible aujourd'hui (${budget.used}/${budget.safeLimit}).`);

  let total = { fixtures: 0, events: 0, stats: 0 };
  const syncedExternalIds = [];
  for (const f of toSync) {
    const partial = await syncFixtureDetails([f.externalId]);
    total.fixtures += partial.fixtures || 0;
    total.events   += partial.events || 0;
    total.stats    += partial.stats || 0;
    syncedExternalIds.push(f.externalId);
  }

  let recalculatedLeagues = 0;
  await withDb(async db => {
    if (toSync.length) {
      for (const league of db.leagues) {
        recalculateLeagueScores(db, league.id);
        recalculatedLeagues++;
      }
    }
    const finalBudget = getApiBudgetSnapshot(db);
    const status = toSync.length ? 'ok' : (dayFixtures.length ? 'no_ready_match' : 'no_match');
    const row = { id: uid('daysync'), day, status, auto: Boolean(auto), force: Boolean(force),
      totalMatchesInDay: dayFixtures.length, candidates: candidates.length, synced: toSync.length, skipped: skipped.length,
      syncedExternalIds, totals: total, recalculatedLeagues, apiUsage: finalBudget, createdAt: nowIso() };
    db.dailyResultSyncs.unshift(row);
    db.dailyResultSyncs = db.dailyResultSyncs.slice(0, 90);
    logSync(db, 'daily_results_sync', status, row);
    if (toSync.length) for (const [lid] of sseClients) broadcast(lid, 'scores_updated', { day });
  });

  const after = await readDb();
  return {
    day, mode: 'end_of_day_only', synced: toSync.length, totalMatchesInDay: dayFixtures.length, candidates: candidates.length, skipped: skipped.length,
    totals: total, recalculatedLeagues, apiUsage: getApiBudgetSnapshot(after), note: 'Aucun live automatique : résultats synchronisés uniquement en fin de journée.',
  };
}

// ─── Scoring engine ───────────────────────────────────────────────────────────
function playerFixturePoints(player, stat, events, fixture) {
  const breakdown = [];
  let points = 0;
  const pos     = stat?.position || player.position || 'M';
  const minutes = Number(stat?.minutes || 0);

  if (minutes >= 60)       { points += SCORING.minutes60;  breakdown.push(`+${SCORING.minutes60} (60+ min)`); }
  else if (minutes > 0)    { points += SCORING.appearance; breakdown.push(`+${SCORING.appearance} (entrée)`); }

  const goals       = Number(stat?.goalsTotal || 0);
  const assists     = Number(stat?.assists    || 0);
  const yellows     = Number(stat?.yellow     || 0);
  const reds        = Number(stat?.red        || 0);
  const penSaved    = Number(stat?.penaltySaved || 0);

  if (goals)    { const p = goals  * (SCORING.goals[pos]  || SCORING.goals.M); points += p; breakdown.push(`+${p} (${goals} but${goals>1?'s':''})`); }
  if (assists)  { const p = assists * SCORING.assist;                           points += p; breakdown.push(`+${p} (${assists} passe${assists>1?'s':''})`); }
  if (yellows)  { const p = yellows * SCORING.yellow;                           points += p; breakdown.push(`${p} (jaune)`); }
  if (reds)     { const p = reds   * SCORING.red;                               points += p; breakdown.push(`${p} (rouge)`); }
  if (penSaved) { const p = penSaved * SCORING.penaltySaved;                    points += p; breakdown.push(`+${p} (pen arrêté)`); }

  // Fall back to event data when no stats
  if (!stat || (!goals && !assists && !yellows && !reds && !minutes)) {
    let evG = 0, evA = 0, evY = 0, evR = 0, evOG = 0;
    for (const ev of events) {
      if (ev.playerId === player.id) {
        if (ev.type === 'Goal' && String(ev.detail).toLowerCase().includes('own')) evOG++;
        else if (ev.type === 'Goal') evG++;
        if (ev.type === 'Card' && String(ev.detail).toLowerCase().includes('yellow')) evY++;
        if (ev.type === 'Card' && String(ev.detail).toLowerCase().includes('red')) evR++;
      }
      if (ev.assistPlayerId === player.id && ev.type === 'Goal') evA++;
    }
    if (evG)  { const p = evG  * (SCORING.goals[pos] || SCORING.goals.M); points += p; breakdown.push(`+${p} (${evG} but events)`); }
    if (evA)  { const p = evA  * SCORING.assist;                           points += p; breakdown.push(`+${p} (passes events)`); }
    if (evY)  { const p = evY  * SCORING.yellow;                           points += p; breakdown.push(`${p} (jaune events)`); }
    if (evR)  { const p = evR  * SCORING.red;                              points += p; breakdown.push(`${p} (rouge events)`); }
    if (evOG) { const p = evOG * SCORING.ownGoal;                          points += p; breakdown.push(`${p} (csc)`); }
  }

  // Clean sheet
  if (['FT', 'AET', 'PEN'].includes(fixture.statusShort) && SCORING.cleanSheet[pos]) {
    const isHome    = stat?.teamExternalId === fixture.homeTeamExternalId;
    const isAway    = stat?.teamExternalId === fixture.awayTeamExternalId;
    const conceded  = isHome ? fixture.awayGoals : isAway ? fixture.homeGoals : null;
    if (conceded === 0 && minutes >= 60) {
      const p = SCORING.cleanSheet[pos];
      points += p;
      breakdown.push(`+${p} (clean sheet)`);
    }
  }

  return { points, breakdown };
}

function recalculateLeagueScores(db, leagueId) {
  requireLeague(db, leagueId);
  const members = db.leagueMembers.filter(m => m.leagueId === leagueId);
  db.fantasyScores = db.fantasyScores.filter(s => s.leagueId !== leagueId);
  const created = [];

  for (const member of members) {
    const lineup = db.fantasyLineups.find(l => l.leagueId === leagueId && l.userId === member.userId);
    if (!lineup) continue;
    const starters  = new Set(lineup.starterPlayerIds || []);
    const bench     = new Set(lineup.benchPlayerIds   || []);
    const allIds    = new Set([...starters, ...bench]);
    const captain   = lineup.captainPlayerId;

    // Find which bench players may substitute. One absent starter unlocks only one bench player
    // of the same position, in bench order. This prevents every bench player at a position
    // from scoring when a single starter did not play.
    const starterMinutes = {};
    const missingStartersByPos = { G: 0, D: 0, M: 0, F: 0 };
    for (const pid of starters) {
      const stats = db.fixturePlayerStats.filter(s => s.playerId === pid);
      starterMinutes[pid] = stats.length ? Math.max(...stats.map(s => Number(s.minutes || 0))) : null;
      const sp = db.players.find(p => p.id === pid);
      if (sp && starterMinutes[pid] === 0) missingStartersByPos[sp.position] = (missingStartersByPos[sp.position] || 0) + 1;
    }
    const eligibleBench = new Set();
    for (const pid of (lineup.benchPlayerIds || [])) {
      const bp = db.players.find(p => p.id === pid);
      if (bp && missingStartersByPos[bp.position] > 0) {
        eligibleBench.add(pid);
        missingStartersByPos[bp.position] -= 1;
      }
    }

    for (const playerId of allIds) {
      const player = db.players.find(p => p.id === playerId);
      if (!player) continue;
      const relevantStats = db.fixturePlayerStats.filter(s => s.playerId === playerId);
      for (const stat of relevantStats) {
        const fixture = db.fixtures.find(f => f.id === stat.fixtureId);
        if (!fixture) continue;
        const events = db.fixtureEvents.filter(e => e.fixtureId === fixture.id);
        const base = playerFixturePoints(player, stat, events, fixture);

        let isStarter = starters.has(playerId);
        // Bench sub: if a starter in same pos played 0 min, bench player counts
        if (!isStarter && bench.has(playerId) && eligibleBench.has(playerId)) isStarter = true;

        const isCaptain  = captain === playerId && isStarter;
        const multiplier = isCaptain ? 2 : 1;
        const totalPts   = isStarter ? base.points * multiplier : 0;
        const row = { id: uid('score'), leagueId, userId: member.userId, playerId, fixtureId: fixture.id, basePoints: base.points, multiplier, totalPoints: totalPts, isStarter, isCaptain, breakdown: base.breakdown, createdAt: nowIso() };
        db.fantasyScores.push(row);
        created.push(row);
      }
    }
  }
  audit(db, leagueId, null, 'scores_recalculated', { count: created.length });
  return created.length;
}

// ─── League snapshot ──────────────────────────────────────────────────────────
function leagueSnapshot(db, leagueId, viewerUserId) {
  const league  = requireLeague(db, leagueId);
  requireMember(db, leagueId, viewerUserId);
  const members = db.leagueMembers.filter(m => m.leagueId === leagueId).map(m => { const usedTransfers = db.transfers.filter(t => t.leagueId === leagueId && t.userId === m.userId).length; const limit = Number(league.transferLimit ?? 6); return { ...m, user: publicUser(userById(db, m.userId)), budget: getBudget(db, leagueId, m.userId), rosterCount: rosterCounts(db, leagueId, m.userId).total, transfersUsed: usedTransfers, transfersLeft: Math.max(0, limit - usedTransfers) }; });
  const session = db.auctionSessions.find(s => s.leagueId === leagueId && s.status !== 'cancelled') || null;
  const rounds  = session ? db.auctionRounds.filter(r => r.sessionId === session.id).sort((a, b) => a.number - b.number) : [];
  const round   = rounds.find(r => r.status === 'open') || rounds[rounds.length - 1] || null;
  const myRoster = getRoster(db, leagueId, viewerUserId);
  const myBids   = round ? db.auctionBids.filter(b => b.roundId === round.id && b.userId === viewerUserId && b.status === 'active').map(b => ({ ...b, player: db.players.find(p => p.id === b.playerId) })) : [];
  const lastResults = round ? db.auctionResults.filter(r => r.leagueId === leagueId && r.roundId === round.id) : db.auctionResults.filter(r => r.leagueId === leagueId).slice(-20);
  const scoresByUser = {};
  const scoresByRound = {}; // { userId: { roundLabel: pts } }
  for (const s of db.fantasyScores.filter(s => s.leagueId === leagueId)) {
    scoresByUser[s.userId] = (scoresByUser[s.userId] || 0) + s.totalPoints;
    const fix = db.fixtures.find(f => f.id === s.fixtureId);
    if (fix) {
      const roundKey = fix.round || 'N/A';
      if (!scoresByRound[s.userId]) scoresByRound[s.userId] = {};
      scoresByRound[s.userId][roundKey] = (scoresByRound[s.userId][roundKey] || 0) + s.totalPoints;
    }
  }
  const standings = members.map(m => ({ userId: m.userId, user: m.user, points: scoresByUser[m.userId] || 0, rosterCount: m.rosterCount, budget: m.budget.remainingBudget, pointsByRound: scoresByRound[m.userId] || {} })).sort((a, b) => b.points - a.points || a.user.name.localeCompare(b.user.name));
  const lineup = db.fantasyLineups.find(l => l.leagueId === leagueId && l.userId === viewerUserId) || null;
  const marketPlan = getMarketPlan(db, leagueId, viewerUserId);
  const headToHead = computeHeadToHead(db, leagueId);
  return { league, members, session, round, rounds, myRoster, myBids, lastResults, standings, lineup, marketPlan, headToHead };
}

// ─── Router helpers ───────────────────────────────────────────────────────────
function getQuery(url)  { return Object.fromEntries(url.searchParams.entries()); }
function routeMatch(pathname, pattern) {
  const p = pathname.split('/').filter(Boolean);
  const q = pattern.split('/').filter(Boolean);
  if (p.length !== q.length) return null;
  const params = {};
  for (let i = 0; i < q.length; i++) {
    if (q[i].startsWith(':')) params[q[i].slice(1)] = decodeURIComponent(p[i]);
    else if (q[i] !== p[i]) return null;
  }
  return params;
}

// ─── Cron end-of-day sync ─────────────────────────────────────────────────────
function startCron() {
  // Free-plan policy: no live polling. We only try once the configured football day is over.
  if (!AUTO_DAILY_RESULTS_SYNC) return;
  setInterval(async () => {
    if (!CONFIG.afKey) return;
    try {
      const day = currentResultTargetDay();
      const db = await readDb();
      const alreadyOk = (db.dailyResultSyncs || []).some(r => r.day === day && ['ok', 'no_match'].includes(r.status));
      if (alreadyOk) return;
      await syncDayResults({ day, auto: true });
    } catch (_) {
      // Do not crash the game because the external data provider failed. Admin can retry manually in Data.
    }
  }, 30 * 60_000);
}

// ─── API Router ───────────────────────────────────────────────────────────────
async function apiRouter(req, res, reqUrl) {
  const pathname = reqUrl.pathname;
  const method   = req.method;
  const q        = getQuery(reqUrl);
  const ip       = req.socket?.remoteAddress || 'unknown';

  // Rate limit
  if (!checkRate(ip)) return sendJson(res, 429, { error: 'Trop de requêtes. Attends un peu.' });

  // CORS: same-origin by default. Optional allowlist for external admin tools/local testing.
  const origin = req.headers.origin ? String(req.headers.origin).replace(/\/$/, '') : '';
  if (!origin || ALLOWED_ORIGINS.includes(origin) || (NODE_ENV !== 'production' && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))) {
    res.setHeader('Access-Control-Allow-Origin', origin || '*');
  }
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
  if (method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  // ── Health ──────────────────────────────────────────────────────────────
  if (method === 'GET' && pathname === '/api/health') {
    const db = await readDb();
    return sendJson(res, 200, { ok: true, app: 'Global XI Friends — World Cup 2026', time: nowIso(), publicUrl: PUBLIC_URL || null, nodeEnv: NODE_ENV, dataDir: DATA_DIR, apis: { af: Boolean(CONFIG.afKey), fd: Boolean(CONFIG.fdKey) }, counts: { users: db.users.length, leagues: db.leagues.length, players: db.players.length, fixtures: db.fixtures.length } });
  }

  // ── Auth ────────────────────────────────────────────────────────────────
  if (method === 'POST' && pathname === '/api/auth/login') {
    const body = await readJson(req);
    return sendJson(res, 200, await withDb(async db => {
      const name = safeStr(body.name, 60);
      if (!name) throw httpError(400, 'Nom obligatoire.');
      const pin  = safeStr(body.pin, 20);
      if (!pin || pin.length < 4) throw httpError(400, 'PIN obligatoire (4 caractères minimum).');
      // Find existing user by name (case-insensitive)
      let user = db.users.find(u => u.name.toLowerCase() === name.toLowerCase());
      if (user) {
        // Existing user — verify PIN
        const expected = hashPin(user.id, pin);
        if (user.pinHash && user.pinHash !== expected) throw httpError(401, 'PIN incorrect.');
        // Set pin hash if first login without one
        if (!user.pinHash) user.pinHash = expected;
      } else {
        // New user
        user = { id: uid('user'), name, country: safeStr(body.country, 60) || 'World', flag: body.flag || countryFlag(body.country), timezone: safeStr(body.timezone, 80) || 'UTC', pinHash: '', createdAt: nowIso() };
        user.pinHash = hashPin(user.id, pin);
        db.users.push(user);
      }
      const token = createSession(db, user.id);
      return { user: publicUser(user), token };
    }));
  }

  // All subsequent routes require auth
  const db_auth = await readDb();
  const token   = getTokenFromReq(req, reqUrl);
  const authUser = findSession(db_auth, token);

  // ── Me ──────────────────────────────────────────────────────────────────
  if (method === 'GET' && pathname === '/api/me') {
    if (!authUser) return sendJson(res, 401, { error: 'Non authentifié.' });
    const db = await readDb();
    const leagues = db.leagueMembers.filter(m => m.userId === authUser.id).map(m => leagueById(db, m.leagueId)).filter(Boolean);
    return sendJson(res, 200, { user: publicUser(authUser), leagues });
  }

  if (!authUser) return sendJson(res, 401, { error: 'Non authentifié. Reconnecte-toi.' });

  // ── SSE ─────────────────────────────────────────────────────────────────
  let params = routeMatch(pathname, '/api/leagues/:leagueId/sse');
  if (method === 'GET' && params) {
    const db = await readDb();
    requireMember(db, params.leagueId, authUser.id);
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write(':ok\n\n');
    sseRegister(params.leagueId, res);
    // Keep-alive ping every 20s
    const ping = setInterval(() => { try { res.write(':ping\n\n'); } catch (_) { clearInterval(ping); } }, 20_000);
    res.on('close', () => clearInterval(ping));
    return;
  }

  // ── Leagues ──────────────────────────────────────────────────────────────
  if (method === 'POST' && pathname === '/api/leagues') {
    const body = await readJson(req);
    return sendJson(res, 201, await withDb(async db => {
      const league = { id: uid('league'), name: safeStr(body.name, 80) || 'Global XI League', inviteCode: inviteCode(), adminUserId: authUser.id, budget: clampInt(body.budget || 500, 100, 5000), rosterSize: 15, minBid: clampInt(body.minBid || 1, 1, 50), roundHours: clampInt(body.roundHours || 24, 1, 168), transferLimit: clampInt(body.transferLimit || 6, 0, 30), status: 'setup', createdAt: nowIso(), updatedAt: nowIso() };
      db.leagues.push(league);
      db.leagueMembers.push({ id: uid('mem'), leagueId: league.id, userId: authUser.id, role: 'admin', joinedAt: nowIso() });
      db.leagueBudgets.push({ id: uid('budget'), leagueId: league.id, userId: authUser.id, initialBudget: league.budget, remainingBudget: league.budget, createdAt: nowIso(), updatedAt: nowIso() });
      audit(db, league.id, authUser.id, 'league_created', { name: league.name });
      addSystemMessage(db, league.id, `Ligue "${league.name}" créée. Code invitation : ${league.inviteCode}`);
      return { league };
    }));
  }

  if (method === 'POST' && pathname === '/api/leagues/join') {
    const body = await readJson(req);
    return sendJson(res, 200, await withDb(async db => {
      const code = safeStr(body.inviteCode, 20).toUpperCase();
      const league = db.leagues.find(l => l.inviteCode === code);
      if (!league) throw httpError(404, 'Code invitation introuvable.');
      if (!memberOf(db, league.id, authUser.id)) {
        db.leagueMembers.push({ id: uid('mem'), leagueId: league.id, userId: authUser.id, role: 'member', joinedAt: nowIso() });
        db.leagueBudgets.push({ id: uid('budget'), leagueId: league.id, userId: authUser.id, initialBudget: league.budget, remainingBudget: league.budget, createdAt: nowIso(), updatedAt: nowIso() });
        audit(db, league.id, authUser.id, 'league_joined', {});
        addSystemMessage(db, league.id, `${authUser.name} ${authUser.flag} a rejoint la ligue depuis ${authUser.country || 'ailleurs'} !`);
        broadcast(league.id, 'refresh', { event: 'member_joined' });
      }
      return { league };
    }));
  }

  params = routeMatch(pathname, '/api/leagues/:leagueId');
  if (method === 'GET' && params) {
    const db = await readDb();
    return sendJson(res, 200, leagueSnapshot(db, params.leagueId, authUser.id));
  }

  // ── Players ──────────────────────────────────────────────────────────────
  if (method === 'GET' && pathname === '/api/players') {
    const db = await readDb();
    if (q.leagueId) requireMember(db, q.leagueId, authUser.id);
    const search = safeStr(q.search, 80).toLowerCase();
    const pos    = safeStr(q.position, 2);
    const risk   = safeStr(q.risk, 20).toLowerCase();
    const ratingMin = Number(q.ratingMin || 0);
    const favOnly = q.shortlisted === 'true';
    const league = q.leagueId ? leagueById(db, q.leagueId) : null;
    const ownedIds = new Set(q.leagueId ? db.playerOwnerships.filter(o => o.leagueId === q.leagueId).map(o => o.playerId) : []);
    let players = db.players.slice();
    if (search) players = players.filter(p => `${p.name} ${p.teamName} ${p.teamCountry}`.toLowerCase().includes(search));
    if (pos)    players = players.filter(p => p.position === pos);
    if (q.available === 'true') players = players.filter(p => !ownedIds.has(p.id));
    // Attach aggregated stats (goals, assists, rating) from synced matches
    const statsMap = {};
    for (const s of db.fixturePlayerStats) {
      if (!s.playerId) continue;
      if (!statsMap[s.playerId]) statsMap[s.playerId] = { goals: 0, assists: 0, apps: 0, ratings: [] };
      statsMap[s.playerId].goals   += Number(s.goalsTotal  || 0);
      statsMap[s.playerId].assists += Number(s.assists     || 0);
      if (Number(s.minutes || 0) > 0) statsMap[s.playerId].apps++;
      if (s.rating) statsMap[s.playerId].ratings.push(Number(s.rating));
    }
    players = players.map(p => {
      const st = statsMap[p.id] || {};
      const avgRating = st.ratings?.length ? (st.ratings.reduce((a, b) => a + b, 0) / st.ratings.length).toFixed(1) : null;
      return enrichPlayerForMarket(db, { ...p, owned: ownedIds.has(p.id) }, league, authUser.id, q.leagueId || '', { goals: st.goals || 0, assists: st.assists || 0, apps: st.apps || 0, avgRating });
    });
    if (risk) players = players.filter(p => p.marketRisk === risk);
    if (ratingMin) players = players.filter(p => Number(p.fantasyRating || 0) >= ratingMin);
    if (favOnly) players = players.filter(p => p.shortlisted);
    players = players.sort((a,b) => (a.owned - b.owned) || b.fantasyRating - a.fantasyRating || a.name.localeCompare(b.name)).slice(0, 300);
    return sendJson(res, 200, { players, total: players.length, marketPlan: q.leagueId ? getMarketPlan(db, q.leagueId, authUser.id) : null });
  }


  // ── Shortlist ────────────────────────────────────────────────────────────
  params = routeMatch(pathname, '/api/leagues/:leagueId/shortlist');
  if (method === 'POST' && params) {
    const body = await readJson(req);
    return sendJson(res, 200, await withDb(async db => {
      requireMember(db, params.leagueId, authUser.id);
      const playerId = safeStr(body.playerId, 100);
      if (!db.players.some(p => p.id === playerId)) throw httpError(404, 'Joueur introuvable.');
      db.shortlists = Array.isArray(db.shortlists) ? db.shortlists : [];
      if (!db.shortlists.some(x => x.leagueId === params.leagueId && x.userId === authUser.id && x.playerId === playerId)) {
        db.shortlists.push({ id: uid('short'), leagueId: params.leagueId, userId: authUser.id, playerId, createdAt: nowIso() });
      }
      return { ok: true };
    }));
  }
  params = routeMatch(pathname, '/api/leagues/:leagueId/shortlist/:playerId');
  if (method === 'DELETE' && params) {
    return sendJson(res, 200, await withDb(async db => {
      requireMember(db, params.leagueId, authUser.id);
      db.shortlists = (db.shortlists || []).filter(x => !(x.leagueId === params.leagueId && x.userId === authUser.id && x.playerId === params.playerId));
      return { ok: true };
    }));
  }

  // ── Auction ──────────────────────────────────────────────────────────────
  params = routeMatch(pathname, '/api/leagues/:leagueId/auction/start');
  if (method === 'POST' && params) {
    const body = await readJson(req);
    return sendJson(res, 201, await withDb(async db => {
      const league = requireLeague(db, params.leagueId);
      requireAdmin(db, league.id, authUser.id);
      if (db.auctionSessions.some(s => s.leagueId === league.id && s.status !== 'cancelled')) throw httpError(409, 'Session enchères déjà existante.');
      const session = { id: uid('auction'), leagueId: league.id, status: 'open', createdAt: nowIso(), updatedAt: nowIso() };
      const round   = { id: uid('round'), sessionId: session.id, leagueId: league.id, number: 1, status: 'open', openedAt: nowIso(), closesAt: new Date(Date.now() + league.roundHours * 3_600_000).toISOString(), closedAt: null };
      db.auctionSessions.push(session); db.auctionRounds.push(round);
      league.status = 'auction'; league.updatedAt = nowIso();
      addSystemMessage(db, league.id, `⚽ Round 1 ouvert ! Vous avez ${league.roundHours}h pour faire vos offres.`);
      audit(db, league.id, authUser.id, 'auction_started', {});
      broadcast(league.id, 'refresh', { event: 'auction_started' });
      return { session, round };
    }));
  }

  params = routeMatch(pathname, '/api/leagues/:leagueId/auction/next-round');
  if (method === 'POST' && params) {
    return sendJson(res, 201, await withDb(async db => {
      const league  = requireLeague(db, params.leagueId);
      requireAdmin(db, league.id, authUser.id);
      const session = db.auctionSessions.find(s => s.leagueId === league.id && s.status === 'open');
      if (!session) throw httpError(404, 'Aucune session ouverte.');
      if (db.auctionRounds.some(r => r.sessionId === session.id && r.status === 'open')) throw httpError(409, 'Round déjà ouvert.');
      const lastN = Math.max(0, ...db.auctionRounds.filter(r => r.sessionId === session.id).map(r => r.number));
      const round = { id: uid('round'), sessionId: session.id, leagueId: league.id, number: lastN + 1, status: 'open', openedAt: nowIso(), closesAt: new Date(Date.now() + league.roundHours * 3_600_000).toISOString(), closedAt: null };
      db.auctionRounds.push(round);
      addSystemMessage(db, league.id, `⚽ Round ${round.number} ouvert !`);
      audit(db, league.id, authUser.id, 'round_opened', { number: round.number });
      broadcast(league.id, 'refresh', { event: 'round_opened' });
      return { round };
    }));
  }

  params = routeMatch(pathname, '/api/leagues/:leagueId/auction/close-round');
  if (method === 'POST' && params) {
    return sendJson(res, 200, await withDb(async db => {
      const league = requireLeague(db, params.leagueId);
      requireAdmin(db, league.id, authUser.id);
      const ar = activeRound(db, league.id);
      if (!ar?.round || ar.round.status !== 'open') throw httpError(409, 'Aucun round ouvert.');
      ar.round.status = 'closing';
      const bids    = db.auctionBids.filter(b => b.roundId === ar.round.id && b.status === 'active');
      const grouped = new Map();
      for (const b of bids) { if (!grouped.has(b.playerId)) grouped.set(b.playerId, []); grouped.get(b.playerId).push(b); }
      const results = [];
      const playerIds = [...grouped.keys()].sort((a, b) => Math.max(...grouped.get(b).map(x => x.amount)) - Math.max(...grouped.get(a).map(x => x.amount)));
      for (const playerId of playerIds) {
        const player = db.players.find(p => p.id === playerId);
        if (!player) continue;
        const candidates = grouped.get(playerId).slice().sort((a, b) => {
          if (b.amount !== a.amount) return b.amount - a.amount;
          const acnt = rosterCounts(db, league.id, a.userId).total;
          const bcnt = rosterCounts(db, league.id, b.userId).total;
          if (acnt !== bcnt) return acnt - bcnt;
          return crypto.createHash('sha256').update(`${league.id}:${ar.round.id}:${playerId}:${a.userId}`).digest('hex').localeCompare(crypto.createHash('sha256').update(`${league.id}:${ar.round.id}:${playerId}:${b.userId}`).digest('hex'));
        });
        let winner = null;
        for (const c of candidates) {
          try {
            if (db.playerOwnerships.some(o => o.leagueId === league.id && o.playerId === playerId)) throw new Error('déjà pris');
            if (getBudget(db, league.id, c.userId).remainingBudget < c.amount) throw new Error('budget insuffisant');
            validateRosterFeasibility({ league, counts: rosterCounts(db, league.id, c.userId), playerPosition: player.position });
            winner = c; break;
          } catch (_) {}
        }
        if (!winner) {
          db.auctionResults.push({ id: uid('result'), leagueId: league.id, roundId: ar.round.id, playerId, winnerUserId: null, amount: 0, status: 'not_awarded', createdAt: nowIso() });
          continue;
        }
        getBudget(db, league.id, winner.userId).remainingBudget -= winner.amount;
        db.playerOwnerships.push({ id: uid('own'), leagueId: league.id, userId: winner.userId, playerId, price: winner.amount, source: 'auction', createdAt: nowIso() });
        const res_row = { id: uid('result'), leagueId: league.id, roundId: ar.round.id, playerId, winnerUserId: winner.userId, amount: winner.amount, status: 'awarded', createdAt: nowIso() };
        db.auctionResults.push(res_row); results.push(res_row);
      }
      ar.round.status = 'closed'; ar.round.closedAt = nowIso();
      for (const b of bids) b.status = 'resolved';
      const allFull = db.leagueMembers.filter(m => m.leagueId === league.id).every(m => rosterCounts(db, league.id, m.userId).total >= league.rosterSize);
      const awarded = results.filter(r => r.status === 'awarded');
      const ownerName = userId => userById(db, userId)?.name || 'Un joueur';
      const topBuy = awarded.slice().sort((a, b) => b.amount - a.amount)[0];
      if (topBuy) {
        const p = db.players.find(p => p.id === topBuy.playerId);
        addSystemMessage(db, league.id, `💸 Achat du round : ${ownerName(topBuy.winnerUserId)} prend ${p?.name || 'un joueur'} pour ${topBuy.amount} crédits.`);
      }
      const steal = awarded.map(r => ({ r, p: db.players.find(p => p.id === r.playerId) })).filter(x => x.p).sort((a, b) => (a.r.amount - suggestedPriceRange(a.p, league).min) - (b.r.amount - suggestedPriceRange(b.p, league).min))[0];
      if (steal && steal.r.amount <= suggestedPriceRange(steal.p, league).min) addSystemMessage(db, league.id, `🧠 Bon coup : ${ownerName(steal.r.winnerUserId)} récupère ${steal.p.name} sous sa cote conseillée.`);
      if (allFull) {
        ar.session.status = 'completed'; league.status = 'lineup';
        addSystemMessage(db, league.id, '🏆 Tous les effectifs sont complets ! Composez votre XI.');
      } else {
        addSystemMessage(db, league.id, `✅ Round ${ar.round.number} clôturé. ${results.length} joueur(s) attribué(s).`);
      }
      audit(db, league.id, authUser.id, 'round_closed', { round: ar.round.number, awarded: results.length });
      broadcast(league.id, 'refresh', { event: 'round_closed' });
      return { results, allFull };
    }));
  }

  // ── Bids ─────────────────────────────────────────────────────────────────

  params = routeMatch(pathname, '/api/leagues/:leagueId/auction/autocomplete');
  if (method === 'POST' && params) {
    return sendJson(res, 200, await withDb(async db => {
      requireAdmin(db, params.leagueId, authUser.id);
      const result = autoCompleteLeagueRosters(db, params.leagueId);
      addSystemMessage(db, params.leagueId, `🤖 Auto-complétion mercato : ${result.added} joueur(s) ajoutés. ${result.allFull ? 'Tout le monde peut composer son XI.' : 'Certains effectifs restent incomplets.'}`);
      broadcast(params.leagueId, 'refresh', { event: 'auction_autocomplete' });
      return result;
    }));
  }

  params = routeMatch(pathname, '/api/leagues/:leagueId/bids');
  if (method === 'POST' && params) {
    const body = await readJson(req);
    return sendJson(res, 201, await withDb(async db => {
      const league = requireLeague(db, params.leagueId);
      requireMember(db, league.id, authUser.id);
      const ar = activeRound(db, league.id);
      if (!ar?.round || ar.round.status !== 'open') throw httpError(409, 'Aucun round ouvert.');
      if (new Date(ar.round.closesAt).getTime() < Date.now()) throw httpError(409, 'Round expiré — l\'admin doit le fermer.');
      const amount   = clampInt(body.amount, 0, 1_000_000);
      const playerId = safeStr(body.playerId, 80);
      const existing = db.auctionBids.find(b => b.roundId === ar.round.id && b.userId === authUser.id && b.playerId === playerId && b.status === 'active');
      if (existing) {
        validateBid(db, league, authUser.id, playerId, amount, existing.id);
        existing.amount = amount; existing.updatedAt = nowIso();
        audit(db, league.id, authUser.id, 'bid_updated', { playerId, amount });
        return { bid: existing };
      }
      validateBid(db, league, authUser.id, playerId, amount);
      const bid = { id: uid('bid'), leagueId: league.id, sessionId: ar.session.id, roundId: ar.round.id, userId: authUser.id, playerId, amount, status: 'active', createdAt: nowIso(), updatedAt: nowIso() };
      db.auctionBids.push(bid);
      audit(db, league.id, authUser.id, 'bid_created', { playerId, amount });
      return { bid };
    }));
  }

  params = routeMatch(pathname, '/api/leagues/:leagueId/bids/:bidId');
  if (method === 'DELETE' && params) {
    return sendJson(res, 200, await withDb(async db => {
      const league = requireLeague(db, params.leagueId);
      requireMember(db, league.id, authUser.id);
      const bid = db.auctionBids.find(b => b.id === params.bidId && b.leagueId === league.id && b.userId === authUser.id && b.status === 'active');
      if (!bid) throw httpError(404, 'Offre introuvable.');
      bid.status = 'cancelled'; bid.updatedAt = nowIso();
      audit(db, league.id, authUser.id, 'bid_cancelled', { bidId: bid.id });
      return { ok: true };
    }));
  }

  // ── Lineup ───────────────────────────────────────────────────────────────
  params = routeMatch(pathname, '/api/leagues/:leagueId/lineup');
  if (method === 'POST' && params) {
    const body = await readJson(req);
    return sendJson(res, 200, await withDb(async db => {
      const league  = requireLeague(db, params.leagueId);
      requireMember(db, league.id, authUser.id);
      // Global V1 deadline: once the first imported fixture has kicked off, lineups lock for non-admins.
      // This keeps the rules simple and avoids late lineup manipulation.
      const member = requireMember(db, league.id, authUser.id);
      const firstFixture = db.fixtures
        .filter(f => f.date)
        .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime())[0];
      if (firstFixture && Date.now() >= new Date(firstFixture.date).getTime() && member.role !== 'admin') {
        throw httpError(409, 'Composition bloquée — le premier match importé a déjà commencé.');
      }
      const starters = Array.isArray(body.starterPlayerIds) ? body.starterPlayerIds.map(String) : [];
      const bench    = Array.isArray(body.benchPlayerIds)   ? body.benchPlayerIds.map(String)   : [];
      const captain  = safeStr(body.captainPlayerId, 80);
      if (starters.length !== 11) throw httpError(400, 'Il faut exactement 11 titulaires.');
      if (new Set([...starters, ...bench]).size !== starters.length + bench.length) throw httpError(400, 'Doublon dans la composition.');
      if (!starters.includes(captain)) throw httpError(400, 'Le capitaine doit être titulaire.');
      const ownedIds = new Set(getRoster(db, league.id, authUser.id).map(o => o.playerId));
      for (const pid of [...starters, ...bench]) if (!ownedIds.has(pid)) throw httpError(403, 'Joueur non dans ton effectif.');
      const starterPlayers = starters.map(pid => db.players.find(p => p.id === pid)).filter(Boolean);
      const formation = lineupFormationIsValid(starterPlayers);
      if (!formation.ok) throw httpError(400, formation.reason);
      let row = db.fantasyLineups.find(l => l.leagueId === league.id && l.userId === authUser.id);
      const formStr = `${formation.counts.D}-${formation.counts.M}-${formation.counts.F}`;
      if (!row) {
        row = { id: uid('lineup'), leagueId: league.id, userId: authUser.id, starterPlayerIds: starters, benchPlayerIds: bench, captainPlayerId: captain, formation: formStr, createdAt: nowIso(), updatedAt: nowIso() };
        db.fantasyLineups.push(row);
      } else {
        Object.assign(row, { starterPlayerIds: starters, benchPlayerIds: bench, captainPlayerId: captain, formation: formStr, updatedAt: nowIso() });
      }
      audit(db, league.id, authUser.id, 'lineup_saved', { formation: formStr });
      broadcast(league.id, 'refresh', { event: 'lineup_saved', userId: authUser.id });
      return { lineup: row };
    }));
  }

  // ── Transfers ────────────────────────────────────────────────────────────
  params = routeMatch(pathname, '/api/leagues/:leagueId/transfers');
  if (method === 'POST' && params) {
    const body = await readJson(req);
    return sendJson(res, 201, await withDb(async db => {
      const league = requireLeague(db, params.leagueId);
      requireMember(db, league.id, authUser.id);
      if (league.status !== 'lineup') throw httpError(409, 'Les transferts sont ouverts uniquement après les enchères.');
      const transferLimit = Number(league.transferLimit ?? 6);
      const usedTransfers = db.transfers.filter(t => t.leagueId === league.id && t.userId === authUser.id).length;
      if (usedTransfers >= transferLimit) throw httpError(409, `Quota transferts atteint (${usedTransfers}/${transferLimit}).`);
      const outId = safeStr(body.outPlayerId, 80);
      const inId  = safeStr(body.inPlayerId,  80);
      const own   = db.playerOwnerships.find(o => o.leagueId === league.id && o.userId === authUser.id && o.playerId === outId);
      if (!own) throw httpError(403, 'Tu ne possèdes pas ce joueur.');
      const playerIn = db.players.find(p => p.id === inId);
      if (!playerIn) throw httpError(404, 'Joueur entrant introuvable.');
      if (db.playerOwnerships.some(o => o.leagueId === league.id && o.playerId === inId)) throw httpError(409, 'Ce joueur est déjà pris dans la ligue.');
      const playerOut = db.players.find(p => p.id === outId);
      if (playerOut?.position !== playerIn.position) throw httpError(400, `Les postes doivent correspondre (${playerOut?.position} → ${playerIn.position}).`);
      // Execute transfer
      own.playerId = inId; own.source = 'transfer'; own.updatedAt = nowIso();
      // Update lineup if player was in it
      const lineup = db.fantasyLineups.find(l => l.leagueId === league.id && l.userId === authUser.id);
      if (lineup) {
        lineup.starterPlayerIds = lineup.starterPlayerIds.map(id => id === outId ? inId : id);
        lineup.benchPlayerIds   = lineup.benchPlayerIds.map(id => id === outId ? inId : id);
        if (lineup.captainPlayerId === outId) lineup.captainPlayerId = lineup.starterPlayerIds[0] || '';
        lineup.updatedAt = nowIso();
      }
      db.transfers.push({ id: uid('tr'), leagueId: league.id, userId: authUser.id, fromPlayerId: outId, toPlayerId: inId, createdAt: nowIso() });
      addSystemMessage(db, league.id, `🔄 ${authUser.name} transfère ${playerOut?.name} → ${playerIn?.name}`);
      audit(db, league.id, authUser.id, 'transfer', { out: playerOut?.name, in: playerIn?.name });
      broadcast(league.id, 'refresh', { event: 'transfer' });
      return { ok: true };
    }));
  }

  // ── Scores ───────────────────────────────────────────────────────────────
  params = routeMatch(pathname, '/api/leagues/:leagueId/scores/recalculate');
  if (method === 'POST' && params) {
    return sendJson(res, 200, await withDb(async db => {
      requireAdmin(db, params.leagueId, authUser.id);
      const count = recalculateLeagueScores(db, params.leagueId);
      addSystemMessage(db, params.leagueId, `📊 Scores recalculés (${count} entrées).`);
      broadcast(params.leagueId, 'scores_updated', { count });
      return { count };
    }));
  }

  params = routeMatch(pathname, '/api/leagues/:leagueId/scores');
  if (method === 'GET' && params) {
    const db = await readDb();
    requireMember(db, params.leagueId, authUser.id);
    const userId = q.userId || authUser.id;
    const scores = db.fantasyScores.filter(s => s.leagueId === params.leagueId && s.userId === userId)
      .map(s => ({ ...s, player: db.players.find(p => p.id === s.playerId), fixture: db.fixtures.find(f => f.id === s.fixtureId) }));
    return sendJson(res, 200, { scores });
  }

  // ── Chat ──────────────────────────────────────────────────────────────────
  params = routeMatch(pathname, '/api/leagues/:leagueId/chat');
  if (method === 'GET' && params) {
    const db = await readDb();
    requireMember(db, params.leagueId, authUser.id);
    const messages = db.chatMessages.filter(m => m.leagueId === params.leagueId).slice(-100).map(m => ({ ...m, user: m.userId ? publicUser(userById(db, m.userId)) : null }));
    return sendJson(res, 200, { messages });
  }

  params = routeMatch(pathname, '/api/leagues/:leagueId/chat');
  if (method === 'POST' && params) {
    const body = await readJson(req);
    return sendJson(res, 201, await withDb(async db => {
      requireMember(db, params.leagueId, authUser.id);
      const text = safeStr(body.text, 500);
      if (!text) throw httpError(400, 'Message vide.');
      const msg = { id: uid('msg'), leagueId: params.leagueId, userId: authUser.id, type: 'user', text, createdAt: nowIso() };
      db.chatMessages.push(msg);
      broadcast(params.leagueId, 'chat', { message: { ...msg, user: publicUser(authUser) } });
      return { message: msg };
    }));
  }

  // ── Data / API sync ──────────────────────────────────────────────────────
  if (method === 'GET' && pathname === '/api/data') {
    const db = await readDb();
    return sendJson(res, 200, {
      config: { af: Boolean(CONFIG.afKey), fd: Boolean(CONFIG.fdKey), afLeague: CONFIG.afLeague, season: CONFIG.afSeason, fdComp: CONFIG.fdComp },
      policy: { mode: 'end_of_day_only', timezone: RESULTS_DAY_TIMEZONE, syncHour: RESULTS_SYNC_HOUR, matchGraceMinutes: RESULTS_MATCH_GRACE_MIN, autoDailySync: AUTO_DAILY_RESULTS_SYNC, maxFixturesPerDay: RESULTS_MAX_FIXTURES_DAY },
      apiUsage: getApiBudgetSnapshot(db),
      dailyResultSyncs: (db.dailyResultSyncs || []).slice(0, 10),
      importLogs: (db.importLogs || []).slice(0, 10),
      counts: { teams: db.teams.length, players: db.players.length, fixtures: db.fixtures.length, events: db.fixtureEvents.length, stats: db.fixturePlayerStats.length, seededFixtures: db.fixtures.filter(f => f.source === 'fifa-seed').length, apiLinkedFixtures: db.fixtures.filter(f => f.source === 'api-football').length },
      syncLogs: db.apiSyncLogs.slice(0, 20),
    });
  }

  if (method === 'POST' && pathname === '/api/data/seed-worldcup-2026') {
    return sendJson(res, 200, await withDb(async db => seedBundledWorldCup2026(db, { force: true })));
  }
  if (method === 'POST' && pathname === '/api/data/import-players-csv') {
    const body = await readJson(req);
    return sendJson(res, 200, await withDb(async db => importPlayersCsv(db, String(body.csv || ''), { source: safeStr(body.source || 'manual-csv', 80) })));
  }

  if (method === 'POST' && pathname === '/api/data/sync-fixtures-af') {
    return sendJson(res, 200, await syncAFFixtures());
  }
  if (method === 'POST' && pathname === '/api/data/sync-fixtures-fd') {
    return sendJson(res, 200, await syncFDFixtures());
  }
  if (method === 'POST' && pathname === '/api/data/sync-squads') {
    return sendJson(res, 200, await syncAFSquads());
  }
  if (method === 'POST' && pathname === '/api/data/sync-day-results') {
    const body = await readJson(req);
    return sendJson(res, 200, await syncDayResults({ day: safeStr(body.day || '', 20) || currentResultTargetDay(), force: Boolean(body.force), auto: false }));
  }
  if (method === 'POST' && pathname === '/api/data/sync-fixture-details') {
    throw httpError(409, 'Sync match par match désactivée : l’app utilise maintenant uniquement la synchronisation de fin de journée.');
  }

  if (method === 'GET' && pathname === '/api/fixtures') {
    const db = await readDb();
    let fixtures = db.fixtures.slice().sort((a, b) => String(a.date).localeCompare(String(b.date)));
    if (q.upcoming === 'true') fixtures = fixtures.filter(f => !['FT', 'AET', 'PEN'].includes(f.statusShort));
    return sendJson(res, 200, { fixtures: fixtures.slice(0, 400) });
  }

  return sendJson(res, 404, { error: 'Route introuvable.' });
}

// ─── Main handler ─────────────────────────────────────────────────────────────
async function handle(req, res) {
  try {
    const reqUrl = new URL(req.url, `http://${req.headers.host}`);
    if (reqUrl.pathname.startsWith('/api/')) return await apiRouter(req, res, reqUrl);
    return sendStatic(req, res, reqUrl.pathname);
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error('[ERROR]', err.message, err.details || '');
    sendJson(res, status, { error: err.message || 'Erreur serveur.', details: err.details });
  }
}

function loadDotEnv(file) {
  try {
    if (!fs.existsSync(file)) return;
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const idx = t.indexOf('=');
      if (idx === -1) continue;
      const k = t.slice(0, idx).trim();
      let v = t.slice(idx + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (!process.env[k]) process.env[k] = v;
    }
  } catch (_) {}
}


function localNetworkUrls(port) {
  const urls = [];
  for (const net of Object.values(os.networkInterfaces())) {
    for (const addr of net || []) {
      if (addr.family === 'IPv4' && !addr.internal) urls.push(`http://${addr.address}:${port}`);
    }
  }
  return urls;
}

// ─── Start ────────────────────────────────────────────────────────────────────
ensureDb().then(() => {
  startCron();
  http.createServer(handle).listen(PORT, HOST, () => {
    console.log(`\n⚽  Global XI Friends — World Cup 2026`);
    console.log(`   Local:   http://localhost:${PORT}`);
    if (PUBLIC_URL) {
      console.log(`   Public:  ${PUBLIC_URL}`);
      console.log(`   iPhone:  ouvrir l'URL publique HTTPS, puis Partager → Ajouter à l'écran d'accueil`);
    } else {
      const urls = localNetworkUrls(PORT);
      if (urls.length) {
        console.log(`   iPhone:  ${urls[0]}  (test même Wi‑Fi uniquement)`);
        for (const extra of urls.slice(1)) console.log(`            ${extra}`);
      } else {
        console.log(`   iPhone:  aucune IP réseau détectée — vérifie le Wi‑Fi.`);
      }
    }
    console.log(`   Host: ${HOST}`);
    console.log(`   Data: ${DATA_DIR}${NODE_ENV === 'production' && !process.env.DATA_DIR ? '  ⚠ DATA_DIR non défini : stockage probablement éphémère' : ''}`);
    console.log(`   API-Football: ${CONFIG.afKey ? '✓ configurée' : '✗ manquante (API_FOOTBALL_KEY)'}`);
    console.log(`   football-data.org: ${CONFIG.fdKey ? '✓ configurée' : '○ optionnelle (FD_KEY)'}`);
    console.log(`   Résultats: fin de journée uniquement (${RESULTS_DAY_TIMEZONE} à ${RESULTS_SYNC_HOUR}:00, auto=${AUTO_DAILY_RESULTS_SYNC ? 'on' : 'off'})\n`);
  });
}).catch(err => { console.error('Cannot start:', err); process.exit(1); });
