import { FluentProvider } from "@fluentui/react-components";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { markSignedOut } from "../api/session";
import { theme } from "../theme";
import {
  CHOOSE_IMAGE,
  DescriptionField,
  INSERT_IMAGE,
  PICK_A_CUSTOMER,
  PICTURE_LEFT_OUT,
  UPLOADING_IMAGE,
  type ImageTarget,
} from "./DescriptionField";
import { IMAGE_TOO_LARGE, MAX_IMAGE_BYTES } from "./uploadImage";

const SHOP = 6;
const HELP = 7;

/** The update drawer's target: Webshop's story #113, uploaded on it at once. */
const ON_ITEM: ImageTarget = { customerId: SHOP, itemId: 113 };

/** An Azure DevOps attachment's URL, as the Demo's Webshop answers an upload. */
function trackerUrl(n: number): string {
  return `https://demo.invalid/_apis/wit/attachments/0000000${n}-0000-4000-8000-000000000000`;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** An upload as the server got it. */
interface Upload {
  method: string;
  path: string;
  query: Record<string, string>;
  type: string | null;
  body: unknown;
}

let uploads: Upload[] = [];

/** The answers to the uploads, in turn: the default is the tracker's URL by its number. */
function mockUploads(answer: (n: number) => Response | Promise<Response> = (n) =>
  json({ url: trackerUrl(n) }, 201),
) {
  uploads = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), "http://localhost");
      const headers = new Headers(init?.headers);
      uploads.push({
        method: init?.method ?? "GET",
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        type: headers.get("content-type"),
        body: init?.body,
      });
      return answer(uploads.length);
    }),
  );
}

/** An answer to come: `answer` gives it. */
function later() {
  let answer: (response: Response) => void = () => {};
  const response = new Promise<Response>((resolve) => (answer = resolve));
  return { response, answer: (r: Response) => answer(r) };
}

function png(name = "shot.png"): File {
  return new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], name, {
    type: "image/png",
  });
}

interface FieldOptions {
  value?: string;
  images?: ImageTarget | null;
  disabled?: boolean;
}

/** The field with its text held as a form holds it; what it told about its uploads. */
function renderField({ value = "", images = ON_ITEM, disabled = false }: FieldOptions = {}) {
  const told: boolean[] = [];
  function Form() {
    const [text, setText] = useState(value);
    return (
      <DescriptionField
        value={text}
        disabled={disabled}
        onChange={setText}
        images={images}
        onUploadingChange={(uploading) => told.push(uploading)}
      />
    );
  }
  render(
    <FluentProvider theme={theme}>
      <Form />
    </FluentProvider>,
  );
  return {
    told,
    textarea: () => screen.getByRole("textbox", { name: "Description" }) as HTMLTextAreaElement,
    tab: (name: string) =>
      within(screen.getByRole("tablist", { name: "Description" })).getByRole("tab", { name }),
    insert: () => screen.getByRole("button", { name: INSERT_IMAGE }),
    queryInsert: () => screen.queryByRole("button", { name: INSERT_IMAGE }),
    picker: () => screen.getByLabelText<HTMLInputElement>(CHOOSE_IMAGE),
  };
}

/** What a paste holds. */
interface Clipboard {
  files?: File[];
  text?: string;
}

/** A paste's clipboardData holding `data` ("text" is user-event's name for the text). */
function clipboardData(data: Clipboard) {
  return {
    files: data.files ?? [],
    getData: (format: string) =>
      format === "text/plain" || format === "text" ? (data.text ?? "") : "",
  };
}

/** `data` as user-event's paste takes it, which pastes its text as a browser does. */
function transfer(data: Clipboard): DataTransfer {
  return clipboardData(data) as unknown as DataTransfer;
}

/** Pastes into the box what `data` holds; true when the browser pastes it itself. */
function paste(box: HTMLElement, data: Clipboard): boolean {
  return fireEvent.paste(box, { clipboardData: clipboardData(data) });
}

/** The notice that a paste's picture was left out, if it shows. */
function leftOutNotice(): HTMLElement | null {
  return screen.queryByText(PICTURE_LEFT_OUT);
}

afterEach(() => vi.unstubAllGlobals());

describe("Write and Preview", () => {
  it("is written in a plain text box, Write chosen at first", () => {
    const field = renderField({ value: "Suggest products while typing." });

    expect(field.tab("Write")).toHaveAttribute("aria-selected", "true");
    expect(field.tab("Preview")).toHaveAttribute("aria-selected", "false");
    expect(field.textarea().value).toBe("Suggest products while typing.");
    expect(field.textarea()).toHaveAttribute(
      "placeholder",
      "Markdown: ## for a heading, - for a list, **bold**",
    );
  });

  it("previews as Markdown, raw HTML left out", async () => {
    const user = userEvent.setup();
    const description =
      "## Acceptance\n\n- Works offline\n- **Syncs** later\n\n" +
      "Some <b>bold HTML</b> text.\n\n<script>alert(1)</script>\n\nThe end.";
    const field = renderField({ value: description });

    await user.click(field.tab("Preview"));

    expect(field.tab("Preview")).toHaveAttribute("aria-selected", "true");
    const preview = await waitFor(() => {
      const found = document.querySelector("[data-preview]");
      expect(found?.querySelector("h4")).toHaveTextContent("Acceptance");
      return found as HTMLElement;
    });
    // The drawer's title is its h2: the description's ## sits two below it.
    const items = within(preview).getAllByRole("listitem");
    expect(items.map((li) => li.textContent)).toEqual(["Works offline", "Syncs later"]);
    expect(preview.querySelector("strong")).toHaveTextContent("Syncs");
    // Raw HTML is left out: its tags, and a block of it whole; the text around them stays.
    expect(preview.querySelector("b, script")).toBeNull();
    expect(preview).toHaveTextContent("Some bold HTML text.");
    expect(preview).not.toHaveTextContent("alert");
    expect(preview).toHaveTextContent("The end.");
    expect(screen.queryByRole("textbox", { name: "Description" })).toBeNull();

    await user.click(field.tab("Write"));
    expect(field.textarea().value).toBe(description);
  });

  it("says an empty description is none", async () => {
    const user = userEvent.setup();
    const field = renderField({ value: "  " });

    await user.click(field.tab("Preview"));

    expect(document.querySelector("[data-preview]")).toHaveTextContent("No description.");
  });

  it("moves between Write and Preview with the arrows", async () => {
    const user = userEvent.setup();
    const field = renderField();

    field.tab("Write").focus();
    await user.keyboard("{ArrowRight}");

    expect(field.tab("Preview")).toHaveAttribute("aria-selected", "true");
    expect(field.tab("Preview")).toHaveFocus();
    await user.keyboard("{ArrowLeft}");
    expect(field.tab("Write")).toHaveAttribute("aria-selected", "true");
  });
});

describe("Insert image", () => {
  it("sits beside the tabs and opens the browser's file picker for images", async () => {
    mockUploads();
    const user = userEvent.setup();
    const field = renderField();
    const click = vi.spyOn(field.picker(), "click");

    await user.click(field.insert());

    expect(click).toHaveBeenCalledOnce();
    expect(field.picker()).toHaveAttribute("type", "file");
    expect(field.picker()).toHaveAttribute(
      "accept",
      "image/png,image/jpeg,image/gif,image/webp,image/bmp",
    );
    expect(field.picker()).toHaveAttribute("multiple");
    expect(field.picker()).not.toBeVisible();
    expect(uploads).toEqual([]);
  });

  it("uploads the image on the item and puts it at the cursor, on a line of its own", async () => {
    mockUploads();
    const user = userEvent.setup();
    const field = renderField({ value: "First line\nSecond line" });
    // The cursor after "First line".
    field.textarea().setSelectionRange(10, 10);

    await user.upload(field.picker(), png());

    const markdown = `![image](${trackerUrl(1)})`;
    await waitFor(() =>
      expect(field.textarea().value).toBe(`First line\n${markdown}\nSecond line`),
    );
    // The raw image, on the item: no project, no staging.
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toMatchObject({
      method: "POST",
      path: "/api/work-item-images",
      query: { customer_id: String(SHOP), item_id: "113", name: "shot.png" },
      type: "image/png",
    });
    expect(uploads[0].body).toBeInstanceOf(File);
    expect((uploads[0].body as File).name).toBe("shot.png");
    // The cursor is after it.
    const end = `First line\n${markdown}`.length;
    expect([field.textarea().selectionStart, field.textarea().selectionEnd]).toEqual([end, end]);
  });

  it("replaces the text chosen, and puts a break after it only when text follows", async () => {
    mockUploads();
    const user = userEvent.setup();
    const field = renderField({ value: "Before: SKETCH" });
    field.textarea().setSelectionRange(8, 14);

    await user.upload(field.picker(), png());

    await waitFor(() =>
      expect(field.textarea().value).toBe(`Before: \n![image](${trackerUrl(1)})`),
    );
  });

  it("takes several images one at a time, in the order chosen", async () => {
    const first = later();
    mockUploads((n) => (n === 1 ? first.response : json({ url: trackerUrl(n) }, 201)));
    const user = userEvent.setup();
    const field = renderField({ value: "" });

    await user.upload(field.picker(), [png("one.png"), png("two.png")]);

    // The second waits for the first.
    await waitFor(() => expect(uploads).toHaveLength(1));
    expect(uploads[0].query.name).toBe("one.png");
    await act(async () => first.answer(json({ url: trackerUrl(1) }, 201)));
    await waitFor(() =>
      expect(field.textarea().value).toBe(
        `![image](${trackerUrl(1)})\n![image](${trackerUrl(2)})`,
      ),
    );
    expect(uploads.map((upload) => upload.query.name)).toEqual(["one.png", "two.png"]);
  });

  it("puts it at the end while Preview shows, which draws it from the app's proxy", async () => {
    mockUploads();
    const user = userEvent.setup();
    const field = renderField({ value: "The sketch:" });
    await user.click(field.tab("Preview"));

    await user.upload(field.picker(), png());

    const image = await screen.findByRole("img", { name: "image" });
    expect(image).toHaveAttribute(
      "src",
      `/api/work-item-images/attachment?url=${encodeURIComponent(trackerUrl(1))}`,
    );
    await user.click(field.tab("Write"));
    expect(field.textarea().value).toBe(`The sketch:\n![image](${trackerUrl(1)})`);
  });

  it("is disabled with the field", () => {
    const field = renderField({ disabled: true });

    expect(field.insert()).toBeDisabled();
    expect(field.textarea()).toBeDisabled();
  });

  it("is not there for a tracker without attachments, and a paste is the browser's", () => {
    mockUploads();
    const field = renderField({ images: null });

    expect(field.queryInsert()).toBeNull();
    expect(screen.queryByLabelText(CHOOSE_IMAGE)).toBeNull();
    expect(paste(field.textarea(), { files: [png()] })).toBe(true);
    // Text with a picture says nothing either: the field takes no images.
    expect(paste(field.textarea(), { files: [png()], text: "Sum\t42" })).toBe(true);
    expect(leftOutNotice()).toBeNull();
    expect(document.querySelector(".fui-MessageBar")).toBeNull();
    expect(uploads).toEqual([]);
  });
});

describe("pasting an image", () => {
  it("uploads it and puts it at the cursor", async () => {
    mockUploads();
    const field = renderField({ value: "Steps:" });
    field.textarea().setSelectionRange(6, 6);

    // Taken from the browser: its own paste would put nothing in a text box.
    expect(paste(field.textarea(), { files: [png("image.png")] })).toBe(false);

    await waitFor(() => expect(field.textarea().value).toBe(`Steps:\n![image](${trackerUrl(1)})`));
    expect(uploads[0].query).toEqual({
      customer_id: String(SHOP),
      item_id: "113",
      name: "image.png",
    });
    expect(leftOutNotice()).toBeNull();
  });

  it("leaves text alone, and a file that is not an image, to the browser, silent", async () => {
    mockUploads();
    const user = userEvent.setup();
    const field = renderField({ value: "" });

    await user.click(field.textarea());
    await user.paste(transfer({ text: "plain text" }));

    expect(field.textarea().value).toBe("plain text");
    const notes = new File(["notes"], "notes.txt", { type: "text/plain" });
    expect(paste(field.textarea(), { files: [notes] })).toBe(true);
    expect(leftOutNotice()).toBeNull();
    expect(document.querySelector(".fui-MessageBar")).toBeNull();
    expect(uploads).toEqual([]);
  });

  it("goes where the cursor is when it comes: typing goes on meanwhile", async () => {
    const answer = later();
    mockUploads(() => answer.response);
    const user = userEvent.setup();
    const field = renderField({ value: "Steps:" });
    field.textarea().setSelectionRange(6, 6);

    paste(field.textarea(), { files: [png()] });
    await waitFor(() => expect(uploads).toHaveLength(1));
    await user.type(field.textarea(), " see below", {
      initialSelectionStart: 6,
      initialSelectionEnd: 6,
    });
    await act(async () => answer.answer(json({ url: trackerUrl(1) }, 201)));

    await waitFor(() =>
      expect(field.textarea().value).toBe(`Steps: see below\n![image](${trackerUrl(1)})`),
    );
  });
});

describe("a paste of text and a picture (a spreadsheet's or a document's cells)", () => {
  it("pastes the text and says the picture was left out, sending nothing", async () => {
    mockUploads();
    const user = userEvent.setup();
    const field = renderField({ value: "" });

    await user.click(field.textarea());
    await user.paste(transfer({ files: [png("one.png"), png("two.png")], text: "Sum\t42" }));

    expect(field.textarea().value).toBe("Sum\t42");
    // Under the box, in the field's message spot.
    expect(leftOutNotice()?.closest(".fui-MessageBar")).not.toBeNull();
    expect(leftOutNotice()).toHaveTextContent(
      "Pasted the text. The picture that came with it was left out: Insert image adds one.",
    );
    expect(uploads).toEqual([]);
    expect(field.told).toEqual([]);
  });

  it("goes with the next paste: text alone says nothing, an image alone uploads", async () => {
    mockUploads();
    const field = renderField({ value: "" });

    expect(paste(field.textarea(), { files: [png()], text: "Sum\t42" })).toBe(true);
    expect(leftOutNotice()).toBeInTheDocument();
    expect(paste(field.textarea(), { text: "plain text" })).toBe(true);
    expect(leftOutNotice()).toBeNull();

    expect(paste(field.textarea(), { files: [png()], text: "Sum\t42" })).toBe(true);
    expect(leftOutNotice()).toBeInTheDocument();
    expect(paste(field.textarea(), { files: [png()] })).toBe(false);
    expect(leftOutNotice()).toBeNull();
    await waitFor(() => expect(field.textarea().value).toBe(`![image](${trackerUrl(1)})`));
    expect(uploads).toHaveLength(1);
    expect(leftOutNotice()).toBeNull();
  });

  it("goes with Insert image, and gives way to a refusal", async () => {
    const refusal = "Only images (PNG, JPEG, GIF, WebP, BMP) can be attached here";
    mockUploads(() => json({ detail: refusal }, 415));
    const user = userEvent.setup();
    const field = renderField();
    const click = vi.spyOn(field.picker(), "click");

    paste(field.textarea(), { files: [png()], text: "Sum\t42" });
    expect(leftOutNotice()).toBeInTheDocument();
    await user.click(field.insert());
    expect(click).toHaveBeenCalledOnce();
    expect(leftOutNotice()).toBeNull();

    paste(field.textarea(), { files: [png()], text: "Sum\t42" });
    expect(leftOutNotice()).toBeInTheDocument();
    await user.upload(field.picker(), png());
    expect(await screen.findByText(refusal)).toBeInTheDocument();
    expect(leftOutNotice()).toBeNull();
  });
});

describe("while it uploads", () => {
  it("shows a spinner, and tells the form when it starts and when it ends", async () => {
    const answer = later();
    mockUploads(() => answer.response);
    const field = renderField();

    paste(field.textarea(), { files: [png()] });

    expect(await screen.findByText(UPLOADING_IMAGE)).toBeInTheDocument();
    expect(field.told).toEqual([true]);
    await act(async () => answer.answer(json({ url: trackerUrl(1) }, 201)));
    await waitFor(() => expect(screen.queryByText(UPLOADING_IMAGE)).toBeNull());
    expect(field.told).toEqual([true, false]);
  });

  it("stays busy until the last of two uploads has ended", async () => {
    const answers = [later(), later()];
    mockUploads((n) => answers[n - 1].response);
    const field = renderField();

    paste(field.textarea(), { files: [png("one.png")] });
    paste(field.textarea(), { files: [png("two.png")] });
    await waitFor(() => expect(uploads).toHaveLength(1));
    await act(async () => answers[0].answer(json({ url: trackerUrl(1) }, 201)));
    await waitFor(() => expect(uploads).toHaveLength(2));

    expect(screen.getByText(UPLOADING_IMAGE)).toBeInTheDocument();
    expect(field.told).toEqual([true]);
    await act(async () => answers[1].answer(json({ url: trackerUrl(2) }, 201)));
    await waitFor(() => expect(field.told).toEqual([true, false]));
    expect(field.textarea().value).toBe(`![image](${trackerUrl(1)})\n![image](${trackerUrl(2)})`);
  });
});

describe("a refusal", () => {
  it("shows the API's message, the text left as it was", async () => {
    const message = "Only images (PNG, JPEG, GIF, WebP, BMP) can be attached here";
    mockUploads(() => json({ detail: message }, 415));
    const user = userEvent.setup();
    const field = renderField({ value: "As it was" });

    await user.upload(field.picker(), png());

    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(field.textarea().value).toBe("As it was");
    expect(field.told).toEqual([true, false]);
  });

  it("shows the tracker's refusal, and goes with the next image", async () => {
    mockUploads((n) =>
      n === 1
        ? json({ detail: "Not connected to Demo board" }, 409)
        : json({ url: trackerUrl(n) }, 201),
    );
    const user = userEvent.setup();
    const field = renderField();

    await user.upload(field.picker(), png());
    expect(await screen.findByText("Not connected to Demo board")).toBeInTheDocument();
    await user.upload(field.picker(), png());

    await waitFor(() => expect(field.textarea().value).toBe(`![image](${trackerUrl(2)})`));
    expect(screen.queryByText("Not connected to Demo board")).toBeNull();
  });

  it("says an image over 10 MB is too large, without sending it", async () => {
    mockUploads();
    const user = userEvent.setup();
    const field = renderField();
    const big = png("big.png");
    Object.defineProperty(big, "size", { value: MAX_IMAGE_BYTES + 1 });

    await user.upload(field.picker(), big);

    expect(await screen.findByText(IMAGE_TOO_LARGE)).toBeInTheDocument();
    expect(uploads).toEqual([]);
  });

  it("sends nothing from a signed-out tab, whose banner says so", async () => {
    mockUploads();
    const field = renderField({ value: "As it was" });
    markSignedOut();

    paste(field.textarea(), { files: [png()] });

    await waitFor(() => expect(field.told).toEqual([true, false]));
    expect(uploads).toEqual([]);
    expect(document.querySelector(".fui-MessageBar")).toBeNull();
    expect(field.textarea().value).toBe("As it was");
  });
});

describe("before a customer is chosen", () => {
  it("says to pick one first, for Insert image and a paste, and sends nothing", async () => {
    mockUploads();
    const user = userEvent.setup();
    const field = renderField({ images: { customerId: null } });
    const click = vi.spyOn(field.picker(), "click");

    await user.click(field.insert());

    expect(await screen.findByText(PICK_A_CUSTOMER)).toBeInTheDocument();
    expect(click).not.toHaveBeenCalled();
    expect(paste(field.textarea(), { files: [png()] })).toBe(false);
    expect(screen.getByText(PICK_A_CUSTOMER)).toBeInTheDocument();
    expect(uploads).toEqual([]);
  });
});

describe("an add", () => {
  it("stages a Jira add's image in its project, the staged URL in the text", async () => {
    const staged = "/api/work-item-images/staged/0123456789abcdef0123456789abcdef";
    mockUploads(() => json({ url: staged }, 201));
    const user = userEvent.setup();
    const field = renderField({ images: { customerId: HELP, project: "Helpdesk", stage: true } });

    await user.upload(field.picker(), png());

    await waitFor(() => expect(field.textarea().value).toBe(`![image](${staged})`));
    expect(uploads[0].query).toEqual({
      customer_id: String(HELP),
      project: "Helpdesk",
      stage: "true",
      name: "shot.png",
    });
    // Its Preview draws it from the staged route.
    await user.click(field.tab("Preview"));
    expect(await screen.findByRole("img", { name: "image" })).toHaveAttribute("src", staged);
  });
});
