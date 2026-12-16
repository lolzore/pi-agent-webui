/*
 * Terminals (issue #124): the bash tools the agent is running right now, as a
 * top-bar button with a live count and a menu that can close one.
 *
 * The tracker is fed by the tool-execution events (and by the composer's own
 * bash RPC), so it works for a turn in any session. Closing sends pi's
 * `abort_bash`.
 */
import { rpc } from '@/app';
import { openMenu, openMenuEl } from '@/model-menu';
import { redactText } from '@/redact';
import { toast } from '@/toasts';
import { $, cssEscape, el } from '@/util';

export const terminals: Map<any, any> = new Map();   // toolCallId -> { id, command, startedAt, session }
/* Rows the user expanded in the menu (issue #139): clicking a terminal shows
 * what it is doing; only its stop button closes it. */
export const terminalsExpanded: Set<any> = new Set();

export function noteTerminalStart(info?: any) {
  if (!info || !info.id) return;
  terminals.set(String(info.id), {
    id: String(info.id),
    command: String(info.command || '').trim() || 'bash',
    startedAt: Number(info.startedAt) || Date.now(),
    session: info.session || null,
  });
  renderTerminalsBtn();
}

export function noteTerminalEnd(id?: any) {
  if (!id) return;
  if (terminals.delete(String(id))) renderTerminalsBtn();
}

/* The agent is gone, so every bash call it was running is gone with it.
 *
 * A row leaves this map only when something reports the command ending, and the
 * only things that report it are the agent. A dead agent reports nothing, so the
 * rows and the badge in the top bar outlive the process that owned them - counted
 * as running for the rest of the page's life, with a stop button that cannot
 * clear them because there is nobody left to stop. The tool cards are already
 * marked interrupted at the same moment; these have to be too. */
export function noteAgentGone() {
  if (!terminals.size && !terminalsExpanded.size) return;
  terminals.clear();
  terminalsExpanded.clear();
  renderTerminalsBtn();
}

export function terminalsElapsed(ms?: any) {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

export function renderTerminalsBtn() {
  const btn = $('btn-terminals');
  if (!btn) return;
  const n = terminals.size;
  btn.classList.toggle('hidden', !n);
  const c = $('terminals-count');
  if (c) c.textContent = String(n);
  btn.title = n ? `${n} terminal${n > 1 ? 's' : ''} running` : 'No terminals running';
}

/* Closing asks pi to abort the command and then *waits* for the agent to say it
 * stopped. It used to drop the row from the map straight away, which made the
 * terminal disappear from this menu while the command carried on running - the
 * list looked empty and the tool call was still going. The row now stays until
 * a real end event removes it (tool_execution_end, or the composer's own
 * finally), and a timer gives up on the wait rather than lying forever. */
const CLOSE_GRACE_MS = 5000;

export async function closeTerminal(id?: any) : Promise<any> {
  const key = id == null ? '' : String(id);
  const t = key ? terminals.get(key) : null;
  /* A row the agent already failed to stop, and which then reported nothing at
   * all. It is a record of a command nobody is tracking any more, so a second
   * click forgets it instead of asking again: without this the row survives
   * every escape the page has, for as long as the page is open. */
  if (t && t.stale) {
    noteTerminalEnd(key);
    toast('Forgot that terminal — it is no longer counted as running', 'ok');
    return;
  }
  if (t && t.closing) return;                 // already asked; let it finish
  if (t) { t.closing = true; renderTerminalsBtn(); paintTerminalsRows(); }
  try {
    await rpc({ type: 'abort_bash' });
  } catch (e: any) {
    if (t) t.closing = false;
    renderTerminalsBtn();
    toast(`Could not close the terminal: ${e.message}`, 'error');
    return;
  }
  if (!t) return;
  /* pi aborts every bash it is running, so the command should end on its own.
   * If it is still here after the grace period, say so instead of pretending. */
  setTimeout(() => {
    const still = terminals.get(key);
    if (!still) return;                        // it ended; nothing to report
    still.closing = false;
    still.stale = true;
    renderTerminalsBtn();
    paintTerminalsRows();
    toast('That command is still running — the agent did not stop it. Press stop again to forget it.', 'warning');
  }, CLOSE_GRACE_MS);
}

export function toggleTerminal(id?: any) {
  if (terminalsExpanded.has(id)) terminalsExpanded.delete(id);
  else terminalsExpanded.add(id);
  openTerminalsMenu(true);
}

export function openTerminalsMenu(force?: any) {
  const btn = $('btn-terminals');
  if (!btn) return;
  const items: any[] = [...terminals.values()].map((t?: any) => {
    const expanded = terminalsExpanded.has(t.id);
    const elapsed = terminalsElapsed(Date.now() - t.startedAt);
    /* Streamer mode (issue #8): a command can carry the reader's home path and
     * the session can be named after them - both are visible rows. */
    const command = String(redactText(t.command || ''));
    const session = t.session ? String(redactText(t.session)) : '';
    /* Three states, because the row has three meanings: waiting on the agent,
     * still going after the agent refused, and forgotten on the next click. */
    const stop = el('button', 'btn small', t.closing ? '…' : t.stale ? 'forget' : 'stop');
    stop.disabled = !!t.closing;
    stop.dataset.closeTerminal = t.id;
    stop.title = t.closing
      ? 'Waiting for the agent to stop it'
      : t.stale
        ? 'The agent did not stop this and reported nothing — forget it'
        : 'Close this terminal (abort_bash)';
    return {
      // The preview carries the live elapsed (issue #139); clicking expands to
      // the whole command instead of closing it.
      label: expanded
        ? command
        : `${elapsed} · ${command.length > 60 ? `${command.slice(0, 57)}…` : command}`,
      hint: expanded
        ? `${elapsed} · started ${new Date(t.startedAt).toLocaleTimeString()}${session ? ` · ${session}` : ''} · click to collapse`
        : `click to expand${session ? ` · ${session}` : ''}`,
      trailing: stop,
      onTrailing: () => closeTerminal(t.id),
      keepOpen: true,
      onPick: () => toggleTerminal(t.id),
      /* Issue #158: an expanded row has to show the whole command, so it is
       * marked and the stylesheet lets it wrap; the collapsed preview keeps the
       * one-line ellipsis every other menu row uses. */
      cls: expanded ? 'term-expanded' : 'term-collapsed',
    };
  });
  if (!items.length) items.push({ label: 'no terminals running', hint: 'the agent has no bash tool running' });
  const menu = openMenu(btn, items, { title: 'terminals', width: 460, force: force === true });
  if (menu) {
    menu._terminals = true;
    /* Its own class: this menu lists commands, and the stylesheet treats them
     * differently from model names (mono, wrapping, a taller list). */
    menu.classList.add('menu-terminals');
  }
}

if ($('btn-terminals')) $('btn-terminals').onclick = (e?: any) => { e.stopPropagation(); openTerminalsMenu(); };

/* Repaint the open menu's rows in place: the elapsed time, the hint, and the
 * state of the button. In place rather than a rebuild, so a row being clicked
 * does not move under the pointer. */
export function paintTerminalsRows() {
  if (!openMenuEl || !openMenuEl._terminals) return;
  for (const t of terminals.values()) {
    const stop = openMenuEl.querySelector(`[data-close-terminal="${cssEscape(t.id)}"]`);
    const row = stop && stop.closest('.model-item');
    if (!row) continue;
    const elapsed = terminalsElapsed(Date.now() - t.startedAt);
    const command = String(redactText(t.command || ''));
    const session = t.session ? String(redactText(t.session)) : '';
    const label = row.querySelector('.model-label');
    if (label && !terminalsExpanded.has(t.id)) {
      label.textContent = `${elapsed} · ${command.length > 60 ? `${command.slice(0, 57)}…` : command}`;
    }
    const hint = row.querySelector('.model-provider');
    if (hint) {
      hint.textContent = terminalsExpanded.has(t.id)
        ? `${elapsed} · started ${new Date(t.startedAt).toLocaleTimeString()}${session ? ` · ${session}` : ''} · click to collapse`
        : `click to expand${session ? ` · ${session}` : ''}`;
    }
    /* The button has to follow the row. Without this the click sets `closing`
     * and the row still offers a live "stop": the command is being stopped, and
     * the only feedback is that nothing happens. */
    if (stop instanceof HTMLButtonElement) {
      stop.textContent = t.closing ? '…' : t.stale ? 'forget' : 'stop';
      stop.disabled = !!t.closing;
      stop.title = t.closing
        ? 'Waiting for the agent to stop it'
        : t.stale
          ? 'The agent did not stop this and reported nothing — forget it'
          : 'Close this terminal (abort_bash)';
    }
  }
}

/* The elapsed times tick while the menu is open. */
setInterval(paintTerminalsRows, 1000);

renderTerminalsBtn();
