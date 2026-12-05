export type BillingImportLine = {
  lineKey: string;
  orderCode: string;
  customerCode: string;
  customerName: string;
  representativeName: string;
  productCode: string;
  productDescription: string;
  quantity: number;
  unitPrice: number;
  sourceUnitPrice: number;
  grossAmount: number;
  discountAmount: number;
  discountPercent: number;
  netAmount: number;
  invoiceNumber: string;
  deliveryNumber: string;
  invoiceDate: string;
  sourcePage: number;
  lineNumber: number;
  documentType: "PEDIDO" | "ASSISTENCIA";
  assistanceReason: string;
  requiresAmountReview: boolean;
  zeroValueConfirmed: boolean;
  amountInferredFromInvoiceTotal: boolean;
};

export type ParsedBillingImportFile = {
  documentName: string;
  documentDate: string;
  invoiceCount: number;
  itemCount: number;
  invoiceNumbers: string[];
  totalGross: number;
  totalDiscount: number;
  totalNet: number;
  adjustedUnitPriceCount: number;
  assistanceCount: number;
  lines: BillingImportLine[];
};

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_LINES = 200;
const METADATA_LABELS = new Set([
  "CARGA", "ENTREGA", "NOTA", "DATAFATURA", "SEQ", "VOLUMES",
  "RSOCIAL", "FANTASIA", "CNPJCPF", "IERG", "ENDERECO", "BAIRRO",
  "COMPL", "CIDADEUF", "CEP", "TELEFONE", "BANCO", "PRAZOS",
  "PEDCONS", "ORDCOMPRA", "CONSULTOR", "SUPERVISOR", "TRANSP",
  "PLACASVEIC", "DOCORIGEM", "TOTALDUPLICATAS",
]);
const ITEM_SECTION_END_MARKERS = new Set([
  "TOTAL", "MERCADORIA", "VOLUMES", "IMPOSTOS", "OUTROS", "DOC", "RECEBIDOITENSACIMA",
]);

type InvoiceColumns = {
  code: number;
  description: number;
  quantity: number;
  unitPrice: number;
  discount: number;
  total: number;
  reason: number;
};

type InvoiceBlock = {
  loadNumber: string;
  deliveryNumber: string;
  invoiceNumber: string;
  invoiceDate: string;
  customerCode: string;
  customerName: string;
  representativeName: string;
  orderCode: string;
  documentType: "PEDIDO" | "ASSISTENCIA";
  invoiceNetTotal?: number;
  columns: InvoiceColumns | null;
  sourcePage: number;
};

function cleanCell(value: unknown): string {
  return String(value ?? "")
    .replace(/\u0000/g, "")
    .replace(/[\u0001-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .trim();
}

function normalizeHeader(value: unknown): string {
  return cleanCell(value)
    .replace(/:$/, "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "");
}

function countOutsideQuotes(line: string, delimiter: string): number {
  let quoted = false;
  let count = 0;
  for (let index = 0; index < line.length; index += 1) {
    if (line[index] === "\"") {
      if (quoted && line[index + 1] === "\"") index += 1;
      else quoted = !quoted;
    } else if (!quoted && line[index] === delimiter) {
      count += 1;
    }
  }
  return count;
}

function detectDelimiter(text: string): string {
  const lines = text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .slice(0, 30);
  return [";", "\t", ","]
    .map((delimiter) => ({
      delimiter,
      count: lines.reduce((sum, line) => sum + countOutsideQuotes(line, delimiter), 0),
    }))
    .sort((left, right) => right.count - left.count)[0]?.delimiter || ";";
}

function parseDelimitedRows(text: string): string[][] {
  const delimiter = detectDelimiter(text);
  const input = text.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    if (char === "\"") {
      if (quoted && input[index + 1] === "\"") {
        cell += "\"";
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

  return rows
    .map((cells) => cells.map(cleanCell))
    .filter((cells) => cells.some(Boolean));
}

function parseLocaleNumber(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  let text = cleanCell(value)
    .replace(/R\$/gi, "")
    .replace(/[\s\u00a0]/g, "")
    .replace(/%$/, "");
  if (!text) return undefined;

  const negative = text.startsWith("-") || (text.startsWith("(") && text.endsWith(")"));
  text = text.replace(/^[+-]/, "").replace(/[()]/g, "").replace(/[^\d.,]/g, "");
  if (!text) return undefined;

  if (text.includes(",") && text.includes(".")) {
    if (text.lastIndexOf(",") > text.lastIndexOf(".")) {
      text = text.replace(/\./g, "").replace(/,/g, ".");
    } else {
      text = text.replace(/,/g, "");
    }
  } else if (text.includes(",")) {
    text = text.replace(/,/g, ".");
  } else if ((text.match(/\./g) || []).length > 1) {
    text = text.replace(/\./g, "");
  }

  const parsed = Number(text);
  return Number.isFinite(parsed) ? (negative ? -parsed : parsed) : undefined;
}

function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function findLabelIndex(cells: unknown[], label: string): number {
  return cells.findIndex((cell) => normalizeHeader(cell) === label);
}

function hasLabel(cells: unknown[], label: string): boolean {
  return findLabelIndex(cells, label) >= 0;
}

function valueAfterLabel(cells: unknown[], label: string): string {
  const labelIndex = findLabelIndex(cells, label);
  if (labelIndex < 0) return "";
  for (let index = labelIndex + 1; index < cells.length; index += 1) {
    const value = cleanCell(cells[index]);
    if (!value) continue;
    if (METADATA_LABELS.has(normalizeHeader(value))) return "";
    return value;
  }
  return "";
}

function parseDate(value: unknown): string {
  const text = cleanCell(value);
  let match = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (match) return match[1] + "-" + match[2].padStart(2, "0") + "-" + match[3].padStart(2, "0");
  match = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (match) return match[3] + "-" + match[2].padStart(2, "0") + "-" + match[1].padStart(2, "0");
  return "";
}

function parseNumberAndName(value: string): { code: string; name: string } {
  const match = cleanCell(value).match(/^(\d+)\s*[-–—]\s*(.+)$/);
  return match
    ? { code: match[1], name: match[2].trim() }
    : { code: "", name: cleanCell(value) };
}

function readColumns(cells: unknown[]): InvoiceColumns | null {
  const indexes = {
    code: cells.findIndex((cell) => ["CODIGO", "CODIGODOITEM", "ITEM", "SKU"].includes(normalizeHeader(cell))),
    description: cells.findIndex((cell) => ["DESCRICAODOITEM", "DESCRICAO", "PRODUTO"].includes(normalizeHeader(cell))),
    quantity: cells.findIndex((cell) => ["QUANT", "QUANTIDADE", "QTD"].includes(normalizeHeader(cell))),
    unitPrice: cells.findIndex((cell) => ["VLRUNIT", "VALORUNITARIO", "PRECOUNITARIO"].includes(normalizeHeader(cell))),
    discount: cells.findIndex((cell) => ["VLRDESC", "VALORDODESCONTO", "DESCONTO"].includes(normalizeHeader(cell))),
    total: cells.findIndex((cell) => ["VLRTOTAL", "TOTAL", "VALORTOTAL"].includes(normalizeHeader(cell))),
    reason: cells.findIndex((cell) => normalizeHeader(cell) === "MOTIVO"),
  };
  const required = [indexes.code, indexes.description, indexes.quantity, indexes.unitPrice, indexes.discount, indexes.total];
  return required.every((index) => index >= 0) ? indexes : null;
}

function parseColumnNumber(cells: unknown[], index: number): number | undefined {
  for (const offset of [0, -1, -2, 1, 2]) {
    const parsed = parseLocaleNumber(cells[index + offset]);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function readColumnText(cells: unknown[], index: number): string {
  if (index < 0) return "";
  for (const offset of [0, -1, -2, 1, 2]) {
    const value = cleanCell(cells[index + offset]);
    if (value) return value;
  }
  return "";
}

function isInvoiceStart(cells: unknown[]): boolean {
  return hasLabel(cells, "CARGA") && hasLabel(cells, "ENTREGA");
}

function sourceOrderCode(cells: unknown[]): string {
  const text = cells.map(cleanCell).join(" ");
  const match = text.match(/DOC\.?\s*ORIGEM\s*:?\s*(\d+)/i);
  if (match) return match[1];
  const index = findLabelIndex(cells, "DOCORIGEM");
  if (index < 0) return "";
  for (let cursor = index + 1; cursor < cells.length; cursor += 1) {
    const candidate = cleanCell(cells[cursor]);
    if (/^\d+$/.test(candidate)) return candidate;
    if (candidate && METADATA_LABELS.has(normalizeHeader(candidate))) return "";
  }
  return "";
}

function makeBlock(sourcePage: number): InvoiceBlock {
  return {
    loadNumber: "",
    deliveryNumber: "",
    invoiceNumber: "",
    invoiceDate: "",
    customerCode: "",
    customerName: "",
    representativeName: "",
    orderCode: "",
    documentType: "PEDIDO",
    columns: null,
    sourcePage,
  };
}

function updateBlockMetadata(block: InvoiceBlock, cells: unknown[]): void {
  const loadNumber = valueAfterLabel(cells, "CARGA");
  const deliveryNumber = valueAfterLabel(cells, "ENTREGA");
  const noteNumber = valueAfterLabel(cells, "NOTA");
  const invoiceDate = parseDate(valueAfterLabel(cells, "DATAFATURA"));
  const customerValue = valueAfterLabel(cells, "RSOCIAL");
  const representativeValue = valueAfterLabel(cells, "CONSULTOR");
  const invoiceNetTotal = parseLocaleNumber(valueAfterLabel(cells, "TOTALDUPLICATAS"));
  const documentType = cells.map(normalizeHeader).find((value) => value === "PEDIDO" || value === "ASSISTENCIA");

  if (invoiceNetTotal !== undefined) block.invoiceNetTotal = invoiceNetTotal;
  if (documentType) block.documentType = documentType as "PEDIDO" | "ASSISTENCIA";
  if (loadNumber) block.loadNumber = loadNumber;
  if (deliveryNumber) block.deliveryNumber = deliveryNumber;
  if (noteNumber) block.invoiceNumber = noteNumber;
  if (invoiceDate) block.invoiceDate = invoiceDate;

  if (customerValue) {
    const customer = parseNumberAndName(customerValue);
    block.customerCode = customer.code;
    block.customerName = customer.name;
  }
  if (representativeValue) {
    block.representativeName = parseNumberAndName(representativeValue).name;
  }
  const orderCode = sourceOrderCode(cells);
  if (orderCode) block.orderCode = orderCode;

  if (!block.invoiceNumber) block.invoiceNumber = block.deliveryNumber || block.loadNumber;
}

const SPREADSHEETML_NS = "urn:schemas-microsoft-com:office:spreadsheet";

function spreadsheetAttribute(element: Element, name: string): string {
  return element.getAttributeNS(SPREADSHEETML_NS, name) || element.getAttribute("ss:" + name) || "";
}

function parseSpreadsheetMlRows(text: string): string[][] {
  if (typeof DOMParser === "undefined") {
    throw new Error("A leitura da planilha .xls precisa ser feita no navegador do ApontaPRO.");
  }

  const xml = new DOMParser().parseFromString(text.replace(/^\uFEFF/, ""), "application/xml");
  const parserError = xml.getElementsByTagName("parsererror")[0];
  const workbook = xml.documentElement;
  if (parserError || workbook.localName !== "Workbook" || workbook.namespaceURI !== SPREADSHEETML_NS) {
    throw new Error("Este .xls não está no formato XML Spreadsheet exportado pelo Tek-System. Exporte novamente como Excel .xls.");
  }

  const worksheets = Array.from(workbook.getElementsByTagNameNS(SPREADSHEETML_NS, "Worksheet"));
  if (worksheets.length === 0) {
    throw new Error("A planilha .xls não contém abas de romaneio.");
  }

  const rows: string[][] = [];
  for (const worksheet of worksheets) {
    const table = Array.from(worksheet.getElementsByTagNameNS(SPREADSHEETML_NS, "Table"))[0];
    if (!table) continue;

    const worksheetRows = Array.from(table.getElementsByTagNameNS(SPREADSHEETML_NS, "Row"));
    for (const worksheetRow of worksheetRows) {
      const values: string[] = [];
      let nextColumn = 0;
      const cells = Array.from(worksheetRow.getElementsByTagNameNS(SPREADSHEETML_NS, "Cell"));
      for (const cell of cells) {
        const explicitIndex = spreadsheetAttribute(cell, "Index");
        if (explicitIndex) {
          const oneBasedIndex = Number(explicitIndex);
          if (!Number.isInteger(oneBasedIndex) || oneBasedIndex < 1) {
            throw new Error("A planilha .xls contém uma posição de célula inválida.");
          }
          nextColumn = oneBasedIndex - 1;
        }

        const data = Array.from(cell.getElementsByTagNameNS(SPREADSHEETML_NS, "Data"))[0];
        if (data) values[nextColumn] = cleanCell(data.textContent);

        const mergeAcrossValue = spreadsheetAttribute(cell, "MergeAcross");
        const mergeAcross = mergeAcrossValue ? Number(mergeAcrossValue) : 0;
        if (!Number.isInteger(mergeAcross) || mergeAcross < 0) {
          throw new Error("A planilha .xls contém uma célula mesclada inválida.");
        }
        nextColumn += mergeAcross + 1;
      }
      if (values.some((value) => Boolean(cleanCell(value)))) rows.push(values);
    }
  }

  if (rows.length === 0) {
    throw new Error("Não encontrei linhas no relatório .xls.");
  }
  return rows;
}

function decodeText(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

function parseBillingImportRows(rows: string[][], filename = "romaneio.csv"): ParsedBillingImportFile {
  const lines: BillingImportLine[] = [];
  let current: InvoiceBlock | null = null;
  let currentOrderCode = "";
  let pageNumber = 0;
  let itemSectionEnded = false;
  const blocksByPage = new Map<number, InvoiceBlock>();

  rows.forEach((row, rowIndex) => {
    if (isInvoiceStart(row)) {
      if (current && current.columns && currentOrderCode) pageNumber += 1;
      current = makeBlock(pageNumber + 1);
      currentOrderCode = "";
      itemSectionEnded = false;
      blocksByPage.set(current.sourcePage, current);
      updateBlockMetadata(current, row);
      return;
    }
    if (!current) return;

    const columns = readColumns(row);
    if (columns) {
      current.columns = columns;
      return;
    }

    updateBlockMetadata(current, row);
    const originOrder = sourceOrderCode(row);
    if (originOrder) currentOrderCode = originOrder;

    if (!current.columns || itemSectionEnded) return;
    if (row.some((cell) => ITEM_SECTION_END_MARKERS.has(normalizeHeader(cell)))) {
      itemSectionEnded = true;
      return;
    }

    const productCode = cleanCell(row[current.columns.code]);
    const productDescription = cleanCell(row[current.columns.description]);
    const quantity = parseColumnNumber(row, current.columns.quantity);
    if (!productCode && !productDescription) return;
    if (!productCode || !productDescription) {
      if (quantity === undefined) return;
      throw new Error("Linha " + (rowIndex + 1) + ": não consegui identificar código e descrição do item.");
    }

    const rawUnitPrice = parseColumnNumber(row, current.columns.unitPrice);
    const discountAmount = parseColumnNumber(row, current.columns.discount) ?? 0;
    const rawPrintedTotal = parseColumnNumber(row, current.columns.total);
    const isAssistance = current.documentType === "ASSISTENCIA";
    if (
      quantity === undefined ||
      (!isAssistance && (rawUnitPrice === undefined || rawPrintedTotal === undefined))
    ) {
      throw new Error("Linha " + (rowIndex + 1) + ": confira quantidade, Vlr.Unit., Vlr.Desc. e Vlr.Total.");
    }
    if (!currentOrderCode) {
      throw new Error("Linha " + (rowIndex + 1) + ": não encontrei o Doc.Origem do pedido.");
    }

    const unitPrice = rawUnitPrice ?? (
      rawPrintedTotal !== undefined && quantity > 0
        ? round((rawPrintedTotal + discountAmount) / quantity, 4)
        : 0
    );
    const grossAmount = rawPrintedTotal !== undefined
      ? round(rawPrintedTotal + discountAmount, 2)
      : rawUnitPrice !== undefined
        ? round(quantity * rawUnitPrice, 2)
        : 0;
    const netAmount = rawPrintedTotal !== undefined
      ? round(rawPrintedTotal, 2)
      : round(grossAmount - discountAmount, 2);
    const requiresAmountReview = isAssistance && (
      (rawUnitPrice === undefined && rawPrintedTotal === undefined) ||
      unitPrice <= 0 ||
      grossAmount <= 0
    );
    const assistanceReason = readColumnText(row, current.columns.reason);
    const invoiceDate = current.invoiceDate;
    const invoiceNumber = current.invoiceNumber || current.deliveryNumber || current.loadNumber;
    const deliveryNumber = current.deliveryNumber || current.loadNumber;

    if (!invoiceDate || !invoiceNumber || !current.customerCode || !current.customerName || !productCode) {
      throw new Error("O romaneio precisa trazer Data Fatura, Entrega/Nota, código e nome do cliente.");
    }
    if (
      quantity <= 0 ||
      (!requiresAmountReview && (unitPrice <= 0 || grossAmount <= 0 || netAmount <= 0)) ||
      discountAmount < 0 ||
      discountAmount > grossAmount + 0.01
    ) {
      throw new Error("Linha " + (rowIndex + 1) + ": quantidade, preço, desconto ou total inválido.");
    }

    const lineNumber = rowIndex + 1;
    lines.push({
      lineKey: [invoiceNumber, deliveryNumber, currentOrderCode, productCode, String(lineNumber)].join("|"),
      orderCode: currentOrderCode,
      customerCode: current.customerCode,
      customerName: current.customerName,
      representativeName: current.representativeName,
      productCode,
      productDescription,
      quantity: round(quantity, 4),
      unitPrice: round(unitPrice, 4),
      sourceUnitPrice: round(unitPrice, 4),
      grossAmount,
      discountAmount: round(discountAmount, 2),
      discountPercent: grossAmount > 0 ? round((discountAmount / grossAmount) * 100, 4) : 0,
      netAmount,
      invoiceNumber,
      deliveryNumber,
      invoiceDate,
      sourcePage: current.sourcePage,
      lineNumber,
      documentType: current.documentType,
      assistanceReason,
      requiresAmountReview,
      zeroValueConfirmed: false,
      amountInferredFromInvoiceTotal: false,
    });
  });

  for (const line of lines) {
    if (line.documentType !== "ASSISTENCIA" || !line.requiresAmountReview) continue;
    const block = blocksByPage.get(line.sourcePage);
    const linesInBlock = lines.filter((candidate) => candidate.sourcePage === line.sourcePage);
    if (!block || block.invoiceNetTotal === undefined || block.invoiceNetTotal <= 0 || linesInBlock.length !== 1) continue;

    line.netAmount = round(block.invoiceNetTotal, 2);
    line.grossAmount = round(line.netAmount + line.discountAmount, 2);
    line.unitPrice = round(line.grossAmount / line.quantity, 4);
    line.sourceUnitPrice = line.unitPrice;
    line.discountPercent = line.grossAmount > 0
      ? round((line.discountAmount / line.grossAmount) * 100, 4)
      : 0;
    line.requiresAmountReview = false;
    line.amountInferredFromInvoiceTotal = true;
  }

  if (lines.length === 0) {
    throw new Error("Não encontrei itens de faturamento. O romaneio precisa conter Carga, Entrega, Data Fatura, Doc.Origem e os cabeçalhos dos itens.");
  }
  if (lines.length > MAX_LINES) {
    throw new Error("O arquivo contém " + lines.length + " linhas de itens. O limite da rotina de faturamento é " + MAX_LINES + " por arquivo; divida o romaneio em lotes.");
  }

  const invoiceNumbers = Array.from(new Set(lines.map((line) => line.invoiceNumber)));
  const documentDate = lines[0].invoiceDate;
  const adjustedUnitPriceCount = lines.filter((line) =>
    Math.abs(line.sourceUnitPrice - line.grossAmount / line.quantity) > 0.0002,
  ).length;

  return {
    documentName: cleanCell(filename) || "romaneio.csv",
    documentDate,
    invoiceCount: invoiceNumbers.length,
    itemCount: lines.length,
    invoiceNumbers,
    totalGross: round(lines.reduce((sum, line) => sum + line.grossAmount, 0), 2),
    totalDiscount: round(lines.reduce((sum, line) => sum + line.discountAmount, 0), 2),
    totalNet: round(lines.reduce((sum, line) => sum + line.netAmount, 0), 2),
    adjustedUnitPriceCount,
    assistanceCount: lines.filter((line) => line.documentType === "ASSISTENCIA").length,
    lines,
  };
}

export function parseBillingImportCsvText(text: string, filename = "romaneio.csv"): ParsedBillingImportFile {
  return parseBillingImportRows(parseDelimitedRows(text), filename);
}

export function parseBillingImportSpreadsheetMlText(text: string, filename = "romaneio.xls"): ParsedBillingImportFile {
  return parseBillingImportRows(parseSpreadsheetMlRows(text), filename);
}

export async function parseBillingImportFile(file: File): Promise<ParsedBillingImportFile> {
  if (file.size > MAX_FILE_BYTES) throw new Error("O arquivo ultrapassa o limite de 10 MB.");
  const extension = cleanCell(file.name).split(".").pop()?.toLowerCase() || "";
  const buffer = await file.arrayBuffer();

  if (extension === "csv") {
    return parseBillingImportCsvText(decodeText(buffer), file.name);
  }
  if (extension === "xls") {
    return parseBillingImportSpreadsheetMlText(decodeText(buffer), file.name);
  }
  throw new Error("Selecione um romaneio CSV ou um Excel .xls exportado pelo Tek-System.");
}
