#!/usr/bin/env python3
"""scripts/spikes/s02/ext-* を `.unnoplugin`（zip）にして、crates/extensions/tests/fixtures/packages/ へ書く。

009 のテスト用の拡張機能（base・rect・bad・writer）。マニフェストがパッケージの直下に来る。
011 用のものは scripts/fixtures/extensions/ext-* から作る。ext-py には 010 の echo_worker を
python/ として取り込み、ext-broken は壊れたバイト列をここで書き出す。
再現できるよう、時刻と順序を固定する。使い方: python3 scripts/make-fixture-packages.py
"""
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC_DIRS = [ROOT / "scripts/spikes/s02", ROOT / "scripts/fixtures/extensions"]
ECHO_WORKER = ROOT / "crates/worker/tests/fixtures/echo_worker"
OUT = ROOT / "crates/extensions/tests/fixtures/packages"
FIXED_TIME = (2026, 1, 1, 0, 0, 0)


def collect(base: Path, prefix: str = "") -> dict[str, bytes]:
    """base 以下のファイルを {zip 内のパス: 中身} にする（__pycache__ は除く）。"""
    return {
        prefix + p.relative_to(base).as_posix(): p.read_bytes()
        for p in sorted(base.rglob("*"))
        if p.is_file() and "__pycache__" not in p.parts
    }


def write_zip(entries: dict[str, bytes], out_file: Path) -> None:
    with zipfile.ZipFile(out_file, "w", zipfile.ZIP_DEFLATED) as zf:
        for name in sorted(entries):
            info = zipfile.ZipInfo(name, FIXED_TIME)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            zf.writestr(info, entries[name])


def build(ext_dir: Path, out_file: Path) -> None:
    entries = collect(ext_dir)
    if ext_dir.name in ("ext-py", "ext-all"):
        entries.update(collect(ECHO_WORKER, "python/"))
    write_zip(entries, out_file)


def build_broken(out_file: Path) -> None:
    """zip として読めないバイト列（先頭だけ zip の印で、中央ディレクトリが無い）。"""
    out_file.write_bytes(b"PK\x03\x04" + b"unnotator ext-broken: truncated archive\x00" * 4)


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    for src in SRC_DIRS:
        for ext_dir in sorted(src.glob("ext-*")):
            out_file = OUT / f"{ext_dir.name}.unnoplugin"
            build(ext_dir, out_file)
            print(f"書き出した: {out_file.relative_to(ROOT)}")
    broken = OUT / "ext-broken.unnoplugin"
    build_broken(broken)
    print(f"書き出した: {broken.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
