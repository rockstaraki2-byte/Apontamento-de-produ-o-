import type { OrderImportInput, OrderImportPayload, OrderItemImportInput } from "../../api/_lib/orderImportRules";

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_ROWS = 50_000;
const MAX_ORDERS = 100;

export interface OrderImportFileSummary {
  filename: string;
  orderCount: number;
  itemCount: number;
  itemObservationCount: number;
  orderCodes: string[];
}

export interface ParsedOrderImportFile {
  payload: OrderImportPayload;
  summary: OrderImportFileSummary;
}

type ReportColumns = {
  code: number;
  description: number;
  family: number;
  unit: number;
  quantity: number;
  unitPrice: number;
  gross: number;
  discount: number;
  net: number;
};

type ParsedReportItem = OrderItemImportInput & {
  _gross?: number;
  _discountAmount?: number;
};

type WorkbookCell = { z?: string };
type WorkbookSheet = { "!ref"?: string; [address: string]: WorkbookCell | string | undefined };
type WorkbookUtils = {
  decode_range: (ref: string) => { s: { r: number; c: number } };
  encode_cell: (address: { r: number; c: number }) => string;
};

const REPORT_COLUMNS: ReportColumns = {
  code: -1,
  description: -1,
  family: -1,
  unit: -1,
  quantity: -1,
  unitPrice: -1,
  gross: -1,
  discount: -1,
  net: -1,
};

function cleanCell(value: unknown): string {
  return String(value ?? "").replace(/\u0000/g, "").replace(/[\u0001-\u0008\u000B\u000C\u000E-\u001F]/g, "").trim();
}

function normalizeHeader(value: unknown): string {
  return cleanCell(value)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "");
}

function countOutsideQuotes(line: string, delimiter: string): number {
  let quoted = false;
  let count = 0;
  for (let index = 0; index < line.length; index += 1) {
    if (line[index] === '"') {
      if (quoted && line[index + 1] === '"') index += 1;
      else quoted = !quoted;
    } else if (!quoted && line[index] === delimiter) {
      count += 1;
    }
  }
  return count;
}

function detectDelimiter(text: string): string {
  const candidateLines = text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .filter((line) => line.trim() && !/^\s*sep\s*=\s*./i.test(line))
    .slice(0, 20);
  const delimiters = [";", "\t", ","];
  const totals = delimiters.map((delimiter) => ({
    delimiter,
    count: candidateLines.reduce((sum, line) => sum + countOutsideQuotes(line, delimiter), 0),
  }));
  return totals.sort((left, right) => right.count - left.count)[0]?.delimiter || ";";
}

function parseDelimitedRows(text: string, delimiter = detectDelimiter(text)): string[][] {
  const rows: string[][] = [];
  const input = text.replace(/^\uFEFF/, "");
  let row: string[] = [];
  let cell = "";
  let quoted = false;

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    if (char === '"') {
      if (quoted && input[index + 1] === '"') {
        cell += '"';
        index += 1;
      } else {
        quoted = !quoted;
      }
    } else if (!quoted && char === delimiter) {
      row.push(cell);
      cell = "";
    } else if (!quoted && (char === "\n" || char === "\r")) {
      if (char === "\r" && input[index + 1] === "\n") index += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += char;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }

  const withoutExcelSeparator = rows[0]?.[0]?.trim().toLowerCase().startsWith("sep=")
    ? rows.slice(1)
    : rows;
  return withoutExcelSeparator
    .map((cells) => cells.map(cleanCell))
    .filter((cells) => cells.some(Boolean));
}

function decodeCsv(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

function dateToIso(value: unknown): string | undefined {
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return `${value.getUTCFullYear()}-${String(value.getUTCMonth() + 1).padStart(2, "0")}-${String(value.getUTCDate()).padStart(2, "0")}`;
  }
  const text = cleanCell(value);
  if (!text) return undefined;
  let match = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (match) return `${match[1]}-${match[2].padStart(2, "0")}-${match[3].padStart(2, "0")}`;
  match = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (match) return `${match[3]}-${match[2].padStart(2, "0")}-${match[1].padStart(2, "0")}`;
  const serial = Number(text);
  if (Number.isFinite(serial) && serial >= 20_000 && serial <= 90_000) {
    const date = new Date(Date.UTC(1899, 11, 30) + Math.floor(serial) * 86_400_000);
    return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
  }
  return text;
}

function parseLocaleNumber(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  let text = cleanCell(value).replace(/R\$/gi, "").replace(/[\s\u00a0]/g, "").replace(/%$/, "");
  if (!text) return undefined;
  const negative = text.startsWith("-");
  text = text.replace(/^[+-]/, "").replace(/[^\d.,]/g, "");
  if (!text) return undefined;
  if (text.includes(",") && text.includes(".")) {
    if (text.lastIndexOf(",") > text.lastIndexOf(".")) text = text.replace(/\./g, "").replace(/,/g, ".");
    else text = text.replace(/,/g, "");
  } else if (text.includes(",")) {
    text = text.replace(/,/g, ".");
  } else if ((text.match(/\./g) || []).length > 1) {
    text = text.replace(/\./g, "");
  }
  const parsed = Number(text);
  return Number.isFinite(parsed) ? (negative ? -parsed : parsed) : undefined;
}

function firstValueAfter(cells: unknown[], index: number): unknown {
  for (let cursor = index + 1; cursor < cells.length; cursor += 1) {
    if (cleanCell(cells[cursor])) return cells[cursor];
  }
  return "";
}

function findLabelValue(cells: unknown[], pattern: RegExp): unknown {
  const index = cells.findIndex((cell) => pattern.test(normalizeHeader(cell)));
  return index < 0 ? "" : firstValueAfter(cells, index);
}

function findExactLabelValue(cells: unknown[], label: string): unknown {
  const index = cells.findIndex((cell) => normalizeHeader(cell) === label);
  return index < 0 ? "" : firstValueAfter(cells, index);
}

function normalizePayment(value: string): string {
  const normalized = normalizeHeader(value);
  if (normalized.startsWith("BOLETO")) return "BOLETO";
  if (normalized.startsWith("DEPOSITO")) return "DEPOSITO";
  if (normalized.startsWith("CARTEIRA")) return "CARTEIRA";
  if (normalized.startsWith("PIX")) return "PIX";
  if (normalized.startsWith("CARTAODECREDITO")) return "CARTÃO DE CRÉDITO";
  return value;
}

function parseCustomer(value: string): OrderImportInput["cliente"] {
  const cleaned = cleanCell(value);
  const match = cleaned.match(/^(\d+)\s*-\s*(.+)$/);
  if (match) return { codigo: match[1], nome: match[2].trim() };
  return cleaned ? { codigo: cleaned } : undefined;
}

function findColumn(cells: unknown[], aliases: string[]): number {
  const normalizedAliases = new Set(aliases.map(normalizeHeader));
  return cells.findIndex((cell) => normalizedAliases.has(normalizeHeader(cell)));
}

function readReportColumns(header: unknown[]): ReportColumns {
  const code = findColumn(header, ["Item", "Código", "Codigo", "Código do Item", "SKU"]);
  const description = findColumn(header, ["Descrição do Item", "Descrição", "Produto", "Nome"]);
  return {
    code,
    description,
    family: findColumn(header, ["Família", "Familia", "Motivo"]),
    unit: findColumn(header, ["Und", "Unidade"]),
    quantity: findColumn(header, ["Quant.", "Quantidade", "Qtd"]),
    unitPrice: findColumn(header, ["Vlr.Unit.", "Valor Unitário", "Preço Unitário", "Preco Unitario"]),
    gross: findColumn(header, ["Total Bruto", "Valor Bruto"]),
    discount: findColumn(header, ["Desconto", "Valor do Desconto"]),
    net: findColumn(header, ["Total Liq.", "Total Líquido", "Valor Líquido"]),
  };
}

function hasReportItemHeader(cells: unknown[]): boolean {
  const normalized = cells.map(normalizeHeader);
  return normalized.includes("ITEM") && normalized.some((cell) => cell.includes("DESCRICAODOITEM") || cell === "DESCRICAO");
}

function isItemCode(value: string): boolean {
  return /^[\p{L}\d][\p{L}\d._/-]{0,39}$/u.test(cleanCell(value));
}

function isUnit(value: unknown): boolean {
  return /^(UN|UND|UNID|PC|PCA|PÇ|CX|KG|G|M|MT|CM|MM|L|LT|PAR|PR|KIT|RL|JG)$/i.test(cleanCell(value));
}

function reportItemFromRow(cells: unknown[], columns: ReportColumns): ParsedReportItem | null {
  const code = columns.code >= 0 ? cleanCell(cells[columns.code]) : "";
  const description = columns.description >= 0 ? cleanCell(cells[columns.description]) : "";
  if (!isItemCode(code) || !description) return null;

  const item: ParsedReportItem = {
    codigoOriginal: code,
    codigoProduto: code.split(".")[0],
    descricao: description,
  };
  const family = columns.family >= 0 ? cleanCell(cells[columns.family]) : "";
  if (family) item.familia = family;
  fillReportItemValues(item, cells, columns);
  return item;
}

function fillReportItemValues(item: ParsedReportItem, cells: unknown[], columns: ReportColumns): void {
  const foundUnitIndex = cells.findIndex(isUnit);
  const columnShift = foundUnitIndex >= 0 && columns.unit >= 0 ? foundUnitIndex - columns.unit : 0;
  const readAt = (column: number) => column < 0 ? undefined : parseLocaleNumber(cells[column + columnShift]);
  const quantity = readAt(columns.quantity);
  const unitPrice = readAt(columns.unitPrice);
  const gross = readAt(columns.gross);
  const discount = readAt(columns.discount);

  if (quantity !== undefined) item.quantidade = quantity;
  if (unitPrice !== undefined) item.precoUnitario = unitPrice;
  if (gross !== undefined) item._gross = gross;
  if (discount !== undefined) item._discountAmount = discount;

  if (!item.familia) {
    const recognizedFamily = cells.find((cell) => ["GERENCIAL", "INDEFINIDA"].includes(normalizeHeader(cell)));
    if (recognizedFamily) item.familia = cleanCell(recognizedFamily);
  }
  if (item.descontoPercentual === undefined && item._gross && item._discountAmount !== undefined) {
    item.descontoPercentual = Number(((item._discountAmount / item._gross) * 100).toFixed(4));
  }
}

function markerOrderCode(cells: unknown[]): string | null {
  const values = cells.map(cleanCell).filter(Boolean);
  if (values.length === 1) return values[0].match(/^Pedido\s+de\s+Venda\s*:?\s*(\d{1,})$/i)?.[1] || null;
  if (values.length === 2 && /^Pedido\s+de\s+Venda\s*:?$/i.test(values[0]) && /^\d+$/.test(values[1])) return values[1];
  return null;
}

function setReportMetadata(order: OrderImportInput, cells: unknown[]): void {
  const customerValue = cleanCell(findLabelValue(cells, /^CLIENTE/));
  if (customerValue) order.cliente = parseCustomer(customerValue);
  const payment = cleanCell(findLabelValue(cells, /^CONDPAG/));
  if (payment) order.formaPagamento = normalizePayment(payment);
  const paymentTerms = cleanCell(findLabelValue(cells, /^PRAZOS/));
  if (paymentTerms) order.prazos = paymentTerms;
  const representative = cleanCell(findLabelValue(cells, /^CONSULTOR/));
  if (representative) order.representante = representative;
  const delivery = findExactLabelValue(cells, "PREVISAO");
  if (cleanCell(delivery)) order.dataLimite = dateToIso(delivery) || cleanCell(delivery);
  const promised = findLabelValue(cells, /^PROMENT/);
  if (cleanCell(promised)) order.promEntrega = dateToIso(promised) || cleanCell(promised);
}

function parseReportRows(rows: unknown[][]): OrderImportInput[] {
  const ordersByCode = new Map<string, OrderImportInput>();
  let current: OrderImportInput | null = null;
  let lastItem: ParsedReportItem | null = null;
  let columns = { ...REPORT_COLUMNS };

  const finishCurrent = () => {
    if (!current) return;
    current.itens = (current.itens || []).map((raw) => {
      const item = raw as ParsedReportItem;
      if (item.descontoPercentual === undefined) item.descontoPercentual = 0;
      delete item._gross;
      delete item._discountAmount;
      return item;
    });
  };

  for (const row of rows) {
    const code = markerOrderCode(row);
    if (code) {
      finishCurrent();
      current = ordersByCode.get(code) || { codigoPedido: code, itens: [] };
      ordersByCode.set(code, current);
      lastItem = null;
      columns = { ...REPORT_COLUMNS };
      continue;
    }
    if (!current) continue;

    if (hasReportItemHeader(row)) {
      columns = readReportColumns(row);
      continue;
    }

    setReportMetadata(current, row);
    const noteLabel = normalizeHeader(row[0]);
    if (noteLabel.startsWith("OBS")) {
      const note = firstValueAfter(row, 0);
      if (note && lastItem) lastItem.observacoes = [lastItem.observacoes, note].filter(Boolean).join("\n");
      else if (note) current.observacoes = [current.observacoes, note].filter(Boolean).join("\n");
      continue;
    }

    const parsedItem = reportItemFromRow(row, columns);
    if (parsedItem) {
      (current.itens ||= []).push(parsedItem);
      lastItem = parsedItem;
      continue;
    }

    if (lastItem && (row.some(isUnit) || row.some((cell) => ["GERENCIAL", "INDEFINIDA"].includes(normalizeHeader(cell))))) {
      fillReportItemValues(lastItem, row, columns);
    }
  }
  finishCurrent();

  const orders = Array.from(ordersByCode.values());
  if (!orders.length) {
    throw new Error("Não encontrei linhas 'Pedido de Venda' no relatório. Use o CSV/Excel exportado com os pedidos ou uma planilha tabular com cabeçalhos.");
  }
  const withoutItems = orders.find((order) => !order.itens?.length);
  if (withoutItems) throw new Error(`O pedido ${withoutItems.codigoPedido} não possui itens reconhecíveis no arquivo.`);
  return orders;
}

const TABLE_COLUMNS = {
  orderCode: ["Codigo do Pedido", "Codigo Pedido", "Pedido", "Numero do Pedido", "N Pedido", "Order", "Order Number"],
  customerCode: ["Codigo do Cliente", "Cliente Codigo", "Customer Code"],
  customerName: ["Nome do Cliente", "Cliente", "Customer Name"],
  representative: ["Representante", "Consultor", "Vendedor", "Sales Rep"],
  payment: ["Forma de Pagamento", "Condicao de Pagamento", "Pagamento", "Payment Method"],
  terms: ["Prazos", "Parcelas", "Payment Terms"],
  delivery: ["Data Limite", "Previsao", "Previsao de Entrega", "Data de Entrega", "Delivery Date"],
  orderNotes: ["Observacao do Pedido", "Observacoes do Pedido", "Order Notes"],
  itemCode: ["Codigo do Item", "Codigo do Produto", "Codigo", "SKU", "Product Code", "Item Code"],
  description: ["Descricao do Item", "Descricao", "Produto", "Nome do Produto", "Product", "Description"],
  family: ["Familia", "Regra Fiscal", "Family"],
  color: ["Cor", "Color"],
  size: ["Tamanho", "Size"],
  variation: ["Variacao", "Variation"],
  quantity: ["Quantidade", "Qtd", "Qty"],
  unitPrice: ["Preco Unitario", "Valor Unitario", "Vlr Unitario", "Unit Price"],
  discount: ["Desconto Percentual", "Percentual de Desconto", "Desconto %", "Discount Percent"],
  observation: ["Observacao do Item", "Observacoes do Item", "Observacao", "Observacoes", "Item Notes"],
};

type TableColumnIndexes = Record<keyof typeof TABLE_COLUMNS, number>;

function readTableColumnIndexes(header: unknown[]): TableColumnIndexes {
  return Object.fromEntries(
    Object.entries(TABLE_COLUMNS).map(([key, aliases]) => [key, findColumn(header, aliases)]),
  ) as TableColumnIndexes;
}

function findTableHeaderIndex(rows: unknown[][]): number {
  return rows.findIndex((row) => {
    const columns = readTableColumnIndexes(row);
    return columns.orderCode >= 0 && (columns.itemCode >= 0 || columns.description >= 0) &&
      columns.quantity >= 0 && columns.unitPrice >= 0;
  });
}

function parseTableRows(rows: unknown[][]): OrderImportInput[] {
  const headerIndex = findTableHeaderIndex(rows);
  if (headerIndex < 0) throw new Error("Não encontrei um cabeçalho tabular com pedido, produto, quantidade e preço unitário.");
  const headers = rows[headerIndex] || [];
  const columns = readTableColumnIndexes(headers);
  if (columns.orderCode < 0) throw new Error("Não encontrei uma coluna de número/código do pedido nem o marcador 'Pedido de Venda'.");
  if (columns.itemCode < 0 && columns.description < 0) throw new Error("Inclua uma coluna de código ou descrição do produto.");
  if (columns.quantity < 0 || columns.unitPrice < 0) throw new Error("Inclua as colunas Quantidade e Preço Unitário.");

  const orders = new Map<string, OrderImportInput>();
  let currentOrderCode = "";
  for (let rowIndex = headerIndex + 1; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex];
    const orderCodeInRow = cleanCell(row[columns.orderCode]);
    const itemCode = columns.itemCode >= 0 ? cleanCell(row[columns.itemCode]) : "";
    const description = columns.description >= 0 ? cleanCell(row[columns.description]) : "";
    const quantity = parseLocaleNumber(row[columns.quantity]);
    const unitPrice = parseLocaleNumber(row[columns.unitPrice]);
    const hasItemData = Boolean(itemCode || description || quantity !== undefined || unitPrice !== undefined);
    if (orderCodeInRow) currentOrderCode = orderCodeInRow;
    else if (!currentOrderCode || !hasItemData) continue;
    const code = currentOrderCode;
    let order = orders.get(code);
    if (!order) {
      order = { codigoPedido: code, itens: [] };
      orders.set(code, order);
    }
    const customerCode = columns.customerCode >= 0 ? cleanCell(row[columns.customerCode]) : "";
    const customerName = columns.customerName >= 0 ? cleanCell(row[columns.customerName]) : "";
    if (customerCode || customerName) order.cliente = { codigo: customerCode || undefined, nome: customerName || undefined };
    const representative = columns.representative >= 0 ? cleanCell(row[columns.representative]) : "";
    if (representative) order.representante = representative;
    const payment = columns.payment >= 0 ? cleanCell(row[columns.payment]) : "";
    if (payment) order.formaPagamento = payment;
    const terms = columns.terms >= 0 ? cleanCell(row[columns.terms]) : "";
    if (terms) order.prazos = terms;
    const deliveryValue = columns.delivery >= 0 ? row[columns.delivery] : "";
    const delivery = cleanCell(deliveryValue);
    if (delivery) order.dataLimite = dateToIso(deliveryValue) || delivery;
    const orderNotes = columns.orderNotes >= 0 ? cleanCell(row[columns.orderNotes]) : "";
    if (orderNotes) order.observacoes = orderNotes;

    if (!hasItemData) continue;
    const item: OrderItemImportInput = {
      codigoOriginal: itemCode || undefined,
      codigoProduto: itemCode ? itemCode.split(".")[0] : undefined,
      descricao: description || undefined,
      familia: columns.family >= 0 ? cleanCell(row[columns.family]) || undefined : undefined,
      cor: columns.color >= 0 ? cleanCell(row[columns.color]) || undefined : undefined,
      tamanho: columns.size >= 0 ? cleanCell(row[columns.size]) || undefined : undefined,
      variacao: columns.variation >= 0 ? cleanCell(row[columns.variation]) || undefined : undefined,
      quantidade: quantity,
      precoUnitario: unitPrice,
      descontoPercentual: columns.discount >= 0 ? parseLocaleNumber(row[columns.discount]) ?? 0 : 0,
      observacoes: columns.observation >= 0 ? cleanCell(row[columns.observation]) || undefined : undefined,
    };
    (order.itens ||= []).push(item);
  }

  const result = Array.from(orders.values());
  if (!result.length) throw new Error("A planilha não contém pedidos após o cabeçalho.");
  const withoutItems = result.find((order) => !order.itens?.length);
  if (withoutItems) throw new Error(`O pedido ${withoutItems.codigoPedido} não possui itens com código/descrição, quantidade e preço.`);
  return result;
}

function normalizeRows(rows: unknown[][]): unknown[][] {
  return rows
    .map((row) => row.map((cell) => cell instanceof Date || typeof cell === "number" ? cell : cleanCell(cell)))
    .filter((row) => row.some((cell) => cell instanceof Date || (typeof cell === "number" && Number.isFinite(cell)) || Boolean(cleanCell(cell))));
}

export function parseOrderImportRows(rows: unknown[][]): ParsedOrderImportFile["payload"] {
  const normalized = normalizeRows(rows);
  if (!normalized.length) throw new Error("O arquivo está vazio.");
  if (normalized.length > MAX_ROWS) throw new Error(`O arquivo ultrapassa o limite de ${MAX_ROWS.toLocaleString("pt-BR")} linhas.`);

  const tableHeaderIndex = findTableHeaderIndex(normalized);
  const hasReportMarkers = normalized.some((row) => markerOrderCode(row));
  const pedidos = tableHeaderIndex >= 0
    ? parseTableRows(normalized)
    : hasReportMarkers
      ? parseReportRows(normalized)
      : parseTableRows(normalized);
  if (pedidos.length > MAX_ORDERS) {
    throw new Error(`O arquivo contém ${pedidos.length} pedidos. O limite atual é 100 por lançamento; divida o arquivo em lotes menores.`);
  }
  return { origem: "IMPORTACAO_ARQUIVO", tenantId: "imperio", pedidos };
}

export function parseOrderImportCsvText(text: string): OrderImportPayload {
  return parseOrderImportRows(parseDelimitedRows(text));
}

function applyWorkbookPercentageFormats(rows: unknown[][], sheet: WorkbookSheet, utils: WorkbookUtils): unknown[][] {
  const headerIndex = findTableHeaderIndex(rows);
  if (headerIndex < 0) return rows;
  const discountColumn = readTableColumnIndexes(rows[headerIndex]).discount;
  if (discountColumn < 0 || !sheet["!ref"]) return rows;
  const range = utils.decode_range(sheet["!ref"]);
  return rows.map((row, rowIndex) => {
    const value = row[discountColumn];
    if (rowIndex <= headerIndex || typeof value !== "number" || !Number.isFinite(value)) return row;
    const address = utils.encode_cell({ r: range.s.r + rowIndex, c: range.s.c + discountColumn });
    const cell = sheet[address];
    const format = String(typeof cell === "object" && cell ? cell.z || "" : "").replace(/"[^"]*"/g, "").replace(/\\%/g, "");
    if (!format.includes("%")) return row;
    const adjusted = row.slice();
    adjusted[discountColumn] = value * 100;
    return adjusted;
  });
}

export async function parseOrderImportWorkbook(buffer: ArrayBuffer): Promise<OrderImportPayload> {
  const XLSX = await import("xlsx");
  const workbook = XLSX.read(buffer, { cellDates: true, cellNF: true });
  let firstNonEmptySheetRows: unknown[][] | null = null;
  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName];
    if (!sheet) continue;
    const rawRows = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: true, defval: "", blankrows: true });
    const rows = applyWorkbookPercentageFormats(rawRows, sheet, XLSX.utils);
    if (!rows.length) continue;
    const normalized = normalizeRows(rows);
    if (!normalized.length) continue;
    firstNonEmptySheetRows ||= normalized;
    if (normalized.some((row) => markerOrderCode(row)) || findTableHeaderIndex(normalized) >= 0) {
      return parseOrderImportRows(normalized);
    }
  }
  if (firstNonEmptySheetRows) return parseOrderImportRows(firstNonEmptySheetRows);
  throw new Error("Não encontrei dados em nenhuma aba da planilha.");
}

function summarize(payload: OrderImportPayload, filename: string): OrderImportFileSummary {
  const pedidos = payload.pedidos || [];
  const items = pedidos.flatMap((order) => order.itens || []);
  return {
    filename,
    orderCount: pedidos.length,
    itemCount: items.length,
    itemObservationCount: items.filter((item) => Boolean(cleanCell(item.observacoes))).length,
    orderCodes: pedidos.map((order) => cleanCell(order.codigoPedido)).filter(Boolean),
  };
}

export async function parseOrderImportFile(file: File): Promise<ParsedOrderImportFile> {
  if (file.size > MAX_FILE_BYTES) throw new Error("O arquivo ultrapassa o limite de 10 MB.");
  const filename = cleanCell(file.name);
  const extension = filename.split(".").pop()?.toLowerCase() || "";
  const buffer = await file.arrayBuffer();
  const payload = extension === "csv"
    ? parseOrderImportCsvText(decodeCsv(buffer))
    : ["xlsx", "xls", "xlsm", "xlsb", "ods"].includes(extension)
      ? await parseOrderImportWorkbook(buffer)
      : (() => { throw new Error("Formato não suportado. Selecione CSV ou uma planilha Excel (.xlsx, .xls)."); })();
  return { payload, summary: summarize(payload, filename) };
}
