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
 *  - A MutationObserver re-applies the saved state when React re-renders. It is
 *    scoped to the sidebar container (with a <body> fallback that filters
 *    records by containment), so streaming chat output no longer re-runs the
 *    whole apply pass on every token.
 *  - Entry keys are STABLE (v3): a normalised accessibile name, with the legacy
 *    `label|n` form only as a fallback for entries that expose no name. A v2
 *    config is migrated in place on first run; a manual export/import surface
 *    sits at the bottom of the panel.
 */
window.__ModuleLoader__.load({
	id: "dsh-leftnav-manager",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;

		// v3 = stable keys. Shape: { v:3, hidden:{key:true}, order:[key...] }.
		var KEY = "dsh.leftnav.manager.v3";
		// v2 = the old `label|n` keys. Read once, migrated, then removed.
		var LEGACY_KEY = "dsh.leftnav.manager.v2";
		var KNOWN_KEY = "dsh.leftnav.manager.menu"; // { "menu:<stable key>": "label" }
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
				if (!c || typeof c !== "object") return { v: 3, hidden: {}, order: [] };
				var hidden = c.hidden && typeof c.hidden === "object" ? c.hidden : {};
				var order = Array.isArray(c.order)
					? c.order.filter(function (x) {
							return typeof x === "string";
					  })
					: [];
				return { v: 3, hidden: hidden, order: order };
			} catch (e) {
				warn("readConfig failed", e);
				return { v: 3, hidden: {}, order: [] };
			}
		}

		function writeConfig(cfg) {
			try {
				window.localStorage.setItem(
					KEY,
					JSON.stringify({
						v: 3,
						hidden: (cfg && cfg.hidden) || {},
						order: (cfg && cfg.order) || []
					})
				);
			} catch (e) {
				warn("writeConfig failed", e);
			}
		}

		function readLegacy() {
			try {
				var raw = window.localStorage.getItem(LEGACY_KEY);
				var c = raw ? JSON.parse(raw) : null;
				if (!c || typeof c !== "object") return null;
				return {
					hidden: c.hidden && typeof c.hidden === "object" ? c.hidden : {},
					order: Array.isArray(c.order) ? c.order : []
				};
			} catch (e) {
				return null;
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
		 *  manager while the other could be hidden.
		 *
		 *  `skip` is the row that is already claimed as the "更多" trigger. Without
		 *  it the trigger also lands in the main list, so the panel showed a 更多
		 *  row twice (once sortable, once in the 「『更多』区域」 section). */
		function panelRows(list, skip) {
			var out = [];
			if (!list) return out;

			function push(el) {
				if (!el || el.nodeType !== 1) return;
				if (isOurNode(el)) return;
				// Never claim the trigger, nor the wrapper around it.
				if (skip && (el === skip || (el.contains && el.contains(skip)) || (skip.contains && skip.contains(el)))) return;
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

		/**
		 * Strip incidental decoration the sidebar puts next to a name: an unread
		 * count in parentheses/brackets, or a trailing `· 3` badge. A bare
		 * trailing number is deliberately NOT stripped — "模型 2" and "GPT-4"
		 * are real names, and `label|n` remains the fallback for those.
		 */
		function slugName(name) {
			var s = String(name || "").trim().replace(/\s+/g, " ");
			s = s.replace(/\s*[（(【\[]\s*\d+\s*[）)】\]]\s*$/, ""); // 收件箱（3）
			s = s.replace(/\s+[·•]\s*\d+\s*$/, ""); // 会话 · 3
			return s.trim();
		}

		/**
		 * Human label plus whether it came from a stable, semantic source.
		 *
		 * `stable` decides the key shape: aria-label / inner button aria-label /
		 * panel title are semantic names that survive a rename or a language
		 * switch, so they key the entry. Raw textContent (glyph-only rows, a
		 * counter) is not, so those entries keep the legacy `label|n` key.
		 */
		function nameOf(el) {
			if (!el) return { text: "未命名", stable: false };
			var aria = el.getAttribute && el.getAttribute("aria-label");
			if (aria && aria.trim()) return { text: aria.trim(), stable: true };
			// The manager may hold a wrapper <div.panelEntry> (so `order`/`display`
			// stay effective) whose human-readable name lives on the inner
			// <button.panelRow aria-label>. Look there before falling back to text,
			// otherwise a collapsed rail (no visible panelTitle) labels every row
			// with the same glyph text.
			var innerBtn = el.querySelector && el.querySelector('button[aria-label]');
			if (innerBtn) {
				var innerAria = innerBtn.getAttribute("aria-label");
				if (innerAria && innerAria.trim()) return { text: innerAria.trim(), stable: true };
			}
			var title = el.querySelector && el.querySelector('[class*="_panelTitle"]');
			if (title && title.textContent && title.textContent.trim()) {
				return { text: title.textContent.trim(), stable: true };
			}
			var text = (el.textContent || "").trim();
			return { text: text || "未命名", stable: false };
		}

		function labelOf(el) {
			return nameOf(el).text;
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
			var more = findMoreAnchor();
			// Resolve the trigger FIRST so the row collector can refuse to claim it.
			var rows = panelRows(list, more);
			var panelEls = [];

			rows.forEach(function (el) {
				panelEls.push(el);
				out.push({ el: el, kind: "panel" });
			});

			// Belt and braces. A rail can render the trigger inside the list as a
			// different node than the anchor we resolved (the panel used to show a
			// sortable 更多 row AND a 「『更多』区域」 row for the same affordance).
			// If a trigger exists, any list row literally named 更多 is that same
			// affordance — drop it; the dedicated section already represents it.
			if (more && list) {
				out = out.filter(function (t) {
					if (t.kind !== "panel") return true;
					if (t.el === more) return true;
					if (!list.contains(t.el)) return true;
					return nameOf(t.el).text !== "更多";
				});
			}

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

			// assign keys.
			// v3: a normalised semantic name is the key, so a rename or a UI
			// language switch no longer orphans the saved config. Entries with no
			// semantic name keep the legacy `label|n` shape. Two entries genuinely
			// called the same thing get `#2`, `#3` on the stable path.
			var counts = Object.create(null);
			out.forEach(function (t) {
				if (!t.name) t.name = nameOf(t.el);
				t.label = t.forceLabel || t.name.text;
				if (t.kind === "more") {
					t.key = "more";
					return;
				}
				var n = counts[t.label] || 0;
				counts[t.label] = n + 1;
				var prefix = t.kind === "menu" ? "menu:" : "";
				if (t.name.stable) {
					t.key = prefix + (slugName(t.label) || t.label) + (n > 0 ? "#" + (n + 1) : "");
				} else {
					t.key = prefix + t.label + "|" + n;
				}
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
			k = k.replace(/#\d+$/, ""); // v3 duplicate-name suffix
			var i = k.lastIndexOf("|");
			return i === -1 ? k : k.slice(0, i);
		}

		// ------------------------------------------------------ v2 -> v3 migration

		var migratedTried = false;

		/**
		 * Translate an existing v2 config (`label|n` keys) into v3 stable keys,
		 * once. It has to run with a rendered rail, because the mapping is
		 * "old key's label -> the live entry carrying that label"; with no rail
		 * there is nothing to map onto, so we simply try again next pass.
		 */
		function migrateLegacyConfig(targets) {
			if (migratedTried) return;
			if (!targets || !targets.length) return;
			migratedTried = true;
			var legacy = readLegacy();
			if (!legacy) return;
			try {
				var cfg = readConfig();
				var byLabel = Object.create(null);
				targets.forEach(function (t) {
					if (t.kind === "more") return;
					var bucket = byLabel[t.label] || (byLabel[t.label] = []);
					bucket.push(t.key);
				});

				// hidden: map every old key onto the live entry with the same label.
				Object.keys(legacy.hidden).forEach(function (oldKey) {
					if (legacy.hidden[oldKey] !== true) return;
					var label = labelFromKey(oldKey);
					var isMenu = oldKey.indexOf("menu:") === 0;
					var bucket = byLabel[label] || [];
					for (var i = 0; i < bucket.length; i++) {
						var k = bucket[i];
						if ((k.indexOf("menu:") === 0) === isMenu) {
							cfg.hidden[k] = true;
							return;
						}
					}
					// Nothing live owns that label right now (a menu item that was
					// never opened, or an entry that is gone). Park the intent under
					// the stable key anyway: if it comes back, the key matches.
					var parked = (isMenu ? "menu:" : "") + slugName(label);
					if (parked !== "menu:" && parked !== "") cfg.hidden[parked] = true;
				});

				// order: the first live entry with that label takes the old slot.
				var mapped = [];
				legacy.order.forEach(function (oldKey) {
					var label = labelFromKey(oldKey);
					var isMenu = oldKey.indexOf("menu:") === 0;
					var bucket = byLabel[label] || [];
					for (var i = 0; i < bucket.length; i++) {
						var k = bucket[i];
						if ((k.indexOf("menu:") === 0) !== isMenu) continue;
						if (mapped.indexOf(k) === -1) {
							mapped.push(k);
							return;
						}
					}
				});
				if (mapped.length) cfg.order = mapped;

				writeConfig(cfg);
				migrateKnown();
				try {
					window.localStorage.removeItem(LEGACY_KEY);
				} catch (e) {}
				warn(
					"migrated v2 -> v3: " + Object.keys(cfg.hidden).length + " hidden, " + cfg.order.length + " ordered"
				);
			} catch (e) {
				warn("migrateLegacyConfig failed", e);
			}
		}

		function migrateKnown() {
			try {
				var known = readKnown();
				var next = Object.create(null);
				var changed = false;
				Object.keys(known).forEach(function (k) {
					var nk = "menu:" + slugName(labelFromKey(k));
					if (nk !== k) changed = true;
					next[nk] = known[k];
				});
				if (changed) writeKnown(next);
			} catch (e) {
				warn("migrateKnown failed", e);
			}
		}

		/**
		 * Drop saved settings that no longer point at anything. A remembered menu
		 * key counts as live even while the popup is closed, so pruning can never
		 * silently un-hide a menu item the user cared about.
		 */
		function pruneConfig() {
			try {
				var cfg = readConfig();
				var targets = collectTargets();
				var live = Object.create(null);
				targets.forEach(function (t) {
					live[t.key] = true;
				});
				var known = readKnown();
				Object.keys(known).forEach(function (k) {
					live[k] = true;
				});
				var removed = 0;
				Object.keys(cfg.hidden).forEach(function (k) {
					if (!live[k]) {
						delete cfg.hidden[k];
						removed += 1;
					}
				});
				cfg.order = cfg.order.filter(function (k) {
					if (live[k]) return true;
					removed += 1;
					return false;
				});
				writeConfig(cfg);
				applyAll();
				return removed;
			} catch (e) {
				warn("pruneConfig failed", e);
				return 0;
			}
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

			var targets = collectTargets();
			// First pass with a rendered rail: translate an existing v2 config so
			// the user's hidden/ordered entries survive the key change.
			migrateLegacyConfig(targets);
			var cfg = readConfig();
			// No manageable rows is normal (an empty rail, or a DSH build whose
			// markup changed under us). The 进行中 group does not depend on them,
			// so keep it alive instead of bailing out of the whole pass.
			if (!targets.length) {
				watchRail(list.parentElement);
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

				// 5) re-point the observer at the current rail container (React may
				//    replace it), so we stop watching the whole document once we can.
				watchRail(list.parentElement);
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

		/**
		 * Coalesce a burst of mutations into a single apply. `requestAnimationFrame`
		 * runs once per paint, which is the natural cadence for "put the saved
		 * state back before the frame is shown". The timer is a fallback: rAF does
		 * not fire in a background tab, and the rail must still be correct when
		 * the user comes back.
		 */
		function queueApply() {
			if (applyQueued) return;
			applyQueued = true;
			var run = function () {
				if (!applyQueued) return;
				applyQueued = false;
				if (applyTimer) {
					try {
						window.clearTimeout(applyTimer);
					} catch (e) {}
					applyTimer = 0;
				}
				try {
					applyAll();
				} catch (e) {
					warn("queueApply failed", e);
				}
			};
			try {
				window.requestAnimationFrame(run);
			} catch (e) {
				applyTimer = window.setTimeout(run, 16);
				return;
			}
			applyTimer = window.setTimeout(run, 64);
		}

		// --------------------------------------------------------- running group

		// v2 adds per-session pin / dismiss. v1 only carried `collapsed`.
		var RUN_KEY = "dsh.leftnav.running.v2";
		var RUN_KEY_LEGACY = "dsh.leftnav.running.v1";

		function readRunConfig() {
			try {
				var raw = window.localStorage.getItem(RUN_KEY);
				if (!raw) {
					// Carry the old `collapsed` flag across the version bump.
					var oldRaw = window.localStorage.getItem(RUN_KEY_LEGACY);
					var old = oldRaw ? JSON.parse(oldRaw) : null;
					return {
						collapsed: !!(old && old.collapsed === true),
						pinned: [],
						dismissed: Object.create(null)
					};
				}
				var o = JSON.parse(raw);
				if (!o || typeof o !== "object") return { collapsed: false, pinned: [], dismissed: Object.create(null) };
				var pinned = Array.isArray(o.pinned)
					? o.pinned.filter(function (x) {
							return typeof x === "string" && x.length > 0;
					  })
					: [];
				var dismissedIn = o.dismissed && typeof o.dismissed === "object" ? o.dismissed : {};
				var dismissed = Object.create(null);
				Object.keys(dismissedIn).forEach(function (k) {
					// Stored value is the title at dismiss time, so the panel can
					// offer "restore" for a session that is no longer in the model.
					dismissed[k] = typeof dismissedIn[k] === "string" ? dismissedIn[k] : "未命名会话";
				});
				return { collapsed: o.collapsed === true, pinned: pinned, dismissed: dismissed };
			} catch (e) {
				return { collapsed: false, pinned: [], dismissed: Object.create(null) };
			}
		}

		function writeRunConfig(cfg) {
			try {
				window.localStorage.setItem(
					RUN_KEY,
					JSON.stringify({
						v: 2,
						collapsed: cfg.collapsed === true,
						pinned: Array.isArray(cfg.pinned) ? cfg.pinned : [],
						dismissed: cfg.dismissed && typeof cfg.dismissed === "object" ? cfg.dismissed : {}
					})
				);
				// The old key is superseded; do not leave a second source of truth.
				try {
					window.localStorage.removeItem(RUN_KEY_LEGACY);
				} catch (e) {}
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
			if (!api || !api.sessions) return [];
			try {
				var cfg = readRunConfig();
				var list = api.sessions.getSnapshot() || {};
				var statuses = api.status ? api.status.getSnapshot() : null;
				var ws = api.workspaces ? api.workspaces.getSnapshot() : null;

				var archived = Object.create(null);
				var archivedIds = ws && Array.isArray(ws.archivedSessionIds) ? ws.archivedSessionIds : [];
				for (var a = 0; a < archivedIds.length; a++) archived[archivedIds[a]] = true;

				var pendingMap =
					api.pending && typeof api.pending.getSnapshot === "function"
						? api.pending.getSnapshot()
						: null;

				function pendingFromTable(sessionId) {
					if (!pendingMap || typeof pendingMap.get !== "function") return void 0;
					var it = pendingMap.get(sessionId);
					if (!it) return void 0;
					return it.kind || it.type || "pending";
				}

				var ids = Array.isArray(list.ids) ? list.ids : [];
				var out = [];
				for (var i = 0; i < ids.length; i++) {
					var id = ids[i];
					var s = list.byId ? list.byId[id] : null;
					if (!s || s.blank === true || archived[id] === true) continue;

					var st = statuses && statuses.get ? statuses.get(id) : null;
					var running = (st && st.running === true) || s.running === true;
					var kids = runningChildCount(list, id, statuses);
					// "Waiting on the user" has two possible sources: the status table
					// row, or the uiSession pending-interaction table. Either one counts.
					var pending = st && st.pendingInteraction
						? st.pendingInteraction.kind || st.pendingInteraction.type || "pending"
						: pendingFromTable(id);
					// A finished-but-unread Session counts too (the user asked for it),
					// but it is ranked BELOW anything still working so "跑完等你瞄一眼"
					// never masquerades as "还在跑".
					var unread = st && st.completionUnread === true;
					if (!running && kids === 0 && !pending && !unread) continue;
					// Dismissed by the user from the row's × button. Purely a display
					// filter: the session itself is untouched and still lives under its
					// workspace (and can be restored from the manager panel).
					if (cfg.dismissed[id]) continue;

					out.push({
						id: id,
						title: titleOfSession(s),
						running: running || kids > 0,
						kids: kids,
						pending: pending,
						unread: unread === true,
						updatedAt: typeof s.updatedAt === "number" ? s.updatedAt : 0
					});
				}

				// Rank: pinned → still working → waiting on the user → unread →
				// (nothing else reaches this point). Within a rank, newest first.
				function itemRank(it) {
					if (it.pinned) return 0;
					if (it.running) return 1;
					if (it.pending) return 2;
					if (it.unread) return 3;
					return 4;
				}

				var pinRank = Object.create(null);
				cfg.pinned.forEach(function (id, idx) {
					if (pinRank[id] === undefined) pinRank[id] = idx;
				});
				out.forEach(function (it) {
					it.pinned = pinRank[it.id] !== undefined;
				});
				out.sort(function (x, y) {
					var rx = itemRank(x);
					var ry = itemRank(y);
					if (rx !== ry) return rx - ry;
					if (rx === 0) return pinRank[x.id] - pinRank[y.id];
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
			// Finished-but-unread: a hollow ring, deliberately distinct from the
			// solid warning dot (which means "blocked on you right now").
			'[data-lnm-ui="running"] .lnr-dot[data-lnr-state="unread"]{background:transparent;',
			"border:2px solid var(--dsw-alias-state-warning-primary,#e8a33d);box-sizing:border-box;}",
			'[data-lnm-ui="running"] .lnr-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
			'[data-lnm-ui="running"] .lnr-tag{flex:none;font-size:10px;line-height:14px;padding:0 4px;border-radius:4px;',
			"border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.3));opacity:.85;}",
			// Row actions: quiet until hover. A row is a <div role="button"> now, so
			// it needs explicit user-select none (it holds text plus real buttons).
			'[data-lnm-ui="running"] .lnr-row{user-select:none;}',
			'[data-lnm-ui="running"] .lnr-row-pinned .lnr-name{font-weight:500;}',
			'[data-lnm-ui="running"] .lnr-row-pinned .lnr-dot{box-shadow:0 0 0 2px var(--dsw-alias-state-warning-primary,#e8a33d);}',
			'[data-lnm-ui="running"] .lnr-act{display:flex;gap:1px;flex:none;}',
			'[data-lnm-ui="running"] .lnr-act-btn{border:none;background:transparent;',
			"color:var(--dsw-alias-label-tertiary,#8a94a6);cursor:pointer;font:inherit;font-size:13px;",
			"line-height:1;padding:1px 3px;border-radius:4px;opacity:0;transition:opacity .12s;}",
			'[data-lnm-ui="running"] .lnr-row:hover .lnr-act-btn,',
			'[data-lnm-ui="running"] .lnr-row:focus-within .lnr-act-btn{opacity:.85;}',
			'[data-lnm-ui="running"] .lnr-act-btn:hover{opacity:1 !important;color:var(--dsw-alias-label-primary,#e6ebf2);',
			"background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));}",
			'[data-lnm-ui="running"] .lnr-muted{opacity:.55;font-style:italic;}',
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
			if (item.unread) return "unread";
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

		/** Local bookmark: pinned sessions sort to the top. Never touches host state. */
		function togglePin(sessionId) {
			try {
				var cfg = readRunConfig();
				var idx = cfg.pinned.indexOf(sessionId);
				if (idx === -1) cfg.pinned.push(sessionId);
				else cfg.pinned.splice(idx, 1);
				writeRunConfig(cfg);
				lastRunSignature = null;
				refreshRunning();
			} catch (e) {
				warn("togglePin failed", e);
			}
		}

		/**
		 * Hide one session from this group. The session keeps running; the title is
		 * stored so the manager panel can list it for restore even after it leaves
		 * the model entirely.
		 */
		function dismissSession(sessionId, title) {
			try {
				var cfg = readRunConfig();
				cfg.dismissed[sessionId] = title || "未命名会话";
				var i = cfg.pinned.indexOf(sessionId);
				if (i !== -1) cfg.pinned.splice(i, 1);
				writeRunConfig(cfg);
				lastRunSignature = null;
				refreshRunning();
			} catch (e) {
				warn("dismissSession failed", e);
			}
		}

		function restoreSession(sessionId) {
			try {
				var cfg = readRunConfig();
				delete cfg.dismissed[sessionId];
				writeRunConfig(cfg);
				lastRunSignature = null;
				refreshRunning();
			} catch (e) {
				warn("restoreSession failed", e);
			}
		}

		function restoreAllSessions() {
			try {
				var cfg = readRunConfig();
				cfg.dismissed = Object.create(null);
				writeRunConfig(cfg);
				lastRunSignature = null;
				refreshRunning();
			} catch (e) {
				warn("restoreAllSessions failed", e);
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

			// Dismissed sessions are a local display filter. Surface the count so a
			// hidden session never looks like it silently vanished.
			var dismissedCount = Object.keys(cfg.dismissed || {}).length;
			if (dismissedCount) {
				var muted = document.createElement("span");
				muted.className = "lnr-count lnr-muted";
				muted.textContent = "−" + dismissedCount;
				muted.title = dismissedCount + " 个已忽略：在「导航管理」面板里恢复";
				head.appendChild(muted);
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
				// A <div role="button"> rather than a <button>: the row now hosts its
				// own pin/× buttons, and nesting buttons is invalid HTML (the inner
				// one would also steal the whole row's click). Keyboard parity is kept
				// by the keydown handler below.
				var row = document.createElement("div");
				row.className = "lnr-row" + (item.pinned ? " lnr-row-pinned" : "");
				row.setAttribute("role", "button");
				row.setAttribute("tabindex", "0");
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
				if (!tag && item.unread) tag = "未读";
				if (!tag && item.kids > 0) tag = item.kids + " 个子代理";
				if (tag) {
					var tagEl = document.createElement("span");
					tagEl.className = "lnr-tag";
					tagEl.textContent = tag;
					row.appendChild(tagEl);
				}

				// Row actions, revealed on hover so the rail stays quiet.
				var act = document.createElement("span");
				act.className = "lnr-act";

				var pinBtn = document.createElement("button");
				pinBtn.type = "button";
				pinBtn.className = "lnr-act-btn";
				pinBtn.textContent = item.pinned ? "★" : "☆";
				pinBtn.title = item.pinned ? "取消置顶" : "置顶";
				pinBtn.setAttribute("aria-label", pinBtn.title);
				pinBtn.addEventListener("click", function (ev) {
					try {
						ev.preventDefault();
						ev.stopPropagation();
						togglePin(item.id);
					} catch (e) {
						warn("pin toggle failed", e);
					}
				});
				act.appendChild(pinBtn);

				var dismissBtn = document.createElement("button");
				dismissBtn.type = "button";
				dismissBtn.className = "lnr-act-btn";
				dismissBtn.textContent = "×";
				dismissBtn.title = "从「进行中」移除（不结束会话，可在面板里恢复）";
				dismissBtn.setAttribute("aria-label", "从进行中移除");
				dismissBtn.addEventListener("click", function (ev) {
					try {
						ev.preventDefault();
						ev.stopPropagation();
						dismissSession(item.id, item.title);
					} catch (e) {
						warn("dismiss failed", e);
					}
				});
				act.appendChild(dismissBtn);
				row.appendChild(act);

				row.addEventListener("click", function (ev) {
					try {
						ev.preventDefault();
						ev.stopPropagation();
						openSession(item.id);
					} catch (e) {
						warn("running row click failed", e);
					}
				});
				row.addEventListener("keydown", function (ev) {
					try {
						if (ev.key !== "Enter" && ev.key !== " ") return;
						ev.preventDefault();
						openSession(item.id);
					} catch (e) {}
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
							(it.pending || "") + ":" + (it.pinned ? 1 : 0) + ":" + (it.unread ? 1 : 0)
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
						var missing = [];
						function safeGet(name) {
							try {
								var svc = scope.get(name);
								if (svc === undefined || svc === null) {
									missing.push(name);
									return null;
								}
								return svc;
							} catch (e) {
								missing.push(name);
								return null;
							}
						}

						var sessionsSvc = safeGet("sessions");
						var wsSvc = safeGet("workspaces");
						var uiSessionSvc = safeGet("uiSession");
						var uiWorkspaceSvc = safeGet("uiWorkspace");

						// The status table MOVED. Older builds hung `sessionStatus` off
						// the `uiSession` service as a property; current builds (seen on
						// the 2026-12-12 build) register it as its own service named
						// `uiSession.sessionStatus`, and the property is gone. Binding
						// only the old shape threw on `.subscribe`, nulled `api`, and
						// emptied this whole group with no visible error — exactly the
						// "暂无进行中的会话" while a session was clearly running.
						var status =
							safeGet("uiSession.sessionStatus") ||
							(uiSessionSvc && uiSessionSvc.sessionStatus) ||
							(uiSessionSvc && uiSessionSvc.sessionState) ||
							null;
						// A missing status table is recoverable: running state also
						// arrives on the session rows themselves (`row.running`).
						if (!status && missing.indexOf("uiSession.sessionStatus") !== -1) {
							missing.splice(missing.indexOf("uiSession.sessionStatus"), 1);
						}
						if (!status) missing.push("status(自动降级)");

						api = {
							sessions: sessionsSvc && sessionsSvc.list,
							workspaces: wsSvc && wsSvc.list,
							status: status,
							// Second source for "waiting on the user": the uiSession
							// service still exposes it even when the status table moved.
							pending: uiSessionSvc && uiSessionSvc.pendingInteractions
								? uiSessionSvc.pendingInteractions
								: null,
							open: function (sessionId) {
								if (uiWorkspaceSvc && typeof uiWorkspaceSvc.openSession === "function") {
									uiWorkspaceSvc.openSession(sessionId);
								}
							},
							diag: {
								missing: missing,
								hasStatus: !!status
							}
						};

						var onChange = function () {
							queueApply();
						};
						// Subscribe to whatever actually resolved. Each one is optional:
						// one absent store must not take the others (or the group) down.
						function sub(store) {
							if (!store || typeof store.subscribe !== "function") return;
							try {
								off.push(store.subscribe(onChange));
							} catch (e) {
								warn("subscribe failed", e);
							}
						}
						var off = [];
						scope.effect(function () {
							sub(api.sessions);
							sub(api.workspaces);
							sub(api.status);
							sub(api.pending);
							return function () {
								off.forEach(function (fn) {
									try {
										fn();
									} catch (e) {}
								});
							};
						});

						warn(
							"services: sessions=" + !!api.sessions +
								" workspaces=" + !!api.workspaces +
								" status=" + !!api.status +
								" open=" + !!uiWorkspaceSvc +
								(missing.length ? " · missing=" + missing.join(",") : "")
						);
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
		// Bottom-of-panel surfaces: a one-line feedback area and the export/import
		// textarea. Both are panel state, not entries, so a re-render must restore
		// them (renderPanel clears the subtree).
		var panelStatus = "";
		var ioMode = null;

		// Drag-to-reorder state. A key (not an index) is held so the source row can
		// disappear mid-drag without pointing at the wrong element.
		var dragKey = null;

		function addClass(cls, name) {
			var c = String(cls || "").trim();
			if (!c) return name;
			return c.split(/\s+/).indexOf(name) === -1 ? c + " " + name : c;
		}

		function removeClass(cls, name) {
			return String(cls || "")
				.split(/\s+/)
				.filter(function (x) {
					return x && x !== name;
				})
				.join(" ");
		}

		function clearDropMarks() {
			try {
				var nodes = document.querySelectorAll('[class*="lnm-drop"]');
				for (var i = 0; i < nodes.length; i++) {
					nodes[i].className = removeClass(nodes[i].className, "lnm-drop");
				}
			} catch (e) {}
		}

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
			"background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));}",

			// Export / import surface. A plain textarea on purpose: the clipboard
			// API is unavailable or blocked in some embed contexts, and the user can
			// always select-and-copy by hand.
			"[data-lnm-ui=panel] .lnm-io-wrap{margin-top:8px;}",
			"[data-lnm-ui=panel] .lnm-io{display:block;width:100%;box-sizing:border-box;min-height:104px;resize:vertical;",
			"background:var(--dsw-alias-bg-secondary,#151a22);color:var(--dsw-alias-label-primary,#e6ebf2);",
			"border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.35));border-radius:var(--dsw-radius-sm,6px);",
			"padding:6px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;",
			"font-size:12px;line-height:18px;white-space:pre;overflow:auto;}",
			// Drag & drop feedback. The grip is the only draggable surface, so the
			// cursor promise ("grab") matches what actually drags.
			"[data-lnm-ui=panel] .lnm-grip{flex:none;width:12px;text-align:center;cursor:grab;",
			"color:var(--dsw-alias-label-tertiary,#8a94a6);font-size:12px;line-height:1;opacity:.3;user-select:none;}",
			"[data-lnm-ui=panel] .lnm-row:hover .lnm-grip{opacity:.85;}",
			"[data-lnm-ui=panel] .lnm-grip:active{cursor:grabbing;}",
			"[data-lnm-ui=panel] .lnm-row.lnm-dragging{opacity:.4;}",
			"[data-lnm-ui=panel] .lnm-row.lnm-drop{outline:1px dashed var(--dsw-alias-state-business-primary,#4d6bfe);outline-offset:-2px;}",
			"[data-lnm-ui=panel] .lnm-status{margin:8px 0 0;color:var(--dsw-alias-label-secondary,#c9d2e0);font-size:12px;line-height:18px;}"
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
			// A reopened panel starts clean: a stale status line or an open import
			// box from last time would look like the click did something it did not.
			panelStatus = "";
			ioMode = null;
		}

		function togglePanel(anchor) {
			if (panelEl) {
				closePanel();
				return;
			}
			openPanel(anchor);
		}

		/**
		 * One honest line about whether the host handed us a usable session model.
		 * It recomputes the real filters, so the number shown equals what the group
		 * renders — "进行中 is empty" stops being an undiagnosable mystery.
		 */
		function diagText() {
			try {
				if (!api) return "会话模型：未注入 —— 侧栏服务不可用（导航管理不受影响）";
				var snap = api.sessions ? api.sessions.getSnapshot() : null;
				var total = snap && Array.isArray(snap.ids) ? snap.ids.length : 0;
				var items = computeRunningItems();
				var parts = ["会话 " + total + " 个", "进行中 " + items.length + " 个"];
				if (!api.status) parts.push("状态表缺失（仅靠会话行自报状态）");
				if (api.diag && api.diag.missing && api.diag.missing.length) {
					parts.push("缺 " + api.diag.missing.join("/"));
				}
				return "会话模型：" + parts.join(" · ");
			} catch (e) {
				return "会话模型：自检失败（" + (e && e.message ? e.message : "unknown") + "）";
			}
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

		/**
		 * The node React actually listens on.
		 *
		 * The manager deliberately holds the wrapper `<div.panelEntry>` so that
		 * `order` / `display:none` apply to a direct child of the flex container.
		 * But a click on that wrapper bubbles UP the tree — it never reaches the
		 * inner `<button.panelRow>` that carries the React handler, so `div.click()`
		 * produced a dead row (regression since the wrapper-based markup landed).
		 * Resolve the real button before clicking; prefer `_panelRow`, then any
		 * `aria-label` button, and never fall through to the unpin slot first.
		 */
		function clickableNode(el) {
			if (!el) return null;
			if (el.tagName === "BUTTON" || el.tagName === "A") return el;
			if (!el.querySelector) return el;
			var rowBtn = el.querySelector('button[class*="_panelRow"]');
			if (rowBtn) return rowBtn;
			var named = el.querySelector("button[aria-label]");
			if (named) return named;
			var any = el.querySelector("button");
			return any || el;
		}

		function rowEl(key, label, tag, opts) {
			var o = opts || {};
			var hidden = o.hidden === true;
			var row = document.createElement("div");
			row.className = "lnm-row" + (hidden ? " lnm-off" : "");

			// Drag to reorder. Dependency-free HTML5 DnD funnelling into the same
			// moveKeyTo() the ↑/↓ buttons use — two gestures, one write path, so they
			// can never disagree about the resulting `order`.
			//
			// The GRIP is the drag source, not the whole row. A draggable row turns
			// every mousedown-with-movement into a drag, which fights the row's own
			// click-to-jump and the × button; a 12px handle at the start makes the
			// gesture deliberate and leaves the rest of the row safe to click.
			var grip = null;
			if (o.sortable) {
				grip = document.createElement("span");
				grip.className = "lnm-grip";
				grip.textContent = "⠿";
				grip.title = "拖动排序";
				grip.setAttribute("aria-hidden", "true");
				grip.setAttribute("draggable", "true");
				grip.addEventListener("click", function (ev) {
					try {
						ev.stopPropagation();
					} catch (e) {}
				});
				grip.addEventListener("dragstart", function (ev) {
					dragKey = key;
					try {
						if (ev.dataTransfer) {
							ev.dataTransfer.effectAllowed = "move";
							ev.dataTransfer.setData("text/plain", key);
						}
					} catch (e) {}
					row.className = addClass(row.className, "lnm-dragging");
				});
				grip.addEventListener("dragend", function () {
					dragKey = null;
					row.className = removeClass(row.className, "lnm-dragging");
					clearDropMarks();
				});
				row.addEventListener("dragover", function (ev) {
					if (!dragKey || dragKey === key) return;
					try {
						ev.preventDefault();
					} catch (e) {}
					clearDropMarks();
					row.className = addClass(row.className, "lnm-drop");
				});
				row.addEventListener("drop", function (ev) {
					if (!dragKey || dragKey === key) return;
					try {
						ev.preventDefault();
					} catch (e) {}
					var view = currentView();
					var from = view.order.indexOf(dragKey);
					var to = view.order.indexOf(key);
					if (from !== -1 && to !== -1) {
						// Dragging downward: the source's removal shifts the target
						// one slot up, so compensate or the row lands one too low.
						if (from < to) to -= 1;
						moveKeyTo(dragKey, to);
					}
					dragKey = null;
					clearDropMarks();
				});
				row.appendChild(grip);
			}

			var name = document.createElement("span");
			name.className = "lnm-name";
			name.textContent = label;
			name.title = o.el ? label + "（点击打开）" : label;

			if (o.el) {
				// The WHOLE row is the "take me there" affordance, not just the
				// text: judge from the screenshot, users click the blank middle of
				// a row. Click the INNER button, never the wrapper — a wrapper-level
				// click only bubbles upward and never reaches the React handler
				// (see clickableNode). Buttons inside the row keep their own job.
				row.style.cursor = "pointer";
				row.addEventListener("click", function (ev) {
					try {
						var t = ev && ev.target;
						if (t && t.closest && t.closest("button")) return;
						var target = clickableNode(o.el);
						if (target && typeof target.click === "function") target.click();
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

			// Live self-check. "进行中 is empty" used to be undiagnosable: a moved
			// host service emptied the group with no error anywhere. One line here
			// makes the difference visible (no sessions? no status table? filtered?).
			var diagEl = document.createElement("p");
			diagEl.className = "lnm-hint lnm-diag";
			diagEl.textContent = diagText();
			panelEl.appendChild(diagEl);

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

			// "已忽略的进行中会话" — the only way back for a row removed with ×.
			var runCfg = readRunConfig();
			var dismissedIds = Object.keys(runCfg.dismissed);
			if (dismissedIds.length) {
				var secRun = document.createElement("div");
				secRun.className = "lnm-sec";
				secRun.textContent = "已忽略的进行中会话（" + dismissedIds.length + "）";
				panelEl.appendChild(secRun);

				dismissedIds.forEach(function (id) {
					var row = document.createElement("div");
					row.className = "lnm-row";
					var nm = document.createElement("span");
					nm.className = "lnm-name";
					nm.textContent = runCfg.dismissed[id];
					nm.title = "已从「进行中」移除：" + runCfg.dismissed[id];
					row.appendChild(nm);

					var back = document.createElement("button");
					back.type = "button";
					back.className = "lnm-btn";
					back.textContent = "恢复";
					back.addEventListener("click", function () {
						restoreSession(id);
						panelStatus = "已恢复 1 个会话";
						renderPanel();
					});
					row.appendChild(back);
					panelEl.appendChild(row);
				});

				var allRow = document.createElement("div");
				allRow.className = "lnm-foot";
				var backAll = document.createElement("button");
				backAll.type = "button";
				backAll.className = "lnm-btn";
				backAll.textContent = "全部恢复";
				backAll.addEventListener("click", function () {
					restoreAllSessions();
					panelStatus = "已恢复全部忽略的会话";
					renderPanel();
				});
				allRow.appendChild(backAll);
				panelEl.appendChild(allRow);
			}

			var foot = document.createElement("div");
			foot.className = "lnm-foot";

			var exp = document.createElement("button");
			exp.type = "button";
			exp.className = "lnm-btn";
			exp.textContent = "导出";
			exp.title = "把当前显隐/排序配置导出成 JSON";
			exp.addEventListener("click", function () {
				ioMode = ioMode === "export" ? null : "export";
				panelStatus = "";
				renderPanel();
			});
			foot.appendChild(exp);

			var imp = document.createElement("button");
			imp.type = "button";
			imp.className = "lnm-btn";
			imp.textContent = "导入";
			imp.title = "粘贴之前导出的 JSON 并应用";
			imp.addEventListener("click", function () {
				ioMode = ioMode === "import" ? null : "import";
				panelStatus = "";
				renderPanel();
			});
			foot.appendChild(imp);

			var prune = document.createElement("button");
			prune.type = "button";
			prune.className = "lnm-btn";
			prune.textContent = "清理失效";
			prune.title = "删除指向已不存在条目的残留设置（改过标题后遗留的旧键）";
			prune.addEventListener("click", function () {
				var n = pruneConfig();
				panelStatus = n ? "已清理 " + n + " 条失效设置" : "没有失效设置";
				renderPanel();
			});
			foot.appendChild(prune);

			var reset = document.createElement("button");
			reset.type = "button";
			reset.className = "lnm-btn";
			reset.textContent = "恢复默认";
			reset.addEventListener("click", function () {
				writeConfig({ v: 3, hidden: {}, order: [] });
				panelStatus = "已恢复默认，全部导航项可见";
				applyAll();
				renderPanel();
			});
			foot.appendChild(reset);
			panelEl.appendChild(foot);

			if (panelStatus) {
				var status = document.createElement("p");
				status.className = "lnm-status";
				status.textContent = panelStatus;
				panelEl.appendChild(status);
			}

			if (ioMode) renderIo(ioMode);
		}

		// ------------------------------------------------------------ config i/o

		function exportJson() {
			var cfg = readConfig();
			var known = readKnown();
			var run = readRunConfig();
			return JSON.stringify(
				{
					v: 3,
					exportedAt: new Date().toISOString(),
					hidden: cfg.hidden,
					order: cfg.order,
					menuKnown: known,
					running: {
						collapsed: run.collapsed === true,
						pinned: run.pinned,
						dismissed: run.dismissed
					}
				},
				null,
				2
			);
		}

		function importJson(text) {
			try {
				var o = JSON.parse(String(text || ""));
				if (!o || typeof o !== "object" || Array.isArray(o)) {
					return { ok: false, msg: "导入失败：不是 JSON 对象" };
				}
				if (o.v !== undefined && o.v !== 3) {
					return { ok: false, msg: "导入失败：版本不符（需要 v3 导出）" };
				}
				var hiddenIn = o.hidden && typeof o.hidden === "object" ? o.hidden : {};
				var order = Array.isArray(o.order)
					? o.order.filter(function (k) {
							return typeof k === "string";
					  })
					: [];
				var hidden = Object.create(null);
				Object.keys(hiddenIn).forEach(function (k) {
					if (hiddenIn[k] === true) hidden[k] = true;
				});
				var hasRun = !!(o.running && typeof o.running === "object");
				if (!Object.keys(hidden).length && !order.length && !hasRun) {
					return { ok: false, msg: "导入失败：没有可用的 hidden / order" };
				}
				writeConfig({ v: 3, hidden: hidden, order: order });
				if (o.menuKnown && typeof o.menuKnown === "object") writeKnown(o.menuKnown);
				if (hasRun) {
					writeRunConfig({
						collapsed: o.running.collapsed === true,
						pinned: Array.isArray(o.running.pinned) ? o.running.pinned : [],
						dismissed:
							o.running.dismissed && typeof o.running.dismissed === "object"
								? o.running.dismissed
								: Object.create(null)
					});
				}
				lastRunSignature = null;
				applyAll();
				return {
					ok: true,
					msg: "已导入：" + Object.keys(hidden).length + " 项隐藏 · " + order.length + " 项排序"
				};
			} catch (e) {
				return { ok: false, msg: "导入失败：" + (e && e.message ? e.message : String(e)) };
			}
		}

		function renderIo(mode) {
			if (!panelEl) return;
			var wrap = document.createElement("div");
			wrap.className = "lnm-io-wrap";

			var ta = document.createElement("textarea");
			ta.className = "lnm-io";
			ta.spellcheck = false;
			if (mode === "export") {
				ta.value = exportJson();
				ta.readOnly = true;
			} else {
				ta.value = "";
				ta.placeholder = "把之前导出的 JSON 粘贴到这里，然后点「应用」";
			}
			wrap.appendChild(ta);

			var row = document.createElement("div");
			row.className = "lnm-foot";

			if (mode === "export") {
				try {
					if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.writeText) {
						navigator.clipboard.writeText(ta.value);
					}
				} catch (e) {}
				var sel = document.createElement("button");
				sel.type = "button";
				sel.className = "lnm-btn";
				sel.textContent = "全选";
				sel.addEventListener("click", function () {
					try {
						ta.focus();
						ta.select();
					} catch (e) {
						warn("select failed", e);
					}
				});
				row.appendChild(sel);
			} else {
				var apply = document.createElement("button");
				apply.type = "button";
				apply.className = "lnm-btn";
				apply.textContent = "应用";
				apply.addEventListener("click", function () {
					var res = importJson(ta.value);
					panelStatus = res.msg;
					if (res.ok) ioMode = null;
					renderPanel();
				});
				row.appendChild(apply);
			}

			var close = document.createElement("button");
			close.type = "button";
			close.className = "lnm-btn";
			close.textContent = "收起";
			close.addEventListener("click", function () {
				ioMode = null;
				renderPanel();
			});
			row.appendChild(close);
			wrap.appendChild(row);
			panelEl.appendChild(wrap);
		}

		/**
		 * Move `key` to an absolute slot. Shared by the ↑/↓ buttons and drag & drop,
		 * so both paths write the same `order` array (one implementation, one bug
		 * surface). Returns whether anything changed.
		 */
		function moveKeyTo(key, toIndex) {
			try {
				var cfg = readConfig();
				var view = currentView();
				var order = view.order.slice();
				var from = order.indexOf(key);
				if (from === -1) return false;
				if (toIndex < 0) toIndex = 0;
				if (toIndex > order.length - 1) toIndex = order.length - 1;
				if (from === toIndex) return false;
				order.splice(from, 1);
				order.splice(toIndex, 0, key);
				cfg.order = order;
				writeConfig(cfg);
				applyAll();
				renderPanel();
				return true;
			} catch (e) {
				warn("moveKeyTo failed", e);
				return false;
			}
		}

		function moveKey(key, dir) {
			try {
				var view = currentView();
				var idx = view.order.indexOf(key);
				if (idx === -1) return;
				moveKeyTo(key, idx + dir);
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

		var mutationObserver = null;
		var observedRoot = null;
		var railRoot = null;

		/**
		 * Point the observer at the narrowest root that still contains everything
		 * we touch. Watching the rail instead of <body> is what keeps streaming
		 * chat output (a mutation per token) from re-running the whole apply pass.
		 *
		 * If the rail is not on screen yet we fall back to <body> and filter each
		 * batch by containment, so nothing is ever missed — only cheapened.
		 */
		function watchRail(root) {
			if (!mutationObserver) return;
			if (root) railRoot = root;
			var target = root || document.body;
			if (target === observedRoot) return;
			try {
				mutationObserver.disconnect();
			} catch (e) {}
			observedRoot = null;
			try {
				mutationObserver.observe(target, {
					childList: true,
					subtree: true,
					attributes: true,
					attributeFilter: ["style", "class"]
				});
				observedRoot = target;
			} catch (e) {
				warn("watchRail failed", e);
			}
		}

		function startObserver(stop) {
			// Any tree change — and any style/class rewrite — puts the saved state
			// back. The callback deliberately does NOT bail on `applying`: a React
			// re-render landing while applyAll() was still winding down used to be
			// swallowed, and that is why a hidden row could stay visible forever.
			// queueApply() debounces and applyAll() is idempotent, so no loop.
			mutationObserver = new MutationObserver(function (records) {
				if (!records || !records.length) return;
				// Watching the rail itself: every record in the batch is ours.
				// Watching <body> (rail not mounted yet): drop anything that is not
				// inside the rail, which is exactly the chat/panel noise.
				if (observedRoot === document.body && railRoot) {
					var relevant = false;
					for (var i = 0; i < records.length; i++) {
						var t = records[i].target;
						var node = t && t.nodeType === 1 ? t : t && t.parentElement ? t.parentElement : null;
						if (!node) {
							relevant = true;
							break;
						}
						if (node === railRoot || railRoot.contains(node)) {
							relevant = true;
							break;
						}
					}
					if (!relevant) return;
				}
				queueApply();
			});
			stop.push(function () {
				try {
					mutationObserver.disconnect();
				} catch (e) {}
				mutationObserver = null;
				observedRoot = null;
				railRoot = null;
			});
			var list = findPanelList();
			watchRail(list ? list.parentElement : null);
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
