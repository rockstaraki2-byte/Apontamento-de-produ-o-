import assert from "node:assert/strict";
import test from "node:test";
import { parseBillingImportCsvText } from "../src/utils/billingImportFileParser";

const exampleCsv = [
  "Carga:;3998;Entrega:;70390;Nota:;;Data Fatura:;01/12/2026",
  "R.Social:;683 - KASA COMIGO ESTOFADOS LTDA",
  "Consultor:;883 - KESSE",
  "Doc.Origem:69428",
  "Código;Descrição do Item;Quant;Vlr.Unit.;Vlr.Desc.;Vlr.Total",
  "2459.11;BARRA CHATA REFORÇO 50 CM 2 FUROS - PERFILADA;4000,0000;1,60;0,00;6.400,00",
  "Total:;6.400,00",
  "Carga:;3998;Entrega:;70392;Nota:;;Data Fatura:;01/12/2026",
  "R.Social:;1136 - IDEALLE ESTOFADOS E TRANSPORTE LTDA",
  "Consultor:;883 - KESSE",
  "Doc.Origem:69255",
  "Código;Descrição do Item;Quant;Vlr.Unit.;Vlr.Desc.;Vlr.Total",
  "507;PRESILHA PARA MOLA;5000,0000;0,04;0,00;215,00",
  "1880.1;RODIZIO SILICONE TRANSPARENTE DE 40;1500,0000;0,92;0,00;1.380,00",
].join("\r\n");

test("lê vários romaneios e mapeia pedido, cliente, fatura e itens", () => {
  const parsed = parseBillingImportCsvText(exampleCsv, "Romaneio de exemplo.csv");
  assert.equal(parsed.documentName, "Romaneio de exemplo.csv");
  assert.equal(parsed.documentDate, "2026-12-01");
  assert.equal(parsed.invoiceCount, 2);
  assert.equal(parsed.itemCount, 3);
  assert.deepEqual(parsed.invoiceNumbers, ["70390", "70392"]);
  assert.equal(parsed.lines[0].orderCode, "69428");
  assert.equal(parsed.lines[0].customerCode, "683");
  assert.equal(parsed.lines[0].customerName, "KASA COMIGO ESTOFADOS LTDA");
  assert.equal(parsed.lines[0].productCode, "2459.11");
  assert.equal(parsed.lines[0].quantity, 4000);
  assert.equal(parsed.lines[0].unitPrice, 1.6);
  assert.equal(parsed.lines[0].grossAmount, 6400);
  assert.equal(parsed.lines[0].netAmount, 6400);
});

test("preserva total do romaneio quando o unitário impresso foi arredondado", () => {
  const parsed = parseBillingImportCsvText(exampleCsv);
  const line = parsed.lines.find((entry) => entry.productCode === "507");
  assert.ok(line);
  assert.equal(line.unitPrice, 0.04);
  assert.equal(line.sourceUnitPrice, 0.04);
  assert.equal(line.grossAmount, 215);
  assert.equal(line.netAmount, 215);
  assert.equal(parsed.adjustedUnitPriceCount, 1);
});

test("trata valor total como líquido e calcula desconto", () => {
  const csv = [
    "Carga:;4000;Entrega:;70393;Nota:;;Data Fatura:;01/12/2026",
    "R.Social:;683 - KASA COMIGO ESTOFADOS LTDA",
    "Doc.Origem:69428",
    "Código;Descrição do Item;Quant;Vlr.Unit.;Vlr.Desc.;Vlr.Total",
    "X1;ITEM DE TESTE;100;1,00;10,00;90,00",
  ].join("\n");
  const parsed = parseBillingImportCsvText(csv);
  assert.equal(parsed.lines[0].grossAmount, 100);
  assert.equal(parsed.lines[0].discountAmount, 10);
  assert.equal(parsed.lines[0].netAmount, 90);
  assert.equal(parsed.lines[0].discountPercent, 10);
});

function paddedRow(values: Record<number, string>, size = 70): string {
  const cells = Array.from({ length: size }, () => "");
  for (const [index, value] of Object.entries(values)) cells[Number(index)] = value;
  return cells.join(";");
}

test("lê valores uma coluna antes do cabeçalho e ignora blocos de assistência", () => {
  const shiftedHeader = paddedRow({
    0: "Código",
    7: "Descrição do Item",
    43: "Quant",
    49: "Vlr.Unit.",
    58: "Vlr.Desc.",
    62: "Vlr.Total",
  });
  const assistanceHeader = paddedRow({
    0: "Código",
    7: "Descrição do Item",
    31: "Motivo",
    45: "Quant",
    51: "Vlr.Unit.",
    59: "Vlr.Desc.",
    63: "Vlr.Total",
  });
  const csv = [
    "Carga:;4000;Entrega:;70393;Data Fatura:;01/12/2026",
    "R.Social:;683 - KASA COMIGO ESTOFADOS LTDA",
    "Doc.Origem:69428;Pedido",
    shiftedHeader,
    paddedRow({ 0: "X1", 7: "ITEM DE TESTE", 42: "2,0000", 48: "3,00", 57: "0,00", 61: "6,00" }),
    "Carga:;4000;Entrega:;70394;Data Fatura:;01/12/2026",
    "R.Social:;683 - KASA COMIGO ESTOFADOS LTDA",
    "Doc.Origem:69429;Assistência",
    assistanceHeader,
    paddedRow({ 0: "A1", 7: "ITEM DE ASSISTÊNCIA", 30: "INDEFINIDO", 44: "2,0000" }),
  ].join("\n");

  const parsed = parseBillingImportCsvText(csv);
  assert.equal(parsed.itemCount, 1);
  assert.equal(parsed.lines[0].quantity, 2);
  assert.equal(parsed.lines[0].unitPrice, 3);
  assert.equal(parsed.lines[0].netAmount, 6);
  assert.equal(parsed.ignoredAssistanceCount, 1);
});

test("recusa itens sem documento de origem", () => {
  const csv = [
    "Carga:;4000;Entrega:;70393;Nota:;;Data Fatura:;01/12/2026",
    "R.Social:;683 - KASA COMIGO ESTOFADOS LTDA",
    "Código;Descrição do Item;Quant;Vlr.Unit.;Vlr.Desc.;Vlr.Total",
    "X1;ITEM DE TESTE;100;1,00;0,00;100,00",
  ].join("\n");
  assert.throws(() => parseBillingImportCsvText(csv), /Doc\.Origem/);
});
