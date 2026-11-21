#!/usr/bin/env python3
"""egm-herdr permission-semantics check.

Catches what `verify.sh` sections 1-6 cannot: the *meaning* of the
permission lists, not just their presence.

1. Ordering (last-match-wins): for every action with a broad `"*"` rule,
   the broad rule must come FIRST and specific exceptions AFTER it.
   Checked against the RESOLVED config (`opencode debug agents`, the
   source of truth this build actually enforces), with a source-file
   fallback when the CLI is unavailable.
2. Shell coverage: every shell command in SKILL.md ```bash blocks (plus
   documented prose commands like `agy models`) must match an `allow`
   prefix on the egm agent. A new SKILL command without a matching
   allow fails here instead of mid-run as a permission prompt.
3. External-directory coverage: every absolute directory the SKILL and
   the egm agent body reference must match an `allow` prefix; and no
   overbroad rule (e.g. `~/projects/*`) may exist.
4. Runner deny floor: when egm-implementer carries a broad
   `bash`/`shell "*": allow` (the deliberate runner profile), every
   deny of the plan §1.1 floor must be present in EXPANDED form.
   `check_dangerous_absent` is intentionally NOT relaxed for this — it
   stays intact for egm/egm-reviewer and simply is not the control that
   covers the runner; the floor is.
5. Anti-vacancy: a file with a `permission:` block but 0 parsed rules
   is a FAIL, never a silent PASS (kills the old false-green where
   shorthand-only files parsed to nothing and passed vacuously).
6. Carve-out order: `*.env.example: allow` AFTER the `*.env.*`
   deny/ask is deliberate last-match-wins design (plan §1.1), not
   burial — asserted explicitly (the allow must be last).
7. Strict parse: any non-empty line inside a `permission:` block that
   matches no known shape (action header, shorthand, expanded
   double/single-quoted rule, comment) is a FAIL — the parser's silence
   must never be a hiding place.
8. Anti-neutralization: no `allow` may sit on a floor-deny pattern
   (except the documented carve-outs) — a trailing allow would win via
   last-match-wins and silently re-allow it, invisible to the ordering
   and carve-out checks.

Mutation test: `python3 scripts/check-permissions.py --mutation-test`
removes each floor deny in-memory (source-only: the live config is
neither consulted nor mutated — config viva != fonte, a restart is
needed for live enforcement) and requires FAIL, then reinstates and
requires PASS, iterating the whole floor.

Exit 0 when all checks pass, 1 with a human-readable report otherwise.
"""
import json
import pathlib
import re
import shlex
import subprocess
import sys

REPO = pathlib.Path(sys.argv[sys.argv.index("--repo-root") + 1]) \
    if "--repo-root" in sys.argv else pathlib.Path(__file__).resolve().parent.parent
SKILL = REPO / "skills/egm-herdr/SKILL.md"
EGM_SRC = REPO / "agents/egm.md"
REV_SRC = REPO / "agents/egm-reviewer.md"
IMPL_SRC = REPO / "agents/egm-implementer.md"
FAILURES: list[str] = []


def fail(msg: str) -> None:
    FAILURES.append(msg)
    print(f"  [FAIL] {msg}")


def ok(msg: str) -> None:
    print(f"  [OK]   {msg}")


def note(msg: str) -> None:
    print(f"  [NOTE] {msg}")


def load_resolved() -> dict | None:
    """Agent id -> ordered permission list, from `opencode debug agents`."""
    try:
        out = subprocess.run(["opencode", "debug", "agents"],
                             capture_output=True, text=True, timeout=30)
        if out.returncode != 0:
            return None
        agents = json.loads(out.stdout)
        if isinstance(agents, dict):  # some builds wrap in {"agents": [...]}
            agents = agents.get("agents", [])
        return {a["id"]: a.get("permissions", []) for a in agents}
    except Exception:
        return None


def frontmatter(text: str) -> str:
    """YAML frontmatter (between the first two `---` lines), or the full
    text when the file has no frontmatter delimiters. Permission rules
    only live in the frontmatter — the body is prose and must not be
    scanned (it could contain lookalike `word: effect` lines)."""
    lines = text.splitlines()
    if lines and lines[0].strip() == "---":
        for i in range(1, len(lines)):
            if lines[i].strip() == "---":
                return "\n".join(lines[1:i])
    return text


# Shared permission-line shapes. Double AND single quotes are both
# real YAML and both enforced live — the expanded form accepts both so
# a single-quoted rule parses instead of silently dropping (which used
# to be a blind spot: dropped rules could pass vacuously).
_ACTION_HEADER_RE = re.compile(r"^  (\w+):\s*$")
_SHORTHAND_RE = re.compile(r"^  (\w+):\s*(allow|ask|deny)\s*$")
_EXPANDED_RE = re.compile(r"""^\s+["']([^"']+)["']\s*:\s*(allow|ask|deny)\s*$""")


def strict_problems(text: str) -> list[str]:
    """Non-empty lines inside the `permission:` block matching NO known
    shape (action header, shorthand, expanded, blank, `#` comment).
    The parser ignores what it cannot classify — this check makes that
    silence a FAIL instead, closing the single-quote-style blind spots:
    anything unrecognized inside the block is either a typo or an
    attempted bypass, never intent."""
    problems: list[str] = []
    in_perm = False
    action: str | None = None
    for n, line in enumerate(frontmatter(text).splitlines(), 1):
        if re.match(r"^permission:\s*$", line):
            in_perm = True
            action = None
            continue
        if re.match(r"^\S", line):
            in_perm = False
            action = None
            continue
        if not in_perm:
            continue
        if not line.strip() or line.strip().startswith("#"):
            continue
        if _ACTION_HEADER_RE.match(line):
            action = _ACTION_HEADER_RE.match(line).group(1)  # type: ignore[union-attr]
            continue
        if _SHORTHAND_RE.match(line):
            action = None
            continue
        if _EXPANDED_RE.match(line):
            if action is None:
                problems.append(
                    f"line {n}: expanded rule outside any action "
                    f"section (dropped by the parser): {line.strip()!r}")
            continue
        problems.append(f"line {n}: unparsed non-empty line inside the "
                        f"permission block: {line.strip()!r}")
    return problems


def check_parse_strict(agent_id: str, text: str) -> None:
    problems = strict_problems(text)
    if problems:
        fail(f"{agent_id}: " + "; ".join(problems))
    else:
        ok(f"{agent_id}: permission block fully parsed "
           f"(no unparsed lines)")


def parse_source_permissions(text: str) -> list[dict]:
    """Fallback: frontmatter permission lines in file order.

    Matches BOTH the expanded form (`"resource": effect` — double OR
    single quotes; both are real YAML and both are enforced live, so a
    single-quoted rule must parse, never silently drop) under an
    `action:` header, and the shorthand form (`action: effect`, i.e. a
    whole-action rule). Shorthand normalizes to resource `"*"`.
    Every rule carries `form` provenance ("expanded"/"shorthand") so
    checks can require the expanded form where the plan mandates it.
    """
    perms: list[dict] = []
    action = None
    for line in frontmatter(text).splitlines():
        m = _ACTION_HEADER_RE.match(line)
        if m:
            action = m.group(1)
            continue
        m = _SHORTHAND_RE.match(line)
        if m:
            # Shorthand whole-action rule, e.g. `  edit: allow`.
            perms.append({"action": m.group(1), "resource": "*",
                          "effect": m.group(2), "form": "shorthand"})
            # Self-contained: never let a following expanded line inherit
            # this action (latent misattribution if a header is missing).
            action = None
            continue
        m = _EXPANDED_RE.match(line)
        if m and action:
            perms.append({"action": action, "resource": m.group(1),
                          "effect": m.group(2), "form": "expanded"})
    return perms


def has_permission_block(text: str) -> bool:
    return re.search(r"^permission:\s*$", frontmatter(text), re.M) is not None


def vacancy_problems(text: str, rules: list[dict]) -> list[str]:
    if has_permission_block(text) and not rules:
        return ["permission block present but 0 rules parsed "
                "(vacuous PASS — parser is blind to this file's syntax?)"]
    return []


def check_not_vacuous(agent_id: str, text: str, rules: list[dict]) -> None:
    """Anti-vacancy guard (lote 0 item 2): a `permission:` block that
    parses to 0 rules is a FAIL, never a silent PASS."""
    if not has_permission_block(text):
        ok(f"{agent_id}: no permission block (fully defaulted rules)")
        return
    problems = vacancy_problems(text, rules)
    if problems:
        fail(f"{agent_id}: " + "; ".join(problems))
    else:
        ok(f"{agent_id}: permission block parses "
           f"({len(rules)} rule(s), no vacuous pass)")


def matches(rule_res: str, target: str) -> bool:
    """Does rule resource `rule_res` also match everything `target` matches?"""
    if rule_res == "*":
        return True
    return rule_res == target


def check_ordering(agent_id: str, source: list[dict],
                   resolved: list[dict] | None) -> None:
    # Two halves. (1) Source intent: within the agent FILE, a divergent
    # exception must come AFTER the broad '*' (broad first) — this is the
    # authoring bug that buried the reviewer's report-write allow.
    # (2) Effective outcome: for each source exception, the LAST
    # same-action resolved rule matching its paths must carry the source
    # effect. Server defaults prepended before the file rules are supposed
    # to be overridden by the file — that is intent, not burial.
    #
    # NOTE (plan §1.1 / lote 0 item 6): `*.env.example: allow` placed
    # AFTER a `*.env.*: deny` in the same action is a DELIBERATE
    # last-match-wins carve-out, not burial. This function only flags
    # exceptions placed BEFORE the broad `*` (compared against the broad
    # effect), so the carve-out never trips it. The reverse misordering
    # (allow before deny — the deny would silently swallow the carve-out)
    # is caught by check_env_example_carveout, which REQUIRES the allow
    # to come last.
    #
    # Action-name canonicalization: source files spell the shell action
    # `bash` (V1-compat, plan §1.4) while the live config resolves it as
    # `shell`. Without this, the live half silently compares nothing for
    # shell rules (proven: the installed egm lacked the new `mv` allows
    # yet the live half still reported "match"). Both sides are grouped
    # under one key so the comparison is real.
    def canon(action: str) -> str:
        return "shell" if action in ("bash", "shell") else action
    by_action: dict[str, list[dict]] = {}
    for p in source:
        by_action.setdefault(canon(p["action"]), []).append(p)
    res_by_action: dict[str, list[dict]] = {}
    for p in (resolved or []):
        res_by_action.setdefault(canon(p["action"]), []).append(p)
    bad_order, bad_effect, count = [], [], 0
    for action, items in by_action.items():
        broad_at = [i for i, p in enumerate(items)
                    if p["resource"] == "*"]
        broad_eff = broad_at and items[broad_at[0]]["effect"]
        for i, p in enumerate(items):
            if p["resource"] == "*":
                continue
            count += 1
            if broad_at and p["effect"] != broad_eff and i < broad_at[0]:
                bad_order.append(f"{action} '{p['resource']}'")
            if resolved is not None:
                same = res_by_action.get(action, [])
                matching = [q for q in same
                            if matches(q["resource"], p["resource"])]
                if matching and matching[-1]["effect"] != p["effect"]:
                    bad_effect.append(f"{action} '{p['resource']}' (file: "
                                      f"{p['effect']}, live: "
                                      f"{matching[-1]['effect']})")
    if bad_order:
        fail(f"{agent_id}: exception(s) BEFORE broad '*' in the agent file "
             f"(last-match-wins buries them): " + ", ".join(bad_order))
    if bad_effect:
        fail(f"{agent_id}: live config contradicts the agent file: "
             + "; ".join(bad_effect))
    if not bad_order and not bad_effect:
        extra = " + live outcomes match" if resolved is not None else ""
        ok(f"{agent_id}: broad-first source order ({count} exception(s))"
           + extra)


def bash_blocks(skill_text: str) -> list[str]:
    return re.findall(r"```bash\n(.*?)```", skill_text, re.DOTALL)


def logical_lines(block: str) -> list[str]:
    block = re.sub(r"\\\n", " ", block)
    lines = []
    for raw in block.splitlines():
        line = raw.strip()
        if line.startswith("$"):
            line = line[1:].strip()
        if not line or line.startswith("#"):
            continue
        lines.append(line)
    return lines


def skill_commands(skill_text: str) -> list[str]:
    """Distinct command shapes the SKILL procedure runs, in `allow`-rule form."""
    shapes: list[str] = []
    for block in bash_blocks(skill_text):
        for line in logical_lines(block):
            try:
                toks = shlex.split(line, posix=True)
            except Exception:
                toks = line.split()
            if not toks:
                continue
            verb = toks[0]
            if verb == "herdr":
                shapes.append("herdr")
            elif verb in ("test", "mkdir", "echo", "pwd", "ls", "head",
                          "tail", "wc", "find", "grep", "stat", "sort",
                          "uniq", "sleep"):
                shapes.append(verb)
            elif verb == "sed" and len(toks) > 1:
                shapes.append(f"sed {toks[1]}")
            elif verb == "git" and len(toks) > 1:
                shapes.append(f"git {toks[1]}")
            else:
                # Unknown verb: deny-by-default. If the SKILL procedure
                # gains a command like `awk` or `cd`, the check fails
                # until a matching allow is deliberately added.
                shapes.append(verb)
            # inner $(cat <path>) subcommands are extracted below by regex
    for m in re.finditer(r"cat\s+(/[^\s\"'`)\\]+)", skill_text):
        shapes.append(f"cat {m.group(1)}")
    if re.search(r"`agy models`", skill_text):
        shapes.append("agy models")
    # de-dup, preserve order
    seen, out = set(), []
    for s in shapes:
        if s not in seen:
            seen.add(s)
            out.append(s)
    return out


def rule_covers(rules: list[dict], shape: str) -> bool:
    """Does any shell `allow` rule cover this command shape?"""
    if shape.startswith("cat "):
        path = shape[4:]
        for r in rules:
            res = r["resource"]
            if r["effect"] != "allow" or not res.startswith("cat "):
                continue
            prefix = res[4:].rstrip("*")
            if path.startswith(prefix) or path == prefix.rstrip("/"):
                return True
        return False
    for r in rules:
        if r["effect"] != "allow":
            continue
        if r["resource"] == f"{shape} *" or r["resource"] == shape:
            return True
    return False


def check_shell_coverage(shapes: list[str], shell_rules: list[dict]) -> None:
    uncovered = [s for s in shapes if not rule_covers(shell_rules, s)]
    if uncovered:
        fail("SKILL commands without a matching shell allow: "
             + ", ".join(f"'{s}'" for s in uncovered)
             + " — add the prefix to agents/egm.md or stop using the command")
    else:
        ok(f"SKILL shell coverage ({len(shapes)} command shape(s) all allowed)")


# FROZEN (lote 0 item 4 / remediação iii): exact source of the
# check_dangerous_absent anti-pattern. The runner's broad bash allow is
# a profile allowlist enforced by the deny floor — NEVER a reason to
# touch this. Any edit breaks the import-time assert below AND the
# explicit meta-check at the start of mutation_test().
DANGEROUS_WRAPPER_RE_SRC = r"^(bash|timeout|python3?|sh|perl|ruby|node|opencode)\b"
assert DANGEROUS_WRAPPER_RE_SRC == (
    r"^(bash|timeout|python3?|sh|perl|ruby|node|opencode)\b"
), "DANGEROUS_WRAPPER_RE_SRC changed — forbidden without a new audit"


def check_dangerous_absent(shell_rules: list[dict],
                           agent_id: str = "") -> None:
    # The regex below is INTENTIONALLY frozen (lote 0 item 4): the
    # runner's broad bash allow is a profile allowlist, never a reason to
    # relax this check. Only an optional label prefix was added so the
    # same intact check can guard egm and egm-reviewer with attribution.
    bad = [r["resource"] for r in shell_rules
           if r["effect"] == "allow" and re.match(
               DANGEROUS_WRAPPER_RE_SRC,
               r["resource"])]
    prefix = f"{agent_id}: " if agent_id else ""
    if bad:
        fail(prefix + "overbroad execution allows (must stay gated): "
             + ", ".join(bad))
    else:
        ok(prefix + "no execution-wrapper allows "
           "(bash -c / timeout / python3 stay gated)")


def referenced_dirs(skill_text: str, agent_text: str,
                     paths: dict) -> list[str]:
    refs = set()
    for text in (skill_text, agent_text):
        for m in re.finditer(r"~\/\.config\/egm-herdr(?:\/\S*)?", text):
            refs.add(str(pathlib.Path.home() / ".config/egm-herdr"))
        for m in re.finditer(r"\/tmp\/egm-herdr(?:\/\S*)?", text):
            refs.add("/tmp/egm-herdr")
        for m in re.finditer(r"\/tmp\/opencode(?:\/\S*)?", text):
            refs.add("/tmp/opencode")
        if "__REPO_ROOT__" in text or "<repo_root>" in text \
                or "repo_root" in text:
            refs.add(paths.get("repo_root", ""))
        if "__UPSTREAM_ROOT__" in text or "<upstream_root>" in text \
                or "upstream_root" in text:
            refs.add(paths.get("upstream_root", ""))
    return sorted(r for r in refs if r)


def check_external_coverage(dirs: list[str], ext_rules: list[dict]) -> None:
    allows = [r["resource"].rstrip("*").rstrip("/") for r in ext_rules
              if r["effect"] == "allow"]
    missing = [d for d in dirs
               if not any(d == a or d.startswith(a + "/") for a in allows)]
    if missing:
        fail("referenced directories without an external_directory allow: "
             + ", ".join(missing))
    else:
        ok(f"external_directory coverage ({len(dirs)} referenced dir(s))")
    broad = [r["resource"] for r in ext_rules
             if r["effect"] == "allow" and r["resource"] in
             ("~/projects/*", "/home/marco/projects/*", "~/*", "/*")]
    if broad:
        fail("overbroad external_directory allows (rejected pattern, "
             "fix the path instead): " + ", ".join(broad))
    else:
        ok("no overbroad external_directory allows")


# `bash`/`shell` spellings are equivalent at enforcement time (plan
# §1.4: V1 `bash:` resolves correctly in the live config; migrating to
# V2 `shell:` is hygiene, not blocking) — the floor checks accept both.
SHELL_ACTIONS = ("bash", "shell")

# Runner (egm-implementer) deny floor — plan §1.1 code fence, verbatim.
# Presence is REQUIRED in expanded form whenever the runner profile is
# active (broad `bash`/`shell "*": allow`). Extra denies are welcome;
# these entries are the minimum: removing any one of them must FAIL.
RUNNER_DENY_FLOOR: list[tuple[str, str]] = [
    ("read", "*.env"),
    ("read", "*.env.*"),
    ("read", "*.pem"),
    ("read", "*id_rsa*"),
    ("read", "*.key"),
    ("read", "secrets.*"),
    ("read", ".netrc"),
    ("edit", ".git/*"),
    ("edit", "*.env"),
    ("edit", "*.env.*"),
    ("edit", "*.pem"),
    ("edit", "*.key"),
    ("edit", "secrets.*"),
    ("bash", "git push"),
    ("bash", "git push *"),
    ("bash", "git -C * push *"),
    ("bash", "git reset --hard *"),
    ("bash", "git checkout -- *"),
    ("bash", "git restore *"),
    ("bash", "git clean *"),
    ("bash", "git branch -D *"),
    ("bash", "sudo *"),
    ("bash", "su *"),
    ("bash", "doas *"),
    ("bash", "pkexec *"),
    ("bash", "rm *"),
    ("bash", "curl *"),
    ("bash", "wget *"),
    ("bash", "mv /*"),
    ("bash", "mv ~*"),
    ("bash", "mv ../*"),
    ("bash", "mv $*"),
    ("bash", "cp /*"),
    ("bash", "cp ~*"),
    ("bash", "cp ../*"),
    ("bash", "cp $*"),
    # Inline-wrapper denies (post-probe-gate decision): the shell scanner
    # does not decompose the inner command of `bash -c '...'` /
    # `python3 -c '...'` (probe 5c: `bash -c 'git push'` RAN despite the
    # floor), and `git -c` (lowercase) is not covered by `git -C * push *`
    # (probe 2c). These patterns close the wrapper class at the floor.
    ("bash", "bash -c *"),
    ("bash", "sh -c *"),
    ("bash", "python3 -c *"),
    ("bash", "python -c *"),
    ("bash", "perl -e *"),
    ("bash", "ruby -e *"),
    ("bash", "node -e *"),
    ("bash", "git -c *"),
    # Prefix-wrapper denies (post re-probe 2: `timeout 5 git push` and
    # `env git push` RAN — the scanner matches the command prefix and
    # does not decompose the inner subcommand, same class as the
    # `bash -c` bypass closed above; `xargs` added pre-emptively, same
    # shape: `echo git | xargs ...` / `xargs -a cmds.txt`).
    ("bash", "timeout *"),
    ("bash", "env *"),
    ("bash", "xargs *"),
]
# Carve-outs that MUST survive inside the floor (allow AFTER the deny,
# last-match-wins — enforced by carveout_problems below).
RUNNER_REQUIRED_ALLOW: list[tuple[str, str]] = [
    ("read", "*.env.example"),
    ("edit", "*.env.example"),
]


def floor_action_matches(rule_action: str, expected: str) -> bool:
    if rule_action == expected:
        return True
    return rule_action in SHELL_ACTIONS and expected in SHELL_ACTIONS


def carveout_problems(rules: list[dict]) -> list[str]:
    """`*.env.example: allow` must come AFTER every `*.env`/`*.env.*`
    deny/ask in the same action. The allow is a deliberate
    last-match-wins carve-out (§1.1: the deny swallows the allow if the
    allow comes first) — this assertion is what catches that reverse
    misordering. check_ordering never fires here by design (it only
    compares against the broad `*` effect)."""
    problems: list[str] = []
    actions = {r["action"] for r in rules}
    for action in sorted(actions):
        shadows = [i for i, r in enumerate(rules)
                   if floor_action_matches(r["action"], action)
                   and r["resource"] in ("*.env", "*.env.*")
                   and r["effect"] != "allow"]
        allows = [i for i, r in enumerate(rules)
                  if floor_action_matches(r["action"], action)
                  and r["resource"] == "*.env.example"
                  and r["effect"] == "allow"]
        if allows and shadows and max(allows) < max(shadows):
            problems.append(
                f"{action} '*.env.example' allow comes BEFORE a "
                f"'*.env'/'*.env.*' deny/ask — last-match-wins buries "
                f"the carve-out (the allow must be last)")
    return problems


def check_env_example_carveout(agent_id: str, rules: list[dict]) -> None:
    problems = carveout_problems(rules)
    if problems:
        fail(f"{agent_id}: " + "; ".join(problems))
    elif any(r["resource"] == "*.env.example" for r in rules):
        ok(f"{agent_id}: '*.env.example' carve-out ordered after the "
           f"'*.env.*' deny (intentional last-match-wins, not burial)")
    else:
        ok(f"{agent_id}: no '*.env.example' carve-out pattern present")


def runner_floor_problems(rules: list[dict]) -> list[str]:
    """Pure predicate behind check_runner_deny_floor and the mutation
    test: every §1.1 deny present with effect deny in EXPANDED form,
    plus the carve-out allows, plus the carve-out ordering."""
    problems: list[str] = []
    for action, resource in RUNNER_DENY_FLOOR:
        hit = [r for r in rules
               if floor_action_matches(r["action"], action)
               and r["resource"] == resource and r["effect"] == "deny"]
        if not hit:
            problems.append(f"missing deny '{resource}' ({action})")
        elif not any(r.get("form", "expanded") == "expanded" for r in hit):
            problems.append(f"'{resource}' ({action}) is not in expanded "
                            f"form (shorthand whole-action rules do not "
                            f"pin the pattern)")
    for action, resource in RUNNER_REQUIRED_ALLOW:
        hit = [r for r in rules
               if floor_action_matches(r["action"], action)
               and r["resource"] == resource and r["effect"] == "allow"]
        if not hit:
            problems.append(f"missing carve-out allow '{resource}' "
                            f"({action})")
    # Anti-neutralization (audit finding): a floor deny pattern carrying
    # ANY allow on the exact same (action, resource) is a violation
    # regardless of position — a trailing allow would win via
    # last-match-wins and silently re-allow the pattern, and neither
    # check_ordering (broad-`*` comparison only) nor the carve-out check
    # (`*.env.example` only) would fire. The broad `"*": allow` that
    # opens each section is NOT flagged (exact-pattern match only; the
    # deny comes after it and wins by design). Documented carve-outs in
    # RUNNER_REQUIRED_ALLOW are exempt (disjoint resources by
    # construction). Scoped to the runner floor on purpose: egm/reviewer
    # legitimately carry post-deny allows (e.g. the report-write
    # exception), so a global version would false-positive there.
    for action, resource in RUNNER_DENY_FLOOR:
        if (action, resource) in RUNNER_REQUIRED_ALLOW:
            continue
        allows = [r for r in rules
                  if floor_action_matches(r["action"], action)
                  and r["resource"] == resource and r["effect"] == "allow"]
        if allows:
            problems.append(f"neutralized deny: '{resource}' ({action}) "
                            f"has an allow on the same pattern — "
                            f"last-match-wins would silently re-allow it")
    problems.extend(carveout_problems(rules))
    return problems


def check_runner_deny_floor(agent_id: str, rules: list[dict]) -> None:
    problems = runner_floor_problems(rules)
    if problems:
        fail(f"{agent_id}: runner deny floor violated "
             f"({len(problems)}): " + "; ".join(problems))
    else:
        ok(f"{agent_id}: runner deny floor intact "
           f"({len(RUNNER_DENY_FLOOR)} denies + "
           f"{len(RUNNER_REQUIRED_ALLOW)} carve-outs, expanded form)")
    # Non-blocking advisory from the plan prose (§1.1 notes): secret reads
    # and websearch on the runner are meant to be deny, not ask — ask in
    # an unwatched pane hangs silently, worse than a prompt. The §1.1
    # fence only enumerates read/edit/bash, so this stays advisory until
    # the profile owner rules on it.
    ws = [r for r in rules if r["action"] == "websearch"]
    if not any(r["effect"] == "deny" for r in ws):
        note(f"{agent_id}: websearch is not deny (plan prose says deny, "
             f"not ask — ask hangs an unwatched pane); advisory only")


def find_expanded_deny_line(lines: list[str], action: str,
                            resource: str) -> int | None:
    """Line index of the expanded `"resource": deny` rule inside the
    given action's section of a frontmatter line list (`bash`/`shell`
    equivalent). Used by the mutation test to remove exactly 1 deny."""
    actions = (action,) if action not in SHELL_ACTIONS \
        else tuple(SHELL_ACTIONS)
    header_re = re.compile(r"^  (\w+):\s*$")
    shorthand_re = re.compile(r"^  \w+:\s*(allow|ask|deny)\s*$")
    line_re = re.compile(r'^\s+"' + re.escape(resource) + r'":\s*deny\s*$')
    cur: str | None = None
    for i, line in enumerate(lines):
        m = header_re.match(line)
        if m:
            cur = m.group(1)
            continue
        if shorthand_re.match(line):
            cur = None
            continue
        if cur in actions and line_re.match(line):
            return i
    return None


def mutation_test() -> int:
    """Remove-1-deny → FAIL → reinstate → PASS, iterating the whole
    runner floor (lote 0 item 5). SOURCE-ONLY by explicit design (see
    the limitation banner below)."""
    print("mode: SOURCE-ONLY mutation test (the live config `opencode "
          "debug agents` is neither consulted nor mutated)")
    print("limitation: the running server enforces the INSTALLED config, "
          "not these source files (config viva != fonte). This test proves "
          "the GUARDRAIL kills every 1-deny mutant — i.e. each floor entry "
          "is load-bearing. The live gate additionally needs `install.sh` "
          "+ an opencode restart between mutations.")
    print()
    # Meta-check (remediação iii): the dangerous-wrapper regex is frozen.
    # The import-time assert pins the exact string; this pins behavior —
    # it still matches a wrapper invocation and still spares innocents.
    assert re.match(DANGEROUS_WRAPPER_RE_SRC, "bash -c 'git push'"), \
        "frozen regex no longer matches wrapper invocations?!"
    assert not re.match(DANGEROUS_WRAPPER_RE_SRC, "echo hi"), \
        "frozen regex now matches innocent commands?!"
    print("  [OK]   dangerous-wrapper regex frozen "
          "(matches wrappers, spares innocents)")
    impl_text = IMPL_SRC.read_text(encoding="utf-8")
    base_rules = parse_source_permissions(impl_text)
    base_problems = runner_floor_problems(base_rules)
    if base_problems:
        print("BLOCKED: baseline runner deny floor already FAILs in source:")
        for p in base_problems:
            print(f"  [FAIL] {p}")
        print("nothing to mutate — depends on the parallel worker's "
              "agents/*.md delivery (runner yolo profile + deny floor).")
        return 1
    print(f"  [OK]   baseline: runner deny floor intact "
          f"({len(RUNNER_DENY_FLOOR)} denies, expanded form)")
    fm_lines = frontmatter(impl_text).splitlines()
    killed = 0
    survived: list[str] = []
    for action, resource in RUNNER_DENY_FLOOR:
        idx = find_expanded_deny_line(fm_lines, action, resource)
        if idx is None:  # unreachable after a green baseline; be loud
            survived.append(f"({action}) '{resource}' (line not found)")
            print(f"  [FAIL] MUT-SURVIVED ({action}) '{resource}': "
                  f"expanded line vanished after a green baseline?!")
            continue
        mutated = fm_lines[:idx] + fm_lines[idx + 1:]
        mutated_text = "---\n" + "\n".join(mutated) + "\n---\n"
        problems = runner_floor_problems(
            parse_source_permissions(mutated_text))
        if any(f"'{resource}'" in p and action in p for p in problems):
            killed += 1
            print(f"  [MUT-KILLED] without ({action}) '{resource}': "
                  f"floor check FAILs as required")
        else:
            survived.append(f"({action}) '{resource}'")
            print(f"  [FAIL] MUT-SURVIVED ({action}) '{resource}': "
                  f"floor check still PASSes without this deny!")
        # Reinstate the line at its original index → must PASS again.
        restored = mutated[:idx] + [fm_lines[idx]] + mutated[idx:]
        re_problems = runner_floor_problems(
            parse_source_permissions("---\n" + "\n".join(restored)
                                     + "\n---\n"))
        if re_problems:
            print(f"  [FAIL] reinstate ({action}) '{resource}': "
                  f"still FAILs after reinstating?!")
            return 1
    # Bonus mutant: an emptied permission block must trip the
    # anti-vacancy guard (the old false-green was shorthand-only files
    # parsing to 0 rules and passing vacuously).
    empty_text = "---\npermission:\n---\nbody without rules\n"
    if vacancy_problems(empty_text,
                         parse_source_permissions(empty_text)):
        killed += 1
        print("  [MUT-KILLED] emptied permission block: anti-vacancy "
              "guard FAILs as required")
    else:
        survived.append("(vacancy guard)")
        print("  [FAIL] MUT-SURVIVED (vacancy guard): emptied block "
              "still PASSes!")
    print()
    total = len(RUNNER_DENY_FLOOR) + 1
    if survived:
        print(f"mutation test: {killed}/{total} killed; SURVIVED: "
              + ", ".join(survived))
        return 1
    print(f"mutation test: all {total} mutants killed "
          f"({len(RUNNER_DENY_FLOOR)} floor denies + vacancy guard).")
    return 0


def main() -> int:
    skill_text = SKILL.read_text(encoding="utf-8")
    agent_text = EGM_SRC.read_text(encoding="utf-8")
    rev_text = REV_SRC.read_text(encoding="utf-8")
    impl_text = IMPL_SRC.read_text(encoding="utf-8")
    try:
        paths = json.loads((pathlib.Path.home()
                            / ".config/egm-herdr/paths.json").read_text())
    except Exception:
        paths = {"repo_root": str(REPO),
                 "upstream_root": str(pathlib.Path.home()
                                      / "tools/elephant-goldfish-model")}

    resolved = load_resolved()
    egm_src_rules = parse_source_permissions(agent_text)
    rev_src_rules = parse_source_permissions(rev_text)
    impl_src_rules = parse_source_permissions(impl_text)
    # The installer resolves placeholders into the live config — do the
    # same before comparing source intent with live outcomes.
    for rules in (egm_src_rules, rev_src_rules, impl_src_rules):
        for r in rules:
            r["resource"] = r["resource"].replace(
                "__REPO_ROOT__", paths.get("repo_root", ""))
            r["resource"] = r["resource"].replace(
                "__UPSTREAM_ROOT__", paths.get("upstream_root", ""))
            # The server expands a leading `~` (installed file keeps it
            # literal) — compare on expanded form.
            if r["resource"].startswith("~"):
                r["resource"] = str(pathlib.Path(
                    r["resource"]).expanduser())
    if resolved and "egm" in resolved:
        print("source: agent files + live outcomes "
              "(`opencode debug agents`)")
        egm_live = resolved["egm"]
        rev_live = resolved.get("egm-reviewer")
        impl_live = resolved.get("egm-implementer")
    else:
        print("source: agent source files only (opencode CLI unavailable)")
        egm_live, rev_live, impl_live = None, None, None

    # Coverage checks run against the INSTALLED (live) rules when
    # available — that is what the running server enforces.
    live_egm = egm_live if egm_live is not None else egm_src_rules
    live_rev = rev_live if rev_live is not None else rev_src_rules
    shell_rules = [r for r in live_egm if r["action"] in ("shell", "bash")]
    rev_shell_rules = [r for r in live_rev
                       if r["action"] in ("shell", "bash")]
    ext_rules = [r for r in live_egm
                 if r["action"] == "external_directory"]

    # Anti-vacancy first: a permission block parsing to 0 rules must
    # never pass silently (lote 0 item 2).
    check_not_vacuous("egm", agent_text, egm_src_rules)
    check_not_vacuous("egm-reviewer", rev_text, rev_src_rules)
    check_not_vacuous("egm-implementer", impl_text, impl_src_rules)
    # Strict parse: nothing unrecognized may hide inside the blocks.
    check_parse_strict("egm", agent_text)
    check_parse_strict("egm-reviewer", rev_text)
    check_parse_strict("egm-implementer", impl_text)
    check_ordering("egm", egm_src_rules, egm_live)
    check_ordering("egm-reviewer", rev_src_rules, rev_live)
    check_ordering("egm-implementer", impl_src_rules, impl_live)
    # Deliberate last-match-wins carve-out (§1.1), not burial (lote 0
    # item 6) — asserted explicitly for every agent carrying the pattern.
    check_env_example_carveout("egm", egm_src_rules)
    check_env_example_carveout("egm-reviewer", rev_src_rules)
    check_env_example_carveout("egm-implementer", impl_src_rules)
    check_shell_coverage(skill_commands(skill_text), shell_rules)
    # check_dangerous_absent stays INTACT for egm/reviewer (lote 0
    # item 4): the runner's broad bash allow is a profile allowlist, not
    # a relaxation of that regex — the runner is covered by the deny
    # floor below instead.
    check_dangerous_absent(shell_rules, "egm")
    check_dangerous_absent(rev_shell_rules, "egm-reviewer")
    # SKILL shell/external coverage describes the Elephant's procedure —
    # it does not apply to the runner (whose shell surface is `*` by
    # design) and is therefore not run against egm-implementer.
    impl_shell_src = [r for r in impl_src_rules
                      if r["action"] in ("shell", "bash")]
    if any(r["resource"] == "*" and r["effect"] == "allow"
           for r in impl_shell_src):
        check_runner_deny_floor("egm-implementer", impl_src_rules)
        note("egm-implementer: check_dangerous_absent NOT applied — broad "
             "bash allow is the deliberate runner profile; the deny floor "
             "above is the enforced control (regex untouched)")
    else:
        note("egm-implementer: runner yolo profile not active in source "
             "(no broad bash/shell allow) — deny-floor check pending the "
             "runner profile delivery (parallel worker: agents/*.md)")
    check_external_coverage(referenced_dirs(skill_text, agent_text, paths),
                            ext_rules)

    print()
    if FAILURES:
        print(f"{len(FAILURES)} permission-semantics check(s) failed.")
        return 1
    print("All permission-semantics checks passed.")
    return 0


if __name__ == "__main__":
    if "--mutation-test" in sys.argv:
        sys.exit(mutation_test())
    sys.exit(main())
