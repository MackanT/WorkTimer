from azure.devops.connection import Connection
from msrest.authentication import BasicAuthentication
from azure.devops.v7_1.work_item_tracking.models import CommentCreate
from azure.devops.v7_1.work.models import TeamContext
from azure.devops.exceptions import AzureDevOpsServiceError
import pandas as pd
import io
import re
import requests
import base64
import json
from urllib.parse import quote

from .trackers.process import AGILE, from_azure

CLEARABLE_FIELDS = frozenset({"System.AssignedTo", "System.Description"})
"""The fields an update clears when it gets "" (spec next-ui-build-7, D6 c):
unassigned, an empty description. None, or a key left out, leaves a field."""


def _branch_artifact_url(project_id, repo_id, branch_name) -> str:
    """The vstfs artifact URL that links a git branch to a work item (what
    Azure DevOps' own "create branch" button writes): the whole
    '{project}/{repo}/GB{branch}' id percent-encoded, slashes included."""
    return "vstfs:///Git/Ref/" + quote(
        f"{project_id}/{repo_id}/GB{branch_name}", safe=""
    )


def _clean_project(val):
    """Normalise a stored tracker_project value to a non-empty str, or None.
    Guards against pandas NaN and the string sentinels used elsewhere."""
    if val is None:
        return None
    try:
        if pd.isna(val):
            return None
    except (TypeError, ValueError):
        pass
    s = str(val).strip()
    return s if s and s.lower() not in ("none", "null", "nan") else None


def _choose_project(configured, available):
    """Pick which project a client uses: the configured one if it exists in the
    org, else the first available (today's default), else None."""
    configured = _clean_project(configured)
    if configured and configured in available:
        return configured
    return available[0] if available else None


class TrackerManager:
    """Provider-neutral multiplexer: one TrackerProvider per customer.

    Which provider a customer gets is resolved from the customers table's
    `integration_type` column via the tracker registry (default: Azure DevOps).
    Kept under its historical name — the app-facing API is unchanged.
    """

    def __init__(self, df, log):
        # Imported here, not at module top: provider modules import this module
        # (the Azure provider subclasses AzureDevOpsClient below), so a top-level
        # import would be circular.
        from .trackers.registry import create_provider_for_row

        self.clients = {}
        self.log = log
        for _, row in df.iterrows():
            client = create_provider_for_row(row, self.log)
            if client is None:
                continue  # missing credentials or unknown provider (logged)
            try:
                client.connect()
                self.clients[row["customer_name"]] = client
                self.log.info(
                    f"Connected to {client.provider_key} tracker for customer "
                    f"{row['customer_name']}"
                )
            except Exception as e:
                self.log.error(
                    f"Tracker connection failed for {row['customer_name']}:\n{e}"
                )

    def _get_client(self, customer_name):
        """
        Get DevOps client for customer, logging warning if not found.

        Returns:
            AzureDevOpsClient or None
        """
        client = self.clients.get(customer_name)
        if not client:
            self.log.warning(f"No tracker connection for {customer_name}")
        return client

    def get_available_projects(self):
        """{customer_name: [project names in their org]} for connected clients."""
        return {
            name: list(client.available_projects)
            for name, client in self.clients.items()
        }

    def projects(self, customer_name) -> list:
        """The tracker projects a customer's connection covers, main first
        (several only for an Azure DevOps customer that links more)."""
        client = self.clients.get(customer_name)
        return list(getattr(client, "projects", None) or []) if client else []

    @staticmethod
    def _project(client, work_item_id=None, project=None):
        """`project`, else the work item's own, else None (the main one)."""
        if project:
            return project
        project_for = getattr(client, "project_for", None)
        return project_for(work_item_id) if (work_item_id and project_for) else None

    def list_repositories(self, customer_name, work_item_id=None, project=None):
        """Git repos for a customer's tracker (empty where unsupported) — in
        `project`, or the work item's project, else the main one."""
        client = self._get_client(customer_name)
        if not client:
            return []
        return client.list_repositories(project=self._project(client, work_item_id, project))

    def list_branches(self, customer_name, repo_id, work_item_id=None, project=None):
        """Branch names in one of a customer's repos ([] where unsupported)."""
        client = self._get_client(customer_name)
        if not client:
            return []
        return client.list_branches(
            repo_id, project=self._project(client, work_item_id, project))

    def create_branch(
        self, customer_name, repo_id, project_id, branch_name,
        source_branch, work_item_id=None,
    ):
        """Create a work-item-linked branch on a customer's tracker."""
        client = self._get_client(customer_name)
        if not client:
            return (False, f"No tracker connection for {customer_name}")
        return client.create_branch(
            repo_id, project_id, branch_name, source_branch, work_item_id
        )

    def upload_attachment(self, customer_name, file_name, content,
                          work_item_id=None, project=None):
        """Upload bytes as a tracker attachment for a customer; returns the
        attachment URL or None. `work_item_id` targets item-scoped stores
        (Jira) — and, for project-scoped ones, the item's project; `project`
        names it outright (a new item's)."""
        client = self._get_client(customer_name)
        if not client:
            return None
        return client.upload_attachment(file_name, content, work_item_id, project=project)

    def fetch_attachment(self, url):
        """Fetch an attachment's bytes via whichever connected provider owns the
        URL, for proxying images into the WorkTimer preview. Returns
        (content, content_type) or None. Providers only accept their own
        backend's attachment URLs (SSRF guard)."""
        for client in self.clients.values():
            if client.owns_attachment_url(url):
                return client.fetch_attachment(url)
        return None

    def list_members(self, customer_name):
        """People usable as assignees on a customer's tracker connection.
        (True, [display names]) or (False, msg)."""
        client = self._get_client(customer_name)
        if not client:
            return (False, f"No tracker connection for {customer_name}")
        return client.list_members()

    def save_comment(self, customer_name, comment, git_id):
        client = self._get_client(customer_name)
        if not client:
            return (False, f"No tracker connection for {customer_name}")
        return client.add_comment_to_work_item(git_id, comment)

    def get_workitem_level(self, customer_name, level=None, work_item_id=None):
        client = self._get_client(customer_name)
        if not client:
            return (False, f"No tracker connection for {customer_name}")
        return client.get_workitem_level(level, work_item_id)

    def get_description(self, customer_name, work_item_id):
        """Return the work item's description plus live scalar fields.

        Always returns a 4-tuple: (status, description_or_error, format, live_fields).
        """
        client = self._get_client(customer_name)
        if not client:
            return (False, f"No tracker connection for {customer_name}", "markdown", {})
        return client.get_work_item_description(work_item_id)

    def get_comments(self, customer_name, work_item_id):
        """Return a work item's comments. (True, [ {author,date,text}, ... ]) or (False, msg)."""
        client = self._get_client(customer_name)
        if not client:
            return (False, f"No tracker connection for {customer_name}")
        return client.get_work_item_comments(work_item_id)

    def get_work_item_url(self, customer_name, work_item_id):
        """Return the Azure DevOps web URL for a work item, or None."""
        client = self._get_client(customer_name)
        if not client:
            return None
        return client.get_work_item_url(work_item_id)

    def update_work_item_fields(
        self, customer_name, work_item_id, fields, markdown=False
    ):
        """Update multiple fields of a work item. Returns (True, msg) or (False, msg).

        In `fields`, None (or a key left out) leaves a field and "" clears the
        assignee or the description, on every tracker (CLEARABLE_FIELDS)."""
        client = self._get_client(customer_name)
        if not client:
            return (False, f"No tracker connection for {customer_name}")
        return client.update_work_item_fields(work_item_id, fields, markdown)

    def create_user_story(
        self,
        customer_name,
        title,
        description=None,
        additional_fields=None,
        markdown=False,
        parent=None,
    ):
        client = self._get_client(customer_name)
        if not client:
            return (False, f"No tracker connection for {customer_name}")
        return client.create_user_story(
            title, description, additional_fields, markdown, parent
        )

    def create_epic(
        self,
        customer_name,
        title,
        description=None,
        additional_fields=None,
        markdown=False,
    ):
        client = self._get_client(customer_name)
        if not client:
            return (False, f"No tracker connection for {customer_name}")
        return client.create_epic(title, description, additional_fields, markdown)

    def create_feature(
        self,
        customer_name,
        title,
        description=None,
        additional_fields=None,
        markdown=False,
        parent=None,
    ):
        client = self._get_client(customer_name)
        if not client:
            return (False, f"No tracker connection for {customer_name}")
        return client.create_feature(
            title, description, additional_fields, markdown, parent
        )

    def create_item(
        self,
        customer_name,
        type_key,
        title,
        description=None,
        additional_fields=None,
        markdown=False,
        parent=None,
        project=None,
    ):
        """Create a work item of `type_key` (a value from the provider's
        type_hierarchy()) — in `project`, one of the customer's tracker
        projects (None: the main one). Provider-neutral generic behind the
        named wrappers."""
        client = self._get_client(customer_name)
        if not client:
            return (False, f"No tracker connection for {customer_name}")
        return client.create_item(
            type_key, title, description, additional_fields, markdown, parent,
            project=project,
        )

    def get_epics_feature_df(self, max_ids: dict = None, changed_dates: dict = None):
        """All customers' work items in the canonical WORK_ITEM_COLUMNS shape,
        and the customers whose fetch failed.

        Field mapping lives in each provider's fetch_work_items() — this just
        concatenates per-customer frames. A provider raises when its fetch
        fails (an empty frame means the customer has no items).

        Args:
            max_ids: Dict of {customer_name: max_id} for incremental refresh (new items)
            changed_dates: Dict of {customer_name: iso_datetime_str} for catching edits

        Returns:
            (True, df, failed): every other customer's items, and the set of
            customer names whose fetch failed — none of their items is in df.
        """
        frames, failed = [], set()
        for customer_name, client in self.clients.items():
            # One provider's failure must never abort the whole preload — that
            # would blank every customer's board, not just the broken one.
            try:
                df = client.fetch_work_items(
                    min_id=max_ids.get(customer_name) if max_ids else None,
                    min_changed_date=(
                        changed_dates.get(customer_name) if changed_dates else None
                    ),
                )
            except Exception as e:
                self.log.error(f"Work-item fetch failed for {customer_name}: {e}")
                failed.add(customer_name)
                continue
            if df is not None and not df.empty:
                frames.append(df)

        df = pd.concat(frames, ignore_index=True) if frames else pd.DataFrame([])
        return (True, df, failed)

    def set_board_column(
        self, customer_name: str, work_item_id: int, column_name: str
    ) -> tuple:
        """Move a work item to a board column."""
        client = self._get_client(customer_name)
        if not client:
            return (False, f"No tracker connection for {customer_name}")
        return client.set_board_column(work_item_id, column_name)

    def move_to_column(
        self, customer_name: str, work_item_id: int, column_name: str
    ) -> tuple:
        """Move a work item to a board column, as set_board_column, and tell
        the state the move gave it: (status, msg, state or None) — None when
        refused or not told (TrackerProvider.move_to_column)."""
        client = self._get_client(customer_name)
        if not client:
            return (False, f"No tracker connection for {customer_name}", None)
        return client.move_to_column(work_item_id, column_name)


class AzureDevOpsClient:
    def __init__(
        self, personal_access_token, organization_url, log, project_name=None,
        extra_projects=None,
    ):
        self.personal_access_token = personal_access_token
        self.organization_url = organization_url
        self.log = log
        self.connection = None
        # User-selected project for this customer (None = auto: first project).
        self.configured_project = _clean_project(project_name)
        self.project_name = self.configured_project  # the one in use, after connect()
        # More projects of the same org this customer links (may be none).
        self.configured_extra = [
            p for p in (_clean_project(x) for x in (extra_projects or [])) if p
        ]
        # All project names in the org, cached at connect() for the picker.
        self.available_projects = []
        # The projects this customer covers, main first (set at connect()).
        self.projects = []
        # Work item id → its project, for customers with several.
        self._project_of: dict = {}
        # Git repos per project, cached on first list_repositories().
        self._repos_cache: dict = {}
        # Each covered project's process (levels, boards, states), at connect().
        self._processes: dict = {}
        # (project, board) → its split columns' names, recorded with the
        # columns (get_board_columns_via_team_autodetect).
        self._split_columns: dict = {}

    def connect(self):
        # Create a connection to the Azure DevOps organization
        try:
            credentials = BasicAuthentication("", self.personal_access_token)
            self.connection = Connection(
                base_url=self.organization_url, creds=credentials
            )
            self.wit_client = self.get_work_item_tracking_client()

            # Attempt a simple call to ensure connection is valid
            core_client = self.connection.clients.get_core_client()

            # List all projects (also validates the connection) so the user can
            # pick which one this customer uses; default to the first.
            projects = list(core_client.get_projects())
            if not projects:
                raise Exception("No projects found in the Azure DevOps organization.")
            self.available_projects = [p.name for p in projects]
            chosen = _choose_project(self.configured_project, self.available_projects)
            if self.configured_project and chosen != self.configured_project:
                self.log.warning(
                    f"Configured DevOps project '{self.configured_project}' not found "
                    f"in {self.organization_url}; using '{chosen}'"
                )
            self.project_name = chosen
            extra = []
            for p in self.configured_extra:
                if p not in self.available_projects:
                    self.log.warning(
                        f"Linked DevOps project '{p}' not found in "
                        f"{self.organization_url}; left out"
                    )
                elif p != chosen and p not in extra:
                    extra.append(p)
            self.projects = [chosen] + extra

        except Exception as e:
            msg = str(e).lower()
            if "expired" in msg or "revoked" in msg or "unauthorized" in msg:
                self.log.error(
                    "Your Personal Access Token has expired or been revoked. Please renew it."
                )
                raise Exception(
                    "Your Personal Access Token has expired or been revoked. Please renew it."
                )
            else:
                self.log.error(f"Failed to connect to Azure DevOps: {e}")
                raise Exception(f"Failed to connect to Azure DevOps: {e}")
        self._processes = {p: self._read_process(p) for p in self.projects}

    def _read_process(self, project):
        """`project`'s levels, boards and states — Agile when Azure won't say."""
        try:
            work_client = self.connection.clients.get_work_client()
            return from_azure(
                work_client.get_backlog_configurations(TeamContext(project=project)),
                self.wit_client.get_work_item_types(project))
        except Exception as e:
            self.log.warning(
                f"Could not read the process of DevOps project '{project}' "
                f"({e}); assuming Agile")
            return AGILE

    def process(self, project=None):
        """The process of `project`, one of this customer's (default: the main one)."""
        return self._processes.get(self._target_project(project), AGILE)

    def _team_project_clause(self) -> str:
        """WIQL: this customer's projects — one query covers them all."""
        names = ", ".join(
            "'" + str(p).replace("'", "''") + "'"
            for p in (self.projects or [self.project_name])
        )
        return f"[System.TeamProject] IN ({names})"

    def project_for(self, work_item_id=None) -> str:
        """The project a work item lives in: the main one unless the customer
        has several — then the sync's record of it, else one org-wide read."""
        if not work_item_id or len(self.projects) <= 1:
            return self.project_name
        wid = int(work_item_id)
        if wid not in self._project_of:
            try:
                item = self.wit_client.get_work_item(wid, fields=["System.TeamProject"])
                fields = getattr(item, "fields", None) or {}
                self._project_of[wid] = fields.get("System.TeamProject") or self.project_name
            except Exception as e:
                self.log.warning(f"Could not look up the project of #{wid}: {e}")
                return self.project_name
        return self._project_of[wid]

    def _target_project(self, project=None) -> str:
        """`project` when it is one of this customer's, else the main one."""
        return project if project in self.projects else self.project_name

    def get_work_item_tracking_client(self):
        if not self.connection:
            self.log.error("Connection not established. Call connect() first.")
            raise Exception("Connection not established. Call connect() first.")
        return self.connection.clients.get_work_item_tracking_client()

    # ── git branches ──────────────────────────────────────────────────────
    def list_repositories(self, project=None):
        """Git repos in one of this customer's projects (default: the main
        one) for the create-branch dialog: [{id, name, default_branch,
        project_id}], the repo matching the project name first. Cached after
        the first fetch. Requires a PAT with Code (Read) scope — an empty
        list on a working connection usually means the scope is missing."""
        project = self._target_project(project)
        if project in self._repos_cache:
            return self._repos_cache[project]
        try:
            resp = requests.get(
                f"{self.organization_url}/{project}"
                "/_apis/git/repositories?api-version=7.0",
                auth=("", self.personal_access_token),
                timeout=20,
            )
            if resp.status_code != 200:
                self.log.warning(
                    f"Repository listing failed ({resp.status_code}) — "
                    "the PAT may lack Code (Read) scope"
                )
                return []
            repos = [
                {
                    "id": r["id"],
                    "name": r.get("name", ""),
                    "default_branch": (
                        r.get("defaultBranch") or "refs/heads/main"
                    ).replace("refs/heads/", ""),
                    "project_id": (r.get("project") or {}).get("id", ""),
                }
                for r in resp.json().get("value", [])
                if not r.get("isDisabled")
            ]
            # The repo named like the project is almost always the target.
            repos.sort(
                key=lambda r: (
                    r["name"].lower() != str(project).lower(),
                    r["name"].lower(),
                )
            )
            self._repos_cache[project] = repos
            return repos
        except Exception as e:
            self.log.error(f"Repository listing failed: {e}")
            return []

    def list_branches(self, repo_id, project=None):
        """Branch names in a repo, default-branch conventions first ([] on
        error). Feeds the base-branch picker."""
        try:
            resp = requests.get(
                f"{self.organization_url}/{self._target_project(project)}"
                f"/_apis/git/repositories/{repo_id}/refs"
                "?filter=heads/&api-version=7.0",
                auth=("", self.personal_access_token),
                timeout=20,
            )
            if resp.status_code != 200:
                return []
            names = [
                v["name"].replace("refs/heads/", "")
                for v in resp.json().get("value", [])
                if str(v.get("name", "")).startswith("refs/heads/")
            ]
            names.sort(key=lambda n: (n not in ("main", "master"), n.lower()))
            return names
        except Exception as e:
            self.log.error(f"Branch listing failed: {e}")
            return []

    def create_branch(
        self, repo_id, project_id, branch_name, source_branch, work_item_id=None
    ):
        """Create refs/heads/{branch_name} at the tip of `source_branch` and
        link it to the work item (shows under the item's Development area,
        like Azure DevOps' own "create branch" button). Requires a PAT with
        Code (Read & Write) scope. Returns (ok, message)."""
        item_project = self.project_for(work_item_id)
        base = (
            f"{self.organization_url}/{item_project}"
            f"/_apis/git/repositories/{repo_id}"
        )
        auth = ("", self.personal_access_token)
        branch_name = str(branch_name).strip().strip("/")
        source_branch = str(source_branch).strip().replace("refs/heads/", "")
        try:
            resp = requests.get(
                f"{base}/refs?filter=heads/{source_branch}&api-version=7.0",
                auth=auth,
                timeout=20,
            )
            if resp.status_code != 200:
                return (
                    False,
                    f"Could not read the repo ({resp.status_code}) — "
                    "the PAT may lack Code scope",
                )
            tip = next(
                (
                    v
                    for v in resp.json().get("value", [])
                    if v.get("name") == f"refs/heads/{source_branch}"
                ),
                None,
            )
            if tip is None:
                return (False, f"Source branch '{source_branch}' not found")

            resp = requests.post(
                f"{base}/refs?api-version=7.0",
                json=[
                    {
                        "name": f"refs/heads/{branch_name}",
                        "oldObjectId": "0" * 40,
                        "newObjectId": tip["objectId"],
                    }
                ],
                auth=auth,
                timeout=20,
            )
            if resp.status_code != 200:
                return (
                    False,
                    f"Branch create failed ({resp.status_code}) — the PAT "
                    "may lack Code (Read & Write) scope",
                )
            result = (resp.json().get("value") or [{}])[0]
            if not result.get("success"):
                reason = result.get("customMessage") or result.get(
                    "updateStatus", "refused"
                )
                return (False, f"Branch create refused: {reason}")

            if work_item_id and project_id:
                try:
                    self.wit_client.update_work_item(
                        [
                            {
                                "op": "add",
                                "path": "/relations/-",
                                "value": {
                                    "rel": "ArtifactLink",
                                    "url": _branch_artifact_url(
                                        project_id, repo_id, branch_name
                                    ),
                                    "attributes": {"name": "Branch"},
                                },
                            }
                        ],
                        int(work_item_id),
                        project=item_project,
                    )
                except Exception as e:
                    self.log.error(f"Branch link failed for #{work_item_id}: {e}")
                    return (
                        True,
                        f"Branch '{branch_name}' created, but linking it to "
                        f"#{work_item_id} failed: {e}",
                    )

            self.log.info(
                f"Created branch '{branch_name}' (linked to #{work_item_id})"
            )
            return (True, f"Branch '{branch_name}' created and linked")
        except Exception as e:
            self.log.error(f"Branch creation failed: {e}")
            return (False, f"Branch creation failed: {e}")

    def upload_attachment(self, file_name, content, work_item_id=None, project=None):
        """Upload `content` (bytes) as a project attachment and return its URL,
        which can be embedded in a work-item description (e.g. ![](url)). Returns
        None on failure. ADO attachments are project-scoped: `project` (a new
        item's), else the work item's, else the main one."""
        try:
            # create_attachment streams via data.read(), so it needs a file-like
            # object — wrap the raw bytes in BytesIO.
            ref = self.wit_client.create_attachment(
                upload_stream=io.BytesIO(content),
                project=(self._target_project(project) if project
                         else self.project_for(work_item_id)),
                file_name=file_name,
            )
            return ref.url
        except Exception as e:
            self.log.error(f"Failed to upload attachment '{file_name}': {e}")
            return None

    def add_comment_to_work_item(self, work_item_id, comment_text):
        comment_text = comment_text.replace("\n", "<br>")  # Fix for new lines
        try:
            comment_obj = CommentCreate(text=comment_text)
            self.wit_client.add_comment(
                request=comment_obj,
                project=self.project_for(work_item_id),
                work_item_id=work_item_id,
            )
        except AzureDevOpsServiceError as e:
            if (
                hasattr(e, "inner_exception")
                and getattr(e.inner_exception, "status_code", None) == 404
            ):
                self.log.warning(f"Work item with ID {work_item_id} does not exist.")
                return (False, f"Work item with ID {work_item_id} does not exist.")
            else:
                self.log.error(f"Azure DevOps error occurred: {e}")
                return (False, f"Azure DevOps error occurred: {e}")
        except Exception as e:
            self.log.error(f"Error adding comment to work item {work_item_id}: {e}")
            return (False, f"Error adding comment to work item {work_item_id}: {e}")
        return (True, "Comment added successfully.")

    def get_workitem_level(
        self,
        level: str = None,
        work_item_id: int = None,
        return_full=False,
        min_id: int = None,
        min_changed_date: str = None,
    ):
        def batched(iterable, n):
            for i in range(0, len(iterable), n):
                yield iterable[i : i + n]

        query = f"""
            SELECT [System.Id], [System.Title], [System.State], [System.WorkItemType]
            FROM WorkItems
            WHERE {self._team_project_clause()}
        """
        if level:
            query += f" AND [System.WorkItemType] = '{level}'"
        if work_item_id:
            query += f" AND [System.Id] = {work_item_id}"
        def _date_only(dt_str: str) -> str:
            return dt_str[:10] if dt_str else dt_str
        if min_id is not None and min_changed_date:
            query += f" AND ([System.Id] > {min_id} OR [System.ChangedDate] > '{_date_only(min_changed_date)}')"
        elif min_id is not None:
            query += f" AND [System.Id] > {min_id}"
        elif min_changed_date:
            query += f" AND [System.ChangedDate] > '{_date_only(min_changed_date)}'"
        wiql_query = {"query": query}
        try:
            result = self.wit_client.query_by_wiql(wiql=wiql_query)
            ids = [item.id for item in result.work_items]
            if not ids:
                # The full list is empty, not failed: (False, …) means an error there.
                return (True, []) if return_full else (False, "No work items found.")
            all_items = []
            for batch in batched(ids, 200):
                items = self.wit_client.get_work_items(batch, expand="All")
                all_items.extend(items)
            if work_item_id:
                # Return the title of the single work item
                title = all_items[0].fields.get("System.Title", None)
                if title:
                    return (True, title)
                else:
                    return (False, "Title not found for work item.")
            else:
                if return_full:
                    return (True, all_items)
                epic_list = [
                    f"{item.id} - {item.fields['System.Title']}" for item in all_items
                ]
                return (True, epic_list)
        except Exception as e:
            self.log.error(f"Error fetching work items: {e}")
            return (False, f"Error fetching work items: {e}")

    def get_work_item_comments(self, work_item_id: int):
        """Return a work item's comments, oldest first.

        Returns (True, [ {author, date, text}, ... ]) or (False, message).
        """
        try:
            result = self.wit_client.get_comments(
                project=self.project_for(work_item_id), work_item_id=int(work_item_id)
            )
            raw = getattr(result, "comments", None) or []

            def _author(created_by):
                if isinstance(created_by, dict):
                    return created_by.get("displayName") or created_by.get("uniqueName") or ""
                return (
                    getattr(created_by, "display_name", None)
                    or getattr(created_by, "unique_name", None)
                    or ""
                )

            comments = [
                {
                    "author": _author(getattr(c, "created_by", None)),
                    "date": str(getattr(c, "created_date", "") or ""),
                    "text": getattr(c, "text", "") or "",
                }
                for c in raw
            ]
            # Newest first (ISO dates sort lexically).
            comments.sort(key=lambda c: c["date"], reverse=True)
            self.log.info(f"Loaded {len(comments)} comments for work item {work_item_id}")
            return (True, comments)
        except Exception as e:
            self.log.error(f"Error fetching comments for {work_item_id}: {e}")
            return (False, f"Error fetching comments: {e}")

    def get_work_item_url(self, work_item_id: int) -> str:
        """Build the Azure DevOps web URL for a work item."""
        return (f"{self.organization_url}/{self.project_for(work_item_id)}"
                f"/_workitems/edit/{int(work_item_id)}")

    def _create_work_item(
        self,
        work_item_type: str,
        title: str,
        description=None,
        additional_fields=None,
        markdown=False,
        parent=None,
        project=None,
    ):
        """
        Create a work item in Azure DevOps — in `project`, one of this
        customer's projects (default: the main one).

        Args:
            work_item_type: "User Story", "Epic", or "Feature"
            title: Work item title
            description: Optional description
            additional_fields: Dict of additional field values
            markdown: Whether description is markdown format
            parent: Parent work item ID (for Features and User Stories)

        Returns:
            Tuple of (success: bool, message: str)
        """
        try:
            patch_document = [
                {"op": "add", "path": "/fields/System.Title", "value": title}
            ]

            if description:
                patch_document.append(
                    {
                        "op": "add",
                        "path": "/fields/System.Description",
                        "value": description,
                    }
                )

            if additional_fields:
                for field, value in additional_fields.items():
                    if value is not None:
                        patch_document.append(
                            {
                                "op": "add",
                                "path": f"/fields/{field}",
                                "value": value,
                            }
                        )

            if markdown:
                patch_document.append(
                    {
                        "op": "add",
                        "path": "/multilineFieldsFormat/System.Description",
                        "value": "Markdown",
                    }
                )

            if parent:
                patch_document.append(
                    {
                        "op": "add",
                        "path": "/relations/-",
                        "value": {
                            "rel": "System.LinkTypes.Hierarchy-Reverse",
                            # Org-wide: the parent may live in another project.
                            "url": f"{self.organization_url}/_apis/wit/workItems/{parent}",
                        },
                    }
                )

            target = self._target_project(project)
            work_item = self.wit_client.create_work_item(
                patch_document, project=target, type=work_item_type
            )
            self._project_of[int(work_item.id)] = target

            self.log.info(f"Created {work_item_type} with ID {work_item.id} in {target}")
            return (True, f"Created {work_item_type} with ID {work_item.id}")

        except AzureDevOpsServiceError as e:
            self.log.error(f"Azure DevOps error occurred: {e}")
            return (False, f"Azure DevOps error occurred: {e}")
        except Exception as e:
            self.log.error(f"Error creating {work_item_type.lower()}: {e}")
            return (False, f"Error creating {work_item_type.lower()}: {e}")

    def create_user_story(
        self,
        title,
        description=None,
        additional_fields=None,
        markdown=False,
        parent=None,
        project=None,
    ):
        """Create a new User Story work item in Azure DevOps."""
        return self._create_work_item(
            "User Story", title, description, additional_fields, markdown, parent,
            project,
        )

    def create_epic(
        self,
        title,
        description=None,
        additional_fields=None,
        markdown=False,
        project=None,
    ):
        """Create a new Epic work item in Azure DevOps."""
        return self._create_work_item(
            "Epic", title, description, additional_fields, markdown, None, project
        )

    def create_feature(
        self,
        title,
        description=None,
        additional_fields=None,
        markdown=False,
        parent=None,
        project=None,
    ):
        """Create a new Feature work item in Azure DevOps."""
        return self._create_work_item(
            "Feature", title, description, additional_fields, markdown, parent,
            project,
        )

    def get_work_item_description(self, work_item_id: int):
        """Return the System.Description field for a single work item as plain text.

        Always returns a 4-tuple: (status, description_or_error, format, live_fields).
        """
        try:
            item = self.wit_client.get_work_item(int(work_item_id), expand="All")
            fields = getattr(item, "fields", {}) or {}
            desc = fields.get("System.Description", "")

            # Detect whether the description appears to be HTML (Azure DevOps stores HTML)
            fmt = "markdown"
            try:
                if isinstance(desc, str) and re.search(r"<[^>]+>", desc):
                    fmt = "html"
            except Exception:
                fmt = "markdown"

            # Extract the assigned_to display name
            af = fields.get("System.AssignedTo")
            if isinstance(af, dict):
                assigned_to = af.get("displayName", af.get("uniqueName", ""))
            else:
                assigned_to = str(af) if af else ""

            # Bundle all cacheable scalars so callers can update the local DB
            live_fields = {
                "board_column": fields.get("System.BoardColumn", ""),
                "board_column_done": int(bool(fields.get("System.BoardColumnDone", False))),
                "state": fields.get("System.State", ""),
                "assigned_to": assigned_to,
                "assigned_to_raw": af,
                "priority": fields.get("Microsoft.VSTS.Common.Priority"),
                "changed_date": fields.get("System.ChangedDate", ""),
            }

            self.log.info(
                f"Loaded description for work item {work_item_id} (format: {fmt})"
            )
            return (True, desc, fmt, live_fields)
        except Exception as e:
            self.log.error(f"Error fetching work item {work_item_id}: {e}")
            return (False, f"Error fetching work item {work_item_id}: {e}", "markdown", {})

    def update_work_item_fields(
        self, work_item_id: int, fields: dict, markdown: bool = False
    ):
        """Update multiple fields of a work item.

        Args:
            work_item_id: ID of the work item to update
            fields: Dictionary of field names to values (e.g., {"System.State": "Active"}).
                None, or a key left out, leaves a field as it is. "" clears the
                fields in CLEARABLE_FIELDS (unassigns, empties the description)
                and leaves any other field, which can't be empty (a state).
            markdown: Whether to format System.Description as markdown

        Returns (True, message) on success; (False, message) on failure.
        """
        try:
            patch_document = []
            sent = []

            # Add each field to the patch document
            for field_name, value in (fields or {}).items():
                if value is None:
                    continue
                if value == "" and field_name not in CLEARABLE_FIELDS:
                    continue
                # "add" sets the field, to "" as well: that is how Azure DevOps
                # clears one (Work Items - Update's "Reset an identity field"
                # example is {"op": "add", "path": "/fields/System.AssignedTo",
                # "value": ""}), whether or not the field has a value now.
                patch_document.append(
                    {
                        "op": "add",
                        "path": f"/fields/{field_name}",
                        "value": value,
                    }
                )
                sent.append(field_name)

            # If updating description and markdown is True, set the format
            if markdown and "System.Description" in sent:
                patch_document.append(
                    {
                        "op": "add",
                        "path": "/multilineFieldsFormat/System.Description",
                        "value": "Markdown",
                    }
                )

            # Only proceed if there are fields to update
            if not patch_document:
                return (True, f"No changes needed for work item {work_item_id}")

            self.wit_client.update_work_item(
                patch_document, int(work_item_id), project=self.project_for(work_item_id)
            )

            self.log.info(f"Updated fields {sent} for work item {work_item_id}")
            return (True, f"Updated work item {work_item_id} successfully")

        except AzureDevOpsServiceError as e:
            self.log.error(f"Azure DevOps error occurred: {e}")
            return (False, f"Azure DevOps error occurred: {e}")
        except Exception as e:
            self.log.error(f"Error updating work item {work_item_id}: {e}")
            return (False, f"Error updating work item {work_item_id}: {e}")

    # Teams and their members are read a page at a time (`$top` / `$skip`,
    # 100 a page as Azure's default), until a page comes back short.
    _MEMBER_PAGE = 100
    # A server that ignored `$skip` would answer full pages for ever: one
    # listing reads at most this many pages (10,000 teams or members).
    _MEMBER_MAX_PAGES = 100

    def _paged(self, url, headers) -> list:
        """Every `value` of a paged Azure DevOps listing at `url`: `$top` /
        `$skip` until a page comes back short. Raises when a page can't be
        read (an answer other than 200, or one that isn't a listing)."""
        top, values = self._MEMBER_PAGE, []
        for page in range(self._MEMBER_MAX_PAGES):
            resp = requests.get(
                f"{url}?$top={top}&$skip={page * top}&api-version=7.1",
                headers=headers, timeout=20,
            )
            if resp.status_code != 200:
                try:
                    detail = resp.json().get("message")
                except Exception:
                    detail = None
                raise Exception(
                    f"HTTP {resp.status_code}" + (f": {detail}" if detail else "")
                )
            batch = resp.json().get("value") or []
            values.extend(batch)
            if len(batch) < top:
                return values
        self.log.warning(
            f"Stopped after {self._MEMBER_MAX_PAGES} pages of {url}: "
            "the listing did not end"
        )
        return values

    def _project_members(self, project, headers) -> dict:
        """{unique name: display name} of the people in every team of
        `project` (groups left out). Raises when its teams, or a team's
        members, can't be read."""
        teams_url = (
            f"{self.organization_url}/_apis/projects/{quote(str(project), safe='')}/teams"
        )
        people: dict = {}
        for team in self._paged(teams_url, headers):
            team_id = quote(str(team["id"]), safe="")
            for member in self._paged(f"{teams_url}/{team_id}/members", headers):
                ident = member.get("identity") or {}
                display = ident.get("displayName")
                if not display or ident.get("isContainer"):
                    continue
                key = str(ident.get("uniqueName") or ident.get("id") or display)
                people.setdefault(key.casefold(), display)
        return people

    def list_members(self):
        """Display names of the people in every team of this customer's
        projects (the main one and the extra ones), for the assignee-import
        flow: each person counted once (by unique name), each display name
        listed once, case aside (two people of one name would be rows nobody
        can tell apart, and a contact stores the name), sorted by display name.
        A project whose teams can't be read is left out with a warning while
        another one answers; when none does, its error is returned.
        (True, names) or (False, msg)."""
        try:
            token = base64.b64encode(
                f":{self.personal_access_token}".encode("ascii")
            ).decode("ascii")
            headers = {"Authorization": f"Basic {token}"}
            people: dict = {}
            failed = []
            answered = False
            for project in self.projects or [self.project_name]:
                try:
                    found = self._project_members(project, headers)
                except Exception as e:
                    failed.append((project, e))
                    continue
                answered = True
                for key, display in found.items():
                    people.setdefault(key, display)
            if not answered:
                raise failed[0][1]
            for project, e in failed:
                self.log.warning(
                    f"Could not read the teams of DevOps project '{project}' "
                    f"({e}); its members are left out"
                )
            # One row per name, case aside: the first met (the main project
            # first, then teams and members in Azure's order) is the one shown.
            shown: dict = {}
            for display in people.values():
                shown.setdefault(display.casefold(), display)
            return (True, sorted(shown.values(), key=str.casefold))
        except Exception as e:
            self.log.error(f"Member listing failed: {e}")
            return (False, f"Error listing members: {e}")

    def set_board_column(self, work_item_id: int, column_name: str) -> tuple:
        """Move a work item to a board column via the hidden Kanban.Column field.

        System.BoardColumn is readonly, but the underlying WEF_xxx_Kanban.Column
        field is writable and moves the card on the board. The field name contains
        a hash unique to each org/project but always ends with 'Kanban.Column'.

        Returns (True, message) or (False, message).
        """
        ok, message, _state = self.move_to_column(work_item_id, column_name)
        return (ok, message)

    def move_to_column(self, work_item_id: int, column_name: str) -> tuple:
        """set_board_column's move (one GET, one PATCH), also telling the
        state the column gave the item: Azure maps each board column to a
        state, so a move can change it (spec next-ui-build-7 D17's Q32). The
        state is the PATCH answer's System.State, the answer set_board_column
        reads System.BoardColumn from. Returns (True, message, state or None)
        or (False, message, None)."""
        try:
            token = base64.b64encode(
                f":{self.personal_access_token}".encode("ascii")
            ).decode("ascii")
            headers = {"Authorization": f"Basic {token}"}

            # Step 1 — fetch work item to find the Kanban.Column field name
            get_url = (
                f"{self.organization_url}/_apis/wit/workitems/{int(work_item_id)}"
                f"?api-version=7.1&$expand=fields"
            )
            get_resp = requests.get(get_url, headers=headers, timeout=30)
            if get_resp.status_code != 200:
                return (False, f"Could not fetch work item: {get_resp.text}", None)

            fields = get_resp.json().get("fields", {})

            # Find the Kanban.Column field — format: WEF_<hash>_Kanban.Column
            kanban_column_field = next(
                (k for k in fields if k.endswith("Kanban.Column")), None
            )
            kanban_done_field = next(
                (k for k in fields if k.endswith("Kanban.Column.Done")), None
            )

            if not kanban_column_field:
                # ADO only provisions the WEF_*_Kanban.Column fields once a team
                # board has picked the item up — new/API-created items lack them
                # until the board next loads (or the area path maps to no team).
                return (
                    False,
                    f"#{work_item_id} isn't on a team board yet (new items get "
                    "board fields when the board next loads) — open the board "
                    "in Azure DevOps once, or check the item's area path",
                    None,
                )

            # Step 2 — patch the Kanban.Column field
            patch_document = [
                {
                    "op": "add",
                    "path": f"/fields/{kanban_column_field}",
                    "value": column_name,
                },
            ]
            if kanban_done_field:
                patch_document.append(
                    {
                        "op": "add",
                        "path": f"/fields/{kanban_done_field}",
                        "value": False,
                    }
                )

            patch_url = (
                f"{self.organization_url}/_apis/wit/workitems/{int(work_item_id)}"
                f"?api-version=7.1"
            )
            patch_resp = requests.patch(
                url=patch_url,
                headers={**headers, "Content-Type": "application/json-patch+json"},
                data=json.dumps(patch_document),
                timeout=30,
            )

            if patch_resp.status_code in (200, 201):
                answered = patch_resp.json().get("fields", {}) or {}
                actual = answered.get("System.BoardColumn")
                state = str(answered.get("System.State") or "").strip() or None
                self.log.info(
                    f"Moved work item {work_item_id} to '{column_name}' "
                    f"(board confirms: '{actual}', state '{state}')"
                )
                return (True, f"Moved work item {work_item_id} to '{column_name}'", state)
            else:
                try:
                    error_msg = patch_resp.json().get("message", patch_resp.text)
                except Exception:
                    error_msg = patch_resp.text or f"HTTP {patch_resp.status_code}"
                self.log.error(f"Board column update failed: {error_msg}")
                return (False, f"Error: {error_msg}", None)

        except Exception as e:
            self.log.error(f"Error moving work item to board column: {e}")
            return (False, f"Error: {e}", None)

    def get_board_columns_via_team_autodetect(self, board_type: str = None,
                                              project: str = None) -> tuple:
        """Fallback: auto-detect team and fetch columns via board API — of
        `project`, one of this customer's (default: the main one)."""
        try:
            project = self._target_project(project)
            core_client = self.connection.clients.get_core_client()
            work_client = self.connection.clients.get_work_client()
            teams = core_client.get_teams(project)

            for t in teams:
                team_context = TeamContext(project=project, team=t.name)
                boards = work_client.get_boards(team_context)
                stories_board = next((b for b in boards if b.name == board_type), None)
                if not stories_board:
                    continue
                board_detail = work_client.get_board(team_context, stories_board.id)
                columns = [c.name for c in board_detail.columns]
                self._split_columns[project, board_type] = {
                    c.name for c in board_detail.columns if getattr(c, "is_split", False)}
                return (True, columns)

            return (False, f"No board '{board_type}' found in any team")
        except Exception as e:
            self.log.error(f"Fallback board column fetch failed: {e}")
            return (False, f"Error: {e}")

    def split_columns(self, board_type: str, project: str = None) -> set:
        """The split columns (Azure's isSplit: a Doing and a Done half) of
        the board `board_type` in `project`, one of this customer's (default:
        the main one), as the last read of its columns found them — none
        before its columns are read. No network call."""
        known = getattr(self, "_split_columns", {})
        return set(known.get((self._target_project(project), board_type), ()))

    # TrackerManager should not itself implement update logic; calls go to AzureDevOpsClient
