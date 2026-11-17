/**
 * dsh-leftnav-manager — browser half.
 *
 * Adds a "导航管理" button at the bottom of the DSH left sidebar's panel list.
 * Clicking it opens a small panel where each navigation entry can be shown,
 * hidden, or moved up/down. Everything is persisted in localStorage.
 *
 * Design rules (deliberate):
 *  - DOM only. Never touches React internals, never calls into the sidebar
 *    package's slot/layout services, so an upstream DSH refactor cannot leave
 *    this plugin holding a stale reference.
 *  - Every DOM lookup is a *substring* match on the tail of the hashed CSS
 *    module class (`_panelRow`, `_panelGlyph`, `_moreAnchor`, `_moreMenu`).
 *  - The manager button itself is NEVER part of the managed list and is
 *    force-shown on every apply, so hiding entries can never lock the user out.
 *  - Three surfaces are managed:
 *      1. panel list rows        (every <button> inside `_panelList`)
 *      2. the "更多" trigger      (`_moreAnchor`, with an aria-label fallback)
 *      3. items inside the "更多" popup (`_moreMenu` buttons)
 *    The popup only exists while open, so discovered menu keys are remembered
 *    in localStorage and stay manageable from the panel afterwards.
 *  - Everything runs inside try/catch. The worst case after an upstream change
 *    is that the button does not appear — never a broken sidebar.
 *  - A MutationObserver re-applies the saved state when React re-renders.
 */
window.__ModuleLoader__.load({
	id: "dsh-leftnav-manager",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;

		var KEY = "dsh.leftnav.manager.v2"; // { hidden: {key:true}, order: [panelKey...] }
		var KNOWN_KEY = "dsh.leftnav.manager.menu"; // { "menu:label|n": "label" }
		var UI = "data-lnm-ui";
		var MARK = "data-lnm-mark";

		function warn() {
			try {
				console.warn.apply(console, ["[leftnav-manager]"].concat(Array.prototype.slice.call(arguments)));
			} catch (e) {}
		}

		// ---------------------------------------------------------------- config

		function readConfig() {
			try {
				var raw = window.localStorage.getItem(KEY);
				var c = raw ? JSON.parse(raw) : null;
				if (!c || typeof c !== "object") return { hidden: {}, order: [] };
				var hidden = c.hidden && typeof c.hidden === "object" ? c.hidden : {};
				var order = Array.isArray(c.order)
					? c.order.filter(function (x) {
							return typeof x === "string";
					  })
					: [];
				return { hidden: hidden, order: order };
			} catch (e) {
				warn("readConfig failed", e);
				return { hidden: {}, order: [] };
			}
		}

		function writeConfig(cfg) {
			try {
				window.localStorage.setItem(KEY, JSON.stringify(cfg));
			} catch (e) {
				warn("writeConfig failed", e);
			}
		}

		function readKnown() {
			try {
				var raw = window.localStorage.getItem(KNOWN_KEY);
				var o = raw ? JSON.parse(raw) : null;
				return o && typeof o === "object" ? o : {};
			} catch (e) {
				return {};
			}
		}

		function writeKnown(o) {
			try {
				window.localStorage.setItem(KNOWN_KEY, JSON.stringify(o));
			} catch (e) {}
		}

		// ------------------------------------------------------------- DOM model

		function isOurNode(el) {
			return !!(el && el.getAttribute && el.getAttribute(UI) !== null);
		}

		function classOf(el) {
			if (!el) return "";
			var c = el.className;
			if (typeof c === "string") return c;
			if (c && typeof c.baseVal === "string") return c.baseVal;
			return "";
		}

		function findPanelList() {
			// Anchor on the container first: it is the stable part (`._panelList` is
			// a <nav>), and asking for it directly survives markup changes inside it.
			// The old loop required a BUTTON carrying `_panelRow` to exist before it
			// would even look for the list, which coupled container discovery to the
			// entry markup — the 0.2.x wrapper <div.panelEntry> broke that coupling.
			var navs = document.querySelectorAll('[class*="_panelList"]');
			for (var n = 0; n < navs.length; n++) {
				var nav = navs[n];
				if (isOurNode(nav)) continue;
				// Ignore a list that contains nothing entry-shaped (e.g. a stale node).
				if (nav.querySelector('[class*="_panelRow"], [class*="_panelEntry"], button')) return nav;
			}
			// Fallback: locate the list through any entry-shaped node. Query the
			// specific marker classes only — a blanket `[class*]` walk would touch
			// every element on the page and stall the MutationObserver pass.
			var markers = ['[class*="_panelRow"]', '[class*="_panelGlyph"]', '[class*="_panelTitle"]'];
			for (var m = 0; m < markers.length; m++) {
				var nodes = document.querySelectorAll(markers[m]);
				for (var i = 0; i < nodes.length; i++) {
					if (isOurNode(nodes[i])) continue;
					var list = nodes[i].closest('[class*="_panelList"]');
					if (list) return list;
				}
			}
			return null;
		}

		/** Every manageable row in the nav rail. Wide on purpose: some plugins
		 *  mount their entry NEXT to the panel list (not inside it) or render a
		 *  non-<button> node, which is why one "技能中心" stayed invisible to the
		 *  manager while the other could be hidden. */
		function panelRows(list) {
			var out = [];
			if (!list) return out;

			function push(el) {
				if (!el || el.nodeType !== 1) return;
				if (isOurNode(el)) return;
				if (out.indexOf(el) !== -1) return;
				out.push(el);
			}

			// 1) direct children of the list: buttons, or anything row-shaped
			//
			// The 0.2.x sidebar wraps each entry in a plain <div.panelEntry> and puts
			// the real <button.panelRow> one level deeper (the wrapper also carries
			// the unpin button). This loop used to accept only BUTTON / `_panelRow`
			// children, so every entry was a <div> that matched neither test and the
			// manager reported "已接管 0 项" while still finding the container.
			// Accept any child element whose class or descendants look like an entry,
			// and make sure `push` receives the CLICKABLE node, not the wrapper.
			for (var i = 0; i < list.children.length; i++) {
				var el = list.children[i];
				var elCls = classOf(el);
				var looksLikeRow =
					el.tagName === "BUTTON" ||
					/_panelRow|_panelEntry/i.test(elCls) ||
					!!(el.querySelector && el.querySelector('[class*="_panelRow"], [class*="_panelGlyph"], [class*="_panelTitle"]'));
				if (!looksLikeRow) continue;
				// Push the element that is a DIRECT CHILD of the grid container.
				// `order` and `display:none` only take effect on a grid/flex container's
				// direct children, so acting on an inner <button> while the wrapper
				// <div.panelEntry> stays put makes sorting a no-op and hiding leaves an
				// empty row behind. push(el) keeps the behavioural contract; labelOf()
				// reaches inside for the human-readable name.
				push(el);
			}

			// 2) siblings of the list that still look like nav entries
			var scope = list.parentElement;
			if (scope && scope.querySelectorAll) {
				var cands = scope.querySelectorAll("button, [role='button'], a[href]");
				for (var j = 0; j < cands.length; j++) {
					var node = cands[j];
					if (list.contains(node)) continue;
					var cls = classOf(node);
					if (/_newSession|_workspace|_session|_footer|_settingsArea|_regionArea/i.test(cls)) continue;
					var shaped = cls.indexOf("_panelRow") !== -1 ||
						(node.querySelector && node.querySelector('[class*="_panelGlyph"], [class*="_panelTitle"]'));
					if (shaped) push(node);
				}
			}

			return out;
		}

		function findMoreAnchor() {
			var nodes = document.querySelectorAll('[class*="_moreAnchor"]');
			for (var i = 0; i < nodes.length; i++) {
				var el = nodes[i];
				if (isOurNode(el)) continue;
				if (el.tagName === "BUTTON") return el;
				var inner = el.querySelector && el.querySelector("button");
				if (inner) return inner;
				var up = el.closest && el.closest("button");
				if (up) return up;
			}
			// fallback: a button whose accessible name is "更多"/"More"
			var btns = document.querySelectorAll("button");
			for (var j = 0; j < btns.length; j++) {
				if (isOurNode(btns[j])) continue;
				var aria = btns[j].getAttribute("aria-label") || "";
				var txt = (btns[j].textContent || "").trim();
				if (/^(更多|More)$/i.test(aria) || /^(更多|More)$/i.test(txt)) return btns[j];
			}
			return null;
		}

		function findMoreMenu() {
			var nodes = document.querySelectorAll('[class*="_moreMenu"]');
			for (var i = 0; i < nodes.length; i++) {
				if (isOurNode(nodes[i])) continue;
				if (nodes[i].querySelectorAll("button").length) return nodes[i];
			}
			return null;
		}

		function labelOf(el) {
			if (!el) return "未命名";
			var aria = el.getAttribute && el.getAttribute("aria-label");
			if (aria && aria.trim()) return aria.trim();
			// The manager may hold a wrapper <div.panelEntry> (so `order`/`display`
			// stay effective) whose human-readable name lives on the inner
			// <button.panelRow aria-label>. Look there before falling back to text,
			// otherwise a collapsed rail (no visible panelTitle) labels every row
			// with the same glyph text.
			var innerBtn = el.querySelector && el.querySelector('button[aria-label]');
			if (innerBtn) {
				var innerAria = innerBtn.getAttribute("aria-label");
				if (innerAria && innerAria.trim()) return innerAria.trim();
			}
			var title = el.querySelector && el.querySelector('[class*="_panelTitle"]');
			if (title && title.textContent && title.textContent.trim()) return title.textContent.trim();
			var text = (el.textContent || "").trim();
			return text || "未命名";
		}

		/**
		 * Collect every manageable element in document order.
		 * Keys: panel = `label|n` (legacy-compatible), more = `more`,
		 * menu = `menu:label|n`. Duplicate labels get an increasing n.
		 * Also records unseen menu keys so they remain manageable once the
		 * popup has been closed again.
		 */
		function collectTargets() {
			var out = [];
			var list = findPanelList();
			var rows = panelRows(list);
			var panelEls = [];

			rows.forEach(function (el) {
				panelEls.push(el);
				out.push({ el: el, kind: "panel" });
			});

			var more = findMoreAnchor();
			if (more && panelEls.indexOf(more) === -1) {
				out.push({ el: more, kind: "more", forceLabel: "更多" });
			}

			var menu = findMoreMenu();
			if (menu) {
				var btns = menu.querySelectorAll("button");
				for (var i = 0; i < btns.length; i++) {
					if (isOurNode(btns[i])) continue;
					out.push({ el: btns[i], kind: "menu" });
				}
			}

			// assign keys (panel keeps the legacy `label|n` shape)
			var counts = Object.create(null);
			out.forEach(function (t) {
				t.label = t.forceLabel || labelOf(t.el);
				if (t.kind === "more") {
					t.key = "more";
					return;
				}
				var n = counts[t.label] || 0;
				counts[t.label] = n + 1;
				t.key = t.kind === "menu" ? "menu:" + t.label + "|" + n : t.label + "|" + n;
			});

			// remember menu keys for later renders
			var menuTargets = out.filter(function (t) {
				return t.kind === "menu";
			});
			if (menuTargets.length) {
				var known = readKnown();
				var changed = false;
				menuTargets.forEach(function (t) {
					if (known[t.key] !== t.label) {
						known[t.key] = t.label;
						changed = true;
					}
				});
				if (changed) writeKnown(known);
			}

			return out;
		}

		function labelFromKey(key) {
			if (key === "more") return "更多";
			var k = key.indexOf("menu:") === 0 ? key.slice(5) : key;
			var i = k.lastIndexOf("|");
			return i === -1 ? k : k.slice(0, i);
		}

		/** Saved order first (filtered to existing keys), then the rest in their current order. */
		function resolveOrder(savedOrder, keys) {
			var out = [];
			var inKeys = Object.create(null);
			keys.forEach(function (k) {
				inKeys[k] = true;
			});
			savedOrder.forEach(function (k) {
				if (inKeys[k] && out.indexOf(k) === -1) out.push(k);
			});
			keys.forEach(function (k) {
				if (out.indexOf(k) === -1) out.push(k);
			});
			return out;
		}

		// ----------------------------------------------------------------- apply

		var applying = false;

		function applyAll() {
			var list = findPanelList();
			if (!list) return;

			var cfg = readConfig();
			var targets = collectTargets();
			// No manageable rows is normal (an empty rail, or a DSH build whose
			// markup changed under us). The 进行中 group does not depend on them,
			// so keep it alive instead of bailing out of the whole pass.
			if (!targets.length) {
				refreshRunning();
				return;
			}

			applying = true;
			try {
				// 1) visibility for every managed surface.
				//    `!important` on purpose: a plain inline style gets wiped as
				//    soon as React re-renders that row, which is exactly why one
				//    entry kept coming back after being hidden. The observer below
				//    re-applies regardless.
				targets.forEach(function (t) {
					var want = cfg.hidden[t.key] === true;
					if (want) {
						if (t.el.style.getPropertyPriority("display") !== "important") {
							t.el.style.setProperty("display", "none", "important");
						}
					} else if (t.el.style.getPropertyValue("display")) {
						t.el.style.removeProperty("display");
					}
				});

				// 2) order — via CSS flex `order`, never by moving DOM nodes.
				//    The panel list is `display:flex;flex-direction:column` (verified
				//    in the sidebar stylesheet), so `order` re-sorts it visually while
				//    React keeps owning the child order it rendered.
				var panelTargets = targets.filter(function (t) {
					return t.kind === "panel";
				});
				var keys = panelTargets.map(function (t) {
					return t.key;
				});
				var desired = resolveOrder(cfg.order, keys);
				var byKey = Object.create(null);
				panelTargets.forEach(function (t) {
					byKey[t.key] = t.el;
				});
				desired.forEach(function (k, d) {
					var el = byKey[k];
					if (!el) return;
					var wantOrder = String(d);
					if (
						el.style.getPropertyValue("order") !== wantOrder ||
						el.style.getPropertyPriority("order") !== "important"
					) {
						el.style.setProperty("order", wantOrder, "important");
					}
				});

				// 3) our own button — recreated if React dropped it, and ALWAYS visible
				ensureManagerButton(list, panelRows(list));

				// 4) the "进行中" group, mounted between the panel list and the
				//    workspace browser. Rebuilt from the host model on every pass.
				refreshRunning();
			} catch (e) {
				warn("applyAll failed", e);
			} finally {
				window.setTimeout(function () {
					applying = false;
				}, 0);
			}
		}

		var applyQueued = false;
		var applyTimer = 0;

		function queueApply() {
			if (applyQueued) return;
			applyQueued = true;
			applyTimer = window.setTimeout(function () {
				applyQueued = false;
				try {
					applyAll();
				} catch (e) {
					warn("queueApply failed", e);
				}
			}, 60);
		}

		// --------------------------------------------------------- running group

		var RUN_KEY = "dsh.leftnav.running.v1";

		function readRunConfig() {
			try {
				var raw = window.localStorage.getItem(RUN_KEY);
				var o = raw ? JSON.parse(raw) : null;
				return { collapsed: !!(o && o.collapsed === true) };
			} catch (e) {
				return { collapsed: false };
			}
		}

		function writeRunConfig(cfg) {
			try {
				window.localStorage.setItem(
					RUN_KEY,
					JSON.stringify({ collapsed: cfg.collapsed === true })
				);
			} catch (e) {
				warn("writeRunConfig failed", e);
			}
		}

		/**
		 * Host services, resolved through an optional injection. Empty until those
		 * services exist — the navigation manager keeps working either way.
		 * Deliberately read-only: this group never mutates session state.
		 */
		var api = null;
		var apiStops = [];

		function titleOfSession(s) {
			var t = s && typeof s.title === "string" ? s.title.trim() : "";
			return t || "未命名会话";
		}

		function runningChildCount(list, parentId, statuses) {
			var proj = list.projectionsBySession ? list.projectionsBySession[parentId] : null;
			var catalog = proj && proj.values ? proj.values.subagentCatalog : null;
			if (!catalog || !catalog.length) return 0;
			var n = 0;
			for (var i = 0; i < catalog.length; i++) {
				var child = catalog[i];
				var st = statuses && statuses.get ? statuses.get(child.id) : null;
				var row = list.byId ? list.byId[child.id] : null;
				if ((st && st.running === true) || (row && row.running === true)) n += 1;
			}
			return n;
		}

		/**
		 * Build the group from the host's own session model rather than the DOM, so
		 * Sessions inside a collapsed workspace are still listed here. A row counts
		 * while it is running, has a running subagent, or waits for the user.
		 */
		function computeRunningItems() {
			if (!api) return [];
			try {
				var list = api.sessions.getSnapshot() || {};
				var statuses = api.status ? api.status.getSnapshot() : null;
				var ws = api.workspaces ? api.workspaces.getSnapshot() : null;

				var archived = Object.create(null);
				var archivedIds = ws && Array.isArray(ws.archivedSessionIds) ? ws.archivedSessionIds : [];
				for (var a = 0; a < archivedIds.length; a++) archived[archivedIds[a]] = true;

				var ids = Array.isArray(list.ids) ? list.ids : [];
				var out = [];
				for (var i = 0; i < ids.length; i++) {
					var id = ids[i];
					var s = list.byId ? list.byId[id] : null;
					if (!s || s.blank === true || archived[id] === true) continue;

					var st = statuses && statuses.get ? statuses.get(id) : null;
					var running = (st && st.running === true) || s.running === true;
					var kids = runningChildCount(list, id, statuses);
					var pending = st && st.pendingInteraction ? st.pendingInteraction.kind : void 0;
					// "进行中" literally: still working, a child still working, or blocked
					// waiting on this user. A finished-but-unread Session is done, so it
					// stays out of this group and remains under its own workspace.
					if (!running && kids === 0 && !pending) continue;

					out.push({
						id: id,
						title: titleOfSession(s),
						running: running || kids > 0,
						kids: kids,
						pending: pending,
						updatedAt: typeof s.updatedAt === "number" ? s.updatedAt : 0
					});
				}
				out.sort(function (x, y) {
					return y.updatedAt - x.updatedAt;
				});
				return out;
			} catch (e) {
				warn("computeRunningItems failed", e);
				return [];
			}
		}

		var RUN_CSS = [
			// The sidebar scroll area is a CSS Grid:
			//   grid-template-rows: 8px / max-content(panelList) / 2px(spacer) / max-content(regionArea)
			//   .panelList  -> grid-area 2/2
			//   .regionArea -> grid-area 4/2
			//
			// Our host is inserted after the panel list, so it needs an explicit row.
			// Row 3 is the only free one — but it is a 2px spacer, and grid items
			// stretch by default, so naively pinning `grid-area:3/2` collapses the
			// whole group to 2px (that is what hid the session list on 2026-11-17).
			//
			// Fix: let row 3 size to its content. The 2px visual gap is preserved with
			// the host's own margin below, so the sidebar rhythm is unchanged.
			'[class*="_scrollArea"]{grid-template-rows:8px max-content max-content max-content;}',
			// Host: a column stack, same rhythm as the nav list it sits under.
			'[data-lnm-ui="running"]{grid-area:3/2;min-width:0;flex:none;display:flex;flex-direction:column;margin:2px 0 8px;}',
			'[data-lnm-ui="running"][data-lnm-hidden="1"]{display:none !important;}',
			// Head: mirrors the native `.panelRow` metrics (min-height 32px, the same
			// inline padding and transparent border-inline, radius-md), so the group
			// heading lines up with the nav rows above it instead of looking bolted on.
			'[data-lnm-ui="running"] .lnr-head{display:flex;align-items:center;gap:var(--dsh-sidebar-label-gap,6px);min-height:32px;',
			"padding:5px calc(var(--dsh-sidebar-row-padding,12px) - var(--dsh-sidebar-paint-inset,3px));",
			"margin:0;border:none;border-inline:var(--dsh-sidebar-paint-inset,3px) solid transparent;background:none;cursor:pointer;width:100%;box-sizing:border-box;",
			"border-radius:var(--dsw-radius-md,8px);color:var(--dsw-alias-label-secondary,#8a8f95);",
			"font:inherit;line-height:22px;text-align:left;}",
			'[data-lnm-ui="running"] .lnr-head:hover{background-color:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));}',
			'[data-lnm-ui="running"] .lnr-arrow{flex:none;width:10px;color:var(--dsw-alias-label-caption,#9aa0a6);',
			"display:inline-flex;justify-content:center;transition:transform .15s var(--ds-ease-in-out,ease);}",
			'[data-lnm-ui="running"] .lnr-head[aria-expanded="true"] .lnr-arrow{transform:rotate(90deg);}',
			'[data-lnm-ui="running"] .lnr-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
			'[data-lnm-ui="running"] .lnr-count{flex:none;font-size:12px;opacity:.7;}',
			'[data-lnm-ui="running"] .lnr-list{display:flex;flex-direction:column;gap:1px;}',
			// Session rows: same box as a native panel row, one notch quieter.
			'[data-lnm-ui="running"] .lnr-row{display:flex;align-items:center;gap:var(--dsh-sidebar-label-gap,6px);',
			"min-height:32px;padding:5px calc(var(--dsh-sidebar-row-padding,12px) - var(--dsh-sidebar-paint-inset,3px));",
			"box-sizing:border-box;border:none;border-inline:var(--dsh-sidebar-paint-inset,3px) solid transparent;",
			"border-radius:var(--dsw-radius-md,8px);background:none;cursor:pointer;",
			"color:var(--dsw-alias-label-primary,inherit);font:inherit;line-height:22px;text-align:left;width:100%;}",
			'[data-lnm-ui="running"] .lnr-row:hover{background-color:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));}',
			'[data-lnm-ui="running"] .lnr-dot{flex:none;width:8px;height:8px;border-radius:50%;margin:0 4px;',
			"background:var(--dsw-alias-state-business-primary,#4d6bfe);}",
			'[data-lnm-ui="running"] .lnr-dot[data-lnr-state="warning"]{background:#e8a33d;}',
			'[data-lnm-ui="running"] .lnr-dot[data-lnr-state="done"]{background:var(--dsw-alias-state-business-primary,#4d6bfe);opacity:.55;}',
			'[data-lnm-ui="running"] .lnr-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
			'[data-lnm-ui="running"] .lnr-tag{flex:none;font-size:10px;line-height:14px;padding:0 4px;border-radius:4px;',
			"border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.3));opacity:.85;}",
			// Empty state: align its text with the rows above (same inline padding).
			'[data-lnm-ui="running"] .lnr-empty{color:var(--dsw-alias-label-caption,#9aa0a6);',
			"padding:5px calc(var(--dsh-sidebar-row-padding,12px) - var(--dsh-sidebar-paint-inset,3px));", 
			"line-height:22px;}"
		].join("");

		function pendingTag(kind) {
			switch (kind) {
				case "approval":
					return "待审批";
				case "plan-review":
					return "计划待审";
				case "question":
					return "待回答";
				default:
					return "";
			}
		}

		function dotState(item) {
			if (item.pending) return "warning";
			if (item.running) return "ongoing";
			return "done";
		}

		function openSession(sessionId) {
			try {
				if (api && api.open) {
					api.open(sessionId);
					return;
				}
			} catch (e) {
				warn("openSession failed", e);
			}
		}

		function ensureRunningCss() {
			if (document.getElementById("dsh-leftnav-running-css")) return;
			var style = document.createElement("style");
			style.id = "dsh-leftnav-running-css";
			style.textContent = RUN_CSS;
			document.head.appendChild(style);
		}

		/**
		 * Mounted right after the panel list, i.e. between "导航管理" and the
		 * workspace browser. React never renders this node, so a session re-render
		 * cannot drop it; the observer re-attaches it if the list is rebuilt.
		 */
		function ensureRunningHost(list) {
			var host = document.querySelector('[data-lnm-ui="running"]');
			if (host && host.parentNode === list.parentElement) return host;
			if (host && host.parentNode) {
				try {
					host.parentNode.removeChild(host);
				} catch (e) {}
			}
			host = document.createElement("div");
			host.setAttribute("data-lnm-ui", "running");
			if (list.nextSibling) list.parentElement.insertBefore(host, list.nextSibling);
			else list.parentElement.appendChild(host);
			return host;
		}

		function renderRunning(host, items, cfg) {
			host.textContent = "";

			var head = document.createElement("button");
			head.type = "button";
			head.className = "lnr-head";
			head.setAttribute("aria-expanded", cfg.collapsed ? "false" : "true");
			head.title = cfg.collapsed ? "展开进行中的会话" : "收起进行中的会话";

			var arrow = document.createElement("span");
			arrow.className = "lnr-arrow";
			arrow.textContent = "▸";
			arrow.setAttribute("aria-hidden", "true");
			head.appendChild(arrow);

			var title = document.createElement("span");
			title.className = "lnr-title";
			title.textContent = "进行中";
			head.appendChild(title);

			if (items.length) {
				var count = document.createElement("span");
				count.className = "lnr-count";
				count.textContent = String(items.length);
				head.appendChild(count);
			}

			head.addEventListener("click", function (ev) {
				try {
					ev.preventDefault();
					ev.stopPropagation();
					var next = readRunConfig();
					next.collapsed = !next.collapsed;
					writeRunConfig(next);
					// Force the next pass to rebuild, then let the shared path run so
					// the rail-collapse state stays correct.
					lastRunSignature = null;
					refreshRunning();
				} catch (e) {
					warn("toggle running group failed", e);
				}
			});
			host.appendChild(head);

			if (cfg.collapsed) return;

			var list = document.createElement("div");
			list.className = "lnr-list";
			if (!items.length) {
				var empty = document.createElement("div");
				empty.className = "lnr-empty";
				empty.textContent = "暂无进行中的会话";
				list.appendChild(empty);
				host.appendChild(list);
				return;
			}

			items.forEach(function (item) {
				var row = document.createElement("button");
				row.type = "button";
				row.className = "lnr-row";
				row.title = item.title + "（点击打开）";

				var dot = document.createElement("span");
				dot.className = "lnr-dot";
				dot.setAttribute("data-lnr-state", dotState(item));
				row.appendChild(dot);

				var name = document.createElement("span");
				name.className = "lnr-name";
				name.textContent = item.title;
				row.appendChild(name);

				var tag = pendingTag(item.pending);
				if (!tag && item.kids > 0) tag = item.kids + " 个子代理";
				if (tag) {
					var tagEl = document.createElement("span");
					tagEl.className = "lnr-tag";
					tagEl.textContent = tag;
					row.appendChild(tagEl);
				}

				row.addEventListener("click", function (ev) {
					try {
						ev.preventDefault();
						ev.stopPropagation();
						openSession(item.id);
					} catch (e) {
						warn("running row click failed", e);
					}
				});
				list.appendChild(row);
			});
			host.appendChild(list);
		}

		var runRendering = false;
		var lastRunSignature = null;

		function runSignature(items, collapsed, hidden) {
			return (
				(collapsed ? "c" : "e") +
				(hidden ? "h" : "v") +
				"|" +
				items
					.map(function (it) {
						return (
							it.id + ":" + it.title + ":" + (it.running ? 1 : 0) + ":" + it.kids + ":" +
							(it.pending || "")
						);
					})
					.join("~")
			);
		}

		/**
		 * The narrow rail keeps the panel list on screen (it becomes an icon column)
		 * but its rows lose their text. Read the root's collapsed flag rather than
		 * the list's own display, or the group would survive in the rail and sit
		 * next to icon-only rows with nothing to align to.
		 */
		function railCollapsed(list) {
			try {
				var root = list.closest('[class*="_root"]') || list.parentElement;
				if (root && /(^|\s)\S*_collapsed(\s|$)/.test(classOf(root))) return true;
				if (root && root.getAttribute("data-sidebar-collapsed") === "true") return true;
				if (window.getComputedStyle(list).display === "none") return true;
			} catch (e) {}
			return false;
		}

		function refreshRunning() {
			if (runRendering) return;
			var list = findPanelList();
			if (!list || !list.parentElement) return;
			runRendering = true;
			try {
				ensureRunningCss();
				var host = ensureRunningHost(list);
				var hidden = railCollapsed(list);
				host.setAttribute("data-lnm-hidden", hidden ? "1" : "0");

				var cfg = readRunConfig();
				var items = computeRunningItems();
				// Rebuilding the subtree on every observer tick would feed the
				// MutationObserver its own changes; skip when nothing changed.
				var sig = runSignature(items, cfg.collapsed, hidden);
				if (sig === lastRunSignature && host.childNodes.length > 0) return;
				lastRunSignature = sig;
				renderRunning(host, items, cfg);
			} catch (e) {
				warn("refreshRunning failed", e);
			} finally {
				runRendering = false;
			}
		}

		/**
		 * Resolve the host's session model once, then keep the group live off the
		 * same stores the sidebar's own rows use.
		 */
		function startServices(ctx, stops) {
			try {
				if (!ctx || typeof ctx.inject !== "function") return;
				ctx.inject(["sessions", "workspaces", "uiSession", "uiWorkspace"], function (scope) {
					try {
						api = {
							sessions: scope.get("sessions").list,
							workspaces: scope.get("workspaces").list,
							status: scope.get("uiSession").sessionStatus,
							open: function (sessionId) {
								scope.get("uiWorkspace").openSession(sessionId);
							}
						};
						var onChange = function () {
							queueApply();
						};
						scope.effect(function () {
							var off = [];
							off.push(api.sessions.subscribe(onChange));
							off.push(api.workspaces.subscribe(onChange));
							off.push(api.status.subscribe(onChange));
							return function () {
								off.forEach(function (fn) {
									try {
										fn();
									} catch (e) {}
								});
							};
						});
						queueApply();
					} catch (e) {
						warn("running services failed", e);
						api = null;
					}
				});
			} catch (e) {
				warn("ctx.inject unavailable", e);
			}
			void stops;
		}

		// ---------------------------------------------------------- manage button

		var GEAR_SVG =
			'<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
			'<circle cx="12" cy="12" r="3"></circle>' +
			'<path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path>' +
			"</svg>";

		/**
		 * Create (or repair) the manager button.
		 * It is deliberately excluded from collectTargets, and its visibility is
		 * forced on every apply so no saved config can ever hide it.
		 */
		function ensureManagerButton(list, rows) {
			var sample = rows[0] || null;
			// `rows` holds the element that is a direct child of the list. In the
			// current sidebar that is the wrapper <div.panelEntry>, whose class
			// carries CONTAINER styling (positioning, unpin slot). Borrowing it made
			// the gear render as a bordered full-width bar. The visual language we
			// want belongs to the inner <button.panelRow>, so use that as the sample.
			var styleSource = sample;
			if (sample && sample.tagName !== "BUTTON" && sample.querySelector) {
				var innerRow = sample.querySelector('button[class*="_panelRow"]') || sample.querySelector("button");
				if (innerRow) styleSource = innerRow;
			}
			var rowClass = classOf(styleSource);
			var titleEl = styleSource ? styleSource.querySelector('[class*="_panelTitle"]') : null;
			var titleClass = classOf(titleEl);
			var glyphEl = styleSource ? styleSource.querySelector('[class*="_panelGlyph"]') : null;
			var glyphClass = classOf(glyphEl);

			var btn = document.querySelector("[" + UI + '="button"]');
			if (btn && btn.parentNode !== list) {
				try {
					if (btn.parentNode) btn.parentNode.removeChild(btn);
				} catch (e) {}
				btn = null;
			}

			if (!btn) {
				btn = document.createElement("button");
				btn.type = "button";
				btn.setAttribute(UI, "button");
				if (rowClass) btn.className = rowClass;
				btn.setAttribute("aria-label", "导航管理");
				btn.title = "导航管理";

				var glyph = document.createElement("span");
				if (glyphClass) glyph.className = glyphClass;
				glyph.setAttribute("aria-hidden", "true");
				glyph.innerHTML = GEAR_SVG;
				btn.appendChild(glyph);

				if (titleClass) {
					var label = document.createElement("span");
					label.className = titleClass;
					label.textContent = "导航管理";
					btn.appendChild(label);
				}

				btn.addEventListener("click", function (ev) {
					try {
						ev.preventDefault();
						ev.stopPropagation();
						togglePanel(btn);
					} catch (e) {
						warn("open panel failed", e);
					}
				});

				list.appendChild(btn);
			} else if (rowClass && btn.className !== rowClass) {
				btn.className = rowClass;
			}

			// Hard rules: never hidden, never reordered away.
			if (btn.style.getPropertyValue("display")) btn.style.removeProperty("display");
			if (
				btn.style.getPropertyValue("visibility") !== "visible" ||
				btn.style.getPropertyPriority("visibility") !== "important"
			) {
				btn.style.setProperty("visibility", "visible", "important");
			}
			if (
				btn.style.getPropertyValue("order") !== "9999" ||
				btn.style.getPropertyPriority("order") !== "important"
			) {
				btn.style.setProperty("order", "9999", "important");
			}
			if (btn.getAttribute(MARK) !== "manager") btn.setAttribute(MARK, "manager");
			return btn;
		}

		// -------------------------------------------------------------- panel UI

		var panelEl = null;
		var outsideHandler = null;
		var keyHandler = null;

		// Panel chrome follows the harness design tokens (the same ones the ⚡ skill
		// panel and DSH's own popovers use), so it reads as part of the product in
		// BOTH themes. Every colour is a `--dsw-*` variable with a neutral fallback;
		// earlier revisions hard-coded #1f2124/#e6e6e6 and went unreadable on the
		// light theme.
		var CSS = [
			"[data-lnm-ui=panel]{position:fixed;z-index:2147483000;width:328px;max-height:70vh;overflow:auto;",
			"background:var(--dsw-specific-tip,#1e2533);color:var(--dsw-alias-label-primary,#e6ebf2);",
			"border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.35));border-radius:12px;",
			"box-shadow:0 8px 28px rgba(0,0,0,.35);padding:12px;",
			"font-family:var(--dsw-font-family,-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif);",
			"font-size:14px;line-height:22px;}",

			"[data-lnm-ui=panel] .lnm-head{display:flex;align-items:center;justify-content:space-between;",
			"margin-bottom:6px;font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary,#e6ebf2);}",
			"[data-lnm-ui=panel] .lnm-head strong{font-weight:500;}",
			"[data-lnm-ui=panel] .lnm-hint{color:var(--dsw-alias-label-tertiary,#8a94a6);font-size:12px;",
			"line-height:18px;margin:0 0 8px;}",

			// Section heading — same weight/colour the sidebar uses for 「工作区」.
			"[data-lnm-ui=panel] .lnm-sec{color:var(--dsw-alias-label-tertiary,#8a94a6);font-size:14px;",
			"line-height:24px;font-weight:400;letter-spacing:normal;margin:10px 0 2px;}",

			// Rows mirror the native nav row: 32px tall, radius-md, hover fill only.
			"[data-lnm-ui=panel] .lnm-row{display:flex;align-items:center;gap:6px;min-height:32px;",
			"padding:0 6px;border-radius:var(--dsw-radius-md,8px);}",

			"[data-lnm-ui=panel] .lnm-row:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));}",
			"[data-lnm-ui=panel] .lnm-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;",
			"white-space:nowrap;color:var(--dsw-alias-label-primary,#e6ebf2);}",

			// Hidden entries: dim + strikethrough, still clickable to restore.
			"[data-lnm-ui=panel] .lnm-off .lnm-name{color:var(--dsw-alias-label-tertiary,#8a94a6);",
			"text-decoration:line-through;}",

			"[data-lnm-ui=panel] .lnm-tag{color:var(--dsw-alias-label-tertiary,#8a94a6);font-size:11px;line-height:16px;",
			"border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.35));border-radius:4px;",
			"padding:0 4px;margin-left:4px;white-space:nowrap;flex:none;}",

			// Action buttons: ghost style, matching the toolbar icon buttons.
			"[data-lnm-ui=panel] button.lnm-btn{background:transparent;border:1px solid transparent;",
			"color:var(--dsw-alias-label-secondary,#c9d2e0);cursor:pointer;border-radius:var(--dsw-radius-sm,6px);",
			"padding:2px 6px;font:inherit;font-size:13px;line-height:18px;flex:none;}",
			"[data-lnm-ui=panel] button.lnm-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));",
			"color:var(--dsw-alias-label-primary,#e6ebf2);}",
			"[data-lnm-ui=panel] button.lnm-btn:disabled{opacity:.3;cursor:default;background:transparent;}",

			"[data-lnm-ui=panel] .lnm-foot{display:flex;gap:8px;justify-content:flex-end;margin-top:10px;",
			"border-top:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.35));padding-top:8px;}",

			"[data-lnm-ui=panel] .lnm-x{border:none;background:transparent;color:var(--dsw-alias-label-tertiary,#8a94a6);",
			"cursor:pointer;font-size:16px;line-height:1;padding:0 4px;border-radius:var(--dsw-radius-sm,6px);}",
			"[data-lnm-ui=panel] .lnm-x:hover{color:var(--dsw-alias-label-primary,#e6ebf2);",
			"background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));}"
		].join("");

		function ensureCss() {
			if (document.getElementById("dsh-leftnav-manager-css")) return;
			var style = document.createElement("style");
			style.id = "dsh-leftnav-manager-css";
			style.textContent = CSS;
			document.head.appendChild(style);
		}

		function closePanel() {
			if (panelEl && panelEl.parentNode) panelEl.parentNode.removeChild(panelEl);
			panelEl = null;
			if (outsideHandler) document.removeEventListener("mousedown", outsideHandler, true);
			if (keyHandler) document.removeEventListener("keydown", keyHandler, true);
			outsideHandler = null;
			keyHandler = null;
		}

		function togglePanel(anchor) {
			if (panelEl) {
				closePanel();
				return;
			}
			openPanel(anchor);
		}

		function currentView() {
			var targets = collectTargets();
			var cfg = readConfig();
			var panelKeys = targets
				.filter(function (t) {
					return t.kind === "panel";
				})
				.map(function (t) {
					return t.key;
				});
			var order = resolveOrder(cfg.order, panelKeys);

			// live non-panel targets + remembered menu keys that are not on screen now
			var extras = targets.filter(function (t) {
				return t.kind !== "panel";
			});
			var liveKeys = Object.create(null);
			extras.forEach(function (t) {
				liveKeys[t.key] = true;
			});
			var known = readKnown();
			Object.keys(known).forEach(function (k) {
				if (liveKeys[k]) return;
				extras.push({ key: k, label: known[k], kind: "menu", stale: true });
			});

			return { order: order, extras: extras, hidden: cfg.hidden, panelByKey: byKeyOf(targets) };
		}

		function byKeyOf(targets) {
			var m = Object.create(null);
			targets.forEach(function (t) {
				if (t.kind === "panel") m[t.key] = t;
			});
			return m;
		}

		function rowEl(key, label, tag, opts) {
			var o = opts || {};
			var hidden = o.hidden === true;
			var row = document.createElement("div");
			row.className = "lnm-row" + (hidden ? " lnm-off" : "");

			var name = document.createElement("span");
			name.className = "lnm-name";
			name.textContent = label;
			name.title = o.el ? label + "（点击打开）" : label;
			if (o.el) {
				// Clicking the name jumps to that surface, exactly like clicking the
				// real sidebar entry would. Works even while the entry is hidden,
				// because element.click() does not require visibility.
				name.style.cursor = "pointer";
				name.addEventListener("click", function () {
					try {
						o.el.click();
						closePanel();
					} catch (e) {
						warn("jump failed", e);
					}
				});
			}
			row.appendChild(name);

			if (tag) {
				var t = document.createElement("span");
				t.className = "lnm-tag";
				t.textContent = tag;
				row.appendChild(t);
			}

			if (o.sortable) {
				var up = document.createElement("button");
				up.type = "button";
				up.className = "lnm-btn";
				up.textContent = "↑";
				up.title = "上移";
				up.disabled = o.idx <= 0;
				up.addEventListener("click", function () {
					moveKey(key, -1);
				});
				row.appendChild(up);

				var down = document.createElement("button");
				down.type = "button";
				down.className = "lnm-btn";
				down.textContent = "↓";
				down.title = "下移";
				down.disabled = o.idx >= o.total - 1;
				down.addEventListener("click", function () {
					moveKey(key, 1);
				});
				row.appendChild(down);
			}

			var eye = document.createElement("button");
			eye.type = "button";
			eye.className = "lnm-btn";
			eye.textContent = hidden ? "◌" : "●";
			eye.title = hidden ? "显示此项" : "隐藏此项";
			eye.addEventListener("click", function () {
				toggleKey(key);
			});
			row.appendChild(eye);
			return row;
		}

		function renderPanel() {
			if (!panelEl) return;
			var view = currentView();
			panelEl.textContent = "";

			var head = document.createElement("div");
			head.className = "lnm-head";
			var title = document.createElement("strong");
			title.textContent = "左侧导航管理";
			var x = document.createElement("button");
			x.type = "button";
			x.className = "lnm-x";
			x.textContent = "×";
			x.title = "关闭";
			x.addEventListener("click", closePanel);
			head.appendChild(title);
			head.appendChild(x);
			panelEl.appendChild(head);

			var hint = document.createElement("p");
			hint.className = "lnm-hint";
			hint.textContent = "「导航管理」自己固定可见，隐藏任何项都不会把它关掉。";
			panelEl.appendChild(hint);

			// Coverage read-out: tells us at a glance whether a rail entry was
			// missed by the collector (counted vs. actually rendered).
			var stat = document.createElement("p");
			stat.className = "lnm-hint";
			var listEl = findPanelList();
			var scopeEl = listEl && listEl.parentElement;
			var btnCount = scopeEl && scopeEl.querySelectorAll ? scopeEl.querySelectorAll("button").length : 0;
			stat.textContent = "已接管 " + view.order.length + " 项 · 侧栏容器内共 " + btnCount + " 个按钮";
			panelEl.appendChild(stat);

			var sec = document.createElement("div");
			sec.className = "lnm-sec";
			sec.textContent = "主列表（可排序）";
			panelEl.appendChild(sec);

			view.order.forEach(function (key, idx) {
				var t = view.panelByKey[key];
				if (!t) return;
				panelEl.appendChild(
					rowEl(key, t.label, "", {
						hidden: view.hidden[key] === true,
						sortable: true,
						idx: idx,
						total: view.order.length,
						el: t.el
					})
				);
			});

			if (view.extras.length) {
				var sec2 = document.createElement("div");
				sec2.className = "lnm-sec";
				sec2.textContent = "「更多」区域";
				panelEl.appendChild(sec2);
				view.extras.forEach(function (t) {
					var tag = t.kind === "more" ? "按钮" : t.stale ? "未展开" : "菜单项";
					panelEl.appendChild(
						rowEl(t.key, t.label, tag, { hidden: view.hidden[t.key] === true, el: t.el })
					);
				});
			}

			var foot = document.createElement("div");
			foot.className = "lnm-foot";
			var reset = document.createElement("button");
			reset.type = "button";
			reset.className = "lnm-btn";
			reset.textContent = "恢复默认";
			reset.addEventListener("click", function () {
				writeConfig({ hidden: {}, order: [] });
				applyAll();
				renderPanel();
			});
			foot.appendChild(reset);
			panelEl.appendChild(foot);
		}

		function moveKey(key, dir) {
			try {
				var cfg = readConfig();
				var view = currentView();
				var order = view.order.slice();
				var idx = order.indexOf(key);
				if (idx === -1) return;
				var to = idx + dir;
				if (to < 0 || to >= order.length) return;
				order.splice(idx, 1);
				order.splice(to, 0, key);
				cfg.order = order;
				writeConfig(cfg);
				applyAll();
				renderPanel();
			} catch (e) {
				warn("moveKey failed", e);
			}
		}

		function toggleKey(key) {
			try {
				var cfg = readConfig();
				cfg.hidden[key] = cfg.hidden[key] !== true;
				writeConfig(cfg);
				applyAll();
				renderPanel();
			} catch (e) {
				warn("toggleKey failed", e);
			}
		}

		function openPanel(anchor) {
			ensureCss();
			panelEl = document.createElement("div");
			panelEl.setAttribute(UI, "panel");
			document.body.appendChild(panelEl);
			renderPanel();
			placePanel(anchor);

			outsideHandler = function (ev) {
				if (!panelEl) return;
				if (panelEl.contains(ev.target)) return;
				if (anchor && anchor.contains(ev.target)) return;
				closePanel();
			};
			document.addEventListener("mousedown", outsideHandler, true);

			keyHandler = function (ev) {
				if (ev.key === "Escape") closePanel();
			};
			document.addEventListener("keydown", keyHandler, true);
		}

		function placePanel(anchor) {
			if (!panelEl) return;
			var rect = anchor.getBoundingClientRect();
			panelEl.style.left = Math.max(8, Math.round(rect.right + 8)) + "px";
			panelEl.style.top = Math.round(rect.top) + "px";
			window.requestAnimationFrame(function () {
				if (!panelEl) return;
				var own = panelEl.getBoundingClientRect();
				if (own.bottom > window.innerHeight - 8) {
					panelEl.style.top = Math.max(8, window.innerHeight - own.height - 8) + "px";
				}
				if (own.right > window.innerWidth - 8) {
					panelEl.style.left = Math.max(8, Math.round(rect.left - own.width - 8)) + "px";
				}
			});
		}

		// --------------------------------------------------------------- observer

		function startObserver(stop) {
			// Any tree change — and any style/class rewrite — puts the saved state
			// back. The callback deliberately does NOT bail on `applying`: a React
			// re-render landing while applyAll() was still winding down used to be
			// swallowed, and that is why a hidden row could stay visible forever.
			// queueApply() debounces and applyAll() is idempotent, so no loop.
			var observer = new MutationObserver(function () {
				queueApply();
			});
			observer.observe(document.body, {
				childList: true,
				subtree: true,
				attributes: true,
				attributeFilter: ["style", "class"]
			});
			stop.push(function () {
				observer.disconnect();
			});
		}

		// ------------------------------------------------------------------ entry

		function apply(ctx) {
			var stops = [];
			try {
				ctx.effect(function () {
					ensureCss();
					applyAll();
					startObserver(stops);
					startServices(ctx, stops);
					queueApply();
					if (typeof window !== "undefined") {
						console.log("[leftnav-manager] mounted");
					}
					return function () {
						try {
							closePanel();
							stops.forEach(function (fn) {
								try {
									fn();
								} catch (e) {}
							});
							if (applyTimer) window.clearTimeout(applyTimer);
							var btn = document.querySelector("[" + UI + '="button"]');
							if (btn && btn.parentNode) btn.parentNode.removeChild(btn);
							var run = document.querySelector('[data-lnm-ui="running"]');
							if (run && run.parentNode) run.parentNode.removeChild(run);
							var runStyle = document.getElementById("dsh-leftnav-running-css");
							if (runStyle && runStyle.parentNode) runStyle.parentNode.removeChild(runStyle);
							var style = document.getElementById("dsh-leftnav-manager-css");
							if (style && style.parentNode) style.parentNode.removeChild(style);
							api = null;
							apiStops = [];
							lastRunSignature = null;
						} catch (e) {
							warn("dispose failed", e);
						}
					};
				}, "dsh-leftnav-manager: left sidebar customization");
			} catch (e) {
				warn("apply failed", e);
			}
		}

		exports.apply = apply;
		exports.inject = [];
		return module.exports;
	}
});
