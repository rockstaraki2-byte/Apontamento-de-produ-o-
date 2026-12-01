import assert from "node:assert/strict";
import test from "node:test";
import {
  parseOrderImportCsvText,
  parseOrderImportRows,
  parseOrderImportWorkbook,
} from "../src/utils/orderImportFileParser.ts";

function reportRow(values: Record<number, string>, width = 57): string[] {
  const row = Array.from({ length: width }, () => "");
  for (const [index, value] of Object.entries(values)) row[Number(index)] = value;
  return row;
}

function sampleReportRows(): string[][] {
  return [
    reportRow({ 8: "Assistência Técnica 70000" }),
    reportRow({ 8: "Pedido de Venda 9001" }),
    reportRow({ 0: "Cliente....:", 4: "1954 - Cliente Exemplo Ltda", 33: "Emissão...:", 36: "01/12/2026", 43: "Previsão.:", 45: "04/12/2026" }),
    reportRow({ 0: "Cond.Pag..:", 3: "BOLETO 30/45/60" }),
    reportRow({ 0: "Prazos....:", 3: "30/45/60" }),
    reportRow({ 0: "Consultor..:", 3: "Kesse" }),
    reportRow({ 0: "Item", 7: "Descrição do Item", 28: "Família", 32: "Und", 38: "Quant.", 41: "Vlr.Unit.", 46: "Total Bruto", 52: "Desconto", 56: "Total Liq." }),
    reportRow({ 0: "1200.3", 7: "PÉ TUBO AURORA", 28: "GERENCIAL", 32: "UN", 38: "2", 41: "50,00", 46: "100,00", 52: "15,00", 56: "85,00" }),
    reportRow({ 0: "Obs.:", 4: "C/ CHAPA MAIOR" }),
  ];
}

test("parses the multi-order TekSystem report layout and preserves item observations", () => {
  const payload = parseOrderImportRows(sampleReportRows());
  assert.equal(payload.tenantId, "imperio");
  assert.equal(payload.pedidos?.length, 1);
  const [order] = payload.pedidos || [];
  assert.equal(order.codigoPedido, "9001");
  assert.deepEqual(order.cliente, { codigo: "1954", nome: "Cliente Exemplo Ltda" });
  assert.equal(order.formaPagamento, "BOLETO");
  assert.deepEqual(order.prazos, "30/45/60");
  assert.equal(order.dataLimite, "2026-12-04");
  assert.equal(order.itens?.length, 1);
  assert.equal(order.itens?.[0].codigoOriginal, "1200.3");
  assert.equal(order.itens?.[0].familia, "GERENCIAL");
  assert.equal(order.itens?.[0].quantidade, 2);
  assert.equal(order.itens?.[0].precoUnitario, 50);
  assert.equal(order.itens?.[0].descontoPercentual, 15);
  assert.equal(order.itens?.[0].observacoes, "C/ CHAPA MAIOR");
});

test("fills an item whose amount cells wrap onto a following report row", () => {
  const rows = [
    reportRow({ 8: "Pedido de Venda 9002" }),
    reportRow({ 0: "Cliente....:", 4: "47 - Cliente Exemplo" }),
    reportRow({ 0: "Item", 7: "Descrição do Item", 28: "Família", 32: "Und", 38: "Quant.", 41: "Vlr.Unit.", 46: "Total Bruto", 52: "Desconto", 56: "Total Liq." }),
    reportRow({ 0: "3385.3", 7: "PÉ ZEUS ALTURA ESPECIAL" }),
    reportRow({ 0: "25 CM", 21: "GERENCIAL", 25: "UN", 31: "100", 34: "17,00", 39: "1.700,00", 45: "51,00", 49: "1.649,00" }),
    reportRow({ 8: "Pedido de Venda 9003" }),
    reportRow({ 0: "Cliente....:", 4: "47 - Cliente Exemplo" }),
    reportRow({ 0: "Item", 7: "Descrição do Item", 28: "Família", 32: "Und", 38: "Quant.", 41: "Vlr.Unit.", 46: "Total Bruto", 52: "Desconto", 56: "Total Liq." }),
    reportRow({ 0: "3386.3", 7: "PÉ ZEUS ALTURA SUPERIOR" }),
    reportRow({ 0: "25 CM", 23: "GERENCIAL", 29: "UN", 35: "100", 38: "17,00", 43: "1.700,00", 49: "51,00", 53: "1.649,00" }),
  ];
  const parsed = parseOrderImportRows(rows).pedidos || [];
  const order = parsed[0];
  const item = order?.itens?.[0];
  assert.equal(item?.codigoOriginal, "3385.3");
  assert.equal(item?.familia, "GERENCIAL");
  assert.equal(item?.quantidade, 100);
  assert.equal(item?.precoUnitario, 17);
  assert.equal(item?.descontoPercentual, 3);
  assert.equal(parsed[1].itens?.[0].quantidade, 100);
  assert.equal(parsed[1].itens?.[0].precoUnitario, 17);
});

test("keeps a blank report discount empty when the net total is populated", () => {
  const rows = [
    reportRow({ 8: "Pedido de Venda 9201" }),
    reportRow({ 0: "Item", 7: "Descrição do Item", 28: "Família", 32: "Und", 38: "Quant.", 41: "Vlr.Unit.", 46: "Total Bruto", 52: "Desconto", 56: "Total Liq." }),
    reportRow({ 0: "1200.3", 7: "BASE TUBULAR", 32: "UN", 38: "2", 41: "50,00", 46: "100,00", 56: "100,00" }),
    reportRow({ 8: "Pedido de Venda 9202" }),
    reportRow({ 0: "Item", 7: "Descrição do Item", 28: "Família", 32: "Und", 38: "Quant.", 41: "Vlr.Unit.", 46: "Total Bruto", 52: "Desconto", 56: "Total Liq." }),
    reportRow({ 0: "1201.3", 7: "BASE SUPERIOR" }),
    reportRow({ 25: "UN", 31: "2", 34: "50,00", 39: "100,00", 49: "", 53: "100,00" }),
  ];
  const orders = parseOrderImportRows(rows).pedidos || [];
  assert.equal(orders.length, 2);
  assert.equal(orders[0].itens?.[0].descontoPercentual, 0);
  assert.equal(orders[1].itens?.[0].quantidade, 2);
  assert.equal(orders[1].itens?.[0].precoUnitario, 50);
  assert.equal(orders[1].itens?.[0].descontoPercentual, 0);
});

test("parses a semicolon CSV table with quoted descriptions and Brazilian decimals", () => {
  const csv = [
    "sep=;",
    "Código do Pedido;Código do Cliente;Nome do Cliente;Representante;Forma de Pagamento;Prazos;Data Limite;Código do Item;Descrição do Item;Família;Quantidade;Preço Unitário;Desconto %;Observação do Item",
    '9101;25;"Loja ""Modelo""";Kesse;Boleto;30/60;04/12/2026;1200.3;"Pé tubular; preto";GERENCIAL;2;50,00;5;C/ CHAPA MAIOR',
  ].join("\r\n");
  const order = parseOrderImportCsvText(csv).pedidos?.[0];
  assert.equal(order?.codigoPedido, "9101");
  assert.deepEqual(order?.cliente, { codigo: "25", nome: 'Loja "Modelo"' });
  assert.equal(order?.dataLimite, "2026-12-04");
  assert.equal(order?.itens?.[0].descricao, "Pé tubular; preto");
  assert.equal(order?.itens?.[0].precoUnitario, 50);
  assert.equal(order?.itens?.[0].descontoPercentual, 5);
  assert.equal(order?.itens?.[0].observacoes, "C/ CHAPA MAIOR");
});

test("keeps a free-text order reference inside a table observation", () => {
  const csv = [
    "Pedido;Código do Cliente;Nome do Cliente;Código do Item;Descrição;Família;Quantidade;Preço Unitário;Observação do Item",
    "9104;47;Loja Exemplo;12.3;Base tubular;GERENCIAL;1;50,00;Reposição do Pedido de Venda 9000",
  ].join("\n");
  const order = parseOrderImportCsvText(csv).pedidos?.[0];
  assert.equal(order?.codigoPedido, "9104");
  assert.equal(order?.itens?.[0].observacoes, "Reposição do Pedido de Venda 9000");
});

test("finds a table header below a title and carries merged order codes across item rows", () => {
  const payload = parseOrderImportRows([
    ["Pedidos do dia"],
    ["Pedido", "Código do Cliente", "Nome do Cliente", "Código do Item", "Descrição", "Família", "Quantidade", "Preço Unitário"],
    ["9103", "47", "Loja Exemplo", "1200.3", "Base tubular", "GERENCIAL", "2", "50,00"],
    ["", "", "", "1201.3", "Base superior", "GERENCIAL", "1", "35,00"],
  ]);
  assert.equal(payload.pedidos?.length, 1);
  assert.equal(payload.pedidos?.[0].codigoPedido, "9103");
  assert.equal(payload.pedidos?.[0].itens?.length, 2);
});

test("reads a real XLSX workbook through the same table mapper", async () => {
  const XLSX = await import("xlsx");
  const workbook = XLSX.utils.book_new();
  const sheet = XLSX.utils.aoa_to_sheet([
    ["Pedido", "Código do Cliente", "Nome do Cliente", "Forma de Pagamento", "Prazos", "Data de Entrega", "Código do Item", "Descrição", "Família", "Quantidade", "Preço Unitário", "Observação", "Desconto %"],
    ["9102", "370", "Loja Exemplo", "PIX", "0", new Date(Date.UTC(2026, 11, 6)), "12.3", "Base metálica", "INDEFINIDA", 1000, 12.5, "Sem rebarba", 0.15],
  ]);
  sheet["F2"].z = "m/d/yy";
  sheet["J2"].z = "#,##0";
  sheet["M2"].z = "0%";
  XLSX.utils.book_append_sheet(workbook, sheet, "Pedidos");
  const written = XLSX.write(workbook, { bookType: "xlsx", type: "array" }) as ArrayBuffer | Uint8Array;
  const buffer = written instanceof ArrayBuffer
    ? written
    : written.buffer.slice(written.byteOffset, written.byteOffset + written.byteLength) as ArrayBuffer;
  const payload = await parseOrderImportWorkbook(buffer);
  assert.equal(payload.pedidos?.length, 1);
  assert.equal(payload.pedidos?.[0].codigoPedido, "9102");
  assert.equal(payload.pedidos?.[0].formaPagamento, "PIX");
  assert.equal(payload.pedidos?.[0].dataLimite, "2026-12-06");
  assert.equal(payload.pedidos?.[0].itens?.[0].quantidade, 1000);
  assert.equal(payload.pedidos?.[0].itens?.[0].descontoPercentual, 15);
  assert.equal(payload.pedidos?.[0].itens?.[0].observacoes, "Sem rebarba");
});
