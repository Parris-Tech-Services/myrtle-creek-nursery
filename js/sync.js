import { db, setSetting, catalog, salesForDay, dayCash, stamping } from './db.js';
import { STORES } from './syncing.js';
import { sealBackup, validateBackup, mergePlan, DEVICE_KEYS } from './backup.js';
import { saveSnapshot, listSnapshots, getSnapshot } from './safety.js';
import { APP_VERSION } from './version.js';
import { DENOMS, denomLabel } from './cash.js';
import { ymd, lineNets } from './util.js';
import { paidTotal, paymentStatus } from './orders.js';
import { peopleText, totalPersonHours, netPerHour } from './staff.js';

/** One row per market day: float and close counts by denomination, expected vs counted, kept and banked. */
export async function cashRow(d, lmap) {
  const { expected } = await dayCash(d, await salesForDay(d.id));
  const row = {
    id: d.id, date: d.date, location: lmap[d.location]?.name || '', openFloat: (d.float || 0) / 100, expected: expected / 100,
    counted: d.countedCash == null ? '' : d.countedCash / 100, overShort: d.countedCash == null ? '' : (d.countedCash - expected) / 100,
    keptForNext: d.keepFloat == null ? '' : d.keepFloat / 100, banked: d.keepFloat == null || d.countedCash == null ? '' : (d.countedCash - d.keepFloat) / 100,
  };
  for (const c of DENOMS) { row['open_' + denomLabel(c)] = d.floatCounts?.[c] || 0; row['close_' + denomLabel(c)] = d.closeCounts?.[c] || 0; }
  return row;
}
/** One row per market day: weather, crowd, notes, who was there, person-hours, sales, expenses, net. */
export async function daysCsv() {
  const { lmap } = await catalog();
  const rows = [];
  for (const d of (await db.marketDays.toArray()).sort((a, b) => a.date.localeCompare(b.date))) {
    const sales = await salesForDay(d.id), total = sales.reduce((t, s) => t + s.total, 0), { expenses } = await dayCash(d, sales), net = total - expenses;
    rows.push({ id: d.id, date: d.date, location: lmap[d.location]?.name || '', status: d.status, weather: d.weather || '', crowd: d.crowd || '', notes: d.notes || '',
      setup: d.setupTime || '', packup: d.packupTime || '', people: peopleText(d), personHours: totalPersonHours(d), sales: (total / 100).toFixed(2), expenses: (expenses / 100).toFixed(2), net: (net / 100).toFixed(2),
      netPerPersonHour: netPerHour(net, d) == null ? '' : (netPerHour(net, d) / 100).toFixed(2) });
  }
  return window.Papa.unparse(rows.length ? rows : [{ id: '' }]);
}
export async function cashCsv() {
  const { lmap } = await catalog();
  const rows = []; for (const d of (await db.marketDays.toArray()).sort((a, b) => a.date.localeCompare(b.date))) rows.push(await cashRow(d, lmap));
  return window.Papa.unparse(rows.length ? rows : [{ id: '' }]);
}

// ---- backup / restore ----------------------------------------------------
/** Hand a file to the iOS share sheet if possible, otherwise download it. Returns true if delivered. */
export async function deliverFile(blob, name) {
  const file = new File([blob], name, { type: blob.type || 'application/octet-stream' });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return true; }
    catch (e) { if (e.name === 'AbortError') return false; }
  }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
  document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  return true;
}

/** The whole database as a sealed backup (format, counts, checksum). Device-only settings such as the Google Sheet key are left out. */
export async function buildBackupText() {
  const tables = {};
  for (const name of Object.keys(STORES)) tables[name] = await db[name].toArray();
  return sealBackup(tables, { appVersion: APP_VERSION });
}

export async function exportBackup() {
  const ok = await deliverFile(new Blob([await buildBackupText()], { type: 'application/json' }), `myrtle-creek-backup-${ymd()}.json`);
  if (ok) await setSetting('lastBackup', Date.now());
  return ok;
}

/**
 * mode 'restore' replaces everything; 'merge' adds rows and replaces only rows the file has a newer updatedAt for.
 * The file is fully validated first and everything is written in ONE transaction, so a bad file changes nothing.
 * A snapshot of the current data is saved (in its own database) before anything is written. This device's own settings are kept.
 * settings 'keep' (used by restore from the Google Sheet, which only holds some settings) leaves existing settings alone instead of replacing them.
 */
export async function importBackup(file, mode, { settings = 'replace' } = {}) {
  const v = await validateBackup(await file.text());
  if (!v.ok) throw new Error(v.error);
  await takeSnapshot('before import', { protect: 'restore' });   // protected: later snapshots never push it out
  const tables = Object.keys(STORES).map(n => db[n]);
  stamping.on = false;   // keep the file's own updatedAt values
  try {
    await db.transaction('rw', [...tables, db.syncState], async () => {
      if (mode === 'merge') {
        const local = {};
        for (const name of Object.keys(v.doc.tables)) local[name] = await db[name].toArray();
        const state = Object.fromEntries((await db.syncState.toArray()).map(r => [r.id, r]));
        for (const [name, rows] of Object.entries(mergePlan(v.doc, local, state))) await db[name].bulkPut(rows);
        // syncState is kept: merged-in rows are newer or new so they are re-sent anyway, and deletions still waiting for the sheet are not forgotten
      } else {
        for (const [name, rows] of Object.entries(v.doc.tables)) {
          if (name === 'settings') { if (settings === 'replace') await db.settings.bulkDelete((await db.settings.toCollection().primaryKeys()).filter(k => !DEVICE_KEYS.includes(k))); }
          else await db[name].clear();
          await db[name].bulkPut(rows);
        }
      }
      await db.settings.put({ key: 'seeded', value: true });   // never re-seed the example products over restored data
      if (mode !== 'merge') {   // everything present is re-sent; the sheet keeps whichever copy is newer. Records that are gone stay marked so the sheet drops them too
        const have = new Set(Object.entries(v.doc.tables).flatMap(([n, rows]) => rows.map(r => n + ':' + r[STORES[n]])));
        await db.syncState.bulkDelete((await db.syncState.toCollection().primaryKeys()).filter(k => have.has(k) || k.startsWith('settings:')));
      }
    });
  } finally { stamping.on = true; }
  return v.counts;
}

// ---- safety snapshots (last 5, in their own database) ----------------------
export async function takeSnapshot(reason = 'auto', opts) { await saveSnapshot(await buildBackupText(), reason, opts); }
export async function snapshotIfStale(hours = 6) {
  const all = await listSnapshots();
  if (!all.length || Date.now() - all[0].ts > hours * 3600e3) await takeSnapshot('auto');
}
export const restoreSnapshot = async id => importBackup(new Blob([(await getSnapshot(id)).data], { type: 'application/json' }), 'restore');

export async function ordersCsv() {
  const { pmap, lmap } = await catalog();
  const rows = (await db.orders.toArray()).map(o => ({
    id: o.id, customer: o.customer, phone: o.phone || '', fulfilment: o.fulfilment, location: lmap[o.locationId]?.name || '', address: o.address || '', dueDate: o.dueDate || '',
    status: o.status, paymentStatus: paymentStatus(o), total: (o.total / 100).toFixed(2), paid: (paidTotal(o) / 100).toFixed(2), deliveryFee: ((o.deliveryFee || 0) / 100).toFixed(2),
    collectedDate: o.collectedDate || '', items: o.lines.map(l => `${l.qty} x ${pmap[l.productId]?.label || l.name || l.productId}`).join('; '), notes: o.notes || '',
  }));
  return window.Papa.unparse(rows.length ? rows : [{ id: '' }]);
}

export async function salesCsv(from = '', to = '') {
  const { pmap, tmap, gmap, lmap } = await catalog();
  const days = Object.fromEntries((await db.marketDays.toArray()).map(d => [d.id, d]));
  const rows = [];
  for (const s of (await db.sales.orderBy('timestamp').toArray()).filter(s => !s.voided)) {
    const d = days[s.marketDayId]; if (!d || (from && d.date < from) || (to && d.date > to)) continue;
    const nets = lineNets(s, pmap);
    s.lines.forEach((l, i) => rows.push({
      saleId: s.id, date: d.date, time: new Date(s.timestamp).toLocaleTimeString('en-AU'), location: lmap[d.location]?.name || '',
      payment: s.paymentMethod, type: tmap[pmap[l.productId]?.type]?.name || '', group: gmap[pmap[l.productId]?.group]?.name || '', category: pmap[l.productId]?.category || '', variety: pmap[l.productId]?.name || l.name || l.productId,
      qty: l.qty, unitPrice: (l.unitPrice / 100).toFixed(2), lineType: l.lineType, note: l.note || '',
      lineGross: (l.qty * l.unitPrice / 100).toFixed(2), lineNetOfDeals: (nets[i] / 100).toFixed(2), saleTotal: (s.total / 100).toFixed(2),
    }));
  }
  return window.Papa.unparse(rows.length ? rows : [{ saleId: '' }]);
}

export const saleLinesCsv = salesCsv;
