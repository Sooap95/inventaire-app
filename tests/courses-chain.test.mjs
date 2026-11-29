import assert from 'node:assert/strict';
import test from 'node:test';
import {familyEngine} from '../src/family/engine.js';
import {memoryStore} from '../src/family/store.js';
import {addition, rows} from '../src/family/domain.js';
import {parseList} from '../src/shopping/domain.js';
import {applyMirrored, courseChain, listCourses, planCheckout, planKeepRemainder, planRemoval, planResumeClosure, suggestedReviewMicros} from '../src/shopping/checkout.js';

const SCALE = 1000000;
const UID = 'family-alice';

function paper(total = 2 * SCALE, revision = 2) {
  return {
    products: [],
    groups: [{
      id: 'free_papier', productId: null, name: 'Papier cadeau', unit: 'article', totalMicros: total,
      automaticMicros: 0, productRevision: 0, needsReview: false, revision,
      contributions: {}, checks: {}, checkAll: false, automaticChecked: false, fulfilledMicros: 0,
    }],
  };
}

function journalOf(seed) {
  const docs = structuredClone(seed);
  const applied = new Map();
  return {
    docs,
    purchaseCount() {return [...applied.values()].filter(action => action === 'purchase' || action === 'purchaseFree').length;},
    async write(command) {
      if (applied.has(command.operationId)) return {replayed: true};
      const mirror = applyMirrored({products: docs.products, groups: docs.groups}, command, new Set(applied.keys()));
      if (mirror.conflict) throw {code: 'sync-conflict'};
      docs.products = mirror.cache.products;
      docs.groups = mirror.cache.groups;
      applied.set(command.operationId, command.action);
      return {replayed: false};
    },
  };
}

async function openEngine(seed, write, online = () => true) {
  const store = memoryStore();
  await store.mutate(UID, state => ({...state, cache: structuredClone(seed)}));
  const engine = familyEngine({uid: UID, store, transport: {member: async () => {}, watch: () => () => {}, write}, online});
  await engine.start();
  return {engine, store};
}

function rowOf(cache, id = 'free_papier') {
  return rows(cache).find(row => row.id === id);
}

function partialPlan(cache = paper()) {
  return planCheckout(UID, listCourses(cache), {free_papier: {selected: true, micros: SCALE}});
}

test('ponctuel partiel : achat confirmé, clôture en conflit, reprise sans second achat', async () => {
  const seed = paper();
  const plan = partialPlan(seed);
  assert.deepEqual(plan.commands.map(command => command.action), ['purchaseFree', 'review']);
  const journal = journalOf(seed);
  let closed = false;
  const {engine, store} = await openEngine(seed, async command => {
    if (command.action === 'review' && !closed) throw {code: 'sync-conflict'};
    return journal.write(command);
  });
  try {
    await engine.submit(plan.commands);
    const blocked = (await store.read(UID)).outbox;
    assert.deepEqual(blocked.map(item => [item.command.action, item.status]), [['purchaseFree', 'ack'], ['review', 'conflict']]);
    assert.equal(journal.purchaseCount(), 1);
    assert.equal(journal.docs.groups[0].totalMicros, SCALE);
    const live = rowOf(journal.docs);
    const queued = blocked.map((item, index) => ({...item, createdAt: index + 1}));
    assert.equal(courseChain(queued, live).phase, 'blocked');
    assert.equal(planResumeClosure(UID, live, queued).error, 'blocked');
    assert.equal(planCheckout(UID, [live], {free_papier: {selected: true, micros: SCALE}}, {}, queued).error, 'blocked');
    await engine.cancel(plan.commands[1].operationId);
    const cancelled = (await store.read(UID)).outbox.map((item, index) => ({...item, createdAt: index + 1}));
    assert.equal(cancelled[1].status, 'cancelled');
    assert.equal(courseChain(cancelled, live).phase, 'unclosed');
    assert.equal(planCheckout(UID, [live], {free_papier: {selected: true, micros: SCALE}}, {}, cancelled).error, 'unclosed');
    const resume = planResumeClosure(UID, live, cancelled);
    assert.deepEqual(resume.commands.map(command => command.action), ['review']);
    assert.equal(resume.commands[0].valueMicros, 0);
    assert.equal(resume.commands[0].operationId.endsWith(':close'), true);
    assert.notEqual(resume.commands[0].operationId, plan.commands[1].operationId);
    assert.equal(resume.commands.some(command => String(command.action).toLowerCase().includes('purchase')), false);
    const keep = planKeepRemainder(UID, live, cancelled);
    assert.equal(keep.commands[0].action, 'review');
    assert.equal(keep.commands[0].valueMicros, live.totalMicros);
    assert.equal(keep.commands[0].operationId.endsWith(':keep'), true);
    closed = true;
    await engine.submit(resume.commands);
    assert.equal(journal.purchaseCount(), 1);
    assert.equal(journal.docs.groups[0].totalMicros, 0);
    assert.equal((await store.read(UID)).outbox.filter(item => item.command.action === 'purchaseFree' && item.status === 'ack').length, 1);
  } finally {await engine.close();}
});

test('ponctuel partiel : coupure réseau puis réouverture, une seule écriture de chaque commande', async () => {
  const seed = paper();
  const plan = partialPlan(seed);
  const journal = journalOf(seed);
  let online = true;
  let hold = true;
  const first = await openEngine(seed, async command => {
    if (command.action === 'review' && hold) {online = false; throw {code: 'unavailable'};}
    return journal.write(command);
  }, () => online);
  try {
    await first.engine.submit(plan.commands);
    const mid = await first.store.read(UID);
    assert.deepEqual(mid.outbox.map(item => [item.command.action, item.status]), [['purchaseFree', 'ack'], ['review', 'pending']]);
    assert.equal(journal.purchaseCount(), 1);
  } finally {await first.engine.close();}
  hold = false;
  const store = first.store;
  const engine = familyEngine({uid: UID, store, transport: {member: async () => {}, watch: () => () => {}, write: command => journal.write(command)}, online: () => true});
  try {
    await engine.start();
    await engine.flush();
    const done = await store.read(UID);
    assert.deepEqual(done.outbox.map(item => item.status), ['ack', 'ack']);
    assert.equal(journal.purchaseCount(), 1);
    assert.equal(journal.docs.groups[0].totalMicros, 0);
    await engine.flush();
    assert.equal(journal.purchaseCount(), 1);
  } finally {await engine.close();}
});

test('ponctuel partiel : autre appareil entre les deux commandes, annulation puis clôture au nouvel état', async () => {
  const seed = paper();
  const plan = partialPlan(seed);
  const journal = journalOf(seed);
  const {engine, store} = await openEngine(seed, async command => {
    const result = await journal.write(command);
    if (command.action === 'purchaseFree') journal.docs.groups[0].revision += 1;
    return result;
  });
  try {
    await engine.submit(plan.commands);
    assert.equal(journal.purchaseCount(), 1);
    assert.equal((await store.read(UID)).outbox[1].status, 'conflict');
    await engine.cancel(plan.commands[1].operationId);
    const outbox = (await store.read(UID)).outbox.map((item, index) => ({...item, createdAt: index + 1}));
    const live = rowOf(journal.docs);
    assert.equal(live.group.revision, 4);
    const resume = planResumeClosure(UID, live, outbox);
    assert.equal(resume.commands[0].expectedRevision, 4);
    assert.equal(resume.commands[0].action, 'review');
    await engine.submit(resume.commands);
    assert.equal(journal.purchaseCount(), 1);
    assert.equal(journal.docs.groups[0].totalMicros, 0);
  } finally {await engine.close();}
});

test('retrait en plusieurs commandes : la première reste, la suite conflictuelle ne se répète pas', async () => {
  const product = {id: 'lait', name: 'Lait', unit: 'L', stockMicros: 2 * SCALE, thresholdMicros: 2 * SCALE, targetMicros: 5 * SCALE, frequency: '', lastRestocked: null, revision: 3, deleted: false};
  const seed = {products: [product], groups: [{
    id: 'product_lait', productId: 'lait', name: 'Lait', unit: 'L', totalMicros: 5 * SCALE, automaticMicros: 3 * SCALE,
    productRevision: 3, needsReview: false, revision: 4,
    contributions: {
      'contrib-aaa': {id: 'contrib-aaa', revision: 1, quantityMicros: SCALE, status: 'active', createdBy: UID},
      'contrib-bbb': {id: 'contrib-bbb', revision: 1, quantityMicros: SCALE, status: 'active', createdBy: UID},
    },
    checks: {'contrib-aaa': false, 'contrib-bbb': false}, checkAll: false, automaticChecked: false, fulfilledMicros: 0,
  }]};
  const removal = planRemoval(UID, rowOf(seed, 'product_lait'), 'line');
  assert.deepEqual(removal.commands.map(command => command.action), ['remove', 'remove', 'review']);
  const journal = journalOf(seed);
  let removes = 0;
  const {engine, store} = await openEngine(seed, async command => {
    if (command.action === 'remove' && ++removes === 2) throw {code: 'sync-conflict'};
    return journal.write(command);
  });
  try {
    await engine.submit(removal.commands);
    assert.equal(journal.docs.groups[0].contributions['contrib-aaa'].status, 'removed');
    assert.equal(journal.docs.groups[0].contributions['contrib-bbb'].status, 'active');
    assert.equal(journal.purchaseCount(), 0);
    assert.equal(journal.docs.products[0].stockMicros, 2 * SCALE);
    await engine.cancel(removal.commands[1].operationId);
    await engine.flush();
    assert.equal((await store.read(UID)).outbox[2].status, 'conflict');
    await engine.cancel(removal.commands[2].operationId);
    const again = planRemoval(UID, rowOf(journal.docs, 'product_lait'), 'line');
    assert.deepEqual(again.commands.map(command => [command.action, command.entryId || null]), [['remove', 'contrib-bbb'], ['review', null]]);
    await engine.submit(again.commands);
    assert.equal(journal.docs.groups[0].contributions['contrib-bbb'].status, 'removed');
    assert.equal(journal.docs.groups[0].contributions['contrib-aaa'].status, 'removed');
    assert.equal(journal.docs.groups[0].totalMicros, 0);
    assert.equal(journal.docs.products[0].stockMicros, 2 * SCALE);
    assert.equal(journal.purchaseCount(), 0);
    assert.equal((await store.read(UID)).outbox.filter(item => item.command.action === 'remove' && item.command.entryId === 'contrib-aaa' && item.status === 'ack').length, 1);
  } finally {await engine.close();}
});

test('100 contributions historiques bloquent un ajout, pas un achat', async () => {
  const contributions = {};
  for (let index = 0; index < 100; index += 1) {
    const id = 'hist-' + String(index).padStart(4, '0');
    contributions[id] = {id, revision: 1, quantityMicros: SCALE, status: 'removed', createdBy: UID};
  }
  const product = {id: 'lait', name: 'Lait', unit: 'L', stockMicros: 2 * SCALE, thresholdMicros: 2 * SCALE, targetMicros: 5 * SCALE, frequency: '', lastRestocked: null, revision: 3, deleted: false};
  const group = {id: 'product_lait', productId: 'lait', name: 'Lait', unit: 'L', totalMicros: 5 * SCALE, automaticMicros: 3 * SCALE, productRevision: 3, needsReview: false, revision: 4, contributions, checks: {}, checkAll: false, automaticChecked: false, fulfilledMicros: 0};
  const before = {products: [product], groups: [group]};
  const parsed = parseList('lait x1', [{id: 'lait', name: 'Lait', unit: 'L'}])[0];
  await assert.rejects(addition(UID, parsed, before, 'add_extra'), error => error.message === 'contribution-limit');
  const plan = planCheckout(UID, listCourses(before), {product_lait: {selected: true, micros: SCALE}});
  const applied = applyMirrored(before, plan.commands[0], new Set());
  assert.equal(applied.conflict, false);
  assert.equal(Object.keys(applied.cache.groups[0].contributions).length, 100);
  assert.equal(applied.cache.products[0].stockMicros, 3 * SCALE);
});

test('produit acheté puis exclu : un nouveau besoin le ramène, sans écriture silencieuse', () => {
  const product = {id: 'lait', name: 'Lait', unit: 'L', stockMicros: 2 * SCALE, thresholdMicros: 2 * SCALE, targetMicros: 5 * SCALE, frequency: '', lastRestocked: null, revision: 3, deleted: false};
  const group = {id: 'product_lait', productId: 'lait', name: 'Lait', unit: 'L', totalMicros: 5 * SCALE, automaticMicros: 3 * SCALE, productRevision: 3, needsReview: false, revision: 4, contributions: {extra: {id: 'extra', revision: 1, quantityMicros: 2 * SCALE, status: 'active', createdBy: UID}}, checks: {extra: false}, checkAll: false, automaticChecked: false, fulfilledMicros: 0};
  let state = {products: [product], groups: [group]};
  const bought = planCheckout(UID, listCourses(state), {product_lait: {selected: true, micros: 5 * SCALE}});
  const journal = new Set();
  for (const command of bought.commands) {
    const applied = applyMirrored(state, command, journal);
    assert.equal(applied.conflict, false);
    state = applied.cache;
  }
  assert.equal(listCourses(state).length, 0);
  state.products[0].stockMicros = 0;
  state.products[0].revision += 1;
  const returned = listCourses(state);
  assert.equal(returned.length, 1);
  assert.equal(returned[0].review, true);
  assert.equal(returned[0].totalMicros, 0);
  assert.equal(suggestedReviewMicros(returned[0]), 5 * SCALE);
  const review = {actorUid: UID, operationId: 'review-return-0001', confirmed: true, targetCollection: 'shoppingLines', targetId: 'product_lait', expectedRevision: state.groups[0].revision, expectedProductRevision: state.products[0].revision, productId: 'lait', action: 'review', choice: 'set_total', valueMicros: suggestedReviewMicros(returned[0])};
  const restored = applyMirrored(state, review, journal);
  assert.equal(restored.conflict, false);
  const line = listCourses(restored.cache)[0];
  assert.equal(line.review, false);
  assert.equal(line.totalMicros, 5 * SCALE);
  assert.equal(restored.cache.products[0].stockMicros, 0);
});
