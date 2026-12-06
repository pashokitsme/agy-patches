# План: универсальный патчер agy / Antigravity

Статус: черновик v1 (2026-12-06). Документ объединяет результаты RE-исследований и план развития репозитория.

## 1. Видение

Один бинарный патчер для **Windows / Linux / macOS**, который:

- сам определяет платформу и архитектуру (из заголовка бинарника, не из хоста);
- сам находит установленное приложение (или принимает путь через `--target`);
- предлагает выбор: **CLI** (`agy` / `agy.exe`), **GUI** (Antigravity `language_server`) или оба;
- патчит только локальный отказ eligibility, не трогая OAuth, токены, выбор модели и сеть;
- имеет удобный **TUI** для выбора и прогресса;
- делает бэкап, атомарно заменяет файл и (на macOS) переподписывает.

Два главных майлстоуна (плюс опциональный M3 — Linux):

- **M1. Переписать на TypeScript + Bun** — ВЫПОЛНЕНО (см. раздел 2).
- **M2. Патчер для Windows** — следующий (см. раздел 6).

## 2. M1: TypeScript-порт — статус

Commit `ec75260` «Port from Python to TypeScript running on Bun». Состав:

```text
patch.ts       оркестратор: состояние, интерактивный выбор, патч, подпись
cli/patch.ts   патч-модуль agy (CLI)
gui/patch.ts   патч-модуль Antigravity (GUI)
lib/arm64.ts   общие ARM64-декодеры и движок патча
```

Свойства:

- Ноль runtime-зависимостей; рантайм — Bun; dev-only: `typescript`, `@types/bun` (`bunx tsc --noEmit` — чисто).
- Английский CLI UX: `--help/-h`, `--check`, `-y/--yes`, `error:` в stderr, коды выхода `0/1/2/130`, `Aborted.` при Ctrl-C/EOF. Подтверждения принимают `y/yes/д/да`.
- Эквивалентность с Python-версией проверена байт-в-байт на настоящих оригиналах:
  - `Patched 0x2a2af7c: 420c0037 -> 62000014` — одинаковый вывод Python и Bun, `cmp` → identical;
  - неоднозначные файлы (2 совпадения) — одинаковая ошибка и exit 1;
  - идемпотентность: повторный запуск → `patched`, exit 0;
  - end-to-end: пропатченный `agy` 1.5.25 выполняет реальный запрос (`agy -p 'Reply exactly: OK.'` → `OK.`).
- Известный нюанс окружения: auto-updater `agy` может подменить бинарник между запусками (наблюдено 6 дек: 231M → 262M, патч затёрся, статус вернулся к `original`). README это документирует: после обновления — повторить `./patch.ts`.

Оставшийся хвост M1 (по желанию): автоматизировать тесты (`bun test`) вместо ручных проверок — см. раздел 7.

## 3. Результаты RE-исследований

### 3.1. CLI-гейт в `agy` (macOS arm64, 1.5.25)

- Гейт находится в замыкании `backend.(*ServerBackend).handleAuthResult.func1`
  (`server_oauth.go:131`). Имена восстановлены из pclntab (symtab stripped).
- Последовательность (fileoff `0x2f646a0` текущего бинарника):

```text
cbnz x1, error        ; ошибка OAuth — сохраняется
cbz  x0, success
ldrb w2, [x0, #8]     ; инлайненный геттер (*AuthResult).GetHasValidAuth
tbnz w2, #0, success  ; has_valid_auth != 0 → success
                     ; fallthrough → отказ
```

  Патч заменяет `tbnz` на вычисленный `b success`. Предыдущая проверка `cbnz x1`
  сохраняется, поэтому ошибки OAuth не игнорируются.
- `x0` = `*language_server_go_proto.AuthResult`; `byte[8]` = proto-поле 1
  `has_valid_auth` (первое поле после 8-байтного protoimpl-заголовка).
- Путь вызова: `TrySilentAuth` / `StartOAuthProcess` / `StartGCPAuthProcess` /
  ACP-обёртки → `handleAuthResult` → замыкание с гейтом. Строки
  `Account ineligible: %s` (`server_oauth.go:133`) и `Eligibility check failed: %s`
  (`:135`) ссылаются ровно в этот closure — совпадает с runtime-логом.
- **Текст отказа приходит с сервера**: `IneligibilityFromResult` берёт
  `AuthResult.ui_message` (поле 2); локально есть только 4 generic-дефолта
  (`Unable to verify account eligibility.`, `Verification required...`,
  `Your account is blocked due to a Terms of Service violation.`,
  `Unknown error...`) и шаблоны. Полной фразы «not currently available in your
  location» в бинарнике нет (0 совпадений); `ccpa_ineligible_*` — поля другого
  протокола (v1internal onboarding); «This account is not eligible for
  Antigravity.» — только в mockdata. Вывод: сервер решает, мы снимаем локальную
  блокировку.
- Retry-логика: `isTransientEligibilityErr` (`server_oauth.go:370`) —
  429/500/502-504 и grpc 4/8/13/14; при transient-ошибке сессия не блокируется.
- **Стабильность**: тот же `tbnz 0x37000c42` во всех бэкапах (6 ноя, 8 ноя,
  6 дек ×2); функция `handleAuthResult.func1` везде размером 1616 байт.
  Риск — не структура, а смена регистра/полярности компилятором.
- Родственные места (кандидаты, не блокируют сейчас):
  - `authclient.(*PersonalAuthValidator).Validate` (`validator.go:81`, CLI `0x20bccac`):
    `ldrb w3,[x0,#8]; tbz w3,#0 → ret` — паттерн QNIX/dalroot; не на блокирующем
    пути (interface dispatch), один патч гейта выше чинит CLI.
  - `store.(*Manager).CheckPluginsAllowed` (`0x3a8f640`) — структурный двойник с
    `tbz`-полярностью; сейчас корректно игнорируется (decision обязан быть
    `tbnz`/`b`). Если в будущей сборке эволюционирует в `tbnz` — `findExactlyOne`
    увидит 2 кандидата и безопасно abort-нется.
- Нюанс бэкапов: `20261108-170909-*.original` снят с уже пропатченного бинарника
  (два бэкапа с интервалом 1 с; старый тул бэкапил безусловно). Настоящий
  original 8 ноя — соседний `...975735000`.

### 3.2. GUI-гейт в Antigravity `language_server` (macOS, LS 1.5.3, app 2.28.2)

- Наш гейт: `authclient.ValidateAndOnboardAccount` (`validator.go:185/226`),
  fileoff `0x237aa2c`: `b.gt +8; cbnz x0, rejection` → `cbnz` заменён на `b success`.
- Семантика: циклы по `GetAllowedTiers`/`GetIneligibleTiers` ищут `free-tier`;
  если free-tier в ineligible и `GetReasonMessage` непустой → rejection-блок
  `0x10237ab14`. После патча этот блок — единственный без входящих переходов.
  Success-блок `0x10237aac0` пишет `hasValidAuth=1` (`strb w1=1,[x0,#8]`).
- **Второе место (гейт QNIX/dalroot — одно и то же место)**:
  `authclient.(*PersonalAuthValidator).Validate` (`validator.go:79/98`),
  fileoff `0x237a360`:

```text
ldrb w3, [x0, #8]      ; 03 20 40 39  (has_valid_auth)
tbz  w3, #0, +0x68     ; a3 01 00 36  → epilogue, если 0
```

  QNIX и dalroot патчат именно его: replacement `23 00 80 52 03 20 00 39`
  (`mov w3,#1; strb w3,[x0,#8]`). Идентификация: 16-байтная сигнатура dalroot
  `03 20 40 39 a3 01 00 36 e3 13 48 a9 03 10 06 a9` — уникальна (голое
  `03 20 40 39` встречается 81 раз, вторая точка `ldrb w3+tbz w3` — ORM `gorm`,
  не auth).
  На LS 1.5.3 после нашего патча этот гейт **избыточен** (все успешные возвраты
  несут `byte8=1`), но страхует от версий, где отказ манифестирует иначе.
- `x0` = `AuthResult` (proto-дескриптор `0x35e5ed6`): `has_valid_auth(1,bool)`,
  `ui_message(2)`, `ineligible(3,IneligibleInfo)`, `is_gcp_tos(10,bool)`,
  `project_id(11)`, `location(12)`.
- **JS-гейта на macOS нет**: распакованного `app/out/main.js` нет, всё внутри
  `app.asar` (1085 файлов); прогон по asar: `resetIsTierGCPTos` /
  `isGoogleInternal` / `ineligible` — 0 совпадений. Eligibility решается только
  в Go-бинарнике; «JS не изменяется» подтверждено фактически.
- Флаги `is_google_internal` / `disable_unleash` / `use_snapshot_mendelfp`:
  строки есть, бинарник их принимает (xrefs в init-коде `0x1027a2xxx`), но
  `dist/languageServer.js` внутри asar передаёт фиксированный набор — без
  патча asar флаги не добавить. Влияние `is_google_internal` на tier-гейт
  не доказано (гейт читает другой ответ).

### 3.3. Windows: Antigravity 2.38.0 (Scoop, `/Users/pavel.smirnov/Downloads/2.38.0`)

Структура: `Antigravity.exe` (235.2M, Electron 44.9.1), `resources/app.asar`
(6.9M), `resources/app.asar.unpacked/node_modules`, `resources/bin/language_server.exe`
(209.7M). `agy.exe` в дистрибутиве нет (CLI — отдельная установка).

- **Гейт тот же, что в macOS GUI**: `language_server.exe` — x64 Go
  (CL 1035709027), функция `authclient.ValidateAndOnboardAccount`
  (VA `0x143387860`, eo `0x3386860..0x3386ea0`), та же семантика:
  `free-tier ∈ IneligibleTiers ∧ free-tier ∉ AllowedTiers ∧ reason_message ≠ "" → rejection`.
- Точка патча (file `0x338720a`, func+0x3aa):

```text
0x143387c07: 48 85 c0              test rax, rax        ; длина reason_message
0x143387c0a: 0f 85 23 01 00 00     jne  → 0x143387d33   ; единственный вход в rejection
0x143387c10: ...                   merge → success-блок 0x143387d14 (newobject; hasValidAuth=1: c6 40 08 01 @ 0x143387d25)
```

  Патч: `0f 85 23 01 00 00` → `90 90 90 90 90 90` (6×nop) — аналог macOS
  `cbnz → b` (rejection-ветка никогда не берётся).
- Голые 6 байт не уникальны (107 hits) — нужен якорь: уникальная 25-байтная
  сигнатура @ `0x33871e1` (1 hit на файл): `4d 39 da b8 … bb 00 00 00 00 7e 0d`;
  патч-сайт = сигнатура + 0x29.
- Most robust подход: pclntab → функция по имени → сигнатура внутри функции →
  verify цели `jne` → nop. **Полный x86-64 декодер не нужен** (см. 3.4).
- **asar не трогаем**: JS-гейтов нет (0 hits по `dist/` на
  `isGoogleInternal`/`ineligible`/`hasValidAuth`), `dist/main.js` не
  минифицирован (907 строк) — вся логика в LS.
- Подпись: подпись Google LLC ломается после патча — на Windows не критично
  (загрузчик игнорирует сертификат; возможен SmartScreen warning).
- Замена файла: остановить `Antigravity.exe` → temp + rename в `resources/bin/`
  (in-place на работающем `.exe` — sharing violation).
- Обновления: scoop auto-update отключён («Disabled by Scoop» в app-update.yml);
  патч не будет затёрт автоматически, но потеряется при ручном `scoop update`.
- Оговорка: после обхода гейта `OnboardUser`/`getUserStatus` уйдут на сервер —
  если сервер сам считает аккаунт region-blocked, ошибка придёт оттуда
  (так же работает macOS-патч).

### 3.4. Приёмы QNIX и dalroot (Win/Linux) — что перенять

Цели и поиск:

- Windows: `agy.exe` — PATH + `%LOCALAPPDATA%` + Program Files + scoop +
  (QNIX) реестр `Uninstall\...\InstallLocation`; GUI — маркер
  `resources\bin\language_server.exe`; имена
  `language_server_windows_x64.exe` / `_arm64.exe` / `language_server.exe` (dalroot).
- Linux: `/opt`, `/usr/share`, `/usr/lib`, `/usr/local/{share,lib}`,
  `~/.local/share`, `~/.local/bin`, `/usr/local/bin`, `/usr/bin`; dalroot также
  парсит `.desktop` (`Exec=`, `APP_PATH=` в `.sh`-лаунчерах) и `/proc/<pid>/exe`;
  есть обход WSL-дистрибутивов с Windows-стороны.
- AppImage/deb — ни в одном репо (только распакованные каталоги).

Контейнеры и архитектура:

- Поиск только в executable-областях: PE — секции с `IMAGE_SCN_MEM_EXECUTE`
  (`0x20000000`), `(PointerToRawData, +SizeOfRawData)`; ELF — `PT_LOAD` с `PF_X`,
  `(p_offset, p_filesz)`. RVA не используются: поиск по файловым байтам, запись
  по file offset; секции — лишь маска области поиска (защита от ложных срабатываний
  в `.rdata`/`.rodata`).
- Архитектура — из machine-кода заголовка (PE `0x8664`/`0xaa64`, ELF `e_machine`),
  а не из хоста: на Win-on-ARM64 x64-бэкенд работает под эмуляцией и хостовая
  архитектура врёт.
- Уникальность обязательна: >1 совпадение → ошибка (QNIX `SignatureAmbiguous`);
  у dalroot «патчить все вхождения» / «первое вхождение» — слабее.

x64-паттерны (декодировано):

- CLI (QNIX): `48 85 c9 0f 84 .... 80 79 08 00 0f 85 ....` (spill-контекст) →
  fix `48 85 c9 90` @ offset 9. Смысл: `cmp byte [rcx+8],0` (4 байта) заменяется
  на `test rcx,rcx` + `nop` — для ненулевого указателя ZF=0 и `jne` всегда берёт
  eligible-ветку. disp-ы `je/jne rel32` не трогаются → **декодировать адреса не нужно**.
- CLI (dalroot): тот же трюк, регистр `rax`, короче сигнатуры QNIX (без spill-контекста):
  `48 85 c0 0f 84 ?? ?? ?? ?? 80 78 08 00 0f 85 ?? ?? ?? ??` → `48 85 c0 90` @ 9.
- Manager/GUI (оба репо, одно место): `80 78 08 00 74 .` (`cmp byte [rax+8],0; je`) →
  `c6 40 08 01 90 90` (`mov byte [rax+8],1; nop; nop`) — принуждение флага,
  константная замена.
- Различие регистров (rcx/rax, w2/w4) — артефакт билда → сигнатура должна иметь
  wildcard-байт регистра, либо держать варианты; фиксация одного регистра ломается
  при смене регистров компилятором.

Платформенная механика:

- Подпись: переподпись только на macOS (ad-hoc codesign); Windows Authenticode и
  Linux не переподписываются (сломанная PE-подпись молча игнорируется).
- Атомарность: macOS — staged temp + `os.replace`; Windows — tmp в том же
  каталоге → rename цели в `.old` → rename tmp (обход «переименование поверх
  занятого exe»); либо probe `r+b` + winerror 32/33 («закройте приложение»).
  Linux — как macOS (tmp + rename).
- Процессы: dalroot actively `taskkill /F /IM language_server.exe|Antigravity.exe`
  + ожидание до 1.5 с освобождения locks; QNIX — требует закрыть приложение.
- Бэкапы: `.agybak` с проверкой pristine-состояния перед патчем (QNIX) — дешёвая
  страховка от патча обновлённого бина со старым бэкапом; у dalroot бэкап
  создаётся один раз без freshness-проверки (слабее).
- V8-кэш: чистка `CachedData` / `Code Cache/js` / `Partitions` из
  `XDG_CONFIG_HOME` / `APPDATA` / `LOCALAPPDATA` после правки main.js — актуальна
  только если JS-гейт когда-нибудь вернётся (сейчас: macOS 2.28.2 и Win 2.38.0 —
  гейтов в JS нет).

Верификация авторами репо: QNIX — CLI-сигнатуры verified against CLI 1.4.0
(Windows, Linux glibc/musl, macOS; x64 и arm64), Manager 2.19.1, IDE 2.5.5;
CI нет, 85 тестов на синтетических PE/ELF. dalroot — явной матрицы нет; CI
только ubuntu, реальные Windows/Linux-бинарники в CI не подставляются.

Не перенять: фиксацию регистров в сигнатурах; каталоги «имя_файла_на_архитектуру»;
«патчить все вхождения»; бэкапы без проверки свежести; healing скрипт-обёрток.

## 4. Архитектура универсального патчера

### 4.1. Цели

| Цель | macOS | Windows | Linux |
|---|---|---|---|
| CLI | `~/.local/bin/agy` (Mach-O arm64/x64) | `agy.exe` (PE x64/arm64) | `~/.local/bin/agy` и т.п. (ELF x64/arm64) |
| GUI | `Antigravity.app/.../bin/language_server` (Mach-O) | `resources/bin/language_server.exe` (PE) | `resources/bin/language_server` (ELF) |

### 4.2. Модули

```text
lib/container.ts   определение формата (Mach-O/PE/ELF), architecture из заголовка,
                   маска executable-секций/сегментов (область поиска)
lib/arm64.ts       ARM64-декодеры + генерализованный matcher (полярность/регистры)
lib/x64.ts         x86-64: байтовые сигнатуры с wildcard + verify цели перехода
                   (полный декодер не нужен)
lib/pattern.ts     декларативные описания гейтов: якорь, wildcard-байты, replacement,
                   detect original/patched, проверка ветвей
lib/atomic.ts      запись: POSIX tmp+rename; Windows stop-process + tmp+rename / .old
lib/sign.ts        macOS codesign flow; Win/Linux no-op
lib/discover.ts    поиск целей по ОС: macOS — defaults + --target (стандартные
                   пути покрывают обычную установку); Windows/Linux — полный
                   discovery (scoop/PATH/Program Files/реестр, /opt, .desktop)
                   + --target override
lib/tui.ts         TUI: выбор цели, статусы, прогресс, подтверждения
patch.ts           оркестратор: платформа, discovery, выбор, патч, подпись
cli/ gui/          тонкие обёртки над паттернами CLI/GUI (platform-aware)
```

Ключевые принципы (из исследований):

- Архитектура — из заголовка бинарника (machine-код), не из `process.arch`.
- Поиск — в executable-областях; запись — по file offset.
- Уникальность: ровно одно совпадение или ошибка; уже patched распознаётся.
- Семантическая проверка ветвей/целей переходов, а не голых opcode.
- Бэкап с проверкой pristine перед патчем; атомарная замена с учётом platform quirks.

### 4.3. Паттерны (сводная таблица)

| Бинарник | Гейт | Механика патча | Evidence |
|---|---|---|---|
| agy arm64 (Mach-O/ELF) | `handleAuthResult.func1`: `cbnz x1/cbz x0/ldrb w2,[x0,#8]/tbnz w2,#0` | `tbnz → b success` (вычисленный) | server_oauth.go:131; tbnz 0x37000c42 стабилен во всех сборках |
| agy x64 (PE/ELF) | ZF-трюк: `cmp byte [reg+8],0` перед `jne` | `cmp → test reg,reg` + `nop` (wildcard регистра) | QNIX manager.py:614-621; dalroot cli.go:14-25 |
| language_server arm64 | `ValidateAndOnboardAccount`: `b.gt/cbnz` | `cbnz → b success` | validator.go:185/226; 0x237aa2c |
| language_server arm64 (2-е место) | `PersonalAuthValidator.Validate`: `ldrb w3,[x0,#8]/tbz` | `mov w3,#1; strb w3,[x0,#8]` | validator.go:79/98; 0x237a360; 16-байт сигнатура dalroot |
| language_server x64 (Win) | `ValidateAndOnboardAccount`: `jne → rejection` | `jne rel32 → 6×nop` по якорной сигнатуре | 0x338720a; якорь 25 байт @ 0x33871e1; pclntab → имя функции |
| language_server x64 (Win, 2-е место) | `Validate` есть, но доп. гейта нет: только читает `hasValidAuth` и пробрасывает результат | не патчим 2-е место на Windows | win/report.md:42 |
| JS (main.js/asar) | гейт отсутствует в 2.28.2 и 2.38.0 | не патчить; чистка V8-кэша только если JS-гейт вернётся | 0 hits по asar/dist |

### 4.4. TUI

Требования: выбор CLI/GUI/оба, отображение состояний (original/patched/not found/
unsupported), прогресс патча, подтверждения (завершить приложение, подписать,
запустить), ошибки — без сырых stack trace.

Варианты реализации (решить при M2):

- **Без зависимостей**: raw ANSI/escape-последовательности + readlines stdin —
  минимум footprint, полный контроль; риск — ручная обработка терминалов.
- **@clack/prompts**: лёгкая, популярная, готовые prompts/spinners; +1 зависимость.
- **Ink (React)**: мощно, но тяжелее и больше зависимостей.

Рекомендация: начать с raw-ANSI TUI (ноль зависимостей, в духе репозитория),
при росте сложности — перейти на @clack/prompts. TUI должен деградировать в
текущий line-prompt UX при не-TTY stdin (pipe/CI) и поддерживать `--check`/`-y`
без TUI.

## 5. Платформенные особенности

| | macOS | Windows | Linux |
|---|---|---|---|
| Подпись | ad-hoc codesign + verify (обязательно) | не нужна (SmartScreen warning возможен) | не нужна |
| Атомарная замена | tmp + rename (vnode signature cache) | stop process → tmp + rename; in-place на running .exe = sharing violation | tmp + rename |
| Остановка приложения | osascript quit + wait | taskkill /F /IM + wait locks | kill + wait (опц.) |
| Автообновление затирает патч | да (agy auto-updater + app updates) | да (скуп/ручные updates; auto-update отключён scoop'ом) | да |
| Архитектура хоста vs бинарника | обычно совпадает | Win-on-ARM64: x64 под эмуляцией — ориентироваться на заголовок | обычно совпадает |

## 6. Майлстоун M2: патчер для Windows

Работы:

1. `lib/container.ts`: парсинг PE (machine, секции с MEM_EXECUTE, file offsets);
   Mach-O/ELF — переиспользовать/обобщить существующую логику.
2. `lib/x64.ts`: matcher байтовых сигнатур с wildcard + verify цели `jne`
   (полный декодер не нужен); опционально pclntab → имя функции → сигнатура внутри.
3. Паттерн GUI x64: якорная 25-байтная сигнатура @ func+0x381 → патч-сайт +0x29 →
   `0f 85 rel32 → 90×6`; detect patched (6×nop) и original.
4. Паттерн CLI x64 (agy.exe): ZF-трюк `cmp byte [reg+8],0 → test reg,reg + nop`
   с wildcard регистра; verify `jne`.
5. `lib/atomic.ts`: Windows-ветка (stop `Antigravity.exe`, temp+rename, lock probe).
6. `lib/discover.ts`: Windows-пути (scoop, `%LOCALAPPDATA%`, Program Files,
   реестр — опционально) + `--target`.
7. `lib/sign.ts`: no-op для Windows.
8. Оркестратор: определение Windows, выбор CLI/GUI, TUI/line-UX.
9. Тесты: синтетические PE-фикстуры (original/patched/ambiguous/107-hit bare
   sequence), парсер секций, реальный `language_server.exe` 2.38.0 (state-detection
   на macOS без запуска).
10. README/PLAN: раздел Windows (без подписи, scoop caveats, SmartScreen).

Критерий готовности: `./patch.ts` на Windows находит и патчит
`resources/bin/language_server.exe` (и отдельно `agy.exe` при установке),
повторный запуск идемпотентен, `--check` отражает состояние, антипаттерны
(неуникальность) дают понятную ошибку.

## 7. Тесты и верификация

- `bun test` (встроенный раннер, ноль зависимостей):
  - юнит-тесты декодеров/сигнатур на синтетических байтах;
  - контейнер-парсеры на минимальных PE/ELF/Mach-O фикстурах;
  - эквивалентность с Python-референсом (из git `f289a7e`) на реальных оригиналах;
  - state-detection на реальных бинарниках (копии в temp).
- End-to-end: macOS — пропатченный `agy` выполняет реальный запрос;
  Windows/Linux — на стороне пользователя (исполнение).
- Ручная проверка после каждого изменения: `bunx tsc --noEmit` + `./patch.ts --check`.

## 8. Риски и открытые вопросы

- Смена регистров/полярности компилятором в новых сборках → генерализованный
  matcher (wildcard регистров, tbz-полярность) + безопасный abort при
  неоднозначности. Двойник `CheckPluginsAllowed` — следить.
- Серверный region-block: после обхода локального гейта ошибка может прийти
  с сервера (`ui_message`) — это ожидаемо и не чинится бинарным патчем.
- Windows-сборки могут различаться между версиями (якорные сигнатуры) —
  закладывать несколько вариантов + graceful fail.
- `agy.exe` на Windows: в дистрибутиве Antigravity отсутствует — отдельный
  discovery (scoop/PATH/реестр).
- TUI в не-TTY окружениях (CI, pipe) — деградация в line-UX.
- Scoop/ручные обновления затирают патч — документировать повторный запуск.

## 9. Порядок работ

1. M1 (TS-порт) — готов; по желанию: перевести ручные проверки в `bun test`.
2. M2 (Windows) — пункты 1-10 раздела 6; начать с `lib/container.ts` + `lib/x64.ts`
   и паттерна GUI x64 (гейт подтверждён в 2.38.0), затем CLI x64 и discovery.
3. M3 (Linux) — обобщить x64/arm64 паттерны на ELF-контейнер, discovery Linux,
   atomic без Windows-quirks. (Отдельный майлстоун по желанию пользователя.)
4. TUI — поверх оркестратора; line-UX остаётся fallback.
5. Документация — README по каждой платформе; PLAN.md актуализировать.