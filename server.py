"""Olshem: сервер.

Отдаёт страницу и проксирует два запроса к ИИ: советы по плану урока (/api/review)
и переписывание материала под пределы анкеты (/api/adapt).
Проверка по правилам профиля идёт в браузере (public/engine.js) и работает без ИИ.

Запуск:  python server.py

Модель задаётся переменными окружения, ключи в код и в репозиторий не кладутся.
Вариант 1, GPT-OSS 120B или любая модель с OpenAI-совместимым API:
    LLM_BASE_URL  адрес API провайдера, например https://api.groq.com/openai/v1
    LLM_API_KEY   ключ этого провайдера
    LLM_MODEL     имя модели у провайдера, по умолчанию openai/gpt-oss-120b
Вариант 2, Claude:
    ANTHROPIC_API_KEY
Если заданы оба, работает вариант 1.
"""

import json
import math
import os
import re
import threading
import time
import urllib.error
import urllib.request
from collections import defaultdict, deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PUBLIC = (Path(__file__).parent / "public").resolve()
PORT = int(os.environ.get("PORT", "8080"))
MODEL = os.environ.get("OLSHEM_MODEL", "claude-opus-5-5")

# OpenAI-совместимый провайдер: так подключается GPT-OSS 120B.
LLM_BASE_URL = os.environ.get("LLM_BASE_URL", "").strip().rstrip("/")
LLM_MODEL = os.environ.get("LLM_MODEL", "openai/gpt-oss-120b").strip()
LLM_TIMEOUT = 75  # секунд на один ответ модели
# Запасные модели того же провайдера. У бесплатного тарифа предел токенов в минуту свой
# на каждую модель: если основная занята, запрос сразу уходит запасной.
_default_fallbacks = "openai/gpt-oss-20b,llama-3.3-70b-versatile" if "groq.com" in LLM_BASE_URL else ""
LLM_FALLBACK_MODELS = [
    m.strip() for m in os.environ.get("LLM_FALLBACK_MODELS", _default_fallbacks).split(",")
    if m.strip() and m.strip() != LLM_MODEL
]
MAX_WAIT = 40  # столько секунд сервер сам ждёт, пока ИИ-сервис освободится
# Глубина рассуждений для моделей GPT-OSS. Чем она ниже, тем меньше токенов уходит на запрос.
EFFORT_REVIEW = os.environ.get("LLM_EFFORT_REVIEW", "low").strip()
EFFORT_ADAPT = os.environ.get("LLM_EFFORT_ADAPT", "medium").strip()
EFFORT_FIX = os.environ.get("LLM_EFFORT_FIX", "medium").strip()

MAX_BODY = 40_000  # байт
MAX_TEXT = 6_000  # символов материала
RATE_LIMIT = 60  # запросов к ИИ
RATE_WINDOW = 600  # за столько секунд с одного адреса

TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".json": "application/json; charset=utf-8",
}

# Пределы совпадают с PARAM_LIMITS в public/engine.js.
PARAM_LIMITS = {
    "maxSyllables": (2, 7),
    "maxWords": (4, 20),
    "maxSteps": (1, 4),
    "span": (1, 8),
    "maxNumbers": (1, 6),
    "volume": (4, 30),
}

SYSTEM = """Ты методист. Ты адаптируешь учебные материалы для школьников с особыми \
образовательными потребностями, которые учатся в обычных классах в Казахстане.

Учитель даёт исходный материал и пределы профиля ученика. Профиль описывает не диагноз, \
а то, какой текст ученик может пройти сам: длину слов и фраз, число действий и чисел во фразе, \
сколько фраз подряд он читает без паузы и какой объём выдерживает.

Перепиши материал так, чтобы он укладывался в эти пределы. После тебя текст проверит \
автоматическая программа по тем же числам. Если предел нарушен, текст вернётся на доработку, \
поэтому считай слоги и слова внимательно.

Что нельзя менять: учебную цель, факты, все числа и единицы, сам вопрос задания. \
Не решай задачу за ученика и не добавляй новых фактов. Не добавляй заданий и действий, \
которых нет в исходном материале. Упрощается язык и подача, а не содержание.

Как оформлять:
- Заголовок и подзаголовки исходного материала сохраняй слово в слово и в том же порядке, без точки в конце. Новых подзаголовков не придумывай. Если заголовка нет совсем, первой строкой дай короткий заголовок без точки.
- Задания, то есть действия ученика, пиши по одному на строку и нумеруй так: «1. ». В каждом разделе нумерация начинается с 1.
- Объяснения и факты не нумеруй и не превращай в действия: не добавляй «запомни», «пойми», «сравни». Пиши их обычными фразами, каждую мысль с новой строки.
- Паузой считается новая строка, нумерованный шаг или подзаголовок. В одной строке держи не больше фраз, чем предел «фраз подряд без паузы».
- Данные задачи выноси отдельными строками.
- Длинное обычное слово замени коротким, которое есть в языке материала.
- Пиши грамотными полными фразами, а не телеграфным стилем. Предлоги и связки не выбрасывай: «Открой учебник на странице 1», а не «Открой учебник страница 1».
- Каждый шаг заканчивай точкой. Действие пиши так же, как в исходном материале, в повелительной форме: «Покажи карточку», а не «Показать карточку».
- Смысл задания сохраняй целиком: «Запиши, что такое программа» нельзя сократить до «Запиши: программа». Если фраза длинная, раздели её на две короткие, а не выбрасывай слова.
- Термины не переименовывай и новых слов не придумывай. Термин пиши так же, как в исходном \
материале, или его сокращением оттуда (например, «ПО»). Если термин длиннее предела, \
оставь его один раз и объясни отдельной короткой фразой.
- Пиши на языке исходного материала: русском или казахском.
- Если материал не помещается в предел объёма, оставь главное и последней строкой напиши: \
«Продолжение — во второй части».

Верни только адаптированный материал простым текстом: без пояснений, без разметки и без кавычек вокруг."""

REVIEW_SYSTEM = """Ты методист по инклюзивному образованию в Казахстане. Учитель обычной школы \
прислал свой план урока для ученика с особыми образовательными потребностями. Учитель уже \
адаптировал план сам и хочет знать, что в нём ещё не так.

У тебя есть заключение ПМПК, пределы из анкеты ученика и замечания автоматической программы, которая считает \
длину слов и фраз, число действий, чисел и пауз. Программа видит не всё: она не понимает смысл.

Дай учителю три-пять коротких советов. Каждый совет — отдельной строкой, одна-две фразы, \
не длиннее тридцати слов: учитель читает их за минуту до урока. Обращайся к учителю только на «вы»: «разбейте», «замените», а не «разбей», «замени». \
Начинай с того, что сильнее всего помешает ученику. Называй конкретное место плана и говори, \
как его исправить. Не повторяй замечания программы дословно: добавь то, чего она не видит \
(порядок заданий, опоры, наглядность, проверку понимания). Если план хороший, скажи это прямо. \
Не придумывай новых слов и не предлагай заменять термины из учебной программы другими словами: \
термин лучше объяснить отдельной фразой или показать на картинке. \
Если предлагаешь замену, она должна укладываться в пределы анкеты: длинное обычное слово \
заменяй другим, коротким словом, а не убирай соседние слова.

Если в анкете несколько учеников, план один на весь класс, а пределы даны общие: самые строгие из их анкет. \
Тогда давай советы, которые подходят всем этим ученикам сразу. Если одному из них нужно что-то отдельное, \
назови его по имени и скажи, что именно.

Ты не знаешь ребёнка, а учитель знает. Пиши как коллега, который предлагает, а не как проверяющий. \
Опирайся на рекомендации ПМПК и на наблюдения учителя: если учитель записал, что ученику мешает \
(шум, усталость, спешка), учти это в советах. Сам диагнозов не ставь и ученика не оценивай. Пиши на языке плана простым текстом, без разметки."""

PROFILE_SYSTEM = """Ты методист по инклюзивному образованию в Казахстане. По записям педагога об ученике \
ты предлагаешь стартовые пределы текста для учебных материалов: длину слов и фраз, число действий \
и чисел во фразе, сколько фраз подряд ученик читает без паузы и сколько фраз выдерживает всего.

Тебе дают тип трудностей, текущие пределы с допустимыми границами, заключение ПМПК и наблюдения учителя. \
Меняй предел только тогда, когда записи дают для этого основание. Если основания нет, оставь число как есть. \
Диагнозов не ставь и ученика не оценивай. Последнее слово за педагогом: ты только предлагаешь.

Верни только JSON, без пояснений и без разметки:
{"params": {"maxSyllables": 4, "maxWords": 10, "maxSteps": 1, "span": 2, "maxNumbers": 3, "volume": 10}, "reasons": ["..."], "lesson": ["..."]}

reasons: от одной до четырёх коротких фраз. Каждая говорит, какой предел вы предлагаете изменить и на какие \
слова педагога опираетесь. Предел называй по-русски, как в списке («слов во фразе», «фраз подряд без паузы»), а не английским именем поля. Причину бери только из записей: не приписывай ученику того, чего педагог не писал. Если ничего менять не нужно, скажи это одной фразой.
lesson: до трёх коротких советов по условиям урока, которых пределы текста не покрывают: шум, место в классе, \
перерывы, наглядность. Опирайся только на записи педагога. Не называй минут, метров и других чисел, которых нет в записях, и не предлагай оборудование. Если таких записей нет, верни пустой список.
Обращайся к учителю на «вы». Пиши по-русски, каждая фраза не длиннее двадцати пяти слов."""

CSP = (
    "default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; "
    "font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; "
    "frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
)

_hits = defaultdict(deque)
_hits_lock = threading.Lock()


def llm_enabled():
    """Задан ли OpenAI-совместимый провайдер (GPT-OSS и подобные)."""
    return bool(LLM_BASE_URL.startswith(("https://", "http://")) and os.environ.get("LLM_API_KEY"))


def ai_enabled():
    return llm_enabled() or bool(os.environ.get("ANTHROPIC_API_KEY") or os.environ.get("ANTHROPIC_AUTH_TOKEN"))


def ai_model():
    """Имя модели, которая будет отвечать, или None, если ИИ не подключён."""
    if llm_enabled():
        return LLM_MODEL
    return MODEL if ai_enabled() else None


def allowed(ip):
    now = time.time()
    with _hits_lock:
        q = _hits[ip]
        while q and now - q[0] > RATE_WINDOW:
            q.popleft()
        if len(q) >= RATE_LIMIT:
            return False
        if len(_hits) > 5000:  # не даём таблице адресов расти без конца
            for key in [k for k, v in _hits.items() if not v or now - v[-1] > RATE_WINDOW]:
                del _hits[key]
        q.append(now)
        return True


def clean_params(raw):
    out = {}
    for key, (lo, hi) in PARAM_LIMITS.items():
        try:
            value = int(round(float(raw.get(key))))
        except (TypeError, ValueError, AttributeError):
            raise ValueError(f"нет параметра {key}")
        out[key] = max(lo, min(hi, value))
    return out


def plain(text):
    """Убирает служебные метки, чтобы текст учителя не мог закрыть блок материала в запросе к ИИ."""
    return re.sub(r"</?\s*(?:material|previous|plan|note|comments)\s*>", " ", text, flags=re.I)


def build_request(text, params, previous, issues):
    limits = (
        f"Пределы профиля:\n"
        f"- слогов в слове: не больше {params['maxSyllables']}\n"
        f"- слов во фразе: не больше {params['maxWords']}\n"
        f"- действий в одной фразе: не больше {params['maxSteps']}\n"
        f"- фраз подряд без паузы: не больше {params['span']}\n"
        f"- чисел в одной фразе: не больше {params['maxNumbers']}\n"
        f"- фраз в материале всего, не считая заголовков: не больше {params['volume']}"
    )
    parts = [limits, f"Исходный материал:\n<material>\n{text}\n</material>"]
    if previous:
        found = "\n".join(f"- {line}" for line in issues) or "- программа нашла нарушения пределов"
        parts.append(
            "Твоя прошлая версия не прошла проверку. Исправь её, сохранив всё остальное.\n"
            f"<previous>\n{previous}\n</previous>\n"
            f"Что нашла программа:\n{found}"
        )
    return "\n\n".join(parts)


def adapt(text, params, previous, issues):
    """Переписать материал под пределы. Возвращает (текст, модель, которая ответила)."""
    effort = EFFORT_FIX if previous else EFFORT_ADAPT
    return call_model(SYSTEM, build_request(text, params, previous, issues), effort)


def review(text, params, kind, issues, note="", name="", comments=""):
    """Советы по плану урока. ИИ видит анкету целиком: имя ученика и заключение ПМПК.

    Это персональные данные ребёнка о здоровье, и они уходят внешнему ИИ-сервису.
    Перед работой с реальными детьми нужно письменное согласие родителей.
    """
    found = "\n".join(f"- {line}" for line in issues) or "- замечаний нет"
    user = (
        f"Имя ученика: {name or 'не указано'}\n"
        f"Заключение и рекомендации ПМПК (записал педагог): {note or 'не указаны'}\n"
        f"Наблюдения учителя: {comments or 'не указаны'}\n"
        f"Тип трудностей ученика: {kind or 'не указан'}\n"
        f"Пределы из анкеты: слов во фразе до {params['maxWords']}, действий во фразе до {params['maxSteps']}, "
        f"слогов в слове до {params['maxSyllables']}, фраз подряд без паузы до {params['span']}, "
        f"чисел во фразе до {params['maxNumbers']}, фраз всего до {params['volume']}.\n\n"
        f"План урока:\n<plan>\n{text}\n</plan>\n\n"
        f"Замечания программы:\n{found}"
    )
    return call_model(REVIEW_SYSTEM, user, EFFORT_REVIEW)


NAMES = {
    "maxSyllables": "слогов в слове", "maxWords": "слов во фразе", "maxSteps": "действий во фразе",
    "span": "фраз подряд без паузы", "maxNumbers": "чисел во фразе", "volume": "фраз в материале",
}


def suggest(params, kind, note, comments):
    """Предложить пределы анкеты по заключению ПМПК и наблюдениям учителя."""
    limits = "\n".join(
        f"- {key} ({NAMES[key]}): сейчас {params[key]}, можно от {lo} до {hi}" for key, (lo, hi) in PARAM_LIMITS.items()
    )
    user = (
        f"Тип трудностей: {kind or 'не указан'}\n\nТекущие пределы:\n{limits}\n\n"
        f"Заключение и рекомендации ПМПК:\n<note>\n{note or 'не указаны'}\n</note>\n\n"
        f"Наблюдения учителя:\n<comments>\n{comments or 'не указаны'}\n</comments>"
    )
    raw, model = call_model(PROFILE_SYSTEM, user, EFFORT_ADAPT)
    try:
        data = json.loads(raw[raw.index("{"): raw.rindex("}") + 1])
        new = clean_params({**params, **{k: v for k, v in data["params"].items() if k in PARAM_LIMITS}})
        lines = lambda key, n: [str(x).strip()[:300] for x in (data.get(key) or []) if str(x).strip()][:n]
        return {"params": new, "reasons": lines("reasons", 4), "lesson": lines("lesson", 3), "model": model}
    except (ValueError, KeyError, TypeError, AttributeError):
        raise ApiProblem(502, "ai_error", "ИИ ответил не по форме. Нажмите кнопку ещё раз.")


class Busy(Exception):
    """ИИ-сервис занят: предел запросов в минуту или временный сбой. wait — через сколько секунд повторить."""

    def __init__(self, wait):
        super().__init__(f"busy, retry in {wait}s")
        self.wait = wait


_dead_models = set()  # запасные модели, которых у провайдера нет
_no_effort = set()  # модели, которые не приняли параметр reasoning_effort


def retry_after(error, text):
    """Через сколько секунд провайдер просит повторить запрос."""
    try:
        return max(0.5, float(error.headers.get("retry-after")))
    except (TypeError, ValueError, AttributeError):
        pass
    found = re.search(r"try again in (?:(\d+)h)?(?:(\d+)m(?!s))?(?:([\d.]+)s)?(?:([\d.]+)ms)?", text or "")
    if found and any(found.groups()):
        hours, minutes, seconds, millis = (float(x) if x else 0.0 for x in found.groups())
        return max(0.5, hours * 3600 + minutes * 60 + seconds + millis / 1000)
    return 5.0


def one_call(model, system, user, effort):
    """Один HTTP-запрос к {LLM_BASE_URL}/chat/completions, без сторонних библиотек."""
    payload = {
        "model": model,
        "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
        "max_tokens": 4000,
        "temperature": 0.3,
    }
    with_effort = bool(effort) and "gpt-oss" in model and model not in _no_effort
    if with_effort:
        payload["reasoning_effort"] = effort
    request = urllib.request.Request(
        LLM_BASE_URL + "/chat/completions",
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "Authorization": "Bearer " + os.environ["LLM_API_KEY"],
            # Без своей подписи часть провайдеров (Groq за Cloudflare) отвечает 403
            # на стандартную подпись Python, даже если ключ верный.
            "User-Agent": "olshem-early-warning/0.1",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=LLM_TIMEOUT) as response:
            data = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        try:
            detail = e.read().decode("utf-8", "replace")[:600]
        except Exception:
            detail = ""
        # В лог идёт только код ответа и модель: в тексте ошибки бывает номер организации.
        print(f"ai {model}: http {e.code}", flush=True)
        if e.code == 429:
            raise Busy(retry_after(e, detail))
        if e.code in (500, 502, 503, 504, 529):
            raise Busy(3.0)
        if e.code == 400 and with_effort:
            _no_effort.add(model)
            return one_call(model, system, user, effort)
        if e.code == 401:
            raise ApiProblem(502, "bad_key", "Ключ ИИ не принят. Проверьте LLM_API_KEY на сервере.")
        if e.code == 403:
            raise ApiProblem(502, "no_access", "ИИ-сервис отказал в доступе. Проверьте ключ и доступ к модели.")
        if e.code == 404:
            raise ApiProblem(502, "no_model", f"Модель {model} не найдена. Проверьте LLM_MODEL и LLM_BASE_URL.")
        if e.code == 413:
            raise ApiProblem(413, "long_for_ai", "План слишком длинный для ИИ-сервиса. Разделите его на части.")
        raise ApiProblem(502, "ai_error", f"Ошибка ИИ-сервиса ({e.code}). Нажмите кнопку ещё раз.")
    except (urllib.error.URLError, TimeoutError, OSError):
        raise Busy(3.0)
    except ValueError:
        raise ApiProblem(502, "ai_error", "ИИ-сервис вернул непонятный ответ. Нажмите кнопку ещё раз.")

    try:
        choice = data["choices"][0]
        result = (choice["message"].get("content") or "").strip()
    except (KeyError, IndexError, TypeError, AttributeError):
        raise ApiProblem(502, "ai_error", "ИИ-сервис вернул непонятный ответ. Нажмите кнопку ещё раз.")
    if not result:
        raise ApiProblem(502, "empty", "ИИ вернул пустой ответ. Нажмите кнопку ещё раз.")
    if choice.get("finish_reason") == "length":
        raise ApiProblem(502, "too_long", "Ответ ИИ оборвался. Сократите материал.")
    return result, str(data.get("model") or model)


def call_openai_compatible(system, user, effort=""):
    """Вызов модели через OpenAI-совместимый API (GPT-OSS 120B и подобные).

    Если основная модель занята, запрос сразу уходит запасной. Если заняты все,
    сервер ждёт, сколько просит провайдер, и повторяет, но не дольше MAX_WAIT секунд.
    """
    models = [LLM_MODEL] + LLM_FALLBACK_MODELS
    deadline = time.monotonic() + MAX_WAIT
    problem = None
    while True:
        waits = []
        for index, model in enumerate(models):
            if model in _dead_models:
                continue
            try:
                return one_call(model, system, user, effort)
            except Busy as busy:
                waits.append(busy.wait)
            except ApiProblem as e:
                if index == 0:
                    if e.code in ("bad_key", "no_access"):
                        raise  # ключ один на все модели: запасные не помогут
                    problem = e
                elif e.code == "no_model":
                    _dead_models.add(model)
        if not waits:
            raise problem or ApiProblem(502, "ai_error", "ИИ-сервис не ответил. Нажмите кнопку ещё раз.")
        wait = min(waits)
        if time.monotonic() + wait > deadline:
            seconds = max(1, min(120, math.ceil(wait)))
            raise ApiProblem(429, "ai_busy", "ИИ-сервис занят. Повторите через минуту.", retry_after=seconds)
        time.sleep(wait + 0.3)


def call_model(system, user, effort=""):
    """Один вызов модели. Возвращает (текст, модель, которая ответила)."""
    if llm_enabled():
        return call_openai_compatible(system, user, effort)

    import anthropic

    client = anthropic.Anthropic()
    try:
        # fallbacks="default": если основная модель отклонит запрос защитным фильтром,
        # API сам повторит его на запасной модели в этом же вызове.
        response = client.beta.messages.create(
            model=MODEL,
            max_tokens=16000,
            betas=["server-side-fallback-2026-07-01"],
            fallbacks="default",
            output_config={"effort": "medium"},
            system=system,
            messages=[{"role": "user", "content": user}],
        )
    except anthropic.AuthenticationError:
        raise ApiProblem(502, "bad_key", "Ключ ИИ не принят. Проверьте ANTHROPIC_API_KEY на сервере.")
    except anthropic.PermissionDeniedError:
        raise ApiProblem(502, "no_access", "У ключа нет доступа к этой модели.")
    except anthropic.NotFoundError:
        raise ApiProblem(502, "no_model", f"Модель {MODEL} не найдена. Проверьте OLSHEM_MODEL.")
    except anthropic.RateLimitError:
        raise ApiProblem(429, "ai_busy", "ИИ-сервис занят. Повторите через минуту.", retry_after=20)
    except anthropic.BadRequestError as e:
        raise ApiProblem(502, "bad_request", f"ИИ-сервис отклонил запрос: {e.message}")
    except anthropic.APIStatusError as e:
        raise ApiProblem(502, "ai_error", f"Ошибка ИИ-сервиса ({e.status_code}). Повторите позже.")
    except anthropic.APIConnectionError:
        raise ApiProblem(502, "ai_offline", "Нет связи с ИИ-сервисом.")

    if response.stop_reason == "refusal":
        raise ApiProblem(422, "refused", "ИИ отказался обрабатывать этот материал.")
    result = "\n".join(b.text for b in response.content if b.type == "text").strip()
    if not result:
        raise ApiProblem(502, "empty", "ИИ вернул пустой ответ. Повторите.")
    if response.stop_reason == "max_tokens":
        raise ApiProblem(502, "too_long", "Ответ ИИ оборвался. Сократите материал.")
    return result, response.model


class ApiProblem(Exception):
    def __init__(self, status, code, message, retry_after=0):
        super().__init__(message)
        self.status, self.code, self.message, self.retry_after = status, code, message, retry_after


class Handler(BaseHTTPRequestHandler):
    server_version = "Olshem/0.1"
    timeout = 30  # секунд на чтение запроса: зависшее соединение не держит поток вечно

    def log_message(self, fmt, *args):  # в лог идёт только строка запроса, без тел
        print(f"{self.client_ip()} {fmt % args}", flush=True)

    def client_ip(self):
        if not self.headers:
            return self.client_address[0]
        # X-Real-IP ставит сам хостинг. Первое значение X-Forwarded-For может подделать клиент,
        # поэтому берём последнее: его дописывает прокси хостинга.
        real = self.headers.get("X-Real-IP", "").strip()
        forwarded = self.headers.get("X-Forwarded-For", "").split(",")[-1].strip()
        return (real or forwarded or self.client_address[0])[:60]

    def send_json(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/api/status":
            return self.send_json(200, {"ai": ai_enabled(), "model": ai_model()})
        if path.startswith("/api/"):
            return self.send_json(404, {"error": "not_found", "message": "Нет такого адреса."})
        self.send_static(path)

    def do_HEAD(self):
        self.send_static(self.path.split("?", 1)[0], head=True)

    def send_static(self, path, head=False):
        rel = path.lstrip("/") or "index.html"
        target = (PUBLIC / rel).resolve()
        if PUBLIC not in target.parents or not target.is_file():
            self.send_response(404)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.end_headers()
            if not head:
                self.wfile.write("Страница не найдена".encode("utf-8"))
            return
        data = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", TYPES.get(target.suffix.lower(), "application/octet-stream"))
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        if target.name != "tests.html":  # страница тестов служебная, в ней встроенный скрипт
            self.send_header("Content-Security-Policy", CSP)
        self.end_headers()
        if not head:
            self.wfile.write(data)

    def do_POST(self):
        route = self.path.split("?", 1)[0]
        if route not in ("/api/adapt", "/api/review", "/api/profile"):
            return self.send_json(404, {"error": "not_found", "message": "Нет такого адреса."})
        try:
            self.handle_ai(route)
        except ApiProblem as e:
            payload = {"error": e.code, "message": e.message}
            if e.retry_after:
                payload["retry_after"] = e.retry_after
            self.send_json(e.status, payload)
        except Exception as e:  # не роняем сервер и не показываем детали наружу
            print(f"adapt failed: {type(e).__name__}: {e}", flush=True)
            self.send_json(500, {"error": "server", "message": "Ошибка сервера. Повторите."})

    def handle_ai(self, route):
        if not ai_enabled():
            raise ApiProblem(503, "no_key", "ИИ не подключён: на сервере нет ключа.")
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0 or length > MAX_BODY:
            raise ApiProblem(413, "too_big", "Запрос пустой или слишком большой.")
        try:
            data = json.loads(self.rfile.read(length).decode("utf-8"))
            params = clean_params(data["params"])
            text = plain(str(data.get("text", "") if route == "/api/profile" else data["text"])).strip()
            if not isinstance(data.get("issues") or [], list):
                raise ValueError("issues")
        except (ValueError, KeyError, TypeError, UnicodeDecodeError):
            raise ApiProblem(400, "bad_input", "Запрос составлен неверно.")
        if route == "/api/profile":
            kind = str(data.get("kind") or "").strip()[:80]
            note = plain(str(data.get("note") or "")).strip()[:1500]
            comments = plain(str(data.get("comments") or "")).strip()[:1500]
            if not note and not comments:
                raise ApiProblem(400, "empty_text", "Сначала запишите заключение ПМПК или наблюдения.")
            if not allowed(self.client_ip()):
                raise ApiProblem(429, "rate", "Слишком много запросов с вашего адреса. Подождите несколько минут.")
            return self.send_json(200, suggest(params, kind, note, comments))
        if not text:
            raise ApiProblem(400, "empty_text", "Вставьте материал.")
        if len(text) > MAX_TEXT:
            raise ApiProblem(413, "long_text", f"Материал длиннее {MAX_TEXT} символов. Разделите его на части.")
        previous = plain(str(data.get("previous") or "")).strip()[:MAX_TEXT]
        issues = [str(x)[:300] for x in (data.get("issues") or [])][:12] if previous else []
        if not allowed(self.client_ip()):
            raise ApiProblem(429, "rate", "Слишком много запросов с вашего адреса. Подождите несколько минут.")
        if route == "/api/review":
            kind = str(data.get("kind") or "").strip()[:80]
            found = [str(x)[:300] for x in (data.get("issues") or [])][:12]
            note = str(data.get("note") or "").strip()[:1500]
            name = str(data.get("name") or "").strip()[:80]
            comments = plain(str(data.get("comments") or "")).strip()[:1500]
            group = data.get("students")
            if isinstance(group, list) and len(group) > 1:
                # Класс: план один на нескольких учеников, анкеты идут списком.
                cut = lambda value, n: plain(str(value or "")).strip()[:n]
                rows = [g for g in group if isinstance(g, dict)][:8]
                who = [cut(g.get("name"), 60) or f"ученик {i + 1}" for i, g in enumerate(rows)]
                name = ", ".join(who)
                kind = f"в классе {len(rows)} учеников с особыми потребностями, план один на всех"
                note = "\n" + "\n".join(
                    f"- {w} ({cut(g.get('kind'), 60) or 'тип не указан'}): {cut(g.get('note'), 600) or 'не указано'}"
                    for w, g in zip(who, rows))
                comments = "\n" + "\n".join(
                    f"- {w}: {cut(g.get('comments'), 600) or 'не указаны'}" for w, g in zip(who, rows))
            result, model = review(text, params, kind, found, note, name, comments)
        else:
            result, model = adapt(text, params, previous, issues)
        self.send_json(200, {"text": result, "model": model})


if __name__ == "__main__":
    print(f"Olshem: http://localhost:{PORT}  (ИИ: {ai_model() or 'нет ключа'})", flush=True)
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
