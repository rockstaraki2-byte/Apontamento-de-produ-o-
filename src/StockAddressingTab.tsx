import React, { useMemo, useState } from "react";
import { ArrowLeftRight, Boxes, MapPin, Plus, RotateCcw } from "lucide-react";
import type { Item, StockEntry, StockLocation } from "./types";
import { getAddressedQuantity, getUnaddressedQuantity } from "./utils/stockLedger";
import { getItemUnit } from "./utils/unitUtils";
import { SearchablePicker, type SearchablePickerOption } from "./components/SearchablePicker";
import { useDatabase } from "./useDatabase";

type Database = ReturnType<typeof useDatabase>;
type LocationDraft = Pick<StockLocation, "warehouse" | "aisle" | "shelf" | "position">;

function newOperationId() {
  return `wms_${globalThis.crypto?.randomUUID?.() || `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`}`;
}

function defaultStockForItem(item: Item): StockEntry {
  const color = "OUTROS";
  const size = "OUTROS";
  const variation = "OUTROS";
  const stage = "ACABADO" as const;
  return { id: `${item.id}|${color}|${size}|${variation}|${stage}`, itemId: item.id, color, size, variation, stage, quantity: 0 };
}

function addressLabel(location: StockLocation) {
  return `${location.warehouse} / Rua ${location.aisle} / Prat. ${location.shelf} / Pos. ${location.position}`;
}

export function StockAddressingTab({ db, currentUser }: { db: Database; currentUser: import("./types").User }) {
  const [locationDraft, setLocationDraft] = useState<LocationDraft>({ warehouse: "", aisle: "", shelf: "", position: "" });
  const [selectedItemId, setSelectedItemId] = useState("");
  const [selectedStockId, setSelectedStockId] = useState("");
  const [operationKind, setOperationKind] = useState<"ENTRADA" | "TRANSFERENCIA" | "SAIDA">("ENTRADA");
  const [sourceLocationId, setSourceLocationId] = useState("");
  const [destinationLocationId, setDestinationLocationId] = useState("");
  const [quantity, setQuantity] = useState("");
  const [pendingOperationId, setPendingOperationId] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [locationFilter, setLocationFilter] = useState("");

  const activeItems = useMemo(() => db.items.filter((item) => item.type !== "EPI").sort((a, b) => a.name.localeCompare(b.name, "pt-BR")), [db.items]);
  const selectedItem = activeItems.find((item) => String(item.id) === selectedItemId);
  const stockOptions = useMemo(() => selectedItem ? db.stocks.filter((stock) => stock.itemId === selectedItem.id).sort((a, b) => a.id.localeCompare(b.id)) : [], [db.stocks, selectedItem]);
  const selectedStock = stockOptions.find((stock) => stock.id === selectedStockId) || stockOptions[0] || (selectedItem ? defaultStockForItem(selectedItem) : undefined);
  const selectedItemName = selectedItem ? `${selectedItem.code} — ${selectedItem.name}` : "";
  const orderedLocations = useMemo(() => [...db.stockLocations].sort((a, b) => addressLabel(a).localeCompare(addressLabel(b), "pt-BR")), [db.stockLocations]);
  const itemOptions = useMemo<SearchablePickerOption[]>(() => activeItems.map((item) => ({
    value: String(item.id),
    label: `${item.code} — ${item.name}${item.category === "MATERIA_PRIMA" ? " · Matéria-prima" : ""}`,
    searchText: `${item.code} ${item.name} ${item.category || ""}`,
  })), [activeItems]);
  const stockPickerOptions = useMemo<SearchablePickerOption[]>(() => selectedItem && stockOptions.length === 0
    ? [{ value: defaultStockForItem(selectedItem).id, label: "Nova posição padrão" }]
    : stockOptions.map((stock) => ({
        value: stock.id,
        label: `${stock.color} / ${stock.size} / ${stock.variation} / ${stock.stage}`,
      })), [selectedItem, stockOptions]);
  const locationPickerOptions = useMemo<SearchablePickerOption[]>(() => orderedLocations.map((location) => ({
    value: location.id,
    label: addressLabel(location),
    searchText: `${location.warehouse} ${location.aisle} ${location.shelf} ${location.position}`,
  })), [orderedLocations]);
  const filteredLocations = useMemo(() => {
    const term = locationFilter.trim().toLocaleLowerCase("pt-BR");
    return term ? orderedLocations.filter((location) => addressLabel(location).toLocaleLowerCase("pt-BR").includes(term)) : orderedLocations;
  }, [orderedLocations, locationFilter]);
  const itemPositions = useMemo(() => {
    if (!selectedStock) return [];
    return orderedLocations.map((location) => ({ location, quantity: Number(selectedStock.locationBalances?.[location.id]) || 0 })).filter((row) => row.quantity > 0);
  }, [orderedLocations, selectedStock]);
  const history = useMemo(() => (db.stockMovements || [])
    .filter((movement) => movement.itemId === selectedItem?.id && (!movement.operationId || movement.id === movement.operationId))
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, 30), [db.stockMovements, selectedItem]);
  const unit = selectedItem ? getItemUnit(selectedItem) : "UN";

  const clearOperationKey = () => setPendingOperationId("");
  const handleAddLocation = async (event: React.FormEvent) => {
    event.preventDefault();
    setMessage("");
    try {
      await db.addStockLocation(locationDraft);
      setLocationDraft({ warehouse: locationDraft.warehouse, aisle: "", shelf: "", position: "" });
      setMessage("Endereço cadastrado e disponível para esta empresa.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Não foi possível cadastrar o endereço.");
    }
  };

  const handleOperation = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!selectedItem || !selectedStock) return;
    const amount = Number(quantity.replace(",", "."));
    if (!Number.isFinite(amount) || amount <= 0) {
      setMessage(`Informe uma quantidade válida em ${unit}.`);
      return;
    }
    if (operationKind === "ENTRADA" && !destinationLocationId) {
      setMessage("Selecione o endereço de destino da entrada.");
      return;
    }
    if (operationKind === "TRANSFERENCIA" && !sourceLocationId && !destinationLocationId) {
      setMessage("Selecione pelo menos um endereço para a transferência.");
      return;
    }
    if (operationKind === "TRANSFERENCIA" && sourceLocationId && sourceLocationId === destinationLocationId) {
      setMessage("Escolha endereços diferentes para transferir.");
      return;
    }
    setBusy(true);
    setMessage("");
    const operationId = pendingOperationId || newOperationId();
    setPendingOperationId(operationId);
    try {
      await db.applyStockOperation({
        operationId,
        tenantId: db.activeTenantId,
        kind: operationKind,
        stock: selectedStock,
        quantity: amount,
        unit,
        sourceLocationId: sourceLocationId || undefined,
        destinationLocationId: destinationLocationId || undefined,
        timestamp: Date.now(),
        operatorName: currentUser.name,
        description: operationKind === "TRANSFERENCIA" ? "Transferência entre endereços" : operationKind === "ENTRADA" ? "Entrada no estoque endereçado" : "Saída do estoque endereçado",
      });
      setQuantity("");
      setPendingOperationId("");
      setMessage("Movimentação registrada. O saldo total e as posições foram atualizados.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Não foi possível salvar a movimentação. Tente novamente.");
    } finally {
      setBusy(false);
    }
  };

  const handleReverse = async (operationId: string) => {
    setBusy(true);
    setMessage("");
    try {
      await db.reverseStockOperation(operationId);
      setMessage("Estorno registrado no histórico e saldo recomposto.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Não foi possível estornar a movimentação.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-5">
      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <div className="mb-3 flex items-center gap-2 text-slate-800"><MapPin size={19} /><h3 className="font-bold">Endereços do depósito</h3></div>
        <p className="mb-4 text-xs text-slate-500">Cada endereço é exclusivo da empresa ativa. Informe depósito, rua, prateleira e posição.</p>
        <form onSubmit={handleAddLocation} className="grid grid-cols-1 gap-2 sm:grid-cols-5">
          {(["warehouse", "aisle", "shelf", "position"] as const).map((field) => (
            <input key={field} required maxLength={40} value={locationDraft[field]} onChange={(event) => setLocationDraft((draft) => ({ ...draft, [field]: event.target.value }))} placeholder={{ warehouse: "Depósito", aisle: "Rua", shelf: "Prateleira", position: "Posição" }[field]} className="rounded-md border border-slate-300 px-3 py-2 text-sm" />
          ))}
          <button disabled={busy} className="flex items-center justify-center gap-1 rounded-md bg-indigo-600 px-3 py-2 text-sm font-bold text-white disabled:opacity-50"><Plus size={16} /> Cadastrar</button>
        </form>
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
          <strong className="text-sm text-slate-700">{orderedLocations.length} endereço(s)</strong>
          <input value={locationFilter} onChange={(event) => setLocationFilter(event.target.value)} placeholder="Buscar endereço" className="rounded-md border border-slate-300 px-3 py-1.5 text-sm" />
        </div>
        <div className="mt-2 flex flex-wrap gap-2">
          {filteredLocations.map((location) => <span key={location.id} className="rounded-full bg-indigo-50 px-3 py-1 text-xs font-medium text-indigo-800">{addressLabel(location)}</span>)}
          {filteredLocations.length === 0 && <span className="text-xs text-slate-500">Nenhum endereço cadastrado para esta busca.</span>}
        </div>
      </section>

      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <div className="mb-3 flex items-center gap-2 text-slate-800"><ArrowLeftRight size={19} /><h3 className="font-bold">Entrada, transferência e saída</h3></div>
        <form onSubmit={handleOperation} className="grid grid-cols-1 gap-3 lg:grid-cols-6">
          <SearchablePicker
            value={selectedItemId}
            options={itemOptions}
            placeholder="Buscar item por código ou nome"
            emptyMessage="Nenhum item encontrado."
            onChange={(value) => { setSelectedItemId(value); setSelectedStockId(""); setMessage(""); clearOperationKey(); }}
            className="lg:col-span-2"
          />
          <SearchablePicker
            value={selectedStock?.id || ""}
            options={stockPickerOptions}
            placeholder={selectedItem ? "Buscar variação do item" : "Selecione um item primeiro"}
            disabled={!selectedItem}
            emptyMessage="Nenhuma variação encontrada."
            onChange={(value) => { setSelectedStockId(value); clearOperationKey(); }}
            className="lg:col-span-2"
          />
          <div role="group" aria-label="Tipo de movimentação" className="grid grid-cols-3 overflow-hidden rounded-md border border-slate-300 text-xs font-semibold">
            {([
              ["ENTRADA", "Entrada"],
              ["TRANSFERENCIA", "Transferência"],
              ["SAIDA", "Saída"],
            ] as const).map(([kind, label]) => (
              <button
                key={kind}
                type="button"
                aria-pressed={operationKind === kind}
                onClick={() => { setOperationKind(kind); clearOperationKey(); }}
                className={`px-2 py-2 transition ${operationKind === kind ? "bg-indigo-600 text-white" : "bg-white text-slate-700 hover:bg-slate-50"}`}
              >{label}</button>
            ))}
          </div>
          <div className="flex items-center gap-2">
            <input type="number" min="0.000001" step="any" value={quantity} onChange={(event) => { setQuantity(event.target.value); clearOperationKey(); }} placeholder="Quantidade" className="min-w-0 flex-1 rounded-md border border-slate-300 px-3 py-2 text-sm" />
            <span className="text-xs font-bold text-slate-500">{unit}</span>
          </div>
          {(operationKind === "TRANSFERENCIA" || operationKind === "SAIDA") && <SearchablePicker
            value={sourceLocationId}
            options={[{ value: "", label: operationKind === "TRANSFERENCIA" ? "Saldo sem endereço" : "Qualquer posição" }, ...locationPickerOptions]}
            placeholder="Buscar endereço de origem"
            onChange={(value) => { setSourceLocationId(value); clearOperationKey(); }}
            className="lg:col-span-2"
          />}
          {(operationKind === "TRANSFERENCIA" || operationKind === "ENTRADA") && <SearchablePicker
            value={destinationLocationId}
            options={locationPickerOptions}
            placeholder="Buscar endereço de destino"
            emptyMessage="Nenhum endereço cadastrado. Cadastre-o acima."
            onChange={(value) => { setDestinationLocationId(value); clearOperationKey(); }}
            className="lg:col-span-2"
          />}
          <button disabled={busy || !selectedItem || !selectedStock} className="flex items-center justify-center gap-2 rounded-md bg-emerald-600 px-3 py-2 text-sm font-bold text-white disabled:opacity-50 lg:col-span-2">{busy ? "Salvando…" : "Registrar movimentação"}</button>
        </form>
        {message && <p role="status" className="mt-3 rounded-md bg-slate-50 px-3 py-2 text-sm text-slate-700">{message}</p>}
      </section>

      <section className="grid grid-cols-1 gap-5 xl:grid-cols-2">
        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <div className="mb-3 flex items-center gap-2 text-slate-800"><Boxes size={19} /><h3 className="font-bold">Posição do item</h3></div>
          {selectedItem && selectedStock ? <>
            <p className="mb-2 text-sm font-semibold">{selectedItemName} <span className="font-normal text-slate-500">· {unit} · {selectedItem.category === "MATERIA_PRIMA" ? "Matéria-prima" : "Sem categoria"}</span></p>
            <div className="mb-3 grid grid-cols-3 gap-2 text-center">
              <div className="rounded-lg bg-slate-50 p-2"><small className="block text-slate-500">Total</small><strong>{Number(selectedStock.quantity) || 0} {unit}</strong></div>
              <div className="rounded-lg bg-indigo-50 p-2"><small className="block text-indigo-600">Endereçado</small><strong>{getAddressedQuantity(selectedStock)} {unit}</strong></div>
              <div className="rounded-lg bg-amber-50 p-2"><small className="block text-amber-700">Sem endereço</small><strong>{getUnaddressedQuantity(selectedStock)} {unit}</strong></div>
            </div>
            <div className="space-y-1">{itemPositions.map((row) => <div key={row.location.id} className="flex justify-between rounded-md border border-slate-100 px-3 py-2 text-sm"><span>{addressLabel(row.location)}</span><strong>{row.quantity} {unit}</strong></div>)}{itemPositions.length === 0 && <p className="text-xs text-slate-500">Ainda não há quantidade neste item em endereços cadastrados.</p>}</div>
          </> : <p className="text-sm text-slate-500">Selecione um item para consultar total, saldo sem endereço e posição por endereço.</p>}
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <div className="mb-3 flex items-center gap-2 text-slate-800"><RotateCcw size={18} /><h3 className="font-bold">Histórico recente</h3></div>
          <div className="space-y-2">
            {history.map((movement) => <div key={movement.id} className="flex items-start justify-between gap-3 rounded-md border border-slate-100 p-2 text-xs">
              <div><strong>{movement.movementKind || movement.type}</strong> · {movement.quantity} {movement.unit || unit}<p className="mt-0.5 text-slate-500">{movement.description} · {new Date(movement.timestamp).toLocaleString("pt-BR")}</p>
                {movement.sourceLocationId && <p className="text-slate-500">Origem: {orderedLocations.find((location) => location.id === movement.sourceLocationId) ? addressLabel(orderedLocations.find((location) => location.id === movement.sourceLocationId)!) : "Saldo sem endereço"}</p>}
                {movement.destinationLocationId && <p className="text-slate-500">Destino: {orderedLocations.find((location) => location.id === movement.destinationLocationId) ? addressLabel(orderedLocations.find((location) => location.id === movement.destinationLocationId)!) : "Saldo sem endereço"}</p>}
                {movement.locationAllocations?.length ? <p className="text-slate-500">Posições: {movement.locationAllocations.map((allocation) => {
                  const location = orderedLocations.find((entry) => entry.id === allocation.locationId);
                  return `${location ? addressLabel(location) : "Endereço indisponível"} (${allocation.quantity} ${movement.unit || unit})`;
                }).join(" · ")}</p> : null}
                {movement.reversedByOperationId && <p className="font-semibold text-amber-700">Estornada</p>}
              </div>
              {movement.operationId && movement.movementKind !== "ESTORNO" && !movement.reversedByOperationId && <button type="button" disabled={busy} onClick={() => void handleReverse(movement.operationId || movement.id)} className="shrink-0 rounded border border-amber-300 px-2 py-1 font-semibold text-amber-800 disabled:opacity-50">Estornar</button>}
            </div>)}
            {history.length === 0 && <p className="text-xs text-slate-500">As movimentações do item aparecerão aqui.</p>}
          </div>
        </div>
      </section>
    </div>
  );
}
