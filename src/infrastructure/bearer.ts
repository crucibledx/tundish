/**
 * Constant-time bearer check for `Authorization: Bearer <token>`. The length is compared first (the token is a
 * fixed-length secret, not user input), then every character, so a wrong token takes the same time wherever it
 * first differs.
 */
export function bearerMatches(header: string | null, token: string): boolean {
  if (header === null || !header.startsWith('Bearer ')) return false
  const presented = header.slice('Bearer '.length)
  if (presented.length !== token.length) return false
  let difference = 0
  for (let index = 0; index < presented.length; index += 1) {
    difference |= presented.charCodeAt(index) ^ token.charCodeAt(index)
  }
  return difference === 0
}
