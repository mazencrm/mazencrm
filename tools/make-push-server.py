#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
ينشئ سيرفر إشعارات (Cloudflare Worker + D1 + مفاتيح VAPID) لمكتب واحد.

    export CLOUDFLARE_API_TOKEN=...
    export CLOUDFLARE_ACCOUNT_ID=...
    python3 tools/make-push-server.py --slug elrahma --email office@example.com

بعدها بيطبع أمر make-client اللي بيبني نسخة المكتب مربوطة بالسيرفر ده.

--dry-run : كل حاجة من غير أي نداء لـ Cloudflare (بيتحقق من الإعداد والكود بس).
"""
import argparse
import json
import os
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
WORKER = os.path.join(REPO, "worker", "worker.js")
SCHEMA = os.path.join(REPO, "worker", "schema.sql")
KEYS_DIR = os.path.expanduser("~/.crm-push")
WRANGLER = os.environ.get("WRANGLER", "npx wrangler")
APP_ORIGIN = os.environ.get("APP_ORIGIN", "https://mazencrm.github.io")


def die(msg):
    sys.exit("خطأ: " + msg)


def run(cmd, stdin_data=None, dry=False, capture=True):
    if dry:
        print("   [dry-run] " + " ".join(cmd))
        return ""
    print("   $ " + " ".join(cmd))
    p = subprocess.run(cmd, input=stdin_data, text=True, capture_output=capture)
    out = (p.stdout or "") + (p.stderr or "")
    if p.returncode != 0:
        print(out[-2000:])
        die("فشل الأمر: " + " ".join(cmd))
    return out


def gen_vapid():
    """مفاتيح VAPID: P-256. بترجع (public_b64url, private_b64url)."""
    js = (
        "const c=require('crypto');"
        "const {privateKey}=c.generateKeyPairSync('ec',{namedCurve:'prime256v1'});"
        "const j=privateKey.export({format:'jwk'});"
        "const b=s=>Buffer.from(s,'base64url');"
        "const pub=Buffer.concat([Buffer.from([4]),b(j.x),b(j.y)]).toString('base64url');"
        "process.stdout.write(JSON.stringify({public:pub,private:j.d}));"
    )
    p = subprocess.run(["node", "-e", js], text=True, capture_output=True)
    if p.returncode != 0:
        die("مش قادر أولّد مفاتيح VAPID: " + (p.stderr or "")[:300])
    d = json.loads(p.stdout)
    return d["public"], d["private"]


def main():
    ap = argparse.ArgumentParser(description="سيرفر إشعارات لمكتب على Cloudflare")
    ap.add_argument("--slug", required=True, help="نفس الـslug بتاع نسخة المكتب (elrahma)")
    ap.add_argument("--email", required=True, help="إيميل للـVAPID_SUBJECT (بيتسجل عند مزود الإشعارات)")
    ap.add_argument("--dry-run", action="store_true", help="من غير أي نداء لـCloudflare")
    args = ap.parse_args()

    slug = args.slug
    if not re.match(r"^[a-z0-9][a-z0-9-]{1,30}$", slug):
        die("الـ slug لازم حروف إنجليزي صغيرة/أرقام/شرطة")
    if not os.path.isfile(WORKER) or not os.path.isfile(SCHEMA):
        die("مش لاقي worker/worker.js أو worker/schema.sql")

    name = "crm-" + slug
    token = os.environ.get("CLOUDFLARE_API_TOKEN", "")
    account = os.environ.get("CLOUDFLARE_ACCOUNT_ID", "")
    if not args.dry_run and (not token or not account):
        die("محتاج CLOUDFLARE_API_TOKEN و CLOUDFLARE_ACCOUNT_ID في البيئة (أو استخدم --dry-run)")

    gen_dir = os.path.join(REPO, "worker", ".generated", slug)
    os.makedirs(gen_dir, exist_ok=True)
    cfg = os.path.join(gen_dir, "wrangler.toml")

    print("1) توليد مفاتيح VAPID")
    pub, priv = gen_vapid()
    print("   VAPID_PUBLIC = " + pub)

    print("2) قاعدة D1: " + name)
    if args.dry_run:
        db_id = "DRY-RUN-DATABASE-ID"
        run([*WRANGLER.split(), "d1", "create", name], dry=True)
    else:
        out = run([*WRANGLER.split(), "d1", "create", name])
        m = re.search(r'database_id\s*=\s*"([^"]+)"', out)
        if not m:
            # wrangler 4 ما بيعرضش database_id؛ بنجيبه من القائمة
            lst = run([*WRANGLER.split(), "d1", "list", "--json"])
            try:
                rows = json.loads(lst[lst.index('['):])
            except Exception:
                rows = []
            hit = [r for r in rows if r.get("name") == name]
            if not hit:
                die("مش لاقي database_id للسيرفر " + name)
            db_id = hit[0].get("uuid") or hit[0].get("database_id")
        else:
            db_id = m.group(1)
    print("   database_id = " + db_id)

    print("3) كتابة الإعداد: " + cfg)
    with open(cfg, "w", encoding="utf-8") as f:
        f.write(
            'name = "%s"\n'
            'main = "../../worker.js"\n'
            'compatibility_date = "2026-12-19"\n\n'
            "# سيرفر مستقل لكل مكتب: قاعدة بيانات ومفاتيح لوحدها.\n\n"
            "[[d1_databases]]\n"
            'binding = "DB"\n'
            'database_name = "%s"\n'
            'database_id = "%s"\n\n'
            "[vars]\n"
            'VAPID_PUBLIC = "%s"\n'
            'VAPID_SUBJECT = "mailto:%s"\n'
            'APP_ORIGIN = "%s"\n\n'
            "[triggers]\n"
            'crons = ["* * * * *"]\n'
            % (name, name, db_id, pub, args.email, APP_ORIGIN)
        )

    print("4) نشر الـWorker")
    if args.dry_run:
        run([*WRANGLER.split(), "deploy", "--config", cfg, "--dry-run", "--outdir",
             os.path.join(gen_dir, "dist")], dry=False)
        worker_url = "https://%s.<account>.workers.dev" % name
    else:
        out = run([*WRANGLER.split(), "deploy", "--config", cfg])
        m = re.search(r"https://[A-Za-z0-9.-]+\.workers\.dev", out)
        worker_url = m.group(0) if m else "https://%s.<account>.workers.dev" % name
    print("   " + worker_url)

    print("5) مفتاح VAPID السري")
    run([*WRANGLER.split(), "secret", "put", "VAPID_PRIVATE", "--config", cfg], stdin_data=priv, dry=args.dry_run)

    print("6) إنشاء جداول قاعدة البيانات")
    run([*WRANGLER.split(), "d1", "execute", name, "--remote", "--file", SCHEMA, "--config", cfg, "--yes"],
        dry=args.dry_run)

    os.makedirs(KEYS_DIR, exist_ok=True)
    keyfile = os.path.join(KEYS_DIR, slug + ".json")
    if not args.dry_run:
        with open(keyfile, "w", encoding="utf-8") as f:
            json.dump({"slug": slug, "worker": worker_url, "vapid_public": pub, "vapid_private": priv}, f, indent=2)
        os.chmod(keyfile, 0o600)
        print("7) المفاتيح اتحفظت في: " + keyfile)

    print("")
    print("خلص. السيرفر: " + worker_url)
    print("اختبر: curl %s/health" % worker_url)
    print("")
    print("أمر نسخة المكتب:")
    print('  python3 tools/make-client.py --name "اسم المكتب" --slug %s --logo logo.png --push-worker %s'
          % (slug, worker_url))


if __name__ == "__main__":
    main()
