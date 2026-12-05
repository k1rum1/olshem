import { analyze, normalizeParams, summarizeIssues, ISSUE_TITLES, PARAM_LIMITS } from './engine.js';
import { PROFILES, PARAM_LABELS } from './profiles.js';
import { SAMPLES } from './samples.js';

const MAX_ROUNDS = 3; // сколько раз ИИ может исправлять текст после проверки правилами
const STEP_MS = 120; // пауза между фразами при «чтении» листа
const calm = window.matchMedia('(prefers-reduced-motion: reduce)');
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
};

const state = {
  profileId: 'attention',
  params: { ...PROFILES.find((x) => x.id === 'attention').params },
  ai: false,
  busy: false,
  original: null, // { text, result }
  adapted: null, // { text, result, source }
};
let timers = [];

// ---------- ученики ----------
// Анкеты и история проверок хранятся в localStorage этого браузера.
// В ИИ анкета уходит с запросом советов (/api/review) и подбора пределов (/api/profile).

const STORE_KEY = 'olshem.students';
const OLD_KEY = 'olshem.student'; // прежний формат: одна анкета
const HISTORY_MAX = 20;
let students = [];
let current = null;

function blankStudent(extra) {
  const profile = PROFILES.find((x) => x.id === 'attention');
  return Object.assign({
    id: `s${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`,
    name: '', note: '', comments: '', profileId: profile.id, params: { ...profile.params }, history: [],
  }, extra || {});
}

function persist() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({ current: current.id, students }));
  } catch {
    // без хранилища данные живут до закрытия вкладки
  }
}

function loadStudents() {
  const text = (v) => (typeof v === 'string' ? v : '');
  let wanted = '';
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
    if (saved && Array.isArray(saved.students)) {
      wanted = saved.current;
      students = saved.students.filter((s) => s && typeof s.id === 'string').map((s) => ({
        id: s.id, name: text(s.name), note: text(s.note), comments: text(s.comments),
        profileId: PROFILES.some((p) => p.id === s.profileId) ? s.profileId : 'attention',
        params: normalizeParams(s.params),
        history: (Array.isArray(s.history) ? s.history : []).filter((h) => h && typeof h.text === 'string').slice(0, HISTORY_MAX),
      }));
    }
    if (!students.length) {
      const old = JSON.parse(localStorage.getItem(OLD_KEY) || '{}');
      students = [blankStudent({ name: text(old.name), note: text(old.note), comments: text(old.comments) })];
    }
  } catch {
    students = [];
  }
  if (!students.length) students = [blankStudent()];
  openStudent(students.find((s) => s.id === wanted) || students[0], true);
}

function renderRoster() {
  const box = $('roster');
  box.replaceChildren();
  for (const s of students) {
    const btn = el('button', 'pupil');
    btn.type = 'button';
    if (s === current) btn.setAttribute('aria-current', 'true');
    const kind = PROFILES.find((p) => p.id === s.profileId).title;
    btn.append(el('b', null, s.name.trim() || 'Без имени'), el('small', null, kind));
    btn.addEventListener('click', () => {
      if (s !== current && !state.busy) openStudent(s);
    });
    box.append(btn);
  }
}

function openStudent(student, first) {
  current = student;
  $('student-name').value = student.name;
  $('student-note').value = student.note;
  $('student-comments').value = student.comments;
  state.preview = false;
  state.profileId = student.profileId;
  state.params = { ...student.params };
  renderProfiles();
  renderDials();
  hideSuggestion();
  if (!first) clearResult();
  renderRoster();
  renderHistory();
  persist();
}

function saveStudent() {
  if (!current) return;
  current.name = $('student-name').value;
  current.note = $('student-note').value;
  current.comments = $('student-comments').value;
  // Пока показан готовый пример, на экране его тип и пределы: в анкету ученика они не пишутся.
  if (!state.preview) {
    current.profileId = state.profileId;
    current.params = { ...state.params };
  }
  persist();
  renderRoster();
}

function addStudent() {
  if (state.busy) return;
  const student = blankStudent();
  students.push(student);
  openStudent(student);
  $('student-name').focus();
}

function deleteStudent() {
  if (state.busy) return;
  const name = current.name.trim() || 'Без имени';
  if (!window.confirm(`Удалить анкету «${name}» и её прошлые проверки?`)) return;
  students = students.filter((s) => s !== current);
  if (!students.length) students = [blankStudent()];
  openStudent(students[0]);
}

function renderHistory() {
  const list = $('history-list');
  list.replaceChildren();
  $('history').hidden = !current.history.length;
  for (const h of current.history) {
    const btn = el('button', 'past');
    btn.type = 'button';
    const title = (h.text.split('\n').find((line) => line.trim()) || '').trim().slice(0, 60);
    const when = new Date(h.at).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    const mark = h.hard ? `трудных фраз ${h.hard} из ${h.total}` : `${h.total} ${phraseWord(h.total)}, замечаний нет`;
    btn.append(el('span', 'past-title', title), el('span', 'past-meta', `${when} · ${mark}`));
    btn.addEventListener('click', () => {
      if (state.busy) return;
      $('text').value = h.text;
      clearResult();
      renderSamples();
      syncButtons();
      $('text').focus();
    });
    list.append(btn);
  }
}

// Запоминаем проверенный план у текущего ученика. Готовые примеры в историю не идут.
function remember(text, result) {
  if (!current || !result.total || currentSample()) return;
  const entry = { at: Date.now(), text, hard: hardCount(result), total: result.total };
  current.history = [entry, ...current.history.filter((h) => h.text !== text)].slice(0, HISTORY_MAX);
  persist();
  renderHistory();
}

// ---------- профиль ----------

function renderProfiles() {
  const box = $('profiles');
  box.replaceChildren();
  for (const p of PROFILES) {
    const btn = el('button', 'profile');
    btn.type = 'button';
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', String(p.id === state.profileId));
    btn.textContent = p.title;
    btn.title = p.note;
    btn.addEventListener('click', () => selectProfile(p.id));
    box.append(btn);
  }
  box.append(el('p', 'pnote', PROFILES.find((p) => p.id === state.profileId).note));
}

function renderDials() {
  const box = $('dials');
  box.replaceChildren();
  for (const key of Object.keys(PARAM_LABELS)) {
    const [min, max] = PARAM_LIMITS[key];
    const label = PARAM_LABELS[key];
    const dial = el('div', 'dial');
    dial.title = label.hint;
    const val = el('div', 'val');
    const minus = el('button', null, '−');
    const plus = el('button', null, '+');
    const out = el('output', null, String(state.params[key]));
    minus.type = plus.type = 'button';
    minus.setAttribute('aria-label', `${label.title}: меньше`);
    plus.setAttribute('aria-label', `${label.title}: больше`);
    const sync = () => {
      out.textContent = String(state.params[key]);
      minus.disabled = state.params[key] <= min;
      plus.disabled = state.params[key] >= max;
    };
    const bump = (delta) => {
      state.params[key] = Math.min(max, Math.max(min, state.params[key] + delta));
      sync();
      state.preview = false;
      saveStudent();
      recheck();
    };
    minus.addEventListener('click', () => bump(-1));
    plus.addEventListener('click', () => bump(1));
    val.append(minus, out, plus);
    dial.append(val, el('span', null, label.title));
    sync();
    box.append(dial);
  }
}

function selectProfile(id) {
  const profile = PROFILES.find((p) => p.id === id);
  state.profileId = id;
  state.params = { ...profile.params };
  renderProfiles();
  renderDials();
  hideSuggestion();
  state.preview = false;
  saveStudent();
  recheck();
}

// ---------- ИИ предлагает пределы по заключению ПМПК и наблюдениям учителя ----------

let suggestRun = 0;

function hideSuggestion() {
  suggestRun++;
  $('suggest-out').hidden = true;
  $('suggest-run').disabled = false;
}

async function suggestLimits() {
  const out = $('suggest-out');
  const button = $('suggest-run');
  const note = $('student-note').value.trim();
  const comments = $('student-comments').value.trim();
  const run = ++suggestRun;
  out.hidden = false;
  out.classList.remove('error');
  if (!note && !comments) {
    out.replaceChildren(el('p', null, 'Сначала запишите заключение ПМПК или наблюдения учителя.'));
    return;
  }
  const status = el('p', null, 'ИИ читает анкету');
  out.replaceChildren(status);
  button.disabled = true;
  try {
    const before = normalizeParams(state.params);
    const kind = PROFILES.find((x) => x.id === state.profileId).title;
    const data = await askAI('/api/profile', { params: before, kind, note, comments }, (left) => {
      if (run === suggestRun) status.textContent = `ИИ-сервис занят. Повтор через ${left} с`;
    }, () => {
      if (run === suggestRun) status.textContent = 'ИИ читает анкету';
    });
    if (run !== suggestRun) return;
    const after = normalizeParams(data.params);
    const changed = Object.keys(PARAM_LABELS).filter((key) => after[key] !== before[key]);
    out.replaceChildren(el('h4', null, 'Что предлагает ИИ'));
    if (!changed.length) out.append(el('p', null, 'Менять пределы не нужно.'));
    for (const key of changed) out.append(el('p', 'change', `${PARAM_LABELS[key].title}: ${before[key]} → ${after[key]}`));
    for (const line of data.reasons || []) out.append(el('p', null, String(line)));
    if ((data.lesson || []).length) {
      out.append(el('h4', null, 'Что учесть на уроке'));
      for (const line of data.lesson) out.append(el('p', null, String(line)));
    }
    if (changed.length) {
      const row = el('div', 'row');
      const apply = el('button', 'btn small', 'Применить');
      const keep = el('button', 'btn small ghost', 'Не менять');
      apply.type = keep.type = 'button';
      const done = (text) => {
        row.replaceChildren(el('span', 'fine', text));
      };
      apply.addEventListener('click', () => {
        state.params = { ...after };
        state.preview = false;
        saveStudent();
        renderDials();
        recheck();
        done('Пределы изменены. Их можно поправить вручную.');
      });
      keep.addEventListener('click', () => done('Пределы остались прежними.'));
      row.append(apply, keep);
      out.append(row);
    }
  } catch (error) {
    if (run !== suggestRun) return;
    out.classList.add('error');
    out.replaceChildren(el('p', null, error.message));
  } finally {
    if (run === suggestRun) button.disabled = false;
  }
}

// ---------- материал ----------

const SHORT = { plan: 'План', math: 'Задача', water: 'Текст', lab: 'Инструкция' };

function renderSamples() {
  const box = $('samples');
  box.replaceChildren();
  const active = currentSample();
  const items = [...SAMPLES.map((s) => ({ id: s.id, title: SHORT[s.id] || s.title, full: s.title })), { id: '', title: 'Свой', full: 'Свой материал' }];
  for (const item of items) {
    const chip = el('button', 'chip', item.title);
    chip.type = 'button';
    chip.title = item.full;
    chip.setAttribute('aria-pressed', String(active ? active.id === item.id : item.id === ''));
    chip.addEventListener('click', () => {
      const sample = SAMPLES.find((s) => s.id === item.id);
      $('text').value = sample ? sample.text : '';
      clearResult();
      renderSamples();
      syncButtons();
      if (!sample) $('text').focus();
    });
    box.append(chip);
  }
}

function currentSample() {
  const text = $('text').value.trim();
  return SAMPLES.find((s) => s.text.trim() === text) || null;
}

function syncButtons() {
  const hasText = $('text').value.trim().length > 0;
  $('check').disabled = state.busy || !hasText;
  $('adapt').disabled = state.busy || !hasText || !state.ai;
  const sample = currentSample();
  const example = $('example');
  example.hidden = !(sample && sample.adapted);
  example.disabled = state.busy;
  $('adapt-hint').textContent = state.ai
    ? 'ИИ даст советы по плану и может переписать задания. Правила проверят результат.'
    : '';
}

// ---------- результат ----------

// Трудная фраза — та, что выходит хотя бы за один предел профиля.
function hardCount(result) {
  const c = result.count;
  return c.stumble + c.lost + c.faded;
}

// «1 фраза», «3 фразы», «13 фраз»
function phraseWord(n) {
  const d = n % 10;
  const t = n % 100;
  if (d === 1 && t !== 11) return 'фраза';
  if (d >= 2 && d <= 4 && (t < 12 || t > 14)) return 'фразы';
  return 'фраз';
}

function verdict(result) {
  if (!result.total) return 'Допишите задания полными фразами';
  if (!hardCount(result)) return 'Правила замечаний не нашли';
  const first = result.sentences.filter((s) => s.kind !== 'heading').findIndex((s) => s.status !== 'ok');
  return `Первая трудная фраза — ${first + 1}-я`;
}

function renderFigure(caption, source, result, animate) {
  const hard = hardCount(result);
  const share = result.total ? hard / result.total : 0;
  const empty = result.total === 0; // только заголовки или отдельные слова
  const tone = empty ? 'mid' : hard === 0 ? 'good' : share <= 1 / 3 ? 'mid' : 'bad';
  const figure = el('div', `figure ${tone}`);
  const cap = el('div', 'cap');
  cap.append(el('span', null, caption));
  if (source) cap.append(el('span', null, source));
  // Ноль и полную полоску не показываем: «замечаний нет» не значит «ошибок нет».
  const clean = hard === 0 && result.total > 0;
  const number = el('div', 'num', empty ? 'Нет фраз' : clean ? `${result.total} ${phraseWord(result.total)}` : `${hard} из ${result.total}`);
  const unit = empty
    ? 'правила проверяют фразы, а здесь только заголовки или отдельные слова'
    : clean ? 'проверено по шести правилам' : 'фраз выходят за пределы анкеты';
  const limit = clean
    ? 'Это не значит, что ошибок нет. Смысл и темп оценивает педагог'
    : 'Правила видят не всё. Смысл и темп оценивает педагог';
  const bar = el('div', 'bar');
  const fill = el('i');
  bar.append(fill);
  bar.setAttribute('aria-hidden', 'true');
  bar.hidden = clean || empty;
  figure.append(cap, number, el('div', 'unit', unit), bar, el('div', 'verdict', verdict(result)), el('div', 'limit', limit));
  figure.setAttribute('role', 'group');
  figure.setAttribute('aria-label', `${caption}: ${number.textContent} ${unit}. ${verdict(result)}`);

  // полоска показывает долю фраз, которые укладываются в пределы
  const value = String(1 - share);
  if (animate && !calm.matches) {
    requestAnimationFrame(() => requestAnimationFrame(() => fill.style.setProperty('--v', value)));
  } else {
    fill.style.transition = 'none';
    fill.style.setProperty('--v', value);
  }
  return figure;
}

function renderSheet(result, animate, mini) {
  const sheet = el('article', mini ? 'sheet read mini' : 'sheet read');

  const c = result.count;
  const path = el('div', 'path');
  path.setAttribute('role', 'img');
  path.setAttribute('aria-label', `Путь по материалу: пройдёт ${c.ok}, споткнётся ${c.stumble}, потеряет нить ${c.lost}, не дочитает ${c.faded}`);
  sheet.append(path);

  const material = el('div', 'material');
  const steps = []; // что открывать по очереди
  result.sentences.forEach((s) => {
    if (s.kind === 'heading' && !s.issues.length) {
      material.append(el('h4', null, s.text));
      return;
    }
    const line = el('div', `line ${s.status}`);
    line.append(el('span', 'txt', (s.marker ? `${s.marker} ` : '') + s.text));
    if (s.issues.length) {
      const why = el('ul', 'why');
      for (const issue of s.issues) {
        const li = el('li', null, `${issue.message}. `);
        li.append(el('span', null, issue.fix));
        why.append(li);
      }
      line.append(why);
    }
    const dot = s.kind === 'heading' ? null : el('i');
    if (dot) path.append(dot);
    material.append(line);
    steps.push({ line, dot, status: s.status });
  });
  sheet.append(material);

  const fixes = el('div', 'fixes');
  if (mini) fixes.hidden = true;
  fixes.append(el('h4', null, 'Что поправить'));
  if (!result.total) {
    fixes.append(el('p', null, 'Проверять нечего: в материале нет фраз.'));
  } else if (!result.fixes.length && !result.tips.length) {
    fixes.append(el('p', 'clean', 'По правилам этого профиля замечаний нет.'));
  } else {
    const list = el('ul');
    for (const f of result.fixes) list.append(el('li', null, `${ISSUE_TITLES[f.type]}: ${f.count}. ${f.fix}`));
    for (const tip of result.tips) list.append(el('li', null, tip));
    fixes.append(list);
  }
  sheet.append(fixes);

  if (animate && !calm.matches) {
    for (const step of steps) step.line.classList.add('pending');
    steps.forEach((step, i) => {
      timers.push(setTimeout(() => {
        if (i > 0) steps[i - 1].line.classList.remove('now');
        step.line.classList.remove('pending');
        step.line.classList.add('now');
        if (step.dot) step.dot.className = step.status;
      }, 350 + i * STEP_MS));
    });
    timers.push(setTimeout(() => {
      if (steps.length) steps[steps.length - 1].line.classList.remove('now');
    }, 350 + steps.length * STEP_MS + 200));
  } else {
    for (const step of steps) if (step.dot) step.dot.className = step.status;
  }
  return sheet;
}

function renderResult(animate) {
  for (const t of timers) clearTimeout(t);
  timers = [];
  const sheets = $('compare');
  sheets.replaceChildren();
  if (!state.original) {
    $('result-card').hidden = true;
    return;
  }
  $('result-card').hidden = false;
  const two = Boolean(state.adapted);
  sheets.classList.toggle('two', two);
  const column = (caption, source, result) => {
    const col = el('div');
    col.append(renderFigure(caption, source, result, animate), renderSheet(result, animate, false));
    return col;
  };
  sheets.append(column(two ? 'Было' : 'Ваш план', '', state.original.result));
  if (two) sheets.append(column('Стало', state.adapted.source, state.adapted.result));
}

function clearResult() {
  state.original = null;
  state.adapted = null;
  setProgress('');
  adviceRun++;
  $('advice').hidden = true;
  renderResult(false);
}

let ticker = 0;

// live: рядом с сообщением идёт счётчик секунд, чтобы было видно, что работа не встала.
function setProgress(message, isError, live) {
  clearInterval(ticker);
  const node = $('progress');
  node.hidden = !message;
  node.textContent = message;
  node.classList.toggle('error', Boolean(isError));
  if (!message || !live) return;
  const clock = el('span', 'clock');
  clock.setAttribute('aria-hidden', 'true');
  node.append(clock);
  const started = Date.now();
  ticker = setInterval(() => {
    clock.textContent = ` · ${Math.round((Date.now() - started) / 1000)} с`;
  }, 1000);
}

function toResult() {
  $('result-card').scrollIntoView({ behavior: calm.matches ? 'auto' : 'smooth', block: 'start' });
}

function check(animate = true) {
  const text = $('text').value.trim();
  if (!text) return;
  state.original = { text, result: analyze(text, state.params) };
  state.adapted = null;
  setProgress('');
  renderResult(animate);
  if (animate) toResult();
  remember(text, state.original.result);
  askAdvice(text, state.original.result);
}

// Советы ИИ по плану. В запрос уходит анкета целиком: имя ученика, заключение ПМПК,
// тип трудностей и пределы. Для реальных детей нужно согласие родителей.
// Ошибки, при которых повторять тот же запрос бесполезно.
const FINAL_ERRORS = new Set(['long_text', 'long_for_ai', 'too_big', 'bad_input', 'empty_text', 'no_key', 'bad_key', 'no_access']);
let adviceRun = 0; // номер последнего запроса советов: ответы на старые запросы не показываем

async function askAdvice(text, result) {
  const box = $('advice');
  const run = ++adviceRun;
  box.hidden = true;
  if (!state.ai || !result.total) return;
  const status = el('p', null, 'ИИ читает план');
  box.replaceChildren(el('h3', null, 'Советы ИИ'), status);
  box.hidden = false;
  try {
    const kind = PROFILES.find((x) => x.id === state.profileId).title;
    const data = await askAI('/api/review', {
      text, params: normalizeParams(state.params), kind,
      name: $('student-name').value.trim(), note: $('student-note').value.trim(),
      comments: $('student-comments').value.trim(), issues: summarizeIssues(result),
    }, (left) => {
      if (run === adviceRun) status.textContent = `ИИ-сервис занят. Повтор через ${left} с`;
    }, () => {
      if (run === adviceRun) status.textContent = 'ИИ читает план';
    });
    if (run !== adviceRun) return;
    box.replaceChildren(el('h3', null, 'Советы ИИ'));
    for (const line of String(data.text).split(/\n+/)) if (line.trim()) box.append(el('p', null, line.trim()));
  } catch (error) {
    if (run !== adviceRun) return;
    const line = el('p', null, `${error.message} `);
    if (!FINAL_ERRORS.has(error.code)) {
      const again = el('button', 'link', 'Спросить ещё раз');
      again.type = 'button';
      again.addEventListener('click', () => askAdvice(text, result));
      line.append(again);
    }
    box.replaceChildren(el('h3', null, 'Советы ИИ'), line);
  }
}

// Пределы изменились: пересчитываем то, что уже показано, без анимации.
function recheck() {
  if (!state.original) return;
  state.original.result = analyze(state.original.text, state.params);
  if (state.adapted) state.adapted.result = analyze(state.adapted.text, state.params);
  renderResult(false);
}

function showExample(animate = true) {
  const sample = currentSample();
  if (!sample) return;
  const profile = PROFILES.find((p) => p.id === sample.adaptedFor);
  state.preview = true;
  state.profileId = profile.id;
  state.params = { ...profile.params };
  renderProfiles();
  renderDials();
  state.original = { text: sample.text, result: analyze(sample.text, state.params) };
  state.adapted = {
    text: sample.adapted,
    result: analyze(sample.adapted, state.params),
    source: 'пример подготовлен заранее',
  };
  adviceRun++;
  $('advice').hidden = true;
  setProgress(`Показан пример для типа «${profile.title}». Он написан заранее, а не сгенерирован сейчас.`);
  renderResult(animate);
  if (animate) toResult();
}

// ---------- ИИ: пишет модель, проверяют правила ----------

async function post(url, payload) {
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {
    const offline = new Error('Нет связи с сервером. Проверьте интернет и нажмите кнопку ещё раз.');
    offline.code = 'offline';
    throw offline;
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const problem = new Error(data.message || 'Не удалось получить ответ ИИ. Нажмите кнопку ещё раз.');
    problem.code = data.error || '';
    problem.retryAfter = Number(data.retry_after) || 0;
    throw problem;
  }
  return data;
}

const BUSY_RETRIES = 3; // сколько раз страница сама повторит запрос, если ИИ-сервис занят
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Запрос к ИИ с автоповтором. Сервер уже ждал сам; если ИИ-сервис всё ещё занят,
// страница показывает обратный отсчёт и повторяет запрос.
async function askAI(url, payload, onWait, onResume, retries = BUSY_RETRIES) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await post(url, payload);
    } catch (error) {
      if (error.code !== 'ai_busy' || attempt >= retries) throw error;
      const seconds = Math.min(30, Math.max(3, Math.ceil(error.retryAfter || 5)));
      for (let left = seconds; left > 0; left--) {
        if (onWait) onWait(left);
        await sleep(1000);
      }
      if (onResume) onResume();
    }
  }
}

async function adaptWithAI() {
  const text = $('text').value.trim();
  if (!text || state.busy) return;
  const params = normalizeParams(state.params);
  state.busy = true;
  syncButtons();
  state.original = { text, result: analyze(text, params) };
  remember(text, state.original.result);
  state.adapted = null;
  adviceRun++;
  $('advice').hidden = true;
  renderResult(true);
  toResult();

  let best = null;
  let previous = '';
  let issues = [];
  try {
    for (let round = 1; round <= MAX_ROUNDS; round++) {
      const label = round === 1
        ? 'ИИ переписывает план'
        : `Попытка ${round}: правила нашли нарушения, ИИ исправляет`;
      setProgress(label, false, true);
      const data = await askAI(
        '/api/adapt',
        { text, params, previous, issues },
        (left) => setProgress(`ИИ-сервис занят. Повтор через ${left} с`),
        () => setProgress(label, false, true),
        best ? 1 : BUSY_RETRIES, // одна версия уже есть: долго ждать доработку незачем
      );
      const result = analyze(data.text, params);
      if (!best || result.score > best.result.score) best = { text: data.text, result, round };
      if (result.score === 100) break;
      previous = data.text;
      issues = summarizeIssues(result);
    }
    state.adapted = { text: best.text, result: best.result, source: `ИИ + правила, попыток: ${best.round}` };
    setProgress(best.result.score === 100
      ? 'Готово: по шести правилам замечаний нет. Смысл проверьте сами.'
      : 'ИИ не уложился во все пределы. Остаток замечаний поправьте вручную.');
  } catch (error) {
    if (best) {
      // Хотя бы одна версия готова: показываем её, а не ошибку.
      state.adapted = { text: best.text, result: best.result, source: `ИИ + правила, попыток: ${best.round}` };
      setProgress(`Показана готовая версия, доработать её ИИ не успел. ${error.message}`);
    } else {
      setProgress(error.message, true);
    }
  } finally {
    state.busy = false;
    syncButtons();
    renderResult(true);
  }
}

// ---------- печать ----------

function printSheet() {
  const source = state.adapted || state.original;
  if (!source) return;
  const name = $('student-name').value.trim();
  $('print-sheet').textContent = (name ? `${name}\n\n` : '') + source.text;
  window.print();
}

// ---------- запуск ----------

async function loadStatus() {
  try {
    const data = await (await fetch('/api/status')).json();
    state.ai = Boolean(data.ai);
  } catch {
    state.ai = false;
  }
  $('suggest').hidden = !state.ai;
  syncButtons();
  // План могли проверить раньше, чем пришёл ответ о подключении ИИ (пример по ссылке).
  if (state.ai && state.original && !state.adapted && $('advice').hidden) {
    askAdvice(state.original.text, state.original.result);
  }
}

loadStudents();
// Пока проверок нет, в поле лежит пример плана: видно, что вставлять.
if (!students.some((x) => x.history.length)) $('text').value = SAMPLES[0].text;
renderHistory();
$('student-add').addEventListener('click', addStudent);
$('student-delete').addEventListener('click', deleteStudent);
$('student-name').addEventListener('input', saveStudent);
$('student-note').addEventListener('input', saveStudent);
$('student-comments').addEventListener('input', saveStudent);
$('suggest-run').addEventListener('click', suggestLimits);
renderProfiles();
renderDials();
renderSamples();
$('text').addEventListener('input', () => {
  renderSamples();
  syncButtons();
});
$('check').addEventListener('click', () => check());
$('adapt').addEventListener('click', adaptWithAI);
$('example').addEventListener('click', () => showExample());
$('print').addEventListener('click', printSheet);
syncButtons();
loadStatus();

// ?demo=water открывает пример, &still=1 показывает его сразу, без анимации
const query = new URLSearchParams(location.search);
const demo = SAMPLES.find((x) => x.id === query.get('demo'));
if (demo) {
  $('text').value = demo.text;
  renderSamples();
  syncButtons();
  if (demo.adapted) {
    showExample(!query.has('still'));
  } else {
    if (demo.profile) selectProfile(demo.profile);
    check(!query.has('still'));
  }
}
