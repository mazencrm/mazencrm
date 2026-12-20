#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
يبني نسخة تطبيق لمكتب عقاري في مسار لوحده جوه المستودع.

    python3 tools/make-client.py --name "عقارات الرحمة" --slug elrahma --logo logo.png
    python3 tools/make-client.py --name "..." --slug ... --logo ... --phone 01012345678

النتيجة: clients/<slug>/ فيه نسخة كاملة من التطبيق:
  - manifest باسم المكتب (ده اللي بيظهر تحت الأيقونة بعد التثبيت)
  - أيقونات بلوجو المكتب
  - شاشة بداية بلوجو المكتب واسمه
  - تخزين منفصل تمامًا عن النسخة الأصلية وعن أي نسخة تانية
  - نفس خدمة الإشعارات

النسخة الأصلية (الجذر) مش بتتغير خالص.
"""
import argparse
import base64
import io
import os
import re
import shutil
import sys

try:
    from PIL import Image, ImageDraw
except ImportError:
    sys.exit("محتاج Pillow: pip install pillow")

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)


def die(msg):
    sys.exit("خطأ: " + msg)


def fit_square(img, size, pad, rounded=False, bg=(255, 255, 255)):
    """يرسم اللوجو جوه مربع بخلفية بيضا وهو محافظ على نسبه."""
    inner = max(1, int(size * (1 - 2 * pad)))
    im = img.copy()
    im.thumbnail((inner, inner), Image.LANCZOS)
    tile = Image.new("RGBA", (size, size), bg + (255,))
    pos = ((size - im.width) // 2, (size - im.height) // 2)
    if im.mode in ("RGBA", "LA", "P"):
        im = im.convert("RGBA")
        tile.paste(im, pos, im)
    else:
        tile.paste(im.convert("RGB"), pos)
    if rounded:
        mask = Image.new("L", (size, size), 0)
        ImageDraw.Draw(mask).rounded_rectangle([0, 0, size - 1, size - 1], radius=int(size * 0.22), fill=255)
        out = Image.new("RGBA", (size, size), (0, 0, 0, 0))
        out.paste(tile, (0, 0), mask)
        return out
    return tile.convert("RGB")


def fit_plain(img, max_side):
    """اللوجو نفسه (بدون خلفية) بحجم أقصى، للحفاظ على الشفافية."""
    im = img.copy()
    im.thumbnail((max_side, max_side), Image.LANCZOS)
    if im.mode not in ("RGBA", "LA"):
        im = im.convert("RGBA")
    return im


def data_uri(img, fmt="PNG"):
    buf = io.BytesIO()
    img.save(buf, format=fmt, optimize=True)
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


def save_png(img, path):
    img.save(path, format="PNG", optimize=True)


def patch(text, old, new, what):
    if text.count(old) != 1:
        die("مش لاقي مكان واحد لـ %s (لقيت %d)" % (what, text.count(old)))
    return text.replace(old, new, 1)


def main():
    ap = argparse.ArgumentParser(description="بناء نسخة تطبيق لمكتب في clients/<slug>/")
    ap.add_argument("--name", required=True, help="اسم المكتب كما سيظهر تحت الأيقونة وجوه التطبيق")
    ap.add_argument("--slug", required=True, help="مسار لاتيني قصير للحروف والأرقام والشرطة، مثال: elrahma")
    ap.add_argument("--logo", required=True, help="ملف اللوجو (PNG أو JPG)")
    ap.add_argument("--phone", default="", help="رقم واتساب المكتب (اختياري)")
    ap.add_argument("--units-label", default="وحدات المكتب",
                    help="اسم قسم وحدات المكتب كما يظهر في شريط التنقل (افتراضي: وحدات المكتب)")
    ap.add_argument("--push-worker", required=True,
                    help="عنوان سيرفر الإشعارات الخاص بالمكتب، مثال: https://crm-elrahma.xxx.workers.dev")
    ap.add_argument("--out", default="", help="مجلد الناتج (افتراضي clients/<slug>)")
    ap.add_argument("--sw-version", default="v17", help="إصدار كاش الـservice worker (ارفعه لما ملفات النسخة تتغير)")
    args = ap.parse_args()

    name = " ".join(args.name.split())
    if not name:
        die("اسم المكتب فاضي")
    if len(name) > 40:
        die("اسم المكتب أطول من 40 حرف")
    if not re.match(r"^[a-z0-9][a-z0-9-]{1,30}$", args.slug):
        die("الـ slug لازم حروف إنجليزي صغيرة/أرقام/شرطة، من 2 لـ 31 حرف")
    if not os.path.isfile(args.logo):
        die("ملف اللوجو مش موجود: " + args.logo)
    push_worker = args.push_worker.strip().rstrip("/")
    if not re.match(r"^https://[A-Za-z0-9.-]+$", push_worker):
        if re.match(r"^http://(127\.0\.0\.1|localhost)(:\d+)?$", push_worker):
            print("تحذير: سيرفر إشعارات محلي (http) — للاختبار بس، مش للبيع.")
        else:
            die("عنوان سيرفر الإشعارات لازم يكون https://… من غير مسار في الآخر")

    out = args.out or os.path.join("clients", args.slug)
    out_abs = out if os.path.isabs(out) else os.path.join(REPO, out)
    if os.path.exists(out_abs):
        die("المسار موجود بالفعل: " + out_abs)

    src_index = os.path.join(REPO, "index.html")
    src_sw = os.path.join(REPO, "sw.js")
    for f in (src_index, src_sw):
        if not os.path.isfile(f):
            die("مش لاقي " + f)

    logo = Image.open(args.logo)
    if logo.width < 64 or logo.height < 64:
        die("اللوجو صغير أوي (أقل من 64 بكسل)")

    os.makedirs(out_abs)

    # ---------- الأيقونات ----------
    save_png(fit_square(logo, 192, 0.12), os.path.join(out_abs, "icon-192.png"))
    save_png(fit_square(logo, 512, 0.12), os.path.join(out_abs, "icon-512.png"))
    save_png(fit_square(logo, 512, 0.22), os.path.join(out_abs, "icon-512-maskable.png"))
    save_png(fit_square(logo, 180, 0.12), os.path.join(out_abs, "apple-touch-icon-180.png"))

    splash = data_uri(fit_square(logo, 384, 0.10, rounded=True))
    logo_uri = data_uri(fit_plain(logo, 320))

    # ---------- manifest ----------
    with open(os.path.join(REPO, "manifest.webmanifest"), encoding="utf-8") as f:
        manifest = f.read()
    manifest = patch(manifest, '"name": "CRM Mazen"', '"name": "%s"' % name, "manifest name")
    manifest = patch(manifest, '"short_name": "CRM Mazen"', '"short_name": "%s"' % name, "manifest short_name")
    manifest = patch(manifest, '"description": "مدير علاقات العملاء للعقارات"',
                     '"description": "إدارة عملاء ووحدات — %s"' % name, "manifest description")
    with open(os.path.join(out_abs, "manifest.webmanifest"), "w", encoding="utf-8") as f:
        f.write(manifest)

    # ---------- index.html ----------
    with open(src_index, encoding="utf-8") as f:
        html = f.read()

    html = patch(html, "<title>CRM Mazen</title>", "<title>%s</title>" % name, "title")
    html = patch(html, '<meta name="apple-mobile-web-app-title" content="CRM Mazen">',
                 '<meta name="apple-mobile-web-app-title" content="%s">' % name, "apple title")
    html = patch(html, '<h1 id="appName">CRM Mazen</h1>', '<h1 id="appName">%s</h1>' % name, "header name")

    html, n = re.subn(r'(<img class="splash-logo" id="splashLogo" src=")data:image/png;base64,[^"]*(")',
                      lambda m: m.group(1) + splash + m.group(2), html, count=1)
    if n != 1:
        die("مش لاقي صورة شاشة البداية")

    old_lock = ('    <div class="splash-lock" id="splashLock">\n'
                '      <div class="splash-crm">CRM</div>\n'
                '      <div class="splash-rule"></div>\n'
                '      <div class="splash-maz">MAZEN</div>\n'
                '    </div>\n'
                '    <div class="splash-office" id="splashOffice" hidden></div>')
    new_lock = ('    <div class="splash-lock" id="splashLock" hidden>\n'
                '      <div class="splash-crm">CRM</div>\n'
                '      <div class="splash-rule"></div>\n'
                '      <div class="splash-maz">MAZEN</div>\n'
                '    </div>\n'
                '    <div class="splash-office" id="splashOffice">%s</div>' % name)
    html = patch(html, old_lock, new_lock, "شاشة البداية")

    html = patch(html, "var APP_NAME = 'CRM Mazen';", "var APP_NAME = '%s';" % name, "APP_NAME")
    html = patch(html, '<meta name="application-name" content="CRM Mazen">',
                 '<meta name="application-name" content="%s">' % name, "اسم التطبيق في الميتا")
    html = patch(html, '<div class="splash-maz">MAZEN</div>',
                 '<div class="splash-maz">%s</div>' % name, "اسم المكتب في شاشة البداية")
    html = patch(html, "var PUSH_WORKER = 'https://mazencrm-push.mazentrader144.workers.dev';",
                 "var PUSH_WORKER = '%s';" % push_worker, "سيرفر الإشعارات")
    html = patch(html, "var UNITS_LABEL_DEFAULT = 'وحدات الرحمة';",
                 "var UNITS_LABEL_DEFAULT = '%s';" % args.units_label, "اسم قسم الوحدات")
    html = patch(html, '<span id="navUnitsLbl">وحدات الرحمة</span>',
                 '<span id="navUnitsLbl">%s</span>' % args.units_label, "اسم قسم الوحدات في الشريط")
    html = patch(html, "var KEY = 'mazen.crm.v1';", "var KEY = 'crm.%s.v1';" % args.slug, "مفتاح التخزين")
    html = patch(html, "var DEVICE_KEY = 'mazen.crm.device';",
                 "var DEVICE_KEY = 'crm.%s.device';" % args.slug, "مفتاح الجهاز")

    seed = "var APP_VERSION = '2.0';"
    seed_new = seed + "\nvar SEED = {name: '%s', phone: '%s', logo: '%s'};" % (name, args.phone.strip(), logo_uri)
    html = patch(html, seed, seed_new, "APP_VERSION")

    html = patch(html, "    var raw = localStorage.getItem(KEY);\n    if(!raw) return;",
                 "    var raw = localStorage.getItem(KEY);\n    if(!raw){ if(SEED) db.settings = normSettings(SEED); return; }",
                 "تحميل الإعدادات الافتراضية")

    with open(os.path.join(out_abs, "index.html"), "w", encoding="utf-8") as f:
        f.write(html)

    # ---------- sw.js ----------
    with open(src_sw, encoding="utf-8") as f:
        sw = f.read()
    sw = patch(sw, "/* CRM Mazen service worker */", "/* %s - service worker */" % name, "تعليق الـSW")
    sw = patch(sw, "const CACHE = 'crm-mazen-v17';", "const CACHE = 'crm-%s-%s';" % (args.slug, args.sw_version), "اسم الكاش")
    sw = patch(sw, "const PUSH_WORKER = 'https://mazencrm-push.mazentrader144.workers.dev';",
               "const PUSH_WORKER = '%s';" % push_worker, "سيرفر الإشعارات في الـSW")
    with open(os.path.join(out_abs, "sw.js"), "w", encoding="utf-8") as f:
        f.write(sw)

    # ---------- README ----------
    with open(os.path.join(out_abs, "README.md"), "w", encoding="utf-8") as f:
        f.write(
            "# %s\n\n"
            "نسخة تطبيق **%s**.\n\n"
            "- المسار: `clients/%s/`\n"
            "- اسم المكتب في الـmanifest: %s\n"
            "- مفتاح التخزين: `crm.%s.v1` (منفصل عن أي نسخة تانية)\n"
            "- سيرفر الإشعارات: %s\n\n"
            "## تحديث النسخة\n\n"
            "التعديلات بتيجي من نسخة الأصل. لإعادة توليد النسخة بعد تحديث التطبيق:\n\n"
            "```bash\n"
            "python3 tools/make-client.py --name \"%s\" --slug %s --logo <اللوجو> --out /tmp/out\n"
            "# ثم انقل الملفات (index.html و sw.js و manifest.webmanifest) هنا\n"
            "```\n\n"
            "أو افتح التطبيق ← الإعدادات وغيّر الاسم/اللوجو/الرقم من هناك (بيتحفظ على الجهاز).\n"
            % (name, name, args.slug, name, args.slug, push_worker, name, args.slug))

    files = sorted(os.listdir(out_abs))
    total = sum(os.path.getsize(os.path.join(out_abs, x)) for x in files)
    print("تم إنشاء النسخة: %s" % out_abs)
    print("اسم المكتب: %s" % name)
    print("المسار على الموقع: /%s/" % out.replace(os.sep, "/"))
    print("سيرفر الإشعارات: %s" % push_worker)
    print("الملفات: %s" % ", ".join(files))
    print("الحجم: %.0f كيلوبايت" % (total / 1024.0))


if __name__ == "__main__":
    main()
