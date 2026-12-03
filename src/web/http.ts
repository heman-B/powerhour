// The browser's calls to the program's own server: every screen goes through these, so a refusal reads the same everywhere.

// The server's refusal is `{reason}` JSON; anything else is shown as it came.
export function reasonOf(text: string, status: number): string {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && "reason" in parsed && typeof parsed.reason === "string") {
      return parsed.reason;
    }
  } catch {
    // not JSON: the raw text is the reason
  }
  return text === "" ? `the server answered ${status}` : text;
}

// Reads the body of a refused response; the caller has already seen `!response.ok`.
export async function readReason(response: Response): Promise<string> {
  return reasonOf(await response.text(), response.status);
}

export function sendJson(method: "POST" | "PUT" | "DELETE", path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  return fetch(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });
}

// A GET that answers JSON; a refusal throws an Error carrying the server's reason.
export async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, { signal });
  if (!response.ok) throw new Error(await readReason(response));
  return (await response.json()) as T;
}
