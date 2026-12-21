"""Identify pinned integration check files that a repair must leave unchanged."""

import ast
from fnmatch import fnmatchcase
from pathlib import Path
from posixpath import normpath
import re
import shlex


MAKEFILES = frozenset({"GNUmakefile", "Makefile", "makefile"})
PROTECTED_DIRS = frozenset({".subspace", ".github", "test", "tests", "__tests__"})
PROTECTED_NAMES = frozenset({"Cargo.toml", "package.json", "pyproject.toml", "pytest.ini", "tox.ini", "mise.toml",
                             "conftest.py", "setup.cfg", ".shellcheckrc"})
SHELLS = frozenset({"bash", "sh", "dash"})
INTERPRETER_FLAGS = {"python": "BIESSsuO", "python3": "BIESSsuO", "bash": "neuxvfbBCEHPT", "sh": "neuxvf",
                     "dash": "neuxvf", "bun": "", "node": ""}
INPUT_CHECKS = frozenset({"test", "true", "false", "shellcheck"})
MAKE_SIMPLE_OPTIONS = frozenset({"--silent", "--quiet", "--no-print-directory", "--print-directory",
                                 "--dry-run", "--just-print", "--keep-going", "--no-builtin-rules",
                                 "--no-builtin-variables"})


def makefile_path(path):
    item = Path(path)
    return item.name in MAKEFILES or item.suffix.lower() in {".mk", ".mak", ".make"}


def make_invocation(check):
    command, *args = check.run
    if Path(command).name not in {"make", "gmake"}:
        return None
    directory, files = ".", []
    args = iter(args)
    for arg in args:
        if arg == "--":
            if any("=" in target for target in args):
                raise ValueError("Indirect make check code needs independent repair review")
            break
        flag, equal, value = arg.partition("=")
        if flag in {"-C", "--directory", "-f", "--file", "--makefile"}:
            if equal and flag in {"-C", "-f"}:
                raise ValueError("Ambiguous short make option needs independent repair review")
            if not equal:
                value = next(args, "")
        elif arg.startswith(("-C", "-f")):
            flag, value = arg[:2], arg[2:]
        elif arg.startswith(("--eval", "-E", "-I", "--include-dir")) or "=" in arg:
            raise ValueError("Indirect make check code needs independent repair review")
        elif arg.startswith("-") and not (arg in MAKE_SIMPLE_OPTIONS or re.fullmatch(r"-j\d*|-[snkrRqwB]+", arg)):
            raise ValueError("Unidentified make options need independent repair review")
        else:
            continue
        if not value:
            raise ValueError("Missing make check path needs independent repair review")
        if flag in {"-C", "--directory"}:
            directory = normpath(str(Path(directory) / value))
            if not _in_tree(directory):
                raise ValueError("A make directory outside the tree needs independent repair review")
        else:
            files.append(value)
    paths = tuple(normpath(str(Path(directory) / file)) for file in files)
    if not all(map(_in_tree, paths)):
        raise ValueError("A makefile outside the tree needs independent repair review")
    return directory, paths


def _in_tree(path):
    return not (path.startswith(("/", "../")) or path == "..")


def makefile_arguments(check):
    invocation = make_invocation(check)
    return invocation[1] if invocation else ()


def _interpreter_script(interpreter, args):
    """Identify a literal entry point, or None for a shell parser invocation."""
    syntax = False
    args = iter(args)
    for arg in args:
        if arg == "--":
            arg = next(args, "")
        elif interpreter in SHELLS and arg in {"--noprofile", "--norc", "--posix"}:
            continue
        elif arg.startswith("-"):
            if len(arg) < 2 or not all(flag in INTERPRETER_FLAGS[interpreter] for flag in arg[1:]):
                break
            syntax |= interpreter in SHELLS and "n" in arg[1:]
            continue
        if arg and arg != "-" and _in_tree(normpath(arg)) and arg not in {"test", "run", "exec", "eval"}:
            return None if syntax else normpath(arg)
        break
    raise ValueError("Unidentified interpreter check code needs independent repair review")


def protected_paths(checks, *, included=(), sources=()):
    """Return a path predicate for check definitions, not the product files a syntax check reads."""
    executables = set(included)
    python = set()
    javascript = set()
    directories = set()
    roots = set()
    for check in checks:
        command, *args = check.run
        interpreter = Path(command).name
        if "/" in command and _in_tree(normpath(command)):
            executables.add(normpath(command))
        if interpreter in INTERPRETER_FLAGS:
            script = _interpreter_script(interpreter, args)
            if script is not None:
                executables.add(script)
                if interpreter in {"python", "python3"}:
                    python.add(script)
                elif interpreter in {"node", "bun"}:
                    javascript.add(script)
        elif interpreter in {"make", "gmake"}:
            directory, files = make_invocation(check)
            directories.add(Path(directory))
            roots.update(files)
        elif interpreter not in INPUT_CHECKS and normpath(command) not in executables:
            raise ValueError("Unidentified check code needs independent repair review")

    scripts = executables - set(included)
    # Keep neighbouring check helpers (including JS imports) intact, without treating
    # a syntax-only argument as a verifier or declaring the whole product root immutable.
    folders = {str(Path(path).parent) for path in scripts if "/" in path}
    # A wrapper and its helper may come from different parents. Trace both versions of
    # every shared entry, with files unique to either parent visible in both traversals.
    sources = [(set(paths), reader) for paths, reader in sources]
    available = set().union(*(paths for paths, _ in sources))

    def read(path):
        # Trace the union at each edge, including a fork's script calling a helper
        # changed by upstream. Keep independent final lines across parent boundaries.
        return "\n\n".join(reader(path) for paths, reader in sources if path in paths)

    included = set(included) | included_makefiles(available, read, roots=roots, directories=directories,
                                                  strict=bool(directories))
    executables.update(included | roots)
    recipes = included & available if directories else set()
    helpers = shell_helpers((scripts - python) | recipes, available, read, directories, recipes)
    executables.update(helpers)
    modules = javascript | {path for path in helpers if Path(path).suffix in JS_EXTENSIONS}
    executables.update(module_helpers(modules, available, read))
    executables.update(python_helpers(python | {path for path in helpers if path.endswith(".py")},
                                      available, read))
    patterns = [name for name in included if any(char in name for char in "*?[")]

    def protected(path):
        item = Path(path)
        return (any(path == folder or path.startswith(folder + "/") for folder in folders)
                or any(part in PROTECTED_DIRS for part in item.parts) or item.name in PROTECTED_NAMES
                or any(fnmatchcase(path, pattern) for pattern in patterns)
                or makefile_path(path) or item.name.startswith(("test_", "jest.config."))
                or item.stem.endswith(("_test", ".test", ".spec"))
                or any(path == script or script.startswith(path + "/") for script in executables))

    return protected


JS_EXTENSIONS = (".js", ".json", ".node", ".cjs", ".mjs", ".ts", ".cts", ".mts", ".jsx", ".tsx")


def module_helpers(roots, available, read):
    """Cover literal local imports, including files that could shadow an extensionless module."""
    pending = set(roots)
    seen = set()
    protected = set()
    while pending:
        path = pending.pop()
        if path in seen:
            continue
        seen.add(path)
        candidates = {path, *(path + ext for ext in JS_EXTENSIONS),
                      *(f"{path}/index{ext}" for ext in JS_EXTENSIONS)}
        protected.update(candidates)
        if len(protected) > 4096:
            raise ValueError("Too many verifier modules to trace for repair")
        for module in candidates & available:
            if Path(module).suffix in {".json", ".node"}:
                continue
            text = read(module)
            for specifier in re.findall(r"""['"](\.\.?/[^'"\n]+)['"]""", text):
                target = normpath(str(Path(module).parent / specifier))
                if _in_tree(target) and target not in seen:
                    pending.add(target)
    return protected


def python_helpers(roots, paths, read):
    """Trace static, local Python imports without loading code from a checkout."""
    available = set(paths)
    found = set()
    for root in roots:
        pending = {root} & available
        visited = set()
        while pending:
            path = pending.pop()
            if path in visited:
                continue
            visited.add(path)
            if len(visited) > 128:
                raise ValueError("Too many imported check helpers to verify for repair")
            try:
                tree = ast.parse(read(path))
            except (SyntaxError, RecursionError):
                raise ValueError("Unrecognised Python check syntax needs independent repair review") from None
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    names = [entry.name for entry in node.names]
                elif isinstance(node, ast.ImportFrom):
                    names = [node.module] if node.module else []
                    names.extend(".".join(filter(None, (node.module, entry.name))) for entry in node.names
                                 if entry.name != "*")
                else:
                    continue
                # Python puts the script directory on sys.path. Imports from the product root
                # (often added by a test) are code under test and must remain repairable.
                bases = {Path(root).parent}
                if isinstance(node, ast.ImportFrom) and node.level:
                    bases = {Path(path).parent}
                    for _ in range(node.level - 1):
                        bases = {base.parent for base in bases}
                for base in bases:
                    for name in names:
                        module = base
                        for part in name.split("."):
                            module /= part
                            candidates = {str(module) + ".py", str(module / "__init__.py")}
                            found.update(candidates)
                            if len(found) > 4096:
                                raise ValueError("Too many check imports to verify for repair")
                            pending.update((candidates & available) - visited)
    return found


def shell_helpers(roots, paths, read, directories, recipes):
    """Follow literal shell sources from pinned check scripts, including optional absent files."""
    available = set(paths)
    pending = set(roots) & available
    found = set()
    while pending:
        path = pending.pop()
        if path in found:
            continue
        found.add(path)
        if len(found) > 128:
            raise ValueError("Too many check helpers to verify for repair")
        # In a shell a trailing backslash does not continue a comment.
        physical = read(path).split("\n")
        if any(before.endswith(chr(92)) and after.lstrip(" \t").startswith("#")
               for before, after in zip(physical, physical[1:])):
            raise ValueError("A continued command before a hash needs independent repair review")
        lines = [line if not line.lstrip(" \t").startswith("#") else "" for line in physical]
        content = "\n".join(lines)
        if any(line.endswith(chr(92) * 2) or (line.endswith(chr(92)) and "#" in line)
               or (chr(92) + "\r") in line for line in lines):
            raise ValueError("Ambiguous verifier line endings need independent repair review")
        if path in recipes:
            # GNU make strips one recipe prefix before the shell joins a continued command.
            content = content.replace("\\\n\t", "")
        for line in content.replace("\\\n", "").split("\n"):
            if ".RECIPEPREFIX" in line:
                raise ValueError("Custom recipe prefixes need independent repair review")
            if path in recipes and not line.startswith("\t"):
                rule, separator, command = line.partition(";")
                if not separator or ":" not in rule:
                    continue
                line = "\t" + command
            if (not line.lstrip(" \t").startswith("#") and
                    re.search(r"""(?:^|[;&|()\s])["']?[^\s;&|()]*[$`]""", line)):
                raise ValueError("Dynamic verifier commands need independent repair review")
            recipe = path in recipes and line.startswith("\t")
            if recipe:
                line = line.lstrip(" \t").lstrip("@+-")
            # Adjacent quoted and escaped fragments can form one command or argument.
            words = shlex.split(line)
            if any(set(word) & {"'", '"', chr(92)} for word in words):
                raise ValueError("Literal quotes or escapes in check paths need independent repair review")
            line = " ".join(words)
            if re.search(r"""(?:^|[;&|()\s])['"]?(?:cd|pushd|popd)\b""", line) or \
                    re.search(r"\b(?:env|git)\s+.*(?:-C|--chdir)", line):
                raise ValueError("A verifier changing directory needs independent repair review")
            if re.search(r"(?<![A-Za-z0-9_.-])g?make(?![A-Za-z0-9_.-])", line):
                raise ValueError("Nested make checks need independent repair review")
            # Interpreter arguments can be bare filenames, including extensionless scripts at the root.
            if recipe or path not in recipes:
                for word in re.findall(r"[a-zA-Z0-9._+@/-]+", line):
                    for base in (Path("."), Path(path).parent, *directories):
                        helper = normpath(str(base / word))
                        if _in_tree(helper) and helper in available and helper not in found:
                            pending.add(helper)
            for match in re.finditer(r"""(?:^|[;&|() \t])(?:source|\.)[ \t]+([^ \t;&|()]+)""", line):
                name = match[1].strip("'\"")
                if not re.fullmatch(r"[a-zA-Z0-9._/+@-]+", name):
                    raise ValueError("Dynamic shell source needs independent repair review")
                for base in (Path("."), Path(path).parent, *directories):
                    helper = normpath(str(base / name))
                    if _in_tree(helper):
                        if helper in available:
                            pending.add(helper)
                        else:
                            found.add(helper)
    return found


def included_makefiles(paths, read, *, roots=(), directories=(), strict=True):
    """Follow literal, in-tree GNU make includes without evaluating trusted or model-provided code."""
    paths = set(paths)
    remaining = set(filter(makefile_path, paths)) | (paths & set(roots))
    seen = set()
    declarations = set()
    globs = set()
    while remaining:
        path = remaining.pop()
        seen.add(path)
        if len(seen) > 128:
            raise ValueError("Too many makefile definitions to verify for repair")
        text = read(path).replace("\\\n", " ")
        for line in text.splitlines():
            match = re.match(r"^[ ]*(?:-?include|sinclude)\s+([^#]*)", line)
            if not match:
                continue
            literals = match[1]
            if "$" in literals or "\\" in literals:
                if strict:
                    raise ValueError("Dynamic makefile includes need independent repair review")
                continue
            for name in literals.split():
                if name.startswith("/"):
                    continue
                for pattern in {normpath(str(Path(base) / name)) for base in (".", Path(path).parent, *directories)}:
                    if pattern.startswith("../") or pattern == "..":
                        continue
                    declarations.add(pattern)
                    if len(declarations) > 256:
                        raise ValueError("Too many makefile includes to verify for repair")
                    if any(char in pattern for char in "*?[") and pattern not in globs:
                        globs.add(pattern)
                        if len(globs) > 64:
                            raise ValueError("Too many makefile include patterns to verify for repair")
                        remaining.update(item for item in paths if item not in seen and fnmatchcase(item, pattern))
                    elif pattern in paths and pattern not in seen:
                        remaining.add(pattern)
    return seen | declarations
