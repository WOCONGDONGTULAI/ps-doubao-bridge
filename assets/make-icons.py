#!/usr/bin/env python3
"""生成 AI直联 的 App 图标(icns) 与菜单栏 template 图标。

用法:
  python3 assets/make-icons.py <彩色logo.png> <灰度logo.png>
输出:
  assets/icon.icns
  assets/trayTemplate.png   (44x44 @2x, 纯黑+alpha)
"""
import sys, os, subprocess, shutil
from PIL import Image, ImageDraw

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)


def rounded_mask(size, radius):
    m = Image.new("L", (size, size), 0)
    d = ImageDraw.Draw(m)
    d.rounded_rectangle([0, 0, size - 1, size - 1], radius=radius, fill=255)
    return m


def make_app_icon(src, out_icns):
    logo = Image.open(src).convert("RGBA")

    # 画布 1024，内容区 824x824 居中（macOS Big Sur 图标网格）
    S, BOX = 1024, 824
    off = (S - BOX) // 2
    canvas = Image.new("RGBA", (S, S), (0, 0, 0, 0))

    # 白色圆角底
    plate = Image.new("RGBA", (BOX, BOX), (255, 255, 255, 255))
    plate.putalpha(rounded_mask(BOX, 186))
    canvas.paste(plate, (off, off), plate)

    # 彩色 logo 居中，占内容区 78%
    target = int(BOX * 0.78)
    lw, lh = logo.size
    scale = target / max(lw, lh)
    ls = (max(1, round(lw * scale)), max(1, round(lh * scale)))
    lg = logo.resize(ls, Image.LANCZOS)
    canvas.alpha_composite(lg, (off + (BOX - ls[0]) // 2, off + (BOX - ls[1]) // 2))

    iconset = os.path.join(HERE, "icon.iconset")
    shutil.rmtree(iconset, ignore_errors=True)
    os.makedirs(iconset)
    specs = [(16, 1), (16, 2), (32, 1), (32, 2), (128, 1), (128, 2),
             (256, 1), (256, 2), (512, 1), (512, 2)]
    for base, s in specs:
        px = base * s
        name = f"icon_{base}x{base}{'@2x' if s == 2 else ''}.png"
        canvas.resize((px, px), Image.LANCZOS).save(os.path.join(iconset, name))
    subprocess.run(["iconutil", "-c", "icns", iconset, "-o", out_icns], check=True)
    shutil.rmtree(iconset, ignore_errors=True)
    print("icns ->", out_icns)


def make_tray(src, out_png, px=44):
    """灰度图 -> macOS template：纯黑 + alpha 按明度反比。"""
    im = Image.open(src).convert("RGBA")
    g = im.convert("L").resize((px, px), Image.LANCZOS)
    a = im.split()[3].resize((px, px), Image.LANCZOS)

    out = Image.new("RGBA", (px, px))
    po, go, ao = out.load(), g.load(), a.load()
    for y in range(px):
        for x in range(px):
            # 越黑越不透明；乘以原 alpha 保留抗锯齿边缘
            alpha = int(ao[x, y] * (255 - go[x, y]) / 255)
            # 拉升一档，避免浅灰在菜单栏里几乎看不见
            alpha = min(255, int(alpha * 1.45))
            po[x, y] = (0, 0, 0, alpha)
    out.save(out_png)
    print("tray ->", out_png)


if __name__ == "__main__":
    color_png, gray_png = sys.argv[1], sys.argv[2]
    make_app_icon(color_png, os.path.join(HERE, "icon.icns"))
    make_tray(gray_png, os.path.join(HERE, "trayTemplate.png"))
