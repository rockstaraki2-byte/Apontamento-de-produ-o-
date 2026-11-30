import crypto from "node:crypto";
import type { Express } from "express";
import { handleOrderImportHttp } from "../api/_lib/orderImportHttp.js";
import { getFirebaseAdmin } from "../api/_lib/firebaseAdmin.js";

const ROUTE_PATH = "/api/order-import-temp-20261130-17c322dcad7a";
const TOKEN_HASH = "17c322dcad7a4520632e61f0ad4663e74aeaefdf7d7cd9f506b1f7121d90ce42";
const ALLOWED_ORDER_CODES = new Set<string>([
  "70267", "70268", "70269", "70287", "70290", "70295", "70296", "70297",
  "70298", "70299", "70300", "70301", "70302", "70303", "70304"
]);
const ALLOWED_PRODUCTS: Record<string, { name: string; unit: string; type: "PRODUTO" | "PECA" }> = {
  "2063.3": { name: "PE CARRIERI LATERAL", unit: "UN", type: "PECA" },
  "9": { name: "SUPORTE QUADRADO", unit: "UN", type: "PECA" },
  "5839": { name: "CHAPA DE 2,5MM X 25MM X 36MM C/ FURO DE 10MM", unit: "UN", type: "PECA" },
  "1630": { name: "GIRATORIO ESFERA 195X195X2,5", unit: "UN", type: "PECA" },
  "4469.14": { name: "GABINETE P/ CHURRASQUEIRA C/ ESPETO E GRELHA E 1 GAVETA", unit: "UN", type: "PRODUTO" },
  "5736.14": { name: "GABINETE CHOPEIRA COM FECHAMENTO FRONTAL", unit: "UN", type: "PRODUTO" },
  "5069": { name: "CHAPA 10 FUROS - ESPESSURA 0.7MM", unit: "UN", type: "PECA" },
  "5841.8": { name: "BASE MENOR - PLANEJADOS BATISTA", unit: "UN", type: "PECA" },
  "5843.8": { name: "BASE MAIOR - PLANEJADOS BATISTA", unit: "UN", type: "PECA" },
  "5844.8": { name: "ENCAIXE DAS BASES - PLANEJADOS BATISTA", unit: "UN", type: "PECA" },
  "5007": { name: "ENCAIXE L MACHO - MODELO RG MIRAÍ", unit: "UN", type: "PECA" },
  "15": { name: "ENCAIXE L FÊMEA", unit: "UN", type: "PECA" },
  "2517.11": { name: "BARRA CHATA REFORÇO 53 CM 2 FUROS - PERFILADA", unit: "UN", type: "PECA" },
  "3074.1": { name: "PINÇA PARA POLTRONA", unit: "UN", type: "PECA" },
  "2.1": { name: "RODIZIO SILICONE DE 50 TRANSPARENTE", unit: "UN", type: "PECA" },
  "2739.1": { name: "PAR DE CONECTOR ESCARIADO 1,5MM", unit: "PAR", type: "PECA" },
  "3585.11": { name: "PAR MECANISMO SOFÁ BAÚ", unit: "UN", type: "PECA" },
  "1.1": { name: "RODIZIO DE SILICONE DE 40 1,5 TRANSPARENTE", unit: "UN", type: "PECA" },
  "2459.11": { name: "BARRA CHATA REFORÇO 50 CM 2 FUROS - PERFILADA", unit: "UN", type: "PECA" }
};

function normalizeName(value: unknown): string {
  return String(value ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9]+/g, " ").trim().replace(/\s+/g, " ").toUpperCase();
}
function skuBase(value: unknown): string {
  return String(value ?? "").trim().split(".")[0].trim();
}
function bearer(req: any): string {
  const parts = String(req.headers?.authorization || "").trim().split(/\s+/);
  return parts.length >= 2 && parts[0].toLowerCase() === "bearer" ? parts.slice(1).join(" ").trim() : "";
}
function validToken(req: any): boolean {
  const supplied = bearer(req);
  if (!supplied) return false;
  const actual = crypto.createHash("sha256").update(supplied).digest();
  const expected = Buffer.from(TOKEN_HASH, "hex");
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

async function ensureProducts(req: any, res: any) {
  const incoming = Array.isArray(req.body?.produtos) ? req.body.produtos : [];
  if (incoming.length === 0 || incoming.length > 30) {
    return res.status(400).json({ sucesso: false, erro: "LISTA_DE_PRODUTOS_INVALIDA" });
  }
  const products: Array<{ code: string; name: string; unit: string; type: "PRODUTO" | "PECA" }> = [];
  const seen = new Set<string>();
  for (const item of incoming) {
    const code = String(item?.codigoOriginal ?? "").trim();
    const allowed = ALLOWED_PRODUCTS[code];
    if (!allowed || seen.has(code) || normalizeName(item?.descricao) !== normalizeName(allowed.name)) {
      return res.status(403).json({ sucesso: false, erro: "PRODUTO_NAO_AUTORIZADO", codigo: code });
    }
    seen.add(code);
    products.push({ code, ...allowed });
  }

  const db = getFirebaseAdmin().db;
  const snapshot = await db.collection("items").where("tenantId", "==", "imperio").get();
  const existing = snapshot.docs.map((doc: any) => ({ ...doc.data(), documentId: doc.id }));
  const plans: Array<{ code: string; targetCode?: string; item?: any; status: string }> = [];
  const plannedByTargetCode = new Map<string, string>();

  for (const product of products) {
    const exact = existing.filter((item: any) => String(item.code ?? "").trim() === product.code);
    if (exact.length > 1) {
      return res.status(409).json({ sucesso: false, erro: "SKU_EXATO_AMBIGUO", codigo: product.code });
    }
    if (exact.length === 1) {
      plans.push({ code: product.code, item: exact[0], status: "JA_CADASTRADO" });
      continue;
    }

    const base = skuBase(product.code);
    const baseMatches = existing.filter((item: any) => skuBase(item.code) === base);
    if (baseMatches.length === 1) {
      plans.push({ code: product.code, item: baseMatches[0], status: "JA_CADASTRADO_BASE" });
      continue;
    }

    const exactNameMatches = existing.filter((item: any) => normalizeName(item.name) === normalizeName(product.name));
    if (baseMatches.length === 0 && exactNameMatches.length === 1) {
      plans.push({ code: product.code, item: exactNameMatches[0], status: "JA_CADASTRADO_DESCRICAO" });
      continue;
    }

    const targetCode = baseMatches.length > 1 ? product.code : base;
    const priorCode = plannedByTargetCode.get(targetCode);
    if (priorCode && priorCode !== product.code) {
      const priorProduct = ALLOWED_PRODUCTS[priorCode];
      if (normalizeName(priorProduct?.name) !== normalizeName(product.name)) {
        return res.status(409).json({ sucesso: false, erro: "CODIGO_BASE_COM_DESCRICOES_DIVERGENTES", codigo: targetCode });
      }
      plans.push({ code: product.code, targetCode, status: "JA_PREVISTO_NO_LOTE" });
      continue;
    }
    plannedByTargetCode.set(targetCode, product.code);
    plans.push({ code: product.code, targetCode, item: product, status: "NOVO" });
  }

  const ids = new Set(snapshot.docs.map((doc: any) => doc.id));
  let nextId = Date.now();
  const results = [];
  for (const plan of plans) {
    if (plan.status !== "NOVO") {
      results.push({ codigoOriginal: plan.code, status: plan.status, itemId: plan.item?.id });
      continue;
    }
    const product = plan.item;
    while (ids.has(String(nextId))) nextId += 1;
    const id = nextId++;
    ids.add(String(id));
    const record = {
      id,
      code: plan.targetCode,
      name: product.name,
      notes: "",
      unit: product.unit,
      type: product.type,
      tenantId: "imperio"
    };
    await db.collection("items").doc(String(id)).create(record);
    existing.push({ ...record, documentId: String(id) });
    results.push({ codigoOriginal: plan.code, status: "CADASTRADO", itemId: id, codigo: plan.targetCode });
  }
  return res.status(200).json({ sucesso: true, cadastrados: results.filter((item: any) => item.status === "CADASTRADO").length, resultados: results });
}

export function registerTempOrderImportRoute(app: Express) {
  app.all(ROUTE_PATH, async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      return res.status(405).json({ sucesso: false, erro: "METHOD_NOT_ALLOWED" });
    }
    if (!validToken(req)) return res.status(401).json({ sucesso: false, erro: "NAO_AUTORIZADO" });

    const action = String(req.body?.action || "validate");
    if (action === "registerProducts") return ensureProducts(req, res);
    if (action !== "validate" && action !== "import") {
      return res.status(400).json({ sucesso: false, erro: "ACAO_INVALIDA" });
    }

    let payload: any = req.body?.payload;
    if (typeof payload === "string") {
      try { payload = JSON.parse(payload); }
      catch { return res.status(400).json({ sucesso: false, erro: "PAYLOAD_JSON_INVALIDO" }); }
    }
    const pedidos = Array.isArray(payload?.pedidos) ? payload.pedidos : [];
    const orderCodes = pedidos.map((order: any) => String(order?.codigoPedido ?? "").trim());
    if (orderCodes.length === 0 || orderCodes.some((code: string) => !ALLOWED_ORDER_CODES.has(code))) {
      return res.status(403).json({ sucesso: false, erro: "PEDIDOS_NAO_AUTORIZADOS" });
    }
    if (new Set(orderCodes).size !== orderCodes.length) {
      return res.status(400).json({ sucesso: false, erro: "CODIGO_PEDIDO_DUPLICADO_NO_LOTE" });
    }

    payload.tenantId = "imperio";
    payload.origem = "PDF_PEDIDO_VENDA";
    payload.solicitadoPor = "Raul Soares";
    const temporaryApiToken = bearer(req);
    const previousApiToken = process.env.ORDER_IMPORT_API_TOKEN;
    process.env.ORDER_IMPORT_API_TOKEN = temporaryApiToken;
    req.headers.authorization = "Bearer " + temporaryApiToken;
    req.body = payload;
    req.query = { ...(req.query || {}), dryRun: action === "validate" ? "true" : "false" };
    try {
      return await handleOrderImportHttp(req, res, false);
    } finally {
      if (previousApiToken === undefined) delete process.env.ORDER_IMPORT_API_TOKEN;
      else process.env.ORDER_IMPORT_API_TOKEN = previousApiToken;
    }
  });
}
