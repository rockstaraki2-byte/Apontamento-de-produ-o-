import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Search, X } from "lucide-react";

export interface SearchablePickerOption {
  value: string;
  label: string;
  searchText?: string;
}

interface SearchablePickerProps {
  options: SearchablePickerOption[];
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  disabled?: boolean;
  className?: string;
  inputClassName?: string;
  emptyMessage?: string;
  resultLimit?: number;
}

function normalizeSearchText(value: string) {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase("pt-BR").trim();
}

/** Searchable, keyboard-operable picker for choosing records from larger lists. */
export function SearchablePicker({
  options,
  value,
  onChange,
  placeholder,
  disabled = false,
  className = "",
  inputClassName = "",
  emptyMessage = "Nenhum resultado encontrado.",
  resultLimit = 50,
}: SearchablePickerProps) {
  const [query, setQuery] = useState("");
  const [isOpen, setIsOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const instanceId = useId().replace(/:/g, "");
  const listboxId = `searchable-picker-${instanceId}-options`;
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const selectedOption = options.find((option) => option.value === value);

  useEffect(() => {
    if (!isOpen) setQuery(selectedOption?.label || "");
  }, [isOpen, selectedOption?.label, value]);

  const filteredOptions = useMemo(() => {
    const term = normalizeSearchText(query);
    const matches = term
      ? options.filter((option) => normalizeSearchText(`${option.label} ${option.searchText || ""}`).includes(term))
      : options;
    return matches.slice(0, Math.max(1, resultLimit));
  }, [options, query, resultLimit]);

  useEffect(() => {
    setActiveIndex((index) => Math.min(index, Math.max(0, filteredOptions.length - 1)));
  }, [filteredOptions.length]);

  const chooseOption = (option: SearchablePickerOption) => {
    onChange(option.value);
    setQuery(option.label);
    setIsOpen(false);
    setActiveIndex(0);
  };

  const clearSelection = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    onChange("");
    setQuery("");
    setIsOpen(false);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setIsOpen(true);
      setActiveIndex((index) => Math.min(index + 1, Math.max(0, filteredOptions.length - 1)));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setIsOpen(true);
      setActiveIndex((index) => Math.max(0, index - 1));
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (isOpen && filteredOptions[activeIndex]) chooseOption(filteredOptions[activeIndex]);
    } else if (event.key === "Escape") {
      setIsOpen(false);
      setQuery(selectedOption?.label || "");
    }
  };

  return (
    <div
      ref={rootRef}
      className={`relative min-w-0 ${className}`}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setIsOpen(false);
          setQuery(selectedOption?.label || "");
        }
      }}
    >
      <div className="relative">
        <Search size={15} aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
        <input
          ref={inputRef}
          type="search"
          role="combobox"
          aria-label={placeholder}
          aria-autocomplete="list"
          aria-expanded={isOpen}
          aria-controls={listboxId}
          aria-activedescendant={isOpen && filteredOptions[activeIndex] ? `${listboxId}-option-${activeIndex}` : undefined}
          autoComplete="off"
          disabled={disabled}
          value={query}
          placeholder={placeholder}
          onFocus={() => {
            if (selectedOption) setQuery("");
            setActiveIndex(0);
            setIsOpen(true);
          }}
          onClick={() => setIsOpen(true)}
          onChange={(event) => {
            setQuery(event.target.value);
            onChange("");
            setActiveIndex(0);
            setIsOpen(true);
          }}
          onKeyDown={handleKeyDown}
          className={`w-full rounded-md border border-slate-300 bg-white py-2 pl-9 pr-10 text-sm outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 disabled:cursor-not-allowed disabled:bg-slate-100 disabled:text-slate-500 ${inputClassName}`}
        />
        {value && !disabled ? (
          <button type="button" aria-label="Limpar seleção" onMouseDown={(event) => event.preventDefault()} onClick={clearSelection} className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700">
            <X size={14} />
          </button>
        ) : (
          <ChevronDown size={15} aria-hidden="true" className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-slate-400" />
        )}
      </div>
      {isOpen && !disabled && (
        <div className="absolute z-50 mt-1 max-h-64 w-full overflow-y-auto rounded-md border border-slate-200 bg-white py-1 shadow-lg" role="listbox" id={listboxId}>
          {filteredOptions.map((option, index) => (
            <div
              key={option.value || `empty-${index}`}
              id={`${listboxId}-option-${index}`}
              role="option"
              aria-selected={option.value === value}
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => setActiveIndex(index)}
              onClick={() => chooseOption(option)}
              className={`flex cursor-pointer items-center justify-between gap-2 px-3 py-2 text-sm ${index === activeIndex ? "bg-indigo-50 text-indigo-900" : "text-slate-700 hover:bg-slate-50"}`}
            >
              <span className="min-w-0 truncate">{option.label}</span>
              {option.value === value && <Check size={14} aria-hidden="true" className="shrink-0 text-emerald-600" />}
            </div>
          ))}
          {filteredOptions.length === 0 && <p className="px-3 py-2 text-sm text-slate-500">{emptyMessage}</p>}
          {query.trim() && options.length > filteredOptions.length && filteredOptions.length === resultLimit && <p className="border-t border-slate-100 px-3 py-1.5 text-[11px] text-slate-400">Refine a busca para ver mais resultados.</p>}
        </div>
      )}
    </div>
  );
}
