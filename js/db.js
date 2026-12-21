import { sum, lineNets, ymd } from './util.js';
import { productStats, suggestQty, minutesOf } from './insights.js';
import { reservedByProduct } from './orders.js';
import { STORES } from './syncing.js';
import { BROAD, productLabel } from './names.js';
const Dexie = window.Dexie;

export const db = new Dexie('myrtle-creek');
/* SCHEMA CHANGES: never edit a version() that has shipped, because devices already hold data in it.
   To change tables add db.version(N + 1).stores({ ...only the changed tables }) and, if existing rows must be
   reshaped, chain .upgrade(tx => ...). Dexie then migrates each device's data in place. */
db.version(1).stores({
  types: 'id',                                   // Punnet / Tube / Tree: {id,name,sort,hidden}
  groups: 'id',                                  // pricing groups (deals pool within a group): {id,name,sort,unit,deals:[{qty,price}]}
  products: 'id,type,group,active',              // {id,type,group,category,name,price|null,active}
  locations: 'id',                               // {id,name,hidden}
  marketDays: 'id,date,location,status',
  sales: 'id,marketDayId,timestamp',
  stock: 'id,productId',                         // id = productId|locationId, nursery stock
  dayStock: 'id,marketDayId',                    // id = dayId|productId, {taken,returned}
  packing: 'id',                                 // user-edited packing quantities, id = locationId|productId
  batches: 'id,productId',
  cashMovements: 'id,marketDayId,type',
  orders: 'id,status,dueDate',                   // see orders.js
  losses: 'id,marketDayId,locationId,productId', // {productId,qty,reason,note,unitPrice,date,marketDayId|null,locationId}
  soldOut: 'id,marketDayId',                     // {marketDayId,productId,ts}
  syncState: 'id',                               // {id:'store:id', acked: updatedAt, gone?}
  settings: 'key',
});

/** Opens the database. If it was made by a NEWER build of the app (VersionError) the data is left untouched and {ok:false, reason:'newer'} is returned. Never deletes anything. */
export async function openDatabase() {
  try { await db.open(); return { ok: true }; } catch (e) {
    if (e.name === 'VersionError') return { ok: false, reason: 'newer' };
    throw e;
  }
}

/** Every synced record carries updatedAt. Turned off while importing so the original timestamps are kept. */
export const stamping = { on: true };
for (const name of Object.keys(STORES)) {
  db[name].hook('creating', (pk, obj) => { if (stamping.on || !obj.updatedAt) obj.updatedAt = Date.now(); });
  db[name].hook('updating', () => (stamping.on ? { updatedAt: Date.now() } : undefined));
}

export const NURSERY = 'nursery';
/** People for "Who was there": [{name, hidden?}]. */
const DEFAULT_PEOPLE = [{ name: 'Luca' }, { name: 'Ysis' }];
export const getPeople = async () => (await getSetting('staffNames')) ?? DEFAULT_PEOPLE;
export const setPeople = list => setSetting('staffNames', list);
export const getSetting = async (k, d = null) => (await db.settings.get(k))?.value ?? d;
export const setSetting = (k, value) => db.settings.put({ key: k, value });

const CAT = BROAD;
const SEED = [
  ['Tomato', 'seedling', 'Tube', ['Green Zebra', 'Tigerella', 'Stupice', 'Roma', 'Ox Heart', 'Mortgage Lifter']],
  ['Cherry tomato', 'seedling', 'Tube', ['Broad Ripple Yellow Currant', 'Camp Joy', 'Cherry Cocktail']],
  ['Dwarf tomato', 'seedling', 'Tube', ['Sweet Scarlet', 'Wilpena', 'Tasmanian Chocolate', 'Bundaberg Rumball']],
  ['Eggplant', 'seedling', 'Tube', ['Early Long Purple', 'Thai']],
  ['Capsicum', 'seedling', 'Tube', ['Californian Wonder']],
  ['Chilli', 'seedling', 'Tube', ['Jalapeno']],
  ['Basil', 'punnet', 'Punnet', ['Purple', 'Sweet', 'Tulsi', 'Thai', 'Mixed']],
  ['Cabbage', 'punnet', 'Punnet', ['Early Jersey Wakefield', 'Red Acre', 'Copenhagen']],
  ['Kale', 'punnet', 'Punnet', ['Nero di Toscana', 'Red Russian']],
  [CAT, 'punnet', 'Punnet', ['Beetroot', 'Bok Choi', 'Edible Chrysanthemum', 'Chamomile', 'Coriander', 'Lettuce Mix', 'Mizuna', 'Nasturtium',
    'Silverbeet', 'Rainbow Silverbeet', 'Stir Fry Mix', 'Tatsoi', 'Purple Sprouting Broccoli', 'Wombok', 'Rocket']],
];
const slug = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

export async function seedIfEmpty() {
  if (await getSetting('seeded')) return;
  const prods = SEED.flatMap(([category, group, type, names]) => names.map(name => ({
    id: slug(category === CAT ? name : category + '-' + name), type: slug(type), group, category, name, price: null, active: true })));
  await db.transaction('rw', db.tables, async () => {
    await db.types.bulkPut([{ id: 'punnet', name: 'Punnet', sort: 1 }, { id: 'tube', name: 'Tube', sort: 2 }, { id: 'tree', name: 'Tree', sort: 3 }]);
    await db.groups.bulkPut([
      { id: 'seedling', name: 'Seedling', sort: 1, unit: 400, deals: [{ qty: 4, price: 1500 }] },
      { id: 'punnet', name: 'Vegetable punnet', sort: 2, unit: 500, deals: [{ qty: 5, price: 2000 }] },
      { id: 'tree', name: 'Tree', sort: 3, unit: 3000, deals: [] },
    ]);
    await db.products.bulkPut(prods);   // no sample trees and no stock: the owner adds those
    await db.locations.bulkPut([
      { id: NURSERY, name: 'Nursery (near Pambula)' }, { id: 'jamison', name: 'Jamison Markets \u2013 Canberra' },
      { id: 'wyndham', name: 'Wyndham Markets' }, { id: 'pambula', name: 'Pambula pickup \u2013 Tuesdays' }, { id: 'southcoast', name: 'South Coast market' },
    ]);
    await setSetting('seeded', true);
  });
}

// ---- catalog -------------------------------------------------------------
const byName = (a, b) => a.name.localeCompare(b.name);
export async function catalog({ activeOnly = false } = {}) {
  const [types, groups, allProducts, locations] = await Promise.all([db.types.toArray(), db.groups.toArray(), db.products.toArray(), db.locations.toArray()]);
  types.sort((a, b) => (a.sort || 0) - (b.sort || 0) || byName(a, b));
  groups.sort((a, b) => (a.sort || 0) - (b.sort || 0) || byName(a, b));
  const ti = id => types.findIndex(t => t.id === id);
  const products = allProducts.map(p => ({ ...p, label: productLabel(p) })).sort((a, b) => ti(a.type) - ti(b.type) || (a.category || '').localeCompare(b.category || '') || byName(a, b));
  const idx = a => Object.fromEntries(a.map(x => [x.id, x]));
  const pmap = idx(products);
  return { types, tmap: idx(types), groups, gmap: idx(groups), products: products.filter(p => !activeOnly || p.active), pmap, locations, lmap: idx(locations) };
}
export const markets = locs => locs.filter(l => l.id !== NURSERY && !l.hidden);

// ---- stock ---------------------------------------------------------------
export async function adjustStock(productId, delta, loc = NURSERY) {
  const id = productId + '|' + loc, r = await db.stock.get(id), raw = (r?.qty || 0) + delta;
  await db.stock.put({ id, productId, locationId: loc, qty: Math.max(0, raw), shortBy: raw < 0 ? -raw : 0 });   // never negative: clamp to 0 and flag how short it is
}
/** adjustStock for the +/- buttons. Returns the change really made: taking 1 off a stock of 0 changes nothing, so its undo must change nothing either. */
export async function stepStock(productId, delta, loc = NURSERY) {
  const have = (await db.stock.get(productId + '|' + loc))?.qty || 0;
  await adjustStock(productId, delta, loc);
  return Math.max(-have, delta) || 0;
}
export const nurseryStock = async () => Object.fromEntries((await db.stock.toArray()).filter(s => s.locationId === NURSERY).map(s => [s.productId, s.qty]));

// ---- market days ---------------------------------------------------------
export const openDay = async () => (await db.marketDays.where('status').equals('open').sortBy('date')).pop();
export const salesForDay = async (dayId, withVoided = false) => (await db.sales.where('marketDayId').equals(dayId).sortBy('timestamp')).filter(s => withVoided || !s.voided);
export function soldByProduct(sales) {
  const m = {}; for (const s of sales) for (const l of s.lines) m[l.productId] = (m[l.productId] || 0) + l.qty; return m;
}
export function paymentTotals(sales, extra = []) {
  const t = { cash: 0, card: 0, transfer: 0 };
  for (const s of sales) {
    for (const p of s.payments || [{ method: s.paymentMethod, amount: s.total }]) t[p.method] = (t[p.method] || 0) + p.amount;
    t.cash += s.rounding || 0;   // 5c cash rounding: net cash kept = tendered - change = cash amount + rounding
  }
  for (const p of extra) t[p.method] = (t[p.method] || 0) + p.amount;
  return t;
}
/** Payments taken against orders while this market day was open. */
const orderPaymentsForDay = async id => (await db.orders.toArray()).flatMap(o => (o.payments || []).map(p => ({ ...p, customer: o.customer }))).filter(p => p.marketDayId === id);
export const dayReceipts = async (dayId, sales) => {
  const t = paymentTotals(sales, await orderPaymentsForDay(dayId));
  for (const m of await db.cashMovements.where('marketDayId').equals(dayId).toArray()) if (m.type === 'repaid' && m.method === 'transfer') t.transfer += m.amount;   // repaid by transfer arrives in the bank
  return t;
};
/** Cash in the float should be: float + cash received + cash repaid - cash taken out. Also totals expenses. */
export const dayCash = async (day, sales) => {
  const mv = await db.cashMovements.where('marketDayId').equals(day.id).toArray();
  const extra = sum(mv.filter(m => m.type === 'float'), m => m.amount), out = sum(mv.filter(m => m.type === 'cashOut'), m => m.amount);
  const repaid = sum(mv.filter(m => m.type === 'repaid' && m.method === 'cash'), m => m.amount);
  const expenses = sum(mv.filter(m => (m.type === 'cashOut' || m.type === 'expense') && m.category && m.category !== 'borrowed' && m.category !== 'refund'), m => m.amount);
  return { movements: mv, expenses, expected: (day.float || 0) + extra + (await dayReceipts(day.id, sales)).cash + repaid - out };
};
export const lossesForDay = id => db.losses.where('marketDayId').equals(id).toArray();
export const lostByProduct = ls => { const m = {}; for (const l of ls) m[l.productId] = (m[l.productId] || 0) + l.qty; return m; };
export const LOSS_REASONS = [['transport', 'Damaged in transport'], ['heat', 'Wilted / heat'], ['stolen', 'Stolen'], ['given', 'Given away / freebie'], ['dead', 'Dead'], ['other', 'Other']];

/** Cash outs across all days with remaining unpaid amount. */
export async function owed() {
  const all = await db.cashMovements.toArray();
  const paid = {}; for (const m of all) if (m.type === 'repaid') paid[m.linksTo] = (paid[m.linksTo] || 0) + m.amount;
  const list = all.filter(m => m.type === 'cashOut' && (!m.category || m.category === 'borrowed')).map(m => ({ ...m, remaining: m.amount - (paid[m.id] || 0) })).filter(m => m.remaining > 0)
    .sort((a, b) => a.ts - b.ts);
  return { list, total: sum(list, m => m.remaining) };
}

// ---- packing list --------------------------------------------------------
/** Closed visits as plain numbers, for insights.js. locationId null = every market. Newest first. */
export async function loadVisits(locationId = null) {
  const { pmap } = await catalog();
  const days = (await db.marketDays.toArray()).filter(d => d.status === 'closed' && !d.auto && (!locationId || d.location === locationId)).sort((a, b) => b.date.localeCompare(a.date));
  return Promise.all(days.map(async d => {
    const sales = await salesForDay(d.id), revenue = {};
    for (const s of sales) lineNets(s, pmap).forEach((n, i) => { const id = s.lines[i].productId; revenue[id] = (revenue[id] || 0) + n; });
    return {
      id: d.id, date: d.date, location: d.location, sold: soldByProduct(sales), revenue, lost: lostByProduct(await lossesForDay(d.id)),
      taken: Object.fromEntries((await db.dayStock.where('marketDayId').equals(d.id).toArray()).map(r => [r.productId, r.taken])),
      soldOutAt: Object.fromEntries((await db.soldOut.where('marketDayId').equals(d.id).toArray()).map(r => [r.productId, minutesOf(r.ts)])),
    };
  }));
}

/**
 * Packing list for a market. This market's last 3 visits drive the suggestion; a market with no history uses the average across
 * all markets, then a small starting amount. A quantity typed for today (packing override) wins for that market day only.
 */
export async function packingPlan(locId, forDate = ymd()) {
  const { products } = await catalog({ activeOnly: true });
  const stock = await nurseryStock();
  const held = reservedByProduct(await db.orders.toArray(), locId);
  const all = await loadVisits(null), here = all.filter(v => v.location === locId);
  const stats = productStats(here.slice(0, 3)), ever = productStats(here), statsAll = productStats(all.slice(0, 6));
  const edits = Object.fromEntries((await db.packing.toArray()).filter(p => p.id.startsWith(locId + '|') && p.date === forDate).map(p => [p.id, p]));
  return products.map(p => {
    const st = stats[p.id], lastSold = here[0]?.sold[p.id] || 0, lastTaken = here[0]?.taken[p.id] || 0, heldHere = held[p.id] || 0;
    const r = suggestQty({ stats: st, everThere: (ever[p.id]?.taken || 0) > 0 || (ever[p.id]?.sold || 0) > 0, fallback: statsAll[p.id], lastTaken, lastSold, held: heldHere, stock: Math.max(0, stock[p.id] || 0), defaultQty: all.length ? 0 : 4 });
    const edit = edits[locId + '|' + p.id], edited = edit?.qty;
    return { product: p, lastTaken, lastSold, avg: st?.avgSold || 0, soldOut: st?.soldOut ? st.avgSoldOutMin : null, soldOutVisits: st?.soldOut || 0, held: heldHere, suggested: r.qty, reason: r.reason, demand: r.demand, shortfall: r.shortfall, edited, qty: edited ?? r.qty, verified: edit?.verified === true, nursery: stock[p.id] || 0, visits: here.slice(0, 3).length };
  });
}

/** What the nursery should be growing for: typical demand per market visit (all markets, last 6 visits) plus everything held for orders. */
export async function nurseryNeeds() {
  const stats = productStats((await loadVisits(null)).slice(0, 6)), held = reservedByProduct(await db.orders.toArray()), stock = await nurseryStock(), out = {};
  for (const [id, s] of Object.entries(stats)) {
    const demand = Math.round(s.avgSold * 1.2) + (held[id] || 0), have = stock[id] || 0;
    if (demand > have) out[id] = { demand, have, short: demand - have };
  }
  for (const [id, n] of Object.entries(held)) if (!out[id] && n > (stock[id] || 0)) out[id] = { demand: n, have: stock[id] || 0, short: n - (stock[id] || 0) };
  return out;
}

/**
 * One-time repair: an earlier build could save export-library markers ("$types") inside real rows, which made later backups unrestorable.
 * Strip them from every row in this browser. Runs once per device.
 */
export async function repairStrayMarkers() {
  if (await getSetting('markersRepaired')) return 0;
  let n = 0;
  stamping.on = false;
  try {
    for (const name of Object.keys(STORES)) {
      const dirty = (await db[name].toArray()).filter(r => '$types' in r || '$' in r);
      for (const r of dirty) {
        const clean = { ...r };
        delete clean.$types;
        delete clean.$;
        await db[name].put(clean);
        n++;
      }
    }
    await setSetting('markersRepaired', true);
  } finally { stamping.on = true; }
  return n;
}
