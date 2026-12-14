import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, indentWithTab } from "@codemirror/commands";
import {
  bracketMatching, defaultHighlightStyle, foldGutter, foldKeymap, indentOnInput, syntaxHighlighting,
} from "@codemirror/language";
import { lintKeymap } from "@codemirror/lint";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, type Extension, Prec } from "@codemirror/state";
import {
  EditorView, crosshairCursor, drawSelection, dropCursor, highlightActiveLine,
  highlightActiveLineGutter, highlightSpecialChars, keymap, lineNumbers, rectangularSelection,
} from "@codemirror/view";
import * as Y from "yjs";
import { yCollab, ySyncAnnotation, yUndoManagerKeymap } from "y-codemirror.next";
import { type LanguageId, languageById } from "./languages";
import { remoteCursors } from "./remote-cursors";
import type { Session } from "./session";
import { type ThemeId, themeById } from "./themes";

export interface EditorHandle {
  view: EditorView;
  setTheme(id: ThemeId): void;
  setLanguage(id: LanguageId): Promise<void>;
  destroy(): void;
}

/**
 * `basicSetup` without `history()`/`historyKeymap`: CodeMirror's history would
 * record (and undo) other people's edits. Undo goes through the Y.UndoManager.
 * No autocompletion (it is an interview). Tab indents; Escape then Tab leaves
 * the editor, as CodeMirror documents for `indentWithTab`.
 */
export const collabSetup = [
  lineNumbers(),
  highlightActiveLineGutter(),
  highlightSpecialChars(),
  foldGutter(),
  drawSelection(),
  dropCursor(),
  EditorState.allowMultipleSelections.of(true),
  indentOnInput(),
  syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
  bracketMatching(),
  closeBrackets(),
  rectangularSelection(),
  crosshairCursor(),
  highlightActiveLine(),
  highlightSelectionMatches(),
  keymap.of([
    ...closeBracketsKeymap,
    ...defaultKeymap,
    ...searchKeymap,
    ...foldKeymap,
    ...lintKeymap,
    indentWithTab,
  ]),
];

/** Local edits may not grow the document past this; the server caps it at 1 MiB encoded. */
export const MAX_DOC_CHARS = 900_000;

/**
 * Rejects local transactions that would grow the document past `max`
 * characters and calls `onTooLarge`. Remote (y-sync) changes always pass,
 * as do edits that do not grow the document.
 */
export function sizeGuard(max: number, onTooLarge: () => void): Extension {
  return EditorState.transactionFilter.of((tr) => {
    if (!tr.docChanged || tr.annotation(ySyncAnnotation) !== undefined) return tr;
    const len = tr.newDoc.length;
    if (len <= max || len <= tr.startState.doc.length) return tr;
    onTooLarge();
    return [];
  });
}

const MONO = '"JetBrains Mono", ui-monospace, monospace';

const fontTheme = EditorView.theme({
  "&": { height: "100%" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: MONO },
  ".cm-content, .cm-gutters": { fontFamily: MONO },
});

/**
 * Remote carets (see `remoteCursors`) as always-visible name flags. On the
 * first line the flag hangs below the caret, where the editor's top edge
 * cannot clip it.
 */
export const remoteCursorTheme = EditorView.theme({
  ".cm-yRemoteCarets": { pointerEvents: "none" },
  ".cm-yRemoteCaret": { width: "0", borderLeft: "2px solid", marginLeft: "-1px" },
  ".cm-yRemoteFlag": {
    position: "absolute",
    bottom: "100%",
    left: "-2px",
    padding: "1px 6px",
    borderRadius: "4px 4px 4px 0",
    color: "#15131f",
    fontFamily: MONO,
    fontSize: "12px",
    fontWeight: "700",
    lineHeight: "16px",
    whiteSpace: "nowrap",
    userSelect: "none",
  },
  ".cm-yRemoteCaret-below .cm-yRemoteFlag": {
    top: "100%",
    bottom: "auto",
    borderRadius: "0 4px 4px 4px",
  },
});

export function createEditor(
  parent: HTMLElement,
  session: Session,
  opts: { theme: ThemeId; lang: LanguageId; onTooLarge?: () => void },
): EditorHandle {
  const theme = new Compartment();
  const language = new Compartment();
  const undoManager = new Y.UndoManager(session.text);

  const view = new EditorView({
    parent,
    doc: session.text.toString(),
    extensions: [
      collabSetup,
      sizeGuard(MAX_DOC_CHARS, opts.onTooLarge ?? (() => {})),
      // No awareness here: y-codemirror's caret widgets are replaced by remoteCursors.
      yCollab(session.text, null, { undoManager }),
      remoteCursors(session.text, session.awareness),
      Prec.highest(keymap.of(yUndoManagerKeymap)),
      fontTheme,
      remoteCursorTheme,
      theme.of(themeById(opts.theme).extension),
      language.of([]),
    ],
  });

  let token = 0;
  let destroyed = false;
  const setLanguage = async (id: LanguageId): Promise<void> => {
    const mine = ++token;
    const ext = await languageById(id).load();
    if (destroyed || mine !== token) return;
    view.dispatch({ effects: language.reconfigure(ext) });
  };
  void setLanguage(opts.lang);

  return {
    view,
    setTheme(id) {
      view.dispatch({ effects: theme.reconfigure(themeById(id).extension) });
    },
    setLanguage,
    destroy() {
      destroyed = true;
      undoManager.destroy();
      view.destroy();
    },
  };
}
