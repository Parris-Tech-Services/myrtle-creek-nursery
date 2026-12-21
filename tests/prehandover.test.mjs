import { resetDb } from './helpers.mjs';
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const { db, dayCash, owed } = await import('../js/db.js');
const close = await import('../js/stockclose.js');
const flow = await import('../js/orderflow.js');

const DAY = { id: 'd1', date: '2026-12-01', location: 'jamison', status: 'open', float: 5000 };
const sale = (id, productId, qty) => ({ id, marketDayId: 'd1', timestamp: 1, lines: [{ productId, qty, unitPrice: 400, lineType: 'normal' }], total: qty * 400, dealSavings: 0, paymentMethod: 'card', payments: [{ method: 'card', amount: qty * 400 }], voided: false });
beforeEach(() => resetDb(db));

test('2. no inline event handlers anywhere (the CSP blocks them)', () => {
  const files = readdirSync(new URL('../js/', import.meta.url)).map(f => 'js/' + f).concat('index.html');
  for (const f of files) {
    const text = readFileSync(new URL('../' + f, import.meta.url), 'utf8');
    assert.equal(/<[a-z][^>]*\son[a-z]+\s*=\s*["']/i.test(text), false, `${f} has an inline handler`);
  }
  assert.match(readFileSync(new URL('../index.html', import.meta.url), 'utf8'), /script-src 'self'(?! 'unsafe-inline')/);
});

const dayRow = async (p, extra = {}) => db.dayStock.put({ id: 'd1|' + p, marketDayId: 'd1', productId: p, taken: 10, returned: null, ...extra });
const stockQty = async p => (await db.stock.get(p + '|nursery'))?.qty;

test('3. use expected fills assumed (unverified) rows, once, and leaves counted rows alone', async () => {
  await db.marketDays.put({ ...DAY });
  await db.stock.bulkPut(['a', 'b'].map(p => ({ id: p + '|nursery', productId: p, locationId: 'nursery', qty: 20 })));
  await db.sales.bulkPut([sale('s1', 'a', 3), sale('s2', 'b', 3)]);
  await dayRow('a'); await dayRow('b');
  await close.assumeReturnedDb('d1');                                       // what the end-of-day screen does first: a and b are assumed 7
  await db.dayStock.update('d1|b', { returned: 5, returnedVerified: true, returnedAssumed: false });   // a person counted b as 5
  assert.equal(await close.useExpectedDb('d1'), 1);                          // only a
  const a = await db.dayStock.get('d1|a'), b = await db.dayStock.get('d1|b');
  assert.deepEqual([a.returned, a.returnedVerified], [7, true]);
  assert.deepEqual([b.returned, b.returnedVerified], [5, true]);
  assert.equal(await stockQty('a'), 27);                                     // 20 + 7, once
  assert.equal(await stockQty('b'), 20);                                     // untouched
  assert.equal(await close.useExpectedDb('d1'), 0);                          // second press is harmless
  assert.equal(await stockQty('a'), 27);
});

test('3b. use expected after verify-all does not adjust stock again', async () => {
  await db.marketDays.put({ ...DAY });
  await db.stock.put({ id: 'a|nursery', productId: 'a', locationId: 'nursery', qty: 20 });
  await db.sales.put(sale('s1', 'a', 3));
  await dayRow('a');
  await close.assumeReturnedDb('d1');
  const r = await db.dayStock.get('d1|a');
  await db.stock.update('a|nursery', { qty: 27 }); await db.dayStock.put({ ...r, returnedVerified: true });   // verify-all: +7, verified
  assert.equal(await close.useExpectedDb('d1'), 0);
  assert.equal(await stockQty('a'), 27);
});

const order = (extra = {}) => ({ id: 'o1', customer: 'Sam', status: 'cancelled', total: 3000, lines: [], payments: [{ id: 'p1', amount: 2000, method: 'cash', marketDayId: null }, { id: 'p2', amount: 1000, method: 'card', marketDayId: null }], ...extra });

test('4. refunding a cash order from the float is a cash out of the open day; card part is not', async () => {
  await db.marketDays.put({ ...DAY });
  await db.orders.put(order());
  const before = (await dayCash(DAY, [])).expected;
  const r = await flow.refundOrderDb('o1', { fromFloat: true });
  assert.equal(r.ok, true); assert.equal(r.cash, 2000);
  assert.equal((await dayCash(DAY, [])).expected, before - 2000);
  assert.equal((await dayCash(DAY, [])).expenses, 0);                        // a refund is not a business expense
  assert.equal((await owed()).total, 0);                                      // and not "borrowed from the float"
  assert.equal((await db.orders.get('o1')).refunded, true);
  assert.equal((await flow.refundOrderDb('o1', { fromFloat: true })).ok, false);   // never twice
  assert.equal(await db.cashMovements.count(), 1);
});

test('4b. refund not from the float, or with no open day, records no cash movement; card-only order never does', async () => {
  await db.orders.put(order());
  assert.equal((await flow.refundOrderDb('o1', { fromFloat: false })).ok, true);
  await db.orders.put(order({ id: 'o2', payments: [{ id: 'p3', amount: 500, method: 'card' }] }));
  assert.equal((await flow.refundOrderDb('o2', { fromFloat: true })).ok, true);   // no open day, card only
  assert.equal(await db.cashMovements.count(), 0);
  await db.orders.put(order({ id: 'o3' }));
  assert.equal((await flow.refundOrderDb('o3', { fromFloat: true })).ok, false);  // cash from float needs an open day
  assert.equal((await db.orders.get('o3')).refunded, undefined);
});
