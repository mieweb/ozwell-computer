// Fastify can log the raw URL before routing, even for an eventual 400 or 404.
// Apply the same exclusions to request logs and OpenTelemetry spans.
export function isCredentialPath(url: string | undefined): boolean {
  if (!url) return true;
  try {
    const path = decodeURIComponent(url.split('?', 1)[0]);
    // Treat residual escapes as ambiguous instead of decoding them repeatedly.
    return path.includes('%') || /[/\\](?:auth|pair)(?:[/\\?#]|$)/i.test(path);
  } catch {
    return true;
  }
}
