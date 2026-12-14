import { Annotation, EditorSelection, type Extension } from "@codemirror/state";
import { EditorView, type LayerMarker, RectangleMarker, ViewPlugin, type ViewUpdate, layer } from "@codemirror/view";
import * as Y from "yjs";
import type { Awareness } from "y-protocols/awareness";
import { normalizeUser } from "./session";

export interface RemoteCursor {
  clientId: number;
  name: string;
  color: string;
  colorLight: string;
  anchor: number;
  head: number;
}

function validId(id: Y.ID | null): boolean {
  return id === null || (
    Number.isSafeInteger(id.client) && id.client >= 0 &&
    Number.isSafeInteger(id.clock) && id.clock >= 0
  );
}

/** Absolute index in `ytext` for an untrusted relative position, or null. */
function indexOf(raw: unknown, ytext: Y.Text): number | null {
  const doc = ytext.doc;
  if (!doc || typeof raw !== "object" || raw === null) return null;
  try {
    const position = Y.createRelativePositionFromJSON(raw);
    if (!validId(position.item) || !validId(position.type) || !Number.isSafeInteger(position.assoc)) return null;
    // Yjs looks up named roots with Doc.get, which creates them if missing.
    if (position.tname !== null) {
      const root: unknown = doc.share.get(position.tname);
      if (root !== ytext) return null;
    }
    const abs = Y.createAbsolutePositionFromRelativePosition(position, doc);
    return abs && abs.type === ytext ? abs.index : null;
  } catch {
    return null;
  }
}

/** Every other client's caret and selection in `ytext`, with a normalised user. */
export function remoteCursorsOf(awareness: Awareness, ytext: Y.Text): RemoteCursor[] {
  const out: RemoteCursor[] = [];
  awareness.getStates().forEach((state, clientId) => {
    if (clientId === awareness.clientID) return;
    const cursor = (state as { cursor?: unknown }).cursor;
    if (typeof cursor !== "object" || cursor === null) return;
    const { anchor: rawAnchor, head: rawHead } = cursor as { anchor?: unknown; head?: unknown };
    const anchor = indexOf(rawAnchor, ytext);
    const head = indexOf(rawHead, ytext);
    if (anchor === null || head === null) return;
    const u = normalizeUser((state as { user?: unknown }).user, clientId);
    out.push({ clientId, name: u.name, color: u.color, colorLight: u.colorLight, anchor, head });
  });
  return out;
}

const remoteChanged = Annotation.define<null>();

/**
 * Publishes the local selection as the awareness `cursor` (the format
 * y-codemirror uses) and asks the view to redraw when another client's
 * awareness changes.
 */
function cursorSync(ytext: Y.Text, awareness: Awareness) {
  return ViewPlugin.fromClass(
    class {
      private readonly onChange: (c: { added: number[]; updated: number[]; removed: number[] }) => void;

      constructor(private readonly view: EditorView) {
        this.onChange = ({ added, updated, removed }) => {
          const me = awareness.clientID;
          if ([added, updated, removed].some((ids) => ids.some((id) => id !== me))) {
            this.view.dispatch({ annotations: remoteChanged.of(null) });
          }
        };
        awareness.on("change", this.onChange);
      }

      update(update: ViewUpdate): void {
        const local = awareness.getLocalState() as { cursor?: { anchor: unknown; head: unknown } | null } | null;
        if (local == null) return;
        const hasFocus = update.view.hasFocus && update.view.dom.ownerDocument.hasFocus();
        if (!hasFocus) return;
        const sel = update.state.selection.main;
        const anchor = Y.createRelativePositionFromTypeIndex(ytext, sel.anchor);
        const head = Y.createRelativePositionFromTypeIndex(ytext, sel.head);
        const cur = local.cursor;
        const same =
          cur != null &&
          Y.compareRelativePositions(Y.createRelativePositionFromJSON(cur.anchor), anchor) &&
          Y.compareRelativePositions(Y.createRelativePositionFromJSON(cur.head), head);
        if (!same) awareness.setLocalStateField("cursor", { anchor, head });
      }

      destroy(): void {
        awareness.off("change", this.onChange);
      }
    },
  );
}

/** A selection rectangle tinted with its owner's light colour. */
class TintMarker implements LayerMarker {
  constructor(readonly rect: RectangleMarker, readonly color: string) {}
  draw(): HTMLElement {
    const el = this.rect.draw();
    el.style.backgroundColor = this.color;
    return el;
  }
  update(dom: HTMLElement, prev: TintMarker): boolean {
    if (!this.rect.update(dom, prev.rect)) return false;
    dom.style.backgroundColor = this.color;
    return true;
  }
  eq(other: TintMarker): boolean {
    return this.color === other.color && this.rect.eq(other.rect);
  }
}

/** A remote caret with an always-visible name flag. */
class CaretMarker implements LayerMarker {
  constructor(
    readonly left: number,
    readonly top: number,
    readonly height: number,
    readonly name: string,
    readonly color: string,
    readonly below: boolean,
  ) {}
  draw(): HTMLElement {
    const caret = document.createElement("div");
    caret.className = "cm-yRemoteCaret";
    const flag = document.createElement("div");
    flag.className = "cm-yRemoteFlag";
    caret.append(flag);
    this.paint(caret);
    return caret;
  }
  update(dom: HTMLElement): boolean {
    this.paint(dom);
    return true;
  }
  eq(o: CaretMarker): boolean {
    return (
      this.left === o.left && this.top === o.top && this.height === o.height &&
      this.name === o.name && this.color === o.color && this.below === o.below
    );
  }
  private paint(caret: HTMLElement): void {
    caret.style.left = `${this.left}px`;
    caret.style.top = `${this.top}px`;
    caret.style.height = `${this.height}px`;
    caret.style.borderColor = this.color;
    caret.classList.toggle("cm-yRemoteCaret-below", this.below);
    const flag = caret.firstChild as HTMLElement;
    flag.textContent = this.name;
    flag.style.backgroundColor = this.color;
  }
}

const redraw = (u: ViewUpdate): boolean =>
  u.docChanged || u.viewportChanged || u.transactions.some((tr) => tr.annotation(remoteChanged) !== undefined);

/**
 * Remote carets and selections, drawn in CodeMirror layers next to the text
 * using the same API as the local cursor and selection. This avoids drawing
 * name flags from inline widgets, a suspected cause of stale pixels in Safari.
 */
export function remoteCursors(ytext: Y.Text, awareness: Awareness): Extension {
  return [
    cursorSync(ytext, awareness),
    layer({
      above: false,
      class: "cm-yRemoteSelections",
      update: redraw,
      markers(view) {
        const out: LayerMarker[] = [];
        for (const c of remoteCursorsOf(awareness, ytext)) {
          if (c.anchor === c.head) continue;
          const range = EditorSelection.range(c.anchor, c.head);
          for (const rect of RectangleMarker.forRange(view, "cm-yRemoteSelection", range)) {
            out.push(new TintMarker(rect, c.colorLight));
          }
        }
        return out;
      },
    }),
    layer({
      above: true,
      class: "cm-yRemoteCarets",
      update: redraw,
      markers(view) {
        const out: LayerMarker[] = [];
        for (const c of remoteCursorsOf(awareness, ytext)) {
          if (c.head < view.viewport.from || c.head > view.viewport.to) continue;
          const [rect] = RectangleMarker.forRange(view, "", EditorSelection.cursor(c.head, c.head > c.anchor ? -1 : 1));
          if (!rect) continue;
          // On the first line the flag hangs below, where the editor's top edge cannot clip it.
          const below = view.state.doc.lineAt(c.head).number === 1;
          out.push(new CaretMarker(rect.left, rect.top, rect.height, c.name, c.color, below));
        }
        return out;
      },
    }),
  ];
}
