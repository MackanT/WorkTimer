/**
 * An image for a work item's description, sent to POST /api/work-item-images
 * (spec next-ui-build-8 D9, ticket 10): the description field's Insert image
 * and paste (DescriptionField.tsx).
 *
 * The body is the image itself, its type in Content-Type (the api client
 * sends only JSON), and the query says where it goes: the customer, a new
 * item's tracker project, the work item it goes on, and whether it is staged
 * until the item exists (an add on Jira). The answer is the URL to put in the
 * description. As ImportCard's uploadImport, and like the api client: same
 * origin, no redirects, a signed-out tab sends nothing and an ended session
 * marks it signed out, and an error answer (413 over 10 MB, 415 not an image,
 * 409 a refusal) is an ApiError with the server's message. An image over
 * 10 MB is refused with the 413's words without being sent, as ImportCard
 * refuses a file over its limit.
 */
import { answerMessage, ApiError, buildUrl, NETWORK_ERROR } from "../api/client";
import type { components, operations, paths } from "../api/schema";
import { endsSession, isSignedOut, markSignedOut, SignedOutError } from "../api/session";

type ImageUploaded = components["schemas"]["ImageUploaded"];
type UploadQuery = operations["upload_work_item_image"]["parameters"]["query"];

/** The upload's path: typed by the schema, posted by uploadImage. */
const UPLOAD_PATH = "/api/work-item-images" satisfies keyof paths;

/** The longest file name the upload takes (models.MAX_IMAGE_NAME_CHARS): a longer one is left out. */
const MAX_NAME_CHARS = 255;

/** work_item_images.MAX_BYTES: the largest image the upload takes. */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/** work_item_images.TOO_LARGE: the 413's text, also given without sending. */
export const IMAGE_TOO_LARGE = "Image too large (10 MB at most)";

/** The 413's status, for an image refused before it is sent. */
const TOO_LARGE_STATUS = 413;

/** Where an image goes (D9's query). */
export interface ImageUpload {
  /** The customer's key: its own tracker takes the image. */
  customerId: number;
  /** A new item's tracker project (an add). */
  project?: string | null;
  /** The work item it goes on, in the customer's tracker (none on an add). */
  itemId?: number | null;
  /** Hold it until the item exists (an add on a tracker that keeps images on an item: Jira). */
  stage?: boolean;
}

/** The query for `file` going to `target`; the file's name only when it has a usable one. */
export function uploadQuery(file: File, target: ImageUpload): UploadQuery {
  const name = file.name.trim();
  return {
    customer_id: target.customerId,
    project: target.project ?? undefined,
    item_id: target.itemId ?? undefined,
    stage: target.stage || undefined,
    name: name !== "" && name.length <= MAX_NAME_CHARS ? name : undefined,
  };
}

/** Posts `file` to POST /api/work-item-images for `target`, and answers the URL to put in the text. */
export async function uploadImage(file: File, target: ImageUpload): Promise<string> {
  if (isSignedOut()) throw new SignedOutError();
  if (file.size > MAX_IMAGE_BYTES) throw new ApiError(IMAGE_TOO_LARGE, TOO_LARGE_STATUS);
  const headers: Record<string, string> = { Accept: "application/json" };
  // Without a type the server goes by the name (image.png).
  if (file.type) headers["Content-Type"] = file.type;
  let response: Response;
  try {
    response = await fetch(buildUrl(UPLOAD_PATH, undefined, uploadQuery(file, target)), {
      method: "POST",
      headers,
      body: file,
      credentials: "same-origin",
      redirect: "manual",
    });
  } catch {
    throw new ApiError(NETWORK_ERROR, 0);
  }
  if (endsSession(response)) {
    markSignedOut();
    throw new SignedOutError();
  }
  const isJson = /[/+]json\b/i.test(response.headers.get("content-type") ?? "");
  const json: unknown = isJson ? await response.json().catch(() => undefined) : undefined;
  if (!response.ok) throw new ApiError(answerMessage(response.status, json), response.status, json);
  const url = (json as Partial<ImageUploaded> | undefined)?.url;
  if (typeof url !== "string" || url === "") {
    const status = response.status;
    throw new ApiError(`WorkTimer's answer was not JSON (HTTP ${status})`, status);
  }
  return url;
}
