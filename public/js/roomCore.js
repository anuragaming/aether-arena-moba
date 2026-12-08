// Authoritative room simulation. Pure JS: runs in the Cloudflare Worker
// (inside a Durable Object) for online matches and in the browser tab for
// local bot mode. No DOM, no Three.js, no Node APIs.
import {
  WORLD, TEAM_BLUE, TEAM_RED, BASES, LANES, LANE_NAMES, towerDefs, CAMPS, MONSTERS,
  HEROES, ITEMS, BOT_NAMES, SLOT_ROLES, TUNING, clamp, dist2, len,
} from './sim.js';

let uidCounter = 1;
const uid = (p) => `${p}${uidCounter++}`;

function lanePathFor(lane, team) {
  const path = LANES[lane];
  return team === TEAM_BLUE ? path : [...path].reverse();
}

function pointAlong(path, d) {
  // point at distance d along polyline path
  let remain = d;
  for (let i = 0; i < path.length - 1; i++) {
    const a = path[i], b = path[i + 1];
    const seg = Math.hypot(b.x - a.x, b.z - a.z);
    if (remain <= seg) {
      const t = seg === 0 ? 0 : remain / seg;
      return { x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t };
    }
    remain -= seg;
  }
  return path[path.length - 1];
}

function totalLen(path) {
  let s = 0;
  for (let i = 0; i < path.length - 1; i++) s += Math.hypot(path[i + 1].x - path[i].x, path[i + 1].z - path[i].z);
  return s;
}

export function createRoomCore(opts = {}) {
  const state = {
    // 'normal' = 3-lane rift with jungle. 'aram' = single mid lane, no jungle,
    // start at level 3, shop only while dead, health relics on the lane.
    // (Original ruleset inspired by the ARAM genre — no copied assets/code.)
    mode: opts.mode === 'aram' ? 'aram' : 'normal',
    time: 0,
    phase: 'playing', // playing | ended
    winner: null,
    heroes: [],       // 10 slots
    minions: [],
    towers: [],
    monsters: [],     // one per camp (empty in aram)
    relics: [],       // health relics (aram only)
    projectiles: [],
    events: [],       // drained each broadcast tick
    waveTimer: 4,
    teamBuff: [null, null], // {until, label}
    teamKills: [0, 0],
    started: false,
  };

  const core = {
    state,
    clients: new Map(), // clientId -> {send, slot, name, hero}

    addClient(clientId, send, profile = {}) {
      const name = (profile.name || 'Người Chơi').toString().slice(0, 18) || 'Người Chơi';
      const heroId = HEROES[profile.hero] ? profile.hero : 'warrior';
      // Pick the team with fewer humans, then a free slot on it.
      const humanCount = [0, 1].map((t) => [...state.heroes].filter((h) => h.team === t && h.human).length);
      const preferredTeam = humanCount[0] <= humanCount[1] ? TEAM_BLUE : TEAM_RED;
      let slotHero = state.heroes.find((h) => h.team === preferredTeam && !h.human)
        || state.heroes.find((h) => !h.human);
      if (!slotHero) return null;
      slotHero.human = true;
      slotHero.name = name;
      slotHero.heroId = heroId;
      slotHero.clientId = clientId;
      slotHero.input = { mx: 0, mz: 0, ax: 0, az: -1, attack: false };
      slotHero.castQueue = [];
      this.clients.set(clientId, { send, slot: slotHero.slot, name, hero: heroId, pingAt: 0 });
      send({ t: 'welcome', slot: slotHero.slot, team: slotHero.team, hero: heroId, name });
      this.pushEvent({ kind: 'join', text: `${name} đã vào trận!`, team: slotHero.team });
      return slotHero;
    },

    removeClient(clientId) {
      const c = this.clients.get(clientId);
      if (!c) return;
      const h = state.heroes[c.slot];
      if (h && h.clientId === clientId) {
        h.human = false;
        h.clientId = null;
        h.name = BOT_NAMES[h.slot] || 'Bot';
        h.input = { mx: 0, mz: 0, ax: 0, az: -1, attack: false };
        this.pushEvent({ kind: 'leave', text: `${c.name} đã rời trận — bot sẽ thay thế`, team: h.team });
      }
      this.clients.delete(clientId);
    },

    isEmpty() { return this.clients.size === 0; },

    handleMessage(clientId, msg) {
      const c = this.clients.get(clientId);
      if (!c || !msg || typeof msg !== 'object') return;
      const h = state.heroes[c.slot];
      if (!h) return;
      if (msg.t === 'input' && msg.input) {
        const i = msg.input;
        h.input = {
          mx: clamp(+i.mx || 0, -1, 1), mz: clamp(+i.mz || 0, -1, 1),
          ax: +i.ax || 0, az: +i.az || 0, attack: !!i.attack,
          gx: (i.gx !== null && i.gx !== undefined && Number.isFinite(+i.gx)) ? +i.gx : null,
          gz: (i.gz !== null && i.gz !== undefined && Number.isFinite(+i.gz)) ? +i.gz : null,
        };
        if (Array.isArray(i.cast)) h.castQueue.push(...i.cast.filter((s) => ['Q', 'W', 'E', 'R'].includes(s)));
      } else if (msg.t === 'buy' && ITEMS[msg.item]) {
        buyItem(state, h, msg.item, (m) => c.send({ t: 'toast', text: m }));
      } else if (msg.t === 'ping') {
        this.pushEvent({ kind: 'ping', x: +msg.x || h.x, z: +msg.z || h.z, team: h.team, by: h.name, label: msg.label || 'ping' });
      } else if (msg.t === 'restart' && state.phase === 'ended') {
        resetMatch(state);
        this.pushEvent({ kind: 'announce', text: 'Trận đấu mới bắt đầu!', big: true });
        this.broadcast();
      }
    },

    pushEvent(ev) { state.events.push(ev); },

    broadcast() {
      const snap = this.snapshot();
      const events = state.events.splice(0, state.events.length);
      for (const c of this.clients.values()) {
        try { c.send(events.length ? { t: 'state', snap, events } : { t: 'state', snap }); } catch { /* dead socket */ }
      }
    },

    snapshot() {
      return {
        mode: state.mode,
        time: state.time, phase: state.phase, winner: state.winner,
        teamKills: state.teamKills,
        teamBuff: state.teamBuff.map((b) => (b && b.until > state.time ? { label: b.label, until: b.until } : null)),
        heroes: state.heroes.map((h) => ({
          id: h.slot, slot: h.slot, name: h.name, hero: h.heroId, team: h.team, role: h.role,
          x: r2(h.x), z: r2(h.z), face: r2(h.face), faceZ: r2(h.faceZ),
          hp: Math.ceil(h.hp), maxHp: Math.ceil(h.maxHp),
          mana: Math.floor(h.mana), maxMana: Math.ceil(h.maxMana),
          level: h.level, gold: Math.floor(h.gold), kills: h.kills, deaths: h.deaths, cs: h.cs || 0,
          alive: h.hp > 0, respawnIn: h.hp > 0 ? 0 : Math.max(0, +(h.respawnAt - state.time).toFixed(1)),
          human: h.human,
          cds: { Q: cdLeft(h, 'Q'), W: cdLeft(h, 'W'), E: cdLeft(h, 'E'), R: cdLeft(h, 'R') },
          items: { ...h.items },
          buff: h.buffUntil > state.time ? +(h.buffUntil - state.time).toFixed(1) : 0,
          attacking: h.attackAnimAt > state.time - 0.35,
          deadAt: h.hp > 0 ? 0 : h.deadAt,
        })),
        minions: state.minions.map((m) => ({ id: m.id, team: m.team, kind: m.kind, x: r2(m.x), z: r2(m.z), hp: Math.ceil(m.hp), maxHp: m.maxHp, face: r2(m.face) })),
        monsters: state.monsters.map((m) => ({
          id: m.id, kind: m.kind, x: r2(m.x), z: r2(m.z), hp: Math.ceil(m.hp), maxHp: m.maxHp,
          alive: m.hp > 0, respawnIn: m.hp > 0 ? 0 : Math.max(0, +(m.respawnAt - state.time).toFixed(1)),
          aggro: !!m.aggroTarget,
        })),
        towers: state.towers.map((tw) => ({
          id: tw.id, team: tw.team, lane: tw.lane, tier: tw.tier, x: tw.x, z: tw.z,
          hp: Math.ceil(tw.hp), maxHp: tw.maxHp, alive: tw.hp > 0,
          vulnerable: isTowerVulnerable(state, tw),
        })),
        nexus: state.towers.filter((t) => t.id.startsWith('nexus')).map((t) => ({
          team: t.team, hp: Math.ceil(t.hp), maxHp: t.maxHp, alive: t.hp > 0,
          vulnerable: isNexusVulnerable(state, t.team), x: t.x, z: t.z,
        })),
        projectiles: state.projectiles.map((p) => ({ id: p.id, x: r2(p.x), z: r2(p.z), kind: p.kind, heroKind: p.heroKind || '', team: p.team, vx: r2(p.vx), vz: r2(p.vz) })),
        relics: state.relics.map((r) => ({ id: r.id, x: r.x, z: r.z, active: r.active, respawnIn: r.active ? 0 : Math.max(0, +(r.respawnAt - state.time).toFixed(1)) })),
      };
    },

    tick(dt) {
      if (state.phase !== 'playing') { stepFxOnly(state, dt); return; }
      state.time += dt;
      heroTick(state, dt);
      minionTick(state, dt);
      monsterTick(state, dt);
      projectileTick(state, dt);
      towerTick(state, dt);
      spawnTick(state, dt);
      regenTick(state, dt);
      relicTick(state, dt);
    },
  };

  initMatch(state);
  core.reset = () => { resetMatch(state); };
  return core;
}

const r2 = (v) => Math.round(v * 100) / 100;
function cdLeft(h, slot) { return Math.max(0, +(h.cds[slot] - stateTimeOf(h)).toFixed(2)); }
// cds store absolute ready-at times based on hero._now mirrored below.
function stateTimeOf(h) { return h._now || 0; }

// ---------- match setup ----------

function makeHeroStats(heroId, level, items) {
  const base = HEROES[heroId];
  const lv = level - 1;
  let ad = base.ad + lv * 5;
  let maxHp = base.hp + lv * 85;
  let armor = base.armor + lv * 2.5;
  let speed = base.speed;
  let lifesteal = 0;
  let cdr = 0;
  ad += (items.sword || 0) * 12 + (items.tome || 0) * 10;
  maxHp += (items.ruby || 0) * 130;
  speed += (items.boots || 0) * 0.55;
  lifesteal = (items.fang || 0) * 0.08;
  cdr = Math.min(0.3, (items.tome || 0) * 0.04);
  armor += (items.armor || 0) * 16;
  return { ad, maxHp, armor, speed, lifesteal, cdr };
}

function initMatch(state) {
  const aram = state.mode === 'aram';
  const startLevel = aram ? 3 : 1;
  uidCounter = 1;
  state.time = 0; state.phase = 'playing'; state.winner = null;
  state.minions = []; state.projectiles = []; state.events = [];
  state.waveTimer = aram ? 2 : 4; state.teamKills = [0, 0]; state.teamBuff = [null, null];
  state.heroes = [];
  const heroCycle = ['warrior', 'mage', 'archer', 'warrior', 'mage'];
  for (let team = 0; team < 2; team++) {
    for (let i = 0; i < 5; i++) {
      const slot = team * 5 + i;
      const heroId = heroCycle[i];
      const st = makeHeroStats(heroId, startLevel, zeroItems());
      const base = BASES[team];
      const off = slotOffset(i);
      const startMana = HEROES[heroId].mana + (startLevel - 1) * 18;
      state.heroes.push({
        slot, team, role: SLOT_ROLES[i], heroId,
        name: BOT_NAMES[slot], human: false, clientId: null,
        x: base.x + off.x, z: base.z + off.z, face: 0, faceZ: team === 0 ? -1 : 1,
        hp: st.maxHp, maxHp: st.maxHp, mana: startMana, maxMana: startMana,
        level: startLevel, xp: 0, gold: aram ? 1400 : 500, kills: 0, deaths: 0, cs: 0,
        cds: { Q: 0, W: 0, E: 0, R: 0 }, _now: 0,
        items: zeroItems(), attackCd: 0, attackAnimAt: -9,
        respawnAt: 0, deadAt: 0, buffUntil: 0, slowUntil: 0, slowFactor: 0,
        input: { mx: 0, mz: 0, ax: 0, az: -1, attack: false }, castQueue: [],
        bot: { thinkAt: 0, dest: null, aimX: 0, aimZ: -1 },
      });
    }
  }
  const towerList = towerDefs().filter((d) => !aram || d.lane === 'mid');
  state.towers = towerList.map((d) => ({
    id: `t${d.team}-${d.lane}${d.tier}`, team: d.team, lane: d.lane, tier: d.tier,
    x: d.x, z: d.z, hp: TUNING.towerHp, maxHp: TUNING.towerHp, attackCd: 0,
  }));
  for (let team = 0; team < 2; team++) {
    state.towers.push({ id: `nexus${team}`, team, lane: 'nexus', tier: 3, x: BASES[team].x, z: BASES[team].z, hp: TUNING.nexusHp, maxHp: TUNING.nexusHp, attackCd: 0 });
  }
  state.relics = aram ? [
    { id: 'relic-blue', x: -14, z: 14, active: true, respawnAt: 0 },
    { id: 'relic-red', x: 14, z: -14, active: true, respawnAt: 0 },
  ] : [];
  state.monsters = aram ? [] : CAMPS.map((c) => {
    const def = MONSTERS[c.kind];
    return {
      id: c.id, kind: c.kind, name: def.name, x: c.x, z: c.z, homeX: c.x, homeZ: c.z,
      hp: c.kind === 'dragon' && c.firstSpawn ? 0 : def.hp, maxHp: def.hp,
      respawnAt: c.kind === 'dragon' && c.firstSpawn ? c.firstSpawn : 0,
      aggroTarget: null, attackCd: 0, face: 0,
    };
  });
  if (aram) {
    state.events.push({ kind: 'announce', text: '🌉 ARAM — Một đường duy nhất!', big: true });
    state.events.push({ kind: 'announce', text: 'Bắt đầu cấp 3 · Chỉ mua đồ khi chết · Nhặt bình hồi phục 💚 trên đường!' });
  } else {
    state.events.push({ kind: 'announce', text: 'Chào mừng đến với Đấu Trường!', big: true });
    state.events.push({ kind: 'announce', text: 'Phá hủy Nhà Chính của đối phương!' });
  }
}

function resetMatch(state) {
  const keep = state.heroes.map((h) => ({ human: h.human, clientId: h.clientId, name: h.name, heroId: h.heroId, input: h.input, slot: h.slot }));
  initMatch(state);
  for (const k of keep) {
    if (k.human) {
      const h = state.heroes[k.slot];
      h.human = true; h.clientId = k.clientId; h.name = k.name; h.heroId = k.heroId; h.input = k.input;
      refreshHeroStats(state, h, true);
    }
  }
}

function zeroItems() { return { sword: 0, ruby: 0, boots: 0, fang: 0, tome: 0, armor: 0 }; }
function slotOffset(i) { return [{ x: -4, z: 4 }, { x: 4, z: 4 }, { x: -4, z: -4 }, { x: 4, z: -4 }, { x: 0, z: 6 }][i]; }

function refreshHeroStats(state, h, fullHeal = false) {
  const prevMax = h.maxHp;
  const st = makeHeroStats(h.heroId, h.level, h.items);
  const pct = prevMax > 0 ? h.hp / prevMax : 1;
  h.maxHp = st.maxHp;
  if (fullHeal) h.hp = h.maxHp;
  else h.hp = Math.min(h.maxHp, h.hp + (h.maxHp - prevMax));
  h.maxMana = HEROES[h.heroId].mana + (h.level - 1) * 18;
  h.mana = Math.min(h.maxMana, h.mana);
  return st;
}

function heroStats(state, h) { return makeHeroStats(h.heroId, h.level, h.items); }

function itemCost(item, owned) {
  const def = ITEMS[item];
  return def.cost + (def.costStep || 0) * (owned || 0);
}

function buyItem(state, h, itemId, notify, force = false) {
  // ARAM rule: shopping happens during the death timer, from anywhere
  // (force is the bot respawn auto-buy). Normal mode: alive, at base only.
  if (state.mode === 'aram' && h.hp > 0 && !force) return notify?.('ARAM: chỉ mua đồ được khi đã chết.');
  if (state.mode !== 'aram' && h.hp <= 0 && !force) return notify?.('Bạn đã chết — không mua được đồ.');
  const def = ITEMS[itemId];
  const owned = h.items[itemId] || 0;
  if (def.max && owned >= def.max) return notify?.(`${def.name} đã tối đa.`);
  const base = BASES[h.team];
  if (state.mode !== 'aram' && dist2(h.x, h.z, base.x, base.z) > TUNING.fountainRadius * TUNING.fountainRadius) {
    return notify?.('Chỉ mua đồ được ở căn cứ (gần Nhà Chính).');
  }
  const cost = itemCost(itemId, owned);
  if (h.gold < cost) return notify?.(`Không đủ vàng (cần ${cost}).`);
  h.gold -= cost;
  h.items[itemId] = owned + 1;
  refreshHeroStats(state, h);
  state.events.push({ kind: 'buy', text: `${h.name} mua ${def.icon} ${def.name}`, team: h.team, heroSlot: h.slot });
  notify?.(`Đã mua ${def.name}!`);
}

// ---------- vulnerability rules ----------

function isTowerVulnerable(state, tw) {
  if (tw.hp <= 0) return false;
  if (tw.tier === 1) return true;
  const outer = state.towers.find((t) => t.team === tw.team && t.lane === tw.lane && t.tier === tw.tier - 1);
  return !outer || outer.hp <= 0;
}
function isNexusVulnerable(state, team) {
  return state.towers.some((t) => t.team === team && t.tier === 2 && t.hp <= 0);
}

// ---------- combat helpers ----------

function entitiesOfTeam(state, team) {
  const list = [];
  for (const h of state.heroes) if (h.team === team && h.hp > 0) list.push({ kind: 'hero', ref: h, x: h.x, z: h.z, hp: h.hp, radius: 1.1 });
  for (const m of state.minions) if (m.team === team && m.hp > 0) list.push({ kind: 'minion', ref: m, x: m.x, z: m.z, hp: m.hp, radius: 0.85 });
  for (const tw of state.towers) if (tw.team === team && tw.hp > 0) list.push({ kind: 'tower', ref: tw, x: tw.x, z: tw.z, hp: tw.hp, radius: tw.tier === 3 ? 3.2 : 2.3 });
  return list;
}

function nearestEnemy(state, team, x, z, maxRange, kinds = ['hero', 'minion', 'monster', 'tower']) {
  let best = null, bestD = maxRange * maxRange;
  const consider = (kind, ref, ex, ez, radius) => {
    const d = dist2(x, z, ex, ez) - (radius || 0) * (radius || 0);
    if (d < bestD) { bestD = d; best = { kind, ref, x: ex, z: ez }; }
  };
  if (kinds.includes('hero')) for (const h of state.heroes) if (h.team !== team && h.hp > 0) consider('hero', h, h.x, h.z, 1.1);
  if (kinds.includes('minion')) for (const m of state.minions) if (m.team !== team && m.hp > 0) consider('minion', m, m.x, m.z, 0.85);
  if (kinds.includes('monster')) for (const m of state.monsters) if (m.hp > 0) consider('monster', m, m.x, m.z, MONSTERS[m.kind].radius);
  if (kinds.includes('tower')) for (const tw of state.towers) if (tw.team !== team && tw.hp > 0) consider('tower', tw, tw.x, tw.z, tw.tier === 3 ? 3.2 : 2.3);
  return best;
}

function allEnemiesNear(state, team, x, z, radius, includeMonster = true) {
  const out = [];
  const r2v = radius * radius;
  for (const h of state.heroes) if (h.team !== team && h.hp > 0 && dist2(x, z, h.x, h.z) < r2v) out.push({ kind: 'hero', ref: h });
  for (const m of state.minions) if (m.team !== team && m.hp > 0 && dist2(x, z, m.x, m.z) < r2v) out.push({ kind: 'minion', ref: m });
  if (includeMonster) for (const m of state.monsters) if (m.hp > 0 && dist2(x, z, m.x, m.z) < r2v) out.push({ kind: 'monster', ref: m });
  return out;
}

function mitigation(armor) { return 100 / (100 + Math.max(0, armor)); }

function damageEntity(state, target, rawDmg, sourceHero, opts = {}) {
  if (!target) return 0;
  let dmg = rawDmg;
  let armor = 0;
  if (target.kind === 'hero') armor = heroStats(state, target.ref).armor;
  if (target.kind === 'tower') armor = 40;
  dmg *= mitigation(armor);
  const ref = target.ref;
  if (target.kind === 'tower') {
    if (ref.tier === 3 && !isNexusVulnerable(state, ref.team)) return 0;
    if (ref.tier === 2 && !isTowerVulnerable(state, ref)) return 0;
  }
  const before = ref.hp;
  ref.hp = Math.max(0, ref.hp - dmg);
  // lifesteal
  if (sourceHero && sourceHero.hp > 0) {
    const ls = heroStats(state, sourceHero).lifesteal;
    if (ls > 0) sourceHero.hp = Math.min(heroStats(state, sourceHero).maxHp, sourceHero.hp + dmg * ls);
  }
  if (target.kind === 'monster' && sourceHero) ref.aggroTarget = sourceHero.slot;
  if (target.kind === 'hero') {
    const v = target.ref;
    state.events.push({ kind: 'heroHit', slot: v.slot, dmg: Math.round(dmg), byTeam: sourceHero ? sourceHero.team : -1, bySlot: sourceHero ? sourceHero.slot : -1 });
    target.ref.lastAttackerSlot = sourceHero ? sourceHero.slot : -1;
    target.ref.lastAttackerAt = state.time;
  }
  if (before > 0 && ref.hp <= 0) onDeath(state, target, sourceHero);
  return dmg;
}

function gainXpGold(state, hero, xp, gold) {
  if (!hero || hero.hp <= 0 && false) { /* dead heroes still gain? no */ }
  if (!hero) return;
  hero.gold += gold;
  hero.xp += xp;
  while (hero.xp >= 100 + hero.level * 70) {
    hero.xp -= 100 + hero.level * 70;
    hero.level += 1;
    refreshHeroStats(state, hero);
    hero.hp = Math.min(hero.maxHp, hero.hp + (hero.maxHp - hero.hp) * 0.25 + 60);
    state.events.push({ kind: 'levelup', slot: hero.slot, level: hero.level, team: hero.team, x: hero.x, z: hero.z });
  }
}

function teamGain(state, team, goldEach) {
  for (const h of state.heroes) if (h.team === team) h.gold += goldEach;
}

function onDeath(state, target, killerHero) {
  const ref = target.ref;
  if (target.kind === 'hero') {
    ref.deadAt = state.time;
    ref.respawnAt = state.time + 8 + ref.level * 1.6;
    ref.deaths += 1;
    state.teamKills[killerHero && killerHero.team !== ref.team ? killerHero.team : 1 - ref.team] += 1;
    if (killerHero && killerHero.team !== ref.team) {
      killerHero.kills += 1;
      gainXpGold(state, killerHero, 120, 300);
      state.events.push({ kind: 'kill', killer: killerHero.name, victim: ref.name, killerTeam: killerHero.team, victimTeam: ref.team, killerSlot: killerHero.slot });
      const ks = state.teamKills[killerHero.team];
      if (ks === 1 && ref.deaths === 1 && state.time < 240) state.events.push({ kind: 'announce', text: 'First Blood! 💥', big: true });
    } else {
      state.events.push({ kind: 'kill', killer: 'Đấu trường', victim: ref.name, killerTeam: -1, victimTeam: ref.team });
    }
    ref.castQueue = [];
  } else if (target.kind === 'minion') {
    if (killerHero) { gainXpGold(state, killerHero, 22, 22); killerHero.cs = (killerHero.cs || 0) + 1; }
  } else if (target.kind === 'monster') {
    ref.respawnAt = state.time + (CAMPS.find((c) => c.id === ref.id)?.respawn || 60);
    ref.aggroTarget = null;
    const def = MONSTERS[ref.kind];
    if (killerHero) { gainXpGold(state, killerHero, def.xp, def.gold); killerHero.cs = (killerHero.cs || 0) + 1; }
    if (ref.kind === 'dragon') {
      const team = killerHero ? killerHero.team : TEAM_BLUE;
      state.teamBuff[team] = { until: state.time + TUNING.dragonBuffDur, label: '🐉 Rồng Vực Thẳm' };
      teamGain(state, team, 150);
      state.events.push({ kind: 'announce', text: `🐉 ${team === 0 ? 'Đội Xanh' : 'Đội Đỏ'} hạ Rồng Vực Thẳm! +15% sức mạnh`, big: true });
    } else if (def.buff && killerHero) {
      killerHero.buffUntil = Math.max(killerHero.buffUntil, state.time + 70);
      killerHero.buffKind = def.buff;
      state.events.push({ kind: 'buff', text: `${killerHero.name} nhận Bùa ${def.buff === 'blue' ? 'Xanh 🔵 (+hồi năng lượng)' : 'Đỏ 🔴 (+sát thương)'}`, team: killerHero.team, slot: killerHero.slot });
    }
    state.events.push({ kind: 'monsterDown', monster: def.name, monsterKind: ref.kind, x: ref.x, z: ref.z, byTeam: killerHero ? killerHero.team : -1 });
  } else if (target.kind === 'tower') {
    const team = ref.team;
    const enemy = 1 - team;
    teamGain(state, enemy, 200);
    state.events.push({
      kind: ref.tier === 3 ? 'nexusDown' : 'towerDown',
      text: ref.tier === 3 ? `Nhà Chính ${team === 0 ? 'Xanh' : 'Đỏ'} sụp đổ!` : `${team === 0 ? 'Đội Xanh' : 'Đội Đỏ'} mất trụ ${LANE_NAMES[ref.lane] || ''}—${ref.tier === 1 ? 'ngoài' : 'trong'}!`,
      team, lane: ref.lane, tier: ref.tier, x: ref.x, z: ref.z, big: ref.tier === 3,
    });
    if (ref.tier === 3) {
      state.phase = 'ended';
      state.winner = enemy;
      state.events.push({ kind: 'win', winner: enemy, big: true });
    }
  }
}

// ---------- heroes ----------

function heroTick(state, dt) {
  for (const h of state.heroes) {
    h._now = state.time;
    if (h.hp <= 0) {
      if (state.time >= h.respawnAt) {
        const base = BASES[h.team];
        h.x = base.x + (h.slot % 5 - 2) * 2; h.z = base.z + (h.team === 0 ? 3 : -3);
        h.hp = h.maxHp; h.mana = h.maxMana;
        if (state.mode === 'aram' && !h.human) {
          // Death is the shopping window in ARAM: bots spend on respawn
          // (humans shop manually during their death timer).
          for (const itemId of ['sword', 'tome', 'ruby', 'armor', 'fang', 'boots']) {
            let guard = 0;
            while (guard++ < 4 && h.gold >= itemCost(itemId, h.items[itemId] || 0) && !(ITEMS[itemId].max && h.items[itemId] >= ITEMS[itemId].max)) {
              buyItem(state, h, itemId, null, true);
            }
          }
        }
        state.events.push({ kind: 'respawn', slot: h.slot, team: h.team, name: h.name });
      }
      continue;
    }
    const def = HEROES[h.heroId];
    const st = heroStats(state, h);
    const input = h.human ? h.input : botThink(state, h, dt);

    // movement
    let mx = input.mx || 0, mz = input.mz || 0;
    const ml = Math.hypot(mx, mz);
    if (ml > 0.01) {
      mx /= Math.max(1, ml); mz /= Math.max(1, ml);
      const slowMul = state.time < h.slowUntil ? (1 - h.slowFactor) : 1;
      const spd = st.speed * slowMul * (input.attack && ml > 0.1 ? 1 : 1);
      h.x = clamp(h.x + mx * spd * dt, -WORLD, WORLD);
      h.z = clamp(h.z + mz * spd * dt, -WORLD, WORLD);
      if (!input.attack) { h.face = mx / (Math.hypot(mx, mz) || 1); h.faceZ = mz / (Math.hypot(mx, mz) || 1); }
    }
    // facing: aim vector if provided
    if (input.ax || input.az) {
      const al = Math.hypot(input.ax, input.az);
      if (al > 0.01) { h.face = input.ax / al; h.faceZ = input.az / al; }
    }

    // casts queued
    while (h.castQueue.length) {
      const slot = h.castQueue.shift();
      castAbility(state, h, slot, def, st, input);
    }

    // basic attack
    h.attackCd -= dt;
    const wantsAttack = input.attack;
    if (wantsAttack && h.attackCd <= 0) {
      doBasicAttack(state, h, def, st);
    }
  }
}

function doBasicAttack(state, h, def, st) {
  const target = nearestEnemy(state, h.team, h.x, h.z, stSpeedRange(h, def), ['hero', 'minion', 'monster', 'tower']);
  if (!target) return;
  const rate = def.atkRate * (state.time < h.buffUntil && h.heroId === 'warrior' ? 1.6 : 1);
  h.attackCd = 1 / rate;
  h.attackAnimAt = state.time;
  h.face = (target.x - h.x) / (Math.hypot(target.x - h.x, target.z - h.z) || 1);
  h.faceZ = (target.z - h.z) / (Math.hypot(target.x - h.x, target.z - h.z) || 1);
  let dmg = st.ad * rand(0.9, 1.1);
  if (state.teamBuff[h.team] && state.teamBuff[h.team].until > state.time) dmg *= 1.15;
  if (h.buffUntil > state.time && h.buffKind === 'red') dmg *= 1.18;
  if (def.ranged) {
    spawnProjectile(state, h, target.x, target.z, 36, dmg, 'basic', def.id);
  } else {
    damageEntity(state, target, dmg, h);
    state.events.push({ kind: 'melee', x: target.x, z: target.z, team: h.team });
  }
}
function stSpeedRange(h, def) {
  const base = HEROES[h.heroId];
  return (h.heroId === 'warrior' ? 3.6 : base.range);
}

function castAbility(state, h, slot, def, st, input) {
  const ab = def.abilities[slot];
  if (!ab) return;
  if (state.time < h.cds[slot]) return;
  if (h.mana < ab.mana) return;
  const cdrMul = 1 - Math.min(0.3, (h.items.tome || 0) * 0.04);
  h.cds[slot] = state.time + ab.cd * cdrMul;
  h.mana -= ab.mana;
  h.attackAnimAt = state.time;
  const aimX = h.x + (input.ax || h.face) * 6;
  const aimZ = h.z + (input.az || h.faceZ) * 6;
  // Ground-target clamp: explicit client ground point wins; bots aim at
  // their current target enemy; otherwise the aim direction at 6 units.
  let gx = Number.isFinite(input.gx) ? input.gx : aimX;
  let gz = Number.isFinite(input.gz) ? input.gz : aimZ;
  if (!Number.isFinite(input.gx) && !input._botTarget) {
    const near = nearestEnemy(state, h.team, h.x, h.z, 22, ['hero', 'minion', 'monster']);
    if (near) { gx = near.x; gz = near.z; }
  }
  if (ab.type === 'aoeGround') {
    const dx = aimX - h.x, dz = aimZ - h.z;
    const d = Math.hypot(dx, dz) || 1;
    const dd = Math.min(d, ab.range || 18);
    gx = h.x + (dx / d) * dd; gz = h.z + (dz / d) * dd;
  }
  const buffMul = (h.buffUntil > state.time && h.buffKind === 'red') ? 1.18 : 1;
  const teamMul = (state.teamBuff[h.team] && state.teamBuff[h.team].until > state.time) ? 1.15 : 1;
  const mul = buffMul * teamMul;

  const dmgTo = (t) => ab.dmg ? st.ad * ab.dmg * mul : 0;

  switch (ab.type) {
    case 'projectile': {
      // aim at input direction or nearest enemy
      let tx = h.x + (input.ax || h.face) * 10, tz = h.z + (input.az || h.faceZ) * 10;
      const near = nearestEnemy(state, h.team, h.x, h.z, def.ranged ? 20 : 8, ['hero', 'minion', 'monster', 'tower']);
      if (near && (!input.ax && !input.az || Math.hypot(input.ax, input.az) < 0.05)) { tx = near.x; tz = near.z; }
      else if (input.ax || input.az) { tx = h.x + input.ax * 16; tz = h.z + input.az * 16; }
      spawnProjectile(state, h, tx, tz, ab.speed || 34, st.ad * ab.dmg * mul, slot, def.id, true);
      state.events.push({ kind: 'cast', slot, heroSlot: h.slot, team: h.team, x: h.x, z: h.z });
      break;
    }
    case 'aoeSelf': {
      state.events.push({ kind: 'aoe', heroSlot: h.slot, slot, team: h.team, x: h.x, z: h.z, radius: ab.radius, color: def.color });
      for (const t of allEnemiesNear(state, h.team, h.x, h.z, ab.radius + 1)) {
        damageEntity(state, t, dmgTo(t), h);
        if (ab.slow && t.kind === 'hero') { t.ref.slowUntil = state.time + 1.6; t.ref.slowFactor = ab.slow; }
      }
      break;
    }
    case 'aoeGround': {
      state.events.push({ kind: 'aoe', heroSlot: h.slot, slot, team: h.team, x: gx, z: gz, radius: ab.radius, color: def.color, delay: 0.35 });
      for (const t of allEnemiesNear(state, h.team, gx, gz, ab.radius + 1)) {
        damageEntity(state, t, dmgTo(t), h);
      }
      break;
    }
    case 'dash': {
      let dx = input.ax || h.face, dz = input.az || h.faceZ;
      const dl = Math.hypot(dx, dz) || 1; dx /= dl; dz /= dl;
      const dist = ab.dist || 8;
      h.x = clamp(h.x + dx * dist, -WORLD, WORLD);
      h.z = clamp(h.z + dz * dist, -WORLD, WORLD);
      h.face = dx; h.faceZ = dz;
      state.events.push({ kind: 'dash', heroSlot: h.slot, team: h.team, x: h.x, z: h.z, x2: h.x - dx * dist, z2: h.z - dz * dist });
      for (const t of allEnemiesNear(state, h.team, h.x, h.z, 3.4)) damageEntity(state, t, st.ad * (ab.dmg || 0.5) * mul, h);
      break;
    }
    case 'heal': {
      const amount = st.maxHp * (ab.heal / 3) * 0.45 + 80;
      h.hp = Math.min(st.maxHp, h.hp + amount);
      h.mana = Math.min(h.maxMana, h.mana + 40);
      state.events.push({ kind: 'heal', heroSlot: h.slot, team: h.team, x: h.x, z: h.z, amount: Math.round(amount) });
      break;
    }
    case 'buff': {
      h.buffUntil = state.time + (ab.dur || 6);
      h.buffKind = 'rage';
      state.events.push({ kind: 'buffUp', heroSlot: h.slot, team: h.team, x: h.x, z: h.z, text: 'Cuồng Kiếm!' });
      break;
    }
  }
}

function spawnProjectile(state, sourceHero, tx, tz, speed, dmg, kind, heroId, pierce = false) {
  const dx = tx - sourceHero.x, dz = tz - sourceHero.z;
  const d = Math.hypot(dx, dz) || 1;
  state.projectiles.push({
    id: uid('p'), x: sourceHero.x + (dx / d) * 1.2, z: sourceHero.z + (dz / d) * 1.2,
    vx: (dx / d) * speed, vz: (dz / d) * speed,
    team: sourceHero.team, dmg, kind: kind === 'basic' ? `${heroId}-basic` : kind, heroKind: heroId,
    sourceSlot: sourceHero.slot, left: Math.max(18, d + 6), pierce,
  });
}

function projectileTick(state, dt) {
  const dead = new Set();
  for (const p of state.projectiles) {
    p.x += p.vx * dt; p.z += p.vz * dt;
    p.left -= Math.hypot(p.vx, p.vz) * dt;
    if (p.left <= 0 || Math.abs(p.x) > WORLD + 4 || Math.abs(p.z) > WORLD + 4) { dead.add(p.id); continue; }
    const srcHero = state.heroes[p.sourceSlot];
    // Heroes
    let hit = false;
    const targets = [];
    for (const h of state.heroes) if (h.team !== p.team && h.hp > 0) targets.push({ kind: 'hero', ref: h, x: h.x, z: h.z, rad: 1.15 });
    for (const m of state.minions) if (m.team !== p.team && m.hp > 0) targets.push({ kind: 'minion', ref: m, x: m.x, z: m.z, rad: 0.9 });
    for (const m of state.monsters) if (m.hp > 0) targets.push({ kind: 'monster', ref: m, x: m.x, z: m.z, rad: MONSTERS[m.kind].radius + 0.4 });
    for (const tw of state.towers) if (tw.team !== p.team && tw.hp > 0) targets.push({ kind: 'tower', ref: tw, x: tw.x, z: tw.z, rad: (tw.tier === 3 ? 3.2 : 2.3) + 0.4 });
    for (const t of targets) {
      if (dist2(p.x, p.z, t.x, t.z) < t.rad * t.rad) {
        damageEntity(state, t, p.dmg, srcHero);
        hit = true;
        break;
      }
    }
    if (hit && !p.pierce) dead.add(p.id);
    else if (hit && p.pierce && p.kind !== 'basic') {
      // ability projectiles pierce minions but stop at heroes/towers
      // (handled by damage already; simplify: pierce everything once)
      p.pierce = false;
    }
  }
  if (dead.size) state.projectiles = state.projectiles.filter((p) => !dead.has(p.id));
}

// ---------- minions ----------

function spawnWave(state) {
  for (let team = 0; team < 2; team++) {
    const lanes = state.mode === 'aram' ? ['mid'] : ['top', 'mid', 'bot'];
    for (const lane of lanes) {
      const base = BASES[team];
      const dir = team === 0 ? 1 : -1;
      for (let i = 0; i < 5; i++) {
        const kind = i < 3 ? 'melee' : 'caster';
        const off = (i - 2) * 1.6;
        state.minions.push({
          id: uid('m'), team, lane, kind,
          x: base.x + off * (lane === 'mid' ? 0.7 : 1) * (team === 0 ? 1 : -1),
          z: base.z + off * (lane === 'mid' ? -0.7 : 1) * (team === 0 ? 1 : -1) + (lane === 'top' ? -3 : lane === 'bot' ? 3 : 0),
          hp: kind === 'melee' ? 520 : 340, maxHp: kind === 'melee' ? 520 : 340,
          ad: kind === 'melee' ? 26 : 30, range: kind === 'melee' ? 2.1 : 9.5,
          speed: kind === 'melee' ? 3.4 : 3.3, prog: 4 + i * 1.2, attackCd: Math.random() * 0.6,
          face: 0, faceZ: team === 0 ? -1 : 1,
        });
        void dir;
      }
    }
  }
}

function minionTick(state, dt) {
  // separation (cheap): push apart very close pairs within lane groups is O(n^2) — cap work
  for (const m of state.minions) {
    if (m.hp <= 0) continue;
    const path = lanePathFor(m.lane, m.team);
    const total = totalLen(path);
    const target = nearestEnemy(state, m.team, m.x, m.z, 13, ['hero', 'minion', 'monster', 'tower']);
    if (target) {
      const d = Math.hypot(target.x - m.x, target.z - m.z);
      m.face = (target.x - m.x) / (d || 1); m.faceZ = (target.z - m.z) / (d || 1);
      if (d > m.range) {
        m.x += m.face * m.speed * dt; m.z += m.faceZ * m.speed * dt;
      } else {
        m.attackCd -= dt;
        if (m.attackCd <= 0) {
          m.attackCd = 1.1;
          if (m.kind === 'caster') {
            state.projectiles.push({ id: uid('p'), x: m.x, z: m.z, vx: m.face * 24, vz: m.faceZ * 24, team: m.team, dmg: m.ad, kind: 'minion', heroKind: 'mage', sourceSlot: -1, left: 14, pierce: false });
          } else {
            damageEntity(state, target, m.ad, null);
          }
        }
      }
    } else {
      m.prog += m.speed * dt;
      const pt = pointAlong(path, Math.min(m.prog, total));
      const dx = pt.x - m.x, dz = pt.z - m.z;
      const d = Math.hypot(dx, dz);
      if (d > 0.4) { m.x += (dx / d) * m.speed * dt; m.z += (dz / d) * m.speed * dt; m.face = dx / d; m.faceZ = dz / d; }
      if (m.prog >= total - 1) { m.prog = total - 1; }
    }
    m.x = clamp(m.x, -WORLD, WORLD); m.z = clamp(m.z, -WORLD, WORLD);
  }
  // cleanup dead + leaked at enemy nexus: if minion reached end, it hits nexus via tower targeting already
  state.minions = state.minions.filter((m) => m.hp > 0);
  // cap population to keep snapshots small
  if (state.minions.length > 140) state.minions.splice(0, state.minions.length - 140);
}

// ---------- monsters ----------

function monsterTick(state, dt) {
  for (const m of state.monsters) {
    if (m.hp <= 0) {
      if (state.time >= m.respawnAt) {
        const def = MONSTERS[m.kind];
        m.hp = def.hp; m.maxHp = def.hp; m.x = m.homeX; m.z = m.homeZ; m.aggroTarget = null;
        state.events.push({ kind: 'monsterSpawn', monster: def.name, monsterKind: m.kind, x: m.x, z: m.z });
      }
      continue;
    }
    const def = MONSTERS[m.kind];
    let targetHero = null;
    if (m.aggroTarget != null) {
      const h = state.heroes[m.aggroTarget];
      if (h && h.hp > 0 && dist2(h.x, h.z, m.homeX, m.homeZ) < 26 * 26) targetHero = h;
      else m.aggroTarget = null;
    }
    if (!targetHero) {
      let bestD = 10 * 10;
      for (const h of state.heroes) {
        if (h.hp <= 0) continue;
        const d = dist2(h.x, h.z, m.x, m.z);
        if (d < bestD) { bestD = d; targetHero = h; }
      }
      if (targetHero) m.aggroTarget = targetHero.slot;
    }
    if (targetHero) {
      const d = Math.hypot(targetHero.x - m.x, targetHero.z - m.z);
      m.face = (targetHero.x - m.x) / (d || 1);
      if (d > def.range) {
        m.x += m.face * def.speed * dt;
        m.z += ((targetHero.z - m.z) / (d || 1)) * def.speed * dt;
      } else {
        m.attackCd -= dt;
        if (m.attackCd <= 0) {
          m.attackCd = 1.0;
          damageEntity(state, { kind: 'hero', ref: targetHero }, def.ad, null);
          state.events.push({ kind: 'melee', x: targetHero.x, z: targetHero.z, team: -1 });
        }
      }
    } else {
      // drift home
      const dx = m.homeX - m.x, dz = m.homeZ - m.z;
      const d = Math.hypot(dx, dz);
      if (d > 0.5) { m.x += (dx / d) * def.speed * 0.6 * dt; m.z += (dz / d) * def.speed * 0.6 * dt; }
    }
  }
}

// ---------- towers ----------

function towerTick(state, dt) {
  for (const tw of state.towers) {
    if (tw.hp <= 0 || tw.tier === 3) continue;
    tw.attackCd -= dt;
    if (tw.attackCd > 0) continue;
    // Prioritize minions, then heroes.
    let target = nearestEnemy(state, tw.team, tw.x, tw.z, TUNING.towerRange, ['minion']);
    if (!target) target = nearestEnemy(state, tw.team, tw.x, tw.z, TUNING.towerRange, ['hero']);
    if (target) {
      tw.attackCd = 1 / TUNING.towerRate;
      const dx = target.x - tw.x, dz = target.z - tw.z;
      const d = Math.hypot(dx, dz) || 1;
      state.projectiles.push({ id: uid('p'), x: tw.x, z: tw.z, vx: (dx / d) * 30, vz: (dz / d) * 30, team: tw.team, dmg: TUNING.towerAd, kind: 'tower', heroKind: 'mage', sourceSlot: -1, left: TUNING.towerRange + 4, pierce: false });
      state.events.push({ kind: 'towerShot', x: tw.x, z: tw.z, team: tw.team });
    }
  }
}

// ---------- regen / passive gold ----------

function regenTick(state, dt) {
  for (const h of state.heroes) {
    h._now = state.time;
    if (h.hp <= 0) continue;
    const base = BASES[h.team];
    // ARAM: the fountain does not heal — health relics are the sustain.
    const atBase = state.mode !== 'aram' && dist2(h.x, h.z, base.x, base.z) < TUNING.fountainRadius * TUNING.fountainRadius;
    const hpRegen = atBase ? 90 : 2.2 + h.level * 0.35;
    const manaRegen = atBase ? 40 : 3 + h.level * 0.3;
    const st = heroStats(state, h);
    h.hp = Math.min(st.maxHp, h.hp + hpRegen * dt);
    const maxMana = HEROES[h.heroId].mana + (h.level - 1) * 18;
    h.mana = Math.min(maxMana, h.mana + manaRegen * dt * (h.buffUntil > state.time && h.buffKind === 'blue' ? 2 : 1));
    h.gold += dt * 2.2; // passive gold
  }
}

// ---------- ARAM health relics ----------
function relicTick(state, dt) {
  if (!state.relics.length) return;
  for (const r of state.relics) {
    if (!r.active) {
      if (state.time >= r.respawnAt) {
        r.active = true;
        state.events.push({ kind: 'relicSpawn', x: r.x, z: r.z });
      }
      continue;
    }
    for (const h of state.heroes) {
      if (h.hp <= 0) continue;
      if (dist2(h.x, h.z, r.x, r.z) < 2.4 * 2.4) {
        const st = heroStats(state, h);
        const healAmt = Math.round(st.maxHp * 0.16);
        h.hp = Math.min(st.maxHp, h.hp + healAmt);
        h.mana = Math.min(h.maxMana, h.mana + h.maxMana * 0.25);
        gainXpGold(state, h, 30, 40);
        r.active = false;
        r.respawnAt = state.time + 35;
        state.events.push({ kind: 'relic', slot: h.slot, team: h.team, name: h.name, x: r.x, z: r.z, amount: healAmt });
        break;
      }
    }
  }
}

function spawnTick(state, dt) {
  state.waveTimer -= dt;
  if (state.waveTimer <= 0) {
    state.waveTimer = TUNING.waveInterval;
    spawnWave(state);
    state.events.push({ kind: 'wave', text: '🌊 Đợt lính mới đã xuất hiện!' });
  }
}

function stepFxOnly(state, dt) { state.time += dt; }

// ---------- bot AI ----------

function botThink(state, h, dt) {
  const bot = h.bot;
  bot.thinkAt -= dt;
  const enemyTeam = 1 - h.team;
  const myBase = BASES[h.team];
  const hpPct = h.hp / (heroStats(state, h).maxHp || 1);

  // Acquire a destination every ~0.4s or when reached.
  if (bot.thinkAt <= 0 || !bot.dest) {
    bot.thinkAt = 0.35 + Math.random() * 0.15;
    const lowHp = hpPct < 0.32;
    if (state.mode === 'aram') {
      // Single-lane ARAM: push the mid wave; wounded bots fall back to the
      // nearest active health relic on their half (no fountain healing).
      const myRelics = state.relics
        .filter((r) => r.active && (h.team === 0 ? r.x < 0 : r.x > 0))
        .sort((a, b) => dist2(h.x, h.z, a.x, a.z) - dist2(h.x, h.z, b.x, b.z));
      if (lowHp && myRelics[0]) {
        bot.dest = { x: myRelics[0].x, z: myRelics[0].z, mode: 'lane' };
      } else {
        const enemyBase = BASES[enemyTeam];
        const myMinions = state.minions.filter((m) => m.team === h.team && m.lane === 'mid');
        if (myMinions.length) {
          let front = myMinions[0], best = Infinity;
          for (const m of myMinions) { const pr = dist2(m.x, m.z, enemyBase.x, enemyBase.z); if (pr < best) { best = pr; front = m; } }
          bot.dest = { x: front.x, z: front.z, mode: 'lane' };
        } else {
          const tw = state.towers.filter((t) => t.team === enemyTeam && t.lane === 'mid' && t.hp > 0 && isTowerVulnerable(state, t))[0];
          const path = lanePathFor('mid', h.team);
          const pt = tw ? { x: tw.x, z: tw.z } : pointAlong(path, totalLen(path) * 0.55);
          bot.dest = { x: pt.x, z: pt.z, mode: 'lane' };
        }
      }
    } else if (lowHp) {
      bot.dest = { x: myBase.x, z: myBase.z, mode: 'heal' };
    } else if (h.role === 'jungle') {
      // Nearest alive camp on my side (or boss when strong)
      let camp = null, bestD = Infinity;
      for (const m of state.monsters) {
        if (m.hp <= 0) continue;
        const isBoss = m.kind === 'dragon';
        if (isBoss && h.level < 5) continue;
        const sideOk = h.team === 0 ? (m.homeX <= 14 && m.homeZ >= -14 || isBoss) : (m.homeX >= -14 && m.homeZ <= 14 || isBoss);
        if (!sideOk) continue;
        const d = dist2(h.x, h.z, m.x, m.z);
        if (d < bestD) { bestD = d; camp = m; }
      }
      // Lane pressure: if a tower is being attacked nearby, help.
      const threatened = state.towers.find((t) => t.team === h.team && t.hp > 0 && t.tier < 3 && nearestEnemy(state, enemyTeam, t.x, t.z, 14, ['minion', 'hero']));
      if (threatened && Math.random() < 0.7) bot.dest = { x: threatened.x, z: threatened.z, mode: 'defend' };
      else if (camp) bot.dest = { x: camp.x, z: camp.z, mode: 'farm' };
      else bot.dest = { x: myBase.x, z: myBase.z, mode: 'heal' };
    } else {
      const lane = h.role === 'top' ? 'top' : h.role === 'bot' ? 'bot' : 'mid';
      // Front of my minion wave in that lane; else push toward enemy tower.
      const myMinions = state.minions.filter((m) => m.team === h.team && m.lane === lane);
      if (myMinions.length) {
        let front = myMinions[0], best = -Infinity;
        const enemyBase = BASES[enemyTeam];
        for (const m of myMinions) { const pr = dist2(m.x, m.z, enemyBase.x, enemyBase.z); if (pr < best || best === -Infinity) { if (best === -Infinity || pr < best) { best = pr; front = m; } } }
        bot.dest = { x: front.x, z: front.z, mode: 'lane' };
      } else {
        const path = lanePathFor(lane, h.team);
        // advance to furthest vulnerable enemy tower in lane
        const tw = state.towers.filter((t) => t.team === enemyTeam && t.lane === lane && t.hp > 0 && isTowerVulnerable(state, t))[0];
        const pt = tw ? { x: tw.x, z: tw.z } : pointAlong(path, totalLen(path) * 0.6);
        bot.dest = { x: pt.x, z: pt.z, mode: 'lane' };
      }
    }
  }

  // Buy when at base & rich (normal mode only; ARAM bots buy on respawn)
  if (state.mode !== 'aram' && hpPct > 0.85 && dist2(h.x, h.z, myBase.x, myBase.z) < TUNING.fountainRadius * TUNING.fountainRadius) {
    for (const itemId of ['sword', 'ruby', 'tome', 'armor', 'fang', 'boots']) {
      if (h.gold >= itemCost(itemId, h.items[itemId] || 0)) { buyItem(state, h, itemId, null); break; }
    }
  }

  // Movement toward destination (stop short in 'lane' mode to attack)
  let mx = 0, mz = 0, attack = false;
  let ax = h.face, az = h.faceZ;
  const dest = bot.dest;
  const inLane = dest && dest.mode === 'lane';
  if (dest) {
    const dx = dest.x - h.x, dz = dest.z - h.z;
    const d = Math.hypot(dx, dz);
    const stopAt = inLane ? 7.5 : 2.2;
    if (d > stopAt) { mx = dx / d; mz = dz / d; }
  }
  // Combat positioning: kite / engage nearest enemy
  const def = HEROES[h.heroId];
  const range = def.range;
  const near = nearestEnemy(state, h.team, h.x, h.z, Math.max(range + 2, 10), ['hero', 'minion', 'monster', 'tower']);
  if (near) {
    const d = Math.hypot(near.x - h.x, near.z - h.z);
    ax = (near.x - h.x) / (d || 1); az = (near.z - h.z) / (d || 1);
    attack = d <= range + 1.6;
    if (def.ranged && d < range * 0.55 && hpPct > 0.3) { mx = -ax; mz = -az; } // kite back
    if (!def.ranged && d > 2.4) { mx = ax; mz = az; }
    // abilities
    botCastAt = botCastAt; // no-op keep
    maybeBotCast(state, h, def, near, d);
  }
  return { mx, mz, ax, az, attack };
}
let botCastAt = 0;

function maybeBotCast(state, h, def, near, d) {
  const slots = ['Q', 'W', 'E', 'R'];
  for (const slot of slots) {
    const ab = def.abilities[slot];
    if (state.time < h.cds[slot] || h.mana < ab.mana) continue;
    let use = false;
    if (ab.type === 'projectile' && (near.kind === 'hero' || near.kind === 'monster') && d < 18) use = Math.random() < 0.5;
    if (ab.type === 'aoeSelf' && d < ab.radius + 2) use = Math.random() < 0.6;
    if (ab.type === 'aoeGround' && d < (ab.range || 16) && near.kind !== 'tower') use = Math.random() < (slot === 'R' ? 0.35 : 0.5);
    if (ab.type === 'dash' && !def.ranged && d > 5 && d < 11 && near.kind === 'hero') use = Math.random() < 0.4;
    if (ab.type === 'heal' && h.hp / heroStats(state, h).maxHp < 0.45) use = true;
    if (ab.type === 'buff' && d < 12 && near.kind === 'hero') use = Math.random() < 0.5;
    if (use) { h.castQueue.push(slot); break; }
  }
}

const rand = (a, b) => a + Math.random() * (b - a);
