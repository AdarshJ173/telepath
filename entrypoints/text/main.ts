// One-shot text capsule used when the current page can't host the in-page capsule (about:, chrome://, stores).
const ta = document.querySelector('textarea')!;
ta.focus();
ta.addEventListener('input', () => {
  const lines = Math.min(8, ta.value.split('\n').length);
  window.resizeTo(window.outerWidth, 70 + (lines - 1) * 20);
});
ta.addEventListener('keydown', async (e) => {
  if (e.key === 'Escape') window.close();
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    const text = ta.value.trim();
    if (text) await browser.runtime.sendMessage({ type: 'text', text });
    window.close();
  }
});
addEventListener('blur', () => setTimeout(() => { if (!document.hasFocus()) window.close(); }, 300));
