import { isAllowedOrderImportSession, type OrderImportPayload } from "./orderImportRules.js";
import { processOrderImport } from "./orderImportCore.js";
import { FirestoreOrderImportRepository } from "./orderImportFirestore.js";
import { getBearerToken, requireSession } from "./firebaseAdmin.js";

type OrderImportCaller =
  | { type: "integration" }
  | { type: "firebase"; uid: string };

async function authenticateOrderImportCaller(req: any): Promise<
  | { caller: OrderImportCaller }
  | { status: 401 | 403; error: string }
> {
  const bearerToken = getBearerToken(req);
  if (!bearerToken) return { status: 401, error: "NAO_AUTORIZADO" };

  const expectedToken = process.env.ORDER_IMPORT_API_TOKEN || process.env.INTEGRATION_TOKEN;
  if (expectedToken && bearerToken === expectedToken) {
    return { caller: { type: "integration" } };
  }

  try {
    const claims = await requireSession(req);
    if (!isAllowedOrderImportSession(claims)) {
      return { status: 403, error: "ACESSO_NEGADO" };
    }
    return { caller: { type: "firebase", uid: String(claims.uid) } };
  } catch {
    return { status: 401, error: "NAO_AUTORIZADO" };
  }
}

function normalizePayload(body: any): OrderImportPayload {
  if (Array.isArray(body)) {
    return { origem: "API", tenantId: "imperio", pedidos: body };
  }
  return body && typeof body === "object" ? body : {};
}

export async function handleOrderImportHttp(req: any, res: any, forceDryRun = false) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ sucesso: false, erro: "METHOD_NOT_ALLOWED" });
  }

  const authentication = await authenticateOrderImportCaller(req);
  if ("status" in authentication) {
    return res.status(authentication.status).json({ sucesso: false, erro: authentication.error });
  }
  const caller = authentication.caller;

  const payload = normalizePayload(req.body);
  const pedidos = Array.isArray(payload.pedidos) ? payload.pedidos : [];
  if (pedidos.length === 0) {
    return res.status(400).json({
      sucesso: false,
      erro: "PEDIDO_INVALIDO",
      mensagem: "O payload deve conter pedidos com pelo menos um pedido.",
    });
  }

  if (pedidos.length > 100) {
    return res.status(413).json({
      sucesso: false,
      erro: "LOTE_MUITO_GRANDE",
      mensagem: "O limite inicial é de 100 pedidos por requisição.",
    });
  }

  const urlDryRun = String(req.query?.dryRun || "").toLowerCase() === "true";
  const dryRun = forceDryRun || urlDryRun;
  let tenantId: string;
  if (caller.type === "firebase") {
    const requestedTenantId = String(payload.tenantId || "").trim();
    const headerTenantId = String(req.headers?.["x-tenant-id"] || "").trim();
    if ((requestedTenantId && requestedTenantId !== "imperio") ||
        (headerTenantId && headerTenantId !== "imperio")) {
      return res.status(403).json({ sucesso: false, erro: "TENANT_NAO_AUTORIZADO" });
    }
    // Use the verified session tenant, never a tenant supplied by the caller.
    tenantId = "imperio";
  } else {
    tenantId = String(payload.tenantId || req.headers?.["x-tenant-id"] || "imperio").trim() || "imperio";
  }
  const allowedTenantId = String(process.env.ORDER_IMPORT_ALLOWED_TENANT_ID || "imperio").trim();
  if (tenantId !== allowedTenantId) {
    return res.status(403).json({ sucesso: false, erro: "TENANT_NAO_AUTORIZADO" });
  }
  const origem = String(payload.origem || "API").trim() || "API";
  const solicitadoPor = caller.type === "firebase"
    ? caller.uid
    : String(payload.solicitadoPor || req.headers?.["x-integration-user"] || "api-integration").trim();

  try {
    const repository = new FirestoreOrderImportRepository();
    const result = await processOrderImport(
      repository,
      payload,
      { tenantId, origem, solicitadoPor },
      dryRun,
    );
    return res.status(result.resumo.comErro > 0 ? 207 : 200).json(result);
  } catch (error: any) {
    console.error("[Order Import API]", error);
    return res.status(500).json({
      sucesso: false,
      erro: "ERRO_INTERNO",
      mensagem: error?.message || "Erro interno na importação de pedidos.",
    });
  }
}
