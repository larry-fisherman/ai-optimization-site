// The app shell's navigation (Phase 11B, D20; shared with the owner area in 11C): the left sidebar (labels from
// 67.5em, an icon rail from 45em to 67.49em with the label shown on hover and focus), and on phones a bar of the
// main sections at the foot of the screen whose "More" button opens every section in a modal drawer (a <dialog>:
// focus moves into it, Escape and a click on the backdrop close it, and focus returns to "More").
//
// The links are static markup (<a href="/dashboard?section=…" data-nav-section="…">), so a middle-click or a
// modified click opens a section in a new tab as a normal link would. A plain click is handed to `onSelect(section)`
// instead, which shows the section and adds the history entry (views.js; this file never touches the address).
// The current section's links get ariaCurrent = 'page' (a property, never setAttribute) and, in CSS, a bar and a
// heavier weight as well as the tint, so the state is never shown by colour alone.
//
// No requests, no storage, no attribute writes: this file is in the `no_api` list of tests/test_site.py.

// The section a link stands for, from its data-nav-section attribute (read with getAttribute; nothing is written).
const sectionOf = el => el.getAttribute('data-nav-section') || '';

// Whether a click should be left to the browser (a new tab or window, a download, or not the main button).
export function isPlainClick(e) {
  return !!e && e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
}

// The drawer's next state for an event, as the account menu's menuNext: { open, focus } where focus is 'first',
// 'opener' or null. 'open' focuses the current link (or the first); 'close' (Escape, the backdrop, the Close
// button) returns focus to "More"; 'chosen' (a section picked in the drawer) closes it and leaves focus to the
// page, which moves it to the new section's heading.
export function drawerNext(open, event) {
  if (event === 'open') return { open: true, focus: 'first' };
  if (event === 'close') return open ? { open: false, focus: 'opener' } : { open: false, focus: null };
  if (event === 'chosen') return { open: false, focus: null };
  return { open: !!open, focus: null };
}

// Wires the shell inside `root`. `onSelect(section)` runs on a plain click on any section link. Returns
// { setCurrent(section) } to mark the current section's links.
export function initShell(root, onSelect) {
  const links = [...root.querySelectorAll('a[data-nav-section]')];
  const drawer = root.querySelector('[data-shell-drawer]');
  const more = root.querySelector('[data-nav-more]');
  const close = root.querySelector('[data-shell-drawer-close]');
  let returnFocus = false;

  const applyDrawer = next => {
    if (!drawer) return;
    if (next.open && !drawer.open) {
      drawer.showModal();
      if (more) more.ariaExpanded = 'true';
      const current = drawer.querySelector('a[aria-current="page"]') || drawer.querySelector('a');
      if (next.focus === 'first' && current) current.focus();
    } else if (!next.open && drawer.open) {
      returnFocus = next.focus === 'opener';
      drawer.close();
    }
  };

  for (const link of links) {
    link.addEventListener('click', e => {
      const section = sectionOf(link);
      if (!section || !isPlainClick(e)) return;
      e.preventDefault();
      if (drawer && drawer.contains(link)) applyDrawer(drawerNext(drawer.open, 'chosen'));
      onSelect(section);
    });
  }
  if (more && drawer) {
    more.addEventListener('click', () => applyDrawer(drawerNext(drawer.open, 'open')));
    if (close) close.addEventListener('click', () => applyDrawer(drawerNext(drawer.open, 'close')));
    // Escape (the dialog's cancel) and a click on the backdrop (outside the drawer's box) close it too.
    drawer.addEventListener('cancel', () => { returnFocus = true; });
    drawer.addEventListener('click', e => { if (e.target === drawer) applyDrawer(drawerNext(drawer.open, 'close')); });
    drawer.addEventListener('close', () => {
      more.ariaExpanded = 'false';
      if (returnFocus) more.focus();
      returnFocus = false;
    });
  }

  return {
    setCurrent(section) {
      for (const link of links) link.ariaCurrent = sectionOf(link) === section && link.closest('nav') ? 'page' : null;
      // "More" is the current item on phones when the section is not one of the bar's own.
      if (more) {
        const inBar = links.some(l => sectionOf(l) === section && l.closest('[data-shell-tabbar]'));
        more.classList.toggle('is-current', !!section && !inBar);
      }
    },
  };
}
