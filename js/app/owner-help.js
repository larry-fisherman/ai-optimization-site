// The owner area's Help requests section (owner.html, Phase 11C, D23): the open help requests across accounts
// (GET /api/owner/help, newest first, at most 100), each with the account, its address, the topic, when it was sent
// and the customer's message as text, and "Open account" and "Mark resolved" (POST /api/owner/help/resolve). The
// number of open requests goes to the section's nav items through `onCount(n, truncated)`. Every request stays on
// the page on a 401 (stayOn401) and goes back to the sign-in through `signedOut`. All text goes in through
// textContent; a customer's message is never put in an attribute or a link.
import { api } from './api.js';
import { el, helpTopicLabel, formatWhen, saveErrorText } from './owner-data.js';

export function initHelp(root, { signedOut, openAccount, onChanged, onCount }) {
  const $ = sel => root.querySelector(sel);
  const state = $('[data-oh-state]');
  const list = $('[data-oh-list]');
  const title = $('[data-oh-title]');

  const say = (text, error = false) => {
    state.classList.toggle('dash__state--error', error);
    state.textContent = text;
  };

  async function load() {
    if (!list.children.length) say('Loading help requests…');
    try {
      const res = await api('/api/owner/help', { stayOn401: true });
      if (res.status === 401) { signedOut(); return; }
      if (!res.ok) throw new Error(`help ${res.status}`);
      const requests = res.data.requests || [];
      const truncated = res.data.truncated === true;
      list.replaceChildren(...requests.map(item));
      say(requests.length ? `${requests.length}${truncated ? '+' : ''} open, newest first.${truncated ? ' The newest 100 are shown.' : ''}` : 'No open help requests.');
      onCount(requests.length, truncated);
    } catch (err) {
      console.error(err);
      say('Sorry, the help requests didn’t load. Refresh the page to try again.', true);
    }
  }

  // One request: the account and its address, the topic and when, the message as text, then its two buttons.
  function item(r) {
    const li = el('li', 'owner__help');
    const head = el('div', 'owner__help-head');
    const who = el('p', 'owner__help-who');
    who.append(el('span', 'owner__help-email', r.email), ' ', el('span', 'owner__open-id', `#${r.accountId}`));
    head.append(who, el('p', 'owner__help-meta', `${helpTopicLabel(r.topic)} · ${formatWhen(r.createdAt)}`));
    const message = el('p', r.message ? 'owner__help-message' : 'owner__help-message owner__help-message--none', r.message || 'No message.');
    const actions = el('div', 'owner__help-actions');
    const open = el('button', 'btn', 'Open account');
    open.type = 'button';
    open.ariaLabel = `Open account #${r.accountId}`;
    open.addEventListener('click', () => openAccount(r.accountId));
    const resolve = el('button', 'btn btn--primary', 'Mark resolved');
    resolve.type = 'button';
    resolve.ariaLabel = `Mark resolved: the request from account #${r.accountId}, ${formatWhen(r.createdAt)}`;
    resolve.addEventListener('click', () => markResolved(r, resolve));
    actions.append(open, resolve);
    li.append(head, message, actions);
    return li;
  }

  async function markResolved(r, button) {
    button.disabled = true;
    say('Marking it resolved…');
    try {
      const res = await api('/api/owner/help/resolve', { method: 'POST', body: { id: r.id }, stayOn401: true });
      if (res.status === 401) { signedOut(); return; }
      if (!res.ok && res.status !== 404) {
        say(saveErrorText(res.data), true);
        button.disabled = false;
        return;
      }
      // A 404 means it was already resolved (another window, or another owner): the list catches up either way.
      await load();
      say(`${res.ok ? 'Marked resolved.' : 'That request was already resolved.'} ${state.textContent}`);
      // The request has left the list: focus goes to the section's heading, not to the page's top.
      title.focus();
      onChanged();
    } catch (err) {
      console.error(err);
      say('Not saved: the request failed. Please try again.', true);
      button.disabled = false;
    }
  }

  return { load };
}
