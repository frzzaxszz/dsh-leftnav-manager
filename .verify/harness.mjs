/**
 * Functional harness for lib/client.js — not a shipping file.
 *
 * Loads the real plugin source against a DOM shim that understands the
 * selectors the plugin uses, wires fake host services through ctx.inject, and
 * asserts what the 进行中 group renders.
 */
import fs from 'node:fs';
import path from 'node:path';

const log = (...a) => process.stdout.write(a.join(' ') + '\n');

// ----------------------------------------------------------------- DOM shim
class El {
	constructor(tag) {
		this.nodeType = 1;
		this.tagName = (tag || 'div').toUpperCase();
		this.children = [];
		this.childNodes = this.children;
		this.attrs = Object.create(null);
		this.className = '';
		this.parentNode = null;
		this._text = '';
		this._listeners = Object.create(null);
		this.style = {
			_v: Object.create(null),
			getPropertyValue(k) {
				return this._v[k] || '';
			},
			getPropertyPriority(k) {
				return this._v[k] ? 'important' : '';
			},
			setProperty(k, v) {
				this._v[k] = v;
			},
			removeProperty(k) {
				delete this._v[k];
			}
		};
	}
	set textContent(v) {
		this._text = String(v);
		this.children.length = 0;
	}
	get textContent() {
		return this._text || this.children.map((c) => c.textContent).join('');
	}
	setAttribute(k, v) {
		this.attrs[k] = String(v);
	}
	getAttribute(k) {
		return k in this.attrs ? this.attrs[k] : null;
	}
	appendChild(c) {
		c.parentNode = this;
		this.children.push(c);
		return c;
	}
	insertBefore(c, ref) {
		c.parentNode = this;
		const i = this.children.indexOf(ref);
		if (i < 0) this.children.push(c);
		else this.children.splice(i, 0, c);
		return c;
	}
	removeChild(c) {
		const i = this.children.indexOf(c);
		if (i >= 0) this.children.splice(i, 1);
		c.parentNode = null;
		return c;
	}
	get parentElement() { return this.parentNode; }
	get nextSibling() {
		const p = this.parentNode;
		if (!p) return null;
		return p.children[p.children.indexOf(this) + 1] || null;
	}
	addEventListener(t, f) {
		(this._listeners[t] = this._listeners[t] || []).push(f);
	}
	click() {
		// Real clicks bubble, and stopPropagation() stops that bubble. The panel's
		// "jump" handler lives on the row; the row's own action buttons call
		// stopPropagation so they do not also open the session.
		let stopped = false;
		const ev = {
			preventDefault() {},
			stopPropagation() {
				stopped = true;
			},
			target: this
		};
		(this._listeners.click || []).forEach((f) => f(ev));
		if (!stopped && this.parentNode) this.parentNode.click();
	}
	// The settings panel anchors itself against the gear's box; without this the
	// panel throws and the coverage read-out can never be asserted.
	getBoundingClientRect() {
		return { top: 0, left: 0, right: 24, bottom: 24, width: 24, height: 24, x: 0, y: 0 };
	}
	*descendants() {
		for (const c of this.children) {
			yield c;
			yield* c.descendants();
		}
	}
	querySelectorAll(sel) {
		return [...this.descendants()].filter((n) => matches(n, sel));
	}
	querySelector(sel) {
		return this.querySelectorAll(sel)[0] || null;
	}
	closest(sel) {
		let n = this;
		while (n) {
			if (matches(n, sel)) return n;
			n = n.parentNode;
		}
		return null;
	}
	contains(n) {
		let p = n;
		while (p) {
			if (p === this) return true;
			p = p.parentNode;
		}
		return false;
	}
	matches(sel) {
		return matches(this, sel);
	}
}

/** Supports exactly the selector shapes the plugin uses. */
function matches(el, sel) {
	if (!el || typeof el.className === 'undefined') return false;
	const parts = sel.split(',').map((s) => s.trim()).filter(Boolean);
	for (const part of parts) {
		let m;
		if (part === 'button') {
			if (el.tagName === 'BUTTON') return true;
			continue;
		}
		if ((m = part.match(/^\[class\*="([^"]+)"\]$/))) {
			if (String(el.className).indexOf(m[1]) !== -1) return true;
			continue;
		}
		// Compound forms the plugin actually uses: `button[aria-label]`,
		// `a[href]`, `button[class*="_panelRow"]`.
		if ((m = part.match(/^([a-zA-Z]+)\[([\w-]+)="([^"]*)"\]$/))) {
			if (el.tagName === m[1].toUpperCase() && el.getAttribute(m[2]) === m[3]) return true;
			continue;
		}
		if ((m = part.match(/^([a-zA-Z]+)\[([\w-]+)\]$/))) {
			if (el.tagName === m[1].toUpperCase() && el.getAttribute(m[2]) !== null) return true;
			continue;
		}
		if ((m = part.match(/^([a-zA-Z]+)\[class\*="([^"]+)"\]$/))) {
			if (el.tagName === m[1].toUpperCase() && String(el.className).indexOf(m[2]) !== -1) return true;
			continue;
		}
		if ((m = part.match(/^\[([\w-]+)="([^"]*)"\]$/))) {
			if (el.getAttribute(m[1]) === m[2]) return true;
			continue;
		}
		if ((m = part.match(/^\[([\w-]+)\]$/))) {
			if (el.getAttribute(m[1]) !== null) return true;
			continue;
		}
	}
	return false;
}

// --------------------------------------------------------------- fake host
function makeStore(snapshot) {
	const subs = new Set();
	return {
		getSnapshot: () => snapshot,
		subscribe: (fn) => {
			subs.add(fn);
			return () => subs.delete(fn);
		},
		_set(next) {
			snapshot = next;
			subs.forEach((f) => f());
		}
	};
}

const sessionsSnap = {
	ids: ['a', 'b', 'c', 'd', 'e'],
	byId: {
		a: { id: 'a', title: '正在跑的会话', blank: false, running: true, updatedAt: 300 },
		b: { id: 'b', title: '等待回答的', blank: false, running: false, updatedAt: 200 },
		c: { id: 'c', title: '空闲的会话', blank: false, running: false, updatedAt: 100 },
		d: { id: 'd', title: '已归档但仍在跑', blank: false, running: true, updatedAt: 400 },
		e: { id: 'e', title: '空白新会话', blank: true, running: true, updatedAt: 500 }
	},
	projectionsBySession: {
		a: { values: { subagentCatalog: [{ id: 'kid1' }] } }
	}
};
const statusMap = new Map([
	['a', { running: true }],
	['b', { running: false, pendingInteraction: { kind: 'question' } }],
	['c', { running: false }],
	['d', { running: true }],
	['e', { running: true }],
	['kid1', { running: true }]
]);
const opened = [];
const sessionsStore = makeStore(sessionsSnap);
const statusStore = makeStore(statusMap);
const wsStore = makeStore({ archivedSessionIds: ['d'] });

// ------------------------------------------------------------- document
const store = new Map();
const sidebarRoot = new El('div');
sidebarRoot.className = 'wtg9ga_root';
const parentWrap = new El('div');
// Mirror the CURRENT sidebar markup (0.2.x): the list is a <nav>, and each entry
// is a wrapper <div.panelEntry> containing the real <button.panelRow> plus an
// unpin button. The old harness modelled `div.panelList > button.panelRow`
// directly, which is exactly why the "已接管 0 项" regression was invisible here.
const panelList = new El('nav');
panelList.className = 'wtg9ga_panelList';

function makeEntry(name) {
	const entry = new El('div');
	entry.className = 'wtg9ga_panelEntry wtg9ga_panelEntryWide';
	const row = new El('button');
	row.className = 'wtg9ga_panelRow';
	row.setAttribute('aria-label', name);
	entry.appendChild(row);
	const unpin = new El('button');
	unpin.className = 'wtg9ga_panelUnpin';
	entry.appendChild(unpin);
	return { entry, row, unpin };
}

const settingsEntryParts = makeEntry('设置');
const panelEntry = settingsEntryParts.entry;
const panelRow = settingsEntryParts.row;
const unpinBtn = settingsEntryParts.unpin;
const notificationEntryParts = makeEntry('通知');
const notificationEntry = notificationEntryParts.entry;
const notificationRow = notificationEntryParts.row;

panelList.appendChild(panelEntry);
panelList.appendChild(notificationEntry);

// The "更多" trigger, mounted INSIDE the panel list (which is what produced the
// duplicate row). It must be claimed as the trigger, never as a sortable entry.
const moreAnchor = new El('button');
moreAnchor.className = 'wtg9ga_moreAnchor';
moreAnchor.setAttribute('aria-label', '更多');
moreAnchor.textContent = '更多';
panelList.appendChild(moreAnchor);

parentWrap.appendChild(panelList);
sidebarRoot.appendChild(parentWrap);

// What the panel's "click the name to jump" affordance must reach: the inner
// <button.panelRow> that the real sidebar's React handler is attached to. A
// click on the wrapper <div.panelEntry> never gets here, which is the regression
// this guards.
const jumped = [];
panelRow.addEventListener('click', () => jumped.push('设置'));
notificationRow.addEventListener('click', () => jumped.push('通知'));

const head = new El('head');globalThis.window = {
		localStorage: {
		getItem: (k) => (store.has(k) ? store.get(k) : null),
		setItem: (k, v) => store.set(k, String(v)),
		removeItem: (k) => store.delete(k)
	},
	getComputedStyle: () => ({ display: 'flex' }),
	setTimeout: (f) => setTimeout(f, 0),
	requestAnimationFrame: (f) => setTimeout(f, 0),
	clearTimeout: (t) => clearTimeout(t),
	MutationObserver: class {
		static lastTarget = null;
		observe(target) {
			MutationObserver.lastTarget = target;
		}
		disconnect() {}
	},
	__ModuleLoader__: {
		load({ factory }) {
			globalThis.__mod = factory(() => {});
		}
	}
};
globalThis.document = {
	head,
	body: sidebarRoot,
	createElement: (t) => new El(t),
	getElementById: () => null,
	querySelector: (s) => sidebarRoot.querySelector(s) || head.querySelector(s) || null,
	querySelectorAll: (s) => [...sidebarRoot.querySelectorAll(s), ...head.querySelectorAll(s)],
	addEventListener() {},
	removeEventListener() {}
};
globalThis.MutationObserver = window.MutationObserver;

// ------------------------------------------------------------ load plugin

// Pre-seed a v2 config so the migration path is exercised by the same load:
// old `label|n` keys must end up as v3 stable keys on the first apply, and the
// legacy key must be removed afterwards.
store.set(
	'dsh.leftnav.manager.v2',
	JSON.stringify({ hidden: { '通知|0': true }, order: ['通知|0', '设置|0'] })
);

// Pin `b` (the pending-interaction session) so the "pinned sorts first" rule is
// exercised from the very first render.
store.set(
	'dsh.leftnav.running.v2',
	JSON.stringify({ v: 2, collapsed: false, pinned: ['b'], dismissed: {} })
);

const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'lib', 'client.js'), 'utf8');
new Function('window', 'document', 'MutationObserver', 'console', src)(
	window,
	document,
	MutationObserver,
	{ log() {}, warn: (...a) => log('[warn]', ...a), error: (...a) => log('[error]', ...a) }
);

const mod = globalThis.__mod;
log('plugin module loaded:', !!mod, '· apply:', typeof mod.apply);

let injectedNames = null;
const scope = {
	get(name) {
		if (name === 'sessions') return { list: sessionsStore };
		if (name === 'workspaces') return { list: wsStore };
		// Current DSH (2026-12-12 build) registers the status table as its OWN
		// service named `uiSession.sessionStatus`; `uiSession` no longer carries a
		// `sessionStatus` property. Model that shape so a regression here is
		// caught, because getting it wrong empties the whole 进行中 group silently.
		if (name === 'uiSession') {
			return { pendingInteractions: { getSnapshot: () => new Map([['b', { kind: 'question' }]]), subscribe: () => () => {} } };
		}
		if (name === 'uiSession.sessionStatus') return statusStore;
		if (name === 'uiWorkspace') return { openSession: (id) => opened.push(id) };
		throw new Error('unexpected service ' + name);
	},
	effect(fn) {
		return fn();
	}
};
const ctx = {
	inject(names, cb) {
		injectedNames = names;
		cb(scope);
	},
	effect(fn) {
		return fn();
	}
};

mod.apply(ctx);
log("injected services:", JSON.stringify(injectedNames));
log("DEBUG panelList children after apply:", panelList.children.map(c=>c.className||c.tagName).join(" | "));
log("DEBUG parentWrap children:", parentWrap.children.map(c=>c.className||c.tagName).join(" | "));
log("DEBUG findPanelList equivalent:", !!sidebarRoot.querySelector('[class*="_panelList"]'));

await new Promise((r) => setTimeout(r, 250));

// ------------------------------------------------------------- assertions
let pass = 0;
let fail = 0;
function check(label, cond, extra) {
	if (cond) {
		pass++;
		log('  PASS  ' + label);
	} else {
		fail++;
		log('  FAIL  ' + label + (extra === undefined ? '' : ' → ' + extra));
	}
}

const host = sidebarRoot.querySelector('[data-lnm-ui="running"]');
log('\n--- host mounted ---');
check('group host exists', !!host);
check(
	'host sits right after the panel list',
	!!host && host.parentNode === panelList.parentNode && panelList.nextSibling === host
);

const rowEls = host ? host.querySelectorAll('[class*="lnr-row"]') : [];
const titles = host
	? [...host.descendants()]
			.filter((n) => String(n.className).indexOf('lnr-name') !== -1)
			.map((n) => n.textContent)
	: [];
log('rendered rows:', rowEls.length, '· titles:', JSON.stringify(titles));

log('\n--- filtering (进行中 only) ---');
check('running session included', titles.includes('正在跑的会话'));
check('pending-interaction session included', titles.includes('等待回答的'));
check('idle session excluded', !titles.includes('空闲的会话'));
check('archived session excluded', !titles.includes('已归档但仍在跑'));
check('blank session excluded', !titles.includes('空白新会话'));
check('exactly 2 rows', rowEls.length === 2, rowEls.length);
check('pinned session sorts first', titles[0] === '等待回答的', JSON.stringify(titles));

const countEl = host
	? [...host.descendants()].find((n) => String(n.className).indexOf('lnr-count') !== -1)
	: null;
check('count badge shows 2', !!countEl && countEl.textContent === '2', countEl && countEl.textContent);

log('\n--- interaction ---');
if (rowEls.length) rowEls[0].click();
check('clicking a row opens that session', opened.length === 1, JSON.stringify(opened));

const headEl = host
	? [...host.descendants()].find((n) => String(n.className).indexOf('lnr-head') !== -1)
	: null;
check('group header exists', !!headEl);
headEl.click();
await new Promise((r) => setTimeout(r, 250));
check('collapse hides the rows', host.querySelectorAll('[class*="lnr-row"]').length === 0);
check(
	'collapse state persisted',
	JSON.parse(store.get('dsh.leftnav.running.v2')).collapsed === true
);
headEl.click();
await new Promise((r) => setTimeout(r, 250));
check('expand restores the rows', host.querySelectorAll('[class*="lnr-row"]').length === 2);

log('\n--- completed-but-unread counts too, ranked after running ---');
{
	statusMap.set('c', { running: false, completionUnread: true });
	statusStore._set(statusMap);
	await new Promise((r) => setTimeout(r, 350));
	const rowsU = host.querySelectorAll('[class*="lnr-row"]');
	const titlesU = rowsU.map((r) => r.textContent);
	check(
		'completed-unread session included',
		titlesU.some((t) => t.indexOf('空闲的会话') !== -1),
		JSON.stringify(titlesU)
	);
	const unreadRow = rowsU.find((r) => r.textContent.indexOf('空闲的会话') !== -1);
	const unreadDot = unreadRow ? unreadRow.querySelectorAll('[class*="lnr-dot"]')[0] : null;
	check(
		'unread row uses the hollow-ring state',
		!!unreadDot && unreadDot.getAttribute('data-lnr-state') === 'unread',
		unreadDot && unreadDot.getAttribute('data-lnr-state')
	);
	check('unread row shows the 未读 tag', !!unreadRow && unreadRow.textContent.indexOf('未读') !== -1);
	check(
		'unread ranks after anything still running',
		titlesU[0].indexOf('空闲的会话') === -1,
		JSON.stringify(titlesU)
	);

	// Back to a plain idle session: it must drop out again.
	statusMap.set('c', { running: false });
	statusStore._set(statusMap);
	await new Promise((r) => setTimeout(r, 350));
	check(
		'idle session drops back out',
		host.querySelectorAll('[class*="lnr-row"]').length === 2,
		host.querySelectorAll('[class*="lnr-row"]').length
	);
}

log('\n--- pin / dismiss / restore ---');
{
	const rows = () => host.querySelectorAll('[class*="lnr-row"]');
	const rowOf = (title) => rows().find((r) => r.textContent.indexOf(title) !== -1);
	const actBtn = (row, aria) =>
		row.querySelectorAll('[class*="lnr-act-btn"]').find((b) => b.getAttribute('aria-label') === aria);

	const aRow = rowOf('正在跑的会话');
	check('row exposes a pin button', !!aRow && !!actBtn(aRow, '置顶'));
	check('row exposes a dismiss button', !!aRow && !!actBtn(aRow, '从进行中移除'));

	actBtn(aRow, '置顶').click();
	await new Promise((r) => setTimeout(r, 250));
	let rc = JSON.parse(store.get('dsh.leftnav.running.v2'));
	check('pin writes the session id', rc.pinned.includes('a'), JSON.stringify(rc.pinned));
	check('pin keeps the row count', rows().length === 2, rows().length);
	check(
		'pinned row is marked',
		!!rowOf('正在跑的会话') &&
			rowOf('正在跑的会话').className.indexOf('lnr-row-pinned') !== -1,
		rowOf('正在跑的会话') && rowOf('正在跑的会话').className
	);
	check(
		'pin button flips to unpin',
		!!actBtn(rowOf('正在跑的会话'), '取消置顶')
	);

	actBtn(rowOf('正在跑的会话'), '从进行中移除').click();
	await new Promise((r) => setTimeout(r, 250));
	rc = JSON.parse(store.get('dsh.leftnav.running.v2'));
	check('dismiss stores the title', rc.dismissed['a'] === '正在跑的会话', JSON.stringify(rc.dismissed));
	check('dismissed row disappears', rows().length === 1, rows().length);
	check('dismiss does not open the session', opened.length === 1, JSON.stringify(opened));

	const gear = sidebarRoot.querySelector('[data-lnm-ui="button"]');
	gear.click();
	await new Promise((r) => setTimeout(r, 120));
	const panelForRun = sidebarRoot.querySelector('[data-lnm-ui="panel"]');
	const restoreBtn = panelForRun
		? [...panelForRun.descendants()].find((n) => n.tagName === 'BUTTON' && n.textContent === '恢复')
		: null;
	check('panel lists the dismissed session for restore', !!restoreBtn);
	restoreBtn.click();
	await new Promise((r) => setTimeout(r, 250));
	rc = JSON.parse(store.get('dsh.leftnav.running.v2'));
	check('restore clears the dismissal', rc.dismissed['a'] === undefined, JSON.stringify(rc.dismissed));
	check('restored row is back', rows().length === 2, rows().length);
	gear.click();
	await new Promise((r) => setTimeout(r, 80));
}

log('\n--- rail collapse follows the sidebar ---');
sidebarRoot.className = 'wtg9ga_root wtg9ga_collapsed';
sessionsStore._set({ ...sessionsSnap });
await new Promise((r) => setTimeout(r, 250));
check(
	'group hidden in the narrow rail',
	host.getAttribute('data-lnm-hidden') === '1',
	host.getAttribute('data-lnm-hidden')
);
sidebarRoot.className = 'wtg9ga_root';
sessionsStore._set({ ...sessionsSnap });
await new Promise((r) => setTimeout(r, 250));
check(
	'group shown again when wide',
	host.getAttribute('data-lnm-hidden') === '0',
	host.getAttribute('data-lnm-hidden')
);

log('\n--- legacy behaviour preserved ---');
const managerBtn = sidebarRoot.querySelector('[data-lnm-ui="button"]');
check('导航管理 button still mounted', !!managerBtn);
check('manager button stays visible', !!managerBtn && !managerBtn.style.getPropertyValue('display'));
check(
	'manager button ordered last',
	!!managerBtn && managerBtn.style.getPropertyValue('order') === '9999'
);

log('\n--- v2 -> v3 migration (stable keys) ---');
{
	const raw = store.get('dsh.leftnav.manager.v3');
	const cfg = raw ? JSON.parse(raw) : null;
	check('v3 config written', !!cfg && cfg.v === 3, raw);
	check('legacy v2 key removed', !store.has('dsh.leftnav.manager.v2'));
	check(
		'hidden migrated onto the stable name',
		!!cfg && cfg.hidden['通知'] === true,
		cfg && JSON.stringify(cfg.hidden)
	);
	check(
		'order migrated in the old order',
		!!cfg && cfg.order[0] === '通知' && cfg.order[1] === '设置',
		cfg && JSON.stringify(cfg.order)
	);
	check(
		'hidden row actually hidden',
		notificationEntry.style.getPropertyPriority('display') === 'important',
		notificationEntry.style.getPropertyValue('display')
	);
	check(
		'order applied via flex order',
		notificationEntry.style.getPropertyValue('order') === '0' &&
			panelEntry.style.getPropertyValue('order') === '1',
		JSON.stringify([notificationEntry.style.getPropertyValue('order'), panelEntry.style.getPropertyValue('order')])
	);
}

log('\n--- observer scoped to the rail, not <body> ---');
check(
	'observer watches the sidebar container',
	window.MutationObserver.lastTarget === parentWrap,
	String(window.MutationObserver.lastTarget && window.MutationObserver.lastTarget.className)
);

log('\n--- a decorated name no longer orphans the config ---');
{
	// The sidebar decorates names with a live unread count: "通知" -> "通知（12）".
	notificationRow.setAttribute('aria-label', '通知（12）');
	sessionsStore._set({ ...sessionsSnap });
	await new Promise((r) => setTimeout(r, 300));
	const cfg = JSON.parse(store.get('dsh.leftnav.manager.v3'));
	check(
		'key survives the count suffix',
		cfg.hidden['通知'] === true && Object.keys(cfg.hidden).length === 1,
		JSON.stringify(cfg.hidden)
	);
	check(
		'row stays hidden after the rename',
		notificationEntry.style.getPropertyPriority('display') === 'important',
		notificationEntry.style.getPropertyValue('display')
	);
}

// Regression guard for the 0.2.x sidebar markup: entries are wrapped in
// <div.panelEntry>, so collecting only direct BUTTON children found nothing and
// the settings panel read "已接管 0 项". The manager must claim the inner
// <button.panelRow>, never the wrapper, and must not swallow the unpin button.
log('\n--- current generation markup (wrapper <div.panelEntry>) ---');
{
	const wrapBtn = sidebarRoot.querySelector('[data-lnm-ui="button"]');
	// Re-open the settings panel by clicking our own gear.
	wrapBtn.click();
	await new Promise((r) => setTimeout(r, 300));
	// The panel is identified by the attribute marker, not by a class name.
	const panelEl = sidebarRoot.querySelector('[data-lnm-ui="panel"]');
	const panelText = (panelEl && panelEl.textContent) || '';
	check('settings panel opened', !!panelText);
	// "已接管 N 项" must be >= 1, and must not be 0.
	const m = /已接管\s*(\d+)\s*项/.exec(panelText);
	check('claims at least one entry', !!m && Number(m[1]) >= 1, m ? m[0] : '(no match)');
	check('does not report 0 entries', !m || Number(m[1]) !== 0, m ? m[0] : '(no match)');
	// The "更多" trigger lives inside the panel list. It must be claimed once —
	// as the trigger — and never also appear as a sortable main-list row.
	const panelFirstRow = panelEl ? panelEl.querySelectorAll('[class*="lnm-row"]')[0] : null;
	const managed = /已接管\s*(\d+)\s*项/.exec(panelText);
	check('更多 trigger not duplicated in the main list', !!managed && Number(managed[1]) === 2, managed ? managed[0] : '(no match)');
	check(
		'更多 trigger listed exactly once overall',
		(panelText.match(/更多/g) || []).length === 2,
		String((panelText.match(/更多/g) || []).length)
	);
	check('dedicated 「更多」 section still present', panelText.indexOf('区域') !== -1);

	// Drag handle: the grip is the only draggable surface, so a click on the row
	// (or on ×) can never be mistaken for a drag.
	const gripEl = panelFirstRow ? panelFirstRow.querySelectorAll('[class*="lnm-grip"]')[0] : null;
	check('row exposes a drag grip', !!gripEl);
	check(
		'grip is the draggable element',
		!!gripEl && gripEl.getAttribute('draggable') === 'true',
		gripEl && gripEl.getAttribute('draggable')
	);
	check(
		'row itself is not draggable',
		!!panelFirstRow && panelFirstRow.getAttribute('draggable') === null,
		panelFirstRow && panelFirstRow.getAttribute('draggable')
	);

	// The self-check line must prove the status table resolved, not just that
	// *something* rendered.
	check(
		'self-check reports a live session model',
		/会话模型：会话 5 个 · 进行中 2 个/.test(panelText),
		(panelText.match(/会话模型：[^·\n]*/) || ['(no diag line)'])[0]
	);
	check(
		'self-check does not report a missing status table',
		panelText.indexOf('状态表缺失') === -1,
		'self-check reports 状态表缺失'
	);
}

log("\n--- click a row name to jump ---");
{
	const panel = () => sidebarRoot.querySelector('[data-lnm-ui="panel"]');
	check('panel is open', !!panel());
	const nameEl = panel()
		? [...panel().descendants()].find((n) => n.className === 'lnm-name' && n.textContent === '设置')
		: null;
	check('name cell found', !!nameEl, panel() ? panel().textContent.slice(0, 60) : '(no panel)');
	nameEl.click();
	check(
		'clicking the name reaches the inner React button',
		jumped.includes('设置'),
		JSON.stringify(jumped)
	);
	check('panel closes after jumping', !panel());
	// Reopen for the sections that need it.
	sidebarRoot.querySelector('[data-lnm-ui="button"]').click();
	await new Promise((r) => setTimeout(r, 60));

	// Clicking the blank middle of a row must jump too — that is where people
	// actually aim, and it used to do nothing at all.
	const settingsRowCell = [...panel().descendants()].find((n) => n.className === 'lnm-row');
	check('row cell found', !!settingsRowCell);
	jumped.length = 0;
	settingsRowCell.click();
	check('blank row area also jumps', jumped.includes('设置'), JSON.stringify(jumped));
	check('panel closes after a row click', !panel());
	sidebarRoot.querySelector('[data-lnm-ui="button"]').click();
	await new Promise((r) => setTimeout(r, 60));
}

log('\n--- export / import / prune ---');
{
	const panel = () => sidebarRoot.querySelector('[data-lnm-ui="panel"]');
	const btn = (txt) => {
		const p = panel();
		return p ? [...p.descendants()].find((n) => n.tagName === 'BUTTON' && n.textContent === txt) : null;
	};
	const textarea = () => {
		const p = panel();
		return p ? [...p.descendants()].find((n) => n.className === 'lnm-io') : null;
	};

	check('panel is open from the previous section', !!panel());
	check('export button exists', !!btn('导出'));
	check('import button exists', !!btn('导入'));
	check('prune button exists', !!btn('清理失效'));

	btn('导出').click();
	await new Promise((r) => setTimeout(r, 80));
	const ta = textarea();
	check('export textarea appears', !!ta);
	let parsed = null;
	try {
		parsed = JSON.parse(ta.value);
	} catch (e) {}
	check(
		'export is valid v3 JSON',
		!!parsed && parsed.v === 3 && parsed.hidden['通知'] === true,
		ta ? String(ta.value).slice(0, 60) : '(no textarea)'
	);

	btn('收起').click();
	await new Promise((r) => setTimeout(r, 60));
	btn('导入').click();
	await new Promise((r) => setTimeout(r, 60));
	const ta2 = textarea();
	ta2.value = JSON.stringify({ v: 3, hidden: { 通知: true }, order: ['设置', '通知'] });
	btn('应用').click();
	await new Promise((r) => setTimeout(r, 150));
	const cfg = JSON.parse(store.get('dsh.leftnav.manager.v3'));
	check(
		'import applied the new order',
		cfg.order[0] === '设置' && cfg.order[1] === '通知',
		JSON.stringify(cfg.order)
	);

	// A rejected payload must leave the stored config untouched.
	btn('导入').click();
	await new Promise((r) => setTimeout(r, 60));
	textarea().value = 'not json';
	btn('应用').click();
	await new Promise((r) => setTimeout(r, 150));
	const cfg2 = JSON.parse(store.get('dsh.leftnav.manager.v3'));
	check(
		'invalid import is rejected and config untouched',
		cfg2.order[0] === '设置' && cfg2.hidden['通知'] === true,
		JSON.stringify(cfg2.order)
	);

	// Orphan keys must be pruned, live ones must stay.
	const seeded = JSON.parse(store.get('dsh.leftnav.manager.v3'));
	seeded.hidden['不存在的条目'] = true;
	store.set('dsh.leftnav.manager.v3', JSON.stringify(seeded));
	btn('收起').click();
	await new Promise((r) => setTimeout(r, 60));
	btn('清理失效').click();
	await new Promise((r) => setTimeout(r, 150));
	const cfg3 = JSON.parse(store.get('dsh.leftnav.manager.v3'));
	check('prune drops orphan keys', cfg3.hidden['不存在的条目'] === undefined, JSON.stringify(cfg3.hidden));
	check('prune keeps live keys', cfg3.hidden['通知'] === true, JSON.stringify(cfg3.hidden));
}

log('\n--- reorder writes the same order drag would ---');
{
	const p = sidebarRoot.querySelector('[data-lnm-ui="panel"]');
	check('panel still open for reorder', !!p);
	const downs = p
		? [...p.descendants()].filter((n) => n.tagName === 'BUTTON' && n.textContent === '↓')
		: [];
	check('move-down buttons exist', downs.length >= 2, downs.length);
	const before = JSON.parse(store.get('dsh.leftnav.manager.v3')).order;
	downs[0].click();
	await new Promise((r) => setTimeout(r, 250));
	const after = JSON.parse(store.get('dsh.leftnav.manager.v3')).order;
	check(
		'move-down swapped the first two entries',
		after[0] === before[1] && after[1] === before[0],
		JSON.stringify({ before, after })
	);
}

log("\n--- empty rail (no manageable rows) ---");
// Remove the whole wrapper (current markup deletes the entry, not the button).
for (const e of [panelEntry, notificationEntry]) {
	if (e.parentNode) e.parentNode.removeChild(e);
}
// pretend DSH markup changed: no panel rows at all
await new Promise((r) => setTimeout(r, 250));
const hostAfter = sidebarRoot.querySelector('[data-lnm-ui="running"]');
check("group survives when no panel rows exist", !!hostAfter);
check("rows still render", hostAfter && hostAfter.querySelectorAll('[class*="lnr-row"]').length === 2);

// The regression that produced "暂无进行中的会话" while a session was clearly
// running: the status table moved to its own `uiSession.sessionStatus` service,
// the old property lookup threw, `api` was nulled, and the group went empty with
// no error. Degraded mode must still list running sessions from the rows' own
// `running` flag.
log('\n--- degraded mode: status table unavailable ---');
{
	const degradedScope = {
		get(name) {
			if (name === 'sessions') return { list: sessionsStore };
			if (name === 'workspaces') return { list: wsStore };
			if (name === 'uiSession') {
				return { pendingInteractions: { getSnapshot: () => new Map([['b', { kind: 'question' }]]), subscribe: () => () => {} } };
			}
			if (name === 'uiSession.sessionStatus') throw new Error('no such service');
			if (name === 'uiWorkspace') return { openSession: (id) => opened.push(id) };
			throw new Error('unexpected ' + name);
		},
		effect(fn) {
			return fn();
		}
	};
	const ctx2 = {
		inject(names, cb) {
			cb(degradedScope);
		},
		effect(fn) {
			return fn();
		}
	};
	mod.apply(ctx2);
	await new Promise((r) => setTimeout(r, 400));
	const host2 = sidebarRoot.querySelector('[data-lnm-ui="running"]');
	const rows2 = host2 ? host2.querySelectorAll('[class*="lnr-row"]') : [];
	check('running sessions still listed without the status table', rows2.length >= 2, rows2.length);
}

log("\n=== " + pass + ' passed, ' + fail + ' failed ===');
process.exit(fail === 0 ? 0 : 1);
