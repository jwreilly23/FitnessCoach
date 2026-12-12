// ── SERVICE WORKER ─────────────────────────────────────
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

// ── DB ─────────────────────────────────────────────────
const DB_NAME = 'fitnesscoach';
const DB_VER  = 1;
let db;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = e => {
      const d = e.target.result;
      if (!d.objectStoreNames.contains('workouts')) {
        const ws = d.createObjectStore('workouts', { keyPath: 'id', autoIncrement: true });
        ws.createIndex('date', 'date');
      }
      if (!d.objectStoreNames.contains('settings')) {
        d.createObjectStore('settings', { keyPath: 'key' });
      }
    };
    req.onsuccess = e => { db = e.target.result; resolve(db); };
    req.onerror   = () => reject(req.error);
  });
}

function txStore(name, mode = 'readonly') {
  return db.transaction(name, mode).objectStore(name);
}

function dbGetAll(store) {
  return new Promise((res, rej) => {
    const req = txStore(store).getAll();
    req.onsuccess = () => res(req.result);
    req.onerror   = () => rej(req.error);
  });
}

function dbPut(store, value) {
  return new Promise((res, rej) => {
    const req = txStore(store, 'readwrite').put(value);
    req.onsuccess = () => res(req.result);
    req.onerror   = () => rej(req.error);
  });
}

function dbDelete(store, key) {
  return new Promise((res, rej) => {
    const req = txStore(store, 'readwrite').delete(key);
    req.onsuccess = () => res();
    req.onerror   = () => rej(req.error);
  });
}

async function getSetting(key, fallback = null) {
  return new Promise(res => {
    const req = txStore('settings').get(key);
    req.onsuccess = () => res(req.result ? req.result.value : fallback);
    req.onerror   = () => res(fallback);
  });
}

function setSetting(key, value) {
  return dbPut('settings', { key, value });
}

// ── STATE ───────────────────────────────────────────────
let exercises = null;   // loaded from exercises.json
let activeDay = 1;      // current log tab: 1–4, or OTHER_DAY_ID for the Other tab
const OTHER_DAY_ID = 0;

// Day definition for a tab id; the Other tab offers every exercise, none prefilled
function dayById(id) {
  if (id === OTHER_DAY_ID) {
    const seen = new Set();
    const all = exercises.days.flatMap(d => d.exercises)
      .filter(e => !seen.has(e.id) && seen.add(e.id))
      .map(e => ({ ...e, primary: false }));
    return { id: OTHER_DAY_ID, label: 'Other', exercises: all };
  }
  return exercises.days.find(d => d.id === id);
}
const exerciseById = id => exercises.days.flatMap(d => d.exercises).find(e => e.id === id);
let sessionSets = {};   // { exerciseId: [{reps, weight, rpe}] }
let sessionCardio = []; // [{ type, minutes }]
let sessionFitbit = null; // Fitbit lifting session attached to the workout on the form
let progressCharts = {};
let logDate = localDateStr(); // 'YYYY-MM-DD' (local) the workout is logged for
let logDatePicked = false;
let editingWorkout = null;    // saved workout being edited, or null when logging a new one    // true once the user picks a date other than today

// ── DATE HELPERS ────────────────────────────────────────
// Local calendar date as 'YYYY-MM-DD' (toISOString would give the UTC date)
function localDateStr(d = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function parseLocalDate(str) {
  const [y, m, d] = str.split('-').map(Number);
  return new Date(y, m - 1, d);
}

// Workouts logged on or before the selected log date, so backlogging an
// older day pre-fills from what came before it rather than from later sessions
function workoutsUpToLogDate(workouts) {
  return workouts.filter(w => localDateStr(new Date(w.date)) <= logDate);
}

// ── BOOT ────────────────────────────────────────────────
async function boot() {
  await openDB();
  exercises = await fetch('exercises.json').then(r => r.json());
  await migrateCardioTypes();
  loadSettings();
  activeDay = await getNextDay(await dbGetAll('workouts')); // Log opens on the day that's up
  exerciseOrder = await getSetting('exerciseOrder', {}) || {};
  await renderHome();
  renderLog();
  renderHistory();
  renderProgress();
  setupNav();
  setupModal();
  setupRangeToggle();
}

// Cardio minutes for Fitbit-recorded sessions = minutes of that session with
// heart rate above 80 bpm (hrMinutes, from Fitbit's per-minute heart rate), so
// long easy sessions like hikes don't skew cardio totals. Until heart rate has
// been checked (or if the watch recorded none), the full session length is used.
// The full length is always kept as fitbitMinutes.
const CARDIO_HR_BPM = 80;

function applyCardioMinutes(c) {
  if (!c.fitbitId) return false;
  const full = c.fitbitMinutes ?? c.minutes;
  const minutes = c.hrMinutes ?? full;
  if (c.fitbitMinutes === full && c.minutes === minutes) return false;
  c.fitbitMinutes = full;
  c.minutes = minutes;
  return true;
}

// Data fixes run on load:
// - outdoor cycling was always lawn mowing
// - Fitbit cardio minutes follow the heart-rate rule (undoes the old AZM cap)
// - Fitbit-imported walk/hike entries below the workout bar are removed
//   (only standalone entries that contain nothing else)
async function migrateCardioTypes() {
  const renames = { 'Cycling (outdoor)': 'Lawn Mowing' };
  for (const w of await dbGetAll('workouts')) {
    const cardio = w.cardio || [];
    const weakWalkOnly = !hasLifting(w) && !w.fitbit && !w.notes && cardio.length &&
      cardio.every(c => c.fitbitId && c.type === 'Walk/Hike' && !walkCounts(c.fitbitMinutes ?? c.minutes, c.azm));
    if (weakWalkOnly) { await dbDelete('workouts', w.id); continue; }
    let changed = false;
    (w.cardio || []).forEach(c => {
      if (renames[c.type]) { c.type = renames[c.type]; changed = true; }
      if (applyCardioMinutes(c)) changed = true;
    });
    if (changed) await dbPut('workouts', w);
  }
}

// ── NAV ─────────────────────────────────────────────────
function setupNav() {
  document.querySelectorAll('.nav-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const view = btn.dataset.view;
      document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
      document.getElementById('view-' + view).classList.add('active');
      if (view === 'log' && !logDatePicked && logDate !== localDateStr()) {
        setLogDate(localDateStr()); // app left open past midnight
      }
      if (view === 'progress') refreshProgress();
      if (view === 'history') renderHistory();
    });
  });
}

// ── HOME ─────────────────────────────────────────────────
async function renderHome() {
  const now = new Date();
  document.getElementById('home-date').textContent =
    now.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });

  const workouts = await dbGetAll('workouts');
  const next = await getNextDay(workouts);
  const day = exercises.days.find(d => d.id === next);

  document.getElementById('next-workout-title').textContent = day.label;
  document.getElementById('next-workout-sub').textContent =
    `Day ${day.id} of 4 · ${day.exercises.filter(e => e.primary).length} primary exercises`;

  document.getElementById('start-workout-btn').onclick = async () => {
    setLogDate(localDateStr(), false);
    activeDay = next;
    highlightDayTab();
    await initSessionForDay(activeDay);
    document.querySelector('[data-view="log"]').click();
  };

  renderWeekCards(workouts, now);

  // Streak
  const streak = calcStreak(workouts);
  document.getElementById('streak-display').innerHTML =
    `${streak} <span>${streak === 1 ? 'day' : 'days'}</span>`;
}

// ── HOME: LAST WEEK + THIS WEEK'S GOALS ──────────────────
function weekStats(workouts, start) {
  const end = new Date(start);
  end.setDate(end.getDate() + 7);
  const inWeek = workouts.filter(w => { const d = new Date(w.date); return d >= start && d < end; });
  return {
    days: Object.values(groupByDate(inWeek)).filter(isWorkoutDay).length,
    cardio: Math.round(inWeek.reduce((s, w) => s + cardioParts(w).reduce((a, c) => a + c.minutes, 0), 0)),
    prs: inWeek.reduce((s, w) => s + workoutPRs(w, workouts).length, 0)
  };
}

function renderWeekCards(workouts, now) {
  const thisStart = getWeekStart(now);
  const lastStart = new Date(thisStart); lastStart.setDate(lastStart.getDate() - 7);
  const prevStart = new Date(thisStart); prevStart.setDate(prevStart.getDate() - 14);
  const thisW = weekStats(workouts, thisStart);
  const last = weekStats(workouts, lastStart);
  const prev = weekStats(workouts, prevStart);

  // Last week: brief, positive
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const facts = [plural(last.days, 'workout day'), `${last.cardio} cardio min`]
    .concat(last.prs ? [plural(last.prs, 'PR')] : []);
  let cheer;
  if (!last.days && !last.cardio) cheer = 'Fresh start this week. Let\'s go!';
  else if (last.days > prev.days) cheer = `Up ${plural(last.days - prev.days, 'day')} on the week before. Great momentum!`;
  else if (last.days === prev.days && last.cardio > prev.cardio) cheer = 'Same days, more cardio. Nice push!';
  else if (last.days === prev.days) cheer = 'Matched the week before. Solid consistency!';
  else if (last.prs) cheer = 'New PRs on the board. Strong week!';
  else cheer = 'Every session counts. Keep it rolling!';
  document.getElementById('last-week-facts').textContent = facts.join(' · ');
  document.getElementById('last-week-cheer').textContent = cheer;

  // This week's goals, kept achievable:
  // - workout days: 4, or 3 if last week had fewer than 3
  // - cardio: average weekly cardio minutes over the last 4 full weeks (nearest 10, at least 30)
  const dayGoal = last.days < 3 ? 3 : 4;
  let monthCardio = 0;
  for (let k = 1; k <= 4; k++) {
    const start = new Date(thisStart);
    start.setDate(start.getDate() - 7 * k);
    monthCardio += weekStats(workouts, start).cardio;
  }
  const cardioGoal = Math.max(30, Math.round(monthCardio / 4 / 10) * 10);
  const goalRow = (label, have, goal, unit) => {
    const pct = Math.min(100, Math.round(have / goal * 100));
    const met = have >= goal;
    return `<div class="goal-row${met ? ' met' : ''}">
      <div class="goal-top"><span>${label}</span><span>${met ? 'Done ✓' : `${have} / ${goal}${unit}`}</span></div>
      <div class="goal-bar"><div style="width:${pct}%"></div></div>
    </div>`;
  };
  document.getElementById('week-goals').innerHTML =
    goalRow('Workout days', thisW.days, dayGoal, '') +
    goalRow('Cardio minutes', thisW.cardio, cardioGoal, ' min');
}

// A saved entry with lifting sets (cardio-only entries don't count as a training day)
const hasLifting = w => Object.keys(w.sets || {}).length > 0;
// Any lifting session: logged sets, or a lifting session imported from Fitbit
const isLiftWorkout = w => hasLifting(w) || !!w.fitbit?.isLift;

function workoutTitle(w) {
  const day = exercises.days.find(d => d.id === w.dayId);
  if (isLiftWorkout(w)) return day ? `Day ${day.id}: ${day.label}` : w.fitbit && !hasLifting(w) ? 'Weightlifting (Fitbit)' : 'Weightlifting';
  return 'Cardio';
}

// The training day that's "up": whichever of D1–D4 was done longest ago
// (a day never done comes first; ties go to the lower day number)
async function getNextDay(workouts) {
  const lastDone = {};
  workouts.filter(w => isLiftWorkout(w) && w.dayId).forEach(w => {
    const t = new Date(w.date).getTime();
    if (!(lastDone[w.dayId] >= t)) lastDone[w.dayId] = t;
  });
  return exercises.days
    .map(d => ({ id: d.id, t: lastDone[d.id] ?? -Infinity }))
    .sort((a, b) => a.t - b.t || a.id - b.id)[0].id;
}

function getWeekStart(date) {
  const d = new Date(date);
  d.setHours(0,0,0,0);
  d.setDate(d.getDate() - d.getDay()); // Sunday
  return d;
}

function calcStreak(workouts) {
  if (!workouts.length) return 0;
  const dates = [...new Set(workouts.map(w => w.date.slice(0,10)))].sort().reverse();
  let streak = 0;
  let check = new Date(); check.setHours(0,0,0,0);
  for (const d of dates) {
    const wDate = new Date(d);
    const diff  = Math.round((check - wDate) / 86400000);
    if (diff > 1) break;
    streak++;
    check = wDate;
  }
  return streak;
}

// ── LOG ──────────────────────────────────────────────────
function renderLog() {
  // Build day tabs
  const tabs = document.getElementById('day-tabs');
  tabs.innerHTML = '';
  [...exercises.days, { id: OTHER_DAY_ID, label: 'Other' }].forEach(day => {
    const btn = document.createElement('button');
    btn.className = 'day-tab' + (day.id === activeDay ? ' active' : '');
    btn.dataset.day = day.id;
    btn.textContent = day.id === OTHER_DAY_ID ? 'Other' : `D${day.id}: ${day.label}`;
    btn.onclick = () => {
      activeDay = day.id;
      highlightDayTab();
      initSessionForDay(activeDay);
    };
    tabs.appendChild(btn);
  });

  // Cardio types
  const ct = document.getElementById('cardio-type');
  ct.innerHTML = '<option value="">Type…</option>';
  exercises.cardioTypes.forEach(t => {
    ct.innerHTML += `<option value="${t}">${t}</option>`;
  });

  // Date picker: defaults to today, can be moved back to backlog a past day
  const dateInput = document.getElementById('log-date');
  dateInput.onchange = () => {
    const today = localDateStr();
    let val = dateInput.value || today;
    if (val > today) val = today; // no logging in the future
    logDatePicked = val !== today;
    setLogDate(val);
  };
  document.getElementById('log-today-btn').onclick = () => {
    logDatePicked = false;
    setLogDate(localDateStr());
  };
  updateLogDateUI();

  document.getElementById('add-cardio-btn').onclick = addCardio;
  setupCardDrag();
  document.getElementById('fitbit-check-btn').onclick = checkFitbit;
  document.getElementById('save-workout-btn').onclick = saveWorkout;
  document.getElementById('log-new-btn').onclick = () => initSessionForDay(activeDay, { fresh: true });
  document.getElementById('add-alternate-btn').onclick = addAlternateExercise;

  initSessionForDay(activeDay);
}

// Change the log date and reload pre-filled baselines for it
function setLogDate(dateStr, reload = true) {
  logDate = dateStr;
  if (dateStr === localDateStr()) logDatePicked = false;
  updateLogDateUI();
  if (reload) initSessionForDay(activeDay);
}

function updateLogDateUI() {
  const today = localDateStr();
  const input = document.getElementById('log-date');
  input.max   = today;
  input.value = logDate;
  const isToday = logDate === today;
  document.getElementById('log-today-btn').classList.toggle('hidden', isToday);
  const note = document.getElementById('log-date-note');
  note.classList.toggle('hidden', isToday);
  if (!isToday) {
    note.textContent = 'Backlogging: ' + parseLocalDate(logDate).toLocaleDateString('en-US',
      { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
  }
}

function highlightDayTab() {
  document.querySelectorAll('.day-tab').forEach(t =>
    t.classList.toggle('active', Number(t.dataset.day) === activeDay));
}

const sameDate = w => localDateStr(new Date(w.date)) === logDate;

// Load the form for a day. If this day was already logged on the selected date,
// open that entry for editing; otherwise (or with fresh) start a new log
// pre-filled from the last time this day was done.
async function initSessionForDay(dayId, { fresh = false } = {}) {
  const day = dayById(dayId);
  const all = await dbGetAll('workouts');
  const byNewest = (a, b) => new Date(b.date) - new Date(a.date);

  editingWorkout = fresh || dayId === OTHER_DAY_ID ? null
    : all.filter(w => w.dayId === dayId && sameDate(w)).sort(byNewest)[0] || null;

  sessionSets = {};
  if (editingWorkout) {
    Object.entries(editingWorkout.sets || {}).forEach(([exId, rows]) => {
      sessionSets[exId] = rows.map(r => ({ ...r }));
    });
    sessionCardio = (editingWorkout.cardio || []).map(c => ({ ...c }));
    sessionFitbit = editingWorkout.fitbit ? { ...editingWorkout.fitbit } : null;
    document.getElementById('workout-notes').value = editingWorkout.notes || '';
  } else {
    const last = workoutsUpToLogDate(all).filter(w => w.dayId === dayId).sort(byNewest)[0];
    day.exercises.filter(e => e.primary).forEach(ex => {
      const prevSets = last?.sets?.[ex.id] || [];
      sessionSets[ex.id] = prevSets.length
        ? prevSets.map(s => ({ ...s, rpe: '' })) // reps/weight carry over; RPE starts blank so you can mark sets as you go
        : [{ reps: '', weight: '', rpe: '' }];
    });
    sessionCardio = [];
    sessionFitbit = null;
    document.getElementById('workout-notes').value = '';
  }

  renderCardioList();
  document.getElementById('fitbit-list').innerHTML = ''; // results belong to the previous date/day
  updateSaveButtons();
  buildAlternateSelect(dayId);
  renderExerciseList();
}

function updateSaveButtons() {
  const editing = !!editingWorkout;
  document.getElementById('save-workout-btn').textContent = editing ? 'Update Workout' : 'Save Workout';
  document.getElementById('log-new-btn').classList.toggle('hidden', !editing);
  const note = document.getElementById('log-edit-note');
  note.classList.toggle('hidden', !editing);
  if (editing) {
    const when = new Date(editingWorkout.date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    note.textContent = `Editing the workout already logged for ${when}`;
  }
}

// Any exercise for this day that isn't on the form yet (primaries first)
function buildAlternateSelect(dayId) {
  const day = dayById(dayId);
  const sel = document.getElementById('alternate-select');
  sel.innerHTML = '<option value="">— select —</option>';
  [...day.exercises].sort((a, b) => b.primary - a.primary).forEach(ex => {
    if (!sessionSets[ex.id]) {
      sel.innerHTML += `<option value="${ex.id}">${ex.name}${ex.primary || dayId === OTHER_DAY_ID ? '' : ' (alt)'}</option>`;
    }
  });
}

function addAlternateExercise() {
  const id = document.getElementById('alternate-select').value;
  if (!id) return;
  sessionSets[id] = [{ reps: '', weight: '', rpe: '' }];
  buildAlternateSelect(activeDay);
  renderExerciseList();
}

// Saved card order per Log tab ({ tabId: [exId, ...] }), set by long-press dragging
let exerciseOrder = {};

// Put the form's exercises in the saved order for this tab (new ones keep their place at the end)
function applySavedOrder() {
  const order = exerciseOrder[activeDay] || [];
  const rank = id => { const i = order.indexOf(id); return i < 0 ? order.length + 1 : i; };
  const keys = Object.keys(sessionSets);
  const sorted = keys.map((k, i) => [k, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(x => x[0]);
  const reordered = {};
  sorted.forEach(k => { reordered[k] = sessionSets[k]; });
  sessionSets = reordered;
}

function renderExerciseList() {
  const day = dayById(activeDay);
  document.getElementById('log-title').textContent = `Log: ${day.label}`;
  const list = document.getElementById('exercise-list');
  list.innerHTML = '';
  applySavedOrder();

  Object.keys(sessionSets).forEach(exId => {
    const ex = day.exercises.find(e => e.id === exId);
    if (!ex) return;
    list.appendChild(buildExerciseCard(ex));
  });
}

// ── DRAG TO REORDER ──────────────────────────────────────
// Long-press a card (not on an input or button) and drag it up or down. The new order
// is saved for this tab, merged with the existing order so exercises not on the form
// today keep their places.
function saveCardOrder() {
  const shown = [...document.querySelectorAll('#exercise-list .exercise-card')].map(c => c.dataset.exId);
  const reordered = {};
  shown.forEach(id => { reordered[id] = sessionSets[id]; });
  sessionSets = reordered;
  const previous = (exerciseOrder[activeDay] || []).filter(id => !shown.includes(id));
  // Keep exercises that weren't shown roughly where they were: after the shown ones
  exerciseOrder[activeDay] = [...shown, ...previous];
  setSetting('exerciseOrder', exerciseOrder);
}

function setupCardDrag() {
  const list = document.getElementById('exercise-list');
  const LONG_PRESS_MS = 400, MOVE_CANCEL_PX = 10;
  let timer = null, startX = 0, startY = 0, drag = null;

  const isControl = el => el.closest('input, select, textarea, button, a, .form-link');
  const pointFrom = e => (e.touches ? e.touches[0] : e);

  const begin = (card, y) => {
    const rect = card.getBoundingClientRect();
    const ph = document.createElement('div');
    ph.className = 'exercise-card-placeholder';
    ph.style.height = rect.height + 'px';
    card.after(ph);
    card.classList.add('dragging');
    card.style.width = rect.width + 'px';
    card.style.top = rect.top + 'px';
    card.style.left = rect.left + 'px';
    drag = { card, ph, offset: y - rect.top };
    navigator.vibrate?.(15);
  };

  const moveTo = y => {
    const { card, ph, offset } = drag;
    card.style.top = (y - offset) + 'px';
    // Move the placeholder past whichever card's middle the finger crossed
    const others = [...list.querySelectorAll('.exercise-card:not(.dragging)')];
    const before = others.find(c => { const r = c.getBoundingClientRect(); return y < r.top + r.height / 2; });
    if (before) { if (before.previousElementSibling !== ph) list.insertBefore(ph, before); }
    else if (list.lastElementChild !== ph) list.appendChild(ph);
    // Scroll the page when dragging near the top or bottom edge
    if (y < 80) window.scrollBy(0, -12);
    else if (y > innerHeight - 140) window.scrollBy(0, 12);
  };

  const finish = () => {
    clearTimeout(timer); timer = null;
    if (!drag) return;
    const { card, ph } = drag;
    ph.replaceWith(card);
    card.classList.remove('dragging');
    card.style.width = card.style.top = card.style.left = '';
    drag = null;
    saveCardOrder();
  };

  const onDown = e => {
    const card = e.target.closest('.exercise-card');
    if (!card || isControl(e.target) || (e.button !== undefined && e.button !== 0)) return;
    const pt = pointFrom(e);
    startX = pt.clientX; startY = pt.clientY;
    timer = setTimeout(() => { timer = null; begin(card, startY); }, LONG_PRESS_MS);
  };
  const onMove = e => {
    const pt = pointFrom(e);
    if (drag) { e.preventDefault(); moveTo(pt.clientY); return; }
    if (timer && Math.hypot(pt.clientX - startX, pt.clientY - startY) > MOVE_CANCEL_PX) {
      clearTimeout(timer); timer = null; // finger moved first: it's a scroll, not a long press
    }
  };

  list.addEventListener('touchstart', onDown, { passive: true });
  document.addEventListener('touchmove', onMove, { passive: false });
  document.addEventListener('touchend', finish);
  document.addEventListener('touchcancel', finish);
  list.addEventListener('mousedown', onDown);
  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', finish);
  // Stop the long-press text-selection / context menu on cards
  list.addEventListener('contextmenu', e => { if (e.target.closest('.exercise-card') && !isControl(e.target)) e.preventDefault(); });
}

function buildExerciseCard(ex) {
  const card = document.createElement('div');
  card.className = 'exercise-card';
  card.dataset.exId = ex.id;

  const sets = sessionSets[ex.id];

  card.innerHTML = `
    <div class="exercise-header">
      <img class="exercise-thumb" src="${ex.images?.[0] || ''}" alt="" loading="lazy"
           onerror="this.style.visibility='hidden'" />
      <div class="exercise-info">
        <div class="exercise-name">${ex.name}</div>
        <div class="exercise-baseline" id="baseline-${ex.id}"></div>
      </div>
      <span class="exercise-tag${ex.primary ? '' : ' alt'}">${ex.primary ? 'PRIMARY' : 'ALT'}</span>
      <button class="exercise-remove" title="Remove exercise" aria-label="Remove ${ex.name}">×</button>
    </div>
    <div class="exercise-body">
      <div class="sets-header">
        <span>SET</span><span>REPS</span><span>WEIGHT</span><span>RPE</span><span></span>
      </div>
      <div class="sets-container" id="sets-${ex.id}"></div>
      <button class="add-set-btn" data-ex="${ex.id}">+ Add Set</button>
      <button class="form-link" data-ex="${ex.id}">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-6h2v6zm0-8h-2V7h2v2z"/></svg>
        Form &amp; Info
      </button>
    </div>
  `;

  // Render sets
  renderSetsFor(ex.id, card);

  // Add set
  card.querySelector('.add-set-btn').onclick = () => {
    const lastSet = sessionSets[ex.id].slice(-1)[0] || {};
    sessionSets[ex.id].push({ reps: lastSet.reps || '', weight: lastSet.weight || '', rpe: '' });
    renderSetsFor(ex.id, card);
  };

  // Remove exercise from this workout (can be re-added from the Add Exercise list)
  card.querySelector('.exercise-remove').onclick = () => {
    delete sessionSets[ex.id];
    buildAlternateSelect(activeDay);
    renderExerciseList();
  };

  // Form modal
  card.querySelector('.form-link').onclick = e => {
    e.stopPropagation();
    openModal(ex);
  };

  // Show baseline
  loadBaseline(ex.id);

  return card;
}

function renderSetsFor(exId, card) {
  const container = card
    ? card.querySelector(`#sets-${exId}`)
    : document.querySelector(`#sets-${exId}`);
  if (!container) return;
  container.innerHTML = '';

  sessionSets[exId].forEach((set, i) => {
    const row = document.createElement('div');
    row.className = 'set-row';
    row.innerHTML = `
      <div class="set-num">${i + 1}</div>
      <input class="set-input" type="number" min="1" placeholder="—" value="${set.reps}" data-field="reps" />
      <input class="set-input" type="number" min="0" step="2.5" placeholder="lbs" value="${set.weight}" data-field="weight" />
      <input class="set-input" type="number" min="1" max="10" placeholder="—" value="${set.rpe}" data-field="rpe" />
      <button class="set-del" title="Remove set">×</button>
    `;

    row.querySelectorAll('.set-input').forEach(inp => {
      inp.oninput = () => {
        sessionSets[exId][i][inp.dataset.field] = inp.value;
      };
    });

    row.querySelector('.set-del').onclick = () => {
      sessionSets[exId].splice(i, 1);
      if (!sessionSets[exId].length) sessionSets[exId].push({ reps: '', weight: '', rpe: '' });
      renderSetsFor(exId, null);
    };

    container.appendChild(row);
  });
}

async function loadBaseline(exId) {
  const workouts = workoutsUpToLogDate(await dbGetAll('workouts'))
    .filter(w => w.id !== editingWorkout?.id); // don't compare an entry to itself
  const last = workouts
    .filter(w => (activeDay === OTHER_DAY_ID || w.dayId === activeDay) && w.sets?.[exId]?.length)
    .sort((a, b) => new Date(b.date) - new Date(a.date))[0];

  const el = document.getElementById('baseline-' + exId);
  if (!el) return;
  if (!last) { el.textContent = 'No history'; return; }

  const sets = last.sets[exId];
  const dateStr = new Date(last.date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  // Average weight across sets (the first set is often a lighter warm-up), plus the top weight
  const weights = sets.map(st => parseFloat(st.weight)).filter(w => w > 0);
  const avg = weights.length ? Math.round(weights.reduce((a, b) => a + b, 0) / weights.length * 2) / 2 : null;
  const top = weights.length ? Math.max(...weights) : null;
  const reps = sets.map(st => st.reps).filter(r => r !== '' && r != null);
  const repsText = reps.length && reps.every(r => r == reps[0]) ? `${sets.length}×${reps[0]}` : `${sets.length} sets: ${reps.join('/')}`;
  const weightText = avg == null ? '' : top !== avg ? ` @ avg ${avg} lbs (top ${top})` : ` @ ${avg} lbs`;
  el.textContent = `Last (${dateStr}): ${repsText}${weightText}`;
}

// ── CARDIO ───────────────────────────────────────────────
function addCardio() {
  const type = document.getElementById('cardio-type').value;
  const min  = parseInt(document.getElementById('cardio-minutes').value);
  if (!type || !min || min < 1) { showToast('Enter type and minutes', 'error'); return; }
  sessionCardio.push({ type, minutes: min });
  document.getElementById('cardio-minutes').value = '';
  renderCardioList();
}

function renderCardioList() {
  const list = document.getElementById('cardio-list');
  list.innerHTML = '';
  sessionCardio.forEach((c, i) => {
    const div = document.createElement('div');
    div.className = 'cardio-item';
    div.innerHTML = `<span>${c.type} — ${c.minutes} min</span><button>×</button>`;
    div.querySelector('button').onclick = () => {
      sessionCardio.splice(i, 1);
      renderCardioList();
      if (document.querySelector('.fitbit-item')) renderFitbitList();
    };
    list.appendChild(div);
  });
}

// ── FITBIT (Google Health API) ───────────────────────────
// Reads Fitbit-recorded exercise sessions for the selected log date so they
// can be added as cardio in one tap. Sign-in uses Google's browser token flow
// (no server): an access token lasts about an hour, then Google asks again.
const FITBIT = {
  clientId: '32159203608-v1u4lc1j6c4lg4306omusfa1sn5kr770.apps.googleusercontent.com',
  // activity: workouts and steps; health metrics: heart rate during workouts
  scope:    'https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly ' +
            'https://www.googleapis.com/auth/googlehealth.health_metrics_and_measurements.readonly',
  api:      'https://health.googleapis.com/v4/users/me/dataTypes'
};

// Fitbit exercise type -> this app's cardio type
const FITBIT_CARDIO_MAP = {
  TREADMILL: 'Treadmill', TREADMILL_WALK: 'Treadmill', INCLINE_WALK: 'Treadmill', INCLINE_RUN: 'Treadmill',
  STAIRCLIMBER: 'Stairmaster',
  ELLIPTICAL: 'Elliptical',
  ROWING_MACHINE: 'Rowing Machine',
  STATIONARY_BIKE: 'Stationary Bike', SPINNING: 'Stationary Bike', ASSAULT_BIKE: 'Stationary Bike',
  RUNNING: 'Running (outdoor)', TRAIL_RUN: 'Running (outdoor)',
  // Fitbit auto-detects mowing as biking (Jack doesn't bike outdoors), so these are mowing
  BIKING: 'Lawn Mowing', OUTDOOR_BIKE: 'Lawn Mowing', MOUNTAIN_BIKE: 'Lawn Mowing', ELECTRIC_BIKE: 'Lawn Mowing',
  MOWING_LAWN: 'Lawn Mowing',
  WALKING: 'Walk/Hike', HIKING: 'Walk/Hike', POWER_WALKING: 'Walk/Hike', NORDIC_WALKING: 'Walk/Hike',
  BACKPACKING: 'Walk/Hike', RUCKING: 'Walk/Hike', WALK_WITH_WEIGHTS: 'Walk/Hike',
  SWIMMING: 'Swimming', SWIMMING_POOL: 'Swimming', SWIMMING_OPEN_WATER: 'Swimming',
  JUMPING_ROPE: 'Jump Rope'
};
// Lifting sessions are already logged as sets, so they aren't offered as cardio
const FITBIT_LIFT_TYPES = new Set(['WEIGHTS', 'WEIGHTLIFTING', 'STRENGTH_TRAINING', 'FREE_WEIGHTS',
  'WEIGHT_MACHINES', 'POWERLIFTING', 'FUNCTIONAL_STRENGTH_TRAINING', 'CORE_TRAINING', 'BODY_WEIGHT',
  'CALISTHENICS', 'CIRCUIT_TRAINING', 'CROSSFIT', 'RESISTANCE_BANDS', 'TRX']);

let fitbitToken = null; // { value, expires }
try { fitbitToken = JSON.parse(sessionStorage.getItem('fitbitToken')); } catch {}
let fitbitSessions = [];

// Must be called straight from a tap (no await before it) so the sign-in popup isn't blocked
function getFitbitToken() {
  if (fitbitToken && fitbitToken.scope === FITBIT.scope && fitbitToken.expires > Date.now() + 60000) {
    return Promise.resolve(fitbitToken.value);
  }
  return new Promise((resolve, reject) => {
    if (!window.google?.accounts?.oauth2) {
      reject(new Error('Google sign-in didn\'t load. Check your connection and try again.'));
      return;
    }
    const client = google.accounts.oauth2.initTokenClient({
      client_id: FITBIT.clientId,
      scope: FITBIT.scope,
      callback: resp => {
        if (resp.error || !resp.access_token) {
          reject(new Error('Sign-in was cancelled or failed (' + (resp.error || 'no token') + ').'));
          return;
        }
        fitbitToken = { value: resp.access_token, scope: FITBIT.scope,
                        expires: Date.now() + (resp.expires_in || 3600) * 1000 };
        try { sessionStorage.setItem('fitbitToken', JSON.stringify(fitbitToken)); } catch {}
        resolve(fitbitToken.value);
      },
      error_callback: err => reject(new Error('Sign-in window closed or blocked (' + (err?.type || 'error') + ').'))
    });
    client.requestAccessToken({ prompt: '' });
  });
}

async function fetchFitbitSessions(dateStr, token) {
  const next = parseLocalDate(dateStr);
  next.setDate(next.getDate() + 1);
  const filter = `exercise.interval.civil_start_time >= "${dateStr}" AND ` +
                 `exercise.interval.civil_start_time < "${localDateStr(next)}"`;
  const url = `${FITBIT.api}/exercise/dataPoints?pageSize=25&filter=${encodeURIComponent(filter)}`;
  const resp = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
  if (resp.status === 401) {
    fitbitToken = null;
    try { sessionStorage.removeItem('fitbitToken'); } catch {}
    throw new Error('Google sign-in expired. Tap again to sign back in.');
  }
  if (!resp.ok) {
    let detail = '';
    try { detail = (await resp.json()).error?.message || ''; } catch {}
    throw new Error(`Fitbit request failed (${resp.status}). ${detail}`);
  }
  const data = await resp.json();
  return (data.dataPoints || [])
    .filter(dp => dp.exercise)
    .sort((a, b) => new Date(a.exercise.interval.startTime) - new Date(b.exercise.interval.startTime));
}

function checkFitbit() {
  const list = document.getElementById('fitbit-list');
  const forDate = logDate;
  list.innerHTML = '<p class="muted">Checking Fitbit…</p>';
  getFitbitToken()
    .then(token => fetchFitbitSessions(forDate, token))
    .then(async sessions => {
      if (forDate !== logDate) return; // date changed while loading
      fitbitSessions = sessions;
      fitbitLinkedElsewhere = await liftIdsOnOtherWorkouts();
      renderFitbitList();
      // Attach the day's Fitbit lifting session automatically (its heart rate feeds cardio minutes)
      if (!sessionFitbit) {
        const lift = sessions.map(fitbitSessionInfo).find(x => x.isLift && !fitbitLinkedElsewhere.has(x.id));
        if (lift) await attachLiftSession(lift);
      }
      const twoWeeksAgo = new Date(); twoWeeksAgo.setDate(twoWeeksAgo.getDate() - 14);
      if (fitbitToken) fetchFitbitSteps(localDateStr(twoWeeksAgo), fitbitToken.value).catch(() => {});
    })
    .catch(err => {
      list.innerHTML = '';
      const p = document.createElement('p');
      p.className = 'muted fitbit-error';
      p.textContent = err.message;
      list.appendChild(p);
    });
}

function fitbitSessionInfo(dp) {
  const ex = dp.exercise;
  const start = new Date(ex.interval.startTime);
  const activeSec = parseFloat(ex.activeDuration);
  const minutes = Math.max(1, Math.round(activeSec > 0
    ? activeSec / 60
    : (new Date(ex.interval.endTime) - start) / 60000));
  const m = ex.metricsSummary || {};
  return {
    id: dp.name || ex.interval.startTime,
    name: ex.displayName || ex.exerciseType,
    cardioType: FITBIT_CARDIO_MAP[ex.exerciseType] || 'Other',
    isLift: FITBIT_LIFT_TYPES.has(ex.exerciseType),
    minutes,
    time: start.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }),
    calories: m.caloriesKcal ? Math.round(m.caloriesKcal) : null,
    avgHr: m.averageHeartRateBeatsPerMinute ? Number(m.averageHeartRateBeatsPerMinute) : null,
    azm: m.activeZoneMinutes ? Number(m.activeZoneMinutes) : null,
    exerciseType: ex.exerciseType,
    startTime: ex.interval.startTime,
    endTime: ex.interval.endTime
  };
}

// Fitbit lifting sessions already attached to a different workout that has logged sets
let fitbitLinkedElsewhere = new Set();
async function liftIdsOnOtherWorkouts() {
  const ids = new Set();
  (await dbGetAll('workouts')).forEach(w => {
    if (w.fitbit?.id && hasLifting(w) && w.id !== editingWorkout?.id) ids.add(w.fitbit.id);
  });
  return ids;
}

// Remove stand-alone "Weightlifting (Fitbit)" entries (imported by a sync) for a session
// that now lives on a logged workout, so it isn't counted twice
async function removeStandaloneLift(fitbitId, keepId) {
  for (const w of await dbGetAll('workouts')) {
    if (w.id !== keepId && w.fitbit?.id === fitbitId && !hasLifting(w) && !(w.cardio || []).length) {
      await dbDelete('workouts', w.id);
    }
  }
}

// Attach a Fitbit lifting session to the workout on the form, with its minutes above 80 bpm.
// When editing a saved workout it's saved right away (no need to tap Update).
async function attachLiftSession(s) {
  const meta = fitbitMeta(s);
  try {
    meta.hrMinutes = await fetchHrMinutes(s.startTime, s.endTime, fitbitToken.value);
    meta.hrChecked = true;
  } catch { /* the next sync will retry the heart-rate check */ }
  sessionFitbit = meta;
  if (editingWorkout) {
    editingWorkout.fitbit = meta;
    await dbPut('workouts', editingWorkout);
    await removeStandaloneLift(meta.id, editingWorkout.id);
    renderHome();
  }
  renderFitbitList();
  showToast(`Fitbit lifting attached${meta.hrMinutes ? ` · ${meta.hrMinutes} cardio min` : ''}`, 'success');
}

function renderFitbitList() {
  const list = document.getElementById('fitbit-list');
  list.innerHTML = '';
  if (!fitbitSessions.length) {
    list.innerHTML = '<p class="muted">No Fitbit workouts recorded on this day.</p>';
    return;
  }
  fitbitSessions.forEach(dp => {
    const s = fitbitSessionInfo(dp);
    const added = sessionCardio.some(c => c.fitbitId === s.id);
    const row = document.createElement('div');
    row.className = 'fitbit-item';
    const details = [s.time, `${s.minutes} min`,
      s.calories != null ? `${s.calories} cal` : '',
      s.avgHr != null ? `${s.avgHr} bpm avg` : '',
      s.azm != null ? `${s.azm} AZM` : ''].filter(Boolean).join(' · ');
    row.innerHTML = `
      <div class="fitbit-info">
        <div class="fitbit-name"></div>
        <div class="fitbit-meta"></div>
      </div>`;
    row.querySelector('.fitbit-name').textContent =
      s.name + (s.isLift ? ' (lifting)' : s.cardioType !== s.name ? ` → ${s.cardioType}` : '');
    row.querySelector('.fitbit-meta').textContent = details;
    if (s.isLift) {
      const btn = document.createElement('button');
      btn.className = 'btn btn-secondary fitbit-add';
      if (sessionFitbit?.id === s.id) {
        btn.textContent = 'Attached ✓';
        btn.disabled = true;
      } else if (fitbitLinkedElsewhere.has(s.id)) {
        btn.textContent = 'On another workout';
        btn.disabled = true;
      } else {
        btn.textContent = 'Attach';
        btn.onclick = async () => { btn.disabled = true; btn.textContent = 'Attaching…'; await attachLiftSession(s); };
      }
      row.appendChild(btn);
    }
    if (!s.isLift) {
      const btn = document.createElement('button');
      btn.className = 'btn btn-secondary fitbit-add';
      btn.textContent = added ? 'Added ✓' : 'Add';
      btn.disabled = added;
      btn.onclick = async () => {
        btn.disabled = true;
        btn.textContent = 'Adding…';
        const entry = { type: s.cardioType, minutes: s.minutes, fitbitMinutes: s.minutes, fitbitId: s.id,
                        fitbitStart: s.startTime, fitbitEnd: s.endTime,
                        azm: s.azm, avgHr: s.avgHr, calories: s.calories };
        try {
          entry.hrMinutes = await fetchHrMinutes(s.startTime, s.endTime, fitbitToken.value);
          entry.hrChecked = true;
        } catch { /* keep full length; the next sync will retry */ }
        applyCardioMinutes(entry);
        sessionCardio.push(entry);
        renderCardioList();
        renderFitbitList();
      };
      row.appendChild(btn);
    }
    list.appendChild(row);
  });
}

// Minutes of a session with heart rate above CARDIO_HR_BPM, from 1-minute heart-rate
// rollups over just that session's time window. null if the watch recorded no heart rate.
const sleep = ms => new Promise(r => setTimeout(r, ms));

// POST with retries: waits and retries when Google says "slow down" (429) or has a
// temporary server error, up to 6 tries with growing waits (about 1 min in total)
async function fitbitPost(url, body, token) {
  for (let attempt = 0; ; attempt++) {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (resp.status === 401) {
      fitbitToken = null;
      try { sessionStorage.removeItem('fitbitToken'); } catch {}
      throw new Error('Google sign-in expired.');
    }
    const retryable = resp.status === 429 || resp.status >= 500;
    if (!retryable || attempt >= 5) return resp;
    const wait = Number(resp.headers.get('Retry-After')) * 1000 || 2000 * 2 ** attempt;
    await sleep(Math.min(wait, 30000));
  }
}

async function fetchHrMinutes(startTime, endTime, token) {
  let count = 0, any = false, pageToken = '';
  for (let page = 0; page < 20; page++) {
    const resp = await fitbitPost(`${FITBIT.api}/heart-rate/dataPoints:rollUp`,
      { range: { startTime, endTime }, windowSize: '60s', ...(pageToken ? { pageToken } : {}) }, token);
    if (!resp.ok) {
      let detail = '';
      try { detail = (await resp.json()).error?.message || ''; } catch {}
      throw new Error(`Fitbit heart-rate request failed (${resp.status}). ${detail}`);
    }
    const data = await resp.json();
    (data.rollupDataPoints || []).forEach(p => {
      const bpm = p.heartRate?.beatsPerMinuteAvg;
      if (bpm == null) return;
      any = true;
      if (bpm > CARDIO_HR_BPM) count++;
    });
    pageToken = data.nextPageToken;
    if (!pageToken) break;
  }
  return any ? count : null;
}

// Work out heart-rate minutes for every Fitbit cardio entry that hasn't been checked yet
async function updateHrMinutes(token, onProgress = () => {}) {
  const workouts = await dbGetAll('workouts');
  const todo = [];
  workouts.forEach(w => (w.cardio || []).forEach(c => {
    if (c.fitbitId && c.fitbitStart && c.fitbitEnd && !c.hrChecked) todo.push({ w, c });
  }));
  // Lifting sessions too: their minutes above 80 bpm count as cardio minutes
  workouts.forEach(w => {
    const f = w.fitbit;
    if (f?.isLift && f.start && f.end && !f.hrChecked) todo.push({ w, lift: f });
  });
  let done = 0, failed = null;
  const total = todo.length;
  const worker = async () => {
    while (todo.length && !failed) { // stop all workers once one hits an error
      const { w, c, lift } = todo.shift();
      try {
        if (lift) lift.hrMinutes = await fetchHrMinutes(lift.start, lift.end, token);
        else c.hrMinutes = await fetchHrMinutes(c.fitbitStart, c.fitbitEnd, token);
      } catch (err) {
        failed = failed || err;
        return;
      }
      if (lift) lift.hrChecked = true;
      else { c.hrChecked = true; applyCardioMinutes(c); }
      await dbPut('workouts', w); // saved one by one, so progress survives an error
      done++;
      if (!failed) onProgress(done, total);
    }
  };
  await Promise.all([worker(), worker(), worker()]); // 3 at a time
  if (failed) {
    throw new Error(`Stopped checking heart rate: ${failed.message.trim().replace(/\.?$/, '.')} ` +
      `${done} of ${total} workouts were checked and saved. Tap a Sync button again to finish the rest.`);
  }
  return total;
}

// ── FITBIT HISTORY SYNC ──────────────────────────────────
// Pulls every Fitbit exercise session on the account. Re-runnable: sessions
// already imported are skipped. Cardio becomes cardio-only entries; lifting
// becomes a "Weightlifting (Fitbit)" entry, or attaches its Fitbit stats (AZM,
// heart rate) to a workout you already logged that day.

// A Fitbit walk/hike only counts as a workout if it's long and hard enough
const WALK_MIN_MINUTES = 45;
const WALK_MIN_AZM     = 15;
const walkCounts = (minutes, azm) => minutes >= WALK_MIN_MINUTES && (azm || 0) >= WALK_MIN_AZM;

// Unmapped Fitbit types that still count as cardio (imported as "Other").
// Everything else (walks, hikes, chores…) is skipped to keep history clean.
const FITBIT_OTHER_CARDIO = new Set(['HIIT', 'CARDIO_WORKOUT', 'AEROBIC_WORKOUT', 'INTERVAL_WORKOUT',
  'BOOTCAMP', 'KICKBOXING', 'BOXING', 'CROSS_TRAINING', 'TABATA_WORKOUT', 'STEP_TRAINING',
  'CARDIO_SCULPT', 'ZUMBA', 'DANCING', 'WATER_AEROBICS']);

const fitbitMeta = s => ({ id: s.id, type: s.exerciseType, name: s.name, isLift: s.isLift,
  minutes: s.minutes, azm: s.azm, avgHr: s.avgHr, calories: s.calories,
  start: s.startTime, end: s.endTime });

// Every exercise session Fitbit has, newest first, 25 per request
// sinceDateStr ('YYYY-MM-DD') limits the download to sessions starting on/after that date
async function fetchFitbitAll(token, onPage, sinceDateStr = null) {
  const all = [];
  let pageToken = '';
  const filter = sinceDateStr
    ? `&filter=${encodeURIComponent(`exercise.interval.civil_start_time >= "${sinceDateStr}"`)}` : '';
  for (let page = 0; page < 400; page++) { // safety cap: 10,000 sessions
    const url = `${FITBIT.api}/exercise/dataPoints?pageSize=25${filter}` +
                (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '');
    const resp = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
    if (resp.status === 401) {
      fitbitToken = null;
      try { sessionStorage.removeItem('fitbitToken'); } catch {}
      throw new Error('Google sign-in expired. Tap Sync again to sign back in.');
    }
    if (!resp.ok) {
      let detail = '';
      try { detail = (await resp.json()).error?.message || ''; } catch {}
      throw new Error(`Fitbit request failed (${resp.status}). ${detail}`);
    }
    const data = await resp.json();
    all.push(...(data.dataPoints || []).filter(dp => dp.exercise));
    onPage(all.length);
    pageToken = data.nextPageToken;
    if (!pageToken) break;
  }
  return all;
}

// Daily step totals from Fitbit (dailyRollUp, max 90 days per request), merged into settings
async function fetchFitbitSteps(fromDateStr, token, onChunk = () => {}) {
  const civil = (dateStr, end) => {
    const [year, month, day] = dateStr.split('-').map(Number);
    return { date: { year, month, day },
             time: end ? { hours: 23, minutes: 59, seconds: 59, nanos: 0 }
                       : { hours: 0, minutes: 0, seconds: 0, nanos: 0 } };
  };
  const saved = await getSetting('stepsByDate', {}) || {};
  const today = parseLocalDate(localDateStr());
  let start = parseLocalDate(fromDateStr);
  while (start <= today) {
    const end = new Date(start);
    end.setDate(end.getDate() + 89);
    if (end > today) end.setTime(today.getTime());
    const resp = await fitbitPost(`${FITBIT.api}/steps/dataPoints:dailyRollUp`, {
      range: { start: civil(localDateStr(start)), end: civil(localDateStr(end), true) },
      windowSizeDays: 1,
      pageSize: 90
    }, token);
    if (!resp.ok) {
      let detail = '';
      try { detail = (await resp.json()).error?.message || ''; } catch {}
      throw new Error(`Fitbit steps request failed (${resp.status}). ${detail}`);
    }
    const data = await resp.json();
    (data.rollupDataPoints || []).forEach(p => {
      const d = p.civilStartTime?.date;
      if (!d || !p.steps) return;
      saved[`${d.year}-${pad2(d.month)}-${pad2(d.day)}`] = Number(p.steps.countSum) || 0;
    });
    onChunk(localDateStr(end));
    start = new Date(end);
    start.setDate(start.getDate() + 1);
  }
  await setSetting('stepsByDate', saved);
  stepsByDate = saved;
}

// days = 7 for the quick weekly sync; null for the full history
function syncFitbitHistory(days = null) {
  const status = document.getElementById('fitbit-sync-status');
  const btns = [document.getElementById('fitbit-sync-btn'), document.getElementById('fitbit-sync-week-btn')];
  const since = days ? new Date(Date.now() - days * 86400000) : null;
  status.classList.remove('fitbit-error');
  status.textContent = 'Signing in…';
  btns.forEach(b => { b.disabled = true; });

  getFitbitToken() // called straight from the tap so the sign-in popup isn't blocked
    .then(token => {
      status.textContent = 'Downloading Fitbit workouts…';
      return fetchFitbitAll(token,
        n => { status.textContent = `Downloading Fitbit workouts… ${n} found`; },
        since ? localDateStr(since) : null);
    })
    .then(importFitbitSessions)
    .then(async summary => {
      status.textContent = 'Checking heart rate during workouts…';
      const checked = await updateHrMinutes(fitbitToken.value,
        (n, total) => { status.textContent = `Checking heart rate during workouts… ${n} of ${total}`; });
      return summary + (checked ? ` Heart rate checked for ${checked} workout${checked === 1 ? '' : 's'}.` : '');
    })
    .then(async summary => {
      const workouts = await dbGetAll('workouts');
      const earliest = since || (workouts.length
        ? new Date(Math.min(...workouts.map(w => new Date(w.date).getTime())))
        : new Date(Date.now() - 730 * 86400000));
      status.textContent = 'Downloading daily steps…';
      await fetchFitbitSteps(localDateStr(earliest), fitbitToken.value,
        upTo => { status.textContent = `Downloading daily steps… through ${upTo}`; });
      return summary + ' Daily steps updated.';
    })
    .then(summary => {
      status.textContent = summary;
      renderHome();
      renderHistory();
      refreshProgress();
    })
    .catch(err => {
      status.classList.add('fitbit-error');
      status.textContent = err.message;
    })
    .finally(() => {
      btns.forEach(b => { b.disabled = false; });
    });
}

async function importFitbitSessions(dataPoints) {
  const workouts = await dbGetAll('workouts');
  const known = new Set();
  workouts.forEach(w => {
    if (w.fitbit?.id) known.add(w.fitbit.id);
    (w.cardio || []).forEach(c => c.fitbitId && known.add(c.fitbitId));
  });

  const n = { cardio: 0, cardioMatched: 0, lifts: 0, liftsMatched: 0, already: 0 };
  const skipped = {};
  const sameDay = (w, dateStr) => localDateStr(new Date(w.date)) === dateStr;

  const entryById = {};
  workouts.forEach(w => (w.cardio || []).forEach(c => { if (c.fitbitId) entryById[c.fitbitId] = { w, c }; }));

  for (const dp of dataPoints) {
    const s = fitbitSessionInfo(dp);
    if (known.has(s.id)) {
      n.already++;
      // Older imports didn't keep the session's time window; add it so heart rate can be checked
      const hit = entryById[s.id];
      if (hit && !hit.c.fitbitStart) {
        Object.assign(hit.c, { fitbitStart: s.startTime, fitbitEnd: s.endTime });
        await dbPut('workouts', hit.w);
      }
      const lift = workouts.find(w => w.fitbit?.id === s.id);
      if (lift && !lift.fitbit.start) {
        Object.assign(lift.fitbit, { start: s.startTime, end: s.endTime });
        await dbPut('workouts', lift);
      }
      continue;
    }
    const dateStr = localDateStr(new Date(s.startTime));

    if (s.isLift) {
      // Attach to a lifting workout you logged that day, if one has no Fitbit stats yet
      const logged = workouts.find(w => hasLifting(w) && !w.fitbit && sameDay(w, dateStr));
      if (logged) {
        logged.fitbit = fitbitMeta(s);
        await dbPut('workouts', logged);
        n.liftsMatched++;
      } else {
        const w = { dayId: null, date: s.startTime, sets: {}, cardio: [], notes: '', fitbit: fitbitMeta(s) };
        w.id = await dbPut('workouts', w);
        workouts.push(w);
        n.lifts++;
      }
    } else if (s.cardioType === 'Walk/Hike' && !walkCounts(s.minutes, s.azm)) {
      // Only walks/hikes of 45+ min with 15+ Active Zone Minutes count as workouts
      skipped[`${s.name} (short/easy)`] = (skipped[`${s.name} (short/easy)`] || 0) + 1;
      continue;
    } else if (FITBIT_CARDIO_MAP[s.exerciseType] || FITBIT_OTHER_CARDIO.has(s.exerciseType)) {
      const entry = { type: s.cardioType, minutes: s.minutes, fitbitMinutes: s.minutes, fitbitId: s.id,
                      fitbitStart: s.startTime, fitbitEnd: s.endTime,
                      azm: s.azm, avgHr: s.avgHr, calories: s.calories };
      // A cardio entry you typed in by hand that day with the same type is the same session
      const logged = workouts.find(w => sameDay(w, dateStr) &&
        (w.cardio || []).some(c => !c.fitbitId && c.type === s.cardioType));
      if (logged) {
        const c = logged.cardio.find(c => !c.fitbitId && c.type === s.cardioType);
        Object.assign(c, { fitbitId: s.id, fitbitMinutes: s.minutes, fitbitStart: s.startTime,
                           fitbitEnd: s.endTime, azm: s.azm, avgHr: s.avgHr, calories: s.calories });
        applyCardioMinutes(c);
        await dbPut('workouts', logged);
        n.cardioMatched++;
      } else {
        const w = { dayId: null, date: s.startTime, sets: {}, cardio: [entry], notes: '' };
        w.id = await dbPut('workouts', w);
        workouts.push(w);
        n.cardio++;
      }
    } else {
      skipped[s.name] = (skipped[s.name] || 0) + 1;
      continue;
    }
    known.add(s.id);
  }

  const parts = [];
  parts.push(`Imported ${n.cardio} cardio and ${n.lifts} lifting session${n.lifts === 1 ? '' : 's'}.`);
  if (n.cardioMatched || n.liftsMatched) {
    parts.push(`Added Fitbit stats to ${n.cardioMatched + n.liftsMatched} entr${n.cardioMatched + n.liftsMatched === 1 ? 'y' : 'ies'} you'd already logged.`);
  }
  if (n.already) parts.push(`${n.already} already imported.`);
  const skippedList = Object.entries(skipped).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${v} ${k}`);
  if (skippedList.length) parts.push(`Skipped (not lifting/cardio): ${skippedList.join(', ')}.`);
  if (n.lifts) parts.push('Lifting sessions can be assigned to a day from the History tab (optional).');
  return parts.join(' ');
}

// ── PERSONAL RECORDS ─────────────────────────────────────
// PRs for one workout, compared with every workout logged before it.
// Per exercise (only once it has history): a new top weight; otherwise more reps
// at the day's top weight than ever done at that weight or heavier; and the most
// sets ever logged for it. Bodyweight exercises (no weight) use best reps.
function workoutPRs(workout, allWorkouts) {
  const before = allWorkouts.filter(w => w.id !== workout.id && new Date(w.date) < new Date(workout.date));
  const num = v => parseFloat(v) || 0;
  const prs = [];
  Object.entries(workout.sets || {}).forEach(([exId, rows]) => {
    const sets = rows.filter(r => num(r.reps) > 0 || num(r.weight) > 0);
    if (!sets.length) return;
    const pastSessions = before.map(w => (w.sets?.[exId] || []).filter(r => num(r.reps) > 0 || num(r.weight) > 0))
      .filter(s => s.length);
    if (!pastSessions.length) return; // first time: nothing to beat yet
    const past = pastSessions.flat();
    const name = exerciseById(exId)?.name || exId;

    const top = Math.max(...sets.map(r => num(r.weight)));
    const pastTop = Math.max(...past.map(r => num(r.weight)));
    if (top > 0 && top > pastTop) {
      prs.push({ exId, name, kind: 'weight', text: `${name}: top weight ${top} lbs`, was: `was ${pastTop}` });
    } else {
      const reps = Math.max(...sets.filter(r => num(r.weight) === top).map(r => num(r.reps)));
      const pastReps = Math.max(0, ...past.filter(r => num(r.weight) >= top).map(r => num(r.reps)));
      if (reps > pastReps) {
        prs.push({ exId, name, kind: 'reps',
          text: top > 0 ? `${name}: ${reps} reps at ${top} lbs` : `${name}: ${reps} reps`, was: `was ${pastReps}` });
      }
    }
    const pastMostSets = Math.max(...pastSessions.map(s => s.length));
    if (sets.length > pastMostSets) {
      prs.push({ exId, name, kind: 'sets', text: `${name}: ${sets.length} sets`, was: `was ${pastMostSets}` });
    }
  });
  return prs;
}

// ── CONFETTI ─────────────────────────────────────────────
// Small self-contained burst (works offline); skipped if the phone asks for reduced motion
function launchConfetti() {
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  const canvas = document.createElement('canvas');
  canvas.className = 'confetti-canvas';
  const dpr = window.devicePixelRatio || 1;
  canvas.width = innerWidth * dpr;
  canvas.height = innerHeight * dpr;
  document.body.appendChild(canvas);
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  const colors = ['#0e9aa7', '#3fc1cb', '#ffffff', '#c98500', '#e8e3a0', '#c4b5fd'];
  const pieces = Array.from({ length: 140 }, () => ({
    x: innerWidth / 2 + (Math.random() - 0.5) * 80,
    y: innerHeight * 0.35,
    vx: (Math.random() - 0.5) * 14,
    vy: -Math.random() * 14 - 4,
    w: 6 + Math.random() * 6,
    h: 8 + Math.random() * 8,
    rot: Math.random() * Math.PI,
    vr: (Math.random() - 0.5) * 0.3,
    color: colors[Math.floor(Math.random() * colors.length)]
  }));
  const start = performance.now();
  const frame = now => {
    const t = now - start;
    ctx.clearRect(0, 0, innerWidth, innerHeight);
    ctx.globalAlpha = Math.max(0, 1 - Math.max(0, t - 1600) / 600);
    pieces.forEach(p => {
      p.vy += 0.35; p.vx *= 0.99;
      p.x += p.vx; p.y += p.vy; p.rot += p.vr;
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      ctx.fillStyle = p.color;
      ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
      ctx.restore();
    });
    if (t < 2200) requestAnimationFrame(frame); else canvas.remove();
  };
  requestAnimationFrame(frame);
}

// Summary sheet after saving a new workout: PRs, or a short positive line
function showSaveSummary(workout, prs) {
  const setCount = Object.values(workout.sets || {}).reduce((s, rows) => s + rows.length, 0);
  const exCount = Object.keys(workout.sets || {}).length;
  const cardioMin = cardioParts(workout).reduce((s, c) => s + c.minutes, 0);
  const done = [
    exCount ? `${setCount} set${setCount === 1 ? '' : 's'} across ${exCount} exercise${exCount === 1 ? '' : 's'}` : '',
    cardioMin ? `${cardioMin} cardio min` : ''
  ].filter(Boolean).join(' · ');

  document.getElementById('save-summary-title').textContent =
    prs.length ? `Workout saved · ${prs.length} PR${prs.length === 1 ? '' : 's'}!` : 'Workout saved!';
  document.getElementById('save-summary-sub').textContent =
    prs.length ? done : `${done}. Nice work — every session counts.`;
  const list = document.getElementById('save-summary-prs');
  list.innerHTML = '';
  prs.forEach(pr => {
    const li = document.createElement('li');
    const what = document.createElement('span');
    what.textContent = pr.text;
    const was = document.createElement('span');
    was.className = 'pr-was';
    was.textContent = ` (${pr.was})`;
    li.append(what, was);
    list.appendChild(li);
  });
  document.getElementById('save-summary').classList.remove('hidden');
}

function closeSaveSummary() {
  document.getElementById('save-summary').classList.add('hidden');
}

// ── SAVE WORKOUT ─────────────────────────────────────────
async function saveWorkout() {
  // Include cardio that was entered but not yet added with "Add Cardio"
  const pendingType = document.getElementById('cardio-type').value;
  const pendingMin  = parseInt(document.getElementById('cardio-minutes').value);
  if (pendingType && pendingMin > 0) {
    sessionCardio.push({ type: pendingType, minutes: pendingMin });
    document.getElementById('cardio-minutes').value = '';
    renderCardioList();
  }

  const hasSets = Object.values(sessionSets).some(s =>
    s.some(r => r.reps || r.weight)
  );
  if (!hasSets && !sessionCardio.length) {
    if (editingWorkout && confirm('Everything was removed. Delete this logged workout?')) {
      await dbDelete('workouts', editingWorkout.id);
      showToast('Workout deleted', 'success');
      await renderHome();
      setLogDate(localDateStr());
      return;
    }
    showToast('Nothing to save', 'error');
    return;
  }

  // Keep only sets that were actually filled in; drop exercises left blank
  const sets = {};
  Object.entries(sessionSets).forEach(([exId, rows]) => {
    const filled = rows.filter(r => r.reps || r.weight).map(r => ({ ...r }));
    if (filled.length) sets[exId] = filled;
  });

  // Today keeps the actual time; a backlogged day is stored at local noon
  // so it stays on that calendar date regardless of time zone
  const isToday = logDate === localDateStr();
  let date = isToday ? new Date() : parseLocalDate(logDate);
  if (!isToday) date.setHours(12, 0, 0, 0);
  if (editingWorkout) date = new Date(editingWorkout.date); // keep original timestamp

  const workout = {
    ...(editingWorkout ? { id: editingWorkout.id } : {}),
    ...(sessionFitbit ? { fitbit: sessionFitbit } : {}),
    dayId:  activeDay === OTHER_DAY_ID ? null : activeDay,
    date:   date.toISOString(),
    sets,
    cardio: [...sessionCardio],
    notes:  document.getElementById('workout-notes').value.trim()
  };

  workout.id = await dbPut('workouts', workout);
  if (workout.fitbit?.id) await removeStandaloneLift(workout.fitbit.id, workout.id);
  if (editingWorkout) {
    showToast('Workout updated!', 'success');
  } else {
    // New workout: celebrate, then show PRs (or a quick recap)
    launchConfetti();
    showSaveSummary(workout, workoutPRs(workout, await dbGetAll('workouts')));
    if (!isToday) showToast(`Saved for ${date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`, 'success');
  }
  await renderHome();
  setLogDate(localDateStr()); // back to today so the next log isn't misdated
}

// ── HISTORY ──────────────────────────────────────────────
async function renderHistory() {
  const workouts = (await dbGetAll('workouts'))
    .sort((a, b) => new Date(b.date) - new Date(a.date));

  const list = document.getElementById('history-list');
  list.innerHTML = '';

  if (!workouts.length) {
    list.innerHTML = '<p class="muted" style="text-align:center;padding:40px 0">No workouts yet</p>';
    return;
  }

  const byDate = groupByDate(workouts);
  const shownDates = new Set();

  workouts.forEach(w => {
    const dateStr = localDateStr(new Date(w.date));
    if (!shownDates.has(dateStr)) {
      shownDates.add(dateStr);
      const st = dayStatusText(byDate[dateStr]);
      const badge = document.createElement('div');
      badge.className = 'history-day-status' + (st.ok ? ' ok' : '');
      badge.textContent = st.text;
      list.appendChild(badge);
    }
    const day = exercises.days.find(d => d.id === w.dayId);
    const cardioMin = (w.cardio || []).reduce((s, c) => s + c.minutes, 0);
    const exNames = Object.keys(w.sets || {}).map(id => exerciseById(id)?.name || id);

    const el = document.createElement('div');
    el.className = 'history-item';
    el.innerHTML = `
      <button class="history-delete" title="Delete workout" aria-label="Delete workout">
        <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M6 19a2 2 0 002 2h8a2 2 0 002-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>
      </button>
      <div class="history-date">${new Date(w.date).toLocaleDateString('en-US',
        { weekday: 'long', month: 'short', day: 'numeric', year: 'numeric' })}</div>
      <div class="history-title">${workoutTitle(w)}</div>
      <div class="history-meta">
        ${[exNames.length ? `${exNames.length} exercise${exNames.length === 1 ? '' : 's'}` : '',
           cardioMin ? `${cardioMin} min cardio` : '',
           w.notes ? `"${w.notes}"` : ''].filter(Boolean).join(' · ')}
      </div>
      ${w.fitbit ? `<div class="history-fitbit">⌚ ${[w.fitbit.name, `${w.fitbit.minutes} min`,
          w.fitbit.azm ? `${w.fitbit.azm} AZM` : '', w.fitbit.avgHr ? `${w.fitbit.avgHr} bpm avg` : '',
          w.fitbit.hrChecked ? `${w.fitbit.hrMinutes || 0} min above ${CARDIO_HR_BPM} bpm` : '',
          w.fitbit.calories ? `${w.fitbit.calories} cal` : ''].filter(Boolean).join(' · ')}</div>` : ''}
      <ul class="history-exercises">
        ${exNames.map(n => `<li>${n}</li>`).join('')}
        ${(w.cardio || []).map(c => `<li>${c.type} — ${c.minutes} min${c.azm ? ` · ${c.azm} AZM` : ''}${c.fitbitMinutes && c.fitbitMinutes !== c.minutes ? ` (${c.fitbitMinutes} min session, ${c.minutes} above ${CARDIO_HR_BPM} bpm)` : ''}${c.fitbitId ? ' ⌚' : ''}</li>`).join('')}
      </ul>
      ${w.fitbit?.isLift && !hasLifting(w) ? `
        <select class="input-field history-assign">
          <option value="">${w.dayId ? 'Change day…' : 'Assign to a training day…'}</option>
          ${exercises.days.map(d => `<option value="${d.id}">D${d.id}: ${d.label}</option>`).join('')}
        </select>` : ''}
    `;
    const assign = el.querySelector('.history-assign');
    if (assign) assign.onchange = async () => {
      if (!assign.value) return;
      w.dayId = Number(assign.value);
      await dbPut('workouts', w);
      showToast('Assigned to ' + workoutTitle(w), 'success');
      renderHistory();
      renderHome();
    };
    el.querySelector('.history-delete').onclick = async () => {
      const when = new Date(w.date).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
      const what = workoutTitle(w);
      if (!confirm(`Delete the ${what} workout from ${when}? This can't be undone.`)) return;
      await dbDelete('workouts', w.id);
      showToast('Workout deleted', 'success');
      await renderHistory();
      await renderHome();
      if (editingWorkout?.id === w.id) initSessionForDay(activeDay); // Log page was showing it
    };
    list.appendChild(el);
  });
}

// ── PROGRESS ─────────────────────────────────────────────
async function renderProgress() {
  const workouts = await dbGetAll('workouts');
  earliestWorkout = workouts.length
    ? new Date(Math.min(...workouts.map(w => new Date(w.date).getTime())))
    : null;

  // Populate exercise selector
  const sel = document.getElementById('progress-exercise-select');
  const allExIds = new Set();
  workouts.forEach(w => Object.keys(w.sets || {}).forEach(id => allExIds.add(id)));
  sel.innerHTML = '<option value="">Select exercise…</option>';
  allExIds.forEach(id => {
    const ex = exercises.days.flatMap(d => d.exercises).find(e => e.id === id);
    if (ex) sel.innerHTML += `<option value="${id}">${ex.name}</option>`;
  });
  sel.onchange = () => renderWeightChart(workouts, sel.value);

  updateProgressLabels();
  renderWorkoutsChart(workouts);
  renderCardioChart(workouts);
  renderAzmChart(workouts);
  stepsByDate = await getSetting('stepsByDate', {}) || {};
  renderStepsChart();
}

async function refreshProgress() {
  const sel = document.getElementById('progress-exercise-select');
  const prev = sel.value;
  await renderProgress();  // rebuilds the dropdown so newly logged exercises appear
  if (prev && [...sel.options].some(o => o.value === prev)) {
    sel.value = prev;
    sel.onchange();
  }
}

function chartDefaults() {
  return {
    responsive: true,
    maintainAspectRatio: false, // height comes from the .chart-box container
    // Tooltips open on tap; tapping the same bar/point again closes it
    events: ['click'],
    onClick: (evt, elements, chart) => {
      const idx = elements.length ? elements[0].index : null;
      if (idx !== null && chart.$tipIndex === idx) {
        chart.$tipIndex = null;
        // Chart.js re-opens the tooltip for this same tap after onClick runs,
        // so close it once that's done
        setTimeout(() => {
          chart.setActiveElements([]);
          chart.tooltip.setActiveElements([], { x: 0, y: 0 });
          chart.update();
        }, 0);
      } else {
        chart.$tipIndex = idx;
      }
    },
    plugins: { legend: { display: false } },
    scales: {
      x: { ticks: { color: '#888', font: { size: 11 } }, grid: { color: '#2e2e2e' } },
      y: { ticks: { color: '#888', font: { size: 11 } }, grid: { color: '#2e2e2e' }, beginAtZero: true }
    }
  };
}

// Categorical colors (fixed order, validated for colorblind separation on the dark surface).
// Color follows the entity: Day N and each cardio type always get the same color.
const SERIES_COLORS = ['#3987e5', '#d95926', '#199e70', '#c98500', '#d55181', '#0ca30c', '#9085e9', '#e66767'];
const OTHER_COLOR   = '#6b6b68';
// Workout-day chart: D2 Legs is red. Unassigned weightlifting is a light lavender,
// which stays distinct from the red (a pink/magenta would be too close to it).
const DAY_COLORS          = ['#3987e5', '#e34948', '#199e70', '#c98500'];
const WEIGHTLIFTING_COLOR = '#c4b5fd';
// Lawn Mowing's default slot (violet) looked too much like the lavender
// Weightlifting segment; olive is clearly different (and fits grass)
// Walk/Hike's default red was too close to Stairmaster's orange; light sand stands apart
const CARDIO_COLOR_OVERRIDES = { 'Lawn Mowing': '#a3a300', 'Walk/Hike': '#e8e3a0' };
const CHART_SURFACE = '#1a1a1a';

// Time range toggle. Short ranges use weekly bars; longer ranges switch to
// monthly bars so a year stays readable on a phone (13 bars instead of 52).
const RANGES = {
  '1w': { days: 7,    unit: 'day'   },
  '1m': { months: 1,  unit: 'week'  },
  '3m': { months: 3,  unit: 'week'  },
  '6m': { months: 6,  unit: 'month' },
  '1y': { months: 12, unit: 'month' },
  'all': { months: null, unit: 'month' } // back to the first logged or imported workout
};
let progressRange = '1m';
let earliestWorkout = null; // set by renderProgress, used for the All range
const rangeUnit = () => RANGES[progressRange].unit;

function rangeStart() {
  if (RANGES[progressRange].days) {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - (RANGES[progressRange].days - 1));
    return d;
  }
  if (!RANGES[progressRange].months) {
    const first = earliestWorkout || new Date();
    return new Date(first.getFullYear(), first.getMonth(), 1);
  }
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setMonth(d.getMonth() - RANGES[progressRange].months);
  return d;
}

const pad2 = n => String(n).padStart(2, '0');
const monthKey = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;

// Every period (week or month) in the selected range, oldest first,
// including empty ones so gaps are visible
function periodBuckets() {
  const start = rangeStart(), keys = [];
  if (rangeUnit() === 'day') {
    const today = parseLocalDate(localDateStr());
    for (let d = new Date(start); d <= today; d.setDate(d.getDate() + 1)) keys.push(localDateStr(d));
  } else if (rangeUnit() === 'week') {
    const thisWeek = getWeekStart(new Date());
    for (let d = getWeekStart(start); d <= thisWeek; d.setDate(d.getDate() + 7)) keys.push(localDateStr(d));
  } else {
    const end = new Date();
    for (let d = new Date(start.getFullYear(), start.getMonth(), 1); d <= end; d.setMonth(d.getMonth() + 1)) {
      keys.push(monthKey(d));
    }
  }
  return keys;
}

// Period key for a date (Date object)
function periodKeyForDate(d) {
  if (rangeUnit() === 'day') return localDateStr(d);
  if (rangeUnit() === 'week') return localDateStr(getWeekStart(d));
  return monthKey(d);
}
const periodKey = w => periodKeyForDate(new Date(w.date));

function periodLabel(key) {
  if (rangeUnit() === 'day') {
    const d = parseLocalDate(key);
    return `${d.toLocaleDateString('en-US', { weekday: 'short' })} ${d.getDate()}`;
  }
  if (rangeUnit() === 'week') {
    return parseLocalDate(key).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  }
  const [y, m] = key.split('-').map(Number);
  const label = new Date(y, m - 1, 1).toLocaleDateString('en-US', { month: 'short' });
  return y === new Date().getFullYear() ? label : `${label} '${String(y).slice(2)}`;
}

const inRange = w => new Date(w.date) >= (rangeUnit() === 'week' ? getWeekStart(rangeStart()) : rangeStart());
const unitWord = () => ({ day: 'DAY', week: 'WEEK', month: 'MONTH' })[rangeUnit()];

function setupRangeToggle() {
  document.querySelectorAll('#range-toggle button').forEach(btn => {
    btn.onclick = () => {
      progressRange = btn.dataset.range;
      document.querySelectorAll('#range-toggle button').forEach(b =>
        b.classList.toggle('active', b === btn));
      refreshProgress();
    };
  });
}

function updateProgressLabels() {
  const per = unitWord();
  const daily = rangeUnit() === 'day';
  document.getElementById('label-workouts').textContent = daily ? 'WORKOUT DAYS — LAST 7 DAYS' : `WORKOUT DAYS PER ${per}`;
  document.getElementById('label-cardio').textContent   = `CARDIO MINUTES PER ${per}`;
  document.getElementById('label-azm').textContent      = `ACTIVE ZONE MINUTES PER ${per}`;
  document.getElementById('label-steps').textContent    = daily ? 'DAILY STEPS' : `AVERAGE DAILY STEPS BY ${per}`;
}

function stackedBarOptions(yTitle, unit) {
  const base = chartDefaults();
  return {
    ...base,
    interaction: { mode: 'index', intersect: false },
    plugins: {
      legend: {
        display: true,
        position: 'bottom',
        labels: { color: '#bbb', boxWidth: 10, boxHeight: 10, font: { size: 11 } }
      },
      tooltip: {
        filter: item => item.raw > 0,
        callbacks: {
          title: items => (rangeUnit() === 'week' ? 'Week of ' : '') + items[0].label,
          label: item => ` ${item.dataset.label}: ${item.raw}${unit}`,
          footer: items => 'Total: ' + items.reduce((s, i) => s + i.raw, 0) + unit
        }
      }
    },
    scales: {
      x: { ...base.scales.x, stacked: true, grid: { display: false } },
      y: {
        ...base.scales.y, stacked: true,
        ticks: { ...base.scales.y.ticks, precision: 0 },
        title: { display: true, text: yTitle, color: '#888', font: { size: 11 } }
      }
    }
  };
}

// Mix a hex color toward white (amount 0–1)
function lighten(hex, amount) {
  const n = parseInt(hex.slice(1), 16);
  const ch = shift => Math.round(((n >> shift) & 255) + (255 - ((n >> shift) & 255)) * amount);
  return '#' + [16, 8, 0].map(sh => ch(sh).toString(16).padStart(2, '0')).join('');
}

function stackedDataset(label, data, color) {
  return {
    label, data,
    backgroundColor: color,
    borderColor: CHART_SURFACE,  // thin gap between stacked segments
    borderWidth: { top: 2 },
    borderSkipped: 'start',
    borderRadius: 4,             // Chart.js rounds only the top of each stack
    // Selected (tapped) bar: lighter fill with a white outline so it's easy to spot
    hoverBackgroundColor: lighten(color, 0.35),
    hoverBorderColor: '#ffffff',
    hoverBorderWidth: 2
  };
}

function drawChart(key, canvasId, labels, datasets, options) {
  const ctx = document.getElementById(canvasId).getContext('2d');
  if (progressCharts[key]) progressCharts[key].destroy();
  progressCharts[key] = new Chart(ctx, { type: 'bar', data: { labels, datasets }, options });
}

// A day also counts with 60+ cardio minutes (see isWorkoutDay).
// A day counts as a workout day if it has 30+ cardio load (Active Zone Minutes
// from Fitbit, across cardio and lifting), or more than 30 min of weightlifting.
// Cardio without an AZM value (hand-typed, or Fitbit didn't report one) counts its minutes as load; lifting logged
// with sets but no Fitbit duration counts as a full session.
const WORKOUT_DAY_MIN_LOAD = 30;
const WORKOUT_DAY_MIN_LIFT = 30;

function dayLoad(dayWorkouts) {
  return dayWorkouts.reduce((sum, w) =>
    sum + (w.fitbit?.azm || 0) +
    // AZM when known; otherwise (hand-typed, or Fitbit sent no AZM) the minutes stand in
    (w.cardio || []).reduce((s, c) => s + (c.azm ?? (Number(c.minutes) || 0)), 0), 0);
}

// A gym session: lifting plus machine cardio (stair climber, elliptical,
// treadmill…) starting within 2 hours of each other, more than 30 min combined.
// Walks/hikes and lawn mowing don't count toward a gym session.
const GYM_SESSION_WINDOW_MIN = 120;
const NON_GYM_CARDIO = new Set(['Walk/Hike', 'Lawn Mowing']);
const fullMinutes = c => Number(c.fitbitMinutes ?? c.minutes) || 0;

function gymSessionMinutes(dayWorkouts) {
  let best = 0;
  dayWorkouts.filter(isLiftWorkout).forEach(lift => {
    const liftStart = new Date(lift.date).getTime();
    let total = lift.fitbit?.minutes || 0;
    dayWorkouts.forEach(w => {
      const near = w === lift ||
        Math.abs(new Date(w.date).getTime() - liftStart) <= GYM_SESSION_WINDOW_MIN * 60000;
      if (!near) return;
      (w.cardio || []).forEach(c => { if (!NON_GYM_CARDIO.has(c.type)) total += fullMinutes(c); });
    });
    best = Math.max(best, total);
  });
  return best;
}

// Cardio minutes for a day, as shown in the cardio chart (incl. lifting minutes above 80 bpm)
const WORKOUT_DAY_MIN_CARDIO = 60;
const dayCardioMinutes = dayWorkouts =>
  dayWorkouts.reduce((s, w) => s + cardioParts(w).reduce((a, c) => a + c.minutes, 0), 0);

function isWorkoutDay(dayWorkouts) {
  const liftedEnough = dayWorkouts.some(w =>
    (w.fitbit?.isLift && w.fitbit.minutes > WORKOUT_DAY_MIN_LIFT) ||
    (hasLifting(w) && !w.fitbit?.minutes));
  return liftedEnough ||
    dayLoad(dayWorkouts) >= WORKOUT_DAY_MIN_LOAD ||
    dayCardioMinutes(dayWorkouts) >= WORKOUT_DAY_MIN_CARDIO ||
    gymSessionMinutes(dayWorkouts) > WORKOUT_DAY_MIN_LIFT;
}

// Group workouts by local calendar date
function groupByDate(workouts) {
  const byDate = {};
  workouts.forEach(w => (byDate[localDateStr(new Date(w.date))] ??= []).push(w));
  return byDate;
}

// Workout DAYS per period: each qualifying calendar day counts once, so lifting
// followed by cardio is one day, not two. A day is labelled by what it included,
// in priority order: training day D1-D4 > Weightlifting (lifting not assigned to
// a day) > Other (cardio only).
function dayCategory(dayWorkouts) {
  if (!isWorkoutDay(dayWorkouts)) return null;
  // If a date has several training-day entries, the most recently saved one wins
  const assigned = dayWorkouts.filter(w => isLiftWorkout(w) && w.dayId)
    .sort((a, b) => (b.id || 0) - (a.id || 0))[0];
  if (assigned) return 'D' + assigned.dayId;
  if (dayWorkouts.some(isLiftWorkout)) return 'lift';
  if (dayWorkouts.some(w => (w.cardio || []).length)) return 'other';
  return null;
}

// Plain-language status for a date, shown in History
function dayStatusText(dayWorkouts) {
  const cat = dayCategory(dayWorkouts);
  if (cat) {
    const label = cat === 'lift' ? 'Weightlifting' : cat === 'other' ? 'Other (cardio)'
      : (() => { const d = exercises.days.find(d => 'D' + d.id === cat); return `D${d.id}: ${d.label}`; })();
    return { ok: true, text: `Counts as a workout day: ${label}` };
  }
  const load = Math.round(dayLoad(dayWorkouts));
  const liftMin = Math.max(0, ...dayWorkouts.map(w => w.fitbit?.isLift ? w.fitbit.minutes || 0 : 0));
  const gym = gymSessionMinutes(dayWorkouts);
  return { ok: false, text: `Not a workout day: ${load} cardio load (needs ${WORKOUT_DAY_MIN_LOAD})` +
    (liftMin ? `, ${liftMin} min lifting (needs over ${WORKOUT_DAY_MIN_LIFT})` : '') +
    (gym > liftMin ? `, ${gym} min lifting + gym cardio (needs over ${WORKOUT_DAY_MIN_LIFT})` : '') +
    `, ${Math.round(dayCardioMinutes(dayWorkouts))} cardio min (needs ${WORKOUT_DAY_MIN_CARDIO})` };
}

function renderWorkoutsChart(workouts) {
  const periods = periodBuckets();
  const byDate = groupByDate(workouts);

  const counts = {}; // category -> per-period day counts
  Object.values(byDate).forEach(dayWs => {
    const cat = dayCategory(dayWs);
    const i = periods.indexOf(periodKey(dayWs[0]));
    if (!cat || i < 0) return;
    (counts[cat] ??= periods.map(() => 0))[i]++;
  });
  const zeros = periods.map(() => 0);

  const datasets = exercises.days.map((day, i) => stackedDataset(`D${day.id}: ${day.label}`,
    counts['D' + day.id] || zeros, DAY_COLORS[i] || OTHER_COLOR));
  if (counts.lift)  datasets.push(stackedDataset('Weightlifting', counts.lift, WEIGHTLIFTING_COLOR));
  if (counts.other) datasets.push(stackedDataset('Other', counts.other, OTHER_COLOR));

  const options = stackedBarOptions('Workout days', '');
  options.plugins.tooltip.callbacks.footer = items =>
    'Total: ' + items.reduce((s, i) => s + i.raw, 0) + ' days';
  if (rangeUnit() === 'week') options.scales.y.suggestedMax = 5; // weekly goal ceiling
  if (rangeUnit() === 'day') { options.scales.y.max = 1; options.scales.y.ticks.stepSize = 1; }
  drawChart('workouts', 'chart-workouts', periods.map(periodLabel), datasets, options);
}

// Everything that counts toward cardio minutes for a workout: its cardio entries,
// plus a Fitbit lifting session's minutes with heart rate above 80 bpm
function cardioParts(w) {
  const parts = (w.cardio || []).map(c => ({ type: c.type, minutes: Number(c.minutes) || 0 }));
  if (w.fitbit?.isLift && w.fitbit.hrMinutes > 0) parts.push({ type: 'Weightlifting', minutes: w.fitbit.hrMinutes });
  return parts;
}

// Cardio types past the 8th color fold into "Other" rather than reusing a color
function cardioGroup(type) {
  if (type === 'Weightlifting') return 'Weightlifting';
  const idx = exercises.cardioTypes.indexOf(type);
  return idx >= 0 && idx < SERIES_COLORS.length && type !== 'Other' ? type : 'Other';
}

// Cardio minutes, stacked by type. Weekly view draws each cardio entry as its
// own segment so 10+10+40 min reads differently from 20+20+20; monthly view
// sums per type (dozens of slivers per bar would be unreadable).
function renderCardioChart(workouts) {
  const periods = periodBuckets();
  const perEntry = rangeUnit() !== 'month';

  // Monthly view: types under 10% of the range's cardio minutes fold into Other
  // so the legend only lists the ones that matter
  const minor = new Set();
  if (!perEntry) {
    const totals = {};
    let all = 0;
    workouts.forEach(w => {
      if (!periods.includes(periodKey(w))) return;
      cardioParts(w).forEach(c => {
        totals[cardioGroup(c.type)] = (totals[cardioGroup(c.type)] || 0) + c.minutes;
        all += c.minutes;
      });
    });
    const ALWAYS_SHOWN = new Set(['Lawn Mowing']);
    Object.entries(totals).forEach(([g, m]) => {
      if (all && m / all < 0.10 && !ALWAYS_SHOWN.has(g)) minor.add(g);
    });
  }
  const groupFor = type => { const g = cardioGroup(type); return minor.has(g) ? 'Other' : g; };

  const entries = {}; // group -> { period -> [minutes, ...] } in logged order
  [...workouts].sort((a, b) => new Date(a.date) - new Date(b.date)).forEach(w =>
    cardioParts(w).forEach(c => {
      const g = groupFor(c.type), p = periodKey(w);
      entries[g] ??= {};
      (entries[g][p] ??= []).push(c.minutes);
    }));

  const groups = [...exercises.cardioTypes.map(cardioGroup), 'Weightlifting', 'Other']
    .filter((g, i, arr) => arr.indexOf(g) === i && entries[g] && periods.some(p => entries[g][p]))
    .sort((a, b) => (a === 'Other') - (b === 'Other'));

  const datasets = [];
  groups.forEach(g => {
    const color = g === 'Other' ? OTHER_COLOR
      : g === 'Weightlifting' ? WEIGHTLIFTING_COLOR
      : CARDIO_COLOR_OVERRIDES[g] || SERIES_COLORS[exercises.cardioTypes.indexOf(g)];
    if (!perEntry) {
      const ds = stackedDataset(g, periods.map(p => (entries[g][p] || []).reduce((a, b) => a + b, 0)), color);
      ds.firstOfType = true;
      datasets.push(ds);
      return;
    }
    const slots = Math.max(...periods.map(p => entries[g][p]?.length || 0), 1);
    for (let k = 0; k < slots; k++) {
      const ds = stackedDataset(g, periods.map(p => entries[g][p]?.[k] || 0), color);
      ds.firstOfType = k === 0;
      datasets.push(ds);
    }
  });

  const options = stackedBarOptions('Minutes', ' min');
  options.plugins.legend.labels.filter = item => datasets[item.datasetIndex].firstOfType;
  options.plugins.legend.onClick = () => {}; // types span several datasets; keep legend static
  drawChart('cardio', 'chart-cardio', periods.map(periodLabel), datasets, options);
}

// Active Zone Minutes from Fitbit, split into cardio vs lifting sessions
// Gym cardio machines; every other cardio type counts as "Other cardio" in the AZM chart
const GYM_CARDIO = new Set(['Treadmill', 'Stairmaster', 'Elliptical', 'Rowing Machine', 'Stationary Bike']);

function renderAzmChart(workouts) {
  const periods = periodBuckets();
  const zeros = () => periods.map(() => 0);
  const gym = zeros(), other = zeros(), lifting = zeros();
  let any = false;
  workouts.forEach(w => {
    const i = periods.indexOf(periodKey(w));
    if (i < 0) return;
    (w.cardio || []).forEach(c => {
      if (!c.azm) return;
      (GYM_CARDIO.has(c.type) ? gym : other)[i] += c.azm;
      any = true;
    });
    if (w.fitbit?.isLift && w.fitbit.azm) { lifting[i] += w.fitbit.azm; any = true; }
  });

  document.getElementById('azm-empty').classList.toggle('hidden', any);
  const datasets = [
    stackedDataset('Gym cardio', gym, SERIES_COLORS[0]),
    stackedDataset('Lifting', lifting, SERIES_COLORS[1]),
    stackedDataset('Other cardio', other, OTHER_COLOR)
  ];
  drawChart('azm', 'chart-azm', periods.map(periodLabel), datasets, stackedBarOptions('AZM', ' AZM'));
}

// Average daily steps per week/month (today is left out: it's not over yet)
let stepsByDate = {}; // 'YYYY-MM-DD' -> steps, saved in settings

function renderStepsChart() {
  const periods = periodBuckets();
  const sums = periods.map(() => 0), days = periods.map(() => 0);
  const today = localDateStr();
  const daily = rangeUnit() === 'day';
  Object.entries(stepsByDate).forEach(([date, steps]) => {
    if ((date === today && !daily) || !steps) return; // averages skip today (not over yet)
    const d = parseLocalDate(date);
    const key = periodKeyForDate(d);
    const i = periods.indexOf(key);
    if (i < 0) return;
    sums[i] += steps;
    days[i]++;
  });
  const avg = sums.map((s, i) => days[i] ? Math.round(s / days[i]) : 0);
  document.getElementById('steps-empty').classList.toggle('hidden', avg.some(Boolean));

  const options = stackedBarOptions(daily ? 'Steps' : 'Steps / day', '');
  options.plugins.legend.display = false;
  options.plugins.tooltip.callbacks.label = item => daily
    ? ` ${item.raw.toLocaleString('en-US')} steps` + (periods[item.dataIndex] === today ? ' (so far today)' : '')
    : ` Avg ${item.raw.toLocaleString('en-US')} steps/day` + (days[item.dataIndex] ? ` (${days[item.dataIndex]} days)` : '');
  options.plugins.tooltip.callbacks.footer = () => '';
  options.scales.y.ticks.callback = v => v >= 1000 ? (v / 1000) + 'k' : v;
  drawChart('steps', 'chart-steps', periods.map(periodLabel),
    [stackedDataset('Avg daily steps', avg, SERIES_COLORS[2])], options);
}

function renderWeightChart(workouts, exId) {
  if (!exId) return;
  const points = workouts
    .filter(w => w.sets?.[exId]?.length && inRange(w))
    .sort((a, b) => new Date(a.date) - new Date(b.date))
    .map(w => ({
      x: new Date(w.date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
      y: Math.max(...w.sets[exId].map(s => parseFloat(s.weight) || 0))
    }));

  const ctx = document.getElementById('chart-weight').getContext('2d');
  if (progressCharts.weight) progressCharts.weight.destroy();
  progressCharts.weight = new Chart(ctx, {
    type: 'line',
    data: {
      labels: points.map(p => p.x),
      datasets: [{
        data: points.map(p => p.y),
        borderColor: '#0e9aa7',
        backgroundColor: 'rgba(14,154,167,0.15)',
        tension: 0.3,
        fill: true,
        pointBackgroundColor: '#0e9aa7'
      }]
    },
    options: {
      ...chartDefaults(),
      plugins: { legend: { display: false } }
    }
  });
}

// ── MODAL ────────────────────────────────────────────────
function setupModal() {
  document.getElementById('save-summary-done').onclick = closeSaveSummary;
  document.querySelector('#save-summary .modal-backdrop').onclick = closeSaveSummary;
  document.getElementById('modal-close-btn').onclick = closeModal;
  document.querySelector('.modal-backdrop').onclick = closeModal;
}

function openModal(ex) {
  document.getElementById('modal-exercise-name').textContent = ex.name;
  // Two frames (start/end position) cross-fade in CSS to play like a GIF
  const [start, end] = ex.images || [];
  document.getElementById('modal-frame-0').src = start || '';
  document.getElementById('modal-frame-1').src = end || start || '';
  // No photos for this exercise: hide the frames instead of showing broken images
  document.getElementById('modal-frame-0').parentElement.style.display = start ? '' : 'none';
  document.getElementById('modal-muscles').textContent =
    'Muscles: ' + ex.muscles.map(m => m.replace(/-/g, ' ')).join(', ');
  document.getElementById('modal-youtube').href = ex.youtube;
  document.getElementById('exercise-modal').classList.remove('hidden');
  document.body.style.overflow = 'hidden';
}

function closeModal() {
  document.getElementById('exercise-modal').classList.add('hidden');
  document.body.style.overflow = '';
}

// ── SETTINGS ─────────────────────────────────────────────
async function loadSettings() {
  document.getElementById('settings-email').value           = await getSetting('email', '');
  document.getElementById('settings-emailjs-key').value     = await getSetting('emailjsKey', '');
  document.getElementById('settings-emailjs-service').value = await getSetting('emailjsService', '');
  document.getElementById('settings-emailjs-template').value= await getSetting('emailjsTemplate', '');

  ['settings-email', 'settings-emailjs-key', 'settings-emailjs-service', 'settings-emailjs-template']
    .forEach(id => {
      document.getElementById(id).onblur = saveSettings;
    });

  document.getElementById('send-recap-btn').onclick  = sendRecap;
  document.getElementById('export-btn').onclick      = exportData;
  document.getElementById('import-btn').onclick      = () => document.getElementById('import-file').click();
  document.getElementById('import-file').onchange    = e => {
    if (e.target.files[0]) importData(e.target.files[0]);
    e.target.value = '';
  };
  document.getElementById('fitbit-sync-week-btn').onclick = () => syncFitbitHistory(7);
  document.getElementById('fitbit-sync-btn').onclick = () => syncFitbitHistory();
  document.getElementById('clear-data-btn').onclick  = clearData;
}

async function saveSettings() {
  await setSetting('email',           document.getElementById('settings-email').value.trim());
  await setSetting('emailjsKey',      document.getElementById('settings-emailjs-key').value.trim());
  await setSetting('emailjsService',  document.getElementById('settings-emailjs-service').value.trim());
  await setSetting('emailjsTemplate', document.getElementById('settings-emailjs-template').value.trim());
}

// ── WEEKLY RECAP ─────────────────────────────────────────
async function sendRecap() {
  await saveSettings();
  const email    = await getSetting('email');
  const pubKey   = await getSetting('emailjsKey');
  const service  = await getSetting('emailjsService');
  const template = await getSetting('emailjsTemplate');

  if (!email || !pubKey || !service || !template) {
    showToast('Fill in all email settings first', 'error');
    return;
  }

  const body = await buildRecapBody();
  document.getElementById('recap-status').textContent = 'Sending…';

  emailjs.init({ publicKey: pubKey });
  emailjs.send(service, template, {
    to_email: email,
    subject:  `FitnessCoach Weekly Recap — ${new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric' })}`,
    message:  body
  }).then(() => {
    document.getElementById('recap-status').textContent = 'Sent!';
    showToast('Recap sent!', 'success');
  }).catch(err => {
    document.getElementById('recap-status').textContent = 'Error — check settings';
    showToast('Email failed: ' + err.text, 'error');
  });
}

async function buildRecapBody() {
  const workouts = await dbGetAll('workouts');
  const weekStart = getWeekStart(new Date());
  const week = workouts
    .filter(w => new Date(w.date) >= weekStart)
    .sort((a, b) => new Date(a.date) - new Date(b.date));

  if (!week.length) return 'No workouts logged this week.';

  let body = `WEEKLY RECAP — ${weekStart.toLocaleDateString('en-US', { month: 'long', day: 'numeric' })}\n\n`;
  body += `Total workouts: ${week.length}\n`;

  const cardioMin = week.reduce((s, w) => s + (w.cardio || []).reduce((a, c) => a + c.minutes, 0), 0);
  if (cardioMin) body += `Total cardio: ${cardioMin} min (${Math.round(cardioMin/60*10)/10} hrs)\n`;

  body += '\n';

  week.forEach(w => {
    const day = exercises.days.find(d => d.id === w.dayId);
    body += `────────────────────────\n`;
    body += `${new Date(w.date).toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' })}\n`;
    body += `${workoutTitle(w)}\n\n`;

    Object.entries(w.sets || {}).forEach(([exId, sets]) => {
      const ex = exerciseById(exId);
      body += `  ${ex?.name || exId}\n`;
      sets.forEach((s, i) => {
        if (s.reps || s.weight) {
          body += `    Set ${i+1}: ${s.reps || '?'} reps @ ${s.weight || '?'} lbs`;
          if (s.rpe) body += ` (RPE ${s.rpe})`;
          body += '\n';
        }
      });
    });

    (w.cardio || []).forEach(c => {
      body += `  Cardio: ${c.type} — ${c.minutes} min\n`;
    });

    if (w.notes) body += `  Notes: ${w.notes}\n`;
    body += '\n';
  });

  // PRs this week
  body += '════════════════════════\nNEXT WEEK BASELINES\n\n';
  week.filter(hasLifting).forEach(w => {
    const day = exercises.days.find(d => d.id === w.dayId);
    body += `${workoutTitle(w)}\n`;
    Object.entries(w.sets || {}).forEach(([exId, sets]) => {
      const ex   = exerciseById(exId);
      const best = sets.reduce((b, s) => {
        const w = parseFloat(s.weight) || 0;
        return w > (parseFloat(b.weight) || 0) ? s : b;
      }, {});
      if (best.reps || best.weight) {
        body += `  ${ex?.name || exId}: ${best.reps}×${best.weight}lbs\n`;
      }
    });
    body += '\n';
  });

  return body;
}

// ── EXPORT / CLEAR ────────────────────────────────────────
// Backup file: all workouts plus settings (email, EmailJS keys, daily steps)
async function exportData() {
  const backup = { app: 'FitnessCoach', version: 2, exported: new Date().toISOString(),
                   workouts: await dbGetAll('workouts'), settings: await dbGetAll('settings') };
  const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
  const url  = URL.createObjectURL(blob);
  const a    = document.createElement('a');
  a.href = url; a.download = `fitnesscoach-backup-${new Date().toISOString().slice(0,10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

// Restore a backup made with Export (this version's format, or older files that are
// just a list of workouts). Workouts keep their ids, so restoring twice doesn't duplicate.
async function importData(file) {
  try {
    const data = JSON.parse(await file.text());
    const workouts = Array.isArray(data) ? data : data.workouts;
    if (!Array.isArray(workouts)) throw new Error('not a FitnessCoach backup');
    for (const w of workouts) {
      if (w && w.date && typeof w.id === 'number') await dbPut('workouts', w);
    }
    for (const st of (Array.isArray(data.settings) ? data.settings : [])) {
      if (st && typeof st.key === 'string') await dbPut('settings', st);
    }
    showToast(`Restored ${workouts.length} workouts`, 'success');
    await renderHome();
    await renderHistory();
  } catch (err) {
    showToast(`Couldn't restore that file (${err.message})`, 'error');
  }
}

async function clearData() {
  if (!confirm('Delete all workout data? This cannot be undone.')) return;
  const workouts = await dbGetAll('workouts');
  for (const w of workouts) await dbDelete('workouts', w.id);
  showToast('All data cleared', 'success');
  await renderHome();
}

// ── TOAST ────────────────────────────────────────────────
let toastTimer;
function showToast(msg, type = '') {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className   = 'toast' + (type ? ' ' + type : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2800);
}

// ── START ────────────────────────────────────────────────
boot();
