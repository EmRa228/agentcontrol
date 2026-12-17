# دستور اجرای AgentControl و Fleet — از تغییر کد تا آزمون و تحویل

ریشه: `/opt/agentcontrol` | مبنای بررسی: `c90456c` | زبان گزارش: فارسی | زبان پیش‌فرض UI: انگلیسی، مطابق محصول فعلی

## ۰. این متن را به‌عنوان دستور کار اجرا کن

مالک، تمام A1–A7 و F1–F7 و اصلاحات زیر را پذیرفته است. خروجی تو باید **کد کارا، تست، مستندات و گزارش واقعی** باشد. این فایل برنامه است، هیچ تیک آن شاهد انجام کار نیست. از فاز ۰ به ترتیب پیش برو؛ پس از هر فاز موفق بدون درخواست انتخاب دوباره ادامه بده. اگر تنها به بخشی از متن دسترسی داری ابتدا بخش ۰، فاز جاری و دو بخش آخر را بخوان. هنگام کمبود context، وضعیت و گام بعدی را در `docs/IMPLEMENTATION_PROGRESS.fa.md` ثبت کن تا مدل بعدی از همان نقطه ادامه دهد. اگر به سرویس خارجی یا دسترسی عملیاتی نیاز داری، تست محلی با نمونه مصنوعی را انجام بده، مانع واقعی را ثبت کن و فازهای مستقل را ادامه بده.

| ترتیب | خروجی قابل تحویل | وابستگی |
|---|---|---|
| ۰ | خط مبنا و محیط تست جدا | — |
| ۱ | تیک‌های واقعی Cursor/OpenCode و حالت فقط OpenCode | ۰ |
| ۲ | حفظ اطلاعات ورود F1 و کپی مستقیم بدون Saved entries | ۰،۱ |
| ۳ | ساختار جدید تنظیمات و داشبورد، A7/F7 | ۱،۲ |
| ۴ | بکاپ قابل بازیابی A1/A4/A5 | ۰ |
| ۵ | مدیریت همزمان و استقلال سرویس‌ها A2/A3 | ۱ |
| ۶ | انتشار امن OpenCode و توضیح نسخه‌ها | بخش UI و جلوگیری از آپدیت نامعتبر فوراً؛ تعویض سرویس پس از ۵ |
| ۷ | ذخیره‌سازی Fleet، عملیات گروهی و Canary، F3/F6/F2 | ۲،۵؛ قبل از rollout گروهی |
| ۸ | گردآوری داده و هشدارهای معتبر A6/F4/F5 | ۴،۵،۷ |
| ۹ | آزمون یکپارچه، آمادگی انتشار، گزارش | همه |

**قواعد اجرا**

- ابتدا `AGENTS.md`، `git status --short --branch` و `git rev-parse HEAD` را بخوان. به نام توابع ارجاع بده؛ شماره خط و نسخه‌ها ثابت نیستند. هنگام بررسی `scripts/opencode-web-2.4.5.patch` محلی و untracked بود؛ تغییر، حذف یا stage نکن. فقط فایل‌های مرتبط هر فاز را بخوان. قبل از تغییر رفتار، سناریوی شکست را با تست ثبت کن.
- کد در حال استفاده روی میزبان است. روی شاخه/کپی تست ایزوله کار کن؛ به‌ویژه JS و template روی پنل زنده بلافاصله دیده می‌شوند. از داده، HOME، پورت و دیتابیس آزمایشی استفاده کن. بدون مجوز جداگانه برای انتشار، push، deploy، restart سرویس‌های واقعی، reset، مهاجرت واقعی، حذف داده و ارسال پیام واقعی انجام نده. دستور rollout را مستند کن. CI روی push ممکن است deploy کند.
- Flask، systemd میزبان، Cloudflare Worker و JS فعلی حفظ شوند. تغییر framework، Docker کردن پنل، بازنویسی یکجای محصول و تغییر namespace/نام/ID پروژه‌ها ممنوع. هر فاز diff کوچک قابل بازگشت، آزمون مرتبط و یادداشت مهاجرت داشته باشد.
- مسیرهای احراز هویت، TOTP، setup token، نقش‌ها، same-origin، CSP، حفاظت `/oc/` و loopback را حفظ کن. هر mutation جدید کنترل نقش سمت سرور و audit با شناسه، نتیجه و زمان، بدون payload محرمانه داشته باشد. هیچ secret، URL دارای توکن، header، session، متن چت یا لاگ خامی وارد UI تشخیصی، Git، عکس، گزارش یا job نشود.
- وضعیت مشترک عملیات: `queued → running → verifying → succeeded | partial | failed | rolled_back | cancelled`؛ اگر وضعیت مقصد معلوم نیست `unknown`، نه موفقیت. پاسخ ۲۰۲ فقط پذیرش است. job شامل `id, kind, target_ids, created_at, updated_at, stage, per_target, error_code`؛ زمان UTC، خطای قابل اقدام و پاک‌سازی‌شده. عملیات تکراری با کلید idempotency و قفل سمت سرور کنترل شود. این قرارداد مشترک است؛ برای کلیک ساده job نساز.

## فاز ۰ — خط مبنا

`docs/DEVELOPMENT.md` و در هر فاز فقط راهنمای مرتبط را بخوان. نسخه‌ها، package scripts، CI، unitها و مسیرهای فعلی را با checkout تطبیق بده. تست Python و TypeScript بخش ۹ را برای خط مبنا اجرا کن. روی داده ساختگی (دو پروژه، یک Worker فعال، سه سرور healthy/paused/auth-required) از دسکتاپ و موبایل عکس قبل بگیر. درخواست‌ها و زمان پاسخ را ۶۰ ثانیه با یک و سه تب ثبت کن. هیچ خطای قبلی را به اصلاح خودت نسبت نده.

## فاز ۱ — Cursor خاموش یعنی محیط فقط OpenCode

**علت پیدا شده:** در `static/panel.js`، listener سراسری `click` برای `[data-action]`، `preventDefault()` می‌کند و برای checkbox بدون `data-arg` تابع را بدون `el` صدا می‌زند؛ `toggleCursorEnabled(el)` به `el.checked` نیاز دارد. `renderProjectActions` فقط لینک Cursor را شرطی می‌سازد؛ Start/Stop/Restart/Logs و OpenCode مستقل از تیک ساخته می‌شوند. `boot` هم نبود کلید Cursor را مانع ورود می‌داند. بسته `/api/fleet/bundle` فلگ‌ها را ندارد.

1. در `templates/index.html` به‌جای `data-action` برای هر دو checkbox از `data-feature-flag` استفاده کن. در JS فقط یک listener تفویض‌شده `change` با `event.target.checked` و allowlist دو کلید؛ کلیک label و Space پشتیبانی شود. هنگام ذخیره کنترل pending، درخواست همزمان تکراری ممنوع، پاسخ موفق منبع حقیقت؛ شکست = بازگرداندن آخرین مقدار تأییدشده و خطای درجا. پاسخ GET قدیمی نباید POST جدید را خنثی کند.
2. `panel/routes/settings.py`، `app.py:save_config_patch` و config: خواندن و پیش‌فرض‌ها را یکجا کن؛ POST `/api/settings/flags` فقط boolean واقعی، برای کلید نامعتبر/رشته `"false"` خطای ۴۰۰؛ نوشتن با قفل، فایل موقت هم‌مسیر، حفظ مجوز، replace اتمیک و سپس به‌روزرسانی حافظه. سایر گزینه‌ها حفظ شوند. GET و POST هر دو فلگ نهایی را برگردانند. داده قدیمی فاقد کلید = رفتار قبلی روشن.
3. پیش از اولین رندر فلگ معتبر را از bootstrap احراز‌شده بگیر؛ هنگام انتظار دکمه عملیاتی حدسی نشان نده. پس از ذخیره، بلافاصله حتی با modal باز از state رندر کن. در پاسخ refresh سبک پنل و `panel/routes/system.py:api_fleet_bundle` فیلد `features:{cursor_enabled,opencode_enabled}` بده. در `fleet/src/index.ts` از snapshot تا cache، recent و refresh تک سرور حفظ کن. سیاست **به‌ازای هر سرور**؛ پنل قدیمی بدون features = legacy، خطای خواندن را legacy فرض نکن. زمان آخرین دریافت مشخص باشد.
4. یک تابع قابلیت‌سنجی در هر frontend برای تمام ورودی‌ها: کارت، جدول، منوی بیشتر، context menu، جزئیات، recent، جستجو، modal شروع، میانبرها، callbackهای تأخیری و `refreshActionButtons` در Fleet. هنگام خاموشی Cursor هیچ Cursor/Open Cursor، Start/Stop/Restart، Logs مخصوص Worker، Ready، مدل/کلید/آپدیت Cursor، تنظیم شبکه مختص آن یا CTA نصب نمایش داده نشود. درخواست پس‌زمینه مختص آن و بازکردن خودکار پس از ready را لغو کن. کارهای خنثی پروژه مانند Git details، Hide، Terminal عمومی و مدیریت سرور بمانند. OpenCode نیز متقارن؛ هر دو خاموش = پروژه‌ها قابل مشاهده و یک لینک `Enable integrations`. سوییچ‌ها همیشه در Settings → Integrations باقی بمانند.
5. خاموش‌کردن integration قابلیت UI است، نه حذف تنظیمات یا تغییر مجوز API. Worker یا chat فعال را نکش؛ قبل از خاموشی تعداد فعال و ادامه اجرا را توضیح بده. برای مدیریت مجدد همان سوییچ را روشن کنند. عملیات شروع جدید و مسیرهای خودکار مربوط در پنل و Fleet با وضعیت تازه کنترل شوند؛ درخواست stale از UI پاسخ `409 integration_disabled` بگیرد. API توقف مدیریتی موجود برای بازیابی و مانیتورینگ پردازش فعال حفظ شود؛ در UI خاموش دکمه ندارد. ورود پنل، فایل پروژه و نشست فعال `/oc/` مستقل بمانند.
6. `panel/routes/auth.py` هر دو status و `static/panel.js:boot/showApp` و gateهای template را هماهنگ کن. پس از ورود معتبر، نبود کلید فقط شروع Cursor را محدود کند؛ مسیر `Continue with OpenCode only` در راه‌اندازی، فلگ Cursor را از مسیر مجاز ذخیره کند. فعال‌سازی مجدد بدون کلید کاربر را به فرم همان integration ببرد. هیچ تغییر در الزام رمز، setup token یا TOTP.

**قبولی:** تست مرورگر هر چهار ترکیب × کلید موجود/غایب، کلیک، label، Space، خطای ذخیره، GET دیررس، بستن تنظیمات، دو چرخه polling، reload، تب دوم و Fleet با دو سرور متفاوت. در حالت فقط OpenCode بازکردن واقعی پروژه بدون کلید Cursor ممکن و شمار درخواست start/ready جدید Cursor صفر باشد. تست Python برای دوام روی بارگذاری مجدد config، نقش و داده نامعتبر. فقط وجود متن در HTML تست کافی نیست.

## فاز ۲ — Fleet: یک مسیر برای کپی OpenCode + حفاظت از اعتبارنامه‌ها

### F1 را اول انجام بده

`fleet/src/index.ts:readServers/writeServers/touchServerAccess` در خطای decrypt مقدار خالی می‌سازد و بازنویسی کل آرایه می‌تواند مقدار اصلی را نابود کند. خواندن رکورد خام را از بازکردن secret برای یک درخواست جدا کن. خطای parse، نبود کلید برای ciphertext یا کلید اشتباه = `credential_error` یا `registry_error`، نه password خالی یا registry خالی. در شکست، اصل بایت‌های رمز‌شده را دست‌نخورده نگه دار. تغییر نام، pause، touch یا migrate URL نباید secret جدید بنویسد. بازنویسی secret فقط هنگام تغییر صریح و معتبر. در حالت حفاظت فعال، بدون کلید معتبر ذخیره plaintext ممنوع؛ وضعیت legacy را واضح نشان بده. چرخش کلید: خواندن کلید قدیم و جدید، مهاجرت نسخه‌دار، راستی‌آزمایی شمار و قابلیت خواندن، سپس بازنشستگی کلید قدیم. تست با کلید مصنوعی اشتباه → touch/pause → کلید درست، داده اولیه باید سالم بماند.

### جریان نهایی

`fleet/public/index.html`، `fleet/src/{index,settings}.ts`، `panel/routes/settings.py`، `opencode_panel.py`، `docs/SHARED_SETTINGS.md`. جای `Shared settings` فقط `Copy OpenCode settings` با یک صفحه/کشو. از منوی هر سرور `Copy from this server` همان صفحه را با مبدأ آماده باز کند. از فرم اصلی هم قابل دسترسی باشد.

```text
Copy OpenCode settings                               ×
1  From       [ Search or choose server            ▾ ]  Connected
2  What       [ ] Provider keys & defaults   [ ] OpenCode config
              [ ] Model preferences          [ ] Accounts  0/3
                  [ ] OpenRouter · Work      [ ] OpenAI · Personal
3  To         [ Search servers ]   Select eligible · Clear     2 selected
              [✓] Berlin   [✓] Paris   [–] Oslo — Sign in required
Review        Berlin + Paris · 2 items · Restart: Off
              [Cancel]                           [Copy to 2 servers]
Result        Berlin ✓ Applied   Paris ! Sign in → Retry failed
```

- فقط یک فرم کوتاه با ترتیب بالا، خلاصه و CTA چسبان، بدون wizard چندصفحه‌ای. تغییر مبدأ preview قبلی و انتخاب آیتم‌ها را پاک کند؛ fetch قبلی abort و پاسخ دیررس نادیده گرفته شود. اگر تنها یک مبدأ مجاز وجود دارد انتخاب خودکار مجاز است. هیچ مقصد یا secret از پیش انتخاب نشود. انتخاب همه فقط آشکار و با شمار دقیق محدوده؛ فیلتر نباید انتخاب پنهان مبهم بسازد. مبدأ، paused، غیرقابل‌دسترسی، فاقد مجوز و نسخه ناسازگار غیرقابل انتخاب با علت و راه رفع باشند.
- از GET موجود `/api/fleet/settings/preview` و POST `/api/fleet/settings/transfer` استفاده کن. preview فقط metadata پالایش‌شده؛ داده واقعی از پنل مبدأ در حافظه Worker به پنل مقصد، نه مرورگر، cache، KV، job یا log. UI فرم دستی، Save entry، Saved shared entries، Pull، Push و Delete مربوط به entry و فراخوانی پس‌زمینه آن‌ها را بردار. APIهای قدیمی entry را برای یک دوره سازگاری مستند و deprecated کن؛ داده KV قبلی را خودکار پاک نکن. بعد از دوره فقط طبق تصمیم مالک حذف شوند. این تغییر به Proxy push مربوط نیست.
- قرارداد نمونه (نام مقادیر فرضی است):

```json
{"server":"src","servers":["dst"],"items":{"components":["model_store","opencode_credentials"],"credential_ids":["id1"]},"restart_serve":false}
```

- برای transfer سخت‌گیر باش: `parseSelection/filterPayload` اکنون در نبود selection می‌تواند همه چیز را انتخاب کند. در **همین مسیر** قبل از فیلتر، components صریح غیرخالی از چهار نوع `opencode_secrets, opencode_json, model_store, opencode_credentials` الزامی؛ برای credentials شناسه‌های صریح غیرخالی و موجود در مبدأ. مقصدهای تکراری dedupe، مبدأ=مقصد یا فهرست خالی رد؛ سمت سرور نیز eligibility را بررسی کن. شکل نامعتبر هرگز به «همه» تبدیل نشود. اگر آیتم انتخابی دیگر موجود نیست یا حساب‌ها قابل خواندن نیستند، کپی ناقص را موفق اعلام نکن؛ preview تازه بخواه.
- خلاصه قبل از اقدام به زبان ساده بگوید هر گروه merge یا replace است؛ مطابق رفتار واقعی پنل، مخصوصاً `opencode_json` که ممکن است اطلاعات حساس داشته باشد. انتخاب جزئی را برای فیلدهایی که backend به صورت گروهی می‌نویسد جعل نکن. پیش‌فرض restart خاموش، با توضیح قطع نشست در صورت انتخاب. فقط داده OpenCode؛ تنظیمات پنل، رمز، TOTP، توکن، نشست، شبکه میزبان، فلگ‌ها و Cursor منتقل نشوند. قوانین merge فعلی حفظ؛ credential فقط از API loopback `/api/credential`، نه SQLite مستقیم یا `auth.json`. هرگز OAuth قبلی را برای جایگزینی حذف نکن.
- پاسخ موفق فقط با JSON معتبر و قرارداد تأیید پنل؛ `200 HTML` یا body خالی success نیست. در هر مقصد «اعمال شد / بخشی اعمال شد / خطا» و اقدام بعدی؛ retry فقط ناموفق‌ها، با حفظ انتخاب و بازاعتبارسنجی مبدأ. پاسخ خام مقصد را به مرورگر پاس نده. نتیجه‌ها با متن امن نمایش داده شوند.

**قبولی:** کپی یک حساب از دو حساب به دو مقصد، یکی قطع، retry بدون اجرای تکراری مقصد موفق و بدون duplicate OAuth. آزمایش مبدأ سریع A→B، selection خالی/نامعتبر، سرور paused، restart خاموش، preview بدون secret با مقدار sentinel، عدم درخواست entry و عدم تغییر داده غیرمنتخب. `tests/test_settings_sync.py` و تست Worker + مرورگر.

## فاز ۳ — معماری اطلاعات و ظاهر نهایی A7/F7

اصل: **هر تنظیم یک جای ویرایش**؛ میانبرها به همان view با همان state برسند. فهرست تنظیمات در header و داخل Settings تکرار نشود. پرهیز از modal روی modal و صفحه بلند شبیه تصویر فعلی. زبان و جهت UI فعلی حفظ شود.

| سطح | ترتیب و محل نهایی |
|---|---|
| AgentControl اصلی | نام سرور، سلامت و زمان آخرین داده، جستجوی پروژه، Refresh، Settings، منوی حساب. اخطارهای قابل اقدام بالای پروژه‌ها. پروژه‌ها مرکز صفحه، خلاصه منابع کنار/زیر، تاریخچه با یک کلیک. Terminal در Tools و Hidden در فیلتر Projects. |
| Settings پنل | ۱ Integrations (دو سوییچ، وضعیت و Configure) → ۲ Network (مسیر هر ابزار، Bridge/Proxy pool/Xray، تعریف هر منبع فقط یک بار) → ۳ Backups (سلامت، تاریخچه، تنظیمات، Verify) → ۴ Alerts → ۵ Security (Password/TOTP، Sessions، API tokens، Audit) → ۶ Maintenance (آپدیت پنل و پیوند به وضعیت نسخه هر ابزار) → ۷ Appearance. |
| OpenCode در Integrations | وضعیت واقعی و یک عمل پیشنهادی؛ بعد مدل پیش‌فرض و Providers، نشان `Configured` و Change مجزا، ورودی خالی کلید را پاک نکند؛ حساب‌های قابل مدیریت در OpenCode با لینک همان‌جا. پایین: Network summary → مسیر مربوط در Network. Remote URL، مسیر فایل، لاگ و Restart در Advanced. بخش نسخه فقط یک بار مطابق فاز ۶. |
| Cursor در Integrations | وضعیت، کلید، مدل و نسخه؛ مسیر شبکه فقط summary و لینک همان Network. خاموش = فقط سوییچ و شرح کوتاه. |
| Fleet اصلی | Search، Add server، Copy OpenCode settings، Refresh، Settings، حساب. فیلترهای Needs attention / Offline / Sign in / Backup / Updates / Paused با شمار؛ سپس Servers و Recent projects قابل جمع‌شدن. بدون سرور: یک CTA افزودن. |
| Fleet Settings | Operations (تاریخچه و Update panels، به‌روزرسانی Fleet UI با برچسب جدا) → Network distribution (Proxy push با مقصد و review) → Alerts → Fleet security → Appearance. امنیت Fleet با ورود هر سرور مخلوط نشود. |
| جزئیات سرور Fleet | وضعیت و زمان، اقدام رفع مشکل، پروژه‌ها و منابع؛ More شامل Copy from، Re-authenticate، Pause/Resume و Remove با تأیید. Add و Re-auth یک فرم مشترک با حالت مجزا، بدون نمایش secret قبلی. |

- دسکتاپ: نمای تنظیمات با navigation ثابت و یک محتوای فعال، عرض خوانا و footer ثابت بدون پوشاندن ورودی. موبایل: تک‌ستونه، بازگشت به همان فهرست/scroll، دکمه لمسی حداقل ۴۴px. مسیر داخلی مانند `#settings/integrations/opencode` بدون داده حساس، Back/Escape، focus trap و بازگشت focus. فرم تغییرکرده قبل از خروج هشدار دهد؛ polling مقدار کاربر را ننویسد. در هر بخش فقط یک عمل اصلی؛ autosave فقط toggleها با وضعیت ذخیره، فرم‌ها Save changes/Cancel محلی.
- تصویر فعلی کارت تقریباً سیاه با متن و دکمه تیره در تم روشن دارد. background، surface، border، text، muted، input، disabled، focus را از tokenهای تم بگیر؛ رنگ ثابت کارت حذف. label دائمی بالای ورودی نه placeholder تنها. کنتراست متن عادی حداقل ۴٫۵:۱، کنترل ۳:۱، رنگ تنها علامت خطا نباشد. برای وضعیت‌ها loading/empty/error/stale، retry محلی، زمان آخرین موفقیت و `aria-live`؛ موفقیت کوتاه، خطا تا رفع بماند. عبارت مرورگر `Not secure` مستقل از رنگ UI است؛ در staging اعتبار TLS/hostname را جدا بررسی کن و از تصویر علت قطعی نتیجه نگیر.
- اول renderer/state و اجزای مشترک (فرم، وضعیت، jobs، dialog، fetch/error) را استخراج کن، سپس هر view را منتقل و کد/ID/listener قبلی را حذف کن. `app.py` به‌تدریج serviceهای workers، system_info/docker_stats، updates و auth helpers؛ قرارداد blueprint و `panel/routes/_live.py` و mockهای تست حفظ شوند. پنل JS خارجی CSP-safe با delegation روی لیست پویا، بدون inline handler. در Fleet ماژول‌های registry/health/jobs/routes و viewها را جدا کن؛ build قطعی از منبع واحد به همان `fleet/public/index.html` تک‌فایل inline لازم برای KV و CI. ترتیب build قبل از deploy و sync KV، تست عدم اختلاف خروجی. از دو منبع دستی HTML و تغییر framework پرهیز کن.

**قبولی:** در عرض‌های ۳۶۰، ۷۶۸ و ۱۴۴۰، تم روشن و تیره، بدون scroll افقی صفحه، متن نامرئی، دکمه مرده یا فرم تکراری. تست صفحه‌کلید، Back، reload، داده ذخیره‌نشده، نام طولانی و خطای شبکه. از داشبورد تا سوییچ‌ها حداکثر دو انتخاب؛ از Fleet تا فرم Copy یک کلیک. عکس قبل/بعد ساختگی و فهرست محل جدید کنترل‌های قدیمی تحویل بده.

## فاز ۴ — بکاپ A1/A4/A5

مسیرها: `scripts/backup.py`، `panel/backup_config.py`، `panel/routes/backup.py`، `panel/db.py`، `app.py:panel_health_snapshot`، `panel/monitor.py`، unit/timerها. `docs/CONFIG.md` و بخش Backup در `docs/OPERATIONS.md` را تطبیق بده.

1. `run()` در مبنا stdout و stderr را ترکیب و فقط ۴۰۰۰ کاراکتر آخر را برمی‌گرداند؛ آن را فقط برای diagnostics محدود استفاده کن. `run_bytes(capture_output=True)` برای dumpها حذف شود. stdout مستقیم به فایل موقت همان filesystem، stderr جدا و محدود/پاک‌شده، timeout و جمع‌کردن فرآیند، بررسی exit، اندازه و صحت، fsync و atomic rename؛ روی خطا فایل ناقص کنار گذاشته و آخرین نسخه سالم حفظ شود. مجوز پوشه ۰۷۰۰، فایل ۰۶۰۰؛ نام دیتابیس را به نام فایل امن و بدون برخورد نگاشت کن.
2. PostgreSQL: globals کامل و فهرست کامل با خروجی ماشین‌خوان بدون بریدن/مخلوط‌شدن stderr؛ همه non-templateها از query، بدون حذف دیتابیس واقعی با پیشوند template؛ `pg_restore --list` و restore نمونه. MariaDB/MySQL همه DBها، پارامتر خالی نده، credentials از روش امن مورد پشتیبانی ابزار، نه argv/لاگ. MongoDB: حذف `--db admin` برای dump کامل، auth database جدا، آرگومان‌های معتبر و بدون fallback بی‌اعتبار؛ archive gzip را بازیابی آزمایشی کن. Redis: به‌جای sleep ثابت، خطای پروتکل و پایان BGSAVE تازه و موفق را با INFO persistence/LASTSAVE و deadline بررسی کن، وجود RDB جدید و پوشش واقعی در snapshot را اثبات کن.
3. `dump_dir/<UTC-run-id>/<container>/` با manifest زمان، engine، تعداد، اندازه، checksum و نتیجه بدون secret. `prune_dumps` فقط run شناخته‌شده و منقضی طبق manifest، **پس از** snapshot موفق و verify؛ run جاری، آخرین سالم، پوشه قدیمی/ناشناخته و symlink حذف نشوند. خطای کشف Docker با «هیچ دیتابیسی لازم نیست» یکی نشود. اگر دیتابیس مورد انتظار نیست، گزارش صریح.
4. `snapshot_agentcontrol_state` در مبنا فقط `/etc/agentcontrol` را archive می‌کند؛ برای `panel.db` و `sessions.db` موجود با SQLite backup API سازگار با WAL کپی سازگار، integrity check و آرشیو محافظت‌شده بساز. شکست snapshot اجباری شکست بکاپ است. paths/excludes مؤثر Restic باید dump و snapshot همین اجرا را پوشش دهند؛ شناسه snapshot این run را بگیر و وجود فایل‌های مورد انتظار را در همان snapshot بررسی کن. `snapshots --latest 1` اثبات بازیابی نیست. restore دوره‌ای در محیط موقت جدا با مقایسه نمونه، نه روی سرویس زنده.
5. وضعیت `daily.last_attempt, daily.last_success, daily.last_result, verify, maintain, running` جدا، history در `backup_runs` و خلاصه اتمیک با سازگاری خواندن فایل قدیمی. از verify/maintain قدیمی موفق، daily موفق نساز. جدول تصمیم واحد برای UI، health، exit و اعلان:

| نتیجه | وضعیت |
|---|---|
| همه الزامی‌ها + snapshot و بررسی موفق | ok؛ تنها حالت پیشروی last_success روزانه |
| بخشی از dumpها ناموفق ولی snapshot معتبر | partial، حداقل warning و خروج غیرصفر؛ نمایش دقیق موارد |
| همه ناموفق، snapshot/Restic ناموفق حتی با چند dump موفق | failed/critical |
| verify یا maintain | فقط نتیجه خودش؛ حادثه daily را resolve نکند |
| running قدیمی، بدون موفقیت یا موفقیت کهنه | تشخیص عملیات گیرکرده و هشدار طبق آستانه تنظیم‌شده، سن از آخرین موفقیت |

**تست:** `tests/test_backup*.py`، خروجی بالای ۴۰۰۰، stderr حاوی هشدار، dump مصنوعی ۲۵۶MiB با افزایش RSS فرآیند Python کمتر از ۶۴MiB، دیسک پر/timeout، Redis کند، Mongo با دو DB برنامه، پوشه قدیمی با فایل تازه، restic ناموفق همراه partial، verify موفق بعد daily شکست‌خورده، بازیابی SQLite با WAL و بازیابی واقعی در repo تست. نبود ابزار restore = `BLOCKED` برای آن سناریو، نه PASS.

## فاز ۵ — Worker و OpenCode مستقل A2/A3

- `app.py:start_worker/stop_worker/restart_worker/reconcile_state`، `panel/db.py:replace_workers`، `panel/routes/workers.py`، `opencode_panel.py`، install/update و unitها. تغییر معمول یک پروژه نباید `DELETE FROM workers` و جایگزینی کل لیست باشد. upsert/delete شرطی بر اساس شناسه و generation؛ قفل بین‌پردازشی هر پروژه برای start/stop/restart، رزرو پورت بدون برخورد، بدون نگه داشتن transaction در انتظار شبکه. reconcile قدیمی اجازه حذف نسل جدید ندارد.
- وضعیت `starting/running/stopping/stopped/failed/unknown`، readiness از `/readyz` و تطبیق unit، نه PID تنها. Stop تا خروج تأییدشده یا timeout صبر کند؛ تا آن زمان رکورد حذف و restart آغاز نشود. sleep ثابت ۰٫۶ ثانیه حذف. از ارسال signal به PID بازیافت‌شده جلوگیری کن. توقف عمدی و idle release طبق سیاست فعلی معادل crash نباشد.
- unit مستقل `agentcontrol-worker@.service` با instance امن بر اساس UUID فعلی و helper برای نگاشت پروژه، `agentcontrol-opencode.service` مستقل از پنل. بدون `PartOf`/اتصال چرخه عمر به restart پنل؛ حفظ worker name/namespace، data dir، cwd، log، env، proxy، timeout بیکاری، OpenCode loopback 4096 و Basic auth. secret در command line یا unit عمومی ننویس. Restart محدود فقط روی شکست ناخواسته؛ stop عمدی، idle و reboot بدون سیاست صریح سبب start خودکار نشوند. مسیرهای start/stop پنل و نصب/بازیابی به یک مدیر فرآیند واحد برسند.
- مهاجرت مرحله‌ای: unitها را نصب و verify کن، اگر پردازش legacy فعال است تا پنجره بدون کار صبر کن، هم‌زمان دو مالک ایجاد نکن. `systemctl restart agentcontrol` روی cgroup قدیمی می‌تواند نشست را قطع کند. پیش از اولین restart، نبود Worker و نشست فعال یا پنجره مجاز لازم است. rollback به مدیر قبلی فقط پس از توقف کنترل‌شده مالک جدید و تطبیق وضعیت. ترتیب Caddy، TLS front و پورت‌ها حفظ و `docs/OPERATIONS.md` و `docs/ARCHITECTURE.md` به‌روز شوند.

**قبولی:** تست همزمان start دو پروژه، دوبار start یک پروژه، stop کند، PID نامعتبر، reconcile همزمان، crash/idle و نام خاص. `systemd-analyze verify` و در VM تست systemd، restart پنل با Worker و نشست ساختگی فعال: همان PIDهای مستقل، readiness و اتصال مستقیم سرویس حفظ شوند؛ سمت مرورگر reconnect پروکسی را جدا بسنج و قطع احتمالی SSE را پنهان نکن.

## فاز ۶ — همیشه تازه‌ترین **نسخه تأییدشده** OpenCode

**معنی تصویر:** `installed 2.4.1` نسخه فایل اجرایی، `web 2.4.1` نسخه رابط وب سفارشی، `latest 2.5.1` آخرین انتشار بالادستی در زمان عکس و `target 2.4.6` پین مخزن در زمان بررسی است. نسخه اجرای زنده را جدا اندازه بگیر. پچ تغییرات لازم frontend برای یکپارچگی با پنل است. `no patch yet` یعنی پچ متناظر محلی پیدا نشده؛ مسیر عادی `scripts/update-opencode.sh` پیش از build خطا می‌دهد. `--reuse-patch` فقط آزمایش توسعه در CI؛ وجود patch یا موفقیت apply به‌تنهایی تأیید نیست. تفاوت با pin دلیل اجبار به نصب یا downgrade نیست؛ `web_install_required()` فعلی وجود binary و index را می‌سنجد. اعداد مثال را hardcode نکن.

### ۶الف — اقدام فوری

- `panel/routes/opencode.py`، `opencode_panel.py`، `static/panel.js:check…/updateOpencodeVersion` و قالب. به‌جای Check، Update و Upgrade تکراری یک کارت با `Running`, `Latest verified`, `Upstream`, `Last checked` و تنها یک CTA متناسب. `Check again` فرعی و جزئیات binary/web/pin/build/log در Advanced. نمونه: `Running 2.4.1 · Healthy`، `2.5.1 is not verified for this panel yet. Your current version stays active.` اگر ۲٫۴٫۶ واقعاً تأیید شده بود فقط `Prepare 2.4.6`. ناشناخته/خطای بررسی ≠ up to date. اختلاف نسخه runtime با فایل یا web هشدار مستقل، بدون انسداد جفت سالم.
- GET `/api/opencode/versions` فیلدهای قبلی را حفظ و `running, verified, eligible, reason_code, checked_at` اضافه کند. مقایسه نسخه عددی stable و بزرگ‌تر، نه `!=`. POST `/api/opencode/update` فقط admin، نسخه مشخص تأییدشده برای همین معماری/پنل، بررسی مجدد سمت سرور و خطای قابل توضیح در نبود آن؛ ورودی خالی به آخرین upstream فرستاده نشود. قفل مشترک نصب/آپدیت/restart/cleanup و مسیرهای معادل Fleet و shell. status ماندگار با job id و امکان ادامه مشاهده بعد reload.

### ۶ب — تأیید و تعویض

1. `scripts/opencode-versions.sh`، `install-opencode.sh`، `build-opencode-web.sh`، `update-opencode.sh` و `cleanup-builds.sh` را هماهنگ کن. CI زمان‌بندی‌شده روزانه stable جدید را کشف، منبع/commit و digest هر معماری پشتیبانی‌شده، Bun پین‌شده، patch متناظر و build را در محیط جدا آزمایش کند. اگر پچ نیازمند کار دستی است issue/report سازگاری تولید شود؛ هیچ انتشار خودکار تأییدنشده. فقط نتیجه سبز همان ترکیب در manifest مورد اعتماد، امضاشده و قابل بررسی با کلید عمومی پین‌شده (یا manifest همراه release بازبینی‌شده پنل) منتشر شود. شامل نسخه، revision، معماری، hash binary/web/patch، سازگاری نسخه پنل و وضعیت rollback داده. روی میزبان Git pin را برای ثبت نسخه فعال بازنویسی نکن.
2. پیش‌فرض فقط check/notify زمان‌بندی‌شده با cache؛ آماده‌سازی خودکار اختیاری، اعمال با اقدام صریح admin طبق سیاست مخزن. برای «همیشه جدید» تأخیر مرحله تأیید را شفاف کن؛ تازه‌ترین upstream بدون تأیید قابل تضمین نیست. release معیوب قابل تعلیق باشد. قطع GitHub نباید باز کردن نسخه جاری را مختل کند.
3. اسکریپت فعلی Web را **قبل** از دریافت binary عوض می‌کند؛ trap فعلی حفاظت کامل از crash یا شکست بعد از شروع واقعی نیست. stage در مسیر نسخه‌دار مستقل با بررسی فضا، مجوز، digest و منابع؛ build ترجیحاً CI. binary و web با هم در یک release و یک اشاره‌گر `current` اتمیک روی همان filesystem. جفت قبلی تحت `previous` و release فعال/درحال آماده‌سازی از cleanup مستثنا. در مرحله staging به `current` دست نزن.
4. smoke واقعی: serve آزمایشی فقط loopback پورت آزاد، HOME/XDG و داده جدا، نسخه زنده، احراز، index و assets و مسیرهای `/oc/` در پنل تست، session reload، SSE، terminal WebSocket. هرگز دو نسخه را به DB تولید وصل نکن. قبل از تعویض schema migration و برگشت‌پذیری داده را با کپی سازگار و حفاظت‌شده در محیط جدا بسنج؛ بدون مسیر بازگشت معتبر، اعمال را مسدود کن. rollback binary به DB ناسازگار یا restore کور که داده جدید را حذف می‌کند ممنوع.
5. قبل از apply، نشست/کار فعال را بررسی کن؛ در حالت active یا نامعلوم به `Waiting for idle` برو و علت را نشان بده. اعلان امکان قطع کوتاه، جلوگیری از شروع کار جدید طی تعویض، snapshot سازگار در حالت quiescent، ثبت مرحله در journal پایدار، تغییر اشاره‌گر و restart **فقط سرویس OpenCode**. تا تأیید نسخه زنده + web + API و دوره پایداری، موفقیت اعلام نشود. watchdog مستقل در خطا یا timeout جفت قبلی و وضعیت سازگار داده را بازگرداند و health قبلی را بسنجد. پس از crash/reboot از journal ادامه یا rollback کند. اگر rollback نشد `manual_recovery_required`، تلاش حلقه‌ای ممنوع؛ پنل، ورود و مسیر بازیابی مستقل در دسترس بمانند. دستور بازیابی محلی آزمایش‌شده را در Operations بنویس.

**قبولی:** upstream جدید بدون patch، پچ ناسازگار، digest غلط، فضای ناکافی، قطع دانلود، نسخه پایین‌تر، همزمانی install/update، نشست فعال، شکست smoke، توقف اجباری بین مراحل، شکست بعد restart، schema ناسازگار و rollback موفق/ناموفق. در شکست پیش از apply hash و PID فعال ثابت، در شکست پس از apply بازگشت صحت‌سنجی‌شده و در همه حالات پنل مستقل قابل دسترس باشد. پین فعلی را فقط برای نشان دادن موفقیت تغییر نده.

## فاز ۷ — Fleet: ذخیره، عملیات گروهی و انتشار

### F3 — registry

`fleet/src/index.ts`، `auth.ts`، `wrangler.jsonc`، `fleet/CLOUDFLARE.md`، `fleet/README.md`. ابتدا هزینه خواندن/نوشتن به‌ازای N سرور و محدودیت پلن را مستند کن. راه پیشنهادی: D1 برای رکوردهای حساس به همزمانی و jobs؛ KV برای snapshotهای قابل بازسازی و HTML. کلید مجزا در KV به‌تنهایی ترتیب قطعی نمی‌دهد. داده‌های احراز خود Fleet را بی‌دلیل جابه‌جا نکن.

- interface storage با `servers(id, metadata, revision)`, `server_credentials(server_id,ciphertext,key_version)`, `activity(server_id,last_accessed_at)`, `jobs`, `job_targets` و unique constraint برای idempotency. update شرطی revision، conflict قابل retry، touch فقط زمان بزرگ‌تر. حذف/توقف سرور با cache قدیمی بازنگردد. عدم decrypt برای نمایش لیست. در snapshot فقط DTO مجاز عمومی.
- migration نسخه‌دار و تکرارپذیر: backup محافظت‌شده، provision binding و schema قبل از فعال‌سازی، dry-run با داده ساختگی، کپی بدون تغییر ciphertext، مقایسه شمار، ID و قابلیت خواندن بدون نمایش مقدار. پنجره کوتاه توقف write یا انتقال تغییرات با journal، cutover با flag پس از تطبیق. در شکست، داده قبلی معتبر بماند. rollback پس از write جدید نیازمند تطبیق تغییرات جدید است؛ بازگشت کور به snapshot قدیمی ممنوع. نصب فاقد binding یا کلید نباید فهرست خالی ایجاد کند. تست تداخل pause، touch، reauth و delete و قطع وسط migration.

### F6 — یک موتور گروهی

- برای Update panels، Copy، Proxy push و Refresh رابط یکسان progress و نتیجه، نه چهار فرم مشابه. بررسی کن route مربوط به Proxy واقعاً فقط server IDs انتخاب‌شده را می‌گیرد؛ «همه» ضمنی ممنوع. همزمانی شروع ۳، timeout هر مقصد، سقف متناسب با Worker، backoff محدود برای خواندن. Retry write فقط با idempotency و بررسی نتیجه قبلی. Cancel فقط کارهای شروع‌نشده. دکمه `Retry failed` فقط مقصدهای ناموفق؛ وضعیت unknown ابتدا reconcile.
- عملیات طولانی به HTTP باز یا عمر تب وابسته نباشد. برای rollout از job ذخیره‌شده + consumer زمان‌بندی‌شده/Queue یا Workflow سازگار با پلن، lease، retry و resume استفاده کن؛ cron سلامت ۵ دقیقه‌ای را برای polling پنج‌ثانیه‌ای به کار نگیر. status/results پس از reload قابل بازیابی و فقط برای کاربر مجاز. Copy مستقیم برای هر batch داده انتخابی را از مبدأ تازه بخوان؛ در صف فقط ID، انتخاب و مرجع نسخه غیرمحرمانه. اگر مبدأ عوض شد توقف و review دوباره. هیچ secret در job/Queue. عملیات دارای ورودی حساس غیرقابل بازخوانی مانند Proxy را در درخواست محدود اجرا و در وقفه ورودی مجدد بخواه.

### F2 — Canary واقعی

در `updateAllPanels` شرط `!before || version !== before || elapsed > 45s` را حذف کن. `/health` در `panel/routes/system.py` نسخه فایل روی دیسک را می‌خواند؛ بعد از checkout حتی پردازش قبلی می‌تواند نسخه جدید گزارش کند. `scripts/panel-update.sh` در مبنا به `origin/main` متحرک reset می‌کند؛ تمام مقصدها باید به یک release ثابت برسند.

1. قبل از شروع نسخه و SHA تغییرناپذیر مجاز را از منبع انتشار معتبر resolve کن؛ پنل مقصد هم اعتبار آن را بررسی کند. پنل فاقد پروتکل معتبر rollout از گروه کنار گذاشته و ارتقای تک‌سروری جداگانه پیشنهاد شود. نسخه جاری را با `already_current` جدا کن؛ سرور به‌روز شاهد canary نیست. سرور سالم، قابل ارتقا و بدون خطر قطع کار، انتخاب‌پذیر باشد.
2. `POST /api/update/apply` با target و request_id، `GET /api/update/status` با job_id، نتیجه پایدار خارج از checkout، زمان، SHA مورد انتظار و SHA **ثبت‌شده هنگام شروع پردازش**، instance_id و rollback. سازگاری کلاینت قدیمی محفوظ. updater مستقل از restart پنل باشد. اگر SHA مقصد تغییر کرد، توقف؛ به latest دیگری نرو.
3. موفقیت = همان job پایان موفق + پردازش جدید با SHA/نسخه مقصد + health احرازشده و بررسی‌های ضروری پایدار حداقل سه نمونه متوالی طی ۳۰ ثانیه. timeout، شروع نامعلوم، سلامت قبلی بدون restart، rollback یا mismatch = توقف. مراحل ۱، سپس حداکثر ۳ همزمان، سپس batchهای حداکثر ۳؛ هر مقصد تا پایان تأیید شود. در شکست ارسال جدید متوقف، نتیجه درحال اجراها جمع و بقیه `skipped` با علت. نمایش تفکیک `Requested` از `Verified`.

**قبولی:** ساعت و fetch ساختگی؛ پاسخ سالم نسخه قبلی حتی بعد ۴۵ ثانیه، فایل نسخه جدید با PID قدیمی، health اول نامعلوم، timeout، rollback، قطع تب، retry تکراری، تغییر main بین batchها. در همه شکست‌های canary صفر POST به سایر سرورها. تست happy path با سه سرور تستی و یک paused.

## فاز ۸ — A6/F4/F5: منابع، سلامت و اعلان

- `app.py:collect_system_info/list_folders/fleet_system_summary`، `panel/metrics.py`، `panel/monitor.py`، `panel/routes/system.py`. یک collector مشترک برای مقادیر خام، single-flight، TTL و deadline مستقل. پیشنهاد اولیه: Worker ۲s، CPU/RAM ۳s، Docker ۱۰s، Disk ۳۰s، نسخه ۵min. شروع/توقف فقط cache همان پروژه را invalidate کند. یک probe مشترک OpenCode به‌جای چند بار در bundle. تاریخچه فقط توسط sampler نوشته شود. بخش کند سایر بخش‌ها را مسدود نکند؛ آخرین مقدار همراه `sampled_at/stale`، خطا ≠ صفر. cache پاسخ حاوی دسترسی خصوصی را بین کاربران به اشتراک نگذار.
- UI پنل polling هم‌پوشان نداشته باشد و هنگام modal/تب پنهان متوقف، پس از بازگشت یک refresh. Fleet ابتدا cache، یک تب visible هر ۶۰ ثانیه، تب hidden بدون poll، cron سلامت ۵ دقیقه و نمونه ساعتی حفظ شود. polling job فعال سبک و جدا تا terminal state. قبل/بعد ۶۰ ثانیه با سه تب؛ تعداد اجرای Docker از تعداد درخواست‌های کاربران مستقل و حداکثر یک بار در هر TTL برای collector مشترک باشد. p50/p95 و تعداد فراخوانی را واقعاً ثبت کن.
- `fleet/src/index.ts:scheduledHealthCheck/snapshotOneServer/buildOverview` و UI یک طبقه‌بندی واحد داشته باشند. `paused` بدون probe، `credential_error` محلی، 401 نیاز ورود، 403 بررسی مجوز، timeout/network/5xx تکراری پس از آستانه offline، JSON خراب/قرارداد نامعتبر `unknown`، ۲۰۰ با critical برابر degraded، warning همان warning، فقط پاسخ معتبر بدون مشکل healthy. 429 محدودیت موقت است. دسترس‌پذیری را از سلامت سرویس جدا ذخیره کن. خطای parse نباید `ok=true` قبلی را حفظ کند. نمونه شکست‌ها نیز در تاریخچه قابل مشاهده باشد. تغییر وضعیت پس از آستانه و recovery فقط برای حادثه متناظر.
- `fleet/src/notify.ts` اکنون خطا را می‌بلعد. نتیجه مستقل به ازای کانال، بررسی HTTP و Telegram `ok`، متن ساده یا escape صحیح، timeout، retry با backoff و jitter محدود، رعایت Retry-After، خطای دائمی بدون حلقه، dedupe بر اساس incident/channel/transition. `notified` تنها بعد از تحویل واقعی؛ کانال خاموش یا severity فیلترشده موفق محسوب نشود. موفقیت یک کانال باعث تکرار آن هنگام retry کانال دوم نشود. زمان آخرین تحویل و دلیل پاک‌سازی‌شده شکست در Alerts و Test notification. هزینه KV در وضعیت پایدار افزایش بی‌دلیل نداشته باشد.

**قبولی:** ۲۰۰ critical، HTML به‌جای JSON، 401، 403، 429، خطای شبکه و recovery، Telegram با `ok:false`، webhook 500 سپس 200، یک کانال موفق/یک ناموفق و هر دو خاموش با ساعت ساختگی. هیچ اعلان واقعی ارسال نشود.

## فاز ۹ — چک‌لیست آزمون و انتشار

پس از هر فاز تست هدفمند و پس از تغییر shared/security/migration تست گسترده. رفتار قابل مشاهده نیازمند افزایش `version.json` مطابق سیاست مخزن در هر release مستقل است؛ برای یک انتشار تجمیعی یک بار، سپس sync. راهنماهای API، CONFIG، SHARED_SETTINGS، OPERATIONS، ARCHITECTURE، README، راهنمای Fleet و CI مرتبط را هم‌زمان هماهنگ کن. برای مستندات تنها bump نکن.

از ریشه کپی تست (متغیرهای env تست و fixtureهای موجود را طبق DEVELOPMENT تنظیم کن):

```bash
./venv/bin/python -m unittest discover -s tests
./venv/bin/python -m unittest tests.test_settings_sync -v
node --check static/panel.js
./venv/bin/python scripts/sync-versions.py
git diff --check
git status --short
```

در `fleet/` با dependencies قفل‌شده و پس از build واقعی:

```bash
npx tsc --noEmit
npx wrangler deploy --dry-run --outdir /tmp/opencode/fleet-dryrun-dist
node -e 'const fs=require("fs"),vm=require("vm"),s=fs.readFileSync("public/index.html","utf8"),a=[...s.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].filter(x=>x[1].trim());if(!a.length)throw Error("missing inline script");for(const x of a)new vm.Script(x[1]);'
```

همچنین inline نهایی را در فایل موقت استخراج و `node --check` اجرا کن. برای فایل‌های module از check/build متناسب استفاده کن. `bash -n` هر اسکریپت تغییرکرده جداگانه. اگر Fleet تست رفتاری ندارد با test runner سازگار پروژه تست Worker و storage محلی بساز، فرمان قابل تکرار را به package scripts و CI اضافه کن. TypeScript و dry-run جایگزین تست رفتار نیستند. تست مرورگر خودکار با Playwright یا ابزار موجود به همراه fixtureهای بی‌خطر؛ auth واقعی محیط تست، reload نشست ذخیره‌شده، CSP بدون خطا، `/oc/` و assets، SSE `/oc/global/event`، WebSocket ترمینال، بازشدن پروژه از Fleet، فیلتر، تیک‌ها، Copy و rollback را پوشش بده. هیچ سرویس production هدف تست نیست.

**دروازه انتشار:** فاز دارای FAIL یا آزمون حیاتی BLOCKED آماده انتشار نیست. در صورت مجوز جداگانه: ابتدا انتشار تغییرات سازگار پنل و schema افزایشی، سپس Fleet با تشخیص قابلیت نسخه‌های مختلط، یک میزبان آزمایشی، بررسی `/health`، `/api/health`، نسخه runtime و log پاک‌سازی‌شده، سپس batchها. مراقب deploy خودکار CI روی تغییر `fleet/**` باش. آپدیت پنل از remote است؛ هرگز روی تغییرات push‌نشده rollout نکن. در هر مرحله قبل از حذف مسیر قدیمی راه برگشت آزموده داشته باش. حذف داده‌های legacy پروژه جداست.

## قرارداد گزارش نهایی مدل اجراکننده

گزارش فارسی را در `docs/IMPLEMENTATION_REPORT.fa.md` بنویس و مسیرش را به مالک بده. هر ادعای موفقیت باید شاهد داشته باشد:

```text
commit پایه و نسخه نهایی | محیط و تاریخ | محیط‌های دست‌نخورده/منتشرشده
شناسه A1…A7، F1…F7، Cursor، Copy، OpenCode | وضعیت PASS/FAIL/BLOCKED | فایل‌ها | آزمون و شاهد
قبل → بعد: تعداد مراحل Copy، تعداد فرم‌های تکراری، زمان پاسخ، تعداد probe، RSS بکاپ
تست‌ها: فرمان دقیق، تعداد موفق/ناموفق/skipped، علت و مسیر شواهد پاک‌سازی‌شده
مهاجرت و rollback هر بخش | نتیجه تمرین بازگشت | نسخه تأییدشده واقعی یا نامشخص
موارد ناتمام، مانع، ریسک باقی‌مانده، اقدام لازم مالک و دستور ادامه برای مدل بعدی
```

معیار نهایی مالک: فقط OpenCode بدون کلید Cursor کار کند؛ کپی مستقیم بدون ساخت entry ممکن باشد؛ هیچ به‌روزرسانی صرفاً به دلیل جدیدتر بودن، نسخه فعال را به خطر نیندازد؛ خرابی بکاپ، مانیتورینگ یا rollout به‌عنوان موفقیت گزارش نشود.
