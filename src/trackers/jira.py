"""Jira Cloud tracker module (read-first v1).

`JiraProvider` implements the `TrackerProvider` contract against the Jira
Cloud REST API (v3). Scope of this first iteration:

  READ  — connect/validate, fetch work items into the canonical DataFrame
          (board, hierarchy, search, palette find and time-linking all work),
          issue descriptions (ADF → plain markdown-ish text), comments, URLs.
  WRITE — create / field updates / comments / board moves. The handler layer
          still speaks Azure field names (System.State, System.AssignedTo,
          Microsoft.VSTS.Common.Priority, System.Tags) — `_translate_fields`
          maps them. Board moves and state changes are workflow *transitions*
          in Jira; when the workflow forbids one, the move fails with the
          allowed targets listed. Descriptions are written from markdown as
          ADF (_text_to_adf): paragraphs with line breaks, headings, bullet,
          numbered and task lists, quotes, fenced code blocks, rules,
          tables, bold / italic / inline code / links, and an image on a
          line of its own as external media. Saving over a richly formatted
          Jira description (an update sends it only when it was edited) can
          still lose what that does not write: nested lists flatten to one
          level, panels, mentions, emoji, colours and other marks to their
          text, and images uploaded in Jira itself (file media) go. In an
          update, None or a key left out leaves a field, and "" clears the
          description and the assignee (both set to null).
  ATTACHMENTS — per issue, as Jira keeps them (attachments_require_item):
          upload_attachment needs the issue and returns its authenticated
          content URL, which the description embeds as external media and
          the app's preview fetches through fetch_attachment. On the add form
          the issue doesn't exist yet, so its images are staged, uploaded to
          it right after the create, and the description saved again with
          their URLs.

Credentials (v1 — reuses the existing customer columns, no schema change):
  pat_token = "email:api-token"   (Jira basic auth needs both, packed)
  org_url   = the site, e.g. "yoursite.atlassian.net" (with or without https)
  tracker_project = the project KEY (falls back to the first project found)

Field mapping notes:
  - `type` is normalised by issue-type hierarchy level (1 → Epic, 0 → Story,
    -1 → Sub-task) so Bugs/Tasks appear at Story level instead of vanishing.
  - `board_column` is the status name and `board_column_done` comes from the
    status category — Jira boards group statuses into columns, and
    status-as-column is the faithful v1 without the Agile board-config API.
    `done_statuses` names the statuses in the Done category, so a move
    records done in WorkTimer's copy as the next sync would.
  - `id` is Jira's internal numeric issue id (satisfies the integer git_id
    contract); the human key (ABC-123) appears in titles/URLs.
"""

import re
import uuid

import pandas as pd
import requests

from .base import TrackerCapabilities, TrackerProvider, WORK_ITEM_COLUMNS
from .registry import register_provider

# Jira priorities are named; the app renders 1-4 (and back for writes).
_PRIORITY_MAP = {"highest": 1, "high": 2, "medium": 3, "low": 4, "lowest": 4}
_PRIORITY_NAMES = {1: "Highest", 2: "High", 3: "Medium", 4: "Low"}

_SEARCH_FIELDS = (
    "summary,status,issuetype,parent,assignee,updated,priority,description"
)


def _adf_text(node, limit: int = 2000) -> str:
    """ADF (Atlassian Document Format) → markdown-ish text — the read-side
    counterpart of _text_to_adf, so a Jira description survives a WorkTimer
    edit round trip: paragraphs, headings, bullet and numbered lists, task
    lists (`- [ ]` / `- [x]`), quotes, code blocks, rules, tables (markdown
    table lines, a `| --- |` line under a first row of tableHeader cells,
    each cell's text on one line), bold/italic/inline code/links and external
    images (the attachment URLs). Feeds the search cache, the description
    editor and comment display. Lossy only outside that set: panels,
    mentions, emoji and other nodes flatten to their text, a nested list
    keeps its indent here but flattens when written back, and file-type
    media (images uploaded in Jira itself, which carry no URL) are left
    out."""

    def _inline(n) -> str:
        t = n.get("type")
        if t == "text":
            s = n.get("text") or ""
            for mark in n.get("marks") or []:
                mt = mark.get("type")
                if mt == "strong":
                    s = f"**{s}**"
                elif mt == "em":
                    s = f"*{s}*"
                elif mt == "code":
                    s = f"`{s}`"
                elif mt == "link":
                    href = (mark.get("attrs") or {}).get("href") or ""
                    s = f"[{s}]({href})"
            return s
        if t == "hardBreak":
            return "\n"
        if t == "inlineCard":
            return str((n.get("attrs") or {}).get("url") or "")
        if t in ("emoji", "mention"):
            return str((n.get("attrs") or {}).get("text") or "")
        return "".join(_inline(c) for c in n.get("content") or [])

    def _block(n, out: list):
        t = n.get("type")
        kids = n.get("content") or []
        if t == "paragraph":
            out.append("".join(_inline(c) for c in kids))
        elif t == "heading":
            level = int((n.get("attrs") or {}).get("level") or 1)
            out.append("#" * level + " " + "".join(_inline(c) for c in kids))
        elif t == "bulletList":
            for li in kids:
                body: list = []
                for c in li.get("content") or []:
                    _block(c, body)
                if body:
                    out.append("- " + body[0])
                    out.extend("  " + b for b in body[1:])
        elif t == "orderedList":
            for i, li in enumerate(kids, 1):
                body = []
                for c in li.get("content") or []:
                    _block(c, body)
                if body:
                    out.append(f"{i}. " + body[0])
                    out.extend("   " + b for b in body[1:])
        elif t == "codeBlock":
            lang = (n.get("attrs") or {}).get("language") or ""
            out.append(f"```{lang}")
            out.append("".join(_inline(c) for c in kids))
            out.append("```")
        elif t == "blockquote":
            body = []
            for c in kids:
                _block(c, body)
            out.extend("> " + b for b in body)
        elif t == "rule":
            out.append("---")
        elif t == "taskList":
            for item in kids:
                state = (item.get("attrs") or {}).get("state")
                mark = "x" if state == "DONE" else " "
                text_ = "".join(
                    _inline(c) for c in item.get("content") or []
                )
                out.append(f"- [{mark}] {text_}")
        elif t == "table":
            def _cells(row_node):
                cells = []
                for cell in row_node.get("content") or []:
                    body: list = []
                    for c in cell.get("content") or []:
                        _block(c, body)
                    cells.append(" ".join(body).replace("\n", " ").strip())
                return cells

            rows = kids
            if rows:
                first = _cells(rows[0])
                header = any(
                    (c.get("type") == "tableHeader")
                    for c in rows[0].get("content") or []
                )
                if header:
                    out.append("| " + " | ".join(first) + " |")
                    out.append("| " + " | ".join("---" for _ in first) + " |")
                    body_rows = rows[1:]
                else:
                    body_rows = rows
                for row_node in body_rows:
                    out.append("| " + " | ".join(_cells(row_node)) + " |")
        elif t in ("media", "mediaSingle", "mediaGroup"):
            medias = [n] if t == "media" else kids
            for media in medias:
                url = (media.get("attrs") or {}).get("url") or ""
                if url:  # file-type media (Jira-web uploads) has no URL
                    out.append(f"![image]({url})")
        else:
            for c in kids:
                _block(c, out)

    blocks: list = []
    top = node if isinstance(node, list) else (
        (node.get("content") or []) if isinstance(node, dict) else []
    )
    for child in top:
        before = len(blocks)
        _block(child, blocks)
        if len(blocks) > before:
            blocks.append("")  # blank line between blocks
    return "\n".join(blocks).strip()[:limit]


# WorkTimer talks to Jira Cloud only: nothing is ever sent anywhere else,
# whatever the tracker form says (the SSRF guard for every Jira request).
_CLOUD_SITE = re.compile(r"https://[A-Za-z0-9-]+\.atlassian\.net")
_ATLASSIAN_HOSTS = (".atlassian.net", ".atlassian.com")


def _normalise_site(raw: str) -> str:
    """'yoursite.atlassian.net' (any spelling) → 'https://yoursite.atlassian.net'."""
    site = str(raw or "").strip().rstrip("/")
    if site and not site.startswith("http"):
        site = f"https://{site}"
    return site


def _type_from_issuetype(issuetype: dict) -> str:
    """Normalise a Jira issue type to one of the hierarchy levels."""
    level = (issuetype or {}).get("hierarchyLevel")
    if level is not None:
        if level >= 1:
            return "Epic"
        if level <= -1:
            return "Sub-task"
        return "Story"
    if (issuetype or {}).get("subtask") is True:
        return "Sub-task"
    name = str((issuetype or {}).get("name") or "").lower()
    if name == "epic":
        return "Epic"
    if "sub" in name:
        return "Sub-task"
    return "Story"


# Markdown constructs the editor toolbar produces (write side of the ⇄ pair).
_INLINE_MD_RE = re.compile(
    r"\*\*(?P<bold>.+?)\*\*"
    r"|\*(?P<em>[^*\n]+)\*"
    r"|`(?P<code>[^`\n]+)`"
    r"|\[(?P<ltext>[^\]\n]+)\]\((?P<lurl>[^)\s]+)\)"
)
_IMAGE_LINE_RE = re.compile(r"^\s*!\[[^\]]*\]\((?P<url>[^)\s]+)\)\s*$")
_HEADING_MD_RE = re.compile(r"^(#{1,6})\s+(.*)$")
_TASK_MD_RE = re.compile(r"^\s*[-*]\s+\[(?P<done>[ xX])\]\s+(?P<text>.*)$")
_BULLET_MD_RE = re.compile(r"^\s*[-*]\s+(.*)$")
_ORDERED_MD_RE = re.compile(r"^\s*\d+[.)]\s+(.*)$")
_QUOTE_MD_RE = re.compile(r"^>\s?(.*)$")
_RULE_MD_RE = re.compile(r"^\s*(-{3,}|\*{3,})\s*$")
_FENCE_MD_RE = re.compile(r"^```(\w*)\s*$")
_TABLE_LINE_RE = re.compile(r"^\s*\|(?P<cells>.*)\|\s*$")
_TABLE_SEP_CELL_RE = re.compile(r"^\s*:?-{2,}:?\s*$")


def _table_cells(line: str) -> list:
    m = _TABLE_LINE_RE.match(line)
    return [c.strip() for c in m.group("cells").split("|")] if m else []


def _table_to_adf(rows: list) -> dict:
    """Markdown table lines → ADF table. Row 2 of `| --- | :-- |` cells is
    the header separator (alignment is dropped — ADF cells don't carry it)."""
    parsed = [_table_cells(r) for r in rows]
    has_header = (
        len(parsed) >= 2
        and parsed[1]
        and all(_TABLE_SEP_CELL_RE.match(c) for c in parsed[1])
    )

    def _row(cells, tag):
        return {
            "type": "tableRow",
            "content": [
                {
                    "type": tag,
                    "attrs": {},
                    "content": [
                        {"type": "paragraph", "content": _inline_adf_nodes(c)}
                    ],
                }
                for c in cells
            ],
        }

    adf_rows = []
    if has_header:
        adf_rows.append(_row(parsed[0], "tableHeader"))
        body = parsed[2:]
    else:
        body = parsed
    adf_rows.extend(_row(cells, "tableCell") for cells in body if cells)
    return {
        "type": "table",
        "attrs": {"isNumberColumnEnabled": False, "layout": "default"},
        "content": adf_rows,
    }


def _inline_adf_nodes(text: str) -> list:
    """Markdown inline spans (bold / italic / inline code / links) → ADF
    text nodes with marks; everything else stays literal text."""
    nodes: list = []
    pos = 0
    for m in _INLINE_MD_RE.finditer(text):
        if m.start() > pos:
            nodes.append({"type": "text", "text": text[pos:m.start()]})
        if m.group("bold") is not None:
            nodes.append({"type": "text", "text": m.group("bold"),
                          "marks": [{"type": "strong"}]})
        elif m.group("em") is not None:
            nodes.append({"type": "text", "text": m.group("em"),
                          "marks": [{"type": "em"}]})
        elif m.group("code") is not None:
            nodes.append({"type": "text", "text": m.group("code"),
                          "marks": [{"type": "code"}]})
        else:
            nodes.append({"type": "text", "text": m.group("ltext"),
                          "marks": [{"type": "link",
                                     "attrs": {"href": m.group("lurl")}}]})
        pos = m.end()
    if pos < len(text):
        nodes.append({"type": "text", "text": text[pos:]})
    return nodes


def _md_paragraph(lines: list) -> dict:
    nodes: list = []
    for i, line in enumerate(lines):
        if i:
            nodes.append({"type": "hardBreak"})
        nodes.extend(_inline_adf_nodes(line))
    return {"type": "paragraph", "content": nodes}


def _text_to_adf(text) -> dict:
    """Markdown → ADF (Jira Cloud's only write format). Covers what the
    app's editor toolbar produces — paragraphs with line breaks, headings,
    bullet/numbered lists (a nested one flattens to one level), task lists
    (`- [ ]` / `- [x]` lines → a taskList of TODO / DONE items), quotes,
    fenced code blocks, rules, tables (`| a | b |` lines; a second row of
    `| --- |` cells makes the first a header row, its alignment dropped),
    bold/italic/inline code/links — plus standalone image lines, which
    become EXTERNAL media (e.g. the authenticated issue-attachment URLs
    upload_attachment returns). Unknown constructs survive as literal text;
    no text is dropped."""
    lines = str(text or "").splitlines()
    content: list = []
    para: list = []
    items: list = []
    list_kind = None  # "bulletList" | "orderedList"
    tasks: list = []  # pending (done, inline_nodes) task items
    table_rows: list = []  # pending markdown table lines
    quote: list = []
    code: list | None = None
    code_lang = ""

    def _code_block():
        node = {
            "type": "codeBlock",
            "content": (
                [{"type": "text", "text": "\n".join(code)}] if code else []
            ),
        }
        if code_lang:
            node["attrs"] = {"language": code_lang}
        return node

    def flush_para():
        nonlocal para
        if para:
            content.append(_md_paragraph(para))
            para = []

    def flush_list():
        nonlocal items, list_kind
        if items:
            content.append({
                "type": list_kind,
                "content": [
                    {"type": "listItem", "content": [p]} for p in items
                ],
            })
            items = []
        list_kind = None

    def flush_quote():
        nonlocal quote
        if quote:
            content.append(
                {"type": "blockquote", "content": [_md_paragraph(quote)]}
            )
            quote = []

    def flush_tasks():
        nonlocal tasks
        if tasks:
            content.append({
                "type": "taskList",
                "attrs": {"localId": uuid.uuid4().hex},
                "content": [
                    {
                        "type": "taskItem",
                        "attrs": {
                            "localId": uuid.uuid4().hex,
                            "state": "DONE" if done else "TODO",
                        },
                        "content": nodes,
                    }
                    for done, nodes in tasks
                ],
            })
            tasks = []

    def flush_table():
        nonlocal table_rows
        if table_rows:
            content.append(_table_to_adf(table_rows))
            table_rows = []

    def flush_all():
        flush_para()
        flush_list()
        flush_quote()
        flush_tasks()
        flush_table()

    for line in lines:
        if code is not None:
            if _FENCE_MD_RE.match(line):
                content.append(_code_block())
                code = None
            else:
                code.append(line)
            continue

        fence = _FENCE_MD_RE.match(line)
        if fence:
            flush_all()
            code = []
            code_lang = fence.group(1) or ""
            continue

        if not line.strip():
            flush_all()
            continue

        img = _IMAGE_LINE_RE.match(line)
        if img:
            flush_all()
            content.append({
                "type": "mediaSingle",
                "content": [{
                    "type": "media",
                    "attrs": {"type": "external", "url": img.group("url")},
                }],
            })
            continue

        if _RULE_MD_RE.match(line):
            flush_all()
            content.append({"type": "rule"})
            continue

        m = _HEADING_MD_RE.match(line)
        if m:
            flush_all()
            content.append({
                "type": "heading",
                "attrs": {"level": len(m.group(1))},
                "content": _inline_adf_nodes(m.group(2)),
            })
            continue

        m = _TABLE_LINE_RE.match(line)
        if m:
            flush_para()
            flush_list()
            flush_quote()
            flush_tasks()
            table_rows.append(line)
            continue

        m = _TASK_MD_RE.match(line)  # before bullets — `- [ ]` matches both
        if m:
            flush_para()
            flush_list()
            flush_quote()
            flush_table()
            tasks.append((
                m.group("done").lower() == "x",
                _inline_adf_nodes(m.group("text")),
            ))
            continue

        m = _BULLET_MD_RE.match(line)
        if m:
            flush_para()
            flush_quote()
            flush_tasks()
            flush_table()
            if list_kind != "bulletList":
                flush_list()
                list_kind = "bulletList"
            items.append(_md_paragraph([m.group(1)]))
            continue

        m = _ORDERED_MD_RE.match(line)
        if m:
            flush_para()
            flush_quote()
            flush_tasks()
            flush_table()
            if list_kind != "orderedList":
                flush_list()
                list_kind = "orderedList"
            items.append(_md_paragraph([m.group(1)]))
            continue

        m = _QUOTE_MD_RE.match(line)
        if m:
            flush_para()
            flush_list()
            flush_tasks()
            flush_table()
            quote.append(m.group(1))
            continue

        flush_list()
        flush_quote()
        flush_tasks()
        flush_table()
        para.append(line)

    if code is not None:  # unterminated fence — keep its body
        content.append(_code_block())
    flush_all()

    if not content:
        content = [{"type": "paragraph", "content": []}]
    return {"type": "doc", "version": 1, "content": content}


TRANSITION_FAILED = "The move to '{state}' failed: {reason}"
"""create_item's warning when the initial state's transition raised after the
issue was created (its HTTP error's detail, or the exception)."""

_WARNINGS_BETWEEN = "; "
"""Between create_item's warnings in its message ("Created … — <warning>;
<warning>"), which work_item_add splits on."""
_WITHIN_A_WARNING = " / "
"""What stands for "; " inside one warning: between the messages of a
transition's error, which _http_error_detail joins with "; "."""


def _one_warning(text) -> str:
    """`text` as one of create_item's warnings: its "; " (as between the
    messages _http_error_detail joins) made " / ", so it is not read as the
    end of the warning."""
    return str(text).replace(_WARNINGS_BETWEEN, _WITHIN_A_WARNING)


def _http_error_detail(e: requests.HTTPError) -> str:
    """Jira packs useful validation errors into the response body — surface
    them instead of the bare '400 Client Error' string."""
    try:
        data = e.response.json()
        msgs = list(data.get("errorMessages") or [])
        msgs += [f"{k}: {v}" for k, v in (data.get("errors") or {}).items()]
        if msgs:
            return "; ".join(msgs)
    except Exception:
        pass
    return str(e)


@register_provider
class JiraProvider(TrackerProvider):
    """One customer's Jira Cloud connection (read-first v1)."""

    provider_key = "jira"
    display_name = "Jira"

    _TYPE_HIERARCHY = ("Epic", "Story", "Sub-task")

    REQUEST_TIMEOUT = 30.0
    """How long one REST call (_request) waits, in seconds, unless `timeout` says less."""

    def __init__(self, email: str, api_token: str, site: str, log,
                 project_key: str | None = None):
        self.email = email
        self.api_token = api_token
        self.site = _normalise_site(site)
        self.log = log
        # Seconds each REST call waits: this provider's own, so Test connection
        # (src/api/routes_tracker.py) can set its TEST_SECONDS without touching others.
        self.timeout = self.REQUEST_TIMEOUT
        self.configured_project = (project_key or "").strip() or None
        self.project_key: str | None = None
        self.available_projects: list = []
        self.customer_name = ""
        # Project issue types (for create) and status names (for the board
        # column / state dropdowns) — each fetched once, per provider.
        self._issue_types_cache: list | None = None
        self._statuses_cache: list | None = None
        # Each status's category key ("new", "indeterminate", "done"), from
        # the same call as the names and cached beside them: done_statuses.
        self._status_categories: dict | None = None

    # ── identity / classification ─────────────────────────────────────────
    @classmethod
    def type_hierarchy(cls) -> tuple:
        return cls._TYPE_HIERARCHY

    @classmethod
    def preferred_type(cls) -> str:
        # Sub-task is the leaf, but Story is the level people actually work at.
        return "Story"

    @classmethod
    def capabilities(cls) -> TrackerCapabilities:
        # Attachments are per-issue in Jira (no project-level store), so
        # image upload is only offered where the item already exists.
        return TrackerCapabilities(
            board_columns=True, hierarchy=True, comments=True,
            attachments=True, attachments_require_item=True,
            distinct_board_column=False,  # status IS the board column
        )

    @classmethod
    def from_customer_row(cls, row, log):
        pat = str(row.get("pat_token") or "").strip()
        site = str(row.get("org_url") or "").strip()
        if not pat or not site or ":" not in pat:
            if pat and ":" not in pat:
                log.error(
                    f"Jira credentials for '{row.get('customer_name')}' must be "
                    "'email:api-token' in the PAT field — skipping"
                )
            return None
        email, token = pat.split(":", 1)
        provider = cls(
            email.strip(), token.strip(), site, log,
            project_key=row.get("tracker_project"),
        )
        provider.customer_name = str(row.get("customer_name") or "")
        return provider

    # ── HTTP plumbing (kept small so tests can monkeypatch _request) ──────
    def _request(self, method: str, path: str, **kwargs):
        """One Jira REST call; returns parsed JSON or raises for HTTP errors."""
        self._check_site()
        resp = requests.request(
            method,
            f"{self.site}{path}",
            auth=(self.email, self.api_token),
            headers={"Accept": "application/json"},
            timeout=self.timeout,
            **kwargs,
        )
        resp.raise_for_status()
        return resp.json() if resp.text else {}

    def _check_site(self):
        if not _CLOUD_SITE.fullmatch(self.site):
            raise Exception(f"'{self.site}' is not a Jira Cloud site — use "
                            "https://<name>.atlassian.net")

    # ── connection ────────────────────────────────────────────────────────
    def connect(self):
        try:
            projects = self._request(
                "GET", "/rest/api/3/project/search?maxResults=100"
            ).get("values", [])
            if not projects:
                raise Exception("No projects visible to this Jira account.")
            self.available_projects = [p["key"] for p in projects]
            if (
                self.configured_project
                and self.configured_project in self.available_projects
            ):
                self.project_key = self.configured_project
            else:
                if self.configured_project:
                    self.log.warning(
                        f"Configured Jira project '{self.configured_project}' not "
                        f"found on {self.site}; using '{self.available_projects[0]}'"
                    )
                self.project_key = self.available_projects[0]
        except requests.HTTPError as e:
            code = e.response.status_code if e.response is not None else "?"
            if code in (401, 403):
                raise Exception(
                    "Jira authentication failed — check the email:api-token "
                    "value and that the token is still valid."
                )
            raise Exception(f"Failed to connect to Jira: {e}")

    # ── data ──────────────────────────────────────────────────────────────
    def _search_issues(self, jql: str) -> list:
        """All issues for a JQL query. Isolated for testability.

        Uses /search/jql with cursor pagination — the legacy offset-based
        /rest/api/3/search returns 410 Gone on current Jira Cloud sites."""
        issues, token = [], None
        while True:
            path = (
                "/rest/api/3/search/jql"
                f"?jql={requests.utils.quote(jql)}"
                f"&fields={_SEARCH_FIELDS}&maxResults=100"
            )
            if token:
                path += f"&nextPageToken={requests.utils.quote(str(token))}"
            page = self._request("GET", path)
            issues.extend(page.get("issues", []))
            token = page.get("nextPageToken")
            if not token:
                return issues

    def fetch_work_items(self, min_id=None, min_changed_date=None):
        """This customer's issues as the canonical work-item DataFrame.

        Incremental refresh uses the changed-date filter only — Jira ids don't
        grow per-project the way ADO's do, so `min_id` is ignored.

        A failed fetch (an HTTP error, an expired token) raises: an empty
        frame would look like a project without issues. TrackerManager logs
        it and reports the customer as failed; the other customers' items
        still load."""
        jql = f'project = "{self.project_key}"'
        if min_changed_date:
            stamp = str(min_changed_date)[:16].replace("T", " ")
            jql += f' AND updated >= "{stamp}"'
        jql += " ORDER BY updated DESC"

        issues = self._search_issues(jql)

        rows = []
        for issue in issues:
            f = issue.get("fields") or {}
            status = f.get("status") or {}
            parent = f.get("parent") or {}
            rows.append({
                "customer_name": self.customer_name,
                "type": _type_from_issuetype(f.get("issuetype")),
                "id": int(issue["id"]),
                "title": f"{issue.get('key', '')} {f.get('summary') or ''}".strip(),
                "state": str(status.get("name") or ""),
                "parent_id": int(parent["id"]) if parent.get("id") else None,
                "board_column": str(status.get("name") or ""),
                "board_column_done": int(
                    (status.get("statusCategory") or {}).get("key") == "done"
                ),
                "assigned_to": str(
                    (f.get("assignee") or {}).get("displayName") or ""
                ),
                "changed_date": str(f.get("updated") or ""),
                "priority": _PRIORITY_MAP.get(
                    str((f.get("priority") or {}).get("name") or "").lower()
                ),
                "description": _adf_text(f.get("description")),
            })
        if not rows:
            return pd.DataFrame(columns=WORK_ITEM_COLUMNS)
        return pd.DataFrame(rows, columns=WORK_ITEM_COLUMNS)

    def get_work_item_description(self, work_item_id):
        try:
            issue = self._request(
                "GET", f"/rest/api/3/issue/{int(work_item_id)}?fields="
                       "description,status,assignee,priority",
            )
            f = issue.get("fields") or {}
            live = {
                "state": str((f.get("status") or {}).get("name") or ""),
                "assigned_to": str(
                    (f.get("assignee") or {}).get("displayName") or ""
                ),
                "priority": _PRIORITY_MAP.get(
                    str((f.get("priority") or {}).get("name") or "").lower()
                ),
            }
            return (True, _adf_text(f.get("description"), limit=100_000),
                    "markdown", live)
        except Exception as e:
            self.log.error(f"Jira description fetch failed for {work_item_id}: {e}")
            return (False, f"Error fetching description: {e}", "markdown", {})

    def get_work_item_url(self, work_item_id):
        # The browse URL wants the human key; resolve it from the numeric id.
        try:
            issue = self._request(
                "GET", f"/rest/api/3/issue/{int(work_item_id)}?fields=summary"
            )
            return f"{self.site}/browse/{issue.get('key')}"
        except Exception:
            return None

    def get_board_columns_via_team_autodetect(self, board_type: str = None):
        """Board columns for this project — its statuses, mirroring the
        status-as-column mapping in fetch_work_items. (Azure-era method name;
        the handler layer calls it for the update dialog's column dropdown.)"""
        if self._statuses_cache:
            return (True, list(self._statuses_cache))
        try:
            data = self._request(
                "GET", f"/rest/api/3/project/{self.project_key}/statuses"
            )
            # Workflow order: To Do–ish → In Progress–ish → Done–ish (the
            # raw per-issue-type listing put Done first). Stable within a
            # category by first appearance.
            category_order = {"new": 0, "indeterminate": 1, "done": 2}
            seen: dict = {}
            categories: dict = {}
            for itype in data if isinstance(data, list) else []:
                for st in itype.get("statuses") or []:
                    nm = st.get("name")
                    if not nm or nm.lower() in seen:
                        continue
                    cat = (st.get("statusCategory") or {}).get("key")
                    seen[nm.lower()] = (
                        category_order.get(cat, 1), len(seen), nm
                    )
                    categories[nm] = cat
            if seen:
                names = [nm for _, _, nm in sorted(seen.values())]
                self._status_categories = categories
                self._statuses_cache = names
                return (True, list(names))
            return (False, "No statuses found for the project")
        except Exception as e:
            self.log.error(f"Jira status fetch failed for {self.project_key}: {e}")
            return (False, f"Error: {e}")

    def state_options(self) -> list:
        """Jira state == status == board column; the State dropdown should
        offer the project's statuses, not Azure's New/Active/... names."""
        ok, cols = self.get_board_columns_via_team_autodetect()
        return list(cols) if ok else super().state_options()

    def done_statuses(self, project=None):
        """The project's statuses in Jira's Done category (statusCategory
        "done": a "Won't Do" counts, a "Closed" in another category does
        not), as fetch_work_items sets board_column_done. From the statuses
        call the board columns make, its categories cached beside the names:
        no second call once the columns are read. Its names as Jira writes
        them, compared case aside (`project` aside: one project per
        customer). None when the statuses can't be read."""
        ok, _names = self.get_board_columns_via_team_autodetect()
        if not ok or self._status_categories is None:
            return None
        return frozenset(nm for nm, cat in self._status_categories.items() if cat == "done")

    # ── comments ──────────────────────────────────────────────────────────
    def get_work_item_comments(self, work_item_id):
        try:
            raw = self._request(
                "GET", f"/rest/api/3/issue/{int(work_item_id)}/comment"
            ).get("comments", [])
            comments = [
                {
                    "author": str((c.get("author") or {}).get("displayName") or ""),
                    "date": str(c.get("created") or ""),
                    "text": _adf_text(c.get("body")),
                }
                for c in raw
            ]
            comments.sort(key=lambda c: c["date"], reverse=True)
            return (True, comments)
        except Exception as e:
            self.log.error(f"Jira comments fetch failed for {work_item_id}: {e}")
            return (False, f"Error fetching comments: {e}")

    def add_comment_to_work_item(self, work_item_id, comment_text):
        try:
            self._request(
                "POST", f"/rest/api/3/issue/{int(work_item_id)}/comment",
                json={"body": _text_to_adf(comment_text)},
            )
            return (True, "Comment added")
        except Exception as e:
            self.log.error(f"Jira comment post failed for {work_item_id}: {e}")
            return (False, f"Error adding comment: {e}")

    # ── write plumbing ────────────────────────────────────────────────────
    def _issue_types(self) -> list:
        if self._issue_types_cache is None:
            data = self._request("GET", f"/rest/api/3/project/{self.project_key}")
            self._issue_types_cache = data.get("issueTypes") or []
        return self._issue_types_cache

    def _issue_type_for_level(self, type_key) -> dict:
        """The project's real issue type for one of our hierarchy levels —
        exact name match wins (Story over Task/Bug at the same level)."""
        wanted = str(type_key or "Story")
        candidates = [
            t for t in self._issue_types() if _type_from_issuetype(t) == wanted
        ]
        if not candidates:
            raise Exception(
                f"Project {self.project_key} has no issue type at the "
                f"'{wanted}' level"
            )
        exact = next(
            (t for t in candidates
             if str(t.get("name") or "").lower() == wanted.lower()),
            None,
        )
        return exact or candidates[0]

    def list_members(self):
        """Display names of people assignable in this project (apps and
        system accounts are filtered out)."""
        try:
            users = self._request(
                "GET",
                "/rest/api/3/user/assignable/search"
                f"?project={requests.utils.quote(self.project_key or '')}"
                "&maxResults=200",
            )
            names = sorted({
                str(u.get("displayName"))
                for u in (users if isinstance(users, list) else [])
                if u.get("displayName")
                and u.get("accountType", "atlassian") == "atlassian"
            })
            return (True, names)
        except Exception as e:
            self.log.error(f"Jira member listing failed: {e}")
            return (False, f"Error listing members: {e}")

    def _resolve_account_id(self, name: str):
        """accountId of the assignable user best matching a name/email, or
        None — Jira Cloud only accepts accountIds, never display names."""
        try:
            users = self._request(
                "GET",
                "/rest/api/3/user/assignable/search"
                f"?project={requests.utils.quote(self.project_key or '')}"
                f"&query={requests.utils.quote(str(name))}",
            )
            if isinstance(users, list) and users:
                return users[0].get("accountId")
        except Exception as e:
            self.log.warning(f"Jira assignee lookup failed for '{name}': {e}")
        return None

    def _transition_to(self, issue_id: int, status_name: str) -> tuple:
        """Move an issue to the named status via a workflow transition."""
        target = str(status_name or "").strip()
        cur = self._request("GET", f"/rest/api/3/issue/{issue_id}?fields=status")
        cur_name = str(
            ((cur.get("fields") or {}).get("status") or {}).get("name") or ""
        )
        if cur_name.lower() == target.lower():
            return (True, f"Already in '{cur_name}'")
        transitions = self._request(
            "GET", f"/rest/api/3/issue/{issue_id}/transitions"
        ).get("transitions") or []
        match = next(
            (t for t in transitions
             if str((t.get("to") or {}).get("name") or "").lower()
             == target.lower()),
            None,
        )
        if not match:
            allowed = ", ".join(sorted(
                {str((t.get("to") or {}).get("name") or "") for t in transitions}
            ))
            return (False,
                    f"The workflow allows no move from '{cur_name}' to "
                    f"'{target}'" + (f" (allowed: {allowed})" if allowed else ""))
        self._request(
            "POST", f"/rest/api/3/issue/{issue_id}/transitions",
            json={"transition": {"id": match["id"]}},
        )
        return (True, f"Moved to '{target}'")

    def _translate_fields(self, azure_fields: dict, clear: bool = False) -> tuple:
        """(jira_fields, warnings) from the handler layer's Azure-era field
        names. System.State is NOT handled here — a status change is a
        workflow transition, not a field write.

        None, or a key left out, sends nothing. With `clear` (an update), ""
        clears the description and the assignee: each is sent as null, which
        Jira's edit takes for an empty field. Without it (a create, whose
        form sends "" for "no assignee") "" sends nothing, as before."""
        out: dict = {}
        warnings: list = []
        src = azure_fields or {}
        desc = src.get("System.Description")
        if desc:
            out["description"] = _text_to_adf(desc)
        elif clear and desc == "":
            out["description"] = None
        pr = src.get("Microsoft.VSTS.Common.Priority")
        if pr:
            try:
                name = _PRIORITY_NAMES.get(int(pr))
            except (TypeError, ValueError):
                name = None
            if name:
                out["priority"] = {"name": name}
        assignee = src.get("System.AssignedTo")
        if assignee:
            account_id = self._resolve_account_id(str(assignee))
            if account_id:
                out["assignee"] = {"accountId": account_id}
            else:
                warnings.append(f"no Jira user found for '{assignee}'")
        elif clear and assignee == "":
            out["assignee"] = None  # unassigned
        tags = src.get("System.Tags")
        if tags:
            labels = [  # Jira labels can't contain spaces
                t.strip().replace(" ", "-")
                for t in re.split(r"[;,]", str(tags)) if t.strip()
            ]
            if labels:
                out["labels"] = labels
        return out, warnings

    # ── writes ────────────────────────────────────────────────────────────
    def create_item(self, type_key, title, description=None,
                    additional_fields=None, markdown=False, parent=None,
                    project=None):
        """Create an issue at the given hierarchy level. `markdown` is
        accepted for signature parity — the text is markdown either way,
        written as ADF by _text_to_adf (what it writes and what it can't:
        the module header).
        The success message keeps the Azure-era 'ID <n>' shape the handler
        layer regexes for the initial board-column move."""
        try:
            itype = self._issue_type_for_level(type_key)
            fields = {
                "project": {"key": self.project_key},
                "issuetype": {"id": str(itype["id"])},
                "summary": str(title or "").strip(),
            }
            if description:
                fields["description"] = _text_to_adf(description)
            if parent:
                fields["parent"] = {"id": str(int(parent))}
            extra, warnings = self._translate_fields(additional_fields)
            fields.update(extra)

            try:
                resp = self._request(
                    "POST", "/rest/api/3/issue", json={"fields": fields}
                )
            except requests.HTTPError as e:
                # Team-managed projects often keep optional fields (priority,
                # labels) off the create screen — retry once without exactly
                # the fields Jira itself rejected.
                resp = None
                if e.response is not None and e.response.status_code == 400:
                    bad = list((e.response.json().get("errors") or {}))
                    removable = [
                        b for b in bad
                        if b in fields
                        and b not in ("project", "issuetype", "summary", "parent")
                    ]
                    if removable:
                        for b in removable:
                            fields.pop(b)
                        warnings.append(
                            "not on the create screen, skipped: "
                            + ", ".join(removable)
                        )
                        resp = self._request(
                            "POST", "/rest/api/3/issue", json={"fields": fields}
                        )
                if resp is None:
                    raise

            new_id, key = resp.get("id"), resp.get("key")
            # A requested initial state is a post-create transition in Jira.
            # The issue exists by now: a transition that fails, refused or
            # raising, is a warning, never a failed create (a retry would
            # make a duplicate; spec next-ui-build-8 D6).
            state = (additional_fields or {}).get("System.State")
            if state:
                try:
                    ok, msg = self._transition_to(int(new_id), str(state))
                except requests.HTTPError as e:
                    ok, msg = False, TRANSITION_FAILED.format(
                        state=state, reason=_http_error_detail(e))
                except Exception as e:
                    ok, msg = False, TRANSITION_FAILED.format(state=state, reason=e)
                if not ok:
                    warnings.append(_one_warning(msg))
            msg = f"Created {type_key} with ID {new_id} ({key})"
            if warnings:
                msg += " — " + _WARNINGS_BETWEEN.join(warnings)
            self.log.info(msg)
            return (True, msg)
        except requests.HTTPError as e:
            detail = _http_error_detail(e)
            self.log.error(f"Jira create failed: {detail}")
            return (False, f"Jira create failed: {detail}")
        except Exception as e:
            self.log.error(f"Jira create failed: {e}")
            return (False, f"Jira create failed: {e}")

    # Named wrappers for the Azure-era manager surface. Feature maps to
    # Story — Jira's hierarchy has no middle Feature level.
    def create_user_story(self, title, description=None, additional_fields=None,
                          markdown=False, parent=None):
        return self.create_item(
            "Story", title, description, additional_fields, markdown, parent
        )

    def create_feature(self, title, description=None, additional_fields=None,
                       markdown=False, parent=None):
        return self.create_item(
            "Story", title, description, additional_fields, markdown, parent
        )

    def create_epic(self, title, description=None, additional_fields=None,
                    markdown=False):
        return self.create_item("Epic", title, description, additional_fields,
                                markdown)

    def get_workitem_level(self, *a, **kw):
        # Azure-era WIQL helper with no provider-neutral callers — the app
        # reads levels from the cached work-item frame instead.
        return (False, "Not supported for Jira")

    def update_work_item_fields(self, work_item_id, fields, markdown=False):
        """Update an issue from Azure-era field names. Field writes that
        succeed stay written even when a requested state transition is
        forbidden — that comes back as a warning in the message. None, or a
        key left out, leaves a field; "" clears the description and the
        assignee (_translate_fields)."""
        try:
            issue_id = int(work_item_id)
            payload, warnings = self._translate_fields(fields, clear=True)
            if payload:
                self._request(
                    "PUT", f"/rest/api/3/issue/{issue_id}",
                    json={"fields": payload},
                )
            state = (fields or {}).get("System.State")
            if state:
                ok, msg = self._transition_to(issue_id, str(state))
                if not ok:
                    warnings.append(msg)
            if not payload and not state:
                return (True, f"No changes needed for work item {work_item_id}")
            msg = f"Updated work item {work_item_id}"
            if warnings:
                msg += " — " + "; ".join(warnings)
            self.log.info(msg)
            return (True, msg)
        except requests.HTTPError as e:
            detail = _http_error_detail(e)
            self.log.error(f"Jira update failed for {work_item_id}: {detail}")
            return (False, f"Jira update failed: {detail}")
        except Exception as e:
            self.log.error(f"Jira update failed for {work_item_id}: {e}")
            return (False, f"Jira update failed: {e}")

    def set_board_column(self, work_item_id, column_name):
        """Board moves are workflow transitions (column = status)."""
        try:
            return self._transition_to(int(work_item_id), column_name)
        except Exception as e:
            self.log.error(f"Jira transition failed for {work_item_id}: {e}")
            return (False, f"Error moving issue: {e}")

    # ── attachments (per-issue) ───────────────────────────────────────────
    def upload_attachment(self, file_name, content, work_item_id=None, project=None):
        """Attach bytes to a specific issue and return the authenticated
        content URL — embedded as external media on save, proxied by the
        app's /devops_attachment endpoint for the preview."""
        if not work_item_id:
            self.log.warning(
                "Jira attachments are per-issue — no work item given, skipped"
            )
            return None
        try:
            self._check_site()
            resp = requests.post(
                f"{self.site}/rest/api/3/issue/{int(work_item_id)}/attachments",
                auth=(self.email, self.api_token),
                headers={
                    "X-Atlassian-Token": "no-check",
                    "Accept": "application/json",
                },
                files={"file": (file_name, content)},
                timeout=30,
            )
            resp.raise_for_status()
            data = resp.json()
            if isinstance(data, list) and data:
                return data[0].get("content")
        except Exception as e:
            self.log.error(
                f"Jira attachment upload failed for {work_item_id}: {e}"
            )
        return None

    def owns_attachment_url(self, url) -> bool:
        return bool(_CLOUD_SITE.fullmatch(self.site)) and self.owned_url(
            url, self.site, prefix="/rest/api/3/attachment/")

    def fetch_attachment(self, url):
        """The attachment's bytes. Jira answers with a redirect to its media
        store: followed only to Atlassian's own hosts, over https, and
        without the credentials."""
        if not self.owns_attachment_url(url):
            return None
        try:
            resp = requests.get(url, auth=(self.email, self.api_token), timeout=20,
                                allow_redirects=False)
            for _ in range(3):
                if not resp.is_redirect:
                    break
                target = requests.compat.urljoin(resp.url, resp.headers["Location"])
                host = (requests.utils.urlparse(target).hostname or "").lower()
                if (requests.utils.urlparse(target).scheme != "https"
                        or not host.endswith(_ATLASSIAN_HOSTS)):
                    self.log.warning(f"Jira attachment redirect refused: {host}")
                    return None
                resp = requests.get(target, timeout=20, allow_redirects=False)
            resp.raise_for_status()
            return (resp.content, resp.headers.get("Content-Type"))
        except Exception as e:
            self.log.error(f"Jira attachment fetch failed: {e}")
            return None
