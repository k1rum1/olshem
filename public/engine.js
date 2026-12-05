// Olshem: проверка материала по правилам профиля.
// Здесь нет ИИ: только открытые правила, которые задаёт и может изменить спецпедагог.
// Модуль работает и в браузере, и в тестах.

const VOWELS = new Set('аеёиоуыэюяәөүұі'.split(''));
const WORD_RE = /[A-Za-zА-Яа-яЁёӘәҒғҚқҢңӨөҰұҮүҺһІі]+(?:-[A-Za-zА-Яа-яЁёӘәҒғҚқҢңӨөҰұҮүҺһІі]+)*/g;
const NUMBER_RE = /\d+(?:[.,]\d+)?/g;

// Повелительные формы учебных глаголов: основа + окончание.
const RU_STEMS = [
  'прочита', 'запиш', 'напиш', 'найд', 'реш', 'вычисл', 'сравн', 'подчеркн', 'выбер', 'отмет',
  'нарису', 'начерт', 'раскрас', 'соедин', 'обвед', 'ответ', 'объясн', 'расскаж', 'состав',
  'перепиш', 'посчита', 'сосчита', 'измер', 'заполн', 'определ', 'назов', 'укаж', 'выпиш',
  'раздел', 'слож', 'вычт', 'умнож', 'провер', 'постро', 'встав', 'допиш', 'перечисл', 'опиш',
  'докаж', 'располож', 'округл', 'упрост', 'выраз', 'посмотр', 'рассмотр', 'подума', 'возьм', 'вспомн',
  'полож', 'откро', 'закро', 'нале', 'насып', 'добав', 'добавля', 'перемеша', 'подожд', 'наблюда',
  'сдела', 'использу', 'покаж', 'прочт', 'запомн', 'подбер', 'придума', 'выполн', 'постав',
  'начн', 'законч', 'повтор', 'послуша', 'скаж', 'зачеркн', 'привяж', 'записыва', 'выреж',
  'накле', 'переверн', 'убер', 'нажм', 'подпиш', 'обознач', 'отлож',
];
const RU_IMPERATIVE = new RegExp('^(?:' + RU_STEMS.join('|') + ')(?:й|йте|и|ите|ь|ьте)$');
const RU_MODAL = /(^|\s)(нужно|надо|необходимо|следует|требуется)(\s|$)/;
const RU_INFINITIVE = /^[а-яё]{3,}(?:ть|ти|чь)$/;

const KK_STEMS = [
  'оқы', 'жаз', 'тап', 'шеш', 'есепте', 'салыстыр', 'сыз', 'боя', 'таңда', 'белгіле', 'түсіндір',
  'қара', 'сана', 'өлше', 'толтыр', 'ата', 'көрсет', 'құр', 'жаса', 'тексер', 'қос', 'азайт',
  'көбейт', 'айт', 'тыңда', 'орында', 'анықта', 'сипатта', 'құй', 'сал', 'араластыр', 'бақыла',
];
// Обращение на «ты»: голая основа в конце фразы («Мәтінді оқы.»). В середине фразы
// основа может быть другим словом («қара» — чёрный), поэтому смотрим только конец.
const KK_BARE = new Set(KK_STEMS);
const KK_IMPERATIVE = new RegExp('^(?:' + KK_STEMS.join('|') + ')(?:ңыз|ңіз|ыңыз|іңіз|ңдар|ңдер|ыңдар|іңдер)$');

// Причастия и деепричастия: признак оборота, который утяжеляет фразу.
const PARTICIPLE = /(?:ющ|ущ|ащ|ящ|вш)(?:ий|ая|ее|ие|его|ей|ую|ими|их|им|ом|ые|ой|ем|ийся|аяся|ееся|иеся)$|(?:енн|ённ|анн)(?:ый|ая|ое|ые|ого|ой|ую|ых|ым|ыми|ом)$|(?:ясь|ась|вшись|уя)$/;
const BACK_REF = /(см\.|смотри(те)?)\s+выше|предыдущ|вышеуказан|вышеперечисл|как\s+(было\s+)?(сказано|показано|указано)|из\s+(задания|пункта|упражнения)\s+\d|жоғарыда|алдыңғы/i;

export const DEFAULT_PARAMS = {
  maxSyllables: 4, // слогов в слове
  maxWords: 8, // слов в предложении
  maxSteps: 2, // действий в одной фразе
  span: 4, // фраз подряд без паузы
  maxNumbers: 3, // чисел в одной фразе
  volume: 12, // фраз в материале всего
};

export const PARAM_LIMITS = {
  maxSyllables: [2, 7],
  maxWords: [4, 20],
  maxSteps: [1, 4],
  span: [1, 8],
  maxNumbers: [1, 6],
  volume: [4, 30],
};

export function normalizeParams(raw) {
  const out = {};
  for (const key of Object.keys(DEFAULT_PARAMS)) {
    const [lo, hi] = PARAM_LIMITS[key];
    const n = Math.round(Number(raw && raw[key]));
    out[key] = Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : DEFAULT_PARAMS[key];
  }
  return out;
}

export function syllables(word) {
  let n = 0;
  for (const ch of word.toLowerCase()) if (VOWELS.has(ch)) n++;
  return n;
}

export function words(text) {
  return text.match(WORD_RE) || [];
}

export function countActions(sentence) {
  const list = words(sentence).map((w) => w.toLowerCase());
  let n = 0;
  for (const w of list) if (RU_IMPERATIVE.test(w) || KK_IMPERATIVE.test(w)) n++;
  const last = list[list.length - 1];
  if (last && list.length > 1 && KK_BARE.has(last)) n++;
  if (RU_MODAL.test(sentence.toLowerCase())) {
    for (const w of list) if (RU_INFINITIVE.test(w)) n++;
  }
  return n;
}

function blockKind(line) {
  if (/^\s*(?:\d+[.)]|[-•–—*])\s+/.test(line)) return 'step';
  const w = words(line).length;
  // Короткая строка без точки — заголовок. Но если в ней есть действие («Нарисуй схему»),
  // это задание, и его надо проверять.
  if (w > 0 && w <= 6 && !/[.!?…]\s*$/.test(line)) return countActions(line) > 0 ? 'para' : 'heading';
  return 'para';
}

export function splitMaterial(text) {
  const blocks = [];
  for (const raw of String(text || '').replace(/\r/g, '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const kind = blockKind(line);
    const body = kind === 'step' ? line.replace(/^\s*(?:\d+[.)]|[-•–—*])\s+/, '') : line;
    const marker = kind === 'step' ? line.slice(0, line.length - body.length).trim() : '';
    const parts = kind === 'heading' ? [body] : body.split(/(?<=[.!?…])\s+(?=[«"(]?[A-ZА-ЯЁӘҒҚҢӨҰҮҺІ0-9])/);
    blocks.push({ kind, marker, sentences: parts.map((s) => s.trim()).filter(Boolean) });
  }
  return blocks;
}

function issue(type, level, message, fix, extra) {
  return Object.assign({ type, level, message, fix }, extra || {});
}

// Правила одной фразы. Уровень: 'minor' — ученик споткнётся, 'major' — потеряет нить.
export function checkSentence(sentence, params) {
  const p = normalizeParams(params);
  const found = [];
  const list = words(sentence);

  const long = list.filter((w) => syllables(w) > p.maxSyllables);
  if (long.length) {
    const uniq = [...new Set(long.map((w) => w.toLowerCase()))];
    found.push(issue(
      'word',
      uniq.length >= 2 ? 'major' : 'minor',
      uniq.length === 1 ? `Длинное слово: «${uniq[0]}»` : `Длинные слова: ${uniq.map((w) => `«${w}»`).join(', ')}`,
      'Замените коротким словом или объясните слово отдельной фразой.',
      { words: uniq },
    ));
  }

  if (list.length > p.maxWords) {
    found.push(issue(
      'sentence',
      list.length > p.maxWords * 1.5 ? 'major' : 'minor',
      `Длинная фраза: ${list.length} сл. при пределе ${p.maxWords}`,
      `Разбейте на фразы до ${p.maxWords} слов.`,
    ));
  }

  const actions = countActions(sentence);
  if (actions > p.maxSteps) {
    found.push(issue(
      'steps',
      'major',
      `Действий в одной фразе: ${actions}, ученик удержит ${p.maxSteps}`,
      'Одно действие — одна строка. Пронумеруйте шаги.',
    ));
  }

  const numbers = sentence.replace(/^\s*\d+[.)]\s+/, '').match(NUMBER_RE) || [];
  if (numbers.length > p.maxNumbers) {
    found.push(issue(
      'numbers',
      numbers.length > p.maxNumbers + 1 ? 'major' : 'minor',
      `Чисел в одной фразе: ${numbers.length} при пределе ${p.maxNumbers}`,
      'Вынесите данные в отдельные строки или в таблицу.',
    ));
  }

  const commas = (sentence.match(/[,;]/g) || []).length;
  const participles = list.filter((w) => w.length > 6 && PARTICIPLE.test(w.toLowerCase())).length;
  // Перечень коротких пунктов («стакан, соль, нитка») — это список, а не сложная фраза.
  const segments = sentence.replace(/^[^:]*:/, '').split(/[,;]/).map((s) => words(s).length);
  const plainList = segments.length > 1 && segments.every((n) => n <= 2);
  if ((commas >= 3 && !plainList) || participles >= 2) {
    found.push(issue(
      'complex',
      'minor',
      'Сложная конструкция: несколько частей в одной фразе',
      'Оставьте в фразе одну мысль, обороты вынесите в отдельные фразы.',
    ));
  }

  if (BACK_REF.test(sentence)) {
    found.push(issue(
      'backref',
      'minor',
      'Отсылка назад: нужно помнить прошлый текст',
      'Повторите нужные данные прямо здесь.',
    ));
  }

  return found;
}

// Проход материала от начала до конца с учётом внимания и объёма.
export function analyze(text, params) {
  const p = normalizeParams(params);
  const blocks = splitMaterial(text);
  const sentences = [];
  let run = 0; // фраз подряд без паузы
  let read = 0; // прочитано фраз всего
  let faded = false;

  blocks.forEach((block, bi) => {
    if (block.kind !== 'para') run = 0; // заголовок и нумерованный шаг дают паузу
    block.sentences.forEach((s, si) => {
      if (si === 0 && block.kind === 'para') run = 0; // новый абзац
      const item = {
        text: s, block: bi, kind: block.kind, marker: si === 0 ? block.marker : '', first: si === 0, issues: [],
      };
      if (block.kind !== 'heading') {
        read++;
        run++;
        if (!faded && read > p.volume) {
          faded = true;
          item.issues.push(issue(
            'volume',
            'major',
            `Объём: это ${read}-я фраза при пределе ${p.volume}`,
            'Сократите материал или разделите его на две части.',
          ));
        }
      }
      item.faded = faded && !item.issues.some((i) => i.type === 'volume');
      if (!item.faded) {
        // заголовки — это разметка плана, а не текст для чтения учеником
        if (block.kind !== 'heading') item.issues.push(...checkSentence(s, p));
        if (block.kind !== 'heading' && run > p.span) {
          item.issues.push(issue(
            'attention',
            'major',
            `Внимание: ${run}-я фраза подряд без паузы при пределе ${p.span}`,
            'Вставьте паузу: новый абзац, номер шага, картинку или вопрос.',
          ));
          run = 0;
        }
      }
      item.status = item.faded
        ? 'faded'
        : item.issues.some((i) => i.level === 'major')
          ? 'lost'
          : item.issues.length ? 'stumble' : 'ok';
      sentences.push(item);
    });
  });

  // В счёт идут только фразы: заголовки не считаются, иначе они завышают результат.
  const count = { ok: 0, stumble: 0, lost: 0, faded: 0 };
  for (const s of sentences) if (s.kind !== 'heading') count[s.status]++;
  const total = count.ok + count.stumble + count.lost + count.faded;
  const score = total ? Math.round(((count.ok + count.stumble * 0.5) / total) * 100) : 0;

  const byType = {};
  for (const s of sentences) {
    for (const i of s.issues) {
      if (!byType[i.type]) byType[i.type] = { type: i.type, fix: i.fix, count: 0, major: 0 };
      byType[i.type].count++;
      if (i.level === 'major') byType[i.type].major++;
    }
  }
  const fixes = Object.values(byType).sort((a, b) => b.major - a.major || b.count - a.count);

  const tips = [];
  const hasSteps = blocks.some((b) => b.kind === 'step');
  const totalActions = sentences.reduce((n, s) => n + countActions(s.text), 0);
  if (totalActions >= 2 && !hasSteps) tips.push('В материале есть инструкция, но шаги не пронумерованы. Оформите их списком.');
  const firstLost = sentences.findIndex((s) => s.status === 'lost' || s.status === 'faded');

  return { params: p, sentences, count, total, score, fixes, tips, firstLost };
}

export const ISSUE_TITLES = {
  word: 'Длинные слова',
  sentence: 'Длинные фразы',
  steps: 'Много действий сразу',
  numbers: 'Много чисел сразу',
  complex: 'Сложные конструкции',
  backref: 'Отсылки назад',
  attention: 'Нет пауз',
  volume: 'Слишком большой объём',
};

// Короткое описание проблем для повторной адаптации.
export function summarizeIssues(result, limit = 12) {
  const out = [];
  for (const s of result.sentences) {
    for (const i of s.issues) {
      if (out.length >= limit) return out;
      out.push(`«${s.text.slice(0, 80)}» — ${i.message}`);
    }
  }
  return out;
}
