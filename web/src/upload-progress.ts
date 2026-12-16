/*
 * Upload progress (issue #11).
 *
 * A background video is the largest thing anyone uploads here, and `fetch` gives no
 * way to watch one go up: the request simply takes a long time, and then either
 * works or fails. On a slow connection that is indistinguishable from a hang, which
 * is the complaint.
 *
 * A leaf module - it touches the document and nothing else, so any module that
 * uploads can report into it without adding an edge to the app <-> settings cycle.
 *
 * It is deliberately one bar, not one per upload. Several large files going up at
 * once is rare, and five bars would be noise; the label carries which file it is.
 */

let bar: HTMLElement | null = null;
let fill: HTMLElement | null = null;
let label: HTMLElement | null = null;

function ensure(): { bar: HTMLElement; fill: HTMLElement; label: HTMLElement } | null {
  if (bar && fill && label && bar.isConnected) return { bar, fill, label };
  const host = document.body;
  if (!host) return null;
  const wrap = document.createElement('div');
  wrap.className = 'upload-progress';
  wrap.setAttribute('role', 'status');
  wrap.setAttribute('aria-live', 'polite');
  const track = document.createElement('div');
  track.className = 'upload-progress-track';
  const f = document.createElement('div');
  f.className = 'upload-progress-fill';
  f.style.width = '0%';
  track.appendChild(f);
  const l = document.createElement('div');
  l.className = 'upload-progress-label';
  wrap.append(track, l);
  host.appendChild(wrap);
  bar = wrap; fill = f; label = l;
  return { bar: wrap, fill: f, label: l };
}

/* Show the bar for a file that is about to go up. `name` is what it is called. */
export function showUploadProgress(name?: string): void {
  const e = ensure();
  if (!e) return;
  e.fill.style.width = '0%';
  const n = String(name || 'file');
  e.label.textContent = `Uploading ${n.length > 48 ? n.slice(0, 45) + '…' : n}…`;
  e.bar.classList.remove('hidden');
  e.bar.removeAttribute('hidden');
}

/* Move the bar. A total that is unknown or zero leaves it indeterminate rather
 * than showing a fake 0%. */
export function updateUploadProgress(loaded?: number, total?: number): void {
  const e = bar && fill && label && bar.isConnected ? { bar, fill, label } : ensure();
  if (!e) return;
  const l = Number(loaded) || 0;
  const t = Number(total) || 0;
  if (t > 0) {
    const pct = Math.max(0, Math.min(100, Math.round((l / t) * 100)));
    e.fill.style.width = `${pct}%`;
    const mb = (n: number) => `${(n / (1024 * 1024)).toFixed(1)}`;
    e.label.textContent = `Uploading… ${mb(l)} of ${mb(t)} MB (${pct}%)`;
  } else {
    // No length to divide by. Say how much has gone up rather than guessing.
    e.fill.style.width = '100%';
    e.label.textContent = `Uploading… ${(l / (1024 * 1024)).toFixed(1)} MB`;
  }
}

export function hideUploadProgress(): void {
  if (!bar) return;
  try { bar.remove(); } catch { /* already gone */ }
  bar = null; fill = null; label = null;
}
