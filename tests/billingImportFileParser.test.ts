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

function sparseRow(entries: Array<[number, string]>): string {
  const cells: string[] = [];
  for (const [index, value] of entries) cells[index] = value;
  return cells.join(";");
}

const shiftedRomaneioCsv = [
  sparseRow([[0, "Carga:"], [7, "3995"], [12, "Entrega:"], [16, "70376"], [35, "Data Fatura:"], [42, "01/12/2026"]]),
  sparseRow([[0, "R.Social:"], [7, "1057 - SIMAR RODRIGUES DE FARIA"]]),
  sparseRow([[3, "Doc.Origem:67664"], [11, "Pedido"]]),
  sparseRow([[0, "Código"], [7, "Descrição do Item"], [43, "Quant"], [49, "Vlr.Unit."], [58, "Vlr.Desc."], [62, "Vlr.Total"]]),
  sparseRow([[0, "4809.3"], [7, "RODA GLIDER 55 CM"], [42, "20,0000"], [48, "115,00"], [57, "0,00"], [61, "2.300,00"]]),
  sparseRow([[0, "Total:"], [11, "2.300,00"]]),
  sparseRow([[0, "Carga:"], [7, "3995"], [12, "Entrega:"], [16, "70388"], [37, "Data Fatura:"], [44, "01/12/2026"]]),
  sparseRow([[0, "R.Social:"], [7, "1209 - ART BEL ESTOFADOS LTDA"]]),
  sparseRow([[3, "Doc.Origem:70382"], [11, "Assistência"]]),
  sparseRow([[0, "Código"], [7, "Descrição do Item"], [31, "Motivo"], [45, "Quant"], [51, "Vlr.Unit."], [59, "Vlr.Desc."], [63, "Vlr.Total"]]),
  sparseRow([[0, "4168.3"], [7, "BASE GIRATÓRIA REDONDA"], [30, "INDEFINIDO"], [44, "5,0000"]]),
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

test("lê romaneio deslocado e mantém assistência sem valor para revisão", () => {
  const parsed = parseBillingImportCsvText(shiftedRomaneioCsv, "Faturados 01 dez.csv");
  assert.equal(parsed.itemCount, 2);
  assert.equal(parsed.assistanceCount, 1);
  assert.equal(parsed.lines[0].quantity, 20);
  assert.equal(parsed.lines[0].unitPrice, 115);
  assert.equal(parsed.lines[0].grossAmount, 2300);
  assert.equal(parsed.lines[1].documentType, "ASSISTENCIA");
  assert.equal(parsed.lines[1].assistanceReason, "INDEFINIDO");
  assert.equal(parsed.lines[1].quantity, 5);
  assert.equal(parsed.lines[1].unitPrice, 0);
  assert.equal(parsed.lines[1].grossAmount, 0);
  assert.equal(parsed.lines[1].requiresAmountReview, true);
  assert.equal(parsed.totalNet, 2300);
});

test("usa o total das duplicatas para preencher o valor quando a assistência tem um único item", () => {
  const csv = shiftedRomaneioCsv + "\r\n" + sparseRow([[0, "Total Duplicatas:"], [10, "1.540,00"]]);
  const parsed = parseBillingImportCsvText(csv);
  const assistance = parsed.lines[1];
  assert.equal(assistance.documentType, "ASSISTENCIA");
  assert.equal(assistance.unitPrice, 308);
  assert.equal(assistance.grossAmount, 1540);
  assert.equal(assistance.netAmount, 1540);
  assert.equal(assistance.requiresAmountReview, false);
  assert.equal(assistance.amountInferredFromInvoiceTotal, true);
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
