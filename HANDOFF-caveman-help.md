# Handoff: caveman-проход по help-страницам progress-harness

## Кому
Свежему агенту (новый чат). Моя сессия упёрлась в предел контекста на середине большой механической правки. Всё ниже проверено фактом, не по памяти.

## Репозиторий и VCS
- Путь: `/Users/dmitriibaranov/Projects/private/vscode-ext/progress-harness`
- VCS = **jj** (не git). Все команды: префикс `JJ_EDITOR=true`, никогда интерактивных форм. `jj st` / `jj log -n 15` / `jj diff`. Коммит только конкретного файла: `jj commit --tool true -i <file> -m "..."` (или `jj file untrack` — не угадывать, смотри `jj st`).
- **Рабочая копия ТОЛЬКО юзера — 6 файлов + 1 удаление:** `package.json`, `src/extension/harness.ts` (правки против теста), `src/extension/profiles.ts`, `src/extension/vision-runner.ts`, `src/extension/vision-runner.test.ts`, `src/extension/fallback-wiring.test.ts` (новый), `src/extension/llm.ts` (удалён). Это ЧУЖОЙ WIP — **НЕ трогать, НЕ коммитить, НЕ удалять**. Работать только в `src/tracker/step.ts`, `src/tracker/supervisor.ts`, `src/extension/index.ts` и их тестах.
- Сначала покажи пользователю своё собственное первое `jj st`, чтобы обе стороны видели, что WIP не тронут.

## Что уже закоммичено (моё, гейт зелёный на тот момент)
1. `judge: a refused spawn walks the configured stand-in` (в `supervisor.ts`).
2. `judge: remember accounts that refused to rule, and count none of it against the task` (в `supervisor.ts`).
3. caveman-проход по доктринам + деталям: «the reader later reads prose, not chat», судейские брифы в caveman-стиле, help-страницы `writing` / `criteria` / `traps` и страница `question` переписаны в caveman-формате (найдёшь по коммит-сообщению «writing: ...»).

Доктрина в `HELP_TOPICS` (step.ts) — страницы `writing` и `criteria` уже caveman и СВЯЗАНЫ: страница судьи упирается в «the reader who was not there» и `{"help":"writing"}`. `question` уже caveman (я его правил), но НЕ сплит на подтопики.

## Механика сабтопиков (проверено кодом, не догадками)
`HELP_TOPICS` — плоский `Record<string,string>` в `src/tracker/step.ts` (~60+ ключей, ~28k слов). Discovery:
- `{"help":"all"}` листает `Object.keys(HELP_TOPICS)` → **подтопик = отдельный ключ**, и он автоматом discoverable в листинге.
- `normalizeHelpTopic` = lowercase + `_`→`-`; адресуй ключи с дефисами (например `question-writing`), без пробелов/colon.
- `helpTopicNames()` = `Object.keys(HELP_TOPICS)` (в tracker где-то; проверь). `{"help":"<key>"}` резолвится по точному ключу.
- Сабтопики не нужны в пининге страниц — они discoverable через сам листинг.

## Задача (траншами, по 1-2 страницы, гейт + коммит после каждого)
Caveman-проход по оставшимся ~55 help-страницам в `HELP_TOPICS` (все, кроме уже готовых writing/criteria/question): ужать прозу в капслок-безличный телеграфный стиль, сохраняя ТОЧНО все закреплённые строки (см. «Пины»). Тяжёлые страницы (>500 слов) — сплитить на discoverable подтопики (отдельные ключи, каждый под LIMIT), чтобы читатель мог открыть узкий сабтопик вместо всего полотна.

Самые тяжёлые: `question` 911 (уже caveman, кандидат на сплит), `complete` 734, `contract` 664, `traps` 512 (готов), `triage` 472, `enrich` ~1125 (?), `criteria` 389 (готов), `writing` 345 (готов). Транш 1 рекомендуемый: сплит `question` на подтопики (например `question-writing`, `question-park`, `question-lane`, `question-settle`).

## Пины (НЕ ТРОГАТЬ — иначе красные тесты)
- `"ask": "<one sentence>"` — закреплено в 2 местах тестов (supervisor/step), сохраняй дословно.
- `escalate`, `settle`/`settled`, `answer`, `verify`, `summary`, `substantiated`/`NON-ACTIONABLE` — ключи payload, не переименовывай.
- Судейские брифы в `supervisor.ts`: фразы «Reply with ONE JSON object», «was NOT there», «Silence is NOT evidence», «WAIT», «escalate: true», «verdict», «stand-in», «refused», «rule on tests», «read the source, not the pinned copy» — пайт в тестах supervisor/step. Не переформулируй, только упирай в них.
- Всё, что в ранних траншах уже caveman — не регрессируй.

Перед сплитом каждой тяжёлой страницы: `rg` по тестам на ключевые фразы этой страницы — если что-то закреплено, сохранять дословно в сабтопике.

## Доктрина caveman-стиля (коротко)
Капслок-ключевые, безличные повелительные, никакого «please/kindly», текст для читателя «who was not there». Но ПИНЫЛЬНЫЕ строки и поля payload — дословно. Язык: надо проверить, на каком языке пишутся тексты для пользователя (твоё jj-дерево это скажет) — доктрина «writing» на это отвечает.

## Гейт (обязательный, после каждого транша)
1. Сначала только пины help-системы:
   `npx vitest run src/tracker/step.test.ts src/tracker/help-wiring.test.ts src/tracker/topic-inject.test.ts src/extension/help-tester.test.ts` — ждёшь НЕ zero-fail, а фактическое число; добавь регрессию если красное.
2. Цепной гейт (проверка что «ничего не задел в шаге 3»):
   `JJ_EDITOR=true jj diff --stat src/tracker/step.ts src/tracker/supervisor.ts src/extension/index.ts` — смотри, что байтовый diff = ТОЛЬКО читаемые места кавeman-сплита, без чужого WIP.
3. Полный `npx vitest run` (репозиторий ~2000+ тестов, обычно зелёный).
4. `jj_editor` typecheck + build + smoke (`pnpm build`, `node dist/...` smoke если есть) — сверь с тем, что делал в прошлых коммитах (посмотри историю jj для команд).
5. **Коммит ТОЛЬКО изменённых файлов транша** (`step.ts` и его тестов; дальше `supervisor.ts`/`index.ts` отдельно по мере трогания).

## Техника редактирования файла через санитайзер
Сессионный санитайзер чтения искажает выводы больших файлов при обращении через оболочку (заменяет текст на «[gut]», кириллицу на «�», рвёт средние строки docx-строк). Поэтому:
- Читай файл ДО/ПОСЛЕ правки узкими окнами (`read` с offset/limit), и используй **инструмент edit**, а не echo/sed.
- Хвосты длинных строк (offest 12150+) в big-файлах санитайзер мог съесть — перечитай ПОЛНОСТЬЮ блок перед сплитом и после, иначе потеряешь доктрину.
- Проверяй точное содержимое через `read`, не через head/sed в bash.

## Доступные навыки для следующего агента
- `writing-shape`, `writing-beats`, `writing-fragments`, `edit-article` — для переписывания текста в caveman-стиль (сплит на подтопики = реструктуризация).
- `grill-me` / `grill-with-docs` — если хочешь проверить замысел сплита перед троганием 28k слов.
- `handoff` — если снова упрёшься в контекст.
