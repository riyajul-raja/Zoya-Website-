export function applyStandardSecurityHeaders(headers: Headers): void {
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
}

export function jsonResponse(
  data: unknown,
  status = 200,
  cacheControl = 'no-store, no-cache, must-revalidate',
  extraHeaders?: HeadersInit
): Response {
  const headers = new Headers(extraHeaders);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', cacheControl);
  applyStandardSecurityHeaders(headers);

  return new Response(JSON.stringify(data), {
    status,
    headers,
  });
}

export function errorResponse(
  status: number,
  message: string,
  code?: string
): Response {
  return jsonResponse(
    {
      success: false,
      ...(code ? { code } : {}),
      error: message,
    },
    status
  );
}
