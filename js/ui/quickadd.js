// Quick Add: log a purchase in 3 taps (+, a category, Save) plus typing the amount.
// The same sheet edits an existing transaction. Once a card exists, a one-tap chip switches
// between Debit (the default) and each card.
import { html } from './dom.js';
import { icon } from './icons.js';
import { openSheet, closeAllSheets } from './sheet.js';
import { keypadHTML, bindKeypad } from './keypad.js';
import { breakable, safeColor, lengthClass } from './format.js';
import { keypadPress, entryToCents, centsToEntry, formatEntry, formatMoney, formatWholeMoney } from '../money.js';
import { topCategories, categoryMap, INCOME_SOURCES, BUCKET_LABEL, incomeSource } from '../categories.js';
import { relativeDay } from '../dates.js';
import { addTransaction, updateTransaction, deleteTransaction, restoreTransaction } from '../actions.js';
import { activeCards, findCard, capPreview } from '../cards.js';

const TYPES = [
  ['expense', 'Expense'],
  ['refund', 'Refund'],
  ['income', 'Income'],
];

function startState(tx, preset, today, catMap) {
  if (tx) {
    let type = 'expense';
    let fromSavings = null;
    if (tx.type === 'income') type = 'income';
    else if (tx.type === 'adjustment') type = 'adjustment';
    else if (tx.amount > 0 && catMap.get(tx.categoryId)?.bucket === 'savings') {
      // Money out of savings feels like money coming in, so it lives under Income.
      type = 'income';
      fromSavings = tx.categoryId;
    } else if (tx.amount > 0) type = 'refund';
    return {
      type, entry: centsToEntry(tx.amount), categoryId: tx.categoryId, bucket: tx.bucket,
      source: tx.source ?? 'paycheck', note: tx.note ?? '', date: tx.date, negative: tx.amount < 0,
      account: tx.account ?? 'bank', fromSavings,
    };
  }
  return {
    type: preset.type ?? 'expense',
    entry: preset.amount ? centsToEntry(preset.amount) : '',
    categoryId: preset.categoryId ?? null,
    bucket: null,
    source: preset.source ?? 'paycheck',
    note: preset.note ?? '',
    date: preset.date ?? today,
    negative: false,
    account: preset.account ?? 'bank',
    fromSavings: preset.fromSavings ?? null,
  };
}

export function openQuickAdd(ctx, { tx = null, preset = {}, onSaved = null, hint = null } = {}) {
  const editing = Boolean(tx);
  const s = startState(tx, preset, ctx.today, categoryMap(ctx.data.categories));
  const fromBill = Boolean(tx?.recurringId);
  let saving = false;
  let unbind = null;

  const cats = () => categoryMap(ctx.data.categories);
  const cents = () => entryToCents(s.entry);
  const needsCategory = () => s.type === 'expense' || s.type === 'refund';
  const ready = () => cents() > 0 && (!needsCategory() || Boolean(cats().get(s.categoryId)));

  // Debit first, then each open card (plus a closed one this purchase is already on).
  function accounts() {
    const ids = ['bank', ...activeCards(ctx.data).map((c) => c.id)];
    if (s.account !== 'bank' && !ids.includes(s.account) && findCard(ctx.data, s.account)) ids.push(s.account);
    return ids;
  }
  /** Moving money to or from savings always goes through the bank, never a card. */
  const savingsMove = () => cats().get(s.categoryId)?.bucket === 'savings';
  /** "From Savings" under Income: money from a Savings category into the bank. Never income. */
  const fromSavingsCat = () => (s.type === 'income' && s.fromSavings ? cats().get(s.fromSavings) ?? null : null);
  const payCard = () => (needsCategory() && !savingsMove() && s.account !== 'bank' ? findCard(ctx.data, s.account) : null);
  /** Where the money comes from when saved: income and savings moves are always the bank. */
  function accountForSave() {
    if (needsCategory()) return savingsMove() ? 'bank' : s.account;
    if (s.type === 'adjustment') return tx?.account ?? 'bank';
    return 'bank';
  }

  function accountChip() {
    if (!needsCategory() || savingsMove() || accounts().length < 2) return '';
    const card = payCard();
    const label = card ? card.name : 'Debit';
    return html`<button type="button" class="chip pay-chip${card ? ' on' : ''}" data-action="toggle-account" aria-label="Paid with ${label}. Tap to switch.">
      ${icon(card ? 'card' : 'bank')}<span class="chip-text">${label}</span>
    </button>`;
  }

  /** A heads-up (never a block) when a card purchase would go past your cap this cycle. */
  function capNote() {
    const card = payCard();
    if (!card || s.type !== 'expense' || !(cents() > 0)) return '';
    const p = capPreview(ctx.data, card, s.date, cents(), editing ? tx.id : null);
    if (!p || p.after <= p.cap) return '';
    return `Heads-up: this puts ${card.name} at ${formatMoney(p.after)} of your ${formatWholeMoney(p.cap)} cap this cycle, ${formatMoney(p.over)} over.`;
  }

  function signedAmount() {
    const c = cents();
    if (s.type === 'expense') return -c;
    if (s.type === 'adjustment') return s.negative ? -c : c;
    return c;
  }

  function saveLabel() {
    if (editing) return 'Save changes';
    const c = cents();
    const move = Boolean(fromSavingsCat()) || (s.type !== 'income' && savingsMove());
    const verb = move ? 'Move' : 'Add';
    if (!c) return s.type === 'income' && !move ? 'Add income' : verb;
    return `${verb} ${formatMoney(c)}`;
  }

  function caption() {
    const from = fromSavingsCat();
    if (from) return `${from.emoji} Out of ${from.name} · not income`;
    if (s.type === 'income') return `${incomeSource(s.source).emoji} ${incomeSource(s.source).name}`;
    if (s.type === 'adjustment') {
      if (tx?.account && tx.account !== 'bank') return s.negative ? 'Raises what you owe on the card' : 'Lowers what you owe on the card';
      return s.negative ? 'Lowers your balance' : 'Raises your balance';
    }
    const cat = cats().get(s.categoryId);
    if (!cat) return 'Pick a category';
    if (cat.bucket === 'savings') return s.type === 'refund' ? `Back out of ${cat.emoji} ${cat.name}` : `${cat.emoji} ${cat.name} · counts toward your goal`;
    const bucket = BUCKET_LABEL[s.bucket ?? cat.bucket];
    return s.type === 'refund' ? `Refund to ${cat.emoji} ${cat.name}` : `${cat.emoji} ${cat.name} · ${bucket}`;
  }

  function typeSwitch() {
    if (s.type === 'adjustment' || fromBill) return '';
    return html`<div class="segmented qa-types" role="group" aria-label="Type">
      ${TYPES.map(([id, label]) => html`<button type="button" class="seg${s.type === id ? ' on' : ''}" data-action="set-type" data-type="${id}" aria-pressed="${s.type === id}">${label}</button>`)}
    </div>`;
  }

  function tiles() {
    if (s.type === 'income') {
      const from = fromSavingsCat();
      const savings = ctx.data.categories.filter((c) => c.bucket === 'savings');
      return html`<div class="cat-grid">${INCOME_SOURCES.map((src) => {
        const on = !from && s.source === src.id;
        return html`
        <button type="button" class="cat-tile${on ? ' on' : ''}" data-action="pick-source" data-id="${src.id}" aria-pressed="${on}" style="--cat:#2F9E44">
          <span class="cat-emoji" aria-hidden="true">${src.emoji}</span><span class="cat-name">${src.name}</span>
        </button>`;
      })}${savings.map((c) => html`
        <button type="button" class="cat-tile${from?.id === c.id ? ' on' : ''}" data-action="pick-from-savings" data-id="${c.id}" aria-pressed="${from?.id === c.id}" style="--cat:${safeColor(c.color)}">
          <span class="cat-emoji" aria-hidden="true">${c.emoji}</span><span class="cat-name">From ${breakable(c.name)}</span>
        </button>`)}</div>`;
    }
    const all = ctx.data.categories;
    let top = topCategories(all, ctx.data.transactions, ctx.today, 6);
    const chosen = cats().get(s.categoryId);
    if (chosen && !top.some((c) => c.id === chosen.id)) top = [...top.slice(0, 5), chosen];
    return html`<div class="cat-grid">${top.map((c) => html`
      <button type="button" class="cat-tile${s.categoryId === c.id ? ' on' : ''}" data-action="pick-category" data-id="${c.id}" aria-pressed="${s.categoryId === c.id}" style="--cat:${safeColor(c.color)}">
        <span class="cat-emoji" aria-hidden="true">${c.emoji}</span><span class="cat-name">${breakable(c.name)}</span>
      </button>`)}</div>`;
  }

  function bucketRow() {
    if (s.type === 'income' || s.type === 'adjustment') return '';
    const cat = cats().get(s.categoryId);
    if (cat?.bucket === 'savings') {
      return s.type === 'refund'
        ? html`<span class="pill bg-neutral">${icon('arrowUp')} Comes out of savings</span>`
        : html`<span class="pill bg-good">${icon('target')} Counts toward savings</span>`;
    }
    const current = cat ? s.bucket ?? cat.bucket : null;
    return html`<div class="segmented sm qa-bucket" role="group" aria-label="Need or want">
      ${['need', 'want'].map((b) => html`<button type="button" class="seg${current === b ? ' on' : ''}" data-action="set-bucket" data-bucket="${b}" aria-pressed="${current === b}" ${cat ? '' : 'disabled'}>${BUCKET_LABEL[b]}</button>`)}
    </div>`;
  }

  function body() {
    const c = cents();
    const maxDate = editing && tx.date > ctx.today ? tx.date : ctx.today;
    return html`
      <div class="qa">
        <div class="qa-amount">
          ${s.type === 'adjustment'
            ? html`<button type="button" class="sign-toggle" data-action="toggle-sign" aria-label="${s.negative ? 'Make it positive' : 'Make it negative'}">${s.negative ? '−' : '+'}</button>`
            : ''}
          <output class="qa-value ${lengthClass(c)}" aria-live="polite">${formatEntry(s.entry)}</output>
          <p class="qa-caption">${caption()}</p>
        </div>
        ${fromBill ? html`<p class="qa-note-bill">${icon('info')}Posted by a bill. Edits change only this charge.</p>` : ''}
        ${hint ? html`<p class="qa-note-bill">${icon('info')}${hint}</p>` : ''}
        ${fromSavingsCat() ? html`<p class="qa-note-bill">${icon('info')}Your bank balance goes up and savings goes down.</p>` : ''}
        <p class="qa-cap" role="status" ${capNote() ? '' : 'hidden'}>${icon('alert')}<span>${capNote()}</span></p>
        ${needsCategory() || s.type === 'income'
          ? html`<div class="qa-section">
              <div class="qa-section-head">
                <span>${s.type === 'income' ? 'Source' : 'Category'}</span>
                ${s.type === 'income' ? '' : html`<button type="button" class="link-btn sm" data-action="all-categories">All categories</button>`}
              </div>
              ${tiles()}
            </div>`
          : ''}
        <div class="qa-row">
          ${bucketRow()}
          ${accountChip()}
          <label class="chip date-chip">
            ${icon('calendar')}<span>${relativeDay(s.date, ctx.today)}</span>
            <input type="date" data-input="date" value="${s.date}" max="${maxDate}" aria-label="Date">
          </label>
        </div>
        <input class="text-input note-input" type="text" data-input="note" value="${s.note}" maxlength="140" placeholder="Note (optional)" aria-label="Note" enterkeyhint="done" autocomplete="off">
        ${keypadHTML()}
        <div class="qa-actions">
          ${editing ? html`<button type="button" class="btn btn-quiet btn-danger" data-action="delete" aria-label="Delete this transaction">${icon('trash')}</button>` : ''}
          <button type="button" class="btn btn-primary btn-block qa-save" data-action="save" ${ready() ? '' : 'disabled'}>${saveLabel()}</button>
        </div>
      </div>`;
  }

  /** Cheap update while typing: only the amount, the caption and the Save button change. */
  function refreshAmount() {
    const out = sheet.body.querySelector('.qa-value');
    if (!out) return;
    out.textContent = formatEntry(s.entry);
    out.className = `qa-value ${lengthClass(cents())}`;
    const save = sheet.body.querySelector('.qa-save');
    save.textContent = saveLabel();
    save.disabled = !ready();
    const cap = sheet.body.querySelector('.qa-cap');
    if (cap) {
      const text = capNote();
      cap.hidden = !text;
      cap.querySelector('span').textContent = text;
    }
  }

  function rerender() {
    sheet.refresh();
  }

  function onKey(key) {
    const next = keypadPress(s.entry, key);
    if (next === s.entry) return;
    s.entry = next;
    refreshAmount();
  }

  function save() {
    if (saving) return;
    if (!ready()) {
      ctx.toast(cents() > 0 ? 'Pick a category first.' : 'Type an amount first.', { tone: 'bad' });
      return;
    }
    saving = true;
    const fields = { note: s.note, date: s.date, amount: signedAmount(), account: accountForSave() };
    const from = fromSavingsCat();
    if (from) {
      // Saved as money back out of the Savings category: the bank goes up, savings goes down.
      Object.assign(fields, { type: 'expense', categoryId: from.id, bucket: null, note: s.note.trim() ? s.note : 'Moved from savings' });
    } else if (s.type === 'income') Object.assign(fields, { type: 'income', source: s.source });
    else if (s.type === 'adjustment') fields.type = 'adjustment';
    else Object.assign(fields, { type: 'expense', categoryId: s.categoryId, bucket: s.bucket });
    let saved = null;
    try {
      const before = ctx.summary;
      ctx.update((d) => {
        const result = editing ? updateTransaction(d, tx.id, fields) : addTransaction(d, fields);
        saved = result.tx;
        return result.data;
      });
      sheet.close();
      if (editing) {
        ctx.toast('Saved');
      } else {
        const what = s.type === 'income' ? incomeSource(s.source).name : cats().get(s.categoryId)?.name ?? '';
        const card = payCard();
        const money = formatMoney(Math.abs(fields.amount));
        let text = `Added ${money} · ${what}${card ? ` · on ${card.name}` : ''}`;
        if (from) text = `Moved ${money} out of ${from.name}`;
        else if (s.type !== 'income' && savingsMove()) text = s.type === 'refund' ? `Moved ${money} out of ${what}` : `Moved ${money} to ${what}`;
        ctx.toast(text, {
          action: { label: 'Undo', run: () => ctx.update((d) => deleteTransaction(d, saved.id).data) },
          duration: 5000,
        });
      }
      ctx.afterChange?.(before);
      onSaved?.(saved);
    } catch (err) {
      saving = false;
      ctx.toast(err.message, { tone: 'bad' });
    }
  }

  function remove() {
    let removed = null;
    ctx.update((d) => {
      const result = deleteTransaction(d, tx.id);
      removed = result.removed;
      return result.data;
    });
    sheet.close();
    ctx.toast('Deleted', {
      action: { label: 'Undo', run: () => ctx.update((d) => restoreTransaction(d, removed)) },
      duration: 5000,
    });
  }

  function openAllCategories() {
    const picker = openSheet({
      title: 'Categories',
      className: 'picker',
      render: () => html`
        <div class="cat-grid cat-grid-all">
          ${ctx.data.categories.map((c) => html`
            <button type="button" class="cat-tile${s.categoryId === c.id ? ' on' : ''}" data-action="choose" data-id="${c.id}" aria-pressed="${s.categoryId === c.id}" style="--cat:${safeColor(c.color)}">
              <span class="cat-emoji" aria-hidden="true">${c.emoji}</span><span class="cat-name">${breakable(c.name)}</span>
            </button>`)}
        </div>
        <button type="button" class="btn btn-quiet btn-block" data-action="manage">${icon('edit')} Manage categories</button>`,
      actions: {
        choose(el) {
          s.categoryId = el.dataset.id;
          s.bucket = null;
          picker.close();
          rerender();
        },
        async manage() {
          await closeAllSheets();
          ctx.navigate('settings/categories');
        },
      },
    });
  }

  const sheet = openSheet({
    title: fromBill ? 'Bill charge' : s.type === 'adjustment' ? 'Adjustment' : editing ? 'Edit transaction' : 'Add',
    hideTitle: !(fromBill || s.type === 'adjustment'),
    className: 'quickadd',
    header: typeSwitch,
    render: body,
    mount(sh) {
      if (!unbind) unbind = bindKeypad(sh.body, onKey, { onEnter: save });
    },
    onClose() {
      unbind?.();
    },
    actions: {
      'set-type'(el) {
        if (s.type === el.dataset.type) return;
        s.type = el.dataset.type;
        rerender();
      },
      'toggle-account'() {
        const ids = accounts();
        s.account = ids[(ids.indexOf(s.account) + 1) % ids.length];
        rerender();
      },
      'pick-category'(el) {
        s.categoryId = el.dataset.id;
        s.bucket = null;
        rerender();
      },
      'pick-source'(el) {
        s.source = el.dataset.id;
        s.fromSavings = null;
        rerender();
      },
      'pick-from-savings'(el) {
        s.fromSavings = el.dataset.id;
        rerender();
      },
      'set-bucket'(el) {
        const cat = cats().get(s.categoryId);
        if (!cat) return;
        const b = el.dataset.bucket;
        s.bucket = b === cat.bucket ? null : b;
        rerender();
      },
      'toggle-sign'() {
        s.negative = !s.negative;
        rerender();
      },
      'all-categories': openAllCategories,
      save,
      delete: remove,
    },
    inputs: {
      note(el) {
        s.note = el.value;
      },
      date(el, e) {
        if (e.type !== 'change' || !el.value) return;
        s.date = el.value;
        rerender();
      },
    },
  });
  return sheet;
}
