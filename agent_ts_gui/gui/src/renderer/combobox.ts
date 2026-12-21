// History combobox for text inputs: input + a "▾" button + a floating list.
//
// Why not a native <datalist>: a datalist popup is an AUTOCOMPLETE - it only
// shows options whose value CONTAINS the current input text. With a full
// value already in the box (the normal case when Settings opens), the
// dropdown shows exactly one entry (the current value) and the rest of the
// history is invisible. Here the arrow / focus lists ALL history entries and
// typing filters them (case-insensitive substring, like datalist).
//
// The list is position:fixed on <body> so scrollable containers (e.g.
// .settings .pages with overflow-y:auto) cannot clip it, and it stays above
// modal dialogs (z-index > .modal-backdrop).
//
// Usage:
//   const cb = attachCombobox(input, () => historyList());  // lazy getter
//   cb.refresh();  // re-render an open list after the history changed
// The items getter is called on every open/filter, so it always sees fresh
// history - no manual re-render is needed when the source changes.

export interface Combobox {
  /** re-render the list if it is open (history changed); closed lists refresh on next open */
  refresh(): void;
  /** close the dropdown if open */
  close(): void;
}

export function attachCombobox(input: HTMLInputElement, items: () => string[]): Combobox {
  // wrap: [input][▾]
  const wrap = document.createElement("span");
  wrap.className = "combo";
  input.parentNode?.insertBefore(wrap, input);
  wrap.appendChild(input);
  input.removeAttribute("list"); // datalist and combobox must not coexist
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "combo-btn";
  btn.textContent = "\u25be"; // ▾
  btn.title = "Show history";
  wrap.appendChild(btn);

  let list: HTMLDivElement | null = null;
  let shown: string[] = [];
  let sel = -1;

  const position = () => {
    if (!list) return;
    const r = input.getBoundingClientRect();
    list.style.left = `${r.left}px`;
    list.style.top = `${r.bottom + 2}px`;
    list.style.width = `${r.width}px`;
  };

  const onDocDown = (e: MouseEvent) => {
    const t = e.target as Node;
    if (list && !list.contains(t) && t !== btn && t !== input) close();
  };

  const close = () => {
    if (!list) return;
    list.remove();
    list = null;
    sel = -1;
    document.removeEventListener("mousedown", onDocDown, true);
    window.removeEventListener("scroll", position, true);
    window.removeEventListener("resize", close);
  };

  const filter = (showAll: boolean): string[] => {
    const all = items();
    if (showAll) return all;
    const q = input.value.trim().toLowerCase();
    return q ? all.filter((v) => v.toLowerCase().includes(q)) : all;
  };

  const render = () => {
    if (!list) return;
    list.textContent = "";
    if (!shown.length) {
      const empty = document.createElement("div");
      empty.className = "combo-empty";
      empty.textContent = "(no history yet)";
      list.appendChild(empty);
      return;
    }
    shown.forEach((v, i) => {
      const d = document.createElement("div");
      d.className = "combo-item" + (i === sel ? " sel" : "") + (v === input.value ? " cur" : "");
      d.textContent = v; // textContent: no HTML injection from history values
      d.title = v;
      d.addEventListener("mousedown", (e) => {
        e.preventDefault(); // pick before the input's blur would close the list
        pick(i);
      });
      list!.appendChild(d);
    });
  };

  const open = (showAll: boolean) => {
    if (!list) {
      list = document.createElement("div");
      list.className = "combo-list";
      document.body.appendChild(list);
      document.addEventListener("mousedown", onDocDown, true);
      window.addEventListener("scroll", position, true);
      window.addEventListener("resize", close);
    }
    shown = filter(showAll);
    sel = -1;
    position();
    render();
  };

  const pick = (i: number) => {
    if (!list || i < 0 || i >= shown.length) return;
    input.value = shown[i];
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    close();
  };

  const move = (dir: 1 | -1) => {
    if (!list) {
      open(false);
      if (!shown.length) return;
    }
    sel = dir === 1 ? (sel + 1) % shown.length : (sel <= 0 ? shown.length - 1 : sel - 1);
    render();
    list?.children[sel]?.scrollIntoView({ block: "nearest" });
  };

  // arrow: toggle the FULL history (this is the point of the widget: the
  // current value must not filter the other entries away)
  btn.addEventListener("mousedown", (e) => {
    e.preventDefault(); // keep focus where it is; do not trigger the doc-down close
    if (list) close();
    else open(true);
  });
  // focus / click in the field: show the full list too (combobox semantics;
  // typing below narrows it)
  input.addEventListener("focus", () => open(true));
  input.addEventListener("input", () => {
    if (list) {
      shown = filter(false);
      sel = -1;
      render();
    }
  });
  input.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229) return; // IME owns these keys
    if (e.key === "ArrowDown") { e.preventDefault(); move(1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); move(-1); }
    else if (e.key === "Enter") {
      if (list && sel >= 0) { e.preventDefault(); pick(sel); } // Enter = pick, not dialog Save
      else close();
    } else if (e.key === "Escape") {
      if (list) { e.stopPropagation(); close(); } // Escape closes the list only
    } else if (e.key === "Tab") {
      close();
    }
  });

  return {
    refresh() {
      if (list) {
        shown = filter(false);
        sel = -1;
        render();
      }
    },
    close,
  };
}
