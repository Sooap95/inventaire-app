// Courses V0.3.1 — préparation pure d'un lot d'achats, retraits et exclusions.
// Les écritures réelles restent des commandes déjà acceptées par le journal
// familial (purchase, purchaseFree, review, remove, init). Ce module ne
// contacte pas Firestore, n'efface aucune intention et ne modifie pas les règles.
import {rows, base} from '../family/domain.js';
import {autoMicros} from '../../security/src/contracts.mjs';

const SCALE = 1000000;
const OP = /^[\w:-]{8,160}$/;
const CLOSED = new Set(['ack', 'cancelled']);

export function isActiveCourse(row) {
  // Le besoin résiduel est totalMicros. Une contribution encore « active »
  // conserve l'historique d'annulation, mais ne maintient pas une ligne à 0.
  // Une vraie révision reste visible, même à quantité nulle.
  return !!(row && (row.totalMicros > 0 || row.review));
}

export function listCourses(cache) {
  return rows(cache).filter(isActiveCourse);
}

// Besoin automatique encore réel, retiré de la liste actuelle sans toucher au stock.
export function excludedCourses(cache) {
  return rows(cache).filter(row => row.productId && !row.missing && !row.review && row.totalMicros <= 0 && row.automaticMicros > 0);
}

export function stepMicros(unit) {
  return /^(kg|l|litre|litres|liter)$/i.test(String(unit || '').trim()) ? SCALE / 10 : SCALE;
}

function quantityOk(n) {
  return Number.isSafeInteger(n) && n > 0 && n <= 1e12;
}

function demandCut(row, bought) {
  return Math.min(bought, row.totalMicros || 0);
}

// Aperçu aligné sur le journal : le stock suit la quantité achetée.
// Un ponctuel confirmé (même partiel) quitte la liste : le complément est une
// révision set_total 0, pas une création de stock.
export function previewLine(row, purchasedMicros) {
  const bought = quantityOk(purchasedMicros) ? purchasedMicros : 0;
  const tracked = !!row.productId && !!row.product && !row.product.deleted;
  const oneOff = !tracked;
  const applied = demandCut(row, bought);
  const stockBefore = tracked ? row.product.stockMicros : null;
  const stockAfter = tracked ? stockBefore + bought : null;
  const remaining = oneOff
    ? (bought > 0 ? 0 : (row.totalMicros || 0))
    : (row.group || !tracked)
      ? Math.max(0, (row.totalMicros || 0) - applied)
      : Math.max(0, (row.product.targetMicros || 0) - stockAfter);
  const automaticAfter = tracked ? autoMicros({...row.product, stockMicros: stockAfter}) : 0;
  const manualAfter = Math.max(0, remaining - automaticAfter);
  return {bought, applied, stockBefore, stockAfter, remaining, tracked, oneOff, automaticAfter, manualAfter};
}

export function courseIntent(outbox, row) {
  return courseChain(outbox, row).head;
}

function touches(command, row) {
  if (!command || !row) return false;
  if (command.action === 'purchase' && row.productId && command.targetId === row.productId) return true;
  if (command.targetId !== row.id) return false;
  return ['purchaseFree', 'review', 'remove', 'init'].includes(command.action);
}

// Une chaîne ouverte ou un achat ponctuel déjà confirmé dont le retrait du
// reste n'est pas acquitté. Aucune annulation automatique.
export function courseChain(outbox, row) {
  const idle = {phase: 'idle', head: null, purchaseAck: false, canResumeClose: false, purchaseOperationId: null};
  if (!row) return idle;
  const related = (outbox || []).filter(item => touches(item?.command, row));
  const open = related.filter(item => item && !CLOSED.has(item.status));
  const head = open[0] || null;
  const purchase = related.filter(item => item.status === 'ack' && item.command.action === 'purchaseFree').at(-1) || null;
  const resolved = !!(purchase && related.some(item => item.status === 'ack' && item.command.action === 'review' && (item.createdAt || 0) >= (purchase.createdAt || 0)));
  let phase = 'idle';
  if (head && ['pending', 'sending'].includes(head.status)) phase = 'pending';
  else if (head) phase = 'blocked';
  else if (purchase && !row.productId && (row.totalMicros || 0) > 0 && !resolved) phase = 'unclosed';
  return {phase, head, purchaseAck: !!purchase, canResumeClose: phase === 'unclosed', purchaseOperationId: purchase?.command.operationId || null};
}

export function suggestedReviewMicros(row) {
  return Math.max(0, row?.totalMicros || 0, row?.automaticMicros || 0);
}

export function planCheckout(uid, courseRows, picks, operationIds = {}, outbox = []) {
  if (typeof uid !== 'string' || !uid) return {error: 'identity', chosen: [], commands: []};
  const chosen = [];
  const commands = [];
  for (const row of courseRows) {
    const pick = picks?.[row.id];
    if (!pick?.selected) continue;
    if (row.review || row.missing) return {error: 'review', chosen: [], commands: []};
    if (!quantityOk(pick.micros)) return {error: 'quantity', chosen: [], commands: []};
    const chain = courseChain(outbox, row);
    if (chain.phase === 'pending') return {error: 'pending', chosen: [], commands: []};
    if (chain.phase === 'blocked') return {error: 'blocked', chosen: [], commands: []};
    if (chain.phase === 'unclosed') return {error: 'unclosed', chosen: [], commands: []};
    const operationId = operationIds[row.id] || crypto.randomUUID();
    if (!OP.test(operationId)) return {error: 'identity', chosen: [], commands: []};
    const tracked = !!row.productId;
    const item = {
      rowId: row.id,
      operationId,
      purchasedMicros: pick.micros,
      productRevision: row.product?.revision || 0,
      groupRevision: row.group?.revision || 0,
      totalMicros: row.totalMicros,
      name: row.name,
      unit: row.unit,
      productId: tracked ? row.productId : null,
      tracked,
    };
    chosen.push(item);
    commands.push(commandFor(uid, item));
    if (!tracked && item.purchasedMicros < (row.totalMicros || 0)) commands.push(oneOffClosure(uid, row, operationId));
  }
  if (!chosen.length) return {error: 'empty', chosen: [], commands: []};
  return {error: null, chosen, commands};
}

function shoppingCommand(uid, row, action, expectedRevision, extra = {}) {
  return {
    ...base(uid, 'shoppingLines', row.group?.id || row.id, expectedRevision, action),
    expectedProductRevision: row.product?.revision || 0,
    productId: row.productId || null,
    entryId: null,
    choice: 'unchanged',
    valueMicros: 0,
    ...extra,
  };
}

function oneOffClosure(uid, row, purchaseOperationId) {
  const operationId = purchaseOperationId + ':close';
  return shoppingCommand(uid, row, 'review', (row.group?.revision || 0) + 1, {
    operationId,
    choice: 'set_total',
    valueMicros: 0,
  });
}

// Reprise après un purchaseFree acquitté dont la révision de clôture n'a pas
// abouti. Nouvel identifiant, aucune répétition de l'achat.
export function planResumeClosure(uid, row, outbox = []) {
  if (typeof uid !== 'string' || !uid || !row?.group || row.productId) return {error: 'missing', commands: []};
  const chain = courseChain(outbox, row);
  if (chain.phase === 'pending') return {error: 'pending', commands: []};
  if (chain.phase === 'blocked') return {error: 'blocked', commands: []};
  if (!chain.canResumeClose) return {error: 'empty', commands: []};
  const operationId = crypto.randomUUID() + ':close';
  return {error: null, commands: [shoppingCommand(uid, row, 'review', row.group.revision, {operationId, choice: 'set_total', valueMicros: 0})]};
}

// Le reste déjà affiché est conservé par une révision, pas par un second achat.
export function planKeepRemainder(uid, row, outbox = []) {
  if (typeof uid !== 'string' || !uid || !row?.group || row.productId || !(row.totalMicros > 0)) return {error: 'empty', commands: []};
  const chain = courseChain(outbox, row);
  if (chain.phase === 'pending') return {error: 'pending', commands: []};
  if (chain.phase === 'blocked') return {error: 'blocked', commands: []};
  if (!chain.canResumeClose) return {error: 'empty', commands: []};
  const operationId = crypto.randomUUID() + ':keep';
  return {error: null, commands: [shoppingCommand(uid, row, 'review', row.group.revision, {operationId, choice: 'set_total', valueMicros: row.totalMicros})]};
}

export function commandFor(uid, item) {
  const tracked = item.tracked;
  return {
    actorUid: uid,
    operationId: item.operationId,
    confirmed: true,
    targetCollection: tracked ? 'products' : 'shoppingLines',
    targetId: tracked ? item.productId : item.rowId,
    expectedRevision: tracked ? item.productRevision : item.groupRevision,
    expectedGroupRevision: item.groupRevision || 0,
    action: tracked ? 'purchase' : 'purchaseFree',
    valueMicros: item.purchasedMicros,
    choice: 'unchanged',
  };
}

// Refuse le lot si la liste ou le stock a changé depuis l'aperçu.
// Ne produit aucune commande de compensation et n'abandonne rien.
export function guardCheckout(courseRows, chosen) {
  if (!chosen?.length) return 'empty';
  for (const item of chosen) {
    const row = courseRows.find(candidate => candidate.id === item.rowId);
    if (!row || row.review || row.missing) return 'conflict';
    if ((row.product?.revision || 0) !== item.productRevision) return 'conflict';
    if ((row.group?.revision || 0) !== item.groupRevision) return 'conflict';
    if (row.totalMicros !== item.totalMicros) return 'conflict';
    if ((row.productId || null) !== item.productId) return 'conflict';
  }
  return null;
}

function activeSources(row) {
  return (row.sources || []).filter(source => source.status === 'active' && source.id);
}

// Retrait ou exclusion. Jamais un achat, jamais une écriture produit.
// mode : line (quitter la liste), extra (supplément seulement), restore.
export function planRemoval(uid, row, mode) {
  if (typeof uid !== 'string' || !uid || !row) return {error: 'identity', commands: []};
  if (row.missing) return {error: 'missing', commands: []};
  if (mode === 'restore') return planRestore(uid, row);
  if (mode === 'extra') return planDropExtra(uid, row);
  if (mode === 'line') return planDropLine(uid, row);
  return {error: 'mode', commands: []};
}

function planRestore(uid, row) {
  if (!row.productId || !row.group || row.automaticMicros <= 0) return {error: 'empty', commands: []};
  return {error: null, commands: [shoppingCommand(uid, row, 'review', row.group.revision, {choice: 'set_total', valueMicros: row.automaticMicros})]};
}

function planDropExtra(uid, row) {
  const sources = activeSources(row);
  if (!row.productId || !sources.length || !row.group) return {error: 'no-extra', commands: []};
  return {error: null, commands: consumeSources(uid, row, sources, row.automaticMicros || 0)};
}

function planDropLine(uid, row) {
  if (!row.productId) {
    if (!row.group) return {error: 'missing', commands: []};
    return {error: null, commands: [shoppingCommand(uid, row, 'review', row.group.revision, {choice: 'set_total', valueMicros: 0})]};
  }
  const sources = activeSources(row);
  if (!row.group) {
    const created = shoppingCommand(uid, row, 'init', 0, {choice: 'unchanged', valueMicros: 0, checked: false});
    const closed = shoppingCommand(uid, row, 'review', 1, {choice: 'set_total', valueMicros: 0});
    return {error: null, commands: [created, closed]};
  }
  return {error: null, commands: consumeSources(uid, row, sources, 0)};
}

function consumeSources(uid, row, sources, nextTotal) {
  const commands = [];
  let expected = row.group.revision;
  for (const source of sources) {
    commands.push(shoppingCommand(uid, row, 'remove', expected, {entryId: source.id, choice: 'unchanged', valueMicros: 0}));
    expected += 1;
  }
  commands.push(shoppingCommand(uid, row, 'review', expected, {choice: 'set_total', valueMicros: nextTotal}));
  return commands;
}

// Miroir local du journal, réservé aux tests. La production passe par engine.submit.
export function applyMirrored(cache, command, journal = new Set()) {
  if (journal.has(command.operationId)) return {replayed: true, cache};
  const next = structuredClone(cache);
  if (command.action === 'init') {
    if (next.groups.some(item => item.id === command.targetId) || command.expectedRevision !== 0) return {replayed: false, conflict: true, cache};
    const product = command.productId ? next.products.find(item => item.id === command.productId) : null;
    if (command.productId && (!product || product.revision !== (command.expectedProductRevision || 0))) return {replayed: false, conflict: true, cache};
    next.groups.push({
      id: command.targetId, productId: command.productId || null, name: product?.name || '', unit: product?.unit || '',
      revision: 1, productRevision: product?.revision || 0, automaticMicros: product ? autoMicros(product) : 0,
      totalMicros: product ? autoMicros(product) : 0, needsReview: false, contributions: {}, checks: {},
      checkAll: !!command.checked, automaticChecked: !!command.checked, fulfilledMicros: 0,
    });
    journal.add(command.operationId);
    return {replayed: false, conflict: false, cache: next, journal};
  }
  if (command.action === 'remove') {
    const group = next.groups.find(item => item.id === command.targetId);
    const entry = group?.contributions?.[command.entryId];
    if (!group || group.revision !== command.expectedRevision || !entry || entry.status !== 'active') return {replayed: false, conflict: true, cache};
    entry.status = 'removed';
    entry.revision = (entry.revision || 0) + 1;
    group.needsReview = true;
    group.revision += 1;
    journal.add(command.operationId);
    return {replayed: false, conflict: false, cache: next, journal};
  }
  const tracked = command.action === 'purchase';
  const product = tracked ? next.products.find(item => item.id === command.targetId) : null;
  const groupId = tracked ? 'product_' + command.targetId : command.targetId;
  const group = next.groups.find(item => item.id === (command.action === 'review' ? command.targetId : groupId));
  if (command.action === 'review') {
    if (!group || group.revision !== command.expectedRevision) return {replayed: false, conflict: true, cache};
    const linked = group.productId ? next.products.find(item => item.id === group.productId) : null;
    if (group.productId && (!linked || linked.revision !== (command.expectedProductRevision || 0))) return {replayed: false, conflict: true, cache};
    if (command.choice === 'set_total') group.totalMicros = command.valueMicros;
    else if (command.choice === 'add_extra') group.totalMicros += command.valueMicros;
    else if (command.choice !== 'keep') return {replayed: false, conflict: true, cache};
    if (linked && !linked.deleted) {
      group.automaticMicros = autoMicros(linked);
      group.productRevision = linked.revision;
    }
    group.revision += 1;
    group.needsReview = false;
    journal.add(command.operationId);
    return {replayed: false, conflict: false, cache: next, journal};
  }
  if (tracked) {
    if (!product || product.revision !== command.expectedRevision) return {replayed: false, conflict: true, cache};
    if ((group?.revision || 0) !== (command.expectedGroupRevision || 0)) return {replayed: false, conflict: true, cache};
    product.stockMicros += command.valueMicros;
    product.revision += 1;
    if (group) {
      group.automaticMicros = autoMicros(product);
      group.productRevision = product.revision;
      group.needsReview = false;
    }
  } else if (!group || group.revision !== command.expectedRevision) {
    return {replayed: false, conflict: true, cache};
  }
  if (group) {
    const applied = Math.min(command.valueMicros, group.totalMicros || 0);
    group.totalMicros = Math.max(0, (group.totalMicros || 0) - applied);
    group.revision += 1;
    if (tracked) group.productRevision = product.revision;
  }
  journal.add(command.operationId);
  return {replayed: false, conflict: false, cache: next, journal};
}
