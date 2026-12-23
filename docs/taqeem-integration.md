# تكامل سبارك فيجن مع «قيمة» (مشاريع الآلات)

عقد الـAPI الذي يقرأ منه تطبيق الرفع الخارجي مشاريع الآلات، ثم يسجل فيه نتيجة الرفع.

- الاسم الظاهر للمستخدم هو «قيمة». كلمة `taqeem` في المسارات والحقول معرّف برمجي ثابت ولا تتغير.
- إصدار العقد: `schemaVersion = 1`. أي تغيير يكسر التوافق يرفع الرقم، وإضافة حقول جديدة لا ترفعه؛ تجاهل الحقول التي لا تعرفها.
- سبارك فيجن يطابق القيم ويحسبها ويفحصها. التطبيق يكتب القيم كما وصلت، ولا يعيد المطابقة أو الحساب.
- كل المبالغ بالريال السعودي، وكل التواريخ في `report` بصيغة `YYYY-MM-DD`، وبقية الأوقات ISO 8601 بتوقيت UTC.

## 1. خطوات الرفع

1. سجّل الدخول (القسم 2).
2. `GET /api/mv/taqeem/projects` لقائمة المشاريع المستعدة.
3. `GET /api/mv/projects/:id/taqeem` للحزمة. تابع فقط إن كانت `status` تساوي `ready`، واحفظ `contentHash`.
4. `PATCH …/submission` بـ`{"status":"uploading","contentHash":"…"}`. لا تبدأ الرفع قبل رد 200.
5. نزّل ملف الأصول من `…/excel?type=assets` وملف التقرير من `reportPdf.url`، ثم نفّذ مراحل منصة قيمة الخمس:

| مرحلة منصة قيمة | المصدر في الحزمة |
|---|---|
| 1 بيانات التقرير | `report` و`participants` و`totals.finalValue` |
| 2 الأصول | `GET …/excel?type=assets` (نفس بيانات `assets`) |
| 3 أسلوب التقييم | `assets[].approach` و`assets[].method` |
| 4 ملف PDF | `GET …/report-pdf` |
| 5 المراجعة | قارن بـ`totals` |

6. عند إنشاء المسودة: `{"status":"draft_created","contentHash":"…","taqeemReportId":"…"}`. عند الفشل: `{"status":"failed","contentHash":"…","error":"…"}`. أرسل في الحالتين نفس `contentHash` الذي بدأت به.

إن توقف التطبيق في منتصف الرفع فاقرأ الحزمة من جديد: `submission.status = "uploading"` تعني أن رفعًا سابقًا لم تُسجَّل نتيجته. تحقق من منصة قيمة أولًا، ثم سجّل النتيجة أو أعد البدء مع `confirmReupload`.

## 2. الجلسة والترويسات

التطبيق يستخدم جلسة الكوكيز نفسها التي يستخدمها المتصفح. كل المسارات على نطاق الموقع تحت `/api`.

| الكوكي | الغرض | المدة |
|---|---|---|
| `sv_identity` | هوية الجهاز (HttpOnly) | سنتان |
| `sv_session` | الجلسة (HttpOnly) | 24 ساعة من آخر نشاط |
| `sv_csrf` | رمز الحماية، ويُقرأ من العميل | سنتان |

**تسجيل الدخول**

1. `GET /api/auth/me` بلا كوكيز: يعيد الثلاثة في `Set-Cookie`. احفظها كلها.
2. `POST /api/auth/login` مع الكوكيز الثلاثة:

```http
POST /api/auth/login
Content-Type: application/json
Cookie: sv_identity=…; sv_session=…; sv_csrf=…
x-csrf-token: <قيمة sv_csrf>

{"username":"…","password":"…"}
```

يمكن إرسال `phone` بدل `username`. الحد 30 محاولة كل 10 دقائق لكل عنوان IP.

**ترويسات الطلبات من خارج المتصفح**

| الطلب | الترويسات |
|---|---|
| `GET` | `Cookie` بالثلاثة |
| `PATCH` و`POST` و`DELETE` | `Cookie`، و`x-csrf-token` بقيمة `sv_csrf`، و`Content-Type: application/json` |
| رفع PDF | مثل السابق، لكن اترك `Content-Type` لمكتبة `multipart/form-data` |

- مسارات `/api/mv/*` لا ترفض اليوم طلبًا بلا `x-csrf-token`، بخلاف مسارات الحساب والصلاحيات. أرسله دائمًا حتى لا يتعطل التطبيق إن فُعِّل الفحص لاحقًا.
- إن وصل `Set-Cookie` في أي رد فاستبدل به القيمة المحفوظة. ردود `/api/mv/*` عبر نطاق الموقع لا تحمله، لذلك اطلب `GET /api/auth/me` قبل كل دفعة رفع لتجديد الجلسة.
- رد 401 يعني انتهاء الجلسة: أعد تسجيل الدخول من الخطوة 1.
- لا ترسل `userId` أو `companyId`. المستخدم والشركة يؤخذان من الجلسة فقط.
- الحد العام 120 طلبًا في الدقيقة لكل عنوان IP، وبعده 429.

## 3. المسارات والصلاحيات

| المسار | الصلاحية |
|---|---|
| `GET /api/mv/taqeem/projects` | `reports.access` |
| `GET /api/mv/projects/:id/taqeem` | `reports.access` |
| `PATCH /api/mv/projects/:id/taqeem` | `project_workflow.edit` |
| `PATCH /api/mv/projects/:id/taqeem/assets` | `project_workflow.edit`، ومعها `asset_data.edit` لحقول الأصل نفسها |
| `POST` و`DELETE /api/mv/projects/:id/taqeem/ready` | `reports.generate` |
| `GET /api/mv/projects/:id/taqeem/excel?type=assets\|full` | `reports.download` |
| `POST /api/mv/projects/:id/taqeem/report-pdf` | `reports.generate` |
| `GET /api/mv/projects/:id/taqeem/report-pdf` | `reports.download` |
| `PATCH /api/mv/projects/:id/taqeem/submission` | `reports.edit` |

حساب التطبيق يحتاج `reports.access` و`reports.download` و`reports.edit`. المسارات المتبقية تستخدمها شاشة «جاهزية قيمة» في سبارك فيجن.

## 4. قائمة المشاريع

`GET /api/mv/taqeem/projects?scope=ready&page=1&limit=20&q=`

| المعامل | القيم |
|---|---|
| `scope` | `ready` (الافتراضي): المشاريع التي اعتُمد استعدادها. `all`: كل مشاريع الشركة. النطاقان للقراءة فقط: يعرضان آخر فحص مخزّن ولا يعيدان الفحص |
| `page` | من 1 |
| `limit` | حتى 50، والافتراضي 20 |
| `q` | جزء من اسم المشروع أو رقمه المرجعي أو رقم التقرير أو اسم العميل |

```json
{
  "schemaVersion": 1,
  "scope": "ready",
  "page": 1,
  "limit": 20,
  "total": 1,
  "items": [
    {
      "id": "6b23bb564c1344741c2fb8ed",
      "referenceNumber": "PO26000100",
      "reportNumber": "R-2026-01",
      "name": "أسطول نقل",
      "clientName": "شركة المثال للنقل",
      "status": "ready",
      "contentHash": "4284f62c…",
      "assetCount": 4,
      "total": 1140000,
      "blockerCount": 0,
      "checkedAt": "2026-12-17T11:15:44.546Z",
      "readyAt": "2026-12-17T11:16:02.120Z",
      "taqeemReportId": null
    }
  ]
}
```

- `total` في جذر الرد عدد المشاريع، و`items[].total` مجموع قيم الأصول.
- `reportNumber` رقم التقرير الذي سيُرفع إلى قيمة، وهو نفس `report.reportNumber` في الحزمة: «رقم التقرير» في بيانات التقرير، ثم `referenceNumber` (رقم المشروع) إن كان فارغًا، ثم `null`. اعرضه هو في عمود رقم التقرير.
- `scope=ready` قد يعيد مشروعًا حالته `outdated` أو `submitted` أو غيرهما. ارفع ما حالته `ready` فقط، وافتح `GET …/projects/:id/taqeem` قبل الرفع لأنه يعيد الفحص.
- في `scope=all` تكون حقول الفحص `null` لمشروع لم يُفحص بعد.

## 5. حزمة المشروع

`GET /api/mv/projects/:id/taqeem`

```json
{
  "schemaVersion": 1,
  "project": { "id": "6b23bb564c1344741c2fb8ed", "referenceNumber": "PO26000100", "name": "أسطول نقل" },
  "status": "ready",
  "contentHash": "4284f62cba6569f2b6a4e79cbb91294b619664ec6606f18de0b73fecb0cd2f10",
  "report": {
    "reportNumber": "PO26000100",
    "reportType": "سردي (شامل)",
    "clientName": "شركة المثال للنقل",
    "purpose": "البيع",
    "basis": "القيمة السوقية",
    "premise": "أعلى وأفضل استخدام",
    "inspectionDate": "2026-12-01",
    "valuationDate": "2026-12-05",
    "issueDate": "2026-12-10",
    "overallDescription": "أسطول نقل ومعدات"
  },
  "participants": [
    {
      "memberId": "6b23bb564c1344741c2fb8df",
      "name": "مدير الشركة",
      "membershipNo": "1210000001",
      "roles": ["جمع وتحليل البيانات", "التقييم واستنتاج القيمة", "اعتماد التقرير"],
      "percentage": 50
    }
  ],
  "assets": [
    {
      "assetId": "6b23bb564c1344741c2fb8f0",
      "no": 1,
      "name": "شاحنة نقل",
      "sector": "المواصلات",
      "partialDescription": "رأس تريلا، 440 حصان",
      "siteScope": "خارج الموقع",
      "manufacturer": "مرسيدس-بنز",
      "model": "Actros 3344",
      "year": 2019,
      "origin": "ألمانيا",
      "location": "الرياض",
      "condition": "جيد جداً",
      "approach": "السوق",
      "method": "طريقة المعاملات المقارنة",
      "unitValue": 285000,
      "quantity": 1,
      "value": 285000,
      "weight": 1,
      "finalOpinion": 285000
    }
  ],
  "totals": { "assetCount": 1, "sum": 285000, "finalValue": 285000 },
  "reportPdf": {
    "available": true,
    "name": "التقرير النهائي.pdf",
    "url": "/api/mv/projects/6b23bb564c1344741c2fb8ed/taqeem/report-pdf"
  },
  "issues": [],
  "submission": null
}
```

- القيم في `report` و`roles` و`sector` و`siteScope` و`condition` و`approach` و`method` مكتوبة بنص قوائم منصة قيمة حرفيًا.
- **نوع الأصل والحالة المقاربان:** إن لم يكن للقيمة مقابل حرفي في قوائم قيمة، تُرفع أقرب قيمة فيها، ولا يتغير الأصل نفسه في سبارك.
  - `sector`: نوع الأصل الذي اختاره المستخدم للأصل في الشاشة، ثم النوع الافتراضي للمشروع، ثم أقرب قطاع من بيانات الأصل. أقرب قطاع يُستنتج بقاموس كلمات ثابت (`taqeem-approximation.ts`)، بالترتيب: نوع الأصل المكتوب في «تقييم الأصول»، اسم الأصل، اسم نوع التقييم، الوصف، ثم قالب نوع التقييم وتصنيف الأصل. مثال: «سيارة» و«شاحنة» ← المواصلات. الأصل الذي لا يقترب من أي قطاع (مثل الأثاث المكتبي) يبقى بلا قطاع.
  - `condition`: أقرب حالة في قائمة قيمة. مثال: «سكراب» ← خردة، «رديء جدًا» ← ضعيف، «Used» ← جيد. الحالة التي لا تقترب من شيء (مثل «أخرى») تبقى معوقًا.
  - كل تقريب تنبيه لا معوق: `asset_sector_approximated` (فقط حين يُرفع القطاع المقارب فعلًا، لا حين يأتي من النوع الافتراضي للمشروع) أو `asset_condition_approximated`. نفس البيانات تعطي دائمًا نفس النتيجة، فلا تتغير البصمة بين فحصين.
- القيمة الناقصة `null`، ولا يوضع بدلها نص. «غير محدد» في `manufacturer` أو `model` تعني أن المستخدم اختارها.
- `value` قيمة الأصل كاملًا: `unitValue × quantity`.
- كل أصل صف واحد مهما كانت كميته، والكمية إن زادت عن 1 تُكتب في آخر `partialDescription` («الكمية 3»).
- الأصول المستبعدة لا تظهر في `assets` ولا تدخل في `totals`، و`no` متسلسل بلا فجوات.
- `submission` هي آخر رفع مسجل: `{ status, taqeemReportId, contentHash, error, at }`.

**الحالات `status`**

| القيمة | المعنى |
|---|---|
| `incomplete` | يوجد معوق واحد على الأقل |
| `eligible` | البيانات مكتملة ولم يُعتمد الاستعداد |
| `ready` | اعتُمد الاستعداد والبيانات لم تتغير بعده |
| `outdated` | تغيرت البيانات بعد اعتماد الاستعداد أو بعد إنشاء المسودة، أو ظهر معوق جديد |
| `uploading` | رفع جارٍ بالمحتوى الحالي |
| `submitted` | أُنشئت مسودة في منصة قيمة بالمحتوى الحالي |
| `failed` | فشل آخر رفع للمحتوى الحالي |

**`contentHash`** بصمة SHA-256 لبيانات التقرير والمشاركين والأصول والقيمة النهائية. تتغير مع أي تغيير فيها، فهي الدليل على أن ما رُفع هو ما اعتُمد.

**النواقص `issues`**

```json
{
  "code": "asset_year_missing",
  "level": "blocker",
  "stage": 2,
  "assetId": "6b23bb564c1344741c2fb8f0",
  "field": "year",
  "message": "الأصل رقم 1 (شاحنة نقل): سنة الصنع مطلوبة",
  "params": { "no": 1, "name": "شاحنة نقل" }
}
```

`level` إما `blocker` يمنع الاستعداد أو `warning` لا يمنعه. `stage` رقم مرحلة منصة قيمة: 1 أو 2 أو 4. اعتمد في الكود على `code`، واعرض `message` للمستخدم.

## 6. الملفات

- `GET …/excel?type=assets`: قالب منصة قيمة الرسمي معبأ بالأصول. يعيد 409 `assets_incomplete` إن وُجدت معوقات في مرحلة الأصول.
- `GET …/excel?type=full`: كل بيانات المشروع والبيانات غير المكتملة، ومتاح دائمًا. للمراجعة وليس للرفع.
- `GET …/report-pdf`: نسخة PDF المعتمدة. `ETag` هي بصمة SHA-256 للملف، فاستخدمها للتحقق من اكتمال التنزيل.

اسم الملف العربي في `Content-Disposition` ضمن `filename*=UTF-8''…`.

## 7. تسجيل نتيجة الرفع

`PATCH /api/mv/projects/:id/taqeem/submission`

| الحقل | القاعدة |
|---|---|
| `status` | `uploading` أو `draft_created` أو `failed` |
| `contentHash` | إلزامي دائمًا: بصمة الحزمة التي رُفعت |
| `taqeemReportId` | إلزامي مع `draft_created`، حتى 120 حرفًا |
| `error` | اختياري مع `failed`، حتى 1000 حرف |
| `confirmReupload` | `true` لتكرار رفع نفس المحتوى بعد تأكيد المستخدم |

الرد: `{ "schemaVersion", "status", "contentHash", "submission" }`.

- `uploading` يُقبل فقط لمشروع معتمد «مستعد للرفع» بمحتواه الحالي.
- `draft_created` و`failed` يُقبلان ببصمة الرفع الجاري حتى لو تغيّر المشروع أثناءه، حتى لا يضيع رقم المسودة. حالة المشروع بعدها `outdated`.

## 8. الأخطاء

كل الأخطاء JSON بالشكل `{ "statusCode", "error", "message" }`، ومعها أحيانًا حقول إضافية.

| الرد | السبب |
|---|---|
| 400 | حقل غير معروف أو قيمة غير صالحة |
| 401 | لا توجد جلسة |
| 403 | لا توجد صلاحية |
| 404 | المشروع غير موجود أو يخص شركة أخرى، أو لا توجد نسخة PDF |
| 409 | انظر الجدول التالي |
| 429 | تجاوز حد الطلبات |

| `error` مع 409 | ما يفعله التطبيق |
|---|---|
| `content_changed` | اقرأ الحزمة من جديد. الرد يحمل `contentHash` الحالي |
| `not_ready` | اطلب من المستخدم اعتماد الاستعداد في سبارك فيجن |
| `already_submitted` | اعرض `taqeemReportId` من الرد، ولا تكرر الرفع إلا بعد موافقة المستخدم |
| `upload_in_progress` | تحقق من الرفع السابق (`startedAt`) قبل `confirmReupload` |
| `submission_changed` | غيّر جهاز آخر الحالة. اقرأ الحزمة من جديد |
| `assets_incomplete` | أكمل بيانات الأصول في سبارك فيجن |

رموز 409 التالية تخص شاشة سبارك فيجن: `not_eligible` و`total_changed` و`report_is_draft` و`report_outdated`.

## 9. مسارات شاشة «جاهزية قيمة»

للمطورين داخل سبارك فيجن، وتطبيق الرفع لا يحتاجها. كل حفظ يعيد نفس رد `GET …/taqeem?view=screen`، أي الحزمة ومعها كائن `screen` (القيم الأصلية والقوائم والفريق والاقتراحات). `view=screen` ليس جزءًا من العقد الثابت.

في هذا الرد تأتي نواقص الأصول مختصرة في `screen.assetIssues`: `{ at, kinds, byAsset }`، فكل نوع نقص يُرسل مرة واحدة، ولكل أصل أرقام أنواعه. أما `issues` فيحمل بقية النواقص فقط، و`at` موضع نواقص الأصول فيه. حزمة `GET …/taqeem` بلا `view` تبقى كاملة.

- `PATCH …/taqeem`: `defaultSector` و`defaultSiteScope` و`participants: [{ memberId, roles, percentage }]` و`adoptAssetsTotal: { expectedTotal }` و`reportDraft`. كلها اختيارية.
- `PATCH …/taqeem/assets`: `{ "assetIds": ["…"], "set": { … } }`.
  - فردي أو جماعي: `sector` و`siteScope` و`brandUnavailable` و`modelUnavailable` و`excluded` و`excludeReason` (إلزامي مع الاستبعاد).
  - أصل واحد في الطلب: `name` و`description` و`manufacturer` و`model` و`year` و`origin` و`location` و`condition`. تُحفظ في حقول الأصل الأصلية.
  - الرد يحمل الصفوف المعدلة فقط في `assets` و`screen.assetDetails` و`screen.excludedAssets`.
- `screen.assetDetails[]`: لكل أصل إعداداته الخام (`sector` و`siteScope` …) وقيم سبارك المعروضة، ومعها:
  - `sectorGuess`: `{ value, source, from }` القطاع المقارب من بيانات الأصل، أو `null`. يُحسب لكل أصل بلا قطاع خاص حتى مع وجود نوع افتراضي للمشروع، ليُعرض اقتراحًا.
  - `sectorSource`: مصدر القطاع الذي سيُرفع فعلًا: `"asset"` أو `"project"` أو `"guess"`، أو `null` إن لم يوجد (معوق `asset_sector_missing`).
  - `conditionGuess`: `{ value, from }` الحالة المقاربة، أو `null`.
- `POST …/ready`: `{ "contentHash" }` اختياري. السيرفر يعيد الفحص دائمًا.
- `POST …/report-pdf`: حقل `file` حتى 100MB. ‏`ageMs` (عمر الملف منذ بدء إنتاجه) أو `capturedAt` (وقت إنتاجه) مطلوب، وبدونهما يُرفض الطلب بـ 400. يُرفض بـ 409 إن تغيّر المشروع بعده. الملف الجديد يحل محل السابق، ويُحذف السابق.

**القيمة النهائية = مجموع الأصول** (تبويب «تقييم الأصول»):

- `GET …/projects/:id/final-value`: `{ assetCount, pendingCount, complete, sum, finalValue, matches, excludedIds }`. قراءة فقط.
- `PATCH …/projects/:id/final-value`: `{ "expectedTotal" }`. يحفظ المجموع في بيانات التقرير رقمًا وكتابةً. يعيد 409 `assets_incomplete` قبل اكتمال الأصول، و`total_changed` إن تغيّر المجموع.

البيانات المخزنة في `taqeem` على وثيقة المشروع ووثيقة الأصل، وأنواعها في `src/machine-valuation/types.ts` و`src/assets/types.ts`. المطابقة كلها في `src/machine-valuation/taqeem/taqeem-mapping.ts`، والقالب الرسمي في `assets/taqeem/taqeem-assets-template.xlsx`.

الاختبارات:

```bash
node --import tsx --test --test-force-exit tests/taqeem-*.test.ts
```

## 10. رابط محجوز

`valuetech://taqeem/machines?projectId=<id>`

محجوز لفتح تطبيق الرفع على مشروع محدد من سبارك فيجن. **غير منفذ حاليًا**؛ لا تستخدم هذا المسار لغرض آخر.
