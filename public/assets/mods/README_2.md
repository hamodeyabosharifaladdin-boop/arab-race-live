# المودات (Mods) — تعديل اللعبة بدون كتابة كود

كل شيء هنا ملفات JSON تعدّلها مباشرة من GitHub (زر ✏️ Edit) ثم Commit، وبعد إعادة نشر Railway تظهر في القوائم.

## 1) ثيم/موسم جديد — `themes.json`
أضف عنصراً داخل `themes`:
```json
{ "id": "my_theme", "name": "ثيمي", "icon": "🎨", "desc": "وصف قصير",
  "colors": { "sky": "#112233", "fog": "#223344", "curb": "#ffffff", "barrier": "#ff0000" },
  "sunIntensity": 1, "css": { "filter": "saturate(1.2)", "tint": "rgba(255,0,0,.08)" } }
```
- `id`: أحرف إنجليزية صغيرة وأرقام و`_` فقط.
- ألوان 3D المتاحة: `sky fog ground road curb curb2 ambient sun barrier walk`.
- `css.filter` و`css.tint` يطبّقان على مضمار 2D.
- يظهر في تبويب «المظهر ← مودات الأجواء».

## 2) حدث/تأثير جنون — `events.json`
```json
{ "id": "my_event", "name": "عاصفتي", "icon": "🌪️", "type": "sandstorm", "durationSec": 10, "factor": 0.5, "sfx": "storm" }
```
الأنواع المسموحة فقط: `team_turbo` `sandstorm` `hit_leader` `shuffle` `fireworks`.
- شغّله يدوياً من تبويب «السباق ← مودات الأحداث».
- أو اربطه بهدية: تبويب «الهدايا» ← اختر الهدية ← خانة «مود الحدث».

## 3) سيارة أو عنصر بيئة `.glb` (مثل Kenney CC0)
1. ارفع الملف إلى `public/assets/models/`.
2. أضف اسمه في `public/assets/models/manifest.json` داخل `cars.files` (سيارات) أو `props` (عناصر بيئة).
3. الحجم والاتجاه يُضبطان تلقائياً. التفاصيل في `public/assets/models/README.md`.

## 4) مؤثرات صوتية خارجية (اختياري)
ارفع ملف `.ogg`/`.mp3` إلى `public/assets/sfx/` وسجّله في `public/assets/sfx/manifest.json`. بدونه تُستخدم أصوات مُولَّدة خفيفة.
