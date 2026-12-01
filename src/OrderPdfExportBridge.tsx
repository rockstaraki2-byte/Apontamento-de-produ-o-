import React, { useEffect, useMemo } from "react";
import { auth } from "./firebase";
import { parseOrderImportFile, type OrderImportFileSummary } from "./utils/orderImportFileParser";
import type { useDatabase } from "./useDatabase";
type DatabaseState = ReturnType<typeof useDatabase>;
import type { Order, User } from "./types";
import { findCustomerForOrder } from "./searchUtils";

type PrintFilter = "NAO_IMPRESSOS" | "IMPRESSOS" | "TODOS";
type ImportProgressStage =
  | "idle"
  | "reading"
  | "fileError"
  | "ready"
  | "validating"
  | "validated"
  | "validationError"
  | "importing"
  | "complete"
  | "completeWithWarnings"
  | "importError";

type ExportCommand = {
  pedidoInicial: number | string;
  pedidoFinal: number | string;
  statusImpressao?: string;
  layoutPdf?: string;
  umPedidoPorArquivo?: boolean;
  imprimirFisicamente?: boolean;
};

type AutomationWindow = Window & {
  __imperioPdfAutomation?: {
    version: number;
    getBatch: (command: ExportCommand) => Promise<any>;
    prepareOrder: (orderCode: string) => Promise<any>;
    waitForOrder: (orderCode: string, timeoutMs?: number) => Promise<boolean>;
    markSaved: (orderCode: string) => Promise<void>;
    closePreview: () => void;
  };
};

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sanitizeWindowsName(value: string, fallback: string) {
  const cleaned = (value || "")
    .replace(/[<>:\"/\\|?*\x00-\x1F]/g, "-")
    .replace(/\s+/g, " ")
    .replace(/[. ]+$/g, "")
    .trim();
  return cleaned || fallback;
}

function normalizeRepresentativeName(raw: string) {
  return sanitizeWindowsName(
    (raw || "")
      .replace(/^pedidos\s+/i, "")
      .replace(/\s+-?\s*representante\s*$/i, "")
      .replace(/^representante\s+-?\s*/i, "")
      .trim(),
    "",
  );
}

function comparableOrderNumber(code: string) {
  const digits = String(code || "").replace(/\D/g, "");
  return digits ? Number(digits) : Number.NaN;
}

function normalizePrintFilter(raw?: string): PrintFilter {
  const value = String(raw || "NAO_IMPRESSOS")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/\s+/g, "_");

  if (value.includes("NAO") && value.includes("IMPRESS")) return "NAO_IMPRESSOS";
  if (value.includes("IMPRESS")) return "IMPRESSOS";
  return "TODOS";
}

function shouldExcludeFullyInvoiced(raw?: string) {
  const value = String(raw || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase();

  return value.includes("FATUR") && (value.includes("NAO") || value.includes("SEM"));
}

function isOrderItemFullyInvoiced(order: any) {
  if (order?.status === "FATURADO") return true;
  const total = Number(order?.totalQuantity) || 0;
  const invoiced = Number(order?.invoicedQuantity) || 0;
  return total > 0 && invoiced >= total;
}

function buildSystemFilename(orderCode: string, order: any, customers: any[]) {
  const customer = order ? findCustomerForOrder(order, customers) : null;
  const rawClientName =
    customer?.tradeName?.trim() ||
    customer?.name?.trim() ||
    order?.customerName?.trim() ||
    "";
  const cleanClientName = rawClientName
    .replace(/^\s*[\[\(]?\s*\d+\s*[\]\)]?\s*[-–—]?\s*/, "")
    .trim();

  const title = cleanClientName
    ? `Pedido ${orderCode} - ${cleanClientName}`
    : `Pedido ${orderCode}`;

  return `${sanitizeWindowsName(title, `Pedido ${orderCode}`)}.pdf`;
}

function isStoreCustomer(group: any[], customers: any[]) {
  return group.some((order) => {
    const customer = findCustomerForOrder(order, customers);
    const codes = [
      customer?.teksystemCode,
      customer?.code,
      customer?.id,
      order?.customerCode,
      order?.teksystemCustomerCode,
    ];
    if (codes.some((code) => String(code ?? "").trim() === "856")) return true;
    return /^\s*(?:\[|\()?\s*856(?:\]|\))?\s*(?:[-–—]\s*|\s|$)/.test(String(order?.customerName || ""));
  });
}

function resolveRepresentative(group: any[], users: any[], customers: any[]) {
  if (isStoreCustomer(group, customers)) return "Pedidos LOJA";

  const byName = group.find((order) => order.representativeName)?.representativeName;
  if (byName) return normalizeRepresentativeName(byName);

  const repId = group.find((order) => order.representativeId)?.representativeId;
  const user = repId ? users.find((candidate) => candidate.id === repId) : null;
  return user?.name ? normalizeRepresentativeName(user.name) : "";
}

function resolveRepresentativeFolder(representative: string) {
  const normalized = representative
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

  if (normalized === "loja" || normalized === "pedidos loja" || normalized === "loja imperio" || normalized === "pedidos loja imperio") {
    return "Pedidos LOJA";
  }

  return `Pedidos ${representative}`;
}

function closePrintModal() {
  const sheet = document.getElementById("print-order-sheet");
  const overlay = sheet?.closest(".fixed.inset-0") as HTMLElement | null;
  if (!overlay) return;

  const buttons = Array.from(overlay.querySelectorAll("button")) as HTMLButtonElement[];
  const closeButton =
    buttons.find((button) => button.textContent?.trim() === "Fechar") ||
    buttons.find((button) => button.textContent?.trim() === "✕");
  closeButton?.click();
}

function AutomationController({ currentUser, db }: { currentUser: User; db: DatabaseState }) {

  const groupedOrders = useMemo<Map<string, Order[]>>(() => {
    const groups = new Map<string, Order[]>();
    for (const order of db.orders || []) {
      if (!order?.orderCode) continue;
      const code = String(order.orderCode);
      const group = groups.get(code) || [];
      group.push(order);
      groups.set(code, group);
    }
    return groups;
  }, [db.orders]);

  useEffect(() => {
    const win = window as AutomationWindow;

    win.__imperioPdfAutomation = {
      version: 2,

      async getBatch(command: ExportCommand) {
        const start = Number(command.pedidoInicial);
        const end = Number(command.pedidoFinal);
        if (!Number.isFinite(start) || !Number.isFinite(end)) {
          throw new Error("Faixa de pedidos inválida.");
        }

        const min = Math.min(start, end);
        const max = Math.max(start, end);
        const filter = normalizePrintFilter(command.statusImpressao);
        const excludeFullyInvoiced = shouldExcludeFullyInvoiced(command.statusImpressao);
        const selected: Array<[string, Order[]]> = [];
        groupedOrders.forEach((group, code) => {
          const numeric = comparableOrderNumber(code);
          if (Number.isFinite(numeric) && numeric >= min && numeric <= max) {
            selected.push([code, group]);
          }
        });
        selected.sort((a, b) => comparableOrderNumber(a[0]) - comparableOrderNumber(b[0]));

        const eligible: any[] = [];
        const ignored: any[] = [];

        for (const [code, group] of selected) {
          const isPrinted = group.some((order) => Boolean(order.isPrinted));
          if (filter === "NAO_IMPRESSOS" && isPrinted) {
            ignored.push({ pedido: code, motivo: "Pedido já impresso" });
            continue;
          }
          if (filter === "IMPRESSOS" && !isPrinted) {
            ignored.push({ pedido: code, motivo: "Pedido ainda não impresso" });
            continue;
          }

          const isFullyInvoiced = group.length > 0 && group.every(isOrderItemFullyInvoiced);
          if (excludeFullyInvoiced && isFullyInvoiced) {
            ignored.push({ pedido: code, motivo: "Pedido já faturado" });
            continue;
          }

          const representative = resolveRepresentative(group, db.users || db.allUsers || [], db.customers || []);
          if (!representative) {
            ignored.push({ pedido: code, motivo: "Representante não identificado" });
            continue;
          }

          const activeOrder = group.find((order) => order.status !== "CANCELADO") || group[0];
          eligible.push({
            pedido: code,
            representante: representative,
            pastaRepresentante: resolveRepresentativeFolder(representative),
            arquivo: buildSystemFilename(code, activeOrder, db.customers || []),
          });
        }

        return {
          totalEncontrados: selected.length,
          eligible,
          ignored,
        };
      },

      async prepareOrder(orderCode: string) {
        const code = String(orderCode);
        const group = groupedOrders.get(code);
        if (!group?.length) throw new Error(`Pedido ${code} não encontrado.`);

        const representative = resolveRepresentative(group, db.users || db.allUsers || [], db.customers || []);
        if (!representative) throw new Error(`Representante do pedido ${code} não identificado.`);

        const activeOrder = group.find((order) => order.status !== "CANCELADO") || group[0];
        const fileName = buildSystemFilename(code, activeOrder, db.customers || []);

        closePrintModal();
        window.dispatchEvent(
          new CustomEvent("print-order", {
            detail: {
              isBatch: true,
              orderCodes: [code],
              printSheetSize: "full",
            },
          }),
        );

        return {
          pedido: code,
          representante: representative,
          pastaRepresentante: resolveRepresentativeFolder(representative),
          arquivo: fileName,
        };
      },

      async waitForOrder(orderCode: string, timeoutMs = 10000) {
        const code = String(orderCode);
        const started = Date.now();
        while (Date.now() - started < timeoutMs) {
          const sheet = document.getElementById("print-order-sheet");
          const card = sheet?.querySelector(".full-sheet-order-card");
          if (sheet?.textContent?.includes(`#${code}`) && card) {
            const images = Array.from(card.querySelectorAll("img"));
            if (images.every((img) => (img as HTMLImageElement).complete)) return true;
          }
          await sleep(100);
        }
        throw new Error(`Espelho do pedido ${code} não ficou pronto a tempo.`);
      },

      async markSaved(orderCode: string) {
        const code = String(orderCode);
        const group = groupedOrders.get(code);
        if (!group?.length) throw new Error(`Pedido ${code} não encontrado para atualização.`);

        const now = Date.now();
        const updated = group.map((order) => {
          const currentCount = order.printCount ?? (order.isPrinted ? 1 : 0);
          return {
            ...order,
            isPrinted: true,
            printedAt: now,
            printCount: currentCount + 1,
          };
        });

        await Promise.resolve(db.updateOrders(updated));
      },

      closePreview() {
        closePrintModal();
      },
    };

    window.dispatchEvent(new CustomEvent("imperio-pdf-automation-ready"));

    return () => {
      delete win.__imperioPdfAutomation;
    };
  }, [groupedOrders, db.users, db.allUsers, db.customers, db.updateOrders]);

  return null;
}

function OrderApiImportPanel({ currentUser, db }: { currentUser: User; db: DatabaseState }) {
  const [isOpen, setIsOpen] = React.useState(false);
  const [payloadText, setPayloadText] = React.useState("");
  const [result, setResult] = React.useState<any>(null);
  const [busy, setBusy] = React.useState<"parse" | "validate" | "import" | null>(null);
  const [validatedPayload, setValidatedPayload] = React.useState(false);
  const [fileSummary, setFileSummary] = React.useState<OrderImportFileSummary | null>(null);
  const [progressStage, setProgressStage] = React.useState<ImportProgressStage>("idle");

  const canUse = typeof window !== "undefined" &&
    window.location.pathname === "/pedidos" &&
    currentUser.role === "GERENCIA" &&
    currentUser.tenantId === "imperio" &&
    db.activeTenantId === "imperio";

  if (!canUse) return null;

  const selectImportFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    const file = input.files?.[0];
    if (!file) return;
    setBusy("parse");
    setResult(null);
    setFileSummary(null);
    setPayloadText("");
    setValidatedPayload(false);
    setProgressStage("reading");
    try {
      const parsed = await parseOrderImportFile(file);
      setPayloadText(JSON.stringify(parsed.payload));
      setFileSummary(parsed.summary);
      setProgressStage("ready");
    } catch (error: any) {
      setResult({
        erro: "ARQUIVO_INVALIDO",
        mensagem: error?.message || "Não foi possível ler o arquivo selecionado.",
      });
      setProgressStage("fileError");
    } finally {
      setBusy(null);
      input.value = "";
    }
  };

  const sendPayload = async (validateOnly: boolean) => {
    let payload: unknown;
    try {
      payload = JSON.parse(payloadText);
    } catch {
      setResult({ erro: "JSON_INVALIDO", mensagem: "Confira a sintaxe do JSON e tente novamente." });
      setValidatedPayload(false);
      setProgressStage("fileError");
      return;
    }
    if (!payload || typeof payload !== "object" || !Array.isArray((payload as any).pedidos) || !(payload as any).pedidos.length) {
      setResult({ erro: "PEDIDOS_INVALIDOS", mensagem: "O JSON precisa conter uma lista não vazia em pedidos." });
      setValidatedPayload(false);
      setProgressStage("fileError");
      return;
    }

    setBusy(validateOnly ? "validate" : "import");
    setResult(null);
    setProgressStage(validateOnly ? "validating" : "importing");
    try {
      const token = await auth.currentUser?.getIdToken();
      if (!token) throw new Error("Sessão Firebase indisponível. Entre novamente no ApontaPRO.");
      const response = await fetch(validateOnly ? "/api/pedidos/importar/validar" : "/api/pedidos/importar", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify(payload),
      });
      const body = await response.json();
      setResult(body);
      const passed = response.ok && Number(body?.resumo?.comErro || 0) === 0;
      setValidatedPayload(validateOnly && passed);
      if (validateOnly) {
        setProgressStage(passed ? "validated" : "validationError");
      } else {
        setProgressStage(response.ok
          ? (Number(body?.resumo?.comErro || 0) === 0 ? "complete" : "completeWithWarnings")
          : "importError");
      }
    } catch (error: any) {
      setResult({ erro: "FALHA_NA_IMPORTACAO", mensagem: error?.message || "Não foi possível enviar o lote." });
      setValidatedPayload(false);
      setProgressStage(validateOnly ? "validationError" : "importError");
    } finally {
      setBusy(null);
    }
  };

  const completedProgressSteps = {
    idle: 0,
    reading: 0,
    fileError: 0,
    ready: 1,
    validating: 1,
    validated: 2,
    validationError: 1,
    importing: 2,
    complete: 3,
    completeWithWarnings: 3,
    importError: 2,
  }[progressStage];
  const activeProgressStep = {
    idle: -1,
    reading: 0,
    fileError: 0,
    ready: 1,
    validating: 1,
    validated: 2,
    validationError: 1,
    importing: 2,
    complete: -1,
    completeWithWarnings: -1,
    importError: 2,
  }[progressStage];
  const progressOrderCount = fileSummary?.orderCount;
  const progressMessages: Record<ImportProgressStage, string> = {
    idle: "",
    reading: "Lendo e organizando o arquivo…",
    fileError: "Não foi possível ler os dados. Confira o arquivo e tente novamente.",
    ready: "Dados prontos. Próxima etapa: validação.",
    validating: `Validando ${progressOrderCount ? `${progressOrderCount} pedidos` : "o lote"} no sistema…`,
    validated: "Validação concluída. Confira o resultado antes do lançamento.",
    validationError: "Validação concluída com pendências. Revise os dados e valide novamente.",
    importing: `Lançando ${progressOrderCount ? `${progressOrderCount} pedidos` : "o lote"} no sistema…`,
    complete: "Lançamento concluído.",
    completeWithWarnings: "Lançamento concluído com pendências. Confira o resultado abaixo.",
    importError: "O lançamento não foi concluído. Confira a resposta antes de tentar novamente.",
  };
  const isProgressActive = ["reading", "validating", "importing"].includes(progressStage);
  const isProgressError = ["fileError", "validationError", "importError"].includes(progressStage);

  return (
    <>
      {!isOpen ? (
        <button
          type="button"
          onClick={() => {
            setIsOpen(true);
            setResult(null);
            setValidatedPayload(false);
            setProgressStage(fileSummary ? "ready" : "idle");
          }}
          className="fixed bottom-4 right-4 z-[90] rounded-full bg-indigo-700 px-4 py-2 text-xs font-bold text-white shadow-xl hover:bg-indigo-800"
        >
          Importar pedidos
        </button>
      ) : (
        <div className="fixed inset-0 z-[220] flex items-center justify-center bg-slate-950/55 p-4">
          <section role="dialog" aria-modal="true" aria-label="Importar pedidos" className="flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
            <header className="flex items-center justify-between border-b px-5 py-4">
              <div>
                <h2 className="text-base font-extrabold text-slate-800">Importar pedidos</h2>
                <p className="mt-1 text-xs text-slate-500">Selecione um CSV ou Excel, confira a validação e confirme o lançamento.</p>
              </div>
              <button type="button" onClick={() => setIsOpen(false)} disabled={!!busy} className="rounded-lg px-3 py-2 text-sm font-bold text-slate-500 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50">Fechar</button>
            </header>
            <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-5">
              <div className="rounded-xl border border-indigo-100 bg-indigo-50/70 p-4">
                <label htmlFor="api-order-import-file" className="mb-2 block text-xs font-bold text-slate-700">Arquivo de pedidos</label>
                <input
                  id="api-order-import-file"
                  aria-label="Arquivo CSV ou Excel de pedidos"
                  type="file"
                  accept=".csv,.xlsx,.xls,.xlsm,.xlsb,.ods,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel"
                  onChange={selectImportFile}
                  disabled={!!busy}
                  className="block w-full cursor-pointer rounded-lg border border-slate-300 bg-white text-xs text-slate-700 file:mr-3 file:cursor-pointer file:border-0 file:bg-indigo-700 file:px-4 file:py-2.5 file:text-xs file:font-bold file:text-white hover:file:bg-indigo-800 disabled:opacity-50"
                />
                <p className="mt-2 text-[11px] leading-4 text-slate-500">CSV ou planilha Excel até 10 MB. O arquivo é lido no navegador; os pedidos só são enviados após a validação.</p>
              </div>
              {fileSummary && (
                <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-xs text-emerald-950">
                  <p className="font-bold">{fileSummary.filename}</p>
                  <p className="mt-1">{fileSummary.orderCount} pedidos · {fileSummary.itemCount} itens · {fileSummary.itemObservationCount} observações de item detectadas</p>
                  <p className="mt-2 break-words text-[11px] text-emerald-800">Pedidos: {fileSummary.orderCodes.join(", ")}</p>
                </div>
              )}
              {progressStage !== "idle" && (
                <div className="rounded-xl border border-slate-200 bg-white p-4" aria-live="polite">
                  <div className="mb-2 flex items-center justify-between gap-3 text-xs">
                    <span className={`font-bold ${isProgressError ? "text-rose-700" : "text-slate-700"}`}>
                      Progresso do processamento
                    </span>
                    <span className="shrink-0 font-semibold text-slate-500">
                      {completedProgressSteps}/3 etapas
                    </span>
                  </div>
                  <p role="status" className={`mb-3 text-xs ${isProgressError ? "text-rose-700" : "text-slate-600"}`}>
                    {progressMessages[progressStage]}
                  </p>
                  <div
                    className="relative h-2 overflow-hidden rounded-full bg-slate-100"
                    role="progressbar"
                    aria-label="Progresso da validação e lançamento dos pedidos"
                    aria-valuemin={0}
                    aria-valuemax={3}
                    aria-valuenow={completedProgressSteps}
                    aria-valuetext={progressMessages[progressStage]}
                  >
                    <div
                      className={`h-full rounded-full transition-all duration-500 ${isProgressError ? "bg-rose-500" : "bg-indigo-600"}`}
                      style={{ width: `${(completedProgressSteps / 3) * 100}%` }}
                    />
                    {isProgressActive && (
                      <span
                        aria-hidden="true"
                        className="absolute inset-y-0 w-1/6 animate-pulse rounded-full bg-indigo-300/90"
                        style={{ left: `${(Math.min(activeProgressStep, 2) / 3) * 100}%` }}
                      />
                    )}
                  </div>
                  <div className="mt-3 grid grid-cols-3 gap-2 text-[10px] font-bold">
                    {["Preparação", "Validação", "Lançamento"].map((label, index) => {
                      const done = index < completedProgressSteps;
                      const active = index === activeProgressStep;
                      const color = done
                        ? "text-emerald-700"
                        : active && isProgressError
                          ? "text-rose-700"
                          : active
                            ? "text-indigo-700"
                            : "text-slate-400";
                      return (
                        <span key={label} className={`flex items-center gap-1 ${color}`}>
                          <span aria-hidden="true">{done ? "✓" : index + 1}</span>
                          {label}
                        </span>
                      );
                    })}
                  </div>
                </div>
              )}
              <details className="rounded-xl border border-slate-200 bg-white p-3">
                <summary className="cursor-pointer text-xs font-bold text-slate-600">Entrada JSON avançada</summary>
                <label htmlFor="api-order-import-json" className="mb-2 mt-3 block text-[11px] font-bold text-slate-600">Payload JSON</label>
                <textarea
                  id="api-order-import-json"
                  aria-label="Payload JSON"
                  value={payloadText}
                  onChange={(event) => { setPayloadText(event.target.value); setFileSummary(null); setResult(null); setValidatedPayload(false); setProgressStage("idle"); }}
                  placeholder='{"tenantId":"imperio","pedidos":[...]}'
                  className="min-h-36 w-full rounded-xl border border-slate-300 p-3 font-mono text-xs text-slate-800 outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100"
                />
              </details>
              <div className="flex flex-wrap justify-end gap-2">
                <button type="button" onClick={() => sendPayload(true)} disabled={!!busy || !payloadText.trim()} className="rounded-lg border border-indigo-200 px-4 py-2 text-xs font-bold text-indigo-700 disabled:opacity-50">
                  {busy === "validate" ? "Validando…" : "Validar lote"}
                </button>
                <button type="button" onClick={() => sendPayload(false)} disabled={!!busy || !validatedPayload} className="rounded-lg bg-emerald-700 px-4 py-2 text-xs font-bold text-white disabled:opacity-50">
                  {busy === "import" ? "Lançando…" : "Lançar pedidos validados"}
                </button>
              </div>
              {result && (
                <pre className="max-h-72 overflow-auto rounded-xl bg-slate-950 p-3 text-[11px] leading-5 text-emerald-100">{JSON.stringify(result, null, 2)}</pre>
              )}
            </div>
          </section>
        </div>
      )}
    </>
  );
}

export function OrderPdfExportBridge({ currentUser, db }: { currentUser: User | null; db: DatabaseState }) {
  if (!currentUser) return null;
  return (
    <>
      <AutomationController currentUser={currentUser} db={db} />
      <OrderApiImportPanel currentUser={currentUser} db={db} />
    </>
  );
}
