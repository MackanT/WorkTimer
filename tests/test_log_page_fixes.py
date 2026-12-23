"""NiceGUI's Log page fix (spec next-ui-build-5 D15 fix 7; decision 53 Q10):
the Log page's "j" test line is gone with its keyboard handler,
src/ui/keyboard_handlers.py, which the Time Tracker, the Query Editor and the
Log page called. These fail if anything under src/ brings it back: the module,
its function, its message, or a key handler that answers "j".
"""

import ast
from pathlib import Path

SRC = Path(__file__).resolve().parents[1] / "src"

# What the handler was named and wrote into the user's log (6.8.0).
HANDLER_MODULE = "keyboard_handlers"
HANDLER = "setup_debug_keyboard_handlers"
MESSAGES = ("This is a test log message", "triggered by 'j' key")

# The handler as 6.8.0 shipped it, for the guards' own test.
REMOVED_HANDLER = '''
from nicegui import ui
from nicegui.events import KeyEventArguments


def setup_debug_keyboard_handlers(core):
    def handle_key(e: KeyEventArguments):
        if e.key == "j" and not e.action.repeat:
            if e.action.keyup:
                core.logger.info("This is a test log message triggered by 'j' key")

    ui.keyboard(on_key=handle_key)
'''


def _sources():
    """(path under src/, text) of every source file under src/."""
    for path in sorted(SRC.rglob("*")):
        if path.is_file() and "__pycache__" not in path.parts:
            yield path.relative_to(SRC).as_posix(), path.read_text("utf-8", errors="replace")


def _named(text: str) -> list[str]:
    """The handler's module, its function and its message, as `text` names them."""
    found = [name for name in (HANDLER_MODULE, HANDLER) if name in text]
    return found + [m for m in MESSAGES if m.lower() in text.lower()]


def _is_j(node) -> bool:
    """`node` is the text "j" (either case), or a tuple, list or set holding it."""
    if isinstance(node, ast.Constant):
        return isinstance(node.value, str) and node.value.lower() == "j"
    return isinstance(node, (ast.Tuple, ast.List, ast.Set)) and any(map(_is_j, node.elts))


def _is_key(node) -> bool:
    """`node` reads a key event's key: `<e>.key` or `<e>.key.name`."""
    if isinstance(node, ast.Attribute) and node.attr == "name":
        node = node.value
    return isinstance(node, ast.Attribute) and node.attr == "key"


def _j_handlers(text: str) -> list[int]:
    """Lines where `text` compares a key event's key with "j"."""
    return [node.lineno for node in ast.walk(ast.parse(text))
            if isinstance(node, ast.Compare)
            and any(map(_is_key, [node.left, *node.comparators]))
            and any(map(_is_j, [node.left, *node.comparators]))]


def test_the_keyboard_handler_module_is_gone():
    assert not (SRC / "ui" / f"{HANDLER_MODULE}.py").exists()
    assert not list(SRC.rglob(f"{HANDLER_MODULE}.py"))


def test_no_source_names_the_handler_or_its_test_message():
    offenders = [f"src/{rel}: {', '.join(names)}"
                 for rel, text in _sources() if (names := _named(text))]
    assert not offenders, "The Log page's \"j\" test line is back:\n" + "\n".join(offenders)


def test_no_key_handler_answers_j():
    offenders = [f"src/{rel}:{line}" for rel, text in _sources() if rel.endswith(".py")
                 for line in _j_handlers(text)]
    assert not offenders, "A key handler answers \"j\" again:\n" + "\n".join(offenders)


def test_the_guards_recognise_the_removed_handler():
    assert _named(REMOVED_HANDLER) == [HANDLER_MODULE, HANDLER, *MESSAGES]
    assert _named("from ..ui.keyboard_handlers import x") == [HANDLER_MODULE]
    assert _j_handlers(REMOVED_HANDLER) == [8]
    for answers_j in ('if "j" == e.key: pass', "if e.key.name == 'J': pass",
                      "if e.key in ('j', 'k'): pass"):
        assert _j_handlers(answers_j) == [1], answers_j
    # The handlers src/ keeps: Ctrl+K, F5, Ctrl+Enter and Escape.
    for other in ('if e.modifiers.ctrl and e.key == "k": pass', "if e.key.f5: pass",
                  'if e.key == "Escape": pass', 'if key == "j": pass'):
        assert _j_handlers(other) == [], other
