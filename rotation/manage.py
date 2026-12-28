"""Maintain local use records. The review command only reports candidates."""
import argparse
from pathlib import Path
import sys

sys.dont_write_bytecode = True
from ledger import append, check_skill, dump, events, lock, now, read, record_usage, review

DEFAULT = Path(__file__).resolve().parent.parent / 'project-hub' / '.local'


def required(parser, *names):
    for name in names:
        parser.add_argument('--' + name, required=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--dir', type=Path, default=DEFAULT, help='private ledger directory')
    sub = parser.add_subparsers(dest='command', required=True)
    check = sub.add_parser('check', help='read-only check of an explicitly chosen local directory')
    check.add_argument('directory', type=Path)
    use = sub.add_parser('record-use', help='register an actual adoption with supporting evidence')
    required(use, 'skill', 'project', 'result', 'evidence', 'agent')
    use.add_argument('--id', help='entry identifier in the local registry')
    use.add_argument('--directory', type=Path, help='optional local source directory to fingerprint')
    close = sub.add_parser('complete-project', help='record applicability, including eligible but unused modules')
    required(close, 'project', 'skills', 'evidence')
    sub.add_parser('review', help='evaluate a local registry, without moving or removing any file')
    args = parser.parse_args()
    ledger = args.dir.resolve()
    if args.command == 'check':
        result = check_skill(args.directory)
        print(dump(result))
        return 0 if result['clean'] else 1
    if args.command == 'record-use':
        if args.directory:
            check = check_skill(args.directory)
            if not check['ok'] or check['name'] != args.skill:
                raise ValueError('invalid local module or name mismatch')
        event = record_usage(ledger, args.skill.strip(), args.project, args.result, args.evidence,
                             args.id, args.directory, agent=args.agent)
        print(dump(dict(recorded=True, event_id=event['event_id'])))
    if args.command == 'complete-project':
        skills = sorted(set(x.strip() for x in args.skills.split(',') if x.strip()))
        if not skills or not args.project.strip() or not args.evidence.strip():
            raise ValueError('project, skills and evidence required')
        ledger.mkdir(parents=True, exist_ok=True)
        with lock(ledger):
            if any(x['project'] == args.project.strip() for x in events(ledger, 'projects')):
                raise ValueError('duplicate completion')
            append(ledger, 'projects', dict(time=now(), project=args.project.strip(),
                                            skills=skills, evidence=args.evidence.strip()))
        print(dump(dict(recorded=True)))
    if args.command == 'review':
        registry = ledger / 'registry.json'
        if not registry.is_file():
            print(dump(dict(entries=[], note='No local registry. See rotation/README.md.')))
            return 0
        with lock(ledger):
            print(dump(dict(entries=review(read(registry), ledger))))
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (ValueError, TypeError, KeyError, OSError) as exc:
        print(f'Local ledger error: {exc}', file=sys.stderr)
        sys.exit(2)
