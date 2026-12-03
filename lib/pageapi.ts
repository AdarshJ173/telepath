// Functions executed in the PAGE world via scripting.executeScript({world:'MAIN'}). Must be self-contained.

export /** Runs in the PAGE world. Finds the editor around the element marked data-telepath-code and replaces its text. */
function setCodeInPage(text: string): boolean {
  const el = document.querySelector('[data-telepath-code]') as any;
  if (!el) return false;
  el.removeAttribute('data-telepath-code');
  const w = window as any;
  try { // Monaco (Colab, VS Code web, LeetCode...)
    const host = el.closest('.monaco-editor');
    if (host && w.monaco?.editor?.getEditors) {
      const ed = w.monaco.editor.getEditors().find((e: any) => host.contains(e.getDomNode()) || e.getDomNode()?.contains(host) || e.getDomNode() === host);
      if (ed) {
        const model = ed.getModel();
        ed.pushUndoStop();
        ed.executeEdits('telepath', [{ range: model.getFullModelRange(), text, forceMoveMarkers: true }]);
        ed.pushUndoStop(); ed.focus();
        ed.setPosition(model.getPositionAt(text.length));
        return model.getValue() === text.replace(/\r\n/g, '\n') || model.getValue().includes(text.slice(0, 20));
      }
    }
  } catch {}
  try { // CodeMirror 6 (Jupyter, Replit...)
    const content = el.closest('.cm-editor')?.querySelector('.cm-content') ?? el.closest('.cm-content');
    // Internal handle differs by version: cmTile.view (new), cmView.view / cmView.rootView.view (older)
    const view = content?.cmTile?.view ?? content?.cmView?.view ?? content?.cmView?.rootView?.view;
    if (view) {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: { anchor: text.length } });
      view.focus();
      return true;
    }
  } catch {}
  try { // CodeMirror 5 (classic Jupyter, many sites)
    const cm = el.closest('.CodeMirror')?.CodeMirror;
    if (cm) { cm.setValue(text); cm.focus(); cm.setCursor(cm.lineCount(), 0); return true; }
  } catch {}
  try { // Ace (Cloud9, many judges)
    const ace = el.closest('.ace_editor');
    if (ace && w.ace) { const ed = ace.env?.editor ?? w.ace.edit(ace); ed.setValue(text, 1); ed.focus(); return true; }
  } catch {}
  return false;
}

