/**
 * A form POST that reports how much of its body has been sent. `fetch`
 * cannot report upload progress, so file uploads go through
 * XMLHttpRequest. The API client adds the token and reads the answer.
 */

/** Bytes sent of the body, as the browser counts them. */
export type UploadProgress = (sent: number, total: number) => void;

/** The answer to a form POST: its status, parsed JSON body and correlation ID. */
export interface FormAnswer {
  readonly status: number;
  readonly body: unknown;
  readonly correlationId: string | null;
}

function parsed(text: string): unknown {
  if (text === "") return null;

  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/**
 * POSTs `form` to `url` with the bearer token. It rejects with a
 * `TypeError` when no answer came (the API client reads that as a network
 * failure), and resolves with any answer, a refusal included.
 */
export async function postForm(
  url: string,
  token: string,
  form: FormData,
  onProgress?: UploadProgress,
): Promise<FormAnswer> {
  const { promise, resolve, reject } = Promise.withResolvers<FormAnswer>();
  const request = new XMLHttpRequest();

  request.open("POST", url);
  request.setRequestHeader("Authorization", `Bearer ${token}`);
  request.upload.addEventListener("progress", (event) => {
    if (event.lengthComputable) onProgress?.(event.loaded, event.total);
  });
  request.addEventListener("load", () => {
    resolve({
      status: request.status,
      body: parsed(request.responseText),
      correlationId: request.getResponseHeader("X-Correlation-Id"),
    });
  });
  request.addEventListener("error", () => {
    reject(new TypeError("The upload got no answer."));
  });
  request.addEventListener("abort", () => {
    reject(new TypeError("The upload was stopped."));
  });
  request.send(form);

  return promise;
}
