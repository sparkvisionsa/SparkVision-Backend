# إطلاق سبارك فيجن (الآلات والمعدات) — دليل النشر

هذا الدليل لمن سينشر الإصدار. الحالة وقت كتابته (2026-12-22): التعديلات كلها في الريبوين (الخادم `SparkVision-Backend` والواجهة `Spark-Vision`) ولم يُعمل لها commit.

الفحص الذي تم قبل كتابته:

- build الخادم (`tsc -p tsconfig.build.json`) نجح.
- build الواجهة (`next build`) نجح.
- `npm test`: الخادم 68/68، والواجهة 12/12.
- اختبار حي على الشركة التجريبية.

---

## 1. جرد الملفات

اعرض القائمة الكاملة في كل ريبو بالأمر `git status --short -uall`.

- **الخادم:** 37 ملفًا معدّلًا و30 ملفًا جديدًا (منها هذا الملف).
- **الواجهة:** 82 ملفًا معدّلًا و35 ملفًا جديدًا وملف واحد ممسوح.

### الجولة الأخيرة قبل النشر (2026-12-23)

- **ملفات جديدة:** لا شيء.
- **ملف ممسوح:** `src/app/mv/word-report-preview/page.tsx` في الواجهة. الصفحة لم يكن يفتحها أي شيء، ومعها حُذفت `openDocxHtmlPreviewInNewTab` و`storeDocxForPreview` من `src/lib/mv-word-template/docx-to-pdf.ts`.
- **ملفات تغيّرت فيها:**
  - `src/middleware.ts` و`src/lib/mv-origin-guard.ts`: فحص `Origin` على كل `/api`.
  - `src/hooks/use-product-permissions.tsx`: التحديث في الخلفية بلا هدم الصفحة.
  - `SmartGrid.tsx` و`mv-asset-data-workspace.tsx`: رد تحديث قديم لا يُعرض.
  - `clients-page.tsx`
  - `use-mv-report-reference-usage.ts`
  - `auth-tracking-provider.tsx`: حُذف إرسال «نهاية الجلسة».
  - التفقيط في النسخ الثلاث:
    - `mv-arabic-number-words.ts`
    - `taqeem-number-words.ts`
    - `src/lib/saudi-riyal-words.ts`
  - الاختبارات:
    - `tests/mv-origin-guard.test.ts`
    - `tests/mv-arabic-number-words.test.ts`
    - `tests/taqeem-number-words.test.ts`
- **commit الحذف:** حذف الصفحة يدخل مع commit «العرض» (4). باقي الملفات في commits الأمان (1) وسلامة البيانات (2) والسرعة (3) والأرقام (5) كما هي مذكورة تحت.

### آخر تعديل قبل النشر: الرقم المرجعي وجدول الأصول (2026-12-23)

- **ملف جديد:** `mv-project-report-number.ts` في الواجهة. فيه `mvProjectReportNumber`، بنفس قاعدة `taqeemReportNumber` في الخادم.
- **ملفات تغيّرت فيها:**
  - `src/machine-valuation/machine-valuation.service.ts` في الخادم: قائمة المشاريع ترجع `reportData.reportReference`. قراءة فقط، بلا كتابة ولا ترحيل.
  - `mv-projects-dashboard.tsx`: عمود «الرقم المرجعي» على الشاشة والجوال يعرض رقم التقرير. البحث يلاقي الرقم المعروض ورقم المشروع القديم.
  - `src/components/smart-grid/SmartGrid.tsx`: الخلية المعدّلة أو الملصوقة في جدول مستورد تعرض القيمة الجديدة على طول.
- **الـ commits:** `mv-projects-dashboard.tsx` اتنقل من commit «السرعة» (3) إلى «العرض» (4)، ومعه الملف الجديد. `SmartGrid.tsx` باقٍ في (3)، و`machine-valuation.service.ts` باقٍ في (6).

### آخر تعديل: فشل حفظ خلية ورأس شاشة «قيمة» (2026-12-23)

- **ملفات جديدة:** لا شيء. الأعداد فوق كما هي.
- **ملفات تغيّرت فيها (الواجهة فقط):**
  - `src/components/smart-grid/SmartGrid.tsx`: `flushPendingPatches` بقت بـ `Promise.allSettled`. الأصول اللي اتحفظت تتبلّغ لـ `onSave`، والخلية اللي فشل حفظها ترجع لقيمتها القديمة، إلا لو المستخدم عدّلها بعد ما الطلب اتبعت. الـ toast وحالة "error" زي ما هم، ومفيش إعادة محاولة.
  - `mv-taqeem-api.ts` و`mv-taqeem-workspace.tsx`: رأس شاشة «قيمة» يعرض `report.reportNumber` من الحزمة، ولو فاضي رقم المشروع. `project.referenceNumber` في الرد زي ما هو.
- **الخادم:** مفيش تغيير. الرقم موجود أصلًا في رد الشاشة.
- **الـ commits:** `SmartGrid.tsx` باقٍ في (3). ملفا «قيمة» في (6).

### Commits مقترحة (بالترتيب)

ملفات قليلة فيها تغييرات من أكثر من مجموعة، وهي مذكورة في آخر commit يخصها، أو تُقسَّم بـ `git add -p`. تُرفع الـ commits معًا، ولا يُشترط أن يُبنى كل commit وحده.

**1) الأمان**

- الخادم:
  - `src/server/auth-tracking/crypto.ts`: رمز `sv_csrf` عشوائي 32 بايت.
  - `src/permissions/permissions.guard.ts`
  - `src/machine-valuation/report-html-sanitize.ts`
  - `src/machine-valuation/file-content-type.ts`
  - `src/machine-valuation/digitalocean-spaces.service.ts`
  - `src/support/support-files.service.ts`
  - `package.json` و`package-lock.json` (dompurify وjsdom)
  - `tests/permissions-guard.test.ts`
- الواجهة:
  - `src/lib/mv-origin-guard.ts` (رفض أي كتابة مصدرها موقع آخر)
  - `src/app/api/[...path]/route.ts`
  - `src/lib/mv-nest-proxy.ts`
  - `src/lib/mv-forwarded-for.ts`
  - `src/lib/report-html-sanitize.ts`
  - `src/lib/mv-word-template/html-utils.ts`
  - `src/hooks/use-product-permissions.tsx` (صفحة «لا تملك صلاحية»)
  - `src/components/clients/clients-page.tsx`
  - `mv-trash-bin.tsx`
  - `mv-data-extraction-workspace.tsx`
  - `src/middleware.ts`
  - `src/lib/auth-session-state.ts`
  - `src/components/auth-tracking-provider.tsx`
  - `mv-final-report-preview-cache.ts`
  - `package.json` و`package-lock.json` (dompurify)
  - `tests/mv-origin-guard.test.ts`

**2) سلامة البيانات**

- الخادم:
  - `src/server/startup-maintenance.ts` (جديد)
  - `src/database/database.module.ts`
  - `src/server/auth-tracking/collections.ts`
  - `src/assets/collections.ts`
  - `src/server/source-indexes.ts`
  - `src/default-values/default-values.service.ts`
  - `src/helper-tools/helper-pdfs.service.ts`
  - `src/helper-tools/helper-recording-worker.ts`
  - `src/helper-tools/helper-tools-recordings.service.ts`
  - `src/machine-valuation/data-extraction-history.service.ts`
  - `src/machine-valuation/mv-trash.ts`
  - `src/machine-valuation/valuation-settings.service.ts`
  - `src/support/support.service.ts`
  - `src/uploads/uploads-access.middleware.ts`
  - `src/machine-valuation/attachment-upload.service.ts`
  - `src/machine-valuation/temp-upload-storage.ts`
  - `src/machine-valuation/unique-headers.ts`
  - `src/machine-valuation/file-parser.service.ts`
  - `tests/taqeem-unique-headers.test.ts`
- الواجهة:
  - `mv-report-data-clone.ts`
  - `mv-clone-report-data-dialog.tsx`
  - `use-mv-report-reference-usage.ts`
  - `mv-report-data-form.tsx`
  - `mv-asset-images-local-workspace.tsx`
  - `src/lib/mv-background-uploads.ts`
  - `mv-api-client.ts`
  - `mv-project-gate-handoff.ts`
  - `mv-asset-image-import-dialog.tsx`
  - `mv-asset-import-active-sheet.ts`
  - `asset-import-panel.tsx`
  - `mv-client-documents-store.ts`
  - `mv-sce-certificate-store.ts`
  - `mv-valuation-accounting-store.ts`
  - `mv-workflow-session-cache.ts`
  - `scripts/asset-valuation/remote_merge_patch.py`
  - `scripts/asset-valuation/valuation_merge_patch.py`

**3) السرعة**

- الخادم:
  - `src/main.ts`
  - `src/common/request-timing.ts`
  - `src/server/auth-tracking/context.ts`
  - `src/server/auth-tracking/service.ts`
  - `src/permissions/permissions.service.ts`
  - `src/organization/organization.controller.ts`
  - `src/realtime/realtime.interceptor.ts`
  - `src/machine-valuation/docx-to-pdf.ts`
- الواجهة:
  - `mv-realtime.tsx`
  - `src/components/smart-grid/SmartGrid.tsx`
  - `mv-asset-data-workspace.tsx`
  - `mv-final-report-workspace.tsx`
  - `mv-valuation-accounting-workspace.tsx`
  - `mv-project-summary-loader.ts`
  - `mv-projects-view-state.ts`
  - `mv-project-access-gate.tsx`
  - `mv-company-report-defaults.ts`
  - `src/app/api/company/report-defaults/route.ts`
  - `src/components/support/*` (3 ملفات)
  - `src/lib/mv-word-template/docx-to-pdf.ts`
  - `mv-asset-images-hub.tsx`
  - `mv-asset-images-system-workspace.tsx`
  - `mv-asset-data-table-modal.tsx`

**4) العرض** (الواجهة فقط)

- `mv-display-text.ts`
- `mv-dialog.tsx`
- `src/lib/normalize-arabic-search.ts`
- غلافات المنتجات:
  - `helper-tools-modal.tsx`
  - `helper-tools-shell.tsx`
  - `machine-valuation-shell.tsx`
  - `value-tech-shell.tsx`
  - `auth-user-menu.tsx`
  - `company-admin-dashboard.tsx`
- `mv-handbook-content.ts`
- `mv-handbook-launcher.tsx`
- `mv-simple-report-navigation.tsx`
- `mv-report-rich-selection-toolbar.tsx`
- `mv-ai-report-sections.tsx`
- `mv-asset-report-image-dialog.tsx`
- `mv-asset-image-folders-modal.tsx`
- `mv-asset-images-download-button.tsx`
- `mv-pic-asset-panel.tsx`
- `mv-word-template-panel.tsx`
- `mv-report-data-model-file-section-dialog.tsx`
- `scripts/asset-valuation/save_toast_patch.py`
- `scripts/asset-valuation/cost_warn_patch.py`
- `scripts/asset-valuation/valuation_year_patch.py`
- حذف `src/app/mv/word-report-preview/page.tsx` (صفحة غير مستخدمة)
- `mv-projects-dashboard.tsx` (فيه أيضًا تغييرات السرعة)
- `mv-project-report-number.ts` (جديد: عمود «الرقم المرجعي»)

**5) الأرقام**

- الخادم:
  - `src/machine-valuation/final-value-format.ts`
  - `pptx-template-merge.service.ts`
  - `word-template-merge.service.ts`
  - `tests/final-value-format.test.ts`
- الواجهة:
  - `mv-arabic-number-words.ts`
  - `src/lib/saudi-riyal-words.ts`
  - `mv-asset-final-value.ts`
  - `mv-asset-final-value-sync.tsx`
  - `mv-value-opinion-sentence.ts`
  - `mv-valuation-report-document-body.tsx`
  - `mv-valuation-report-slice.ts`
  - `mv-valuation-report-workspace.tsx`
  - `mv-valuation-settings.tsx`
  - `scripts/asset-valuation/localized_number_patch.py`
  - `scripts/asset-valuation/final_value_patch.py`
  - `scripts/asset-valuation/export_incomplete_patch.py`
  - `tests/mv-arabic-number-words.test.ts`
  - `tests/mv-localized-number.test.ts`
  - `tests/mv-asset-final-value.test.ts`
  - `tests/mv-final-value-format.test.ts`

**6) وحدة «قيمة»** (ومعها الملفات المشتركة)

- الخادم:
  - `src/machine-valuation/taqeem/*` (10 ملفات)
  - `assets/taqeem/taqeem-assets-template.xlsx`
  - `Dockerfile`
  - `docs/taqeem-integration.md`
  - `docs/release-launch.md`
  - `src/assets/types.ts`
  - `src/machine-valuation/types.ts`
  - `machine-valuation.module.ts`
  - `tests/taqeem-*.test.ts`
  - `tests/taqeem-fixtures.ts`
  - المشتركة:
    - `machine-valuation.service.ts`
    - `machine-valuation.controller.ts`
- الواجهة:
  - `mv-taqeem-*` (9 ملفات)
  - `index.tsx`
  - `types.ts`
  - المحرك:
    - `asset-valuation-engine.js`
    - `.d.ts`
    - `-host.ts`
    - `-markup.ts`
    - `-i18n.ts`
    - `-i18n-en.ts`
  - `scripts/asset-valuation/build-engine.py`
  - `scripts/asset-valuation/build-assets.py`
  - `mv-asset-valuation-workspace.tsx`
  - `mv-report-data-workspace.tsx`
  - `mv-i18n/locales/ar.ts`
  - `mv-i18n/locales/en.ts`
  - `tests/mv-engine-patches.test.ts`
  - `tests/helpers/engine_patches_check.py`
  - `.gitignore` (الريبوين)

### ما لا يُرفع

| الملف | السبب |
|---|---|
| `.env` | مستبعد في `.gitignore` في الريبوين (تم التأكد بـ `git check-ignore`). |
| `__pycache__/` و`*.pyc` | أُضيفا إلى `.gitignore` في الريبوين (سكربتات المحرك تولّدهما). |
| `.next-p7build` و`.next-p8build` و`.tmp-smoke` و`.tmp-live` | مجلدات build مؤقتة. حُذفت بعد الفحص. |
| `.next-production` و`.tmp-word-regression` | ليست من هذا العمل. لا تُرفع ولا تُحذف دون سؤال صاحبها. |

ملاحظة: بعد حذف صفحة `word-report-preview` كانت ملفات الأنواع المولّدة القديمة في `.next/types` و`.next-production/types` تشير إليها، فيفشل `tsc` و`next build`. نُقلت (`validator.ts` و`types/app/mv/word-report-preview`) إلى نسخة احتياطية خارج المشروع، وأي build يولّدها من جديد. هذه المجلدات ليست في git.

ملاحظة: ملف `.gitignore` في الخادم كانت نهايات أسطره مختلطة (CRLF وLF) قبل هذا العمل، وبقي كما هو.

---

## 2. متغيرات البيئة

| المتغير | أين | الإنتاج | المحلي | ملاحظات |
|---|---|---|---|---|
| `MV_SKIP_STARTUP_MAINTENANCE` | الخادم | **لا يُضاف أبدًا** | `1` | يوقف كل صيانة الإقلاع: الفهارس، والترحيلات، و`autoIndex` في mongoose، والتنظيف الدوري، وتسخين الفهارس. هو للتشغيل المحلي على قاعدة الإنتاج فقط. |
| `TRUST_PROXY_HOPS` | الخادم | عدد البروكسيات أمام الخادم (الافتراضي `1`) | بلا قيمة | يحدد عنوان المستخدم الحقيقي في سجلات الدخول والحظر. |
| `MV_TRUST_UPSTREAM_PROXY` | الواجهة | `1` على Vercel | بلا قيمة | عند `1` تُمرِّر الواجهة إلى الخادم آخر عنوان في `X-Forwarded-For`. Vercel يكتب هذا الهيدر بنفسه. بدونه لا يُمرَّر الهيدر (يمكن تزويره). |
| `NEXT_PUBLIC_REALTIME_URL` | الواجهة (وقت الـ build) | رابط الخادم المباشر، بعد تجهيز القسم 6 | بلا قيمة | بدونه يمر التحديث اللحظي عبر الواجهة، وعلى Vercel يعمل استطلاعًا (polling) لا WebSocket. تغييره يحتاج build جديدًا. |
| `REDIS_URL` | الخادم | كما هو الآن | بلا قيمة | يُستخدم للكاش وعامل التسجيلات. لا يشغّل تحديثًا لحظيًا بين أكثر من نسخة (انظر K7). |
| `SPARK_TIMING` | الخادم | **مقفول** (بلا قيمة) | `1` عند القياس فقط | يضيف هيدر `Server-Timing` لكل طلب. |
| `SOURCE_INDEX_WARMUP`، `RECORDING_WORKER_EMBEDDED`، `ENABLE_REDIS_CACHE`، `CORS_ORIGINS`/`FRONTEND_ORIGIN`، و`NEXT_PUBLIC_REALTIME_TRANSPORT` (الواجهة) | الخادم/الواجهة | كما هي | — | موجودة قبل هذا الإصدار ولم تتغير. |

لا توجد متغيرات جديدة غير `MV_SKIP_STARTUP_MAINTENANCE` و`SPARK_TIMING` في الخادم، و`MV_TRUST_UPSTREAM_PROXY` في الواجهة. التأكد كان بالبحث عن `process.env` في كل الكود المعدّل والجديد.

---

## 3. ترتيب النشر والتوافق

**الترتيب: الخادم أولًا. تأكد أنه يعمل، ثم انشر الواجهة.**

### الخادم الجديد مع الواجهة القديمة

النتائج التالية من مراجعة الكود:

| النقطة | النتيجة |
|---|---|
| حفظ تقييم أصل بلا `valuationBase` | يعمل كما كان. بلا `valuationBase` يُحفظ التقييم كاملًا (`machine-valuation.service.ts`، فرع `b.valuationBase != null`). الدمج الجديد يعمل فقط حين ترسله الواجهة الجديدة. |
| حفظ صور بلا `removeImages` | يعمل كما كان. المسار الجديد لا يعمل إلا إذا أُرسل `removeImages` بلا `images`. |
| إنشاء مشروع بلا `Idempotency-Key` | يعمل كما كان. بلا مفتاح يُنشأ المشروع مباشرة (`createProjectOnce(..., null)`). |
| `POST …/taqeem/report-pdf` صار يشترط `ageMs` أو `capturedAt` | لا أثر على الواجهة القديمة، لأنها لا تملك شاشة «قيمة» (الشاشة كلها ملفات جديدة). ValueTech لا يستخدم هذا المسار. |
| شكل `sv_csrf` الجديد | يُصدر فقط حين لا يوجد كوكي. الكوكيز الحالية تبقى صالحة لأن الفحص مقارنة نصية بين الكوكي والهيدر (`assertCsrf`). |
| حقل `scope` الجديد في رسائل التحديث اللحظي | حقل إضافي، والواجهة القديمة تتجاهله. |
| بيانات التواصل للمعاينين | تصل فارغة لمن ليس مديرًا ولا معاينًا معيّنًا على المشروع. الواجهة القديمة تعرض الحقول فارغة. |
| قائمة `GET /api/mv/taqeem/projects` | نفس الشكل. صارت تعرض آخر فحص محفوظ ولا تعيد الفحص. |
| استنساخ بيانات التقرير | المشروع الهدف يحتفظ برقم تقريره وقيمته النهائية وتفقيطها. |

### الخادم الجديد مع ValueTech بإصداره الحالي

المسارات المأخوذة من `Frontend_Estate/src/ipc/handlers/machinesHandlers.js` (السطور 50–61):

- `/api/auth/me`
- `/api/mv/taqeem/projects?scope=all`
- `…/taqeem` (GET وPATCH)
- `…/taqeem/assets`
- `…/taqeem/ready` (POST وDELETE)
- `…/taqeem/submission`
- `…/final-value` (GET وPATCH)
- `PATCH …/projects/:id` (reportData)

كيف تأكدنا:

- **اختبار وحدة:** `tests/permissions-guard.test.ts` يمرّر كل هذه المسارات على الـ guard، ويتأكد أنها تطلب نفس الصلاحيات.
- **اختبار حي (2026-12-22، مشروع TEST-Claude):**
  - `PATCH` بلا هيدر `Origin` (مثل axios من Node): 200، مع `x-csrf-token` وبدونه.
  - طلب كتابة بـ `Origin` من موقع آخر: يُرفض بـ 403 `forbidden_origin`.
  - `GET` من موقع آخر: 200.
- **فحص `Origin` بعد الجولة الأخيرة (2026-12-23):**
  - **صار في `src/middleware.ts`،** فيشمل كل `/api/*`: الوكيل العام، وكل route handler له كود خاص به:
    - `company/users` و`company/branding` و`company/user-signature` و`company/admin/report-defaults`
    - `mv/upload` و`mv/projects/[pid]/files` و`asset-image-files/*` و`valuation-excel-files`
    - `clone-report-data` و`duplicate` و`mv/ai-template/analyze`
    - ويبقى في الوكيلين كطبقة ثانية.
  - **القواعد:**
    - `GET` و`HEAD` تمر دائمًا.
    - الطلب بلا `Origin` يمر (ValueTech).
    - `Origin: null` يُرفض.
    - `Sec-Fetch-Site: same-origin` يمر.
    - غير ذلك يُقارن **الـ host فقط** (مع المنفذ) بلا البروتوكول: `Host` أو `X-Forwarded-Host` أو عنوان الطلب. هكذا لا يُرفض موقع `https` خلف بروكسي يفك TLS بلا `X-Forwarded-Proto`.
  - **ValueTech لا يتأثر،** لأنه يرسل من Node بلا `Origin`. تم التأكد حيًا (القسم 7، الخطوة 9).
- **الردود:** نفس الحقول. قائمة `scope=all` كانت أصلًا تعرض آخر فحص محفوظ.

---

## 4. Dockerfile

- السطر `COPY --from=builder /app/assets/taqeem ./assets/taqeem` موجود. قالب إكسل «قيمة» يُقرأ من هذا المجلد وقت التشغيل.
- `dompurify` و`jsdom` في `dependencies`، فيُثبَّتان في الصورة. `@types/jsdom` في `devDependencies`.
- `npx tsc -p tsconfig.build.json` نجح (2026-12-22) إلى مجلد مؤقت.
- `docker build` لم يُشغَّل هنا لأن Docker غير موجود على الجهاز. أول build على خادم النشر هو الفحص.

---

## 5. ما يحدث في القاعدة وقت إقلاع الإنتاج

- بدون `MV_SKIP_STARTUP_MAINTENANCE`، دالة `skipStartupMaintenance()` ترجع `false`، فيعمل كل `onModuleInit` والفهارس والترحيلات والتنظيف كما كان قبل هذا الإصدار.
- **لا كتابة جديدة وقت الإقلاع:** لم يُضف أي `createIndex` أو ترحيل. السطر الوحيد في الفرق الذي فيه `createIndex` هو سطر موجود من قبل، وأُضيف له شرط التخطي فقط.
- **كتابة موجودة من قبل** (ليست من هذا الإصدار): فتح مشروع بلا رقم عرض يحجز له رقمًا ويحفظه (`ensureDisplayNumberForProject`).

### فهارس اختيارية

تُنفَّذ يدويًا في `mongosh`، **بعد نسخة احتياطية**، وفي وقت هادئ. النظام يعمل بدونها.

**1) تنظيف مهام رفع المرفقات القديمة (TTL).** المهام المعلّقة تُعدّ منتهية بعد 30 دقيقة بلا تحديث، لكن وثائقها تبقى.

```js
db.mv_attachment_uploads.createIndex(
  { updatedAt: 1 },
  { expireAfterSeconds: 60 * 60 * 24 * 30, name: "mv_attachment_uploads_ttl_30d" }
);
// ويسرّع البحث عن المهام المعلّقة لمشروع:
db.mv_attachment_uploads.createIndex({ projectId: 1, status: 1, updatedAt: -1 });
```

**2) رقم التقرير الفريد في الشركة.** **لا يُنشأ قبل قرار.** النظام الآن يسمح بالتكرار ويعرض تحذيرًا فقط. الفهرس الفريد سيرفض أي حفظ مكرر بخطأ `E11000`، والكود لا يعالجه برسالة واضحة بعد.

اعرض التكرارات أولًا ونظّفها:

```js
db.mv_projects.aggregate([
  { $match: { deletedAt: null, "reportData.reportReference": { $type: "string", $gt: "" } } },
  { $group: { _id: { c: "$companyId", r: "$reportData.reportReference" }, n: { $sum: 1 }, ids: { $push: "$_id" } } },
  { $match: { n: { $gt: 1 } } },
]);
```

ثم، بعد تنظيف التكرارات وإضافة معالجة الخطأ في الكود:

```js
db.mv_projects.createIndex(
  { companyId: 1, "reportData.reportReference": 1 },
  {
    unique: true,
    name: "mv_projects_company_report_reference_unique",
    partialFilterExpression: { deletedAt: null, "reportData.reportReference": { $type: "string", $gt: "" } },
  }
);
```

إذا لم يُتخذ القرار، يكفي فهرس غير فريد بنفس المفاتيح، ليسرّع تحذير «الرقم مستخدم في مشروع آخر»:

```js
db.mv_projects.createIndex({ companyId: 1, "reportData.reportReference": 1 }, { name: "mv_projects_company_report_reference" });
```

---

## 6. إعدادات Vercel

### P1: منطقة الدوال

- Project → Settings → Functions → Function Region: اختر **أقرب منطقة لخادم Nest وقاعدة Mongo**.
- كل طلب `/api/*` يمر بدالة Vercel ثم بالخادم. المسافة بين الدالة والخادم تُضاف لكل طلب.
- يُغيَّر من الإعدادات بلا تعديل كود. يسري من النشر التالي.

### P3: رابط التحديث اللحظي

على الإنتاج يمر الاتصال اللحظي الآن عبر Vercel، وVercel لا يدعم WebSocket، فيعمل استطلاعًا (polling). هذا أبطأ ويستهلك طلبات أكثر. لتوصيل المتصفح بالخادم مباشرة:

1. **الخادم على نطاق فرعي من نفس موقع الواجهة.** مثال: الواجهة `app.example.sa` والخادم `api.example.sa`.
   - كوكيز الجلسة `SameSite=Lax`، فتُرسل بين نطاقين من نفس الموقع.
   - المتصفحات تحجب الكوكيز بين مواقع مختلفة، فالخادم على `*.ondigitalocean.app` مثلًا لن يعمل.
2. **الكوكيز على النطاق الأب.** الكوكيز الآن تُصدر بلا `Domain`، فتصل لنطاق الواجهة فقط.
   - يلزم تعديل صغير في `src/server/auth-tracking/context.ts` يضيف `domain` من متغير بيئة (مثل `.example.sa`).
   - هذا التعديل غير موجود في هذا الإصدار، ومذكور في «بعد الإطلاق».
3. **CORS على الخادم.** `CORS_ORIGINS` يتضمن رابط الواجهة بالضبط (مثل `https://app.example.sa`).
   - فحص الـ socket (`isAllowedRealtimeOrigin`) يقبل فقط ما في هذه القائمة.
4. **في Vercel:** `NEXT_PUBLIC_REALTIME_URL=https://api.example.sa`، ثم build جديد.
5. **للتأكد:** افتح أي مشروع، وفي أدوات المطور → Network → WS يظهر اتصال `api/realtime/socket.io` بنوع websocket.
   - إذا رفض شيء في الطريق الـ WebSocket، يرجع العميل للاستطلاع على نفس الرابط.
   - إذا كان الرابط نفسه لا يعمل (CORS أو كوكيز)، لا يرجع العميل وحده للمسار عبر الواجهة. للرجوع: احذف المتغير من Vercel وأعد البناء.

### K7: نسخة واحدة من الخادم

- إشعار التحديث اللحظي يخرج من نسخة الخادم التي استقبلت الحفظ فقط.
- **الإنتاج يبقى على نسخة واحدة من الخادم** حتى يُضاف Redis adapter لـ socket.io (مذكور في «بعد الإطلاق»).
- مع أكثر من نسخة، يتأخر ظهور تعديلات الزملاء حتى التحديث التالي للصفحة. البيانات نفسها لا تضيع.

### تنبيه: المحلي والإنتاج على نفس القاعدة

- ملف `.env` المحلي يشير لقاعدة الإنتاج.
- أي تشغيل محلي يكون مع `MV_SKIP_STARTUP_MAINTENANCE=1`.
- الاختبار يكون على الشركة التجريبية فقط.

---

## 7. اختبار سريع بعد النشر

على الإنتاج، بالشركة التجريبية فقط، وعلى مشروع اسمه يبدأ بـ `TEST-`:

1. سجّل الدخول. `/api/auth/me` يرجع 200 والشركة هي الشركة التجريبية.
2. افتح لوحة المشاريع. تظهر المشاريع والأعداد، ولا أخطاء حمراء في الكونسول.
3. افتح مشروع TEST → «بيانات التقرير». عدّل حقلًا واحفظ، ثم أعد الفتح: القيمة باقية.
4. «تقييم الأصول»: قيّم أصلًا (أسلوب + مقارن معتمد) واحفظ. تظهر قيمته في الإجمالي.
   - أصل بلا أسلوب يظهر «غير مكتمل» في تصدير الإكسل وخارج الإجمالي.
5. القيمة النهائية والتفقيط: مثال للتحقق: 15 تُكتب «خمسة عشر ريالًا سعوديًا».
6. أنتج تقرير Word وافتحه. الأرقام والتفقيط مطابقة للشاشة.
7. افتح المشروع في تبويبين. غيّر في الأول، وتأكد أن الثاني يتحدث خلال ثوانٍ بلا إعادة تحميل.
8. ValueTech: سجّل الدخول، واعرض قائمة مشاريع «قيمة» (`scope=all`).
   - افتح مشروع TEST، واعمل تجهيزًا/رفعًا تجريبيًا على بيئة «قيمة» التجريبية لا الحقيقية.
   - تأكد أن الحالة تُسجَّل (`PATCH …/taqeem/submission`).
9. فحص `Origin`:
   - **طلب كتابة عادي من الموقع لازم ينجح** (الخطوة 3 مثلًا).
   - من موقع آخر (أو بـ `curl` مع `-H "Origin: https://example.com"`)، طلب `PATCH` على `/api/mv/projects/<TEST>` يرجع 403 `forbidden_origin`.
   - **إذا رجعت كل الكتابة من الموقع نفسه 403:** البروكسي أمام الواجهة لا يمرر اسم الموقع الذي فتحه المتصفح.
     - في nginx: `proxy_set_header Host $host;` (أو `proxy_set_header X-Forwarded-Host $host;`) في `location` الخاص بالواجهة، ثم `nginx -s reload`.
     - Vercel يمررهما تلقائيًا.
     - للرجوع السريع: انشر الواجهة السابقة (القسم 8). الخادم لا يتأثر.
10. سجلات الخادم: لا أخطاء جديدة متكررة. الإقلاع لا يطبع «startup maintenance skipped» (المتغير غير مضبوط).

---

## 8. خطة الرجوع

**لا يوجد ترحيل بيانات في هذا الإصدار، فلا شيء يُرجَع في القاعدة.**

1. **الواجهة:** Vercel → Deployments → النشر السابق → «Promote to Production» (رجوع فوري).
2. **الخادم:** أعد نشر الصورة أو الـ commit السابق على خادم Nest.
3. البيانات التي كُتبت في الإصدار الجديد تبقى، والإصدار القديم يتعامل معها:
   - حقول `taqeem` على المشروع والأصول
   - `finalValue` و`finalValueWords`
   - التقييمات المدموجة

   هي حقول إضافية أو بنفس الشكل القديم، والإصدار القديم يتجاهل ما لا يعرفه.
4. إذا أُنشئ أي من الفهارس الاختيارية (القسم 5) وكان سبب المشكلة، احذفه: `db.mv_projects.dropIndex("<الاسم>")`.
5. كوكيز `sv_csrf` الجديدة تبقى صالحة مع الإصدار القديم، لأن الفحص مقارنة نصية.

---

## 9. ملاحظات الإصدار للمستخدمين

- الأصل بلا أسلوب تقييم أو بلا مقارن معتمد يظهر «غير مكتمل»، ولا يدخل في الإجمالي ولا في تصدير الإكسل.
- تفقيط القيمة صار صحيح الإعراب (ثلاثة ريالات، خمسة عشر ريالًا، ألفا ريال).
- الهللات تُكتب بالحروف (خمسون هللة، هللتان)، والمبلغ الأقل من ريال يُكتب هللات فقط («خمسون هللة لا غير»).
- القيمة النهائية تُعرض بالهللات (مثال: 1,500.75) في التقرير وWord.
- تحذير عند استخدام رقم تقرير موجود في مشروع آخر في الشركة.
- عمود الرقم المرجعي في جدول المشاريع بقى بيعرض رقم التقرير المعتمد للرفع، ولو فاضي بيعرض رقم المشروع.
- لو حفظ خلية في جدول بيانات الأصول فشل، الخلية بترجع لقيمتها القديمة.
- رأس شاشة "قيمة" بيعرض رقم التقرير.
- استنساخ بيانات التقرير يطلب تأكيدًا، ولا ينسخ رقم التقرير ولا القيمة النهائية.
- البحث يقبل الأرقام العربية (١٢٣).
- الصفحات المحمية تعرض «لا تملك صلاحية لهذه الصفحة» مع زر رجوع.
- الشاشات تتحدث تلقائيًا عند تعديل زميل، دون مقاطعة ما تكتبه.

---

## 10. بعد الإطلاق (بالأولوية)

1. **`assertCsrf` الكامل على كل كتابة:** اليوم تُقبل الكتابة بلا هيدر `x-csrf-token`، والحماية من المواقع الأخرى قائمة فقط على فحص `Origin` في الواجهة.
2. **S12: الصور `public-read`، و`/api/auth/me` يعمل جلسة لأي طلب:** روابط الصور مفتوحة لمن يعرفها، وكل زائر مجهول يكتب جلسة في القاعدة.
3. **K7: Redis adapter لـ socket.io:** شرط لتشغيل أكثر من نسخة من الخادم دون فقد التحديث اللحظي.
4. **K1: زر إلغاء للمدير:** المدير لا يستطيع إيقاف مهمة طويلة عالقة لمستخدم آخر.
5. **K4: نسخة احتياطية قبل الاستنساخ:** الاستنساخ يستبدل بيانات التقرير ولا رجوع عنه.
6. **U1 وU2 وU3 وU6:** تحسينات واجهة متفق عليها ومؤجلة، لا تمس صحة البيانات.
7. **T7: عرض معرّف «قيمة» في لوحة المشاريع:** ليعرف المستخدم ما رُفع دون فتح المشروع.
8. **كوكي الجلسة على النطاق الأب:** شرط لتشغيل التحديث اللحظي مباشرة (P3).
9. **ترقيم الصفحات، والصور المصغرة، وتصدير PPTX من الخادم:** تقارير كبيرة تُنتج اليوم في المتصفح وتبطئه.
10. **React.memo للجداول الكبيرة:** إعادة رسم غير لازمة مع كل تحديث لحظي.
11. **ترتيب الصور:** المستخدم لا يتحكم في ترتيب صور الأصل في التقرير.
12. **تعديل التفقيط يدويًا:** لحالات الصياغة الخاصة التي يطلبها العميل.
13. **ترجمة الكتيب:** الكتيب عربي فقط والواجهة ثنائية اللغة.
14. **تقسيم الملفات الكبيرة:** مثل `machine-valuation.service.ts` (أكثر من 10 آلاف سطر)، لتسهل المراجعة وتقل التعارضات.
