import { FluentProvider } from "@fluentui/react-components";
import { QueryClientProvider } from "@tanstack/react-query";
import { render, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import type { components } from "../api/schema";
import type { ReportRange } from "../reports/format";
import { findOverlay } from "../test/overlays";
import { theme } from "../theme";
import { ExportForm, HEADING, NO_TIME, NOTE, TICK_ONE, TITLE } from "./ExportForm";
import { DISCARD_TITLE } from "./FormDrawer";

type ExportTree = components["schemas"]["ExportTree"];
type ExportCustomer = components["schemas"]["ExportCustomer"];

const TODAY = "2026-12-21";

/** The months GET /api/exports/tree offers: this one back to the first entry's. */
const MONTHS = [
  { value: "2026-12", label: "December 2026" },
  { value: "2026-11", label: "November 2026" },
  { value: "2026-10", label: "October 2026" },
];

const ACME: ExportCustomer = {
  id: 1,
  name: "Acme Analytics",
  currency: "EUR",
  projects: [
    { id: 11, name: "Workshops", hours: 10 },
    { id: 12, name: "Dashboards", hours: 2.5 },
  ],
};
const GRANVIK: ExportCustomer = {
  id: 2,
  name: "Granvik Logistik",
  currency: "SEK",
  projects: [{ id: 21, name: "Route planning", hours: 30 }],
};
const TALLBACKA: ExportCustomer = {
  id: 3,
  name: "Tallbacka Bygg",
  currency: "SEK",
  projects: [{ id: 31, name: "Site visits", hours: 7.5 }],
};

/** Each month's customers; any other month (one before the first entry) has none. */
const TREES: Record<string, ExportCustomer[]> = {
  "2026-12": [ACME, GRANVIK],
  "2026-11": [ACME, GRANVIK],
  "2026-10": [TALLBACKA],
};

/** The tree of `month`; without one, last month's (the API's default). */
function treeOf(month: string | null): ExportTree {
  const answered = month ?? "2026-11";
  return { months: MONTHS, month: answered, customers: TREES[answered] ?? [] };
}

/** A month's range as GET /api/reports answers it. */
function monthRange(start: string, end: string): ReportRange {
  return {
    start,
    end,
    prev_start: start,
    prev_end: end,
    today: TODAY,
    current: end === TODAY,
    label: { period: "month", first_day: start },
  };
}

const DECEMBER = monthRange("2026-12-01", TODAY);
const NOVEMBER = monthRange("2026-11-01", "2026-11-30");
const MARCH_2019 = monthRange("2019-03-01", "2019-03-31");
const WEEK: ReportRange = {
  ...monthRange(TODAY, TODAY),
  label: { period: "week", first_day: TODAY },
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** A file as the exports' routes answer it: its bytes, named in Content-Disposition. */
function file(bytes: string, disposition: string): Response {
  return new Response(new TextEncoder().encode(bytes), {
    headers: { "content-type": "application/octet-stream", "content-disposition": disposition },
  });
}

/** The PDF of one customer whose name is not ASCII: the name in filename*, a stand-in in filename. */
const LODZ_PDF = `attachment; filename="__d__2026-09.pdf"; filename*=UTF-8''${encodeURIComponent(
  "Łódź_2026-09.pdf",
)}`;

/** A promise with its resolve. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

interface Post {
  path: string;
  body: { month: string; project_ids: number[] };
}

let treeUrls: string[] = [];
let posts: Post[] = [];

/** The API: the trees, the customers' colours, and the files `files` answers. */
function mockApi(files: (path: string) => Response | Promise<Response> = defaultFile) {
  treeUrls = [];
  posts = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/exports/tree") {
        treeUrls.push(String(input));
        return json(treeOf(url.searchParams.get("month")));
      }
      if (url.pathname === "/api/customers") {
        return json({
          customers: [
            { id: 1, name: "Acme Analytics", color: "#f97316", enabled: true },
            { id: 2, name: "Granvik Logistik", color: "#38bdf8", enabled: true },
            { id: 3, name: "Tallbacka Bygg", color: null, enabled: true },
          ],
        });
      }
      if (init?.method === "POST" && url.pathname.startsWith("/api/exports/")) {
        posts.push({ path: url.pathname, body: JSON.parse(String(init.body)) });
        return files(url.pathname);
      }
      return json({ detail: "Not found" }, 404);
    }),
  );
}

function defaultFile(path: string): Response {
  return path.endsWith("/excel")
    ? file("PK", 'attachment; filename="worktimer_2026-12.xlsx"')
    : file("%PDF", LODZ_PDF);
}

/** The files saved: each one's name and bytes, as the download link had them. */
let saved: { name: string; blob: Blob }[] = [];

beforeEach(() => {
  saved = [];
  const blobs = new Map<string, Blob>();
  // jsdom has no object URLs.
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL = vi.fn((blob: Blob) => {
        const url = `blob:export-${blobs.size}`;
        blobs.set(url, blob);
        return url;
      });
      static revokeObjectURL = vi.fn();
    },
  );
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    saved.push({ name: this.download, blob: blobs.get(this.getAttribute("href") ?? "")! });
  });
});

async function renderDrawer(range?: ReportRange, customers: number[] = []) {
  const onClose = vi.fn();
  render(
    <FluentProvider theme={theme}>
      <QueryClientProvider client={createQueryClient()}>
        <ExportForm range={range} customers={customers} onClose={onClose} />
      </QueryClientProvider>
    </FluentProvider>,
  );
  const drawer = await findOverlay(TITLE);
  const q = within(drawer);
  const footer = () => within(drawer.querySelector("footer") as HTMLElement);
  return {
    drawer,
    onClose,
    q,
    box: (name: string) => q.getByRole("checkbox", { name, hidden: true }),
    /** The Month select, once the tree is in. */
    month: () => q.findByRole("combobox", { name: "Month", hidden: true }),
    button: (name: "Excel" | "PDF") => footer().getByRole("button", { name, hidden: true }),
    footerText: () => drawer.querySelector("footer")?.textContent ?? "",
  };
}

type Drawer = Awaited<ReturnType<typeof renderDrawer>>;

/** The boxes ticked, by name, once the tree is in. */
async function tickedBoxes(drawer: Drawer): Promise<string[]> {
  const group = await drawer.q.findByRole("group", { name: HEADING, hidden: true });
  await within(group).findAllByRole("checkbox", { hidden: true });
  return within(group)
    .getAllByRole("checkbox", { hidden: true })
    .filter((box) => (box as HTMLInputElement).checked)
    .map((box) => box.getAttribute("aria-label") ?? labelOf(box));
}

function labelOf(box: HTMLElement): string {
  return document.querySelector(`label[for="${box.id}"]`)?.textContent ?? "";
}

describe("its start", () => {
  it("is the month the page shows, with the page's customers ticked", async () => {
    mockApi();
    const drawer = await renderDrawer(DECEMBER, [1]);

    expect(await drawer.month()).toHaveValue("2026-12");
    expect(treeUrls).toEqual(["/api/exports/tree?month=2026-12"]);
    expect(await tickedBoxes(drawer)).toEqual(["Acme Analytics", "Workshops", "Dashboards"]);
    expect(drawer.box("Granvik Logistik")).not.toBeChecked();
    expect(drawer.footerText()).toContain("12.5 h · 1 customer");
  });

  it("is that month with all ticked when the page selects no customer", async () => {
    mockApi();
    const drawer = await renderDrawer(NOVEMBER);

    expect(await drawer.month()).toHaveValue("2026-11");
    expect(treeUrls).toEqual(["/api/exports/tree?month=2026-11"]);
    expect(await tickedBoxes(drawer)).toEqual([
      "Acme Analytics",
      "Workshops",
      "Dashboards",
      "Granvik Logistik",
      "Route planning",
    ]);
    expect(drawer.footerText()).toContain("42.5 h · 2 customers");
  });

  it("is last month, all ticked, when the page shows no month", async () => {
    mockApi();
    const drawer = await renderDrawer(WEEK, [2]);

    expect(await drawer.month()).toHaveValue("2026-11");
    expect(treeUrls).toEqual(["/api/exports/tree"]);
    expect(await tickedBoxes(drawer)).toHaveLength(5);
  });

  it("is last month before the page has a report", async () => {
    mockApi();
    const drawer = await renderDrawer(undefined, [1]);

    expect(await drawer.month()).toHaveValue("2026-11");
    expect(treeUrls).toEqual(["/api/exports/tree"]);
    expect(await tickedBoxes(drawer)).toHaveLength(5);
  });

  it("offers the page's month before the first entry too, which has no time", async () => {
    mockApi();
    const drawer = await renderDrawer(MARCH_2019);

    const month = await drawer.month();
    expect(month).toHaveValue("2019-03");
    expect(within(month).getAllByRole("option", { hidden: true }).map((o) => o.textContent)).toEqual(
      ["December 2026", "November 2026", "October 2026", "March 2019"],
    );
    expect(await drawer.q.findByText(NO_TIME)).toBeInTheDocument();
    expect(drawer.footerText()).toContain(TICK_ONE);
    expect(drawer.button("Excel")).toBeDisabled();
    expect(drawer.button("PDF")).toBeDisabled();
  });

  it("lists each customer with its dot and hours, each project with its hours, and the note", async () => {
    mockApi();
    const drawer = await renderDrawer(DECEMBER);
    await drawer.month();

    const acme = drawer.box("Acme Analytics");
    expect(acme).toHaveAccessibleDescription("12.5 h");
    expect(drawer.box("Workshops")).toHaveAccessibleDescription("10.0 h");
    expect(drawer.box("Dashboards")).toHaveAccessibleDescription("2.5 h");
    expect(drawer.box("Granvik Logistik")).toHaveAccessibleDescription("30.0 h");
    const dot = (name: string) => drawer.q.getByText(name).querySelector("[data-dot]");
    await waitFor(() => expect(dot("Acme Analytics")).toHaveStyle({ backgroundColor: "#f97316" }));
    expect(drawer.q.getByText(NOTE)).toBeInTheDocument();
  });

  it("ticks all of another month's projects when it is picked", async () => {
    const user = userEvent.setup();
    mockApi();
    const drawer = await renderDrawer(DECEMBER, [1]);
    await tickedBoxes(drawer);

    await user.selectOptions(await drawer.month(), "2026-10");

    await waitFor(() => expect(treeUrls).toContain("/api/exports/tree?month=2026-10"));
    expect(await drawer.q.findByRole("checkbox", { name: "Site visits", hidden: true })).toBeChecked();
    expect(drawer.box("Tallbacka Bygg")).toBeChecked();
    expect(drawer.footerText()).toContain("7.5 h · 1 customer");
    // A customer without a colour: no dot to see.
    const dot = drawer.q.getByText("Tallbacka Bygg").querySelector<HTMLElement>("[data-dot]");
    expect(dot?.style.backgroundColor).toBe("transparent");

    // Back to the page's month: a month picked ticks all, not the page's customers.
    await user.selectOptions(await drawer.month(), "2026-12");
    expect(
      await drawer.q.findByRole("checkbox", { name: "Route planning", hidden: true }),
    ).toBeChecked();
    expect(await tickedBoxes(drawer)).toHaveLength(5);
  });
});

describe("ticking", () => {
  it("a customer's box ticks all of its projects, and unticks them", async () => {
    const user = userEvent.setup();
    mockApi();
    const drawer = await renderDrawer(DECEMBER, [2]);
    expect(await tickedBoxes(drawer)).toEqual(["Granvik Logistik", "Route planning"]);

    await user.click(drawer.box("Acme Analytics"));

    expect(drawer.box("Workshops")).toBeChecked();
    expect(drawer.box("Dashboards")).toBeChecked();
    expect(drawer.box("Acme Analytics")).toBeChecked();
    expect(drawer.footerText()).toContain("42.5 h · 2 customers");

    await user.click(drawer.box("Acme Analytics"));

    expect(drawer.box("Workshops")).not.toBeChecked();
    expect(drawer.box("Dashboards")).not.toBeChecked();
    expect(drawer.footerText()).toContain("30.0 h · 1 customer");
  });

  it("shows a customer with some of its projects ticked as mixed; its box ticks the rest", async () => {
    const user = userEvent.setup();
    mockApi();
    const drawer = await renderDrawer(DECEMBER);
    await tickedBoxes(drawer);

    await user.click(drawer.box("Dashboards"));

    const acme = drawer.box("Acme Analytics");
    expect(acme).toBePartiallyChecked();
    expect(acme).toHaveAccessibleDescription("1 of 2 projects");

    await user.click(acme);

    expect(acme).toBeChecked();
    expect(drawer.box("Dashboards")).toBeChecked();
    expect(acme).toHaveAccessibleDescription("12.5 h");
  });
});

describe("Excel and PDF", () => {
  it("are disabled with nothing ticked", async () => {
    const user = userEvent.setup();
    mockApi();
    const drawer = await renderDrawer(DECEMBER, [2]);
    await tickedBoxes(drawer);
    expect(drawer.button("Excel")).toBeEnabled();
    expect(drawer.button("PDF")).toBeEnabled();

    await user.click(drawer.box("Route planning"));

    expect(drawer.button("Excel")).toBeDisabled();
    expect(drawer.button("PDF")).toBeDisabled();
    expect(drawer.footerText()).toContain(TICK_ONE);
  });

  it("are disabled while a file is being built, and the drawer stays open", async () => {
    const user = userEvent.setup();
    const answer = deferred<Response>();
    mockApi(() => answer.promise);
    const drawer = await renderDrawer(DECEMBER, [1]);
    await tickedBoxes(drawer);

    await user.click(drawer.button("Excel"));

    await waitFor(() => expect(drawer.button("Excel")).toBeDisabled());
    expect(drawer.button("PDF")).toBeDisabled();
    expect(drawer.q.getByRole("button", { name: "Close", hidden: true })).toBeDisabled();

    answer.resolve(file("PK", 'attachment; filename="worktimer_2026-12.xlsx"'));

    await waitFor(() => expect(drawer.button("Excel")).toBeEnabled());
    expect(drawer.button("PDF")).toBeEnabled();
    expect(saved.map((one) => one.name)).toEqual(["worktimer_2026-12.xlsx"]);
  });

  it("download the file under the API's name, filename* first, and the drawer stays open", async () => {
    const user = userEvent.setup();
    mockApi();
    const drawer = await renderDrawer(DECEMBER, [1]);
    await tickedBoxes(drawer);

    await user.click(drawer.button("PDF"));

    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0].name).toBe("Łódź_2026-09.pdf");
    expect(await saved[0].blob.text()).toBe("%PDF");
    expect(posts).toEqual([
      { path: "/api/exports/pdf", body: { month: "2026-12", project_ids: [11, 12] } },
    ]);
    expect(drawer.onClose).not.toHaveBeenCalled();
    expect(await findOverlay(TITLE)).toBeInTheDocument();

    await user.click(drawer.button("Excel"));

    await waitFor(() => expect(saved).toHaveLength(2));
    expect(saved[1].name).toBe("worktimer_2026-12.xlsx");
    expect(posts[1]).toEqual({
      path: "/api/exports/excel",
      body: { month: "2026-12", project_ids: [11, 12] },
    });
  });

  it("show a refusal's message in the drawer, and download nothing", async () => {
    const user = userEvent.setup();
    let refuse = true;
    mockApi((path) =>
      refuse ? json({ detail: "No time in the ticked projects" }, 422) : defaultFile(path),
    );
    const drawer = await renderDrawer(DECEMBER, [1]);
    await tickedBoxes(drawer);

    await user.click(drawer.button("Excel"));

    expect(await drawer.q.findByText("No time in the ticked projects")).toBeInTheDocument();
    expect(saved).toEqual([]);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(drawer.button("Excel")).toBeEnabled();

    // The next try takes the message away.
    refuse = false;
    await user.click(drawer.button("Excel"));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(drawer.q.queryByText("No time in the ticked projects")).not.toBeInTheDocument();
  });

  it("show a failure's message in the drawer, and download nothing", async () => {
    const user = userEvent.setup();
    mockApi(() => json({ detail: "Could not build the export: disk full" }, 500));
    const drawer = await renderDrawer(DECEMBER, [1]);
    await tickedBoxes(drawer);

    await user.click(drawer.button("PDF"));

    expect(
      await drawer.q.findByText("Could not build the export: disk full"),
    ).toBeInTheDocument();
    expect(saved).toEqual([]);
  });
});

describe("closing", () => {
  it("after a change of ticks or month just closes", async () => {
    const user = userEvent.setup();
    mockApi();
    const drawer = await renderDrawer(DECEMBER, [1]);
    await tickedBoxes(drawer);

    await user.click(drawer.box("Granvik Logistik"));
    await user.selectOptions(await drawer.month(), "2026-10");
    await user.click(drawer.q.getByRole("button", { name: "Close", hidden: true }));

    expect(drawer.onClose).toHaveBeenCalledTimes(1);
    expect(drawer.q.queryByText(DISCARD_TITLE)).not.toBeInTheDocument();
  });
});
