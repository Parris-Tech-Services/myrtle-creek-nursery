import './helpers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { db, openDatabase } = await import('../js/db.js');

test('1. a VersionError at startup never deletes the data and reports it clearly', async () => {
  await db.open();
  await db.sales.put({ id: 'precious', total: 400 });
  const realOpen = db.open.bind(db);
  db.open = async () => { throw Object.assign(new Error('The database is newer than this app'), { name: 'VersionError' }); };
  const out = await openDatabase();
  db.open = realOpen;
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'newer');
  assert.deepEqual(await db.sales.get('precious'), { id: 'precious', total: 400, updatedAt: (await db.sales.get('precious')).updatedAt });   // still there
  assert.equal(await db.sales.count(), 1);
});

test('1b. other open errors still surface', async () => {
  const realOpen = db.open.bind(db);
  db.open = async () => { throw Object.assign(new Error('boom'), { name: 'OtherError' }); };
  await assert.rejects(openDatabase(), /boom/);
  db.open = realOpen;
});
