export const encodeBase64 = (data) =>
  Buffer.from(typeof data === "string" ? new TextEncoder().encode(data) : data instanceof ArrayBuffer ? new Uint8Array(data) : data).toString("base64");
export const decodeBase64 = (s) => new Uint8Array(Buffer.from(s, "base64"));
