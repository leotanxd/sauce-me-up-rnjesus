import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react"
import type { FeedSource } from "../../shared/api-types"
import {
  LANGUAGES,
  MAX_PAGES,
  MAX_TAGS_PER_LIST,
  MIN_PAGES,
  defaultFilters,
  normalizeTag,
  sanitizeFilters,
  type FeedFilters,
  type FeedLanguage,
} from "../lib/filters"
import PillButton, { PILL_BASE } from "./ui/PillButton"

/**
 * Feed-quality filters UI: the top-right Filters pill and its
 * staged panel (bottom sheet on mobile, anchored panel on
 * desktop). Edits are local to the panel — nothing refetches
 * until Apply; backdrop tap / Esc discards. While open the feed
 * behind is inert, focus is trapped in the panel, and closing
 * returns focus to the pill.
 */

export function FiltersPill({
  count,
  expanded,
  onClick,
}: {
  count: number
  expanded: boolean
  onClick: () => void
}) {
  return (
    <button
      id="sauce-filters-pill"
      type="button"
      aria-haspopup="dialog"
      aria-expanded={expanded}
      aria-label={count > 0 ? `Filters, ${count} active` : "Filters"}
      onClick={onClick}
      className={`${PILL_BASE} ui-zoom fixed top-[max(0.75rem,env(safe-area-inset-top))] right-[max(0.75rem,env(safe-area-inset-right))] max-[479px]:right-[max(0.5rem,env(safe-area-inset-right))] z-30 flex min-h-12 items-center gap-2 px-4 py-3 max-[479px]:px-3 text-base font-medium backdrop-blur transition-colors duration-150 sm:px-5 sm:py-4`}
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        className="h-5 w-5 shrink-0"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M3 5h18l-7 8v5l-4 2v-7L3 5z" />
      </svg>
      {/* Icon-only under 480px so source | mode | filters fit 320px. */}
      <span className="hidden min-[480px]:inline">Filters</span>
      {count > 0 ? (
        <span
          aria-hidden="true"
          className="grid h-5 min-w-5 place-items-center rounded-full bg-ember px-1 text-xs font-bold text-black"
        >
          {count}
        </span>
      ) : null}
    </button>
  )
}

function TagChipInput({
  id,
  label,
  helper,
  tags,
  variant,
  onAdd,
  onRemove,
}: {
  id: string
  label: string
  helper: string
  tags: string[]
  variant: "include" | "exclude"
  onAdd: (raw: string) => void
  onRemove: (tag: string) => void
}) {
  const [draft, setDraft] = useState("")
  const full = tags.length >= MAX_TAGS_PER_LIST

  const commit = () => {
    if (!draft.trim()) return
    onAdd(draft)
    setDraft("")
  }

  const onKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" || e.key === ",") {
      e.preventDefault()
      commit()
    } else if (e.key === "Backspace" && draft === "" && tags.length > 0) {
      onRemove(tags[tags.length - 1])
    }
  }

  return (
    <div>
      <label htmlFor={id} className="text-sm font-semibold text-white">
        {label}
      </label>
      <p className="mt-0.5 text-xs text-neutral-400">{helper}</p>
      {tags.length > 0 ? (
        <ul className="mt-2 flex flex-wrap gap-2" aria-label={`${label} selected`}>
          {tags.map((tag) => (
            <li
              key={tag}
              className={`flex min-h-10 items-center gap-1 rounded-full border py-1 pl-3 pr-1 text-sm ${
                variant === "include"
                  ? "border-ember/70 text-white"
                  : "border-white/20 bg-white/10 text-neutral-300"
              }`}
            >
              {variant === "exclude" ? <span aria-hidden="true">⊘</span> : null}
              <span>{tag}</span>
              <button
                type="button"
                aria-label={`Remove ${variant} tag ${tag}`}
                onClick={() => onRemove(tag)}
                className="grid h-12 w-12 min-h-12 min-w-12 place-items-center rounded-full text-base leading-none transition-colors duration-150 hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ember"
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <input
        id={id}
        type="text"
        value={draft}
        disabled={full}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={onKeyDown}
        onBlur={commit}
        placeholder={full ? `Up to ${MAX_TAGS_PER_LIST} tags` : "Add a tag, press Enter"}
        autoComplete="off"
        autoCapitalize="none"
        className="mt-2 min-h-12 w-full rounded-xl border border-white/20 bg-white/5 px-3 py-2 text-base text-white placeholder:text-neutral-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ember disabled:opacity-50"
      />
    </div>
  )
}

function TextField({
  id,
  label,
  value,
  onChange,
}: {
  id: string
  label: string
  value: string
  onChange: (value: string) => void
}) {
  return (
    <div>
      <label htmlFor={id} className="text-sm font-semibold text-white">
        {label}
      </label>
      <input
        id={id}
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        autoComplete="off"
        className="mt-1 min-h-12 w-full rounded-xl border border-white/20 bg-white/5 px-3 py-2 text-base text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ember"
      />
    </div>
  )
}

const PAGE_PRESETS: Array<{
  label: string
  min: string
  max: string
}> = [
  { label: "Any", min: "", max: "" },
  { label: "Under 20", min: "", max: "19" },
  { label: "20–60", min: "20", max: "60" },
  { label: "60+", min: "60", max: "" },
]

type Props = {
  source: FeedSource
  /** The currently applied filters; edits stage on top of these. */
  filters: FeedFilters
  onApply: (filters: FeedFilters) => void
  onClose: () => void
}

export default function FilterPanel({ source, filters, onApply, onClose }: Props) {
  const [staged, setStaged] = useState<FeedFilters>(() =>
    sanitizeFilters(filters, source),
  )
  const [minPages, setMinPages] = useState(
    filters.minPages !== undefined ? String(filters.minPages) : "",
  )
  const [maxPages, setMaxPages] = useState(
    filters.maxPages !== undefined ? String(filters.maxPages) : "",
  )
  const [announcement, setAnnouncement] = useState("")
  const panelRef = useRef<HTMLDivElement>(null)

  const parsePages = (raw: string): number | undefined => {
    if (raw.trim() === "") return undefined
    const value = Number(raw)
    if (!Number.isFinite(value)) return undefined
    return Math.min(MAX_PAGES, Math.max(MIN_PAGES, Math.round(value)))
  }
  const parsedMin = parsePages(minPages)
  const parsedMax = parsePages(maxPages)
  const pageError =
    parsedMin !== undefined && parsedMax !== undefined && parsedMin > parsedMax
      ? "Minimum pages must not exceed maximum pages."
      : null

  // Inert feed + focus trap/return. The panel renders outside
  // <main> and the chrome wrapper, so inerting those two leaves
  // the dialog itself interactive.
  useEffect(() => {
    const previouslyFocused = document.activeElement as HTMLElement | null
    const inerted: HTMLElement[] = []
    for (const el of document.querySelectorAll<HTMLElement>(
      "main, [data-feed-chrome]",
    )) {
      if (!el.inert) {
        el.inert = true
        inerted.push(el)
      }
    }
    panelRef.current?.focus()
    return () => {
      for (const el of inerted) el.inert = false
      const pill = document.getElementById("sauce-filters-pill")
      if (pill) pill.focus()
      else previouslyFocused?.focus?.()
    }
  }, [])

  const onPanelKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault()
      onClose()
      return
    }
    if (e.key !== "Tab") return
    const focusables = panelRef.current?.querySelectorAll<HTMLElement>(
      "button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex='-1'])",
    )
    if (!focusables || focusables.length === 0) return
    const first = focusables[0]
    const last = focusables[focusables.length - 1]
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault()
      last.focus()
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault()
      first.focus()
    }
  }

  const addTag = (list: "includeTags" | "excludeTags", raw: string) => {
    const tag = normalizeTag(raw)
    if (!tag) return
    const other = list === "includeTags" ? "excludeTags" : "includeTags"
    setStaged((prev) => {
      if (prev[list].includes(tag)) return prev
      if (prev[list].length >= MAX_TAGS_PER_LIST) {
        setAnnouncement(`Up to ${MAX_TAGS_PER_LIST} tags per list.`)
        return prev
      }
      const conflict = prev[other].includes(tag)
      if (conflict) {
        setAnnouncement(
          `Moved ${tag} to ${list === "includeTags" ? "include" : "exclude"} tags.`,
        )
      }
      return {
        ...prev,
        [list]: [...prev[list], tag],
        [other]: prev[other].filter((entry) => entry !== tag),
      }
    })
  }

  const removeTag = (list: "includeTags" | "excludeTags", tag: string) => {
    setStaged((prev) => ({
      ...prev,
      [list]: prev[list].filter((entry) => entry !== tag),
    }))
  }

  const clearAll = () => {
    setStaged(defaultFilters(source))
    setMinPages("")
    setMaxPages("")
    setAnnouncement("Filters cleared. Apply to update the feed.")
  }

  const apply = () => {
    if (pageError) return
    onApply(
      sanitizeFilters(
        { ...staged, minPages: parsedMin, maxPages: parsedMax },
        source,
      ),
    )
  }

  return (
    <div className="fixed inset-0 z-50">
      <div
        aria-hidden="true"
        data-testid="filter-backdrop"
        onClick={onClose}
        className="absolute inset-0 bg-black/60"
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="Feed filters"
        tabIndex={-1}
        onKeyDown={onPanelKeyDown}
        className="ui-zoom absolute inset-x-0 bottom-0 max-h-[85dvh] overflow-y-auto rounded-t-3xl border border-white/15 bg-neutral-950 p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] text-white shadow-2xl focus-visible:outline-none sm:inset-x-auto sm:bottom-auto sm:right-[max(0.75rem,env(safe-area-inset-right))] sm:top-[calc(max(0.75rem,env(safe-area-inset-top))+4.5rem)] sm:max-h-[calc(100dvh-6rem)] sm:w-[380px] sm:rounded-3xl"
      >
        <div
          aria-hidden="true"
          className="mx-auto mb-3 h-1 w-10 rounded-full bg-white/25 sm:hidden"
        />
        <h2 className="text-lg font-semibold">Filters</h2>
        <div className="sr-only" aria-live="polite" aria-atomic="true">
          {announcement}
        </div>

        <div className="mt-4 flex flex-col gap-5">
          <TagChipInput
            id="filter-include-tags"
            label="Include tags"
            helper="Must have all of these."
            tags={staged.includeTags}
            variant="include"
            onAdd={(raw) => addTag("includeTags", raw)}
            onRemove={(tag) => removeTag("includeTags", tag)}
          />
          <TagChipInput
            id="filter-exclude-tags"
            label="Exclude tags"
            helper="Hide anything with these."
            tags={staged.excludeTags}
            variant="exclude"
            onAdd={(raw) => addTag("excludeTags", raw)}
            onRemove={(tag) => removeTag("excludeTags", tag)}
          />

          {source === "nhentai" ? (
            <>
              <fieldset>
                <legend className="text-sm font-semibold text-white">
                  Language
                </legend>
                <div className="mt-2 flex flex-wrap gap-2">
                  {LANGUAGES.map((entry) => {
                    const checked =
                      (staged.language ?? "english") === entry.id
                    return (
                      <label key={entry.id} className="cursor-pointer">
                        <input
                          type="radio"
                          name="sauce-filter-language"
                          value={entry.id}
                          checked={checked}
                          onChange={() =>
                            setStaged((prev) => ({
                              ...prev,
                              language: entry.id as FeedLanguage,
                            }))
                          }
                          className="peer sr-only"
                        />
                        <span
                          className={`flex min-h-11 items-center rounded-full border px-4 py-2 text-sm font-medium transition-colors duration-150 peer-focus-visible:ring-2 peer-focus-visible:ring-ember peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-black ${
                            checked
                              ? "border-black/20 bg-ember text-black"
                              : "border-white/20 bg-white/10 text-white hover:bg-white/20"
                          }`}
                        >
                          {entry.label}
                        </span>
                      </label>
                    )
                  })}
                </div>
              </fieldset>

              <div>
                <p className="text-sm font-semibold text-white">Page count</p>
                <div className="mt-2 flex flex-wrap gap-2">
                  {PAGE_PRESETS.map((preset) => {
                    const active =
                      minPages === preset.min && maxPages === preset.max
                    return (
                      <button
                        key={preset.label}
                        type="button"
                        aria-pressed={active}
                        onClick={() => {
                          setMinPages(preset.min)
                          setMaxPages(preset.max)
                        }}
                        className={`min-h-11 rounded-full border px-4 py-2 text-sm font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ember focus-visible:ring-offset-2 focus-visible:ring-offset-black ${
                          active
                            ? "border-black/20 bg-ember text-black"
                            : "border-white/20 bg-white/10 text-white hover:bg-white/20"
                        }`}
                      >
                        {preset.label}
                      </button>
                    )
                  })}
                </div>
                <div className="mt-2 flex items-center gap-2">
                  <label htmlFor="filter-min-pages" className="sr-only">
                    Minimum pages
                  </label>
                  <input
                    id="filter-min-pages"
                    type="number"
                    inputMode="numeric"
                    min={MIN_PAGES}
                    max={MAX_PAGES}
                    value={minPages}
                    onChange={(e) => setMinPages(e.target.value)}
                    placeholder="Min"
                    aria-invalid={pageError !== null || undefined}
                    className="min-h-12 w-full rounded-xl border border-white/20 bg-white/5 px-3 py-2 text-base text-white placeholder:text-neutral-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ember"
                  />
                  <span aria-hidden="true" className="text-neutral-400">
                    –
                  </span>
                  <label htmlFor="filter-max-pages" className="sr-only">
                    Maximum pages
                  </label>
                  <input
                    id="filter-max-pages"
                    type="number"
                    inputMode="numeric"
                    min={MIN_PAGES}
                    max={MAX_PAGES}
                    value={maxPages}
                    onChange={(e) => setMaxPages(e.target.value)}
                    placeholder="Max"
                    aria-invalid={pageError !== null || undefined}
                    className="min-h-12 w-full rounded-xl border border-white/20 bg-white/5 px-3 py-2 text-base text-white placeholder:text-neutral-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ember"
                  />
                </div>
                {pageError ? (
                  <p role="alert" className="mt-1 text-sm text-ember">
                    {pageError}
                  </p>
                ) : null}
              </div>

              <div className="grid grid-cols-1 gap-4 min-[400px]:grid-cols-2">
                {(
                  [
                    ["artist", "Artist"],
                    ["group", "Group"],
                    ["parody", "Parody"],
                    ["character", "Character"],
                  ] as const
                ).map(([field, label]) => (
                  <TextField
                    key={field}
                    id={`filter-${field}`}
                    label={label}
                    value={staged[field] ?? ""}
                    onChange={(value) =>
                      setStaged((prev) => ({ ...prev, [field]: value }))
                    }
                  />
                ))}
              </div>
            </>
          ) : (
            <TextField
              id="filter-brand"
              label="Brand"
              value={staged.brand ?? ""}
              onChange={(value) =>
                setStaged((prev) => ({ ...prev, brand: value }))
              }
            />
          )}
        </div>

        <div className="mt-6 flex items-center justify-between gap-3 border-t border-white/10 pt-4">
          <button
            type="button"
            onClick={clearAll}
            className="min-h-12 rounded-full px-4 py-3 text-base font-medium text-neutral-300 underline underline-offset-4 transition-colors duration-150 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ember focus-visible:ring-offset-2 focus-visible:ring-offset-black"
          >
            Clear all
          </button>
          <PillButton
            accent
            onClick={apply}
            disabled={pageError !== null}
            className="min-h-12 px-6 py-3 text-base font-medium transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Apply filters
          </PillButton>
        </div>
      </div>
    </div>
  )
}
