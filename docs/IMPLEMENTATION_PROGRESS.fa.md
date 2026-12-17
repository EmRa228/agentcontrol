# وضعیت اجرای برنامه

- مبنا: `c90456c`؛ شاخه: `implementation-plan-fa`؛ نسخه: `1.13.0`.
- فازهای ۰ تا ۹ در کارت ایزوله پیاده‌سازی و آزمون شدند. هیچ سرویس، دیتابیس، HOME، پورت یا فایل `/etc/agentcontrol` تولیدی تغییر نکرد و هیچ deploy/rollout واقعی انجام نشد.
- آزمون‌های محلی نهایی: ۱۵۸ تست Python موفق؛ ۱۰ تست Worker/Node موفق؛ tsc و Wrangler dry-run موفق؛ Playwright سناریوهای پنل/Fleet و پروکسی زندهٔ ساختگی `/oc/` (SSE و WebSocket) موفق؛ `systemd-analyze verify` سه unit موفق.
- موارد BLOCKED (نیازمند محیط جداگانه یا مجوز جداگانه): اثبات ری‌استارت systemd با Worker/OpenCode واقعی در VM، انتشار واقعی OpenCode (کاتالوگ تأییدشده فعلاً خالی است؛ 2.4.6/2.5.1 تأییدشده محسوب نمی‌شوند)، مهاجرت/Canary واقعی D1 روی Cloudflare، drill واقعی restore موتورهای PostgreSQL/MariaDB/MySQL/Mongo/Redis، و اعلام واقعی کانال‌ها.
- گزارش کامل، شواهد، دستور ادامه و محدودیت‌ها: `docs/IMPLEMENTATION_REPORT.fa.md`.
