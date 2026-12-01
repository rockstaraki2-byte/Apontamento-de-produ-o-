import { createHash, randomInt } from "node:crypto";
import {
  getFirebaseAdmin,
  requireSession,
  sendMethodNotAllowed,
} from "./_lib/firebaseAdmin.js";
import { deriveProductIdentity, mapRepresentativeName } from "./_lib/orderImportRules.js";
import { getSystemRepresentativeByCanonicalName } from "./_lib/systemRepresentatives.js";

const TENANT_ID = "imperio";
const MAX_LINES = 200;
const SCALE = 10000;

class ApiError extends Error {
  status: number;
  code: string;
  constructor(code: string, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

function normalizeName(value: unknown): string {
  return String(value || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function normalizeProductName(value: unknown): string {
  return normalizeName(value).replace(/^\d+\s+/, "").trim();
}

function productReference(value: unknown): string {
  return cleanCode(value).match(/^\s*(\d+)\s*[-–]/)?.[1] || "";
}

function cleanCode(value: unknown): string {
  return String(value ?? "").trim();
}

function toCustomerId(value: unknown): string | number {
  const raw = cleanCode(value);
  if (/^[0-9]+$/.test(raw)) {
    const numeric = Number(raw);
    return Number.isSafeInteger(numeric) ? numeric : raw;
  }
  return raw;
}

function rounded(value: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function scaled(value: number): number {
  return Math.round((value + Number.EPSILON) * SCALE);
}

function unique(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function chunks<T>(values: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    result.push(values.slice(index, index + size));
  }
  return result;
}

function lineTimestamp(dateText: string): number {
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(dateText)) {
    throw new ApiError("INVOICE_DATE_REQUIRED");
  }
  const value = new Date(dateText + "T12:00:00-03:00").getTime();
  if (!Number.isFinite(value)) throw new ApiError("INVALID_INVOICE_DATE");
  return value;
}

function normalizeManifest(raw: any) {
  const manifest = raw && typeof raw === "object" ? raw : {};
  const documentName = cleanCode(manifest.documentName);
  const documentDate = cleanCode(manifest.documentDate);
  if (!documentName) throw new ApiError("DOCUMENT_NAME_REQUIRED");
  if (!documentDate) throw new ApiError("DOCUMENT_DATE_REQUIRED");
  const inputLines = Array.isArray(manifest.lines) ? manifest.lines : [];
  if (inputLines.length > MAX_LINES) throw new ApiError("TOO_MANY_LINES", 413);

  const excluded: any[] = [];
  const lines: any[] = [];
  inputLines.forEach((row: any, index: number) => {
    if (!row || typeof row !== "object") {
      excluded.push({ index, reason: "INVALID_LINE" });
      return;
    }
    if (row.nonCommercial === true || String(row.documentType || "").toUpperCase() === "ASSISTENCIA") {
      excluded.push({ orderCode: cleanCode(row.orderCode), reason: "NON_COMMERCIAL_ASSISTANCE" });
      return;
    }

    const orderCode = cleanCode(row.orderCode);
    const productCode = cleanCode(row.productCode);
    const customerCode = cleanCode(row.customerCode);
    const customerName = cleanCode(row.customerName);
    const quantity = rounded(Number(row.quantity), 4);
    const unitPrice = rounded(Number(row.unitPrice), 4);
    const discountAmount = rounded(Number(row.discountAmount || 0), 2);
    const grossAmount = rounded(
      row.grossAmount === undefined || row.grossAmount === null || row.grossAmount === ""
        ? quantity * unitPrice
        : Number(row.grossAmount),
      2,
    );
    const netAmount = rounded(
      row.netAmount === undefined || row.netAmount === null || row.netAmount === ""
        ? grossAmount - discountAmount
        : Number(row.netAmount),
      2,
    );
    const discountPercent =
      row.discountPercent === undefined || row.discountPercent === null || row.discountPercent === ""
        ? undefined
        : rounded(Number(row.discountPercent), 4);
    const invoiceDate = cleanCode(row.invoiceDate) || documentDate;
    const timestamp = lineTimestamp(invoiceDate);

    if (
      !orderCode ||
      !productCode ||
      !customerCode ||
      !customerName ||
      !Number.isFinite(quantity) ||
      quantity <= 0 ||
      !Number.isFinite(unitPrice) ||
      unitPrice <= 0 ||
      !Number.isFinite(grossAmount) ||
      grossAmount < 0 ||
      !Number.isFinite(discountAmount) ||
      discountAmount < 0 ||
      !Number.isFinite(netAmount) ||
      netAmount < 0 ||
      discountAmount > grossAmount + 0.01
    ) {
      excluded.push({ orderCode, productCode, reason: "INVALID_COMMERCIAL_LINE" });
      return;
    }

    const explicitColor = cleanCode(row.color);
    const identity = deriveProductIdentity({
      codigoOriginal: productCode,
      codigoProduto: productCode,
      cor: explicitColor,
      tamanho: cleanCode(row.size),
      variacao: cleanCode(row.variation || row.itemNotes),
    });
    const productBaseCode = cleanCode(identity.codigoProduto || productCode);
    const color = explicitColor || (identity.sufixoCor ? identity.cor : "");
    const representativeInput = cleanCode(row.representativeName);
    const mappedRepresentative = mapRepresentativeName(representativeInput);
    const representativeName =
      customerCode === "856" || normalizeName(representativeInput).includes("recepcao")
        ? "Pedidos LOJA imperio"
        : mappedRepresentative ??
          (normalizeName(representativeInput).startsWith("imperio jomarci industria e comercio")
            ? "Império Representante"
            : representativeInput);
    const representative = getSystemRepresentativeByCanonicalName(representativeName);
    const lineKey = cleanCode(row.lineKey) || [
      cleanCode(row.sourcePage) || String(index + 1),
      cleanCode(row.lineNumber) || String(index + 1),
      orderCode,
      cleanCode(row.deliveryNumber),
      cleanCode(row.invoiceNumber),
      productCode,
    ].join("|");
    if (lines.some((existing: any) => existing.lineKey === lineKey)) {
      excluded.push({ orderCode, productCode, reason: "DUPLICATE_MANIFEST_LINE_KEY" });
      return;
    }
    if (netAmount <= 0) {
      excluded.push({ orderCode, productCode, reason: "NO_COMMERCIAL_VALUE" });
      return;
    }

    lines.push({
      index,
      lineKey,
      orderCode,
      customerCode,
      customerId: toCustomerId(customerCode),
      customerName: customerCode === "1749" ? "Facilita Decor" : customerName,
      representativeName,
      representativeId: representative?.id || cleanCode(row.representativeId),
      productCode,
      productBaseCode,
      productDescription: cleanCode(row.productDescription),
      quantity,
      unitPrice,
      grossAmount,
      discountAmount,
      netAmount,
      ...(discountPercent === undefined ? {} : { discountPercent }),
      color,
      size: cleanCode(row.size),
      variation: cleanCode(row.variation || row.itemNotes),
      itemNotes: cleanCode(row.itemNotes),
      deliveryNumber: cleanCode(row.deliveryNumber),
      invoiceNumber: cleanCode(row.invoiceNumber),
      invoiceDate,
      timestamp,
      sourcePage: Number(row.sourcePage) || null,
    });
  });

  if (lines.length === 0) throw new ApiError("NO_VALID_COMMERCIAL_LINES");
  return { documentName, documentDate, lines, excluded, growOrderToEvidence: manifest.growOrderToEvidence === true };
}

function invoiceKey(documentName: string, line: any): string {
  return createHash("sha256")
    .update(documentName + "|" + line.lineKey)
    .digest("hex");
}

function makeId(index: number): number {
  const id = Date.now() * 1000 + randomInt(1, 999) + index;
  if (!Number.isSafeInteger(id)) throw new ApiError("ID_RANGE_EXCEEDED", 500);
  return id;
}

function orderCodeQuery(db: any, tenantId: string, orderCodes: string[]) {
  return chunks(orderCodes, 30).map((group) =>
    db.collection("orders")
      .where("tenantId", "==", tenantId)
      .where("orderCode", "in", group),
  );
}

function itemCodeMap(items: any[]) {
  const byId = new Map<string, any>();
  const byCode = new Map<string, any[]>();
  for (const item of items) {
    byId.set(String(item.id), item);
    const code = cleanCode(item.code);
    if (code) byCode.set(code, [...(byCode.get(code) || []), item]);
  }
  return { byId, byCode };
}

function serializeOrder(order: any, item: any, docId: string) {
  return {
    documentId: docId,
    id: order.id,
    orderCode: order.orderCode,
    customerId: order.customerId,
    customerName: order.customerName,
    itemId: order.itemId,
    productCode: cleanCode(order.originalProductCode) || cleanCode(item?.code),
    productDescription: order.customProductName || item?.name || "",
    color: order.color || "",
    size: order.size || "",
    variation: order.variation || "",
    totalQuantity: Number(order.totalQuantity || 0),
    invoicedQuantity: Number(order.invoicedQuantity || 0),
    status: order.status || "",
    isActive: order.isActive,
    unitPrice: Number(order.unitPrice || 0),
    discountPercent: order.discountPercent,
    discountAmount: order.discountAmount,
    deliveryDate: order.deliveryDate || "",
  };
}

async function inspect(db: any, manifest: any) {
  const tenantOrders = await db.collection("orders").where("tenantId", "==", TENANT_ID).get();
  const orderCodes = new Set(manifest.lines.map((line: any) => line.orderCode));
  const orders = tenantOrders.docs
    .filter((entry: any) => orderCodes.has(cleanCode(entry.data().orderCode)))
    .map((entry: any) => ({ ...entry.data(), _docId: entry.id }));

  const [itemSnapshot, customerSnapshot] = await Promise.all([
    db.collection("items").where("tenantId", "==", TENANT_ID).get(),
    db.collection("customers").where("tenantId", "==", TENANT_ID).get(),
  ]);
  const items = itemSnapshot.docs.map((entry: any) => ({ ...entry.data(), _docId: entry.id }));
  const { byId } = itemCodeMap(items);
  const requestedBaseCodes = new Set(manifest.lines.map((line: any) => line.productBaseCode));
  const requestedCodes = new Set(manifest.lines.map((line: any) => line.productCode));
  const products = items
    .filter((item: any) =>
      requestedBaseCodes.has(cleanCode(item.code)) || requestedCodes.has(cleanCode(item.code)),
    )
    .map((item: any) => ({
      documentId: item._docId,
      id: item.id,
      code: item.code,
      name: item.name,
      tenantId: item.tenantId,
    }));

  const customers = customerSnapshot.docs
    .map((entry: any) => ({ ...entry.data(), _docId: entry.id }))
    .filter((customer: any) =>
      manifest.lines.some((line: any) =>
        String(customer.id ?? customer._docId) === line.customerCode,
      ),
    )
    .map((customer: any) => ({
      documentId: customer._docId,
      id: customer.id,
      name: customer.name,
      tradeName: customer.tradeName,
      city: customer.city,
      tenantId: customer.tenantId,
    }));

  const orderIds = unique(orders.map((order: any) => String(order.id ?? order._docId)));
  const logSnapshots = await Promise.all(
    chunks(orderIds, 30).map((group) =>
      db.collection("logs")
        .where("tenantId", "==", TENANT_ID)
        .where("orderId", "in", group.map((id) => Number(id))),
    ).map((query: any) => query.get()),
  );
  const histories = logSnapshots.flatMap((snapshot: any) =>
    snapshot.docs
      .map((entry: any) => ({ ...entry.data(), _docId: entry.id }))
      .filter((log: any) =>
        log.tenantId === TENANT_ID && ["FATURAMENTO", "CANCELAMENTO_FATURAMENTO"].includes(log.type),
      )
      .map((log: any) => ({
        documentId: log._docId,
        id: log.id,
        orderId: log.orderId,
        type: log.type,
        quantityInvoiced: log.quantityInvoiced,
        timestamp: log.timestamp,
        invoiceNumber: log.invoiceNumber || "",
        deliveryNumber: log.deliveryNumber || "",
        invoiceNetAmount: log.invoiceNetAmount,
      })),
  );

  const invoiceNumbers = unique(manifest.lines.map((line: any) => line.invoiceNumber));
  const deliveryNumbers = unique(manifest.lines.map((line: any) => line.deliveryNumber));
  const [invoiceSnapshots, deliverySnapshots] = await Promise.all([
    Promise.all(invoiceNumbers.map((invoiceNumber) =>
      db.collection("logs").where("tenantId", "==", TENANT_ID).where("invoiceNumber", "==", invoiceNumber).get(),
    )),
    Promise.all(deliveryNumbers.map((deliveryNumber) =>
      db.collection("logs").where("tenantId", "==", TENANT_ID).where("deliveryNumber", "==", deliveryNumber).get(),
    )),
  ]);
  const documentLogsById = new Map<string, any>();
  for (const snapshot of [...invoiceSnapshots, ...deliverySnapshots]) {
    for (const entry of snapshot.docs) {
      const log = entry.data();
      if (
        log.tenantId === TENANT_ID &&
        ["FATURAMENTO", "CANCELAMENTO_FATURAMENTO"].includes(log.type)
      ) {
        documentLogsById.set(entry.id, { ...log, _docId: entry.id });
      }
    }
  }
  const orderById = new Map<string, any>();
  for (const entry of tenantOrders.docs) {
    const order = entry.data();
    if (order.tenantId === TENANT_ID) orderById.set(String(order.id ?? entry.id), order);
  }
  const documentHistory = [...documentLogsById.values()].map((log: any) => {
    const order = orderById.get(String(log.orderId));
    const item = byId.get(String(log.itemId));
    return {
      documentId: log._docId,
      orderId: log.orderId,
      orderCode: cleanCode(order?.orderCode),
      itemId: log.itemId,
      productCode: cleanCode(order?.originalProductCode) || cleanCode(item?.code),
      type: log.type,
      quantityInvoiced: log.quantityInvoiced,
      invoiceNumber: cleanCode(log.invoiceNumber),
      deliveryNumber: cleanCode(log.deliveryNumber),
      invoiceNetAmount: log.invoiceNetAmount,
      invoiceGrossAmount: log.invoiceGrossAmount,
      invoiceDiscountAmount: log.invoiceDiscountAmount,
      invoiceUnitPrice: log.invoiceUnitPrice,
      invoiceEffectiveUnitPrice: log.invoiceEffectiveUnitPrice,
      invoiceDescription: cleanCode(log.invoiceDescription || log.customProductName || order?.customProductName),
      timestamp: log.timestamp,
    };
  });

  return {
    tenantId: TENANT_ID,
    documentName: manifest.documentName,
    counts: {
      requestedCommercialLines: manifest.lines.length,
      ordersFound: orders.length,
      productsFound: products.length,
      customersFound: customers.length,
      invoiceHistoryRows: histories.length,
      matchingInvoiceOrDeliveryHistoryRows: documentHistory.length,
      excludedNonCommercialOrInvalidLines: manifest.excluded.length,
    },
    orders: orders.map((order: any) =>
      serializeOrder(order, byId.get(String(order.itemId)), order._docId),
    ),
    products,
    customers,
    history: histories,
    documentHistory,
    excluded: manifest.excluded,
  };
}

function selectOrderCandidate(
  line: any,
  orderRows: any[],
  itemById: Map<string, any>,
) {
  const orderCodeRows = orderRows.filter(
    (row) => cleanCode(row.data.orderCode) === line.orderCode,
  );
  if (orderCodeRows.length === 0) return { order: null, reason: "" };

  const sameCustomer = orderCodeRows.filter((row) => {
    const customerId = cleanCode(row.data.customerId);
    if (customerId) return customerId === line.customerCode;
    const customerName = cleanCode(row.data.customerName);
    const customerCodePrefix = customerName.match(/^([0-9]+)\s*[-–]/)?.[1];
    if (customerCodePrefix) return customerCodePrefix === line.customerCode;
    return normalizeName(customerName) === normalizeName(line.customerName);
  });
  if (sameCustomer.length === 0) return { order: null, reason: "CUSTOMER_MISMATCH" };

  const exactOriginalCode = sameCustomer.filter(
    (row) => cleanCode(row.data.originalProductCode) === line.productCode,
  );
  let candidates = exactOriginalCode.length
    ? exactOriginalCode
    : sameCustomer.filter((row) => {
        const item = itemById.get(String(row.data.itemId));
        const itemCode = cleanCode(item?.code);
        return itemCode === line.productCode || itemCode.replace(/\..*$/, "") === line.productBaseCode;
      });

  if (line.color && candidates.length > 1) {
    const colorMatched = candidates.filter(
      (row) => normalizeName(row.data.color) === normalizeName(line.color),
    );
    if (colorMatched.length) candidates = colorMatched;
  }
  if (line.size && candidates.length > 1) {
    const sizeMatched = candidates.filter(
      (row) => normalizeName(row.data.size) === normalizeName(line.size),
    );
    if (sizeMatched.length) candidates = sizeMatched;
  }
  if (line.variation && candidates.length > 1) {
    const variationMatched = candidates.filter(
      (row) => normalizeName(row.data.variation) === normalizeName(line.variation),
    );
    if (variationMatched.length) candidates = variationMatched;
  }

  if (candidates.length > 1) {
    const descriptionMatched = candidates.filter((row) => {
      const item = itemById.get(String(row.data.itemId));
      const candidateName = cleanCode(row.data.customProductName) || cleanCode(item?.name);
      return normalizeProductName(candidateName) === normalizeProductName(line.productDescription);
    });
    if (descriptionMatched.length) candidates = descriptionMatched;
  }
  if (candidates.length > 1) {
    const priceMatched = candidates.filter(
      (row) => Math.abs(Number(row.data.unitPrice || 0) - line.unitPrice) <= 0.0002,
    );
    if (priceMatched.length) candidates = priceMatched;
  }
  if (candidates.length === 1) return { order: candidates[0], reason: "" };
  if (candidates.length > 1) return { order: null, reason: "AMBIGUOUS_ORDER_ITEM" };
  return { order: null, reason: "" };
}

function preflightOrderItemIds(line: any, orders: any[]): Set<string> {
  const sameOrder = orders.filter((order) => cleanCode(order.orderCode) === line.orderCode);
  const sameCustomer = sameOrder.filter((order) => cleanCode(order.customerId) === line.customerCode);
  if (!sameCustomer.length) return new Set();

  const exactCode = sameCustomer.filter((order) => cleanCode(order.productCode) === line.productCode);
  let candidates = exactCode.length
    ? exactCode
    : sameCustomer.filter((order) => {
        const code = cleanCode(order.productCode);
        return code === line.productBaseCode || code.replace(/\..*$/, "") === line.productBaseCode;
      });

  const narrow = (expected: string, read: (order: any) => unknown, normalize = normalizeName) => {
    if (!expected || candidates.length <= 1) return;
    const matches = candidates.filter((order) => normalize(read(order)) === normalize(expected));
    if (matches.length) candidates = matches;
  };

  narrow(line.color, (order) => order.color);
  narrow(line.size, (order) => order.size);
  narrow(line.variation, (order) => order.variation);
  narrow(line.productDescription, (order) => order.productDescription, normalizeProductName);
  if (candidates.length > 1) {
    const priceMatches = candidates.filter(
      (order) => Math.abs(Number(order.unitPrice || 0) - line.unitPrice) <= 0.0002,
    );
    if (priceMatches.length) candidates = priceMatches;
  }

  return new Set(candidates.map((order) => cleanCode(order.itemId)).filter(Boolean));
}

async function apply(db: any, manifest: any, claims: any) {
  const { lines, documentName } = manifest;
  const preflight = await inspect(db, manifest);
  const duplicateDocumentLineKeys = new Set<string>();
  const linesToBill = new Map<string, any>();
  for (const line of lines) {
    const matchedItemIds = preflightOrderItemIds(line, preflight.orders || []);
    const matching = (preflight.documentHistory || []).filter((log: any) =>
      log.orderCode === line.orderCode &&
      (log.productCode === line.productCode || matchedItemIds.has(cleanCode(log.itemId))) &&
      log.invoiceNumber === line.invoiceNumber &&
      log.deliveryNumber === line.deliveryNumber &&
      (!log.invoiceDescription || normalizeProductName(log.invoiceDescription) === normalizeProductName(line.productDescription)) &&
      (typeof log.invoiceUnitPrice !== "number" || Math.abs(Number(log.invoiceUnitPrice) - line.unitPrice) <= 0.0002) &&
      ["FATURAMENTO", "CANCELAMENTO_FATURAMENTO"].includes(log.type),
    );
    const coveredQuantity = Math.max(0, rounded(matching.reduce((sum: number, log: any) =>
      sum + (log.type === "FATURAMENTO" ? 1 : -1) * Number(log.quantityInvoiced || 0), 0), 4));
    if (coveredQuantity >= line.quantity - 0.0001) {
      duplicateDocumentLineKeys.add(line.lineKey);
      continue;
    }
    if (coveredQuantity <= 0) {
      linesToBill.set(line.lineKey, line);
      continue;
    }

    const quantityToBill = rounded(line.quantity - coveredQuantity, 4);
    const hasGrossHistory = matching.some((log: any) => typeof log.invoiceGrossAmount === "number");
    const hasDiscountHistory = matching.some((log: any) => typeof log.invoiceDiscountAmount === "number");
    const hasNetHistory = matching.some((log: any) => typeof log.invoiceNetAmount === "number");
    const previousGross = matching.reduce((sum: number, log: any) => sum + (log.type === "FATURAMENTO" ? 1 : -1) * Number(log.invoiceGrossAmount || 0), 0);
    const previousDiscount = matching.reduce((sum: number, log: any) => sum + (log.type === "FATURAMENTO" ? 1 : -1) * Number(log.invoiceDiscountAmount || 0), 0);
    const previousNet = matching.reduce((sum: number, log: any) => sum + (log.type === "FATURAMENTO" ? 1 : -1) * Number(log.invoiceNetAmount || 0), 0);
    const ratio = quantityToBill / line.quantity;
    linesToBill.set(line.lineKey, {
      ...line,
      quantity: quantityToBill,
      grossAmount: rounded(Math.max(0, hasGrossHistory ? line.grossAmount - previousGross : line.grossAmount * ratio), 2),
      discountAmount: rounded(Math.max(0, hasDiscountHistory ? line.discountAmount - previousDiscount : line.discountAmount * ratio), 2),
      netAmount: rounded(Math.max(0, hasNetHistory ? line.netAmount - previousNet : line.netAmount * ratio), 2),
      documentQuantity: line.quantity,
      quantityPreviouslyBilledForDocument: coveredQuantity,
    });
  }
  const logIds = new Map(lines.map((line: any) => [line.lineKey, "invoice-" + invoiceKey(documentName, line)]));
  const result = await db.runTransaction(async (transaction: any) => {
    const [orderSnapshots, itemSnapshots, markerSnapshots] = await Promise.all([
      Promise.all(orderCodeQuery(db, TENANT_ID, unique(lines.map((line: any) => line.orderCode))).map((query: any) => transaction.get(query))),
      Promise.all(chunks(unique(lines.flatMap((line: any) => [line.productCode, line.productBaseCode])), 30).map((group) =>
        transaction.get(db.collection("items").where("tenantId", "==", TENANT_ID).where("code", "in", group)),
      )),
      Promise.all(lines.map((line: any) =>
        transaction.get(db.collection("billingReconciliationKeys").doc(logIds.get(line.lineKey))),
      )),
    ]);

    const orderRows = orderSnapshots.flatMap((snapshot: any) =>
      snapshot.docs
        .map((entry: any) => ({ id: entry.id, ref: entry.ref, data: entry.data() }))
        .filter((row: any) => row.data.tenantId === TENANT_ID),
    );
    const itemRows = itemSnapshots.flatMap((snapshot: any) =>
      snapshot.docs
        .map((entry: any) => ({ id: entry.id, ref: entry.ref, data: entry.data() }))
        .filter((row: any) => row.data.tenantId === TENANT_ID),
    );
    const itemsById = new Map(itemRows.map((row: any) => [String(row.data.id ?? row.id), row.data]));
    const itemsByCode = new Map<string, any[]>();
    for (const row of itemRows) {
      const code = cleanCode(row.data.code);
      if (code) itemsByCode.set(code, [...(itemsByCode.get(code) || []), row]);
    }

    const orderIds = unique(orderRows.map((row: any) => String(row.data.id ?? row.id)))
      .map((id) => Number(id))
      .filter((id) => Number.isSafeInteger(id));
    const historySnapshots = await Promise.all(
      chunks(orderIds, 30).map((group) =>
        transaction.get(
          db.collection("logs")
            .where("tenantId", "==", TENANT_ID)
            .where("orderId", "in", group),
        ),
      ),
    );
    const historyByOrder = new Map<number, any[]>();
    for (const snapshot of historySnapshots) {
      for (const entry of snapshot.docs) {
        const data = entry.data();
        if (data.tenantId !== TENANT_ID) continue;
        const orderId = Number(data.orderId);
        historyByOrder.set(orderId, [...(historyByOrder.get(orderId) || []), data]);
      }
    }

    const markerExists = new Map<string, boolean>();
    lines.forEach((line: any, index: number) =>
      markerExists.set(line.lineKey, markerSnapshots[index].exists),
    );

    const outcomes: any[] = [];
    const productToCreate = new Map<string, any>();
    const missingOrderGroups = new Map<string, any>();
    const assignmentByLine = new Map<string, any>();

    for (const sourceLine of lines) {
      const line = linesToBill.get(sourceLine.lineKey) || sourceLine;
      if (duplicateDocumentLineKeys.has(sourceLine.lineKey)) {
        outcomes.push({ lineKey: line.lineKey, orderCode: line.orderCode, productCode: line.productCode, action: "IGNORED", reason: "INVOICE_AND_DELIVERY_ALREADY_IN_BILLING_HISTORY", quantity: 0, balance: null });
        continue;
      }
      if (markerExists.get(line.lineKey)) {
        outcomes.push({ lineKey: line.lineKey, orderCode: line.orderCode, productCode: line.productCode, action: "IGNORED", reason: "DOCUMENT_LINE_ALREADY_RECONCILED", quantity: 0, balance: null });
        continue;
      }

      const selected = selectOrderCandidate(line, orderRows, itemsById);
      if (selected.reason === "CUSTOMER_MISMATCH" || selected.reason === "AMBIGUOUS_ORDER_ITEM") {
        outcomes.push({ lineKey: line.lineKey, orderCode: line.orderCode, productCode: line.productCode, action: "PENDING", reason: selected.reason, quantity: 0, balance: null });
        continue;
      }

      if (selected.order && selected.order.data.status === "CANCELADO") {
        outcomes.push({ lineKey: line.lineKey, orderCode: line.orderCode, productCode: line.productCode, action: "IGNORED", reason: "ORDER_CANCELLED", quantity: 0, balance: 0 });
        continue;
      }
      if (
        selected.order &&
        !manifest.growOrderToEvidence &&
        (selected.order.data.status === "FATURADO" ||
          Number(selected.order.data.invoicedQuantity || 0) >= Number(selected.order.data.totalQuantity || 0))
      ) {
        outcomes.push({ lineKey: line.lineKey, orderCode: line.orderCode, productCode: line.productCode, action: "IGNORED", reason: "ALREADY_FULLY_BILLED", quantity: 0, balance: 0 });
        continue;
      }

      // For an existing matched order line, its itemId is the strongest
      // catalog reference and safely disambiguates duplicate product codes.
      const orderItem = selected.order
        ? itemsById.get(String(selected.order.data.itemId))
        : undefined;
      const exactProductCandidates = itemsByCode.get(line.productCode) || [];
      let productCandidates = exactProductCandidates.length
        ? exactProductCandidates
        : itemsByCode.get(line.productBaseCode) || [];
      if (!orderItem && productCandidates.length > 1) {
        const lineReference = productReference(line.productDescription);
        const referenceMatches = lineReference
          ? productCandidates.filter((row: any) => productReference(row.data.name) === lineReference)
          : [];
        if (referenceMatches.length === 1) productCandidates = referenceMatches;
        else {
          const exactName = productCandidates.filter(
            (row: any) => normalizeProductName(row.data.name) === normalizeProductName(line.productDescription),
          );
          if (exactName.length === 1) productCandidates = exactName;
          else {
            outcomes.push({ lineKey: line.lineKey, orderCode: line.orderCode, productCode: line.productCode, action: "PENDING", reason: "DUPLICATE_PRODUCT_CODE_REQUIRES_REVIEW", quantity: 0, balance: null });
            continue;
          }
        }
      }

      let product = orderItem || productCandidates[0]?.data || productToCreate.get(line.productBaseCode);
      if (!product) {
        const productId = makeId(productToCreate.size);
        product = {
          id: productId,
          tenantId: TENANT_ID,
          code: line.productBaseCode,
          name: line.productDescription,
          notes: "",
        };
        productToCreate.set(line.productBaseCode, {
          id: productId,
          ref: db.collection("items").doc(String(productId)),
          data: product,
          created: true,
        });
      }

      let assignment = selected.order;
      if (!assignment) {
        const groupKey = [
          line.orderCode,
          line.customerCode,
          line.productCode,
          normalizeName(line.color),
          normalizeName(line.size),
          normalizeName(line.variation),
          normalizeProductName(line.productDescription),
          rounded(line.unitPrice, 4).toFixed(4),
        ].join("|");
        let group = missingOrderGroups.get(groupKey);
        if (!group) {
          group = {
            groupKey,
            lines: [],
            id: makeId(orderRows.length + missingOrderGroups.size + 1000),
            item: product,
            first: line,
            quantity: 0,
            grossAmount: 0,
            discountAmount: 0,
            netAmount: 0,
          };
          missingOrderGroups.set(groupKey, group);
        }
        group.lines.push(line);
        group.quantity = rounded(group.quantity + line.quantity, 4);
        group.grossAmount = rounded(group.grossAmount + line.grossAmount, 2);
        group.discountAmount = rounded(group.discountAmount + line.discountAmount, 2);
        group.netAmount = rounded(group.netAmount + line.netAmount, 2);
        assignment = { id: String(group.id), ref: db.collection("orders").doc(String(group.id)), data: null, newGroup: group };
      }
      assignmentByLine.set(line.lineKey, { assignment, product });
    }

    const orderState = new Map<string, any>();
    const plannedLogs: any[] = [];
    const createdOrders: any[] = [];
    const createdProducts = [...productToCreate.values()].map((row: any) => ({
      id: row.id,
      code: row.data.code,
      name: row.data.name,
    }));

    for (const sourceLine of lines) {
      const line = linesToBill.get(sourceLine.lineKey) || sourceLine;
      const assigned = assignmentByLine.get(sourceLine.lineKey);
      if (!assigned || markerExists.get(sourceLine.lineKey) || duplicateDocumentLineKeys.has(sourceLine.lineKey)) continue;

      const assignment = assigned.assignment;
      const stateKey = String(assignment.id);
      let state = orderState.get(stateKey);
      if (!state) {
        if (assignment.newGroup) {
          const group = assignment.newGroup;
          const first = group.first;
          const product = assigned.product;
          const unitPrice = group.quantity > 0 ? rounded(group.grossAmount / group.quantity, 4) : first.unitPrice;
          const initial = {
            id: group.id,
            tenantId: TENANT_ID,
            orderCode: first.orderCode,
            itemId: product.id,
            color: first.color,
            size: first.size,
            variation: first.variation,
            customerName: first.customerName,
            customerId: first.customerId,
            representativeName: first.representativeName || "",
            representativeId: first.representativeId || "",
            totalQuantity: group.quantity,
            quantityScaled: scaled(group.quantity),
            packedQuantity: 0,
            producedQuantity: 0,
            paintedQuantity: 0,
            cutQuantity: 0,
            invoicedQuantity: 0,
            isActive: true,
            createdAt: Date.now(),
            deliveryDate: "",
            paymentCondition: "",
            paymentTerms: "",
            paymentTermsDays: [],
            billingRule: "cadastro",
            unitPrice,
            unitPriceScaled: scaled(unitPrice),
            ...(normalizeProductName(first.productDescription) !== normalizeProductName(product.name)
              ? { customProductName: first.productDescription }
              : {}),
            ...(first.discountPercent === undefined ? {} : {
              discountPercent: first.discountPercent,
              discountPercentScaled: scaled(first.discountPercent),
            }),
            discountAmount: group.discountAmount,
            discountAmountScaled: scaled(group.discountAmount),
            grossTotalScaled: scaled(group.grossAmount),
            netTotalScaled: scaled(group.netAmount),
            ...(first.invoiceNumber ? { fiscalType: "COM_NF" } : {}),
            hasRET: false,
            status: "PENDENTE",
            statusOriginalPdf: documentName,
            notes: "",
            itemNotes: first.itemNotes,
            originalProductCode: first.productCode,
            importOrigin: documentName,
          };
          state = {
            id: group.id,
            ref: assignment.ref,
            data: initial,
            totalQuantity: group.quantity,
            billedBefore: 0,
            billedNew: 0,
            isNew: true,
            created: false,
          };
          createdOrders.push({ id: group.id, orderCode: first.orderCode, customerId: first.customerId, productCode: first.productCode });
        } else {
          const order = assignment.data;
          const orderId = Number(order.id ?? assignment.id);
          const history = historyByOrder.get(orderId) || [];
          const loggedBilled = history.reduce((sum, log) => {
            if (log.type === "FATURAMENTO") return sum + Number(log.quantityInvoiced || 0);
            if (log.type === "CANCELAMENTO_FATURAMENTO") return sum - Number(log.quantityInvoiced || 0);
            return sum;
          }, 0);
          const legacyFullyBilled = order.status === "FATURADO";
          const billedBefore = Math.max(
            Number(order.invoicedQuantity || 0),
            Math.max(0, loggedBilled),
            legacyFullyBilled ? Number(order.totalQuantity || 0) : 0,
          );
          state = {
            id: orderId,
            ref: assignment.ref,
            data: order,
            totalQuantity: Number(order.totalQuantity || 0),
            originalTotalQuantity: Number(order.totalQuantity || 0),
            billedBefore,
            billedNew: 0,
            isNew: false,
            created: false,
          };
        }
        orderState.set(stateKey, state);
      }

      let remaining = Math.max(0, rounded(state.totalQuantity - state.billedBefore - state.billedNew, 4));
      if (!state.isNew && line.quantity > remaining && manifest.growOrderToEvidence) {
        state.totalQuantity = rounded(state.billedBefore + state.billedNew + line.quantity, 4);
        state.quantityGrown = true;
        remaining = Math.max(0, rounded(state.totalQuantity - state.billedBefore - state.billedNew, 4));
      }
      if (!state.isNew && line.quantity > remaining && line.quantity <= state.billedBefore) {
        outcomes.push({ lineKey: line.lineKey, orderCode: line.orderCode, productCode: line.productCode, action: "IGNORED", reason: "DOCUMENT_QUANTITY_ALREADY_COVERED_BY_BILLING_HISTORY", quantity: 0, balance: remaining });
        continue;
      }
      const acceptedQuantity = Math.min(line.quantity, remaining);
      if (acceptedQuantity <= 0) {
        outcomes.push({ lineKey: line.lineKey, orderCode: line.orderCode, productCode: line.productCode, action: "IGNORED", reason: "NO_REMAINING_BALANCE", quantity: 0, balance: 0 });
        continue;
      }

      const factor = acceptedQuantity / line.quantity;
      const invoiceGrossAmount = rounded(line.grossAmount * factor, 2);
      const invoiceDiscountAmount = rounded(line.discountAmount * factor, 2);
      const invoiceNetAmount = rounded(line.netAmount * factor, 2);
      state.billedNew = rounded(state.billedNew + acceptedQuantity, 4);
      const balance = Math.max(0, rounded(state.totalQuantity - state.billedBefore - state.billedNew, 4));
      const action = balance <= 0 ? "FATURADO" : "FATURADO_PARCIAL";
      const id = "invoice-" + invoiceKey(documentName, line);
      const logId = makeId(plannedLogs.length + 5000);
      const log = {
        id: logId,
        tenantId: TENANT_ID,
        orderId: state.id,
        itemId: assigned.product.id,
        operatorId: String(claims.uid || ""),
        quantityInvoiced: acceptedQuantity,
        type: "FATURAMENTO",
        timestamp: line.timestamp,
        durationMillis: 0,
        invoiceNumber: line.invoiceNumber,
        deliveryNumber: line.deliveryNumber,
        invoiceDate: line.invoiceDate,
        invoiceDocument: documentName,
        invoiceDocumentKey: invoiceKey(documentName, line),
        invoiceLineKey: line.lineKey,
        documentQuantity: line.documentQuantity ?? line.quantity,
        quantityPreviouslyBilledForDocument: line.quantityPreviouslyBilledForDocument || 0,
        invoiceDescription: line.productDescription,
        invoiceUnitPrice: line.unitPrice,
        invoiceEffectiveUnitPrice: rounded(line.grossAmount / line.quantity, 6),
        invoiceGrossAmount,
        invoiceDiscountAmount,
        invoiceDiscountPercent: line.discountPercent ?? null,
        invoiceNetAmount,
      };
      plannedLogs.push({ id, ref: db.collection("logs").doc(id), markerRef: db.collection("billingReconciliationKeys").doc(id), log });
      outcomes.push({
        lineKey: line.lineKey,
        orderCode: line.orderCode,
        productCode: line.productCode,
        action: acceptedQuantity < line.quantity ? "PARTIAL_EVIDENCE_EXCEEDS_BALANCE" : action,
        reason: acceptedQuantity < line.quantity ? "INVOICE_QUANTITY_EXCEEDS_ORDER_BALANCE" : "",
        quantity: acceptedQuantity,
        documentQuantity: line.documentQuantity ?? line.quantity,
        quantityPreviouslyBilledForDocument: line.quantityPreviouslyBilledForDocument || 0,
        orderQuantityBefore: state.originalTotalQuantity ?? Number(state.data.totalQuantity || 0),
        orderQuantityAfter: state.totalQuantity,
        orderQuantityAdjusted: Boolean(state.quantityGrown),
        balance,
        invoiceNumber: line.invoiceNumber,
        deliveryNumber: line.deliveryNumber,
        invoiceNetAmount,
      });
    }

    const orderWrites = [...orderState.values()].filter((state: any) => state.billedNew > 0);
    const duplicateProductRows = [...productToCreate.values()].filter((row: any) =>
      itemRows.some((existing: any) => cleanCode(existing.data.code) === cleanCode(row.data.code)),
    );
    if (duplicateProductRows.length) throw new ApiError("PRODUCT_CATALOG_CHANGED_RETRY", 409);

    for (const product of productToCreate.values()) {
      transaction.create(product.ref, product.data);
    }
    for (const state of orderWrites) {
      const invoicedQuantity = rounded(state.billedBefore + state.billedNew, 4);
      const isComplete = invoicedQuantity >= state.totalQuantity;
      if (state.isNew) {
        state.data.invoicedQuantity = invoicedQuantity;
        state.data.status = isComplete ? "FATURADO" : "FATURADO_PARCIAL";
        state.data.isActive = !isComplete;
        state.data._alreadyDeducted = true;
        state.data.invoicedAt = Date.now();
        state.data.invoicedBy = String(claims.uid || "");
        transaction.create(state.ref, state.data);
      } else {
        transaction.update(state.ref, {
          ...(state.quantityGrown
            ? {
                totalQuantity: state.totalQuantity,
                ...(state.data.quantityScaled !== undefined ? { quantityScaled: scaled(state.totalQuantity) } : {}),
              }
            : {}),
          invoicedQuantity,
          status: isComplete ? "FATURADO" : "FATURADO_PARCIAL",
          isActive: !isComplete,
          _alreadyDeducted: true,
          invoicedAt: Date.now(),
          invoicedBy: String(claims.uid || ""),
        });
      }
    }
    for (const planned of plannedLogs) {
      transaction.create(planned.ref, planned.log);
      transaction.create(planned.markerRef, {
        id: planned.id,
        tenantId: TENANT_ID,
        sourceDocument: documentName,
        invoiceDocumentKey: planned.log.invoiceDocumentKey,
        invoiceLineKey: planned.log.invoiceLineKey,
        orderId: planned.log.orderId,
        createdAt: Date.now(),
      });
    }

    return { outcomes, createdProducts, createdOrders };
  });

  const applied = result.outcomes.filter((row: any) => Number(row.quantity || 0) > 0);
  return {
    tenantId: TENANT_ID,
    sourceDocument: manifest.documentName,
    counts: {
      linesReceived: manifest.lines.length,
      linesApplied: applied.length,
      linesIgnored: result.outcomes.filter((row: any) => row.action === "IGNORED").length,
      linesPending: result.outcomes.filter((row: any) => row.action === "PENDING" || row.action === "PARTIAL_EVIDENCE_EXCEEDS_BALANCE").length,
      createdProducts: result.createdProducts.length,
      createdOrderLines: result.createdOrders.length,
      excludedNonCommercialOrInvalidLines: manifest.excluded.length,
    },
    valueAdded: rounded(applied.reduce((sum: number, row: any) => sum + Number(row.invoiceNetAmount || 0), 0), 2),
    createdProducts: result.createdProducts,
    createdOrders: result.createdOrders,
    rows: result.outcomes,
    excluded: manifest.excluded,
  };
}

async function repair69650(db: any, manifest: any) {
  if (manifest.documentName !== "Faturados 30 nov(1).pdf") {
    throw new ApiError("REPAIR_DOCUMENT_MISMATCH", 409);
  }
  const matchingLines = manifest.lines.filter((line: any) =>
    line.orderCode === "69650" &&
    line.productCode === "2839.8" &&
    line.deliveryNumber === "70274" &&
    line.quantity === 1012 &&
    Math.abs(line.unitPrice - 1.8) <= 0.0002,
  );
  if (matchingLines.length !== 1) throw new ApiError("REPAIR_LINE_MISMATCH", 409);
  const line = matchingLines[0];
  const invoiceLogId = "invoice-" + invoiceKey(manifest.documentName, line);
  const invoiceLogRef = db.collection("logs").doc(invoiceLogId);
  const markerRef = db.collection("billingReconciliationKeys").doc(invoiceLogId);

  return db.runTransaction(async (transaction: any) => {
    const orderSnapshot = await transaction.get(
      db.collection("orders")
        .where("tenantId", "==", TENANT_ID)
        .where("orderCode", "==", "69650"),
    );
    const orderCandidates = orderSnapshot.docs.filter((entry: any) => {
      const order = entry.data();
      return Number(order.customerId) === 248 && Number(order.itemId) === 2839;
    });
    if (orderCandidates.length !== 1) throw new ApiError("REPAIR_ORDER_NOT_UNIQUE", 409);
    const orderDocument = orderCandidates[0];
    const orderRef = orderDocument.ref;
    const order = orderDocument.data();
    const orderId = Number(order.id ?? orderDocument.id);
    const [invoiceSnapshot, markerSnapshot, historySnapshot] = await Promise.all([
      transaction.get(invoiceLogRef),
      transaction.get(markerRef),
      transaction.get(
        db.collection("logs")
          .where("tenantId", "==", TENANT_ID)
          .where("orderId", "==", orderId),
      ),
    ]);
    if (!invoiceSnapshot.exists || !markerSnapshot.exists) {
      throw new ApiError("REPAIR_INVOICE_RECORD_NOT_FOUND", 409);
    }
    const currentLog = invoiceSnapshot.data() || {};
    if (
      order.tenantId !== TENANT_ID ||
      cleanCode(order.orderCode) !== "69650" ||
      Number(order.totalQuantity) !== 2012 ||
      Number(order.invoicedQuantity) !== 2012 ||
      cleanCode(order.status) !== "FATURADO" ||
      currentLog.tenantId !== TENANT_ID ||
      Number(currentLog.orderId) !== orderId ||
      cleanCode(currentLog.invoiceDocument) !== manifest.documentName ||
      cleanCode(currentLog.invoiceLineKey) !== line.lineKey ||
      cleanCode(currentLog.deliveryNumber) !== "70274" ||
      Number(currentLog.quantityInvoiced) !== 1012 ||
      Math.abs(Number(currentLog.invoiceNetAmount) - 1821.6) > 0.01 ||
      markerSnapshot.data()?.tenantId !== TENANT_ID
    ) {
      throw new ApiError("REPAIR_CURRENT_STATE_MISMATCH", 409);
    }

    const priorInvoices = historySnapshot.docs
      .filter((entry: any) => entry.id !== invoiceLogId)
      .map((entry: any) => entry.data())
      .filter((log: any) =>
        log.tenantId === TENANT_ID &&
        log.type === "FATURAMENTO" &&
        Number(log.itemId) === 2839 &&
        cleanCode(log.deliveryNumber) === "70274" &&
        Number(log.quantityInvoiced) === 1000 &&
        Math.abs(Number(log.invoiceNetAmount) - 1800) <= 0.01 &&
        Math.abs(Number(log.invoiceUnitPrice) - 1.8) <= 0.0002,
      );
    if (priorInvoices.length !== 1) throw new ApiError("REPAIR_PRIOR_HISTORY_NOT_UNIQUE", 409);

    const loggedAfterRepair = historySnapshot.docs.reduce((sum: number, entry: any) => {
      const log = entry.data();
      if (log.tenantId !== TENANT_ID) return sum;
      if (log.type === "FATURAMENTO") {
        const quantity = entry.id === invoiceLogId ? 12 : Number(log.quantityInvoiced || 0);
        return sum + quantity;
      }
      if (log.type === "CANCELAMENTO_FATURAMENTO") return sum - Number(log.quantityInvoiced || 0);
      return sum;
    }, 0);
    if (Math.abs(loggedAfterRepair - 1012) > 0.0001) {
      throw new ApiError("REPAIR_BILLED_TOTAL_MISMATCH", 409);
    }

    transaction.update(invoiceLogRef, {
      quantityInvoiced: 12,
      documentQuantity: 1012,
      quantityPreviouslyBilledForDocument: 1000,
      invoiceGrossAmount: 21.6,
      invoiceDiscountAmount: 0,
      invoiceNetAmount: 21.6,
    });
    transaction.update(orderRef, {
      totalQuantity: 1012,
      ...(order.quantityScaled !== undefined ? { quantityScaled: scaled(1012) } : {}),
      invoicedQuantity: 1012,
      status: "FATURADO",
      isActive: false,
      _alreadyDeducted: true,
    });

    return {
      tenantId: TENANT_ID,
      sourceDocument: manifest.documentName,
      action: "REPAIRED",
      orderCode: "69650",
      itemId: Number(order.itemId),
      priorInvoiceQuantityPreserved: 1000,
      correctedDocumentInvoiceQuantity: 12,
      orderQuantityBeforeRepair: 2012,
      orderQuantityAfterRepair: 1012,
      billedQuantityAfterRepair: 1012,
      correctedInvoiceNetAmount: 21.6,
    };
  });
}

async function runInvoiceHandler(req: any, res: any, mode: "official" | "temporary") {
  if (req.method !== "POST") return sendMethodNotAllowed(res, ["POST"]);

  try {
    const claims = await requireSession(req);
    const tenantId = String(claims.tenantId || "").trim().toLowerCase();
    const role = String(claims.role || "").trim().toUpperCase();
    if (tenantId !== TENANT_ID || role !== "GERENCIA") {
      return res.status(403).json({ error: "FORBIDDEN" });
    }

    const { db } = getFirebaseAdmin();
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const action = String(body.action || "inspect").trim().toLowerCase();
    const allowedActions = mode === "official" ? ["inspect", "apply"] : ["repair69650"];
    if (!allowedActions.includes(action)) return res.status(400).json({ error: "INVALID_ACTION" });
    const manifest = normalizeManifest(body.manifest || body);

    if (action === "inspect") {
      return res.status(200).json(await inspect(db, manifest));
    }
    if (action === "repair69650" && mode === "temporary") {
      return res.status(200).json(await repair69650(db, manifest));
    }
    if (action === "apply") {
      const result = await apply(db, manifest, claims);
      return res.status(200).json(result);
    }
    return res.status(400).json({ error: "INVALID_ACTION" });
  } catch (error: any) {
    const message = String(error?.message || "");
    if (message === "UNAUTHORIZED") return res.status(401).json({ error: "UNAUTHORIZED" });
    if (message.startsWith("FIREBASE_ADMIN_")) {
      return res.status(503).json({ error: "FIREBASE_ADMIN_UNAVAILABLE" });
    }
    const status = Number(error?.status) || (error instanceof ApiError ? error.status : 500);
    const code = error instanceof ApiError ? error.code : "INVOICE_RECONCILIATION_FAILED";
    console.error("[Invoice Reconciliation API]", code);
    return res.status(status).json({ error: code });
  }
}

export default async function handler(req: any, res: any) {
  return runInvoiceHandler(req, res, "temporary");
}

export async function permanentHandler(req: any, res: any) {
  return runInvoiceHandler(req, res, "official");
}
