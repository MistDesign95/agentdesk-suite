"""Offline, read-only checks shared by any skill owner. Python standard library."""
from pathlib import Path
import json
import re
from urllib.parse import unquote, urlsplit

LIMITS = {'main_bytes': 12 * 1024, 'page_bytes': 20 * 1024, 'description_chars': 400}


def js_length(text):
    return len(text.encode('utf-16-le')) // 2


def metadata(text):
    """Read discovery scalars, including quoted and folded/literal YAML strings.

    This deliberately does not claim to validate arbitrary YAML metadata.
    """
    match = re.match(r'\A---[ \t]*\r?\n(.*?)\r?\n---[ \t]*(?:\r?\n|$)', text, re.S)
    if not match:
        raise ValueError('missing YAML frontmatter delimiters')
    fields = {}
    for key in ('name', 'description'):
        field = re.search(r'^' + key + r':[ \t]*(.*)$', match[1], re.M)
        if not field:
            raise ValueError('missing ' + key)
        value = field[1].strip()
        if re.fullmatch(r'[>|][+-]?', value):
            lines = []
            for line in match[1][field.end():].splitlines()[1:]:
                if line and not line[0].isspace():
                    break
                lines.append(line.strip())
            value = (' ' if value[0] == '>' else '\n').join(lines).strip()
        elif value.startswith('"'):
            try:
                value = json.loads(value)
            except json.JSONDecodeError as ex:
                raise ValueError('unsupported quoted scalar for ' + key) from ex
        elif value.startswith("'"):
            if not value.endswith("'"):
                raise ValueError('unterminated quoted ' + key)
            value = value[1:-1].replace("''", "'")
        else:
            value = re.split(r'\s+#', value, maxsplit=1)[0]
            if value.startswith(('[', '{', '&', '*')) or ': ' in value:
                raise ValueError('expected a string scalar for ' + key)
        if not isinstance(value, str) or not value.strip():
            raise ValueError('empty or non-string ' + key)
        fields[key] = value
    return fields


def prose(text, strip_inline=True):
    lines = []; fence = None
    for line in text.splitlines():
        marker = re.match(r'^\s{0,3}(`{3,}|~{3,})', line)
        if marker:
            token = marker[1]
            if fence is None:
                fence = token
            elif token[0] == fence[0] and len(token) >= len(fence):
                fence = None
            continue
        if fence is None:
            lines.append(line)
    text = '\n'.join(lines)
    return re.sub(r'(`+).*?\1', '', text) if strip_inline else text


def anchors(text):
    text = prose(text, strip_inline=False)
    found = set(re.findall(r'(?:id|name)=[\"\']([^\"\']+)[\"\']', text))
    counts = {}
    for heading in re.findall(r'^#{1,6}\s+(.+?)(?:\s+#+)?$', text, re.M):
        slug = re.sub(r'[^\w\-\s]', '', heading.lower())
        slug = re.sub(r'\s', '-', slug)
        count = counts.get(slug, 0); counts[slug] = count + 1
        found.add(slug + ('-' + str(count) if count else ''))
    return found


def local_links(text):
    text = prose(text)
    # Ordinary inline links, angle-bracket destinations, and reference definitions.
    pattern = r'\]\(\s*(<[^>]+>|(?:[^\s()]|\([^()]*\))+)(?:\s+["\'][^\n]*?["\'])?\s*\)'
    yield from (m[1].strip('<>') for m in re.finditer(pattern, text))
    yield from (m[1].strip('<>') for m in re.finditer(r'^\s{0,3}\[[^\]]+\]:\s*(<[^>]+>|\S+)', text, re.M))


def check_skill(directory):
    root = Path(directory).resolve(); errors = []; warnings = []; measurements = []
    def issue(bucket, code, file, message):
        bucket.append(dict(code=code, file=str(file), message=message))
    main = root / 'SKILL.md'
    meta = {}
    files = [main]
    for folder in ('references', 'reference'):
        base = root / folder
        if base.is_dir() and not base.is_symlink():
            files.extend(p for p in base.rglob('*.md') if p.is_file() and not p.is_symlink())
    for path in files:
        try:
            data = path.read_bytes(); text = data.decode('utf-8-sig')
        except (OSError, UnicodeError) as ex:
            issue(errors, 'unreadable', path, str(ex)); continue
        cap = LIMITS['main_bytes'] if path == main else LIMITS['page_bytes']
        measurements.append(dict(file=path.relative_to(root).as_posix(), bytes=len(data), limit_bytes=cap))
        if len(data) > cap:
            issue(warnings, 'size', path, f'{len(data)} > {cap} bytes; merge/split')
        if path == main:
            try:
                meta = metadata(text)
                if not re.fullmatch(r'[a-z0-9]+(?:-[a-z0-9]+)*', meta['name']):
                    issue(errors, 'name', path, 'name must be lower-case kebab-case')
                count = js_length(meta['description'])
                if count > LIMITS['description_chars']:
                    issue(warnings, 'description-length', path, f'{count} > 400 UTF-16 units (JS .length)')
                if re.search(r'坑|实测|已弃用|不存在|共\s*\d+\s*条', meta['description']):
                    issue(warnings, 'description-detail', path, 'review implementation/history wording in description')
            except ValueError as ex:
                issue(errors, 'frontmatter', path, str(ex))
        for url in local_links(text):
            # Remote URLs are never fetched; Windows absolute paths are local.
            windows_path = bool(re.match(r'^[A-Za-z]:[\\/]', url))
            if not windows_path and (urlsplit(url).scheme or url.startswith('//')):
                continue
            dest, _, anchor = unquote(url).partition('#')
            target = (path.parent / dest).resolve() if dest else path
            if not target.is_relative_to(root):
                issue(warnings, 'external-link', path, 'outside this directory, skipped')
            elif not target.exists():
                issue(errors, 'missing-link', path, url)
            elif anchor and target.suffix.lower() == '.md':
                try:
                    if anchor not in anchors(target.read_text(encoding='utf-8-sig')):
                        issue(errors, 'missing-anchor', path, url)
                except (OSError, UnicodeError) as ex:
                    issue(errors, 'unreadable-link', path, str(ex))
    if main.is_file() and len(files) == 1 and main.stat().st_size > 8 * 1024:
        issue(warnings, 'unpaged', main, 'main > 8 KiB with no Markdown reference pages')
    return dict(schema=1, mode='skill', skill=str(root), name=meta.get('name'),
                ok=not errors, clean=not errors and not warnings, errors=errors, warnings=warnings,
                limits=LIMITS, description_chars=js_length(meta.get('description', '')), files=measurements,
                boundary='Offline discovery-field, size and ordinary local Markdown-link checks; not full YAML/Markdown validation or runtime verification.')
