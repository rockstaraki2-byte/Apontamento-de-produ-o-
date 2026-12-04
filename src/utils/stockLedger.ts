import type { StockEntry, StockLocation, StockMovement } from "../types";
import { getAvailableQuantityAfterAllReservations } from "../stockAvailability";

const EPSILON = 0.000001;
const GENERIC_DIMENSIONS = new Set([
  "",
  "-",
  "OUTROS",
  "PADRAO",
  "SEM COR",
  "GERAL",
  "UNICO",
]);

export type StockOperationKind = "ENTRADA" | "SAIDA" | "TRANSFERENCIA";

export interface StockOperation {
  operationId: string;
  tenantId: string;
  kind: StockOperationKind;
  stock: Pick<StockEntry, "id" | "itemId" | "color" | "size" | "variation" | "stage">;
  quantity: number;
  unit: string;
  sourceLocationId?: string | null;
  destinationLocationId?: string | null;
  restoreLocationAllocations?: { locationId: string; quantity: number }[];
  timestamp?: number;
  operatorName?: string;
  description?: string;
  referenceId?: string;
  consumesSalesReservation?: boolean;
  releaseSalesReservationQuantity?: number;
  restoreSalesReservationQuantity?: number;
  movementKind?: StockMovement["movementKind"];
  reversalOfId?: string;
}

export interface StockOperationPlan {
  stock: StockEntry;
  movements: StockMovement[];
  fingerprint: string;
}

export interface StockLedgerMemoryState {
  stocks: Record<string, StockEntry>;
  locations: Record<string, StockLocation>;
  movements: Record<string, StockMovement>;
}

function normalizedDimension(value: unknown): string {
  return String(value ?? "").trim().normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleUpperCase("pt-BR");
}

export function normalizeStockLocationCoordinate(value: string): string {
  return String(value || "")
    .trim()
    .replace(/\s+/g, " ")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLocaleUpperCase("pt-BR");
}

export function stockLocationKey(
  tenantId: string,
  location: Pick<StockLocation, "warehouse" | "aisle" | "shelf" | "position">,
): string {
  const normalized = [tenantId, location.warehouse, location.aisle, location.shelf, location.position]
    .map(normalizeStockLocationCoordinate);
  return `loc_${encodeURIComponent(JSON.stringify(normalized))}`;
}

export function getAddressedQuantity(stock: Pick<StockEntry, "locationBalances"> | null | undefined): number {
  return Object.values(stock?.locationBalances || {}).reduce((sum, value) => {
    const quantity = Number(value);
    return sum + (Number.isFinite(quantity) ? Math.max(0, quantity) : 0);
  }, 0);
}

export function getUnaddressedQuantity(stock: Pick<StockEntry, "quantity" | "locationBalances"> | null | undefined): number {
  const total = Number(stock?.quantity) || 0;
  return Math.max(0, total - getAddressedQuantity(stock));
}

/**
 * Legacy balance edits do not identify a shelf. Keep them in the unaddressed
 * bucket first; if a decrease exceeds that bucket, reduce addressed quantities
 * in stable location-id order so the WMS subset never exceeds the item total.
 */
export function reconcileLocationBalancesAfterQuantityChange(
  current: StockEntry | undefined,
  updated: StockEntry,
): StockEntry {
  if (!current?.locationBalances) return updated;
  const hasExplicitLocationChange = updated.locationBalances !== undefined &&
    JSON.stringify(current.locationBalances) !== JSON.stringify(updated.locationBalances);
  if (hasExplicitLocationChange) return updated;

  const currentQuantity = Math.max(0, Number(current.quantity) || 0);
  const updatedQuantity = Math.max(0, Number(updated.quantity) || 0);
  const decrease = currentQuantity - updatedQuantity;
  const balances = { ...current.locationBalances };
  if (decrease <= EPSILON) return { ...updated, locationBalances: balances };

  let remaining = Math.max(0, decrease - getUnaddressedQuantity(current));
  for (const locationId of Object.keys(balances).sort()) {
    if (remaining <= EPSILON) break;
    const currentAtLocation = Math.max(0, Number(balances[locationId]) || 0);
    const removed = Math.min(currentAtLocation, remaining);
    balances[locationId] = Math.max(0, currentAtLocation - removed);
    remaining -= removed;
  }
  return { ...updated, locationBalances: balances };
}

export function resolveStockForOrder(
  stocks: StockEntry[],
  order: Pick<StockEntry, "itemId" | "color" | "size" | "variation">,
  stage: StockEntry["stage"] = "ACABADO",
): { stock: StockEntry | null; ambiguous: boolean; candidateCount: number } {
  const candidates = stocks.filter((stock) => Number(stock.itemId) === Number(order.itemId) && (stock.stage || "ACABADO") === stage);
  const dimensions: Array<keyof Pick<StockEntry, "color" | "size" | "variation">> = ["color", "size", "variation"];
  const ranked = candidates.flatMap((stock) => {
    let score = 0;
    for (const dimension of dimensions) {
      const orderValue = normalizedDimension(order[dimension]);
      const stockValue = normalizedDimension(stock[dimension]);
      if (orderValue === stockValue) {
        score += 2;
        continue;
      }
      if (GENERIC_DIMENSIONS.has(stockValue)) {
        score += 1;
        continue;
      }
      if (GENERIC_DIMENSIONS.has(orderValue)) {
        score += 1;
        continue;
      }
      return [];
    }
    return [{ stock, score }];
  }).sort((a, b) => b.score - a.score);

  if (!ranked.length) return { stock: null, ambiguous: false, candidateCount: candidates.length };
  const highestScore = ranked[0].score;
  const best = ranked.filter((entry) => entry.score === highestScore);
  return {
    stock: best.length === 1 ? best[0].stock : null,
    ambiguous: best.length > 1,
    candidateCount: candidates.length,
  };
}

export function stockOperationFingerprint(operation: StockOperation): string {
  return JSON.stringify({
    tenantId: operation.tenantId,
    kind: operation.kind,
    stockId: operation.stock.id,
    itemId: Number(operation.stock.itemId),
    color: operation.stock.color,
    size: operation.stock.size,
    variation: operation.stock.variation,
    stage: operation.stock.stage,
    quantity: Number(operation.quantity),
    unit: operation.unit,
    sourceLocationId: operation.sourceLocationId ?? null,
    destinationLocationId: operation.destinationLocationId ?? null,
    referenceId: operation.referenceId || "",
    restoreLocationAllocations: operation.restoreLocationAllocations || [],
    consumesSalesReservation: Boolean(operation.consumesSalesReservation),
    releaseSalesReservationQuantity: Number(operation.releaseSalesReservationQuantity) || 0,
    restoreSalesReservationQuantity: Number(operation.restoreSalesReservationQuantity) || 0,
    reversalOfId: operation.reversalOfId || "",
  });
}

function requireLocation(
  locations: Record<string, StockLocation>,
  locationId: string | null | undefined,
  tenantId: string,
): StockLocation | undefined {
  if (!locationId) return undefined;
  const location = locations[locationId];
  if (!location || location.tenantId !== tenantId) {
    throw new Error("O endereço selecionado não pertence à empresa ativa ou não existe mais.");
  }
  return location;
}

function roundQuantity(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function buildStockOperationPlan(input: {
  currentStock?: StockEntry;
  operation: StockOperation;
  locations: Record<string, StockLocation>;
}): StockOperationPlan {
  const { currentStock, operation, locations } = input;
  const operationId = String(operation.operationId || "").trim();
  const tenantId = String(operation.tenantId || "").trim();
  const quantity = Number(operation.quantity);
  if (!operationId) throw new Error("A movimentação precisa de um identificador para evitar duplicidade.");
  if (!tenantId || tenantId === "global") throw new Error("Não foi possível confirmar a empresa ativa para esta movimentação.");
  if (!Number.isFinite(quantity) || quantity <= 0) throw new Error("Informe uma quantidade maior que zero na unidade do item.");
  if (roundQuantity(quantity) <= 0) throw new Error("A quantidade é menor que a precisão aceita para esta unidade.");
  if (currentStock?.tenantId && currentStock.tenantId !== tenantId) throw new Error("O saldo de estoque pertence a outra empresa.");
  if (currentStock && (currentStock.id !== operation.stock.id || currentStock.itemId !== operation.stock.itemId)) {
    throw new Error("O saldo encontrado não corresponde ao item selecionado.");
  }

  const source = requireLocation(locations, operation.sourceLocationId, tenantId);
  const destination = requireLocation(locations, operation.destinationLocationId, tenantId);
  const stock: StockEntry = currentStock
    ? { ...currentStock, locationBalances: { ...(currentStock.locationBalances || {}) } }
    : {
        ...operation.stock,
        quantity: 0,
        tenantId,
        locationBalances: {},
      };
  const balances = { ...(stock.locationBalances || {}) };
  const addressedBefore = getAddressedQuantity(stock);
  if (addressedBefore > (Number(stock.quantity) || 0) + EPSILON) {
    throw new Error("As quantidades endereçadas já excedem o saldo total. A posição requer conciliação.");
  }

  let movementType: StockMovement["type"];
  let locationAllocations: { locationId: string; quantity: number }[] | undefined;
  if (operation.kind === "ENTRADA") {
    if (!destination && !operation.restoreLocationAllocations?.length && !operation.reversalOfId) throw new Error("Selecione o endereço de destino da entrada.");
    stock.quantity = roundQuantity((Number(stock.quantity) || 0) + quantity);
    if (operation.restoreSalesReservationQuantity) {
      stock.reservedQuantity = Math.min(
        stock.quantity,
        roundQuantity((Number(stock.reservedQuantity) || 0) + Math.max(0, Number(operation.restoreSalesReservationQuantity) || 0)),
      );
    }
    if (operation.restoreLocationAllocations?.length) {
      const allocatedTotal = operation.restoreLocationAllocations.reduce((sum, allocation) => {
        const location = requireLocation(locations, allocation.locationId, tenantId);
        if (!location) throw new Error("O endereço registrado no estorno não existe.");
        const allocationQuantity = Number(allocation.quantity);
        if (!Number.isFinite(allocationQuantity) || allocationQuantity <= 0) throw new Error("A quantidade do estorno é inválida.");
        balances[location.id] = roundQuantity((Number(balances[location.id]) || 0) + allocationQuantity);
        return sum + allocationQuantity;
      }, 0);
      if (allocatedTotal > quantity + EPSILON) throw new Error("As posições do estorno excedem a quantidade original.");
      locationAllocations = operation.restoreLocationAllocations.map((allocation) => ({ ...allocation, quantity: roundQuantity(allocation.quantity) }));
    } else if (destination) {
      balances[destination.id] = roundQuantity((Number(balances[destination.id]) || 0) + quantity);
      locationAllocations = [{ locationId: destination.id, quantity }];
    }
    movementType = "ENTRADA";
  } else if (operation.kind === "TRANSFERENCIA") {
    if (operation.sourceLocationId && operation.sourceLocationId === operation.destinationLocationId) {
      throw new Error("Escolha endereços diferentes para transferir o material.");
    }
    if (!source && !destination) throw new Error("Selecione pelo menos um endereço para a transferência.");
    if (source && destination && normalizeStockLocationCoordinate(source.warehouse) !== normalizeStockLocationCoordinate(destination.warehouse)) {
      throw new Error("A transferência inicial só pode ocorrer dentro do mesmo depósito.");
    }

    if (source) {
      const sourceQuantity = Math.max(0, Number(balances[source.id]) || 0);
      if (sourceQuantity + EPSILON < quantity) throw new Error(`Saldo insuficiente no endereço de origem. Disponível: ${sourceQuantity}.`);
      balances[source.id] = roundQuantity(sourceQuantity - quantity);
    } else if (getUnaddressedQuantity(stock) + EPSILON < quantity) {
      throw new Error(`Saldo sem endereço insuficiente. Disponível: ${getUnaddressedQuantity(stock)}.`);
    }
    if (destination) balances[destination.id] = roundQuantity((Number(balances[destination.id]) || 0) + quantity);
    movementType = "SAIDA"; // The paired receipt is written by the transaction below.
  } else {
    movementType = "SAIDA";
    const salesReserved = operation.consumesSalesReservation ? 0 : Math.max(0, Number(stock.reservedQuantity) || 0);
    const planningReserved = Math.max(0, Number(stock.planningReservedQuantity) || 0);
    const available = Math.max(0, (Number(stock.quantity) || 0) - salesReserved - planningReserved);
    if (available + EPSILON < quantity) throw new Error(`Estoque insuficiente na unidade ${operation.unit}. Disponível: ${available}.`);

    if (source) {
      const sourceQuantity = Math.max(0, Number(balances[source.id]) || 0);
      if (sourceQuantity + EPSILON < quantity) throw new Error(`Saldo insuficiente no endereço de origem. Disponível: ${sourceQuantity}.`);
      balances[source.id] = roundQuantity(sourceQuantity - quantity);
      locationAllocations = [{ locationId: source.id, quantity }];
    } else {
      let remaining = quantity;
      const unaddressed = getUnaddressedQuantity(stock);
      remaining = Math.max(0, remaining - unaddressed);
      locationAllocations = [];
      for (const locationId of Object.keys(balances).sort()) {
        if (remaining <= EPSILON) break;
        const currentAtLocation = Math.max(0, Number(balances[locationId]) || 0);
        const used = Math.min(currentAtLocation, remaining);
        if (used > 0) {
          balances[locationId] = roundQuantity(currentAtLocation - used);
          locationAllocations.push({ locationId, quantity: roundQuantity(used) });
          remaining = roundQuantity(remaining - used);
        }
      }
      if (remaining > EPSILON) throw new Error("Não foi possível alocar a baixa entre o saldo sem endereço e os endereços cadastrados.");
    }
    stock.quantity = roundQuantity((Number(stock.quantity) || 0) - quantity);
    if (operation.consumesSalesReservation && stock.reservedQuantity) {
      const release = Math.max(0, Number(operation.releaseSalesReservationQuantity) || 0);
      stock.reservedQuantity = Math.max(0, roundQuantity(Number(stock.reservedQuantity) - quantity - release));
    }
  }

  stock.locationBalances = balances;
  const fingerprint = stockOperationFingerprint(operation);
  const baseMovement: StockMovement = {
    id: operationId,
    operationId,
    itemId: operation.stock.itemId,
    color: operation.stock.color,
    size: operation.stock.size,
    variation: operation.stock.variation,
    quantity: roundQuantity(quantity),
    type: movementType,
    description: operation.description || (operation.kind === "TRANSFERENCIA" ? "Transferência entre endereços" : operation.kind === "ENTRADA" ? "Entrada no estoque endereçado" : "Saída do estoque endereçado"),
    timestamp: operation.timestamp || Date.now(),
    stage: operation.stock.stage,
    sourceLocationId: operation.sourceLocationId || undefined,
    destinationLocationId: operation.destinationLocationId || undefined,
    operatorName: operation.operatorName,
    unit: operation.unit,
    referenceId: operation.referenceId,
    locationAllocations,
    reservationReleasedQuantity: operation.consumesSalesReservation ? roundQuantity(quantity) : undefined,
    movementKind: operation.movementKind,
    reversalOfId: operation.reversalOfId,
    operationFingerprint: fingerprint,
    tenantId,
  };

  const movements = operation.kind === "TRANSFERENCIA"
    ? [
        { ...baseMovement, movementKind: operation.movementKind || "TRANSFERENCIA" as const },
        {
          ...baseMovement,
          id: `${operationId}__IN`,
          type: "ENTRADA" as const,
          description: operation.description || "Transferência recebida de outro endereço",
          movementKind: operation.movementKind || "TRANSFERENCIA",
        },
      ]
    : [baseMovement];
  return { stock, movements, fingerprint };
}

export function createStockReversalOperation(input: {
  original: StockMovement;
  operationId: string;
  tenantId: string;
  stock: Pick<StockEntry, "id" | "itemId" | "color" | "size" | "variation" | "stage">;
  timestamp?: number;
}): StockOperation {
  const { original, operationId, tenantId, stock, timestamp } = input;
  if (original.tenantId !== tenantId) throw new Error("A movimentação não pertence à empresa ativa.");
  if (original.movementKind === "ESTORNO" || original.reversalOfId) throw new Error("Não é possível estornar um estorno.");
  if (original.reversedByOperationId) throw new Error("Esta movimentação já foi estornada.");
  const originalOperationId = original.operationId || original.id;
  if (original.movementKind === "TRANSFERENCIA") {
    return {
      operationId,
      tenantId,
      kind: "TRANSFERENCIA",
      stock,
      quantity: original.quantity,
      unit: original.unit || "UN",
      sourceLocationId: original.destinationLocationId,
      destinationLocationId: original.sourceLocationId,
      timestamp,
      description: `Estorno da transferência ${originalOperationId}`,
      movementKind: "ESTORNO",
      reversalOfId: originalOperationId,
      restoreLocationAllocations: original.locationAllocations,
      restoreSalesReservationQuantity: original.reservationReleasedQuantity || 0,
    };
  }
  if (original.type === "ENTRADA") {
    return {
      operationId,
      tenantId,
      kind: "SAIDA",
      stock,
      quantity: original.quantity,
      unit: original.unit || "UN",
      sourceLocationId: original.destinationLocationId,
      timestamp,
      description: `Estorno da entrada ${originalOperationId}`,
      movementKind: "ESTORNO",
      reversalOfId: originalOperationId,
    };
  }
  return {
    operationId,
    tenantId,
    kind: "ENTRADA",
    stock,
    quantity: original.quantity,
    unit: original.unit || "UN",
    destinationLocationId: original.sourceLocationId,
    timestamp,
    description: `Estorno da saída ${originalOperationId}`,
    movementKind: "ESTORNO",
    reversalOfId: originalOperationId,
      restoreLocationAllocations: original.locationAllocations,
      restoreSalesReservationQuantity: original.reservationReleasedQuantity || 0,
  };
}

export function applyStockOperationToMemoryState(
  state: StockLedgerMemoryState,
  operation: StockOperation,
): StockLedgerMemoryState {
  const existing = state.movements[operation.operationId];
  const fingerprint = stockOperationFingerprint(operation);
  if (existing) {
    if (existing.tenantId !== operation.tenantId || existing.operationFingerprint !== fingerprint) {
      throw new Error("O identificador desta movimentação já foi usado com outros dados.");
    }
    return state;
  }
  if (operation.reversalOfId) {
    const original = state.movements[operation.reversalOfId];
    if (!original || original.tenantId !== operation.tenantId) throw new Error("A movimentação original não pertence à empresa ativa ou não existe.");
    if (original.reversedByOperationId) throw new Error("Esta movimentação já foi estornada.");
  }
  const plan = buildStockOperationPlan({
    currentStock: state.stocks[operation.stock.id],
    operation,
    locations: state.locations,
  });
  const movements = { ...state.movements };
  for (const movement of plan.movements) movements[movement.id] = movement;
  if (operation.reversalOfId) {
    const original = movements[operation.reversalOfId];
    movements[operation.reversalOfId] = { ...original, reversedByOperationId: operation.operationId };
  }
  return {
    ...state,
    stocks: { ...state.stocks, [plan.stock.id]: plan.stock },
    movements,
  };
}
