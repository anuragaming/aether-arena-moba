// Headless simulation test: runs the authoritative room core (the same code
// that runs inside the Cloudflare Durable Object) with only bots + one fake
// human client, for 180 in-game seconds, and asserts invariants.
import { createRoomCore } from '../public/js/roomCore.js';

let lastSnap = null;
let welcome = null;
const core = createRoomCore();
const me = core.addClient('tester', (msg) => {
  if (msg.t === 'welcome') welcome = msg;
  if (msg.t === 'state') lastSnap = msg.snap;
}, { name: 'Tester', hero: 'mage' });

let ok = true;
function assert(cond, label, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label} ${extra}`);
  if (!cond) ok = false;
}

assert(!!me, 'client added to a slot');
assert(welcome && welcome.team === 0, 'first player joins blue team', JSON.stringify(welcome));

// walk toward mid + attack, cast Q occasionally
const dt = 0.05;
let sawMinions = false, sawProjectile = false, sawLevel = false, sawEvents = false;
for (let step = 0; step < 180 / dt; step++) {
  const h = core.state.heroes[me.slot];
  const input = {
    mx: 0.3, mz: -0.3,
    ax: 0.7, az: -0.7,
    gx: 10, gz: -10,
    attack: step % 3 === 0,
    cast: step % 120 === 0 ? ['Q'] : undefined,
  };
  core.handleMessage('tester', { t: 'input', input });
  core.tick(dt);
  core.broadcast();
  if (lastSnap) {
    if (lastSnap.minions.length > 0) sawMinions = true;
    if (lastSnap.projectiles.length > 0) sawProjectile = true;
    for (const hh of lastSnap.heroes) if (hh.level > 1) sawLevel = true;
    for (const hh of lastSnap.heroes) {
      for (const v of [hh.x, hh.z, hh.hp, hh.mana]) {
        if (!Number.isFinite(v)) { assert(false, `NaN detected on hero ${hh.name}`); }
      }
    }
    for (const m of lastSnap.minions) {
      if (!Number.isFinite(m.x) || !Number.isFinite(m.z)) assert(false, 'NaN minion position');
      if (Math.abs(m.x) > 62 || Math.abs(m.z) > 62) assert(false, `minion escaped map: ${m.x},${m.z}`);
    }
  }
}

assert(sawMinions, 'minion waves spawn and march');
assert(sawProjectile, 'projectiles are produced (basic attacks / abilities)');
assert(core.state.heroes.some((h) => h.level > 1), 'heroes gain levels from combat');
assert(core.state.heroes.every((h) => h.hp >= 0 && h.hp <= h.maxHp + 1), 'hero HP stays in range');
assert(core.state.towers.length === 14, '12 lane towers + 2 nexus exist', `got ${core.state.towers.length}`);
assert(core.state.monsters.length === 9, '9 jungle camps incl. dragon', `got ${core.state.monsters.length}`);
assert(core.state.time > 170, 'simulation advanced ~180s', `t=${core.state.time.toFixed(1)}`);
const aliveMinions = core.state.minions.length;
console.log(`INFO  minions alive at end: ${aliveMinions}, kills blue/red: ${core.state.teamKills.join('/')}, tower hp sample: ${core.state.towers.slice(0, 3).map((t) => Math.ceil(t.hp)).join(',')}`);

// Shop: teleport tester to base, grant gold, buy an item away from base first (must fail), then at base (must succeed)
const h = core.state.heroes[me.slot];
h.hp = heroMaxHp(h);
h.gold = 5000;
function heroMaxHp(hero) { return hero.maxHp; }
h.x = 0; h.z = 0;
let toasts = [];
core.clients.get('tester').send = (m) => { if (m.t === 'toast') toasts.push(m.text); };
core.handleMessage('tester', { t: 'buy', item: 'sword' });
assert(toasts.some((t) => /căn cứ/.test(t)), 'shop blocked away from base', toasts.join(' | '));
h.x = -50; h.z = 50;
core.handleMessage('tester', { t: 'buy', item: 'sword' });
assert((h.items.sword || 0) >= 1, 'shop purchase works at base');

// Ping + restart guards do not crash
core.handleMessage('tester', { t: 'ping', x: 0, z: 0 });
core.handleMessage('tester', { t: 'restart' }); // ignored while playing
assert(core.state.phase === 'playing', 'restart ignored mid-match');

// Second human joins red (fewer humans) and replaces a bot
const red = core.addClient('tester2', () => {}, { name: 'RedPlayer', hero: 'archer' });
assert(!!red && red.team === 1, 'second player joins red team', red ? `team=${red.team}` : 'null');
assert(core.state.heroes[red.slot].human, 'red slot now human-controlled');
core.removeClient('tester2');
assert(!core.state.heroes[red.slot].human, 'leaving player slot falls back to bot');

core.removeClient('tester');
assert(core.isEmpty(), 'room empty after all clients leave');

console.log(ok ? '\nALL TESTS PASSED' : '\nSOME TESTS FAILED');
process.exit(ok ? 0 : 1);
