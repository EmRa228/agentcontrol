# دستور اجرای مرکز مدیریت Agentها و PWA روی fleet.example.com

این فایل را به عامل پیاده‌ساز بدهید. هدف، **یک نصب Fleet روی هر دستگاه، یک Inbox مشترک برای تمام سرورها و باز کردن دقیق همان گفتگوی OpenCode با یک لمس** است. این سند طرح اجراست؛ هیچ‌یک از قابلیت‌های پیشنهادی را نصب‌شده فرض نکن. کار را به ترتیب زیر انجام بده، وضعیت هر مرحله و شواهد تست را ثبت کن. نمونهٔ URL، JSON و نام فایل‌های جدید، قرارداد پیشنهادی‌اند؛ مسیرهای واقعی نسخهٔ نصب‌شده را ابتدا تأیید کن. هیچ secret واقعی در سند، fixture یا گزارش ننویس.

## ۰. تعریف موفقیت

1. کاربر در A دستور می‌دهد، همهٔ تب‌ها را می‌بندد و کامپیوتر را خاموش می‌کند. مادامی که سرور کار را اجرا می‌کند، پایان، شکست، توقف و نیاز به دخالت از **خود سرور** تشخیص داده شود. حتی اگر هیچ مرورگری باز نیست، نتیجه در Fleet ثبت و اعلان ارسال شود. با قطع اینترنت گوشی، مورد در Inbox بماند.
2. اعلان در گوشی B و دسکتاپ C به `https://fleet.example.com/` تعلق دارد. لمس بدنه یا Open همان server/project/location/session را باز کند، حتی اگر چند پروژه هم‌نام باشند. اگر ورود لازم شد، پس از ورود به همان مقصد برگرد. هیچ کلیک خودکاری prompt نفرستد، کار را دوباره اجرا نکند و مجوز ندهد.
3. خواندن، بستن اعلان، رفتن به گفتگو یا آپدیت نرم‌افزار معادل Done نیست. تا تصمیم صریح کاربر، مورد باز بماند. ادامهٔ گفتگو وضعیت همان ردیف را تغییر دهد؛ تاریخچه حفظ شود. نسخهٔ بعدی پاسخ، حتی بعد از Done، دوباره توجه بخواهد.
4. ورود ماندگارِ قابل لغو برای هر نصب، جدا از عضویت Push. تغییر نسخه، restart و تعویض Service Worker نباید دستگاه را خارج کنند. پاک‌کردن داده‌های سایت، سیاست مرورگر، انقضای خارج از کنترل برنامه، لغو دسترسی یا تغییر امنیتی می‌تواند ورود مجدد بخواهد. قول «هرگز» نده؛ بازیابی امن و قابل مشاهده بساز.
5. همهٔ پیشنهادهای محصول در این سند جزو تحویل نهایی‌اند. مرحله‌بندی صرفاً ترتیب اجراست. پوشش کامل برای همهٔ Sessionهای اصلی OpenCode در همهٔ سرورهای متصل است، حتی آن‌هایی که از Fleet شروع نشده‌اند. برای Cursor و سایر Agentها هم adapter و نمایش قابلیت بساز؛ روشن/خاموش شدن worker دلیل اتمام یک تسک نیست.

## ۱. پیش‌بررسی و نقشهٔ مخزن

- `AGENTS.md`، سپس بخش‌های مرتبط `docs/API.md`، `docs/OPERATIONS.md`، `docs/DEVELOPMENT.md` و `fleet/CLOUDFLARE.md` را بخوان. `git status --short` بگیر؛ تغییرات موجود کاربر را حفظ کن. روی checkout سرویس فعال reset، نصب، rollout یا restart آزمایشی انجام نده. ابتدا محیط تست با hostname، D1، KV، کلید و اشتراک Push مستقل بساز.
- نسخهٔ پنل را از `version.json`، pin و revision را از `scripts/opencode-versions.sh`، نسخهٔ واقعی frontend را از مسیر فعال deploy و `OPENCODE_VERSION`، نسخهٔ backend را از سرویس واقعی مشخص کن. هنگام تدوین، pin برابر 2.4.6 ولی نشانگر محلی وب 2.4.1 بود؛ این به‌تنهایی نسخهٔ runtime را ثابت نمی‌کند. ناسازگاری را گزارش کن، خودکار نصب نکن.
- در `opencode_panel.py` توابع `serve_base_url`، `serve_password`، `_serve_json_request` و launch token را پیدا کن. با همان احراز هویت داخلی و فقط روی loopback، OpenAPI و یک نمونهٔ **تست** از جریان رویدادهای نسخهٔ واقعی را بررسی کن. بر اساس مستندات V2 و schema نصب‌شده کار کن؛ به `/global/event` قدیمی یا وجود push آزمایشی اتکا نکن. از DB خصوصی OpenCode و scraping HTML استفاده نکن.
- در پنل: `panel/db.py`، `panel/monitor.py`، `panel/notify.py`، `panel/routes/{opencode,system,auth,proxy}.py`، `app.py`، `panel_sessions.py` و ابزار نصب/آپدیت را به اندازهٔ لازم بررسی کن. route جدید را در blueprint و auth/role map ثبت کن؛ audit تغییرات بدون payload حساس.
- در Fleet: `fleet/src/index.ts` (`handleApi`, `proxyAgent`, `authHeadersFor`, `scheduled`)، `auth.ts`، `registry.ts`، `jobs.ts`، `notify.ts`، `health.ts`، `fleet/wrangler.jsonc`، `fleet/build.mjs` و workflowهای CI/deploy. **منبع UI برابر `fleet/ui/index.html` است**؛ `fleet/ui/inbox.js` و `fleet/ui/pwa.js` را با `<!-- include:inbox.js -->` و مشابه وارد کن. `npm run build` خروجی `fleet/public/index.html` را می‌سازد؛ خروجی را هم تحویل بده. فایل تولیدشده را دستی ویرایش نکن.
- دامنه، route واقعی Worker، HTTPS، دسترسی hostهای پنل از گوشی و Worker، محدودیت Cloudflare، تنظیم TOTP/SSO، نوع registry، timezone، و مسیر تحویل asset و KV را بدون چاپ مقادیر محرمانه بررسی کن. `fleet.example.com` مبدأ پایه است؛ به پروژهٔ جداگانه روی workers.dev منتقل نکن.
- خروجی مرحله: جدول نسخه/قابلیت هر نوع سرور، fixture پاک‌سازی‌شده برای موفقیت، retry، خطا، interrupt، permission، سؤال، child، reconnect و مسیر واقعی یک گفتگوی تست. تا اثبات مسیر گفتگو و نگاشت رویداد، schema حدسی را production نکن.

## ۲. معماری قطعی و مرز مسئولیت

```text
OpenCode V2 / سایر providerهای دارای API معتبر
  → adapter محلی هر AgentControl → SQLite محلی: snapshot + outbox
  → HTTPS POST امضاشده به Fleet Worker → D1: inbox + history + deliveries
  → ارسال فوری + صف موعددار → Web Push / Telegram / ntfy
  → PWA Fleet روی گوشی و رایانه → Open → Fleet → پنل منتخب → /oc/ همان Session
```

- پنل مسئول تشخیص و بازیابی اجرا؛ Fleet مرجع سراسری Read/Done/Pin/Snooze، دستگاه و اعلان. **هرگز** Worker را به اتصال دائمی به تمام سرورها یا تب باز وابسته نکن. cron پنج‌دقیقه‌ای health برای تشخیص پایان مناسب نیست. از ارسال مستقیم تکراری هر دو لایه جلوگیری کن.
- برای دادهٔ پرتغییر یک binding مستقل `INBOX_DB` از نوع D1 بساز (`fleet/migrations/inbox/` با `migrations_dir` مستقل). registry موجود KV یا D1 و روند freeze/rotate آن را مهاجرت نده. `fleet/src` type مربوط به Env و تنظیمات dev/staging/prod و CI را به‌روز کن. ID واقعی از حساب مقصد، بدون placeholder روی prod. KV فقط برای مصارف قبلی؛ برای هر event، tab، presence یا پیام در KV ننویس.
- سه feature flag مستقل: ثبت محلی، دریافت/نمایش Fleet، ارسال اعلان؛ kill switch کانال‌ها بدون از دست رفتن Inbox. بدون binding/secret صحیح خطای قابل تشخیص `503 inbox_unconfigured` و غیرفعال شدن همان قابلیت؛ ورود، snapshot، health، jobs و Shared settings سالم بمانند.
- برای تأخیر دقیق از یک Durable Object زمان‌بند با Alarm برای هر Fleet استفاده کن (binding، export و migration کلاس SQLite در Wrangler؛ بررسی پشتیبانی plan). D1 مرجع صف است؛ Alarm صرفاً نزدیک‌ترین موعد را بیدار می‌کند. در نبود آن از cron **موجود** یک‌دقیقه‌ای به‌عنوان بازیابی استفاده کن؛ در UI تأخیر احتمالی را نشان بده. برای اعلان فوری پس از commit، `ctx.waitUntil(dispatchDue(...))`؛ در صورت شکست یا خاتمه Worker صف پایدار بماند. cronهای موجود jobs/registry و health را با `else` اشتباه حذف نکن.

## ۳. ذخیره‌سازی، شناسه‌ها و ترتیب

مهاجرت‌ها افزایشی، تکرارپذیر و بدون پاک‌کردن داده باشند. زمان‌ها UTC به میلی‌ثانیه؛ نمایش محلی. ستون‌های زیر حداقل قراردادند؛ قید یکتا و ایندکس‌های واقعی بساز.

**پنل، در `panel.db`**، با الگوی migration پروژه و transaction کوتاه:

- `agent_sources(source_id PK, provider, generation, last_sync_at, last_error_code, next_seq)`؛ `source_id` تصادفی و پایدار برای هر نصب، `generation` با re-pair کنترل‌شده تغییر کند، نه در restart/update.
- `agent_runs(provider, session_id, run_id, project_ref, location_ref, parent_id, status, started_at, changed_at, last_progress_at, last_event_key, revision, ... )`؛ کلید مرکب provider/session/run، index وضعیت فعال. mapping مسیر واقعی فقط محلی. جدول dedup با `event_key UNIQUE` و نگاشت درخواست‌های باز `request_id → session/run` برای چند سؤال/مجوز هم‌زمان.
- `agent_outbox(seq PK, event_id UNIQUE, body, attempts, next_try_at, lease_until, ack_at)`؛ index موعد. snapshot + event + outbox در **یک transaction**. secret خارج DB در فایل محدود سرویس زیر `/etc/agentcontrol/` با مجوز 0600، خارج git و Shared settings. حذف فقط ack شده طبق retention.

**Fleet، در D1**:

- `sources(server_id, source_id, generation, key_id, encrypted_key, enabled, last_seq, last_contact, compat, ...)`، `ingest_nonces(key_id, nonce, expires_at)` کلید یکتا، `events(id PK, source_id, generation, seq, task_id, run_id, kind, occurred_at, safe_json, received_at)` با UNIQUE روی source/generation/seq.
- `tasks(id PK, server_id, provider, session_id, project_ref, location_ref, title, state, run_id, revision, attention_rev, seen_rev, done_rev, pinned, snooze_until, started_at, changed_at, last_progress_at, reason_code, ...)`؛ UNIQUE روی `(server_id,provider,session_id)` اگر provider در سطح سرور session یکتا ندارد `location_ref` هم در کلید. `id` تصادفی غیرقابل حدس. شناسهٔ سرور از registry، نه نام/URL. تاریخچهٔ run مستقل از ردیف جاری. برای مدل فعلی یک حساب مالک Fleet؛ در صورت چندکاربره شدن state و مجوزها را به owner مقید کن.
- `devices(id, owner, label, created_at, last_used, revoked_at, auth_epoch, ...)`، `device_sessions` و `refresh_families` برای بخش ۸؛ `subscriptions(device_id, endpoint_hash UNIQUE, encrypted_subscription, vapid_kid, last_ok, disabled_at, ...)`، `preferences(scope, scope_id, channel, settings_json, revision)`، `presence(device_id, task_id, visible_until, active_until, ...)`.
- `deliveries(id, task_id, attention_rev, target_id, channel, purpose, due_at, state, lease_until, attempts, last_error_code, sent_at, ...)`؛ UNIQUE روی `(task_id,attention_rev,target_id,channel,purpose)`؛ هدف هر subscription یا مقصد کانال. `purpose` شامل شمارهٔ یادآوری/شناسهٔ snooze است. index روی `(state,due_at)`، `tasks(done_rev,changed_at,id)` و فیلترهای پرکاربرد. جدول مصرف action token کوتاه‌عمر و audit حداقلی.
- شمارهٔ `seq` یکنواخت و پیوسته برای هر منبع و نسل. `revision` برای کنترل هم‌زمانی تغییرات همان task در Fleet، `attention_rev` فقط برای توجه جدید. `seen_rev` و `done_rev` حداکثر نسخهٔ بررسی‌شده‌اند. اعداد را با رویداد قدیمی عقب نبر. Read/Done درخواست قدیمی نباید پاسخ جدید را بخواند یا ببندد. فقط یک ساعت محلی یا عنوان چت برای dedup کافی نیست.
- پیشنهاد retention قابل تنظیم: ack محلی ۷ روز، event و history بسته‌شده ۹۰ روز، delivery و audit ارسال ۳۰ روز، nonce پس از پنجرهٔ اعتبار، presence منقضی پاک شود. مورد باز، outbox تأییدنشده، کلیدهای ترتیب و دستگاه معتبر پاک نشوند. pruning دسته‌ای با index و سقف، backup/restore با آزمون؛ پس از بازیابی از backup قدیمی کلید/نسل را تطبیق بده و flood اعلان قدیمی ایجاد نکن.

## ۴. عامل محلی و بازیابی

1. ماژول‌های پیشنهادی `panel/agents/{opencode_v2,tracker,outbox}.py` و `scripts/agent-inbox.py` بساز. watcher مستقل systemd تک‌نمونه با lock، `Restart=on-failure`، `After=network-online.target agentcontrol.service`، shutdown تمیز و backoff. در `install.sh` و `scripts/panel-update.sh`، permissions، venv، migration، daemon-reload، enable و ارتقای امن خود watcher را اضافه کن. watcher مالک `opencode serve` نیست؛ آن را start/stop نکند، orphan cleanup پنل را import اجرایی نکند. در hosts فاقد اتصال، آرام منتظر بماند. لاگ محدود و redacted.
2. adapter قرارداد `capabilities/list_active/list_recent/get_session/list_pending/subscribe/resolve_location` داشته باشد. V2 را از schema محلی تأیید کن: نامزدها `GET /api/event`، `/api/session/active`، `/api/session`، `/api/session/{id}`، message، permission و form. امضا، pagination، location و نوع داده را از نسخهٔ واقعی بگیر. `session.inbox` صف ورودی خود Agent است، Inbox کاربر نیست.
3. SSE را با client معتبر، timeout و heartbeat، پشتیبانی چند خط `data:`، disconnect و backoff با jitter از ۱ تا ۶۰ ثانیه بخوان. رویدادهای متنی/token را ذخیره یا ارسال نکن. event ID رسمی را ترجیح بده؛ در نبود آن کلید پایدار از provider/session/execution/request/transition بساز. run ID را از execution واقعی یا شناسهٔ پایدار نوبت کاربر بگیر؛ از timestamp دریافت تصادفی نساز.
4. ابتدا subscribe و buffer محدود، سپس reconcile و اعمال buffer با dedup، تا فاصلهٔ snapshot و stream گم نشود. چون stream زنده است و replay تضمین نمی‌شود، در startup، reconnect، overflow و دوره‌ای با فاصلهٔ ۶۰–۱۲۰ ثانیه + jitter، اجراهای محلی باز، درخواست‌های معلق و sessionهای اخیر از watermark با overlap و pagination را تطبیق بده؛ حتی اجرای شروع و پایان‌یافته در قطعی. watermark را فقط پس از پردازش کامل جلو ببر. در اولین نصب baseline بدون بمباران اعلان تاریخچه؛ کارهای جاری و معلق را وارد کن. heartbeat خود watcher هر چند دقیقه و نسخهٔ contract را بفرست.
5. نگاشت نامزدها به وضعیت‌های زیر را با fixture واقعی قفل کن. اگر چند execution یا prompt صف‌شده وجود دارد، نتیجه را به run درست وصل کن؛ آخرین نوبت و درخواست باز را از projection معتبر تعیین کن. background command قبل از پایان واقعی‌اش Completed نشود؛ اگر وضعیت مستقل ندارد صادقانه «پاسخ آماده» بنویس.

| سیگنال | state | اعلان |
|---|---|---|
| `session.execution.started` / فعالیت معتبر | running | فقط لیست زنده |
| `session.retry.scheduled` | retrying | بدون Push، تا خطای نهایی |
| `permission.asked` / فرم یا سؤال حل‌نشده | permission / question | فوری؛ هر request یک‌بار |
| reply/cancel درخواست | بازسازی از باقی درخواست‌ها و اجرای فعلی | اعلان قدیمی لغو شود |
| `session.execution.succeeded` | ready | «پاسخ آماده است»، نه تضمین موفقیت هدف |
| `session.execution.failed` نهایی | failed | فوری، علت کوتاه پاک‌سازی‌شده |
| `session.execution.interrupted` | interrupted | فوری مگر توقف دستی اثبات‌شده |
| توقف دستی قطعی | stopped | بدون اعلان پیش‌فرض، قابل تنظیم |
| سکوت مشکوک | stalled | فقط پس از بررسی مجدد |
| از دست رفتن شواهد/ناسازگاری | unknown | «نیاز به بررسی»، هر حادثه یک‌بار |
| قطع سرویسِ قبلاً فعال | offline | یک هشدار سرویس و یک recovery |

6. `idle` یا ناپدید شدن از active دلیل موفقیت نیست. توقف بدون عامل معلوم را دستی فرض نکن. برای stalled پیش‌فرض ۱۵ دقیقه بی‌پیشرفتی، دو بررسی مستقل با فاصلهٔ ۶۰ ثانیه، لحاظ retry، permission، سؤال و ابزار طولانی فعال؛ heartbeat شبکه پیشرفت کار نیست. هنگام قطع سرور برای تک‌تک کارها خطا نساز؛ از health موجود Fleet و heartbeat برای تمایز قطع پنل، watcher و OpenCode استفاده کن. اگر serve عمداً خاموش/disabled است هشدار بی‌مورد نده. طول قطعی را نمایش بده.
7. فقط session اصلی اعلان مستقل بگیرد. با `parentID` یا رابطهٔ مستند، child را به والد نسبت بده، خروجی childها را در جزئیات جمع کن؛ درخواست مسدودکنندهٔ واقعی child یک هشدار روی والد با مقصد دقیق child داشته باشد. پایان اجرای قبلی یا child، state جدید والد را نپوشاند.
8. Cursor و سایر providerها: در `panel/routes/workers.py` و رابط رسمی provider وجود session/task ID و outcome واقعی را بررسی کن. اگر معتبر بود همین adapter، تست و لینک را پیاده کن؛ در غیر این صورت فقط وضعیت worker و Open موجود، برچسب «پایان تسک قابل تشخیص نیست» و گزارش قابلیت ناقص؛ هرگز از process exit پایان تسک استنباط نکن.

## ۵. اتصال خودکار سرورها و قرارداد ingest

- در Fleet Settings → Agent Inbox یک wizard بساز: «فعال‌سازی برای همهٔ سرورهای مجاز»، انتخاب subset، تست اتصال، وضعیت هر سرور، آخرین seq و زمان، خطا، retry، rotate و revoke. برای سرور جدید بعد از ثبت/ورود مجدد capability را کشف کن و طبق سیاست مدیر enroll کن. سرور قدیمی `upgrade_required`، بدون اختلال در بقیه. سرور حذف‌شده فوراً ingress و launch و ارسال جدیدش قطع و تاریخچه‌اش با نام snapshot مشخص بماند. Pause جمع‌آوری را صریح و متفاوت از mute اعلان تعریف کن.
- Fleet بعد از احراز مدیر و تأیید تازه برای pairing، از مسیر موجود `proxyAgent` روی HTTPS به endpoint admin جدید پنل `POST /api/agent-inbox/pair` برود؛ secret تصادفی ۳۲ بایت مستقل هر سرور و `key_id/source_id/generation` را یک بار بدهد. مقصد فقط origin مجاز `https://fleet.example.com` با path ثابت و بدون redirect. pin در config محلی، عدم اعتماد به Host ورودی. ذخیرهٔ اتمیک، تست challenge، سپس فعال‌سازی؛ retry همان pair بدون reset seq. چرخش با overlap محدود و ابطال قبلی. secret در Fleet با کلید رمزگذاری اجباری و نسخه‌دار محافظت شود؛ اگر helper موجود fallback متن ساده دارد این مسیر fail closed باشد. هیچ credential از OpenCode یا panel login به watcher ارسال نشود.
- `POST /api/agent-inbox/v1/events` تنها ورودی machine-to-machine مستقل از cookie، قبل از gate عمومی با auth اختصاصی. هیچ مسیر مدیریتی زیر معافیت کلی prefix نرود. `Content-Type: application/json`، حداکثر ۵۰ event و ۶۴ KiB، بدون فشرده‌سازی، schema allowlist. نمونهٔ یک ورودی:

```json
{
  "v": 1, "sourceId": "src_demo", "generation": 1,
  "events": [{
    "seq": 71, "id": "evt_demo", "provider": "opencode",
    "sessionId": "ses_demo", "runId": "run_demo", "projectRef": "p_1",
    "locationRef": "loc_3", "kind": "ready", "at": 1797600000000,
    "startedAt": 1797599900000, "title": "بررسی بکاپ", "reason": null
  }]
}
```

- headerها `X-AC-Key-Id`, `X-AC-Timestamp` (Unix ثانیه)، `X-AC-Nonce` (۱۶ بایت random، base64url)، `X-AC-Signature`. ورودی HMAC-SHA256 با UTF-8 و `\n` بدون newline آخر: `POST`، path ثابت، keyId، timestamp، nonce، lowercase hex SHA256 **بایت خام بدنه** به همین ترتیب. امضای base64url بدون padding. صحت با WebCrypto verify، بازه ±۳۰۰ ثانیه، nonce یکتا پس از تأیید، محدودیت نرخ بر IP و key، ثبت فقط کد خطا. serverId از key فعال استخراج شود و تطبیق source/generation اجباری. test vector مشترک Python/TS شامل متن فارسی بساز.
- outbox از اولین رکورد ackنشده به ترتیب بفرستد، یک ارسال هم‌زمان برای هر source؛ هر retry nonce جدید با event id و seq قبلی. در D1 با batch اتمیک و شرط `last_seq=seq-1` و UNIQUE، event + projection + deliveryهای لازم + پیشروی cursor را commit کن؛ صرف `INSERT OR IGNORE` روی event و سپس UPDATE بی‌قید خطرناک است. برای چند event از append اتمیک تک‌به‌تک و ack پیوسته استفاده کن. device fanout اگر جداست ابتدا یک intent پایدار در همان commit ثبت کن. replay دقیق 200 بدون اثر دوباره؛ replay متناقض 409. پاسخ `{"ackThrough":71,"expectedNext":72}`. gap: 409 با expected؛ از همان seq ارسال مجدد، اگر داده نیست resync کنترل‌شده با snapshot و نسل جدید بدون حذف Read/Done. heartbeat با شمارهٔ جدا یا بدون افزایش seq.
- timeout/429/5xx: backoff نمایی با jitter تا ۵ دقیقه و رعایت Retry-After. 401/403: وضعیت نیازمند pairing/اصلاح ساعت؛ 400/422: نگهداری رکورد نامعتبر، هشدار و مسیر repair/resend؛ صف را خاموش و بی‌صدا skip نکن. ack فقط پس از commit. سقف فضا و هشدار backlog؛ رخدادهای terminal را برای کاهش حجم دور نریز.

## ۶. API و رفتار Inbox

همهٔ APIهای کاربر زیر `/api/fleet/inbox/` پشت auth واقعی Fleet، بررسی Origin دقیق برای تغییرات، CSRF، دسترسی سرور و `Cache-Control: no-store`. قبل از matcherهای عمومی `:serverId` ثبت کن. نمونهٔ مسیرهای نسبی:

| متد و مسیر | قرارداد |
|---|---|
| `GET capabilities` | نسخهٔ contract، حداقل UI، کانال‌های آماده، providerهای هر server و وضعیت sync |
| `GET tasks?view=open&server=...&project=...&state=...&q=...&cursor=...&limit=50` | `items,counts,nextCursor,changeCursor,serverTime`؛ سقف ۱۰۰، cursor مرکب، جست‌وجوی bind شده و محدود |
| `GET changes?after=...` | delta، tombstone، counts یا `reset` در انقضای cursor؛ ترتیب با counter سراسری نه ساعت دستگاه |
| `GET tasks/:id` | metadata و تاریخچهٔ صفحه‌بندی‌شده، قابلیت Open، بدون متن کامل گفتگو |
| `POST tasks/:id/action` | `{action,expectedAttentionRev,expectedRevision,until?,requestId}`؛ `read,unread,done,reopen,pin,unpin,snooze,unsnooze,mute,unmute` |
| `POST tasks/:id/open` | `{expectedAttentionRev,requestId}`؛ مقصد معتبر لحظه‌ای مطابق بخش ۷ |
| `POST presence` | `{taskId?,visible,focused,lastInteractionAt}`، device از session، expiry سمت سرور |
| `GET/PUT preferences` | تنظیم سراسری، server، provider، project، session و device؛ validation و optimistic concurrency |
| `GET devices`، `POST devices/:id/revoke` | نام، آخرین استفاده، وضعیت Push و لغو؛ secret نمایش داده نشود |
| `POST push/subscribe`, `push/unsubscribe`, `push/test` | ثبت، جایگزینی، حذف و تست همان دستگاه؛ subject از session |
| `GET sources`, `POST sources/:serverId/{pair,test,rotate,revoke,resync}` | فقط مدیر، audit |

- `requestId` idempotent، تعارض 409 همراه ردیف تازه؛ UI همگام و عمل قدیمی را خودکار روی پاسخ جدید تکرار نکند. queryهای لیست با stable order و cursor شامل pin/time/id؛ change log در transaction تغییرات نوشته شود. mutation چنددستگاهی را تست کن.
- در اولین attention، `attention_rev++`، unread و باز. `read` فقط seen، `unread` فقط نشان خوانده‌نشده، `done` روی نسخهٔ هدف seen+done و لغو reminder همان نسخه، `reopen` صریح. pin مستقل. `snooze` در فهرست Snoozed تا موعد، بازگشت و یادآوری یک‌باره حتی اگر قبلاً خوانده شده؛ `Done` آن را لغو کند. اجرای تازه در Running، تغییر وضعیت به سؤال/خطا یا پاسخ جدید snooze قدیمی را لغو کند. نمایش و شمارش Open، Unread، Pending، Snoozed، Done، Running جدا و بدون دوباره‌شماری. در پاسخ‌دادن به درخواست، reminder آن درخواست تمام شود ولی ردیف خودبه‌خود Done نشود.
- read فقط با بازکردن صریح جزئیات یا موفقیت handoff برای نسخهٔ دیده‌شده؛ حضور در صفحهٔ عمومی، نمایش اعلان و swipe آن read محسوب نشوند. برای اجرای فعال بدون attention، Done غیرفعال. duration از شروع تا پایان و برای فعال‌ها زنده، بدون write هر ثانیه.

## ۷. بازکردن دقیق گفتگو با یک لمس

1. URL ثابتِ اعلان `https://fleet.example.com/?inboxTask=<opaque-id>&rev=<n>&intent=open`؛ با `URLSearchParams`، شناسهٔ معتبر، بدون server URL، path فایل، رمز یا launch token. query روی ریشه برای سازگاری asset routing. navigation عادی GET هیچ SSO یا تغییر وضعیتی نسازد. پس از boot و auth، intent را یک بار مصرف و با `history.replaceState` پاک کن؛ هنگام نیاز به login مقصد داخلی معتبر را نگه دار. اگر نسخهٔ جدیدتری وجود دارد همان گفتگو را باز کن ولی read نسخهٔ تازه را اجباری نکن.
2. از جریان `openOpencodeWorker` و `POST /api/fleet/{serverId}/opencode/{project}` الگو بگیر. Fleet task و سرور را خودش resolve کند. endpoint جدید پنل مثلاً `POST /api/agent-inbox/open` با سطح دسترسی حداقل معادل OpenCode open، فقط شناسه‌های ثبت‌شده را بگیرد؛ مسیر دلخواه کاربر نپذیرد. در پنل session را از API واقعی بخوان، مالکیت location، مسیر canonical پروژهٔ مجاز، symlink، moved/archived، شناسه و فعال بودن integration را بررسی کن. پروژهٔ بیرون scope یا حذف‌شده خطای توضیحی بدهد. برای پروژه‌های مجاز بازشده خارج از Fleet mapping پایدار بساز.
3. `opencode_public_path` فعلی را برای مقصد session توسعه بده. یک گفتگوی واقعی تست را باز، URL و رفتار router، base `/oc/` و reload را در نسخهٔ pin ثبت و E2E کن. `?session=` یا ساختار route را حدس نزن. اگر deep link رسمی آن نسخه کافی نیست، یک bridge کوچک و نسخه‌دار در patch وب برای navigate با router خود برنامه بساز و در pipeline آپدیت تست کن؛ هرگز bundle minified روی میزبان را دستکاری نکن.
4. `create_launch_path`، `consume_launch_token` و `panel/routes/system.py:api_fleet_sso` اکنون directory محورند. مقصد داخلی از پیش تأییدشده را همراه session و TTL کوتاه ≤۶۰ ثانیه به handoff یک‌بارمصرف متصل کن. مصرف اتمیک؛ حفظ سازگاری لینک قدیمی. برای مسیر جدید ترجیحاً POST فرم top-level با ticket در body، `no-store/no-referrer`، سپس 303 به مسیر داخلی پاک. مسیر دریافت فقط ticket معتبر از origin تنظیم‌شده Fleet؛ حفاظت CSRF سایر routes را برندار. در صورت استفاده از مسیر قدیمی token را از access log، history و referrer حذف کن. host مقصد از registry SSL معتبر و path allowlist؛ redirect به host دلخواه ممنوع.
5. `opencode_sso_with_totp()` و TOTP پنل و سیاست نقش را رعایت کن. وقتی SSO مجاز نیست با session معتبر پنل همان مقصد را باز کن و در غیر این صورت login + TOTP با return مقصد داخلی امن. انقضای credential ذخیره‌شدهٔ Fleet برای یک پنل را جدا تشخیص بده؛ reauth همان سرور و ادامهٔ intent، بدون خروج از Fleet. رمز را برای تمدید ذخیره نکن. برای دسترسی بی‌وقفه از هویت سرویس محدود و قابل لغوِ مخصوص launch فقط با opt-in مدیر و **در چارچوب همان سیاست SSO** استفاده کن؛ کلید ingest مجوز launch نیست. اگر نیاز به تغییر سیاست هست به مالک گزارش بده.
6. روی موبایل/PWA به popup بعد از await تکیه نکن؛ same-window یا صفحهٔ واسط تحت gesture و fallback «باز کردن دوباره». خروج از origin ممکن است مرورگر سیستم را باز کند؛ اشتراک cookie مرورگر و PWA را فرض نکن. در خرابی شبکه، session حذف‌شده، `install_required`، 401، 403 و 409، کار باز بماند و راه حل متناسب بده؛ نصب/ارتقا خودکار در مسیر اعلان ممنوع.

## ۸. ورود ماندگار و امنیت دستگاه

- `fleet/src/auth.ts` اکنون session معمولی ۳۰ روزهٔ KV دارد. مقدار TTL را برای همه بی‌نهایت نکن. گزینهٔ «این دستگاه شخصی را به خاطر بسپار» در ورود و Settings نصب‌شده با تأیید مجدد password و TOTP فعال. برای دستگاه عمومی ورود عادی حفظ شود. نصب PWA روی iOS ممکن است اولین ورود مستقل بخواهد.
- مدل پیشنهادی: نشست کوتاه دستگاه در D1 (مثلاً ۱۲ ساعت) + refresh opaque تصادفی ۲۵۶بیتی، فقط cookieهای `__Host-` با `Secure; HttpOnly; SameSite=Lax; Path=/`، بدون Domain، Max-Age بلند در محدودیت مرورگر، مثلاً ۳۶۵ روز sliding و تمدید دوره‌ای در استفادهٔ فعال. فقط digest و خانواده، generation، زمان، epoch و device id در DB. بدون عمر مطلق برای دستگاه فعال تا revoke، **نه** session ابدی غیرقابل لغو. با پاک شدن cookie بازیابی از secret در localStorage ممنوع. روی Safari و cold start تست کن. به اجرای پس‌زمینه برای تمدید تکیه نکن.
- `POST /api/auth/device/refresh` فقط same-origin، cookie معتبر، anti-CSRF و rate limit؛ پیش از نمایش login در boot/resume و یک بار پس از 401. rotation اتمیک با compare-and-swap، single-flight بین tabها با Web Locks/BroadcastChannel و grace کوتاه برای race/پاسخ گمشده؛ token قدیمی هرگز دو شاخه مستقل نسازد. reuse خارج پنجره خانواده را لغو و audit کن. عملیات غیر idempotent بعد از refresh بدون requestId تکرار نشود. پاسخ شبکهٔ ناموفق را logout تلقی نکن.
- `requireFleetAuth`، همهٔ checks مستقیم `fleetSessionValid`، مسیر `/api/auth/...` و revokeها را یکپارچه کن. برای trusted device تنها اعتبار D1 با بررسی epoch/revocation روی درخواست، نه cookie قدیمی KV به‌عنوان راه فرار. هنگام فعال‌سازی، نشست معمولی همان دستگاه را جمع کن. logout جاری، logout دیگران/همه، تغییر رمز، reset و فعال/غیرفعال کردن TOTP باید نشست کوتاه، refresh و Push دستگاه‌های مشمول را طبق سیاست باطل کنند. credential مدیریتی قدیمی یا header automation مجاز به ایجاد trusted device نباشد. self-service فهرست دستگاه‌ها، نام قابل تغییر، آخرین فعالیت، revoke فوری و تست ارسال. secret و endpoint کامل در DOM، log، query یا SW Cache قرار نگیرد.
- لغو دستگاه، job در صف و subscription را هم متوقف کند؛ SW در logout cache و اعلان‌های مربوط را پاک کند. برای عملیات حساس از جمله key rotation و تغییر security، ورود تازه لازم باشد. اگر encryption key تغییر می‌کند، dual-read، مهاجرت و تست recovery قبل از حذف قبلی؛ کلیدها را در deploy تولید مجدد نکن.

## ۹. نصب PWA و Web Push واقعی

1. در `fleet/public/` فایل `manifest.webmanifest` با `id` ثابت `/`، `start_url:"/"`، `scope:"/"`، `display:"standalone"`، رنگ‌ها و آیکون‌های اختصاصی ۱۹۲، ۵۱۲، maskable و apple-touch-icon اضافه کن. لینک manifest، theme و meta لازم در UI. `/sw.js` در root با scope `/`، MIME صحیح و `Cache-Control: no-cache`، `updateViaCache:"none"`. تنظیمات assets/`_headers` یا routing را روی دامنهٔ واقعی بررسی کن. `/oc/` متعلق به پنل دیگر است.
2. دکمهٔ نصب با `beforeinstallprompt` در محیط پشتیبانی‌شده و راهنمای دستی Safari iOS/iPadOS 16.4+ → Share → Add to Home Screen → باز کردن از آیکون. در دسکتاپ Chromium/Edge نصب، Safari و Firefox طبق قابلیت واقعی browser، fallback وب و Telegram/ntfy. تشخیص feature به‌جای user-agent صرف. وضعیت مجوز default/denied/granted، unsupported، روش رفع block و «ارسال تست به همین دستگاه» قابل دیدن. permission فقط پس از لمس کاربر.
3. push واقعی با `PushManager.subscribe({userVisibleOnly:true, applicationServerKey})` و VAPID ثابت. کلید یک بار خارج git، public از endpoint و private/subject با Cloudflare secrets، شناسهٔ key برای rotate برنامه‌ریزی‌شده. Web Push رمزگذاری‌شده RFC 8291/8292 با کتابخانهٔ نگهداری‌شدهٔ سازگار با Workers/WebCrypto، تست واقعی رمزگشایی و ارسال، lockfile. subscriptionهای `endpoint,p256dh,auth` رمزگذاری‌شده در D1؛ validate طول، HTTPS و endpointهای سرویس‌های معتبر مرورگر، منع private/IP/redirect و SSRF، محدودیت تعداد دستگاه. `pushsubscriptionchange` اگر پشتیبانی شد و تطبیق `getSubscription()` در هر boot/resume/تغییر key؛ ردیف تکراری ایجاد نشود.
4. handler `push` با `event.waitUntil(showNotification(...))` بدون نیاز به تب، محتوای کم‌حجم، fallback فارسی، `tag` ثابت بر task برای جایگزینی، `renotify` طبق اولویت، icon/badge، data حداقلی `{v,taskId,rev,intent}`. روی silent push یا دکمه‌های اعلان در همهٔ OSها حساب نکن. `notificationclick`: بستن، انتخاب client همان origin، focus و `postMessage` با ack/صف تا boot، یا `clients.openWindow` روی URL ثابت بخش ۷. دکمه‌های Open/Done/Snooze در صورت پشتیبانی؛ عملیات از مسیر معتبر با نسخهٔ هدف و احراز، fallback صفحهٔ تأیید در نبود session. dismiss تغییر task نیست. اگر Done روی دستگاه دیگر زده شد، در sync بعدی `getNotifications` را پاک و badge را تطبیق بده؛ حذف فوری اعلان OS آفلاین تضمین ندارد.
5. `navigator.setAppBadge/clearAppBadge` در صورت پشتیبانی، count از سرور؛ fallback badge در UI، title و favicon. cache فقط assetهای عمومی hashدار و صفحهٔ آفلاین فاقد اطلاعات شخصی. **هرگز** `/api/*`، login، SSO، responses دارای Cookie، مقصد پنل یا دادهٔ حساس را cache نکن. HTML آنلاین network-first با revalidation؛ آفلاین پیام واضح و retry، بدون نمایش وضعیت کهنه به‌عنوان تازه. همهٔ POSTها network-only.
6. SW را در startup/resume و دوره‌ای هنگام فعال بودن `registration.update()` کن. SW جدید آماده → اعلان نسخه و فعال‌سازی خودکار در نقطهٔ امن (بدون فرم و کار ذخیره‌نشده)، `controllerchange` فقط یک reload، حفظ مسیر و intent و جلوگیری از loop. cache قدیمی فقط namespace خودش را پاک کند. اگر چند تب قدیمی هستند قرارداد push نسخهٔ قبلی را بخوان. `skipWaiting` بی‌قید ممنوع. تست ارتقا با PWA نصب‌شده، بدون uninstall/ورود دوباره.

## ۱۰. موتور اعلان هوشمند

**پیش‌فرض‌ها قابل تغییر باشند.** اولویت تنظیمات: session ← project ← provider/server ← global؛ device محدودکنندهٔ کانال و صدا. مثال: mute یک پروژه بقیهٔ سرورها را تغییر ندهد. timezone از IANA و زمان‌بندی با DST. حالت‌های «هوشمند»، «همیشه همهٔ دستگاه‌ها»، «فقط Inbox» و «فقط نیاز به اقدام/خطا». کانال انتخابی، ساعات سکوت، اولویت مجاز، حداقل طول اجرا، نوع رخداد، تأخیر، گروه‌بندی، تعداد تکرار، حریم خصوصی و کلید روشن/خاموش هر دستگاه را ذخیره کن.

### الگوریتم

1. ثبت Inbox مستقل از mute یا شکست delivery. هر attention یک intent؛ در اجرای مجدد dispatcher آخرین rev، لغو دسترسی، Done، Snooze، read، زمان سکوت، prefs و lease را دوباره بخوان. اعلان نسخهٔ منسوخ یا درخواست حل‌شده نفرست.
2. «فعال» = صفحه visible + focused + تعامل اخیر، نه فقط tab باز. هنگام تغییر focus/visibility، تعامل throttle شده و هر ۲۰ ثانیه فقط در صفحهٔ فعال با TTL حدود ۴۵ ثانیه presence بفرست. hidden/pagehide best effort، قطع ناگهانی با TTL. یک tab رهبر با Web Locks یا lease و BroadcastChannel؛ presence جدا از full snapshot. برای OpenCode روی origin پنل، bridge بخش ۱۱ لازم است. presence کاربر روی پروژهٔ متفاوت دلیل read نیست.
3. `ready`: اگر دسکتاپ فعال است همان لحظه toast ماندگار و صدای محلی + تغییر title و badge؛ ارسال Push به سایر دستگاه‌ها و Telegram/ntfy را ۳۰ ثانیه عقب بینداز. فقط اگر همان attention واقعاً read/Done شد لغو کن. اگر هیچ دستگاه فعال نیست فوراً ارسال کن. در حالت چند دستگاه فعال، یک دستگاه تعاملی اخیر برای صدا و بقیه طبق تنظیم. وجود تب بی‌استفاده برای ساعت‌ها مانع Push نشود.
4. permission، question، شکست نهایی، interrupt غیرمنتظره و outage بحرانی تأخیر معمول را دور بزنند. retry و توقف دستی پیش‌فرض silent؛ stalled پس از تأیید؛ هشدار سرویس و recovery با health قبلی dedup. quiet hours اعلان عادی را تا پایان به digest تبدیل کند، عبور فوری بحرانی انتخابی. سیاست mute صریح حفظ شود. برای همهٔ وضعیت‌ها صدا و سطح قابل تنظیم.
5. burst: اولین پیام تنها را بی‌جهت معطل نکن؛ ورود چند پایان عادی در بازهٔ کوتاه مثلاً ۱۰ ثانیه را برای هر مقصد تجمیع و اعلان با tag گروهی را جایگزین کن؛ در کانال بدون replace، از پیام دوم پنجرهٔ جمع‌آوری شروع شود. عدد و تفکیک واقعی بدون شمارش مجدد مورد ارسال‌شده؛ digest به فهرست فیلترشده و تک‌مورد به گفتگو. فوری‌ها پشت digest نمانند.
6. Snooze: ۱۵ دقیقه، ۱ ساعت، امشب، فردا صبح و زمان دلخواه آینده. scheduling سمت Fleet؛ بعد از موعد یک بار یادآوری. reminder اختیاری برای Pending خوانده‌شده ولی Done نشده و سؤال بی‌پاسخ، مثلاً بعد از ۲ ساعت و صبح بعد، حداکثر ۲ تکرار در روز. Done/تغییر attention/حل درخواست reminder قبلی را لغو کند. reminder عادی read را با Snooze صریح اشتباه نگیر.
7. dispatcher: claim اتمیک `queued → sending` با lease محدود، انتخاب batch کوچک و concurrency محدود، بعد از timeout بازیابی، backoff + jitter، `Retry-After` برای 429، retry شبکه/5xx؛ 404/410 Push subscription را غیرفعال، 401/403 VAPID را خطای تنظیمات گزارش کن. TTL محدود و حذف منسوخ‌ها؛ dead-letter، retry مدیریتی، آخرین خطای قابل فهم و آمار جداگانه. alarm بعد از هر زمان‌بندی نزدیک‌تر تنظیم و در پایان با نظر به race دوباره محاسبه شود. crash بعد از پذیرش توسط سرویس بیرونی ممکن است تکرار بسازد؛ tag و dedup محلی، بدون ادعای exactly-once در شبکه.

### Telegram و ntfy

- هر دو کانال اختیاری را در تنظیمات مرکزی پیاده کن؛ از `fleet/src/notify.ts` و `panel/notify.py` الگو بگیر. پیش‌فرض Web Push؛ Telegram و ntfy قابل انتخاب هم‌زمان یا fallback هنگام نبود دستگاه/شکست قطعی. از دو ارسال برای یک event توسط پنل و Fleet جلوگیری کن. گزینهٔ ارسال تست، انتخاب انواع رخداد و وضعیت تحویل هر کانال.
- Telegram: bot token در secret یا encrypted store، chat مجاز، escaping؛ عنوان، سرور، پروژه، مدت، علت پاک‌سازی‌شده، Open به Fleet. دکمه‌های Done و Remind Later با لینک به تأیید داخل Fleet یا callback تک‌مصرف کوتاه‌عمر وابسته به task/rev، اعتبار webhook و تطبیق chat و user مجاز. GET یا link preview هیچ تغییری نسازد؛ دسترسی به گفتگو همچنان از Fleet. ntfy: HTTPS مقصد مجاز، topic خصوصی، bearer، اولویت، click/action با لینک ثابت Fleet و بدون secret در URL.
- حالت privacy پیش‌فرض روی Lock Screen «پاسخ آماده است» بدون عنوان حساس. انتخاب سطوح فقط وضعیت / نام پروژه و عنوان / خلاصهٔ کوتاه opt-in. خلاصه فقط از پاسخ نهایی پاک‌شده و محدود، بدون transcript، prompt، کد، مسیر یا token؛ اگر اطمینان نیست حذف شود. تنظیمات پیش‌فرض را قبل از خروج داده از پنل اعمال کن، نه فقط در UI. متن غیرقابل اعتماد را با `textContent` نمایش بده.

## ۱۱. تجربهٔ کاربری Fleet و دسکتاپ

- در navigation اصلی Fleet کنار وضعیت سرورها یک Inbox با شمارندهٔ باز و unread، و روی موبایل دسترسی ثابت پایین صفحه. رابط responsive، RTL برای فارسی، Timestamps محلی، keyboard navigation، focus و aria-live، عدم اتکا به رنگ. فیلترها: All/Open، Ready، Waiting، Failed، Interrupted، Stalled، Running، Snoozed، Done، Unread، server، provider، project، جست‌وجو. مرتب‌سازی pin سپس زمان/اولویت، pagination. شمارش از سرور، نه طول صفحه.
- ردیف: نام سرور، پروژه، عنوان، نوع Agent، وضعیت و علت، شروع، مدت، آخرین تغییر، نشان read/pin. لمس اصلی Open مستقیم؛ دکمهٔ تفکیک‌شده برای جزئیات و history، Read/Unread، Done/Reopen، Pin، Snooze، mute و اعلان همان Session. undo برای Done با بررسی revision. صفحهٔ خالی، loading، stale، offline، محدودیت دسترسی و خطاهای هر سرور جدا. حذف اعلان یا swipe اشتباهی معادل بستن کار نیست.
- تنظیمات شامل wizard نصب، فعال‌سازی و تست هر کانال، دستگاه‌ها، SSO readiness، ruleها، backlog و وضعیت اتصال همهٔ سرورها، آخرین پاسخ موفق و تست end-to-end با event مشخصاً آزمایشی. در تب موجود، تغییر title مثل `✅ (3) Fleet`، حالت waiting/error/working و favicon؛ بازگشت به مقدار اصلی بعد از رسیدگی. toast قابل کلیک تا dismiss، مستقل از Done.
- برای تحویل سریع به Fleet فعال از کانال WebSocket احراز‌شده با hibernation همان DO و ارسال **فقط invalidation/cursor** بعد از commit استفاده کن؛ handshake با Origin دقیق و session، expiry و revoke، reconnect+delta، توقف hidden، یک رهبر. در قطع کانال delta محدود با backoff فقط visible؛ full snapshot و قواعد فعلی یک تب/۶۰ ثانیه را دور نزن. Web Push پس‌زمینه جایگزین این کانال نیست.
- کاربر ممکن است فقط تب `/oc/` را باز داشته باشد. یک bridge باریک first-party، نسخه‌دار و مستقل از منطق تحویل مرکزی در پنل و frontend وب بساز: از مسیر رسمی hook نسخه در صورت وجود، وگرنه patch پین‌شده در `scripts/opencode-web-<version>.patch` و فایل JS خارجی هم‌مبدأ مجاز CSP. از `onclick` و inline script در پنل، polling سراسری سریع، تغییر تصادفی HTML فشرده یا دستکاری `node_modules` پرهیز کن. bridge از مسیر احراز‌شدهٔ پنل، local eventهای مجاز را بگیرد؛ به انتخاب کاربر اتصال دستگاه را با challenge یک‌بارمصرف در handoff و mapping سروری به Fleet pair کن. برای تب مستقیم پنل بدون mapping، امکان Pair این مرورگر با Fleet بده؛ هیچ cookie یا token Fleet را بین originها کپی نکن.
- bridge فقط focus، visibility، تعامل اخیر، شناسهٔ Session و مشاهدهٔ واقعی پاسخ را با API same-origin پنل منتقل کند؛ پنل از کانال امضاشدهٔ جدا با scope و sequence مستقل به Fleet برساند. مشاهده یعنی همان گفتگو visible و focused، پاسخ نهایی واقعاً در دید و کاربر فعال؛ در صورت تردید explicit read. ack حتماً به run/attention درست map شود، نه هر رویداد آخر. حضور پنل بدون اثبات مالک دستگاه نمی‌تواند ارسال دیگران را سرکوب کند.
- در خود OpenCode حتی هنگام Focus، صدای پایان، خطا، نیاز به پاسخ و توقف با انتخاب و volume جدا، preview و unlock پس از gesture؛ عنوان و favicon، toast persistent با Open و Dismiss حتی در Session دیگر. هماهنگی با صدا و اعلان داخلی OpenCode برای جلوگیری از دوبار پخش؛ برای چند tab همان origin leader و dedup با event ID؛ میان Fleet و پنل اولویت با UI فعال و local delivery ack. در محدودیت autoplay یا Notification API پیام راهنما و fallback بصری. خرابی bridge نباید مانع Push مرکزی شود.

## ۱۲. آپدیت سازگار، مانیتورینگ و هزینه

- تعهد عملی «همیشه به‌روز» یعنی هر نسخهٔ پشتیبانی‌شده آزمون سازگاری و rollout امن داشته باشد. سازگاری با تغییر آیندهٔ نامعلوم را تضمین نکن. از OpenAPI، capability negotiation و adapter نسخه‌دار استفاده کن؛ contractهای N و N−1 برای پنل، Worker، UI، SW و payload. پیام ناشناخته را با علت ثبت کن و بی‌صدا موفق فرض نکن. نسخهٔ unsupported → نمایش degraded، حفظ Inbox و امکان بازگشت. feature اصلی وابسته به patch UI نباشد.
- CI برای هر تغییر `fleet/**`، پنل، adapter و patch؛ همچنین job زمان‌بندی‌شدهٔ روزانه برای کشف آخرین نسخهٔ رسمی OpenCode، اجرای smoke/contract در محیط ایزوله بدون credential واقعی و گزارش ناسازگاری. برای نسخهٔ جدید patch متناسب، digest، build و smoke مسیر event و deep link و bridge؛ در صورت شکست هشدار به مدیر و جلوگیری از promotion. مسیر فعلی `scripts/update-opencode.sh --check`، فرایند pin و تعویض اتمیک/rollback را حفظ کن؛ auto-apply نسخهٔ آزمایش‌نشده و restart سشن فعال نکن.
- `fleet/src/index.ts` می‌تواند HTML را از KV یا remote update بگیرد، در حالی که SW و manifest از assets و Worker از deploy می‌آیند. برای این قابلیت، build ID و compatibility range مشترک در UI، API، SW و assets اضافه کن. نسخهٔ UI جدید بدون Worker/asset سازگار فعال نشود. `applyFleetUiUpdate`، `kvHtmlIsCurrent`، مسیر دستی و workflow را پوشش بده. برای KV، HTML و مشخصات را با کلید نسخه‌دار و hash منتشر کن، pointer را آخر عوض کن و در mismatch به bundle هم‌نسخه برگرد؛ اختلاف eventual consistency را تست کن. cache headers را در هر دو مسیر KV و assets بررسی کن؛ manifest `id`، origin و scope ثابت بمانند.
- migration D1 پیش از Worker مصرف‌کننده، ابتدا nullable/additive، backfill محدود و resumable، حذف ستون فقط پس از پایان پنجرهٔ rollback. `fleet/wrangler.jsonc` و workflow deploy را هم‌زمان اصلاح کن؛ اسکریپت فعلی استخراج KV با اولین `"id"` را به binding مشخص KV محدود کن تا افزودن D1 به namespace غلط ننویسد. محیط تست هرگز به prod متصل نشود. قبل از migration واقعی backup و restore تمرینی. secrets در Worker/میزبان پایدار و خارج پوشهٔ release.
- سنجه‌ها: `last_event_at`, `last_reconcile`, lag، seq gap، outbox depth و قدیمی‌ترین، latency تا پذیرش Push، count صف و dead-letter، 410 و خطای VAPID، نسخه‌های UI/SW/adapter و pending بدون دسترسی. Watchdog مستقل از خود مسیر معیوب با استفاده از health فعلی؛ با نبود heartbeat در چند بازه هشدار و یک پیام recovery، بدون طوفان هشدار. گزارش‌ها فقط شناسهٔ داخلی و کد، بدون URL محرمانه.
- بودجه را قبل و بعد مکتوب کن: مثال ۱۰ سرور با heartbeat هر ۵ دقیقه = ۲۸۸۰ درخواست روزانه، یک tab فعال ۸ ساعت با presence هر ۲۰ ثانیه = ۱۴۴۰ درخواست، ۱۰۰۰ پایان × ۳ مقصد = ۳۰۰۰ delivery پیش از retry. هزینهٔ query و index، D1 rows read/write، auth KV، DO alarm/WS، CPU، egress و cron را جدا حساب کن. با سقف واقعی حساب و `fleet/CLOUDFLARE.md` مقایسه؛ از ذخیرهٔ دائمی هر ضربان در KV، اسکن کامل جدول و polling پنهان جلوگیری کن. در کمبود بودجه ابتدا presence و live UI را degrade کن، نه ثبت پایان‌ها.

## ۱۳. برنامهٔ اجرا و آزمون تحویل

در هر مرحله ابتدا تست failure واقعی، سپس پیاده‌سازی و نتیجهٔ تست. تا گذر از معیار مرحله به rollout بعدی نرو.

| مرحله | تحویل | دروازهٔ عبور |
|---|---|---|
| ۱ | fixture، adapter، migration محلی، watcher و outbox | اجرای واقعی تست با بستن تب، reconnect، restart و dedup |
| ۲ | D1، pairing، ingest و projection | دو سرور با نام پروژه و session مشابه؛ gap، replay و recovery بدون duplicate |
| ۳ | API و Inbox موبایل/دسکتاپ، Open دقیق | با/بدون TOTP، Session درست، Read مستقل از Done، conflict دو دستگاه |
| ۴ | trusted devices، PWA و Push | cold start، rotation و revoke؛ Push با مرورگر بسته روی دستگاه واقعی |
| ۵ | موتور هوشمند، bridge، Telegram و ntfy | تأخیر، quiet، digest، Snooze، تحویل بدون اعلان تکراری در حالت معمول |
| ۶ | CI سازگاری، ارتقا و rollback | نصب قدیمی به جدید با حفظ ورود، صف، عضویت و مقصد کلیک |
| ۷ | canary سپس گسترش همهٔ سرورهای مجاز | تأیید end-to-end هر سرور و فهرست موارد unsupported/نیازمند اقدام |

### تست‌های الزامی

- Python: parser SSE chunked/multiline/unknown، event out of order، دو کار هم‌زمان، چند permission، retry موفق، child، cancel واقعی، no false success، gap با اجرای کاملاً داخل قطعی، watcher دوبل، crash قبل/بعد از commit، disk pressure، auth/role و مسیر traversal، token یک‌بارمصرف و session moved. تست مصنوعی ساعت برای backoff و stalled.
- Worker با D1 واقعی محلی یا Miniflare و clock کنترل‌پذیر: race دو ingest، crash پس از commit پیش از ACK، امضای دستکاری‌شده، timestamp/nonce، سرور حذف‌شده، migration از DB قبلی، انقضای lease، race Done با نتیجهٔ جدید، read دو دستگاه، cursor در mutation، DST، snooze بعد از restart، retry 429 و 410، double alarm، stale subscription، endpoint نامعتبر، جلوگیری از XSS/CSRF/open redirect، refresh هم‌زمان و replay، revoke فوری و TOTP. fixture مشترک از Python تا TS.
- مرورگر: Chrome/Edge دسکتاپ، Android Chrome و iPhone نصب‌شده در صورت دسترسی؛ login ذخیره‌شده و reload، tab بسته، سیستم دسکتاپ خاموش، حالت focus و background، silent/blocked، offline سپس reconnect، چند tab، launch با cold PWA و warm client، مرورگر جداگانهٔ iOS، expired handoff، قطع یک پنل، تغییر service worker هنگام فرم باز. سلامت `/oc/` assets، SSE واقعی، WebSocket ترمینال، login عادی و Fleet jobs قبلی. دستگاه آزمایش‌نشده را صریحاً «تست‌نشده» گزارش کن.
- تست زمان‌بندی: با کانال سالم ثبت تا پذیرش توسط سرویس Push برای رخداد فوری هدف p95 زیر ۵ ثانیه از دریافت watcher؛ در smart با دستگاه فعال حدود ۳۰ ثانیه، read در ثانیه ۲۹ مانع ارسال؛ Snooze یک‌بار در موعد با تلورانس زمان‌بند. **پذیرش سرویس Push با نمایش در OS متفاوت است.**
- بازیابی: با پنل قدیمی و جدید هم‌زمان، قطع Fleet برای چند دقیقه، restart watcher، ارتقای Worker و بازگشت نسخه، قطع serve، حذف کلید قبلی بعد از migration، SW قدیمی و UI جدید، نصب آفلاین و انقضای session معمولی پس از ۳۰ روز با شبیه‌سازی ساعت. بررسی عدم پاک شدن login، subscription، pending و history و عدم flood.

### فرمان‌های پایه

از ریشهٔ مخزن، پس از تغییر رفتار کاربر `version.json` را طبق قرارداد پروژه افزایش بده. علاوه بر تست‌های جدید، دستورات زیر را اجرا و نتیجه را ثبت کن:

```bash
./venv/bin/python scripts/sync-versions.py
./venv/bin/python -m unittest discover -s tests
```

داخل `fleet/` با منابع **محلی تست**:

```bash
npm ci
npm run build
npx wrangler d1 migrations apply INBOX_DB --local
npm test
npx tsc --noEmit
npx wrangler deploy --dry-run --outdir /tmp/opencode/fleet-inbox-dryrun
node --check public/sw.js
node -e 'const fs=require("node:fs");for(const m of fs.readFileSync("public/index.html","utf8").matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi))if(m[1].trim())new (require("node:vm").Script)(m[1])'
```

`npm test` را طوری توسعه بده که تست‌های جدید را واقعاً اجرا کند؛ تست مرورگر و تست نصب systemd را جدا به CI اضافه کن. `git diff --check`، بررسی خروجی build و وضعیت فایل‌ها قبل از تحویل. README، `docs/API.md`، `docs/CONFIG.md`، `docs/OPERATIONS.md`، `fleet/README.md` و `fleet/CLOUDFLARE.md` را با نصب، عیب‌یابی، هزینه، rotate و rollback به‌روز کن.

## ۱۴. استقرار و تحویل به مالک

1. تحویل کد را از انتشار واقعی جدا کن. workflow فعلی روی push می‌تواند Fleet و پنل‌ها را منتشر کند؛ قبل از push مقصد، migration و کنترل rollout را بررسی کن. با مجوز محیط مقصد ابتدا staging، سپس backup، ساخت binding و secrets پایدار، migration و Fleet سازگار با نسخهٔ قبلی با flags خاموش. UI و SW را هم‌نسخه منتشر کن.
2. یک پنل canary بدون کار فعال انتخاب کن. `panel-update.sh` روی `origin/main` reset می‌کند؛ ابتدا تغییرات محلی را حفاظت و نسخهٔ منتشرشده را تأیید کن. worker و Session فعال را پیش از هر restart بررسی کن. watcher را فعال، pair و وضعیت ingest را verify کن. روی `fleet.example.com` با دو دستگاه، یک پاسخ، یک سؤال، یک خطا، Snooze، Done و Open واقعی را امتحان کن. سپس گروهی بقیه، نه rollout هم‌زمان کور.
3. مسیر عیب‌یابی: «Inbox هم خالی» → capability، watcher، outbox، ساعت و امضا، D1 cursor؛ «Inbox پر ولی اعلان نیست» → prefs/presence/quiet، subscription، delivery، مجوز OS؛ «کلیک پروژهٔ اشتباه» → mapping location، router نسخه، policy SSO؛ «ورود از بین رفت» → origin، cookie، epoch، refresh، تنظیمات نصب. هیچ‌وقت با خاموش کردن TOTP مشکل ورود را حل نکن.
4. rollback: ارسال را متوقف کن، ثبت محلی ادامه یابد؛ Worker و assets و pointer سازگار قبلی را برگردان، SW اصلاحی با همان URL منتشر کن، schema افزایشی و کلیدها را نگه دار. در ناسازگاری پنل فقط watcher را متوقف و نسخهٔ سالم را طبق عملیات برگردان. پس از رفع مشکل reconcile و تخلیهٔ کنترل‌شده با یک digest، نه تکرار تمام پیام‌ها.
5. تحویل نهایی شامل فهرست فایل‌ها و نسخه‌ها، جدول سرورها و providerهای واقعاً پوشش داده‌شده، نتایج تست و latency، هزینه و محدودیت‌های باقی‌مانده، راهنمای نصب گوشی/کامپیوتر و لغو دستگاه و فهرست کارهای نیازمند مالک است. اجازهٔ Push، نصب از Home Screen، تأیید TOTP و دسترسی Cloudflare لازم را جعل یا دور نزن. اگر محیط یا دستگاه لازم موجود نیست وضعیت را صریح «نیازمند تأیید» بنویس.

### منابع مرجع برای عامل اجرا

- [OpenCode V2 API](https://opencode.ai/docs/api) و [قرارداد OpenAPI](https://opencode.ai/docs/openapi.json)؛ نسخهٔ runtime مقدم است.
- [OpenCode client و محدودیت replay](https://opencode.ai/docs/build/client)
- [Cloudflare D1](https://developers.cloudflare.com/d1/)، [Durable Objects Alarms](https://developers.cloudflare.com/durable-objects/api/alarms/) و [Workers Static Assets](https://developers.cloudflare.com/workers/static-assets/)
- [Push API](https://developer.mozilla.org/en-US/docs/Web/API/Push_API)، [Service Worker](https://developer.mozilla.org/en-US/docs/Web/API/Service_Worker_API)، [Web Push روی iOS](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/)
- [Telegram Bot API](https://core.telegram.org/bots/api) و [ntfy publishing](https://docs.ntfy.sh/publish/)
