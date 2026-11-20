// The dashboard's account menu (Phase 10C), and the owner area's (Phase 10D, mountOwnerMenu). Once GET /api/auth/me has answered, views.js calls mountAccountMenu:
// the site header's pill (a.site-header__cta) is replaced by an account button, and the phone menu's last item
// (li.site-nav__cta-item) gets the account details instead of its link. Both are found by class, never by their
// text, so this works with either header ("Free AI check" now, "Sign in" from the sign-in-header branch). The static
// shared header in dashboard.html is not touched; only the DOM changes, and only on <main data-app="dashboard">.
//
// The menu's markup is static in dashboard.html (<template data-app-account-template> and
// <template data-app-account-menu-item>), cloned here: the Stripe portal link comes from that markup and is never
// set from data. Text goes in through textContent; the only attribute set is aria-expanded, by its literal name.
//
// Keyboard and pointer: the button toggles the menu and says so with aria-expanded; opening moves focus to the first
// item; Escape closes it and puts focus back on the button; a click outside, or focus leaving the menu, closes it.
//
// The pure helpers (shortEmail, accountInitial, menuNext) are exported for the Node tests in
// worker/test/app-chart-views.test.mjs; mountAccountMenu needs a browser DOM.

export const EMAIL_MAX = 24;

// An address cut to `max` characters for the header button, keeping the domain where it fits:
// 'averyveryverylongname@brand.test' -> 'averyveryver…@brand.test'. A domain too long to keep is cut from the end
// instead, when it would leave fewer than NAME_MIN characters of the name.
export const NAME_MIN = 6;
export function shortEmail(email, max = EMAIL_MAX) {
  const s = String(email ?? '').trim();
  if (s.length <= max) return s;
  const at = s.lastIndexOf('@');
  const domain = at > 0 ? s.slice(at + 1) : '';
  const room = max - domain.length - 2; // the ellipsis and the @
  if (domain && room >= Math.min(NAME_MIN, at)) return s.slice(0, Math.min(room, at)) + '…@' + domain;
  return s.slice(0, max - 1) + '…';
}

// The letter in the round badge: the first letter or digit of the address, upper case; '?' when there is none.
export function accountInitial(email) {
  const m = String(email ?? '').match(/[A-Za-z0-9]/);
  return m ? m[0].toUpperCase() : '?';
}

// The menu's next state for an event: { open, focus }, where focus is 'first' (the first item), 'button' or null
// (leave focus where it is).
// - 'toggle': the button was pressed. Opening focuses the first item; closing leaves focus on the button.
// - 'escape': Escape while open closes and returns focus to the button; while closed, nothing happens.
// - 'outside': a click outside, or focus leaving the menu: closes, focus stays where the person put it.
export function menuNext(open, event) {
  if (event === 'toggle') return open ? { open: false, focus: null } : { open: true, focus: 'first' };
  if (event === 'escape') return open ? { open: false, focus: 'button' } : { open: false, focus: null };
  if (event === 'outside') return { open: false, focus: null };
  return { open: !!open, focus: null };
}

// Puts the account menu in the header. `account` is GET /api/auth/me's answer ({ email, tier, ... }); `plan` the
// plan's display name; `onSignOut(button)` runs when either Sign out button is pressed. Returns false when the page
// is not the dashboard or its templates are missing (the header is then left alone).
export function mountAccountMenu(doc, account, plan, onSignOut) {
  if (!doc.querySelector('[data-app="dashboard"]')) return false;
  return mountMenu(doc, account, plan, onSignOut);
}

// The owner area's menu (owner.html, Phase 10D): the same button and menu from owner.html's own templates, showing
// "Owner" where the dashboard shows the plan, the owner's address, and Sign out. `owner` is GET /api/owner/me's
// answer ({ email }). Returns false when the page is not the owner area or its templates are missing.
export function mountOwnerMenu(doc, owner, onSignOut) {
  if (!doc.querySelector('[data-app="owner"]')) return false;
  return mountMenu(doc, owner, 'Owner', onSignOut);
}

function mountMenu(doc, account, plan, onSignOut) {
  const template = doc.querySelector('template[data-app-account-template]');
  const itemTemplate = doc.querySelector('template[data-app-account-menu-item]');
  if (!template || !itemTemplate) return false;
  const email = String(account.email || '');

  const fill = root => {
    for (const el of root.querySelectorAll('[data-account-email]')) el.textContent = email;
    for (const el of root.querySelectorAll('[data-account-plan]')) el.textContent = plan;
    for (const el of root.querySelectorAll('[data-app-signout]')) el.addEventListener('click', () => onSignOut(el));
  };

  // The header button and its menu, in place of the pill.
  const cta = doc.querySelector('.site-header__cta');
  if (cta) {
    const frag = template.content.cloneNode(true);
    const box = frag.querySelector('.account');
    const button = frag.querySelector('[data-account-button]');
    const menu = frag.querySelector('[data-account-menu]');
    frag.querySelector('[data-account-initial]').textContent = accountInitial(email);
    frag.querySelector('[data-account-short]').textContent = shortEmail(email);
    frag.querySelector('[data-account-plan-short]').textContent = plan;
    fill(frag);
    let open = false;
    const apply = next => {
      open = next.open;
      menu.hidden = !open;
      button.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (next.focus === 'first') menu.querySelector('a, button')?.focus();
      else if (next.focus === 'button') button.focus();
    };
    button.addEventListener('click', () => apply(menuNext(open, 'toggle')));
    doc.addEventListener('keydown', e => { if (e.key === 'Escape' && open) apply(menuNext(open, 'escape')); });
    doc.addEventListener('pointerdown', e => { if (open && !box.contains(e.target)) apply(menuNext(open, 'outside')); });
    box.addEventListener('focusout', e => { if (open && e.relatedTarget && !box.contains(e.relatedTarget)) apply(menuNext(open, 'outside')); });
    cta.replaceWith(frag);
  }

  // The phone menu's last item: who is signed in, the plan, Manage subscription and Sign out, shown in the menu.
  const item = doc.querySelector('.site-nav__cta-item');
  if (item) {
    const frag = itemTemplate.content.cloneNode(true);
    fill(frag);
    item.replaceChildren(frag);
    item.classList.add('site-nav__account');
  }
  doc.documentElement.classList.add('has-account-menu');
  return true;
}
