"""Olshem Early Warning: сервер.

Отдаёт страницу и проксирует два запроса к ИИ: советы по плану урока (/api/review)
и переписывание материала под пределы анкеты (/api/adapt).
Проверка по правилам профиля идёт в браузере (public/engine.js) и работает без ИИ.

Запуск:  python server.py
Ключ:    переменная окружения ANTHROPIC_API_KEY (в код и в репозиторий не кладётся).
"""

import json
import os
import threading
import time
from collections import defaultdict, deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PUBLIC = (Path(__file__).parent / "public").resolve()
PORT = int(os.environ.get("PORT", "8080"))
MODEL = os.environ.get("OLSHEM_MODEL", "claude-opus-5-5")

MAX_BODY = 40_000  # байт
MAX_TEXT = 6_000  # символов материала
RATE_LIMIT = 20  # запросов к ИИ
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
Не решай задачу за ученика и не добавляй новых фактов. Упрощается язык и подача, а не содержание.

Как оформлять:
- Первая строка: короткий заголовок без точки.
- Одно действие на строку, шаги нумеруй так: «1. ».
- Паузой считается новый абзац, нумерованный шаг или короткий подзаголовок. \
Ставь паузу раньше, чем кончится предел фраз подряд.
- Данные задачи выноси отдельными строками.
- Длинное слово замени коротким. Если термин нужен по программе, оставь его один раз \
и объясни отдельной короткой фразой.
- Пиши на языке исходного материала: русском или казахском.
- Если материал не помещается в предел объёма, оставь главное и последней строкой напиши: \
«Продолжение — во второй части».

Верни только адаптированный материал простым текстом: без пояснений, без разметки и без кавычек вокруг."""

REVIEW_SYSTEM = """Ты методист по инклюзивному образованию в Казахстане. Учитель обычной школы \
прислал свой план урока для ученика с особыми образовательными потребностями. Учитель уже \
адаптировал план сам и хочет знать, что в нём ещё не так.

У тебя есть заключение ПМПК, пределы из анкеты ученика и замечания автоматической программы, которая считает \
длину слов и фраз, число действий, чисел и пауз. Программа видит не всё: она не понимает смысл.

Дай учителю три-пять коротких советов. Каждый совет — отдельной строкой, одна-две фразы. \
Начинай с того, что сильнее всего помешает ученику. Называй конкретное место плана и говори, \
как его исправить. Не повторяй замечания программы дословно: добавь то, чего она не видит \
(порядок заданий, опоры, наглядность, проверку понимания). Если план хороший, скажи это прямо.

Ты не знаешь ребёнка, а учитель знает. Пиши как коллега, который предлагает, а не как проверяющий. \
Опирайся на рекомендации ПМПК, но сам диагнозов не ставь и ученика не оценивай. Пиши на языке плана простым текстом, без разметки."""

_hits = defaultdict(deque)
_hits_lock = threading.Lock()


def ai_enabled():
    return bool(os.environ.get("ANTHROPIC_API_KEY") or os.environ.get("ANTHROPIC_AUTH_TOKEN"))


def allowed(ip):
    now = time.time()
    with _hits_lock:
        q = _hits[ip]
        while q and now - q[0] > RATE_WINDOW:
            q.popleft()
        if len(q) >= RATE_LIMIT:
            return False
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
    return call_model(SYSTEM, build_request(text, params, previous, issues))


def review(text, params, kind, issues, note="", name=""):
    """Советы по плану урока. ИИ видит анкету целиком: имя ученика и заключение ПМПК.

    Это персональные данные ребёнка о здоровье, и они уходят внешнему ИИ-сервису.
    Перед работой с реальными детьми нужно письменное согласие родителей.
    """
    found = "\n".join(f"- {line}" for line in issues) or "- замечаний нет"
    user = (
        f"Имя ученика: {name or 'не указано'}\n"
        f"Заключение и рекомендации ПМПК (записал педагог): {note or 'не указаны'}\n"
        f"Тип трудностей ученика: {kind or 'не указан'}\n"
        f"Пределы из анкеты: слов во фразе до {params['maxWords']}, действий во фразе до {params['maxSteps']}, "
        f"слогов в слове до {params['maxSyllables']}, фраз подряд без паузы до {params['span']}, "
        f"чисел во фразе до {params['maxNumbers']}, фраз всего до {params['volume']}.\n\n"
        f"План урока:\n<plan>\n{text}\n</plan>\n\n"
        f"Замечания программы:\n{found}"
    )
    return call_model(REVIEW_SYSTEM, user)


def call_model(system, user):
    """Один вызов модели. Возвращает (текст, модель, которая ответила)."""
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
        raise ApiProblem(429, "ai_busy", "ИИ-сервис перегружен. Повторите через минуту.")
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
    def __init__(self, status, code, message):
        super().__init__(message)
        self.status, self.code, self.message = status, code, message


class Handler(BaseHTTPRequestHandler):
    server_version = "OlshemEarlyWarning/0.1"

    def log_message(self, fmt, *args):  # в лог идёт только строка запроса, без тел
        print(f"{self.client_ip()} {fmt % args}", flush=True)

    def client_ip(self):
        forwarded = self.headers.get("X-Forwarded-For", "") if self.headers else ""
        return forwarded.split(",")[0].strip() or self.client_address[0]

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
            return self.send_json(200, {"ai": ai_enabled()})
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
        self.end_headers()
        if not head:
            self.wfile.write(data)

    def do_POST(self):
        route = self.path.split("?", 1)[0]
        if route not in ("/api/adapt", "/api/review"):
            return self.send_json(404, {"error": "not_found", "message": "Нет такого адреса."})
        try:
            self.handle_ai(route)
        except ApiProblem as e:
            self.send_json(e.status, {"error": e.code, "message": e.message})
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
            text = str(data["text"]).strip()
            params = clean_params(data["params"])
        except (ValueError, KeyError, TypeError, UnicodeDecodeError):
            raise ApiProblem(400, "bad_input", "Запрос составлен неверно.")
        if not text:
            raise ApiProblem(400, "empty_text", "Вставьте материал.")
        if len(text) > MAX_TEXT:
            raise ApiProblem(413, "long_text", f"Материал длиннее {MAX_TEXT} символов. Разделите его на части.")
        previous = str(data.get("previous") or "").strip()[:MAX_TEXT]
        issues = [str(x)[:300] for x in (data.get("issues") or [])][:12] if previous else []
        if not allowed(self.client_ip()):
            raise ApiProblem(429, "rate", "Слишком много запросов. Подождите несколько минут.")
        if route == "/api/review":
            kind = str(data.get("kind") or "").strip()[:80]
            found = [str(x)[:300] for x in (data.get("issues") or [])][:12]
            note = str(data.get("note") or "").strip()[:1500]
            name = str(data.get("name") or "").strip()[:80]
            result, model = review(text, params, kind, found, note, name)
        else:
            result, model = adapt(text, params, previous, issues)
        self.send_json(200, {"text": result, "model": model})


if __name__ == "__main__":
    print(f"Olshem Early Warning: http://localhost:{PORT}  (ИИ: {'подключён' if ai_enabled() else 'нет ключа'})", flush=True)
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
