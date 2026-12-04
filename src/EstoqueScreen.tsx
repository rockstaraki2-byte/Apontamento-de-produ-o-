Warning: truncated output (original token count: 44748)
Total output lines: 3555

import React, { useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useDatabase } from "./useDatabase";
import {
  Layers,
  Search,
  Pencil,
  ChevronDown,
  ChevronUp,
  History,
  X,
  Plus,
  Boxes,
  Check,
  Printer,
  Download,
  FileText,
  FileSpreadsheet,
  Upload,
  MapPin,
} from "lucide-react";
import { StockEntry, isSubTabAllowed } from "./types";
import {
  ScreenLayout,
  ScreenHeader,
  ScrollContainer,
  SectionBlock,
} from "./components/Layout";
import { EMPLOYEE_SIZES } from "./data/employeeSizes";
import html2canvas from "html2canvas-pro";
import { jsPDF } from "jspdf";
import { RelatorioEpiPrintSheet, DistributionRecord, EmployeeReportData } from "./RelatorioEpiPrintSheet";
import { resolveCompanyInfo } from "./utils/companyUtils";
import { getDistributionTiming } from "./ppeMetrics";
import autoTable from "jspdf-autotable";
import {
  buildStockCountImportPlan,
  escapeCsvCell,
  parseStockInventoryCsv,
  type StockCountImportPlan,
} from "./utils/stockInventoryCsv";
import { compareSafeLocaleText } from "./utils/safeLocaleCompare";
import { getItemUnit } from "./utils/unitUtils";
import { getUnaddressedQuantity } from "./utils/stockLedger";
import { StockAddressingTab } from "./StockAddressingTab";
import {
  exceedsPlanningReservation,
  getAvailableQuantityAfterAllReservations,
  getPlanningReservedQuantity,
  planningReservationWarning,
} from "./stockAvailability";

export function EstoqueScreen({
  db,
  currentUser,
}: {
  db: ReturnType<typeof useDatabase>;
  currentUser: import("./types").User;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const isImperio = db.activeTenantId === "imperio";
  const [epiHistoryLimit, setEpiHistoryLimit] = useState(50);
  const [uniformHistoryLimit, setUniformHistoryLimit] = useState(50);
  const epiHistory = React.useMemo(() => [...db.epiDistributions].sort((a, b) => b.date - a.date), [db.epiDistributions]);
  const uniformHistory = React.useMemo(() => [...db.uniformDistributions].sort((a, b) => b.date - a.date), [db.uniformDistributions]);
  const itemsById = React.useMemo(() => new Map(db.items.map((item) => [item.id, item])), [db.items]);
  const stockLocationsById = React.useMemo(() => new Map(db.stockLocations.map((location) => [location.id, location] as const)), [db.stockLocations]);
  const getStockAddressSummary = (entries: typeof db.stocks) => {
    const addressed = new Map<string, { id: string; label: string; quantity: number }>();
    let unknownAddressQuantity = 0;
    let unaddressedQuantity = 0;
    entries.forEach((entry) => {
      unaddressedQuantity += getUnaddressedQuantity(entry);
      Object.entries(entry.locationBalances || {}).forEach(([locationId, rawQuantity]) => {
        const quantity = Number(rawQuantity) || 0;
        if (quantity <= 0) return;
        const location = stockLocationsById.get(locationId);
        if (!location) {
          unknownAddressQuantity += quantity;
          return;
        }
        const current = addressed.get(locationId);
        const label = `${location.warehouse} / Rua ${location.aisle} / Prat. ${location.shelf} / Pos. ${location.position}`;
        addressed.set(locationId, { id: locationId, label, quantity: (current?.quantity || 0) + quantity });
      });
    });
    return {
      positions: [...addressed.values()].sort((a, b) => a.label.localeCompare(b.label, "pt-BR")),
      unknownAddressQuantity,
      unaddressedQuantity,
    };
  };
  const epiStocksByItem = React.useMemo(() => {
    const result = new Map<number, typeof db.stocks>();
    if (isImperio) db.stocks.forEach((stock) => {
      const entries = result.get(stock.itemId) || [];
      entries.push(stock);
      result.set(stock.itemId, entries);
    });
    return result;
  }, [isImperio, db.stocks]);
  const [activeTab, setActiveTab] = useState<
    "PRODUTOS" | "ENDERECAMENTO" | "EPIS" | "COLABORADORES" | "UNIFORMES" | "RELATORIOS"
  >("PRODUTOS");
  React.useEffect(() => {
    if (location.state?.initialTab === "EPIS" || location.state?.initialTab === "UNIFORMES") {
      setActiveTab(location.state.initialTab);
    }
  }, [location.state]);
  const [searchTerm, setSearchTerm] = useState("");
  const [debouncedSearchTerm, setDebouncedSearchTerm] = useState("");
  const [sortBy, setSortBy] = useState<
    "RECENT_ENTRY" | "OLD_ENTRY" | "NAME_ASC" | "NAME_DESC" | "QTY_DESC"
  >("RECENT_ENTRY");
  const [limitTo20, setLimitTo20] = useState(true);
  const [stockCategoryFilter, setStockCategoryFilter] = useState<"TODOS" | "MATERIA_PRIMA" | "SEM_CLASSIFICACAO">("TODOS");

  // Relatórios States
  const [relatorioStartDate, setRelatorioStartDate] = useState("");
  const [relatorioEndDate, setRelatorioEndDate] = useState("");
  const [relatorioEmployeeName, setRelatorioEmployeeName] = useState("");
  const [isGeneratingRelatorio, setIsGeneratingRelatorio] = useState(false);
  const [isDirectPrintingRelatorio, setIsDirectPrintingRelatorio] = useState(false);
  const relatorioPrintRef = React.useRef<HTMLDivElement>(null);
  const [relatorioRecords, setRelatorioRecords] = useState<EmployeeReportData[]>([]);

  const companyInfo = resolveCompanyInfo(db.activeTenant, db.systemSettings, db.tenants);
  const logoUrl = companyInfo.logoUrl || "/icon.png";
  const companyName = companyInfo.companyName;

  const prepareRelatorioData = (): EmployeeReportData[] | null => {
    if (!relatorioStartDate || !relatorioEndDate) {
      alert("Preencha a data inicial e final.");
      return null;
    }

    const startTs = new Date(relatorioStartDate + "T00:00:00").getTime();
    const endTs = new Date(relatorioEndDate + "T23:59:59").getTime();

    if (startTs > endTs) {
      alert("A data inicial não pode ser posterior à data final.");
      return null;
    }

    const matchedReports: EmployeeReportData[] = [];

    // Se nenhum colaborador for selecionado, processa todos que tiveram movimentação
    const employeesToProcess = relatorioEmployeeName.trim()
      ? [db.employees.find((e) => e.name.toLowerCase() === relatorioEmployeeName.toLowerCase().trim()) || { id: "hardcoded", name: relatorioEmployeeName.trim(), sectorId: 0, isActive: true }]
      : [
          ...db.employees,
        ];

    let employeeIdsToProcess = new Set<string>();
    
    if (relatorioEmployeeName.trim()) {
      employeeIdsToProcess.add(employeesToProcess[0].id);
    } else {
      db.epiDistributions.filter(d => d.date >= startTs && d.date <= endTs).forEach(d => employeeIdsToProcess.add(d.employeeId));
      db.uniformDistributions.filter(d => d.date >= startTs && d.date <= endTs).forEach(d => employeeIdsToProcess.add(d.employeeId));
    }

    if (employeeIdsToProcess.size === 0) {
      alert("Nenhuma distribuição de EPI ou Uniforme encontrada para este período.");
      return null;
    }

    for (const empId of Array.from(employeeIdsToProcess)) {
      const records: DistributionRecord[] = [];
      const isHardcoded = empId === "hardcoded";
      const empName = isHardcoded
        ? relatorioEmployeeName.trim()
        : (db.employees.find(
            (e) =>
              String(e.id).trim() === String(empId).trim() ||
              e.name.toLowerCase() === String(empId).trim().toLowerCase()
          )?.name || empId);

      const empEpis = db.epiDistributions.filter(d => d.employeeId === empId && d.date >= startTs && d.date <= endTs);
      empEpis.forEach(d => {
        const item = db.items.find(i => i.id === d.itemId);
        if (item) {
          const caMatch = item.name.match(/c\.?a\.?\s*[:\-]?\s*(\d+)/i);
          records.push({
            type: "EPI",
            itemCode: item.code,
            itemName: item.name,
            caNumber: caMatch ? caMatch[1] : "",
            quantity: d.quantity,
            date: d.date,
            ...getDistributionTiming("EPI", d, db.epiDistributions, db.uniformDistributions),
          });
        }
      });

      const empUnis = db.uniformDistributions.filter(d => d.employeeId === empId && d.date >= startTs && d.date <= endTs);
      empUnis.forEach(d => {
        const uni = db.uniforms.find(u => u.id === d.uniformId);
        if (uni) {
          const caMatch = uni.name.match(/c\.?a\.?\s*[:\-]?\s*(\d+)/i);
          records.push({
            type: "UNIFORME",
            itemCode: "-",
            itemName: uni.name,
            size: uni.size,
            caNumber: caMatch ? caMatch[1] : "",
            quantity: d.quantity,
            date: d.date,
            ...getDistributionTiming("UNIFORME", d, db.epiDistributions, db.uniformDistributions),
          });
        }
      });

      if (records.length > 0) {
        records.sort((a, b) => b.date - a.date);
        matchedReports.push({
          employeeName: empName,
          records
        });
      }
    }

    if (matchedReports.length === 0) {
      alert("Nenhum registro de entrega encontrado para o colaborador no período selecionado.");
      return null;
    }

    return matchedReports;
  };

  const handleGeneratePdf = async () => {
    const matchedReports = prepareRelatorioData();
    if (!matchedReports) return;

    setRelatorioRecords(matchedReports);
    setIsGeneratingRelatorio(true);

    try {
      await new Promise(r => setTimeout(r, 600));
      if (relatorioPrintRef.current) {
        const element = relatorioPrintRef.current;
        const pages = element.querySelectorAll(".print-page");
        
        if (pages.length === 0) {
          throw new Error("Nenhuma página foi gerada para impressão.");
        }

        const pdf = new jsPDF("p", "mm", "a4");

        for (let i = 0; i < pages.length; i++) {
          const pageEl = pages[i] as HTMLElement;
          const canvas = await html2canvas(pageEl, { scale: 2, useCORS: true, backgroundColor: "#ffffff", windowWidth: 794, windowHeight: 1122, x: 0, y: 0, width: 794, height: 1122 });
          const imgData = canvas.toDataURL("image/jpeg", 1.0);
          
          if (i > 0) {
            pdf.addPage([210, 297], "p");
          }

          pdf.addImage(imgData, "JPEG", 0, 0, 210, 297);
        }

        const filename = relatorioEmployeeName.trim() 
          ? `Relatorio_EPI_${relatorioEmployeeName.trim().replace(/\s+/g, '_')}_${relatorioStartDate}.pdf`
          : `Relatorio_EPI_Geral_${relatorioStartDate}.pdf`;
          
        pdf.save(filename);
      }
    } catch (e: any) {
      alert("Erro ao gerar PDF: " + (e.message || ""));
    } finally {
      setIsGeneratingRelatorio(false);
    }
  };

  const handleDirectPrintRelatorio = async () => {
    const matchedReports = prepareRelatorioData();
    if (!matchedReports) return;

    setRelatorioRecords(matchedReports);
    setIsDirectPrintingRelatorio(true);

    try {
      // Allow state update to propagate and DOM to render the printable sheet
      await new Promise((resolve) => setTimeout(resolve, 400));

      const targetId = "relatorio-epi-print-container";
      const targetEl = document.getElementById(targetId);
      if (!targetEl) {
        throw new Error("Elemento de impressão do comprovante não foi encontrado no DOM.");
      }

      const docTitle = relatorioEmployeeName.trim()
        ? `Recibo_EPI_${relatorioEmployeeName.trim().replace(/\s+/g, '_')}_${relatorioStartDate}`
        : `Recibo_EPI_Geral_${relatorioStartDate}`;

      const { printElementById } = await import("./printUtils");
      printElementById(targetId, docTitle, true);
    } catch (err: any) {
      console.error("[Print Relatório EPI] erro:", err);
      alert(`Erro na impressão direta: ${err.message || err}`);
    } finally {
      setIsDirectPrintingRelatorio(false);
    }
  };

  React.useEffect(() => {
    const handler = setTimeout(() => {
      setDebouncedSearchTerm(searchTerm);
    }, 300);
    return () => clearTimeout(handler);
  }, [searchTerm]);

  const [isFormVisible, setIsFormVisible] = useState(false);
  const [itemId, setItemId] = useState<number | "">("");
  const [color, setColor] = useState("");
  const [size, setSize] = useState("");
  const [variation, setVariation] = useState("");
  const [quantity, setQuantity] = useState<number | "">("");
  const [produtoBusca, setProdutoBusca] = useState("");
  const [stage, setStage] = useState<"INTERMEDIARIO" | "ACABADO">("ACABADO");
  const [editingStockId, setEditingStockId] = useState<string | null>(null);
  const [selectedStockHistory, setSelectedStockHistory] =
    useState<StockEntry | null>(null);
  const [showConfirmModal, setShowConfirmModal] = useState(false);
  const [isStockImportModalOpen, setIsStockImportModalOpen] = useState(false);
  const [stockImportPlan, setStockImportPlan] = useState<StockCountImportPlan | null>(null);
  const [stockImportFileName, setStockImportFileName] = useState("");
  const [stockImportError, setStockImportError] = useState("");
  const [isApplyingStockImport, setIsApplyingStockImport] = useState(false);

  // States for EPI Manual Registration and Excel Import
  const [newEpiCode, setNewEpiCode] = useState("");
  const [newEpiName, setNewEpiName] = useState("");
  const [newEpiQty, setNewEpiQty] = useState<number | "">("");
  const [newEpiPrice, setNewEpiPrice] = useState<number | "">("");
  const [newEpiPoints, setNewEpiPoints] = useState<number | "">("");
  const [newEpiMinStock, setNewEpiMinStock] = useState<number | "">("");
  const [newEpiReplacementDays, setNewEpiReplacementDays] = useState<number | "">("");
  const [isEpiFormVisible, setIsEpiFormVisible] = useState(false);
  const [isEpiDistVisible, setIsEpiDistVisible] = useState(false);

  const [epiDistEmployeeName, setEpiDistEmployeeName] = useState("");
  const [epiDistEpiSearch, setEpiDistEpiSearch] = useState("");

  const [isEpiExcelModalOpen, setIsEpiExcelModalOpen] = useState(false);
  const [epiExcelData, setEpiExcelData] = useState("");
  const [epiExcelImportProgress, setEpiExcelImportProgress] = useState(0);
  const [epiExcelImportResult, setEpiExcelImportResult] = useState<
    string | null
  >(null);

  // States for Uniforms Tab
  const [uniformFormName, setUniformFormName] = useState("");
  const [uniformFormSize, setUniformFormSize] = useState("");
  const [uniformFormStock, setUniformFormStock] = useState<number | "">("");
  const [uniformFormMinStock, setUniformFormMinStock] = useState<number | "">("");

  const [uniformDistEmployeeName, setUniformDistEmployeeName] = useState("");
  const [uniformDistUniformId, setUniformDistUniformId] = useState("");
  const [uniformDistQty, setUniformDistQty] = useState<number | "">("");
  const [uniformDistNotes, setUniformDistNotes] = useState("");

  const [isUniformFormVisible, setIsUniformFormVisible] = useState(false);
  const [isUniformDistVisible, setIsUniformDistVisible] = useState(false);

  // States for inline edit/remove uniforms (avoids prompt/confirm iframe block)
  const [editingUniformId, setEditingUniformId] = useState<string | null>(null);
  const [editingUniformStock, setEditingUniformStock] = useState<string>("");
  const [removingUniformId, setRemovingUniformId] = useState<string | null>(null);
  const [stornoUniformDistId, setStornoUniformDistId] = useState<string | null>(null);

  const handleAddEpi = async () => {
    if (!newEpiCode) {
      alert("⚠️ Erro de formulário: O campo 'Código do EPI' é obrigatório.");
      console.warn("EPI registration prevented: missing 'code' field.");
      return;
    }
    if (!newEpiName) {
      alert("⚠️ Erro de formulário: O campo 'Nome do EPI' é obrigatório.");
      console.warn("EPI registration prevented: missing 'name' field.");
      return;
    }

    if (newEpiPrice !== "") {
      const parsedPrice = Number(newEpiPrice);
      if (isNaN(parsedPrice) || parsedPrice < 0) {
        alert(
          `⚠️ Preço base inválido: "${newEpiPrice}" não é um preço válido. O valor deve ser um número positivo ou ficar em branco.`,
        );
        console.warn(`EPI save prevented: invalid basePrice "${newEpiPrice}".`);
        return;
      }
    }

    if (newEpiPoints !== "") {
      const parsedPoints = Number(newEpiPoints);
      if (isNaN(parsedPoints) || parsedPoints < 0) {
        alert(
          `⚠️ Pontos de produção inválidos: "${newEpiPoints}" não é válido. O valor deve ser maior ou igual a zero ou ficar em branco.`,
        );
        console.warn(
          `EPI save prevented: invalid productionPoints "${newEpiPoints}".`,
        );
        return;
      }
    }

    if (newEpiMinStock !== "" && Number(newEpiMinStock) < 0) {
      alert("O estoque mínimo do EPI não pode ser negativo.");
      return;
    }
    if (newEpiReplacementDays !== "" && Number(newEpiReplacementDays) <= 0) {
      alert("O intervalo para troca deve ser maior que zero dia.");
      return;
    }

    const existing = db.items.find(
      (i) =>
        i.code === newEpiCode ||
        i.name.toUpperCase() === newEpiName.toUpperCase(),
    );
    if (existing) {
      alert("⚠️ Esse EPI ou Código já está cadastrado.");
      return;
    }

    const price = newEpiPrice === "" ? undefined : Number(newEpiPrice);
    const points = newEpiPoints === "" ? undefined : Number(newEpiPoints);

    const newItemId = await db.addItem({
      code: newEpiCode,
      name: newEpiName,
      notes: "",
      type: "EPI",
      basePrice: price,
      productionPoints: points,
      minStock: Number(newEpiMinStock) || 0,
      replacementIntervalDays: Number(newEpiReplacementDays) || undefined,
    });

    const qty = newEpiQty === "" ? 0 : Number(newEpiQty);
    if (qty > 0) {
      try {
        await db.adjustPpeInventoryBalance({
          inventoryType: "EPI",
          itemId: newItemId,
          stockId: `${newItemId}|OUTROS|OUTROS|OUTROS|ACABADO`,
          color: "OUTROS",
          size: "OUTROS",
          variation: "OUTROS",
          quantityDelta: qty,
          description: "Saldo inicial no cadastro do EPI",
          operatorName: currentUser.name,
        });
      } catch (error: any) {
        alert(`O EPI foi cadastrado, mas não foi possível lançar o saldo inicial: ${error?.message || error}`);
        return;
      }
    }

    setNewEpiCode("");
    setNewEpiName("");
    setNewEpiQty("");
    setNewEpiPrice("");
    setNewEpiPoints("");
    setNewEpiMinStock("");
    setNewEpiReplacementDays("");
    alert("EPI cadastrado com sucesso!");
  };

  const handleEpiImportExcel = async () => {
    if (!epiExcelData.trim()) return;

    setEpiExcelImportResult("Processando...");
    setEpiExcelImportProgress(0);

    const rows = epiExcelData.trim().split("\n");
    let addedCount = 0;
    let updatedCount = 0;

    const firstRowCols = rows[0].split("\t").map((c) => c.trim().toUpperCase());
    let startIdx = 0;

    let idxCode = 0;
    let idxName = 1;
    let idxPrice = 2;
    let idxPoints = 3;
    let idxQty = -1;

    if (
      firstRowCols.includes("CÓDIGO") ||
      firstRowCols.includes("COD") ||
      firstRowCols.includes("CÓD. ITEM") ||
      firstRowCols.includes("PRODUTO") ||
      firstRowCols.includes("ITEM") ||
      firstRowCols.includes("EPI") ||
      firstRowCols.includes("NOME")
    ) {
      startIdx = 1;
      const getCol = (names: string[]) =>
        firstRowCols.findIndex((c) => names.some((n) => c.includes(n)));

      idxCode = getCol(["CÓDIGO", "CÓD", "COD"]);
      idxName = getCol(["EPI", "PRODUTO", "ITEM", "NOME"]);
      idxPrice = getCol(["PREÇO", "PRECO", "VALOR"]);
      idxPoints = getCol(["PONTOS", "PONTUAÇÃO", "PONTUACAO"]);
      idxQty = getCol(["ESTOQUE", "QUANTIDADE", "SALDO", "QTD"]);
    }

    const itemsToCreate: {
      code: string;
      name: string;
      price?: number;
      points?: number;
      qty?: number;
    }[] = [];
    const stockUpdatesToMake: { itemId: number; quantity: number }[] = [];
    const validationWarnings: string[] = [];

    for (let i = startIdx; i < rows.length; i++) {
      if (i % 25 === 0) {
        setEpiExcelI…34748 tokens truncated…     setEditingUniformId(null);
                                        } catch (error: any) {
                                          alert(error?.message || "Não foi possível ajustar o estoque do uniforme.");
                                        }
                                      } else {
                                        alert("Insira um número inteiro válido.");
                                      }
                                    }}
                                    className="bg-emerald-100 hover:bg-emerald-200 text-emerald-800 font-bold p-1 rounded-lg transition text-xs cursor-pointer border border-emerald-200"
                                  >
                                    Salvar
                                  </button>
                                  <button
                                    onClick={() => setEditingUniformId(null)}
                                    className="bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold p-1 rounded-lg transition text-xs cursor-pointer border border-slate-200"
                                  >
                                    Canc.
                                  </button>
                                </div>
                              ) : removingUniformId === uni.id ? (
                                <div className="flex items-center gap-1">
                                  <span className="text-xs font-bold text-red-600 mr-1">Tem certeza?</span>
                                  <button
                                    onClick={async () => {
                                      await db.deleteUniform(uni.id);
                                      setRemovingUniformId(null);
                                    }}
                                    className="bg-red-500 hover:bg-red-600 text-white font-bold p-1 rounded-lg transition text-xs cursor-pointer"
                                  >
                                    Sim
                                  </button>
                                  <button
                                    onClick={() => setRemovingUniformId(null)}
                                    className="bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold p-1 rounded-lg transition text-xs cursor-pointer border border-slate-200"
                                  >
                                    Não
                                  </button>
                                </div>
                              ) : (
                                <>
                                  <button
                                    onClick={() => {
                                      setEditingUniformStock(uni.stock.toString());
                                      setEditingUniformId(uni.id);
                                    }}
                                    className="bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold px-2 py-1.5 rounded-lg transition text-xs cursor-pointer border border-slate-200"
                                    id={`btn-adjust-${uni.id}`}
                                  >
                                    Ajustar
                                  </button>
                                  <button
                                    onClick={() => setRemovingUniformId(uni.id)}
                                    className="bg-red-50 hover:bg-red-100 text-red-600 font-bold px-2 py-1.5 rounded-lg transition text-xs cursor-pointer border border-red-200"
                                    id={`btn-remove-${uni.id}`}
                                  >
                                    Remover
                                  </button>
                                </>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>

              {/* Registro Histórico de Distribuição */}
              <div className="bg-white rounded-xl shadow-sm border overflow-hidden" id="distributions-history-box">
                <div className="bg-emerald-50/50 p-4 border-b flex justify-between items-center">
                  <span className="text-sm font-bold text-emerald-800">
                    Histórico de Distribuições de Uniformes
                  </span>
                  <span className="bg-emerald-100 text-emerald-700 py-0.5 px-2.5 rounded-full text-xs font-bold">
                    {db.uniformDistributions.length} distribuições
                  </span>
                </div>
                <div className="divide-y overflow-y-auto max-h-[50vh]">
                  {db.uniformDistributions.length === 0 ? (
                    <div className="p-8 text-center text-gray-400">
                      Nenhuma ficha de entrega no histórico.
                    </div>
                  ) : (
                    uniformHistory.slice(0, isImperio ? uniformHistoryLimit : undefined)
                      .map((dist) => {
                        const emp = db.employees.find(
                          (e) =>
                            String(e.id).trim() === String(dist.employeeId).trim() ||
                            e.name.toLowerCase() === String(dist.employeeId).trim().toLowerCase()
                        );
                        const uni = db.uniforms.find((u) => u.id === dist.uniformId);
                        return (
                          <div key={dist.id} className="p-4 hover:bg-gray-50/5 transition flex justify-between items-start gap-4" id={`dist-row-${dist.id}`}>
                            <div className="flex flex-col">
                              <span className="font-bold text-gray-800 text-sm">
                                {emp ? emp.name : "Colaborador não cadastrado"}
                              </span>
                              <p className="text-xs text-gray-600 mt-0.5">
                                Recebeu: <strong className="text-gray-800">{dist.quantity}x</strong> {uni ? `${uni.name} (Tamanho ${uni.size})` : "Uniforme deletado"}
                              </p>
                              {dist.notes && (
                                <span className="bg-slate-50 text-slate-500 text-[10px] font-medium p-1 rounded mt-1 shadow-2xs border border-gray-200">
                                  Nota: {dist.notes}
                                </span>
                              )}
                              <span className="text-[10px] text-gray-400 font-medium mt-1">
                                {new Date(dist.date).toLocaleString()}
                              </span>
                            </div>
                            {stornoUniformDistId === dist.id ? (
                                <div className="flex flex-col gap-1 items-end shrink-0">
                                  <span className="text-[10px] font-bold text-red-600">Confirma o estorno?</span>
                                  <div className="flex gap-1">
                                    <button
                                      onClick={async () => {
                                        try {
                                          await db.reverseUniformDistribution(dist.id, currentUser.name);
                                          setStornoUniformDistId(null);
                                        } catch (error: any) {
                                          alert(error?.message || "Não foi possível estornar a distribuição.");
                                        }
                                      }}
                                      className="bg-red-500 hover:bg-red-600 text-white text-xs font-bold px-2.5 py-1.5 rounded transition cursor-pointer"
                                    >
                                      Sim
                                    </button>
                                    <button
                                      onClick={() => setStornoUniformDistId(null)}
                                      className="bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold px-2.5 py-1.5 rounded transition border border-slate-200 cursor-pointer"
                                    >
                                      Não
                                    </button>
                                  </div>
                                </div>
                            ) : (
                                <button
                                  onClick={() => setStornoUniformDistId(dist.id)}
                                  className="text-red-600 font-bold hover:text-red-800 bg-red-50 hover:bg-red-100 text-xs px-2.5 py-1.5 rounded transition shrink-0 border border-red-100 cursor-pointer"
                                  id={`btn-storno-${dist.id}`}
                                >
                                  Estorno
                                </button>
                            )}
                          </div>
                        );
                      })
                  )}
                </div>
                {isImperio && uniformHistoryLimit < uniformHistory.length && (
                  <button type="button" onClick={() => setUniformHistoryLimit((limit) => limit + 50)} className="w-full p-3 text-sm font-bold text-emerald-700">
                    Carregar mais entregas ({Math.min(uniformHistoryLimit, uniformHistory.length)} de {uniformHistory.length})
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        {activeTab === "RELATORIOS" && (
          <div className="bg-white p-5 rounded-xl shadow-sm border border-emerald-100 flex flex-col gap-6 animate-in fade-in slide-in-from-top-2">
            <h3 className="font-bold text-emerald-800 font-sans text-lg border-b border-emerald-50 pb-2">
              Relatório de Entrega de EPI e Uniforme (Comprovante / Recibo)
            </h3>
            
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div>
                <label className="block text-xs font-bold text-slate-500 mb-1">Data Inicial</label>
                <input type="date" value={relatorioStartDate} onChange={e => setRelatorioStartDate(e.target.value)} className="w-full border border-slate-200 rounded-lg p-2 text-sm bg-slate-50 outline-emerald-500" />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-500 mb-1">Data Final</label>
                <input type="date" value={relatorioEndDate} onChange={e => setRelatorioEndDate(e.target.value)} className="w-full border border-slate-200 rounded-lg p-2 text-sm bg-slate-50 outline-emerald-500" />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-500 mb-1">Colaborador</label>
                <input type="text" list="emp-list" value={relatorioEmployeeName} onChange={e => setRelatorioEmployeeName(e.target.value)} placeholder="Selecione o colaborador (ou deixe em branco para todos)" className="w-full border border-slate-200 rounded-lg p-2 text-sm bg-slate-50 outline-emerald-500" />
                <p className="text-[10px] text-slate-500 mt-1">
                  Se vazio, irá gerar as folhas de todos com distribuição nas datas.
                </p>
                <datalist id="emp-list">
                  {db.employees.map(e => <option key={e.id} value={e.name} />)}
                  {Object.keys(EMPLOYEE_SIZES).map(name => <option key={`rel-${name}`} value={name} />)}
                </datalist>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-3 pt-2">
              <button 
                onClick={handleDirectPrintRelatorio} 
                disabled={isDirectPrintingRelatorio || isGeneratingRelatorio}
                id="btn-imprimir-direto-epi"
                className="bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 text-white font-bold py-2.5 px-5 rounded-lg shadow-sm transition disabled:opacity-50 text-sm flex items-center justify-center gap-2 cursor-pointer"
              >
                <Printer className="w-4 h-4" />
                {isDirectPrintingRelatorio ? "Preparando Impressão..." : "Imprimir Diretamente"}
              </button>

              <button 
                onClick={handleGeneratePdf} 
                disabled={isGeneratingRelatorio || isDirectPrintingRelatorio}
                id="btn-gerar-pdf-epi"
                className="bg-slate-700 hover:bg-slate-800 active:bg-slate-900 text-white font-bold py-2.5 px-5 rounded-lg shadow-sm transition disabled:opacity-50 text-sm flex items-center justify-center gap-2 cursor-pointer"
              >
                <Download className="w-4 h-4" />
                {isGeneratingRelatorio ? "Gerando PDF..." : "Baixar PDF (Meia Folha)"}
              </button>
            </div>

            <div className="bg-emerald-50/60 border border-emerald-200/80 rounded-lg p-3 text-xs text-emerald-900 flex items-start gap-2.5">
              <FileText className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
              <div className="leading-relaxed">
                <span className="font-bold">Formato Oficial Otimizado:</span> O comprovante é gerado em padrão econômico de 2 recibos individuais por folha A4 com indicação tracejada de corte (meia folha), termos de responsabilidade de uso e campo para assinatura do colaborador.
              </div>
            </div>
          </div>
        )}
      </ScrollContainer>

      {/* Hidden Relatório Print Target */}
      {(isGeneratingRelatorio || isDirectPrintingRelatorio) && (
        <div style={{ position: 'fixed', top: '-9999px', left: '-9999px', pointerEvents: 'none', opacity: 1, zIndex: -9999 }}>
          <img src={logoUrl} crossOrigin="anonymous" className="fixed top-0 left-0 w-[1px] h-[1px] opacity-0 pointer-events-none" alt="preload" />
          <RelatorioEpiPrintSheet
            ref={relatorioPrintRef}
            startDate={relatorioStartDate}
            endDate={relatorioEndDate}
            reports={relatorioRecords}
            logoUrl={logoUrl}
            companyName={companyName}
          />
        </div>
      )}

      {/* EPI Excel Import Modal */}
      {isEpiExcelModalOpen && (
        <div className="fixed inset-0 bg-black/60 z-[110] flex items-center justify-center p-4 backdrop-blur-xs animate-in fade-in duration-200">
          <div className="bg-white p-6 rounded-2xl shadow-2xl w-full max-w-2xl max-h-[90vh] flex flex-col animate-in zoom-in-95 duration-150 border border-gray-100">
            <div className="flex justify-between items-center mb-4 border-b pb-3">
              <div>
                <h3 className="text-lg font-bold text-emerald-800">
                  Importação de EPIs via Excel
                </h3>
                <p className="text-xs text-gray-500 mt-0.5">
                  Importe novos equipamentos ou atualize o estoque copiando
                  grids diretamente de planilhas.
                </p>
              </div>
              <button
                onClick={() => setIsEpiExcelModalOpen(false)}
                className="text-gray-400 hover:text-gray-700 p-1.5 hover:bg-gray-100 rounded-full transition"
              >
                <X size={20} />
              </button>
            </div>

            <div className="mb-4 text-xs text-gray-600 space-y-1.5 leading-relaxed bg-slate-50 p-3.5 rounded-xl border border-gray-150">
              <span className="font-bold text-emerald-800 block mb-0.5">
                Como usar:
              </span>
              <p>
                1. No Excel/Google Sheets, organize as colunas como:{" "}
                <strong className="font-mono text-emerald-700 bg-emerald-50 px-1 py-0.5 rounded border border-emerald-100">
                  Código
                </strong>
                ,{" "}
                <strong className="font-mono text-emerald-700 bg-emerald-50 px-1 py-0.5 rounded border border-emerald-100">
                  Nome
                </strong>
                ,{" "}
                <strong className="font-mono text-emerald-700 bg-emerald-50 px-1 py-0.5 rounded border border-emerald-100">
                  Preço (opcional)
                </strong>
                ,{" "}
                <strong className="font-mono text-emerald-700 bg-emerald-50 px-1 py-0.5 rounded border border-emerald-100">
                  Pontuação (opcional)
                </strong>
                ,{" "}
                <strong className="font-mono text-emerald-700 bg-emerald-50 px-1 py-0.5 rounded border border-emerald-100">
                  Estoque (opcional)
                </strong>
                .
              </p>
              <p>
                2. Selecione e copie (
                <kbd className="bg-white border rounded px-1 py-0.2 shadow-xs">
                  Ctrl+C
                </kbd>
                ) as linhas incluindo ou não o cabeçalho.
              </p>
              <p>
                3. Cole no campo abaixo (
                <kbd className="bg-white border rounded px-1 py-0.2 shadow-xs">
                  Ctrl+V
                </kbd>
                ) e clique em{" "}
                <strong className="text-emerald-700">
                  Confirmar Importação
                </strong>
                .
              </p>
            </div>

            <div className="flex-1 flex flex-col min-h-0 mb-4">
              <textarea
                value={epiExcelData}
                onChange={(e) => setEpiExcelData(e.target.value)}
                placeholder="Cole as colunas separadas por tabulação aqui..."
                className="w-full flex-1 border border-gray-200 rounded-xl p-3 text-sm font-mono focus:outline-none focus:ring-1 focus:ring-emerald-500 bg-gray-50 focus:bg-white resize-none"
              />
            </div>

            {epiExcelImportResult && (
              <div
                className={`p-3 rounded-lg text-sm mb-4 font-bold border ${
                  epiExcelImportResult.includes("erro") ||
                  epiExcelImportResult.includes("Preencha")
                    ? "bg-red-50 text-red-700 border-red-200"
                    : "bg-emerald-50 text-emerald-700 border-emerald-200"
                }`}
              >
                {epiExcelImportResult}
                {epiExcelImportResult === "Processando..." && (
                  <div className="w-full bg-gray-200 h-1.5 rounded-full overflow-hidden mt-2">
                    <div
                      className="bg-emerald-600 h-full transition-all duration-300"
                      style={{ width: `${epiExcelImportProgress}%` }}
                    />
                  </div>
                )}
              </div>
            )}

            <div className="flex justify-end gap-2 border-t pt-3">
              <button
                onClick={() => {
                  setIsEpiExcelModalOpen(false);
                  setEpiExcelImportResult(null);
                }}
                className="px-4 py-2 bg-white border border-gray-200 text-gray-700 font-bold rounded-lg hover:bg-gray-50 transition text-xs shadow-xs cursor-pointer"
              >
                Cancelar
              </button>
              <button
                onClick={handleEpiImportExcel}
                disabled={
                  !epiExcelData.trim() ||
                  epiExcelImportResult === "Processando..."
                }
                className="px-4 py-2 bg-emerald-600 text-white font-bold rounded-lg hover:bg-emerald-700 disabled:opacity-50 transition text-xs shadow-xs cursor-pointer"
              >
                Confirmar Importação
              </button>
            </div>
          </div>
        </div>
      )}
    </ScreenLayout>
  );
}
