// Cloud sync: Google sign-in plus Firestore, so the phone, iPad, and computer all show the same
// home. The app always works from its local copy (localStorage); this keeps that copy in step
// with the cloud and works offline, sending queued edits when the device reconnects.
//
// Firestore layout (shared Firebase project with the budget app; firestore.rules there lets
// only the household's Google accounts read or write households/*):
//   households/homeops/sections/{key}   one document per part of the first home's data (items,
//                                       tasks, rooms, devices, panels, …) holding it as a JSON
//                                       string, so an edit to one part never overwrites another
//                                       device's edit to a different part
//   households/homeops-{id}/sections/*  the same for each additional home
//   households/…/backups/{time}         a full copy of a home, saved before anything replaces
//                                       or erases it (choosing a device's data at sign-in,
//                                       restoring a backup, erasing, loading example data)
//   households/homeops/meta/homes       the list of homes, so a home added on one device
//                                       shows up on the others
//
// Each device remembers a fingerprint of every section as last synced (the "base"). Comparing
// against it tells which sections changed on this device since then, so edits that never
// reached the cloud (offline, or the app closed right after an edit) are sent on the next
// connect instead of being replaced by the cloud copy.
//
// Sync turns on only when js/cloud-config.js exists (it is git-ignored and deployed with the
// Firebase site). On the old GitHub Pages address the app offers to move its data to the new one.
const FIREBASE_SDK = "https://www.gstatic.com/firebasejs/12.19.0/";
const HOME_URL = "https://homeops-licona.web.app/";

const APP = window.APP;

const LINKED_KEY = "homeops.cloudLinked";
const BASE_KEY = "homeops.cloudBase";
const BEFORE_KEY = "homeops.beforeCloud";

// The first home keeps the original cloud path and keys; other homes get their own.
function homeId() {
  return APP.Core.currentHomeId();
}

function homeDoc() {
  return homeId() === "main" ? "homeops" : "homeops-" + homeId();
}

function keyFor(base) {
  return homeId() === "main" ? base : base + ":" + homeId();
}

const SECTIONS = ["home", "locations", "items", "paints", "tasks", "projects", "users",
  "floors", "rooms", "devices", "panels", "settings", "auditLog"];

// Settings that describe this device rather than the shared home.
const LOCAL_SETTINGS = ["theme", "lastNotified"];

// Firestore holds at most ~1 MB per document.
const MAX_SECTION = 900000;

let GoogleAuthProvider, onAuthStateChanged, signInWithPopup, signInWithRedirect,
  getRedirectResult, signOut, doc, getDoc, getDocs, setDoc, collection, onSnapshot, writeBatch, serverTimestamp;

let auth = null;
let db = null;
let sectionsRef = null;
let backupsRef = null;
let homesRef = null;
let stopHomes = null;

function setRefs() {
  sectionsRef = collection(db, "households", homeDoc(), "sections");
  backupsRef = collection(db, "households", homeDoc(), "backups");
  homesRef = doc(db, "households", "homeops", "meta", "homes");
}

const cloud = APP.Cloud = {
  enabled: false,
  ready: false,
  user: null,
  status: "local",
  detail: "",
  oldHost: /(^|\.)github\.io$/.test(location.hostname),
  homeUrl: HOME_URL
};

// What the cloud is known to hold, so each save only writes what changed.
let synced = {};
let writeAll = false;
let unsubscribe = null;
let pushTimer = null;
let pendingCommits = 0;

function storage(action, key, value) {
  try {
    if (action === "get") {
      return localStorage.getItem(key);
    }
    if (action === "set") {
      localStorage.setItem(key, value);
    } else {
      localStorage.removeItem(key);
    }
  } catch (error) {
    // Private browsing or blocked storage: sync still works for this session.
  }
  return null;
}

function fingerprint(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36) + "." + text.length.toString(36);
}

// ---- Sections

function sectionsFromState() {
  const data = APP.State.data;
  const out = {};
  SECTIONS.forEach(function (key) {
    let value = data[key];
    if (key === "settings") {
      value = {};
      Object.keys(data.settings || {}).forEach(function (name) {
        if (LOCAL_SETTINGS.indexOf(name) === -1) {
          value[name] = data.settings[name];
        }
      });
    }
    if (value !== undefined) {
      out[key] = JSON.stringify(value);
    }
  });
  return out;
}

function applySection(key, json) {
  const value = JSON.parse(json);
  const data = APP.State.data;
  if (key !== "settings") {
    data[key] = value;
    return;
  }
  const local = {};
  LOCAL_SETTINGS.forEach(function (name) {
    if (data.settings && data.settings[name] !== undefined) {
      local[name] = data.settings[name];
    }
  });
  data.settings = Object.assign({}, value || {}, local);
}

// ---- Base: what this device last confirmed the cloud holds

function saveBase() {
  const sections = {};
  Object.keys(synced).forEach(function (key) {
    sections[key] = fingerprint(synced[key]);
  });
  storage("set", keyFor(BASE_KEY), JSON.stringify({ uid: cloud.user && cloud.user.uid, sections: sections }));
}

// Only record the base once nothing is waiting to be sent, so an unsent edit is never marked synced.
function saveBaseIfSettled() {
  if (!pendingCommits && !pushTimer && cloud.ready) {
    saveBase();
  }
}

function loadBase(uid) {
  try {
    const base = JSON.parse(storage("get", keyFor(BASE_KEY)) || "null");
    return base && base.uid === uid && base.sections ? base : null;
  } catch (error) {
    return null;
  }
}

const LABELS = {
  local: "Saved on this device only",
  "signed-out": "Not signed in",
  connecting: "Connecting…",
  synced: "Synced",
  syncing: "Saving…",
  offline: "Offline · changes will sync",
  error: "Sync problem"
};

function setStatus(status, detail) {
  cloud.status = status;
  cloud.detail = detail || "";
  cloud.label = detail || LABELS[status] || status;
  APP.Dom.queryAll("[data-cloud-status]").forEach(function (el) {
    el.textContent = cloud.label;
    el.setAttribute("data-state", status);
  });
}

// Settings and the dashboard show sign-in state; redraw them when it changes.
function refreshChrome() {
  const view = APP.State.route.view;
  if ((view === "settings" || view === "dashboard") && !APP.State.ui.sheet) {
    APP.Controller.render();
  }
}

// ---- Sending local changes

function schedulePush() {
  if (!cloud.ready) {
    // Edits made before connecting are found by comparing with the base on connect.
    return;
  }
  clearTimeout(pushTimer);
  pushTimer = setTimeout(push, 600);
}

// ---- Home Screen widget summary
//
// The Claude Home Screen widget can't sign in, so the app publishes a tiny summary of the open
// maintenance tasks (task name, where, due date and nothing else) to one Firestore document whose
// name is a long random id. The rules let anyone who knows that exact address read it (get), but
// not list or browse widgets/, and only household members write. The id lives in
// households/homeops/meta/widget, readable only by the household, and is shown in Settings.
const WIDGET_TASKS = 15;
let widgetId = null;
let widgetSent = "";
let widgetBusy = false;

async function ensureWidgetId() {
  if (widgetId) {
    return widgetId;
  }
  const ref = doc(db, "households", "homeops", "meta", "widget");
  const snap = await getDoc(ref);
  if (snap.exists() && snap.data().id) {
    widgetId = snap.data().id;
  } else {
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    widgetId = Array.prototype.map.call(bytes, function (b) { return b.toString(16).padStart(2, "0"); }).join("");
    await setDoc(ref, { id: widgetId, createdAt: serverTimestamp() });
  }
  cloud.widgetId = widgetId;
  return widgetId;
}

function widgetSummary() {
  const model = APP.Model.build(APP.State.data);
  return JSON.stringify({
    tasks: model.openTasks.filter(function (task) { return task.nextDue; }).slice(0, WIDGET_TASKS).map(function (task) {
      return { n: task.name, s: task.subject, d: task.nextDue };
    })
  });
}

async function publishWidget() {
  // Only the first home feeds the widget.
  if (widgetBusy || homeId() !== "main" || !cloud.user) {
    return;
  }
  widgetBusy = true;
  try {
    const hadId = Boolean(widgetId);
    const id = await ensureWidgetId();
    const json = widgetSummary();
    if (json !== widgetSent) {
      await setDoc(doc(db, "widgets", id), { json: json, updatedAt: serverTimestamp() });
      widgetSent = json;
    }
    if (!hadId) {
      refreshChrome();
    }
  } catch (error) {
    // The widget is optional; a failure here (for example rules not deployed yet) never affects sync.
    console.warn("Widget summary not published", error);
  } finally {
    widgetBusy = false;
  }
}

function flush() {
  if (pushTimer) {
    push();
  }
}

function push() {
  clearTimeout(pushTimer);
  pushTimer = null;
  if (!cloud.ready) {
    return;
  }

  publishWidget();

  const sections = sectionsFromState();
  const changed = Object.keys(sections).filter(function (key) {
    return writeAll || sections[key] !== synced[key];
  });

  if (!changed.length) {
    saveBaseIfSettled();
    return;
  }

  const batch = writeBatch(db);
  changed.forEach(function (key) {
    if (sections[key].length > MAX_SECTION) {
      APP.Dom.toast("Your " + key + " list is too large to sync. Remove some entries.", "danger");
      return;
    }
    batch.set(doc(sectionsRef, key), { json: sections[key], updatedAt: serverTimestamp(), updatedBy: cloud.user.email });
    synced[key] = sections[key];
  });
  writeAll = false;

  setStatus(navigator.onLine ? "syncing" : "offline");
  pendingCommits += 1;

  // The commit lands in Firestore's local cache at once; its promise settles when the server
  // confirms, which can be much later while offline.
  batch.commit().then(function () {
    pendingCommits -= 1;
    if (!pendingCommits) {
      setStatus("synced");
    }
    saveBaseIfSettled();
  }).catch(function (error) {
    pendingCommits -= 1;
    console.error("Cloud save failed", error);
    // Resend everything next time; the base isn't updated, so a reload also resends.
    writeAll = true;
    setStatus("error", error.code === "permission-denied" ? "This account can't save to HomeOps" : "Couldn't save to the cloud");
    APP.Dom.toast("Couldn't save to the cloud: " + (error.message || error), "danger");
  });
}

// ---- Receiving other devices' changes

let refreshQueued = false;

function refreshApp() {
  if (refreshQueued) {
    return;
  }
  refreshQueued = true;
  const run = function () {
    // Don't redraw under a finger that is mid-drag on the floor plan.
    if (APP.FloorPlan && APP.FloorPlan.drag) {
      setTimeout(run, 300);
      return;
    }
    refreshQueued = false;
    APP.Core.normalize(APP.State.data);
    saveLocal();
    APP.Controller.render();
  };
  requestAnimationFrame(run);
}

let saveLocal = function () {};

function listen() {
  if (unsubscribe) {
    unsubscribe();
  }
  unsubscribe = onSnapshot(sectionsRef, { includeMetadataChanges: true }, function (snapshot) {
    if (!snapshot.metadata.hasPendingWrites && !pendingCommits) {
      setStatus(snapshot.metadata.fromCache && !navigator.onLine ? "offline" : "synced");
    }

    const local = sectionsFromState();
    let changed = false;

    snapshot.docChanges().forEach(function (change) {
      const key = change.doc.id;
      const json = change.doc.data().json;
      if (change.type === "removed" || SECTIONS.indexOf(key) === -1 || typeof json !== "string" || json === synced[key]) {
        return;
      }
      // A section edited here and not yet sent keeps this device's version (the pending
      // save sends it). Otherwise take the other device's change.
      if (local[key] === synced[key]) {
        applySection(key, json);
        changed = true;
      }
      synced[key] = json;
    });

    if (changed) {
      refreshApp();
    } else if (!snapshot.metadata.hasPendingWrites) {
      saveBaseIfSettled();
    }
  }, function (error) {
    console.error("Cloud listener failed", error);
    setStatus("error", error.code === "permission-denied" ? "No access with " + (cloud.user ? cloud.user.email : "this account") : "Can't reach the cloud");
    refreshChrome();
  });
}

// ---- Connecting after sign-in

async function readCloud() {
  const snap = await getDocs(sectionsRef);
  const remote = {};
  snap.forEach(function (d) {
    if (SECTIONS.indexOf(d.id) > -1 && typeof d.data().json === "string") {
      remote[d.id] = d.data().json;
    }
  });
  return remote;
}

function askWhichData(remote) {
  const count = function (json) {
    try { return JSON.parse(json || "[]").length; } catch (e) { return 0; }
  };
  const data = APP.State.data;
  return new Promise(function (resolve) {
    cloud.choose = function (choice) {
      if (choice === "more") {
        const more = APP.Dom.refs.sheetRoot.querySelector("[data-cloud-more]");
        more.hidden = !more.hidden;
        return;
      }
      if (choice === "local") {
        // Overwriting the cloud is rarely right and hard to notice; make it deliberate.
        const typed = prompt("This replaces the cloud copy of “" + data.home.name + "” on EVERY device with this device's copy (" + data.items.length + " items, " + data.tasks.length + " tasks). A backup of the cloud copy is saved first.\n\nType REPLACE to confirm:");
        if (typed === null) {
          return;
        }
        if (typed.trim().toUpperCase() !== "REPLACE") {
          APP.Dom.toast("Nothing was replaced (you didn't type REPLACE).", "warning");
          return;
        }
      }
      cloud.choose = null;
      APP.Dom.closeSheet();
      resolve(choice);
    };
    APP.Dom.openSheet(
      '<h2 class="sheet-title">Your home is already in the cloud</h2>' +
      '<div class="sheet-body"><p class="cloud-p">The cloud has your saved data for this home (' + count(remote.items) + " inventory items, " + count(remote.tasks) + " tasks, " +
      count(remote.devices) + " floor plan devices). This device has a separate copy (" + data.items.length + " items, " + data.tasks.length + " tasks, " +
      data.devices.length + " devices).</p>" +
      '<button type="button" class="pill-btn cloud-primary" data-action="cloud-choose" data-id="cloud">Use My Cloud Data</button>' +
      '<p class="group-foot">Recommended. This device switches to your saved data; its old copy is kept as a backup.</p>' +
      '<button type="button" class="fp-link cloud-more-link" data-action="cloud-choose" data-id="more">Other options…</button>' +
      '<div data-cloud-more hidden><div class="group cloud-gap"><button type="button" class="row row-button" data-action="cloud-choose" data-id="local"><span class="row-main"><strong class="text-danger">Overwrite the cloud with this device’s copy</strong><span class="muted">Only if this device has newer data than the cloud. Every device will switch to this copy. You’ll be asked to type REPLACE.</span></span></button></div></div></div>'
    );
    // A choice is required: tapping outside or pressing Esc must not dismiss it.
    const backdrop = APP.Dom.refs.sheetRoot.querySelector(".sheet-backdrop");
    if (backdrop) {
      backdrop.removeAttribute("data-action");
    }
  });
}

// ---- Backups of the cloud copy

async function writeBackup(sections, reason) {
  const json = JSON.stringify(sections);
  if (!Object.keys(sections).length || json.length > MAX_SECTION) {
    return;
  }
  try {
    await setDoc(doc(backupsRef, new Date().toISOString()), { json: json, reason: reason, by: cloud.user ? cloud.user.email : "", at: serverTimestamp() });
  } catch (error) {
    console.warn("Cloud backup failed", error);
  }
}

// Called before an action replaces or erases this home everywhere.
cloud.backupNow = function (reason) {
  if (cloud.ready) {
    writeBackup(Object.assign({}, synced), reason);
  }
};

async function downloadBackup() {
  if (!cloud.ready) {
    APP.Dom.toast("Sign in first to get cloud backups.", "warning");
    return;
  }
  try {
    const snap = await getDocs(backupsRef);
    let latest = null;
    snap.forEach(function (d) {
      if (!latest || d.id > latest.id) {
        latest = d;
      }
    });
    if (!latest) {
      APP.Dom.toast("No cloud backups yet. One is saved automatically before anything replaces or erases your data.");
      return;
    }
    const sections = JSON.parse(latest.data().json);
    const data = APP.Core.emptyData();
    Object.keys(sections).forEach(function (key) {
      data[key] = JSON.parse(sections[key]);
    });
    APP.Dom.download(APP.Utils.slugify(data.home.name) + "-cloud-backup-" + latest.id.slice(0, 10) + ".json", JSON.stringify(data, null, 2), "application/json");
    APP.Dom.toast("Backup from " + new Date(latest.id).toLocaleString() + " downloaded. Restore it from Settings › Data if you need it.");
  } catch (error) {
    APP.Dom.toast("Couldn't get the backup: " + (error.message || error), "danger");
  }
}

// ---- The list of homes, shared across devices

function mergeHomes(remoteList) {
  const reg = APP.Core.homes();
  const byId = {};
  reg.list.concat(remoteList || []).forEach(function (h) {
    if (!byId[h.id] || (h.updatedAt || "") > (byId[h.id].updatedAt || "")) {
      byId[h.id] = h;
    }
  });
  // A fixed order, so two devices comparing lists never keep re-sending them to each other.
  const list = Object.keys(byId).sort().map(function (id) { return byId[id]; });
  const changed = JSON.stringify(list) !== JSON.stringify(reg.list);
  reg.list = list;
  return { reg: reg, changed: changed };
}

let pushingHomes = false;

function pushHomes() {
  if (!cloud.user || !homesRef || pushingHomes) {
    return;
  }
  pushingHomes = true;
  setDoc(homesRef, { json: JSON.stringify(APP.Core.homes().list), updatedAt: serverTimestamp() })
    .catch(function (error) { console.warn("Couldn't save the list of homes", error); })
    .then(function () { pushingHomes = false; });
}

function listenHomes() {
  if (stopHomes) {
    stopHomes();
  }
  stopHomes = onSnapshot(homesRef, function (snap) {
    const remote = snap.exists() ? JSON.parse(snap.data().json || "[]") : [];
    const merged = mergeHomes(remote);
    saveHomesLocal(merged.reg);
    // Ours has something theirs doesn't (a home added or renamed here): send it.
    const remoteSorted = remote.slice().sort(function (a, b) { return a.id < b.id ? -1 : 1; });
    if (JSON.stringify(merged.reg.list) !== JSON.stringify(remoteSorted)) {
      pushHomes();
    }
    const current = merged.reg.list.filter(function (h) { return h.id === merged.reg.current; })[0];
    if (current && current.deleted) {
      // Deleted on another device: move to a home that still exists.
      const next = merged.reg.list.filter(function (h) { return !h.deleted; })[0];
      if (next) {
        APP.Controller.actions["switch-home"](next.id);
      }
    } else if (merged.changed) {
      refreshChrome();
    }
  }, function (error) { console.warn("Homes listener failed", error); });
}

let saveHomesLocal = function (reg) { APP.Core.saveHomes(reg); };

// Switching homes: finish sending the old home's edits, then connect to the new one.
cloud.beforeSwitch = function () {
  flush();
  if (unsubscribe) {
    unsubscribe();
    unsubscribe = null;
  }
  cloud.ready = false;
  synced = {};
};

cloud.afterSwitch = function () {
  if (!db) {
    return;
  }
  setRefs();
  if (cloud.user) {
    connect(cloud.user);
  }
};

cloud.deleteHome = async function (id) {
  if (!db || !cloud.user) {
    return;
  }
  const path = id === "main" ? "homeops" : "homeops-" + id;
  try {
    const sectionsCol = collection(db, "households", path, "sections");
    const snap = await getDocs(sectionsCol);
    const sections = {};
    const batch = writeBatch(db);
    snap.forEach(function (d) {
      sections[d.id] = d.data().json;
      batch.delete(d.ref);
    });
    // Keep one last backup in case the delete was a mistake.
    if (Object.keys(sections).length) {
      batch.set(doc(collection(db, "households", path, "backups"), new Date().toISOString()), { json: JSON.stringify(sections), reason: "Before deleting this home", by: cloud.user.email, at: serverTimestamp() });
    }
    await batch.commit();
  } catch (error) {
    console.warn("Couldn't delete the home from the cloud", error);
  }
};

async function connect(user) {
  cloud.user = user;
  setStatus("connecting");
  refreshChrome();

  let remote;
  try {
    remote = await readCloud();
  } catch (error) {
    console.error("Cloud read failed", error);
    setStatus("error", error.code === "permission-denied" ? user.email + " doesn't have access to HomeOps" : "Can't reach the cloud");
    refreshChrome();
    return;
  }

  const linked = storage("get", keyFor(LINKED_KEY)) === user.uid;
  const base = linked ? loadBase(user.uid) : null;
  let mode = "cloud";

  if (!Object.keys(remote).length) {
    mode = "upload";
  } else if (base) {
    mode = "merge";
  } else if (APP.State.data.fresh) {
    // A home just discovered from another device: nothing here to keep.
    mode = "cloud";
  } else if (!linked) {
    mode = await askWhichData(remote);
  }
  delete APP.State.data.fresh;

  if (mode === "local") {
    await writeBackup(remote, "Before replacing with " + (navigator.platform || "another device") + "'s copy at sign-in");
  }

  if (mode === "cloud") {
    // Keep this device's previous copy, just in case.
    storage("set", keyFor(BEFORE_KEY), JSON.stringify(APP.State.data));
    Object.keys(remote).forEach(function (key) {
      applySection(key, remote[key]);
    });
  } else if (mode === "merge") {
    const local = sectionsFromState();
    Object.keys(remote).forEach(function (key) {
      const editedHere = local[key] !== undefined && fingerprint(local[key]) !== base.sections[key];
      if (!editedHere) {
        applySection(key, remote[key]);
      }
    });
  }

  // "local" and "upload" keep this device's data and send all of it.
  synced = mode === "upload" || mode === "local" ? {} : Object.assign({}, remote);
  writeAll = mode === "local";

  storage("set", keyFor(LINKED_KEY), user.uid);
  cloud.ready = true;
  APP.Core.normalize(APP.State.data);
  saveLocal();
  push();
  listen();
  listenHomes();
  setStatus(navigator.onLine ? "synced" : "offline");
  APP.Controller.render();

  if (mode === "upload" || mode === "local") {
    APP.Dom.toast("Your home is now saved to the cloud and will sync to your other devices.");
  }
}

async function signIn() {
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });

  if (cloud.status === "error" && cloud.user) {
    connect(cloud.user);
    return;
  }

  try {
    await signInWithPopup(auth, provider);
  } catch (error) {
    // Home-screen apps and strict browsers often block popups; a full-page redirect works there.
    if (["auth/popup-blocked", "auth/operation-not-supported-in-this-environment", "auth/cancelled-popup-request"].indexOf(error.code) !== -1) {
      await signInWithRedirect(auth, provider);
      return;
    }
    if (error.code !== "auth/popup-closed-by-user") {
      APP.Dom.toast("Sign-in failed: " + (error.message || error.code), "danger");
    }
  }
}

async function leave() {
  if (!confirm("Sign out? This device keeps its copy, but it will stop syncing until you sign in again.")) {
    return;
  }
  if (unsubscribe) {
    unsubscribe();
    unsubscribe = null;
  }
  flush();
  cloud.ready = false;
  if (stopHomes) {
    stopHomes();
    stopHomes = null;
  }
  storage("remove", keyFor(LINKED_KEY));
  storage("remove", keyFor(BASE_KEY));
  await signOut(auth);
}

// ---- Moving from the old GitHub Pages address
// The data travels in the link's #fragment, which browsers never send to any server.

function toBase64Url(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text) {
  const bin = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

async function streamBytes(bytes, stream) {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
}

async function moveData() {
  const copy = JSON.parse(JSON.stringify(APP.State.data));
  copy.attachments = [];
  let bytes = new TextEncoder().encode(JSON.stringify(copy));
  let prefix = "j.";
  if (window.CompressionStream) {
    bytes = await streamBytes(bytes, new CompressionStream("gzip"));
    prefix = "z.";
  }
  location.href = HOME_URL + "#import=" + prefix + toBase64Url(bytes);
}

async function takeImport() {
  const match = location.hash.match(/^#import=([jz])\.(.+)$/);
  if (!match) {
    return;
  }
  history.replaceState(null, "", location.pathname + location.search + "#/dashboard");
  try {
    let bytes = fromBase64Url(match[2]);
    if (match[1] === "z") {
      bytes = await streamBytes(bytes, new DecompressionStream("gzip"));
    }
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    if (!parsed || !parsed.home || !Array.isArray(parsed.items)) {
      throw new Error("not HomeOps data");
    }
    if (!confirm("Bring your HomeOps data over from the old address (" + parsed.items.length + " items, " + parsed.tasks.length + " tasks)? It replaces what's on this device.")) {
      APP.Controller.route();
      return;
    }
    storage("set", keyFor(BEFORE_KEY), JSON.stringify(APP.State.data));
    APP.State.data = APP.Core.normalize(parsed);
    APP.Core.addAudit("info", "Data moved from the old HomeOps address.");
    APP.Core.save();
    APP.Controller.applyTheme();
    APP.Controller.route();
    APP.Dom.toast(cloud.enabled ? "Data moved. Sign in to sync it to your other devices." : "Data moved.");
  } catch (error) {
    console.error("Import failed", error);
    APP.Controller.route();
    APP.Dom.toast("That link's data couldn't be read. Use Settings › Backup on the old address instead.", "danger");
  }
}

// ---- Clicks (merged into the controller's actions)

Object.assign(APP.Controller.actions, {
  "cloud-sign-in": function () { signIn(); },
  "cloud-sign-out": function () { leave(); },
  "cloud-choose": function (id) { if (cloud.choose) { cloud.choose(id); } },
  "cloud-move": function () { moveData(); },
  "cloud-download-backup": function () { downloadBackup(); },
  "cloud-open-new": function () { location.href = HOME_URL; }
});

// ---- Start

async function loadConfig() {
  try {
    const module = await import("./cloud-config.js");
    return module.default && module.default.projectId ? module.default : null;
  } catch (error) {
    return null;
  }
}

async function main() {
  // Ask the browser not to clear this site's storage when space runs low.
  if (navigator.storage && navigator.storage.persist) {
    navigator.storage.persist().catch(function () {});
  }

  let config = await loadConfig();
  await takeImport();

  if (!config) {
    setStatus("local");
    refreshChrome();
    return;
  }

  // Sign in through this site's own address so Safari and iPhone/iPad home-screen apps, which
  // block third-party storage, can finish signing in. Needs that address's /__/auth/handler
  // listed as an authorized redirect URI on the Google OAuth client (see README).
  if (/\.web\.app$|\.firebaseapp\.com$/.test(location.hostname)) {
    config = Object.assign({}, config, { authDomain: location.hostname });
  }

  let modules;
  try {
    modules = await Promise.all([
      import(FIREBASE_SDK + "firebase-app.js"),
      import(FIREBASE_SDK + "firebase-auth.js"),
      import(FIREBASE_SDK + "firebase-firestore.js")
    ]);
  } catch (error) {
    console.warn("Cloud sync unavailable", error);
    setStatus("offline", "Offline · using this device's copy");
    return;
  }

  const [appModule, authModule, fsModule] = modules;
  ({ GoogleAuthProvider, onAuthStateChanged, signInWithPopup, signInWithRedirect, getRedirectResult, signOut } = authModule);
  ({ doc, getDoc, getDocs, setDoc, collection, onSnapshot, writeBatch, serverTimestamp } = fsModule);

  const firebaseApp = appModule.initializeApp(config, "homeops");
  auth = authModule.getAuth(firebaseApp);
  db = fsModule.initializeFirestore(firebaseApp, {
    localCache: fsModule.persistentLocalCache({ tabManager: fsModule.persistentMultipleTabManager() })
  });
  setRefs();
  cloud.enabled = true;

  // The list of homes is shared too: send it whenever it changes here.
  const originalSaveHomes = APP.Core.saveHomes;
  saveHomesLocal = function (reg) { return originalSaveHomes.call(APP.Core, reg); };
  APP.Core.saveHomes = function (reg) {
    const before = localStorage.getItem(APP.Core.homesKey);
    const result = saveHomesLocal(reg);
    if (localStorage.getItem(APP.Core.homesKey) !== before && cloud.user) {
      pushHomes();
    }
    return result;
  };

  // Every local save also schedules a cloud save.
  const originalSave = APP.Core.save;
  saveLocal = function () { return originalSave.call(APP.Core); };
  APP.Core.save = function () {
    const result = saveLocal();
    schedulePush();
    return result;
  };

  // Phones suspend apps in the background, so send any waiting save as the app is hidden.
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden") {
      flush();
    }
  });
  window.addEventListener("pagehide", flush);
  window.addEventListener("online", function () { if (cloud.ready) { setStatus("synced"); } });
  window.addEventListener("offline", function () { if (cloud.ready) { setStatus("offline"); } });

  setStatus("connecting");
  getRedirectResult(auth).catch(function (error) {
    APP.Dom.toast("Sign-in failed: " + (error.message || error.code), "danger");
  });

  onAuthStateChanged(auth, function (user) {
    if (user) {
      connect(user);
    } else {
      cloud.user = null;
      cloud.ready = false;
      setStatus("signed-out");
      refreshChrome();
    }
  });
}

main();
