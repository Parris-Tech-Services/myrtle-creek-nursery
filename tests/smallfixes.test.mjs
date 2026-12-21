import { resetDb } from './helpers.mjs';
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const dbm = await import('../js/db.js');
const { db, stepStock } = dbm;
const sync = await import('../js/sync.js');
const { mergeRecords, pendingOps } = await import('../js/syncing.js');
const { mergeLocPrices, repriceLines, gmapAt } = await import('../js/pricing.js');
const { totalsByType } = await import('../js/util.js');

beforeEach(() => resetDb(db));
const asBlob = text => new Blob([text], { type: 'application/json' });
const T = (id, name, updatedAt) => ({ id, name, updatedAt });

test('merge does not bring back a record this device deleted after syncing it', () => {
  const remote = [T('a', 'A', 10), T('b', 'B', 10), T('c', 'C', 30)];
  const local = [T('a', 'A', 10)];
  const state = { 'types:b': { id: 'types:b', acked: 10 }, 'types:c': { id: 'types:c', acked: 10, gone: true } };
  const ids = mergeRecords('types', local, remote, 'merge', state).write.map(r => r.id);
  assert.deepEqual(ids, ['c'], 'b stays deleted; c was edited after we deleted it so it may return');
});

test('importing a file in merge mode keeps pending deletions, and restoring an older file never deletes newer records from the sheet', async () => {
  dbm.stamping.on = false;
  try {
    await db.types.bulkPut([T('a', 'A', 10), T('b', 'B', 10)]);
    const file = asBlob(await sync.buildBackupText());
    await db.types.delete('b');   // deleted since the backup; the sheet has not been told yet
    await db.syncState.bulkPut([{ id: 'types:a', acked: 10 }, { id: 'types:b', acked: 10 }]);
    await sync.importBackup(file, 'merge');
    assert.deepEqual((await db.types.toArray()).map(t => t.id), ['a'], 'merge did not resurrect b');
    assert.ok(await db.syncState.get('types:b'), 'the deletion still waits to be sent');
    const live = { types: await db.types.toArray() }, state = Object.fromEntries((await db.syncState.toArray()).map(r => [r.id, r]));
    assert.ok(pendingOps(live, state).some(o => o.deleted && o.id === 'b'));

    // a sale made and synced after the file was saved: restoring the older file removes it here, but must not remove it from the sheet
    const z = T('z', 'Z', 11), pendingNow = async () => pendingOps({ types: await db.types.toArray() }, Object.fromEntries((await db.syncState.toArray()).map(r => [r.id, r])));
    await db.types.put(z);
    await db.syncState.put({ id: 'types:z', acked: 11 });
    await sync.importBackup(file, 'restore');
    assert.deepEqual((await db.types.toArray()).map(t => t.id), ['a', 'b']);
    assert.ok(!(await pendingNow()).some(o => o.deleted), 'nothing is deleted from the sheet');
    assert.ok((await pendingNow()).some(o => o.id === 'b'), 'restored rows are re-sent');
    const state3 = Object.fromEntries((await db.syncState.toArray()).map(r => [r.id, r]));
    assert.deepEqual(mergeRecords('types', await db.types.toArray(), [z], 'merge', state3).write, [z], 'merging from the sheet gets the newer record back');
  } finally { dbm.stamping.on = true; }
});

test('saving a pricing group keeps the prices of hidden markets', () => {
  const old = { jam: { unit: 600, deals: [] }, hid: { unit: 700, deals: [{ qty: 2, price: 1200 }] } };
  const edited = { jam: { unit: 650, deals: [] } };
  assert.deepEqual(mergeLocPrices(old, edited, ['jam']), { hid: old.hid, jam: edited.jam });
  assert.deepEqual(mergeLocPrices(old, {}, ['jam']), { hid: old.hid }, 'removing a visible market price still works');
  assert.equal(mergeLocPrices({ jam: old.jam }, {}, ['jam']), undefined);
});

test('moving a held order to another market reprices lines unless the price is not the old market price', () => {
  const pmap = { p1: { id: 'p1', group: 'g' }, p2: { id: 'p2', group: 'g' }, t: { id: 't', group: 'g', price: 3000 } };
  const gmap = { g: { id: 'g', unit: 500, deals: [], locPrices: { wyn: { unit: 600, deals: [] } } } };
  const lines = [{ productId: 'p1', qty: 1, unitPrice: 500, lineType: 'normal' }, { productId: 'p2', qty: 1, unitPrice: 450, lineType: 'normal' }, { productId: 't', qty: 1, unitPrice: 3000, lineType: 'normal' }];
  const out = repriceLines(lines, pmap, gmapAt(gmap, null), gmapAt(gmap, 'wyn'));
  assert.deepEqual(out.map(l => l.unitPrice), [600, 450, 3000]);
});

test('sales by type include delivery fees so they add up to total sales', () => {
  const pmap = { p1: { type: 'tube', group: 'g' } }, tmap = { tube: { name: 'Tube' } };
  const sales = [
    { lines: [{ productId: 'p1', qty: 2, unitPrice: 500, lineType: 'normal' }], total: 1000, savingsByGroup: {} },
    { lines: [{ productId: 'p1', qty: 1, unitPrice: 500, lineType: 'normal' }], total: 1000, deliveryFee: 500, savingsByGroup: {} },
  ];
  const t = totalsByType(sales, pmap, tmap);
  assert.equal(Object.values(t).reduce((n, a) => n + a.t, 0), 2000);
  assert.equal(t['Delivery fees'].t, 500);
});

test('minus on a stock of zero changes nothing, so its undo cannot add stock', async () => {
  await db.stock.put({ id: 'p1|nursery', productId: 'p1', locationId: 'nursery', qty: 0 });
  assert.equal(await stepStock('p1', -1), 0);
  await db.stock.put({ id: 'p2|nursery', productId: 'p2', locationId: 'nursery', qty: 3 });
  assert.equal(await stepStock('p2', -1), -1);
  assert.equal(await stepStock('p2', 1), 1);
});

test('the connection page hides the code until Show code is tapped', () => {
  let html = '';
  const ctx = { PropertiesService: { getScriptProperties: () => ({ getProperty: () => null, setProperty: () => {} }) }, ScriptApp: { getService: () => ({ getUrl: () => 'https://example.invalid/exec' }) },
    Utilities: { base64Encode: s => s, getUuid: () => 'x' }, HtmlService: { createHtmlOutput: h => { html = h; return { setTitle: () => ({}) }; } } };
  vm.runInNewContext(readFileSync(new URL('../apps-script.gs', import.meta.url), 'utf8') + '\nconnectPage_();', ctx);
  assert.match(html, /<textarea[^>]*-webkit-text-security:disc/);
  assert.match(html, /Show code/);
});
