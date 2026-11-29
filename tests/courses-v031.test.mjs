import assert from 'node:assert/strict';
import test from 'node:test';
import {listCourses, excludedCourses, planCheckout, planRemoval, previewLine, applyMirrored, courseIntent, guardCheckout} from '../src/shopping/checkout.js';
import {rows, addition} from '../src/family/domain.js';
import {parseList} from '../src/shopping/domain.js';
import {enqueue, fresh} from '../src/family/state.js';

const SCALE = 1000000;
const UID = 'device-test-1';
const lait = {
  id: 'lait', name: 'Lait', unit: 'L', stockMicros: 2 * SCALE, thresholdMicros: 2 * SCALE,
  targetMicros: 5 * SCALE, frequency: '', lastRestocked: null, revision: 3, deleted: false, authorUid: UID, details: {}, legacy: {},
};
const extra = {id: 'extra', revision: 1, quantityMicros: 2 * SCALE, status: 'active', createdBy: UID};
function group(partial = {}) {
  return {
    id: 'product_lait', productId: 'lait', name: 'Lait', unit: 'L', totalMicros: 5 * SCALE,
    automaticMicros: 3 * SCALE, productRevision: 3, needsReview: false, revision: 4,
    contributions: {extra}, checks: {extra: false}, checkAll: false, automaticChecked: false, fulfilledMicros: 0, ...partial,
  };
}
function cache(groups = [group()], products = [lait]) {
  return {products, groups};
}
function applyAll(before, commands) {
  const journal = new Set();
  let state = before;
  for (const command of commands) {
    const applied = applyMirrored(state, command, journal);
    assert.equal(applied.conflict, false, command.action);
    state = applied.cache;
  }
  return state;
}

test('achat complet suivi : stock 7, résidu 0, plus de ligne active', () => {
  const before = cache();
  const courses = listCourses(before);
  const laitRow = courses.find(row => row.id === 'product_lait');
  assert.equal(laitRow.manualMicros, 2 * SCALE);
  const plan = planCheckout(UID, courses, {product_lait: {selected: true, micros: 5 * SCALE}});
  const state = applyAll(before, plan.commands);
  assert.equal(state.products[0].stockMicros, 7 * SCALE);
  assert.equal(state.groups[0].totalMicros, 0);
  assert.equal(state.groups[0].contributions.extra.status, 'active');
  assert.equal(listCourses(state).some(row => row.id === 'product_lait'), false);
  assert.equal(previewLine(laitRow, 5 * SCALE).manualAfter, 0);
  assert.equal(previewLine(laitRow, 5 * SCALE).automaticAfter, 0);
});

test('achat partiel suivi : stock 6, automatique 0, supplément 1', () => {
  const before = cache();
  const row = listCourses(before)[0];
  const effect = previewLine(row, 4 * SCALE);
  assert.equal(effect.stockAfter, 6 * SCALE);
  assert.equal(effect.automaticAfter, 0);
  assert.equal(effect.manualAfter, SCALE);
  assert.equal(effect.remaining, SCALE);
  const state = applyAll(before, planCheckout(UID, listCourses(before), {product_lait: {selected: true, micros: 4 * SCALE}}).commands);
  const left = listCourses(state).find(item => item.id === 'product_lait');
  assert.equal(left.totalMicros, SCALE);
  assert.equal(left.manualMicros, SCALE);
  assert.equal(state.products[0].stockMicros, 6 * SCALE);
});

test('achat supérieur au besoin : stock exact, aucun résidu négatif', () => {
  const before = cache();
  const effect = previewLine(listCourses(before)[0], 9 * SCALE);
  assert.equal(effect.stockAfter, 11 * SCALE);
  assert.equal(effect.remaining, 0);
  assert.ok(effect.manualAfter >= 0);
  const state = applyAll(before, planCheckout(UID, listCourses(before), {product_lait: {selected: true, micros: 9 * SCALE}}).commands);
  assert.equal(state.products[0].stockMicros, 11 * SCALE);
  assert.equal(state.groups[0].totalMicros, 0);
  assert.equal(listCourses(state).length, 0);
});

test('achat ponctuel complet ou partiel : retiré, aucun stock créé', () => {
  const paper = group({
    id: 'free_papier', productId: null, name: 'Papier cadeau', unit: 'article', totalMicros: 2 * SCALE,
    automaticMicros: 0, productRevision: 0, revision: 2,
    contributions: {gift: {id: 'gift', revision: 1, quantityMicros: 2 * SCALE, status: 'active', createdBy: UID}},
  });
  const before = cache([paper], []);
  for (const bought of [2 * SCALE, SCALE]) {
    const courses = listCourses(before);
    const row = courses.find(item => item.id === 'free_papier');
    const plan = planCheckout(UID, courses, {free_papier: {selected: true, micros: bought}});
    assert.equal(previewLine(row, bought).remaining, 0);
    assert.equal(previewLine(row, bought).oneOff, true);
    assert.equal(plan.commands[0].action, 'purchaseFree');
    assert.equal(plan.commands.at(-1).action, bought < 2 * SCALE ? 'review' : 'purchaseFree');
    if (bought < 2 * SCALE) assert.equal(plan.commands[1].valueMicros, 0);
    const state = applyAll(before, plan.commands);
    assert.equal(state.groups[0].totalMicros, 0);
    assert.equal(state.products.length, 0);
    assert.equal(listCourses(state).some(item => item.id === 'free_papier'), false);
  }
});

test('article non coché et quantité résiduelle nulle : pas de fantôme', () => {
  const plan = planCheckout(UID, listCourses(cache()), {});
  assert.equal(plan.error, 'empty');
  const ghost = cache([group({totalMicros: 0, automaticMicros: 0})], [{...lait, stockMicros: 7 * SCALE}]);
  assert.equal(rows(ghost)[0].sources.length, 1);
  assert.equal(listCourses(ghost).length, 0);
  const review = cache([group({totalMicros: 0, needsReview: true, automaticMicros: 0})], [{...lait, stockMicros: 7 * SCALE}]);
  assert.equal(listCourses(review).length, 1);
  assert.equal(listCourses(review)[0].review, true);
});

test('suppression d’un ponctuel et d’un supplément, exclusion puis restauration', () => {
  const paper = listCourses(cache([group({
    id: 'free_papier', productId: null, name: 'Papier cadeau', unit: 'article', totalMicros: SCALE,
    automaticMicros: 0, productRevision: 0, revision: 2, contributions: {gift: {id: 'gift', revision: 1, quantityMicros: SCALE, status: 'active', createdBy: UID}},
  })], [])).find(row => row.id === 'free_papier');
  const removed = planRemoval(UID, paper, 'line');
  assert.deepEqual(removed.commands.map(command => command.action), ['review']);
  assert.equal(removed.commands[0].valueMicros, 0);
  assert.equal(removed.commands[0].targetCollection, 'shoppingLines');
  assert.ok(removed.commands.every(command => command.action !== 'purchase' && command.action !== 'purchaseFree' && command.targetCollection !== 'products'));

  const mixed = listCourses(cache())[0];
  const extraOnly = planRemoval(UID, mixed, 'extra');
  assert.deepEqual(extraOnly.commands.map(command => command.action), ['remove', 'review']);
  assert.equal(extraOnly.commands.at(-1).valueMicros, 3 * SCALE);
  const whole = planRemoval(UID, mixed, 'line');
  assert.equal(whole.commands.at(-1).choice, 'set_total');
  assert.equal(whole.commands.at(-1).valueMicros, 0);
  assert.ok(whole.commands.every(command => !String(command.action).toLowerCase().includes('purchase')));

  const alone = rows(cache([], [lait])).find(row => row.productId === 'lait');
  const excluded = planRemoval(UID, alone, 'line');
  assert.deepEqual(excluded.commands.map(command => [command.action, command.expectedRevision, command.valueMicros]), [['init', 0, 0], ['review', 1, 0]]);
  const hidden = cache([group({totalMicros: 0, automaticMicros: 3 * SCALE})]);
  assert.equal(listCourses(hidden).length, 0);
  assert.equal(excludedCourses(hidden).length, 1);
  const back = planRemoval(UID, excludedCourses(hidden)[0], 'restore');
  assert.equal(back.commands[0].action, 'review');
  assert.equal(back.commands[0].valueMicros, 3 * SCALE);
  const restored = applyAll(hidden, back.commands);
  assert.equal(listCourses(restored)[0].totalMicros, 3 * SCALE);
});

test('ajout manuel : nom seul, produit suivi, collage et erreurs précises', async () => {
  const products = [{id: 'lait', name: 'Lait', unit: 'L'}, {id: 'farine-a', name: 'Farine', unit: 'kg'}, {id: 'farine-b', name: 'Farine', unit: 'kg'}];
  const gift = parseList('Papier cadeau', [])[0];
  assert.equal(gift.quantity, '1');
  assert.equal(gift.unit, 'article');
  assert.equal(gift.productId, null);
  const created = await addition(UID, gift, {products: [], groups: []});
  assert.equal(created.choice, 'set_total');
  assert.equal(created.valueMicros, SCALE);
  assert.equal(created.targetCollection, 'shoppingLines');

  const tracked = parseList('2 L de lait', products)[0];
  await assert.rejects(addition(UID, tracked, cache([], [lait])), /explicit-duplicate-choice/);
  const added = await addition(UID, tracked, cache([], [lait]), 'add_extra');
  assert.equal(added.choice, 'add_extra');
  assert.equal(added.valueMicros, 2 * SCALE);
  const kept = await addition(UID, tracked, cache(), 'set_total');
  assert.equal(kept.choice, 'set_total');

  const pasted = parseList('3 pommes\n2 kg de pommes de terre\n1,5 L de lait\nDentifrice x 2', products);
  assert.equal(pasted.length, 4);
  assert.equal(pasted[2].productId, 'lait');
  assert.equal(pasted[2].quantity, '1.5');
  const ambiguous = parseList('Farine', products)[0];
  assert.equal(ambiguous.matchType, 'ambiguous');
  const badUnit = parseList('lait x1', products)[0];
  badUnit.unit = 'kg';
  await assert.rejects(addition(UID, badUnit, cache([], [lait]), 'add_extra'), e => e.message === 'units');
  const badQty = parseList('lait 1/2', products)[0];
  assert.equal(badQty.ambiguous, true);
});

test('double confirmation, file bloquée et conflit : pas de second achat ni d’abandon', () => {
  const before = cache();
  const courses = listCourses(before);
  const plan = planCheckout(UID, courses, {product_lait: {selected: true, micros: SCALE}});
  const journal = new Set();
  const first = applyMirrored(before, plan.commands[0], journal);
  const second = applyMirrored(first.cache, plan.commands[0], journal);
  assert.equal(second.replayed, true);
  assert.equal(second.cache.products[0].stockMicros, 3 * SCALE);
  const pending = enqueue(fresh(UID), plan.commands);
  pending.outbox[0].status = 'pending';
  const blocked = planCheckout(UID, courses, {product_lait: {selected: true, micros: SCALE}}, {}, pending.outbox);
  assert.equal(blocked.error, 'pending');
  assert.equal(courseIntent(pending.outbox, courses[0]).command.operationId, plan.commands[0].operationId);
  const conflicted = enqueue(fresh(UID), plan.commands);
  conflicted.outbox[0].status = 'conflict';
  conflicted.outbox[0].code = 'sync-conflict';
  assert.equal(planCheckout(UID, courses, {product_lait: {selected: true, micros: 2 * SCALE}}, {}, conflicted.outbox).error, 'blocked');
  assert.equal(conflicted.outbox[0].status, 'conflict');
  const moved = listCourses(cache());
  moved[0].product.revision = 9;
  assert.equal(guardCheckout(moved, plan.chosen), 'conflict');
});

test('libellés FR et DE des nouvelles actions', async () => {
  const {readFileSync} = await import('node:fs');
  const source = readFileSync(new URL('../src/family/ui.js', import.meta.url), 'utf8');
  for (const label of ['Retirer de la liste', 'Supprimer le supplément', 'Articles exclus', 'Réinitialiser les exclusions', 'Achat en attente de synchronisation', 'Reprendre le retrait du reste', 'Conserver le reste', 'Cette ligne a atteint 100 contributions', 'Un nouveau besoin automatique est apparu', 'Von der Liste nehmen', 'Zusatz entfernen', 'Ausgeschlossene Artikel', 'Ausschlüsse zurücksetzen', 'Kauf wartet auf die Synchronisierung', 'Restentfernung wiederaufnehmen', 'Rest behalten', '100 Beiträge', 'Ein neuer automatischer Bedarf']) {
    assert.equal(source.includes(label), true, label);
  }
});
