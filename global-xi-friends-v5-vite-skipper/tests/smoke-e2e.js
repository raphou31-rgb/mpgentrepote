'use strict';

const { spawn } = require('child_process');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const PORT = 3187;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = path.join(os.tmpdir(), `gxf-test-${Date.now()}`);

async function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function request(method, url, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(BASE + url, { method, headers, body: body == null ? undefined : JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${url} -> ${res.status}: ${data.error || JSON.stringify(data)}`);
  return data;
}

function player(id, name, pos, team = 'Test FC') {
  return {
    id, externalId: id, name, firstname: '', lastname: name, age: 25, number: null,
    position: pos, teamId: 'team_test', teamName: team, teamCountry: 'Testland', photo: '', injured: false,
    source: 'test', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
}

async function waitForHealth() {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return;
    } catch (_) {}
    await sleep(150);
  }
  throw new Error('Server did not start');
}

async function readDb() {
  return JSON.parse(await fs.readFile(path.join(DATA_DIR, 'db.json'), 'utf8'));
}
async function writeDb(db) {
  await fs.writeFile(path.join(DATA_DIR, 'db.json'), JSON.stringify(db, null, 2));
}

(async () => {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR }, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout.on('data', d => process.stdout.write(String(d)));
  server.stderr.on('data', d => process.stderr.write(String(d)));

  try {
    await waitForHealth();

    const a = await request('POST', '/api/auth/login', { name: 'Raph Test', pin: '1234', country: 'France', flag: '🇫🇷' });
    const b = await request('POST', '/api/auth/login', { name: 'David Test', pin: '5678', country: 'Israel', flag: '🇮🇱' });
    assert(a.token && b.token, 'tokens created');

    const leagueRes = await request('POST', '/api/leagues', { name: 'Smoke League', budget: 500, minBid: 1, roundHours: 24 }, a.token);
    const league = leagueRes.league;
    await request('POST', '/api/leagues/join', { inviteCode: league.inviteCode }, b.token);

    // Inject test-only players. The app itself ships with no fake sports data.
    const db = await readDb();
    db.teams.push({ id: 'team_test', externalId: 'team_test', name: 'Test FC', country: 'Testland', logo: '', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    const rosterA = [
      ...['G1','G2'].map((x,i)=>player(`a_${x}`, `A Keeper ${i+1}`, 'G')),
      ...['D1','D2','D3','D4','D5'].map((x,i)=>player(`a_${x}`, `A Defender ${i+1}`, 'D')),
      ...['M1','M2','M3','M4','M5'].map((x,i)=>player(`a_${x}`, `A Mid ${i+1}`, 'M')),
      ...['F1','F2','F3'].map((x,i)=>player(`a_${x}`, `A Forward ${i+1}`, 'F')),
    ];
    const rosterB = [
      ...['G1','G2'].map((x,i)=>player(`b_${x}`, `B Keeper ${i+1}`, 'G')),
      ...['D1','D2','D3','D4','D5'].map((x,i)=>player(`b_${x}`, `B Defender ${i+1}`, 'D')),
      ...['M1','M2','M3','M4','M5'].map((x,i)=>player(`b_${x}`, `B Mid ${i+1}`, 'M')),
      ...['F1','F2','F3'].map((x,i)=>player(`b_${x}`, `B Forward ${i+1}`, 'F')),
    ];
    db.players.push(...rosterA, ...rosterB);
    await writeDb(db);

    await request('POST', `/api/leagues/${league.id}/auction/start`, {}, a.token);
    for (const p of rosterA) await request('POST', `/api/leagues/${league.id}/bids`, { playerId: p.id, amount: 1 }, a.token);
    for (const p of rosterB) await request('POST', `/api/leagues/${league.id}/bids`, { playerId: p.id, amount: 1 }, b.token);
    const close = await request('POST', `/api/leagues/${league.id}/auction/close-round`, {}, a.token);
    assert.strictEqual(close.allFull, true, 'all rosters full after auction close');

    const snapA = await request('GET', `/api/leagues/${league.id}`, null, a.token);
    assert.strictEqual(snapA.myRoster.length, 15, 'admin roster has 15 players');
    assert.strictEqual(snapA.league.status, 'lineup', 'league moved to lineup');

    const startersA = ['a_G1','a_D1','a_D2','a_D3','a_D4','a_M1','a_M2','a_M3','a_M4','a_F1','a_F2'];
    const benchA = rosterA.map(p => p.id).filter(id => !startersA.includes(id));
    await request('POST', `/api/leagues/${league.id}/lineup`, { starterPlayerIds: startersA, benchPlayerIds: benchA, captainPlayerId: 'a_F1' }, a.token);
    const startersB = ['b_G1','b_D1','b_D2','b_D3','b_D4','b_M1','b_M2','b_M3','b_M4','b_F1','b_F2'];
    const benchB = rosterB.map(p => p.id).filter(id => !startersB.includes(id));
    await request('POST', `/api/leagues/${league.id}/lineup`, { starterPlayerIds: startersB, benchPlayerIds: benchB, captainPlayerId: 'b_F1' }, b.token);

    const db2 = await readDb();
    db2.fixtures.push({ id: 'fix_1', externalId: 'fx_1', source: 'test', date: '2099-06-01T18:00:00Z', statusShort: 'FT', round: 'Test Round', homeTeamExternalId: 'team_test', awayTeamExternalId: 'team_test2', homeTeamName: 'Test FC', awayTeamName: 'Other FC', homeGoals: 2, awayGoals: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    db2.fixturePlayerStats.push(
      { id:'fps_1', fixtureId:'fix_1', playerId:'a_F1', teamExternalId:'team_test', minutes:90, position:'F', goalsTotal:1, assists:0, yellow:0, red:0, penaltySaved:0, createdAt:new Date().toISOString() },
      { id:'fps_2', fixtureId:'fix_1', playerId:'a_M1', teamExternalId:'team_test', minutes:90, position:'M', goalsTotal:0, assists:1, yellow:0, red:0, penaltySaved:0, createdAt:new Date().toISOString() },
      { id:'fps_3', fixtureId:'fix_1', playerId:'a_G1', teamExternalId:'team_test', minutes:90, position:'G', goalsTotal:0, assists:0, yellow:0, red:0, penaltySaved:0, createdAt:new Date().toISOString() },
      { id:'fps_4', fixtureId:'fix_1', playerId:'b_F1', teamExternalId:'team_test2', minutes:90, position:'F', goalsTotal:0, assists:0, yellow:1, red:0, penaltySaved:0, createdAt:new Date().toISOString() }
    );
    await writeDb(db2);

    const recalc = await request('POST', `/api/leagues/${league.id}/scores/recalculate`, {}, a.token);
    assert(recalc.count >= 4, 'scores created');
    const snapAfter = await request('GET', `/api/leagues/${league.id}`, null, a.token);
    assert(snapAfter.standings[0].points > 0, 'leader has points');
    assert(snapAfter.standings.some(r => r.pointsByRound && r.pointsByRound['Test Round'] != null), 'round split exists');

    console.log('\n✅ smoke-e2e passed');
  } finally {
    server.kill('SIGTERM');
    await sleep(200);
    await fs.rm(DATA_DIR, { recursive: true, force: true });
  }
})().catch(err => {
  console.error('\n❌ smoke-e2e failed');
  console.error(err);
  process.exit(1);
});
