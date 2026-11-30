/** The token from an `Authorization: Bearer <token>` header; undefined for a missing header or another scheme. */
export function bearerToken(authorization: string | null): string | undefined {
  const match = /^Bearer (\S+)$/.exec(authorization ?? '')
  return match?.[1]
}

/** Compares byte by byte after a length check, so the compare time does not depend on the mismatch position. */
export function constantTimeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder()
  const bytesA = encoder.encode(a)
  const bytesB = encoder.encode(b)
  if (bytesA.length !== bytesB.length) return false
  let diff = 0
  for (let i = 0; i < bytesA.length; i++) diff |= (bytesA[i] ?? 0) ^ (bytesB[i] ?? 0)
  return diff === 0
}
