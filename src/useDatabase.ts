import { useState, useEffect, useRef, useMemo, useCallback } from "react";
import type {
  User,
  Item,
  Order,
  ProductionLog,
  Employee,
  EpiDistribution,
  Uniform,
  UniformDistribution,
  ProductAttribute,
  ActiveTask,
  AppNotification,
  StockEntry,
  StockLocation,
  StockMovement,
  NestTask,
  Customer,
  Sector,
  ProductFlow,
  ProductionBatch,
  ProductionAgenda,
  CoilCuttingPlan,
  Carga,
  ExpeditionRoute,
  ProductionSchedule,
  ExtraHourEntry,
  ItemPriceHistory,
  SystemSettings,
  TornoEvent,
  MachineStop,
  MaintenanceOrder,
  MaintenanceWorkLog,
  MaintenanceAsset,
  PreventiveMaintenancePlan,
  PerformanceQuestion,
  PerformanceReview,
  Tenant,
  SheetStockEntry,
  SheetStockMovement,
  TekSystemBillingMonthlyTotal,
  TekSystemRepresentativeBillingMonthlyTotal,
  TubularQuote,
} from "./types";
import { auth, db } from "./firebase";
import {
  enqueueAction as enqueueActionFirebase,
  getQueue,
  removeFromQueue,
  processQueueItem,
  updateQueueItem,
} from "./syncQueue";
import { tenantIdMatches, tenantScopedCacheKey } from "./tenantIsolation";
import { shouldParkSyncItem } from "./syncQueuePolicy";
import {
  collection,
  query,
  where,
  onSnapshot,
  setDoc as firestoreSetDoc,
  deleteField,
  arrayUnion,
  arrayRemove,
  doc,
  deleteDoc as firestoreDeleteDoc,
  writeBatch,
  runTransaction,
  getDocs,
  updateDoc as updateDocFirebase,
  disableNetwork,
  enableNetwork,
  increment,
  type DocumentReference,
  type SetOptions,
} from "firebase/firestore";

import { CUSTOMER_TRADE_NAMES } from "./data/customerTradeNames";
import { systemSettingsDocumentId } from "./systemSettingsKey";
import {
  DEMO_DATABASE,
  DEMO_TENANT,
  DEMO_USER,
  isDemoModeEnabled,
} from "./demoData";
import { getOrderBillingSummary, isFullySeparated, mergeCargaOrderAllocations, ORDER_ALLOCATION_ALLOWED_STATUSES } from "./expeditionMetrics";
import type { CargaOrderAllocationRequest } from "./expeditionMetrics";
import {
  exceedsPlanningReservation,
  getAvailableQuantityAfterPlanningReservations,
  planningReservationWarning,
} from "./stockAvailability";
import {
  applyStockOperationToMemoryState,
  buildStockOperationPlan,
  createStockReversalOperation,
  normalizeStockLocationCoordinate,
  reconcileLocationBalancesAfterQuantityChange,
  resolveStockForOrder,
  stockLocationKey,
  stockOperationFingerprint,
  type StockOperation,
} from "./utils/stockLedger";
import { canManageExpedition } from "./expeditionAccess";
import { getItemUnit } from "./utils/unitUtils";
import {
  addPreventiveInterval,
  businessDateFromTimestamp,
  preventiveOrderId,
  preventivePlanBelongsToTenant,
} from "./maintenancePreventive";

async function callAuthenticatedApi(path: string, method: string, body?: any) {
  const token = await auth.currentUser?.getIdToken();
  if (!token) throw new Error("Sessão expirada. Entre novamente.");
  const response = await fetch(path, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result?.error || "Não foi possível salvar as alterações.");
  return result;
}

function cleanUndefined<T>(obj: T): T {
  if (obj === null || typeof obj !== "object") {
    return obj;
  }
  if (obj instanceof Date) {
    return obj;
  }
  const cleaned: any = Array.isArray(obj) ? [] : {};
  for (const key in obj) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      const value = (obj as any)[key];
      if (value !== undefined) {
        cleaned[key] = cleanUndefined(value);
      }
    }
  }
  return cleaned as T;
}

let lastAssignedId = 0;
export function getUniqueNumericId(): number {
  const now = Date.now();
  if (now <= lastAssignedId) {
    lastAssignedId++;
  } else {
    lastAssignedId = now;
  }
  return lastAssignedId;
}

function tenantCustomerDocumentId(tenantId: string, customerId: number): string {
  return `tenant_${encodeURIComponent(tenantId)}__customer_${customerId}`;
}

// Cyrne tenant retirement deployment sync 2026-09-18
const RETIRED_TENANT_IDS = new Set(["cyrnedecor", "cirnedecor"]);

function isRetiredTenantId(value?: string | null) {
  return RETIRED_TENANT_IDS.has(String(value || "").trim().toLowerCase());
}

const BILLING_LOAD_STATUSES = new Set<Carga["status"]>([
  "FATURADA_PARCIAL",
  "FATURADA_COMPLETA",
]);

const ROLE_SCOPED_LISTENER_COLLECTIONS: Record<string, readonly string[]> = {
  PINTURA: ["items", "orders", "attributes", "activePacks", "stocks", "notifications", "sectors"],
  EMBALAGEM: ["items", "orders", "attributes", "activePacks", "logs", "productionSteps", "stocks", "notifications", "sectors", "cargas"],
  TORNO_CNC_WILLIAN: ["items", "orders", "activePacks", "logs", "coilCuttingPlans", "customers", "productionBatches", "notifications", "sectors"],
  TORNO_CNC_HENRIQUE: ["items", "orders", "activePacks", "logs", "coilCuttingPlans", "customers", "productionBatches", "notifications", "sectors"],
  CORTE_LASER: ["items", "activePacks", "nestTasks", "sheetStocks", "stocks", "notifications", "sectors"],
  MANUTENCAO: ["machineStops", "maintenanceOrders", "maintenanceWorkLogs", "maintenanceAssets", "preventiveMaintenancePlans", "sectors"],
};

const ALL_OPERATIONAL_LISTENER_COLLECTIONS = [
  "items", "orders", "logs", "attributes", "activePacks", "nestTasks",
  "notifications", "stocks", "stock_movements", "employees", "epiDistributions",
  "uniforms", "uniformDistributions", "customers", "sectors", "productFlows",
  "flows", "rejectionReasons", "productionSteps", "productionBatches",
  "productionAgendas", "coilCuttingPlans", "cargas", "expeditionRoutes",
  "productionSchedules", "extraHours", "systemSettings", "teksystemBillingMonthlyTotals",
  "teksystemBillingRepresentativeMonthlyTotals", "agentReports", "priceHistories",
  "tornoEvents", "machineStops", "maintenanceOrders", "maintenanceWorkLogs", "maintenanceAssets", "preventiveMaintenancePlans",
  "performanceQuestions", "performanceReviews", "attendances", "laserQuotes", "tubularQuotes",
  "sheetStocks", "sheetStockMovements", "prensaPendingProductions", "stockLocations",
] as const;

const ROUTE_SCOPED_LISTENER_COLLECTIONS: Record<string, readonly string[]> = {
  "/": ["orders", "notifications", "sectors", "systemSettings"],
  "/admin": ALL_OPERATIONAL_LISTENER_COLLECTIONS,
  "/relatorios": ["items", "orders", "logs", "activePacks", "customers", "productionBatches", "productionAgendas", "productionSchedules", "cargas", "expeditionRoutes", "extraHours", "attendances", "priceHistories", "notifications", "sectors", "systemSettings"],
  "/status": ["items", "orders", "stocks", "notifications", "sectors", "systemSettings"],
  "/itens": ["items", "attributes", "productFlows", "flows", "customers", "stocks", "priceHistories", "sectors", "systemSettings"],
  "/pedidos": ["items", "orders", "stocks", "customers", "activePacks", "productionBatches", "productionSchedules", "notifications", "sectors", "systemSettings"],
  "/nests": ["items", "orders", "activePacks", "nestTasks", "stocks", "sheetStocks", "notifications", "sectors", "systemSettings"],
  "/estoque": ["items", "stocks", "stock_movements", "stockLocations", "sheetStocks", "sheetStockMovements", "sectors", "systemSettings"],
  "/estoque-epis": ["items", "stocks", "stock_movements", "employees", "epiDistributions", "uniforms", "uniformDistributions", "sectors", "systemSettings"],
  "/estoque-laser": ["items", "nestTasks", "stocks", "stock_movements", "sheetStocks", "sheetStockMovements", "sectors", "systemSettings"],
  "/estoque-chapas": ["items", "sheetStocks", "sheetStockMovements", "sectors", "systemSettings"],
  "/orcamentos": ["items", "attributes", "customers", "laserQuotes", "priceHistories", "sectors", "systemSettings"],
  "/orcamentos-tubulares": ["customers", "tubularQuotes", "systemSettings"],
  "/prensa-eduardo": ["items", "orders", "activePacks", "logs", "productionSteps", "productionBatches", "productionAgendas", "productionSchedules", "notifications", "sectors", "systemSettings"],
  "/torno-cnc-willian": ["items", "orders", "activePacks", "logs", "coilCuttingPlans", "customers", "productionBatches", "tornoEvents", "notifications", "sectors", "systemSettings"],
  "/torno-cnc-henrique": ["items", "orders", "activePacks", "logs", "coilCuttingPlans", "customers", "productionBatches", "tornoEvents", "notifications", "sectors", "systemSettings"],
  "/prensa-rafael": ["items", "orders", "activePacks", "logs", "productionSteps", "productionBatches", "productionAgendas", "productionSchedules", "notifications", "sectors", "systemSettings"],
  "/injetora": ["items", "orders", "activePacks", "logs", "productionSteps", "productionBatches", "productionAgendas", "productionSchedules", "notifications", "sectors", "systemSettings"],
  "/banho-quimico": ["items", "orders", "activePacks", "logs", "productionSteps", "productionBatches", "productionAgendas", "notifications", "sectors", "systemSettings"],
  "/embalagem": ["items", "orders", "activePacks", "logs", "productionSteps", "productionBatches", "productionAgendas", "cargas", "notifications", "sectors", "systemSettings"],
  "/producao": ["items", "orders", "activePacks", "logs", "productionSteps", "productionBatches", "productionAgendas", "productionSchedules", "flows", "productFlows", "notifications", "sectors", "systemSettings"],
  "/manutencao": ["employees", "machineStops", "maintenanceOrders", "maintenanceWorkLogs", "maintenanceAssets", "preventiveMaintenancePlans", "sectors", "systemSettings"],
  "/montagem-retratil": ["items", "orders", "activePacks", "logs", "productionSteps", "productionBatches", "notifications", "sectors", "systemSettings"],
  "/cortelaser": ["items", "activePacks", "nestTasks", "stocks", "sheetStocks", "sheetStockMovements", "productionBatches", "productionSteps", "notifications", "sectors", "systemSettings"],
  "/pintura": ["items", "orders", "attributes", "activePacks", "logs", "productionSteps", "stocks", "notifications", "sectors", "systemSettings"],
  "/historico": ["items", "orders", "logs", "activePacks", "productionBatches", "notifications", "sectors", "systemSettings"],
  "/representante": ["items", "orders", "customers", "notifications", "priceHistories", "teksystemBillingMonthlyTotals", "teksystemBillingRepresentativeMonthlyTotals", "sectors", "systemSettings"],
  "/qualidade": ["items", "orders", "logs", "rejectionReasons", "productionSteps", "productionBatches", "performanceQuestions", "performanceReviews", "notifications", "sectors", "systemSettings"],
  "/relatorios-qualidade": ["items", "orders", "logs", "rejectionReasons", "productionSteps", "productionBatches", "performanceQuestions", "performanceReviews", "notifications", "sectors", "systemSettings"],
  "/pcp": ["items", "orders", "customers", "activePacks", "logs", "productFlows", "flows", "productionSteps", "productionBatches", "productionAgendas", "productionSchedules", "cargas", "agentReports", "notifications", "sectors", "systemSettings"],
  "/gestao-clientes": ["items", "orders", "customers", "notifications", "sectors", "systemSettings"],
  "/lotes": ["items", "orders", "activePacks", "productionBatches", "productionAgendas", "productionSchedules", "notifications", "sectors", "systemSettings"],
  "/cargas": ["items", "orders", "customers", "cargas", "expeditionRoutes", "notifications", "sectors", "systemSettings"],
  "/cargas-tv": ["items", "orders", "customers", "cargas", "expeditionRoutes", "notifications", "sectors", "systemSettings"],
  "/financeiro": ["orders", "customers", "cargas", "teksystemBillingMonthlyTotals", "teksystemBillingRepresentativeMonthlyTotals", "notifications", "sectors", "systemSettings"],
  "/superadmin": [],
};

function getRouteListenerCollectionSet(path: string): ReadonlySet<string> {
  const normalizedPath = path.split("?")[0] || "/";
  return new Set(ROUTE_SCOPED_LISTENER_COLLECTIONS[normalizedPath] ?? ALL_OPERATIONAL_LISTENER_COLLECTIONS);
}

const USERS_LOAD_TIMEOUT_ERROR =
  "O carregamento dos acessos demorou mais de 12 segundos. O login local foi liberado; verifique a conexão e tente reconectar.";

export function useDatabase(currentUser?: User | null, activePath = "/") {
  const isDemoMode = isDemoModeEnabled();
  const activePathRef = useRef(activePath);
  activePathRef.current = activePath;
  const routeSubscriptionSyncRef = useRef<() => void>(() => {});

  const safeSetDocFirebase = async (
    reference: DocumentReference,
    data: any,
    options?: SetOptions,
  ) => {
    if (isDemoMode) return;
    return options
      ? firestoreSetDoc(reference, data, options)
      : firestoreSetDoc(reference, data);
  };
  const safeDeleteDoc = async (reference: DocumentReference) => {
    if (isDemoMode) return;
    return firestoreDeleteDoc(reference);
  };
  const enqueueAction = async (type: string, payload: any) => {
    if (isDemoMode) return;
    return enqueueActionFirebase(type, payload);
  };

  const [usersLoaded, setUsersLoaded] = useState(false);
  const [selectedTenantId, setSelectedTenantIdState] = useState<string>(() => {
    const savedTenantId = isDemoMode ? DEMO_TENANT.id : (localStorage.getItem("active_tenant_id") || "imperio");
    if (isRetiredTenantId(savedTenantId)) {
      localStorage.setItem("active_tenant_id", "imperio");
      return "imperio";
    }
    return savedTenantId;
  });
  const [tenants, setTenants] = useState<Tenant[]>(() => isDemoMode ? [DEMO_TENANT] : []);

  const activeTenantId =
    currentUser?.tenantId === "global"
      ? "global"
      : currentUser?.tenantId || "imperio";

  const setSelectedTenantId = (id: string) => {
    setSelectedTenantIdState(id);
    if (!isDemoMode) localStorage.setItem("active_tenant_id", id);
  };

  const setDoc = async (ref: any, data: any, options?: any) => {
    if (isDemoMode) return;
    const collName = ref.parent?.id;
    if (collName && collName !== "tenants" && collName !== "users") {
      data = { ...data, tenantId: activeTenantId };
    }
    return options ? safeSetDocFirebase(ref, data, options) : safeSetDocFirebase(ref, data);
  };

  const updateDoc = async (ref: any, data: any) => {
    if (isDemoMode) return;
    const collName = ref.parent?.id;
    if (collName && collName !== "tenants" && collName !== "users") {
      data = { ...data, tenantId: activeTenantId };
    }
    return updateDocFirebase(ref, data);
  };

  const [users, setUsers] = useState<User[]>(() => isDemoMode ? [DEMO_USER] : []);
  useEffect(() => {
    if (isDemoMode) return;
    // Remove cached profiles from the former client-side password login.
    localStorage.removeItem("producao_users_v2");
  }, [isDemoMode]);
  const [syncQueueCount, setSyncQueueCount] = useState(0);
  const [syncQueueAttentionCount, setSyncQueueAttentionCount] = useState(0);
  const [isSyncing, setIsSyncing] = useState(false);
  const [quotaExceeded, setQuotaExceeded] = useState(false);
  const quotaExceededRef = useRef(false);
  const [storageQuotaExceeded, setStorageQuotaExceeded] = useState(false);
  const storageQuotaExceededRef = useRef(false);
  const firestoreReadPausedRef = useRef(false);
  const firestoreReadRetryTimerRef = useRef<any>(null);
  const firestoreListenerUnsubsRef = useRef<(() => void)[]>([]);
  const [firestoreRestartToken, setFirestoreRestartToken] = useState(0);
  const isSyncingRef = useRef(false);
  const retryTimerRef = useRef<any>(null);

  const updateQueueCount = async () => {
    try {
      const q = await getQueue();
      setSyncQueueCount(q.length);
      setSyncQueueAttentionCount(q.filter((item) => item.status === "needs_attention").length);
    } catch (e) {
      console.error("Error reading sync queue length:", e);
    }
  };

  const runSync = async (force = false) => {
    if (isDemoMode) return;
    if (force) {
      const networkWasDisabledForQuota = quotaExceededRef.current;
      quotaExceededRef.current = false;
      setQuotaExceeded(false);
      storageQuotaExceededRef.current = false;
      setStorageQuotaExceeded(false);
      firestoreReadPausedRef.current = false;
      if (firestoreReadRetryTimerRef.current) {
        clearTimeout(firestoreReadRetryTimerRef.current);
        firestoreReadRetryTimerRef.current = null;
      }
      setPermissionError(null);
      // Do not restart Firestore's listen stream for a routine queue retry.
      // Only resume it if this app previously disabled it after a quota error.
      if (networkWasDisabledForQuota) {
        try {
          await enableNetwork(db);
          console.log("Firestore network re-enabled after a quota pause.");
        } catch (e) {
          console.error("Failed to re-enable network after a quota pause:", e);
        }
      }
    }

    if (quotaExceededRef.current && !force) {
      console.warn(
        "Skip syncing queue items because Firestore quota is currently exceeded.",
      );
      return;
    }

    if (storageQuotaExceededRef.current && !force) {
      console.warn(
        "Skip syncing queue items because the browser's local Firestore storage is full.",
      );
      return;
    }

    if (isSyncingRef.current || isSyncing) return;
    isSyncingRef.current = true;
    setIsSyncing(true);
    try {
      if (force) {
        const queuedItems = await getQueue();
        for (const item of queuedItems) {
          if (item.status === "needs_attention") {
            await updateQueueItem(item.id, {
              status: "pending",
              attempts: 0,
              nextRetryAt: 0,
              lastError: "",
            });
          }
        }
      }
      let q = await getQueue();
      while (q.length > 0) {
        const item = q[0];

        if (item.status === "needs_attention") break;

        // Check backoff condition
        const retryAt = Number(item.nextRetryAt || 0);
        if (retryAt > Date.now()) {
          const delay = retryAt - Date.now();
          console.warn(
            `Skip syncing queue item ${item.id} (type ${item.type}) due to active backoff. Retrying in ${Math.round(delay / 1000)}s.`,
          );
          if (!retryTimerRef.current) {
            retryTimerRef.current = setTimeout(() => {
              retryTimerRef.current = null;
              runSync();
            }, delay + 50);
          }
          break; // Stop syncing for now to maintain chronological sequence
        }

        try {
          await processQueueItem(item);
          await removeFromQueue(item.id);
          if (quotaExceededRef.current || storageQuotaExceededRef.current) {
            quotaExceededRef.current = false;
            setQuotaExceeded(false);
            storageQuotaExceededRef.current = false;
            setStorageQuotaExceeded(false);
            try {
              await enableNetwork(db);
              console.log(
                "Firestore network re-enabled successfully on successful write.",
              );
            } catch (e) {
              console.error("Failed to re-enable firestore network:", e);
            }
          }
          q = await getQueue();
          setSyncQueueCount(q.length);
          setSyncQueueAttentionCount(q.filter((queued) => queued.status === "needs_attention").length);
        } catch (error: any) {
          console.error("Queue sync error for item:", item, "Error:", error);

          const errorMessage = String(error?.message || "").toLowerCase();
          const isLocalPersistenceQuota =
            error?.name === "QuotaExceededError" ||
            errorMessage.includes("quotaexceedederror") ||
            errorMessage.includes("failed to execute 'setitem' on 'storage'") ||
            errorMessage.includes("firestore_mutations_");

          if (isLocalPersistenceQuota) {
            storageQuotaExceededRef.current = true;
            setStorageQuotaExceeded(true);
            quotaExceededRef.current = false;
            setQuotaExceeded(false);

            const backoffDelay = 300000;
            await updateQueueItem(item.id, {
              status: "pending",
              attempts: Number(item.attempts || 0),
              nextRetryAt: Date.now() + backoffDelay,
              lastError: String(error?.message || error),
            });
            console.warn(
              `Browser storage quota exceeded. Retrying queue item ${item.id} of type ${item.type} in 5 minutes. Item preserved in queue.`,
            );

            if (!retryTimerRef.current) {
              retryTimerRef.current = setTimeout(() => {
                retryTimerRef.current = null;
                storageQuotaExceededRef.current = false;
                setStorageQuotaExceeded(false);
                runSync();
              }, backoffDelay + 50);
            }
            break;
          }

          const isQuota =
            error?.code === "resource-exhausted" ||
            (error?.message &&
              (error.message.toLowerCase().includes("quota") ||
                error.message.toLowerCase().includes("resource-exhausted") ||
                error.message.toLowerCase().includes("exhausted")));

          if (isQuota) {
            setQuotaExceeded(true);
            firestoreReadPausedRef.current = true;
            quotaExceededRef.current = true;
            try {
              await disableNetwork(db);
              console.warn(
                "Firestore network disabled due to quota exhaustion.",
              );
            } catch (netErr) {
              console.error("Failed to disable Firestore network:", netErr);
            }

            // On quota exhaustion, preserve the item without increasing its failure count.
            const backoffDelay = 300000; // 5 minutes
            await updateQueueItem(item.id, {
              status: "pending",
              attempts: Number(item.attempts || 0),
              nextRetryAt: Date.now() + backoffDelay,
              lastError: String(error?.message || error),
            });
            console.warn(
              `Quota limit exceeded. Retrying queue item ${item.id} of type ${item.type} in 5 minutes. Item preserved in queue.`,
            );

            if (!retryTimerRef.current) {
              retryTimerRef.current = setTimeout(async () => {
                retryTimerRef.current = null;
                try {
                  quotaExceededRef.current = false;
                  setQuotaExceeded(false);
                  await enableNetwork(db);
                  console.info(
                    "Firestore network re-enabled automatically after 5-minute quota backoff.",
                  );
                } catch (netErr) {
                  console.error(
                    "Failed to re-enable network automatically after backoff:",
                    netErr,
                  );
                }
                runSync();
              }, backoffDelay + 50);
            }
            break;
          }

          const currentAttempts = Number(item.attempts || 0) + 1;

          // Exponential backoff formulation: 1s, 2s, 4s, 8s, 16s...
          const backoffDelay = 1000 * Math.pow(2, currentAttempts - 1);
          const lastError = String(error?.message || error);

          if (shouldParkSyncItem(error, currentAttempts)) {
            console.error(
              `Preserving queue item ${item.id} of type ${item.type} for review after ${currentAttempts} failed attempt(s).`,
            );
            await updateQueueItem(item.id, {
              status: "needs_attention",
              attempts: currentAttempts,
              nextRetryAt: 0,
              lastError,
            });
            setPermissionError(
              `Ação "${item.type}" preservada na fila local para revisão. Último erro: ${lastError}`,
            );

            q = await getQueue();
            setSyncQueueCount(q.length);
            setSyncQueueAttentionCount(q.filter((queued) => queued.status === "needs_attention").length);
            continue;
          } else {
            await updateQueueItem(item.id, {
              status: "pending",
              attempts: currentAttempts,
              nextRetryAt: Date.now() + backoffDelay,
              lastError,
            });
            console.warn(
              `Retrying sync item ${item.id} of type ${item.type} later. Attempt ${currentAttempts}. Backoff delay is ${backoffDelay}ms`,
            );

            if (!retryTimerRef.current) {
              retryTimerRef.current = setTimeout(() => {
                retryTimerRef.current = null;
                runSync();
              }, backoffDelay + 50);
            }
            break;
          }
        }
      }
    } catch (e) {
      console.error("Queue sync processing failed:", e);
    } finally {
      isSyncingRef.current = false;
      setIsSyncing(false);
      updateQueueCount();
    }
  };
  const [permissionError, setPermissionError] = useState<string | null>(null);

  const runWrite = async (
    operationName: string,
    operation: () => Promise<void>,
  ) => {
    try {
      await operation();
    } catch (e: any) {
      console.error(`Error during Firestore write [${operationName}]:`, e);
      const msg = e?.message || String(e);
      setPermissionError(
        `Erro ao salvar no Firestore [${operationName}]: ${msg}`,
      );
      alert(
        `⚠️ Falha ao salvar dados (${operationName}). Detalhes: ${msg}. Por favor, verifique se a conexão com o Firestore está ativa.`,
      );
      throw e;
    }
  };

  const runInventoryWrite = async (
    operationName: string,
    operation: () => Promise<void>,
  ) => {
    try {
      await operation();
    } catch (e: any) {
      console.error(`Error during Firestore inventory operation [${operationName}]:`, e);
      if (e?.code) {
        setPermissionError(`Erro ao salvar no Firestore [${operationName}]: ${e.message || String(e)}`);
      }
      throw e;
    }
  };

  const handleSnapshotError = (collectionName: string, error: any) => {
    console.error(
      `onSnapshot error for collection "${collectionName}":`,
      error,
    );
    const msg = error?.message || String(error);
    const normalizedMessage = String(msg).toLowerCase();
    const isQuota =
      error?.code === "resource-exhausted" ||
      normalizedMessage.includes("quota exceeded") ||
      normalizedMessage.includes("resource-exhausted");

    if (isQuota) {
      setQuotaExceeded(true);
      quotaExceededRef.current = true;
      setCargasSync((previous) => ({ ...previous, state: "cache" }));
      setPermissionError(
        `Quota de leitura do Firestore atingida ao carregar "${collectionName}". Os dados já carregados foram preservados; a tela não será tratada como vazia.`,
      );

      if (!firestoreReadPausedRef.current) {
        firestoreReadPausedRef.current = true;
        const activeUnsubs = firestoreListenerUnsubsRef.current.splice(0);
        activeUnsubs.forEach((unsubscribe) => {
          try {
            unsubscribe();
          } catch (unsubscribeError) {
            console.error("Falha ao encerrar listener do Firestore após quota:", unsubscribeError);
          }
        });
        disableNetwork(db).catch((networkError) => {
          console.error("Falha ao pausar a rede do Firestore após quota:", networkError);
        });
      }

      if (!firestoreReadRetryTimerRef.current) {
        firestoreReadRetryTimerRef.current = setTimeout(async () => {
          firestoreReadRetryTimerRef.current = null;
          firestoreReadPausedRef.current = false;
          quotaExceededRef.current = false;
          setQuotaExceeded(false);
          try {
            await enableNetwork(db);
            setPermissionError(null);
            setFirestoreRestartToken((token) => token + 1);
          } catch (retryError) {
            console.error("Falha ao reativar a rede do Firestore após backoff:", retryError);
          }
        }, 300000);
      }
      return;
    }

    if (error && error.code === "permission-denied") {
      setPermissionError(
        `Sem permissão para ler a coleção "${collectionName}". Verifique as regras de acesso ou faça login novamente.`,
      );
    } else if (msg.includes("not-found") || error?.code === "not-found") {
      setPermissionError(
        `Banco de dados Firestore ou coleção "${collectionName}" não encontrado na nuvem. Verifique o provisionamento.`,
      );
    } else if (
      error?.code === "unavailable" ||
      normalizedMessage.includes("offline") ||
      normalizedMessage.includes("network")
    ) {
      setPermissionError(
        `Não foi possível atualizar a coleção "${collectionName}" por uma falha de rede. Os dados carregados em cache foram preservados.`,
      );
    } else if (error && error.code) {
      setPermissionError(
        `Erro de conexão com o Firestore na coleção "${collectionName}": [${error.code}] ${msg}`,
      );
    } else {
      setPermissionError(
        `Erro de inicialização ou leitura do Firestore na coleção "${collectionName}".`,
      );
    }
  };

  // Fast Local Storage Cache helper for instant app opening and offline performance
  const loadCache = <T,>(key: string, fallback: T): T => {
    try {
      const raw = localStorage.getItem(`producao_cache_${key}`);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  };

  const saveCache = (key: string, data: any) => {
    if (isDemoMode) return;
    try {
      localStorage.setItem(`producao_cache_${key}`, JSON.stringify(data));
    } catch {}
  };

  const [items, setItems] = useState<Item[]>(() => isDemoMode ? DEMO_DATABASE.items : loadCache(`items:${activeTenantId}`, []));
  const [orders, setOrdersState] = useState<Order[]>(() => isDemoMode ? DEMO_DATABASE.orders : loadCache(`orders:${activeTenantId}`, []));
  const [logs, setLogsState] = useState<ProductionLog[]>([]);
  const [attributes, setAttributes] = useState<ProductAttribute[]>([]);
  const [activePacks, setActivePacksState] = useState<ActiveTask[]>(() => isDemoMode ? DEMO_DATABASE.activePacks : loadCache(`activePacks:${activeTenantId}`, []));
  const [nestTasks, setNestTasksState] = useState<NestTask[]>([]);
  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const [stocks, setStocks] = useState<StockEntry[]>([]);
  const [stockMovements, setStockMovements] = useState<StockMovement[]>([]);
  const [stockLocations, setStockLocations] = useState<StockLocation[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [epiDistributions, setEpiDistributions] = useState<EpiDistribution[]>(
    [],
  );
  const [uniforms, setUniforms] = useState<Uniform[]>([]);
  const [uniformDistributions, setUniformDistributions] = useState<
    UniformDistribution[]
  >([]);
  const [customers, setCustomers] = useState<Customer[]>(() => isDemoMode ? DEMO_DATABASE.customers : loadCache("customers", []));
  const customerDocumentIdsByTenantRef = useRef<Map<string, Map<number, string>>>(new Map());
  const [sectors, setSectors] = useState<Sector[]>(() => isDemoMode
    ? DEMO_DATABASE.sectors
    : loadCache(tenantScopedCacheKey("sectors", activeTenantId), []));
  const assertProductionBatchSector = (sectorId: unknown) => {
    const normalizedSectorId = String(sectorId ?? "").trim();
    if (!normalizedSectorId || normalizedSectorId === "0") return;
    if (normalizedSectorId === "999" && activeTenantId === "imperio") return;

    const belongsToActiveTenant = sectors.some((sector) => {
      const scopedSector = sector as Sector & { tenantId?: string; companyId?: string };
      return String(sector.id) === normalizedSectorId &&
        tenantIdMatches(scopedSector.tenantId || scopedSector.companyId, activeTenantId);
    });
    if (!belongsToActiveTenant) {
      throw new Error("O setor selecionado não pertence à empresa ativa.");
    }
  };
  const [productFlows, setProductFlows] = useState<ProductFlow[]>([]);
  const [flows, setFlows] = useState<import("./types").Flow[]>([]);
  const [rejectionReasons, setRejectionReasons] = useState<import("./types").RejectionReason[]>([]);
  const [productionSteps, setProductionSteps] = useState<import("./types").ProductionStep[]>([]);
  const [productionBatches, setProductionBatches] = useState<ProductionBatch[]>(
    () => isDemoMode ? DEMO_DATABASE.productionBatches : loadCache("batches", [])
  );
  const [productionAgendas, setProductionAgendas] = useState<
    ProductionAgenda[]
  >([]);
  const [coilCuttingPlans, setCoilCuttingPlans] = useState<CoilCuttingPlan[]>(
    [],
  );
  const [cargas, setCargas] = useState<Carga[]>([]);
  const [cargasSync, setCargasSync] = useState<{ state: "loading" | "live" | "cache" | "error"; updatedAt: number | null }>(
    { state: isDemoMode ? "live" : "loading", updatedAt: null },
  );
  const [expeditionRoutes, setExpeditionRoutes] = useState<ExpeditionRoute[]>([]);
  const [productionSchedules, setProductionSchedules] = useState<
    ProductionSchedule[]
  >([]);
  const [extraHours, setExtraHours] = useState<ExtraHourEntry[]>([]);
  const [priceHistories, setPriceHistories] = useState<ItemPriceHistory[]>([]);
  const [systemSettings, setSystemSettings] = useState<SystemSettings[]>([]);
  const [teksystemBillingMonthlyTotals, setTekSystemBillingMonthlyTotals] = useState<TekSystemBillingMonthlyTotal[]>([]);
  const [teksystemRepresentativeBillingMonthlyTotals, setTekSystemRepresentativeBillingMonthlyTotals] = useState<TekSystemRepresentativeBillingMonthlyTotal[]>([]);
  const [agentReports, setAgentReports] = useState<any[]>([]);

  // New collections for CNC Torno, Machine stops, and performance evaluations
  const [tornoEvents, setTornoEvents] = useState<TornoEvent[]>([]);
  const [machineStops, setMachineStops] = useState<MachineStop[]>([]);
  const [maintenanceOrders, setMaintenanceOrders] = useState<MaintenanceOrder[]>([]);
  const [maintenanceWorkLogs, setMaintenanceWorkLogs] = useState<MaintenanceWorkLog[]>([]);
  const [maintenanceAssets, setMaintenanceAssets] = useState<MaintenanceAsset[]>([]);
  const [preventiveMaintenancePlans, setPreventiveMaintenancePlans] = useState<PreventiveMaintenancePlan[]>([]);
  const [performanceQuestions, setPerformanceQuestions] = useState<
    PerformanceQuestion[]
  >([]);
  const [performanceReviews, setPerformanceReviews] = useState<
    PerformanceReview[]
  >([]);
  const [attendances, setAttendances] = useState<import("./types").AttendanceRecord[]>([]);
  const [laserQuotes, setLaserQuotes] = useState<import("./types").LaserQuote[]>([]);
  const [tubularQuotes, setTubularQuotes] = useState<TubularQuote[]>([]);
  const [sheetStocks, setSheetStocks] = useState<SheetStockEntry[]>([]);
  const [sheetStockMovements, setSheetStockMovements] = useState<SheetStockMovement[]>([]);
  const [prensaPendingProductions, setPrensaPendingProductions] = useState<import("./types").PrensaPendingProduction[]>([]);

  useEffect(() => {
    routeSubscriptionSyncRef.current = () => {};
    if (isDemoMode) {
      const data = DEMO_DATABASE;
      setTenants(data.tenants);
      setUsers(data.users);
      setUsersLoaded(true);
      setItems(data.items);
      setOrdersState(data.orders);
      setLogsState(data.logs);
      setAttributes(data.attributes);
      setActivePacksState(data.activePacks);
      setNestTasksState(data.nestTasks);
      setNotifications(data.notifications);
      setStocks(data.stocks);
      setStockMovements(data.stockMovements);
      setEmployees(data.employees);
      setEpiDistributions(data.epiDistributions);
      setUniforms(data.uniforms);
      setUniformDistributions(data.uniformDistributions);
      setCustomers(data.customers);
      setSectors(data.sectors);
      setProductFlows(data.productFlows);
      setFlows(data.flows);
      setRejectionReasons(data.rejectionReasons);
      setProductionSteps(data.productionSteps);
      setProductionBatches(data.productionBatches);
      setProductionAgendas(data.productionAgendas);
      setCoilCuttingPlans(data.coilCuttingPlans);
      setCargas(data.cargas);
      setExpeditionRoutes(data.expeditionRoutes);
      setProductionSchedules(data.productionSchedules);
      setExtraHours(data.extraHours);
      setPriceHistories(data.priceHistories);
      setSystemSettings(data.systemSettings);
      setAgentReports(data.agentReports);
      setTornoEvents(data.tornoEvents);
      setMachineStops(data.machineStops);
      setPerformanceQuestions(data.performanceQuestions);
      setPerformanceReviews(data.performanceReviews);
      setAttendances(data.attendances);
      setLaserQuotes(data.laserQuotes);
      setTubularQuotes(data.tubularQuotes || []);
      setSheetStocks(data.sheetStocks);
      setSheetStockMovements(data.sheetStockMovements);
      setPrensaPendingProductions(data.prensaPendingProductions);
      return;
    }

    const handleOnline = () => {
      if (currentUser && currentUser.tenantId !== "global") runSync();
    };
    window.addEventListener("online", handleOnline);

    const interval = currentUser && currentUser.tenantId !== "global"
      ? window.setInterval(() => {
          runSync();
        }, 15000)
      : null;

    const scopedCollection = (collectionName: string) =>
      query(
        collection(db, collectionName),
        where("tenantId", "==", activeTenantId),
      );

    const roleScopedCollections = currentUser
      ? ROLE_SCOPED_LISTENER_COLLECTIONS[currentUser.role]
      : undefined;
    // Load collections only when a route needs them; keep opened listeners for
    // this session so returning to a route does not trigger another initial read.
    const tenantCollectionSubscriptions = new Map<string, {
      roleAllowed: boolean;
      subscribe: () => () => void;
      unsubscribe?: () => void;
    }>();
    const syncRouteScopedListeners = () => {
      const routeAllowedCollections = getRouteListenerCollectionSet(activePathRef.current);
      tenantCollectionSubscriptions.forEach((subscription, collectionName) => {
        const shouldListen = subscription.roleAllowed && routeAllowedCollections.has(collectionName);
        if (shouldListen && !subscription.unsubscribe) {
          subscription.unsubscribe = subscription.subscribe();
        }
      });
    };
    routeSubscriptionSyncRef.current = syncRouteScopedListeners;
    const listenTenantCollection = (
      collectionName: string,
      onNext: (snapshot: any) => void,
      onError: (error: any) => void,
      includeMetadataChanges = false,
    ) => {
      const isImperioPaintingHistory =
        activeTenantId === "imperio" &&
        currentUser?.role === "PINTURA" &&
        collectionName === "logs";
      const roleAllowed = !roleScopedCollections ||
        roleScopedCollections.includes(collectionName) ||
        isImperioPaintingHistory;
      if (!roleAllowed) {
        return () => {};
      }
      const subscription = {
        roleAllowed,
        subscribe: () => onSnapshot(
          scopedCollection(collectionName),
          { includeMetadataChanges },
          onNext,
          onError,
        ),
        unsubscribe: undefined as (() => void) | undefined,
      };
      tenantCollectionSubscriptions.set(collectionName, subscription);
      return () => {
        subscription.unsubscribe?.();
        subscription.unsubscribe = undefined;
      };
    };

    let tenantLoadActive = true;
    let tenantListenerUnsubscribe: () => void = () => {};
    const unsubTenants = () => {
      tenantLoadActive = false;
      tenantListenerUnsubscribe();
    };

    setTenants([]);
    if (currentUser?.tenantId === "global") {
      void callAuthenticatedApi("/api/tenants", "GET")
        .then((result) => {
          if (!tenantLoadActive) return;
          setTenants(
            Array.isArray(result.tenants)
              ? (result.tenants as Tenant[]).filter((tenant) => !isRetiredTenantId(tenant.id))
              : [],
          );
        })
        .catch((error) => {
          if (tenantLoadActive) handleSnapshotError("tenants", error);
        });
    } else if (currentUser) {
      tenantListenerUnsubscribe = onSnapshot(
        doc(db, "tenants", activeTenantId),
        (snapshot) => {
          if (!tenantLoadActive) return;
          setTenants(
            snapshot.exists() && !isRetiredTenantId(snapshot.id)
              ? [{ ...(snapshot.data() as Tenant), id: snapshot.id }]
              : [],
          );
        },
        (error) => handleSnapshotError("tenants", error),
      );
    }

    let usersRequestActive = true;
    const unsubUsers = () => { usersRequestActive = false; };
    if (!currentUser) {
      setUsers([]);
      setUsersLoaded(false);
    } else {
      void callAuthenticatedApi("/api/users", "GET")
        .then((result) => {
          if (!usersRequestActive) return;
          setUsers(Array.isArray(result.users) ? result.users as User[] : []);
          setUsersLoaded(true);
          setPermissionError((currentError) => currentError === USERS_LOAD_TIMEOUT_ERROR ? null : currentError);
        })
        .catch((error) => {
          if (!usersRequestActive) return;
          setUsersLoaded(true);
          handleSnapshotError("users", error);
        });
    }

    if (!currentUser || currentUser.tenantId === "global") {
      return () => {
        window.removeEventListener("online", handleOnline);
        if (interval !== null) window.clearInterval(interval);
        unsubTenants();
        unsubUsers();
      };
    }

    updateQueueCount();
    runSync();

    const unsubItems = listenTenantCollection("items",
      (snap) => {
        const list = snap.docs
          .map((d) => {
            const data = d.data() as Item;
            const rawId = (data as any).id ?? d.id;
            const numericId = Number(rawId);
            return {
              ...data,
              id: Number.isFinite(numericId) ? numericId : (data as any).id,
            } as Item;
          })
          .filter((item) => Number.isFinite(Number(item.id)));
        setItems(list);
        saveCache(`items:${activeTenantId}`, list);
      },
      (err) => handleSnapshotError("items", err),
    );
    const unsubOrders = listenTenantCollection("orders",
      (snap) => {
        const loadedOrders = snap.docs.map((d) => {
          const ord = d.data() as Order;
          if (
            ord.representativeName &&
            ord.representativeName.toLowerCase().includes("mapefor")
          ) {
            return {
              ...ord,
              representativeName: "Danilo Representante",
              representativeId: "representante_danilo",
            };
          }
          return ord;
        });
        setOrdersState(loadedOrders);
        saveCache(`orders:${activeTenantId}`, loadedOrders);
      },
      (err) => handleSnapshotError("orders", err),
    );
    const unsubLogs = listenTenantCollection("logs",
      (snap) => setLogsState(snap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }) as ProductionLog)),
      (err) => handleSnapshotError("logs", err),
    );
    const unsubAttrs = listenTenantCollection("attributes",
      (snap) =>
        setAttributes(snap.docs.map((d) => d.data() as ProductAttribute)),
      (err) => handleSnapshotError("attributes", err),
    );
    const unsubActivePacks = listenTenantCollection("activePacks",
      (snap) =>
        setActivePacksState(snap.docs.map((d) => d.data() as ActiveTask)),
      (err) => handleSnapshotError("activePacks", err),
    );
    const unsubNestTasks = listenTenantCollection("nestTasks",
      (snap) => setNestTasksState(snap.docs.map((d) => d.data() as NestTask)),
      (err) => handleSnapshotError("nestTasks", err),
    );
    const unsubNotifications = listenTenantCollection("notifications",
      (snap) =>
        setNotifications(
          snap.docs
            .map((d) => d.data() as AppNotification)
            .sort((a, b) => b.createdAt - a.createdAt),
        ),
      (err) => handleSnapshotError("notifications", err),
    );
    const unsubStocks = listenTenantCollection("stocks",
      (snap) => setStocks(snap.docs.map((d) => d.data() as StockEntry)),
      (err) => handleSnapshotError("stocks", err),
    );
    const unsubStockLocations = listenTenantCollection("stockLocations",
      (snap) => setStockLocations(snap.docs.map((d) => d.data() as StockLocation)),
      (err) => handleSnapshotError("stockLocations", err),
    );
    const unsubMovements = listenTenantCollection("stock_movements",
      (snap) =>
        setStockMovements(snap.docs.map((d) => d.data() as StockMovement)),
      (err) => handleSnapshotError("stock_movements", err),
    );
    const unsubEmployees = listenTenantCollection("employees",
      (snap) => setEmployees(snap.docs.map((d) => d.data() as Employee)),
      (err) => handleSnapshotError("employees", err),
    );
    const unsubEpiDistributions = listenTenantCollection("epiDistributions",
      (snap) =>
        setEpiDistributions(snap.docs.map((d) => d.data() as EpiDistribution)),
      (err) => handleSnapshotError("epiDistributions", err),
    );
    const unsubUniforms = listenTenantCollection("uniforms",
      (snap) => setUniforms(snap.docs.map((d) => d.data() as Uniform)),
      (err) => handleSnapshotError("uniforms", err),
    );
    const unsubUniformDistributions = listenTenantCollection("uniformDistributions",
      (snap) =>
        setUniformDistributions(
          snap.docs.map((d) => d.data() as UniformDistribution),
        ),
      (err) => handleSnapshotError("uniformDistributions", err),
    );
    const unsubCustomers = listenTenantCollection("customers",
      (snap) => {
        const documentIdsByCustomerId = new Map<number, string>();
        const nextCustomers = snap.docs.map((d) => {
          const data = d.data() as Customer;
          if (typeof data.id === "number") documentIdsByCustomerId.set(data.id, d.id);
          return {
            ...data,
            tradeName: data.tradeName || CUSTOMER_TRADE_NAMES[data.id] || "",
          };
        });
        customerDocumentIdsByTenantRef.current.set(activeTenantId, documentIdsByCustomerId);
        setCustomers(nextCustomers);
      },
      (err) => handleSnapshotError("customers", err),
    );
    const unsubSectors = listenTenantCollection("sectors",
      (snap) => {
        const loadedSectors = snap.docs.map((d) => d.data() as Sector)
          .filter((sector) => tenantIdMatches(sector.tenantId || (sector as any).companyId, activeTenantId));
        setSectors(loadedSectors);
        saveCache(tenantScopedCacheKey("sectors", activeTenantId), loadedSectors);
      },
      (err) => handleSnapshotError("sectors", err),
    );
    const unsubProductFlows = listenTenantCollection("productFlows",
      (snap) => setProductFlows(snap.docs.map((d) => d.data() as ProductFlow)),
      (err) => handleSnapshotError("productFlows", err),
    );
    const unsubFlows = listenTenantCollection("flows",
      (snap) => setFlows(snap.docs.map((d) => ({ id: d.id, ...d.data() } as import("./types").Flow))),
      (err) => handleSnapshotError("flows", err),
    );
    const unsubRejectionReasons = listenTenantCollection("rejectionReasons",
      (snap) => setRejectionReasons(snap.docs.map((d) => ({ id: d.id, ...d.data() } as import("./types").RejectionReason))),
      (err) => handleSnapshotError("rejectionReasons", err),
    );
    const unsubProductionSteps = listenTenantCollection("productionSteps",
      (snap) => setProductionSteps(snap.docs.map((d) => ({ id: d.id, ...d.data() } as import("./types").ProductionStep))),
      (err) => handleSnapshotError("productionSteps", err),
    );
    const unsubBatches = listenTenantCollection("productionBatches",
      (snap) =>
        setProductionBatches(snap.docs.map((d) => d.data() as ProductionBatch)),
      (err) => handleSnapshotError("productionBatches", err),
    );
    const unsubAgendas = listenTenantCollection("productionAgendas",
      (snap) =>
        setProductionAgendas(
          snap.docs.map((d) => d.data() as ProductionAgenda),
        ),
      (err) => handleSnapshotError("productionAgendas", err),
    );
    const unsubCoilPlans = listenTenantCollection("coilCuttingPlans",
      (snap) =>
        setCoilCuttingPlans(snap.docs.map((d) => d.data() as CoilCuttingPlan)),
      (err) => handleSnapshotError("coilCuttingPlans", err),
    );
    setCargasSync({ state: "loading", updatedAt: null });
    const unsubCargas = listenTenantCollection("cargas",
      (snap) => {
        setCargas(snap.docs.map((d) => d.data() as Carga));
        setCargasSync((previous) => ({
          state: snap.metadata.fromCache || snap.metadata.hasPendingWrites ? "cache" : "live",
          updatedAt: snap.metadata.fromCache || snap.metadata.hasPendingWrites ? previous.updatedAt : Date.now(),
        }));
      },
      (err) => {
        setCargasSync((previous) => ({ ...previous, state: "error" }));
        handleSnapshotError("cargas", err);
      },
      true,
    );
    const unsubExpeditionRoutes = listenTenantCollection("expeditionRoutes",
      (snap) => setExpeditionRoutes(snap.docs.map((d) => d.data() as ExpeditionRoute)),
      (err) => handleSnapshotError("expeditionRoutes", err),
    );
    const unsubSchedules = listenTenantCollection("productionSchedules",
      (snap) => {
        const list = snap.docs.map((d) => d.data() as ProductionSchedule);
        setProductionSchedules(list);
        const globalSched = list.find((s) => s.id === "global");
        if (globalSched) {
          localStorage.setItem(
            "production_schedule",
            JSON.stringify(globalSched),
          );
        }
      },
      (err) => handleSnapshotError("productionSchedules", err),
    );
    const unsubExtraHours = listenTenantCollection("extraHours",
      (snap) => {
        const list = snap.docs.map((d) => d.data() as ExtraHourEntry);
        setExtraHours(list);
        localStorage.setItem("extra_hours", JSON.stringify(list));
      },
      (err) => handleSnapshotError("extraHours", err),
    );
    const unsubSystemSettings = listenTenantCollection("systemSettings",
      (snap) => {
        const list = [...snap.docs]
          .sort((a, b) => {
            const aSettings = a.data() as SystemSettings;
            const bSettings = b.data() as SystemSettings;
            const aLogicalId = String(aSettings.id || a.id);
            const bLogicalId = String(bSettings.id || b.id);
            const logicalOrder = aLogicalId.localeCompare(bLogicalId);
            if (logicalOrder !== 0) return logicalOrder;

            const aIsPreferred =
              a.id === systemSettingsDocumentId(activeTenantId, aLogicalId);
            const bIsPreferred =
              b.id === systemSettingsDocumentId(activeTenantId, bLogicalId);
            if (aIsPreferred !== bIsPreferred) return aIsPreferred ? -1 : 1;
            return a.id.localeCompare(b.id);
          })
          .map((d) => d.data() as SystemSettings);
        setSystemSettings(list);
      },
      (err) => handleSnapshotError("systemSettings", err),
    );

    let unsubTekSystemBillingMonthlyTotals = () => {};
    if (currentUser && (currentUser.role === "ADMIN" || currentUser.role === "GERENCIA")) {
      unsubTekSystemBillingMonthlyTotals = listenTenantCollection("teksystemBillingMonthlyTotals",
        (snap) => setTekSystemBillingMonthlyTotals(snap.docs.map((d) => ({ id: d.id, ...d.data() } as TekSystemBillingMonthlyTotal))),
        (err) => handleSnapshotError("teksystemBillingMonthlyTotals", err),
      );
    } else {
      setTekSystemBillingMonthlyTotals([]);
    }

    let unsubTekSystemRepresentativeBillingMonthlyTotals = () => {};
    if (currentUser && ["ADMIN", "GERENCIA", "REPRESENTANTE"].includes(currentUser.role)) {
      unsubTekSystemRepresentativeBillingMonthlyTotals = listenTenantCollection("teksystemBillingRepresentativeMonthlyTotals",
        (snap) => setTekSystemRepresentativeBillingMonthlyTotals(snap.docs.map((d) => ({ id: d.id, ...d.data() } as TekSystemRepresentativeBillingMonthlyTotal))),
        (err) => handleSnapshotError("teksystemBillingRepresentativeMonthlyTotals", err),
      );
    } else {
      setTekSystemRepresentativeBillingMonthlyTotals([]);
    }

    const unsubAgentReports = listenTenantCollection("agentReports",
      (snap) => {
        const list = snap.docs.map((d) => d.data());
        setAgentReports(list);
      },
      (err) => handleSnapshotError("agentReports", err),
    );

    const unsubTornoEvents = listenTenantCollection("tornoEvents",
      (snap) => {
        const list = snap.docs.map((d) => d.data() as TornoEvent);
        setTornoEvents(list);
      },
      (err) => handleSnapshotError("tornoEvents", err),
    );

    const unsubMachineStops = listenTenantCollection("machineStops",
      (snap) => {
        const list = snap.docs.map((d) => d.data() as MachineStop);
        setMachineStops(list);
      },
      (err) => handleSnapshotError("machineStops", err),
    );

    const unsubMaintenanceOrders = listenTenantCollection("maintenanceOrders",
      (snap) => {
        const list = snap.docs.map((d) => ({ id: d.id, ...(d.data() as object) }) as MaintenanceOrder);
        setMaintenanceOrders(list);
      },
      (err) => handleSnapshotError("maintenanceOrders", err),
    );

    const unsubMaintenanceWorkLogs = listenTenantCollection("maintenanceWorkLogs",
      (snap) => {
        const list = snap.docs.map((d) => ({ id: d.id, ...(d.data() as object) }) as MaintenanceWorkLog);
        setMaintenanceWorkLogs(list);
      },
      (err) => handleSnapshotError("maintenanceWorkLogs", err),
    );

    const unsubMaintenanceAssets = listenTenantCollection("maintenanceAssets",
      (snap) => setMaintenanceAssets(snap.docs.map((d) => ({ id: d.id, ...(d.data() as object) }) as MaintenanceAsset)),
      (err) => handleSnapshotError("maintenanceAssets", err),
    );

    const unsubPreventiveMaintenancePlans = listenTenantCollection("preventiveMaintenancePlans",
      (snap) => setPreventiveMaintenancePlans(snap.docs.map((d) => ({ id: d.id, ...(d.data() as object) }) as PreventiveMaintenancePlan)),
      (err) => handleSnapshotError("preventiveMaintenancePlans", err),
    );

    const unsubPerformanceQuestions = listenTenantCollection("performanceQuestions",
      (snap) => {
        const list = snap.docs.map((d) => d.data() as PerformanceQuestion);
        setPerformanceQuestions(list);
      },
      (err) => handleSnapshotError("performanceQuestions", err),
    );

    const unsubPerformanceReviews = listenTenantCollection("performanceReviews",
      (snap) => {
        const list = snap.docs.map((d) => d.data() as PerformanceReview);
        setPerformanceReviews(list);
      },
      (err) => handleSnapshotError("performanceReviews", err),
    );

    const unsubAttendances = listenTenantCollection("attendances",
      (snap) => {
        const list = snap.docs.map((d) => d.data() as import("./types").AttendanceRecord);
        setAttendances(list);
      },
      (err) => handleSnapshotError("attendances", err),
    );

    const unsubLaserQuotes = listenTenantCollection("laserQuotes",
      (snap) => {
        const list = snap.docs.map((d) => d.data() as import("./types").LaserQuote);
        setLaserQuotes(list);
      },
      (err) => handleSnapshotError("laserQuotes", err),
    );

    const unsubTubularQuotes = listenTenantCollection("tubularQuotes",
      (snap) => {
        const list = snap.docs.map((d) => d.data() as TubularQuote);
        setTubularQuotes(list);
      },
      (err) => handleSnapshotError("tubularQuotes", err),
    );

    const unsubSheetStocks = listenTenantCollection("sheetStocks",
      (snap) => {
        const list = snap.docs.map((d) => d.data() as SheetStockEntry);
        setSheetStocks(list);
      },
      (err) => handleSnapshotError("sheetStocks", err),
    );

    const unsubSheetStockMovements = listenTenantCollection("sheetStockMovements",
      (snap) => {
        const list = snap.docs.map((d) => d.data() as SheetStockMovement);
        setSheetStockMovements(list);
      },
      (err) => handleSnapshotError("sheetStockMovements", err),
    );

    const unsubPrensaPending = listenTenantCollection("prensaPendingProductions",
      (snap) => {
        const list = snap.docs.map((d) => ({
          id: d.id,
          ...d.data(),
        })) as import("./types").PrensaPendingProduction[];
        setPrensaPendingProductions(list);
      },
      (err) => handleSnapshotError("prensaPendingProductions", err),
    );

    let unsubPriceHistories = () => {};
    if (
      currentUser &&
      (currentUser.role === "ADMIN" ||
        currentUser.role === "GERENCIA" ||
        currentUser.role === "REPRESENTANTE" ||
        currentUser.role === "PCP")
    ) {
      unsubPriceHistories = listenTenantCollection("priceHistories",
        (snap) =>
          setPriceHistories(snap.docs.map((d) => d.data() as ItemPriceHistory)),
        (err) => handleSnapshotError("priceHistories", err),
      );
    }

    syncRouteScopedListeners();

    firestoreListenerUnsubsRef.current = [
      unsubTenants,
      unsubUsers,
      unsubItems,
      unsubOrders,
      unsubLogs,
      unsubAttrs,
      unsubActivePacks,
      unsubNestTasks,
      unsubNotifications,
      unsubStocks,
      unsubStockLocations,
      unsubMovements,
      unsubEmployees,
      unsubEpiDistributions,
      unsubUniforms,
      unsubUniformDistributions,
      unsubCustomers,
      unsubSectors,
      unsubProductFlows,
      unsubBatches,
      unsubAgendas,
      unsubCoilPlans,
      unsubCargas,
      unsubExpeditionRoutes,
      unsubSchedules,
      unsubExtraHours,
      unsubSystemSettings,
      unsubTekSystemBillingMonthlyTotals,
      unsubTekSystemRepresentativeBillingMonthlyTotals,
      unsubAgentReports,
      unsubPriceHistories,
      unsubTornoEvents,
      unsubMachineStops,
      unsubMaintenanceOrders,
      unsubMaintenanceWorkLogs,
      unsubPerformanceQuestions,
      unsubPerformanceReviews,
      unsubAttendances,
      unsubLaserQuotes,
      unsubTubularQuotes,
      unsubSheetStocks,
      unsubSheetStockMovements,
      unsubPrensaPending,
    ];

    return () => {
      routeSubscriptionSyncRef.current = () => {};
      firestoreListenerUnsubsRef.current = [];
      window.removeEventListener("online", handleOnline);
      if (interval !== null) window.clearInterval(interval);
      if (firestoreReadRetryTimerRef.current) {
        clearTimeout(firestoreReadRetryTimerRef.current);
        firestoreReadRetryTimerRef.current = null;
      }
      firestoreReadPausedRef.current = false;
      unsubTenants();
      unsubUsers();
      unsubItems();
      unsubOrders();
      unsubLogs();
      unsubAttrs();
      unsubActivePacks();
      unsubNestTasks();
      unsubNotifications();
      unsubStocks();
      unsubStockLocations();
      unsubMovements();
      unsubEmployees();
      unsubEpiDistributions();
      unsubUniforms();
      unsubUniformDistributions();
      unsubCustomers();
      unsubSectors();
      unsubProductFlows();
      unsubBatches();
      unsubAgendas();
      unsubCoilPlans();
      unsubCargas();
      unsubExpeditionRoutes();
      unsubSchedules();
      unsubExtraHours();
      unsubSystemSettings();
      unsubTekSystemBillingMonthlyTotals();
      unsubTekSystemRepresentativeBillingMonthlyTotals();
      unsubAgentReports();
      unsubPriceHistories();
      unsubTornoEvents();
      unsubMachineStops();
      unsubMaintenanceOrders();
      unsubMaintenanceWorkLogs();
      unsubPerformanceQuestions();
      unsubPerformanceReviews();
      unsubAttendances();
      unsubLaserQuotes();
      unsubTubularQuotes();
      unsubSheetStocks();
      unsubSheetStockMovements();
      unsubPrensaPending();
    };
  }, [currentUser, isDemoMode, activeTenantId, firestoreRestartToken]);

  useEffect(() => {
    routeSubscriptionSyncRef.current();
  }, [activePath]);

  const addStockLocation = async (input: Omit<StockLocation, "id" | "tenantId" | "normalizedKey" | "createdAt">) => {
    const tenantId = activeTenantId;
    if (!tenantId || tenantId === "global") throw new Error("Selecione uma empresa para cadastrar o endereço.");
    const coordinates = [input.warehouse, input.aisle, input.shelf, input.position].map((value) => String(value || "").trim().replace(/\s+/g, " "));
    if (coordinates.some((value) => !value)) throw new Error("Preencha depósito, rua, prateleira e posição.");
    if (coordinates.some((value) => value.length > 40)) throw new Error("Cada parte do endereço deve ter até 40 caracteres.");
    const normalizedKey = JSON.stringify(coordinates.map(normalizeStockLocationCoordinate));
    const id = stockLocationKey(tenantId, { warehouse: coordinates[0], aisle: coordinates[1], shelf: coordinates[2], position: coordinates[3] });
    const location: StockLocation = {
      id,
      tenantId,
      warehouse: coordinates[0],
      aisle: coordinates[1],
      shelf: coordinates[2],
      position: coordinates[3],
      normalizedKey,
      createdAt: Date.now(),
      createdBy: currentUser?.id,
    };
    if (isDemoMode) {
      setStockLocations((previous) => previous.some((entry) => entry.id === id) ? previous : [...previous, location]);
      return location;
    }
    const locationRef = doc(db, "stockLocations", id);
    const matchingLocations = await getDocs(query(
      collection(db, "stockLocations"),
      where("tenantId", "==", tenantId),
      where("normalizedKey", "==", normalizedKey),
    ));
    const existing = matchingLocations.docs.find((entry) => entry.id === id)?.data() as StockLocation | undefined;
    if (existing && (existing.tenantId !== tenantId || existing.normalizedKey !== normalizedKey)) {
      throw new Error("O identificador do endereço já está ocupado por outro cadastro.");
    }
    const savedLocation = existing || location;
    if (!existing) await setDoc(locationRef, cleanUndefined(location));
    setStockLocations((previous) => previous.some((entry) => entry.id === id) ? previous.map((entry) => entry.id === id ? savedLocation : entry) : [...previous, savedLocation]);
    return savedLocation;
  };

  const applyStockOperation = async (operation: StockOperation) => {
    if (!activeTenantId || activeTenantId === "global" || operation.tenantId !== activeTenantId) {
      throw new Error("A empresa da movimentação não corresponde à empresa ativa.");
    }
    const tenantOperationPrefix = `${activeTenantId}~`;
    const scopedOperation = operation.operationId.startsWith(tenantOperationPrefix)
      ? operation
      : { ...operation, operationId: `${tenantOperationPrefix}${operation.operationId}` };
    const localItem = items.find((item) => Number(item.id) === Number(operation.stock.itemId));
    if (localItem && getItemUnit(localItem).toLocaleUpperCase("pt-BR") !== String(operation.unit || "").trim().toLocaleUpperCase("pt-BR")) {
      throw new Error(`A unidade informada (${operation.unit || "sem unidade"}) não corresponde à unidade do cadastro (${getItemUnit(localItem)}).`);
    }
    if (isDemoMode) {
      const currentState = {
        stocks: Object.fromEntries(stocks.map((stock) => [stock.id, stock])),
        locations: Object.fromEntries(stockLocations.map((location) => [location.id, location])),
        movements: Object.fromEntries(stockMovements.map((movement) => [movement.id, movement])),
      };
      const nextState = applyStockOperationToMemoryState(currentState, scopedOperation);
      setStocks(Object.values(nextState.stocks));
      setStockMovements(Object.values(nextState.movements));
      if (scopedOperation.reversalOfId) {
        const original = nextState.movements[scopedOperation.reversalOfId];
        if (original) {
          setStockMovements((previous) => previous.map((movement) => movement.id === original.id ? original : movement));
        }
      }
      return nextState.movements[scopedOperation.operationId];
    }

    const fingerprint = stockOperationFingerprint(scopedOperation);
    const stockRef = doc(db, "stocks", scopedOperation.stock.id);
    const itemRef = doc(db, "items", String(scopedOperation.stock.itemId));
    const operationRef = doc(db, "stock_movements", scopedOperation.operationId);
    const sourceRef = scopedOperation.sourceLocationId ? doc(db, "stockLocations", scopedOperation.sourceLocationId) : null;
    const destinationRef = scopedOperation.destinationLocationId ? doc(db, "stockLocations", scopedOperation.destinationLocationId) : null;
    const restoreLocationRefs = (scopedOperation.restoreLocationAllocations || []).map((allocation) => [allocation.locationId, doc(db, "stockLocations", allocation.locationId)] as const);
    const originalRef = scopedOperation.reversalOfId ? doc(db, "stock_movements", scopedOperation.reversalOfId) : null;

    const committedPlan = await runTransaction(db, async (transaction) => {
      const existingOperationSnapshot = await transaction.get(operationRef);
      if (existingOperationSnapshot.exists()) {
        const existing = existingOperationSnapshot.data() as StockMovement;
        if (existing.tenantId === activeTenantId && existing.operationFingerprint === fingerprint) return null;
        throw new Error("O identificador desta movimentação já foi usado com outros dados.");
      }

      const itemSnapshot = await transaction.get(itemRef);
      const stockSnapshot = await transaction.get(stockRef);
      const sourceSnapshot = sourceRef ? await transaction.get(sourceRef) : null;
      const destinationSnapshot = destinationRef ? await transaction.get(destinationRef) : null;
      const restoreLocationSnapshots = await Promise.all(restoreLocationRefs.map(([, reference]) => transaction.get(reference)));
      const originalSnapshot = originalRef ? await transaction.get(originalRef) : null;
      if (!itemSnapshot.exists() || (itemSnapshot.data() as Item).tenantId !== activeTenantId) {
        throw new Error("O item não pertence à empresa ativa ou não está disponível.");
      }
      const storedItem = itemSnapshot.data() as Item;
      if (getItemUnit(storedItem).toLocaleUpperCase("pt-BR") !== String(operation.unit || "").trim().toLocaleUpperCase("pt-BR")) {
        throw new Error(`A unidade da operação (${operation.unit || "sem unidade"}) não corresponde ao cadastro (${getItemUnit(storedItem)}).`);
      }
      const currentStock = stockSnapshot.exists() ? stockSnapshot.data() as StockEntry : undefined;
      if (currentStock && currentStock.tenantId !== activeTenantId) throw new Error("O saldo pertence a outra empresa.");
      const locations: Record<string, StockLocation> = {};
      if (sourceSnapshot?.exists()) locations[operation.sourceLocationId!] = sourceSnapshot.data() as StockLocation;
      if (destinationSnapshot?.exists()) locations[operation.destinationLocationId!] = destinationSnapshot.data() as StockLocation;
      restoreLocationSnapshots.forEach((snapshot, index) => {
        if (snapshot.exists()) locations[restoreLocationRefs[index][0]] = snapshot.data() as StockLocation;
      });
      if (originalRef) {
        if (!originalSnapshot?.exists()) throw new Error("A movimentação original não existe para estorno.");
        const original = originalSnapshot.data() as StockMovement;
        if (original.tenantId !== activeTenantId) throw new Error("A movimentação original pertence a outra empresa.");
        if (original.reversedByOperationId) throw new Error("Esta movimentação já foi estornada.");
      }
      const plan = buildStockOperationPlan({ currentStock, operation: scopedOperation, locations });
      transaction.set(stockRef, cleanUndefined({ ...plan.stock, tenantId: activeTenantId }));
      for (const movement of plan.movements) {
        transaction.set(doc(db, "stock_movements", movement.id), cleanUndefined({ ...movement, tenantId: activeTenantId }));
      }
      if (originalRef) transaction.update(originalRef, { reversedByOperationId: scopedOperation.operationId });
      return plan;
    });

    if (!committedPlan) return undefined;
    setStocks((previous) => {
      const index = previous.findIndex((stock) => stock.id === committedPlan.stock.id);
      return index < 0 ? [...previous, { ...committedPlan.stock, tenantId: activeTenantId }] : previous.map((stock, position) => position === index ? { ...committedPlan.stock, tenantId: activeTenantId } : stock);
    });
    setStockMovements((previous) => {
      const next = [...previous];
      for (const movement of committedPlan.movements) {
        const index = next.findIndex((entry) => entry.id === movement.id);
        const saved = { ...movement, tenantId: activeTenantId };
        if (index < 0) next.unshift(saved);
        else next[index] = saved;
      }
      if (scopedOperation.reversalOfId) {
        const index = next.findIndex((entry) => entry.id === scopedOperation.reversalOfId);
        if (index >= 0) next[index] = { ...next[index], reversedByOperationId: scopedOperation.operationId };
      }
      return next;
    });
    return committedPlan.movements[0];
  };

  const getStockOperationsForOrder = async (orderId: number) => {
    const referenceId = `order:${orderId}`;
    if (isDemoMode) return stockMovements.filter((movement) => movement.referenceId === referenceId);
    const snapshot = await getDocs(query(
      collection(db, "stock_movements"),
      where("tenantId", "==", activeTenantId),
      where("referenceId", "==", referenceId),
    ));
    return snapshot.docs.map((entry) => entry.data() as StockMovement)
      .filter((movement) => movement.tenantId === activeTenantId);
  };

  const reverseStockOperation = async (operationId: string, loadedOriginal?: StockMovement) => {
    const original = loadedOriginal || stockMovements.find((movement) => movement.operationId === operationId || movement.id === operationId);
    if (!original) throw new Error("A movimentação não foi encontrada no histórico carregado.");
    if (original.id !== (original.operationId || original.id)) throw new Error("Selecione a movimentação principal para estornar.");
    const stock = stocks.find((entry) => entry.itemId === original.itemId && entry.color === original.color && entry.size === original.size && entry.variation === original.variation && (entry.stage || "ACABADO") === (original.stage || "ACABADO"));
    if (!stock) throw new Error("O saldo do item não foi encontrado para o estorno.");
    const reversal = createStockReversalOperation({
      original,
      operationId: `reversal_${operationId}`,
      tenantId: activeTenantId,
      stock,
      timestamp: Date.now(),
    });
    return applyStockOperation(reversal);
  };

  const applyInvoicedStockExit = async (input: {
    order: Pick<Order, "id" | "itemId" | "orderCode" | "color" | "size" | "variation" | "customerName">;
    quantity: number;
    operationId: string;
    releaseSalesReservationQuantity?: number;
    operatorName?: string;
  }) => {
    const { order, quantity, operationId, releaseSalesReservationQuantity = 0, operatorName } = input;
    const resolved = resolveStockForOrder(filteredStocks, order, "ACABADO");
    if (!resolved.stock) {
      if (resolved.candidateCount > 0) {
        throw new Error(resolved.ambiguous
          ? "Há mais de um saldo compatível para este item. Confira as variações no estoque antes de faturar."
          : "O item tem saldo cadastrado, mas cor, tamanho ou variação do pedido não correspondem. Confira o cadastro antes de faturar.");
      }
      return null;
    }
    const item = filteredItems.find((candidate) => Number(candidate.id) === Number(order.itemId));
    await applyStockOperation({
      operationId,
      tenantId: activeTenantId,
      kind: "SAIDA",
      stock: resolved.stock,
      quantity,
      unit: getItemUnit(item, order),
      consumesSalesReservation: true,
      releaseSalesReservationQuantity,
      timestamp: Date.now(),
      operatorName,
      description: `Saída por faturamento do Pedido ${order.orderCode} (Cliente: ${order.customerName})`,
      referenceId: `order:${order.id}`,
    });
    return resolved.stock;
  };

  const updateStocks = async (updatedStocks: StockEntry[]) => {
    const normalizedUpdates = updatedStocks.map((updated) => {
      const current = stocks.find((stock) => stock.id === updated.id);
      return reconcileLocationBalancesAfterQuantityChange(current, updated);
    });
    const changed = normalizedUpdates.filter((updated) => {
      const current = stocks.find((s) => s.id === updated.id);
      if (!current) return true;
      return JSON.stringify(current) !== JSON.stringify(updated);
    });
    if (changed.length === 0) {
      console.log("updateStocks: No stocks actually changed. Skipping write.");
      return;
    }
    for (const updated of changed) {
      const current = stocks.find((stock) => stock.id === updated.id);
      if (!current) continue;
      const currentQuantity = Number(current.quantity) || 0;
      const nextQuantity = Number(updated.quantity) || 0;
      if (
        nextQuantity < currentQuantity &&
        exceedsPlanningReservation(current, currentQuantity - nextQuantity)
      ) {
        throw new Error(planningReservationWarning(current, currentQuantity - nextQuantity));
      }
    }
    const changedWithTenant = changed.map((s) => ({ ...s, tenantId: activeTenantId }));

    setStocks((prev) => {
      const copy = [...prev];
      changedWithTenant.forEach((upd) => {
        const idx = copy.findIndex((s) => s.id === upd.id);
        if (idx >= 0) {
          copy[idx] = { ...copy[idx], ...upd };
        } else {
          copy.push(upd as StockEntry);
        }
      });
      return copy;
    });

    await enqueueAction("UPDATE_STOCKS", { stocks: changedWithTenant });
    runSync();
  };

  const addItem = async (item: Omit<Item, "id">) => {
    const id = getUniqueNumericId();
    await runWrite("Cadastrar Item", async () => {
      await setDoc(
        doc(db, "items", id.toString()),
        cleanUndefined({ ...item, id, tenantId: activeTenantId }),
      );
    });
    return id;
  };

  const updateItem = async (updatedItem: Item) => {
    const current = items.find((i) => i.id === updatedItem.id);
    const itemToSave = { ...updatedItem, tenantId: activeTenantId };
    if (current && JSON.stringify(current) === JSON.stringify(itemToSave)) {
      return;
    }
    await runWrite("Atualizar Item", async () => {
      await setDoc(
        doc(db, "items", updatedItem.id.toString()),
        cleanUndefined(itemToSave),
        { merge: true },
      );
    });
  };

  const deleteItem = async (id: number) => {
    await runWrite("Excluir Item", async () => {
      await safeDeleteDoc(doc(db, "items", id.toString()));
    });
  };

  const addOrder = async (order: Omit<Order, "id">) => {
    const id = getUniqueNumericId();
    let updatedOrder = { ...order, tenantId: (order as any).tenantId || activeTenantId };

    if (updatedOrder.representativeName) {
      const searchName = updatedOrder.representativeName.toLowerCase();
      if (searchName.includes("mapefor")) {
        updatedOrder.representativeName = "Danilo Representante";
        updatedOrder.representativeId = "representante_danilo";
      } else {
        const rep = users.find(
          (u) =>
            u.role === "REPRESENTANTE" &&
            (u.name.toLowerCase().includes(searchName) ||
              searchName.includes(u.name.toLowerCase())),
        );
        if (rep) {
          updatedOrder.representativeId = rep.id;
        }
      }
    }

    await runWrite("Adicionar Pedido", async () => {
      await setDoc(
        doc(db, "orders", id.toString()),
        cleanUndefined({ ...updatedOrder, id }),
      );
    });

    if (updatedOrder.representativeId) {
      addNotification({
        message: `Novo pedido #${updatedOrder.orderCode} recebido para o cliente ${updatedOrder.customerName}.`,
        read: false,
        type: "novo_pedido",
        recipientId: updatedOrder.representativeId,
        orderId: id,
        details: {
          customerName: updatedOrder.customerName,
          status: updatedOrder.status,
        },
      });
    }
    return id;
  };

  const addOrders = async (ordersToAdd: Omit<Order, "id">[]) => {
    if (ordersToAdd.length === 0) return [] as number[];

    const preparedOrders = ordersToAdd.map((order) => {
      const id = getUniqueNumericId();
      const updatedOrder = {
        ...order,
        tenantId: (order as any).tenantId || activeTenantId,
      };

      if (updatedOrder.representativeName) {
        const searchName = updatedOrder.representativeName.toLowerCase();
        if (searchName.includes("mapefor")) {
          updatedOrder.representativeName = "Danilo Representante";
          updatedOrder.representativeId = "representante_danilo";
        } else {
          const rep = users.find(
            (user) =>
              user.role === "REPRESENTANTE" &&
              (user.name.toLowerCase().includes(searchName) ||
                searchName.includes(user.name.toLowerCase())),
          );
          if (rep) updatedOrder.representativeId = rep.id;
        }
      }

      return { id, order: updatedOrder };
    });

    await runWrite("Adicionar Pedidos", async () => {
      // Firestore accepts up to 500 operations per batch. Normal orders use one
      // commit, so all products in the same order appear together.
      for (let start = 0; start < preparedOrders.length; start += 450) {
        const batch = writeBatch(db);
        preparedOrders.slice(start, start + 450).forEach(({ id, order }) => {
          batch.set(
            doc(db, "orders", id.toString()),
            cleanUndefined({ ...order, id }),
          );
        });
        await batch.commit();
      }
    });

    preparedOrders.forEach(({ id, order }) => {
      if (order.representativeId) {
        void addNotification({
          message: `Novo pedido #${order.orderCode} recebido para o cliente ${order.customerName}.`,
          read: false,
          type: "novo_pedido",
          recipientId: order.representativeId,
          orderId: id,
          details: {
            customerName: order.customerName,
            status: order.status,
          },
        }).catch((error) => {
          console.error("Não foi possível criar a notificação do representante:", error);
        });
      }
    });

    return preparedOrders.map(({ id }) => id);
  };

  const deleteOrder = async (id: number) => {
    await runWrite("Excluir Pedido", async () => {
      // 1. Delete order doc
      await safeDeleteDoc(doc(db, "orders", id.toString()));

      // 2. Cascade delete steps linked to this order
      const matchingSteps = (filteredProductionSteps || []).filter(
        (s) => Number(s.orderId) === Number(id)
      );
      for (const s of matchingSteps) {
        if (s.id) {
          await safeDeleteDoc(doc(db, "productionSteps", s.id.toString()));
        }
      }

      // 3. Cascade delete logs linked to this order
      const matchingLogs = (filteredLogs || []).filter(
        (l) => Number(l.orderId) === Number(id)
      );
      for (const l of matchingLogs) {
        if (l.id) {
          await safeDeleteDoc(doc(db, "logs", l.id.toString()));
        }
      }

      // 4. Remove order ID from any production batches
      const matchingBatches = (filteredProductionBatches || []).filter((b) =>
        (b.orderIds || []).some((oid) => Number(oid) === Number(id))
      );
      for (const b of matchingBatches) {
        const updatedOrderIds = (b.orderIds || []).filter(
          (oid) => Number(oid) !== Number(id)
        );
        if (updatedOrderIds.length === 0) {
          await safeDeleteDoc(doc(db, "productionBatches", b.id.toString()));
        } else {
          await setDoc(
            doc(db, "productionBatches", b.id.toString()),
            { orderIds: updatedOrderIds },
            { merge: true }
          );
        }
      }
    });
  };

  const updateOrders = async (updatedOrders: Order[] | Order) => {
    const list = Array.isArray(updatedOrders) ? updatedOrders : [updatedOrders];
    const normalizedList = list.map((o) => {
      let updated = { ...o };
      const current = orders.find((candidate) => candidate.id === o.id);
      if (current?.status === "CANCELADO" && (current as any).teksystemLifecycleAction) {
        updated.status = "CANCELADO";
        updated.isActive = false;
      }
      if (updated.representativeName) {
        const searchName = updated.representativeName.toLowerCase();
        if (searchName.includes("mapefor")) {
          updated.representativeName = "Danilo Representante";
          updated.representativeId = "representante_danilo";
        }
      }
      return updated;
    });

    const changed = normalizedList.filter((updated) => {
      const current = orders.find((o) => o.id === updated.id);
      if (!current) return true;
      return JSON.stringify(current) !== JSON.stringify(updated);
    });
    if (changed.length === 0) {
      console.log("updateOrders: No orders actually changed. Skipping write.");
      return;
    }
    const changedWithTenant = changed.map((o) => ({
      tenantId: activeTenantId,
      ...o,
    }));
    await enqueueAction("UPDATE_ORDERS", { orders: changedWithTenant });
    runSync();
  };

  const syncProductionBatchFulfillment = async (updatedOrders: Order[] | Order) => {
    if (isDemoMode) return;
    const updates = Array.isArray(updatedOrders) ? updatedOrders : [updatedOrders];
    const updatedOrderIds = new Set(updates.map((order) => order.id));
    if (updatedOrderIds.size === 0) return;

    const latestOrdersById = new Map<number, Order>(
      orders.map((order): [number, Order] => [order.id, order]),
    );
    updates.forEach((order) => latestOrdersById.set(order.id, order));

    const isFullyFulfilled = (order: Order | undefined) => {
      if (!order) return false;
      const totalQuantity = Number(order.totalQuantity) || 0;
      return (
        order.status === "FATURADO" ||
        order.status === "EMBALADO" ||
        (totalQuantity > 0 &&
          ((Number(order.packedQuantity) || 0) >= totalQuantity ||
            (Number(order.invoicedQuantity) || 0) >= totalQuantity))
      );
    };

    for (const batch of filteredProductionBatches) {
      if (!batch.orderIds.some((orderId) => updatedOrderIds.has(orderId))) continue;

      const checkedIds = new Set(batch.checkedOrderIds || []);
      const autoCompletedIds = new Set(batch.autoCompletedOrderIds || []);
      const newlyCompleted: number[] = [];
      const reopened: number[] = [];

      for (const orderId of batch.orderIds) {
        const order = latestOrdersById.get(orderId);
        if (isFullyFulfilled(order)) {
          if (!checkedIds.has(orderId)) {
            checkedIds.add(orderId);
            autoCompletedIds.add(orderId);
            newlyCompleted.push(orderId);
          }
        } else if (autoCompletedIds.has(orderId)) {
          checkedIds.delete(orderId);
          autoCompletedIds.delete(orderId);
          reopened.push(orderId);
        }
      }

      const requiredOrderIds = batch.orderIds.filter(
        (orderId) => latestOrdersById.get(orderId)?.status !== "CANCELADO",
      );
      const isBatchComplete = requiredOrderIds.length > 0 && requiredOrderIds.every(
        (orderId) => checkedIds.has(orderId) || isFullyFulfilled(latestOrdersById.get(orderId)),
      );

      let nextStatus = batch.status;
      let autoCompletedByFulfillment = batch.autoCompletedByFulfillment || false;
      let statusBeforeAutoCompletion = batch.statusBeforeAutoCompletion;
      if (isBatchComplete && batch.status !== "CONCLUIDO") {
        statusBeforeAutoCompletion = batch.status === "EM_PRODUCAO" ? "EM_PRODUCAO" : "PENDENTE";
        nextStatus = "CONCLUIDO";
        autoCompletedByFulfillment = true;
      } else if (!isBatchComplete && batch.autoCompletedByFulfillment) {
        nextStatus = batch.statusBeforeAutoCompletion || "PENDENTE";
        autoCompletedByFulfillment = false;
      }

      const batchRef = doc(db, "productionBatches", String(batch.id));
      if (reopened.length > 0) {
        await updateDocFirebase(batchRef, {
          checkedOrderIds: arrayRemove(...reopened),
          autoCompletedOrderIds: arrayRemove(...reopened),
        });
      }
      if (newlyCompleted.length > 0) {
        await updateDocFirebase(batchRef, {
          checkedOrderIds: arrayUnion(...newlyCompleted),
          autoCompletedOrderIds: arrayUnion(...newlyCompleted),
        });
      }

      const statusChanged = nextStatus !== batch.status;
      const fulfillmentStateChanged =
        autoCompletedByFulfillment !== Boolean(batch.autoCompletedByFulfillment) ||
        statusBeforeAutoCompletion !== batch.statusBeforeAutoCompletion;
      if (statusChanged || fulfillmentStateChanged) {
        await updateDocFirebase(batchRef, {
          ...(statusChanged ? { status: nextStatus } : {}),
          autoCompletedByFulfillment,
          statusBeforeAutoCompletion: statusBeforeAutoCompletion || null,
        });
      }

      if (newlyCompleted.length > 0 || reopened.length > 0 || statusChanged || fulfillmentStateChanged) {
        setProductionBatches((previous) => previous.map((candidate) =>
          candidate.id === batch.id
            ? {
                ...candidate,
                checkedOrderIds: Array.from(checkedIds),
                autoCompletedOrderIds: Array.from(autoCompletedIds),
                status: nextStatus,
                autoCompletedByFulfillment,
                statusBeforeAutoCompletion,
              }
            : candidate,
        ));
      }
    }
  };

  const addNestTasks = async (tasks: any[]) => {
    if (isDemoMode) return;
    const batch = writeBatch(db);
    const now = Date.now();
    const groupIdsByName = new Map<string, string>();
    tasks.forEach((t, i) => {
      const id = now + i;
      const normalizedNestName = String(t.nestName || "").trim().toLocaleLowerCase("pt-BR");
      const nestGroupId = t.nestGroupId || groupIdsByName.get(normalizedNestName) ||
        `nest-${now}-${Math.random().toString(36).slice(2, 10)}`;
      groupIdsByName.set(normalizedNestName, nestGroupId);
      const fullTask: NestTask = {
        cutQuantity: 0,
        status: "PLANEJAMENTO",
        isActive: true,
        ...t,
        nestGroupId,
        tenantId: activeTenantId,
        id,
        createdAt: t.createdAt || now,
      };
      batch.set(doc(db, "nestTasks", id.toString()), cleanUndefined(fullTask));
    });
    await batch.commit();
  };

  const updateNestTasks = async (updated: NestTask[]) => {
    const changed = updated.filter((updatedTask) => {
      const current = nestTasks.find((t) => t.id === updatedTask.id);
      if (!current) return true;
      return JSON.stringify(current) !== JSON.stringify(updatedTask);
    });
    if (changed.length === 0) {
      console.log(
        "updateNestTasks: No nestTasks actually changed. Skipping write.",
      );
      return;
    }
    const changedWithTenant = changed.map((t) => ({
      tenantId: activeTenantId,
      ...t,
    }));
    await enqueueAction("UPDATE_NEST_TASKS", { tasks: changedWithTenant });
    runSync();
  };

  const deleteNestTask = async (id: number) => {
    await safeDeleteDoc(doc(db, "nestTasks", id.toString()));
  };

  const updateUser = async (id: string, partial: Partial<User>) => {
    if (isDemoMode) return;
    const existingUser = users.find((user) => user.id === id);
    const isSelf = currentUser?.id === id;
    const payload = isSelf
      ? { id, ...partial }
      : { ...(existingUser || {}), ...partial, id, tenantId: partial.tenantId || existingUser?.tenantId || activeTenantId };
    const result = await callAuthenticatedApi("/api/users", isSelf ? "PATCH" : "PUT", payload);
    setUsers((previous) => previous.map((user) => user.id === id
      ? { ...user, ...(isSelf ? partial : result.user || payload), password: undefined }
      : user));
  };

  const addUser = async (user: any) => {
    if (isDemoMode) return;
    const newId = String(user.id || `user_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`).trim().toLowerCase();
    const tenantToAssign = user.tenantId || activeTenantId;
    const payload = { ...user, id: newId, tenantId: tenantToAssign };
    const result = await callAuthenticatedApi("/api/users", "POST", payload);
    setUsers((previous) => previous.some((user) => user.id === newId) ? previous : [...previous, result.user as User]);
  };

  const deleteUser = async (id: string) => {
    if (isDemoMode) return;
    await callAuthenticatedApi(`/api/users?id=${encodeURIComponent(id)}`, "DELETE", { id });
    setUsers((previous) => previous.filter((user) => user.id !== id));
  };

  const completeProductionInBatch = async (
    batchId: number,
    itemId: number,
    color?: string,
    size?: string,
    variation?: string,
    customName?: string,
  ) => {
    try {
      const b = productionBatches.find((batch) => batch.id === batchId);
      if (!b) return;

      const batchOrders = orders.filter((o) => b.orderIds.includes(o.id));
      const matchingOrders = batchOrders.filter((order) => {
        if (itemId && itemId !== 0) {
          const matchesId = order.itemId === itemId;
          const matchesColor =
            !color ||
            color === "-" ||
            !order.color ||
            order.color === "-" ||
            order.color === color;
          const matchesSize =
            !size ||
            size === "-" ||
            !order.size ||
            order.size === "-" ||
            order.size === size;
          const matchesVariation =
            !variation ||
            variation === "-" ||
            !order.variation ||
            order.variation === "-" ||
            order.variation === variation;
          return matchesId && matchesColor && matchesSize && matchesVariation;
        } else if (customName) {
          const packName = customName.toLowerCase().trim();
          const orderName = (order.customProductName || "")
            .toLowerCase()
            .trim();
          return (
            packName &&
            orderName &&
            (orderName.includes(packName) || packName.includes(orderName))
          );
        }
        return false;
      });

      if (matchingOrders.length > 0) {
        const updatedChecked = [...(b.checkedOrderIds || [])];
        matchingOrders.forEach((mo) => {
          if (!updatedChecked.includes(mo.id)) {
            updatedChecked.push(mo.id);
          }
        });

        const allChecked = b.orderIds.every((oid) =>
          updatedChecked.includes(oid),
        );
        const updatedStatus = allChecked ? "CONCLUIDO" : b.status;

        await setDoc(
          doc(db, "productionBatches", b.id.toString()),
          {
            checkedOrderIds: arrayUnion(...matchingOrders.map((order) => order.id)),
            ...(allChecked ? { status: updatedStatus } : {}),
          },
          { merge: true },
        );
        console.log(
          `[BatchAutoCompleter] Lote ${b.name}: Itens finalizados automáticamente:`,
          matchingOrders.map((mo) => mo.id),
        );
      }
    } catch (e) {
      console.error("Erro ao auto-concluir lote:", e);
    }
  };

  const addActivePack = async (packInput: ActiveTask) => {
    const pack = { ...packInput };
    pack.tenantId = activeTenantId;
    if (!pack.id) {
      pack.id = Date.now() + Math.floor(Math.random() * 1000);
    }
    try {
      const matchBatch = pack.associatedBatchId
        ? undefined
        : productionBatches.find((b) => {
            if (b.status === "CONCLUIDO") return false;

            const batchOrders = orders.filter((o) => b.orderIds.includes(o.id));
            return batchOrders.some((order) => {
              const isLiberated = b.liberatedOrderIds?.includes(order.id);
              if (!isLiberated) return false;

              if (pack.itemId && pack.itemId !== 0) {
                const matchesId = order.itemId === pack.itemId;
                const matchesColor =
                  !pack.color ||
                  pack.color === "-" ||
                  !order.color ||
                  order.color === "-" ||
                  order.color === pack.color;
                const matchesSize =
                  !pack.size ||
                  pack.size === "-" ||
                  !order.size ||
                  order.size === "-" ||
                  order.size === pack.size;
                const matchesVariation =
                  !pack.variation ||
                  pack.variation === "-" ||
                  !order.variation ||
                  order.variation === "-" ||
                  order.variation === pack.variation;
                return matchesId && matchesColor && matchesSize && matchesVariation;
              } else {
                const packName = (pack.customProductName || pack.partName || "")
                  .toLowerCase()
                  .trim();
                const orderName = (order.customProductName || "")
                  .toLowerCase()
                  .trim();
                return (
                  packName &&
                  orderName &&
                  (orderName.includes(packName) || packName.includes(orderName))
                );
              }
            });
          });

      if (matchBatch) {
        const confirmMsg = `Aba de Confirmação:\nIdentificamos que este item pertence ao Lote "${matchBatch.name}" (liberado pela gerência/PCP).\nDeseja associar o início deste trabalho a este lote?`;
        if (window.confirm(confirmMsg)) {
          pack.associatedBatchId = matchBatch.id;
          pack.associatedBatchName = matchBatch.name;
        }
      }
    } catch (err) {
      console.error("Erro ao verificar lote associado:", err);
    }

    await enqueueAction("ADD_ACTIVE_PACK", { pack });
    runSync();
  };

  const removeActivePack = async (id: number, skipAutoConcludeBatch?: boolean) => {
    const pack = activePacks.find((p) => p.id === id);
    const isEmbalagem = pack?.type === "EMBALAGEM";

    if (pack && !skipAutoConcludeBatch) {
      if (pack.associatedBatchId) {
        await completeProductionInBatch(
          pack.associatedBatchId,
          pack.itemId,
          pack.color,
          pack.size,
          pack.variation,
          pack.customProductName || pack.partName,
        );
      } else {
        try {
          const matchBatch = productionBatches.find((b) => {
            if (b.status === "CONCLUIDO") return false;
            const batchOrders = orders.filter((o) => b.orderIds.includes(o.id));
            return batchOrders.some((order) => {
              const isLiberated = b.liberatedOrderIds?.includes(order.id);
              if (!isLiberated) return false;
              if (pack.itemId && pack.itemId !== 0) {
                return (
                  order.itemId === pack.itemId &&
                  (!pack.color ||
                    pack.color === "-" ||
                    !order.color ||
                    order.color === "-" ||
                    order.color === pack.color) &&
                  (!pack.size ||
                    pack.size === "-" ||
                    !order.size ||
                    order.size === "-" ||
                    order.size === pack.size) &&
                  (!pack.variation ||
                    pack.variation === "-" ||
                    !order.variation ||
                    order.variation === "-" ||
                    order.variation === pack.variation)
                );
              } else {
                const packName = (pack.customProductName || pack.partName || "")
                  .toLowerCase()
                  .trim();
                const orderName = (order.customProductName || "")
                  .toLowerCase()
                  .trim();
                return (
                  packName &&
                  orderName &&
                  (orderName.includes(packName) || packName.includes(orderName))
                );
              }
            });
          });
          if (matchBatch) {
            await completeProductionInBatch(
              matchBatch.id,
              pack.itemId,
              pack.color,
              pack.size,
              pack.variation,
              pack.customProductName || pack.partName,
            );
          }
        } catch (err) {
          console.error("Erro na auto-conclusão automática:", err);
        }
      }
    }

    await enqueueAction("REMOVE_ACTIVE_PACK", {
      id,
      isEmbalagem,
      tenantId: activeTenantId,
    });
    runSync();
  };

  const addLogs = async (newLogs: ProductionLog[]) => {
    let earnedPoints = 0;
    const stockUpdates: StockEntry[] = [...stocks];
    const stockMovementsToAdd: Omit<StockMovement, "id" | "timestamp">[] = [];

    // Calcula pontos ganhos com esses logs, and update inventory if not skipped
    newLogs.forEach((log) => {
      // Points are still important to calculate even if we skip inventory here?
      // Actually, if we are just splitting a log, we shouldn't recount points either!
      if (log.skipInventoryUpdate) return;

      const qty =
        (log.quantityProcessed || 0) +
        (log.quantityCut || 0) +
        (log.quantityPainted || 0) +
        (log.quantityPacked || 0);
      if (qty > 0) {
        let itemId: number | undefined;
        let color = log.paintedColor || "";
        let size = "";
        let variation = "";

        if (log.type === "CORTE_LASER" && log.orderId) {
          const nestTask = nestTasks.find((t) => t.id === log.orderId);
          if (nestTask) {
            const itemsWithSameName = items.filter((i) =>
              i.name.toLowerCase().includes(nestTask.partName.toLowerCase()),
            );
            itemId = itemsWithSameName[0]?.id;
            size = nestTask.size || "";
          }
        } else if (log.orderId) {
          const order = orders.find((o) => o.id === log.orderId);
          if (order) {
            itemId = order.itemId;
            color = color || order.color || "";
            size = order.size || "";
            variation = order.variation || "";
          }
        } else if (log.parentItemId) {
          itemId = log.parentItemId;
        } else if (log.customProductName) {
          const matched = items.find(
            (i) =>
              i.name.toLowerCase() === log.customProductName?.toLowerCase(),
          );
          if (matched) itemId = matched.id;
        }

        if (itemId) {
          const item = items.find((i) => i.id === itemId);
          if (item) {
            if (item.productionPoints) {
              earnedPoints += item.productionPoints * qty;
            }

            // If it is a Piece: result in standard/intermediate stock entry
            if (item.type === "PECA") {
              const stockId = `${item.id}|${color}|||INTERMEDIARIO`;
              const existingIdx = stockUpdates.findIndex(
                (s) => s.id === stockId,
              );
              if (existingIdx >= 0) {
                stockUpdates[existingIdx] = {
                  ...stockUpdates[existingIdx],
                  quantity: stockUpdates[existingIdx].quantity + qty,
                };
              } else {
                stockUpdates.push({
                  id: stockId,
                  itemId: item.id,
                  color: color,
                  size: size,
                  variation: variation,
                  quantity: qty,
                  stage: "INTERMEDIARIO",
                });
              }
              stockMovementsToAdd.push({
                itemId: item.id,
                color: color,
                size: size,
                variation: variation,
                quantity: qty,
                type: "ENTRADA",
                description: `Produção de Peça finalizada: ${qty} un. (Setor/Fluxo: ${log.type || "Processo"})`,
              });
            } else {
              // If it is a Product: consume its pieces from intermediate stock (BOM)
              if (item.components && item.components.length > 0) {
                item.components.forEach((comp) => {
                  const compItem = items.find((i) => i.id === comp.itemId);
                  if (!compItem) return;

                  const consumeQty = comp.quantity * qty;
                  const compStockId = `${comp.itemId}|${color}|||INTERMEDIARIO`;
                  const existingIdx = stockUpdates.findIndex(
                    (s) => s.id === compStockId,
                  );

                  if (existingIdx >= 0) {
                    stockUpdates[existingIdx] = {
                      ...stockUpdates[existingIdx],
                      quantity: Math.max(
                        0,
                        stockUpdates[existingIdx].quantity - consumeQty,
                      ),
                    };
                  } else {
                    stockUpdates.push({
                      id: compStockId,
                      itemId: comp.itemId,
                      color: color,
                      size: "",
                      variation: "",
                      quantity: 0,
                      stage: "INTERMEDIARIO",
                    });
                  }
                  stockMovementsToAdd.push({
                    itemId: comp.itemId,
                    color: color,
                    size: "",
                    variation: "",
                    quantity: consumeQty,
                    type: "SAIDA",
                    description: `Consumo automático de peça pelo produto acabado: -${consumeQty} un. (Produto: ${item.code})`,
                  });
                });
              }

              // If it is Injetora or Torno, enter as Acabado
              if (
                log.type === "INJETORA" ||
                log.type === "TORNO_CNC_WILLIAN" ||
                log.type === "TORNO_CNC_HENRIQUE"
              ) {
                const stockId = `${item.id}|${color}|||ACABADO`;
                const existingIdx = stockUpdates.findIndex(
                  (s) => s.id === stockId,
                );
                if (existingIdx >= 0) {
                  stockUpdates[existingIdx] = {
                    ...stockUpdates[existingIdx],
                    quantity: stockUpdates[existingIdx].quantity + qty,
                  };
                } else {
                  stockUpdates.push({
                    id: stockId,
                    itemId: item.id,
                    color: color,
                    size: size,
                    variation: variation,
                    quantity: qty,
                    stage: "ACABADO",
                  });
                }
                stockMovementsToAdd.push({
                  itemId: item.id,
                  color: color,
                  size: size,
                  variation: variation,
                  quantity: qty,
                  type: "ENTRADA",
                  description: `Produção de Produto finalizada: ${qty} un. (Setor: ${log.type})`,
                });
              }
            }
          }
        }
      }
    });

    if (stockUpdates.length > 0) {
      await updateStocks(stockUpdates);
    }

    for (const mov of stockMovementsToAdd) {
      await addStockMovement(mov);
    }

    // Auto-complete associated or matching open batch when logs are added
    newLogs.forEach((unboundLog) => {
      if (unboundLog.skipBatchAutoComplete) return;
      try {
        let itemId: number | undefined;
        let color = unboundLog.paintedColor || "";
        let size = "";
        let variation = "";
        let customName = unboundLog.customProductName || "";

        if (unboundLog.type === "CORTE_LASER" && unboundLog.orderId) {
          const nestTask = nestTasks.find((t) => t.id === unboundLog.orderId);
          if (nestTask) {
            const itemsWithSameName = items.filter((i) =>
              i.name.toLowerCase().includes(nestTask.partName.toLowerCase()),
            );
            itemId = itemsWithSameName[0]?.id;
            size = nestTask.size || "";
            customName = nestTask.partName;
          }
        } else if (unboundLog.orderId) {
          const order = orders.find((o) => o.id === unboundLog.orderId);
          if (order) {
            itemId = order.itemId;
            color = color || order.color || "";
            size = order.size || "";
            variation = order.variation || "";
          }
        } else if (unboundLog.parentItemId) {
          itemId = unboundLog.parentItemId;
        }

        if ((itemId && itemId !== 0) || customName) {
          const matchBatch = productionBatches.find((b) => {
            if (b.status === "CONCLUIDO") return false;
            const batchOrders = orders.filter((o) => b.orderIds.includes(o.id));
            return batchOrders.some((order) => {
              const isLiberated = b.liberatedOrderIds?.includes(order.id);
              if (!isLiberated) return false;
              if (itemId && itemId !== 0) {
                return (
                  order.itemId === itemId &&
                  (!color ||
                    color === "-" ||
                    !order.color ||
                    order.color === "-" ||
                    order.color === color) &&
                  (!size ||
                    size === "-" ||
                    !order.size ||
                    order.size === "-" ||
                    order.size === size) &&
                  (!variation ||
                    variation === "-" ||
                    !order.variation ||
                    order.variation === "-" ||
                    order.variation === variation)
                );
              } else {
                const pName = customName.toLowerCase().trim();
                const oName = (order.customProductName || "")
                  .toLowerCase()
                  .trim();
                return (
                  pName &&
                  oName &&
                  (oName.includes(pName) || pName.includes(oName))
                );
              }
            });
          });

          if (matchBatch) {
            completeProductionInBatch(
              matchBatch.id,
              itemId || 0,
              color,
              size,
              variation,
              customName,
            );
          }
        }
      } catch (err) {
        console.error("Erro no auto-completar do lote por logs:", err);
      }
    });

    const logsWithTenant = newLogs.map((l) => ({
      tenantId: activeTenantId,
      ...l,
    }));
    await enqueueAction("ADD_LOGS", { logs: logsWithTenant });
    runSync();
  };

  const updateLog = async (updatedLog: ProductionLog) => {
    const logWithTenant = {
      tenantId: activeTenantId,
      ...updatedLog,
    };
    await enqueueAction("UPDATE_LOG", { log: logWithTenant });
    runSync();
  };

  const deleteLog = async (logId: number | string) => {
    await enqueueAction("DELETE_LOG", { id: logId, tenantId: activeTenantId });
    runSync();
  };

  const addNotification = async (
    notification: Omit<AppNotification, "id" | "createdAt">,
  ) => {
    const id = getUniqueNumericId();
    let notifTenantId = notification.tenantId;
    if (!notifTenantId && notification.orderId) {
      const matchedOrder = orders.find((o) => String(o.id) === String(notification.orderId) || o.orderCode === String(notification.orderId));
      if (matchedOrder?.tenantId) {
        notifTenantId = matchedOrder.tenantId;
      }
    }
    if (!notifTenantId && notification.message) {
      const orderMatch = notification.message.match(/#(?:Pedido\s*)?(\d{3,8})\b/i) || notification.message.match(/\bPedido\s+(\d{3,8})\b/i);
      if (orderMatch && orderMatch[1]) {
        const foundOrder = orders.find((o) => o.orderCode === orderMatch[1] || String(o.id) === orderMatch[1]);
        if (foundOrder?.tenantId) {
          notifTenantId = foundOrder.tenantId;
        }
      }
    }
    if (!notifTenantId) {
      notifTenantId = activeTenantId;
    }

    await setDoc(
      doc(db, "notifications", id.toString()),
      cleanUndefined({
        ...notification,
        tenantId: notifTenantId,
        id,
        createdAt: id,
      }),
    );
  };

  const markNotificationRead = async (id: number) => {
    await setDoc(
      doc(db, "notifications", id.toString()),
      cleanUndefined({ read: true }),
      { merge: true },
    );
  };

  const addStockMovement = async (
    movement: Omit<StockMovement, "id" | "timestamp">,
  ) => {
    const id =
      Date.now().toString() + Math.random().toString(36).substring(2, 7);
    const fullMovement = {
      tenantId: activeTenantId,
      ...movement,
      id,
      timestamp: Date.now(),
    };
    await enqueueAction("ADD_STOCK_MOVEMENT", { movement: fullMovement });

    // Check if this is a SAIDA (outgoing) movement caused by invoicing or dispatching
    const isSaida = movement.type === "SAIDA";
    const descLower = (movement.description || "").toLowerCase();
    const isFaturamento =
      descLower.includes("fatur") ||
      descLower.includes("despacho") ||
      descLower.includes("saída por") ||
      descLower.includes("carga") ||
      descLower.includes("lotação");

    if (isSaida && isFaturamento) {
      // Find the parent item to see if it has components associated
      const parentItem = items.find((it) => it.id === movement.itemId);
      if (parentItem && parentItem.components && parentItem.components.length > 0) {
        const stockUpdates: StockEntry[] = [];
        
        for (const comp of parentItem.components) {
          const childQtyToDeduct = movement.quantity * comp.quantity;
          
          // Seek existing stock entries for this component
          const childStocks = stocks.filter((s) => s.itemId === comp.itemId);
          let matchingStock = childStocks.find(
            (s) =>
              s.color === movement.color &&
              s.size === movement.size &&
              s.variation === movement.variation
          );
          
          if (!matchingStock && childStocks.length > 0) {
            // Find a generic/standard entry if specialized is not available
            matchingStock =
              childStocks.find(
                (s) =>
                  s.color === "Padrão" ||
                  s.color === "Sem Cor" ||
                  s.color === "OUTROS" ||
                  s.color === ""
              ) || childStocks[0];
          }

          const resolvedColor = matchingStock ? matchingStock.color : (movement.color || "Padrão");
          const resolvedSize = matchingStock ? matchingStock.size : (movement.size || "Único");
          const resolvedVariation = matchingStock ? matchingStock.variation : (movement.variation || "Padrão");
          const resolvedStage = matchingStock ? matchingStock.stage : "ACABADO";
          
          const childStockId = matchingStock
            ? matchingStock.id
            : `${comp.itemId}|${resolvedColor}|${resolvedSize}|${resolvedVariation}|${resolvedStage}`;

          const existingQty = matchingStock ? (matchingStock.quantity || 0) : 0;
          const newQty = existingQty - childQtyToDeduct;

          // Push updated stock entry (can go negative or zero depending on balance)
          stockUpdates.push({
            id: childStockId,
            itemId: comp.itemId,
            color: resolvedColor,
            size: resolvedSize,
            variation: resolvedVariation,
            quantity: newQty,
            stage: resolvedStage,
          });

          // Enqueue a stock movement for the consumed component
          const childDesc = `Consumo autom. de componente (Faturamento do pai: ${parentItem.code} - ${parentItem.name}) [Ref: ${movement.description}]`;
          const childId =
            Date.now().toString() + Math.random().toString(36).substring(2, 7);
          const childMovement = {
            tenantId: activeTenantId,
            id: childId,
            itemId: comp.itemId,
            color: resolvedColor,
            size: resolvedSize,
            variation: resolvedVariation,
            quantity: childQtyToDeduct,
            type: "SAIDA" as const,
            description: childDesc,
            timestamp: Date.now(),
          };
          await enqueueAction("ADD_STOCK_MOVEMENT", { movement: childMovement });
        }

        if (stockUpdates.length > 0) {
          const stockUpdatesWithTenant = stockUpdates.map((s) => ({
            tenantId: activeTenantId,
            ...s,
          }));
          await enqueueAction("UPDATE_STOCKS", { stocks: stockUpdatesWithTenant });
        }
      }
    }

    runSync();
  };

  const matchesTenant = useCallback(
    (itemTenantId?: string) => {
      const normalizedItemTenantId = String(itemTenantId || "").trim();
      const normalizedActiveTenantId = String(activeTenantId || "").trim();
      return (
        normalizedActiveTenantId.length > 0 &&
        normalizedActiveTenantId !== "global" &&
        normalizedItemTenantId === normalizedActiveTenantId
      );
    },
    [activeTenantId],
  );

  const filteredUsers = useMemo(
    () => currentUser?.id === "raul" && currentUser.tenantId === "global"
      ? users
      : users.filter((u) => matchesTenant(u.tenantId || (u as any).companyId)),
    [users, matchesTenant, currentUser],
  );

  const filteredItems = useMemo(() => items.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [items, matchesTenant]);
  const filteredOrders = useMemo(() => orders.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [orders, matchesTenant]);
  const filteredLogs = useMemo(() => logs.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [logs, matchesTenant]);
  const filteredAttributes = useMemo(() => attributes.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [attributes, matchesTenant]);
  const filteredActivePacks = useMemo(() => activePacks.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [activePacks, matchesTenant]);
  const filteredNestTasks = useMemo(() => nestTasks.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [nestTasks, matchesTenant]);
  const filteredNotifications = useMemo(
    () =>
      notifications.filter((x) =>
        matchesTenant(x.tenantId || (x as any).companyId),
      ),
    [notifications, matchesTenant],
  );
  const filteredStocks = useMemo(() => stocks.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [stocks, matchesTenant]);
  const filteredStockMovements = useMemo(() => stockMovements.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [stockMovements, matchesTenant]);
  const filteredStockLocations = useMemo(() => stockLocations.filter((x) => x.tenantId === activeTenantId), [stockLocations, activeTenantId]);
  const filteredEmployees = useMemo(() => employees.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [employees, matchesTenant]);
  const filteredEpiDistributions = useMemo(() => epiDistributions.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [epiDistributions, matchesTenant]);
  const filteredUniforms = useMemo(() => uniforms.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [uniforms, matchesTenant]);
  const filteredUniformDistributions = useMemo(() => uniformDistributions.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [uniformDistributions, matchesTenant]);
  const filteredCustomers = useMemo(() => customers.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [customers, matchesTenant]);
  const filteredSectors = useMemo(() => sectors.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [sectors, matchesTenant]);
  const filteredProductFlows = useMemo(() => productFlows.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [productFlows, matchesTenant]);
  const filteredFlows = useMemo(() => flows.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [flows, matchesTenant]);
  const filteredRejectionReasons = useMemo(() => rejectionReasons.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [rejectionReasons, matchesTenant]);
  const filteredProductionSteps = useMemo(() => productionSteps.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [productionSteps, matchesTenant]);
  const filteredProductionBatches = useMemo(() => productionBatches.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [productionBatches, matchesTenant]);
  const filteredProductionAgendas = useMemo(() => productionAgendas.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [productionAgendas, matchesTenant]);
  const filteredCoilCuttingPlans = useMemo(() => coilCuttingPlans.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [coilCuttingPlans, matchesTenant]);
  const filteredCargas = useMemo(() => cargas.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [cargas, matchesTenant]);

  useEffect(() => {
    if (isDemoMode || !currentUser || activeTenantId === "global") return;

    const loads = filteredCargas;
    if (loads.length === 0) return;

    const loadsHaveOrders = loads.some((carga) => (carga.orderIds || []).length > 0);
    if (loadsHaveOrders && filteredOrders.length === 0) return;

    const ordersById = new Map<number, Order>(filteredOrders.map((order) => [order.id, order]));
    const loadsByOrder = new Map<number, Carga[]>();

    loads.forEach((carga) => {
      (carga.orderIds || []).forEach((orderId) => {
        const related = loadsByOrder.get(orderId) || [];
        if (!related.some((item) => item.id === carga.id)) related.push(carga);
        loadsByOrder.set(orderId, related);
      });
    });

    const billingByLoad = new Map<string, { allocated: number; invoiced: number }>();
    const loadDate = (carga: Carga) => carga.scheduledDate || carga.departureDate || "";
    const shiftRank = (shift?: Carga["shift"]) =>
      shift === "MANHA" ? 0 : shift === "TARDE" ? 1 : 2;

    loadsByOrder.forEach((relatedLoads, orderId) => {
      const order = ordersById.get(orderId);
      let remainingInvoiced = Math.max(0, Number(order?.invoicedQuantity || 0));

      [...relatedLoads]
        .sort(
          (a, b) =>
            loadDate(a).localeCompare(loadDate(b)) ||
            shiftRank(a.shift) - shiftRank(b.shift) ||
            a.createdAt - b.createdAt,
        )
        .forEach((carga) => {
          const allocated = Math.max(0, Number(carga.orderQuantities?.[orderId] || 0));
          const invoiced = Math.min(allocated, remainingInvoiced);
          remainingInvoiced = Math.max(0, remainingInvoiced - allocated);
          const previous = billingByLoad.get(carga.id) || { allocated: 0, invoiced: 0 };
          billingByLoad.set(carga.id, {
            allocated: previous.allocated + allocated,
            invoiced: previous.invoiced + invoiced,
          });
        });
    });

    let cancelled = false;
    const syncBillingStatuses = async () => {
      for (const carga of loads) {
        if (cancelled) return;

        const metrics = billingByLoad.get(carga.id) || { allocated: 0, invoiced: 0 };
        const isBillingStatus = BILLING_LOAD_STATUSES.has(carga.status);
        if (metrics.allocated <= 0 && !isBillingStatus) continue;

        let desiredStatus: Carga["status"] | null = null;
        if (metrics.allocated > 0) {
          desiredStatus =
            metrics.invoiced >= metrics.allocated
              ? "FATURADA_COMPLETA"
              : metrics.invoiced > 0
                ? "FATURADA_PARCIAL"
                : null;
        }

        let nextStatus: Carga["status"] = carga.status;
        let nextPreBillingStatus = carga.preBillingStatus;

        if (desiredStatus) {
          if (!isBillingStatus) {
            nextPreBillingStatus =
              carga.preBillingStatus ||
              (carga.status === "FATURADA" ? "DESPACHADA" : carga.status);
          }
          nextStatus = desiredStatus;
        } else if (isBillingStatus) {
          nextStatus = carga.preBillingStatus || "ABERTA";
          nextPreBillingStatus = undefined;
        }

        const statusChanged = nextStatus !== carga.status;
        const preBillingChanged = nextPreBillingStatus !== carga.preBillingStatus;
        if (!statusChanged && !preBillingChanged) continue;

        await runTransaction(db, async (transaction) => {
          const ref = doc(db, "cargas", carga.id);
          const snapshot = await transaction.get(ref);
          if (!snapshot.exists()) return;
          const live = snapshot.data() as Carga;
          // Os itens podem ter mudado enquanto calculávamos o faturamento.
          // Nesse caso o próximo snapshot recalcula o status correto.
          if (JSON.stringify(live.orderIds) !== JSON.stringify(carga.orderIds) ||
              JSON.stringify(live.orderQuantities) !== JSON.stringify(carga.orderQuantities)) return;

          const liveIsBilling = BILLING_LOAD_STATUSES.has(live.status);
          const liveStatus = desiredStatus || (liveIsBilling ? live.preBillingStatus || "ABERTA" : live.status);
          const livePreBilling = desiredStatus
            ? liveIsBilling
              ? live.preBillingStatus || "ABERTA"
              : live.status === "FATURADA" ? "DESPACHADA" : live.status
            : undefined;
          if (liveStatus === live.status && livePreBilling === live.preBillingStatus) return;

          const statusLabel = liveStatus === "FATURADA_COMPLETA"
            ? "FATURADA COMPLETA"
            : liveStatus === "FATURADA_PARCIAL" ? "FATURADA PARCIAL" : liveStatus;
          transaction.update(ref, {
            status: liveStatus,
            preBillingStatus: livePreBilling ?? deleteField(),
            ...(liveStatus !== live.status ? {
              auditTrail: [...(live.auditTrail || []), {
                timestamp: Date.now(), userId: "system", userName: "Sistema",
                action: `Status atualizado automaticamente para ${statusLabel}`,
                reason: "Quantidade faturada acumulada dos pedidos vinculados à carga",
              }],
            } : {}),
          });
        });
      }
    };

    void syncBillingStatuses().catch((error) => {
      console.warn("Não foi possível sincronizar os status de faturamento das cargas.", error);
    });

    return () => {
      cancelled = true;
    };
  }, [activeTenantId, currentUser, filteredCargas, filteredOrders, isDemoMode]);
  const filteredExpeditionRoutes = useMemo(() => expeditionRoutes.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [expeditionRoutes, matchesTenant]);
  const filteredExtraHours = useMemo(() => extraHours.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [extraHours, matchesTenant]);
  const filteredPriceHistories = useMemo(() => priceHistories.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [priceHistories, matchesTenant]);
  const filteredSystemSettings = useMemo(() => systemSettings.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [systemSettings, matchesTenant]);
  const filteredTekSystemBillingMonthlyTotals = useMemo(
    () => currentUser && (currentUser.role === "ADMIN" || currentUser.role === "GERENCIA")
      ? teksystemBillingMonthlyTotals.filter((x) => x.tenantId === activeTenantId && matchesTenant(x.tenantId))
      : [],
    [teksystemBillingMonthlyTotals, activeTenantId, matchesTenant, currentUser],
  );
  const filteredTekSystemRepresentativeBillingMonthlyTotals = useMemo(
    () => currentUser && ["ADMIN", "GERENCIA", "REPRESENTANTE"].includes(currentUser.role)
      ? teksystemRepresentativeBillingMonthlyTotals.filter((x) => x.tenantId === activeTenantId && matchesTenant(x.tenantId))
      : [],
    [teksystemRepresentativeBillingMonthlyTotals, activeTenantId, matchesTenant, currentUser],
  );
  const filteredTornoEvents = useMemo(() => tornoEvents.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [tornoEvents, matchesTenant]);
  const filteredMachineStops = useMemo(() => machineStops.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [machineStops, matchesTenant]);
  const filteredMaintenanceOrders = useMemo(() => maintenanceOrders.filter((x) => x.tenantId === activeTenantId), [maintenanceOrders, activeTenantId]);
  const filteredMaintenanceWorkLogs = useMemo(() => maintenanceWorkLogs.filter((x) => x.tenantId === activeTenantId), [maintenanceWorkLogs, activeTenantId]);
  const filteredMaintenanceAssets = useMemo(
    () => maintenanceAssets.filter((asset) => preventivePlanBelongsToTenant(asset, activeTenantId)),
    [maintenanceAssets, activeTenantId],
  );
  const filteredPreventiveMaintenancePlans = useMemo(
    () => preventiveMaintenancePlans.filter((plan) => preventivePlanBelongsToTenant(plan, activeTenantId)),
    [preventiveMaintenancePlans, activeTenantId],
  );
  const filteredPerformanceQuestions = useMemo(() => performanceQuestions.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [performanceQuestions, matchesTenant]);
  const filteredPerformanceReviews = useMemo(() => performanceReviews.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [performanceReviews, matchesTenant]);
  const filteredAttendances = useMemo(() => attendances.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [attendances, matchesTenant]);
  const filteredLaserQuotes = useMemo(() => laserQuotes.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [laserQuotes, matchesTenant]);
  const filteredTubularQuotes = useMemo(() => tubularQuotes.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [tubularQuotes, matchesTenant]);
  const filteredSheetStocks = useMemo(() => sheetStocks.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [sheetStocks, matchesTenant]);
  const filteredSheetStockMovements = useMemo(() => sheetStockMovements.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [sheetStockMovements, matchesTenant]);
  const filteredPrensaPendingProductions = useMemo(() => prensaPendingProductions.filter((x) => matchesTenant(x.tenantId || (x as any).companyId)), [prensaPendingProductions, matchesTenant]);

  const activeTenant = useMemo(() => {
    const matchedTenant = tenants.find((tenant) => tenant.id === activeTenantId);
    if (matchedTenant) return matchedTenant;
    if (activeTenantId === "imperio") {
      return tenants.find((tenant) => tenant.id === "imperio") || {
        id: "imperio",
        name: "Império Jomarci",
        logoUrl: "/icon.png",
        primaryColor: "#00b14f",
        systemName: "Apontador de Produção",
      };
    }
    return {
      id: activeTenantId,
      name: activeTenantId === "global" ? "Administração Global" : "Empresa",
      logoUrl: "/icon.png",
      primaryColor: "#00b14f",
      systemName: "Apontador de Produção",
      allowedScreens: [],
      allowedSubTabs: [],
      screenAccessConfigured: false,
      subTabAccessConfigured: false,
    };
  }, [tenants, activeTenantId]);

  const addTenant = async (tenant: Tenant, sectorNames: string[] = [], update = false) => {
    if (isDemoMode) return;
    const result = await callAuthenticatedApi("/api/tenants", update ? "PUT" : "POST", { ...tenant, sectorNames });
    if (result.tenant) {
      setTenants((current) => {
        const nextTenant = result.tenant as Tenant;
        const exists = current.some((entry) => entry.id === nextTenant.id);
        return exists
          ? current.map((entry) => entry.id === nextTenant.id ? nextTenant : entry)
          : [...current, nextTenant];
      });
    }
  };

  const deleteTenant = async (id: string) => {
    if (isDemoMode) return;
    await callAuthenticatedApi(`/api/tenants?id=${encodeURIComponent(id)}`, "DELETE", { id });
    setTenants((current) => current.filter((tenant) => tenant.id !== id));
  };

  return {
    permissionError,
    usersLoaded,
    users: filteredUsers,
    allUsers: users,
    updateUser,
    addUser,
    deleteUser,
    items: filteredItems,
    addItem,
    updateItem,
    deleteItem,
    orders: filteredOrders,
    addOrder,
    addOrders,
    deleteOrder,
    updateOrders,
    nestTasks: filteredNestTasks,
    addNestTasks,
    updateNestTasks,
    deleteNestTask,
    logs: filteredLogs,
    addLogs,
    updateLog,
    deleteLog,
    attributes: filteredAttributes,
    setAttributes,
    addAttribute: async (attr: Omit<import("./types").ProductAttribute, "id"> & { id?: number }) => {
      const id = attr.id || Date.now();
      const newAttr = { ...attr, id, tenantId: attr.tenantId || activeTenantId };
      await setDoc(doc(db, "attributes", id.toString()), cleanUndefined(newAttr));
    },
    updateAttribute: async (attr: import("./types").ProductAttribute) => {
      const updated = { ...attr, tenantId: attr.tenantId || activeTenantId };
      await setDoc(doc(db, "attributes", attr.id.toString()), cleanUndefined(updated), { merge: true });
    },
    deleteAttribute: async (id: number) => {
      await safeDeleteDoc(doc(db, "attributes", id.toString()));
    },
    activePacks: filteredActivePacks,
    addActivePack,
    removeActivePack,
    notifications: filteredNotifications,
    addNotification,
    markNotificationRead,
    stocks: filteredStocks,
    updateStocks,
    stockMovements: filteredStockMovements,
    stockLocations: filteredStockLocations,
    getStockOperationsForOrder,
    addStockLocation,
    applyStockOperation,
    applyInvoicedStockExit,
    reverseStockOperation,
    addStockMovement,
    addPpeStockEntry: async (entry: {
      inventoryType: "EPI" | "UNIFORME";
      itemId?: number;
      uniformId?: string;
      quantity: number;
      unitPrice: number;
      purchaseOrderNumber: string;
      invoiceNumber: string;
      supplier: string;
      color?: string;
      size?: string;
      variation?: string;
      operatorName: string;
      notes?: string;
      date?: number;
    }) => {
      const quantity = Number(entry.quantity);
      const unitPrice = Number(entry.unitPrice);
      if (!Number.isInteger(quantity) || quantity <= 0 || !Number.isFinite(unitPrice) || unitPrice < 0) {
        throw new Error("Informe uma quantidade e um preço unitário válidos.");
      }
      if (!entry.purchaseOrderNumber.trim() || !entry.invoiceNumber.trim() || !entry.supplier.trim()) {
        throw new Error("Informe pedido de compra, nota fiscal/notinha e fornecedor.");
      }

      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const timestamp = entry.date || Date.now();
      const stockColor = entry.color?.trim() || "OUTROS";
      const stockSize = entry.size?.trim() || "OUTROS";
      const stockVariation = entry.variation?.trim() || "OUTROS";
      const movement: StockMovement = {
        id,
        itemId: entry.itemId || 0,
        uniformId: entry.uniformId,
        color: stockColor,
        size: stockSize,
        variation: stockVariation,
        quantity,
        type: "ENTRADA",
        description: `Entrada ${entry.inventoryType === "EPI" ? "EPI" : "uniforme"} — pedido ${entry.purchaseOrderNumber} — NF/notinha ${entry.invoiceNumber}${entry.notes?.trim() ? ` — ${entry.notes.trim()}` : ""}`,
        timestamp,
        inventoryType: entry.inventoryType,
        purchaseOrderNumber: entry.purchaseOrderNumber.trim(),
        invoiceNumber: entry.invoiceNumber.trim(),
        supplier: entry.supplier.trim(),
        unitPrice,
        totalValue: quantity * unitPrice,
        operatorName: entry.operatorName,
      };

      await runInventoryWrite("Entrada de EPI/Uniforme", async () => {
        if (isDemoMode) {
          if (entry.inventoryType === "EPI") {
            if (!entry.itemId || !items.some((item) => item.id === entry.itemId && matchesTenant(item.tenantId || (item as any).companyId))) {
              throw new Error("Selecione um EPI válido desta empresa.");
            }
            const stockId = `${entry.itemId}|${stockColor}|${stockSize}|${stockVariation}|ACABADO`;
            const currentStock = stocks.find((stock) => stock.id === stockId);
            if (currentStock && !matchesTenant(currentStock.tenantId || (currentStock as any).companyId)) {
              throw new Error("O saldo de estoque encontrado não pertence a esta empresa.");
            }
            setStocks((previous) => {
              const found = previous.find((stock) => stock.id === stockId && matchesTenant(stock.tenantId || (stock as any).companyId));
              return found
                ? previous.map((stock) => stock.id === stockId ? { ...stock, quantity: stock.quantity + quantity } : stock)
                : [...previous, { id: stockId, itemId: entry.itemId!, color: stockColor, size: stockSize, variation: stockVariation, stage: "ACABADO", quantity, tenantId: activeTenantId }];
            });
          } else {
            const selectedUniform = uniforms.find((uniform) => uniform.id === entry.uniformId && matchesTenant(uniform.tenantId || (uniform as any).companyId));
            if (!entry.uniformId || !selectedUniform) throw new Error("Selecione um uniforme válido desta empresa.");
            setUniforms((previous) => previous.map((uniform) => uniform.id === entry.uniformId && matchesTenant(uniform.tenantId || (uniform as any).companyId) ? { ...uniform, stock: uniform.stock + quantity } : uniform));
          }
          setStockMovements((previous) => [{ ...movement, tenantId: activeTenantId }, ...previous]);
          return;
        }

        await runTransaction(db, async (transaction) => {
          let stockRef;
          let uniformRef;
          let uniformSnapshot;
          if (entry.inventoryType === "EPI") {
            if (!entry.itemId) throw new Error("Selecione um EPI válido.");
            const itemRef = doc(db, "items", String(entry.itemId));
            const itemSnapshot = await transaction.get(itemRef);
            if (!itemSnapshot.exists() || itemSnapshot.data()?.tenantId !== activeTenantId) throw new Error("O EPI selecionado não pertence a esta empresa ou não existe mais.");
            const stockId = `${entry.itemId}|${stockColor}|${stockSize}|${stockVariation}|ACABADO`;
            stockRef = doc(db, "stocks", stockId);
            // Do not read a possibly missing stock document here. The tenant
            // rules correctly reject reads of documents that do not exist;
            // increment() creates the first balance and atomically adds later
            // entries without weakening those rules.
            transaction.update(itemRef, { ppeInventoryUpdatedAt: timestamp });
          } else {
            if (!entry.uniformId) throw new Error("Selecione um uniforme válido.");
            uniformRef = doc(db, "uniforms", entry.uniformId);
            uniformSnapshot = await transaction.get(uniformRef);
            if (!uniformSnapshot.exists() || uniformSnapshot.data()?.tenantId !== activeTenantId) {
              throw new Error("O uniforme selecionado não pertence a esta empresa ou não existe mais.");
            }
          }

          if (entry.inventoryType === "EPI" && stockRef) {
            const updatedStock = {
              id: stockRef.id,
              itemId: entry.itemId!,
              color: stockColor,
              size: stockSize,
              variation: stockVariation,
              stage: "ACABADO",
              quantity: increment(quantity),
              tenantId: activeTenantId,
            };
            transaction.set(stockRef, updatedStock, { merge: true });
          } else if (uniformRef && uniformSnapshot?.exists()) {
            transaction.update(uniformRef, { stock: Number(uniformSnapshot.data()?.stock || 0) + quantity });
          }

          transaction.set(doc(db, "stock_movements", id), cleanUndefined({ ...movement, tenantId: activeTenantId }));
        });
      });
      return id;
    },
    adjustPpeInventoryBalance: async (adjustment: {
      inventoryType: "EPI" | "UNIFORME";
      quantityDelta: number;
      itemId?: number;
      stockId?: string;
      uniformId?: string;
      color?: string;
      size?: string;
      variation?: string;
      description: string;
      operatorName: string;
    }) => {
      const delta = Number(adjustment.quantityDelta);
      if (!Number.isFinite(delta) || delta === 0) return;
      if (!Number.isInteger(delta)) throw new Error("O saldo de estoque deve ser ajustado em unidades inteiras.");
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const movement: StockMovement = {
        id,
        itemId: adjustment.itemId || 0,
        uniformId: adjustment.uniformId,
        color: adjustment.color || "OUTROS",
        size: adjustment.size || "OUTROS",
        variation: adjustment.variation || "OUTROS",
        quantity: Math.abs(delta),
        type: delta > 0 ? "ENTRADA" : "SAIDA",
        description: adjustment.description,
        timestamp: Date.now(),
        inventoryType: adjustment.inventoryType,
        operatorName: adjustment.operatorName,
      };
      const epiStockQuerySnapshot = !isDemoMode && adjustment.inventoryType === "EPI" && adjustment.itemId
        ? await getDocs(query(collection(db, "stocks"), where("tenantId", "==", activeTenantId), where("itemId", "==", adjustment.itemId)))
        : null;

      await runInventoryWrite("Ajuste de estoque EPI/Uniforme", async () => {
        if (isDemoMode) {
          if (adjustment.inventoryType === "EPI") {
            if (!adjustment.itemId || !items.some((item) => item.id === adjustment.itemId && matchesTenant(item.tenantId || (item as any).companyId))) {
              throw new Error("Selecione um EPI válido desta empresa.");
            }
            const itemStocks = stocks.filter((stock) => stock.itemId === adjustment.itemId && matchesTenant(stock.tenantId || (stock as any).companyId)).sort((a, b) => a.id.localeCompare(b.id));
            const currentTotal = itemStocks.reduce((sum, stock) => sum + getAvailableQuantityAfterPlanningReservations(stock), 0);
            if (currentTotal + delta < 0) throw new Error("O ajuste não pode deixar o estoque negativo.");
            if (delta > 0) {
              const targetId = adjustment.stockId || `${adjustment.itemId}|OUTROS|OUTROS|OUTROS|ACABADO`;
              const existingById = stocks.find((stock) => stock.id === targetId);
              if (existingById && !matchesTenant(existingById.tenantId || (existingById as any).companyId)) {
                throw new Error("O saldo de estoque encontrado não pertence a esta empresa.");
              }
            }
            setStocks((previous) => {
              if (delta > 0) {
                const targetId = adjustment.stockId || `${adjustment.itemId}|OUTROS|OUTROS|OUTROS|ACABADO`;
                const target = itemStocks.find((stock) => stock.id === targetId);
                return target
                  ? previous.map((stock) => stock.id === targetId ? { ...stock, quantity: stock.quantity + delta } : stock)
                  : [...previous, { id: targetId, itemId: adjustment.itemId!, color: adjustment.color || "OUTROS", size: adjustment.size || "OUTROS", variation: adjustment.variation || "OUTROS", stage: "ACABADO", quantity: delta, tenantId: activeTenantId }];
              }
              let remaining = Math.abs(delta);
              return previous.map((stock) => {
                if (stock.itemId !== adjustment.itemId || !matchesTenant(stock.tenantId || (stock as any).companyId) || remaining <= 0) return stock;
                const used = Math.min(getAvailableQuantityAfterPlanningReservations(stock), remaining);
                remaining -= used;
                return { ...stock, quantity: stock.quantity - used };
              });
            });
          } else {
            const uniform = uniforms.find((entry) => entry.id === adjustment.uniformId && matchesTenant(entry.tenantId || (entry as any).companyId));
            if (!adjustment.uniformId || !uniform) throw new Error("Selecione um uniforme válido desta empresa.");
            if (Number(uniform.stock) + delta < 0) throw new Error("O ajuste não pode deixar o estoque negativo.");
            setUniforms((previous) => previous.map((entry) => entry.id === adjustment.uniformId && matchesTenant(entry.tenantId || (entry as any).companyId) ? { ...entry, stock: entry.stock + delta } : entry));
          }
          setStockMovements((previous) => [{ ...movement, tenantId: activeTenantId }, ...previous]);
          return;
        }

        await runTransaction(db, async (transaction) => {
          if (adjustment.inventoryType === "EPI") {
            if (!adjustment.itemId) throw new Error("Selecione um EPI válido.");
            const refs = new Map((epiStockQuerySnapshot?.docs || []).map((snapshot) => [snapshot.id, snapshot.ref]));
            if (adjustment.stockId) refs.set(adjustment.stockId, doc(db, "stocks", adjustment.stockId));
            const itemRef = doc(db, "items", String(adjustment.itemId));
            const itemSnapshot = await transaction.get(itemRef);
            if (!itemSnapshot.exists() || itemSnapshot.data()?.tenantId !== activeTenantId) throw new Error("O EPI selecionado não pertence a esta empresa.");
            const rows: Array<{ ref: import("firebase/firestore").DocumentReference; stock: StockEntry }> = [];
            for (const ref of refs.values()) {
              const snapshot = await transaction.get(ref);
              if (snapshot.exists() && snapshot.data()?.tenantId !== activeTenantId) throw new Error("Um saldo de estoque vinculado ao EPI pertence a outra empresa.");
              if (snapshot.exists() && snapshot.data()?.tenantId === activeTenantId) rows.push({ ref, stock: snapshot.data() as StockEntry });
            }
            const total = rows.reduce((sum, row) => sum + getAvailableQuantityAfterPlanningReservations(row.stock), 0);
            if (total + delta < 0) throw new Error("O ajuste não pode deixar o estoque negativo.");
            if (delta > 0) {
              const targetId = adjustment.stockId || `${adjustment.itemId}|${adjustment.color || "OUTROS"}|${adjustment.size || "OUTROS"}|${adjustment.variation || "OUTROS"}|ACABADO`;
              const targetRow = rows.find((row) => row.ref.id === targetId);
              if (targetRow) {
                transaction.update(targetRow.ref, { quantity: Number(targetRow.stock.quantity || 0) + delta });
              } else {
                transaction.set(doc(db, "stocks", targetId), cleanUndefined({
                  id: targetId,
                  itemId: adjustment.itemId,
                  color: adjustment.color || "OUTROS",
                  size: adjustment.size || "OUTROS",
                  variation: adjustment.variation || "OUTROS",
                  stage: "ACABADO",
                  quantity: delta,
                  tenantId: activeTenantId,
                }));
              }
            } else {
              let remaining = Math.abs(delta);
              for (const row of rows) {
                if (remaining <= 0) break;
                const current = Math.max(0, Number(row.stock.quantity) || 0);
                const used = Math.min(getAvailableQuantityAfterPlanningReservations(row.stock), remaining);
                transaction.update(row.ref, { quantity: current - used });
                remaining -= used;
              }
            }
            transaction.update(itemRef, { ppeInventoryUpdatedAt: Date.now() });
          } else {
            if (!adjustment.uniformId) throw new Error("Selecione um uniforme válido.");
            const uniformRef = doc(db, "uniforms", adjustment.uniformId);
            const snapshot = await transaction.get(uniformRef);
            if (!snapshot.exists() || snapshot.data()?.tenantId !== activeTenantId) throw new Error("O uniforme não pertence a esta empresa.");
            const current = Number(snapshot.data()?.stock || 0);
            if (current + delta < 0) throw new Error("O ajuste não pode deixar o estoque negativo.");
            transaction.update(uniformRef, { stock: current + delta });
          }
          transaction.set(doc(db, "stock_movements", id), cleanUndefined({ ...movement, tenantId: activeTenantId }));
        });
      });
    },
    employees: filteredEmployees,
    addEmployee: async (employee: Omit<Employee, "id">) => {
      const id = getUniqueNumericId().toString();
      await runWrite("Cadastrar Colaborador", async () => {
        const savedEmployee = { ...employee, id, tenantId: (employee as any).tenantId || activeTenantId };
        await setDoc(doc(db, "employees", id), cleanUndefined(savedEmployee));
        if (isDemoMode) setEmployees((previous) => [...previous, savedEmployee]);
      });
      return id;
    },
    updateEmployee: async (id: string, updates: Partial<Employee>) => {
      await runWrite("Atualizar Colaborador", async () => {
        const current = employees.find((e) => e.id === id);
        const tenantToKeep = (updates as any).tenantId || current?.tenantId || activeTenantId;
        await updateDoc(doc(db, "employees", id), cleanUndefined({ ...updates, tenantId: tenantToKeep }));
      });
    },
    deleteEmployee: async (id: string) => {
      await runWrite("Deletar Colaborador", async () => {
        await safeDeleteDoc(doc(db, "employees", id));
      });
    },
    epiDistributions: filteredEpiDistributions,
    addEpiDistribution: async (dist: Omit<EpiDistribution, "id">) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const movementId = `${id}-out`;
      const timestamp = dist.date || Date.now();
      const movement: StockMovement = {
        id: movementId,
        itemId: dist.itemId,
        color: "GERAL",
        size: "GERAL",
        variation: "GERAL",
        quantity: dist.quantity,
        type: "SAIDA",
        description: `Distribuição de EPI para colaborador ${dist.employeeId}`,
        timestamp,
        inventoryType: "EPI",
        employeeId: dist.employeeId,
        distributionId: id,
        operatorName: dist.operatorName,
      };
      if (!Number.isInteger(Number(dist.quantity)) || Number(dist.quantity) <= 0) throw new Error("Informe uma quantidade inteira maior que zero para a entrega do EPI.");
      if (!isDemoMode && typeof navigator !== "undefined" && !navigator.onLine) {
        await runInventoryWrite("Distribuir EPI offline", async () => {
          const item = items.find((candidate) => candidate.id === dist.itemId && matchesTenant(candidate.tenantId || (candidate as any).companyId));
          if (!item) throw new Error("O EPI selecionado não pertence a esta empresa ou não existe mais.");
          const matchingStocks = stocks
            .filter((stock) => stock.itemId === dist.itemId && matchesTenant(stock.tenantId || (stock as any).companyId))
            .sort((a, b) => a.id.localeCompare(b.id));
          const total = matchingStocks.reduce((sum, stock) => sum + getAvailableQuantityAfterPlanningReservations(stock), 0);
          if (total < dist.quantity) throw new Error(`Saldo insuficiente para distribuir. Disponível: ${total}.`);

          let remaining = dist.quantity;
          const updatedStocks = matchingStocks.map((stock) => {
            const used = Math.min(getAvailableQuantityAfterPlanningReservations(stock), remaining);
            remaining -= used;
            return { ...stock, quantity: stock.quantity - used, tenantId: activeTenantId };
          });
          await safeSetDocFirebase(doc(db, "epiDistributions", id), cleanUndefined({ ...dist, id, tenantId: activeTenantId }));
          await updateStocks(updatedStocks);
          const queuedMovement = { ...movement, tenantId: activeTenantId };
          await enqueueAction("ADD_STOCK_MOVEMENT", { movement: queuedMovement });
          runSync();
          setEpiDistributions((previous) => previous.some((entry) => entry.id === id) ? previous : [{ ...dist, id, tenantId: activeTenantId }, ...previous]);
          setStockMovements((previous) => previous.some((entry) => entry.id === movementId) ? previous : [queuedMovement, ...previous]);
        });
        return id;
      }
      const epiStockQuerySnapshot = !isDemoMode
        ? await getDocs(query(collection(db, "stocks"), where("tenantId", "==", activeTenantId), where("itemId", "==", dist.itemId)))
        : null;
      await runInventoryWrite("Distribuir EPI", async () => {
        if (isDemoMode) {
          const item = items.find((candidate) => candidate.id === dist.itemId && matchesTenant(candidate.tenantId || (candidate as any).companyId));
          if (!item) throw new Error("O EPI selecionado não pertence a esta empresa ou não existe mais.");
          const matchingStocks = stocks.filter((stock) => stock.itemId === dist.itemId && matchesTenant(stock.tenantId || (stock as any).companyId)).sort((a, b) => a.id.localeCompare(b.id));
          const total = matchingStocks.reduce((sum, stock) => sum + getAvailableQuantityAfterPlanningReservations(stock), 0);
          if (total < dist.quantity) throw new Error(`Saldo insuficiente para distribuir. Disponível: ${total}.`);
          let remaining = dist.quantity;
          const updated = matchingStocks.map((stock) => {
            const used = Math.min(getAvailableQuantityAfterPlanningReservations(stock), remaining);
            remaining -= used;
            return { ...stock, quantity: stock.quantity - used };
          });
          setStocks((previous) => previous.map((stock) => updated.find((next) => next.id === stock.id) || stock));
          setEpiDistributions((previous) => [{ ...dist, id, tenantId: activeTenantId }, ...previous]);
          setStockMovements((previous) => [{ ...movement, tenantId: activeTenantId }, ...previous]);
          return;
        }

        await runTransaction(db, async (transaction) => {
          const stockRefs = new Map((epiStockQuerySnapshot?.docs || []).map((snapshot) => [snapshot.id, snapshot.ref]));
          const canonicalStockId = `${dist.itemId}|OUTROS|OUTROS|OUTROS|ACABADO`;
          stockRefs.set(canonicalStockId, doc(db, "stocks", canonicalStockId));
          const itemRef = doc(db, "items", String(dist.itemId));
          const itemSnapshot = await transaction.get(itemRef);
          if (!itemSnapshot.exists() || itemSnapshot.data()?.tenantId !== activeTenantId) throw new Error("O EPI selecionado não pertence a esta empresa ou não existe mais.");
          const stockRows: Array<{ ref: import("firebase/firestore").DocumentReference; stock: StockEntry }> = [];
          for (const ref of stockRefs.values()) {
            const snapshot = await transaction.get(ref);
            if (snapshot.exists() && snapshot.data()?.tenantId === activeTenantId) stockRows.push({ ref, stock: snapshot.data() as StockEntry });
          }
          stockRows.sort((a, b) => a.ref.id.localeCompare(b.ref.id));
          const total = stockRows.reduce((sum, row) => sum + getAvailableQuantityAfterPlanningReservations(row.stock), 0);
          if (total < dist.quantity) throw new Error(`Saldo insuficiente para distribuir. Disponível: ${total}.`);

          let remaining = dist.quantity;
          for (const row of stockRows) {
            if (remaining <= 0) break;
            const current = Math.max(0, Number(row.stock.quantity) || 0);
            const used = Math.min(getAvailableQuantityAfterPlanningReservations(row.stock), remaining);
            transaction.update(row.ref, { quantity: current - used });
            remaining -= used;
          }
          transaction.update(itemRef, { ppeInventoryUpdatedAt: timestamp });
          transaction.set(doc(db, "epiDistributions", id), cleanUndefined({ ...dist, id, tenantId: activeTenantId }));
          transaction.set(doc(db, "stock_movements", movementId), cleanUndefined({ ...movement, tenantId: activeTenantId }));
        });
      });
      return id;
    },
    uniforms: filteredUniforms,
    addUniform: async (u: Omit<Uniform, "id">) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      await runWrite("Cadastrar Uniforme", async () => {
        const uniform = { ...u, id, tenantId: (u as any).tenantId || activeTenantId };
        await setDoc(doc(db, "uniforms", id), cleanUndefined(uniform));
        if (isDemoMode) setUniforms((previous) => [...previous, uniform]);
      });
      return id;
    },
    updateUniform: async (id: string, updates: Partial<Uniform>) => {
      await runWrite("Atualizar Uniforme", async () => {
        await updateDoc(doc(db, "uniforms", id), cleanUndefined(updates));
      });
    },
    deleteUniform: async (id: string) => {
      await runWrite("Deletar Uniforme", async () => {
        await safeDeleteDoc(doc(db, "uniforms", id));
      });
    },
    uniformDistributions: filteredUniformDistributions,
    addUniformDistribution: async (dist: Omit<UniformDistribution, "id">) => {
      if (!Number.isInteger(Number(dist.quantity)) || Number(dist.quantity) <= 0) throw new Error("Informe uma quantidade inteira maior que zero para a entrega do uniforme.");
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const movementId = `${id}-out`;
      const timestamp = dist.date || Date.now();
      const movement: StockMovement = {
        id: movementId,
        itemId: 0,
        uniformId: dist.uniformId,
        color: "GERAL",
        size: "GERAL",
        variation: "GERAL",
        quantity: dist.quantity,
        type: "SAIDA",
        description: `Distribuição de uniforme ${dist.uniformId} para colaborador ${dist.employeeId}`,
        timestamp,
        inventoryType: "UNIFORME",
        employeeId: dist.employeeId,
        distributionId: id,
        operatorName: dist.operatorName,
      };
      if (!isDemoMode && typeof navigator !== "undefined" && !navigator.onLine) {
        await runInventoryWrite("Distribuir uniforme offline", async () => {
          const uniform = uniforms.find((candidate) => candidate.id === dist.uniformId && matchesTenant(candidate.tenantId || (candidate as any).companyId));
          if (!uniform || uniform.stock < dist.quantity) throw new Error(`Saldo insuficiente para entrega. Disponível: ${uniform?.stock || 0}.`);
          const updatedUniform = { ...uniform, stock: uniform.stock - dist.quantity };
          await updateDocFirebase(doc(db, "uniforms", dist.uniformId), { stock: updatedUniform.stock });
          await safeSetDocFirebase(doc(db, "uniformDistributions", id), cleanUndefined({ ...dist, id, tenantId: activeTenantId }));
          const queuedMovement = { ...movement, tenantId: activeTenantId };
          await enqueueAction("ADD_STOCK_MOVEMENT", { movement: queuedMovement });
          runSync();
          setUniforms((previous) => previous.map((candidate) => candidate.id === dist.uniformId && matchesTenant(candidate.tenantId || (candidate as any).companyId) ? updatedUniform : candidate));
          setUniformDistributions((previous) => previous.some((entry) => entry.id === id) ? previous : [{ ...dist, id, tenantId: activeTenantId }, ...previous]);
          setStockMovements((previous) => previous.some((entry) => entry.id === movementId) ? previous : [queuedMovement, ...previous]);
        });
        return id;
      }
      await runInventoryWrite("Distribuir Uniforme", async () => {
        if (isDemoMode) {
          const uniform = uniforms.find((entry) => entry.id === dist.uniformId && matchesTenant(entry.tenantId || (entry as any).companyId));
          if (!uniform || uniform.stock < dist.quantity) throw new Error(`Saldo insuficiente para entrega. Disponível: ${uniform?.stock || 0}.`);
          setUniforms((previous) => previous.map((entry) => entry.id === dist.uniformId && matchesTenant(entry.tenantId || (entry as any).companyId) ? { ...entry, stock: entry.stock - dist.quantity } : entry));
          setUniformDistributions((previous) => [{ ...dist, id, tenantId: activeTenantId }, ...previous]);
          setStockMovements((previous) => [{ ...movement, tenantId: activeTenantId }, ...previous]);
          return;
        }

        await runTransaction(db, async (transaction) => {
          const uniformRef = doc(db, "uniforms", dist.uniformId);
          const uniformSnapshot = await transaction.get(uniformRef);
          if (!uniformSnapshot.exists() || uniformSnapshot.data()?.tenantId !== activeTenantId) throw new Error("O uniforme selecionado não pertence a esta empresa ou não existe mais.");
          const current = Number(uniformSnapshot.data()?.stock || 0);
          if (current < dist.quantity) throw new Error(`Saldo insuficiente para entrega. Disponível: ${current}.`);
          transaction.update(uniformRef, { stock: current - dist.quantity });
          transaction.set(doc(db, "uniformDistributions", id), cleanUndefined({ ...dist, id, tenantId: activeTenantId }));
          transaction.set(doc(db, "stock_movements", movementId), cleanUndefined({ ...movement, tenantId: activeTenantId }));
        });
      });
      return id;
    },
    deleteUniformDistribution: async (id: string) => {
      await runWrite("Deletar Distribuição de Uniforme", async () => {
        await safeDeleteDoc(doc(db, "uniformDistributions", id));
      });
    },
    reverseUniformDistribution: async (id: string, operatorName: string) => {
      const movementId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      await runInventoryWrite("Estornar distribuição de uniforme", async () => {
        if (isDemoMode) {
          const distribution = uniformDistributions.find((entry) => entry.id === id);
          if (!distribution) throw new Error("A distribuição não foi encontrada.");
          const uniform = uniforms.find((entry) => entry.id === distribution.uniformId && matchesTenant(entry.tenantId || (entry as any).companyId));
          if (!uniform) throw new Error("O uniforme da distribuição não está disponível para estorno.");
          setUniforms((previous) => previous.map((entry) => entry.id === distribution.uniformId && matchesTenant(entry.tenantId || (entry as any).companyId) ? { ...entry, stock: entry.stock + distribution.quantity } : entry));
          setUniformDistributions((previous) => previous.filter((entry) => entry.id !== id));
          setStockMovements((previous) => [{
            id: movementId, itemId: 0, uniformId: distribution.uniformId,
            color: "GERAL", size: "GERAL", variation: "GERAL",
            quantity: distribution.quantity, type: "ENTRADA",
            description: `Estorno da distribuição de uniforme ${id}`,
            timestamp: Date.now(), inventoryType: "UNIFORME",
            employeeId: distribution.employeeId, distributionId: id,
            operatorName, tenantId: activeTenantId,
          }, ...previous]);
          return;
        }

        await runTransaction(db, async (transaction) => {
          const distributionRef = doc(db, "uniformDistributions", id);
          const distributionSnapshot = await transaction.get(distributionRef);
          if (!distributionSnapshot.exists() || distributionSnapshot.data()?.tenantId !== activeTenantId) throw new Error("A distribuição não pertence a esta empresa ou não existe mais.");
          const distribution = distributionSnapshot.data() as UniformDistribution;
          const uniformRef = doc(db, "uniforms", distribution.uniformId);
          const uniformSnapshot = await transaction.get(uniformRef);
          if (!uniformSnapshot.exists() || uniformSnapshot.data()?.tenantId !== activeTenantId) throw new Error("O uniforme da distribuição não está disponível para estorno.");
          transaction.update(uniformRef, { stock: Number(uniformSnapshot.data()?.stock || 0) + distribution.quantity });
          transaction.delete(distributionRef);
          transaction.set(doc(db, "stock_movements", movementId), cleanUndefined({
            id: movementId,
            itemId: 0,
            uniformId: distribution.uniformId,
            color: "GERAL",
            size: "GERAL",
            variation: "GERAL",
            quantity: distribution.quantity,
            type: "ENTRADA",
            description: `Estorno da distribuição de uniforme ${id}`,
            timestamp: Date.now(),
            inventoryType: "UNIFORME",
            employeeId: distribution.employeeId,
            distributionId: id,
            operatorName,
            tenantId: activeTenantId,
          }));
        });
      });
    },
    priceHistories: filteredPriceHistories,
    addPriceHistory: async (ph: Omit<ItemPriceHistory, "id">) => {
      const id = `${ph.itemId}|${getUniqueNumericId()}`;
      await runWrite("Histórico de Preço", async () => {
        await setDoc(
          doc(db, "priceHistories", id),
          cleanUndefined({ ...ph, id, tenantId: (ph as any).tenantId || activeTenantId }),
        );
      });
    },
    syncQueueCount,
    syncQueueAttentionCount,
    isSyncing,
    quotaExceeded,
    storageQuotaExceeded,
    triggerSyncQueue: (force = false) => runSync(force),

    customers: filteredCustomers,
    addCustomer: async (customer: Omit<Customer, "id"> & { id?: number }) => {
      const id = customer.id ?? getUniqueNumericId();
      if (filteredCustomers.some((existing) => existing.id === id)) {
        throw new Error(`O código do cliente ${id} já está cadastrado nesta empresa.`);
      }
      let tradeName = customer.tradeName?.trim();
      if (!tradeName) {
        const words = customer.name.trim().split(/\s+/);
        tradeName = words.slice(0, 3).join(" ");
      }
      const documentId = tenantCustomerDocumentId(activeTenantId, id);
      await setDoc(
        doc(db, "customers", documentId),
        cleanUndefined({ ...customer, tradeName, id, tenantId: activeTenantId }),
      );
      const documentIdsByCustomerId = new Map(
        customerDocumentIdsByTenantRef.current.get(activeTenantId) || [],
      );
      documentIdsByCustomerId.set(id, documentId);
      customerDocumentIdsByTenantRef.current.set(activeTenantId, documentIdsByCustomerId);
    },
    updateCustomer: async (customer: Customer, oldId?: number) => {
      let tradeName = customer.tradeName?.trim();
      if (!tradeName) {
        const words = customer.name.trim().split(/\s+/);
        tradeName = words.slice(0, 3).join(" ");
      }
      const updated = { ...customer, tradeName, tenantId: activeTenantId };
      const actualOldId = oldId !== undefined ? oldId : customer.id;
      if (
        actualOldId !== customer.id &&
        filteredCustomers.some((existing) => existing.id === customer.id)
      ) {
        throw new Error(`O código do cliente ${customer.id} já está cadastrado nesta empresa.`);
      }

      const documentIdsByCustomerId = customerDocumentIdsByTenantRef.current.get(activeTenantId);
      const oldDocumentId =
        documentIdsByCustomerId?.get(actualOldId) ||
        tenantCustomerDocumentId(activeTenantId, actualOldId);

      if (actualOldId !== customer.id) {
        const newDocumentId = tenantCustomerDocumentId(activeTenantId, customer.id);
        if (!isDemoMode) {
          const batch = writeBatch(db);
          batch.set(doc(db, "customers", newDocumentId), cleanUndefined(updated));
          batch.delete(doc(db, "customers", oldDocumentId));
          await batch.commit();
        }
        const nextDocumentIdsByCustomerId = new Map(documentIdsByCustomerId || []);
        nextDocumentIdsByCustomerId.delete(actualOldId);
        nextDocumentIdsByCustomerId.set(customer.id, newDocumentId);
        customerDocumentIdsByTenantRef.current.set(activeTenantId, nextDocumentIdsByCustomerId);
      } else {
        const current = filteredCustomers.find((c) => c.id === customer.id);
        if (current && JSON.stringify(current) === JSON.stringify(updated))
          return;
        await setDoc(
          doc(db, "customers", oldDocumentId),
          cleanUndefined(updated),
          { merge: true },
        );
      }
    },
    deleteCustomer: async (id: number) => {
      const documentId =
        customerDocumentIdsByTenantRef.current.get(activeTenantId)?.get(id) ||
        tenantCustomerDocumentId(activeTenantId, id);
      await safeDeleteDoc(doc(db, "customers", documentId));
      const documentIdsByCustomerId = new Map(
        customerDocumentIdsByTenantRef.current.get(activeTenantId) || [],
      );
      documentIdsByCustomerId.delete(id);
      customerDocumentIdsByTenantRef.current.set(activeTenantId, documentIdsByCustomerId);
    },

    sectors: filteredSectors,
    addSector: async (sector: Omit<Sector, "id">) => {
      const id = getUniqueNumericId();
      await setDoc(
        doc(db, "sectors", id.toString()),
        cleanUndefined({ ...sector, id, tenantId: (sector as any).tenantId || activeTenantId }),
      );
    },
    updateSector: async (sector: Sector) => {
      const current = sectors.find((s) => s.id === sector.id);
      const updatedSector = { ...sector, tenantId: (sector as any).tenantId || activeTenantId };
      if (current && JSON.stringify(current) === JSON.stringify(updatedSector)) return;
      await setDoc(
        doc(db, "sectors", sector.id.toString()),
        cleanUndefined(updatedSector),
        { merge: true },
      );
    },
    deleteSector: async (id: number) => {
      await safeDeleteDoc(doc(db, "sectors", id.toString()));
    },

    productFlows: filteredProductFlows,
    addProductFlow: async (flow: Omit<ProductFlow, "id">) => {
      const id = getUniqueNumericId();
      await setDoc(
        doc(db, "productFlows", id.toString()),
        cleanUndefined({ ...flow, id, tenantId: (flow as any).tenantId || activeTenantId }),
      );
    },
    updateProductFlow: async (flow: ProductFlow) => {
      const current = productFlows.find((f) => f.id === flow.id);
      const updatedFlow = { ...flow, tenantId: (flow as any).tenantId || activeTenantId };
      if (current && JSON.stringify(current) === JSON.stringify(updatedFlow)) return;
      await setDoc(
        doc(db, "productFlows", flow.id.toString()),
        cleanUndefined(updatedFlow),
        { merge: true },
      );
    },
    deleteProductFlow: async (id: number) => {
      await safeDeleteDoc(doc(db, "productFlows", id.toString()));
    },

    flows: filteredFlows,
    addFlow: async (flow: Omit<import("./types").Flow, "id">) => {
      const id = "flow_" + Date.now() + "_" + Math.floor(Math.random() * 1000);
      const newFlow = cleanUndefined({
        ...flow,
        id,
        tenantId: (flow as any).tenantId || activeTenantId,
        createdAt: flow.createdAt || Date.now(),
        updatedAt: Date.now(),
      });
      await setDoc(doc(db, "flows", id), newFlow);
      return id;
    },
    updateFlow: async (flow: import("./types").Flow) => {
      const updatedFlow = cleanUndefined({
        ...flow,
        tenantId: (flow as any).tenantId || activeTenantId,
        updatedAt: Date.now(),
      });
      await setDoc(doc(db, "flows", String(flow.id)), updatedFlow, { merge: true });
    },
    deleteFlow: async (id: string) => {
      await safeDeleteDoc(doc(db, "flows", String(id)));
    },

    rejectionReasons: filteredRejectionReasons,
    addRejectionReason: async (reason: Omit<import("./types").RejectionReason, "id">) => {
      const id = "motivo_" + Date.now() + "_" + Math.floor(Math.random() * 1000);
      const newReason = cleanUndefined({
        ...reason,
        id,
        tenantId: (reason as any).tenantId || activeTenantId,
        createdAt: reason.createdAt || Date.now(),
      });
      await setDoc(doc(db, "rejectionReasons", id), newReason);
      return id;
    },
    updateRejectionReason: async (reason: import("./types").RejectionReason) => {
      const updated = cleanUndefined({
        ...reason,
        tenantId: (reason as any).tenantId || activeTenantId,
      });
      await setDoc(doc(db, "rejectionReasons", String(reason.id)), updated, { merge: true });
    },
    deleteRejectionReason: async (id: string) => {
      await safeDeleteDoc(doc(db, "rejectionReasons", String(id)));
    },

    productionSteps: filteredProductionSteps,
    addProductionStep: async (step: Omit<import("./types").ProductionStep, "id">) => {
      const id = "step_" + Date.now() + "_" + Math.floor(Math.random() * 10000);
      const newStep = cleanUndefined({
        ...step,
        id,
        tenantId: (step as any).tenantId || activeTenantId,
        createdAt: step.createdAt || Date.now(),
        updatedAt: Date.now(),
      });
      await setDoc(doc(db, "productionSteps", id), newStep);
      return id;
    },
    updateProductionStep: async (step: import("./types").ProductionStep) => {
      const updated = cleanUndefined({
        ...step,
        tenantId: (step as any).tenantId || activeTenantId,
        updatedAt: Date.now(),
      });
      await setDoc(doc(db, "productionSteps", String(step.id)), updated, { merge: true });
    },
    deleteProductionStep: async (id: string) => {
      await safeDeleteDoc(doc(db, "productionSteps", String(id)));
    },

    productionBatches: filteredProductionBatches,
    syncProductionBatchFulfillment,
    setProductionBatchOrderFlag: async (
      batchId: number,
      orderId: number,
      field: "checkedOrderIds" | "liberatedOrderIds",
      enabled: boolean,
    ) => {
      const batch = filteredProductionBatches.find((candidate) => candidate.id === batchId);
      if (!batch || !batch.orderIds.includes(orderId)) {
        throw new Error("O item não está disponível neste lote. Atualize a tela e tente novamente.");
      }
      if (!isDemoMode) {
        // Atualiza somente a marcação: cliques rápidos e operadores diferentes
        // não podem sobrescrever as outras marcações ou os dados do lote.
        await updateDocFirebase(doc(db, "productionBatches", String(batchId)), {
          [field]: enabled ? arrayUnion(orderId) : arrayRemove(orderId),
        });
      }
      setProductionBatches((previous) => previous.map((candidate) => {
        if (candidate.id !== batchId) return candidate;
        const ids = candidate[field] || [];
        return {
          ...candidate,
          [field]: enabled
            ? Array.from(new Set([...ids, orderId]))
            : ids.filter((id) => id !== orderId),
        };
      }));
    },
    setProductionBatchStatus: async (
      batchId: number,
      status: ProductionBatch["status"],
    ) => {
      const batch = filteredProductionBatches.find(
        (candidate) => candidate.id === batchId,
      );
      if (!batch) {
        throw new Error("O lote não pertence à empresa ativa.");
      }
      if (batch.status === status) return;
      if (!isDemoMode) {
        await updateDocFirebase(doc(db, "productionBatches", String(batchId)), {
          status,
        });
      }
      setProductionBatches((previous) =>
        previous.map((candidate) =>
          candidate.id === batchId ? { ...candidate, status } : candidate,
        ),
      );
    },
    addProductionBatch: async (batch: Omit<ProductionBatch, "id">) => {
      const requestedTenantId = (batch as any).tenantId;
      if (requestedTenantId && requestedTenantId !== activeTenantId) {
        throw new Error("O lote deve pertencer à empresa ativa.");
      }
      assertProductionBatchSector(batch.sectorId);
      const id = getUniqueNumericId();
      await setDoc(
        doc(db, "productionBatches", id.toString()),
        cleanUndefined({ ...batch, id, tenantId: activeTenantId }),
      );
      return id;
    },
    updateProductionBatch: async (batch: ProductionBatch) => {
      const current = productionBatches.find((candidate) => candidate.id === batch.id);
      const tenantToKeep = (batch as any).tenantId || (current as any)?.tenantId || activeTenantId;
      if (tenantToKeep !== activeTenantId) {
        throw new Error("O lote não pertence à empresa ativa.");
      }
      assertProductionBatchSector(batch.sectorId);
      const updatedBatch = { ...batch, tenantId: activeTenantId };
      if (current && JSON.stringify(current) === JSON.stringify(updatedBatch)) return;
      await setDoc(
        doc(db, "productionBatches", batch.id.toString()),
        cleanUndefined(updatedBatch),
        { merge: true },
      );
    },
    deleteProductionBatch: async (id: number) => {
      await runWrite("Excluir Lote de Produção", async () => {
        // 1. Delete the batch document
        await safeDeleteDoc(doc(db, "productionBatches", id.toString()));

        // 2. Cascade delete steps linked to this batch
        const matchingSteps = (filteredProductionSteps || []).filter(
          (s) => Number(s.loteId) === Number(id) || String(s.loteId) === String(id)
        );
        for (const s of matchingSteps) {
          if (s.id) {
            await safeDeleteDoc(doc(db, "productionSteps", s.id.toString()));
          }
        }

        // 3. Cascade delete logs linked to this batch
        const matchingLogs = (filteredLogs || []).filter(
          (l) => Number(l.loteId) === Number(id) || String(l.loteId) === String(id)
        );
        for (const l of matchingLogs) {
          if (l.id) {
            await safeDeleteDoc(doc(db, "logs", l.id.toString()));
          }
        }
      });
    },

    productionAgendas: filteredProductionAgendas,
    addProductionAgenda: async (agenda: Omit<ProductionAgenda, "id">) => {
      const id = getUniqueNumericId();
      await setDoc(
        doc(db, "productionAgendas", id.toString()),
        cleanUndefined({ ...agenda, id, tenantId: (agenda as any).tenantId || activeTenantId }),
      );
    },
    updateProductionAgenda: async (agenda: ProductionAgenda) => {
      const current = productionAgendas.find((a) => a.id === agenda.id);
      if (current && JSON.stringify(current) === JSON.stringify(agenda)) return;
      await setDoc(
        doc(db, "productionAgendas", agenda.id.toString()),
        cleanUndefined(agenda),
        { merge: true },
      );
    },
    deleteProductionAgenda: async (id: number) => {
      await safeDeleteDoc(doc(db, "productionAgendas", id.toString()));
    },

    coilCuttingPlans: filteredCoilCuttingPlans,
    addCoilCuttingPlan: async (plan: Omit<CoilCuttingPlan, "id">) => {
      const id = getUniqueNumericId();
      await setDoc(
        doc(db, "coilCuttingPlans", id.toString()),
        cleanUndefined({ ...plan, id, tenantId: activeTenantId }),
      );
    },
    updateCoilCuttingPlan: async (plan: CoilCuttingPlan) => {
      const current = coilCuttingPlans.find((p) => p.id === plan.id);
      if (current && JSON.stringify(current) === JSON.stringify(plan)) return;
      await setDoc(
        doc(db, "coilCuttingPlans", plan.id.toString()),
        cleanUndefined(plan),
        { merge: true },
      );
    },
    deleteCoilCuttingPlan: async (id: number) => {
      await safeDeleteDoc(doc(db, "coilCuttingPlans", id.toString()));
    },

    cargas: filteredCargas,
    cargasSync,
    addCarga: async (carga: Omit<Carga, "id"> & { id?: string }) => {
      const id =
        carga.id ||
        Date.now().toString() + Math.random().toString(36).substring(2, 6);
      await setDoc(doc(db, "cargas", id), cleanUndefined({ ...carga, id }));
      return id;
    },
    addOrdersToCarga: async (
      id: string,
      requests: CargaOrderAllocationRequest[],
      actor: User,
    ) => {
      const timestamp = Date.now();
      const auditEntry = {
        timestamp,
        userId: actor.id,
        userName: actor.name,
        action: `${requests.length} pedido(s) vinculado(s) à carga`,
      };

      if (isDemoMode) {
        const current = cargas.find((carga) => carga.id === id);
        if (!current) throw new Error("A carga não foi encontrada. Atualize a tela e tente novamente.");
        const merged = mergeCargaOrderAllocations(current, requests);
        setCargas((previous) => previous.map((carga) =>
          carga.id === id
            ? { ...carga, ...merged, auditTrail: [...(carga.auditTrail || []), auditEntry] }
            : carga,
        ));
        return;
      }

      await runTransaction(db, async (transaction) => {
        const ref = doc(db, "cargas", id);
        const snapshot = await transaction.get(ref);
        if (!snapshot.exists()) throw new Error("A carga não foi encontrada. Atualize a tela e tente novamente.");
        const current = snapshot.data() as Carga;
        const merged = mergeCargaOrderAllocations(current, requests);

        transaction.update(ref, {
          ...merged,
          auditTrail: [...(current.auditTrail || []), auditEntry],
        });
      });
    },
    updateCarga: async (carga: Carga) => {
      const current = cargas.find((c) => c.id === carga.id);
      if (!current) throw new Error("A carga não está mais disponível. Atualize a tela.");
      const changed = Object.fromEntries(
        Object.entries(carga).filter(([key, value]) =>
          key !== "auditTrail" && value !== undefined &&
          JSON.stringify(value) !== JSON.stringify((current as any)[key]),
        ),
      );
      const newAudit = (carga.auditTrail || []).slice((current.auditTrail || []).length);
      if (Object.keys(changed).length === 0 && newAudit.length === 0) return;
      await runTransaction(db, async (transaction) => {
        const ref = doc(db, "cargas", carga.id);
        const snapshot = await transaction.get(ref);
        if (!snapshot.exists()) throw new Error("A carga foi excluída. Atualize a tela.");
        const live = snapshot.data() as Carga;
        for (const key of Object.keys(changed)) {
          if (JSON.stringify((live as any)[key]) !== JSON.stringify((current as any)[key])) {
            throw new Error("A carga foi alterada por outra pessoa. Confira os dados atualizados e tente novamente.");
          }
        }
        transaction.update(ref, {
          ...cleanUndefined(changed),
          ...(newAudit.length ? { auditTrail: [...(live.auditTrail || []), ...newAudit] } : {}),
        });
      });
    },
    removeOrderFromCarga: async (
      id: string,
      orderId: number,
      actor: User,
    ) => {
      const tenantCarga = filteredCargas.find((carga) => carga.id === id);
      if (!tenantCarga) {
        throw new Error("A carga não está mais disponível para alteração nesta empresa.");
      }
      if (!Number.isInteger(orderId) || orderId <= 0) {
        throw new Error("O item do pedido não possui um identificador válido.");
      }
      if (!ORDER_ALLOCATION_ALLOWED_STATUSES.has(tenantCarga.status)) {
        throw new Error("Esta carga não está disponível para remover itens.");
      }
      if (!(tenantCarga.orderIds || []).some((id) => Number(id) === orderId)) {
        throw new Error("Este item já não está vinculado à carga. Atualize a tela e tente novamente.");
      }

      const auditEntry = {
        timestamp: Date.now(),
        userId: actor.id,
        userName: actor.name,
        action: "Item " + orderId + " removido da carga",
      };
      const removeQuantity = (source?: Record<number, number>) => {
        const next = { ...(source || {}) };
        delete next[orderId];
        return next;
      };

      if (isDemoMode) {
        setCargas((previous) =>
          previous.map((carga) =>
            carga.id === id
              ? {
                  ...carga,
                  orderIds: (carga.orderIds || []).filter((existingId) => Number(existingId) !== orderId),
                  orderQuantities: removeQuantity(carga.orderQuantities),
                  separatedQuantities: removeQuantity(carga.separatedQuantities),
                  auditTrail: [...(carga.auditTrail || []), auditEntry],
                }
              : carga,
          ),
        );
        return;
      }

      await runTransaction(db, async (transaction) => {
        const ref = doc(db, "cargas", id);
        const snapshot = await transaction.get(ref);
        if (!snapshot.exists()) throw new Error("A carga foi excluída. Atualize a tela e tente novamente.");

        const live = snapshot.data() as Carga;
        if (!ORDER_ALLOCATION_ALLOWED_STATUSES.has(live.status)) {
          throw new Error("Esta carga não está disponível para remover itens.");
        }
        const liveOrderIds = live.orderIds || [];
        const remainingOrderIds = liveOrderIds.filter((existingId) => Number(existingId) !== orderId);
        if (remainingOrderIds.length === liveOrderIds.length) {
          throw new Error("Este item já não está vinculado à carga. Atualize a tela e tente novamente.");
        }

        transaction.update(ref, {
          orderIds: remainingOrderIds,
          orderQuantities: removeQuantity(live.orderQuantities),
          separatedQuantities: removeQuantity(live.separatedQuantities),
          auditTrail: [...(live.auditTrail || []), auditEntry],
        });
      });
    },
    reassignOrdersToCarga: async (
      orderIds: number[],
      allocations: Array<{ orderId: number; quantity: number }>,
      targetCargaId: string | null,
      actor: User,
      actionLabel = "Vínculo de pedido atualizado",
    ) => {
      if (!canManageExpedition(activeTenantId, actor)) {
        throw new Error("Seu usuário não tem permissão para alterar vínculos de carga.");
      }
      const affectedOrderIds = Array.from(new Set([
        ...orderIds.map(Number),
        ...allocations.map((allocation) => Number(allocation.orderId)),
      ]));
      if (affectedOrderIds.some((id) => !Number.isInteger(id) || id <= 0)) {
        throw new Error("Um dos itens do pedido não possui um identificador válido.");
      }
      const invoicedOrder = filteredOrders.find((order) =>
        affectedOrderIds.includes(order.id) && getOrderBillingSummary(order).invoiced > 0,
      );
      if (invoicedOrder) {
        throw new Error(`O item ${invoicedOrder.id} já possui faturamento. Cancele o faturamento antes de alterar a carga.`);
      }

      const allocationByOrder = new Map<number, number>();
      allocations.forEach(({ orderId, quantity }) => {
        const normalizedId = Number(orderId);
        const normalizedQuantity = Number(quantity);
        if (!Number.isInteger(normalizedQuantity) || normalizedQuantity <= 0) {
          throw new Error(`A quantidade vinculada ao item ${normalizedId} é inválida.`);
        }
        allocationByOrder.set(normalizedId, normalizedQuantity);
      });

      const currentLoads = filteredCargas.filter((carga) =>
        (carga.orderIds || []).some((id) => affectedOrderIds.includes(Number(id))),
      );
      const cargaIdsToRead = new Set<string>(currentLoads.map((carga) => carga.id));
      if (targetCargaId) cargaIdsToRead.add(targetCargaId);
      if (cargaIdsToRead.size === 0) return;

      const applyReassignment = (liveLoads: Map<string, Carga>) => {
        const target = targetCargaId ? liveLoads.get(targetCargaId) : undefined;
        if (targetCargaId && !target) {
          throw new Error("A carga selecionada não foi encontrada. Atualize a tela.");
        }
        if (target && !["PLANEJADA", "ABERTA"].includes(target.status)) {
          throw new Error("A carga selecionada já está em etapa operacional e não aceita alteração de pedidos.");
        }

        const updates = new Map<string, Carga>();
        liveLoads.forEach((carga) => {
          const hasAffectedOrder = (carga.orderIds || []).some((id) =>
            affectedOrderIds.includes(Number(id)),
          );
          const isTarget = carga.id === targetCargaId;
          if (!hasAffectedOrder && !isTarget) return;
          if (!["PLANEJADA", "ABERTA"].includes(carga.status)) {
            throw new Error(`A carga ${carga.name || carga.routeName || carga.id} já avançou no processo. Não é possível mover esses pedidos com segurança.`);
          }
          for (const id of affectedOrderIds) {
            if ((carga.separatedQuantities?.[id] || 0) > 0) {
              throw new Error(`O item ${id} já possui separação apontada na carga ${carga.name || carga.id}; a troca foi bloqueada para preservar a operação.`);
            }
          }

          const nextOrderIds = (carga.orderIds || []).filter((id) =>
            !affectedOrderIds.includes(Number(id)),
          );
          const nextOrderQuantities = { ...(carga.orderQuantities || {}) } as Record<number, number>;
          const nextSeparatedQuantities = { ...(carga.separatedQuantities || {}) } as Record<number, number>;
          affectedOrderIds.forEach((id) => {
            delete nextOrderQuantities[id];
            delete nextSeparatedQuantities[id];
          });

          if (isTarget) {
            allocationByOrder.forEach((quantity, orderId) => {
              if (!nextOrderIds.some((id) => Number(id) === orderId)) nextOrderIds.push(orderId);
              nextOrderQuantities[orderId] = quantity;
            });
          }

          const targetLabel = target ? `${target.routeName || target.name} (${target.scheduledDate || target.departureDate || "sem data"})` : "sem carga";
          updates.set(carga.id, {
            ...carga,
            orderIds: nextOrderIds,
            orderQuantities: nextOrderQuantities,
            separatedQuantities: nextSeparatedQuantities,
            auditTrail: [
              ...(carga.auditTrail || []),
              {
                timestamp: Date.now(),
                userId: actor.id,
                userName: actor.name,
                action: `${actionLabel}: ${affectedOrderIds.length} item(ns) reprogramado(s) para ${targetLabel}`,
              },
            ],
          });
        });
        return updates;
      };

      if (isDemoMode) {
        const liveLoads = new Map<string, Carga>(
          cargas
            .filter((carga) => cargaIdsToRead.has(carga.id))
            .map((carga): [string, Carga] => [carga.id, carga]),
        );
        const updates = applyReassignment(liveLoads);
        setCargas((previous) => previous.map((carga) => updates.get(carga.id) || carga));
        return;
      }

      await runTransaction(db, async (transaction) => {
        const liveLoads = new Map<string, Carga>();
        for (const id of cargaIdsToRead) {
          const snapshot = await transaction.get(doc(db, "cargas", id));
          if (!snapshot.exists()) {
            throw new Error("Uma das cargas do pedido não foi encontrada. Atualize a tela antes de tentar novamente.");
          }
          const carga = snapshot.data() as Carga;
          if (String(carga.tenantId || "") !== String(activeTenantId || "")) {
            throw new Error("A carga não pertence à empresa ativa. Atualize a tela.");
          }
          liveLoads.set(id, carga);
        }

        const updates = applyReassignment(liveLoads);
        updates.forEach((carga, id) => {
          transaction.update(doc(db, "cargas", id), {
            orderIds: carga.orderIds,
            orderQuantities: cleanUndefined(carga.orderQuantities || {}),
            separatedQuantities: cleanUndefined(carga.separatedQuantities || {}),
            auditTrail: carga.auditTrail || [],
          });
        });
      });
    },
    updateCargaSeparation: async (id: string, orderId: number, value: number, actor: User) => {
      if (!Number.isFinite(value) || !Number.isInteger(value)) throw new Error("Informe uma quantidade inteira.");
      await runTransaction(db, async (transaction) => {
        const ref = doc(db, "cargas", id);
        const snapshot = await transaction.get(ref);
        if (!snapshot.exists()) throw new Error("Carga não encontrada.");
        const carga = snapshot.data() as Carga;
        if (!["LIBERADA", "EM_SEPARACAO", "FATURADA_PARCIAL", "PRONTA"].includes(carga.status)) {
          throw new Error("Esta carga não aceita novos apontamentos de separação.");
        }
        if (!(carga.orderIds || []).includes(orderId)) throw new Error("O item não está mais vinculado a esta carga.");
        const allocated = Number(carga.orderQuantities?.[orderId] || 0);
        if (value < 0 || value > allocated) throw new Error(`Quantidade permitida: 0 a ${allocated}.`);
        const updates: Record<string, unknown> = {
          [`separatedQuantities.${orderId}`]: value,
          auditTrail: [...(carga.auditTrail || []), {
            timestamp: Date.now(), userId: actor.id, userName: actor.name,
            action: `Separação do item ${orderId} ajustada para ${value} un`,
          }],
        };
        if (carga.status === "LIBERADA" && value > 0) updates.status = "EM_SEPARACAO";
        if (carga.status === "PRONTA" && value < allocated) updates.status = "EM_SEPARACAO";
        if (carga.status === "FATURADA_PARCIAL" && carga.preBillingStatus === "PRONTA" && value < allocated) {
          updates.preBillingStatus = "EM_SEPARACAO";
        }
        transaction.update(ref, updates);
      });
    },
    markCargaReady: async (id: string, actor: User) => {
      await runTransaction(db, async (transaction) => {
        const ref = doc(db, "cargas", id);
        const snapshot = await transaction.get(ref);
        if (!snapshot.exists()) throw new Error("Carga não encontrada.");
        const carga = snapshot.data() as Carga;
        if (!["LIBERADA", "EM_SEPARACAO", "FATURADA_PARCIAL"].includes(carga.status)) {
          throw new Error("O status da carga mudou. Atualize a tela.");
        }
        if (!isFullySeparated(carga)) {
          throw new Error("A carga só pode ser marcada pronta após separar todas as unidades.");
        }
        transaction.update(ref, {
          ...(carga.status === "FATURADA_PARCIAL"
            ? { preBillingStatus: "PRONTA" }
            : { status: "PRONTA" }),
          auditTrail: [...(carga.auditTrail || []), {
            timestamp: Date.now(), userId: actor.id, userName: actor.name,
            action: "Carga marcada como pronta pela embalagem",
          }],
        });
      });
    },
    deleteCarga: async (id: string) => {
      await safeDeleteDoc(doc(db, "cargas", id));
    },

    expeditionRoutes: filteredExpeditionRoutes,
    addExpeditionRoute: async (route: Omit<ExpeditionRoute, "id"> & { id?: string }) => {
      const id = route.id || `route_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      await setDoc(
        doc(db, "expeditionRoutes", id),
        cleanUndefined({ ...route, id, tenantId: (route as any).tenantId || activeTenantId }),
      );
      return id;
    },
    updateExpeditionRoute: async (route: ExpeditionRoute) => {
      const current = expeditionRoutes.find((r) => r.id === route.id);
      const updated = { ...route, tenantId: route.tenantId || (current as any)?.tenantId || activeTenantId };
      if (current && JSON.stringify(current) === JSON.stringify(updated)) return;
      await setDoc(doc(db, "expeditionRoutes", route.id), cleanUndefined(updated), { merge: true });
    },
    deleteExpeditionRoute: async (id: string) => {
      await safeDeleteDoc(doc(db, "expeditionRoutes", id));
    },

    productionSchedules,
    saveProductionSchedule: async (sched: ProductionSchedule) => {
      await setDoc(
        doc(db, "productionSchedules", sched.id),
        cleanUndefined(sched),
      );
      localStorage.setItem("production_schedule", JSON.stringify(sched));
    },
    extraHours: filteredExtraHours,
    addExtraHour: async (entry: Omit<ExtraHourEntry, "id">) => {
      const id = Date.now().toString();
      const full = { ...entry, id };
      await setDoc(doc(db, "extraHours", id), cleanUndefined(full));
    },
    deleteExtraHour: async (id: string) => {
      await safeDeleteDoc(doc(db, "extraHours", id));
    },

    agentReports,
    systemSettings: filteredSystemSettings,
    teksystemBillingMonthlyTotals: filteredTekSystemBillingMonthlyTotals,
    teksystemRepresentativeBillingMonthlyTotals: filteredTekSystemRepresentativeBillingMonthlyTotals,
    saveSystemSettings: async (settings: SystemSettings) => {
      const logicalId = String(settings.id || "default").trim();
      const storageId = systemSettingsDocumentId(activeTenantId, logicalId);
      await setDoc(
        doc(db, "systemSettings", storageId),
        cleanUndefined({ ...settings, id: logicalId, tenantId: activeTenantId }),
        { merge: true },
      );
    },
    saveTenantSystemConfig: async (settings: {
      companyName: string;
      companyLogoUrl: string;
      systemName: string;
      primaryColor: string;
      monthlyBillingGoal?: number;
      exigirQualidadeNaEmbalagem: boolean;
      soldaProcesses: string[];
    }) => {
      if (isDemoMode) return;
      return callAuthenticatedApi("/api/tenant-settings", "PUT", settings);
    },

    tornoEvents: filteredTornoEvents,
    addTornoEvent: async (event: Omit<TornoEvent, "id">) => {
      const id = Date.now().toString();
      await setDoc(
        doc(db, "tornoEvents", id),
        cleanUndefined({ ...event, id }),
      );
    },

    machineStops: filteredMachineStops,
    addMachineStop: async (stop: Omit<MachineStop, "id">) => {
      const tenantId = activeTenantId;
      if (!tenantId || tenantId === "global") {
        throw new Error("O registro de parada exige uma empresa ativa.");
      }

      const id = "stop_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7);
      if (isDemoMode) return id;

      const timestamp = Number(stop.timestamp) || Date.now();
      const stopRecord: MachineStop = { ...stop, id, tenantId };
      const batch = writeBatch(db);
      batch.set(doc(db, "machineStops", id), cleanUndefined(stopRecord));

      if (stop.reason === "MANUTENÇÃO" || stop.reason === "QUEBRA") {
        const orderId = "maintenance_" + id;
        const endedAt = stop.status === "RESOLVIDO" ? stop.resolvedAt : undefined;
        const order: MaintenanceOrder = {
          id: orderId,
          tenantId,
          source: "PARADA_OPERADOR",
          recordType: "INTERVENCAO",
          machineName: stop.machineName,
          sectorId: stop.sectorId,
          sectorName: stop.sectorName,
          category: "CORRETIVA",
          priority: stop.reason === "QUEBRA" ? "ALTA" : "NORMAL",
          description: stop.description || stop.otherReasonDescription || stop.reason,
          status: stop.status === "RESOLVIDO" ? "CONCLUIDA" : "ABERTA",
          createdAt: timestamp,
          requesterId: stop.operatorId,
          requesterName: stop.operatorName,
          machineStopId: id,
          interruptionStartedAt: timestamp,
          interruptionEndedAt: endedAt,
          interruptionDurationMinutes: stop.status === "RESOLVIDO" ? stop.durationMinutes : undefined,
          completedAt: stop.status === "RESOLVIDO" ? endedAt : undefined,
        };
        batch.set(doc(db, "maintenanceOrders", orderId), cleanUndefined(order));
      }

      await batch.commit();
      return id;
    },
    updateMachineStop: async (id: string, updates: Partial<MachineStop>) => {
      const existingStop = filteredMachineStops.find(
        (stop) => stop.id === id && stop.tenantId === activeTenantId,
      );
      if (!existingStop) {
        throw new Error("A parada não pertence à empresa ativa ou não está disponível.");
      }

      const safeUpdates: Partial<MachineStop> = { ...updates };
      delete safeUpdates.id;
      delete safeUpdates.tenantId;

      if (updates.status === "RESOLVIDO") {
        const stopRef = doc(db, "machineStops", id);
        const linkedOrderRef = doc(db, "maintenanceOrders", "maintenance_" + id);
        const interruptionEndedAt = updates.resolvedAt || Date.now();
        const interruptionDurationMinutes =
          updates.durationMinutes ??
          Math.max(0, Math.round((interruptionEndedAt - existingStop.timestamp) / 60000));

        await runTransaction(db, async (transaction) => {
          const [stopSnapshot, linkedOrderSnapshot] = await Promise.all([
            transaction.get(stopRef),
            transaction.get(linkedOrderRef),
          ]);
          if (!stopSnapshot.exists() || stopSnapshot.data().tenantId !== activeTenantId) {
            throw new Error("A parada não pertence à empresa ativa ou não está disponível.");
          }

          transaction.update(stopRef, cleanUndefined(safeUpdates));
          if (
            linkedOrderSnapshot.exists() &&
            linkedOrderSnapshot.data().tenantId === activeTenantId &&
            linkedOrderSnapshot.data().machineStopId === id
          ) {
            transaction.update(linkedOrderRef, cleanUndefined({
              interruptionEndedAt,
              interruptionDurationMinutes,
            }));
          }
        });
        return;
      }

      await updateDoc(doc(db, "machineStops", id), cleanUndefined(safeUpdates));
    },
    maintenanceOrders: filteredMaintenanceOrders,
    maintenanceWorkLogs: filteredMaintenanceWorkLogs,
    maintenanceAssets: filteredMaintenanceAssets,
    preventiveMaintenancePlans: filteredPreventiveMaintenancePlans,
    addMaintenanceAsset: async (asset: Omit<MaintenanceAsset, "id" | "tenantId">) => {
      const tenantId = activeTenantId;
      if (!tenantId || tenantId === "global") throw new Error("O cadastro exige uma empresa ativa.");
      const id = "maintenance_asset_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
      const scopedAsset: MaintenanceAsset = { ...asset, id, tenantId };
      if (isDemoMode) {
        setMaintenanceAssets((current) => [...current, scopedAsset]);
        return id;
      }
      await setDoc(doc(db, "maintenanceAssets", id), cleanUndefined(scopedAsset));
      return id;
    },
    updateMaintenanceAsset: async (id: string, updates: Partial<MaintenanceAsset>) => {
      const existing = filteredMaintenanceAssets.find((asset) => asset.id === id && asset.tenantId === activeTenantId);
      if (!existing) throw new Error("O equipamento não pertence à empresa ativa.");
      const safeUpdates: Partial<MaintenanceAsset> = { ...updates };
      delete safeUpdates.id;
      delete safeUpdates.tenantId;
      if (isDemoMode) {
        setMaintenanceAssets((current) => current.map((asset) => asset.id === id ? { ...asset, ...safeUpdates } : asset));
        return;
      }
      await updateDoc(doc(db, "maintenanceAssets", id), cleanUndefined(safeUpdates));
    },
    addPreventiveMaintenancePlan: async (plan: Omit<PreventiveMaintenancePlan, "id" | "tenantId">) => {
      const tenantId = activeTenantId;
      if (!tenantId || tenantId === "global") throw new Error("O plano exige uma empresa ativa.");
      const asset = filteredMaintenanceAssets.find((item) => item.id === plan.assetId && item.active);
      if (!asset) throw new Error("Selecione um equipamento ativo da empresa atual.");
      const sectorId = plan.sectorId ?? asset.sectorId;
      if (sectorId !== undefined && sectorId !== "") {
        const validSector = sectors.some((sector) =>
          String(sector.id) === String(sectorId) &&
          preventivePlanBelongsToTenant(sector as Sector & { tenantId?: string }, tenantId),
        );
        if (!validSector) throw new Error("O setor selecionado não pertence à empresa ativa.");
      }
      const id = "preventive_plan_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
      const scopedPlan: PreventiveMaintenancePlan = {
        ...plan,
        id,
        tenantId,
        assetName: asset.name,
        sectorId,
        sectorName: plan.sectorName || asset.sectorName,
      };
      if (isDemoMode) {
        setPreventiveMaintenancePlans((current) => [...current, scopedPlan]);
        return id;
      }
      await setDoc(doc(db, "preventiveMaintenancePlans", id), cleanUndefined(scopedPlan));
      return id;
    },
    updatePreventiveMaintenancePlan: async (id: string, updates: Partial<PreventiveMaintenancePlan>) => {
      const existing = filteredPreventiveMaintenancePlans.find((plan) => plan.id === id && plan.tenantId === activeTenantId);
      if (!existing) throw new Error("O plano não pertence à empresa ativa.");
      const safeUpdates: Partial<PreventiveMaintenancePlan> = { ...updates };
      delete safeUpdates.id;
      delete safeUpdates.tenantId;
      if (safeUpdates.assetId) {
        const asset = filteredMaintenanceAssets.find((item) => item.id === safeUpdates.assetId && item.active);
        if (!asset) throw new Error("Selecione um equipamento ativo da empresa atual.");
        safeUpdates.assetName = asset.name;
        if (safeUpdates.sectorId === undefined) {
          safeUpdates.sectorId = asset.sectorId;
          safeUpdates.sectorName = asset.sectorName;
        }
      }
      if (safeUpdates.sectorId !== undefined && safeUpdates.sectorId !== "") {
        const validSector = sectors.some((sector) =>
          String(sector.id) === String(safeUpdates.sectorId) &&
          preventivePlanBelongsToTenant(sector as Sector & { tenantId?: string }, activeTenantId),
        );
        if (!validSector) throw new Error("O setor selecionado não pertence à empresa ativa.");
      }
      if (isDemoMode) {
        setPreventiveMaintenancePlans((current) => current.map((plan) => plan.id === id ? { ...plan, ...safeUpdates, updatedAt: Date.now() } : plan));
        return;
      }
      await updateDoc(doc(db, "preventiveMaintenancePlans", id), cleanUndefined({ ...safeUpdates, updatedAt: Date.now() }));
    },
    startPreventiveMaintenance: async (planId: string, startedBy: Pick<User, "id" | "name">) => {
      const tenantId = activeTenantId;
      if (!tenantId || tenantId === "global") throw new Error("A OS exige uma empresa ativa.");
      const plan = filteredPreventiveMaintenancePlans.find((item) => item.id === planId && item.tenantId === tenantId);
      if (!plan?.active) throw new Error("O plano não pertence à empresa ativa ou está desativado.");
      const cycleDate = plan.nextDueDate || "FIRST";
      const orderId = preventiveOrderId(plan.id, cycleDate);
      if (isDemoMode) return orderId;
      const planRef = doc(db, "preventiveMaintenancePlans", planId);
      const assetRef = doc(db, "maintenanceAssets", plan.assetId);
      const orderRef = doc(db, "maintenanceOrders", orderId);
      return runTransaction(db, async (transaction) => {
        const planSnapshot = await transaction.get(planRef);
        if (!planSnapshot.exists()) throw new Error("O plano não está disponível.");
        const currentPlan = planSnapshot.data() as PreventiveMaintenancePlan;
        if (!preventivePlanBelongsToTenant(currentPlan, tenantId) || !currentPlan.active) {
          throw new Error("O plano não pertence à empresa ativa ou está desativado.");
        }
        const assetSnapshot = await transaction.get(assetRef);
        if (!assetSnapshot.exists() || !preventivePlanBelongsToTenant(assetSnapshot.data() as MaintenanceAsset, tenantId) || !(assetSnapshot.data() as MaintenanceAsset).active) {
          throw new Error("O equipamento não pertence à empresa ativa.");
        }
        const existingOrder = await transaction.get(orderRef);
        if (existingOrder.exists()) {
          if ((existingOrder.data() as MaintenanceOrder).tenantId !== tenantId) {
            throw new Error("A OS encontrada não pertence à empresa ativa.");
          }
          return orderId;
        }
        const asset = assetSnapshot.data() as MaintenanceAsset;
        const order: MaintenanceOrder = {
          id: orderId,
          tenantId,
          source: "MANUAL",
          recordType: "SERVICO",
          machineName: asset.name,
          sectorId: currentPlan.sectorId ?? asset.sectorId,
          sectorName: currentPlan.sectorName || asset.sectorName,
          category: "PREVENTIVA",
          priority: "NORMAL",
          description: currentPlan.activity,
          status: "ABERTA",
          createdAt: Date.now(),
          requesterId: startedBy.id,
          requesterName: startedBy.name,
          technicianId: currentPlan.responsibleUserId || startedBy.id,
          technicianName: currentPlan.responsibleUserName || startedBy.name,
          preventivePlanId: currentPlan.id,
          preventiveDueDate: currentPlan.nextDueDate,
        };
        transaction.set(orderRef, cleanUndefined(order));
        return orderId;
      });
    },
    completePreventiveMaintenanceOrder: async (id: string, updates: Partial<MaintenanceOrder>) => {
      const tenantId = activeTenantId;
      const existing = filteredMaintenanceOrders.find((order) => order.id === id && order.tenantId === tenantId);
      if (!tenantId || tenantId === "global" || !existing) {
        throw new Error("A OS preventiva não pertence à empresa ativa.");
      }
      const safeUpdates: Partial<MaintenanceOrder> = { ...updates };
      delete safeUpdates.id;
      delete safeUpdates.tenantId;
      if (!existing.preventivePlanId) {
        await updateDoc(doc(db, "maintenanceOrders", id), cleanUndefined(safeUpdates));
        return;
      }
      const completedAt = Number(safeUpdates.completedAt || Date.now());
      const completedDate = businessDateFromTimestamp(completedAt);
      const orderRef = doc(db, "maintenanceOrders", id);
      const planRef = doc(db, "preventiveMaintenancePlans", existing.preventivePlanId);
      if (isDemoMode) {
        const plan = filteredPreventiveMaintenancePlans.find((item) => item.id === existing.preventivePlanId);
        if (!plan) throw new Error("O plano preventivo vinculado não está disponível.");
        const nextDueDate = addPreventiveInterval(completedDate, plan.intervalValue, plan.intervalUnit);
        setMaintenanceOrders((current) => current.map((order) => order.id === id ? { ...order, ...safeUpdates } : order));
        setPreventiveMaintenancePlans((current) => current.map((item) => item.id === plan.id
          ? { ...item, lastCompletedDate: completedDate, nextDueDate, updatedAt: Date.now() }
          : item));
        return;
      }
      await runTransaction(db, async (transaction) => {
        const orderSnapshot = await transaction.get(orderRef);
        if (!orderSnapshot.exists()) throw new Error("A OS preventiva não está disponível.");
        const order = orderSnapshot.data() as MaintenanceOrder;
        if (!preventivePlanBelongsToTenant(order, tenantId)) throw new Error("A OS não pertence à empresa ativa.");
        if (!order.preventivePlanId || order.preventivePlanId !== existing.preventivePlanId) {
          throw new Error("A OS não está vinculada ao plano esperado.");
        }
        const planSnapshot = await transaction.get(planRef);
        if (!planSnapshot.exists()) throw new Error("O plano preventivo não está disponível.");
        const plan = planSnapshot.data() as PreventiveMaintenancePlan;
        if (!preventivePlanBelongsToTenant(plan, tenantId)) throw new Error("O plano não pertence à empresa ativa.");
        if (order.status === "CONCLUIDA") return;
        const nextDueDate = addPreventiveInterval(completedDate, plan.intervalValue, plan.intervalUnit);
        transaction.update(orderRef, cleanUndefined(safeUpdates));
        transaction.update(planRef, {
          lastCompletedDate: completedDate,
          nextDueDate,
          updatedAt: Date.now(),
        });
      });
    },
    addMaintenanceOrder: async (
      order: Omit<MaintenanceOrder, "id" | "tenantId">,
      initialWorkLog?: Omit<MaintenanceWorkLog, "id" | "tenantId" | "maintenanceOrderId">,
    ) => {
      const tenantId = activeTenantId;
      if (!tenantId || tenantId === "global") {
        throw new Error("O registro de manutenção exige uma empresa ativa.");
      }

      const id = "maintenance_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7);
      if (isDemoMode) return id;

      const scopedOrder: MaintenanceOrder = { ...order, id, tenantId };
      const batch = writeBatch(db);
      batch.set(doc(db, "maintenanceOrders", id), cleanUndefined(scopedOrder));

      if (initialWorkLog) {
        const logId = "maintenance_log_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7);
        const scopedLog: MaintenanceWorkLog = {
          ...initialWorkLog,
          id: logId,
          tenantId,
          maintenanceOrderId: id,
        };
        batch.set(doc(db, "maintenanceWorkLogs", logId), cleanUndefined(scopedLog));
      }

      await batch.commit();
      return id;
    },
    updateMaintenanceOrder: async (id: string, updates: Partial<MaintenanceOrder>) => {
      const existing = filteredMaintenanceOrders.find(
        (order) => order.id === id && order.tenantId === activeTenantId,
      );
      if (!existing) {
        throw new Error("O registro de manutenção não pertence à empresa ativa ou não está disponível.");
      }
      const safeUpdates: Partial<MaintenanceOrder> = { ...updates };
      delete safeUpdates.id;
      delete safeUpdates.tenantId;
      await updateDoc(doc(db, "maintenanceOrders", id), cleanUndefined(safeUpdates));
    },
    addMaintenanceWorkLog: async (
      workLog: Omit<MaintenanceWorkLog, "id" | "tenantId">,
    ) => {
      const tenantId = activeTenantId;
      if (!tenantId || tenantId === "global") {
        throw new Error("O apontamento exige uma empresa ativa.");
      }
      const relatedOrder = filteredMaintenanceOrders.find(
        (order) => order.id === workLog.maintenanceOrderId && order.tenantId === tenantId,
      );
      if (!relatedOrder) {
        throw new Error("A ordem não pertence à empresa ativa.");
      }

      const id = "maintenance_log_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7);
      if (isDemoMode) return id;
      const scopedLog: MaintenanceWorkLog = { ...workLog, id, tenantId };
      await setDoc(doc(db, "maintenanceWorkLogs", id), cleanUndefined(scopedLog));
      return id;
    },
    updateMaintenanceWorkLog: async (id: string, updates: Partial<MaintenanceWorkLog>) => {
      const existing = filteredMaintenanceWorkLogs.find(
        (log) => log.id === id && log.tenantId === activeTenantId,
      );
      if (!existing) {
        throw new Error("O apontamento não pertence à empresa ativa ou não está disponível.");
      }
      const safeUpdates: Partial<MaintenanceWorkLog> = { ...updates };
      delete safeUpdates.id;
      delete safeUpdates.tenantId;
      delete safeUpdates.maintenanceOrderId;
      await updateDoc(doc(db, "maintenanceWorkLogs", id), cleanUndefined(safeUpdates));
    },

    performanceQuestions: filteredPerformanceQuestions,
    addPerformanceQuestion: async (q: Omit<PerformanceQuestion, "id">) => {
      const id = Date.now().toString();
      await setDoc(
        doc(db, "performanceQuestions", id),
        cleanUndefined({ ...q, id }),
      );
    },
    deletePerformanceQuestion: async (id: string) => {
      await safeDeleteDoc(doc(db, "performanceQuestions", id));
    },

    performanceReviews: filteredPerformanceReviews,
    addPerformanceReview: async (review: Omit<PerformanceReview, "id">) => {
      const id = Date.now().toString();
      await setDoc(
        doc(db, "performanceReviews", id),
        cleanUndefined({ ...review, id }),
      );
    },

    attendances: filteredAttendances,
    saveAttendance: async (attendance: import("./types").AttendanceRecord) => {
      await setDoc(doc(db, "attendances", attendance.id), cleanUndefined(attendance));
    },

    laserQuotes: filteredLaserQuotes,
    addLaserQuote: async (quote: Omit<import("./types").LaserQuote, "id"> & { id?: string }) => {
      const id = quote.id || Date.now().toString();
      const newQuote = { ...quote, id, tenantId: quote.tenantId || activeTenantId };
      await setDoc(doc(db, "laserQuotes", id), cleanUndefined(newQuote));
    },
    updateLaserQuote: async (id: string, updates: Partial<import("./types").LaserQuote>) => {
      await setDoc(doc(db, "laserQuotes", id), cleanUndefined(updates), { merge: true });
    },
    deleteLaserQuote: async (id: string) => {
      await safeDeleteDoc(doc(db, "laserQuotes", id));
    },

    tubularQuotes: filteredTubularQuotes,
    addTubularQuote: async (quote: Omit<TubularQuote, "id"> & { id?: string }) => {
      if (!activeTenantId || activeTenantId === "global") {
        throw new Error("O orçamento tubular exige uma empresa ativa.");
      }
      const id = quote.id || "tub_" + activeTenantId + "_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7);
      const newQuote: TubularQuote = { ...quote, id, tenantId: activeTenantId };
      await setDoc(doc(db, "tubularQuotes", id), cleanUndefined(newQuote));
      return id;
    },
    updateTubularQuote: async (id: string, updates: Partial<TubularQuote>) => {
      if (!activeTenantId || activeTenantId === "global") {
        throw new Error("O orçamento tubular exige uma empresa ativa.");
      }
      const existing = filteredTubularQuotes.find(
        (quote) => quote.id === id && quote.tenantId === activeTenantId,
      );
      if (!existing) {
        throw new Error("O orçamento não pertence à empresa ativa ou não está disponível.");
      }
      const safeUpdates: Partial<TubularQuote> = { ...updates };
      delete safeUpdates.id;
      delete safeUpdates.tenantId;
      await updateDoc(doc(db, "tubularQuotes", id), cleanUndefined(safeUpdates));
    },
    deleteTubularQuote: async (id: string) => {
      if (!activeTenantId || activeTenantId === "global") {
        throw new Error("O orçamento tubular exige uma empresa ativa.");
      }
      const existing = filteredTubularQuotes.find(
        (quote) => quote.id === id && quote.tenantId === activeTenantId,
      );
      if (!existing) {
        throw new Error("O orçamento não pertence à empresa ativa ou não está disponível.");
      }
      await safeDeleteDoc(doc(db, "tubularQuotes", id));
    },

    sheetStocks: filteredSheetStocks,
    sheetStockMovements: filteredSheetStockMovements,
    addSheetStock: async (entry: Omit<SheetStockEntry, "id" | "entryDate" | "currentQuantity"> & { initialQuantity: number; currentQuantity?: number; id?: string }) => {
      const id = entry.id || Date.now().toString();
      const entryDate = Date.now();
      const currentQuantity = entry.currentQuantity !== undefined ? entry.currentQuantity : entry.initialQuantity;
      const newEntry: SheetStockEntry = {
        ...entry,
        id,
        currentQuantity,
        entryDate,
        tenantId: entry.tenantId || activeTenantId,
      };
      await setDoc(doc(db, "sheetStocks", id), cleanUndefined(newEntry));

      // Also create an automatic ENTRADA movement log
      const movId = (Date.now() + 1).toString();
      const mov: SheetStockMovement = {
        id: movId,
        sheetStockId: id,
        invoiceNumber: entry.invoiceNumber,
        supplier: entry.supplier,
        description: `Entrada NF #${entry.invoiceNumber} - ${entry.description} (${entry.dimensions})`,
        type: "ENTRADA",
        quantity: entry.initialQuantity,
        dimensions: entry.dimensions,
        timestamp: entryDate,
        operatorName: entry.createdBy || "PCP/Gerência",
        tenantId: entry.tenantId || activeTenantId,
      };
      await setDoc(doc(db, "sheetStockMovements", movId), cleanUndefined(mov));
      return id;
    },
    updateSheetStock: async (id: string, updates: Partial<SheetStockEntry>) => {
      await setDoc(doc(db, "sheetStocks", id), cleanUndefined(updates), { merge: true });
    },
    deleteSheetStock: async (id: string) => {
      await safeDeleteDoc(doc(db, "sheetStocks", id));
    },
    addSheetStockMovement: async (mov: Omit<SheetStockMovement, "id" | "timestamp"> & { id?: string; timestamp?: number }) => {
      const id = mov.id || Date.now().toString();
      const timestamp = mov.timestamp || Date.now();
      const newMov: SheetStockMovement = {
        ...mov,
        id,
        timestamp,
        tenantId: mov.tenantId || activeTenantId,
      };
      await setDoc(doc(db, "sheetStockMovements", id), cleanUndefined(newMov));
    },

    prensaPendingProductions: filteredPrensaPendingProductions,
    addPrensaPendingProduction: async (entry: Omit<import("./types").PrensaPendingProduction, "id"> & { id?: string }) => {
      const id = entry.id || Date.now().toString();
      const newEntry: import("./types").PrensaPendingProduction = {
        ...entry,
        id,
        tenantId: entry.tenantId || activeTenantId || "imperio",
      };
      await setDoc(doc(db, "prensaPendingProductions", id), cleanUndefined(newEntry));
      return id;
    },
    updatePrensaPendingProduction: async (id: string, updates: Partial<import("./types").PrensaPendingProduction>) => {
      await setDoc(doc(db, "prensaPendingProductions", id), cleanUndefined(updates), { merge: true });
    },
    removePrensaPendingProduction: async (id: string) => {
      await safeDeleteDoc(doc(db, "prensaPendingProductions", id));
    },

    tenants,
    allSectors: filteredSectors,
    addTenant,
    deleteTenant,
    activeTenantId,
    selectedTenantId,
    setSelectedTenantId,
    activeTenant,
  };
}
