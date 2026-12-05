import assert from "node:assert/strict";
import test from "node:test";
import type { StockEntry, StockLocation } from "../src/types";
import {
  applyStockOperationToMemoryState,
  createStockReversalOperation,
  getUnaddressedQuantity,
  reconcileLocationBalancesAfterQuantityChange,
  resolveStockForOrder,
  stockLocationKey,
  type StockLedgerMemoryState,
  type StockOperation,
} from "../src/utils/stockLedger";

const tenantId = "imperio";
const locationA: StockLocation = {
  id: "imperio|DEPOSITO 1|R01|P01|A01",
  tenantId,
  warehouse: "Depósito 1",
  aisle: "R01",
  shelf: "P01",
  position: "A01",
  normalizedKey: "DEPÓSITO 1|R01|P01|A01",
  createdAt: 1,
};
const locationB: StockLocation = {
  id: "imperio|DEPOSITO 1|R01|P01|A02",
  tenantId,
  warehouse: "Depósito 1",
  aisle: "R01",
  shelf: "P01",
  position: "A02",
  normalizedKey: "DEPÓSITO 1|R01|P01|A02",
  createdAt: 2,
};
const baseStock: StockEntry = {
  id: "42|OUTROS|OUTROS|PADRAO|ACABADO",
  itemId: 42,
  color: "OUTROS",
  size: "OUTROS",
  variation: "PADRAO",
  stage: "ACABADO",
  quantity: 10,
  tenantId,
};

function emptyState(stock: StockEntry = baseStock): StockLedgerMemoryState {
  return {
    stocks: { [stock.id]: { ...stock } },
    locations: { [locationA.id]: locationA, [locationB.id]: locationB },
    movements: {},
  };
}

function operation(overrides: Partial<StockOperation>): StockOperation {
  return {
    operationId: "op-default",
    tenantId,
    kind: "ENTRADA",
    stock: baseStock,
    quantity: 1,
    unit: "KG",
    destinationLocationId: locationA.id,
    timestamp: 10,
    ...overrides,
  };
}

test("reproduces the old billing mismatch, then resolves the stored generic variant and deducts its actual balance row", () => {
  const legacyOrder = { itemId: 42, color: "PRETO", size: "M", variation: "DIREITA" };
  const oldLookupId = `${legacyOrder.itemId}|${legacyOrder.color}|${legacyOrder.size}|${legacyOrder.variation}|ACABADO`;
  assert.notEqual(baseStock.id, oldLookupId);
  const oldMatchedStock = [baseStock].find((stock) => stock.id === oldLookupId);
  assert.equal(oldMatchedStock, undefined);
  const oldBalanceAfterInvoice = oldMatchedStock ? oldMatchedStock.quantity - 3 : baseStock.quantity;
  const oldMovementOnly = { type: "SAIDA", quantity: 3 };
  assert.equal(oldBalanceAfterInvoice, 10);
  assert.equal(oldMovementOnly.quantity, 3);
  const resolved = resolveStockForOrder([baseStock], legacyOrder);
  assert.equal(resolved.stock?.id, baseStock.id);
  assert.equal(resolved.ambiguous, false);

  const initialState = emptyState();
  const debit = operation({
    operationId: "invoice-42-0-3",
    kind: "SAIDA",
    stock: resolved.stock!,
    quantity: 3,
    unit: "KG",
    destinationLocationId: undefined,
    referenceId: "order:991",
    consumesSalesReservation: true,
  });
  const afterDebit = applyStockOperationToMemoryState(initialState, debit);
  assert.equal(afterDebit.stocks[baseStock.id].quantity, 7);
  assert.equal(afterDebit.movements[debit.operationId].quantity, 3);
});

test("cadastro, entrada, transferência, saída e posição preservam o total durante a transferência", () => {
  let state = emptyState({ ...baseStock, quantity: 0 });
  state = applyStockOperationToMemoryState(state, operation({ operationId: "entry-10kg", quantity: 10 }));
  assert.equal(state.stocks[baseStock.id].quantity, 10);
  assert.equal(state.stocks[baseStock.id].locationBalances?.[locationA.id], 10);

  state = applyStockOperationToMemoryState(state, operation({
    operationId: "transfer-4kg",
    kind: "TRANSFERENCIA",
    quantity: 4,
    sourceLocationId: locationA.id,
    destinationLocationId: locationB.id,
  }));
  assert.equal(state.stocks[baseStock.id].quantity, 10);
  assert.equal(state.stocks[baseStock.id].locationBalances?.[locationA.id], 6);
  assert.equal(state.stocks[baseStock.id].locationBalances?.[locationB.id], 4);

  state = applyStockOperationToMemoryState(state, operation({
    operationId: "exit-2kg",
    kind: "SAIDA",
    quantity: 2,
    sourceLocationId: locationB.id,
    destinationLocationId: undefined,
  }));
  assert.equal(state.stocks[baseStock.id].quantity, 8);
  assert.equal(state.stocks[baseStock.id].locationBalances?.[locationB.id], 2);
  assert.equal(getUnaddressedQuantity(state.stocks[baseStock.id]), 0);
});

test("reenvio da mesma operação é idempotente e falta de saldo não grava movimento", () => {
  let state = emptyState({ ...baseStock, quantity: 0 });
  state = applyStockOperationToMemoryState(state, operation({ operationId: "entry-2kg", quantity: 2 }));
  const exit = operation({
    operationId: "exit-1kg",
    kind: "SAIDA",
    quantity: 1,
    sourceLocationId: locationA.id,
    destinationLocationId: undefined,
  });
  state = applyStockOperationToMemoryState(state, exit);
  const replay = applyStockOperationToMemoryState(state, exit);
  assert.equal(replay.stocks[baseStock.id].quantity, 1);
  assert.equal(Object.keys(replay.movements).length, 2);

  const shortage = operation({
    operationId: "exit-too-much",
    kind: "SAIDA",
    quantity: 2,
    sourceLocationId: locationA.id,
    destinationLocationId: undefined,
  });
  assert.throws(() => applyStockOperationToMemoryState(replay, shortage), /insuficiente/i);
  assert.equal(replay.stocks[baseStock.id].quantity, 1);
  assert.equal(replay.stocks[baseStock.id].locationBalances?.[locationA.id], 1);
  assert.equal(replay.movements[shortage.operationId], undefined);
});

test("estorno repõe saldo uma vez e reenvio do estorno não duplica", () => {
  let state = emptyState({ ...baseStock, quantity: 0 });
  state = applyStockOperationToMemoryState(state, operation({ operationId: "entry-5kg", quantity: 5 }));
  const exit = operation({
    operationId: "exit-2kg",
    kind: "SAIDA",
    quantity: 2,
    sourceLocationId: locationA.id,
    destinationLocationId: undefined,
  });
  state = applyStockOperationToMemoryState(state, exit);
  const reversal = createStockReversalOperation({
    original: state.movements[exit.operationId],
    operationId: "reverse-exit-2kg",
    tenantId,
    stock: baseStock,
    timestamp: 30,
  });
  state = applyStockOperationToMemoryState(state, reversal);
  assert.equal(state.stocks[baseStock.id].quantity, 5);
  assert.equal(state.stocks[baseStock.id].locationBalances?.[locationA.id], 5);
  assert.equal(state.movements[exit.operationId].reversedByOperationId, reversal.operationId);
  const replay = applyStockOperationToMemoryState(state, reversal);
  assert.equal(replay.stocks[baseStock.id].quantity, 5);
  assert.throws(() => applyStockOperationToMemoryState(state, createStockReversalOperation({
    original: state.movements[exit.operationId],
    operationId: "reverse-exit-again",
    tenantId,
    stock: baseStock,
  })), /já foi estornada/i);
});

test("estorno da transferência recompõe as duas posições e conserva o total", () => {
  let state = emptyState({ ...baseStock, quantity: 0 });
  state = applyStockOperationToMemoryState(state, operation({ operationId: "entry-transfer-reversal", quantity: 9 }));
  const transfer = operation({
    operationId: "transfer-reversal-source",
    kind: "TRANSFERENCIA",
    quantity: 4,
    sourceLocationId: locationA.id,
    destinationLocationId: locationB.id,
  });
  state = applyStockOperationToMemoryState(state, transfer);
  const reversal = createStockReversalOperation({
    original: state.movements[transfer.operationId],
    operationId: "transfer-reversal",
    tenantId,
    stock: baseStock,
  });
  state = applyStockOperationToMemoryState(state, reversal);
  assert.equal(state.stocks[baseStock.id].quantity, 9);
  assert.equal(state.stocks[baseStock.id].locationBalances?.[locationA.id], 9);
  assert.equal(state.stocks[baseStock.id].locationBalances?.[locationB.id], 0);
  assert.equal(state.movements[transfer.operationId].reversedByOperationId, reversal.operationId);
});

test("isolamento rejeita saldo ou endereço de outra empresa e itens antigos ficam sem endereço", () => {
  const legacy = { ...baseStock, locationBalances: undefined };
  assert.equal(getUnaddressedQuantity(legacy), 10);
  const foreignStock = { ...baseStock, tenantId: "sk" };
  assert.throws(() => applyStockOperationToMemoryState(emptyState(foreignStock), operation({ operationId: "wrong-tenant" })), /outra empresa/i);
  const foreignLocation = { ...locationA, tenantId: "sk" };
  assert.throws(() => applyStockOperationToMemoryState({
    ...emptyState({ ...baseStock, quantity: 0 }),
    locations: { [foreignLocation.id]: foreignLocation },
  }, operation({ operationId: "wrong-location", destinationLocationId: foreignLocation.id })), /empresa ativa/i);
  assert.notEqual(
    stockLocationKey("imperio", { warehouse: "Depósito A", aisle: "Rua 1", shelf: "P1", position: "01" }),
    stockLocationKey("empresa-b", { warehouse: "Depósito A", aisle: "Rua 1", shelf: "P1", position: "01" }),
  );
  assert.notEqual(
    stockLocationKey("imperio", { warehouse: "A|B", aisle: "C", shelf: "D", position: "E" }),
    stockLocationKey("imperio", { warehouse: "A", aisle: "B|C", shelf: "D", position: "E" }),
  );
});

test("baixa legada preserva primeiro o saldo sem endereço e nunca deixa a posição maior que o total", () => {
  const current = { ...baseStock, quantity: 10, locationBalances: { [locationA.id]: 6 } };
  const afterUnaddressedDebit = reconcileLocationBalancesAfterQuantityChange(current, { ...current, quantity: 8 });
  assert.equal(afterUnaddressedDebit.locationBalances?.[locationA.id], 6);
  const afterAddressedDebit = reconcileLocationBalancesAfterQuantityChange(current, { ...current, quantity: 4 });
  assert.equal(afterAddressedDebit.locationBalances?.[locationA.id], 4);
  assert.ok(getAddressTotal(afterAddressedDebit) <= afterAddressedDebit.quantity);
});

function getAddressTotal(stock: StockEntry): number {
  return Object.values(stock.locationBalances || {}).reduce((sum, value) => sum + value, 0);
}
