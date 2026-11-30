/** The token from an `Authorization: Bearer <token>` header; undefined for a missing header or another scheme. */
export function bearerToken(authorization: string | null): string | undefined {
  const match = /^Bearer (\S+)$/.exec(authorization ?? '')
  return match?.[1]
}

/**
 * Compares the SHA-256 digests of both values byte by byte, so the compare time depends on neither the mismatch
 * position nor the length difference.
 */
export async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder()
  const [digestA, digestB] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(a)),
    crypto.subtle.digest('SHA-256', encoder.encode(b)),
  ])
  const bytesA = new Uint8Array(digestA)
  const bytesB = new Uint8Array(digestB)
  let diff = 0
  for (let i = 0; i < bytesA.length; i++) diff |= (bytesA[i] ?? 0) ^ (bytesB[i] ?? 0)
  return diff === 0
}
