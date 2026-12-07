#!/usr/bin/env python3
"""从已知的 ScienceDirect 文章 URL 离线提取 PII，更新 elsevier_pii_map.tsv。"""

import csv
import re
from pathlib import Path
from urllib.parse import urlsplit

TSV_FILE = Path(__file__).parent / "manual_download.tsv"
MAP_FILE = Path(__file__).parent / "elsevier_pii_map.tsv"
PII_PATH = re.compile(r"/pii/([A-Z0-9]+)(?:/|$)", re.IGNORECASE)


def main() -> None:
    results = {}
    if MAP_FILE.exists():
        with MAP_FILE.open(encoding="utf-8-sig", newline="") as f:
            results.update((row["doi"], row["pii"]) for row in csv.DictReader(f, delimiter="\t"))

    start_count = len(results)
    with TSV_FILE.open(encoding="utf-8-sig", newline="") as f:
        for row in csv.DictReader(f, delimiter="\t"):
            doi = (row.get("doi") or "").strip()
            url = urlsplit((row.get("url") or "").strip())
            host = (url.hostname or "").rstrip(".")
            if not doi or doi in results:
                continue
            if host != "sciencedirect.com" and not host.endswith(".sciencedirect.com"):
                continue
            match = PII_PATH.search(url.path)
            if match:
                results[doi] = match[1]

    with MAP_FILE.open("w", encoding="utf-8", newline="") as f:
        writer = csv.writer(f, delimiter="\t")
        writer.writerow(["doi", "pii"])
        writer.writerows(results.items())

    print(f"新增 {len(results) - start_count} 条 PII 映射，保存到 {MAP_FILE}。只给 DOI 的条目请按手动清单处理。")


if __name__ == "__main__":
    main()
