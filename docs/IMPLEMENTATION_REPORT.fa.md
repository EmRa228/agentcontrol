# گزارش پیاده‌سازی AgentControl و Fleet

## مشخصات اجرا

| مورد | مقدار |
|---|---|
| commit مبنا | `c90456c` |
| شاخهٔ کاری | `implementation-plan-fa` (worktree: `/tmp/opencode/agentcontrol-implementation`) |
| نسخهٔ نهایی | `1.14.0` (اصلاح بازبینی؛ گزارش اولیه برای `1.13.0` بود) |
| تاریخ / محیط | ۱۸ دسامبر ۲۰۲۶؛ لینوکس، Python 3.12 venv `/opt/agentcontrol/venv`، Node 22، Chromium/Playwright محلی |
| محیط انتشار | نصب زنده `/opt/agentcontrol` اکنون `1.14.0` روی commit `c5fef1f` است؛ `/etc/agentcontrol`، DB/worker/OpenCode زنده و Cloudflare حفاظت شدند |
| محیط آزمایش | `HOME`/`STATE_DIR` موقت در `/tmp/opencode`، سرور و مرورگر ساختگی، کپی `node_modules`، مخزن Restic موقت؛ هیچ پیام واقعی ارسال نشد |
| انتشار | **انجام شد در `1.14.0`** (`c5fef1f` روی `main`)؛ Fleet Worker/UI روی `8ebbf08` deploy شد و پنل میزبان با updater اصلاح‌شده به `1.14.0` ارتقا یافت. |

## وضعیت فازها و برچسب‌ها

| محدوده | وضعیت | تغییرات و شواهد |
|---|---|---|
| فاز ۱ / Cursor و OpenCode مستقل | PASS محلی | فلگ‌های strict-boolean در `panel/routes/settings.py` + `app.py:save_config_patch` با قفل/فایل هم‌مسیر/fsync/replace و rollback UI؛ تیک‌ها با change delegation، Space/label، GET تأخیری، POST هم‌زمان، reload و چهار ترکیب فلگ × کلید موجود/غایب در `tests/browser.mjs`؛ پاسخ 409 برای start/ready/open غیرفعال؛ setup فقط OpenCode؛ `/api/health` و bundle فیلد `features`. فایل‌ها: `app.py`، `panel/routes/{settings,auth,system,workers,opencode}.py`، `static/panel.js`، `static/settings-nav.js`، `templates/index.html`، Fleet sources. |
| فاز ۲ / F1 Copy مستقیم و اعتبارنامه | PASS محلی | UI واحد From/What/To/Review/Result، انتخاب صریح component/account، abort preview قدیمی، پاک‌شدن انتخاب با تغییر مبدأ، توضیح merge/replace، Retry فقط ناموفق؛ Worker `directSelection` سخت‌گیر و `summarizePayload` بدون secret؛ حذف UI Saved entries و نگهداری APIهای legacy/deprecated بدون حذف داده KV. `fleet/test.mjs` و `tests/browser.mjs`؛ ۵ تست sync قبلی هم در suite کامل پاس شد. |
| فاز ۳ / A7 و F7 UI | PASS محلی (محدود به fixture) | ناوبری تنظیمات پنل با ۷ بخش و state/hash/back/dirty؛ انتقال کنترل‌های Integration/Network؛ منوی filter/settings در Fleet، تفکیک Recent/Overview، فرم مشترک Add/Re-auth، فیلترها با شمار، جدول‌های responsive، تم روشن/تیره. Playwright در عرض‌های ۳۶۰/۷۶۸/۱۴۴۰ دو UI، هر دو تم، بدون scroll افقی و بدون خطای CSP گذشت؛ اسکرین‌شات‌ها فقط شاهد موقت `/tmp/opencode` هستند. |
| فاز ۴ / A1، A4، A5 بکاپ | PASS محلی با محدودیت محیطی | `scripts/backup.py`، `panel/backup_files.py`، `panel/backup_config.py`: dump streamed بدون capture، stderr محدود/redacted، atomic fsync، manifest با checksum، prune امن بعد از موفقیت، snapshot سازگار SQLite WAL + `/etc`، PostgreSQL کامل و Mongo/Redis اصلاح‌شده، تأیید snapshot و Restic restore نمونه، وضعیت مستقل daily/verify/maintain. ۵ تست `tests/test_backup_files.py` شامل restore واقعی Restic در repo موقت و بازیابی SQLite با WAL پاس شد؛ stream ۲۵۶MiB افزایش اوج RSS پایتون را فقط ۱۲۸KiB نشان داد (آستانه ۶۴MiB). drill واقعی موتورهای DB در دسترس نبود: BLOCKED. |
| فاز ۵ / A2، A3 استقلال Worker و OpenCode | PASS محلی / اثبات VM: BLOCKED | `panel/workers.py`، `panel/db.py` (upsert/delete شرطی generation/identity)، قفل هر پروژه، رزرو پورت، stop با انتظار خروج، identity/pid mapping، unitهای `agentcontrol-worker@.service` و `agentcontrol-opencode.service` و descriptor `scripts/service-exec.py`؛ updater `agentcontrol-oc-update.service`؛ مسیر یکسان legacy/unit؛ refuse rollout هنگام legacy worker/OpenCode. `tests/test_lifecycle.py` generation/port تکراری را پوشش می‌دهد؛ `systemd-analyze verify` هر سه unit موفق. آزمون واقعی restart پنل با Worker و نشست فعال در VM موجود نیست: BLOCKED (نیازمند مجوز/محیط systemd جدا). |
| فاز ۶ / به‌روزرسانی تأییدشدهٔ OpenCode | PASS منطق محلی / انتشار واقعی BLOCKED | کارت واحد Running/Latest verified/Upstream/Last checked، GET versions با فیلدهای جدید، POST admin فقط نسخهٔ کاتالوگ `scripts/opencode-verified.json` با revision/arch/panel/SHA-256 سه artifact و `same-schema`/rollback؛ staging بدون دست‌زدن به pair فعال، smoke با DB کپی موقت و auth، قفل مشترک، بررسی نشست فعال/idle، snapshot داده، pointer اتمیک، restart فقط OpenCode، journal و rollback/`manual_recovery_required`؛ script فقط candidate می‌سازد و pin فعال را بازنویسی نمی‌کند؛ CI روزانهٔ سازگاری فقط گزارش منتشر می‌کند. `tests/test_lifecycle.py` عدم تأیید/پچ نامنطبق/دایرکتوری غیرخالی/rollback schema را تست می‌کند. **نسخهٔ تأییدشدهٔ واقعی وجود ندارد (کاتالوگ خالی است)؛ 2.4.6 یا 2.5.1 تأییدشده اعلام نمی‌شوند.** build/digest واقعی upstream و VM smoke: BLOCKED. |
| فاز ۷ / F3، F6، F2 | PASS با D1-shaped fixture / Cloudflare واقعی BLOCKED | `fleet/src/registry.ts` + migration: revision، activity max، credential encryption، conflict، migration freeze/idempotent، rotation و export امن rollback؛ `fleet/src/jobs.ts`: job پایدار، idempotency، lease، cancel فقط queued، copy تازه/توقف روی تغییر مبدأ، rollout Canary واقعی با SHA/instance/version/health و ۳ نمونهٔ ۳۰ ثانیه‌ای، توقف صفر POST بعد از شکستن Canary، batch حداکثر ۳، retry failed؛ `/api/update/status?runtime=1` مبتنی بر SHA فرآیند آغازشده و `update-job.json`؛ updater ثابت و بررسی فرآیند جدید؛ GH workflow release body immutable. ۱۰ تست Node/D1-shaped و تست‌های Python lifecycle؛ D1 واقعی، مهاجرت remote، rollout گروهی واقعی و deploy: BLOCKED. |
| فاز ۸ / A6، F4، F5 | PASS محلی با mock شبکه | `panel/system_info.py` single-flight/TTL/دل‍ه مستقل، فقط raw sample cache (نه پاسخ خصوصی)، invalidate ready همان پروژه، یک probe مشترک OpenCode، تاریخچه فقط sampler؛ polling بدون هم‌پوشانی و توقف modal/hidden؛ Fleet cache/یک نمونه visible در ۶۰ثانیه/هماهنگی تب‌ها/توقف hidden؛ health classification واحد (401/403/429/HTML/200 critical/warning/healthy/failed)، تاریخچه شامل خطا و availability جدا در نمونه؛ `notify.ts` retry/backoff+jitter/Retry-After، بررسی Telegram ok، جدا بودن تحویل کانال‌ها و retry فقط ناموفق، notified فقط بعد تحویل. تست Node با HTTP/Telegram ساختگی؛ ارسال واقعی انجام نشد. |
| فاز ۹ / مستندات، build، CI، گزارش | PASS اجرایی | `fleet/ui/*` منبع واحد و `fleet/public/index.html` خروجی build قطعی؛ `npm test` drift و Worker test؛ CI برای build drift/test/tsc/browser/loopback و workflow سازگاری OpenCode؛ sync نسخه ۱٫۱۳٫۰؛ مستندات API/CONFIG/SHARED_SETTINGS/OPERATIONS/ARCHITECTURE/DEVELOPMENT/README/Fleet به‌روز شدند. |

## قبل → بعد (اندازه‌گیری‌های واقعی)

| سنجه | قبل | بعد | روش/محدوده |
|---|---:|---:|---|
| تعداد مراحل UI کپی | Saved entry + فرم دستی/Save/Pull/Push (مسیرهای چندصفحه‌ای) | یک فرم From/What/To/Review/CTA | مقایسهٔ ساخت UI در Fleet؛ Saved entries از UI حذف و API legacy حفظ شد |
| فرم/CTAهای تکراری به‌روزرسانی OpenCode | Check/Update/Upgrade و دکمه‌های جدا | یک کارت + یک CTA تأییدشده | `templates/index.html` و `static/panel.js` |
| درخواست‌های مرورگر در ۶۰ ثانیه، ۳ تب | 368 | 293 | Playwright fixture در `/tmp/opencode/ac-browser/run.mjs`؛ تب هفتم/هشتم پنهان و modal متوقف می‌شود |
| فراخوانی Docker collector در ۶۰ثانیه، ۳ تب نمونه‌گیر | 90 | 5 | `collect_system_info` با `docker_stats` ساختگی ۵۰ms، سه thread هر ۲ ثانیه؛ TTL ۱۰ثانیه |
| زمان نمونهٔ collector p50 / p95 | 312.3 / 318.1 ms | 10.6 / 12.8 ms | همان benchmark محلی `/tmp/opencode/bench-ac.py`؛ زمان HTTP سرتاسری ادعا نمی‌شود |
| اوج RSS افزایشی dump ۲۵۶MiB | capture کامل/مبنا | +128KiB | stream به فایل موقت؛ آستانهٔ برنامه <64MiB |

## آزمون‌های نهایی اجراشده

همه در worktree ایزوله و با `HOME`/`STATE_DIR` موقت بودند:

```bash
/tmp/opencode/tests-ac discover -s tests              # 158 tests, OK, 0 failed/skipped, 13.092s
/tmp/opencode/tests-ac tests.test_lifecycle -v       # 8 tests OK
/tmp/opencode/tests-ac tests.test_backup_files -v    # 5 tests OK (Restic restore واقعی محلی)
cd fleet && npm test                                 # 10 pass, 0 fail (build drift + Worker/D1-shaped tests)
cd fleet && npx tsc --noEmit                         # exit 0
cd fleet && npx wrangler deploy --dry-run --outdir /tmp/opencode/fleet-dryrun-dist  # exit 0
BROWSER_DEPS=/tmp/opencode/ac-browser node tests/browser.mjs  # PASS (panel/Fleet flows)
PYTHON=/opt/agentcontrol/venv/bin/python BROWSER_DEPS=/tmp/opencode/ac-browser node tests/loopback.mjs # PASS
node --check static/panel.js static/settings-nav.js tests/{browser,loopback}.mjs fleet/{build,test}.mjs
for f in install.sh bootstrap.sh install-wizard.sh scripts/*.sh tests/*.sh; do bash -n "$f"; done
python3 scripts/sync-versions.py --check             # synced 1.13.0
/opt/agentcontrol/venv/bin/python -m compileall -q ...
ruff check --select E9,F63,F7,F82 .                  # All checks passed
SYSTEMD_UNIT_PATH=/tmp/opencode/ac-units:/usr/lib/systemd/system systemd-analyze verify ...
git diff --check                                     # clean
```

Playwright سناریوهای فلگ‌ها/ذخیره‌خطا/reload/keyboard/ناوبری/تم/عرض، فیلتر Fleet، منوی سرور و Copy/Retry با fixture ساختگی را پوشش داد. `tests/loopback.py` یک Flask موقت و یک سرویس Basic-auth ساختگی OpenCode روی loopback اجرا کرد و ورود واقعی پنل، بازکردن پروژه بدون کلید Cursor، reload نشست، asset، SSE `/oc/global/event` و WebSocket ترمینال را با مرورگر واقعی تأیید کرد؛ این سرویس ساختگی جای باینری واقعی OpenCode را نمی‌گیرد. Docker/DB/تلگرام/وب‌هوک همه mock/local بودند.

## مهاجرت، rollback و موارد BLOCKED

- **D1 registry:** schema در `fleet/migrations/0001_registry.sql`؛ روش: `wrangler d1 execute --file ... --remote`، تنظیم `REGISTRY=freeze` و `REGISTRY_OPERATION=verify` سپس `apply`، بررسی شناسه/شمار/خوانایی، سپس `REGISTRY=d1`. rollback پس از نوشتن جدید با `export-verify`/`export-apply` داده جاری D1 (از جمله ciphertext/نوشته‌های جدید) را با backup رمزگذاری‌شده به KV برمی‌گرداند، نه snapshot قدیمی. migration/rotation/export با SQLite/D1-shaped test شد؛ اجرای remote و binding واقعی **BLOCKED** تا مالک D1/KV ایجاد و اعتبارسنجی کند.
- **OpenCode:** staging و catalog بررسی‌شده پیاده شد. rollback خودکار فقط برای pair سالم قبلی و schema سازگار است؛ در `manual_recovery_required` هیچ حلقهٔ خودکار نیست و دستور محلی در `docs/OPERATIONS.md` آمده. آزمون واقعی restart/update با نسخهٔ منتشرشده و SQLite schema جدید **BLOCKED** (نسخهٔ تأییدشده نامشخص/خالی؛ CI سازگاری نیز روی GitHub اجرا نشده). smoke اصلاح‌شده web/auth/isolation و SSE واقعی (`/api/event`) را روی OpenCode `2.4.1` در محیط موقت با موفقیت اجرا کرد؛ اما reload مسیر `/oc/` و WebSocket ترمینال روی باینری واقعی همچنان باید در drill پیش از ثبت کاتالوگ انجام شود (این مسیرها با peer ساختگی loopback تست شده‌اند).
- **Panel rollout:** local preflight/immutable target/process SHA پیاده شد و Worker با موانع canary/old process/rollback/same-process تست شد؛ نصب/ری‌استارت واقعی systemd و VM با worker/OpenCode فعال **BLOCKED** (فقط `systemd-analyze verify` ساختاری انجام شد).
- **بکاپ:** stream bounded/atomic/redacted، SQLite WAL، manifest، prune، Restic verify+restore محلی تأیید شد. restore واقعی PostgreSQL/MariaDB/MySQL/Mongo/Redis با کانتینرهای جدا و تست disk-full/timeout واقعی **BLOCKED**؛ کد مسیرها و تست‌های واحد موجود است ولی PASS کامل ادعا نمی‌شود.
- **Fleet UI/کپی:** Copy مستقیم، حذف Saved UI و retry محلی تست شد. عملیات طولانی rollout/copy بزرگ به D1/lease نیاز دارد و در Cloudflare واقعی اجرا نشد. Proxy push عمداً در request و با server IDs صریح نگه داشته شد.
- **امنیت:** رمز پنل/TOTP/نشست‌ها دست‌نخورده‌اند؛ اسرار در log/گزارش/test fixture نیستند. با این حال review انسانی امنیتی و penetration test مستقل روی محیط staging پیش از deploy توصیه می‌شود.

## اقدام لازم مالک و ادامه

1. برای انتشار واقعی: ابتدا PR شاخهٔ `implementation-plan-fa` را review کنید؛ merge/push به `main` جداگانه مجاز است (CI Fleet deploy و در صورت تنظیم متغیرها panel rollout را اجرا می‌کند).
2. D1 را با back از KV provision و سناریوی freeze/verify/apply/rollback را با داده ساختگی و سپس داده واقعی در پنجرهٔ توقف write تمرین کنید.
3. یک نسخهٔ OpenCode را در runner جدا (CI compatibility) بسازید/تأیید کنید، خروجی `opencode-verified.json` را فقط با بازبینی SHA/arch/patch/panel/schema ثبت کنید، سپس در VM با سرویس مستقل smoke کامل و rollback را تمرین کنید.
4. در VM با `AGENTCONTROL_UNITS=1` Worker/OpenCode فعال را قبل و بعد از restart پنل بسنجید و SSE/WebSocket reconnect را ثبت کنید.
5. backup را روی کانتینرهای test هر موتور DB و repo Restic staging اجرا و restore را در پوشهٔ قرنطینه تأیید کنید؛ سپس timers/پیکربندی و اعلان‌ها را با کانال آزمایشی فعال کنید.

هیچ‌کدام از موارد BLOCKED در این گزارش موفق اعلام نشده‌اند و هیچ سرویس تولیدی تغییر نکرده است.


---

## به‌روزرسانی `1.14.0` — رفع ۱۲ مورد بازبینی، آزمون و deploy

این بخش جایگزین نتیجهٔ «انجام نشد» در بالای گزارش اولیه است. شرح کامل ۱۲ ایراد، اصلاحات، شواهد و محدودیت‌های باقی‌مانده در `docs/IMPLEMENTATION_REVIEW.fa.md` ثبت شده است.

### اصلاحات کلیدی

- **Updater:** کانال محلی محافظت‌شده با فایل ۰۶۰۰ `update-runtime-token`، endpoint داخلی loopback با تطبیق job و PID قفل، ابزار `scripts/verify_panel_update.py`، عدم افشای lock PID در API عادی، و آزمون rollback پس از شکست restart.
- **D1:** نگاشت صریح عملیات (`verify`/`apply`/`export-verify`/`export-apply`)، `REGISTRY_OPERATION_ID` برای apply و export-apply، idempotency با marker در KV، verify کامل metadata/activity/credential و rollback خودکار KV در خطای export.
- **اعتبارنامه‌ها:** جایگزینی کلید با ساخت مورد جدید و شناسهٔ جدا، اعتبارسنجی، فعال‌سازی و سپس حذف کلید قبلی؛ عدم حذف OAuth؛ retry بدون تکرار.
- **فلگ OpenCode:** مسدودسازی همهٔ مسیرهای شروع/restart و درخواست‌های ترکیبی `settings/sync/network` قبل از هر تغییر؛ عدم start در راه‌اندازی؛ حفاظت در سرویس release.
- **بکاپ:** drop-in مستقل هر timer، حذف `Unit=` و legacy، `OnCalendar=` خالی، timer جدید verify، گردش نمونهٔ dump با SHA-256، وضعیت مستقل `partial`/`busy`، `last_success` فقط برای daily کامل، API 409 هنگام قفل، retention با tag ثابت `agentcontrol:backup`.
- **اعلان‌ها:** retry/backoff+jitter و `Retry-After` بین cronها، توقف خطای دائمی، بازیابی فقط برای کانال‌های تحویل‌داده‌شده، سازگاری با state قدیمی KV.
- **مقیاس و Copy:** یک snapshot فهرست Worker، کش وابسته به generation، probeهای هم‌زمان محدود؛ `request_id` idempotent در Copy، الزام `restart_serve` در `applied`، عدم restart تکراری و رد payload متفاوت با همان ID؛ workflow با انتظار نتیجهٔ نهایی و شکست برای failed/unknown/timeout.
- **OpenCode smoke:** پشتیبانی از `_assets` و `/api/event` واقعی OpenCode `2.4.1`؛ قرارداد idle با پذیرش `{}` و `[]` و رد شکل ناشناخته.

### شواهد نهایی

- **Python:** ۱۷۲ تست موفق، ۰ خطا/skip (آخرین اجرا: ۱۹٫۷۷۹s).
- **Fleet/Node:** ۱۲ تست موفق؛ `tsc --noEmit` و `wrangler deploy --dry-run` موفق؛ build قطعی `fleet/public/index.html` همگام.
- **مرورگر:** Playwright پنل/Fleet (شامل retry Copy با همان `request_id`) و loopback واقعی پنل/پروکسی `/oc/` با SSE روی `/oc/api/event` و WebSocket موفق.
- **OpenCode واقعی:** smoke با باینری/web `2.4.1` در `HOME`/پورت/DB موقت موفق شد (`REAL_SMOKE_PASS`) و شکل خالی `session/active={}` و `pty=[]` ثبت شد.
- **CI:** run `50243622202` روی `c5fef1f` موفق (Python/Fleet/Browser/Shell).
- **Deploy تولیدی:** پشتیبان `/var/backups/agentcontrol/predeploy-20261218T065413Z/`؛ اجرای updater در unit مستقل `agentcontrol-panel-deploy-114`؛ `/opt/agentcontrol` روی `c5fef1f`؛ `/health` محلی و عمومی `1.14.0`؛ `agentcontrol`، `agentcontrol-opencode`، Caddy و TLS front فعال؛ OpenCode `2.4.1` با همان PID `3446463` و ۲ نشست فعال حفظ شد؛ timerهای backup daily/maintain/verify فعال و `DropInPaths` هر سه صحیح است؛ فایل موقت token/lock باقی نماند؛ هیچ warning جدیدی در `journalctl` ثبت نشد.

### محدودیت‌های باقی‌مانده (PASS اعلام نشده)

- آزمون end-to-end مسیر هدف‌دار `AC_TARGET` روی VM با Worker/OpenCode فعال هنوز انجام نشده است (منطق endpoint/helper/rollback با Flask و mock تست شد و deploy تولیدی از مسیر manual سالم اجرا شد).
- مهاجرت/Canary واقعی D1 روی Cloudflare، اجرای واقعی عملیات KV export در production Worker انجام نشد؛ با fixture SQLite/D1-shaped و KV حافظه آزمون شد.
- restore واقعی PostgreSQL/MariaDB/MySQL/Mongo/Redis و ارسال واقعی کانال‌های اعلان انجام نشد؛ Restic و SQLite WAL و HTTP/Telegram mock تست شدند.
- کاتالوگ `scripts/opencode-verified.json` همچنان خالی است؛ نسخهٔ جدید OpenCode تأیید یا نصب نشد.


---

## به‌روزرسانی `1.14.1` — تکمیل رفع ایرادهای بکاپ و Copy

- **Redis:** پیش‌فرض `databases.include_redis: false`؛ بکاپ Redis فقط با گزینهٔ صریح در تنظیمات Backup یا config فعال می‌شود. در سرور تولیدی ۸ کانتینر Redis (که با `NOAUTH` خطا می‌دادند و از دید کاربر غیرضروری بودند) از چرخهٔ بکاپ کنار گذاشته شدند و ۱۱ کانتینر باقی‌مانده (۱۰ PostgreSQL + ۱ MariaDB) کامل و موفق dump شدند.
- **Restic:** افزودن `--recursive` به اعتبارسنجی `restic ls`، افزودن `restic unlock` ایمن (فقط قفل‌های stale) پیش از عملیات، و یکسان‌سازی مسیر قفل `backup.lock.flock` بین اسکریپت و API. تست‌های واقعی Restic و tag `agentcontrol:backup` موفق شدند.
- **systemd/UI/Copy:** خطاهای systemctl حالا در پاسخ ذخیرهٔ تنظیمات (HTTP 500) و audit ثبت می‌شوند؛ حذف drop-in قدیمی فقط با هدر مالکیت انجام می‌شود؛ جمع‌بندی jobهای Copy در حالت all-partial اصلاح شد.
- **آزمون‌ها و انتشار:** ۱۷۸ تست Python و ۱۳ تست Fleet/Node موفق؛ CI `50246942900` و Deploy Fleet `50246942974` موفق؛ پنل تولیدی روی `5f33806` نسخهٔ `1.14.1`؛ پشتیبان پیش از deploy `/var/backups/agentcontrol/predeploy-20261218T071754Z/`؛ backup روزانه، verify و maintain واقعی روی سرور موفق (۰ خطا، ۰ قفل stale).
- **محدودیت‌های باقی‌مانده:** drill بازیابی PostgreSQL/MariaDB/MySQL/Mongo با کانتینر واقعی، مهاجرت/Canary واقعی D1 روی Cloudflare، rollout هدف‌دار `AC_TARGET` روی VM با Worker/OpenCode فعال، و انتشار باینری جدید OpenCode (کاتالوگ تأییدشده خالی) همچنان PASS اعلام نشده‌اند.
