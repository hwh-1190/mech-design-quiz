#!/usr/bin/env python3
"""
机械设计刷题助手 - 标准题目校验、导入、去重合并与打包脚本
供人工维护及主流 AI Agent（Antigravity / Codex / Claude Code / DeepSeek Harness）直接调用。

用法示例:
  1) 仅校验当前题库与打包完整性:
     python scripts/import_questions.py --verify-only

  2) 导入新题目 JSON 并自动合并、去重、重建 web/questions.js 与离线单文件版:
     python scripts/import_questions.py path/to/new_questions.json --prefix e2526

  3) 仅重新打包离线单文件版:
     python scripts/import_questions.py --rebuild-offline
"""

import argparse
import base64
import io
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WEB_DIR = ROOT / "web"
IMG_DIR = WEB_DIR / "assets" / "images"
QUESTIONS_JS = WEB_DIR / "questions.js"
OFFLINE_HTML = ROOT / "机械设计刷题-离线单文件版.html"

ALLOWED_CHAPTERS = [
    "总论与疲劳强度",
    "螺纹连接",
    "键花键与销连接",
    "带传动",
    "链传动",
    "齿轮传动",
    "蜗杆传动",
    "轴与联轴器",
    "滚动轴承",
    "滑动轴承",
    "弹簧与其他",
    "标准件标记",
]


def load_existing_questions():
    raw = QUESTIONS_JS.read_text(encoding="utf-8")
    prefix = "window.QUIZ_QUESTIONS = "
    idx = raw.find(prefix)
    if idx < 0:
        raise ValueError("web/questions.js 格式异常，未找到 window.QUIZ_QUESTIONS")
    body = raw[idx + len(prefix):].strip()
    if body.endswith(";"):
        body = body[:-1].strip()
    return json.loads(body)


def save_questions(qs):
    content = "window.QUIZ_QUESTIONS = " + json.dumps(qs, ensure_ascii=False) + ";\n"
    QUESTIONS_JS.write_text(content, encoding="utf-8")


def norm_for_dedup(stem, opts):
    s = re.sub(r"[_\s\(\)（）\[\]【】\.,。，、；;：:？?！!\"\"''《》\-—]+", "", stem.lower())
    o = "".join(
        re.sub(r"[_\s\(\)（）\.,。，、；;：:]+", "", str(v).lower())
        for _, v in sorted(opts.items())
    )
    return s + "|" + o


def recompute_dedup(qs):
    seen = {}
    for q in qs:
        q.pop("dupOf", None)
        imgs = q.get("images") or []
        fp = norm_for_dedup(q.get("stem", ""), q.get("options", {}))
        if len(fp) > 22 and not imgs:
            if fp in seen:
                q["dupOf"] = seen[fp]
            else:
                seen[fp] = q["id"]
    return qs


def validate_question(q, idx_label):
    errors = []
    if not isinstance(q, dict):
        return [f"{idx_label}: 题目必须是 JSON 对象"]

    # Forbidden separate context field (must be merged into stem)
    if q.get("context"):
        errors.append(f"{idx_label}: 请勿单独使用 context 字段，必须与题干合并在 stem 中")

    stem = str(q.get("stem") or "").strip()
    if len(stem) < 4:
        errors.append(f"{idx_label}: stem 题干过短或为空")
    if re.search(r"=\s*\n\s*\d", stem) or re.search(r"的\s*\n\s*\d+\s*倍", stem):
        errors.append(f"{idx_label}: stem 疑似在小数或公式处发生错误断行")

    opts = q.get("options")
    if not isinstance(opts, dict) or len(opts) < 2:
        errors.append(f"{idx_label}: options 至少需要 2 个有效选项")
    else:
        for k, v in opts.items():
            if k not in ("A", "B", "C", "D"):
                errors.append(f"{idx_label}: 非法选项键 {k!r}（仅允许 A/B/C/D）")
            if v is None or str(v).strip() == "":
                errors.append(f"{idx_label}: 选项 {k} 内容为空")

    ans = str(q.get("answer") or "").strip().upper()
    if not isinstance(opts, dict) or ans not in opts:
        errors.append(f"{idx_label}: answer={ans!r} 不在 options 键中")

    chapter = q.get("chapter")
    if chapter not in ALLOWED_CHAPTERS:
        errors.append(f"{idx_label}: chapter={chapter!r} 不在允许的 12 个章节枚举内")

    source = str(q.get("source") or "").strip()
    if not source:
        errors.append(f"{idx_label}: source 来源名称不能为空")

    if q.get("groupId") and not str(q.get("groupTopic") or "").strip():
        errors.append(f"{idx_label}: 设置了 groupId={q.get('groupId')!r} 但缺少 groupTopic")

    for im in q.get("images") or []:
        if not str(im).startswith(("data:", "http://", "https://")):
            if not (IMG_DIR / im).exists():
                errors.append(f"{idx_label}: 找不到配图文件 web/assets/images/{im}")

    return errors


def verify_all(qs):
    all_errors = []
    seen_ids = set()
    for i, q in enumerate(qs):
        qid = q.get("id", f"index_{i}")
        if qid in seen_ids:
            all_errors.append(f"重复的题目 ID: {qid}")
        seen_ids.add(qid)
        all_errors.extend(validate_question(q, qid))

    if all_errors:
        print(f"❌ 题库校验失败，共发现 {len(all_errors)} 处问题：")
        for e in all_errors[:40]:
            print("  -", e)
        return False

    unique_cnt = sum(1 for q in qs if not q.get("dupOf"))
    img_cnt = sum(1 for q in qs if q.get("images"))
    adapted_cnt = sum(1 for q in qs if q.get("adaptedFrom"))
    group_cnt = len({q["groupId"] for q in qs if q.get("groupId")})
    print(f"✅ 题库校验通过：共 {len(qs)} 题（去重后 {unique_cnt} 题，配图题 {img_cnt} 题，AI改编题 {adapted_cnt} 题，综合大题组 {group_cnt} 组，0 处错误）")

    # Optional Node.js syntax check for web/*.js
    try:
        node_cmd = (
            "const fs=require('fs'),vm=require('vm');"
            "for(const f of ['web/app.js','web/sw.js','web/qrcode.js','web/questions.js']){"
            "new vm.Script(fs.readFileSync(f,'utf8'));"
            "}"
            "console.log('JS syntax OK');"
        )
        res = subprocess.run(["node", "-e", node_cmd], cwd=str(ROOT), capture_output=True, text=True)
        if res.returncode != 0:
            print("❌ JS 语法检查失败：", res.stderr)
            return False
        print("✅ 前端 JS 语法检查通过")
    except FileNotFoundError:
        print("ℹ️ 未检测到 node，跳过 JS 语法检查")

    return True


def rebuild_offline_html(qs):
    try:
        from PIL import Image
    except ImportError:
        print("⚠️ 未安装 Pillow (PIL)，跳过离线单文件 HTML 重建（pip install pillow 可启用）")
        return False

    html = (WEB_DIR / "index.html").read_text(encoding="utf-8")
    css = (WEB_DIR / "styles.css").read_text(encoding="utf-8")
    qr_js = (WEB_DIR / "qrcode.js").read_text(encoding="utf-8")
    q_js = QUESTIONS_JS.read_text(encoding="utf-8")
    app_js = (WEB_DIR / "app.js").read_text(encoding="utf-8")

    used_images = sorted({
        im for q in qs for im in (q.get("images") or [])
        if not str(im).startswith(("data:", "http://", "https://"))
    })

    img_map = {}
    for im_name in used_images:
        p = IMG_DIR / im_name
        if not p.exists():
            continue
        im = Image.open(p)
        if im.mode in ("RGBA", "P", "LA"):
            bg = Image.new("RGB", im.size, (255, 255, 255))
            if im.mode == "P":
                im = im.convert("RGBA")
            bg.paste(im, mask=im.split()[-1] if "A" in im.mode else None)
            im = bg
        else:
            im = im.convert("RGB")
        if im.width > 760:
            nh = int(im.height * 760 / im.width)
            im = im.resize((760, nh), Image.LANCZOS)
        buf = io.BytesIO()
        im.save(buf, format="JPEG", quality=82, optimize=True)
        img_map[im_name] = "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode("ascii")

    img_map_js = "window.QUIZ_IMAGE_MAP = " + json.dumps(img_map, ensure_ascii=False) + ";\n"

    out = html
    out = out.replace('<link rel="manifest" href="./manifest.json" />', "")
    out = out.replace('<link rel="icon" type="image/svg+xml" href="./icon.svg" />', "")
    out, css_n = re.subn(
        r'<link\s+rel="stylesheet"\s+href="\./styles\.css(?:\?[^"]*)?"\s*/?>',
        lambda _m: f"<style>\n{css}\n</style>",
        out,
        count=1,
    )
    out, js_n = re.subn(
        r'<script\s+src="\./qrcode\.js(?:\?[^"]*)?"></script>\s*'
        r'<script\s+src="\./questions\.js(?:\?[^"]*)?"></script>\s*'
        r'<script\s+src="\./app\.js(?:\?[^"]*)?"></script>',
        lambda _m: (
            f"<script>\n{qr_js}\n</script>\n"
            f"<script>\n{img_map_js}\n</script>\n"
            f"<script>\n{q_js}\n</script>\n"
            f"<script>\n{app_js}\n</script>"
        ),
        out,
        count=1,
    )
    if css_n != 1 or js_n != 1:
        raise RuntimeError(f"离线 HTML 模板替换失败 (css_n={css_n}, js_n={js_n})")

    OFFLINE_HTML.write_text(out, encoding="utf-8")
    size_mb = OFFLINE_HTML.stat().st_size / (1024 * 1024)
    print(f"✅ 已重建离线单文件版：{OFFLINE_HTML.name} ({size_mb:.2f} MB，内嵌 {len(img_map)} 张配图)")
    return True


def import_new_file(json_path, prefix, prepend=False):
    existing = load_existing_questions()
    existing_ids = {q["id"] for q in existing}
    raw_data = json.loads(Path(json_path).read_text(encoding="utf-8"))
    if isinstance(raw_data, dict) and "questions" in raw_data:
        raw_data = raw_data["questions"]
    if not isinstance(raw_data, list) or not raw_data:
        raise ValueError("输入 JSON 必须是非空题目数组")

    new_items = []
    errors = []
    for idx, q in enumerate(raw_data, 1):
        num = int(q.get("num") or idx)
        # Merge context into stem if contributor accidentally supplied context
        stem = str(q.get("stem") or "").strip()
        ctx = str(q.get("context") or "").strip()
        if ctx and ctx not in stem:
            stem = f"{ctx}\n{stem}"

        qid = str(q.get("id") or f"{prefix}_{num:03d}").strip()
        while qid in existing_ids or any(x["id"] == qid for x in new_items):
            num += 1
            qid = f"{prefix}_{num:03d}"

        opts = {k: str(q["options"][k]).strip() for k in ("A", "B", "C", "D") if k in (q.get("options") or {}) and str(q["options"][k]).strip()}
        item = {
            "id": qid,
            "num": int(q.get("num") or idx),
            "source": str(q.get("source") or "").strip(),
            "chapter": str(q.get("chapter") or "").strip(),
            "stem": stem,
            "options": opts,
            "answer": str(q.get("answer") or "").strip().upper(),
            "explanation": str(q.get("explanation") or "").strip(),
        }
        if q.get("images"):
            item["images"] = list(q["images"])
        for opt_k in ("adaptedFrom", "groupId", "groupTopic", "groupDedupKey", "groupBg", "subStem"):
            if q.get(opt_k):
                item[opt_k] = str(q[opt_k]).strip()
        errs = validate_question(item, f"新题#{idx}({qid})")
        errors.extend(errs)
        new_items.append(item)

    if errors:
        print(f"❌ 导入文件校验未通过（共 {len(errors)} 处错误）：")
        for e in errors[:40]:
            print("  -", e)
        sys.exit(1)

    merged = (new_items + existing) if prepend else (existing + new_items)
    merged = recompute_dedup(merged)
    save_questions(merged)
    print(f"✅ 已合并 {len(new_items)} 道新题至 web/questions.js（总题量：{len(merged)}）")
    return merged


def main():
    parser = argparse.ArgumentParser(description="机械设计题库校验、导入与离线打包工具")
    parser.add_argument("input_json", nargs="?", help="待导入的标准题目 JSON 文件路径")
    parser.add_argument("--prefix", default="ext", help="新题目 ID 前缀，例如 e2526 / hw2")
    parser.add_argument("--prepend", action="store_true", help="将新试卷排在题库最前面（适合最新真题卷）")
    parser.add_argument("--verify-only", action="store_true", help="仅校验当前题库与前端脚本")
    parser.add_argument("--rebuild-offline", action="store_true", help="仅重新打包离线单文件版")
    args = parser.parse_args()

    if args.verify_only:
        qs = load_existing_questions()
        ok = verify_all(qs)
        sys.exit(0 if ok else 1)

    if args.rebuild_offline:
        qs = load_existing_questions()
        if not verify_all(qs):
            sys.exit(1)
        rebuild_offline_html(qs)
        return

    if not args.input_json:
        parser.print_help()
        sys.exit(1)

    merged = import_new_file(args.input_json, args.prefix, prepend=args.prepend)
    if not verify_all(merged):
        sys.exit(1)
    rebuild_offline_html(merged)


if __name__ == "__main__":
    main()
