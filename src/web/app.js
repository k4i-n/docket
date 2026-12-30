const token = document.querySelector('meta[name="docket-token"]').content;
const app = document.getElementById("app");
const toasts = document.querySelector(".toasts");
const newsBox = document.querySelector(".news");
const flip = (on) => (on === "1" ? "0" : "1");
const UNDO = {
  "item-done": (d) =>
    d.more === undefined ? ["item-reopen", d] : [d.id, ...d.more.split(",")].map((id) => ["item-reopen", { id }]),
  "item-snooze": (d) => ["item-reopen", d],
  "wait-close": (d) => ["wait-reopen", d],
  "wait-drop": (d) => ["wait-reopen", d],
  "draft-drop": (d) => ["draft-restore", d],
  "draft-restore": (d) => ["draft-drop", d],
  "item-ignore": (d) => ["item-unignore", d],
  "item-unignore": (d) => ["item-ignore", d],
  "item-detach": (d) => ["item-attach", d],
  pin: (d) => ["pin", { ...d, on: flip(d.on) }],
  "source-set": (d) => ["source-set", { ...d, on: flip(d.on) }],
  "step-undo": (d) => ["step-done", d],
  "step-done": (d) => ["step-undo", d],
  "step-start": (d) => ["step-unstart", d],
  "step-unstart": (d) => ["step-start", d],
  "step-remove": (d) => ["row-reopen", { row: d.did }],
  "ticket-title": (d) => ["ticket-title", { ...d, value: d.askValue }],
  "step-edit": (d) => ["step-edit", { ...d, value: d.askValue }],
  "note-rename": (d) => ["note-rename", { ...d, title: d.value, value: d.askValue }],
  "draft-rename": (d) => ["draft-rename", { ...d, label: d.value, value: d.askValue }],
  "ticket-rename": (d) => ["ticket-rename", { ...d, ticket: d.value, value: d.askValue }],
  sent: (d) => ["draft-unsent", d],
  gate: (d) => ["gate-reopen", d],
  "item-answer": (d) => ["item-unanswer", d],
  match: (d) =>
    d.answer === "yes"
      ? [
          ["draft-unsent", d],
          ["match-propose", d],
        ]
      : [["match-propose", d]],
  "wait-pinged": (d, r) => ["wait-unpinged", { ...d, pingAfter: r.before?.ping_after, pingedAt: r.before?.pinged_at }],
  "draft-later": (d, r) => ["draft-send-at", { ...d, sendAt: r.before?.send_at }],
};
let seen = null;
const unflashed = new Set();
const selected = { list: null, ticket: null };
let side = "list";
let lastUndo = null;

const NEED_ROWS = ".plate-list > li[data-key]:not(.leaving):not(.is-dim)";

function rowKey(li) {
  return li.dataset.key.replace(/^l-/, "");
}

function needRows() {
  const seenKeys = new Set();
  return [...app.querySelectorAll(NEED_ROWS)].filter((li) => {
    const key = rowKey(li);
    if (seenKeys.has(key)) return false;
    seenKeys.add(key);
    return true;
  });
}

function needKeys() {
  return new Set(needRows().map(rowKey));
}

function rowFor(key) {
  const k = CSS.escape(key);
  return app.querySelector(`.plate-list > li[data-key="l-${k}"], .needs-list > li[data-key="${k}"]`);
}

const MARK =
  '<rect width="32" height="32" rx="8" fill="#4f46e5"/><g transform="scale(1.333)" fill="none" stroke="#fff" stroke-width="1.8"><path d="M12 9.4V6.8M14.24 13.31l2.71 1.58M9.76 13.31l-2.71 1.58"/><circle cx="12" cy="12" r="2.6" fill="#fff"/><circle cx="12" cy="5" r="1.8"/><circle cx="18.5" cy="15.8" r="1.8"/><circle cx="5.5" cy="15.8" r="1.8"/></g>';

function badge(count) {
  document.title =
    count > 0 ? `(${count}) ${document.title.replace(/^\(\d+\) /, "")}` : document.title.replace(/^\(\d+\) /, "");
  const dot =
    count > 0
      ? `<circle cx="24" cy="8" r="8" fill="#dc2626"/><text x="24" y="12" font-size="11" font-family="sans-serif" font-weight="700" text-anchor="middle" fill="#fff">${count > 9 ? "9+" : count}</text>`
      : "";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">${MARK}${dot}</svg>`;
  document.querySelector('link[rel="icon"]').href = `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

let audio = null;

function unlockAudio() {
  try {
    audio ??= new AudioContext();
    if (audio.state === "suspended") audio.resume();
  } catch {}
}

function beep() {
  if (audio === null || audio.state !== "running") return;
  try {
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    osc.frequency.value = 880;
    gain.gain.setValueAtTime(0.08, audio.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + 0.25);
    osc.connect(gain).connect(audio.destination);
    osc.start();
    osc.stop(audio.currentTime + 0.25);
  } catch {}
}

function describe(li) {
  return {
    key: rowKey(li),
    tone: li.className.match(/tone-\w+/)?.[0] ?? "tone-grey",
    what: li.querySelector(".verb")?.textContent || li.closest(".tgroup")?.querySelector(".g-label")?.textContent || "",
    title: li.querySelector(".need-title")?.textContent ?? "",
  };
}

function announce(fresh) {
  if (fresh.length === 0) return;
  if (document.body.dataset.sound === "true") beep();
  showNews(fresh.map(describe));
  if (document.body.dataset.notify !== "true" || !("Notification" in window)) return;
  if (!document.hidden && document.hasFocus()) return;
  if (Notification.permission !== "granted") return;
  for (const row of news.slice(0, NEWS_SHOWN)) {
    const n = new Notification(`${row.what} · Docket`, { body: row.title, tag: row.key });
    n.onclick = () => {
      window.focus();
      openNews(row.key);
    };
  }
}

const NEWS_SHOWN = 3;
const NEWS_MS = 12000;
const news = [];
let newsTimer = null;

function showNews(rows) {
  for (const row of rows) {
    const at = news.findIndex((n) => n.key === row.key);
    if (at >= 0) news.splice(at, 1);
    news.unshift(row);
  }
  renderNews();
  armNews();
}

function renderNews() {
  newsBox.hidden = news.length === 0;
  newsBox.replaceChildren(
    ...news.slice(0, NEWS_SHOWN).map((row) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `news-row ${row.tone}`;
      b.dataset.newsKey = row.key;
      const what = document.createElement("span");
      what.className = "verb";
      what.textContent = row.what;
      const title = document.createElement("span");
      title.className = "news-title";
      title.textContent = row.title;
      b.append(what, title);
      return b;
    }),
  );
  if (news.length > NEWS_SHOWN) {
    const more = document.createElement("span");
    more.className = "news-more";
    more.textContent = `+${news.length - NEWS_SHOWN}`;
    newsBox.append(more);
  }
  const close = document.createElement("button");
  close.type = "button";
  close.className = "news-close";
  close.dataset.newsClose = "";
  close.setAttribute("aria-label", "Close");
  close.textContent = "×";
  newsBox.append(close);
}

function armNews() {
  clearTimeout(newsTimer);
  if (news.length === 0 || document.hidden || !document.hasFocus() || newsBox.matches(":hover")) return;
  newsTimer = setTimeout(clearNews, NEWS_MS);
}

function clearNews() {
  clearTimeout(newsTimer);
  news.length = 0;
  renderNews();
}

function openNews(key) {
  clearNews();
  const li = rowFor(key);
  if (li) reveal(li);
}

function flash() {
  if (document.hidden || !document.hasFocus()) return;
  for (const key of unflashed) rowFor(key)?.classList.add("fresh");
  unflashed.clear();
}

function stored(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null") ?? fallback;
  } catch {
    return fallback;
  }
}

function store(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

const LEAVE_MS = 4000;
const leaving = new Map();

function foldGroups() {
  const shut = new Set(stored("docket.closedTicketGroups", []));
  for (const g of app.querySelectorAll("details.tgroup")) g.open = !shut.has(g.dataset.group);
}

function foldFolders(scope = app) {
  const open = new Set(stored("docket.openFolders", []));
  for (const d of scope.querySelectorAll("li.folder > details")) {
    d.open = open.has(d.dataset.key);
    if (d.open) openMore(d);
  }
}

const moreKept = new Map();
const moreAsked = new Set();

function putMore(d, html) {
  const folds = [...d.querySelectorAll("li.open[data-fold-key]")].map((li) => li.dataset.foldKey);
  for (const el of [...d.children]) if (el.tagName !== "SUMMARY") el.remove();
  d.insertAdjacentHTML("beforeend", html);
  for (const key of folds) {
    const li = d.querySelector(`li[data-fold-key="${CSS.escape(key)}"]`);
    if (li) setFolded(li, true);
  }
  foldFolders(d);
}

async function openMore(d) {
  const url = d.dataset.more;
  if (!url) return;
  const key = d.dataset.key;
  const kept = moreKept.get(key);
  if (kept && d.children.length === 1) putMore(d, kept.html);
  if (kept?.url === url || moreAsked.has(url)) return;
  moreAsked.add(url);
  try {
    const r = await fetch(url, { cache: "no-store" });
    if (!r.ok) throw new Error(await r.text());
    const html = await r.text();
    moreKept.set(key, { url, html });
    const now = app.querySelector(`details[data-key="${CSS.escape(key)}"]`);
    if (now) putMore(now, html);
  } catch (error) {
    fail(error.message);
  } finally {
    moreAsked.delete(url);
  }
}

function sectionKey(key) {
  const page = location.pathname.split("/")[1] || "home";
  return `${page}:${key}`;
}

function setFold(b, folded) {
  b.setAttribute("aria-expanded", String(!folded));
  b.closest("section").classList.toggle("is-folded", folded);
}

function saveFold(b, folded) {
  const closed = new Set(stored("docket.closedSections", []));
  const key = sectionKey(b.dataset.fold);
  if (folded) closed.add(key);
  else closed.delete(key);
  store("docket.closedSections", [...closed]);
  setFold(b, folded);
}

function foldSections() {
  const closed = new Set(stored("docket.closedSections", []));
  for (const b of app.querySelectorAll("button[data-fold]")) setFold(b, closed.has(sectionKey(b.dataset.fold)));
}

function shownKeys() {
  return new Set([...app.querySelectorAll("li[data-key]")].filter((li) => !li.hidden).map((li) => li.dataset.key));
}

function leave(key) {
  leaving.set(
    key,
    setTimeout(() => {
      leaving.delete(key);
      applyTab();
    }, LEAVE_MS),
  );
}

const plateGone = new Map();

function plateRows() {
  return [...app.querySelectorAll(".plate-list > li.need[data-key]")].filter((li) => !li.hidden);
}

function groupLabel(ul) {
  return ul.closest("details")?.dataset.group ?? "";
}

function keepLeftPlateRows(before) {
  const now = new Set(plateRows().map((li) => li.dataset.key));
  for (const key of plateGone.keys()) if (now.has(key)) plateGone.delete(key);
  for (const { li, after, group } of before) {
    const key = li.dataset.key;
    if (now.has(key)) continue;
    if (!plateGone.has(key)) {
      plateGone.set(key, Date.now());
      setTimeout(refresh, LEAVE_MS + 50);
    }
    if (Date.now() - plateGone.get(key) >= LEAVE_MS) continue;
    const anchor = after === null ? null : app.querySelector(`.plate-list > li[data-key="${CSS.escape(after)}"]`);
    const ul = [...app.querySelectorAll("ul.plate-list")].find((u) => groupLabel(u) === group);
    if (anchor === null && ul === undefined) continue;
    li.classList.add("leaving");
    for (const b of li.querySelectorAll("button, summary")) b.setAttribute("disabled", "");
    if (anchor !== null) anchor.after(li);
    else ul.prepend(li);
  }
}

function stay(key) {
  clearTimeout(leaving.get(key));
  leaving.delete(key);
}

function applyWorkspace() {
  const ws = stored("docket.ws", null);
  for (const li of app.querySelectorAll("li[data-ws]"))
    li.classList.toggle("ws-hidden", ws !== null && li.dataset.ws !== ws);
  app.querySelector(".ws-on")?.remove();
  if (ws === null) return;
  const chip = document.createElement("button");
  chip.type = "button";
  chip.className = "src ws-on";
  chip.dataset.wsFilter = ws;
  chip.title = "Show every workspace";
  chip.textContent = `Slack: ${ws} ×`;
  app.querySelector(".sources")?.prepend(chip);
}

function afterRender(first, shown) {
  foldGroups();
  foldSections();
  foldFolders();
  applyTab(shown);
  applyWorkspace();
  const keys = needKeys();
  const section = app.querySelector("[data-needs-count]");
  badge(section ? Number(section.dataset.needsCount) : 0);
  const listed = app.querySelector('main.split[data-tab="inbox"]') !== null;
  if (seen !== null && !first && listed) {
    const fresh = needRows().filter((li) => (!li.hidden || li.closest(".plate-list")) && !seen.has(rowKey(li)));
    for (const li of fresh) unflashed.add(rowKey(li));
    announce(fresh);
  }
  flash();
  if (listed) seen = keys;
  for (const pane of ["list", "ticket"]) markedRow(pane)?.classList.add("sel");
  applyPane();
  tick();
}

function markedRow(pane) {
  const scope = paneOf(pane);
  const key = selected[pane];
  const picked = key ? scope?.querySelector(`li[data-key="${CSS.escape(key)}"]`) : null;
  if (picked || pane === "ticket") return picked;
  const opened = [...(scope?.querySelectorAll("li[data-open]") ?? [])].filter((li) => shows(li) === shownNow());
  return opened.find((li) => li.dataset.open === `/${location.search}`) ?? opened[0] ?? null;
}

function targetOf(search) {
  const q = new URLSearchParams(search);
  return q.get("item") ? `item ${q.get("item")}` : `ticket ${q.get("t") ?? ""}`;
}

function shows(li) {
  return targetOf(li.dataset.open.split("?")[1]);
}

function shownNow() {
  const main = app.querySelector("main.split");
  return main?.dataset.item ? `item ${main.dataset.item}` : `ticket ${main?.dataset.ticket ?? ""}`;
}

function followShown(target) {
  const row = selected.list && markedRow("list");
  if (row?.dataset.open && shows(row) !== target) selected.list = null;
}

function anchorIn(box, top) {
  let below = null;
  let above = null;
  for (const e of box.querySelectorAll("li[data-key], li[data-anchor]")) {
    const r = e.getBoundingClientRect();
    if (r.height === 0 || r.bottom <= top) continue;
    if (r.top >= top) {
      if (!below || r.top < below.top || (r.top === below.top && r.height < below.height))
        below = { e, top: r.top, height: r.height };
    } else if (!above || r.top > above.top) above = { e, top: r.top, height: r.height };
  }
  const found = below ?? above;
  if (!found) return null;
  const by = found.e.dataset.anchor !== undefined ? "data-anchor" : "data-key";
  return { by, id: found.e.getAttribute(by), offset: found.top - top };
}

function scrollBoxes() {
  const boxes = [...app.querySelectorAll("[data-keep-scroll][data-key]")].map((e) => ({
    key: e.dataset.key,
    top: e.getBoundingClientRect().top,
    scroll: e.scrollTop,
    anchor: anchorIn(e, e.getBoundingClientRect().top),
  }));
  const page = document.scrollingElement;
  const pageAnchor = page.scrollHeight > page.clientHeight ? anchorIn(app, 0) : null;
  return { boxes, page: pageAnchor };
}

function holdAnchor(box, anchor, top) {
  if (!anchor) return;
  const e = box.querySelector(`[${anchor.by}="${CSS.escape(anchor.id)}"]`);
  if (!e) return;
  return e.getBoundingClientRect().top - top - anchor.offset;
}

function keepScroll(saved) {
  for (const s of saved.boxes) {
    const box = app.querySelector(`[data-keep-scroll][data-key="${CSS.escape(s.key)}"]`);
    if (!box) continue;
    box.scrollTop = s.scroll;
    const shift = holdAnchor(box, s.anchor, box.getBoundingClientRect().top);
    if (shift) box.scrollTop += shift;
  }
  const shift = holdAnchor(app, saved.page, 0);
  if (shift) document.scrollingElement.scrollTop += shift;
}

let busy = false;
let again = false;
let dragging = null;
let refreshAfterDrag = false;

const BLOCKS = "header.top, .home-tabs, .list-body, .tpane > *, aside.drawer";
let drawn = null;

function blocksIn(root) {
  return [...root.querySelectorAll(BLOCKS)].filter((e) => !e.parentElement?.closest(BLOCKS));
}

function parsed(html) {
  const page = document.createElement("template");
  page.innerHTML = html;
  const blocks = blocksIn(page.content);
  const texts = blocks.map((b) => b.outerHTML);
  for (const b of blocks) b.replaceWith(document.createComment("block"));
  return { shell: page.innerHTML, blocks, texts };
}

// A block the server sent unchanged stays as it is, unless it holds rows kept on screen past their time.
function draw(html) {
  const next = parsed(html);
  const live = blocksIn(app);
  if (drawn === null || drawn.shell !== next.shell || live.length !== next.blocks.length) app.innerHTML = html;
  else
    for (const [i, block] of next.blocks.entries())
      if (drawn.texts[i] !== next.texts[i] || live[i].querySelector(".leaving")) live[i].replaceWith(block);
  drawn = { shell: next.shell, texts: next.texts };
  for (const name of ["sel", "hl", "fresh"]) for (const e of app.querySelectorAll(`.${name}`)) e.classList.remove(name);
}

async function refresh() {
  if (app.querySelector("[data-still]")) return;
  if (dragging || resizing) {
    refreshAfterDrag = true;
    return;
  }
  if (busy) {
    again = true;
    return;
  }
  busy = true;
  try {
    const params = new URLSearchParams(location.search);
    params.set("part", "1");
    const r = await fetch(`${location.pathname}?${params}`, { cache: "no-store" });
    if (!r.ok) return;
    const html = await r.text();
    const open = new Map([...app.querySelectorAll("details[data-key]")].map((d) => [d.dataset.key, d.open]));
    const folds = new Set([...app.querySelectorAll("li.open[data-fold-key]")].map((li) => li.dataset.foldKey));
    const revealed = new Set(
      [...app.querySelectorAll('[data-reveal][aria-expanded="true"]')].map((b) => b.dataset.reveal),
    );
    const scroll = scrollBoxes();
    const box = app.querySelector("[data-search-box]");
    const query = box?.value ?? "";
    const everywhere = app.querySelector("[data-search-all]")?.checked;
    const boxFocused = document.activeElement === box;
    const caret = box?.selectionStart ?? null;
    const focusKey = document.activeElement?.closest?.("[data-key]")?.dataset.key;
    const shown = shownKeys();
    const plateBefore = plateRows().map((li) => ({
      li,
      after: li.previousElementSibling?.dataset.key ?? null,
      group: groupLabel(li.parentElement),
    }));
    draw(html);
    keepLeftPlateRows(plateBefore);
    for (const d of app.querySelectorAll("details[data-key]"))
      if (open.has(d.dataset.key)) {
        d.open = open.get(d.dataset.key);
        if (d.open) openMore(d);
      }
    for (const li of app.querySelectorAll("li[data-fold-key]")) if (folds.has(li.dataset.foldKey)) setFolded(li, true);
    for (const b of app.querySelectorAll("[data-reveal]")) if (revealed.has(b.dataset.reveal)) setRevealed(b, true);
    keepScroll(scroll);
    const newSwitch = app.querySelector("[data-search-all]");
    if (newSwitch && everywhere !== undefined) newSwitch.checked = everywhere;
    const newBox = app.querySelector("[data-search-box]");
    if (newBox && query !== "") {
      newBox.value = query;
      if (boxFocused) {
        newBox.focus();
        if (caret !== null) newBox.setSelectionRange(caret, caret);
        showResults(lastResults);
        runSearch(query, true);
      }
    }
    if (focusKey && !boxFocused && document.activeElement === document.body)
      app.querySelector(`[data-key="${CSS.escape(focusKey)}"] button`)?.focus({ preventScroll: true });
    const jumping = highlight !== null;
    afterRender(false, shown);
    if (!jumping) keepScroll(scroll);
    closePairOnNewPhone();
  } finally {
    busy = false;
    if (again) {
      again = false;
      refresh();
    }
  }
}

function fail(text) {
  toast(text, "toast", 7000);
}

function toast(text, className, ms) {
  const el = document.createElement("div");
  el.className = className;
  el.textContent = text;
  toasts.append(el);
  setTimeout(() => el.remove(), ms);
}

function closeMenus(except) {
  for (const d of app.querySelectorAll("details.menu[open]")) if (d !== except) d.open = false;
}

const CHECK_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
const e = encodeURIComponent;
const later = (d) => (d.for ? { for: d.for } : {});
const ROUTES = {
  sent: (d) => ["POST", `/tickets/${e(d.ticket)}/drafts/${e(d.label)}/posted`, {}],
  "draft-unsent": (d) => ["POST", `/tickets/${e(d.ticket)}/drafts/${e(d.label)}/unposted`, {}],
  "draft-send-at": (d) => [
    "POST",
    `/tickets/${e(d.ticket)}/drafts/${e(d.label)}/send-at`,
    { send_at: d.sendAt ?? undefined },
  ],
  "match-propose": (d) => [
    "POST",
    `/tickets/${e(d.ticket)}/drafts/${e(d.label)}/match`,
    { sent_text: d.text, sent_ref: d.ref },
  ],
  "gate-reopen": (d) => ["POST", `/tickets/${e(d.ticket)}/gate/reopen`, {}],
  "item-attach": (d) => ["POST", `/items/${e(d.id)}/attach`, { ticket: d.ticket ?? d.value }],
  "ticket-new": (d) => ["POST", "/tickets", { id: d.value, title: d.title }],
  "step-done": (d) => ["POST", `/tickets/${e(d.ticket)}/steps/${e(d.n)}/done`, {}],
  "wait-unpinged": (d) => [
    "POST",
    `/waits/${e(d.id)}/unpinged`,
    { ping_after: d.pingAfter ?? undefined, pinged_at: d.pingedAt ?? undefined },
  ],
  "draft-later": (d) => ["POST", `/tickets/${e(d.ticket)}/drafts/${e(d.label)}/later`, later(d)],
  match: (d) => ["POST", `/tickets/${e(d.ticket)}/drafts/${e(d.label)}/match`, { answer: d.answer }],
  gate: (d) => ["POST", `/tickets/${e(d.ticket)}/gate`, { answer: d.answer, did: d.did }],
  pin: (d) => ["PUT", `/pins/${e(d.row)}`, { on: d.on === "1" }],
  "item-done": (d) => ["POST", `/items/${e(d.id)}/close`, { more: d.more?.split(",") }],
  "item-snooze": (d) => ["POST", `/items/${e(d.id)}/snooze`, later(d)],
  "item-reopen": (d) => ["POST", `/items/${e(d.id)}/reopen`, {}],
  "item-ignore": (d) => ["POST", `/items/${e(d.id)}/ignore`, {}],
  "item-unignore": (d) => ["POST", `/items/${e(d.id)}/unignore`, {}],
  "item-answer": (d) => ["POST", `/items/${e(d.id)}/answer`, { answer: d.answer }],
  "item-unanswer": (d) => ["POST", `/items/${e(d.id)}/unanswer`, {}],
  "wait-close": (d) => ["POST", `/waits/${e(d.id)}/close`, {}],
  "wait-pinged": (d) => ["POST", `/waits/${e(d.id)}/pinged`, later(d)],
  "wait-reopen": (d) => ["POST", `/waits/${e(d.id)}/reopen`, {}],
  "wait-drop": (d) => ["POST", `/waits/${e(d.id)}/drop`, {}],
  config: (d) => ["PUT", `/config/${e(d.key)}`, { value: JSON.parse(d.value) }],
  "ticket-title": (d) => ["PATCH", `/tickets/${e(d.ticket)}`, { title: d.value }],
  "ticket-rename": (d) => ["POST", `/tickets/${e(d.ticket)}/rename`, { to: d.value }],
  "ticket-merge": (d) => ["POST", `/tickets/${e(d.ticket)}/merge`, { into: d.value }],
  "ticket-delete": (d) => ["POST", `/tickets/${e(d.ticket)}/delete`, {}],
  "step-edit": (d) => ["PATCH", `/tickets/${e(d.ticket)}/steps/${e(d.n)}`, { title: d.value }],
  "step-undo": (d) => ["POST", `/tickets/${e(d.ticket)}/steps/${e(d.n)}/undo`, {}],
  "step-unstart": (d) => ["POST", `/tickets/${e(d.ticket)}/steps/${e(d.n)}/undo`, {}],
  "step-start": (d) => ["POST", `/tickets/${e(d.ticket)}/steps/${e(d.n)}/start`, {}],
  "step-remove": (d) => ["POST", `/tickets/${e(d.ticket)}/steps/${e(d.n)}/remove`, {}],
  "row-reopen": (d) => ["POST", "/rows/reopen", { row: d.row }],
  "row-later": (d) => ["POST", "/rows/later", { row: d.row, ...later(d) }],
  "note-rename": (d) => ["POST", `/tickets/${e(d.ticket)}/notes/${e(d.title)}/rename`, { to: d.value }],
  "note-remove": (d) => ["POST", `/tickets/${e(d.ticket)}/notes/${e(d.title)}/remove`, {}],
  "draft-rename": (d) => ["POST", `/tickets/${e(d.ticket)}/drafts/${e(d.label)}/rename`, { to: d.value }],
  "draft-remove": (d) => ["POST", `/tickets/${e(d.ticket)}/drafts/${e(d.label)}/remove`, {}],
  "draft-drop": (d) => ["POST", `/tickets/${e(d.ticket)}/drafts/${e(d.label)}/drop`, {}],
  "draft-restore": (d) => ["POST", `/tickets/${e(d.ticket)}/drafts/${e(d.label)}/restore`, {}],
  "item-detach": (d) => ["POST", `/items/${e(d.id)}/detach`, {}],
  "source-set": (d) => ["PATCH", `/sources/${e(d.name)}`, { on: d.on === "1" }],
  "source-fetch": (d) => ["POST", "/fetch", { source: d.name }],
  "source-remove": (d) => ["POST", `/sources/${e(d.name)}/remove`, {}],
  "slack-add": (d) => ["POST", "/slack/workspaces", { name: d.value }],
  sync: (d) => ["POST", "/sync", { what: d.what }],
  backup: () => ["POST", "/backups", {}],
  pair: () => ["POST", "/pair", {}],
  unpair: () => ["POST", "/pair/reset", {}],
  "away-test": () => ["POST", "/away/test", {}],
  "skip-from-query": (d) => ["POST", `/config/${e(d.key)}/skip-repos`, {}],
  "away-remove": () => ["POST", "/away/remove", {}],
};

async function api(method, path, body) {
  const r = await fetch(`/api/v1${path}`, {
    method,
    cache: "no-store",
    headers: {
      authorization: `Bearer ${token}`,
      "x-docket-actor": "human",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) throw new Error((await r.json().catch(() => null))?.error || `${r.status}`);
  return r;
}

function post(act, data) {
  const [method, path, body] = ROUTES[act](data);
  return api(method, path, body);
}

function undoSteps(name, data, result) {
  const make = UNDO[name];
  if (!make) return null;
  const out = make(data, result ?? {});
  return Array.isArray(out[0]) ? out : [out];
}

function keep(key, value) {
  try {
    sessionStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

function offerUndo(steps) {
  lastUndo = steps ? () => runUndo(steps) : null;
}

async function runUndo(steps) {
  try {
    for (const [name, data] of steps) await post(name, data);
    const data = steps[steps.length - 1][1];
    if (data.go !== undefined) location.href = data.go.replace("{value}", encodeURIComponent(data.value ?? ""));
  } catch (error) {
    fail(error.message);
  }
}

function pendingUndo() {
  try {
    const raw = sessionStorage.getItem("docket.undo");
    sessionStorage.removeItem("docket.undo");
    const steps = raw ? JSON.parse(raw) : null;
    if (steps) offerUndo(steps);
  } catch {}
}

function appDialog() {
  const found = document.querySelector("dialog.app-dialog");
  if (found) return found;
  const dialog = document.createElement("dialog");
  dialog.className = "app-dialog";
  dialog.innerHTML =
    '<form method="dialog"><label class="ad-label" for="ad-input"></label><input id="ad-input" class="ad-input" autocomplete="off" spellcheck="false"><ul class="ad-list" role="listbox"></ul><div class="ad-foot"><button type="button" data-ad-cancel>Cancel</button><button class="primary">OK</button></div></form>';
  document.body.append(dialog);
  return dialog;
}

function pickRow(t) {
  const li = document.createElement("li");
  li.setAttribute("role", "option");
  li.dataset.id = t.id;
  const id = document.createElement("b");
  id.className = "ad-id";
  id.textContent = t.id;
  const title = document.createElement("span");
  title.className = "ad-title";
  title.textContent = t.title ?? "";
  li.append(id, title);
  return li;
}

function newTicketRow(id) {
  const li = document.createElement("li");
  li.setAttribute("role", "option");
  li.className = "ad-new";
  li.dataset.create = id;
  const title = document.createElement("span");
  title.className = "ad-title";
  title.textContent = "New ticket";
  const name = document.createElement("b");
  name.className = "ad-id";
  name.textContent = id;
  li.append(name, title);
  return li;
}

function picked(row) {
  return row.dataset.create === undefined ? row.dataset.id : { create: row.dataset.create };
}

function ask(label, { value = "", input = true, pick = false } = {}) {
  const dialog = appDialog();
  const form = dialog.querySelector("form");
  const field = dialog.querySelector(".ad-input");
  const list = dialog.querySelector(".ad-list");
  dialog.querySelector(".ad-label").textContent = label;
  dialog.classList.toggle("is-pick", pick);
  field.hidden = !input;
  field.value = value;
  list.hidden = !pick;
  list.replaceChildren();
  let options = [];
  let active = 0;
  const rows = () => [...list.children];
  const mark = () => {
    rows().forEach((li, i) => {
      li.classList.toggle("on", i === active);
      li.setAttribute("aria-selected", String(i === active));
    });
    rows()[active]?.scrollIntoView({ block: "nearest" });
  };
  const render = () => {
    const words = field.value.toLowerCase().split(/\s+/).filter(Boolean);
    const hits = options.filter((t) => words.every((w) => `${t.id} ${t.title ?? ""}`.toLowerCase().includes(w)));
    const typed = field.value.trim();
    const fresh = typed !== "" && !/\s/.test(typed) && !options.some((t) => t.id.toLowerCase() === typed.toLowerCase());
    active = 0;
    list.replaceChildren(...hits.map(pickRow), ...(fresh ? [newTicketRow(typed)] : []));
    mark();
  };
  return new Promise((resolve) => {
    const listeners = [];
    const on = (el, type, fn) => {
      el.addEventListener(type, fn);
      listeners.push(() => el.removeEventListener(type, fn));
    };
    const finish = (result) => {
      for (const off of listeners) off();
      dialog.close();
      resolve(result);
    };
    on(form, "submit", (e) => {
      e.preventDefault();
      if (!input) return finish(true);
      if (!pick) return finish(field.value.trim() || null);
      const row = rows()[active];
      if (row) finish(picked(row));
    });
    on(dialog, "cancel", (e) => {
      e.preventDefault();
      finish(null);
    });
    on(dialog, "click", (e) => {
      const row = e.target.closest(".ad-list li");
      if (row) finish(picked(row));
      else if (e.target === dialog || e.target.closest("[data-ad-cancel]")) finish(null);
    });
    if (pick) {
      on(field, "input", render);
      on(field, "keydown", (e) => {
        if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
        e.preventDefault();
        const n = rows().length;
        if (n === 0) return;
        active = (active + (e.key === "ArrowDown" ? 1 : -1) + n) % n;
        mark();
      });
      api("GET", "/tickets")
        .then((r) => r.json())
        .then((list) => {
          options = list;
          render();
        })
        .catch((error) => fail(error.message));
    }
    dialog.showModal();
    if (input) field.select();
    else form.querySelector("button.primary").focus();
  });
}

async function act(button) {
  const data = { ...button.dataset };
  const name = data.act;
  closeMenus();
  let create = false;
  if (data.ask !== undefined) {
    const answer = await ask(data.ask, { value: data.askValue ?? "", pick: data.pick === "ticket" });
    create = typeof answer === "object" && answer !== null;
    const value = (create ? answer.create : answer)?.trim();
    if (!value || value === data.askValue) return;
    data.value = value;
  }
  if (data.confirm !== undefined && !(await ask(data.confirm, { input: false }))) return;
  button.classList.add("busy");
  try {
    if (create) await post("ticket-new", data);
    const r = await post(name, data);
    const result = await r.json().catch(() => ({}));
    if (create) {
      navigate(`/?${new URLSearchParams({ tab: homeState().tab || "inbox", t: data.value })}`, "ticket");
      return;
    }
    const steps = undoSteps(name, data, result);
    if (name === "item-detach") {
      offerUndo(steps);
      navigate(`/?${new URLSearchParams({ tab: homeState().tab || "inbox", item: data.id })}`, "ticket");
      return;
    }
    if (data.go !== undefined) {
      if (steps) keep("docket.undo", steps);
      location.href = data.go.replace("{value}", encodeURIComponent(data.value ?? ""));
      return;
    }
    if (name === "pair") showPair(result);
    if (name !== "sync") offerUndo(steps);
  } catch (error) {
    fail(error.message);
  } finally {
    button.classList.remove("busy");
  }
}

let pairTimer = null;
let pairPhones = 0;

const phoneCount = () => Number(app.querySelector("[data-phones]")?.dataset.phones ?? 0);

function pairDialog() {
  const found = document.querySelector("dialog.pair-dialog");
  if (found) return found;
  const dialog = document.createElement("dialog");
  dialog.className = "pair-dialog";
  dialog.setAttribute("aria-label", "Pair a phone");
  dialog.innerHTML =
    '<div class="pair-qr"></div><div class="pair-foot"><span class="pair-count"></span><button type="button" data-pair-close>Close</button></div>';
  dialog.addEventListener("close", () => {
    clearInterval(pairTimer);
    pairTimer = null;
  });
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog || e.target.closest("[data-pair-close]")) dialog.close();
  });
  document.body.append(dialog);
  return dialog;
}

function showPair(result) {
  const dialog = pairDialog();
  dialog.querySelector(".pair-qr").innerHTML = result.qr;
  const count = dialog.querySelector(".pair-count");
  const end = Date.now() + result.seconds * 1000;
  const countDown = () => {
    const left = Math.max(0, Math.ceil((end - Date.now()) / 1000));
    count.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
    if (left === 0) dialog.close();
  };
  clearInterval(pairTimer);
  pairPhones = phoneCount();
  pairTimer = setInterval(countDown, 250);
  countDown();
  if (!dialog.open) dialog.showModal();
}

function closePairOnNewPhone() {
  if (pairTimer !== null && phoneCount() > pairPhones) document.querySelector("dialog.pair-dialog")?.close();
}

function tick() {
  const sync = app.querySelector(".sync[data-started]");
  const b = sync?.querySelector(".sync-btn");
  if (!sync || !b) return;
  const s = Math.max(0, Math.floor((Date.now() - Date.parse(sync.dataset.started)) / 1000));
  const label = `Syncing ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  b.title = label;
  b.setAttribute("aria-label", label);
}
setInterval(tick, 1000);

function currentTab(bar) {
  const buttons = [...bar.querySelectorAll("[data-tab]")].filter((b) => !b.disabled);
  const saved = stored(`docket.tab.${bar.dataset.tabs}`, null);
  if (buttons.some((b) => b.dataset.tab === saved)) return saved;
  return bar.classList.contains("stack") ? null : buttons[0]?.dataset.tab;
}

function applyTab(shown = new Set()) {
  for (const bar of app.querySelectorAll("[data-tabs]")) {
    const buttons = [...bar.querySelectorAll("[data-tab]")];
    const current = currentTab(bar);
    for (const b of buttons) {
      const on = current !== null && b.dataset.tab === current;
      b.classList.toggle("on", on);
      b.setAttribute("aria-selected", String(on));
    }
    for (const el of bar.closest("section")?.querySelectorAll("[data-tab-panel]") ?? []) {
      const key = el.dataset.key;
      const out = current !== null && !el.dataset.tabPanel.split(" ").includes(current);
      if (!out) stay(key);
      else if (shown.has(key) && !leaving.has(key)) leave(key);
      const stays = out && leaving.has(key);
      el.hidden = out && !stays;
      el.classList.toggle("leaving", stays);
    }
    for (const li of bar.closest("section")?.querySelectorAll("li[data-need-group]") ?? [])
      li.classList.toggle("filter-out", current !== null && li.dataset.needGroup !== current);
  }
}

let lastResults = [];
let activeHit = 0;
let searchTimer = null;
let searchSeq = 0;

function withQuery(text, query) {
  if (/[\uE000\uE001]/.test(text)) return text;
  const words = query.match(/[\p{L}\p{N}_-]+/gu) ?? [];
  if (words.length === 0) return text;
  return text.replace(new RegExp(`(${words.join("|")})`, "giu"), "\uE000$1\uE001");
}

function marked(text) {
  const out = document.createDocumentFragment();
  for (const [i, part] of text.split(/[\uE000\uE001]/).entries()) {
    if (part === "") continue;
    if (i % 2 === 1) {
      const m = document.createElement("mark");
      m.textContent = part;
      out.append(m);
    } else out.append(part);
  }
  return out;
}

function showResults(results) {
  const pop = app.querySelector(".search-pop");
  if (!pop) return;
  lastResults = results;
  activeHit = Math.min(activeHit, Math.max(results.length - 1, 0));
  pop.replaceChildren();
  if (results.length === 0) {
    const none = document.createElement("div");
    none.className = "hit-none";
    none.textContent = "No matches";
    pop.append(none);
  }
  results.forEach((r, i) => {
    const a = document.createElement("a");
    a.className = `hit${i === activeHit ? " on" : ""}`;
    a.setAttribute("role", "option");
    if (r.href) a.href = r.href;
    const kind = document.createElement("span");
    kind.className = "hit-kind";
    kind.textContent = r.kind;
    const main = document.createElement("span");
    main.className = "hit-main";
    const title = document.createElement("span");
    title.className = "hit-title";
    title.append(marked(withQuery(r.title, app.querySelector("[data-search-box]")?.value ?? "")));
    main.append(title);
    if (r.sub) {
      const sub = document.createElement("span");
      sub.className = "hit-sub";
      sub.append(marked(r.sub));
      main.append(sub);
    }
    const tid = document.createElement("span");
    tid.className = "hit-tid";
    tid.textContent = r.ticket ?? "";
    a.append(kind, main, tid);
    const row = document.createElement("div");
    row.className = "hit-row";
    row.append(a);
    if (r.out) {
      const out = document.createElement("a");
      out.className = "hit-out";
      out.href = r.out;
      out.target = "_blank";
      out.rel = "noreferrer";
      out.title = "Open in a new tab";
      out.textContent = "↗";
      row.append(out);
    }
    pop.append(row);
  });
  pop.hidden = false;
}

function hideResults() {
  const pop = app.querySelector(".search-pop");
  if (pop) pop.hidden = true;
}

function openTicket() {
  return app.querySelector("main.split")?.dataset.ticket ?? app.querySelector("article.tpane")?.dataset.ticket ?? null;
}

async function runSearch(q, keepActive = false) {
  const seq = ++searchSeq;
  if (q.trim() === "") {
    lastResults = [];
    hideResults();
    return;
  }
  const everywhere = app.querySelector("[data-search-all]")?.checked ?? true;
  const ticket = openTicket();
  const only = !everywhere && ticket ? `&ticket=${encodeURIComponent(ticket)}` : "";
  const r = await api("GET", `/find?q=${encodeURIComponent(q)}${only}`).catch(() => null);
  if (!r || seq !== searchSeq) return;
  if (!keepActive) activeHit = 0;
  showResults(await r.json());
}

function searchKey(e) {
  const hits = [...app.querySelectorAll(".search-pop .hit")];
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    if (hits.length === 0) return;
    activeHit = (activeHit + (e.key === "ArrowDown" ? 1 : -1) + hits.length) % hits.length;
    hits.forEach((h, i) => {
      h.classList.toggle("on", i === activeHit);
    });
    hits[activeHit].scrollIntoView({ block: "nearest" });
  } else if (e.key === "Enter") {
    e.preventDefault();
    const hit = hits[activeHit];
    if (hit?.href) {
      hideResults();
      openHref(hit.getAttribute("href"), true);
    }
  } else if (e.key === "Escape") {
    if (e.target.value !== "") {
      e.target.value = "";
      runSearch("");
    } else e.target.blur();
  }
}

const onHome = () => location.pathname === "/" && app.querySelector("main.split") !== null;
let showPane = "list";
let highlight = null;

function homeState() {
  const q = new URLSearchParams(location.search);
  return { tab: q.get("tab") ?? "", t: q.get("t") ?? "", item: q.get("item") ?? "" };
}

function navigate(href, pane = showPane) {
  const url = new URL(href, location.href);
  showPane = pane;
  highlight = url.searchParams.get("row");
  followShown(targetOf(url.search));
  history.pushState(null, "", `${url.pathname}${url.search}`);
  refresh();
}

function ticketHref(id) {
  const q = new URLSearchParams({ tab: homeState().tab || "inbox", t: id });
  return `/?${q}`;
}

function applyPane() {
  const main = app.querySelector("main.split");
  if (main) main.dataset.show = showPane;
  if (highlight === null) return;
  const row = `.pane-ticket [data-key="${CSS.escape(highlight)}"]`;
  highlight = null;
  const li = app.querySelector(row);
  if (li) highlightRow(li);
  else highlightHandled(row);
}

async function highlightHandled(row) {
  const handled = app.querySelector(".pane-ticket details.handled");
  if (!handled) return;
  await openMore(handled);
  const li = app.querySelector(row);
  if (!li) return;
  handled.open = true;
  highlightRow(li);
}

function highlightRow(li) {
  li.classList.add("hl");
  li.scrollIntoView({ block: "center" });
}

function openHref(href, newTab) {
  if (!href) return;
  const page = /^\/t\/([^/]+)$/.exec(href);
  if (page && onHome()) navigate(ticketHref(decodeURIComponent(page[1])), "ticket");
  else if (href.startsWith("/?") && onHome()) navigate(href, "ticket");
  else if (href.startsWith("/")) location.href = href;
  else if (/^https?:/.test(href) && newTab) window.open(href, "_blank", "noopener");
  else location.href = href;
}

function paneOf(pane) {
  if (pane === "ticket") return app.querySelector(".pane-ticket");
  return app.querySelector(".pane-list") ?? app;
}

function rows(pane = side) {
  const scope =
    (pane === "ticket" ? app.querySelector(".pane-ticket") : app.querySelector(".pane-list .list-body")) ?? app;
  return [
    ...scope.querySelectorAll(
      ".needs-list > li[data-key], .ticket-list > li[data-key], .log-list > li[data-open], .steps > li[data-key]",
    ),
  ].filter((li) => li.checkVisibility());
}

function switchSide(to) {
  if (to === side) return;
  if (to === "ticket") {
    followShown(shownNow());
    for (const s of paneOf("list").querySelectorAll(".sel")) s.classList.remove("sel");
    markedRow("list")?.classList.add("sel");
  }
  side = to;
  const list = rows();
  select(list.find((li) => li.dataset.key === selected[to]) ?? list[0]);
}

function select(li) {
  if (li) side = li.closest(".pane-ticket") ? "ticket" : "list";
  for (const s of paneOf(side)?.querySelectorAll(".sel") ?? []) s.classList.remove("sel");
  selected[side] = li?.dataset.key ?? null;
  if (!li) return;
  li.classList.add("sel");
  li.scrollIntoView({ block: "nearest" });
}

function setFolded(li, open) {
  li.classList.toggle("open", open);
  const caret = li.querySelector(":scope > .n-caret");
  if (!caret) return;
  caret.setAttribute("aria-expanded", String(open));
  caret.setAttribute("aria-label", open ? "Show less" : "Show more");
}

function setRevealed(button, open) {
  button.setAttribute("aria-expanded", String(open));
  const body = button
    .closest(".set-control")
    ?.querySelector(`[data-reveal-body="${CSS.escape(button.dataset.reveal)}"]`);
  if (body) body.hidden = !open;
}

function toggleFolded(li) {
  setFolded(li, !li.classList.contains("open"));
}

function reveal(li) {
  for (let d = li.closest("details"); d; d = d.parentElement?.closest("details")) d.open = true;
  li.hidden = false;
  hideResults();
  select(li);
}

function selectFromHash() {
  const key = decodeURIComponent(location.hash.slice(1));
  if (!key.startsWith("item-")) return;
  const li = rowFor(key);
  if (li) reveal(li);
}

window.addEventListener("hashchange", selectFromHash);
selectFromHash();
pendingUndo();

async function saveConfig(key, value, el) {
  if (key === "notifyNew" && value === "true" && "Notification" in window && Notification.permission === "default") {
    Notification.requestPermission();
  }
  try {
    await post("config", { key, value });
    if (key === "theme") {
      const theme = JSON.parse(value);
      if (theme === "system") document.documentElement.removeAttribute("data-theme");
      else document.documentElement.dataset.theme = theme;
    }
    if (key === "notifyNew" || key === "notifySound")
      document.body.dataset[key === "notifyNew" ? "notify" : "sound"] = value;
  } catch (error) {
    fail(error.message);
    if (el) el.classList.add("invalid");
  }
}

document.addEventListener("pointerdown", unlockAudio);
document.addEventListener("keydown", unlockAudio);

document.addEventListener(
  "error",
  (e) => {
    if (e.target instanceof HTMLImageElement && e.target.classList.contains("avatar")) e.target.classList.add("broken");
  },
  true,
);

function openDay(date) {
  const q = new URLSearchParams(location.search);
  q.set("panel", "log");
  if (date === "") q.delete("day");
  else q.set("day", date);
  history.pushState(null, "", `/?${q}`);
  refresh();
}

function cellValue(text) {
  const n = Number(text.replaceAll(",", ""));
  return text.trim() === "" || Number.isNaN(n) ? null : n;
}

function sortTable(b) {
  const th = b.closest("th");
  const col = [...th.parentElement.children].indexOf(th);
  const dir = b.dataset.sort === "asc" ? "desc" : "asc";
  for (const other of th.parentElement.querySelectorAll("[data-sort]")) other.dataset.sort = "";
  b.dataset.sort = dir;
  const body = th.closest("table").tBodies[0];
  const text = (tr) => tr.cells[col]?.textContent ?? "";
  const rows = [...body.rows].sort((x, y) => {
    const a = cellValue(text(x));
    const c = cellValue(text(y));
    const order = a !== null && c !== null ? a - c : text(x).localeCompare(text(y), undefined, { numeric: true });
    return dir === "asc" ? order : -order;
  });
  body.append(...rows);
}

document.addEventListener("click", async (e) => {
  closeMenus(e.target.closest("details.menu"));
  if (!e.target.closest(".search")) hideResults();
  if (e.metaKey || e.ctrlKey || e.shiftKey) return;
  const revealButton = e.target.closest("[data-reveal]");
  if (revealButton) {
    setRevealed(revealButton, revealButton.getAttribute("aria-expanded") !== "true");
    return;
  }
  const tab = e.target.closest("a[data-home-tab]");
  if (tab) {
    e.preventDefault();
    navigate(tab.getAttribute("href"), "list");
    return;
  }
  if (e.target.closest("[data-pane-back]")) {
    showPane = "list";
    applyPane();
    return;
  }
  const page = e.target.closest('a[href^="/t/"], a[href^="/?"]');
  if (page && onHome() && /^\/(t\/[^/]+|\?.*)$/.test(page.getAttribute("href"))) {
    e.preventDefault();
    hideResults();
    const row = page.closest(".pane-list li[data-key]");
    if (row) select(row);
    openHref(page.getAttribute("href"), false);
    return;
  }
  const day = e.target.closest("[data-day]");
  if (day && !day.disabled) {
    e.preventDefault();
    openDay(day.dataset.day);
    return;
  }
  const b = e.target.closest("button");
  if (b?.dataset.fold !== undefined) {
    saveFold(b, !stored("docket.closedSections", []).includes(sectionKey(b.dataset.fold)));
    return;
  }
  if (b?.dataset.foldToggle !== undefined) {
    toggleFolded(b.closest("li[data-fold-key]"));
    return;
  }
  if (b?.dataset.sort !== undefined) {
    sortTable(b);
    return;
  }
  if (b?.dataset.tab) {
    e.preventDefault();
    const fold = b.closest("section.is-folded")?.querySelector("button[data-fold]");
    if (fold) saveFold(fold, false);
    const bar = b.closest("[data-tabs]");
    const again = bar?.classList.contains("stack") && currentTab(bar) === b.dataset.tab;
    store(`docket.tab.${bar?.dataset.tabs}`, again ? "" : b.dataset.tab);
    applyTab();
    return;
  }
  if (b?.dataset.wsFilter !== undefined) {
    store("docket.ws", stored("docket.ws", null) === b.dataset.wsFilter ? null : b.dataset.wsFilter);
    applyWorkspace();
    return;
  }
  if (b?.closest("summary")) e.preventDefault();
  if (b && !b.disabled) {
    if (b.dataset.copy !== undefined) {
      closeMenus();
      await navigator.clipboard.writeText(b.dataset.copy);
      if (b.classList.contains("ic-copy") && !b.classList.contains("copied")) {
        const icon = b.innerHTML;
        b.innerHTML = CHECK_ICON;
        b.classList.add("copied");
        setTimeout(() => {
          b.innerHTML = icon;
          b.classList.remove("copied");
        }, 1200);
      }
      if (b.dataset.open !== undefined) openHref(b.dataset.open, true);
      return;
    }
    if (b.dataset.open !== undefined) {
      closeMenus();
      openHref(b.dataset.open, true);
      return;
    }
    if (b.dataset.config) {
      saveConfig(b.dataset.config, b.dataset.value, b);
      return;
    }
    if (b.dataset.act) act(b);
    return;
  }
  if (e.target.closest("a, button, input, textarea, summary")) return;
  const picked = e.target.closest(".pane-ticket li[data-key]");
  if (picked && rows("ticket").includes(picked)) select(picked);
  const head = e.target.closest("li[data-fold-key]:not([data-open])");
  if (head && !e.target.closest(".n-ask, .n-more, .chip, .pill") && getSelection().isCollapsed) {
    toggleFolded(head);
    return;
  }
  const row = e.target.closest(".pane-list li[data-open]");
  if (row && getSelection().isCollapsed) {
    select(row);
    navigate(row.dataset.open, "ticket");
    return;
  }
  const ticket = e.target.closest(".ticket[data-href]");
  if (ticket) openHref(ticket.dataset.href);
});

async function saveOrder(row) {
  const folder = [...row.closest("[data-tab-panel]").querySelectorAll(".ticket[draggable]")]
    .filter((r) => r !== row)
    .sort((a, b) => a.dataset.place - b.dataset.place);
  const next = row.nextElementSibling;
  const at = next ? folder.indexOf(next) : folder.indexOf(row.previousElementSibling) + 1;
  folder.splice(at, 0, row);
  for (const [i, r] of folder.entries()) r.dataset.place = String(i + 1);
  try {
    await api("PUT", `/tickets/${encodeURIComponent(row.dataset.id)}/order`, { place: at + 1 });
  } catch (error) {
    fail(error.message);
    refresh();
  }
}

function clearDrop() {
  for (const el of app.querySelectorAll(".drop-before, .drop-after")) el.classList.remove("drop-before", "drop-after");
}

function dropTarget(e) {
  const row = e.target.closest?.(".ticket[draggable]");
  if (!row || row === dragging || row.parentElement !== dragging.parentElement) return null;
  const r = row.getBoundingClientRect();
  return { el: row, place: e.clientY < r.top + r.height / 2 ? "before" : "after" };
}

document.addEventListener("dragstart", (e) => {
  const row = e.target.closest?.(".ticket[draggable]");
  if (!row) return;
  closeMenus();
  dragging = row;
  e.dataTransfer.effectAllowed = "move";
  e.dataTransfer.setData("text/plain", dragging.dataset.id);
  e.dataTransfer.setDragImage(dragging, 24, 24);
  requestAnimationFrame(() => dragging?.classList.add("dragging"));
});

document.addEventListener("dragover", (e) => {
  if (!dragging) return;
  const t = dropTarget(e);
  if (!t) return;
  e.preventDefault();
  clearDrop();
  t.el.classList.add(`drop-${t.place}`);
});

document.addEventListener("drop", (e) => {
  if (!dragging) return;
  const t = dropTarget(e);
  clearDrop();
  if (!t) return;
  e.preventDefault();
  if (t.place === "before") t.el.before(dragging);
  else t.el.after(dragging);
  saveOrder(dragging);
});

document.addEventListener("dragend", () => {
  dragging?.classList.remove("dragging");
  dragging = null;
  clearDrop();
  if (refreshAfterDrag) {
    refreshAfterDrag = false;
    refresh();
  }
});

document.addEventListener(
  "toggle",
  (e) => {
    const g = e.target;
    if (!(g instanceof HTMLDetailsElement)) return;
    if (g.open) openMore(g);
    if (g.parentElement?.classList.contains("folder")) {
      const open = new Set(stored("docket.openFolders", []));
      if (g.open) open.add(g.dataset.key);
      else open.delete(g.dataset.key);
      store("docket.openFolders", [...open]);
      return;
    }
    if (!g.classList.contains("tgroup")) return;
    const key = "docket.closedTicketGroups";
    const closed = new Set(stored(key, []));
    if (g.open) closed.delete(g.dataset.group);
    else closed.add(g.dataset.group);
    store(key, [...closed]);
  },
  true,
);

document.addEventListener("change", async (e) => {
  const el = e.target.closest("input[data-source]");
  if (!el) return;
  try {
    await api("PATCH", `/sources/${encodeURIComponent(el.dataset.source)}`, { [el.dataset.field]: el.value.trim() });
  } catch (error) {
    fail(error.message);
    el.classList.add("invalid");
  }
});

document.addEventListener("change", (e) => {
  if (!e.target.matches("[data-day-pick]") || e.target.value === "") return;
  openDay(e.target.value === e.target.max ? "" : e.target.value);
});

window.addEventListener("popstate", refresh);

const DRAWER_WIDTH = [50, 95];
let drawerDrag = null;

function setDrawerWidth(pct) {
  document.documentElement.style.setProperty("--drawer", `${pct}vw`);
}

setDrawerWidth(Number(localStorage.getItem("docket.drawerWidth")) || DRAWER_WIDTH[0]);

document.addEventListener("pointerdown", (e) => {
  const grip = e.target.closest?.("[data-drawer-grip]");
  if (!grip || e.button !== 0) return;
  e.preventDefault();
  grip.setPointerCapture(e.pointerId);
  document.body.classList.add("is-resizing");
  drawerDrag = { pct: null };
});

document.addEventListener("pointermove", (e) => {
  if (!drawerDrag) return;
  const pct = Math.round(((window.innerWidth - e.clientX) / window.innerWidth) * 100);
  drawerDrag.pct = Math.min(DRAWER_WIDTH[1], Math.max(DRAWER_WIDTH[0], pct));
  setDrawerWidth(drawerDrag.pct);
});

document.addEventListener("pointerup", () => {
  if (!drawerDrag) return;
  const { pct } = drawerDrag;
  drawerDrag = null;
  document.body.classList.remove("is-resizing");
  if (pct !== null) localStorage.setItem("docket.drawerWidth", String(pct));
});

const LIST_WIDTH = [20, 60];
let resizing = null;

function listWidth(main, x) {
  const box = main.getBoundingClientRect();
  const inner = box.width - 48;
  const pct = Math.round(((x - box.left - 24) / inner) * 100);
  return Math.min(LIST_WIDTH[1], Math.max(LIST_WIDTH[0], pct));
}

function setListWidth(main, pct) {
  main.style.setProperty("--list", `${pct}%`);
  main.querySelector("[data-splitter]")?.setAttribute("aria-valuenow", String(pct));
}

function saveListWidth(pct) {
  post("config", { key: "listWidth", value: String(pct) }).catch((error) => fail(error.message));
}

document.addEventListener("pointerdown", (e) => {
  const handle = e.target.closest?.("[data-splitter]");
  if (!handle || e.button !== 0) return;
  e.preventDefault();
  handle.setPointerCapture(e.pointerId);
  handle.classList.add("dragging");
  document.body.classList.add("is-resizing");
  resizing = { handle, main: handle.closest("main.split"), pct: null };
});

document.addEventListener("pointermove", (e) => {
  if (!resizing) return;
  resizing.pct = listWidth(resizing.main, e.clientX);
  setListWidth(resizing.main, resizing.pct);
});

document.addEventListener("pointerup", () => {
  if (!resizing) return;
  const { handle, pct } = resizing;
  resizing = null;
  handle.classList.remove("dragging");
  document.body.classList.remove("is-resizing");
  if (pct !== null) saveListWidth(pct);
  if (refreshAfterDrag) {
    refreshAfterDrag = false;
    refresh();
  }
});

document.addEventListener("input", (e) => {
  const el = e.target.closest("[data-config-slider]");
  if (!el) return;
  el.nextElementSibling.textContent = JSON.parse(el.dataset.texts)[el.value];
});

document.addEventListener("change", (e) => {
  const el = e.target.closest("[data-config-slider]");
  if (!el) return;
  saveConfig(el.dataset.configSlider, JSON.stringify(JSON.parse(el.dataset.steps)[el.value]), el);
});

document.addEventListener("change", (e) => {
  const el = e.target.closest("[data-config-input]");
  if (!el) return;
  const text = el.value.trim();
  const list = () => JSON.stringify(text.split(/[\s,]+/).filter((v) => v !== ""));
  const value = el.dataset.json !== undefined ? text : el.dataset.list !== undefined ? list() : JSON.stringify(text);
  saveConfig(el.dataset.configInput, value, el);
});

document.addEventListener("change", (e) => {
  if (!e.target.matches("[data-search-all]")) return;
  const box = app.querySelector("[data-search-box]");
  if (box?.value.trim()) runSearch(box.value);
  box?.focus();
});

document.addEventListener("input", (e) => {
  if (!e.target.matches("[data-search-box]")) return;
  clearTimeout(searchTimer);
  const q = e.target.value;
  searchTimer = setTimeout(() => runSearch(q), 120);
});

document.addEventListener("focusin", (e) => {
  if (e.target.matches?.("[data-search-box]") && e.target.value.trim() !== "") showResults(lastResults);
});

document.addEventListener("keydown", (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (document.querySelector("dialog[open]")) return;
  if (e.target.matches?.("[data-splitter]") && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
    e.preventDefault();
    const main = e.target.closest("main.split");
    const now = Number(e.target.getAttribute("aria-valuenow"));
    const pct = Math.min(LIST_WIDTH[1], Math.max(LIST_WIDTH[0], now + (e.key === "ArrowLeft" ? -2 : 2)));
    setListWidth(main, pct);
    saveListWidth(pct);
    return;
  }
  if (e.target.matches?.("[data-search-box]")) {
    searchKey(e);
    return;
  }
  const typing = e.target.closest("input, textarea");
  if (typing) {
    if (e.key === "Escape") e.target.blur();
    return;
  }
  if (e.key === "ArrowRight") {
    if (app.querySelector(".pane-ticket")) switchSide("ticket");
    return;
  }
  if (e.key === "ArrowLeft") {
    switchSide("list");
    return;
  }
  const list = rows();
  const current = list.findIndex((li) => li.dataset.key === selected[side]);
  const li = list[current];
  if (e.key === "ArrowDown") select(list[Math.min(current + 1, list.length - 1)] ?? list[0]);
  else if (e.key === "ArrowUp") select(list[Math.max(current - 1, 0)]);
  else if (e.key === "Enter" && li?.dataset.open) navigate(li.dataset.open, "ticket");
  else if ((e.key === "Enter" || e.key === "o") && li) openHref(li.dataset.href, true);
  else if (e.key === " " && li?.dataset.foldKey && !li.contains(e.target.closest("button, a, summary")))
    toggleFolded(li);
  else if (["e", "y", "n", "p"].includes(e.key) && li) {
    const b = li.querySelector(`button[data-hotkey="${e.key}"]:not(:disabled)`);
    if (b) act(b);
  } else if (["c", "C", "t"].includes(e.key) && li) {
    const token =
      li.querySelector(`button[data-hotkey="${e.key}"]`)?.dataset.copy ?? (e.key === "c" ? li.dataset.id : undefined);
    if (token === undefined) return;
    navigator.clipboard.writeText(token).then(
      () => toast(e.key === "t" ? "Copied text" : `Copied ${token}`, "toast ok", 2000),
      () => fail("copy failed"),
    );
  } else if (e.key === "u") {
    const b = li?.querySelector('button[data-hotkey="u"]');
    if (b) act(b);
    else if (lastUndo) {
      lastUndo();
      lastUndo = null;
    }
  } else if (e.key === "/" || e.key === ".") {
    const box = app.querySelector("[data-search-box]");
    if (!box) return;
    const all = app.querySelector("[data-search-all]");
    if (all) all.checked = e.key === "/" || !openTicket();
    box.focus();
    box.select();
  } else if (e.key === "Escape") {
    const close = app.querySelector(".top-tools .gear.on");
    if (app.querySelector("details.menu[open]")) closeMenus();
    else if (close) navigate(close.getAttribute("href"));
    else if (showPane === "ticket" && onHome()) {
      showPane = "list";
      applyPane();
    } else if (location.pathname !== "/") location.href = "/";
    else select(null);
  } else return;
  e.preventDefault();
});

function onEvent(type) {
  if (type === "error") {
    document.body.classList.add("offline");
    return;
  }
  if (type === "open") document.body.classList.remove("offline");
  refresh();
}

// Chrome allows 6 connections per host; one stream per browser, held by whichever tab has the lock, relayed to the rest.
const relay = "BroadcastChannel" in window ? new BroadcastChannel("docket-events") : null;
function listen() {
  const events = new EventSource("/events");
  for (const type of ["change", "open", "error"]) {
    events.addEventListener(type, () => {
      onEvent(type);
      relay?.postMessage(type);
    });
  }
}
relay?.addEventListener("message", (e) => onEvent(e.data));
if (relay && navigator.locks) {
  navigator.locks.request("docket-events", () => {
    listen();
    return new Promise(() => {});
  });
} else listen();
function lookBack() {
  flash();
  armNews();
}

document.addEventListener("visibilitychange", lookBack);
window.addEventListener("focus", lookBack);
window.addEventListener("blur", armNews);
newsBox.addEventListener("mouseenter", () => clearTimeout(newsTimer));
newsBox.addEventListener("mouseleave", armNews);
newsBox.addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  if (b.dataset.newsKey !== undefined) openNews(b.dataset.newsKey);
  else clearNews();
});
setInterval(refresh, 60000);
afterRender(true);
