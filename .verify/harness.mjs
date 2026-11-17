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
		(this._listeners.click || []).forEach((f) =>
			f({ preventDefault() {}, stopPropagation() {} })
		);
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
const panelEntry = new El('div');
panelEntry.className = 'wtg9ga_panelEntry wtg9ga_panelEntryWide';
const panelRow = new El('button');
panelRow.className = 'wtg9ga_panelRow';
panelEntry.appendChild(panelRow);
const unpinBtn = new El('button');
unpinBtn.className = 'wtg9ga_panelUnpin';
panelEntry.appendChild(unpinBtn);
panelList.appendChild(panelEntry);
parentWrap.appendChild(panelList);
sidebarRoot.appendChild(parentWrap);

const head = new El('head');
globalThis.window = {
	localStorage: {
		getItem: (k) => (store.has(k) ? store.get(k) : null),
		setItem: (k, v) => store.set(k, String(v))
	},
	getComputedStyle: () => ({ display: 'flex' }),
	setTimeout: (f) => setTimeout(f, 0),
	requestAnimationFrame: (f) => setTimeout(f, 0),
	clearTimeout: (t) => clearTimeout(t),
	MutationObserver: class {
		observe() {}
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
		if (name === 'uiSession') return { sessionStatus: statusStore };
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
	JSON.parse(store.get('dsh.leftnav.running.v1')).collapsed === true
);
headEl.click();
await new Promise((r) => setTimeout(r, 250));
check('expand restores the rows', host.querySelectorAll('[class*="lnr-row"]').length === 2);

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
}

log("\n--- empty rail (no manageable rows) ---");
// Remove the whole wrapper (current markup deletes the entry, not the button).
if (panelEntry.parentNode) panelEntry.parentNode.removeChild(panelEntry);
// pretend DSH markup changed: no panel rows at all
await new Promise((r) => setTimeout(r, 250));
const hostAfter = sidebarRoot.querySelector('[data-lnm-ui="running"]');
check("group survives when no panel rows exist", !!hostAfter);
check("rows still render", hostAfter && hostAfter.querySelectorAll('[class*="lnr-row"]').length === 2);
log("\n=== " + pass + ' passed, ' + fail + ' failed ===');
process.exit(fail === 0 ? 0 : 1);
