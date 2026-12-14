/**
 * Sets a footer status only when its text changes.
 *
 * Pi re-renders the whole footer on every setStatus call, even for the same
 * text, and a footer render walks the session. Extensions that refresh their
 * status from a timer must therefore skip unchanged values (#708).
 */
type StatusUi = { setStatus(key: string, text: string | undefined): void };

// Each extension loads its own copy of this module, and several extensions set
// the same status (quiet-state), so the cache lives on globalThis.
const cache = ((globalThis as any)[Symbol.for("pae.status-line.v1")] ??= {
  statuses: new WeakMap(),
  widgets: new WeakMap(),
}) as {
  statuses: WeakMap<object, Map<string, string | undefined>>;
  widgets: WeakMap<object, Map<string, string>>;
};
const shown = cache.statuses;

export function setStatusIfChanged(ui: StatusUi, key: string, text: string | undefined): void {
  let statuses = shown.get(ui);
  if (!statuses) shown.set(ui, (statuses = new Map()));
  if (statuses.has(key) && statuses.get(key) === text) return;
  statuses.set(key, text);
  ui.setStatus(key, text);
}

type WidgetUi = { setWidget(key: string, content: unknown, options?: unknown): void };

const widgets = cache.widgets;

/**
 * Sets a widget only when it changes. Plain line arrays and clears are compared
 * by value. A component factory always counts as new, since it can't be compared.
 */
export function setWidgetIfChanged(
  ui: WidgetUi,
  key: string,
  content: unknown,
  options?: unknown,
): void {
  let shownWidgets = widgets.get(ui);
  if (!shownWidgets) widgets.set(ui, (shownWidgets = new Map()));
  const value =
    typeof content === "function" ? undefined : JSON.stringify([content ?? null, options ?? null]);
  if (value !== undefined && shownWidgets.get(key) === value) return;
  if (value === undefined) shownWidgets.delete(key);
  else shownWidgets.set(key, value);
  ui.setWidget(key, content, options);
}
