#!/usr/bin/env python3
"""
Generate index.html and _artifacts.html directory listings.

Scans recursively one level deep:
- Top-level {name}.html files
- Per folder: index.html, dist/index.html, individual .html files, and
  sub-subfolder index.html entries
- Userscripts and userstyles from their corresponding top-level folders

The artifacts page lists the 20 most recently modified publishable files in
artifacts/, using Git history if a filesystem modification time is unavailable.
"""

from html import escape
from pathlib import Path
import subprocess
from urllib.parse import quote

# Exclude paths containing any of these substrings (empty by default)
EXCLUDED = [
    "clipper-issue-repro"
]

# Files in these top-level directories remain available by URL but are omitted
# from the generated directory listing.
UNLISTED_DIRECTORIES = {"artifacts"}

# Top-level folders whose matching files are rendered in dedicated sections.
FILE_SECTIONS = {
    "userscripts": "*.user.js",
    "userstyles": "*.user.css",
}

SCRIPT_DIR = Path(__file__).parent.resolve()
ARTIFACT_LIMIT = 20


def is_excluded(path: str) -> bool:
    """Check if path contains any excluded substring."""
    return any(exclude in path for exclude in EXCLUDED)


def scan_files(folder: Path, prefix: str, pattern: str) -> list[tuple[str, str]]:
    """Return matching files as ``(display_name, href)`` entries."""
    return [
        (item.name, f"{prefix}/{item.name}")
        for item in sorted(folder.glob(pattern))
        if not is_excluded(str(item.relative_to(SCRIPT_DIR)))
    ]


def scan_folder(folder: Path, prefix: str) -> list[tuple[str, str]]:
    """Scan a folder for indexable entries.

    Returns list of (display_name, href) tuples with paths relative to repo root.
    """
    entries = []

    # If folder has its own index.html, use that as the sole entry
    if (folder / "index.html").exists():
        entries.append((folder.name, f"{prefix}/index.html"))
        return entries

    # Check for dist/index.html (e.g. built SPAs)
    if (folder / "dist" / "index.html").exists():
        entries.append((folder.name, f"{prefix}/dist/index.html"))
        return entries

    # Individual .html files (non-index, non-hidden)
    for item in sorted(folder.glob("*.html")):
        if item.name == "index.html":
            continue
        if item.stem.startswith("_"):
            continue
        if is_excluded(str(item.relative_to(SCRIPT_DIR))):
            continue
        entries.append((item.stem, f"{prefix}/{item.name}"))

    # Subfolders with their own index.html
    for subfolder in sorted(folder.iterdir()):
        if not subfolder.is_dir():
            continue
        if subfolder.name.startswith("."):
            continue
        if is_excluded(str(subfolder.relative_to(SCRIPT_DIR))):
            continue
        if (subfolder / "index.html").exists():
            entries.append((subfolder.name, f"{prefix}/{subfolder.name}/index.html"))

    return entries


def collect_entries() -> dict[str, list[tuple[str, str]]]:
    """Collect entries into tools and configured file sections."""
    tools: list[tuple[str, str]] = []
    file_sections: dict[str, list[tuple[str, str]]] = {
        name: [] for name in FILE_SECTIONS
    }

    # Top-level {name}.html files
    for item in sorted(SCRIPT_DIR.glob("*.html")):
        if item.name == "index.html":
            continue
        if item.stem.startswith("_"):
            continue
        if is_excluded(item.name):
            continue
        tools.append((item.stem, item.name))

    # Top-level folders
    for item in sorted(SCRIPT_DIR.iterdir()):
        if not item.is_dir():
            continue
        if item.name.startswith("."):
            continue
        if item.name in UNLISTED_DIRECTORIES:
            continue
        if is_excluded(item.name):
            continue
        if pattern := FILE_SECTIONS.get(item.name):
            file_sections[item.name].extend(scan_files(item, item.name, pattern))
            continue

        entries = scan_folder(item, prefix=item.name)
        if not entries:
            continue
        tools.extend(entries)

    tools.sort(key=lambda x: x[0].lower())

    sections: dict[str, list[tuple[str, str]]] = {}
    if tools:
        sections["tools"] = tools
    for name, entries in file_sections.items():
        if entries:
            sections[name] = sorted(entries, key=lambda entry: entry[0].lower())
    return sections


def git_modified_time(path: Path) -> int:
    """Return the last commit time for a file when its filesystem time is unavailable."""
    result = subprocess.run(
        ["git", "log", "-1", "--format=%ct", "--", str(path.relative_to(SCRIPT_DIR))],
        cwd=SCRIPT_DIR,
        capture_output=True,
        text=True,
        check=False,
    )
    return int(result.stdout.strip() or 0) if result.returncode == 0 else 0


def collect_artifacts() -> list[tuple[str, str]]:
    """List the newest tracked artifact files, including files staged for commit."""
    result = subprocess.run(
        ["git", "ls-files", "--cached", "-z", "--", "artifacts"],
        cwd=SCRIPT_DIR,
        capture_output=True,
        check=True,
    )
    files = [SCRIPT_DIR / name.decode() for name in result.stdout.split(b"\0") if name]
    ranked = []
    for path in files:
        if not path.is_file():
            continue
        try:
            modified = path.stat().st_mtime_ns
        except OSError:
            modified = git_modified_time(path) * 1_000_000_000
        name = path.relative_to(SCRIPT_DIR / "artifacts").as_posix()
        href = quote(path.relative_to(SCRIPT_DIR).as_posix(), safe="/")

        # a folder artifact is a multi-file site: list it once, by its index.html
        if "/" in name:
            if path.name != "index.html":
                continue
            name = name.removesuffix("index.html")
            href = href.removesuffix("index.html")
        ranked.append((modified, name, href))

    ranked.sort(key=lambda entry: (-entry[0], entry[1].lower()))
    return [(name, href) for _, name, href in ranked[:ARTIFACT_LIMIT]]


def generate_html(sections: dict[str, list[tuple[str, str]]], title: str = "cdn") -> str:
    """Render a directory listing using the shared index page styling."""
    sections_html = ""

    for heading, entries in sections.items():
        entries_html = "\n".join(
            f'                <li><a href="{escape(href, quote=True)}">{escape(name)}</a></li>'
            for name, href in entries
        )
        sections_html += f'''        <section class="category">
            <h3>{heading}</h3>
            <ul>
{entries_html}
            </ul>
        </section>

'''

    return f'''<!DOCTYPE html>
<html lang="en">

<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>{escape(title)}</title>
    <style>
        @import url('https://fonts.googleapis.com/css2?family=Inter:wght@100..900&display=swap');

        :root {{
            --flexoki-bg: #100F0F;
            --flexoki-bg-2: #1C1B1A;
            --flexoki-ui: #282726;
            --flexoki-ui-2: #343331;
            --flexoki-ui-3: #403E3C;
            --flexoki-tx-3: #575653;
            --flexoki-tx-2: #878580;
            --flexoki-tx: #CECDC3;
            --flexoki-red: #D14D41;
            --flexoki-orange: #DA702C;
            --flexoki-yellow: #D0A215;
            --flexoki-green: #879A39;
            --flexoki-cyan: #3AA99F;
            --flexoki-blue: #4385BE;
            --flexoki-purple: #8B7EC8;
            --flexoki-magenta: #CE5D97;
            --width: 720px;
            --font-main: 'Inter', sans-serif;
            --font-secondary: 'Inter', sans-serif;
            --font-scale: 16px;
            --background-color: var(--flexoki-bg);
            --heading-color: var(--flexoki-tx);
            --text-color: var(--flexoki-tx);
            --link-color: var(--flexoki-cyan);
            --code-background-color: var(--flexoki-bg-2);
            --code-color: var(--flexoki-tx);
            --blockquote-color: var(--flexoki-tx-2);
        }}

        body {{
            font-family: var(--font-secondary);
            font-size: var(--font-scale);
            font-weight: 445;
            margin: auto;
            padding: 20px;
            max-width: var(--width);
            text-align: left;
            background-color: var(--background-color);
            word-wrap: break-word;
            overflow-wrap: break-word;
            line-height: 1.5;
            color: var(--text-color);
        }}

        h2 {{
            font-family: var(--font-main);
            color: var(--heading-color);
            border-bottom: 2px solid var(--flexoki-cyan);
            padding-bottom: 8px;
            margin-bottom: 24px;
            font-size: var(--font-scale);
        }}

        h3 {{
            font-family: var(--font-main);
            color: var(--heading-color);
            margin-bottom: 12px;
            margin-top: 24px;
            font-size: var(--font-scale);
        }}

        ul {{
            list-style: disc;
            padding-left: 20px;
            margin: 0;
        }}

        li {{
            margin: 8px 0;
        }}

        a {{
            color: var(--link-color);
            cursor: pointer;
            text-decoration: none;
        }}

        a:hover {{
            text-decoration: underline;
        }}

        .filter label {{
            display: block;
            margin-bottom: 6px;
        }}

        .filter input {{
            box-sizing: border-box;
            width: 100%;
            min-height: 44px;
            padding: 10px 12px;
            border: 1px solid var(--flexoki-ui-3);
            border-radius: 6px;
            background: var(--flexoki-bg-2);
            color: var(--text-color);
            font: inherit;
            color-scheme: dark;
        }}

        .filter input:focus-visible {{
            outline: 2px solid var(--flexoki-cyan);
            outline-offset: 2px;
        }}

        mark {{
            background: var(--flexoki-purple);
            color: var(--flexoki-bg);
            border-radius: 2px;
        }}

        code {{
            font-family: monospace;
            padding: 2px;
            background-color: var(--code-background-color);
            color: var(--code-color);
            border-radius: 3px;
        }}

        blockquote {{
            border-left: 1px solid #999;
            color: var(--blockquote-color);
            padding-left: 20px;
            font-style: italic;
        }}
    </style>
    <script src="index-filter.js" defer></script>
</head>

<body>

    <div class="container">
        <h2>{escape(title)}</h2>
        <div class="filter" hidden>
            <label for="filter">Filter links</label>
            <input id="filter" type="search" placeholder="Search…" autocomplete="off" spellcheck="false">
        </div>
        <p id="filter-status" role="status"></p>
{sections_html}    </div>

</body>

</html>
'''


def main():
    entries = collect_entries()
    (SCRIPT_DIR / "index.html").write_text(generate_html(entries), encoding="utf-8")
    artifacts = collect_artifacts()
    (SCRIPT_DIR / "_artifacts.html").write_text(
        generate_html({"artifacts": artifacts}, title="cdn artifacts"), encoding="utf-8"
    )

    total = sum(len(v) for v in entries.values())
    print(f"[generate-index.py] Generated index.html with {total} entries")
    print(f"[generate-index.py] Generated _artifacts.html with {len(artifacts)} entries")


if __name__ == "__main__":
    main()
