// Стартовые пределы текста по типу трудностей.
// Два числа взяты из стандарта Easy Read (Photosymbols, январь 2026, версия 1.1):
// «большинство фраз — 15 слов или меньше» и «одна мысль во фразе».
// Остальные числа — стартовые, их задаёт педагог под конкретного ученика.
// Имя и заключение ПМПК хранятся отдельно, в браузере педагога (см. app.js).

export const PROFILES = [
  {
    id: 'reading',
    title: 'Трудности чтения',
    note: 'Спотыкается на длинных словах и фразах',
    params: { maxSyllables: 4, maxWords: 15, maxSteps: 1, span: 4, maxNumbers: 3, volume: 12 },
  },
  {
    id: 'attention',
    title: 'Трудности с вниманием',
    note: 'Теряет нить в сплошном тексте',
    params: { maxSyllables: 5, maxWords: 15, maxSteps: 1, span: 2, maxNumbers: 3, volume: 14 },
  },
  {
    id: 'memory',
    title: 'Медленный темп и память',
    note: 'Держит одно действие и мало данных',
    params: { maxSyllables: 4, maxWords: 15, maxSteps: 1, span: 3, maxNumbers: 2, volume: 10 },
  },
  {
    id: 'speech',
    title: 'Нарушения речи',
    note: 'Трудно понять длинную фразу',
    params: { maxSyllables: 4, maxWords: 10, maxSteps: 1, span: 3, maxNumbers: 3, volume: 12 },
  },
  {
    id: 'intellect',
    title: 'Нарушения интеллекта',
    note: 'Нужны короткие фразы и малый объём',
    params: { maxSyllables: 3, maxWords: 8, maxSteps: 1, span: 2, maxNumbers: 2, volume: 8 },
  },
  {
    id: 'autism',
    title: 'Аутизм',
    note: 'Нужен чёткий порядок шагов',
    params: { maxSyllables: 5, maxWords: 10, maxSteps: 1, span: 3, maxNumbers: 3, volume: 12 },
  },
  {
    id: 'hearing',
    title: 'Нарушения слуха',
    note: 'Опирается на текст, словарь меньше',
    params: { maxSyllables: 4, maxWords: 10, maxSteps: 1, span: 3, maxNumbers: 3, volume: 12 },
  },
  {
    id: 'vision',
    title: 'Нарушения зрения',
    note: 'Читает медленно, устаёт от объёма',
    params: { maxSyllables: 5, maxWords: 15, maxSteps: 2, span: 3, maxNumbers: 3, volume: 10 },
  },
  {
    id: 'motor',
    title: 'Нарушения движения',
    note: 'Пишет медленно, нужен меньший объём',
    params: { maxSyllables: 5, maxWords: 15, maxSteps: 2, span: 4, maxNumbers: 3, volume: 10 },
  },
];

export const PARAM_LABELS = {
  maxSyllables: { title: 'Слогов в слове', hint: 'Слово длиннее — ученик споткнётся' },
  maxWords: { title: 'Слов во фразе', hint: 'Фраза длиннее — смысл теряется' },
  maxSteps: { title: 'Действий во фразе', hint: 'Сколько шагов ученик удержит сразу' },
  span: { title: 'Фраз подряд без паузы', hint: 'Дальше внимание уходит' },
  maxNumbers: { title: 'Чисел во фразе', hint: 'Сколько данных ученик удержит сразу' },
  volume: { title: 'Фраз в материале', hint: 'Дальше ученик устаёт' },
};
