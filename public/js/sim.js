// Shared constants + hero/item definitions. Imported by both the browser
// client (Three.js rendering) and the Cloudflare Worker room (authoritative
// simulation). No DOM / Three.js in here on purpose.

export const WORLD = 60; // playable half-extent: -60..60 on x and z

export const TEAM_BLUE = 0;
export const TEAM_RED = 1;

export const BASES = [
  { x: -50, z: 50 }, // blue
  { x: 50, z: -50 }, // red
];

// Lane paths from blue base to red base, per lane.
export const LANES = {
  top: [
    { x: -50, z: 50 }, { x: -50, z: 20 }, { x: -50, z: -20 },
    { x: -50, z: -50 }, { x: -20, z: -50 }, { x: 20, z: -50 }, { x: 50, z: -50 },
  ],
  mid: [
    { x: -50, z: 50 }, { x: -25, z: 25 }, { x: 0, z: 0 }, { x: 25, z: -25 }, { x: 50, z: -50 },
  ],
  bot: [
    { x: -50, z: 50 }, { x: -20, z: 50 }, { x: 20, z: 50 },
    { x: 50, z: 50 }, { x: 50, z: 20 }, { x: 50, z: -20 }, { x: 50, z: -50 },
  ],
};

export const LANE_NAMES = { top: 'Đường Trên', mid: 'Đường Giữa', bot: 'Đường Dưới' };

// Towers: per team, per lane. tier 1 = outer, tier 2 = inner.
export function towerDefs() {
  const defs = [];
  const add = (team, lane, tier, x, z) => defs.push({ team, lane, tier, x, z });
  // Blue
  add(0, 'mid', 1, -20, 20); add(0, 'mid', 2, -36, 36);
  add(0, 'top', 1, -50, -20); add(0, 'top', 2, -50, 20);
  add(0, 'bot', 1, 20, 50); add(0, 'bot', 2, -20, 50);
  // Red (mirror through origin)
  add(1, 'mid', 1, 20, -20); add(1, 'mid', 2, 36, -36);
  add(1, 'top', 1, -20, -50); add(1, 'top', 2, 20, -50);
  add(1, 'bot', 1, 50, 20); add(1, 'bot', 2, 50, -20);
  return defs;
}

// Jungle camps. kind drives the 3D model + stats on the server.
export const CAMPS = [
  { id: 'buff-blue', kind: 'buffBlue', x: -38, z: -6, respawn: 90 },
  { id: 'wolves-w', kind: 'wolves', x: -22, z: -38, respawn: 60 },
  { id: 'krugs-w', kind: 'krugs', x: -6, z: -36, respawn: 60 },
  { id: 'beetles-w', kind: 'beetles', x: -36, z: -24, respawn: 60 },
  { id: 'buff-red', kind: 'buffRed', x: 38, z: 6, respawn: 90 },
  { id: 'wolves-e', kind: 'wolves', x: 22, z: 38, respawn: 60 },
  { id: 'krugs-e', kind: 'krugs', x: 6, z: 36, respawn: 60 },
  { id: 'beetles-e', kind: 'beetles', x: 36, z: 24, respawn: 60 },
  { id: 'dragon', kind: 'dragon', x: 11, z: 11, respawn: 150, firstSpawn: 45 },
];

export const MONSTERS = {
  buffBlue: { name: 'Golem Xanh', hp: 1400, ad: 55, range: 2.6, speed: 3.4, xp: 140, gold: 80, radius: 1.6, buff: 'blue' },
  buffRed: { name: 'Golem Đỏ', hp: 1400, ad: 55, range: 2.6, speed: 3.4, xp: 140, gold: 80, radius: 1.6, buff: 'red' },
  wolves: { name: 'Bầy Sói', hp: 650, ad: 34, range: 2.0, speed: 5.2, xp: 90, gold: 55, radius: 1.1 },
  krugs: { name: 'Golem Đá', hp: 900, ad: 46, range: 2.2, speed: 2.6, xp: 110, gold: 65, radius: 1.4 },
  beetles: { name: 'Bọ Cánh Cứng', hp: 500, ad: 28, range: 1.9, speed: 4.2, xp: 70, gold: 45, radius: 1.1 },
  dragon: { name: 'Rồng Vực Thẳm', hp: 3800, ad: 95, range: 3.4, speed: 3.2, xp: 300, gold: 200, radius: 2.6 },
};

export const HEROES = {
  warrior: {
    id: 'warrior', name: 'Kiếm Sĩ', title: 'Cuồng Kiếm',
    hp: 700, mana: 100, ad: 74, speed: 8.4, range: 3.4, atkRate: 1.05, armor: 18,
    color: 0xe8b13c, accent: 0x8a5a12, ranged: false,
    desc: 'Cận chiến trâu bò, chém xoáy diện rộng và lướt chém kết liễu.',
    abilities: {
      Q: { name: 'Chém Xoáy', cd: 6, mana: 30, type: 'aoeSelf', radius: 5.5, dmg: 1.5, icon: '🌀' },
      W: { name: 'Hất Tung', cd: 9, mana: 40, type: 'aoeSelf', radius: 4.5, dmg: 1.1, slow: 0.45, icon: '💥' },
      E: { name: 'Lướt Chém', cd: 11, mana: 35, type: 'dash', dist: 9, dmg: 1.2, icon: '⚡' },
      R: { name: 'Cuồng Kiếm', cd: 55, mana: 80, type: 'buff', dur: 6, dmgMul: 0.5, icon: '🔥' },
    },
  },
  mage: {
    id: 'mage', name: 'Pháp Sư', title: 'Hỏa Thuật',
    hp: 530, mana: 320, ad: 58, speed: 7.9, range: 13.5, atkRate: 0.95, armor: 10,
    color: 0x9b5cf5, accent: 0x4b1d8f, ranged: true,
    desc: 'Phép thuật tầm xa, dọn lính nhanh, thiên thạch kết thúc giao tranh.',
    abilities: {
      Q: { name: 'Cầu Lửa', cd: 5, mana: 45, type: 'projectile', dmg: 2.1, speed: 34, icon: '🔥' },
      W: { name: 'Vòng Lửa', cd: 10, mana: 60, type: 'aoeSelf', radius: 6.5, dmg: 1.6, icon: '⭕' },
      E: { name: 'Hồi Sinh Lực', cd: 14, mana: 70, type: 'heal', heal: 2.6, icon: '💚' },
      R: { name: 'Thiên Thạch', cd: 65, mana: 100, type: 'aoeGround', radius: 8, range: 20, dmg: 4.2, icon: '☄️' },
    },
  },
  archer: {
    id: 'archer', name: 'Xạ Thủ', title: 'Mũi Tên Bão',
    hp: 580, mana: 160, ad: 66, speed: 8.6, range: 14.5, atkRate: 1.35, armor: 12,
    color: 0x3ecf6e, accent: 0x14632f, ranged: true,
    desc: 'Tốc độ bắn cao, giữ khoảng cách an toàn, mưa tên trút xuống kẻ địch.',
    abilities: {
      Q: { name: 'Tên Xuyên Thấu', cd: 5, mana: 35, type: 'projectile', dmg: 1.9, speed: 42, icon: '🏹' },
      W: { name: 'Mưa Tên', cd: 10, mana: 55, type: 'aoeGround', radius: 6, range: 17, dmg: 1.7, icon: '🌧️' },
      E: { name: 'Lộn Nhào', cd: 12, mana: 30, type: 'dash', dist: 8, dmg: 0.4, icon: '🤸' },
      R: { name: 'Mưa Tên Tử Thần', cd: 60, mana: 90, type: 'aoeGround', radius: 10, range: 19, dmg: 3.6, icon: '💀' },
    },
  },
};

export const ITEMS = {
  sword: { id: 'sword', name: 'Kiếm Lửa', icon: '🗡️', desc: '+12 sức mạnh tấn công', cost: 350, costStep: 80 },
  ruby: { id: 'ruby', name: 'Ngọc Máu', icon: '❤️', desc: '+130 máu tối đa', cost: 400, costStep: 80 },
  boots: { id: 'boots', name: 'Giày Gió', icon: '🥾', desc: '+0.55 tốc độ chạy', cost: 300, costStep: 120, max: 3 },
  fang: { id: 'fang', name: 'Nanh Hút Máu', icon: '🧛', desc: '+8% hút máu', cost: 450, costStep: 100 },
  tome: { id: 'tome', name: 'Trượng Phép', icon: '🔮', desc: '+10 sức mạnh, -4% hồi chiêu', cost: 400, costStep: 90 },
  armor: { id: 'armor', name: 'Giáp Đá', icon: '🛡️', desc: '+16 giáp', cost: 350, costStep: 80 },
};

export const BOT_NAMES = [
  'Kiếm Cuồng', 'Sói Đêm', 'Phù Thủy Lụa', 'Cung Thủ Gió', 'Đồ Tể',
  'Bóng Ma', 'Thợ Săn', 'Nữ Thần Băng', 'Vua Núi', 'Tia Chớp',
];

export const SLOT_ROLES = ['top', 'jungle', 'mid', 'bot', 'jungle'];

export const TUNING = {
  tickRate: 20,
  waveInterval: 25,
  towerHp: 2600,
  nexusHp: 4200,
  towerRange: 15,
  towerAd: 150,
  towerRate: 0.8,
  dragonBuffDur: 100,
  fountainRadius: 10,
};

export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
export const dist2 = (ax, az, bx, bz) => { const dx = ax - bx, dz = az - bz; return dx * dx + dz * dz; };
export const len = (x, z) => Math.hypot(x, z);
