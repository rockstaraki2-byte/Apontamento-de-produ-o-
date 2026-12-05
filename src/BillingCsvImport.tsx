import React, { useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  FileSpreadsheet,
  Loader2,
  RefreshCw,
  Upload,
  X,
} from "lucide-react";
import { auth } from "./firebase";
import { parseBillingImportFile, type BillingImportLine, type ParsedBillingImportFile } from "./utils/billingImportFileParser";
import { useDatabase } from "./useDatabase";
import type { User } from "./types";

type DatabaseState = ReturnType<typeof useDatabase>;
type ImportStage = "idle" | "reading" | "ready" | "validating" | "validated" | "applying" | "complete" | "error";
type LineField = "quantity" | "unitPrice" | "grossAmount" | "discountAmount";

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function formatMoney(value: number): string {
  return new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(value || 0);
}

function formatQuantity(value: number): string {
  return new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 4 }).format(value || 0);
}

function stepState(stage: ImportStage, index: number, errorStep: number): "done" | "active" | "error" | "idle" {
  if (stage === "complete") return "done";
  if (stage === "error") {
    if (index < errorStep) return "done";
    if (index === errorStep) return "error";
    return "idle";
  }
  const activeIndex =
    stage === "reading" ? 0 :
      stage === "ready" || stage === "validating" ? 1 :
        stage === "validated" || stage === "applying" ? 2 : -1;
  if (index < activeIndex) return "done";
  if (index === activeIndex) return "active";
  return "idle";
}

function stageLabel(stage: ImportStage): string {
  if (stage === "reading") return "Lendo o arquivo selecionado.";
  if (stage === "ready") return "Arquivo lido. Revise os dados e confira no sistema.";
  if (stage === "validating") return "Conferindo clientes, pedidos, produtos e histórico.";
  if (stage === "validated") return "Conferência concluída. O lote está pronto para lançamento.";
  if (stage === "applying") return "Gravando os faturamentos no ApontaPRO.";
  if (stage === "complete") return "Faturamento concluído.";
  if (stage === "error") return "A etapa apresentou um erro. Corrija e tente novamente.";
  return "Selecione um romaneio CSV ou Excel .xls do Tek-System.";
}

function buildManifest(
  parsed: ParsedBillingImportFile,
  lines: BillingImportLine[],
  growOrderToEvidence: boolean,
) {
  const invalidIndex = lines.findIndex((line) => {
    const gross = Number(line.grossAmount);
    const discount = Number(line.discountAmount);
    const zeroValueAssistance =
      line.documentType === "ASSISTENCIA" &&
      line.zeroValueConfirmed === true &&
      Number(line.unitPrice) === 0 &&
      gross === 0 &&
      discount === 0;
    const amountStillMissing =
      line.requiresAmountReview &&
      !zeroValueAssistance &&
      Number(line.unitPrice) <= 0 &&
      gross <= 0;
    return !line.orderCode ||
      !line.productCode ||
      !line.customerCode ||
      !line.customerName ||
      !line.invoiceNumber ||
      !line.deliveryNumber ||
      !line.invoiceDate ||
      !Number.isFinite(line.quantity) ||
      line.quantity <= 0 ||
      !Number.isFinite(line.unitPrice) ||
      (line.unitPrice <= 0 && !zeroValueAssistance) ||
      !Number.isFinite(gross) ||
      (gross <= 0 && !zeroValueAssistance) ||
      !Number.isFinite(discount) ||
      discount < 0 ||
      discount > gross + 0.01 ||
      (gross - discount <= 0 && !zeroValueAssistance) ||
      amountStillMissing;
  });
  if (invalidIndex >= 0) {
    const line = lines[invalidIndex];
    if (
      line.documentType === "ASSISTENCIA" &&
      line.requiresAmountReview &&
      !line.zeroValueConfirmed &&
      Number(line.unitPrice) <= 0 &&
      Number(line.grossAmount) <= 0
    ) {
      throw new Error("Assistência da linha " + line.lineNumber + ": informe o valor ou confirme que será lançada sem cobrança.");
    }
    throw new Error("Revise quantidade, preço, desconto e total da linha " + (invalidIndex + 1) + ".");
  }

  return {
    documentName: parsed.documentName,
    documentDate: parsed.documentDate,
    growOrderToEvidence,
    lines: lines.map((line) => {
      const grossAmount = roundMoney(Number(line.grossAmount));
      const discountAmount = roundMoney(Number(line.discountAmount));
      return {
        lineKey: line.lineKey,
        documentType: line.documentType,
        assistanceReason: String(line.assistanceReason || "").trim(),
        zeroValueConfirmed: Boolean(line.zeroValueConfirmed),
        amountInferredFromInvoiceTotal: Boolean(line.amountInferredFromInvoiceTotal),
        orderCode: String(line.orderCode).trim(),
        customerCode: String(line.customerCode).trim(),
        customerName: String(line.customerName).trim(),
        representativeName: String(line.representativeName || "").trim(),
        productCode: String(line.productCode).trim(),
        productDescription: String(line.productDescription || "").trim(),
        quantity: Math.round((Number(line.quantity) + Number.EPSILON) * 10000) / 10000,
        unitPrice: Math.round((Number(line.unitPrice) + Number.EPSILON) * 10000) / 10000,
        grossAmount,
        discountAmount,
        discountPercent: grossAmount > 0 ? Math.round((discountAmount / grossAmount) * 1000000) / 10000 : 0,
        netAmount: roundMoney(grossAmount - discountAmount),
        invoiceNumber: line.invoiceNumber,
        deliveryNumber: line.deliveryNumber,
        invoiceDate: line.invoiceDate,
        sourcePage: line.sourcePage,
        lineNumber: line.lineNumber,
      };
    }),
  };
}

function resultLabel(action: unknown): string {
  const value = String(action || "").toUpperCase();
  if (value === "FATURADO") return "Faturado";
  if (value === "FATURADO_PARCIAL") return "Faturado parcialmente";
  if (value === "IGNORED") return "Ignorado por histórico/saldo";
  if (value === "PENDING") return "Pendente de conferência";
  if (value === "PARTIAL_EVIDENCE_EXCEEDS_BALANCE") return "Quantidade excede o saldo";
  return value || "Sem resultado";
}

export function FaturamentoCsvImport({ db, currentUser, buttonClassName }: { db: DatabaseState; currentUser: User; buttonClassName?: string }) {
  const [isOpen, setIsOpen] = useState(false);
  const [parsed, setParsed] = useState<ParsedBillingImportFile | null>(null);
  const [lines, setLines] = useState<BillingImportLine[]>([]);
  const [inspection, setInspection] = useState<any>(null);
  const [applyResult, setApplyResult] = useState<any>(null);
  const [stage, setStage] = useState<ImportStage>("idle");
  const [busy, setBusy] = useState<"read" | "inspect" | "apply" | null>(null);
  const [error, setError] = useState("");
  const [errorStep, setErrorStep] = useState(1);
  const [growOrderToEvidence, setGrowOrderToEvidence] = useState(false);

  const canUse =
    currentUser.role === "GERENCIA" &&
    currentUser.tenantId === "imperio" &&
    db.activeTenantId === "imperio";
  if (!canUse) return null;

  const updateLine = (lineIndex: number, field: LineField, rawValue: string) => {
    const value = Number(rawValue);
    if (!Number.isFinite(value) || value < 0) return;

    setLines((current) => current.map((line, index) => {
      if (index !== lineIndex) return line;
      const discountRate = line.grossAmount > 0 ? line.discountAmount / line.grossAmount : 0;
      const updated = { ...line };
      if (field === "quantity") {
        const effectiveUnitPrice = line.quantity > 0 ? line.grossAmount / line.quantity : line.unitPrice;
        updated.quantity = value;
        updated.grossAmount = roundMoney(value * effectiveUnitPrice);
        updated.discountAmount = roundMoney(updated.grossAmount * discountRate);
      } else if (field === "unitPrice") {
        updated.unitPrice = value;
        updated.grossAmount = roundMoney(value * line.quantity);
        updated.discountAmount = roundMoney(updated.grossAmount * discountRate);
      } else if (field === "grossAmount") {
        updated.grossAmount = roundMoney(value);
        if (line.unitPrice <= 0 && value > 0 && updated.quantity > 0) {
          updated.unitPrice = Math.round((value / updated.quantity + Number.EPSILON) * 10000) / 10000;
        }
        updated.discountAmount = roundMoney(updated.grossAmount * discountRate);
      } else {
        updated.discountAmount = roundMoney(value);
      }
      if (field !== "quantity") updated.zeroValueConfirmed = false;
      if (updated.unitPrice > 0 && updated.grossAmount > 0) updated.requiresAmountReview = false;
      updated.discountPercent = updated.grossAmount > 0
        ? Math.round((updated.discountAmount / updated.grossAmount) * 1000000) / 10000
        : 0;
      updated.netAmount = roundMoney(updated.grossAmount - updated.discountAmount);
      return updated;
    }));
    setInspection(null);
    setApplyResult(null);
    setError("");
    setStage("ready");
  };

  const setZeroValueConfirmed = (lineIndex: number, confirmed: boolean) => {
    setLines((current) => current.map((line, index) =>
      index === lineIndex ? { ...line, zeroValueConfirmed: confirmed } : line,
    ));
    setInspection(null);
    setApplyResult(null);
    setError("");
    setStage("ready");
  };

  const handleFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    const file = input.files?.[0];
    if (!file) return;

    setBusy("read");
    setStage("reading");
    setError("");
    setInspection(null);
    setApplyResult(null);
    setParsed(null);
    setLines([]);
    setGrowOrderToEvidence(false);
    try {
      const result = await parseBillingImportFile(file);
      setParsed(result);
      setLines(result.lines);
      setStage("ready");
    } catch (cause: any) {
      setError(cause?.message || "Não foi possível ler o arquivo selecionado.");
      setErrorStep(0);
      setStage("error");
    } finally {
      setBusy(null);
      input.value = "";
    }
  };

  const requestAction = async (action: "inspect" | "apply", manifest: ReturnType<typeof buildManifest>) => {
    const token = await auth.currentUser?.getIdToken();
    if (!token) throw new Error("Sessão Firebase indisponível. Entre novamente no ApontaPRO.");
    const response = await fetch("/api/invoice-reconciliation", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: JSON.stringify({ action, manifest }),
    });
    const body = await response.json();
    if (!response.ok) {
      const messages: Record<string, string> = {
        FORBIDDEN: "Esta rotina está disponível somente para a Gerência da empresa Império.",
        NO_VALID_COMMERCIAL_LINES: "O romaneio não possui linhas comerciais válidas.",
        TOO_MANY_LINES: "O arquivo ultrapassou o limite de linhas desta rotina.",
        INVOICE_DATE_REQUIRED: "Informe a data da fatura em todas as linhas.",
        FIREBASE_ADMIN_UNAVAILABLE: "O serviço de faturamento está temporariamente indisponível.",
      };
      throw new Error(messages[String(body?.error || "")] || "A API recusou o lote (" + String(body?.error || response.status) + ").");
    }
    return body;
  };

  const handleInspect = async () => {
    if (!parsed || lines.length === 0 || busy) return;
    setBusy("inspect");
    setStage("validating");
    setError("");
    setApplyResult(null);
    try {
      const manifest = buildManifest(parsed, lines, growOrderToEvidence);
      const result = await requestAction("inspect", manifest);
      setInspection(result);
      setStage("validated");
    } catch (cause: any) {
      setError(cause?.message || "Não foi possível conferir o romaneio no sistema.");
      setErrorStep(1);
      setStage("error");
    } finally {
      setBusy(null);
    }
  };

  const handleApply = async () => {
    if (!parsed || !inspection || lines.length === 0 || busy || applyResult) return;
    setBusy("apply");
    setStage("applying");
    setError("");
    try {
      const manifest = buildManifest(parsed, lines, growOrderToEvidence);
      const result = await requestAction("apply", manifest);
      setApplyResult(result);
      setStage("complete");
    } catch (cause: any) {
      setError(cause?.message || "Não foi possível gravar os faturamentos.");
      setErrorStep(2);
      setStage("error");
    } finally {
      setBusy(null);
    }
  };

  const reset = () => {
    if (busy) return;
    setIsOpen(false);
    setParsed(null);
    setLines([]);
    setInspection(null);
    setApplyResult(null);
    setError("");
    setStage("idle");
    setGrowOrderToEvidence(false);
  };

  const stageTexts = ["Ler arquivo", "Conferir no sistema", "Faturar"];
  const totals = lines.reduce((sum, line) => ({
    gross: sum.gross + Number(line.grossAmount || 0),
    discount: sum.discount + Number(line.discountAmount || 0),
    net: sum.net + Number(line.grossAmount || 0) - Number(line.discountAmount || 0),
  }), { gross: 0, discount: 0, net: 0 });
  const assistanceNeedsReviewCount = lines.filter((line) =>
    line.documentType === "ASSISTENCIA" &&
    line.requiresAmountReview &&
    !line.zeroValueConfirmed &&
    Number(line.unitPrice) <= 0 &&
    Number(line.grossAmount) <= 0,
  ).length;
  const inspectCounts = inspection?.counts || {};
  const resultCounts = applyResult?.counts || {};
  const canApply = Boolean(inspection && !applyResult && !busy && stage === "validated");
  const progressPct =
    stage === "reading" ? 15 :
      stage === "ready" ? 34 :
        stage === "validating" ? 50 :
          stage === "validated" ? 67 :
            stage === "applying" ? 86 :
              stage === "complete" ? 100 : 0;

  return (
    <>
      <button
        type="button"
        onClick={() => setIsOpen(true)}
        className={buttonClassName || "bg-white/10 hover:bg-white/20 border border-white/20 text-white font-bold text-xs py-2.5 px-4 rounded-xl flex items-center gap-2 transition"}
      >
        <Upload size={15} />
        Importar romaneio
      </button>

      {isOpen && (
        <div
          className="fixed inset-0 z-[100] bg-slate-950/65 flex items-center justify-center p-2 md:p-6"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !busy) reset();
          }}
        >
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="billing-import-title"
            className="bg-white w-full max-w-7xl max-h-[95vh] rounded-2xl shadow-2xl flex flex-col overflow-hidden"
          >
            <header className="px-5 md:px-7 py-4 border-b border-slate-200 flex items-start justify-between gap-4">
              <div>
                <h2 id="billing-import-title" className="text-xl font-black text-slate-900">
                  Importar faturamento por romaneio
                </h2>
                <p className="mt-1 text-sm text-slate-600">
                  Selecione um CSV ou Excel .xls do Tek-System, confira os dados e revise os valores antes de lançar.
                </p>
              </div>
              <button
                type="button"
                aria-label="Fechar importação"
                disabled={Boolean(busy)}
                onClick={reset}
                className="p-2 rounded-lg text-slate-500 hover:bg-slate-100 disabled:opacity-40"
              >
                <X size={20} />
              </button>
            </header>

            <div className="px-5 md:px-7 py-4 border-b border-slate-100 space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
                {stageTexts.map((label, index) => {
                  const state = stepState(stage, index, errorStep);
                  const baseClass =
                    state === "done" ? "border-emerald-300 bg-emerald-50 text-emerald-900" :
                      state === "active" ? "border-indigo-300 bg-indigo-50 text-indigo-900" :
                        state === "error" ? "border-rose-300 bg-rose-50 text-rose-900" :
                          "border-slate-200 bg-slate-50 text-slate-500";
                  return (
                    <div key={label} className={"border rounded-xl px-3 py-2 flex items-center gap-2 " + baseClass}>
                      {state === "done"
                        ? <CheckCircle2 size={17} />
                        : state === "active" && busy
                          ? <Loader2 size={17} className="animate-spin" />
                          : state === "error"
                            ? <AlertCircle size={17} />
                            : <span className="w-[17px] text-center text-xs font-black">{index + 1}</span>}
                      <span className="text-xs font-bold">{label}</span>
                    </div>
                  );
                })}
              </div>
              <div className="h-2 rounded-full bg-slate-100 overflow-hidden" aria-label="Progresso do processo">
                <div
                  className={"h-full transition-all duration-500 " + (stage === "error" ? "bg-rose-500" : "bg-indigo-600")}
                  style={{ width: progressPct + "%" }}
                />
              </div>
              <p className="text-sm font-medium text-slate-700" aria-live="polite">{stageLabel(stage)}</p>

              {error && (
                <div className="rounded-lg bg-rose-50 border border-rose-200 px-3 py-2 text-sm text-rose-800 flex gap-2 items-start">
                  <AlertCircle size={17} className="mt-0.5 shrink-0" />
                  <span>{error}</span>
                </div>
              )}

              <div className="flex flex-col sm:flex-row gap-3 sm:items-center sm:justify-between">
                <label className="flex flex-col gap-1.5 text-sm font-semibold text-slate-700">
                  Arquivo de faturamento
                  <input
                    type="file"
                    accept=".csv,.xls,text/csv,application/vnd.ms-excel,application/xml,text/xml"
                    disabled={Boolean(busy) || stage === "complete"}
                    onChange={handleFile}
                    className="block max-w-full text-sm file:mr-3 file:rounded-lg file:border-0 file:bg-indigo-50 file:px-4 file:py-2 file:text-sm file:font-bold file:text-indigo-800 hover:file:bg-indigo-100 disabled:opacity-50"
                  />
                </label>
                {parsed && (
                  <div className="text-sm text-slate-600 flex items-center gap-2">
                    <FileSpreadsheet size={18} className="text-emerald-700" />
                    <span className="font-semibold break-all">{parsed.documentName}</span>
                  </div>
                )}
              </div>
            </div>

            <main className="p-5 md:px-7 overflow-auto space-y-4">
              {parsed && (
                <>
                  <div className="grid grid-cols-2 lg:grid-cols-5 gap-2">
                    <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
                      <div className="text-xs text-slate-500">Faturas</div>
                      <div className="text-lg font-black text-slate-900">{parsed.invoiceCount}</div>
                    </div>
                    <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
                      <div className="text-xs text-slate-500">Itens</div>
                      <div className="text-lg font-black text-slate-900">{parsed.itemCount}</div>
                    </div>
                    <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
                      <div className="text-xs text-slate-500">Bruto</div>
                      <div className="text-base font-black text-slate-900">{formatMoney(totals.gross)}</div>
                    </div>
                    <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
                      <div className="text-xs text-slate-500">Descontos</div>
                      <div className="text-base font-black text-slate-900">{formatMoney(totals.discount)}</div>
                    </div>
                    <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3">
                      <div className="text-xs text-emerald-800">Líquido</div>
                      <div className="text-base font-black text-emerald-950">{formatMoney(totals.net)}</div>
                    </div>
                  </div>

                  <div className="rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-sm text-amber-950">
                    O Vlr. Total do romaneio é tratado como líquido; o desconto é somado para compor o bruto.
                    O Vlr.Unit. original é mantido para conferência de duplicidades. {parsed.adjustedUnitPriceCount > 0
                      ? parsed.adjustedUnitPriceCount + " item(ns) têm unitário arredondado diferente do total; o total do arquivo foi preservado."
                      : ""}
                  </div>

                  {parsed.assistanceCount > 0 && (
                    <div className="rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-sm text-amber-950">
                      {parsed.assistanceCount} linha(s) de assistência foram mantidas no lote.
                      {assistanceNeedsReviewCount > 0
                        ? " " + assistanceNeedsReviewCount + " ainda estão sem valor: informe o preço ou confirme o lançamento sem cobrança."
                        : ""}
                    </div>
                  )}

                  {inspection && (
                    <div className="rounded-xl border border-indigo-200 bg-indigo-50 p-3 text-sm text-indigo-950">
                      Conferência no sistema: {Number(inspectCounts.ordersFound || 0)} registro(s) de pedido,
                      {" "}{Number(inspectCounts.productsFound || 0)} produto(s), {Number(inspectCounts.customersFound || 0)} cliente(s)
                      e {Number(inspectCounts.matchingInvoiceOrDeliveryHistoryRows || 0)} registro(s) de histórico por nota/entrega.
                      Produtos ausentes podem ser criados pela rotina atual de conciliação.
                    </div>
                  )}

                  <label className="flex items-start gap-2 text-sm text-slate-700 rounded-xl border border-slate-200 p-3">
                    <input
                      type="checkbox"
                      checked={growOrderToEvidence}
                      disabled={Boolean(busy) || Boolean(applyResult)}
                      onChange={(event) => {
                        setGrowOrderToEvidence(event.currentTarget.checked);
                        setInspection(null);
                        setApplyResult(null);
                        setStage("ready");
                        setError("");
                      }}
                      className="mt-0.5 accent-indigo-600"
                    />
                    <span>
                      Ajustar o total do pedido quando a quantidade do romaneio superar o saldo disponível.
                      Deixe desmarcado para manter a quantidade cadastrada.
                    </span>
                  </label>

                  <div className="border border-slate-200 rounded-xl overflow-hidden">
                    <div className="overflow-x-auto max-h-[46vh]">
                      <table className="min-w-[1120px] w-full text-left text-xs">
                        <thead className="sticky top-0 bg-slate-100 text-slate-600 z-10">
                          <tr>
                            <th className="px-3 py-2">Pedido / cliente</th>
                            <th className="px-3 py-2">Código / item</th>
                            <th className="px-3 py-2">Quantidade</th>
                            <th className="px-3 py-2">Vlr.Unit.</th>
                            <th className="px-3 py-2">Vlr. bruto</th>
                            <th className="px-3 py-2">Desconto</th>
                            <th className="px-3 py-2">Vlr. líquido</th>
                            <th className="px-3 py-2">Nota / entrega</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {lines.map((line, index) => {
                            const effectivePrice = line.quantity > 0 ? line.grossAmount / line.quantity : 0;
                            const hasRoundedPrice = Math.abs(line.sourceUnitPrice - effectivePrice) > 0.0002;
                            return (
                              <tr key={line.lineKey} className="align-top">
                                <td className="px-3 py-2">
                                  <div className="font-black text-slate-900">{line.orderCode}</div>
                                  <div className="text-slate-600">{line.customerCode} · {line.customerName}</div>
                                </td>
                                <td className="px-3 py-2 max-w-[290px]">
                                  <div className="font-bold text-slate-800">{line.productCode}</div>
                                  <div className="text-slate-600 whitespace-normal">{line.productDescription}</div>
                                  {line.documentType === "ASSISTENCIA" && (
                                    <div className="mt-1 rounded-md bg-amber-100 px-2 py-1 text-[11px] font-bold text-amber-900">
                                      Assistência{line.assistanceReason ? " · Motivo: " + line.assistanceReason : ""}
                                    </div>
                                  )}
                                  {line.amountInferredFromInvoiceTotal && (
                                    <div className="mt-1 text-[11px] text-sky-800">
                                      Valor obtido do total das duplicatas, pois esta fatura tem um único item.
                                    </div>
                                  )}
                                  {line.requiresAmountReview && (
                                    <div className="mt-1 text-[11px] text-amber-800">
                                      O romaneio não informou o valor desta assistência.
                                    </div>
                                  )}
                                  {line.documentType === "ASSISTENCIA" && line.requiresAmountReview && Number(line.unitPrice) === 0 && Number(line.grossAmount) === 0 && (
                                    <label className="mt-1 flex items-start gap-1 text-[11px] text-slate-700">
                                      <input
                                        type="checkbox"
                                        checked={Boolean(line.zeroValueConfirmed)}
                                        disabled={Boolean(applyResult) || Boolean(busy)}
                                        onChange={(event) => setZeroValueConfirmed(index, event.currentTarget.checked)}
                                        className="mt-0.5 accent-amber-600"
                                      />
                                      <span>Confirmo que esta assistência será lançada sem cobrança (R$ 0,00).</span>
                                    </label>
                                  )}
                                  {inspection && (
                                    <div className="text-[11px] mt-1 text-slate-500">
                                      {inspection.products?.some((item: any) =>
                                        String(item.code) === line.productCode || String(item.code) === line.productCode.split(".")[0],
                                      ) ? "Produto localizado" : "Produto ainda não localizado"}
                                    </div>
                                  )}
                                </td>
                                <td className="px-3 py-2">
                                  <input
                                    aria-label={"Quantidade do item " + line.productCode}
                                    type="number"
                                    min="0.0001"
                                    step="0.0001"
                                    value={line.quantity}
                                    disabled={Boolean(applyResult) || Boolean(busy)}
                                    onChange={(event) => updateLine(index, "quantity", event.currentTarget.value)}
                                    className="w-28 rounded-lg border border-slate-300 px-2 py-1.5 text-sm text-slate-900"
                                  />
                                  <div className="text-[11px] text-slate-500 mt-1">{formatQuantity(line.quantity)}</div>
                                </td>
                                <td className="px-3 py-2">
                                  <input
                                    aria-label={"Preço unitário do item " + line.productCode}
                                    type="number"
                                    min={line.documentType === "ASSISTENCIA" ? "0" : "0.0001"}
                                    step="0.0001"
                                    value={line.unitPrice}
                                    disabled={Boolean(applyResult) || Boolean(busy)}
                                    onChange={(event) => updateLine(index, "unitPrice", event.currentTarget.value)}
                                    className="w-28 rounded-lg border border-slate-300 px-2 py-1.5 text-sm text-slate-900"
                                  />
                                  {hasRoundedPrice && (
                                    <div className="text-[11px] text-amber-700 mt-1">
                                      Efetivo: {formatMoney(effectivePrice)}/un
                                    </div>
                                  )}
                                </td>
                                <td className="px-3 py-2">
                                  <input
                                    aria-label={"Valor bruto do item " + line.productCode}
                                    type="number"
                                    min={line.documentType === "ASSISTENCIA" ? "0" : "0.01"}
                                    step="0.01"
                                    value={line.grossAmount}
                                    disabled={Boolean(applyResult) || Boolean(busy)}
                                    onChange={(event) => updateLine(index, "grossAmount", event.currentTarget.value)}
                                    className="w-32 rounded-lg border border-slate-300 px-2 py-1.5 text-sm text-slate-900"
                                  />
                                </td>
                                <td className="px-3 py-2">
                                  <input
                                    aria-label={"Desconto do item " + line.productCode}
                                    type="number"
                                    min="0"
                                    step="0.01"
                                    value={line.discountAmount}
                                    disabled={Boolean(applyResult) || Boolean(busy)}
                                    onChange={(event) => updateLine(index, "discountAmount", event.currentTarget.value)}
                                    className="w-28 rounded-lg border border-slate-300 px-2 py-1.5 text-sm text-slate-900"
                                  />
                                  <div className="text-[11px] text-slate-500 mt-1">
                                    {line.discountPercent.toLocaleString("pt-BR", { maximumFractionDigits: 2 })}%
                                  </div>
                                </td>
                                <td className="px-3 py-2 font-bold text-slate-900">
                                  {formatMoney(line.grossAmount - line.discountAmount)}
                                </td>
                                <td className="px-3 py-2 text-slate-700">
                                  <div>{line.invoiceNumber}</div>
                                  <div className="text-slate-500">{line.deliveryNumber}</div>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  {applyResult && (
                    <div className="rounded-xl border border-emerald-300 bg-emerald-50 p-4">
                      <div className="font-black text-emerald-950">Lançamento processado</div>
                      <div className="text-sm text-emerald-900 mt-1">
                        {Number(resultCounts.linesApplied || 0)} linha(s) faturada(s), {Number(resultCounts.linesIgnored || 0)} ignorada(s),
                        {" "}{Number(resultCounts.linesPending || 0)} pendente(s), valor líquido aplicado de {formatMoney(Number(applyResult.valueAdded || 0))}.
                      </div>
                      {Array.isArray(applyResult.rows) && applyResult.rows.length > 0 && (
                        <details className="mt-3 text-sm text-emerald-950">
                          <summary className="cursor-pointer font-bold">Ver resultado por item</summary>
                          <ul className="mt-2 space-y-1 max-h-40 overflow-auto">
                            {applyResult.rows.slice(0, 50).map((row: any, index: number) => (
                              <li key={String(row.lineKey || index)}>
                                Pedido {row.orderCode || "—"} · produto {row.productCode || "—"}: {resultLabel(row.action)}
                                {Number(row.quantity || 0) > 0 ? " (" + formatQuantity(Number(row.quantity)) + " un.)" : ""}
                                {row.reason ? " — " + String(row.reason) : ""}
                              </li>
                            ))}
                          </ul>
                        </details>
                      )}
                    </div>
                  )}
                </>
              )}
            </main>

            <footer className="px-5 md:px-7 py-4 border-t border-slate-200 bg-slate-50 flex flex-col md:flex-row gap-3 md:items-center md:justify-between">
              <div className="text-sm text-slate-600">
                CSV ou Excel .xls do Tek-System, até 10 MB e 200 itens. Confira os totais antes de confirmar.
              </div>
              <div className="flex flex-wrap justify-end gap-2">
                <button
                  type="button"
                  onClick={handleInspect}
                  disabled={!parsed || !lines.length || Boolean(busy) || Boolean(applyResult)}
                  className="bg-white border border-slate-300 hover:bg-slate-100 text-slate-800 font-bold text-sm px-4 py-2.5 rounded-xl disabled:opacity-50 flex items-center gap-2"
                >
                  {busy === "inspect" ? <Loader2 size={16} className="animate-spin" /> : <RefreshCw size={16} />}
                  Conferir no sistema
                </button>
                <button
                  type="button"
                  onClick={handleApply}
                  disabled={!canApply}
                  className="bg-emerald-700 hover:bg-emerald-800 text-white font-bold text-sm px-4 py-2.5 rounded-xl disabled:opacity-50"
                >
                  {busy === "apply" ? "Faturando..." : "Lançar faturamentos"}
                </button>
                <button
                  type="button"
                  onClick={reset}
                  disabled={Boolean(busy)}
                  className="text-slate-600 hover:text-slate-900 font-bold text-sm px-3 py-2 disabled:opacity-40"
                >
                  Fechar
                </button>
              </div>
            </footer>
          </section>
        </div>
      )}
    </>
  );
}
